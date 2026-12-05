'use strict';
// 桌宠「消息不漏」（2026-12-05）：小圆点面板逐条处理、卡片「另有 N 个 ›」可点、卡片「10 分钟后」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { SpeechQueue } = require('../core/hub-pet/state');
const { createHubPetController } = require('../main/hub-pet-controller');

const NOON = new Date(2026, 11, 5, 12).getTime();

// 假提醒总线：记下哪些提醒被确认了。
function fakeBus() {
  const bus = new EventEmitter();
  bus.acked = [];
  bus.active = [];
  bus.reminders = () => bus.active.filter(r => !bus.acked.includes(r.id));
  bus.acknowledgeReminders = ids => { bus.acked.push(...ids); return ids; };
  bus.latest = () => [];
  return bus;
}

function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-inbox-'));
  const sent = [], toHub = [];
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
  const bus = fakeBus();
  const c = createHubPetController({ BrowserWindow: FakeWindow, ipcMain, noticeBus: bus, dataDir: root,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: 'fixture.html', preloadPath: 'fixture-preload.js',
    screen: { getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    powerMonitor: { getSystemIdleTime: () => 0 }, now: () => NOON, watchFullscreen: false, logger: { warn() {}, info() {} },
    sendToRenderer: (channel, payload) => toHub.push({ channel, payload }), focusPrimaryWindow: () => {} });
  t.after(() => { c.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const state = () => sent.filter(x => x.channel === 'hub-pet:state').map(x => x.payload).pop();
  const pet = () => ({ sender: c.getWindow().webContents });
  const emit = (channel, payload) => ipcMain.emit(channel, pet(), payload);
  const click = target => { emit('hub-pet:press', { target }); emit('hub-pet:release'); };
  const panel = () => sent.filter(x => x.channel === 'hub-pet:panel').map(x => x.payload).pop();
  const opens = () => toHub.filter(x => x.channel === 'desktop-notification:open-session');
  // 渲染端「全部已读」带上面板里显示着的 id；卡片按钮带卡片 id（复审 P1-1、P1-2）。
  const readAll = () => emit('hub-pet:dot-read-all', panel().items.map(x => x.id));
  const cardId = () => state().bubble && state().bubble.id;
  const results = () => sent.filter(x => x.channel === 'hub-pet:card-result').map(x => x.payload);
  return { c, bus, sent, state, emit, click, panel, opens, readAll, cardId, results };
}

// 安静档：通知不开口，直接收进小圆点，方便攒出几条未读。
function fourUnread(r) {
  r.c.setSettings({ enabled: true, mode: 'quiet' });
  for (const id of ['a', 'b', 'c', 'd']) r.c.notify({ sessionId: 's-' + id, title: '会话 ' + id.toUpperCase(), completedAt: NOON - 1000 + id.charCodeAt(0) });
  assert.equal(r.state().dots, 4);
}

test('4 条未读：点小圆点打开面板不清空；打开第 1 条后只拿掉它，剩 3 条还在小圆点里', t => {
  const r = rig(t);
  fourUnread(r);
  r.click('dot');
  const p = r.panel();
  assert.equal(p.inbox, true, '从小圆点打开的面板带逐条已读');
  assert.deepEqual(p.items.map(x => x.title), ['会话 D', '会话 C', '会话 B', '会话 A'], '最新的在前');
  assert.equal(r.state().dots, 4, '只是打开面板，小圆点不清空');
  r.emit('hub-pet:open-notice', { id: p.items[0].id, sessionId: p.items[0].sessionId });
  assert.equal(r.opens().pop().payload.sessionId, 's-d');
  assert.equal(r.state().dots, 3, '打开的那条拿掉，其余留着');
  r.click('dot');
  assert.deepEqual(r.panel().items.map(x => x.title), ['会话 C', '会话 B', '会话 A'], '关掉面板再点，剩下的还能翻到');
});

test('单条已读只拿掉那一条；全部已读清空小圆点', t => {
  const r = rig(t);
  fourUnread(r);
  r.click('dot');
  const items = r.panel().items;
  r.emit('hub-pet:dot-read', items[2].id);
  assert.equal(r.state().dots, 3);
  assert.equal(r.opens().length, 0, '已读不打开会话');
  r.click('dot');
  assert.deepEqual(r.panel().items.map(x => x.title), ['会话 D', '会话 C', '会话 A']);
  r.emit('hub-pet:dot-read', 'no-such-id');
  assert.equal(r.state().dots, 3, '不认识的 id 什么都不动');
  r.readAll();
  assert.equal(r.state().dots, 0);
});

test('到点提醒只在被处理（打开 / 已读 / 全部已读）时才确认，打开面板不算', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true, mode: 'quiet' });
  for (const id of ['r1', 'r2', 'r3']) {
    const item = { id, kind: 'reminder', title: '提醒 ' + id, sticky: true };
    r.bus.active.push(item);
    r.bus.emit('notice', item);
  }
  assert.equal(r.state().dots, 3);
  r.click('dot');
  assert.equal(r.bus.acked.length, 0, '只是打开面板');
  r.emit('hub-pet:open-notice', { id: 'r3' });
  assert.deepEqual(r.bus.acked, ['r3'], '打开哪条确认哪条');
  r.emit('hub-pet:dot-read', 'r1');
  assert.deepEqual(r.bus.acked, ['r3', 'r1']);
  assert.equal(r.state().dots, 1);
  r.readAll();
  assert.deepEqual(r.bus.acked, ['r3', 'r1', 'r2']);
  assert.equal(r.state().dots, 0);
});

test('确认失败时那条提醒留在小圆点里，不丢', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true, mode: 'quiet' });
  const item = { id: 'keep', kind: 'reminder', title: '不能丢', sticky: true };
  r.bus.active.push(item); r.bus.emit('notice', item);
  r.bus.acknowledgeReminders = () => { throw new Error('fixture write failure'); };
  r.emit('hub-pet:dot-read', 'keep');
  assert.equal(r.state().dots, 1);
  r.readAll();
  assert.equal(r.state().dots, 1);
});

test('卡片「另有 N 个 ›」：收进小圆点并打开面板（它排第一），不触发打开会话', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true });
  r.c.notify({ sessionId: 'old', title: '早先的会话', completedAt: NOON - 5000 });
  r.c.notify({ sessionId: 'cur', title: '刚答完的会话', completedAt: NOON - 1000, readyCount: 4 });
  assert.equal(r.state().bubble.count, 4);
  r.emit('hub-pet:card-more', r.cardId());
  assert.equal(r.state().bubble, null, '卡片收起');
  assert.equal(r.opens().length, 0, '不打开会话');
  const p = r.panel();
  assert.equal(p.inbox, true);
  assert.equal(p.items[0].title, '刚答完的会话');
  assert.equal(p.items.length, 2);
  assert.equal(r.state().dots, 2);
});

test('卡片「10 分钟后」：立刻收起、不进小圆点；10 分钟后同一条带「稍后提醒」重新举起，只举一次', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  r.c.notify({ sessionId: 's1', title: '会话 A 答完了', completedAt: NOON - 1000 });
  const id = r.state().bubble.id;
  r.emit('hub-pet:card-later', r.cardId());
  assert.equal(r.state().bubble, null);
  assert.equal(r.state().dots, 0, '稍后的不进小圆点');
  t.mock.timers.tick(9 * 60000);
  assert.equal(r.state().bubble, null, '没到 10 分钟不举');
  t.mock.timers.tick(60000 + 50);
  const b = r.state().bubble;
  assert.equal(b.id, id, '同一条');
  assert.equal(b.later, true, '抬头带「稍后提醒」');
  r.emit('hub-pet:dismiss');
  assert.equal(r.state().dots, 1);
  t.mock.timers.tick(30 * 60000);
  assert.equal(r.state().bubble, null, '不会再举第二次');
  assert.equal(r.state().dots, 1);
});

test('「10 分钟后」只给会话完成、到点提醒、联动、网页会话；期间在 Hub 里看过那个会话就不再举', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  r.c.announceUpdate('9.9.9');
  assert.equal(r.state().bubble.kind, 'update');
  r.emit('hub-pet:card-later', r.cardId());
  assert.equal(r.state().bubble.kind, 'update', '新版本卡片不支持稍后，原样留着');
  r.emit('hub-pet:dismiss');
  r.c.notify({ sessionId: 's2', title: '会话 B', completedAt: NOON - 900 });
  r.emit('hub-pet:card-later', r.cardId());
  r.c.sessionSeen('s2');
  t.mock.timers.tick(11 * 60000);
  assert.equal(r.state().bubble, null, '已经看过的会话不再举');
});

test('SpeechQueue：peekDots 不清空，takeDot 只拿一条，稍后标记进快照', () => {
  const q = new SpeechQueue({ now: () => NOON });
  for (const id of ['x', 'y', 'z']) q.push({ id, kind: 'brief', title: id });
  q.tick(() => ({ ok: false }));
  assert.deepEqual(q.peekDots().map(x => x.id), ['z', 'y', 'x']);
  assert.equal(q.dots.length, 3);
  assert.equal(q.takeDot('y').id, 'y');
  assert.equal(q.takeDot('y'), null);
  assert.deepEqual(q.peekDots().map(x => x.id), ['z', 'x']);
  q.push({ id: 'n', kind: 'session', title: '稍后的', notify: true, later: true, sessionId: 's' });
  q.tick(() => ({ ok: true }));
  assert.equal(q.snapshot().bubble.later, true);
});

// ---------- 复审修复（P1-1 … P2-6） ----------
test('P1-1 「全部已读」只处理面板里显示着的条目，面板打开后才进来的不确认、不拿掉', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true, mode: 'quiet' });
  for (const id of ['r1', 'r2']) { const item = { id, kind: 'reminder', title: '提醒 ' + id, sticky: true }; r.bus.active.push(item); r.bus.emit('notice', item); }
  r.click('dot');
  const shown = r.panel().items.map(x => x.id);
  const late = { id: 'r3', kind: 'reminder', title: '面板开着时新来的', sticky: true };
  r.bus.active.push(late); r.bus.emit('notice', late);
  assert.equal(r.state().dots, 3);
  r.emit('hub-pet:dot-read-all', shown);
  assert.deepEqual(r.bus.acked.sort(), ['r1', 'r2']);
  assert.equal(r.state().dots, 1, '新来的那条还在小圆点里');
  r.emit('hub-pet:dot-read-all', []);
  assert.equal(r.state().dots, 1, '空列表什么都不动');
});

test('P1-2 卡片已换成下一张时，「另有 N 个」「10 分钟后」不作用到别的卡片，并回报失败', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  r.c.notify({ sessionId: 'a', title: '会话 A', completedAt: NOON - 3000, readyCount: 3 });
  const oldId = r.cardId();
  r.c.notify({ sessionId: 'b', title: '会话 B', completedAt: NOON - 2000, readyCount: 3 });
  const newId = r.cardId();
  assert.notEqual(oldId, newId);
  r.emit('hub-pet:card-later', oldId);
  assert.equal(r.cardId(), newId, '新卡片不被收走');
  assert.deepEqual(r.results().pop(), { action: 'later', id: oldId, ok: false });
  r.emit('hub-pet:card-more', oldId);
  assert.equal(r.cardId(), newId);
  assert.deepEqual(r.results().pop(), { action: 'more', id: oldId, ok: false });
  t.mock.timers.tick(11 * 60000);
  assert.ok(!r.sent.some(x => x.channel === 'hub-pet:state' && x.payload.bubble && x.payload.bubble.later), '没答应的不会再举');
  r.emit('hub-pet:card-later', r.cardId());
  assert.deepEqual(r.results().pop(), { action: 'later', id: newId, ok: true });
});

test('P2-3 sessionSeen 收到空 id 不清掉别的稍后提醒', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  r.c.notify({ sessionId: 's9', title: '会话 9', completedAt: NOON - 1000 });
  r.emit('hub-pet:card-later', r.cardId());
  r.c.sessionSeen('');
  t.mock.timers.tick(10 * 60000 + 50);
  assert.equal(r.state().bubble && r.state().bubble.later, true);
});

test('P2-4 已读时确认失败：主进程重发面板，那条还在', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true, mode: 'quiet' });
  const item = { id: 'stay', kind: 'reminder', title: '不能丢', sticky: true };
  r.bus.active.push(item); r.bus.emit('notice', item);
  r.click('dot');
  const before = r.sent.filter(x => x.channel === 'hub-pet:panel').length;
  r.bus.acknowledgeReminders = () => { throw new Error('fixture write failure'); };
  r.emit('hub-pet:dot-read', 'stay');
  const panels = r.sent.filter(x => x.channel === 'hub-pet:panel');
  assert.equal(panels.length, before + 1, '重发了一次面板');
  assert.deepEqual(panels.at(-1).payload.items.map(x => x.id), ['stay']);
  r.emit('hub-pet:dot-read-all', ['stay']);
  assert.equal(r.sent.filter(x => x.channel === 'hub-pet:panel').length, before + 2);
  assert.equal(r.state().dots, 1);
});

test('P2-5 稍后定时到点时同一条已在小圆点里：先拿出来再举，不会一边在圆点一边举着', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  r.c.notify({ sessionId: 's5', title: '会话 5', completedAt: NOON - 1000 });
  const id = r.cardId();
  r.emit('hub-pet:card-later', id);
  r.c._speech.toDot({ id, kind: 'session', title: '会话 5', notify: true, sessionId: 's5' });   // 模拟同一条又被收进了小圆点
  r.c._evaluate();
  assert.equal(r.state().dots, 1);
  t.mock.timers.tick(10 * 60000 + 50);
  assert.equal(r.state().bubble.id, id);
  assert.equal(r.state().dots, 0);
});

test('P2-6 打开不在小圆点里的条目时，是否确认提醒按主进程记下的类别，不信渲染端', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true });
  r.emit('hub-pet:open-notice', { id: 'fake', kind: 'reminder' });
  assert.deepEqual(r.bus.acked, [], '渲染端说是提醒也不算');
});

// ---------- 第 2 版复审修复（2026-12-05） ----------
test('v2 P1-2 从会话灯、面板打开过这个会话后，它的「10 分钟后」作废；重举的卡片不带 10 分钟前的「另有 N 个」', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  r.c.notify({ sessionId: 'lamp', title: '会话 灯', completedAt: NOON - 3000 });
  r.emit('hub-pet:card-later', r.cardId());
  r.emit('hub-pet:open-session', 'lamp');          // 点会话状态灯直达
  r.c.notify({ sessionId: 'pan', title: '会话 面板', completedAt: NOON - 2000 });
  r.emit('hub-pet:card-later', r.cardId());
  r.c.notify({ sessionId: 'pan', title: '会话 面板 又答完', completedAt: NOON - 1000 });
  r.emit('hub-pet:dismiss');
  r.click('dot');
  r.emit('hub-pet:open-notice', { id: r.panel().items[0].id });   // 面板里打开同一会话
  r.c.notify({ sessionId: 'cnt', title: '会话 计数', completedAt: NOON - 500, readyCount: 4 });
  r.emit('hub-pet:card-later', r.cardId());
  t.mock.timers.tick(10 * 60000 + 50);
  const later = r.sent.filter(x => x.channel === 'hub-pet:state' && x.payload.bubble && x.payload.bubble.later).map(x => x.payload.bubble);
  assert.deepEqual([...new Set(later.map(b => b.title))], ['会话 计数'], '只剩没打开过的那条重举');
  assert.equal(later.at(-1).count, 0, '不带过期的「另有 N 个」');
});

test('v2 P2 打开面板时给桌宠窗焦点（Esc、点别处才关得掉）', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true, mode: 'quiet' });
  r.c.notify({ sessionId: 'f', title: '会话 F', completedAt: NOON - 1000 });
  let focused = 0;
  r.c.getWindow().focus = () => { focused++; };
  r.click('dot');
  assert.equal(focused, 1);
});

test('v2 P1-1/P1-2/P2 渲染端与网页会话：全部已读的延时关闭存句柄、重开面板时作废；网页会话打开时通知桌宠；减少动态效果、窄卡换行', () => {
  const pet = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.css'), 'utf8');
  const web = fs.readFileSync(path.join(__dirname, '../renderer/web-sessions-ui.js'), 'utf8');
  const show = pet.slice(pet.indexOf('  function showPanel('), pet.indexOf('  function showPanel(') + 400);
  assert.match(show, /resetPanelAll\(\);/);
  assert.match(pet, /function resetPanelAll\(\) \{\s+clearTimeout\(panelAllTimer\);\s+panelAllTimer = 0;\s+panelAll\.disabled = false;\s+panelAll\.textContent = '全部已读';/);
  assert.match(pet, /panelAllTimer = setTimeout\(/);
  assert.match(web, /ipcRenderer\.send\('hub-pet:session-seen', 'web:' \+ id\)/);
  assert.match(css, /\.ncard-foot \{ display: flex; flex-wrap: wrap;/);
  assert.match(css, /\.ncard-later, \.quick-tip \{ animation: none !important; \}/);
});
