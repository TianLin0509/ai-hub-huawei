'use strict';
// 后台终端第一次打开要现起进程，这几秒盖一层小动画（沿用开场动画的群星汇聚），不让用户对着黑屏。
// 动画不增加等待：很快就绪的不显示，终端一画出内容就淡出，保温中的终端直接秒开。
const SHOW_DELAY_MS = 180;
const SETTLE_MS = 140;
const FADE_MS = 200;
const LONG_WAIT_MS = 8_000;
const MAX_MS = 150_000; // 和 DSH 启动等待上限一致，电脑很忙时也不提前露出黑屏。
const READY_CHARS = 12;
const STAR_COLORS = ['#ff8c64', '#fff5e6', '#6e96ff', '#5adcf0', '#aa82ff'];

// 只数屏幕上真正看得见的字符，终端控制序列不算。
function visibleLength(data) {
  return String(data || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/[\x00-\x20\x7f]/g, '').length;
}

function solidColor(view, element) {
  if (!element) return null;
  const match = /rgba?\(([^)]+)\)/.exec(view.getComputedStyle(element).backgroundColor || '');
  if (!match) return null;
  const parts = match[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  return parts.length > 3 && parts[3] === 0 ? null : parts.slice(0, 3);
}

// 结构化会话从「⋯」打开真实终端时显示「已等待 N 秒（通常约 X 秒）」（设计 v2 §4.3 / v2.1 R1、R2）。
function elapsedText(seconds, expectSec, slow) {
  const base = `已等待 ${Math.max(0, Math.floor(seconds))} 秒${expectSec > 0 ? `（通常约 ${expectSec} 秒）` : ''}`;
  return slow ? `${base} · 可以先回卡片继续对话` : base;
}

function mountOverlay({ document, window, host, elapsed = null }) {
  const el = document.createElement('div');
  el.className = 'terminal-warmup';
  el.setAttribute('role', 'status');
  const stars = STAR_COLORS.map((color, index) => `<i class="terminal-warmup-star" style="--c:${color};--a:${index * 72}deg"></i>`).join('');
  el.innerHTML = `<div class="terminal-warmup-stage" aria-hidden="true">${stars}<b class="terminal-warmup-ring"></b><b class="terminal-warmup-core"></b></div>`
    + '<strong>正在打开真实终端</strong><span>第一次需要几秒，之后 3 分钟内再开是秒开</span>';
  if (elapsed) el.querySelector('span').textContent = elapsedText(0, elapsed.expectSec, false);
  const container = host?.querySelector?.('.terminal-container');
  const rgb = solidColor(window, container?.querySelector?.('.xterm-viewport')) || solidColor(window, container);
  if (rgb) {
    el.style.setProperty('--warmup-bg', `rgb(${rgb.join(',')})`);
    if ((0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255 > 0.6) el.classList.add('is-light');
  }
  document.body.appendChild(el);
  const box = target => {
    const rect = target?.getBoundingClientRect?.();
    return rect && rect.width > 40 && rect.height > 40 ? rect : null;
  };
  let last = null, frame = 0;
  // 接力时终端容器会被重建，容器短暂不在时停在上一次的位置。
  const place = () => {
    last = box(host?.querySelector?.('.terminal-container')) || last || box(host);
    if (last) Object.assign(el.style, { left: `${last.left}px`, top: `${last.top}px`, width: `${last.width}px`, height: `${last.height}px` });
    frame = window.requestAnimationFrame(place);
  };
  place();
  const remove = () => { window.cancelAnimationFrame(frame); el.remove(); };
  let slowNow = false, lastSec = 0;
  return {
    slow() {
      slowNow = true;
      el.querySelector('span').textContent = elapsed ? elapsedText(lastSec, elapsed.expectSec, true) : '还在连接，可以先回卡片继续对话';
    },
    tick(seconds) { lastSec = seconds; if (elapsed) el.querySelector('span').textContent = elapsedText(seconds, elapsed.expectSec, slowNow); },
    leave() { el.classList.add('is-leaving'); window.setTimeout(remove, FADE_MS); },
    remove,
  };
}

function createTerminalWarmup({ document, window, hostFor = () => null, mount = mountOverlay, timers = window }) {
  let current = null;
  const stopTimers = value => { for (const key of ['showTimer', 'slowTimer', 'settleTimer', 'maxTimer', 'tickTimer']) timers.clearTimeout(value[key]); };
  const finish = value => {
    if (current !== value) return;
    current = null;
    stopTimers(value);
    value.view?.leave();
  };
  const cancel = sessionId => {
    if (!current || (sessionId && current.sessionId !== sessionId)) return;
    const value = current;
    current = null;
    stopTimers(value);
    value.view?.remove();
  };
  // opts.elapsed = { expectSec }：显示「已等待 N 秒」（结构化会话的「⋯ → 打开真实终端」用；旧试点不传，文案不变）。
  const begin = (sessionId, opts = {}) => {
    if (current?.sessionId === sessionId) return;
    cancel();
    const elapsed = opts && opts.elapsed ? { expectSec: Number(opts.elapsed.expectSec) || 0 } : null;
    const value = current = { sessionId, chars: 0, view: null, settling: false, startedAt: Date.now() };
    value.showTimer = timers.setTimeout(() => {
      if (current !== value) return;
      value.view = mount({ document, window, host: hostFor(), elapsed });
      value.slowTimer = timers.setTimeout(() => value.view?.slow(), LONG_WAIT_MS);
      if (elapsed) {
        let seconds = 0;
        const tick = () => {
          if (current !== value) return;
          seconds += 1;
          value.view?.tick?.(seconds);
          value.tickTimer = timers.setTimeout(tick, 1000);
        };
        value.tickTimer = timers.setTimeout(tick, 1000 - SHOW_DELAY_MS);
      }
    }, SHOW_DELAY_MS);
    value.maxTimer = timers.setTimeout(() => finish(value), MAX_MS);
  };
  const output = (sessionId, data) => {
    const value = current;
    if (!value || value.sessionId !== sessionId || value.settling) return;
    value.chars += visibleLength(data);
    if (value.chars < READY_CHARS) return;
    if (!value.view) { cancel(); return; }
    value.settling = true;
    value.settleTimer = timers.setTimeout(() => finish(value), SETTLE_MS);
  };
  // 调用方已确认终端就绪（结构化会话交接完成）：有动画就淡出，没显示出来就直接撤掉。
  const done = sessionId => {
    const value = current;
    if (!value || value.sessionId !== sessionId) return;
    if (!value.view) { cancel(); return; }
    finish(value);
  };
  return { begin, output, cancel, done, activeSession: () => current?.sessionId || null };
}

// 结构化会话「打开真实终端」的动画收尾判断。发起交接时状态还是「结构化 · 空闲」，
// 主进程的「交接中」要稍后才到；在那之前收到的状态变化不能当作「交接已结束」把动画撤掉。
// 收尾规则：失败 → 撤掉；到了终端 → 淡出；见过「交接中」后又回到结构化（回滚）→ 撤掉；
// 请求已返回而状态仍是结构化（没有发生交接）→ 撤掉。
function createChannelWarmupGate({ warmup, getState }) {
  const pending = new Map();
  const conclude = (sessionId, state) => {
    pending.delete(sessionId);
    if (state?.phase === 'failed' || !state || state.channel === 'structured') warmup.cancel(sessionId);
    else warmup.done(sessionId);
  };
  const sync = sessionId => {
    const entry = pending.get(sessionId);
    if (!entry) return;
    const state = getState(sessionId);
    if (!state) return;
    if (state.phase === 'handing-off') { entry.sawHandoff = true; return; }
    if (state.phase === 'failed' || state.channel !== 'structured' || entry.sawHandoff || entry.settled) conclude(sessionId, state);
  };
  return {
    begin(sessionId, opts) {
      // 同一会话的打开还在进行（重复点击）：沿用原登记，不把已见过的「交接中」清掉。
      if (!pending.has(sessionId)) pending.set(sessionId, { sawHandoff: false, settled: false });
      warmup.begin(sessionId, opts);
    },
    sync,
    // 交接请求已返回：ok=false 或延后 → 立即撤掉；否则按当前状态收尾（仍在交接中就继续等状态事件）。
    settle(sessionId, result) {
      const entry = pending.get(sessionId);
      if (!entry) return;
      // busy = 同一个打开请求已在进行（重复点击）：动画属于正在跑的那一次，不撤。
      if (result?.ok === false && result?.error === 'busy') return;
      if (result?.ok === false || result?.deferred) { pending.delete(sessionId); warmup.cancel(sessionId); return; }
      entry.settled = true;
      sync(sessionId);
    },
    has: sessionId => pending.has(sessionId),
    // 会话关闭：清掉登记并撤掉动画。
    drop(sessionId) { if (pending.delete(sessionId)) warmup.cancel(sessionId); },
  };
}

module.exports = { createChannelWarmupGate, createTerminalWarmup, visibleLength, elapsedText, SHOW_DELAY_MS, SETTLE_MS, LONG_WAIT_MS, MAX_MS };
