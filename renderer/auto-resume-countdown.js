'use strict';
// 自动续跑倒计时（W5，2026-12-12）：主进程续跑候选卡带 autoAt（外壳或 Hub 自己断的，见 core/auto-resume/decide.js），
// 这里到点替用户点一次「续跑」（走 renderer.js 同一条 认领 → 唤醒 → 提交闭环 → 收尾），并在右下角给一条看得见的倒计时：
//   「<会话> 将在 N 秒后自动续跑 · 原因」 [现在续] [取消] [这个会话不自动续]
// 发出后同一位置留 10 秒「已自动续跑 · 原因」；没发成给一句原因。没有倒计时中的卡时不挂任何定时器（怠速零开销）。
//
// 调度部分是纯逻辑（createAutoResumeScheduler），单测直接驱动；mountAutoResumeBar 只管 DOM。

const DONE_SHOW_MS = 10_000;

function createAutoResumeScheduler({ now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, run, onChange = () => {} } = {}) {
  const timers = new Map();   // key -> { handle, card }
  const results = new Map();  // key -> { at, ok, text, title, sessionId }
  const resultTimers = new Map(); // key -> 结果提示的收起定时器（同一 key 再次出结果时先撤旧的，审查 r1 P2-3）
  const running = new Set();
  const fired = new Map();    // key -> 已经发起过的那次倒计时（autoAt）：同一次倒计时只发一次，不被旧清单重放（审查 r1 P0-2）
  const emit = () => { try { onChange(); } catch { /* 只影响界面 */ } };

  async function fire(key, { immediate = false } = {}) {
    const entry = timers.get(key);
    timers.delete(key);
    if (!entry || running.has(key)) return;
    fired.set(key, Number(entry.card.autoAt));
    if (fired.size > 200) fired.delete(fired.keys().next().value);
    running.add(key); emit();
    let res;
    try { res = await run(key, entry.card, { immediate }); } catch (error) { res = { ok: false, message: (error && error.message) || '原因不明' }; }
    running.delete(key);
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
    for (const [key, card] of want) {
      if (timers.has(key) || running.has(key)) continue;
      const handle = setTimer(() => { void fire(key); }, Math.max(0, Number(card.autoAt) - now()));
      timers.set(key, { handle, card });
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
    const entry = timers.get(key);
    if (!entry) return;
    clearTimer(entry.handle); timers.delete(key); emit();
  }
  // 会话被关闭 / 删除、用户在这个会话里打字：这个会话的倒计时全撤，返回撤掉的 key（审查 r1 P0-4、P1-3）。
  function dropSession(sessionId) {
    const keys = [];
    for (const [key, entry] of [...timers]) if (entry.card.sessionId === sessionId) { clearTimer(entry.handle); timers.delete(key); keys.push(key); }
    if (keys.length) emit();
    return keys;
  }
  const hasPendingFor = sessionId => [...timers.values()].some(e => e.card.sessionId === sessionId);

  function view() {
    const t = now();
    const pending = [...timers.entries()].map(([key, { card }]) => ({ key, sessionId: card.sessionId, title: card.title || '', reason: card.autoReason || card.label || '',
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

function barHtml(v) {
  const rows = [];
  for (const p of v.pending.slice(0, 3)) {
    rows.push(`<div class="arc-row" data-key="${esc(p.key)}">
      <div class="arc-text"><strong>${esc(p.title || '会话')}</strong> 将在 <b>${p.secondsLeft}</b> 秒后自动续跑<span class="arc-reason"> · 原因：${esc(p.reason)}</span></div>
      <div class="arc-actions"><button type="button" class="arc-btn arc-primary" data-arc="now" data-key="${esc(p.key)}">现在续</button>
      <button type="button" class="arc-btn" data-arc="cancel" data-key="${esc(p.key)}">取消</button>
      <button type="button" class="arc-btn arc-link" data-arc="session-off" data-key="${esc(p.key)}" data-session-id="${esc(p.sessionId)}">这个会话不自动续</button></div></div>`);
  }
  if (v.pending.length > 3) rows.push(`<div class="arc-more">还有 ${v.pending.length - 3} 个会话在倒计时</div>`);
  for (const key of v.busy) rows.push(`<div class="arc-row arc-busy" data-key="${esc(key)}"><div class="arc-text">正在自动续跑…</div></div>`);
  for (const d of v.done.slice(-3)) rows.push(`<div class="arc-row ${d.ok ? 'arc-ok' : 'arc-fail'}" data-key="${esc(d.key)}"><div class="arc-text"><strong>${esc(d.title || '会话')}</strong> ${esc(d.text)}</div></div>`);
  return rows.join('');
}

// DOM：右下角一条，只在有倒计时 / 正在续 / 刚有结果时出现；倒计时中每秒刷新数字，其余时候不挂定时器。
function mountAutoResumeBar({ document, scheduler, onCancel, onSessionOff }) {
  let el = null, ticker = null;
  const ensure = () => {
    if (el) return el;
    el = document.createElement('div');
    el.className = 'auto-resume-bar';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.addEventListener('click', event => {
      const btn = event.target.closest('[data-arc]');
      if (!btn) return;
      const key = btn.dataset.key;
      btn.disabled = true;
      if (btn.dataset.arc === 'now') { scheduler.runNow(key); return; }
      if (btn.dataset.arc === 'cancel') { scheduler.drop(key); void Promise.resolve(onCancel(key)).catch(() => {}); return; }
      if (btn.dataset.arc === 'session-off') { scheduler.drop(key); void Promise.resolve(onSessionOff(btn.dataset.sessionId, key)).catch(() => {}); }
    });
    document.body.appendChild(el);
    return el;
  };
  function paint() {
    const v = scheduler.view();
    const any = v.pending.length || v.busy.length || v.done.length;
    if (!any) { if (el) el.hidden = true; if (ticker) { clearInterval(ticker); ticker = null; } return; }
    const node = ensure();
    node.hidden = false;
    node.innerHTML = barHtml(v);
    if (v.pending.length && !ticker) ticker = setInterval(paint, 1000);
    if (!v.pending.length && ticker) { clearInterval(ticker); ticker = null; }
  }
  return { paint };
}

module.exports = { createAutoResumeScheduler, mountAutoResumeBar, barHtml, DONE_SHOW_MS };
