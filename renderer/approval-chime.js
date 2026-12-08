'use strict';
// 等你确认时的提示音（Issue #206）：会话停在审批、选择这类要你点一下的地方时，响一声短促的提示音，
// 挂在后台、切到别的窗口时也能听到。默认关闭，在设置「通知」页打开；只是本机界面偏好，存在 localStorage。
// 只在会话「刚进入」等你确认时响一次；同一次等待不重复响，你正看着这个会话时不响，连着几个会话一起进入时 8 秒内只响一声。
// 8 秒窗口里又有会话新进入等待：窗口结束时补响一次（那时它还在等、你也没在看它才响），不会被吞掉。
const { sessionNeedsUserInput } = require('../core/session-attention-state.js');

const KEY = 'hub.approvalChime';
const MIN_GAP_MS = 8000;

function storage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

function approvalChimeEnabled() {
  const store = storage();
  if (!store) return false;
  try { return store.getItem(KEY) === '1'; } catch { return false; }
}

function setApprovalChimeEnabled(enabled) {
  const store = storage();
  if (!store) return;
  try { store.setItem(KEY, enabled ? '1' : '0'); } catch { /* 存不下就按默认关 */ }
}

function isChimeCandidate(session) {
  if (!session || typeof session !== 'object' || !session.id) return false;
  if (String(session.status || '').toLowerCase() === 'dormant') return false;
  try { return sessionNeedsUserInput(session); } catch { return false; }
}

// 两声上扬的短音（约 0.4 秒），用 WebAudio 现合成，不带音频文件。
function playChime(win = globalThis) {
  const Ctx = win && (win.AudioContext || win.webkitAudioContext);
  if (!Ctx) return false;
  let ctx = playChime._ctx;
  if (!ctx || ctx.state === 'closed') ctx = playChime._ctx = new Ctx();
  if (ctx.state === 'suspended' && typeof ctx.resume === 'function') { try { ctx.resume(); } catch {} }
  const t0 = ctx.currentTime + 0.02;
  [[880, 0], [1320, 0.16]].forEach(([freq, offset]) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t0 + offset);
    gain.gain.exponentialRampToValueAtTime(0.18, t0 + offset + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + offset + 0.22);
    osc.connect(gain); gain.connect(ctx.destination);
    osc.start(t0 + offset); osc.stop(t0 + offset + 0.24);
  });
  return true;
}

function createApprovalChime({
  getSessions,
  isEnabled = approvalChimeEnabled,
  isViewing = () => false,
  play = () => playChime(),
  now = () => Date.now(),
  schedule = (fn, ms) => { const t = setTimeout(fn, ms); t?.unref?.(); return t; },
  cancel = t => clearTimeout(t),
} = {}) {
  if (typeof getSessions !== 'function') throw new Error('getSessions is required');
  let armed = false;
  let waitingIds = new Set();
  let lastChimeAt = 0;
  let chimeCount = 0;
  // 节流窗口里新进入、当时没响的会话，窗口结束时补响一次（#206 P3）。
  let pendingIds = new Set();
  let flushTimer = null;

  function currentWaiting() {
    const source = getSessions();
    const values = source && typeof source.values === 'function' ? Array.from(source.values()) : Array.from(source || []);
    return values.filter(isChimeCandidate).map(s => String(s.id));
  }

  // 启动时已在等的会话不补响：只对之后新进入的响。
  function prime() {
    waitingIds = new Set(currentWaiting());
    armed = true;
    return { armed, waiting: waitingIds.size };
  }

  function enabledNow() {
    try { return !!isEnabled(); } catch { return false; }
  }

  function unseenOf(ids) {
    return ids.filter(id => { try { return !isViewing(id); } catch { return true; } });
  }

  function ring(t) {
    let played = false;
    try { played = play() !== false; } catch { played = false; }
    if (played) {
      lastChimeAt = t; chimeCount += 1;
      // 这一声已经提醒过窗口里攒下的会话，不再另补。
      pendingIds = new Set();
      if (flushTimer !== null) { try { cancel(flushTimer); } catch {} flushTimer = null; }
    }
    return played;
  }

  // 窗口结束：攒下的会话里还在等、开关还开着、你没在看的，补响一声。
  function flush() {
    if (flushTimer !== null) { try { cancel(flushTimer); } catch {} flushTimer = null; }
    if (!pendingIds.size) return { chimed: false };
    const t = now();
    const wait = lastChimeAt + MIN_GAP_MS - t;
    if (lastChimeAt && wait > 0) { flushTimer = schedule(flush, wait); return { chimed: false, reason: 'throttled' }; }
    const stillWaiting = new Set(currentWaiting());
    const due = unseenOf(Array.from(pendingIds).filter(id => stillWaiting.has(id)));
    pendingIds = new Set();
    if (!due.length || !enabledNow()) return { chimed: false };
    return { chimed: ring(t), entered: due, catchUp: true };
  }

  function scan() {
    if (!armed) return { armed: false, chimed: false };
    // 计时器没赶上（窗口已过）时由这次刷新顺手补响。
    if (pendingIds.size && now() - lastChimeAt >= MIN_GAP_MS) flush();
    const ids = currentWaiting();
    const entered = ids.filter(id => !waitingIds.has(id));
    waitingIds = new Set(ids);
    if (!entered.length) return { armed, chimed: false, waiting: ids.length };
    if (!enabledNow()) return { armed, chimed: false, reason: 'off', entered };
    const unseen = unseenOf(entered);
    if (!unseen.length) return { armed, chimed: false, reason: 'viewing', entered };
    const t = now();
    if (lastChimeAt && t - lastChimeAt < MIN_GAP_MS) {
      for (const id of unseen) pendingIds.add(id);
      if (flushTimer === null) flushTimer = schedule(flush, lastChimeAt + MIN_GAP_MS - t);
      return { armed, chimed: false, reason: 'throttled', entered, pending: pendingIds.size };
    }
    return { armed, chimed: ring(t), entered: unseen };
  }

  return {
    prime,
    scan,
    flush,
    getState: () => ({ armed, waitingIds: Array.from(waitingIds), chimeCount, lastChimeAt, pendingIds: Array.from(pendingIds) }),
  };
}

module.exports = {
  KEY,
  MIN_GAP_MS,
  approvalChimeEnabled,
  setApprovalChimeEnabled,
  createApprovalChime,
  isChimeCandidate,
  playChime,
};
