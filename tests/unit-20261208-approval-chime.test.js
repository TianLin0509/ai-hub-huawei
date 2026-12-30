'use strict';
// Issue #206：会话等你确认（审批、选择）时的可选提示音。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const chimeMod = require('../renderer/approval-chime.js');
const { createApprovalChime, isChimeCandidate } = chimeMod;

const waiting = id => ({ id, status: 'idle', attentionState: 'needs-input' });
const idle = id => ({ id, status: 'idle', attentionState: 'none' });

function rig({ enabled = true, viewing = () => false } = {}) {
  const sessions = new Map();
  let clock = 1_000_000;
  const plays = [];
  const timers = [];
  const chime = createApprovalChime({
    getSessions: () => sessions,
    isEnabled: () => enabled,
    isViewing: viewing,
    play: () => { plays.push(clock); return true; },
    now: () => clock,
    schedule: (fn, ms) => { const t = { fn, at: clock + ms, done: false }; timers.push(t); return t; },
    cancel: t => { if (t) t.done = true; },
  });
  // 推进时钟并触发到点的计时器（模拟窗口结束时的补响）。
  const tick = ms => {
    clock += ms;
    for (const t of timers.slice()) if (!t.done && t.at <= clock) { t.done = true; t.fn(); }
  };
  const live = () => timers.filter(t => !t.done).length;
  return { sessions, chime, plays, tick, live, advance: ms => { clock += ms; } };
}

test('默认关闭，存储里写 1 才算开', () => {
  const store = new Map();
  const prev = globalThis.localStorage;
  globalThis.localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
  try {
    assert.equal(chimeMod.approvalChimeEnabled(), false);
    chimeMod.setApprovalChimeEnabled(true);
    assert.equal(chimeMod.approvalChimeEnabled(), true);
    chimeMod.setApprovalChimeEnabled(false);
    assert.equal(chimeMod.approvalChimeEnabled(), false);
  } finally { globalThis.localStorage = prev; }
});

test('启动时已在等的不补响，之后新进入等你确认的响一次，同一次等待不重复响', () => {
  const r = rig();
  r.sessions.set('a', waiting('a'));
  r.chime.prime();
  assert.equal(r.chime.scan().chimed, false, '启动前就在等的不响');
  r.sessions.set('b', idle('b'));
  r.chime.scan();
  r.sessions.set('b', waiting('b'));
  assert.equal(r.chime.scan().chimed, true);
  r.tick(20000);
  assert.equal(r.chime.scan().chimed, false, '同一次等待不重复响');
  r.sessions.set('b', idle('b')); r.chime.scan();
  r.tick(20000);
  r.sessions.set('b', waiting('b'));
  assert.equal(r.chime.scan().chimed, true, '处理完再次等你确认时重新响');
  assert.equal(r.plays.length, 2);
});

test('开关关闭不响；正看着这个会话不响；8 秒内多个会话只响一声', () => {
  const off = rig({ enabled: false });
  off.chime.prime(); off.sessions.set('a', waiting('a'));
  assert.equal(off.chime.scan().reason, 'off');

  const view = rig({ viewing: id => id === 'a' });
  view.chime.prime(); view.sessions.set('a', waiting('a'));
  assert.equal(view.chime.scan().reason, 'viewing');
  view.sessions.set('b', waiting('b'));
  assert.equal(view.chime.scan().chimed, true, '看着 a 时 b 进入等待照样响');

  const burst = rig();
  burst.chime.prime();
  burst.sessions.set('a', waiting('a')); assert.equal(burst.chime.scan().chimed, true);
  burst.tick(3000); burst.sessions.set('b', waiting('b'));
  assert.equal(burst.chime.scan().reason, 'throttled');
  // 窗口结束给 b 补响一声（#206 P3）；再过一个窗口新进入的 c 照常响。
  burst.tick(chimeMod.MIN_GAP_MS - 3000);
  assert.equal(burst.plays.length, 2);
  burst.tick(chimeMod.MIN_GAP_MS); burst.sessions.set('c', waiting('c'));
  assert.equal(burst.chime.scan().chimed, true);
});

test('休眠会话和没 id 的不算；未 prime 前不响', () => {
  assert.equal(isChimeCandidate({ ...waiting('x'), status: 'dormant' }), false);
  assert.equal(isChimeCandidate({ attentionState: 'needs-input' }), false);
  assert.equal(isChimeCandidate(waiting('x')), true);
  const r = rig(); r.sessions.set('a', waiting('a'));
  assert.equal(r.chime.scan().armed, false);
});

test('播放用 WebAudio 合成；没有 AudioContext 时返回 false 不抛错', () => {
  assert.equal(chimeMod.playChime({}), false);
  const made = [];
  class FakeCtx {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
    createOscillator() { const o = { frequency: {}, connect() {}, start() { made.push('start'); }, stop() {} }; return o; }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
  }
  chimeMod.playChime._ctx = null;
  assert.equal(chimeMod.playChime({ AudioContext: FakeCtx }), true);
  assert.equal(made.length, 2, '两声');
  chimeMod.playChime._ctx = null;
});

test('接线：渲染进程每次刷新会话面都扫一次，启动时 prime；设置页「通知」里有开关和试听', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(renderer, /function renderSessionSurfacesNow\(\) \{\r?\n  sessionReadyNotifier\.scan\(\);\r?\n  approvalChime\.scan\(\);/);
  assert.match(renderer, /bootStep\('prime-unread',\s*\(\)\s*=>\s*sessionReadyNotifier\.prime\(\)\);\r?\n  bootStep\('prime-approvals',\s*\(\)\s*=>\s*approvalChime\.prime\(\)\);/);
  const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  assert.match(html, /<input type="checkbox" id="cfg-approval-chime">/, '默认不勾选');
  assert.match(html, /id="cfg-approval-chime-test"/);
  const tabs = fs.readFileSync(path.join(__dirname, '../renderer/config-settings-tabs.js'), 'utf8');
  assert.match(tabs, /\['notify', [^\]]*#cfg-approval-chime-field/);
});

test('#206 P3：节流窗口里新进入等待的会话不吞掉，窗口结束补响一次（几个会话也只补一声）', () => {
  const r = rig();
  r.chime.prime();
  r.sessions.set('a', waiting('a')); assert.equal(r.chime.scan().chimed, true);
  r.tick(2000); r.sessions.set('b', waiting('b'));
  const res = r.chime.scan();
  assert.equal(res.reason, 'throttled');
  assert.equal(res.pending, 1);
  r.tick(1000); r.sessions.set('c', waiting('c'));
  assert.equal(r.chime.scan().reason, 'throttled');
  assert.equal(r.live(), 1, '窗口里只挂一个补响计时器');
  r.tick(chimeMod.MIN_GAP_MS - 3000 - 1);
  assert.equal(r.plays.length, 1, '窗口没结束前不补');
  r.tick(1);
  assert.equal(r.plays.length, 2, '窗口结束补响一次');
  assert.equal(r.plays[1] - r.plays[0], chimeMod.MIN_GAP_MS);
  assert.deepEqual(r.chime.getState().pendingIds, []);
  r.tick(60000);
  assert.equal(r.plays.length, 2, '补过就不再响');
});

test('#206 P3：窗口结束时已处理完、正在看、或开关已关的，不补响', () => {
  const handled = rig();
  handled.chime.prime();
  handled.sessions.set('a', waiting('a')); handled.chime.scan();
  handled.tick(1000); handled.sessions.set('b', waiting('b')); handled.chime.scan();
  handled.sessions.set('b', idle('b')); handled.chime.scan();
  handled.tick(chimeMod.MIN_GAP_MS);
  assert.equal(handled.plays.length, 1, '窗口内已处理完的不补');

  let viewingB = false;
  const view = rig({ viewing: id => id === 'b' && viewingB });
  view.chime.prime();
  view.sessions.set('a', waiting('a')); view.chime.scan();
  view.tick(1000); view.sessions.set('b', waiting('b')); view.chime.scan();
  viewingB = true;
  view.tick(chimeMod.MIN_GAP_MS);
  assert.equal(view.plays.length, 1, '窗口结束时你正看着它，不补');

  let on = true;
  // 用可变开关重建：窗口里开关被关掉，到点不补。
  const offSessions = new Map(); let clock = 1_000_000; const plays = []; const timers = [];
  const chime = createApprovalChime({
    getSessions: () => offSessions, isEnabled: () => on, play: () => { plays.push(clock); return true; }, now: () => clock,
    schedule: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; }, cancel: () => {},
  });
  chime.prime();
  offSessions.set('a', waiting('a')); chime.scan();
  clock += 1000; offSessions.set('b', waiting('b')); assert.equal(chime.scan().reason, 'throttled');
  on = false;
  clock += chimeMod.MIN_GAP_MS; timers[0].fn();
  assert.equal(plays.length, 1, '开关关了不补');
});

test('#206 P3：补响计时器没赶上（页面被冻结）时，窗口过后的下一次刷新顺手补响，同一刻新进入的不叠响', () => {
  const r = rig();
  r.chime.prime();
  r.sessions.set('a', waiting('a')); r.chime.scan();
  r.tick(1000); r.sessions.set('b', waiting('b')); r.chime.scan();
  r.advance(chimeMod.MIN_GAP_MS);
  assert.equal(r.plays.length, 1, '计时器没跑');
  r.sessions.set('c', waiting('c'));
  assert.equal(r.chime.scan().reason, 'throttled', '刷新时先补响 b，c 落进新窗口排队');
  assert.equal(r.plays.length, 2);
  r.tick(chimeMod.MIN_GAP_MS);
  assert.equal(r.plays.length, 3, '下一个窗口结束给 c 补响');
});
