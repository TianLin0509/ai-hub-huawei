'use strict';
// 等你确认时的提示音（Issue #206）：会话停在审批、选择这类要你点一下的地方时，响一声短促的提示音，
// 挂在后台、切到别的窗口时也能听到。默认关闭，在设置「通知」页打开；只是本机界面偏好，存在 localStorage。
// 只在会话「刚进入」等你确认时响一次；同一次等待不重复响，你正看着这个会话时不响，连着几个会话一起进入时 8 秒内只响一声。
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
} = {}) {
  if (typeof getSessions !== 'function') throw new Error('getSessions is required');
  let armed = false;
  let waitingIds = new Set();
  let lastChimeAt = 0;
  let chimeCount = 0;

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

  function scan() {
    if (!armed) return { armed: false, chimed: false };
    const ids = currentWaiting();
    const entered = ids.filter(id => !waitingIds.has(id));
    waitingIds = new Set(ids);
    if (!entered.length) return { armed, chimed: false, waiting: ids.length };
    let enabled = false;
    try { enabled = !!isEnabled(); } catch {}
    if (!enabled) return { armed, chimed: false, reason: 'off', entered };
    const unseen = entered.filter(id => { try { return !isViewing(id); } catch { return true; } });
    if (!unseen.length) return { armed, chimed: false, reason: 'viewing', entered };
    const t = now();
    if (lastChimeAt && t - lastChimeAt < MIN_GAP_MS) return { armed, chimed: false, reason: 'throttled', entered };
    let played = false;
    try { played = play() !== false; } catch { played = false; }
    if (played) { lastChimeAt = t; chimeCount += 1; }
    return { armed, chimed: played, entered: unseen };
  }

  return {
    prime,
    scan,
    getState: () => ({ armed, waitingIds: Array.from(waitingIds), chimeCount, lastChimeAt }),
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
