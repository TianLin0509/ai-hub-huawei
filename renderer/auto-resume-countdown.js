'use strict';
// 自动续跑倒计时（W5，2026-12-12）：主进程续跑候选卡带 autoAt（外壳或 Hub 自己断的，见 core/auto-resume/decide.js），
// 这里到点替用户点一次「续跑」（走 renderer.js 同一条 认领 → 唤醒 → 提交闭环 → 收尾），输入栏上方显示倒计时：
//   「<会话> 将在 N 秒后自动续跑 · 原因」 [现在续] [取消] [这个会话不自动续]
// 发出后同一位置留 10 秒「已自动续跑 · 原因」；没发成给一句原因。没有倒计时中的卡时不挂任何定时器（怠速零开销）。
//
// 调度部分是纯逻辑（createAutoResumeScheduler），单测直接驱动；mountAutoResumeBar 只管 DOM。

const DONE_SHOW_MS = 10_000;

function rateCountdown(seconds, attempt, autoAt) {
  const at = new Date(autoAt);
  const clock = [at.getHours(), at.getMinutes(), at.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
  return `限流，约 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒后自动继续（第 ${Number(attempt)} 次，${clock}）`;
}

function createAutoResumeScheduler({ now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, run, onChange = () => {} } = {}) {
  const timers = new Map();   // key -> { handle, card }
  const results = new Map();  // key -> { at, ok, text, title, sessionId }
  const resultTimers = new Map(); // key -> 结果提示的收起定时器（同一 key 再次出结果时先撤旧的，审查 r1 P2-3）
  const running = new Set();
  // 同组另一会话正在探测时，主进程可能在 prepare 返回前就发来新的时间。
  const pendingUpdates = new Map();
  const fired = new Map();    // key -> 已经发起过的那次倒计时（autoAt）：同一次倒计时只发一次，不被旧清单重放（审查 r1 P0-2）
  const emit = () => { try { onChange(); } catch { /* 只影响界面 */ } };

  async function fire(key, { immediate = false } = {}) {
    const entry = timers.get(key);
    timers.delete(key);
    if (!entry || running.has(key)) return;
    // 系统计时器可能早到几毫秒。限流服务端给的时间是下界，未到点就重新等待。
    if (!immediate && entry.card.cause === 'rate' && entry.card.autoAt > now()) { arm(entry.card); return; }
    fired.set(key, Number(entry.card.autoAt));
    if (fired.size > 200) fired.delete(fired.keys().next().value);
    running.add(key); emit();
    let res;
    try { res = await run(key, entry.card, { immediate }); } catch (error) { res = { ok: false, message: (error && error.message) || '原因不明' }; }
    running.delete(key);
    const update = pendingUpdates.get(key);
    pendingUpdates.delete(key);
    if (update) { arm(update); emit(); return; }
    // 限流可能连续重试，成功送达不逐次弹结果，下一次倒计时仍由主进程推送。
    if (entry.card.cause === 'rate' && res?.ok) { emit(); return; }
    const label = entry.card.autoReason || entry.card.label || '外壳或 Hub 中断';
    results.set(key, { at: now(), ok: !!(res && res.ok), sessionId: entry.card.sessionId, title: entry.card.title || '',
      text: res && res.ok ? `已自动续跑 · 原因：${label}` : (res && res.message) || '没有自动续跑' });
    emit();
    clearTimer(resultTimers.get(key));
    const t = setTimer(() => { resultTimers.delete(key); results.delete(key); emit(); }, DONE_SHOW_MS);
    t?.unref?.();
    resultTimers.set(key, t);
  }

  // 已经发起过的同一次倒计时（同 key、同 autoAt）不再排，主进程给了新的倒计时才排。
  function arm(card) {
    const key = card.key;
    const handle = setTimer(() => { void fire(key); }, Math.max(0, Number(card.autoAt) - now()));
    timers.set(key, { handle, card });
  }
  function sync(cards = []) {
    const want = new Map();
    for (const c of Array.isArray(cards) ? cards : []) {
      if (c && c.key && Number(c.autoAt) > 0 && c.action === 'remind' && !c.claimedBy && fired.get(c.key) !== Number(c.autoAt)) want.set(c.key, c);
    }
    let changed = false;
    for (const [key, entry] of [...timers]) {
      const next = want.get(key);
      if (!next || Number(next.autoAt) !== Number(entry.card.autoAt)) { clearTimer(entry.handle); timers.delete(key); changed = true; }
      else entry.card = next;
    }
    for (const key of running) {
      if (want.get(key)?.cause === 'rate') pendingUpdates.set(key, want.get(key));
      else pendingUpdates.delete(key);
    }
    for (const [key, card] of want) {
      if (timers.has(key) || running.has(key)) continue;
      arm(card);
      changed = true;
    }
    if (changed) emit();
  }

  // 「现在续」：用户显式确认，不等倒计时立刻发（immediate；仍核草稿、记次数）。
  function runNow(key) {
    const entry = timers.get(key);
    if (!entry) return false;
    clearTimer(entry.handle);
    void fire(key, { immediate: true });
    return true;
  }
  // 「取消」「这个会话不自动续」之后：本地先撤，主进程推来的新清单再对齐。
  function drop(key) {
    pendingUpdates.delete(key);
    const entry = timers.get(key);
    if (!entry) return;
    clearTimer(entry.handle); timers.delete(key); emit();
  }
  // 会话被关闭 / 删除、用户在这个会话里打字：这个会话的倒计时全撤，返回撤掉的 key（审查 r1 P0-4、P1-3）。
  function dropSession(sessionId) {
    const keys = [];
    for (const [key, card] of pendingUpdates) if (card.sessionId === sessionId) { pendingUpdates.delete(key); keys.push(key); }
    for (const [key, entry] of [...timers]) if (entry.card.sessionId === sessionId) { clearTimer(entry.handle); timers.delete(key); keys.push(key); }
    if (keys.length) emit();
    return keys;
  }
  const hasPendingFor = sessionId => [...timers.values()].some(e => e.card.sessionId === sessionId);

  function view() {
    const t = now();
    const pending = [...timers.entries()].map(([key, { card }]) => ({ key, sessionId: card.sessionId, title: card.title || '', reason: card.autoReason || card.label || '',
      ...(card.rateAttempt ? { rateAttempt: card.rateAttempt, autoAt: card.autoAt } : {}),
      secondsLeft: Math.max(0, Math.ceil((Number(card.autoAt) - t) / 1000)) })).sort((a, b) => a.secondsLeft - b.secondsLeft);
    const busy = [...running];
    const done = [...results.entries()].map(([key, r]) => ({ key, ...r }));
    return { pending, busy, done };
  }
  // 侧栏小标用：这个会话最近 10 秒内被自动续上了没有。
  const recentlyResumed = sessionId => [...results.values()].some(r => r.ok && r.sessionId === sessionId);
  return { sync, runNow, drop, dropSession, hasPendingFor, view, recentlyResumed, isPending: key => timers.has(key) };
}

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function rateSummary(p, count) {
  const time = p.secondsLeft < 60 ? p.secondsLeft + ' 秒' : Math.round(p.secondsLeft / 60) + ' 分钟';
  return (count > 1 ? count + ' 个会话在等限流，最近一个约 ' : '限流，约 ') + time + '后自动继续';
}

function barHtml(v, expanded = false) {
  const rows = [];
  const rates = v.pending.filter(p => p.rateAttempt);
  const normal = v.pending.filter(p => !p.rateAttempt);
  if (rates.length) {
    const first = rates[0], single = rates.length === 1;
    const name = single ? `<strong>${esc(first.title || '会话')}</strong>` : '';
    const cancel = single && !expanded ? `<button type="button" class="arc-btn" data-arc="cancel" data-key="${esc(first.key)}">取消</button>` : '';
    rows.push(`<div class="arc-summary"><button type="button" class="arc-toggle" data-arc="toggle" aria-expanded="${expanded}">${name}<span data-arc-summary>${rateSummary(first, rates.length)}</span></button>${cancel}</div>`);
  }
  for (const p of normal.slice(0, 3).concat(expanded ? rates : [])) {
    rows.push(`<div class="arc-row" data-key="${esc(p.key)}">
      <div class="arc-text"><strong>${esc(p.title || '会话')}</strong> ${p.rateAttempt
        ? `<span data-arc-time>${esc(rateCountdown(p.secondsLeft, p.rateAttempt, p.autoAt))}</span>`
        : `将在 <b>${p.secondsLeft}</b> 秒后自动续跑<span class="arc-reason"> · 原因：${esc(p.reason)}</span>`}</div>
      <div class="arc-actions"><button type="button" class="arc-btn arc-primary" data-arc="now" data-key="${esc(p.key)}">${p.rateAttempt ? '立即继续' : '现在续'}</button>
      <button type="button" class="arc-btn" data-arc="cancel" data-key="${esc(p.key)}">取消</button>
      <button type="button" class="arc-btn arc-link" data-arc="session-off" data-key="${esc(p.key)}" data-session-id="${esc(p.sessionId)}">这个会话不自动续</button></div></div>`);
  }
  if (normal.length > 3) rows.push(`<div class="arc-more">还有 ${normal.length - 3} 个会话在倒计时</div>`);
  for (const key of v.busy) rows.push(`<div class="arc-row arc-busy" data-key="${esc(key)}"><div class="arc-text">正在自动续跑…</div></div>`);
  for (const d of v.done.slice(-3)) rows.push(`<div class="arc-row ${d.ok ? 'arc-ok' : 'arc-fail'}" data-key="${esc(d.key)}"><div class="arc-text"><strong>${esc(d.title || '会话')}</strong> ${esc(d.text)}</div></div>`);
  return rows.join('');
}

// 把提示条放进输入栏所在的纵向布局，群聊和分屏都由实际可用宽度决定。
// 聊天记录是绝对定位的，给它复用输入栏原有的让位高度。
function dockBar(document, el) {
  const panels = [document.getElementById('terminal-panel'), document.querySelector('.split-secondary')].filter(Boolean);
  const meeting = document.getElementById('meeting-room-panel');
  let host = null;
  function place() {
    const group = meeting?.getClientRects().length && document.getElementById('mr-input-row');
    // 分屏的左侧为只读会话时，把提示条放在右侧可用的输入框上方。
    const input = group || panels.map(p => p.querySelector('.floating-input-bar.visible')).find(b => b?.getClientRects().length);
    const next = input?.parentElement || document.body;
    if (host !== next) {
      if (panels.includes(host)) host.style.removeProperty('--arc-h');
      host = next;
    }
    if (el.parentNode !== host || (input && el.nextSibling !== input)) host.insertBefore(el, input || null);
    if (panels.includes(host)) host.style.setProperty('--arc-h', `calc(${el.offsetHeight}px + var(--arc-gap))`);
  }
  const resize = new ResizeObserver(place);
  for (const node of [...panels, meeting, el]) if (node) resize.observe(node);
  const children = new MutationObserver(place);
  for (const panel of panels) children.observe(panel, { childList: true });
  place();
  return () => {
    resize.disconnect();
    children.disconnect();
    if (panels.includes(host)) host.style.removeProperty('--arc-h');
    el.remove();
  };
}

// 展开选择只活在本窗口。每秒只改时间文字，避免重新创建按钮而丢掉键盘焦点。
function mountAutoResumeBar({ document, scheduler, onCancel, onSessionOff }) {
  let el = null, ticker = null, expanded = false, undock = null;
  const ensure = () => {
    if (el) return el;
    el = document.createElement('div');
    el.className = 'auto-resume-bar';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.addEventListener('click', event => {
      const btn = event.target.closest('[data-arc]');
      if (!btn) return;
      if (btn.dataset.arc === 'toggle') {
        const focused = document.activeElement === btn;
        expanded = !expanded;
        paint();
        if (focused) el.querySelector('[data-arc="toggle"]')?.focus({ preventScroll: true });
        return;
      }
      const key = btn.dataset.key;
      btn.disabled = true;
      if (btn.dataset.arc === 'now') { scheduler.runNow(key); return; }
      if (btn.dataset.arc === 'cancel') { scheduler.drop(key); void Promise.resolve(onCancel(key)).catch(() => {}); return; }
      if (btn.dataset.arc === 'session-off') { scheduler.drop(key); void Promise.resolve(onSessionOff(btn.dataset.sessionId, key)).catch(() => {}); }
    });
    return el;
  };
  function tick() {
    const { pending } = scheduler.view();
    const rates = pending.filter(p => p.rateAttempt);
    const summary = el.querySelector('[data-arc-summary]');
    if (summary && rates.length) {
      const text = rateSummary(rates[0], rates.length);
      if (summary.textContent !== text) summary.textContent = text;
    }
    const byKey = new Map(pending.map(p => [p.key, p]));
    for (const row of el.querySelectorAll('.arc-row[data-key]')) {
      const p = byKey.get(row.dataset.key);
      if (!p) continue;
      const clock = row.querySelector('[data-arc-time], .arc-text b');
      if (clock) clock.textContent = p.rateAttempt ? rateCountdown(p.secondsLeft, p.rateAttempt, p.autoAt) : String(p.secondsLeft);
    }
  }
  function paint() {
    const v = scheduler.view();
    const any = v.pending.length || v.busy.length || v.done.length;
    if (!any) {
      undock?.(); undock = null;
      if (ticker) { clearInterval(ticker); ticker = null; }
      return;
    }
    const node = ensure();
    node.innerHTML = barHtml(v, expanded);
    if (!undock) undock = dockBar(document, node);
    if (v.pending.length && !ticker) ticker = setInterval(tick, 1000);
    if (!v.pending.length && ticker) { clearInterval(ticker); ticker = null; }
  }
  return { paint };
}

module.exports = { createAutoResumeScheduler, mountAutoResumeBar, barHtml, rateCountdown, DONE_SHOW_MS };
