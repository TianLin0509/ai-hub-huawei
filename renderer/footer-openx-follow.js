'use strict';
// 底栏「☆ 关注内源」（2026-12-09）：公司版用户一键用自己的内源账号关注 AI HUB 项目，轻量、不常驻。
// - 启动后问一次主进程 hub-follow:state（2026-12-15 起只看本机开关与记录，不连内源）；
//   不是公司版、或已确认关注过，就不显示；本机记过「已关注」的，下次启动连问都不问。
// - 点一下立刻变「关注中…」并计秒；成功变「✓ 已关注内源」，2.5 秒后收起；
// 与一键反馈 / 用户调研里的「同时关注 AI HUB 项目」勾选框共用同一条主进程通路（main/openx-follow-service.js）和本机记录。
const DONE_KEY = 'hub:followAiHub:followed';
const DONE_SHOW_MS = 2500;
const CLICK_TIMEOUT_MS = 90000;

function storage() { try { return window.localStorage; } catch { return null; } }
function getDone() { try { return storage()?.getItem(DONE_KEY) === '1'; } catch { return false; } }
function setDone() { try { storage()?.setItem(DONE_KEY, '1'); } catch { /* 存不下只管本次 */ } }

// phase：hidden / idle / busy / done / login
function view(phase, { reason = '', sinceMs = 0 } = {}) {
  if (phase === 'idle') return { phase, text: '☆ 关注内源', title: reason ? `上次没关注成功：${reason}。再点一下重试` : 'AI HUB 在公司内源上开源。点一下用你的内源账号关注，第一时间收到版本与活动动态；可随时在项目页取消' };
  if (phase === 'busy') return { phase, text: '关注中…', title: '正在用你的内源账号关注 AI HUB 项目（第一次可能要取一下内源登录口令，十几秒内完成）', disabled: true, sinceMs };
  if (phase === 'done') return { phase, text: '✓ 已关注内源', title: '已关注 AI HUB 内源项目' };
  if (phase === 'login') return { phase, text: '去内源页关注', title: `${reason || '还没拿到内源登录口令'}。点一下打开内源项目页，在网页上点「关注」即可` };
  return null;
}

function buttonHtml(v, escapeHtml = s => String(s)) {
  if (!v) return '';
  return `<button type="button" class="strip-follow" data-follow-phase="${v.phase}" title="${escapeHtml(v.title)}" aria-label="${escapeHtml(v.text)}"${v.disabled ? ' disabled' : ''}><span class="strip-follow-label">${escapeHtml(v.text)}</span></button>`;
}

function createFooterOpenxFollow({ ipcRenderer, onChange = () => {}, toast = () => {}, doc = typeof document !== 'undefined' ? document : null,
  now = Date.now, timers = { setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: t => clearTimeout(t), setInterval: (f, ms) => setInterval(f, ms), clearInterval: t => clearInterval(t) } } = {}) {
  let phase = 'hidden', reason = '', since = 0, tick = null, hideTimer = null;
  const set = (next, why = '') => { phase = next; reason = why; onChange(); };

  const stopTick = () => { if (tick) { timers.clearInterval(tick); tick = null; } };
  // 计秒只改按钮上的字，不整段重画底栏（不打断旁边按钮的悬停与焦点）。
  const startTick = () => {
    stopTick();
    tick = timers.setInterval(() => {
      const el = doc && doc.querySelector('.strip-follow[data-follow-phase="busy"] .strip-follow-label');
      if (el) el.textContent = `关注中… ${Math.max(1, Math.round((now() - since) / 1000))} 秒`;
    }, 1000);
  };

  async function refresh() {
    if (!ipcRenderer || getDone()) { if (phase !== 'hidden') set('hidden'); return phase; }
    if (phase === 'busy' || phase === 'done') return phase;
    let st = null;
    // 2026-12-15：底栏只看本机（local），不连内源查关注状态（那个接口会记浏览）；用户点「关注」时才连。
    try { st = await ipcRenderer.invoke('hub-follow:state', { local: true }); } catch { st = null; }
    if (!st || !st.enabled) { if (phase !== 'hidden') set('hidden'); return phase; }
    if (st.followed === true) { setDone(); if (phase !== 'hidden') set('hidden'); return phase; }
    if (phase === 'hidden') set('idle');
    return phase;
  }

  async function click() {
    if (phase === 'busy' || phase === 'hidden') return phase;
    if (phase === 'login') {
      let r = null;
      try { r = await ipcRenderer.invoke('hub-follow:open-page'); } catch { r = null; }
      if (r && r.ok) { toast('已打开内源项目页，在页面右上角点「关注」即可'); set('hidden'); }
      else toast('没能打开内源项目页，请稍后再试');
      return phase;
    }
    since = now();
    set('busy');
    startTick();
    let res = null;
    let guard = null;
    try {
      res = await Promise.race([
        ipcRenderer.invoke('hub-follow:follow', { via: 'footer' }),
        new Promise(resolve => { guard = timers.setTimeout(() => resolve({ ok: false, reason: '等了 90 秒还没完成' }), CLICK_TIMEOUT_MS); }),
      ]);
    } catch { res = null; } finally { if (guard) timers.clearTimeout(guard); stopTick(); }
    if (res && res.followed) {
      setDone();
      set('done');
      if (hideTimer) timers.clearTimeout(hideTimer);
      // 隔离 E2E 截图要 3–5 秒，只有它会设 __AI_HUB_E2E_FOLLOW_DONE_MS 把停留时间放长；正常就是 2.5 秒。
      const holdMs = Number(globalThis.__AI_HUB_E2E_FOLLOW_DONE_MS) || DONE_SHOW_MS;
      hideTimer = timers.setTimeout(() => { hideTimer = null; if (phase === 'done') set('hidden'); }, holdMs);
      return phase;
    }
    const why = String((res && res.reason) || '没有返回结果').slice(0, 80);
    if (res && res.needLogin && res.canOpenPage) {
      toast('还没拿到内源登录口令，点底栏「去内源页关注」在网页上关注即可');
      set('login', why);
    } else {
      toast(`关注没成功：${why}。可再点一次`);
      set('idle', why);
    }
    return phase;
  }

  return { refresh, click, view: () => view(phase, { reason, sinceMs: since }), phase: () => phase };
}

module.exports = { createFooterOpenxFollow, view, buttonHtml, DONE_KEY, DONE_SHOW_MS };
