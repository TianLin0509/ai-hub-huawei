'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createHubPetController } = require('../main/hub-pet-controller');
const { createSettingsStore } = require('../core/hub-pet/settings');

const NOON = new Date(2026, 11, 5, 12).getTime();
const drainLoad = () => new Promise(resolve => setImmediate(resolve));

function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-inbox-box-'));
  const windows = [], opened = [], listeners = new Map();
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1600, height: 1040 }, workArea: { x: 0, y: 0, width: 1600, height: 1000 } };
  const displays = [display];
  const screen = new EventEmitter();
  const overlap = (a, b) => Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
    * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  screen.getPrimaryDisplay = () => display;
  screen.getAllDisplays = () => displays.slice();
  screen.getDisplayMatching = rect => displays.reduce((best, current) => overlap(rect, current.bounds) > overlap(rect, best.bounds) ? current : best);
  screen.getDisplayNearestPoint = ({ x, y }) => screen.getDisplayMatching({ x, y, width: 1, height: 1 });
  screen.getCursorScreenPoint = () => ({ x: 0, y: 0 });
  screen.screenToDipRect = (_window, rect) => rect;
  const bus = new EventEmitter();
  bus.active = [];
  bus.acked = [];
  bus.reminders = () => bus.active.filter(item => !bus.acked.includes(item.id));
  bus.acknowledgeReminders = ids => { bus.acked.push(...ids); bus.emit('reminders-changed'); };
  let loadInbox = () => Promise.resolve();
  let allowShow = true;
  let meeting = false;

  class FakeWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      const { x = 0, y = 0, width, height } = options;
      this.bounds = { x, y, width, height };
      this.visible = false;
      this.destroyed = false;
      this.focusCount = 0;
      this.alwaysOnTop = options.alwaysOnTop === true;
      this.sent = [];
      this.webContents = new EventEmitter();
      this.webContents.send = (channel, payload) => this.sent.push({ channel, payload });
      windows.push(this);
    }
    isVisible() { return this.visible; }
    isDestroyed() { return this.destroyed; }
    getBounds() { return { ...this.bounds }; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    setMinimumSize(width, height) { this.minimum = { width, height }; }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop(on) { this.alwaysOnTop = on; }
    isAlwaysOnTop() { return this.alwaysOnTop; }
    loadFile(file) { this.file = file; return file.endsWith('pet-inbox.html') ? loadInbox() : Promise.resolve(); }
    showInactive() { this.visible = true; this.emit('show'); }
    focus() { this.focusCount++; }
    hide() { this.visible = false; this.emit('hide'); }
    destroy() { this.visible = false; this.destroyed = true; this.emit('closed'); }
  }

  const ipcMain = new EventEmitter();
  ipcMain.handle = (channel, fn) => listeners.set(channel, fn);
  ipcMain.removeHandler = channel => listeners.delete(channel);
  const c = createHubPetController({ BrowserWindow: FakeWindow, ipcMain, noticeBus: bus, dataDir: root,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: 'fixture.html', preloadPath: 'fixture-preload.js',
    screen,
    powerMonitor: { getSystemIdleTime: () => 0 }, now: () => NOON, watchFullscreen: false, canShow: () => allowShow, inMeeting: () => meeting,
    logger: { warn() {}, info() {} },
    sendToRenderer: (channel, payload) => opened.push({ channel, payload }), focusPrimaryWindow: () => {} });
  c.setSettings({ enabled: true, mode: 'quiet' });
  const pet = c.getWindow();
  pet.webContents.emit('did-finish-load');
  t.after(() => { c.dispose(); fs.rmSync(root, { recursive: true, force: true }); });

  const emit = (channel, payload, from = pet) => ipcMain.emit(channel, { sender: from.webContents }, payload);
  const clickDot = () => { emit('hub-pet:press', { target: 'dot' }); emit('hub-pet:release'); };
  const expand = () => emit('hub-pet:inbox-expand');
  const card = () => windows.filter(w => w.file?.endsWith('pet-inbox.html')).at(-1);
  const show = async () => { clickDot(); expand(); await drainLoad(); return card(); };
  const last = (w, channel) => w.sent.filter(x => x.channel === channel).at(-1)?.payload;
  const state = () => last(card(), 'hub-pet-inbox:state');
  const small = () => last(pet, 'hub-pet:panel');
  const status = () => last(pet, 'hub-pet:inbox-status');
  const act = (request, from = card()) => listeners.get('hub-pet-inbox:act')({ sender: from.webContents }, request);
  const notify = (id, body = '') => c.notify({ sessionId: id, title: id, body, completedAt: NOON - 1500 });
  const remind = (id, text = '') => {
    const item = { id, kind: 'reminder', title: id, text, sticky: true, at: NOON - 10000 };
    bus.active.push(item);
    bus.emit('notice', item);
  };
  return { root, c, pet, display, displays, screen, bus, windows, opened, emit, clickDot, expand, card, show, state, small, status, last, act, notify, remind,
    setLoad: fn => { loadInbox = fn; }, setAllowShow: value => { allowShow = value; }, setMeeting: value => { meeting = value; } };
}

test('小圆点面板按需打开独立窗口，窗口默认靠桌宠且不抢焦点，收起保留消息', async t => {
  const r = rig(t);
  r.notify('会话 A');
  r.clickDot();
  assert.equal(r.windows.length, 1);
  r.expand();
  assert.equal(r.status(), 'opening');
  assert.equal(r.card().isVisible(), false);
  await drainLoad();
  const card = r.card();
  assert.equal(r.status(), 'open');
  assert.equal(card.isVisible(), true);
  assert.equal(card.options.frame, false);
  assert.equal(card.options.resizable, true);
  assert.equal(card.options.skipTaskbar, true);
  assert.equal(card.options.alwaysOnTop, true);
  assert.equal(card.options.webPreferences.sandbox, true);
  assert.equal(card.options.webPreferences.contextIsolation, true);
  assert.equal(card.focusCount, 0);
  assert.equal(card.getBounds().width, 420);
  assert.equal(card.getBounds().height, 520);
  assert.ok(card.getBounds().x + card.getBounds().width < r.pet.getBounds().x + 140);
  assert.ok(r.c.getWindows().includes(card));
  r.emit('hub-pet-inbox:close', null, card);
  assert.equal(card.isDestroyed(), true);
  assert.equal(r.status(), 'closed');
  assert.equal(r.last(r.pet, 'hub-pet:state').dots, 1);
});

test('浮窗创建及打开期间都跟随桌宠置顶设置', async t => {
  const r = rig(t);
  r.c.setSettings({ alwaysTop: false });
  r.notify('会话 A');
  const card = await r.show();
  assert.equal(card.options.alwaysOnTop, false);
  assert.equal(card.isAlwaysOnTop(), false);
  r.c.setSettings({ alwaysTop: true });
  assert.equal(card.isAlwaysOnTop(), true);
  r.c.setSettings({ alwaysTop: false });
  assert.equal(card.isAlwaysOnTop(), false);
  assert.equal(card.isVisible(), true);
});

test('收起浮窗即刻刷新桌宠，未读消息保留', async t => {
  const r = rig(t);
  r.notify('会话 A');
  await r.show();
  r.setMeeting(true);
  r.emit('hub-pet:inbox-collapse');
  assert.equal(r.status(), 'closed');
  assert.equal(r.last(r.pet, 'hub-pet:state').meeting, true);
  assert.equal(r.last(r.pet, 'hub-pet:state').dots, 1);
});

test('另一屏进入全屏也收起浮窗，保持消息未读，全屏结束后可重新展开', async t => {
  const r = rig(t);
  const other = { id: 2, bounds: { x: 1600, y: 0, width: 1200, height: 900 }, workArea: { x: 1600, y: 0, width: 1200, height: 860 } };
  r.displays.push(other);
  r.notify('会话 A');
  const card = await r.show();
  r.c._top.setScreenFull(true, other.bounds);
  assert.equal(card.isDestroyed(), true);
  assert.equal(r.last(r.pet, 'hub-pet:state').peeking, false, '桌宠所在屏仍按原有逻辑处理');
  assert.equal(r.last(r.pet, 'hub-pet:state').dots, 1);
  r.expand();
  assert.equal(r.card(), card);
  assert.equal(r.status(), 'blocked');
  r.c._top.setScreenFull(false);
  assert.equal((await r.show()).isVisible(), true);
  r.c._top.setScreenFull(true);
  assert.equal(r.card().isDestroyed(), true);
  assert.equal(r.last(r.pet, 'hub-pet:state').peeking, true);
});

test('录制开始后，已有浮窗在下一次光标巡视自动收起，加载中的窗口也不闪现', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const r = rig(t);
  r.notify('会话 A');
  const card = await r.show();
  r.setMeeting(true);
  t.mock.timers.tick(100);
  assert.equal(card.isDestroyed(), true);
  assert.equal(r.last(r.pet, 'hub-pet:state').meeting, true);
  r.expand();
  assert.equal(r.status(), 'blocked');
  assert.equal(r.card(), card);

  let finishLoad;
  r.setMeeting(false);
  r.setLoad(() => new Promise(resolve => { finishLoad = resolve; }));
  r.clickDot();
  r.expand();
  const pending = r.card();
  assert.notEqual(pending, card);
  r.setMeeting(true);
  finishLoad();
  await drainLoad();
  assert.equal(pending.isDestroyed(), true);
  assert.equal(pending.isVisible(), false);
  assert.equal(r.last(r.pet, 'hub-pet:state').dots, 1);
});

test('拖动和调整大小后夹在当前屏，保存能跨设置重读，换窄屏时保留原偏好', async t => {
  const r = rig(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  r.notify('会话 A');
  let card = await r.show();
  card.setBounds({ x: -200, y: 900, width: 640, height: 610 });
  card.emit('move');
  card.emit('resize');
  t.mock.timers.tick(200);
  const saved = { x: 0, y: 390, width: 640, height: 610 };
  assert.deepEqual(card.getBounds(), saved);
  assert.deepEqual(createSettingsStore({ dataDir: r.root }).get().inboxBounds, saved);
  r.emit('hub-pet:inbox-collapse');
  card = await r.show();
  assert.deepEqual(card.getBounds(), saved);

  r.display.workArea = { x: 40, y: 30, width: 330, height: 360 };
  r.screen.emit('display-metrics-changed', {}, r.display, ['workArea']);
  assert.deepEqual(card.getBounds(), { x: 40, y: 30, width: 330, height: 360 });
  r.emit('hub-pet:inbox-collapse');
  card = await r.show();
  assert.deepEqual(card.getBounds(), { x: 40, y: 30, width: 330, height: 360 });
  assert.deepEqual(createSettingsStore({ dataDir: r.root }).get().inboxBounds, saved);
  card.setBounds({ x: -5, y: 400, width: 330, height: 360 });
  r.emit('hub-pet:inbox-collapse');
  assert.deepEqual(createSettingsStore({ dataDir: r.root }).get().inboxBounds, { x: 40, y: 30, width: 330, height: 360 }, '收起前写入尚未到期的调整');
});

test('浮窗拖到副屏后按副屏限位和保存，桌宠换屏时浮窗留在原屏', async t => {
  const r = rig(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  r.displays.push({ bounds: { x: -1000, y: 0, width: 1000, height: 900 }, workArea: { x: -1000, y: 24, width: 1000, height: 840 } });
  r.notify('会话 A');
  const card = await r.show();
  const petHome = r.pet.getBounds();
  const original = card.getBounds();
  r.pet.setBounds({ ...petHome, x: -600, y: 480 });
  r.c._evaluate();
  assert.deepEqual(card.getBounds(), original);
  r.pet.setBounds(petHome);

  const moved = { x: -1020, y: 500, width: 520, height: 520 };
  card.setBounds(moved);
  card.emit('move');
  r.c._evaluate();
  assert.deepEqual(card.getBounds(), moved, '消息刷新不打断拖动');
  t.mock.timers.tick(200);
  const saved = { x: -1000, y: 344, width: 520, height: 520 };
  assert.deepEqual(card.getBounds(), saved);
  assert.deepEqual(createSettingsStore({ dataDir: r.root }).get().inboxBounds, saved);
  r.emit('hub-pet:inbox-collapse');
  assert.deepEqual((await r.show()).getBounds(), saved, '桌宠在主屏，重开仍回副屏');
});

test('保存位置所在的副屏拔掉后，重开时在桌宠当前屏旁边并沿用保存的尺寸', async t => {
  const r = rig(t);
  const removed = { bounds: { x: 1600, y: 0, width: 1200, height: 900 }, workArea: { x: 1600, y: 0, width: 1200, height: 860 } };
  const petDisplay = { bounds: { x: -1200, y: 0, width: 1200, height: 900 }, workArea: { x: -1200, y: 0, width: 1200, height: 860 } };
  r.displays.push(removed, petDisplay);
  r.notify('会话 A');
  const card = await r.show();
  const saved = { x: 1800, y: 100, width: 490, height: 480 };
  card.setBounds(saved);
  r.emit('hub-pet:inbox-collapse');
  assert.deepEqual(createSettingsStore({ dataDir: r.root }).get().inboxBounds, saved);
  r.displays.splice(1, 1);
  r.screen.emit('display-removed', {}, removed);
  r.pet.setBounds({ ...r.pet.getBounds(), x: -300, y: 480 });

  const reopened = (await r.show()).getBounds();
  assert.equal(reopened.width, saved.width);
  assert.equal(reopened.height, saved.height);
  assert.ok(reopened.x >= petDisplay.workArea.x && reopened.x + reopened.width < r.pet.getBounds().x + 140);
  assert.deepEqual(createSettingsStore({ dataDir: r.root }).get().inboxBounds, saved, '临时回退位置不覆盖保存的副屏位置');
});

test('浮窗展示原正文和消息时间，两处读掉的条目即时同步', async t => {
  const r = rig(t);
  const longText = '这一段用于核对长文。\n'.repeat(400) + '最后一句';
  r.notify('会话 A', longText);
  r.notify('会话 B');
  r.remind('提醒 C');
  await r.show();
  const items = r.state();
  assert.deepEqual(items.map(item => item.title), ['提醒 C', '会话 B', '会话 A']);
  assert.equal(items[2].text, longText);
  assert.equal(items[2].at, NOON - 1500);
  assert.equal(items[0].at, NOON - 10000);
  assert.equal(r.small().items[2].text.length, 4000);

  r.emit('hub-pet:dot-read', items[0].id);
  assert.deepEqual(r.bus.acked, [items[0].id]);
  assert.deepEqual(r.state().map(item => item.id), [items[1].id, items[2].id]);
  assert.deepEqual(r.act({ type: 'open', id: items[1].id, sessionId: 'ignored' }), { ok: true });
  assert.deepEqual(r.state().map(item => item.id), [items[2].id]);
  assert.deepEqual(r.last(r.pet, 'hub-pet:panel-remove'), [items[1].id]);
  assert.equal(r.opened.at(-1).payload.sessionId, '会话 B');
  r.emit('hub-pet:open-notice', { id: items[1].id, inbox: true });
  assert.equal(r.opened.length, 1, '小面板中的过时点击不会再次打开');
});

test('全部已读只处理点击时的消息，提醒确认失败则保留两边的消息', async t => {
  const r = rig(t);
  r.notify('会话 A');
  r.remind('提醒 B');
  await r.show();
  const ids = r.state().map(item => item.id);
  const ack = r.bus.acknowledgeReminders;
  const focus = r.pet.focusCount;
  r.bus.acknowledgeReminders = () => { throw new Error('fixture confirmation failure'); };
  assert.deepEqual(r.act({ type: 'all', ids }), { ok: false });
  assert.deepEqual(r.state().map(item => item.id), ids);
  assert.equal(r.pet.focusCount, focus);
  r.bus.acknowledgeReminders = ack;
  r.notify('新来会话');
  assert.deepEqual(r.act({ type: 'all', ids: [...ids, ids[0]] }), { ok: true });
  assert.deepEqual(r.bus.acked, ['提醒 B']);
  assert.deepEqual(r.state().map(item => item.title), ['新来会话']);
});

test('处理完保持空态 3 秒，新消息会取消本次自动关闭，最后从任一处清空都会收起', async t => {
  const r = rig(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  r.notify('会话 A');
  const card = await r.show();
  assert.deepEqual(r.act({ type: 'read', id: r.state()[0].id }), { ok: true });
  assert.deepEqual(r.state(), []);
  t.mock.timers.tick(2999);
  assert.equal(card.isVisible(), true);
  r.notify('会话 B');
  t.mock.timers.tick(10);
  assert.equal(card.isVisible(), true);
  assert.equal(r.state()[0].title, '会话 B');
  r.clickDot();
  r.emit('hub-pet:dot-read-all', r.small().items.map(item => item.id));
  assert.deepEqual(r.state(), []);
  t.mock.timers.tick(2999);
  assert.equal(card.isVisible(), true);
  r.c._evaluate();
  t.mock.timers.tick(1);
  assert.equal(card.isDestroyed(), true);
});

test('桌宠隐藏或关闭时结束浮窗，正在加载的旧窗不会自己弹出来', async t => {
  const r = rig(t);
  r.notify('会话 A');
  const card = await r.show();
  r.pet.hide();
  assert.equal(card.isDestroyed(), true);
  r.expand();
  assert.equal(r.card(), card, '隐藏时拒绝建新窗');
  r.pet.showInactive();
  r.setAllowShow(false);
  r.expand();
  assert.equal(r.card(), card, '禁用显示时拒绝建新窗');
  r.setAllowShow(true);

  let finishLoad;
  r.setLoad(() => new Promise(resolve => { finishLoad = resolve; }));
  r.expand();
  const pending = r.card();
  assert.notEqual(pending, card);
  r.c.setSettings({ enabled: false });
  finishLoad();
  await drainLoad();
  assert.equal(pending.isDestroyed(), true);
  assert.equal(pending.isVisible(), false);
});

test('IPC 只接受所属窗口，结束后旧浮窗不能操作新浮窗', async t => {
  const r = rig(t);
  r.notify('会话 A');
  r.clickDot();
  r.emit('hub-pet:inbox-expand', null, { webContents: {} });
  assert.equal(r.windows.length, 1);
  const old = await r.show();
  const id = r.state()[0].id;
  assert.equal(r.act({ type: 'all', ids: [id] }, r.pet), null);
  r.emit('hub-pet-inbox:close', null, r.pet);
  assert.equal(old.isVisible(), true);
  r.emit('hub-pet:inbox-collapse', null, old);
  assert.equal(old.isVisible(), true);
  r.emit('hub-pet-inbox:close', null, old);
  const current = await r.show();
  assert.equal(r.act({ type: 'read', id }, old), null);
  r.emit('hub-pet-inbox:close', null, old);
  assert.equal(current.isVisible(), true);
  assert.equal(r.state()[0].id, id);
});

test('加载失败回报并允许重试，已读状态可在重开的浮窗继续处理', async t => {
  const r = rig(t);
  r.notify('会话 A');
  r.setLoad(() => Promise.reject(new Error('fixture load failure')));
  const failed = await r.show();
  assert.equal(failed.isDestroyed(), true);
  assert.equal(r.status(), 'error');
  r.setLoad(() => Promise.resolve());
  const current = await r.show();
  assert.notEqual(current, failed);
  assert.equal(r.status(), 'open');
  assert.equal(r.state()[0].title, '会话 A');
});
