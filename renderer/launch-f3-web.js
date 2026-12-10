'use strict';
// 启动中心「AI 网页」页 F3 终版（2026-12-10，按 12-09 定稿原型落地）。
// 做法和「新建会话」F1 一样：不重写业务逻辑。打开网页、系统浏览器停靠、二分屏、网页圆桌都走 web-sessions-ui.js 的 launchApi，
// 这里只把界面重排成 F1 同款左右分栏，并补上终版新增的几件事：
//   - 左栏 8 家官网：已开 N、登录状态（登录过 / 没登过 / 出错）；底部汇总；
//   - 右栏：按上次方式打开（Ctrl+Shift+N）、网站标题与「在系统浏览器打开」、状态行（切到已开网页）、
//     打开方式三选一（在 Hub 里 / Chrome·Edge 停靠，仅 ChatGPT、Gemini / 二分屏）、主按钮（Enter）、网页圆桌（勾选、队长、至少 2 家、记住上次）；
//   - 点了立刻有反应：按钮变「正在打开…」，超过 2 秒显示已用秒数；出错就地显示原因，主按钮变「重试打开」。
// 页面不在前台时不读数据、不开定时器；数据靠主进程推送（web-sessions:changed），页面切到时才重画。
// 登录状态：Hub 拿不到各网站真实的登录态，这里按「在 Hub 里成功打开过这家」推算（登录一次后共享并一直记住）：
// 只有网页真正加载好（就绪或正在作答、没报错、没卡在人机验证）才记一次，刚点打开、加载中、出错都不算。
// 只在 F1 终版布局开着时安装；关掉 F1 时保留旧页面。

const SITE_ORDER = ['chatgpt', 'gemini', 'deepseek', 'kimi', 'qwen', 'doubao', 'glm', 'minimax'];
const RT_SITES = ['deepseek', 'chatgpt', 'gemini', 'kimi', 'qwen', 'doubao'];
const RT_DEFAULT = ['deepseek', 'chatgpt', 'kimi'];
const SITE_DESC = {
  chatgpt: '综合推理与写作', gemini: '谷歌多模态与长上下文', deepseek: '深度推理与代码', kimi: '长文档阅读',
  qwen: '通义千问', doubao: '字节豆包', glm: '智谱清言', minimax: 'MiniMax 智能体',
};
const MODE_TEXT = {
  embed: { label: '在 Hub 里打开', hint: '直接嵌在 Hub 主区，切走忙别的时，答完会提醒' },
  dock: { label: '用 Chrome/Edge 打开', hint: '用系统浏览器停靠在 Hub 里，谷歌登录更稳；仅 ChatGPT、Gemini 可用' },
  split: { label: '二分屏（左会话右网页）', hint: '左边保留当前会话，右边开这个网页，对照着用' },
};
const KEYS = { last: 'hub.launch.web.last', modes: 'hub.launch.web.modes', rt: 'hub.launch.web.rt', used: 'hub.launch.web.used' };

const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// 等主进程回话最多这么久；一直不回时落到失败与重试，不留永远的「正在…」（绝不没有响应）。
function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}
function isCompany() { try { return require('../core/distribution').target === 'company'; } catch { return false; } }
function hostOf(url) { try { return new URL(url).hostname; } catch { return ''; } }
function logoHtml(site) {
  if (site && site.logo) return `<span class="ai-logo logo-${esc(site.logo)} lc-f34-logo"></span>`;
  return `<span class="lc-f34-logo lc-f34-logo-text">${esc(String((site && site.name) || '?').slice(0, 1))}</span>`;
}
function readJson(storage, key, fallback) {
  try { const raw = storage && storage.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
}
function writeJson(storage, key, value) { try { storage && storage.setItem(key, JSON.stringify(value)); } catch { /* 存不下就不记 */ } }
function timeText(ms) {
  if (!ms) return '';
  const d = new Date(ms), now = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === now.toDateString() ? `今天 ${hm}` : `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
}

// 纯函数：一家网站当前的显示状态（供单测）。
function siteStatus(items, siteKey, used) {
  const own = (items || []).filter(i => i.site === siteKey);
  const open = own.filter(i => !i.roundtableId && i.status !== 'dormant').length;
  const total = own.filter(i => !i.roundtableId).length;
  const bad = own.find(i => i.status === 'error' || i.verificationRequired);
  const loading = own.some(i => i.status === 'loading');
  let login = used ? 'ok' : 'none';
  if (bad) login = 'bad';
  else if (loading) login = 'run';
  return { open, total, login, error: bad ? (bad.error || (bad.verificationRequired ? '网站要求人机验证' : '')) : '' };
}

// 纯函数：这个网页会话是否算「真正打开成功」（供单测）。
function openedOk(item) {
  return !!item && (item.status === 'ready' || item.status === 'running') && !item.error && !item.verificationRequired;
}

// 纯函数：网页圆桌按钮与提示（至少 2 家）。
function roundtablePlan(picked, captain, usedSet) {
  const sites = RT_SITES.filter(s => picked.includes(s));
  const cap = sites.includes(captain) ? captain : (sites.includes('deepseek') ? 'deepseek' : (sites[0] || ''));
  const notLogged = sites.filter(s => !usedSet.has(s));
  return { sites, captain: cap, ok: sites.length >= 2, notLogged };
}

function installLaunchF3Web({ document, window, webUi, launchCenter = null, storage = window.localStorage }) {
  const menu = document.getElementById('new-session-menu');
  const panel = document.getElementById('launch-center-web-panel');
  const api = webUi && webUi.launchApi;
  if (!menu || !panel || !api || !menu.classList.contains('lc-f1')) return null;
  const errors = window.__f34Errors = window.__f34Errors || [];

  api.takeOver();
  panel.classList.add('lc-f34-panel');
  for (const node of panel.querySelectorAll(':scope > .launch-center-panel-head, :scope > .launch-center-panel-body')) node.hidden = true;
  const root = document.createElement('div');
  root.className = 'lc-f34 lc-f3';
  root.id = 'lc-f3-web';
  panel.append(root);

  const usedSet = new Set(readJson(storage, KEYS.used, []).filter(s => SITE_ORDER.includes(s)));
  const rtSaved = readJson(storage, KEYS.rt, null);
  const legacy = readJson(storage, 'hubWebRoundtablePrefs', {});
  let picked = (rtSaved && Array.isArray(rtSaved.sites) && rtSaved.sites.length >= 2 ? rtSaved.sites
    : (Array.isArray(legacy.sites) && legacy.sites.length >= 2 ? legacy.sites : RT_DEFAULT)).filter(s => RT_SITES.includes(s));
  let captain = (rtSaved && rtSaved.captain) || 'deepseek';
  const modes = readJson(storage, KEYS.modes, {}) || {};
  const last = () => readJson(storage, KEYS.last, null);

  // fetch：网页列表首拉状态（''、loading、failed）；flash：一行轻提示（几秒后消失）。
  const state = { site: (last() && last().site) || 'chatgpt', busy: '', busyAt: 0, error: null, rtError: '', dirty: true, ticker: null, fetch: '', fetchError: '', flash: '', flashTimer: null };
  if (!SITE_ORDER.includes(state.site)) state.site = 'chatgpt';

  const data = () => api.state() || { items: [], sites: [] };
  const sites = () => {
    const list = (data().sites || []).filter(s => SITE_ORDER.includes(s.key));
    return SITE_ORDER.map(k => list.find(s => s.key === k)).filter(Boolean);
  };
  const siteOf = key => sites().find(s => s.key === key) || null;
  const canDock = site => !!(site && site.dockCapable && data().dockAvailable);
  function modeOf(key) {
    const site = siteOf(key);
    let m = modes[key] || (canDock(site) && data().dockEnabled ? 'dock' : 'embed');
    if (m === 'dock' && !canDock(site)) m = 'embed';
    return MODE_TEXT[m] ? m : 'embed';
  }
  const visible = () => menu.style.display !== 'none' && !panel.hidden;

  function rememberUsed(items) {
    let changed = false;
    for (const item of items || []) if (SITE_ORDER.includes(item.site) && !usedSet.has(item.site) && openedOk(item)) { usedSet.add(item.site); changed = true; }
    if (changed) writeJson(storage, KEYS.used, [...usedSet]);
  }

  function setBusy(kind) {
    state.busy = kind; state.busyAt = Date.now();
    clearInterval(state.ticker); state.ticker = null;
    if (kind) state.ticker = setInterval(() => { if (!visible()) return; paintBusyText(); }, 1000);
  }
  function busySuffix() {
    const secs = Math.floor((Date.now() - state.busyAt) / 1000);
    return secs >= 2 ? `（已用 ${secs} 秒）` : '';
  }
  function paintBusyText() {
    const b = root.querySelector('[data-f3-busy-text]');
    if (b) b.textContent = busySuffix();
  }

  // ===== 画面 =====
  function paintFetch() {
    const failed = state.fetch === 'failed';
    root.innerHTML = `<div class="lc-f34-right lc-f3-fetch"><div class="lc-f34-state${failed ? ' bad' : ''}" role="${failed ? 'alert' : 'status'}">${failed
      ? `<span>网页列表没读出来：${esc(state.fetchError || '主进程没有返回')}</span><button type="button" class="lc-f1-btn" data-f3-act="refetch" data-f3-key="refetch">重试</button>`
      : '<i class="lc-f34-spin" aria-hidden="true"></i><span>正在读取 AI 官网列表…</span>'}</div></div>`;
  }
  function paint() {
    if (!visible()) { state.dirty = true; return; }
    state.dirty = false;
    if (!sites().length) { try { paintFetch(); } catch (error) { errors.push('paint fetch: ' + (error && error.message)); } return; }
    try {
      const focusKey = document.activeElement && root.contains(document.activeElement) ? document.activeElement.dataset.f3Key : '';
      const d = data();
      rememberUsed(d.items);
      const list = sites();
      if (!siteOf(state.site) && list[0]) state.site = list[0].key;
      const site = siteOf(state.site) || { key: state.site, name: state.site, url: '' };
      const st = siteStatus(d.items, site.key, usedSet.has(site.key));
      const mode = modeOf(site.key);
      const openCount = (d.items || []).filter(i => !i.roundtableId && i.status !== 'dormant').length;
      const lastRec = last();
      const lastSite = lastRec && siteOf(lastRec.site);

      const rows = list.map(s => {
        const ss = siteStatus(d.items, s.key, usedSet.has(s.key));
        const loginText = { ok: '登录过', none: '没登过', bad: '出错', run: '加载中' }[ss.login];
        return `<button type="button" class="lc-f34-row${s.key === site.key ? ' selected' : ''}" role="option" aria-selected="${s.key === site.key}" data-f3-site="${esc(s.key)}" data-f3-key="site-${esc(s.key)}">
          ${logoHtml(s)}<span class="lc-f1-row-text"><strong>${esc(s.name)}${ss.open ? `<em class="lc-f34-tag">已开 ${ss.open}</em>` : ''}</strong><small>${esc(hostOf(s.url))}</small></span>
          <span class="lc-f34-login" data-login="${ss.login}" title="${ss.login === 'bad' ? esc(ss.error || '上次打开出错') : '登录一次后各站共享、一直记住；按是否在 Hub 里打开过推算'}"><i class="lc-f1-dot ${ss.login === 'none' ? '' : ss.login}"></i>${loginText}</span>
        </button>`;
      }).join('');
      const loggedCount = list.filter(s => usedSet.has(s.key)).length;

      const busyOpen = state.busy === 'open' || state.busy === 'quick';
      const err = state.error;
      const primaryLabel = busyOpen ? `正在打开 ${site.name}…` : (err ? `重试打开 ${site.name}` : `打开 ${site.name}`);
      const segs = ['embed', 'dock', 'split'].map(m => {
        const disabled = m === 'dock' && !canDock(site);
        const tip = disabled ? (data().dockAvailable ? '只有 ChatGPT、Gemini 能用系统浏览器停靠' : '这台电脑没有可用的 Chrome/Edge 停靠') : MODE_TEXT[m].hint;
        return `<button type="button" role="radio" aria-checked="${m === mode}" data-f3-mode="${m}" data-f3-key="mode-${m}"${disabled ? ' disabled' : ''} title="${esc(tip)}">${esc(MODE_TEXT[m].label)}${m === 'embed' ? '<small>默认</small>' : ''}</button>`;
      }).join('');

      let statusHtml;
      if (st.login === 'bad') statusHtml = `<i class="lc-f1-dot bad"></i><span class="lc-f1-status-text">上次打开出错：${esc(st.error || '网页没能加载')}</span>`;
      else if (st.login === 'run') statusHtml = `<i class="lc-f1-dot run"></i><span class="lc-f1-status-text"><b>正在加载网页…</b> · 加载好之后就能直接聊</span>`;
      else if (st.login === 'ok') statusHtml = `<i class="lc-f1-dot ok"></i><span class="lc-f1-status-text"><b>登录过</b> · 登录一次就记住，点打开直接聊${site.key === 'chatgpt' || site.key === 'gemini' ? '<span>（与 ChatGPT / Gemini 共用谷歌账号）</span>' : ''}</span>`;
      else statusHtml = `<i class="lc-f1-dot"></i><span class="lc-f1-status-text"><b>没登过</b> · 第一次打开后在网页里登录一次，之后一直记住</span>`;
      const existing = (d.items || []).filter(i => i.site === site.key && !i.roundtableId);
      const switchBtn = existing.length ? `<button type="button" class="lc-f1-btn" data-f3-act="existing" data-f3-key="existing">切到已开网页 (${existing.length})</button>` : '';

      const plan = roundtablePlan(picked, captain, usedSet);
      captain = plan.captain || captain;
      const chips = RT_SITES.map(k => {
        const s = siteOf(k) || { key: k, name: k };
        const on = plan.sites.includes(k);
        return `<label class="lc-f34-chip${on ? ' on' : ''}" data-f3-key="rt-${k}"><input type="checkbox" data-f3-rt="${k}"${on ? ' checked' : ''}>${logoHtml(s)}<span>${esc(s.name)}</span><i class="lc-f1-dot ${usedSet.has(k) ? 'ok' : ''}" title="${usedSet.has(k) ? '登录过' : '没登过'}"></i></label>`;
      }).join('');
      const rtBusy = state.busy === 'rt';
      let rtMsg, rtTone = '';
      if (state.rtError) { rtMsg = `没建成：${state.rtError}`; rtTone = 'bad'; }
      else if (!plan.ok) { rtMsg = '至少选 2 家才能建'; rtTone = 'warn'; }
      else if (plan.notLogged.length) rtMsg = `已选 ${plan.sites.length} 家，其中 ${plan.notLogged.length} 家没登过：建好后在各自网页里登录一次`;
      else { rtMsg = `已选 ${plan.sites.length} 家，都登录过，建好直接并发提问`; rtTone = 'ok'; }
      const rtLabel = rtBusy ? '正在建网页圆桌…' : (state.rtError ? '重试建网页圆桌' : `建网页圆桌（${plan.sites.length} 位）`);

      root.innerHTML = `
        <aside class="lc-f1-left lc-f34-left" aria-label="AI 官网">
          <div class="lc-f1-group"><span>AI 官网</span><b>${list.length} 家</b></div>
          <div class="lc-f34-list" role="listbox" aria-label="AI 官网">${rows}</div>
          <div class="lc-f34-foot"><span>登录过 ${loggedCount}/${list.length}</span><span>已开 ${openCount} 个网页</span></div>
        </aside>
        <div class="lc-f34-right">
          <div class="lc-f1-quick" ${lastSite ? '' : 'hidden'}>
            <span class="lc-f1-quick-icon" aria-hidden="true">⚡</span><span class="lc-f1-quick-title">按上次方式打开</span>
            <span class="lc-f1-quick-desc">${lastSite ? `<span>上次：</span> <b>${esc(lastSite.name)}</b> · <span>${esc(MODE_TEXT[lastRec.mode] ? MODE_TEXT[lastRec.mode].label : MODE_TEXT.embed.label)}</span>${lastRec.at ? ` · <span>${esc(timeText(lastRec.at))}</span>` : ''}` : ''}</span>
            <kbd>Ctrl+Shift+N</kbd><button type="button" class="lc-f1-btn primary" data-f3-act="quick" data-f3-key="quick"${state.busy ? ' disabled' : ''}>${state.busy === 'quick' ? '正在打开…' : '立即打开'}</button>
          </div>
          <div class="lc-f1-titlebar">
            <div class="lc-f1-title">${logoHtml(site)}<div><h2>${esc(site.name)}</h2><small>${esc(hostOf(site.url))} · ${esc(SITE_DESC[site.key] || '')}</small></div></div>
            <button type="button" class="lc-f1-btn" data-f3-act="external" data-f3-key="external" title="不经过 Hub，直接用系统默认浏览器打开官网">在系统浏览器打开 ↗</button>
          </div>
          <div class="lc-f1-status" data-tone="${st.login === 'ok' ? 'ok' : st.login === 'bad' ? 'bad' : ''}" role="status">${statusHtml}<span class="lc-f1-status-acts">${switchBtn}</span></div>
          <div class="lc-f1-row lc-f34-mode-row"><span class="lc-f1-lbl">打开方式</span>
            <div class="lc-f1-cell"><div class="lc-f34-seg" role="radiogroup" aria-label="打开方式">${segs}</div><span class="lc-f34-hint">${esc(MODE_TEXT[mode].hint)}</span></div>
          </div>
          <div class="lc-f34-act">
            <span class="lc-f34-sum"><span>当前设置：</span><b>${esc(site.name)}</b> · <span>${esc(MODE_TEXT[mode].label)}</span></span>
            <button type="button" class="lc-f34-primary" data-f3-act="open" data-f3-key="open"${state.busy ? ' disabled' : ''} aria-busy="${busyOpen}">${busyOpen ? '<i class="lc-f34-spin" aria-hidden="true"></i>' : ''}<span>${esc(primaryLabel)}</span><span class="lc-f34-busy" data-f3-busy-text>${busyOpen ? busySuffix() : ''}</span>${busyOpen ? '' : '<small>Enter</small>'}</button>
          </div>
          <div class="lc-f34-error" role="alert" ${err ? '' : 'hidden'}>${err ? `<span>${esc(err.text)}</span>${err.source === 'external' ? '' : '<button type="button" class="lc-f1-link" data-f3-act="external" data-f3-key="err-external">改用系统浏览器打开</button>'}` : ''}</div>
          ${state.flash ? `<div class="lc-f34-flash" role="status" data-f3-flash>${esc(state.flash)}</div>` : ''}
          <section class="lc-f34-rt" aria-label="网页圆桌">
            <div class="lc-f34-rt-head"><div><h3>网页圆桌 · 同题讨论</h3><small>一次提问，多家网页 AI 并排作答，互相挑错、取长补短，最后由队长总结</small></div><span class="lc-f34-pill">支持 6 家 · 记住上次勾选</span></div>
            <div class="lc-f34-chips">${chips}</div>
            <div class="lc-f34-rt-bar">
              <label class="lc-f34-cap">队长<select data-f3-captain data-f3-key="captain"${plan.sites.length ? '' : ' disabled'}>${plan.sites.map(k => `<option value="${k}"${k === plan.captain ? ' selected' : ''}>${esc((siteOf(k) || { name: k }).name)}</option>`).join('')}</select></label>
              <span class="lc-f34-rt-msg" data-tone="${rtTone}" role="${rtTone === 'bad' ? 'alert' : 'status'}">${esc(rtMsg)}</span>
              <button type="button" class="lc-f34-primary small" data-f3-act="rt" data-f3-key="rt"${!plan.ok || state.busy ? ' disabled' : ''} aria-busy="${rtBusy}">${rtBusy ? '<i class="lc-f34-spin" aria-hidden="true"></i>' : ''}<span>${esc(rtLabel)}</span><span class="lc-f34-busy" data-f3-busy-text>${rtBusy ? busySuffix() : ''}</span></button>
            </div>
          </section>
          <p class="lc-f34-note">${isCompany() ? '💡 登录一次就一直记住；同一谷歌账号登录 ChatGPT 和 Gemini 自动互通，公司单点登录也在各站共享。' : '💡 登录一次就一直记住；同一谷歌账号登录 ChatGPT 和 Gemini 自动互通。'}</p>
        </div>`;
      if (focusKey) { const again = root.querySelector(`[data-f3-key="${CSS.escape(focusKey)}"]`); if (again) again.focus({ preventScroll: true }); }
    } catch (error) {
      errors.push('paint: ' + (error && error.message));
      console.warn('[launch-f3]', error);
    }
  }

  // ===== 动作 =====
  async function openSite(siteKey = state.site, mode = modeOf(siteKey), busyKind = 'open') {
    if (state.busy) return;
    const site = siteOf(siteKey);
    if (!site) return;
    state.site = siteKey; state.error = null; state.rtError = '';
    setBusy(busyKind); paint();
    try {
      await withTimeout(api.openSite({ site: siteKey, mode }), 60000, '超过 60 秒没有打开，可能网络慢或网页卡住；可以重试');
      writeJson(storage, KEYS.last, { site: siteKey, mode, at: Date.now() });
    } catch (error) {
      state.error = { text: `${site.name} 没打开：${cleanError(error)}`, source: 'open' };
      reopenOnError();
    } finally {
      setBusy(''); paint();
    }
  }
  // 打开失败时启动中心若已被关掉（用户按了 Esc，或打开途中关了），重新打开到网页页，把原因摆出来（审查 P1-1）。
  function reopenOnError() {
    if (visible() || !launchCenter || typeof launchCenter.open !== 'function') return;
    try { launchCenter.open('web'); } catch { /* 打不开就只留在页面状态里 */ }
  }
  function flash(text) {
    state.flash = text; paint();
    clearTimeout(state.flashTimer);
    state.flashTimer = setTimeout(() => { state.flash = ''; if (visible()) paint(); }, 3000);
  }
  async function fetchSites() {
    if (state.fetch === 'loading') return;
    state.fetch = 'loading'; state.fetchError = ''; paint();
    try {
      await withTimeout(api.refresh(), 30000, '读取网站列表超过 30 秒没有返回');
      state.fetch = sites().length ? '' : 'failed';
      if (state.fetch) state.fetchError = '列表是空的';
    } catch (error) { state.fetch = 'failed'; state.fetchError = cleanError(error); }
    paint();
  }
  async function createRoundtable() {
    const plan = roundtablePlan(picked, captain, usedSet);
    if (!plan.ok || state.busy) return;
    state.rtError = ''; state.error = null;
    setBusy('rt'); paint();
    try {
      await withTimeout(api.createRoundtable({ sites: plan.sites, captainSite: plan.captain }), 90000, '建网页圆桌超过 90 秒没有完成；可以重试');
    } catch (error) {
      state.rtError = cleanError(error);
      reopenOnError();
    } finally {
      setBusy(''); paint();
    }
  }
  function cleanError(error) {
    try { return require('./ipc-error-text').cleanIpcError(error); } catch { return (error && error.message) || String(error); }
  }
  function quickOpen() {
    if (state.busy) { flash('正在打开，稍等'); return; }
    if (!sites().length) { flash('网页列表还没读出来，稍等再按'); return; }
    const rec = last();
    if (!rec || !siteOf(rec.site)) { flash('还没有上次打开的记录：先选一家点「打开」，之后 Ctrl+Shift+N 就按这次的方式打开'); return; }
    const mode = rec.mode === 'dock' && !canDock(siteOf(rec.site)) ? 'embed' : (MODE_TEXT[rec.mode] ? rec.mode : 'embed');
    void openSite(rec.site, mode, 'quick');
  }

  root.addEventListener('click', event => {
    const row = event.target.closest('[data-f3-site]');
    if (row) { state.site = row.dataset.f3Site; state.error = null; paint(); return; }
    const seg = event.target.closest('[data-f3-mode]');
    if (seg && !seg.disabled) { modes[state.site] = seg.dataset.f3Mode; writeJson(storage, KEYS.modes, modes); state.error = null; paint(); return; }
    const act = event.target.closest('[data-f3-act]');
    if (!act || act.disabled) return;
    const kind = act.dataset.f3Act;
    if (kind === 'open') void openSite();
    else if (kind === 'quick') quickOpen();
    else if (kind === 'rt') void createRoundtable();
    else if (kind === 'refetch') void fetchSites();
    else if (kind === 'external') {
      const site = siteOf(state.site);
      if (!site || !site.url) { flash('这家网站的地址还没读到，稍等再试'); return; }
      state.error = null;
      Promise.resolve(api.openExternal(site.url)).then(r => {
        if (r && r.success === false) { state.error = { text: r.error ? `系统浏览器没能打开 ${site.name}：${r.error}` : `系统浏览器没能打开 ${site.name}，可以改在 Hub 里打开`, source: 'external' }; paint(); }
        else flash(`已在系统浏览器打开 ${site.name}`);
      }).catch(error => { state.error = { text: `系统浏览器没能打开 ${site.name}：${cleanError(error)}`, source: 'external' }; paint(); });
    } else if (kind === 'existing') {
      const items = (data().items || []).filter(i => i.site === state.site && !i.roundtableId);
      const pick = items.find(i => i.status !== 'dormant') || items[0];
      if (pick) Promise.resolve(api.openExisting(pick.id)).catch(error => { state.error = { text: cleanError(error), source: 'existing' }; reopenOnError(); paint(); });
    }
  });
  root.addEventListener('change', event => {
    const cb = event.target.closest('[data-f3-rt]');
    if (cb) {
      const key = cb.dataset.f3Rt;
      picked = cb.checked ? [...new Set([...picked, key])] : picked.filter(s => s !== key);
      state.rtError = '';
      const plan = roundtablePlan(picked, captain, usedSet);
      captain = plan.captain;
      writeJson(storage, KEYS.rt, { sites: plan.sites, captain });
      paint(); return;
    }
    const cap = event.target.closest('[data-f3-captain]');
    if (cap) { captain = cap.value; writeJson(storage, KEYS.rt, { sites: roundtablePlan(picked, captain, usedSet).sites, captain }); }
  });
  root.addEventListener('keydown', event => {
    const row = event.target.closest && event.target.closest('[data-f3-site]');
    if (row && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const keys = sites().map(s => s.key);
      const i = keys.indexOf(row.dataset.f3Site);
      state.site = keys[(i + (event.key === 'ArrowDown' ? 1 : -1) + keys.length) % keys.length];
      state.error = null; paint();
      const next = root.querySelector(`[data-f3-site="${state.site}"]`); if (next) next.focus({ preventScroll: true });
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing && row) {
      event.preventDefault(); state.site = row.dataset.f3Site; void openSite();
    }
  });
  // Enter：焦点不在按钮或输入控件上、或停在顶栏「AI 网页」页签上（Alt+3 切过来后）时（或按 Ctrl+Enter），就是「打开」。
  menu.addEventListener('keydown', event => {
    if (panel.hidden || event.key !== 'Enter' || event.shiftKey || event.altKey || event.isComposing) return;
    const t = event.target;
    const onTab = t && t.closest && t.closest('[data-launch-intent]');
    if (event.ctrlKey || t === menu || t === root || t === panel || onTab) { event.preventDefault(); event.stopPropagation(); if (sites().length) void openSite(); }
  });
  // Ctrl+Shift+N：由 F1 的统一快捷键（带模态层守卫）在停在本页时调用（审查 P1-5）。
  window.LaunchTabQuick = Object.assign(window.LaunchTabQuick || {}, { web: quickOpen });

  const unsubscribe = api.subscribe(() => { if (visible()) paint(); else state.dirty = true; });
  // 切到本页：网页列表还没拉到（启动时首拉失败或没返回）就重拉一次；上次打开失败的原因保留，不在这里清掉。
  window.addEventListener('launch-center:intent', event => {
    if (event && event.detail && event.detail.intent === 'web') {
      paint();
      if (!sites().length) void fetchSites();
    }
  });
  // 关掉启动中心：在途的打开不清 busy（由它自己的 finally 复位，免得关了再开能重复点）；没在打开时才清旧报错（审查 P1-1、P2-1）。
  window.addEventListener('launch-center:closed', () => {
    state.dirty = true;
    if (state.busy) return;
    state.error = null; state.rtError = '';
  });

  const f3 = {
    paint,
    openSite: (site, mode) => openSite(site, mode),
    createRoundtable,
    quickOpen,
    select: key => { state.site = key; paint(); },
    setMode: mode => { modes[state.site] = mode; writeJson(storage, KEYS.modes, modes); paint(); },
    state: () => ({ site: state.site, mode: modeOf(state.site), busy: state.busy, error: state.error, rtError: state.rtError, picked: [...picked], captain, used: [...usedSet], dirty: state.dirty, fetch: state.fetch, flash: state.flash }),
    fetchSites,
    dispose: () => { unsubscribe(); setBusy(''); root.remove(); },
  };
  window.LaunchF3Web = f3;
  return f3;
}

module.exports = { installLaunchF3Web, siteStatus, roundtablePlan, openedOk, SITE_ORDER, RT_SITES, MODE_TEXT };
