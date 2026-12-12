'use strict';

// 发送遇上「暂时」状态（回答中发终端命令、Lite 回答中 /compact 或终端命令还在代输入、ACP 正在停止 / 配置确认中、
//   Claude 原生正在停止）不再拦下弹提示，改成排队：输入框底栏一行灰字「排队中 · …」+「取消」，条件解除后自动发出
//   （2026-12-05 提示盘点 S11/S22/S23/S28）。S09（后台任务）与 S41（助理）保留原拦截，理由见交付记录：
//   后台功能会复用同一会话多轮提问、助理并发提交会踩在途回执，排队自动发会插队。
// 一旦进入「正在发送」只等这次提交的结果：不计超时、不能取消、不能重发，结果回来按结果收尾（审查 r3 P0-1）。
// 每个会话最多排 1 条：再来一条时不替换，留在输入框并说明「已有一条在排队」——替换会把前一条悄悄挤掉，
//   用户未必记得它写了什么；留在输入框两条都看得见、一条不丢。
// 60 秒还没解除就不再自动等：灰字改成原因，给「重试」「去后台看」「取消」，不一直挂着。

const STUCK_MS = 60000;
// 在途兜底：提交 5 分钟还没有结果（主进程自己 120 秒就会超时，正常到不了这里），不再干等：
//   不重发，灰字改说「结果不明，请到会话里核对」，原文放回输入框，从排队和存储里清掉（审查 r3 复核 P2）。
const SENDING_GIVE_UP_MS = 5 * 60000;
const UNCERTAIN_NOTE = '这条结果不明，请到会话里核对；原文已放回输入框';
const TICK_MS = 1000;
const RETRY_GAP_MS = 1500;
// 界面看不到就绪信号的原因（ACP 配置确认中、助理上一条在提交）只能重试：间隔拉到 5 秒，60 秒内最多 12 次（审查 r2 P1-2）。
const BLIND_RETRY_GAP_MS = 5000;
const STORE_PREFIX = 'hub.deferred-send.v1:';

// 主进程明确「没发出、几秒内会自己解除」的拒收：按 code 认，不按文案认。
const TRANSIENT_CODES = new Set([
  'busy-transient',               // ACP：正在停止、原生配置正在确认
  'CLAUDE_CANCELLING',            // Claude 原生：正在停止（停止超时、结果不明时主进程不标 notSent，不进排队）
  'lite-busy',                    // CodeAgent-Lite：回答中 /compact、终端命令还在代输入
]);

const REASONS = {
  answering: { waiting: '排队中 · 等当前回答结束后自动执行', stuck: '已等满 60 秒，这条未执行，请确认是否重试', backstage: true },
  transient: { waiting: '排队中 · 会话就绪后自动发送', stuck: '会话一直没有就绪（可能正在停止或配置未确认），这条还没发', backstage: true, blind: true },
};
const retryGap = reason => (REASONS[reason]?.blind ? BLIND_RETRY_GAP_MS : RETRY_GAP_MS);

function reasonFromResult(result) {
  if (!result || result.ok !== false || result.notSent !== true || result.unconfirmed) return null;
  const code = [result.code, result.error].find(value => TRANSIENT_CODES.has(value));
  if (!code) return null;
  if (code === 'lite-busy') return 'answering';
  return 'transient';
}

function excerpt(text, max = 24) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max) + '…' : flat;
}

function createDeferredSendQueue({
  document, now = () => Date.now(), setInterval: setIntervalFn = setInterval, clearInterval: clearIntervalFn = clearInterval,
  getSession, findInputBox, restoreText, notify = () => {}, openBackstage = () => {}, storage = null,
} = {}) {
  // 排队中的原文同步写进 localStorage：界面重新载入、Hub 重启后，输入栏挂上时放回输入框（审查 r2 P1-1）。
  // 进入「正在发送」时改记 sending：这时重新载入，结果不明（可能已经发出），取回时提示核对、不当作没发的原文（审查 r2 复核 P2）。
  const persist = entry => { try { storage?.setItem(STORE_PREFIX + entry.sessionId, JSON.stringify({ text: entry.text, skill: entry.skill || null, at: entry.since, state: entry.state === 'sending' ? 'sending' : 'queued' })); } catch { /* 存不下不影响排队本身 */ } };
  const unpersist = sessionId => { try { storage?.removeItem(STORE_PREFIX + sessionId); } catch { /* 同上 */ } };
  const entries = new Map();
  let timer = null;
  let attemptSeq = 0;

  function noteFor(inputBox) {
    const note = require('./composer-queued-note').ensureQueuedNote({ document, inputBox });
    if (!note) return null;
    if (note._hideTimer) { clearTimeout(note._hideTimer); note._hideTimer = null; }
    return note;
  }

  function button(label, onClick) {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'composer-queued-action';
    node.textContent = label;
    node.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); onClick(); });
    return node;
  }

  function render(entry) {
    const inputBox = findInputBox(entry.sessionId);
    if (!inputBox) return;
    const note = noteFor(inputBox);
    if (!note) return;
    const reason = REASONS[entry.reason] || REASONS.transient;
    const stuck = entry.state === 'stuck';
    note.replaceChildren();
    note.classList.add('is-deferred');
    note.classList.toggle('is-stuck', stuck);
    note.dataset.deferredSession = entry.sessionId;
    const label = document.createElement('span');
    label.className = 'composer-queued-text';
    label.textContent = stuck ? reason.stuck : entry.state === 'sending' ? '正在发送排队的这条…' : reason.waiting;
    note.append(label);
    note.title = `排队的这条：${excerpt(entry.text, 80)}`;
    if (stuck) {
      note.append(button('重试', () => retry(entry.sessionId)));
      if (reason.backstage) note.append(button('去后台看', () => openBackstage(entry.sessionId)));
    }
    if (entry.state !== 'sending') note.append(button('取消', () => cancel(entry.sessionId)));
    note.hidden = false;
  }

  function hide(sessionId) {
    const inputBox = findInputBox(sessionId);
    const note = inputBox && require('./composer-queued-note').findQueuedNote(inputBox);
    if (note?.classList.contains('is-deferred') && note.dataset.deferredSession === sessionId) {
      note.replaceChildren();
      note.classList.remove('is-deferred', 'is-stuck');
      delete note.dataset.deferredSession;
      note.hidden = true;
    }
  }

  function ensureTimer() {
    // 全部停在手动确认时不轮询；休眠和删除由会话事件收尾。
    let needed = false;
    for (const entry of entries.values()) {
      if (entry.state !== 'stuck') { needed = true; break; }
    }
    if (timer == null && needed) timer = setIntervalFn(tick, TICK_MS);
    if (timer != null && !needed) { clearIntervalFn(timer); timer = null; }
  }

  function remove(sessionId) {
    entries.delete(sessionId);
    unpersist(sessionId);
    hide(sessionId);
    ensureTimer();
  }

  // 放回原文：输入框（或草稿）里已有新写的字就接在后面，不覆盖。
  // 条目已清掉后在底栏留一句说明，几秒后收起（与「排队中 · 上一条结束后执行」同一个位置、同一种灰字）。
  function flash(sessionId, text) {
    const inputBox = findInputBox(sessionId);
    const note = inputBox && noteFor(inputBox);
    if (!note) { notify(text, 'info', sessionId); return; }
    note.replaceChildren();
    note.classList.remove('is-deferred', 'is-stuck');
    note.textContent = text;
    note.title = text;
    note.hidden = false;
    note._hideTimer = setTimeout(() => { note._hideTimer = null; note.hidden = true; }, 8000);
  }

  function giveBack(entry, why) {
    remove(entry.sessionId);
    restoreText(entry.sessionId, entry.text, why, entry.skill || null);
  }

  // attempt：被挡回时带上那次发送的代号，只认同一次在途；不带代号的（用户新发的同文）一律不当作重排（审查 r4 P1-1）。
  function enqueue({ sessionId, text, reason, isBlocked, fire, skill, attempt, needsComposer = false }) {
    const existing = entries.get(sessionId);
    if (existing && existing.state === 'sending' && existing.text === text && attempt != null && existing.attempt === attempt) {
      // 在途期间可能已休眠或删除。仅在明确拒收之后退回，不能指望已停止的计时器再处理。
      if (returnIfUnavailable(existing, getSession(sessionId))) return { ok: true, returned: true };
      // 排队的这条发出去又被同类状态挡回：接着排，60 秒从第一次排队算起；没给新判据就沿用原来的。
      Object.assign(existing, { reason, state: 'waiting', lastTry: now(), ...(isBlocked ? { isBlocked } : {}), ...(fire ? { fire } : {}) });
      if (now() - existing.since >= STUCK_MS || REASONS[reason]?.manual) existing.state = 'stuck';
      persist(existing);
      render(existing);
      ensureTimer();
      return { ok: true, requeued: true };
    }
    if (existing) return { ok: false, code: 'already-queued', message: '已有一条在排队，这条留在输入框，前一条发出后再发' };
    if (attempt != null) return { ok: false, code: 'stale-attempt', message: '' }; // 那次在途已被兜底清掉：迟到的挡回不再重排
    if (typeof fire !== 'function') return { ok: false, code: 'no-sender', message: '这条没法排队，留在输入框' };
    const entry = { sessionId, text, needsComposer, skill: skill || null, reason, isBlocked: isBlocked || (() => false), fire, since: now(), lastTry: now(),
      state: REASONS[reason]?.manual ? 'stuck' : 'waiting' };
    entries.set(sessionId, entry);
    persist(entry);
    render(entry);
    ensureTimer();
    return { ok: true };
  }

  function fireEntry(entry) {
    entry.state = 'sending';
    entry.lastTry = now();
    entry.attempt = ++attemptSeq;
    persist(entry);
    render(entry);
    let outcome;
    try { outcome = entry.fire(entry); }
    catch (error) { giveBack(entry, 'failed'); notify(`排队的消息没发出：${error.message}。原文已放回输入框`, 'error', entry.sessionId); return; }
    // fire 返回 false：此刻发不了（例如输入栏不在页面上、需要真实终端），稍后再试。
    if (outcome === false) { entry.state = 'waiting'; persist(entry); render(entry); }
  }

  function returnIfUnavailable(entry, session) {
    if (session && session.status !== 'dormant') return false;
    giveBack(entry, session ? 'dormant' : 'closed');
    if (session) notify(`会话已休眠，排队的「${excerpt(entry.text)}」没有发出，原文已放回输入框`, 'info', entry.sessionId);
    return true;
  }

  function sessionChanged(sessionId) {
    const entry = entries.get(sessionId);
    if (entry && entry.state !== 'sending') returnIfUnavailable(entry, getSession(sessionId));
  }

  function tick() {
    for (const entry of [...entries.values()]) {
      // 已提交的消息不受一分钟排队时限影响，继续等待原回执。
      if (entry.state === 'sending') {
        if (now() - entry.lastTry >= SENDING_GIVE_UP_MS) {
          giveBack(entry, 'uncertain');
          flash(entry.sessionId, UNCERTAIN_NOTE);
        }
        continue;
      }
      const session = getSession(entry.sessionId);
      if (returnIfUnavailable(entry, session) || entry.state === 'stuck') continue;
      // 先检查总时限。后台节流或系统休眠后，下一次 tick 可能已经越过整个等待窗口。
      const time = now();
      if (time - entry.since >= STUCK_MS) {
        entry.state = 'stuck';
        render(entry);
        continue;
      }
      if (time - entry.lastTry < retryGap(entry.reason)) continue;
      // 需要现场打开终端的命令，切走时不反复改写「发送中 / 未发送」。
      if (entry.needsComposer && !findInputBox(entry.sessionId)) continue;
      try { if (entry.isBlocked(session)) continue; }
      catch { continue; } // 就绪状态未知，下一拍再判断，仍受原来的总时限约束。
      fireEntry(entry);
    }
    ensureTimer();
  }

  function retry(sessionId) {
    const entry = entries.get(sessionId);
    if (!entry || entry.state === 'sending') return;
    entry.since = now();
    entry.state = 'waiting';
    entry.lastTry = entry.since - retryGap(entry.reason);
    render(entry);
    tick();
  }

  function cancel(sessionId, why = 'cancelled') {
    const entry = entries.get(sessionId);
    if (entry && entry.state !== 'sending') giveBack(entry, why);
  }

  // 排队的这条已有结果（发出、或失败并放回）：收起灰字。只认在途的那条；斜杠命令可能被改写，所以不比对原文。
  // 返回 true 表示这次结果确实属于在途的那条；已被兜底清掉（原文已放回）的迟到结果返回 false，调用方不再放回或重排。
  // attempt：这次结果属于哪一次在途；对不上（兜底后用户又排了一条、旧结果迟到）不误结新条目。
  function settle(sessionId, attempt) {
    const entry = entries.get(sessionId);
    if (entry && entry.state === 'sending' && (attempt == null || entry.attempt === attempt)) { remove(sessionId); return true; }
    return false;
  }
  const inFlight = (sessionId, attempt) => { const entry = entries.get(sessionId); return !!entry && entry.state === 'sending' && entry.attempt === attempt; };

  // 输入栏重建（切会话回来、唤醒后重挂）：把灰字重新画上。
  function attach(sessionId) {
    const entry = entries.get(sessionId);
    if (!entry) return;
    // 休眠后先切回、再触发定时器时，直接显示确认按钮。
    if (entry.state === 'waiting' && now() - entry.since >= STUCK_MS) {
      entry.state = 'stuck';
      ensureTimer();
    }
    render(entry);
  }

  return { enqueue, settle, inFlight, cancel, retry, attach, tick, sessionChanged, has: id => entries.has(id), get: id => entries.get(id), size: () => entries.size };
}

// 上次排队、没来得及发的原文（界面重新载入或 Hub 重启）：读出后即删，由调用方放回输入框。
function takeStoredDeferred(storage, sessionId) {
  try {
    const raw = storage?.getItem(STORE_PREFIX + sessionId);
    if (!raw) return null;
    storage.removeItem(STORE_PREFIX + sessionId);
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.text === 'string' && parsed.text.trim() ? parsed : null;
  } catch { return null; }
}

// 会话已删、原文没地方放：右下角常驻一张小卡，带「复制原文」「关闭」，不自动收起（审查 r2 P1-1）。
function showLostTextNotice({ document, text, copy }) {
  const card = document.createElement('div');
  card.className = 'deferred-lost-notice';
  card.setAttribute('role', 'alert');
  const message = document.createElement('div');
  message.className = 'deferred-lost-text';
  message.textContent = `会话已关闭，排队的这条没有发出：「${excerpt(text, 40)}」`;
  card.append(message);
  const actions = document.createElement('div');
  actions.className = 'deferred-lost-actions';
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.textContent = '复制原文';
  copyBtn.addEventListener('click', () => { try { copy(text); copyBtn.textContent = '已复制'; } catch (error) { copyBtn.textContent = '复制失败，请重试'; } });
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '关闭';
  close.addEventListener('click', () => card.remove());
  actions.append(copyBtn, close);
  card.append(actions);
  document.body.append(card);
  return card;
}

module.exports = { createDeferredSendQueue, reasonFromResult, takeStoredDeferred, showLostTextNotice, REASONS, TRANSIENT_CODES, STUCK_MS, RETRY_GAP_MS, BLIND_RETRY_GAP_MS, STORE_PREFIX, SENDING_GIVE_UP_MS, UNCERTAIN_NOTE };
