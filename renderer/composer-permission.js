'use strict';
// 输入框工具条的「权限」选择框（2026-12-07）：会话进行中随时换权限档，放在模型选择框旁边。
// 能不能切、怎么切由 core/session-permission-switch.js 判断，主进程 session:set-permission-mode 再核一遍并真正下发；
// 这里只负责画菜单、点下即有反馈、等后端确认后才显示新档（绝不先改字再说）。
// CodeAgent 终端会话中途换不了档（CLI 续接沿用开会话时的权限）：菜单写明原因，点档位改为「用新权限新建会话」。
const sw = require('../core/session-permission-switch');
const modes = require('../core/permission-modes');
const lastPermission = require('./launch-last-permission');

const SWITCH_TIMEOUT_MS = 90000;
// 进行中的切换按会话记在模块里：终端会话按新档重启时输入栏会重建，新挂的选择框也要接着显示「切换中…」，
// 不在后端还在等 CLI 就绪时提前显示新档（审查 r4 P2-1）。
const inflight = new Map();
// 已挂上的选择框：切换结束时同一会话的所有选择框一起重画（按新档重启后输入栏重建、分屏右屏挂回时，新挂的那个也要退出「切换中…」）。
const mounted = new Set();
// 没切成的「重试 / 保持原档」卡（C3）按会话记在模块里：按新档重启时输入栏会重建，发起切换的那个选择框已拆掉，
// 结果回来时交给同一会话新挂上的选择框展开；还没挂上的，挂上时展开（1 分钟内有效）。Issue #1094 复审 r2：DSH 卡片收紧失败要可见。
const queuedFails = new Map();
const QUEUED_FAIL_MS = 60000;
function repaintSession(id) { for (const entry of mounted) { if (entry.sid() === id) entry.update(); } }

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// invokeSwitch：真正发 session:set-permission-mode 的函数；renderer 用它包一层「重启期间画面原地保持」（终端会话按新档重启时不跳回主页）。
// newSession(mode)：用所选权限新建一个同设置的会话并切过去，返回 { ok, message }。
function mountPermissionChip({ composer, tuningControls, before, getSession, sessionId, ipcRenderer, storage, notify = () => {},
  isMember = null, invokeSwitch = null, newSession = null, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const doc = composer.ownerDocument;
  const chip = doc.createElement('button');
  chip.type = 'button';
  chip.className = 'composer-chip composer-permission';
  chip.setAttribute('aria-haspopup', 'dialog');
  chip.setAttribute('aria-expanded', 'false');
  const menu = doc.createElement('div');
  menu.className = 'composer-scene-popover composer-permission-popover';
  menu.hidden = true;
  menu.setAttribute('role', 'dialog');
  menu.setAttribute('aria-label', '切换权限');
  composer.append(menu);
  if (before && before.parentNode === tuningControls) tuningControls.insertBefore(chip, before);
  else tuningControls.append(chip);

  let pendingBypass = false;
  let pendingNew = null; // 「用新权限新建会话」等确认的档位
  let pendingFail = null; // Claude 卡片按新档重启没切成：{ mode, previous, message }，给「重试」「保持原档」
  let disposed = false; // 输入栏重建、切会话后拆掉的选择框：迟到的回包不再展开确认框（复审 P2-1）
  let pendingTerminal = null; // Issue #1005：后台终端开着，等用户点「关掉后台终端并切换」的 { mode, message }
  const sid = () => getSession()?.id || sessionId;
  const busyNow = () => inflight.get(sid()) || null;
  const memberCheck = typeof isMember === 'function' ? s => isMember(s?.id || sessionId) : null;
  const canNew = () => typeof newSession === 'function';

  function update() {
    const session = getSession();
    const show = !!session && modes.supportsSwitch(session.kind);
    if (chip.hidden !== !show) chip.hidden = !show;
    if (!show) { if (!menu.hidden) close(); return; }
    const info = sw.menuFor(session, { isMember: memberCheck });
    const busy = busyNow();
    const text = busy ? `权限 · ${busy.newSession ? '新建中…' : busy.restart ? '正在重启以切换…' : '切换中…'}` : `权限 · ${info.currentLabel}`;
    if (chip.dataset.rawLabel !== text) { chip.dataset.rawLabel = text; chip.textContent = text; }
    chip.dataset.mode = info.current;
    chip.dataset.route = info.route;
    chip.dataset.busy = busy ? '1' : '';
    chip.setAttribute('aria-label', '权限：' + info.currentLabel);
    chip.title = busy ? `正在${busy.newSession ? '用' : '切到'}「${busy.label}」${busy.newSession ? '新建会话' : ''}…`
      : info.enabled ? `当前权限：${info.currentLabel}。点开切换` : `当前权限：${info.currentLabel}。${info.reason}`;
    if (!menu.hidden && !pendingBypass && !pendingNew && !pendingFail && !pendingTerminal) paint(info);
  }

  function paint(info = sw.menuFor(getSession(), { isMember: memberCheck })) {
    if (pendingTerminal) {
      const label = modes.MODES[pendingTerminal.mode]?.label || pendingTerminal.mode;
      menu.innerHTML = `<div class="cs-confirm"><div class="cs-title">切到「${esc(label)}」要先关掉后台终端</div>`
        + `<p>${esc(pendingTerminal.message)}</p><p>只关这个会话自己的后台终端，聊天记录不受影响；之后再点「后台」会按新权限重新打开。</p>`
        + `<div class="cs-actions"><button type="button" class="cs-cancel">取消</button><button type="button" class="cs-go" data-close-terminal="${esc(pendingTerminal.mode)}">关掉后台终端并切换</button></div></div>`;
      return;
    }
    if (pendingFail) {
      const label = modes.MODES[pendingFail.mode]?.label || pendingFail.mode;
      const keep = modes.MODES[pendingFail.previous]?.label || pendingFail.previous;
      menu.innerHTML = `<div class="cs-confirm"><div class="cs-title">没切到「${esc(label)}」</div><p>${esc(pendingFail.message)}</p>`
        + `<div class="cs-actions"><button type="button" class="cs-cancel" data-keep="1">保持原档（${esc(keep)}）</button>`
        + `<button type="button" class="cs-go" data-go="${esc(pendingFail.mode)}" data-retry="1">重试</button></div></div>`;
      return;
    }
    if (pendingNew) {
      const label = modes.MODES[pendingNew]?.label || pendingNew;
      const risk = pendingNew === 'bypassPermissions' ? `<p>${esc(modes.BYPASS_RISK)}</p>` : '';
      menu.innerHTML = `<div class="cs-confirm"><div class="cs-title">用「${esc(label)}」新建会话</div>`
        + `<p>${esc(info.reason)}新会话用同一工作目录、同一账号，原会话保留在左侧。</p>${risk}`
        + `<div class="cs-actions"><button type="button" class="cs-cancel">取消</button><button type="button" class="cs-go" data-new="${esc(pendingNew)}">用新权限新建会话</button></div></div>`;
      return;
    }
    if (pendingBypass) {
      menu.innerHTML = `<div class="cs-confirm"><div class="cs-title">切到「完全放行（bypass）」</div><p>${esc(modes.BYPASS_RISK)}</p>`
        + '<div class="cs-actions"><button type="button" class="cs-cancel">取消</button><button type="button" class="cs-go" data-go="bypassPermissions">仍然切换</button></div></div>';
      return;
    }
    const newHere = info.newSession && canNew();
    const head = `<div class="cs-head">这个会话的权限${info.enabled ? '' : newHere ? '（换权限要新建会话）' : '（不能切换）'}</div>`;
    const items = info.options.map(o => {
      const disabled = !o.supported || !!busyNow() || (info.enabled ? false : !(newHere && !o.current));
      return `<button type="button" class="cs-item${o.current ? ' on' : ''}" data-mode="${esc(o.id)}" role="menuitemradio" aria-checked="${o.current}"`
        + `${disabled ? ' disabled aria-disabled="true"' : ''} title="${esc(o.desc)}">`
        + `<span class="cs-check">${o.current ? '✓' : ''}</span><span class="cs-main"><span class="cs-label">${esc(o.label)}${o.supported ? '' : '（不支持）'}</span>`
        + `<span class="cs-desc">${esc(o.desc)}</span></span></button>`;
    }).join('');
    const busy = busyNow();
    const note = busy ? `正在${busy.newSession ? '用' : busy.restart ? '重启以切到' : '切到'}「${esc(busy.label)}」${busy.newSession ? '新建会话' : ''}，已用 ${Math.max(0, Math.round((Date.now() - busy.startedAt) / 1000))} 秒…`
      : esc(newHere ? info.note : info.newSession ? info.reason : info.note);
    menu.innerHTML = head + items + `<div class="cs-note">${note}</div>`;
  }

  function showFail(fail) {
    if (disposed) return false;
    queuedFails.delete(sid());
    pendingBypass = false; pendingNew = null; pendingTerminal = null;
    pendingFail = fail;
    paint();
    menu.hidden = false;
    chip.setAttribute('aria-expanded', 'true');
    return true;
  }

  function close() { menu.hidden = true; pendingBypass = false; pendingNew = null; pendingFail = null; pendingTerminal = null; chip.setAttribute('aria-expanded', 'false'); }

  async function runBusy(entry, work) {
    const key = sid();
    inflight.set(key, { ...entry, startedAt: Date.now() });
    close();
    update();
    let timer = null;
    const timeout = new Promise(resolve => { timer = setTimer(() => resolve({ ok: false, timeout: true, message: '后端一直没回话。请看权限选择框显示的档，必要时再试一次' }), SWITCH_TIMEOUT_MS); });
    try {
      return await Promise.race([Promise.resolve().then(work).catch(error => ({ ok: false, message: error.message })), timeout]);
    } finally {
      clearTimer(timer);
      inflight.delete(key);
      update();
      repaintSession(key);
    }
  }

  // closeTerminal：用户点了「关掉后台终端并切换」（Issue #1005），后端先关这个会话的后台终端再切。
  async function apply(mode, { closeTerminal = false } = {}) {
    const session = getSession();
    const label = modes.MODES[mode]?.label || mode;
    // 要按新档重启的（终端会话、Claude 卡片切到完全放行）：按钮显示「正在重启以切换…」，几秒钟。
    const restart = !!session && sw.routeFor(session, { mode }).route === 'restart';
    const request = { sessionId: session?.id || sessionId, mode, ...(closeTerminal ? { closeTerminal: true } : {}) };
    const result = await runBusy({ mode, label, restart }, () => (invokeSwitch || (req => ipcRenderer.invoke('session:set-permission-mode', req)))(request));
    if (result?.ok) {
      // 切到完全放行时屏上挂着的确认由后端代答：说清放行了几项（autoAllowed）、没送到几项（autoAllowFailed，按钮还在，手点重试），不再说「从下一条消息起」。
      const pendingNote = [result.autoAllowed ? `屏上 ${result.autoAllowed} 项确认已自动放行，之后不再问` : '', result.autoAllowFailed ? `${result.autoAllowFailed} 项确认没送到，请在卡片上手点「允许」` : ''].filter(Boolean).join('；');
      const when = result.unchanged ? '本来就是这一档' : pendingNote || (result.appliesOn === 'next-turn' ? '从下一条消息起生效' : result.route === 'restart' ? '会话已按新档重启，聊天记录接着用' : '已生效');
      notify(`${result.terminalClosed ? '已关掉后台终端，' : ''}权限已切到「${label}」：${when}`, 'success');
    } else if (result?.error === 'terminal-open' && !closeTerminal && !disposed) {
      // 后台终端开着：就地在选择框里给一键「关掉后台终端并切换」，不只丢一句让用户自己去找终端在哪。
      pendingTerminal = { mode, message: result.message || '这个会话的后台终端正开着' };
      paint();
      menu.hidden = false;
      chip.setAttribute('aria-expanded', 'true');
    } else if (!result?.retry && (result?.error === 'not-ready' || result?.error === 'exited')) {
      // 已按新档重启、只是 CLI 还没准备好接收输入：档已经换了，提示去终端看一眼，不说「没有切换」。
      notify(result.message, 'warning');
    } else if (result?.retry) {
      // Claude 卡片按新档重启没切成：原因写在选择框里，就地给「重试」「保持原档」（审查 C3 P1-1）。
      notify('权限没有切换：' + (result.message || '后端没有确认'), 'error');
      const fail = { mode: result.retry.mode || mode, previous: result.retry.previous, message: result.message || '' };
      if (!showFail(fail)) {
        const key = request.sessionId;
        queuedFails.set(key, { fail, at: Date.now() });
        for (const other of mounted) { if (other.sid() === key && other.showFail(fail)) break; }
      }
    } else {
      notify('权限没有切换：' + (result?.timeout ? '切换超时，' : '') + (result?.message || '后端没有确认'), 'error');
    }
    return result;
  }

  async function createWith(mode) {
    const label = modes.MODES[mode]?.label || mode;
    const result = await runBusy({ mode, label, newSession: true }, () => newSession(mode));
    if (result?.ok) notify(`已用「${label}」新建会话，原会话保留在左侧`, 'success');
    else notify('没有新建会话：' + (result?.message || '原因未知'), 'error');
    return result;
  }

  chip.addEventListener('click', event => {
    event.preventDefault();
    if (!menu.hidden) { close(); return; }
    pendingBypass = false; pendingNew = null; pendingFail = null; pendingTerminal = null;
    paint();
    menu.hidden = false;
    chip.setAttribute('aria-expanded', 'true');
  });
  menu.addEventListener('click', event => {
    if (event.target.closest('[data-keep]')) { close(); return; }
    if (event.target.closest('.cs-cancel')) { pendingBypass = false; pendingNew = null; pendingTerminal = null; paint(); return; }
    if (event.target.closest('[data-retry]')) { const mode = pendingFail?.mode; pendingFail = null; if (mode && !busyNow()) void apply(mode); return; }
    if (busyNow()) return;
    const closeGo = event.target.closest('[data-close-terminal]');
    if (closeGo) { const mode = closeGo.getAttribute('data-close-terminal'); pendingTerminal = null; void apply(mode, { closeTerminal: true }); return; }
    const info = sw.menuFor(getSession(), { isMember: memberCheck });
    const create = event.target.closest('[data-new]');
    if (create) {
      const mode = create.getAttribute('data-new');
      if (!info.newSession || !canNew()) return;
      if (mode === 'bypassPermissions') lastPermission.acknowledgeBypass(storage);
      void createWith(mode);
      return;
    }
    const go = event.target.closest('[data-go]');
    const item = event.target.closest('[data-mode]');
    if (!go && (!item || item.disabled)) return;
    const mode = go ? go.getAttribute('data-go') : item.getAttribute('data-mode');
    if (mode === info.current) { close(); return; }
    // CodeAgent 终端：点档位先确认「用新权限新建会话」（原会话不动）。
    if (info.newSession) { if (canNew()) { pendingNew = mode; paint(info); } return; }
    if (!info.enabled) return;
    // 完全放开：给一次轻量的风险提示（和启动中心共用「已确认过」的记录，确认过就不再问）。
    if (!go && mode === 'bypassPermissions' && !lastPermission.bypassAcknowledged(storage)) { pendingBypass = true; paint(); return; }
    if (go && mode === 'bypassPermissions') lastPermission.acknowledgeBypass(storage);
    void apply(mode);
  });
  const outside = e => { if (!menu.hidden && !menu.contains(e.target) && !chip.contains(e.target)) close(); };
  const key = e => { if (!menu.hidden && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); chip.focus(); } };
  doc.addEventListener('pointerdown', outside, true);
  composer.addEventListener('keydown', key);
  const entry = { sid, update, showFail };
  mounted.add(entry);
  update();
  const queued = queuedFails.get(sid());
  if (queued) { if (Date.now() - queued.at <= QUEUED_FAIL_MS) showFail(queued.fail); else queuedFails.delete(sid()); }
  return {
    element: chip,
    update,
    apply,
    createWith,
    dispose() { disposed = true; mounted.delete(entry); doc.removeEventListener('pointerdown', outside, true); composer.removeEventListener('keydown', key); },
  };
}

module.exports = { mountPermissionChip, SWITCH_TIMEOUT_MS };
