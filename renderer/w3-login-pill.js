'use strict';
// 右上角 w3 登录状态胶囊 + 登录面板（2026-12-06，照已认可的 mock A「状态胶囊」）。
// 数据与动作都在主进程 main/w3-login-center.js：这里只读状态（w3-login:status）、发动作（login / cancel / check / logout / set-silent / set-browser-login），
// 并复用现有的 WeLink（company-assistant:*）与 CodeAgent（codeagent-pool:*）状态和一键修，不新增它们的逻辑。
// 绝不没有响应：按钮点下立刻变「…中」并显示已用秒数；每个动作都有终态；弹层点外面、按 Esc 或 × 都能关。
(() => {
  let distribution = {};
  try { distribution = require('../core/distribution'); } catch { /* 主仓库 */ }
  if (distribution.target !== 'company') return;
  const { ipcRenderer } = require('electron');
  const i18n = require('../core/i18n');
  const W = require('../core/w3-login/state');
  const t = (s, ...a) => i18n.t(s, ...a);

  let status = null, pill = null, panel = null, stepsOpen = null, ticker = null, confirmLogout = 0, compatFix = null;
  let welinkCollapsed = false, welinkSessionOpen = false, welinkPoll = null, welinkOnly = false, justOpened = false, welinkLocalErr = '';
  // 「保存图片」（2026-12-17）：存过哪张码（按出码时间认），存失败的原因。换了新码后旧图作废，提示重新保存。
  let welinkSaved = null, welinkSaveErr = '';
  let QR_SAVE = false;
  try { QR_SAVE = require('../core/company-assistant/welink').qrSaveEnabled() === true; } catch { QR_SAVE = false; }
  const busy = {}; // 本地按钮忙碌：{ key: startedAt }
  const side = { welink: null, codeagent: null, welinkOn: false };

  function ensureWelinkStyle() {
    if (document.getElementById('w3-wl-style')) return;
    const s = document.createElement('style');
    s.id = 'w3-wl-style';
    s.textContent = [
      '.w3-panel.w3-wl-open{overflow-y:auto;}',
      '.w3-wl-box{padding:10px 16px 12px 20px;background:var(--surface-sunken,#f7f8fa);border-bottom:1px solid var(--border-subtle,rgba(24,36,49,.08));font-size:12px;}',
      '.w3-wl-box.ok{background:#eef8ef;color:#277a2e;}',
      '.w3-wl-line{display:flex;align-items:center;gap:8px;font-size:12px;}',
      '.w3-wl-sec{margin-left:auto;color:var(--hw-text-3,rgba(24,36,49,.64));font-size:11px;}',
      '.w3-wl-sub{margin-top:4px;color:var(--hw-text-2,rgba(24,36,49,.74));line-height:1.45;}',
      '.w3-wl-qr-wrap{display:flex;gap:12px;align-items:flex-start;}',
      '.w3-wl-qr{width:148px;height:148px;flex:none;border-radius:8px;background:#fff;padding:4px;box-sizing:border-box;border:1px solid rgba(24,36,49,.1);object-fit:contain;image-rendering:pixelated;}',
      '.w3-wl-qr-info{flex:1;min-width:0;}',
      '.w3-wl-qr-info b{display:block;font-size:12px;color:var(--hw-text-1,#182431);}',
      '.w3-wl-acts{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;}',
      '.w3-wl-acts .w3-btn{height:26px;padding:0 10px;font-size:11px;}',
      '.w3-wl-tip{margin-top:6px;color:var(--hw-text-3,rgba(24,36,49,.64));font-size:11px;line-height:1.45;}',
      '.w3-wl-saved{margin-top:6px;font-size:11px;color:#277a2e;line-height:1.45;word-break:break-all;}',
      '.w3-wl-saved.stale,.w3-wl-saved.err{color:var(--hw-text-2,rgba(24,36,49,.74));}',
      '.w3-wl-link{border:0;background:none;padding:0;margin-left:6px;color:var(--hw-brand,#1f5fbf);font-size:11px;cursor:pointer;}',
      '.w3-wl-raw{margin-top:6px;font-size:11px;color:var(--hw-text-3,rgba(24,36,49,.64));}',
      '.w3-wl-raw pre{margin:4px 0 0;padding:6px;border-radius:6px;background:#fff;max-height:84px;overflow:auto;white-space:pre-wrap;word-break:break-all;font-size:11px;}',
    ].join('');
    document.head?.appendChild(s);
  }
  const CRASH_RE = /Node\.js v\d|node:internal|^\s*at\s|\bat\s.+:\d+:\d+|Error:|Traceback|\bERR_[A-Z_]+|exit code|[\r\n]/m;
  function humanWelinkError(msg) {
    const s = String(msg ?? '').trim();
    if (!s) return { head: '', raw: '' };
    if (!/[\u4e00-\u9fff]/.test(s) || CRASH_RE.test(s)) return { head: '登录没成功，请重试或改用命令行窗口登录', raw: s };
    return { head: s, raw: '' };
  }
  const { verifyingText } = require('./company-assistant-connection');
  function welinkViewOf(d) {
    try { return require('../core/company-assistant/auth-keeper').welinkStatusView(d); } catch { return null; }
  }
  function welinkFlowBusy(d) {
    const st = d?.loginFlow?.state;
    return st === 'waiting' || st === 'finished' || st === 'verifying'; // 等自动再查：查到就地变成已连接
  }
  function syncWelinkPoll() {
    const need = !!panel && (welinkFlowBusy(side.welink) || !!busy['fix-welink'] || !!busy['welink-retry'] || !!busy['welink-clean']);
    if (need && !welinkPoll) welinkPoll = setInterval(() => { if (panel) void refreshSide(); }, 2500);
    if (!need && welinkPoll) { clearInterval(welinkPoll); welinkPoll = null; }
  }

  const pad = n => String(n).padStart(2, '0');
  const hhmm = ms => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  // 跨天的补上日期（「上次 12-09 21:05 已确认登录」），免得把昨天的确认当成刚才。
  const whenOf = ms => { const d = new Date(ms); return d.toDateString() === new Date().toDateString() ? hhmm(ms) : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm(ms)}`; };
  const secs = since => Math.max(0, Math.round((Date.now() - since) / 1000));
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const tone = () => W.pillTone(status, Date.now());

  async function refresh() {
    try { status = await ipcRenderer.invoke('w3-login:status'); } catch { status = null; }
    if (status?.reason !== 'edge-compat') compatFix = null; // 离开这个状态就清掉上次一键取消的结果
    render();
  }
  async function refreshSide() {
    try { side.welinkOn = require('../core/company-assistant/gate').companyAssistantEnabled(); } catch { side.welinkOn = false; }
    if (side.welinkOn || welinkSessionOpen) {
      try { side.welink = await ipcRenderer.invoke('company-assistant:status'); if (side.welink?.ok) side.welinkOn = true; } catch { side.welink = null; }
    }
    try { const r = await ipcRenderer.invoke('codeagent-pool:list'); side.codeagent = r && r.ok ? r.personal : null; } catch { side.codeagent = null; }
    syncWelinkPoll();
    syncTicker();
    renderPanel();
  }
  function syncTicker() {
    const anyBusy = status?.state === 'checking' || status?.state === 'logging-in' || Object.keys(busy).length || (panel && welinkFlowBusy(side.welink));
    if (anyBusy) startTicker(); else stopTicker();
  }

  function pillLabel() {
    const s = status;
    if (s.state === 'logging-in') return t('正在登录 w3… {0} 秒', secs(s.busySince));
    if (s.state === 'checking') return t('正在确认 w3… {0} 秒', secs(s.busySince));
    if (s.pipeHandoff && !s.paused) return t('w3 单点登录不可用');
    const k = tone();
    if (k === 'ok') return t('w3 已登录');
    if (k === 'off') return t('w3 未登录');
    if (k === 'expired') return t(canRelogin() ? 'w3 已失效 · 重新登录' : 'w3 已失效');
    return t('w3 待确认');
  }

  // 定稿图：失效时胶囊写「w3 已失效 · 重新登录」，点一下就去登录。已暂停自动登录、浏览器里已登好待确认的不算，仍先看面板。
  const canRelogin = () => tone() === 'expired' && status.state === 'need-login' && !status.paused && !status.parked && !status.pipeHandoff;
  function ensurePill() {
    if (pill) return pill;
    pill = document.createElement('button');
    pill.type = 'button'; pill.id = 'w3-login-pill'; pill.className = 'w3-pill';
    pill.setAttribute('aria-haspopup', 'dialog');
    pill.innerHTML = '<span class="w3-pill-dot" aria-hidden="true"></span><span class="w3-pill-text"></span><span class="w3-pill-car" aria-hidden="true">▾</span>';
    pill.addEventListener('click', ev => { ev.stopPropagation(); if (panel) return closePanel(); const relogin = canRelogin();
      openPanel({ skipW3Check: relogin }); if (relogin) void run('login', () => ipcRenderer.invoke('w3-login:login')); });
    const anchor = document.getElementById('toolbar-window-controls');
    if (anchor) anchor.before(pill); else document.getElementById('app-toolbar')?.appendChild(pill);
    return pill;
  }

  function render() {
    if (!status || (!status.enabled && status.reason !== 'pipe-unsupported' && !status.pipeUnsupported)) {
      pill?.remove(); pill = null;
      if (!welinkOnly) { closePanel(); stopTicker(); return; }
      syncTicker(); renderPanel(); return;
    }
    welinkOnly = false;
    const p = ensurePill();
    p.dataset.tone = tone();
    p.dataset.short = 'w3';
    // 失效时分成两段写：顶栏实在放不下就先收起前半句，「重新登录」一直留着（toolbar-overflow.js 的 tb-w3-short）。
    const label = pillLabel(), cut = canRelogin() ? label.indexOf(' · ') : -1, text = p.querySelector('.w3-pill-text');
    if (text.textContent !== label) {
      text.textContent = cut < 0 ? label : label.slice(cut + 3);
      if (cut >= 0) { const lead = document.createElement('span'); lead.className = 'w3-pill-lead'; lead.textContent = label.slice(0, cut + 3); text.prepend(lead); }
    }
    p.setAttribute('aria-label', label);
    p.title = status.lastConfirmedAt ? t('上次确认 {0}', hhmm(status.lastConfirmedAt)) : t('点开查看登录状态');
    p.setAttribute('aria-expanded', panel ? 'true' : 'false');
    syncTicker();
    renderPanel();
  }
  function startTicker() { if (!ticker) ticker = setInterval(render, 1000); }
  function stopTicker() { if (ticker) { clearInterval(ticker); ticker = null; } }

  function flash(times = 1) {
    if (!pill) return;
    pill.classList.remove('w3-flash'); void pill.offsetWidth;
    pill.style.setProperty('--w3-flash-n', String(times));
    pill.classList.add('w3-flash');
    setTimeout(() => pill && pill.classList.remove('w3-flash'), 700 * times + 100);
  }

  // ---------- 终态小卡（胶囊下方，可关闭） ----------
  let card = null, cardTimer = null;
  function closeCard() { if (cardTimer) { clearTimeout(cardTimer); cardTimer = null; } card?.remove(); card = null; }
  function showCard(s) {
    closeCard();
    if (!pill) return;
    const ok = s.state === 'ok';
    const reason = W.reasonText(s.reason, s, t);
    card = document.createElement('div');
    card.className = `w3-card ${ok ? 'ok' : 'fail'}`;
    card.setAttribute('role', 'status');
    // Edge 兼容设置：卡片按钮与文案一致——当前用户的设置给「一键取消」，整台电脑的设置给手动步骤 +「重试」（实测 m4 P2-1）。
    const compat = !ok && s.reason === 'edge-compat';
    const compatAdmin = compat && s.compatWhere === 'hklm';
    const offerPipe = !ok && !s.enabled && !!s.pipeUnsupported && !!s.browserLoginAvailable;
    const failText = s.pipeHandoff ? W.reasonText('pipe-unsupported', s, t)
      : compatAdmin ? t('这是整台电脑的设置，需要管理员：Edge 图标右键 → 属性 → 兼容性 → 更改所有用户的设置，取消其中的勾选（如「以管理员身份运行此程序」）后点重试')
      : offerPipe ? (s.reason && s.reason !== 'pipe-unsupported' && !s.parked ? (W.errorDetail(s, reason, whenOf, t) || t('这次没有登录上')) : s.parked ? t(PIPE_PARKED) : W.reasonText('pipe-unsupported', s, t))
      : (W.errorDetail(s, reason, whenOf, t) || t('这次没有登录上'));
    // 登录没成功（不是 Edge 兼容设置、内存不足这类要先修环境的）：给「用 Chrome 登录」（2026-12-14 mock v2 图②）。
    // 2026-12-17 起失败卡一律给「手动登录」（产品负责人：有 w3 登录失败提示的地方都给）；能走默认浏览器且是主路径时用主按钮样式。
    const capped = !!s.browserAutoOpenCapped;
    const browserFit = !capped && !s.pipeHandoff && !EDGE_BLOCK.has(s.reason) && !!s.browserLoginAvailable;
    const offerBrowser = !ok && (!!s.enabled || (!!s.pipeUnsupported && !!s.browserLoginAvailable)); // 管道不可用也给（照开默认浏览器，凭据暂存）
    const manualLabel = capped ? t('软件内登录') : t('手动登录');
    const browserBtn = offerBrowser ? `<button type="button" class="w3-btn ${capped ? 'pri' : browserFit && s.browserPrimary ? 'pri w3-ext' : 'ghost w3-ext'}" data-w3c="browser">${esc(manualLabel)}</button>` : '';
    const hint = offerBrowser && browserFit && s.browserPrimary && !s.browserUsed ? `<small>${esc(s.defaultBrowser ? t('{0} 登过 w3 的一点就过', browserNameText()) : t('默认浏览器登过 w3 的一点就过'))}</small>` : '';
    const failBtn = s.pipeHandoff ? (s.edgeClosing ? '' : browserBtn)
      : offerPipe ? (s.parked ? `<button type="button" class="w3-btn pri" data-w3c="recheck">${esc(t('重新确认'))}</button><button type="button" class="w3-btn ghost w3-ext" data-w3c="browser">${esc(manualLabel)}</button>`
        : `<button type="button" class="w3-btn pri w3-ext" data-w3c="browser">${esc(manualLabel)}</button>`)
      : compat && !compatAdmin
      ? `<button type="button" class="w3-btn pri" data-w3c="fix">${esc(t('一键取消'))}</button>${browserBtn}`
      : offerBrowser && (capped || (browserFit && s.browserPrimary)) ? `<button type="button" class="w3-btn ghost" data-w3c="retry">${esc(t('重试'))}</button>${browserBtn}`
        : `<button type="button" class="w3-btn pri" data-w3c="retry">${esc(t('重试'))}</button>${browserBtn}`;
    // 这次是手动输密码登上的、免密没确认开启：附一行推广 +「如何开启」（2026-12-08 定，推同事开 xGate 免密；审查 m6 P0-2）。
    const promo = ok && s.lastMethod === 'manual' && s.xgate !== 'on';
    card.innerHTML = ok
      ? `<span class="w3-card-text">${esc(t('w3 已登录，门户、会议室、考勤、内源都能用了'))}${promo ? `<b class="w3-promo">${esc(t('开启 xGate 免密：以后不用再输密码，Hub 自动保持登录'))}</b>` : ''}</span>${promo ? `<button type="button" class="w3-btn pri" data-w3c="howto">${esc(t('如何开启'))}</button>` : ''}<button type="button" class="w3-x" data-w3c="close" aria-label="${esc(t('关闭'))}">×</button>`
      : `<span class="w3-card-text">${esc(failText)}${hint}</span>${failBtn}<button type="button" class="w3-x" data-w3c="close" aria-label="${esc(t('关闭'))}">×</button>`;
    const r = pill.getBoundingClientRect();
    card.style.top = `${Math.round(r.bottom + 8)}px`;
    card.style.right = `${Math.max(12, Math.round(window.innerWidth - r.right))}px`;
    card.addEventListener('click', ev => {
      ev.stopPropagation();
      const b = ev.target.closest('[data-w3c]');
      if (!b) return;
      if (b.dataset.w3c === 'fix') {
        const clickedCard = ev.currentTarget;
        b.disabled = true;
        b.textContent = t('处理中') + '…';
        ipcRenderer.invoke('w3-login:fix-edge-compat').catch(e => ({ ok: false, error: e?.message })).then(r => {
          compatFix = r && typeof r === 'object' ? r : { ok: false };
          if (r?.status) status = r.status; // 主进程回报的最新状态（含 compatWhere），面板随后打开时一致（实测 m5 P2-2）
          if (card !== clickedCard) return;
          if (compatFix.ok) { closeCard(); return; } // 已清除，登录中心接着登录，胶囊会显示进度
          const text = clickedCard.querySelector('.w3-card-text');
          if (compatFix.needsAdmin) { text.textContent = t('这是整台电脑的设置，需要管理员：Edge 图标右键 → 属性 → 兼容性 → 更改所有用户的设置，取消其中的勾选（如「以管理员身份运行此程序」）后点重试'); b.dataset.w3c = 'retry'; b.textContent = t('重试'); b.disabled = false; return; }
          text.textContent = t('没能清除：{0}', compatFix.error || t('原因未知'));
          if (compatFix.noSetting) b.dataset.w3c = 'retry'; // 没有可清的设置：「重试」= 重新登录（复核 m5 P1）
          b.textContent = t('重试'); b.disabled = false; // 否则再点仍是「一键取消」
        });
        return;
      }
      if (b.dataset.w3c === 'howto') { closeCard(); stepsOpen = true; openPanel(); return; }
      if (b.dataset.w3c === 'browser') {
        const clickedCard = ev.currentTarget;
        b.disabled = true;
        b.textContent = t('打开中') + '…';
        ipcRenderer.invoke('w3-login:manual').catch(() => {}).finally(() => { if (card === clickedCard) closeCard(); });
        return;
      }
      if (b.dataset.w3c === 'recheck') {
        const clickedCard = ev.currentTarget;
        b.disabled = true;
        b.textContent = t('确认中') + '…';
        // 暂存已过期（超过 10 分钟）时主进程不会再起登录：就地换成「需重新登录」的卡，不让点了没反应（复审 r5 P2-1）。
        ipcRenderer.invoke('w3-login:check', { reason: 'user' }).catch(() => null).then(r => {
          if (card !== clickedCard) return;
          closeCard();
          if (r && r.state !== 'logging-in' && !r.parked && r.pipeUnsupported) showCard({ ...r, state: 'error', reason: 'pipe-unsupported' });
        });
        return;
      }
      if (b.dataset.w3c === 'retry') {
        const clickedCard = ev.currentTarget;
        const checking = s.retryAction === 'check';
        b.disabled = true;
        b.textContent = (checking ? t('确认中') : t('打开中')) + '…';
        const retry = checking ? ipcRenderer.invoke('w3-login:check', { reason: 'user' }) : ipcRenderer.invoke('w3-login:login');
        retry.catch(() => {}).finally(() => { if (card === clickedCard) closeCard(); });
      }
      else closeCard();
    });
    document.body.appendChild(card);
    if (ok) cardTimer = setTimeout(closeCard, promo ? 12000 : 3000);
  }

  // ---------- 面板 ----------
  function btn(action, label, kind, busyLabel) {
    if (busy[action]) return `<button type="button" class="w3-btn sec" disabled><span class="w3-spin"></span>${esc(busyLabel)}… ${esc(t('{0} 秒', secs(busy[action])))}</button>`;
    return `<button type="button" class="w3-btn ${kind}" data-w3="${action}">${esc(label)}</button>`;
  }
  function row(icon, cls, name, st, stCls, detail, detailCls, act, extraCls = '') {
    return `<div class="w3-row${extraCls ? ' ' + extraCls : ''}"><span class="w3-ico ${cls}">${esc(icon)}</span><div class="w3-row-main"><div class="w3-row-title">${esc(name)}<span class="w3-st ${stCls}">${stCls === 'run' ? '<span class="w3-spin"></span>' : ''}${esc(st)}</span></div><div class="w3-row-detail ${detailCls || ''}">${esc(detail)}</div></div><div class="w3-row-act">${act}</div></div>`;
  }

  // 「用 Chrome 登录」按钮（2026-12-14 mock v2）：名字跟着默认浏览器走；能用时和「浏览器登录」（HUB-H 打开的 Edge 窗口）成对出现，
  // 平时 Chrome 是主按钮，这台电脑连续走不通 2 次后换成「浏览器登录」当主按钮。
  // 与主进程 EDGE_BLOCK 一致：这些情况登录状态写不进 Edge 资料，浏览器登录必然失败，不推荐（复审 Codex r2 P1-2）。
  const EDGE_BLOCK = new Set(['no-edge', 'pipe-unsupported', 'low-memory', 'edge-compat']);
  // Edge 不可用的一句话原因（手动登录那一行用；完整说明在失败卡和出错行里）。
  const PIPE_PARKED = '浏览器里已登好，但这台电脑的 Edge 启动后会断开 HUB-H 的安全通道，暂时存不进 HUB-H。修好 Edge（如更新到最新版）后 10 分钟内点「重新确认」，不用再登一次';
  const blockShort = r => ({ 'edge-compat': t('Edge 带了兼容性设置'), 'no-edge': t('没找到 Edge'), 'low-memory': t('电脑内存不足'), 'pipe-unsupported': t('这台电脑的 Edge 不支持') })[r] || t('Edge 暂时用不了');
  // 成对按钮放在标题下一行（并排放右侧会把标题挤成两行），主按钮在最左。
  function loginPair(edgeLabel) {
    if (status?.browserAutoOpenCapped) {
      return btn('login-edge', t('软件内登录'), 'pri', t('打开中'));
    }
    const ext = btn('manual', t('手动登录'), status.browserPrimary ? 'pri w3-ext' : 'sec w3-ext', t('打开中'));
    const edge = btn('login-edge', edgeLabel || t('浏览器登录'), status.browserPrimary ? 'sec' : 'pri', t('打开中'));
    return status.browserPrimary ? ext + edge : edge + ext;
  }
  function browserNameText() {
    return status?.defaultBrowser === 'chrome' ? 'Chrome' : status?.defaultBrowser === 'edge' ? 'Edge' : status?.defaultBrowser === 'firefox' ? 'Firefox' : t('默认浏览器');
  }
  // 第一次（还没用默认浏览器登成功过）把说明行换成怎么用；不另加一块，免得面板变高。
  function browserHint() {
    if (status?.browserAutoOpenCapped || !status?.browserLoginAvailable || !status.browserPrimary || status.browserUsed) return '';
    if (!status.defaultBrowser) return t('默认浏览器里登过 w3 的点一下就好；没登过就在默认浏览器里输密码，登好自动回到 HUB-H');
    return t('{0} 里登过 w3 的点一下就好；没登过就在 {0} 里输密码，登好自动回到 HUB-H', browserNameText());
  }

  // 「手动登录」（2026-12-17 产品负责人：w3 那一行永远在、永远能点）：每个状态都在按钮区下方放一个描边次按钮「手动登录 ↗」（与「重新确认」同级，2026-12-17 总负责人定），
  // 点了用默认浏览器打开 w3 登录页（主进程 w3-login:manual：正在登录就先停掉那次再重开）。
  // 已经有「手动登录」的（未登录的成对按钮）不重复放；按钮在第二行的（w3-row-pair）接在末尾。
  function wrow(icon, cls, name, st, stCls, detail, detailCls, act, extraCls = '') {
    if (/data-w3="manual"/.test(act || '') || (status?.browserAutoOpenCapped && /data-w3="login-edge"/.test(act || ''))) return row(icon, cls, name, st, stCls, detail, detailCls, act, extraCls);
    const manualLabel = status?.browserAutoOpenCapped ? t('软件内登录') : t('手动登录');
    const manual = `<button type="button" class="w3-btn sec w3-manual" data-w3="manual">${esc(manualLabel)}</button>`;
    if (/w3-row-pair/.test(extraCls)) return row(icon, cls, name, st, stCls, detail, detailCls, (act || '') + manual, extraCls);
    return row(icon, cls, name, st, stCls, detail, detailCls, act ? `<span class="w3-act-main">${act}</span>${manual}` : manual, (extraCls ? extraCls + ' ' : '') + 'w3-stack');
  }
  function rowW3() {
    const s = status, k = tone();
    // Edge 管道不可用（2026-12-17 总负责人抽查定）：照样给「手动登录」开默认浏览器；登好的凭据暂存内存，修好后点「重新确认」再写进。
    // 管道仍不可用时，取消、超时、浏览器没登成也按这一套给按钮（普通的「登录 w3 / 浏览器登录 / 重试」此时点了无效，复审 r5 P1-3）。
    if (!s.enabled && (s.reason === 'pipe-unsupported' || (s.pipeUnsupported && s.state !== 'logging-in'))) {
      if (s.pipeHandoff) return row('w3', 'w3', t('w3 单点登录'), s.paused ? t('已退出') : t('不可用'), 'warn',
        s.paused ? t('已暂停自动登录，重新登录后才能使用 Edge 登录资料') : W.reasonText('pipe-unsupported', s, t), '',
        s.edgeClosing ? '' : (s.paused ? '' : btn('manual', t('手动登录'), 'pri w3-ext', t('打开中'))) + btn('login', t('重试单点登录'), 'ghost', t('打开中')), 'w3-row-pair');
      if (s.parked) return wrow('w3', 'w3', t('w3 单点登录'), t('待确认'), 'warn', t(PIPE_PARKED), '', btn('check', t('重新确认'), 'pri', t('确认中')));
      const own = s.reason && s.reason !== 'pipe-unsupported' ? W.reasonText(s.reason, s, t) + '。' : '';
      return wrow('w3', 'w3', t('w3 单点登录'), t('待确认'), 'warn', own + W.reasonText('pipe-unsupported', s, t), '', '');
    }
    if (s.state === 'logging-in') {
      const detail = /^waiting-/.test(s.reason) ? W.reasonText(s.reason, s, t)
        : s.reason === 'network' ? t('门户暂时打不开，请在 Edge 窗口刷新重试')
        : s.reason === 'opening-edge' ? t('正在打开 Edge · 已用 {0} 秒', secs(s.busySince))
          : s.reason === 'manual-switching' ? t('正在停下当前这次登录，马上打开默认浏览器…')
          : s.reason === 'xgate-trying' ? t('正在免密登录 · 已用 {0} 秒', secs(s.busySince))
          : s.reason === 'browser-waiting' || s.reason === 'browser-still-waiting' ? (s.defaultBrowser ? t('请在 {0} 里完成 w3 登录，登好会自动回到 HUB-H · 已用 {1} 秒', browserNameText(), secs(s.busySince)) : t('请在浏览器里完成 w3 登录，登好会自动回到 HUB-H · 已用 {0} 秒', secs(s.busySince)))
            : s.reason === 'browser-importing' ? t('浏览器已登录，正在确认 · 已用 {0} 秒', secs(s.busySince))
          : t('在弹出的 Edge 窗口里完成 · 已用 {0} 秒', secs(s.busySince));
      // 「手动登录」遇到 Edge 不可用（2026-12-17 总负责人定）：照样开了默认浏览器，这一行同时给原因、修复按钮和「修好后点重新确认」。
      if (s.edgeBlock) {
        const fix = s.edgeBlock === 'edge-compat' && s.compatWhere !== 'hklm' ? btn('fix-edge-compat', t('一键取消'), 'pri', t('处理中')) : '';
        return wrow('w3', 'w3', t('w3 单点登录'), t('正在登录…'), 'run', t('{0}，HUB-H 暂时用不了 Edge。浏览器里照常登录，修好后点「重新确认」', blockShort(s.edgeBlock)), 'warn', fix + btn('cancel', t('取消'), 'sec', t('取消中')));
      }
      // 等默认浏览器回传时给「浏览器登录」：改开 HUB-H 的 Edge 窗口（链的下一步），Chrome 卡住时随时换。
      const toEdge = (s.reason === 'browser-waiting' || s.reason === 'browser-still-waiting') && s.chain?.nextStep === 'edge' ? btn('advance', t('浏览器登录'), 'ghost', t('切换中')) : '';
      return wrow('w3', 'w3', t('w3 单点登录'), t('正在登录…'), 'run', detail, '', toEdge + btn('cancel', t('取消'), 'sec', t('取消中')), toEdge ? 'w3-row-pair' : '');
    }
    if (s.state === 'checking' || busy.check) return wrow('w3', 'w3', t('w3 单点登录'), t('检查中…'), 'run', t('正在后台确认登录 · 已用 {0} 秒', secs(s.busySince || busy.check)), '', btn('login', t('登录 w3'), 'pri', t('打开中')));
    if (s.bgChecking && k !== 'ok') return wrow('w3', 'w3', t('w3 单点登录'), t('确认中…'), 'run', t('正在后台确认登录，不用等'), '', btn('login', t('登录 w3'), 'pri', t('打开中')));
    if (k === 'ok') return wrow('w3', 'w3', t('w3 单点登录'), t('已登录'), 'ok', t('上次确认 {0} · 门户、会议室、考勤、内源共用这一次', hhmm(s.lastConfirmedAt)), '', btn('check', t('重新确认'), 'ghost', t('确认中')));
    if (s.state === 'ok') return wrow('w3', 'w3', t('w3 单点登录'), t('可能快失效'), 'warn', t('上次确认 {0}，已过 {1} 小时', hhmm(s.lastConfirmedAt), Math.floor((Date.now() - s.lastConfirmedAt) / 3600000)), '', btn('check', t('重新确认'), 'pri', t('确认中')));
    const reason = W.reasonText(s.reason, s, t);
    if (s.parked && !EDGE_BLOCK.has(s.reason)) {
      return wrow('w3', 'w3', t('w3 单点登录'), t('待确认'), 'warn', t('浏览器里已登好，点「重新确认」把登录结果带回 HUB-H'), '', btn('check', t('重新确认'), 'pri', t('确认中')));
    }
    if (s.state === 'error' && s.parked && EDGE_BLOCK.has(s.reason)) {
      const fix = s.reason === 'edge-compat' && !(s.compatWhere ? s.compatWhere === 'hklm' : !!compatFix?.needsAdmin) ? btn('fix-edge-compat', t('一键取消'), 'pri', t('处理中')) : '';
      return wrow('w3', 'w3', t('w3 单点登录'), t('待确认'), 'warn', t('浏览器里已登好；{0}，修好后点「重新确认」，不用再登一次', blockShort(s.reason)), '', fix + btn('check', t('重新确认'), fix ? 'sec' : 'pri', t('确认中')));
    }
    if (s.state === 'error') {
      // Edge 带兼容性设置（如以管理员身份运行）：给「一键取消」（清掉当前用户下 Edge 的兼容性设置）；整台电脑的设置要管理员，改说手动步骤。
      if (s.reason === 'edge-compat') {
        // 设置在整台电脑（主进程带 compatWhere=hklm，或一键取消回报 needsAdmin）：只给手动步骤 +「重试」；
        // 一键取消失败：说清原因，按钮变「重试」再清一次；其余：「一键取消」。
        // 以主进程这次检测到的位置为准；主进程没给时才看上次一键取消的回报。
        const needsAdmin = s.compatWhere ? s.compatWhere === 'hklm' : !!compatFix?.needsAdmin;
        if (needsAdmin) return wrow('w3', 'w3', t('w3 单点登录'), t('待确认'), 'warn', t('这是整台电脑的设置，需要管理员：Edge 图标右键 → 属性 → 兼容性 → 更改所有用户的设置，取消其中的勾选（如「以管理员身份运行此程序」）后点重试'), '', btn('login', t('重试'), 'pri', t('打开中')));
        if (compatFix && !compatFix.ok && !compatFix.needsAdmin) return wrow('w3', 'w3', t('w3 单点登录'), t('待确认'), 'warn', t('没能清除：{0}', compatFix.error || t('原因未知')), '',
          compatFix.noSetting ? btn('login', t('重试'), 'pri', t('打开中')) : btn('fix-edge-compat', t('重试'), 'pri', t('处理中')));
        return wrow('w3', 'w3', t('w3 单点登录'), t('待确认'), 'warn', reason, '', btn('fix-edge-compat', t('一键取消'), 'pri', t('处理中')));
      }
      const retry = s.reason === 'low-memory'
        ? (s.retryAction === 'login' ? btn('login', t('重试'), 'pri', t('打开中')) : btn('check', t('重试'), 'pri', t('确认中')))
        : btn('check', t('重试'), 'ghost', t('确认中')) + btn('login', t('登录 w3'), 'pri', t('打开中'));
      return wrow('w3', 'w3', t('w3 单点登录'), t('待确认'), 'warn', W.errorDetail(s, reason, whenOf, t) || t('还没确认登录状态'), '', retry);
    }
    if (s.state === 'unknown') return wrow('w3', 'w3', t('w3 单点登录'), t('待确认'), '', t('还没确认登录状态'), '', btn('check', t('检查'), 'ghost', t('确认中')) + btn('login', t('登录 w3'), 'pri', t('打开中')));
    const failed = s.reason === 'cancelled' || s.reason === 'timeout';
    if (s.browserLoginAvailable) {
      return wrow('w3', 'w3', t('w3 单点登录'), s.reason === 'expired' ? t('已失效') : t('未登录'), s.reason === 'expired' ? 'warn' : '',
        (['', 'not-logged-in', 'expired'].includes(s.reason || '') && browserHint()) || reason || t('登录一次，门户、会议室、考勤、内源都能用'), '', loginPair(), 'w3-row-pair');
    }
    return wrow('w3', 'w3', t('w3 单点登录'), s.reason === 'expired' ? t('已失效') : t('未登录'), s.reason === 'expired' ? 'warn' : '',
      reason || t('登录一次，门户、会议室、考勤、内源都能用'), '', btn('login', failed ? t('重试') : s.reason === 'expired' ? t('重新登录') : t('登录 w3'), 'pri', t('打开中')));
  }

  function rowOpenx() {
    const s = status, n = Number(s.openxPending) || 0;
    if (s.openxReconciling) return row(t('源'), 'src', t('内源'), t('补记中…'), 'run', t('正在补记 {0} 次下载', n), '', '');
    if (s.pipeHandoff) return row(t('源'), 'src', t('内源'), t('单点登录不可用'), 'warn', n ? t('有 {0} 次下载未记账', n) : '', '', '');
    if (tone() === 'ok') return row(t('源'), 'src', t('内源'), t('可用'), 'ok', n ? t('有 {0} 次下载未记账，正在自动补记', n) : t('随 w3 自动登录 · 更新与下载正常'), n ? 'warn' : '', '');
    const detail = n ? t('有 {0} 次下载未记账，登录后自动补记', n) : t('随 w3 自动登录，不用单独登');
    const act = !s.enabled || s.state === 'logging-in' || s.state === 'checking' ? '' : btn('login', t('随 w3 登录'), 'sec', t('打开中'));
    return row(t('源'), 'src', t('内源'), s.reason === 'expired' ? t('登录失效') : t('等 w3 登录'), s.reason === 'expired' ? 'warn' : '', detail, n ? 'warn' : '', act);
  }

  function welinkLoginBox(d, view) {
    if (!side.welinkOn || view?.kind === 'missing') return '';
    const f = d?.loginFlow || null;
    const busyStart = busy['fix-welink'] || busy['welink-retry'] || busy['welink-clean'] || 0;
    const busyLogin = !!busyStart;
    if (welinkCollapsed && !busyLogin) return '';
    // 手动扫码点下即有进度反馈；一旦二维码到达立刻展示，不等外层 IPC 返回。
    if (busyLogin && (!f || f.state === 'ok' || (f.state === 'waiting' && !f.qr && !f.garbled && f.progress?.phase !== 'waiting' && f.progress?.phase !== 'scanned' && f.progress?.phase !== 'failed'))) {
      const label = f?.queued ? t('排队中，即将获取二维码…') : t('正在向 WeLink 要二维码…');
      return `<div class="w3-wl-box" data-wl-stage="requesting"><div class="w3-wl-line"><span class="w3-spin"></span><b>${esc(label)}</b><span class="w3-wl-sec">${esc(t('已用 {0} 秒', secs(busyStart)))}</span></div><div class="w3-wl-sub">${esc(t('一般几秒内出来，请稍候'))}</div></div>`;
    }
    if (!d) {
      if (welinkLocalErr) {
        const he = humanWelinkError(welinkLocalErr);
        const rawHtml = he.raw ? `<details class="w3-wl-raw"><summary>${esc(t('原始报错'))}</summary><pre>${esc(he.raw)}</pre></details>` : '';
        return `<div class="w3-wl-box" data-wl-stage="failed"><div class="w3-wl-qr-wrap"><div class="w3-wl-qr-info"><b>${esc(he.head || t('登录没成功，请重新获取二维码'))}</b><div class="w3-wl-sub">${esc(t('请点「重新获取二维码」再试'))}</div>${rawHtml}<div class="w3-wl-acts"><button type="button" class="w3-btn pri" data-w3="welink-retry">${esc(t('重新获取二维码'))}</button><button type="button" class="w3-btn ghost" data-w3="welink-collapse">${esc(t('收起'))}</button></div></div></div></div>`;
      }
      return '';
    }
    if (welinkSessionOpen && f?.state === 'ok' && view?.kind === 'online') {
      welinkLocalErr = '';
      return `<div class="w3-wl-box ok" data-wl-stage="ok"><div class="w3-wl-line"><b>✓ ${esc(t('WeLink 已连接'))}</b><button type="button" class="w3-btn ghost" data-w3="welink-collapse" style="margin-left:auto">${esc(t('收起'))}</button></div></div>`;
    }
    const activeFlow = f && ['waiting', 'finished', 'failed', 'external', 'verifying'].includes(f.state) && !(f.state === 'external' && view?.kind === 'online');
    if (!activeFlow) {
      if (welinkLocalErr && view?.kind !== 'online') {
        const he = humanWelinkError(welinkLocalErr);
        const rawHtml = he.raw ? `<details class="w3-wl-raw"><summary>${esc(t('原始报错'))}</summary><pre>${esc(he.raw)}</pre></details>` : '';
        return `<div class="w3-wl-box" data-wl-stage="failed"><div class="w3-wl-qr-wrap"><div class="w3-wl-qr-info"><b>${esc(he.head || t('登录没成功，请重新获取二维码'))}</b><div class="w3-wl-sub">${esc(t('请点「重新获取二维码」再试'))}</div>${rawHtml}<div class="w3-wl-acts"><button type="button" class="w3-btn pri" data-w3="welink-retry">${esc(t('重新获取二维码'))}</button>${btn('welink-cli', t('命令行窗口登录'), 'sec', t('正在打开'))}<button type="button" class="w3-btn ghost" data-w3="welink-collapse">${esc(t('收起'))}</button></div></div></div></div>`;
      }
      return '';
    }
    if (f.state === 'external') {
      return `<div class="w3-wl-box" data-wl-stage="external"><div class="w3-wl-sub">${esc(t('已在命令行窗口里启动 WeLink 登录，扫完后点「检查」。'))}</div><div class="w3-wl-acts"><button type="button" class="w3-btn pri" data-w3="check-welink">${esc(t('检查'))}</button>${btn('welink-cli', t('重新打开命令行窗口'), 'sec', t('正在打开'))}<button type="button" class="w3-btn ghost" data-w3="welink-collapse">${esc(t('收起'))}</button></div></div>`;
    }
    if (f.state === 'verifying') {
      const v = verifyingText(f, { t });
      return `<div class="w3-wl-box" data-wl-stage="verifying"><div class="w3-wl-qr-wrap"><div class="w3-wl-qr-info"><b>${esc(v.title)}</b><div class="w3-wl-sub">${esc(v.detail)}</div><div class="w3-wl-acts"><button type="button" class="w3-btn sec" data-w3="welink-retry">${esc(t('重新扫码'))}</button><button type="button" class="w3-btn ghost" data-w3="welink-collapse">${esc(t('收起'))}</button></div></div></div></div>`;
    }
    const p = f.progress || {};
    const failed = f.state === 'failed' || p.phase === 'failed';
    const scanned = !failed && p.phase === 'scanned';
    // 旧码到期、Hub 正在自动换新码（service.renewLogin）：不算失败，也不用本人点。
    // 倒计时归零还没换上新码（CLI 慢）：旧码当作已作废，不再显示、不给存（Codex 审查 P1-3）。
    const expired = f.state === 'waiting' && !failed && !scanned && !!f.qr && Number(f.qrExpiresAt) > 0 && Date.now() >= Number(f.qrExpiresAt);
    const renewing = f.state === 'waiting' && !failed && !scanned && ((!!f.renewing && !f.qr) || expired);
    const noQrYet = f.state === 'waiting' && !failed && !scanned && !renewing && !f.qr && !f.garbled && p.phase !== 'waiting';
    let qrHtml = '';
    if (!failed && !scanned && !renewing) {
      if (f.qr?.kind === 'blocks' || f.qr?.kind === 'data') qrHtml = `<img class="w3-wl-qr" src="${esc(f.qr.value)}" alt="WeLink 登录二维码">`;
      else if (f.qr?.kind === 'file') qrHtml = `<img class="w3-wl-qr" src="${esc('file:///' + String(f.qr.value).replace(/\\/g, '/'))}" alt="WeLink 登录二维码">`;
    }
    const cause = failed ? f.cause : null;
    const he = failed ? humanWelinkError(cause ? cause.title : f.error || (p.phase === 'failed' ? t('登录工具报错了，正在查原因…') : '')) : { head: '', raw: '' };
    const elapsedSec = p.phase === 'waiting' ? (Number(p.elapsed) || 0) : secs(f.startedAt || Date.now());
    const left = qrHtml && Number(f.qrExpiresAt) ? Math.max(0, Math.round((Number(f.qrExpiresAt) - Date.now()) / 1000)) : null;
    const head = failed ? (cause?.id === 'qr-idle' ? cause.title : cause ? t('登录没成功：{0}', cause.title) : (he.head || t('登录没成功，请重新获取二维码')))
      : scanned ? t('已扫码，正在登录…')
      : renewing ? t('二维码到期，正在换新码…')
      : f.state === 'finished' ? t('正在核对登录状态…')
      : f.queued ? t('排队中，即将获取二维码…')
      : noQrYet ? t('正在向 WeLink 要二维码…')
      : f.garbled || (!f.qr && p.phase === 'waiting') ? t('二维码显示异常，请用浏览器打开链接')
      : t('用手机 WeLink 扫二维码');
    const sub = failed ? (cause?.next || t('确认本机 WeLink 桌面端已打开且登录同一账号后，点「重新获取二维码」再试'))
      : scanned ? t('请在手机上确认登录')
      : f.state === 'finished' ? t('登录命令已结束，马上完成确认')
      : renewing ? t('不用操作，几秒后出新码（第 {0} 张）', Number(f.round) || 2)
      : left !== null ? t('{0} 后自动换新码 · 扫完自动接上', `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`)
      : t('已用 {0} 秒 · 扫完自动接上', elapsedSec);
    const urlBtn = !scanned && !failed && !renewing && /^https:\/\//i.test(f.url || '') ? `<button type="button" class="w3-btn ghost" data-w3="welink-url">${esc(t('浏览器打开'))}</button>` : '';
    const needClean = failed && (cause?.action === 'relogin-clean' || d.auth?.state === 'account-mismatch');
    const retryBtn = failed
      ? (needClean
        ? `<button type="button" class="w3-btn pri" data-w3="welink-clean">${esc(t('清除旧登录并重新扫码'))}</button><button type="button" class="w3-btn sec" data-w3="welink-retry">${esc(t('重新获取二维码'))}</button>`
        : `<button type="button" class="w3-btn pri" data-w3="welink-retry">${esc(t('重新获取二维码'))}</button>`)
      : renewing ? ''
      : `<button type="button" class="w3-btn sec" data-w3="welink-retry">${esc(noQrYet ? t('重新获取二维码') : t('换一张码'))}</button>`;
    const cliBtn = (failed || noQrYet) ? btn('welink-cli', t('命令行窗口登录'), 'sec', t('正在打开')) : '';
    // 手机扫不了屏幕时：存成图片发到自己手机，在手机 WeLink 扫一扫里从相册识别。
    const canSave = QR_SAVE && !!qrHtml && (f.qr?.kind === 'blocks' || /^data:image\/png/i.test(f.qr?.value || '') || /\.png$/i.test(f.qr?.kind === 'file' ? f.qr.value : ''));
    const saveBtn = canSave ? btn('welink-save-qr', t('保存图片'), 'sec', t('保存中')) : '';
    const savedNow = canSave && welinkSaved && welinkSaved.qrAt === f.qrAt;
    const savedHtml = !canSave ? ''
      : welinkSaveErr ? `<div class="w3-wl-saved err">${esc(welinkSaveErr)}</div>`
      : savedNow ? `<div class="w3-wl-saved" title="${esc(welinkSaved.path)}">✓ ${esc(t('已存到「下载」：{0}', welinkSaved.name))}<button type="button" class="w3-wl-link" data-w3="welink-open-saved">${esc(t('打开文件夹'))}</button></div>`
      : welinkSaved ? `<div class="w3-wl-saved stale">${esc(t('已换新码，刚才存的图作废；需要时再存一次'))}</div>`
      : `<div class="w3-wl-tip">${esc(t('手机扫不了屏幕：保存图片发到自己手机，在 WeLink 扫一扫里从相册选图。码 5 分钟内有效，保存后尽快在手机上识别'))}</div>`;
    const rawHtml = he.raw ? `<details class="w3-wl-raw"><summary>${esc(t('原始报错'))}</summary><pre>${esc(he.raw)}</pre></details>` : '';
    return `<div class="w3-wl-box" data-wl-stage="${failed ? 'failed' : qrHtml ? 'qr' : 'waiting'}"><div class="w3-wl-qr-wrap">${qrHtml}<div class="w3-wl-qr-info"><b>${esc(head)}</b><div class="w3-wl-sub">${esc(sub)}</div>${rawHtml}<div class="w3-wl-acts">${retryBtn}${saveBtn}${cliBtn}${urlBtn}<button type="button" class="w3-btn ghost" data-w3="welink-collapse">${esc(t('收起'))}</button></div>${savedHtml}</div></div></div>`;
  }

  function rowWelink() {
    if (!side.welinkOn) return '';
    const d = side.welink;
    const busyStart = busy['fix-welink'] || busy['welink-retry'] || busy['welink-clean'] || 0;
    const busyLogin = !!busyStart;
    if (!d) {
      if (busyLogin) return row('W', 'wl', 'WeLink', t('登录中…'), 'run', t('正在获取二维码 · 已用 {0} 秒', secs(busyStart)), '', '') + welinkLoginBox(null, null);
      return row('W', 'wl', 'WeLink', t('待确认'), '', t('独立账号，不共用 w3 登录'), '', btn('check-welink', t('检查'), 'ghost', t('检查中')));
    }
    const v = welinkViewOf(d);
    const f = d.loginFlow;
    if (v?.kind === 'missing') {
      const installing = !!busy['install-welink'] || ['checking', 'downloading', 'verifying'].includes(d.cliInstall?.phase);
      const searching = d.cliSearch?.state === 'searching';
      const detail = installing ? t('正在安装 WeLink 命令行工具…') : searching ? t('正在查找 WeLink 命令行工具…') : t('未检测到 welink-cli，安装后可登录 WeLink');
      const act = installing ? '' : (d.cliInstallAvailable ? btn('install-welink', d.cliInstall?.phase === 'error' ? t('重试安装') : t('一键安装'), 'pri', t('安装中')) : '') + btn('check-welink', t('检查'), 'ghost', t('检查中'));
      return row('W', 'wl', 'WeLink', t('没装命令行工具'), installing || searching ? 'run' : 'warn', detail, '', act);
    }
    if (v?.kind === 'online' && !busyLogin && !(f && ['waiting', 'finished'].includes(f.state))) {
      return row('W', 'wl', 'WeLink', t('已连接'), 'ok', t('独立账号，不共用 w3 登录'), '', btn('check-welink', t('检查'), 'ghost', t('检查中')) + btn('fix-welink', t('重登'), 'ghost', t('登录中'))) + welinkLoginBox(d, v);
    }
    if (v?.kind === 'renewing' && !busyLogin && !(f && ['waiting', 'finished'].includes(f.state))) {
      return row('W', 'wl', 'WeLink', t('续期中'), 'run', t('正在自动续期，结果会显示在这里'), '', btn('fix-welink', t('登录 WeLink'), 'ghost', t('登录中')));
    }
    const running = busyLogin || (f && ['waiting', 'finished'].includes(f.state));
    const verifying = !running && f?.state === 'verifying';
    const stText = running ? t('登录中…') : verifying ? t('待核对') : t('要登录');
    const stCls = running ? 'run' : 'warn';
    const detail = running
      ? t('正在进行 WeLink 扫码登录 · 已用 {0} 秒', secs(f?.sessionStartedAt || f?.startedAt || busyStart || Date.now()))
      : d.auth?.state === 'account-mismatch' ? t('命令行账号与电脑 WeLink 不一致，需重新登录')
      : d.auth?.state === 'signed-out' ? t('已退出 WeLink 登录，需要时点此重新登录')
      : verifying ? verifyingText(f, { t }).title
      : t('独立账号，不共用 w3 登录');
    const cleanAttr = d.auth?.state === 'account-mismatch' ? '1' : '';
    // 收起后还在扫码：给「查看二维码」，直接展开当前这张码，不重新要码（Codex 审查 P1-4）。
    const act = running
      ? (welinkCollapsed ? `<button type="button" class="w3-btn pri" data-w3="welink-expand">${esc(t('查看二维码'))}</button>` : '') + btn('check-welink', t('检查'), 'ghost', t('检查中'))
      : btn('check-welink', t('检查'), 'ghost', t('检查中')) + `<button type="button" class="w3-btn pri" data-w3="fix-welink" data-clean="${cleanAttr}">${esc(t('登录 WeLink'))}</button>`;
    return row('W', 'wl', 'WeLink', stText, stCls, detail, '', act) + welinkLoginBox(d, v);
  }

  function rowCodeagent() {
    if (busy['fix-ca']) return row('C', 'ca', 'CodeAgent', t('修复中…'), 'run', t('正在打开 CodeAgent 自己的登录 · 已用 {0} 秒', secs(busy['fix-ca'])), '', '');
    const p = side.codeagent;
    if (!p) return row('C', 'ca', 'CodeAgent', t('待确认'), '', t('独立账号，不共用 w3 登录'), '', btn('check-ca', t('检查'), 'ghost', t('检查中')));
    if (p.state === 'ready') return row('C', 'ca', 'CodeAgent', t('可用'), 'ok', t('独立账号，不共用 w3 登录'), '', btn('check-ca', t('检查'), 'ghost', t('检查中')));
    const label = p.state === 'expired' ? t('登录过期') : p.state === 'unreadable' ? t('读不到登录信息') : t('未登录');
    return row('C', 'ca', 'CodeAgent', label, 'warn', t('独立账号 · 一键修会打开 CodeAgent 自己的登录'), '', `<button type="button" class="w3-btn pri" data-w3="fix-ca">${esc(t('一键修'))}</button>`);
  }

  function xgateBlock() {
    const x = status.xgate;
    const line = x === 'on' ? t('免密：已开启（自动识别）')
      : x === 'off' ? t('免密：xGate 在运行，但没打开 W3 免密登录')
        : x === 'no-xgate' ? t('免密：没检测到 xGate 在运行')
          : t('免密：未确认（下次登录失效时自动识别）');
    if (x === 'on') return `<div class="w3-xgate ok">✓ ${esc(line)}</div>`;
    // 确认没开免密，或这次是手动输密码登上的（免密结论常停在「未确认」）：步骤默认展开（实测 m4 P2-1）。
    const open = stepsOpen === null ? (x === 'off' || x === 'no-xgate' || status.lastMethod === 'manual') : stepsOpen;
    return `<div class="w3-xgate"><div class="w3-xgate-line">${esc(line)}</div>
      <button type="button" class="w3-howto" data-w3="steps" aria-expanded="${open}">${open ? '▾' : '▸'} ${esc(t('如何开启 xGate 免密（4 步）'))}</button>
      ${open ? `<ol class="w3-steps">
        <li>${esc(t('打开电脑右下角托盘里的 xGate 客户端'))}</li>
        <li>${esc(t('进入 xGate → 安全服务 → W3 免密登录'))}</li>
        <li>${esc(t('点「环境验证」，按提示输一次 w3 密码，完成开启'))}</li>
        <li>${esc(t('回到 HUB-H 点「登录 w3」，以后会自动登好，不用输密码'))}</li></ol>` : ''}</div>`;
  }

  function renderPanel() {
    if (!panel || (!status && !welinkOnly)) return;
    ensureWelinkStyle();
    const r = pill?.getBoundingClientRect();
    if (r) { panel.style.top = `${Math.round(r.bottom + 8)}px`; panel.style.right = `${Math.max(12, Math.round(window.innerWidth - r.right))}px`; }
    else { panel.style.top = '44px'; panel.style.right = '16px'; }
    const focusKey = document.activeElement && panel.contains(document.activeElement) ? document.activeElement.dataset.w3 : '';
    const wlHtml = rowWelink();
    panel.classList.toggle('w3-wl-open', wlHtml.includes('w3-wl-box'));
    if (!status || welinkOnly) {
      panel.innerHTML = `<div class="w3-head"><div class="w3-grow"><h2>${esc(t('登录状态'))}</h2><p>${esc(t('WeLink 登录、重登与检查都在这里完成'))}</p></div><button type="button" class="w3-x" data-w3="close" aria-label="${esc(t('关闭'))}">×</button></div>${wlHtml}`;
      if (focusKey) panel.querySelector(`[data-w3="${focusKey}"]`)?.focus();
      return;
    }
    const canLogout = W.canLogout(status);
    const logoutBtn = !canLogout ? '' : busy.logout ? btn('logout', '', 'danger', t('退出中'))
      : `<button type="button" class="w3-btn danger" data-w3="logout" title="${esc(t('只退出 HUB-H 里的登录并暂停自动登录，不影响你的浏览器'))}">${esc(confirmLogout > Date.now() ? t('再点一次确认退出') : status.logoutIncomplete ? t('重试退出') : t('退出 w3 登录'))}</button>`;
    panel.innerHTML = `<div class="w3-head"><div class="w3-grow"><h2>${esc(t('登录状态'))}</h2><p>${esc(status.pipeHandoff ? t('WeLink、CodeAgent 是独立账号') : t('w3 登录一次，门户、会议室、考勤、内源共用；WeLink、CodeAgent 是独立账号'))}</p>${!status.pipeHandoff && status.xgate !== 'on' ? `<b class="w3-promo">${esc(t('开启 xGate 免密：以后不用再输密码，Hub 自动保持登录'))}</b>` : ''}</div><button type="button" class="w3-x" data-w3="close" aria-label="${esc(t('关闭'))}">×</button></div>
      ${rowW3()}${rowOpenx()}${wlHtml}${rowCodeagent()}
      <div class="w3-bottom">
        ${status.pipeHandoff ? '' : `
        <div class="w3-toggle"><div class="w3-grow">${esc(t('用到 w3 时自动确认登录'))}<small>${esc(t('只在打开相关页面或取数时确认，登录未过期不开浏览器；失效了只把右上角变灰'))}</small></div><button type="button" class="w3-switch" role="switch" aria-checked="${status.silentCheck ? 'true' : 'false'}" data-w3="silent" aria-label="${esc(t('用到 w3 时自动确认登录'))}"></button></div>
        ${status.browserLoginAvailable ? `<div class="w3-toggle"><div class="w3-grow">${esc(t('用日常浏览器登录'))}<small>${esc(t('打开后，各功能里点「登录」时先在你常用的浏览器里登，已登录秒过；关着用 HUB-H 打开的 Edge 窗口'))}</small></div><button type="button" class="w3-switch" role="switch" aria-checked="${status.browserLogin === true ? 'true' : 'false'}" data-w3="browser-login" aria-label="${esc(t('用日常浏览器登录'))}"></button></div>` : ''}
        ${xgateBlock()}`}
        <div class="w3-foot"><span class="w3-lock" aria-hidden="true">🔒</span><span class="w3-grow">${esc(busy.logout ? t('退出中') : status.logoutIncomplete ? t('退出没完成：登录资料正被占用（可能会议室正在预订），稍后再点一次') : t('HUB-H 不接触你的密码，登录在公司官方页面完成'))}</span>${logoutBtn}</div>
      </div>`;
    if (focusKey) panel.querySelector(`[data-w3="${focusKey}"]`)?.focus();
  }

  function markJustOpened() { justOpened = true; setTimeout(() => { justOpened = false; }, 0); }
  function openPanel({ skipW3Check = false } = {}) {
    markJustOpened();
    if (panel) return;
    closeCard();
    void refresh(); // 取最新状态：默认浏览器改了，按钮名字跟着变（复审 Codex r2 P1-1）
    ensureWelinkStyle();
    panel = document.createElement('div');
    panel.className = 'w3-panel'; panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', t('登录状态'));
    panel.addEventListener('click', onPanelClick);
    document.body.appendChild(panel);
    pill?.setAttribute('aria-expanded', 'true');
    renderPanel();
    void refreshSide();
    // 不再定时巡检（2026-12-10）：打开面板按需确认一次（Cookie 未过期不开浏览器，主进程判断）；
    // 「自动确认」关掉时沿用原来的面板检查（压测 C3）；正在查或已暂停时不查。
    if (!skipW3Check && status && !status.pipeHandoff && !status.paused && !['checking', 'logging-in'].includes(status.state)) {
      if (status.silentCheck) ipcRenderer.invoke('w3-login:ensure', { page: 'panel' }).catch(() => {});
      else ipcRenderer.invoke('w3-login:check', { reason: 'panel' }).catch(() => {});
    }
  }
  function closePanel() {
    if (!panel) return;
    panel.remove(); panel = null; confirmLogout = 0; welinkOnly = false;
    // 关面板即结束这次「登录会话」：已登好的不再在下次打开时重现「已连接」条；扫码还在进行中的保留，重开仍接着显示二维码。
    if (!welinkFlowBusy(side.welink)) welinkSessionOpen = false;
    welinkLocalErr = '';
    syncWelinkPoll();
    syncTicker();
    pill?.setAttribute('aria-expanded', 'false');
  }
  async function startWelinkLogin({ clean = false, restart = false } = {}) {
    welinkCollapsed = false;
    welinkSessionOpen = true;
    welinkLocalErr = '';
    welinkSaved = null; welinkSaveErr = '';
    const prevFlow = side.welink?.loginFlow;
    if (side.welink && (restart || clean || !prevFlow || ['failed', 'ok', 'verifying'].includes(prevFlow.state) || prevFlow.progress?.phase === 'failed')) {
      side.welink = { ...side.welink, loginFlow: null };
    }
    const key = clean ? 'welink-clean' : restart ? 'welink-retry' : 'fix-welink';
    await run(key, async () => {
      try {
        const res = await ipcRenderer.invoke('company-assistant:login', { clean: !!clean, restart: !!restart });
        if (res && res.ok === false && res.error) welinkLocalErr = String(res.error);
      } catch (err) {
        welinkLocalErr = String(err?.message || err || '启动 WeLink 登录失败');
      }
      await refreshSide();
    });
  }
  async function openWelinkLogin({ clean = false, restart = false, focusOnly = false } = {}) {
    welinkCollapsed = false;
    welinkSessionOpen = true;
    side.welinkOn = true;
    if (!status || (!status.enabled && status.reason !== 'pipe-unsupported' && !status.pipeUnsupported)) welinkOnly = true;
    openPanel({ skipW3Check: true });
    if (!focusOnly && side.welink?.cliFound !== false) await startWelinkLogin({ clean, restart });
    else await refreshSide();
  }

  async function run(key, fn) {
    if (busy[key]) return;
    busy[key] = Date.now(); render();
    try { await fn(); } catch { /* 结果以主进程推送的状态为准 */ } finally { delete busy[key]; await refresh(); }
  }

  function onPanelClick(ev) {
    // 面板内的点击不冒泡到 document：按钮重画后已不在页面里，否则会被当成「点了面板外面」而关掉面板。
    ev.stopPropagation();
    const b = ev.target.closest('[data-w3]');
    if (!b || b.disabled) return;
    const a = b.dataset.w3;
    if (a === 'close') return closePanel();
    if (a === 'steps') { stepsOpen = b.getAttribute('aria-expanded') !== 'true'; return renderPanel(); }
    if (a === 'login') return run('login', () => ipcRenderer.invoke('w3-login:login'));
    if (a === 'login-browser') return run('login-browser', () => ipcRenderer.invoke('w3-login:login', { via: 'browser' }));
    // 「手动登录」不进 busy（不变灰、不禁用，永远能点）：主进程立刻推「正在打开默认浏览器」，重复点 = 重开一次。
    // 管道不可用但默认浏览器能用：照常走手动登录（凭据暂存，2026-12-17 总负责人抽查定）；连默认浏览器也用不了时就地弹卡说清原因，不让按钮「点了没反应」（复审 Antigravity P1-2）。
    if (a === 'manual' && !status?.enabled && !status?.pipeUnsupported) { closePanel(); showCard({ ...status, state: 'error', reason: status?.reason || 'pipe-unsupported' }); return; }
    if (a === 'manual') { ipcRenderer.invoke('w3-login:manual').catch(() => {}).finally(() => refresh()); return; } // 不用 IPC 回复覆盖状态：期间可能已推送更新的终态（复审 Codex P0-1）
    if (a === 'login-edge') return run('login-edge', () => ipcRenderer.invoke('w3-login:login', { via: 'edge' }));
    if (a === 'advance') return run('advance', () => ipcRenderer.invoke('w3-login:advance'));
    if (a === 'fix-edge-compat') return run('fix-edge-compat', async () => {
      let r = null;
      try { r = await ipcRenderer.invoke('w3-login:fix-edge-compat'); } catch (e) { r = { ok: false, error: e?.message }; }
      compatFix = r && typeof r === 'object' ? r : { ok: false };
      if (r?.status) status = r.status;
    });
    if (a === 'cancel') return run('cancel', () => ipcRenderer.invoke('w3-login:cancel'));
    if (a === 'check') return run('check', () => ipcRenderer.invoke('w3-login:check', { reason: 'user' }));
    if (a === 'silent') return run('silent', () => ipcRenderer.invoke('w3-login:set-silent', { on: !status.silentCheck }));
    if (a === 'browser-login') return run('browser-login', () => ipcRenderer.invoke('w3-login:set-browser-login', { on: status.browserLogin !== true }));
    if (a === 'logout') {
      if (confirmLogout < Date.now()) { confirmLogout = Date.now() + 4000; renderPanel(); setTimeout(renderPanel, 4100); return; }
      confirmLogout = 0;
      // 资料正被会议室预订占着时删不掉：如实说「没完成」，不假装已退出（复审 Codex ④）。
      return run('logout', () => ipcRenderer.invoke('w3-login:logout'));
    }
    if (a === 'check-welink') return run('check-welink', async () => { await ipcRenderer.invoke('company-assistant:refresh').catch(() => {}); await refreshSide(); });
    if (a === 'check-ca') return run('check-ca', refreshSide);
    if (a === 'fix-welink') return startWelinkLogin({ clean: b.dataset.clean === '1', restart: side.welink?.auth?.state === 'online' || side.welink?.loginFlow?.state === 'failed' });
    if (a === 'welink-clean') return startWelinkLogin({ clean: true });
    if (a === 'welink-retry') return startWelinkLogin({ restart: true });
    if (a === 'welink-cli') return run('welink-cli', async () => { welinkCollapsed = false; await ipcRenderer.invoke('company-assistant:login-cli'); await refreshSide(); });
    if (a === 'welink-save-qr') return run('welink-save-qr', async () => {
      welinkSaveErr = '';
      let r = null;
      try { r = await ipcRenderer.invoke('company-assistant:save-login-qr'); } catch (e) { r = { ok: false, error: e?.message }; }
      if (r?.ok && r.path) welinkSaved = { path: r.path, name: r.name, qrAt: r.qrAt };
      else { welinkSaved = null; welinkSaveErr = t('没存上：{0}', r?.error || t('请重试')); }
      await refreshSide();
    });
    if (a === 'welink-open-saved') { if (welinkSaved?.path) require('electron').shell.showItemInFolder(welinkSaved.path); return; }
    if (a === 'welink-url') { const url = side.welink?.loginFlow?.url || ''; if (/^https:\/\//i.test(url)) void require('electron').shell.openExternal(url); return; }
    if (a === 'install-welink') return run('install-welink', async () => { await ipcRenderer.invoke('company-assistant:install-cli'); await refreshSide(); });
    if (a === 'welink-expand') { welinkCollapsed = false; welinkSessionOpen = true; renderPanel(); syncWelinkPoll(); return; }
    if (a === 'welink-collapse') { welinkCollapsed = true; welinkSessionOpen = false; renderPanel(); return; }
    if (a === 'fix-ca') return run('fix-ca', async () => { await ipcRenderer.invoke('codeagent-pool:personal-login'); await refreshSide(); });
  }

  document.addEventListener('click', ev => { if (justOpened) return; if (panel && !panel.contains(ev.target) && ev.target !== pill && !pill?.contains(ev.target)) closePanel(); });
  document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && panel) closePanel(); });
  window.addEventListener('resize', () => renderPanel());

  ipcRenderer.on('w3-login:state', (_e, next) => {
    const prev = status;
    status = next;
    // 离开这个状态、或重新检测进入这个状态（新的一次启动），都清掉上次一键取消的结果
    // 后台静默检查不经过 checking，只看 bgChecking 由真变假（新一轮检测结束）也清（实测 m5 P2-1）
    if (next?.reason !== 'edge-compat' || prev?.reason !== 'edge-compat' || (prev?.bgChecking && !next?.bgChecking)) compatFix = null;
    render();
    if (!(prev && prev.state === 'ok') && next && next.state === 'ok') flash(1);
    // 登录的终态：成功给一张 3 秒自动消失的小卡；失败、超时、取消给一张可关闭的小卡（原因 + 重试）。面板开着时由面板显示，不再弹卡。
    if (next && !panel && (prev?.state === 'logging-in' && next.state !== 'logging-in'
      || prev?.state === 'checking' && next.reason === 'low-memory')) showCard(next);
  });
  // 功能报「w3 未登录」时闪 3 下（会议室预订失败等），不弹窗。
  ipcRenderer.on('w3-login:attention', () => flash(3));
  ipcRenderer.on('company-assistant:changed', () => { if (panel) refreshSide(); });
  ipcRenderer.on('codeagent-pool:changed', () => { if (panel) refreshSide(); });
  i18n.onLanguageChange?.(() => render());
  // 「可能快失效」随时间变化：每分钟重画一次。
  setInterval(() => { if (status && !ticker) render(); }, 60000);

  refresh();
  window.__w3LoginPill = { refresh, openPanel, closePanel, openWelinkLogin, get status() { return status; } };
})();
