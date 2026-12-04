'use strict';
// 桌宠「等你确认」（2026-12-05 桌宠专项）：停在审批或提问上的会话亮紫色「等你」灯、排最前；
// 等满 15 秒且用户不在 Hub 窗口里，桌宠举一次卡片；处理掉后卡片自动撤下。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { SpeechQueue } = require('../core/hub-pet/state');
const { NoticeBus } = require('../core/company-assistant/notice-bus');
const { createHubPetController } = require('../main/hub-pet-controller');
const { prop, stateProp, label } = require('../renderer/hub-pet/pet-notices');
const M = require('../renderer/hub-pet/pet-motion');

const NOON = new Date(2026, 11, 5, 12).getTime();

function rig(t, act) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-wait-'));
  const sent = [];
  let clock = NOON, hubFocused = false;
  class FakeWindow extends EventEmitter {
    constructor(o) { super(); this.bounds = { x: 0, y: 0, width: o.width, height: o.height }; this.destroyed = false; this.webContents = new EventEmitter(); this.webContents.send = (channel, payload) => sent.push({ channel, payload }); }
    isDestroyed() { return this.destroyed; }
    getBounds() { return this.bounds; }
    setBounds(b) { this.bounds = { ...b }; }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    loadFile() { return Promise.resolve(); }
    showInactive() {}
    focus() {}
    hide() {}
    show() {}
    isVisible() { return true; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const ipcMain = new EventEmitter(); ipcMain.handle = () => {}; ipcMain.removeHandler = () => {};
  const display = { workArea: { x: 0, y: 0, width: 1600, height: 1000 } };
  const mainWin = { isDestroyed: () => false, isFocused: () => hubFocused };
  const c = createHubPetController({ BrowserWindow: FakeWindow, ipcMain, noticeBus: new NoticeBus({ now: () => clock }), dataDir: root,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: 'fixture.html', preloadPath: 'fixture-preload.js',
    screen: { getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    powerMonitor: { getSystemIdleTime: () => 0 }, now: () => clock, watchFullscreen: false, logger: { warn() {}, info() {} },
    sendToRenderer: () => {}, focusPrimaryWindow: () => {}, getMainWindow: () => mainWin,
    getSessionActivity: () => (typeof act === 'function' ? act() : act) });
  t.after(() => { c.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const state = () => sent.filter(x => x.channel === 'hub-pet:state').map(x => x.payload).pop();
  return { c, state, advance: ms => { clock += ms; c._evaluate(); }, focus: v => { hubFocused = v; } };
}

test('等你确认：紫灯排最前、不算在跑；等满 15 秒举一次卡片；处理掉后卡片撤下', t => {
  const act = { running: 1, sessions: [{ id: 'r1', title: '在跑的 A' }], waiting: [{ id: 'w1', title: '等审批的 B' }], known: [
    { id: 'r1', title: '在跑的 A', startedAt: 0 }, { id: 'w1', title: '等审批的 B', startedAt: 0 }] };
  const r = rig(t, act);
  r.c.setSettings({ enabled: true });
  assert.deepEqual(r.state().lamps.map(l => [l.id, l.st]), [['w1', 'ask'], ['r1', 'run']]);
  assert.equal(r.state().waiting, 1);
  assert.equal(r.state().bubble, null, '刚开始等，不马上打扰（多数审批几秒内就点掉了）');
  r.advance(14000);
  assert.equal(r.state().bubble, null);
  r.advance(2000);
  const b = r.state().bubble;
  assert.ok(b && b.kind === 'session-wait', '等满 15 秒举卡片');
  assert.match(b.title, /等审批的 B/);
  // 同一次等待只说一次
  r.c._speech.current = null;
  r.advance(30000);
  assert.ok(!r.c._speech.pending.some(i => i.kind === 'session-wait'), '不重复举卡');
  // 处理掉：灯熄、小圆点里的这条撤下
  act.waiting = [];
  r.advance(1000);
  assert.ok(!r.state().lamps.some(l => l.st === 'ask'));
  assert.equal(r.state().waiting, undefined, '没有等待时不带这个字段，状态与以前逐字节一致');
  assert.ok(![...r.c._speech.dots, ...r.c._speech.pending].some(i => i.kind === 'session-wait'));
});

test('用户正看着 Hub 时不举卡片，离开 Hub 后还在等才说', t => {
  const act = { running: 0, sessions: [], waiting: [{ id: 'w2', title: 'C' }] };
  const r = rig(t, act);
  r.c.setSettings({ enabled: true });
  r.focus(true);
  r.advance(20000);
  assert.equal(r.state().bubble, null);
  r.focus(false);
  r.advance(1000);
  assert.equal(r.state().bubble, null, '刚离开 Hub（比如点了一下桌宠菜单）20 秒内不打断');
  r.advance(20000);
  assert.equal(r.state().bubble && r.state().bubble.kind, 'session-wait');
});

test('关了「跟着会话」：不亮等你灯、不举卡片', t => {
  const act = { running: 0, sessions: [], waiting: [{ id: 'w3', title: 'D' }] };
  const r = rig(t, act);
  r.c.setSettings({ enabled: true, followSessions: false });
  r.advance(20000);
  assert.deepEqual(r.state().lamps, []);
  assert.equal(r.state().bubble, null);
  assert.equal(r.state().waiting, undefined);
});

test('dropWait 只撤等你卡片，同会话的答完通知不动', () => {
  const q = new SpeechQueue({ now: () => NOON });
  q.push({ id: 'a', kind: 'session-wait', notify: true, sessionId: 's1', title: '等' });
  q.push({ id: 'b', kind: 'session', notify: true, sessionId: 's1', title: '答完' });
  q.tick(() => ({ ok: false }));
  assert.equal(q.dots.length, 2);
  assert.equal(q.dropWait('s1'), true);
  assert.deepEqual(q.dots.map(i => i.id), ['b']);
  assert.equal(q.dropWait('s1'), false);
});

test('渲染端：类别抬头、道具与状态合并', () => {
  assert.equal(label({ kind: 'session-wait' }), '等你确认');
  assert.equal(prop({ kind: 'session-wait' }), 'wait');
  assert.equal(stateProp({ waiting: 2 }), 'wait');
  assert.equal(stateProp({ waiting: 2, meeting: true }), 'meeting', '开会时戴耳机，不招手');
  assert.equal(stateProp({ waiting: 1, quotaLow: true }), 'wait', '等你比低电量要紧');
  assert.equal(stateProp({ waiting: 1, mode: 'quiet' }), '', '安静档不挂道具');
  assert.equal(stateProp({ waiting: 1, bubble: { kind: 'update' } }), 'gift', '说话的道具优先');
  let s = M.mergeMainState({}, { waiting: 2 });
  assert.equal(s.waiting, 2);
  s = M.mergeMainState(s, {});
  assert.equal(s.waiting, 0, '主进程省略＝0，不残留上一条的数');
  const css = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.css'), 'utf8');
  assert.match(css, /\.lamp\.asking \{/);
  assert.doesNotMatch(css, /\.lamp\.ask \{|\.lp-st\.ask \{/, '不能用 .ask：会套上问助理输入框的绝对定位样式');
  assert.match(css, /body\.soft-gpu \.lamp\.asking \{ animation: none; \}/);
});

test('气泡按字数给够读的时间：短句照旧，长句延长，最多两倍；卡片倒计时条跟着真实时长', () => {
  const { readMs, SpeechQueue: Q } = require('../core/hub-pet/state');
  assert.equal(readMs({ title: '答完了' }, 8000), 8000);
  assert.equal(readMs({ title: 'x'.repeat(60) }, 8000), 11500);
  assert.equal(readMs({ title: 'x'.repeat(400) }, 8000), 16000);
  assert.equal(readMs({ title: '标题', text: 'y'.repeat(78) }, 9000), 14500);
  let t = NOON;
  const q = new Q({ now: () => t });
  q.push({ id: 'n', kind: 'session', notify: true, sessionId: 's', title: '标题', text: 'y'.repeat(78) });
  q.tick(() => ({ ok: true }));
  assert.equal(q.snapshot().bubble.ms, 14500);
  assert.equal(q.nextDeadline(), NOON + 14500);
});

test('复审 P2：会话列表偶发读不到时不清等待记录、不重新计时；一次巡视只取一次会话列表', t => {
  let calls = 0, fail = false;
  const act = { running: 0, sessions: [], waiting: [{ id: 'w9', title: 'E' }] };
  const r = rig(t, () => { calls++; if (fail) throw new Error('boom'); return act; });
  r.c.setSettings({ enabled: true });
  r.advance(10000);
  fail = true;
  r.advance(2000);   // 读不到：不清记录
  fail = false;
  calls = 0;
  r.advance(4000);   // 累计 16 秒，照常举卡，而不是从头再等 15 秒
  assert.equal(r.state().bubble && r.state().bubble.kind, 'session-wait');
  assert.ok(calls <= 2, '一次巡视（含举卡时的重入）最多取两次会话列表，实际 ' + calls);
});

test('终端会话记账：权限审批与提问工具算等你，放行、答完、新一轮都清掉；问号结尾的普通回答不算', () => {
  const { createPtyWaitTracker, questionText, permissionText } = require('../core/hub-pet/pty-wait');
  const w = createPtyWaitTracker();
  w.note('s1', 'tool-start', { at: 1, toolName: 'Bash', toolInput: { command: 'npm test' } });
  assert.equal(w.get('s1'), null, '普通工具开始不算等你');
  w.note('s1', 'permission-request', { at: 2, toolName: 'Bash', toolInput: { command: 'npm test' } });
  assert.equal(w.get('s1').text, '要不要允许 Bash：npm test', '审批载荷不带参数时从刚才的工具开始补');
  w.note('s1', 'tool-complete', { at: 3, toolName: 'Bash' });
  assert.equal(w.get('s1'), null, '放行后工具跑完即清');
  w.note('s2', 'tool-start', { at: 4, toolName: 'AskUserQuestion', toolInput: JSON.stringify({ questions: [{ question: '用方案 A 还是 B？', options: [{ label: 'A' }] }] }) });
  assert.equal(w.get('s2').text, '用方案 A 还是 B？');
  w.note('s2', 'prompt', { at: 5 });
  assert.equal(w.get('s2'), null);
  w.note('s3', 'permission-request', { at: 6, toolName: 'Edit', toolInput: { file_path: 'a.js' } });
  w.note('s3', 'stop', { at: 7 });
  assert.equal(w.get('s3'), null, '拒绝后这一轮结束也清');
  w.note('s4', 'stop', { at: 8, toolName: '', toolInput: null });
  assert.equal(w.get('s4'), null, 'Stop 本身（哪怕最后一句是问号）不算等你');
  assert.equal(questionText('ExitPlanMode', {}), '确认计划后继续');
  assert.equal(permissionText('', null), '等待权限确认');
});

test('AG 复审：关掉桌宠再开按新一轮等待计时；会话自带开始时刻时按真实时刻算', t => {
  const act = { running: 0, sessions: [], waiting: [{ id: 'w5', title: 'F', since: NOON - 60000 }] };
  const r = rig(t, act);
  r.c.setSettings({ enabled: true });
  r.advance(100);
  assert.equal(r.state().bubble && r.state().bubble.kind, 'session-wait', '已经等了 1 分钟：一看到就举卡');
  assert.equal(r.state().lamps[0].at, NOON - 60000, '速览按真实开始时刻写等了多久');
  r.c.setSettings({ enabled: false });
  r.c._speech.current = null; r.c._speech.dots = []; r.c._speech.pending = [];
  act.waiting = [{ id: 'w5', title: 'F' }];
  r.c.setSettings({ enabled: true });
  r.advance(100);
  assert.equal(r.state().bubble, null, '重开后从头计 15 秒');
  r.advance(16000);
  assert.equal(r.state().bubble && r.state().bubble.kind, 'session-wait', '新一轮照样会举卡');
});

test('AG 窄复审：钩子乱序（审批先到、同次工具开始晚到）不抹掉审批；子代理事件不清主会话的审批', () => {
  const { createPtyWaitTracker } = require('../core/hub-pet/pty-wait');
  const w = createPtyWaitTracker();
  w.note('a', 'permission-request', { at: 10, toolName: 'Bash' });
  assert.equal(w.get('a').text, '要不要允许 Bash');
  w.note('a', 'tool-start', { at: 11, toolName: 'Bash', toolInput: { command: 'rm -rf build' } });
  assert.ok(w.get('a'), '晚到的同次工具开始不清');
  assert.equal(w.get('a').text, '要不要允许 Bash：rm -rf build', '顺手补上参数');
  w.note('a', 'tool-start', { at: 20, toolName: 'Bash', toolInput: { command: 'ls' } });
  assert.equal(w.get('a'), null, '再有工具开始：已放行');
  w.note('b', 'permission-request', { at: 30, toolName: 'Edit' });
  w.note('b', 'tool-complete', { at: 31, toolName: 'Read', agentId: 'sub1' });
  w.note('b', 'session-end', { at: 32, agentId: 'sub1' });
  assert.ok(w.get('b'), '子代理的事件不清主会话的审批');
  w.note('b', 'stop', { at: 33 });
  assert.equal(w.get('b'), null);
  w.note('c', 'permission-request', { at: 40, toolName: 'Bash', agentId: 'sub2' });
  w.note('c', 'tool-complete', { at: 41, toolName: 'Bash', agentId: 'sub2' });
  assert.equal(w.get('c'), null, '子代理自己的审批，子代理放行即清');
});
