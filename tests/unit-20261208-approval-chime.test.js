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
  const chime = createApprovalChime({
    getSessions: () => sessions,
    isEnabled: () => enabled,
    isViewing: viewing,
    play: () => { plays.push(clock); return true; },
    now: () => clock,
  });
  return { sessions, chime, plays, tick: ms => { clock += ms; } };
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
  assert.equal(off.plays.length, 0);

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
  assert.match(renderer, /sessionReadyNotifier\.prime\(\);\r?\n  approvalChime\.prime\(\);/);
  const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  assert.match(html, /<input type="checkbox" id="cfg-approval-chime">/, '默认不勾选');
  assert.match(html, /id="cfg-approval-chime-test"/);
  const tabs = fs.readFileSync(path.join(__dirname, '../renderer/config-settings-tabs.js'), 'utf8');
  assert.match(tabs, /\['notify', [^\]]*#cfg-approval-chime-field/);
});
