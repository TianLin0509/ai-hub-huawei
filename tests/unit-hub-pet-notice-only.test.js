'use strict';
// Issue #32：桌宠「只在提醒时出现」——平时躲起来，有提醒、通知时出来，说完、处理完几秒后再躲回去；默认仍一直在桌面。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { SpeechQueue } = require('../core/hub-pet/state');
const { defaults, normalize } = require('../core/hub-pet/settings');
const { NoticeBus } = require('../core/company-assistant/notice-bus');
const { createHubPetController } = require('../main/hub-pet-controller');

const NOON = new Date(2026, 11, 1, 12).getTime();

function rig(t, { idle = () => 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-notice-only-'));
  const sent = [];
  let clock = NOON;
  class FakeWindow extends EventEmitter {
    constructor(o) { super(); this.bounds = { x: 0, y: 0, width: o.width, height: o.height }; this.destroyed = false; this.visible = false; this.webContents = new EventEmitter(); this.webContents.send = (channel, payload) => sent.push({ channel, payload }); }
    isDestroyed() { return this.destroyed; }
    getBounds() { return this.bounds; }
    setBounds(b) { this.bounds = { ...b }; }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    loadFile() { return Promise.resolve(); }
    showInactive() { this.visible = true; }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() {}
    isVisible() { return this.visible; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const handles = {};
  const ipcMain = new EventEmitter(); ipcMain.handle = (ch, fn) => { handles[ch] = fn; }; ipcMain.removeHandler = () => {};
  const mainWin = { webContents: {}, isDestroyed: () => false };
  const display = { workArea: { x: 0, y: 0, width: 1600, height: 1000 } };
  const bus = new NoticeBus({ now: () => clock });
  const c = createHubPetController({ BrowserWindow: FakeWindow, ipcMain, noticeBus: bus, dataDir: root,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: 'fixture.html', preloadPath: 'fixture-preload.js',
    screen: { getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    powerMonitor: { getSystemIdleTime: () => idle() }, now: () => clock, watchFullscreen: false, logger: { warn() {}, info() {} }, debug: true, getMainWindow: () => mainWin,
    sendToRenderer: () => {}, focusPrimaryWindow: () => {}, getSessionActivity: () => ({ running: 0 }) });
  t.after(() => { c.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const win = () => c.getWindow();
  const loaded = () => win().webContents.emit('did-finish-load');
  const state = () => sent.filter(x => x.channel === 'hub-pet:state').map(x => x.payload).pop();
  const debug = req => handles['hub-pet:debug']({ sender: mainWin.webContents }, req);
  const fromPet = (channel, payload) => ipcMain.emit(channel, { sender: win().webContents }, payload);
  return { c, bus, win, loaded, state, sent, debug, fromPet, advance: ms => { clock += ms; c._evaluate(); } };
}

test('设置默认仍是一直在桌面；只认 always / notice 两档', () => {
  assert.equal(defaults().showMode, 'always');
  assert.equal(normalize({ showMode: 'notice' }, defaults()).showMode, 'notice');
  assert.equal(normalize({ showMode: 'weird' }, defaults()).showMode, 'always');
});

test('默认用户：窗口一出来就显示，行为不变', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true });
  r.loaded();
  assert.equal(r.win().isVisible(), true);
  r.advance(60000);
  assert.equal(r.win().isVisible(), true, '没有提醒也一直在');
});

test('只在提醒时出现：平时躲着；会话答完的通知卡片让它出来，说完再待几秒躲回去', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true, showMode: 'notice' });
  r.loaded();
  assert.equal(r.win().isVisible(), false, '平时躲着');
  // 躲着时通知仍交给桌宠（不改成右下角小卡），并把它叫出来
  assert.equal(r.c.notify({ sessionId: 's1', title: '会话 A 答完了' }), true);
  assert.equal(r.win().isVisible(), true, '有通知就出来');
  assert.equal(r.state().bubble.notify, true);
  r.advance(9500);                       // 卡片 9 秒后收进小圆点
  assert.equal(r.state().bubble, null);
  assert.equal(r.win().isVisible(), true, '刚说完还待一会儿');
  r.advance(7000);
  assert.equal(r.win().isVisible(), false, '几秒后躲回去');
});

test('到点提醒：一直在外面等你点掉，确认后再躲回去', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true, showMode: 'notice' });
  r.loaded();
  r.bus.publish({ id: 'rem-1', kind: 'reminder', title: '三点开会', sticky: true });
  r.c._evaluate();
  assert.equal(r.win().isVisible(), true);
  r.advance(10 * 60000);
  assert.equal(r.win().isVisible(), true, '提醒没处理就不躲');
  r.c._speech.takeCurrent();             // 用户点掉了气泡（提醒确认由总线同步，这里直接拿走）
  r.c._speech.dots = [];
  r.advance(1000);
  assert.equal(r.win().isVisible(), true, '处理完先待几秒');
  r.advance(7000);
  assert.equal(r.win().isVisible(), false);
});

test('只在提醒时出现：不闲聊，自我介绍这类常驻闲聊不挡后面的提醒；改回一直在桌面立刻出来', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true, showMode: 'notice' });
  r.loaded();
  r.c._speech.push({ id: 'intro-test', kind: 'chatter', sticky: true, title: '你好，我是桌宠。' });
  r.c._evaluate();
  assert.equal(r.win().isVisible(), false, '闲聊不把它叫出来');
  r.c.notify({ sessionId: 's2', title: '会话 B 答完了' });
  assert.equal(r.state().bubble.notify, true, '通知直接说，不被常驻闲聊挡住');
  r.c.setSettings({ showMode: 'always' });
  r.advance(60000);
  assert.equal(r.win().isVisible(), true);
});

test('SpeechQueue：hasNotice 只认提醒、通知和回应，dropChatter 只丢闲聊', () => {
  let now = NOON;
  const q = new SpeechQueue({ now: () => now });
  q.push({ id: 'c1', kind: 'chatter', title: '喝口水' });
  q.tick(() => ({ ok: true }));
  assert.equal(q.hasNotice(), false);
  q.push({ id: 'c2', kind: 'chatter', title: '起来走走' });
  q.push({ id: 'n1', kind: 'awaiting-reply', title: '有人在等你回复' });
  assert.equal(q.hasNotice(), true);
  assert.equal(q.dropChatter(), true);
  assert.equal(q.snapshot().bubble, null);
  q.tick(() => ({ ok: true }));
  assert.equal(q.snapshot().bubble.id, 'n1');
});

// ---- 返工 r1（审查 P1-1 / P1-2）----
test('打盹时来的会前准备没开口、收进小圆点：人回到电脑前时桌宠出来亮角标，不会吞掉', t => {
  let idle = 700;                        // 离开电脑 10 多分钟，桌宠在打盹
  const r = rig(t, { idle: () => idle });
  r.c.setSettings({ enabled: true, showMode: 'notice' });
  r.loaded();
  r.bus.publish({ id: 'prep-1', kind: 'meeting-prep', title: '15:00 方案评审会前准备' });
  r.c._evaluate();
  assert.equal(r.c._speech.dots.length, 1, '打盹不开口，收进小圆点');
  assert.equal(r.win().isVisible(), false, '人不在，先不出来');
  idle = 0;                              // 回到电脑前
  r.advance(4000);
  assert.equal(r.win().isVisible(), true, '人回来了就出来亮角标');
  assert.equal(r.state().dots, 1);
  r.advance(13000);
  assert.equal(r.win().isVisible(), false, '亮过角标后躲回去');
  assert.equal(r.c._speech.dots.length, 1, '圆点还在，下次出来点开能看');
  r.advance(60000);
  assert.equal(r.win().isVisible(), false, '已经亮过的不反复叫出来');
});

test('安静档 + 只在提醒时出现：会话答完的通知既不弹右下角小卡，桌宠也会出来亮角标', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true, showMode: 'notice', mode: 'quiet' });
  r.loaded();
  assert.equal(r.c.notify({ sessionId: 's1', title: '会话答完了' }), true, '交给桌宠');
  r.c._evaluate();
  assert.equal(r.c._speech.dots.length, 1);
  assert.equal(r.win().isVisible(), true, '出来亮角标');
  r.advance(13000);
  assert.equal(r.win().isVisible(), false);
});

test('点小圆点打开详情面板：读的时候不躲，10 秒后面板仍在；关了面板再过几秒才躲', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true, showMode: 'notice', mode: 'quiet' });
  r.loaded();
  r.c.notify({ sessionId: 's1', title: '会话答完了' });
  r.c._evaluate();
  assert.equal(r.win().isVisible(), true);
  r.debug({ op: 'click', target: 'dot' });
  assert.ok(r.sent.some(x => x.channel === 'hub-pet:panel'), '面板打开了');
  r.fromPet('hub-pet:panel-open', true);
  r.advance(10000);
  assert.equal(r.win().isVisible(), true, '10 秒后面板仍在');
  r.advance(60000);
  assert.equal(r.win().isVisible(), true, '一直读也不躲');
  r.fromPet('hub-pet:panel-open', false);
  r.advance(1000);
  assert.equal(r.win().isVisible(), true, '关了面板先待几秒');
  r.advance(6000);
  assert.equal(r.win().isVisible(), false, '再躲回去');
});

test('点会前准备气泡打开详情面板：渲染端回报前也不会被藏掉', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true, showMode: 'notice' });
  r.loaded();
  r.bus.publish({ id: 'prep-2', kind: 'meeting-prep', title: '会前准备' });
  r.c._evaluate();
  assert.equal(r.win().isVisible(), true);
  r.debug({ op: 'click', target: 'bubble' });
  assert.equal(r.c._speech.hasNotice(), false, '内容交给了面板');
  r.advance(10000);
  assert.equal(r.win().isVisible(), true, '面板开着就在');
});

test('提前点掉通知卡：从点掉那刻起再待 6 秒，不等原来 9 秒倒计时', t => {
  const r = rig(t);
  r.c.setSettings({ enabled: true, showMode: 'notice' });
  r.loaded();
  r.c.notify({ sessionId: 's1', title: '会话答完了' });
  r.advance(1000);
  r.fromPet('hub-pet:dismiss');
  r.advance(5000);
  assert.equal(r.win().isVisible(), true);
  r.advance(1500);
  assert.equal(r.win().isVisible(), false, '点掉后约 6 秒就躲');
});

test('SpeechQueue：没开口收进小圆点的算未看，标记看过或点开后清掉；闲聊不算', () => {
  const q = new SpeechQueue({ now: () => NOON });
  q.push({ id: 'c1', kind: 'chatter', title: '喝口水' });
  q.push({ id: 'p1', kind: 'meeting-prep', title: '会前准备' });
  q.tick(() => ({ ok: false, reason: 'sleeping' }));
  assert.equal(q.dots.length, 2);
  assert.equal(q.hasUnseenDots(), true);
  q.markDotsSeen();
  assert.equal(q.hasUnseenDots(), false);
  q.push({ id: 'p2', kind: 'awaiting-reply', title: '等你回复' });
  q.tick(() => ({ ok: false }));
  assert.equal(q.hasUnseenDots(), true);
  q.takeDots();
  assert.equal(q.hasUnseenDots(), false);
});
