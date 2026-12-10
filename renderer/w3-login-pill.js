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
  const busy = {}; // 本地按钮忙碌：{ key: startedAt }
  const side = { welink: null, codeagent: null, welinkOn: false };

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
    if (side.welinkOn) { try { side.welink = await ipcRenderer.invoke('company-assistant:status'); } catch { side.welink = null; } }
    try { const r = await ipcRenderer.invoke('codeagent-pool:list'); side.codeagent = r && r.ok ? r.personal : null; } catch { side.codeagent = null; }
    renderPanel();
  }

  function pillLabel() {
    const s = status;
    if (s.state === 'logging-in') return t('正在登录 w3… {0} 秒', secs(s.busySince));
    if (s.state === 'checking') return t('正在确认 w3… {0} 秒', secs(s.busySince));
    const k = tone();
    if (k === 'ok') return t('w3 已登录');
    if (k === 'off') return t('w3 未登录');
    if (k === 'expired') return t('w3 已失效');
    return t('w3 待确认');
  }

  function ensurePill() {
    if (pill) return pill;
    pill = document.createElement('button');
    pill.type = 'button'; pill.id = 'w3-login-pill'; pill.className = 'w3-pill';
    pill.setAttribute('aria-haspopup', 'dialog');
    pill.innerHTML = '<span class="w3-pill-dot" aria-hidden="true"></span><span class="w3-pill-text"></span><span class="w3-pill-car" aria-hidden="true">▾</span>';
    pill.addEventListener('click', ev => { ev.stopPropagation(); panel ? closePanel() : openPanel(); });
    const anchor = document.getElementById('toolbar-window-controls');
    if (anchor) anchor.before(pill); else document.getElementById('app-toolbar')?.appendChild(pill);
    return pill;
  }

  function render() {
    if (!status || (!status.enabled && status.reason !== 'pipe-unsupported')) { pill?.remove(); pill = null; closePanel(); stopTicker(); return; }
    const p = ensurePill();
    p.dataset.tone = tone();
    p.dataset.short = 'w3';
    p.querySelector('.w3-pill-text').textContent = pillLabel();
    p.title = status.lastConfirmedAt ? t('上次确认 {0}', hhmm(status.lastConfirmedAt)) : t('点开查看登录状态');
    p.setAttribute('aria-expanded', panel ? 'true' : 'false');
    const anyBusy = status.state === 'checking' || status.state === 'logging-in' || Object.keys(busy).length;
    if (anyBusy) startTicker(); else stopTicker();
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
    const failText = compatAdmin ? t('这是整台电脑的设置，需要管理员：Edge 图标右键 → 属性 → 兼容性 → 更改所有用户的设置，取消其中的勾选（如「以管理员身份运行此程序」）后点重试') : (W.errorDetail(s, reason, whenOf, t) || t('这次没有登录上'));
    const failBtn = compat && !compatAdmin
      ? `<button type="button" class="w3-btn pri" data-w3c="fix">${esc(t('一键取消'))}</button>`
      : `<button type="button" class="w3-btn pri" data-w3c="retry">${esc(t('重试'))}</button>`;
    // 这次是手动输密码登上的、免密没确认开启：附一行推广 +「如何开启」（2026-12-08 定，推同事开 xGate 免密；审查 m6 P0-2）。
    const promo = ok && s.lastMethod === 'manual' && s.xgate !== 'on';
    card.innerHTML = ok
      ? `<span class="w3-card-text">${esc(t('w3 已登录，门户、会议室、考勤、内源都能用了'))}${promo ? `<b class="w3-promo">${esc(t('开启 xGate 免密：以后不用再输密码，Hub 自动保持登录'))}</b>` : ''}</span>${promo ? `<button type="button" class="w3-btn pri" data-w3c="howto">${esc(t('如何开启'))}</button>` : ''}<button type="button" class="w3-x" data-w3c="close" aria-label="${esc(t('关闭'))}">×</button>`
      : `<span class="w3-card-text">${esc(failText)}</span>${failBtn}<button type="button" class="w3-x" data-w3c="close" aria-label="${esc(t('关闭'))}">×</button>`;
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
  function row(icon, cls, name, st, stCls, detail, detailCls, act) {
    return `<div class="w3-row"><span class="w3-ico ${cls}">${esc(icon)}</span><div class="w3-row-main"><div class="w3-row-title">${esc(name)}<span class="w3-st ${stCls}">${stCls === 'run' ? '<span class="w3-spin"></span>' : ''}${esc(st)}</span></div><div class="w3-row-detail ${detailCls || ''}">${esc(detail)}</div></div><div class="w3-row-act">${act}</div></div>`;
  }

  function rowW3() {
    const s = status, k = tone();
    if (!s.enabled && s.reason === 'pipe-unsupported') return row('w3', 'w3', t('w3 单点登录'), t('待确认'), 'warn', t(W.reasonText(s.reason)), '', '');
    if (s.state === 'logging-in') {
      const detail = s.reason === 'network' ? t('门户暂时打不开，请在 Edge 窗口刷新重试')
        : s.reason === 'opening-edge' ? t('正在打开 Edge · 已用 {0} 秒', secs(s.busySince))
          : s.reason === 'xgate-trying' ? t('正在免密登录 · 已用 {0} 秒', secs(s.busySince))
          : s.reason === 'browser-waiting' || s.reason === 'browser-still-waiting' ? t('请在浏览器里完成 w3 登录，登好会自动回到 HUB-H · 已用 {0} 秒', secs(s.busySince))
            : s.reason === 'browser-importing' ? t('浏览器已登录，正在确认 · 已用 {0} 秒', secs(s.busySince))
          : t('在弹出的 Edge 窗口里完成 · 已用 {0} 秒', secs(s.busySince));
      return row('w3', 'w3', t('w3 单点登录'), t('正在登录…'), 'run', detail, '', btn('cancel', t('取消'), 'sec', t('取消中')));
    }
    if (s.state === 'checking' || busy.check) return row('w3', 'w3', t('w3 单点登录'), t('检查中…'), 'run', t('正在后台确认登录 · 已用 {0} 秒', secs(s.busySince || busy.check)), '', btn('login', t('登录 w3'), 'pri', t('打开中')));
    if (s.bgChecking && k !== 'ok') return row('w3', 'w3', t('w3 单点登录'), t('确认中…'), 'run', t('正在后台确认登录，不用等'), '', btn('login', t('登录 w3'), 'pri', t('打开中')));
    if (k === 'ok') return row('w3', 'w3', t('w3 单点登录'), t('已登录'), 'ok', t('上次确认 {0} · 门户、会议室、考勤、内源共用这一次', hhmm(s.lastConfirmedAt)), '', btn('check', t('重新确认'), 'ghost', t('确认中')));
    if (s.state === 'ok') return row('w3', 'w3', t('w3 单点登录'), t('可能快失效'), 'warn', t('上次确认 {0}，已过 {1} 小时', hhmm(s.lastConfirmedAt), Math.floor((Date.now() - s.lastConfirmedAt) / 3600000)), '', btn('check', t('重新确认'), 'pri', t('确认中')));
    const reason = W.reasonText(s.reason, s, t);
    if (s.state === 'error') {
      // Edge 带兼容性设置（如以管理员身份运行）：给「一键取消」（清掉当前用户下 Edge 的兼容性设置）；整台电脑的设置要管理员，改说手动步骤。
      if (s.reason === 'edge-compat') {
        // 设置在整台电脑（主进程带 compatWhere=hklm，或一键取消回报 needsAdmin）：只给手动步骤 +「重试」；
        // 一键取消失败：说清原因，按钮变「重试」再清一次；其余：「一键取消」。
        // 以主进程这次检测到的位置为准；主进程没给时才看上次一键取消的回报。
        const needsAdmin = s.compatWhere ? s.compatWhere === 'hklm' : !!compatFix?.needsAdmin;
        if (needsAdmin) return row('w3', 'w3', t('w3 单点登录'), t('待确认'), 'warn', t('这是整台电脑的设置，需要管理员：Edge 图标右键 → 属性 → 兼容性 → 更改所有用户的设置，取消其中的勾选（如「以管理员身份运行此程序」）后点重试'), '', btn('login', t('重试'), 'pri', t('打开中')));
        if (compatFix && !compatFix.ok && !compatFix.needsAdmin) return row('w3', 'w3', t('w3 单点登录'), t('待确认'), 'warn', t('没能清除：{0}', compatFix.error || t('原因未知')), '',
          compatFix.noSetting ? btn('login', t('重试'), 'pri', t('打开中')) : btn('fix-edge-compat', t('重试'), 'pri', t('处理中')));
        return row('w3', 'w3', t('w3 单点登录'), t('待确认'), 'warn', reason, '', btn('fix-edge-compat', t('一键取消'), 'pri', t('处理中')));
      }
      const retry = s.reason === 'low-memory'
        ? (s.retryAction === 'login' ? btn('login', t('重试'), 'pri', t('打开中')) : btn('check', t('重试'), 'pri', t('确认中')))
        : btn('check', t('重试'), 'ghost', t('确认中')) + btn('login', t('登录 w3'), 'pri', t('打开中'));
      return row('w3', 'w3', t('w3 单点登录'), t('待确认'), 'warn', W.errorDetail(s, reason, whenOf, t) || t('还没确认登录状态'), '', retry);
    }
    if (s.state === 'unknown') return row('w3', 'w3', t('w3 单点登录'), t('待确认'), '', t('还没确认登录状态'), '', btn('check', t('检查'), 'ghost', t('确认中')) + btn('login', t('登录 w3'), 'pri', t('打开中')));
    const failed = s.reason === 'cancelled' || s.reason === 'timeout';
    return row('w3', 'w3', t('w3 单点登录'), s.reason === 'expired' ? t('已失效') : t('未登录'), s.reason === 'expired' ? 'warn' : '',
      reason || t('登录一次，门户、会议室、考勤、内源都能用'), '', btn('login', failed ? t('重试') : s.reason === 'expired' ? t('重新登录') : t('登录 w3'), 'pri', t('打开中')));
  }

  function rowOpenx() {
    const s = status, n = Number(s.openxPending) || 0;
    if (s.openxReconciling) return row(t('源'), 'src', t('内源'), t('补记中…'), 'run', t('正在补记 {0} 次下载', n), '', '');
    if (tone() === 'ok') return row(t('源'), 'src', t('内源'), t('可用'), 'ok', n ? t('有 {0} 次下载未记账，正在自动补记', n) : t('随 w3 自动登录 · 更新与下载正常'), n ? 'warn' : '', '');
    const detail = n ? t('有 {0} 次下载未记账，登录后自动补记', n) : t('随 w3 自动登录，不用单独登');
    const act = !s.enabled || s.state === 'logging-in' || s.state === 'checking' ? '' : btn('login', t('随 w3 登录'), 'sec', t('打开中'));
    return row(t('源'), 'src', t('内源'), s.reason === 'expired' ? t('登录失效') : t('等 w3 登录'), s.reason === 'expired' ? 'warn' : '', detail, n ? 'warn' : '', act);
  }

  function rowWelink() {
    if (!side.welinkOn) return '';
    if (busy['fix-welink']) return row('W', 'wl', 'WeLink', t('修复中…'), 'run', t('正在打开 WeLink 自己的登录 · 已用 {0} 秒', secs(busy['fix-welink'])), '', '');
    const d = side.welink;
    if (!d) return row('W', 'wl', 'WeLink', t('待确认'), '', t('独立账号，不共用 w3 登录'), '', btn('check-welink', t('检查'), 'ghost', t('检查中')));
    let c = null;
    try { c = require('./company-assistant-connection.js').connectionState(d); } catch { c = null; }
    if (c?.kind === 'online') return row('W', 'wl', 'WeLink', t('已连接'), 'ok', t('独立账号，不共用 w3 登录'), '', btn('check-welink', t('检查'), 'ghost', t('检查中')));
    if (c?.kind === 'renewing') return row('W', 'wl', 'WeLink', t('续期中…'), 'run', t('正在自动续期，结果会显示在这里'), '', '');
    if (c?.kind === 'login') return row('W', 'wl', 'WeLink', t('连接断开'), 'warn', t('独立账号 · 一键修会打开 WeLink 自己的登录'), '', `<button type="button" class="w3-btn pri" data-w3="fix-welink" data-clean="${c.action === 'login-clean' ? '1' : ''}">${esc(t('一键修'))}</button>`);
    // c.title comes from the assistant page (Chinese only); map kinds to panel strings so English stays English.
    const note = c?.kind === 'searching' ? t('正在查找或安装 WeLink 连接工具') : c?.kind === 'unknown' ? t('连接尚未确认') : t('在助理页接入 WeLink 后显示');
    return row('W', 'wl', 'WeLink', t('未接入'), '', note, '', btn('check-welink', t('检查'), 'ghost', t('检查中')));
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
    if (!panel || !status) return;
    const r = pill?.getBoundingClientRect();
    if (r) { panel.style.top = `${Math.round(r.bottom + 8)}px`; panel.style.right = `${Math.max(12, Math.round(window.innerWidth - r.right))}px`; }
    const canLogout = W.canLogout(status);
    const logoutBtn = !canLogout ? '' : busy.logout ? btn('logout', '', 'danger', t('退出中'))
      : `<button type="button" class="w3-btn danger" data-w3="logout" title="${esc(t('只退出 HUB-H 里的登录并暂停自动登录，不影响你的浏览器'))}">${esc(confirmLogout > Date.now() ? t('再点一次确认退出') : status.logoutIncomplete ? t('重试退出') : t('退出 w3 登录'))}</button>`;
    const focusKey = document.activeElement && panel.contains(document.activeElement) ? document.activeElement.dataset.w3 : '';
    panel.innerHTML = `<div class="w3-head"><div class="w3-grow"><h2>${esc(t('登录状态'))}</h2><p>${esc(t('w3 登录一次，门户、会议室、考勤、内源共用；WeLink、CodeAgent 是独立账号'))}</p>${status.xgate !== 'on' ? `<b class="w3-promo">${esc(t('开启 xGate 免密：以后不用再输密码，Hub 自动保持登录'))}</b>` : ''}</div><button type="button" class="w3-x" data-w3="close" aria-label="${esc(t('关闭'))}">×</button></div>
      ${rowW3()}${rowOpenx()}${rowWelink()}${rowCodeagent()}
      <div class="w3-bottom">
        <div class="w3-toggle"><div class="w3-grow">${esc(t('用到 w3 时自动确认登录'))}<small>${esc(t('只在打开相关页面或取数时确认，登录未过期不开浏览器；失效了只把右上角变灰'))}</small></div><button type="button" class="w3-switch" role="switch" aria-checked="${status.silentCheck ? 'true' : 'false'}" data-w3="silent" aria-label="${esc(t('用到 w3 时自动确认登录'))}"></button></div>
        ${status.browserLoginAvailable ? `<div class="w3-toggle"><div class="w3-grow">${esc(t('用日常浏览器登录'))}<b class="w3-new">${esc(t('新'))}</b><small>${esc(t('打开后点「登录 w3」时在你常用的浏览器里登，已登录秒过；关着用 HUB-H 打开的 Edge 小窗'))}</small></div><button type="button" class="w3-switch" role="switch" aria-checked="${status.browserLogin === true ? 'true' : 'false'}" data-w3="browser-login" aria-label="${esc(t('用日常浏览器登录'))}"></button></div>` : ''}
        ${xgateBlock()}
        <div class="w3-foot"><span class="w3-lock" aria-hidden="true">🔒</span><span class="w3-grow">${esc(busy.logout ? t('退出中') : status.logoutIncomplete ? t('退出没完成：登录资料正被占用（可能会议室正在预订），稍后再点一次') : t('HUB-H 不接触你的密码，登录在公司官方页面完成'))}</span>${logoutBtn}</div>
      </div>`;
    if (focusKey) panel.querySelector(`[data-w3="${focusKey}"]`)?.focus();
  }

  function openPanel() {
    if (panel) return;
    closeCard();
    panel = document.createElement('div');
    panel.className = 'w3-panel'; panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', t('登录状态'));
    panel.addEventListener('click', onPanelClick);
    document.body.appendChild(panel);
    pill?.setAttribute('aria-expanded', 'true');
    renderPanel();
    refreshSide();
    // 不再定时巡检（2026-12-10）：打开面板按需确认一次（Cookie 未过期不开浏览器，主进程判断）；
    // 「自动确认」关掉时沿用原来的面板检查（压测 C3）；正在查或已暂停时不查。
    if (status && !status.paused && !['checking', 'logging-in'].includes(status.state)) {
      if (status.silentCheck) ipcRenderer.invoke('w3-login:ensure', { page: 'panel' }).catch(() => {});
      else ipcRenderer.invoke('w3-login:check', { reason: 'panel' }).catch(() => {});
    }
  }
  function closePanel() {
    if (!panel) return;
    panel.remove(); panel = null; confirmLogout = 0;
    pill?.setAttribute('aria-expanded', 'false');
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
    if (a === 'fix-welink') return run('fix-welink', async () => { await ipcRenderer.invoke('company-assistant:login', { clean: b.dataset.clean === '1' }); await refreshSide(); });
    if (a === 'fix-ca') return run('fix-ca', async () => { await ipcRenderer.invoke('codeagent-pool:personal-login'); await refreshSide(); });
  }

  document.addEventListener('click', ev => { if (panel && !panel.contains(ev.target) && ev.target !== pill && !pill?.contains(ev.target)) closePanel(); });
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
  window.__w3LoginPill = { refresh, openPanel, closePanel, get status() { return status; } };
})();
