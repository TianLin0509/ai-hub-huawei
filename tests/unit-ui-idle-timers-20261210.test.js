'use strict';
// 包5#1（按需降开销 2026-12-10）：窗口最小化 / 收托盘时，界面侧的周期轮询定时器整个撤掉（0 个），回来补刷一次再按原周期走。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { visibleInterval } = require('../renderer/visible-interval.js');

const root = path.join(__dirname, '..');

function fakeDoc(hidden) {
  const ee = new EventEmitter();
  return {
    hidden,
    addEventListener: (type, fn) => ee.on(type, fn),
    removeEventListener: (type, fn) => ee.off(type, fn),
    setHidden(value) { this.hidden = value; ee.emit('visibilitychange'); },
  };
}
function fakeTimers() {
  const live = new Map(); let seq = 0;
  return {
    live,
    setTimer: (fn, ms) => { const id = ++seq; live.set(id, { fn, ms }); return id; },
    clearTimer: id => { live.delete(id); },
    tickAll() { for (const t of [...live.values()]) t.fn(); },
  };
}

test('visibleInterval：隐藏时 0 个定时器；回来补跑一次并恢复周期；再隐藏又撤掉', () => {
  const doc = fakeDoc(true), t = fakeTimers();
  let calls = 0;
  const h = visibleInterval(() => { calls++; }, 2000, { doc, setTimer: t.setTimer, clearTimer: t.clearTimer });
  assert.equal(t.live.size, 0);
  assert.equal(h.running(), false);
  doc.setHidden(false);
  assert.equal(t.live.size, 1);
  assert.equal(calls, 1, '回来立刻补跑一次');
  t.tickAll(); assert.equal(calls, 2);
  doc.setHidden(true);
  assert.equal(t.live.size, 0);
  doc.setHidden(true);
  assert.equal(t.live.size, 0);
  h.dispose(); doc.setHidden(false);
  assert.equal(t.live.size, 0, 'dispose 后不再挂');
});

test('visibleInterval：可见时启动即挂 1 个；runOnShow:false 回来不补跑；回调抛错不影响定时器', () => {
  const doc = fakeDoc(false), t = fakeTimers();
  let calls = 0;
  visibleInterval(() => { calls++; throw new Error('boom'); }, 1000, { doc, setTimer: t.setTimer, clearTimer: t.clearTimer, runOnShow: false });
  assert.equal(t.live.size, 1);
  assert.equal(calls, 0);
  const warn = console.warn; console.warn = () => {};
  try { t.tickAll(); } finally { console.warn = warn; }
  assert.equal(calls, 1);
  doc.setHidden(true); doc.setHidden(false);
  assert.equal(t.live.size, 1);
  assert.equal(calls, 1);
});

function attentionDoc(hidden) {
  const doc = fakeDoc(hidden);
  const el = () => ({ append() {}, addEventListener() {}, hidden: false, textContent: '', title: '' });
  const bar = el();
  doc.querySelector = sel => (sel === '.session-detail-bar' ? bar : null);
  doc.createElement = () => el();
  return doc;
}

test('待你看：窗口隐藏时 0 个定时器；看得见时只有 1 个 15 秒兜底；回来补刷', () => {
  const { mount } = require('../renderer/attention-jump.js');
  const doc = attentionDoc(true), t = fakeTimers();
  let reads = 0;
  const api = mount({ document: doc, getSessions: () => { reads++; return new Map(); }, getActiveSessionId: () => null, selectSession() {}, timers: { setTimer: t.setTimer, clearTimer: t.clearTimer } });
  assert.equal(t.live.size, 0, '隐藏时不挂定时器');
  assert.equal(api.fallbackRunning(), false);
  const before = reads;
  doc.setHidden(false);
  assert.equal(t.live.size, 1);
  assert.equal([...t.live.values()][0].ms, 15000);
  assert.ok(reads > before, '回来先补刷一次');
  doc.setHidden(true);
  assert.equal(t.live.size, 0);
});

test('待你看：侧栏重画时顺手刷新（事件驱动），不再每 2 秒轮询', () => {
  const r = fs.readFileSync(path.join(root, 'renderer/renderer.js'), 'utf8');
  const fn = r.slice(r.indexOf('function renderSessionSurfacesNow()'), r.indexOf('// 150 ms still reads'));
  assert.match(fn, /__hubAttentionJump\?\.refresh\?\.\(\)/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'renderer/attention-jump.js'), 'utf8'), /\bsetInterval\(/);
});

// progress-view.js 是浏览器 IIFE：在 vm 里用最小桩跑一遍 init()，数它挂了几个定时器。
function runProgressView(hidden, sessionList = []) {
  const doc = fakeDoc(hidden);
  const nullish = () => null;
  Object.assign(doc, { readyState: 'complete', getElementById: nullish, querySelector: nullish, querySelectorAll: () => [], createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, appendChild() {}, append() {}, addEventListener() {}, querySelector: nullish, querySelectorAll: () => [] }) });
  const t = fakeTimers();
  let rawIntervals = 0;
  const timeouts = new Map(); let toSeq = 0; const sent = [];
  const realRequire = require;
  const sandbox = {
    document: doc,
    window: {},
    localStorage: { getItem: () => null, setItem() {} },
    console,
    setInterval: () => { rawIntervals++; return 0; },
    clearInterval() {},
    setTimeout: (fn, ms) => { const id = ++toSeq; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout: id => { timeouts.delete(id); },
    sessions: new Map(sessionList.map(x => [x.id, x])),
    require: id => {
      if (id === 'electron') return { ipcRenderer: { on() {}, send: (ch, payload) => { if (ch === 'progress-cards:running') sent.push(payload); }, invoke: async () => null }, shell: {} };
      if (id === './visible-interval.js') {
        const mod = realRequire('../renderer/visible-interval.js');
        return { visibleInterval: (fn, ms, opts = {}) => mod.visibleInterval(fn, ms, { ...opts, doc, setTimer: t.setTimer, clearTimer: t.clearTimer }) };
      }
      if (id.startsWith('../core/')) return realRequire(path.join(root, id.slice(3)));
      return realRequire(id);
    },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'renderer/progress-view.js'), 'utf8'), sandbox, { filename: 'progress-view.js' });
  return { doc, t, rawIntervals: () => rawIntervals, timeouts, sent, sandbox };
}

test('进展页：窗口隐藏时 0 个定时器；看得见时 3 个（3 秒在跑上报、0.5 秒切会话、30 秒相对时间）；再隐藏全撤', () => {
  const run = runProgressView(true);
  assert.equal(run.rawIntervals(), 0, '不再有裸 setInterval');
  assert.equal(run.t.live.size, 0);
  run.doc.setHidden(false);
  assert.deepEqual([...run.t.live.values()].map(x => x.ms).sort((a, b) => a - b), [500, 3000, 30000]);
  run.doc.setHidden(true);
  assert.equal(run.t.live.size, 0);
});

test('侧栏每秒计时、每分钟重画与状态对账：都改成只在看得见时走', () => {
  const r = fs.readFileSync(path.join(root, 'renderer/renderer.js'), 'utf8');
  assert.match(r, /visibleInterval\(auditSessionStatus, 60 \* 1000/);
  assert.match(r, /visibleInterval\(scheduleSessionListRender, 60 \* 1000/);
  assert.doesNotMatch(r, /setInterval\(auditSessionStatus/);
  const list = fs.readFileSync(path.join(root, 'renderer/session-list-renderer.js'), 'utf8');
  assert.match(list, /visibleInterval\(\(\) => sidebarTimeSlot\.tickSidebarClocks/);
  assert.doesNotMatch(list, /clockWindow\.setInterval\(\(\) => sidebarTimeSlot/);
});

test('实测里隐藏时还在醒的几个：子任务进度条 0.5 秒、网关排队秒数 1 秒、卡片走时 5 秒，也改成只在看得见时走', () => {
  const r = fs.readFileSync(path.join(root, 'renderer/renderer.js'), 'utf8');
  assert.match(r, /\}, 1000, \{ label: 'gateway-wait' \}\);/);
  assert.match(r, /\}, 5000, \{ label: 'card-clock' \}\);/);
  const sub = fs.readFileSync(path.join(root, 'renderer/subagent-progress-view.js'), 'utf8');
  assert.match(sub, /visibleInterval\(\(\) => \{ if \(!document\.hidden \|\| watching\) syncWatch\(\); \}, 500/);
});

const runningPty = id => ({ id, agentRuntime: 'pty', status: 'idle', cliRuntime: { state: 'running', connection: 'connected' } });

test('返工#6 进展卡「在跑」上报：隐藏且没有会话在跑 → 0 个定时器（连保活也没有）', () => {
  const run = runProgressView(true, []);
  assert.equal(run.t.live.size, 0);
  assert.equal(run.timeouts.size, 0);
  run.sandbox.__progressReportRunning();
  assert.equal(run.timeouts.size, 0);
});

test('返工#6 隐藏时运行集合一变就事件上报；有会话在跑时只留一个 15 秒保活（主进程只认 30 秒内的报告）', () => {
  const s1 = runningPty('s1');
  const run = runProgressView(true, []);
  run.sandbox.sessions.set('s1', s1);
  run.sandbox.__progressReportRunning();          // 侧栏重画触发
  assert.equal(JSON.stringify(run.sent.at(-1)), '["s1"]', '运行集合变化立刻上报');
  assert.equal(run.timeouts.size, 1);
  assert.equal([...run.timeouts.values()][0].ms, 15000);
  assert.ok([...run.timeouts.values()][0].ms < 30000);
  run.sandbox.__progressReportRunning();
  assert.equal(run.timeouts.size, 1, '保活只有一个');
  const [[id, keep]] = [...run.timeouts];
  run.timeouts.delete(id); keep.fn();             // 15 秒后保活触发
  assert.equal(run.timeouts.size, 1, '仍在跑就续一个');
  run.sandbox.sessions.delete('s1');
  run.sandbox.__progressReportRunning();
  assert.equal(JSON.stringify(run.sent.at(-1)), '[]', '停了也立刻报');
  assert.equal(run.timeouts.size, 0, '没人在跑就撤掉保活');
});

test('返工#6 回到前台：保活撤掉，改由 3 秒定时上报', () => {
  const run = runProgressView(true, [runningPty('s1')]);
  run.sandbox.__progressReportRunning();
  assert.equal(run.timeouts.size, 1);
  run.doc.setHidden(false);
  assert.equal(run.timeouts.size, 0);
  assert.ok([...run.t.live.values()].some(x => x.ms === 3000));
  const r = fs.readFileSync(path.join(root, 'renderer/renderer.js'), 'utf8');
  const fn = r.slice(r.indexOf('function renderSessionSurfacesNow()'), r.indexOf('// 150 ms still reads'));
  assert.match(fn, /__progressReportRunning\?\.\(\)/);
});
