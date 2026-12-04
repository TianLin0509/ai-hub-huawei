'use strict';
// 桌宠「总在最前」（2026-12-04）：默认置顶并定时 / 事件里抬回最前；抬的时候不激活、不抢焦点；
// 右键菜单 / 待办 / 拖动 / 前台全屏 / 锁屏时让位；右键可关，关后是普通窗口且不再复查；设置本机记住。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { NoticeBus } = require('../core/company-assistant/notice-bus');
const { createHubPetController } = require('../main/hub-pet-controller');

class FakeWindow extends EventEmitter {
  constructor(opts) {
    super(); this.opts = opts; this.bounds = { x: 0, y: 0, width: opts.width, height: opts.height }; this.destroyed = false; this.visible = false;
    this.focused = 0; this.shown = 0; this.top = !!opts.alwaysOnTop; this.calls = [];
    this.webContents = new EventEmitter(); this.sent = []; this.webContents.send = (channel, payload) => this.sent.push({ channel, payload });
    FakeWindow.all.push(this);
  }
  isDestroyed() { return this.destroyed; }
  getBounds() { return this.bounds; }
  setBounds(b) { this.bounds = { ...b }; }
  setPosition(x, y) { this.bounds = { ...this.bounds, x, y }; }
  setIgnoreMouseEvents() {} setMenuBarVisibility() {}
  setAlwaysOnTop(on, level) { this.top = !!on; this.calls.push(on ? 'top:' + level : 'top:off'); }
  isAlwaysOnTop() { return this.top; }
  moveTop() { this.calls.push('moveTop'); }
  loadFile() { return Promise.resolve(); }
  show() { this.visible = true; this.shown += 1; } showInactive() { this.visible = true; this.emit('show'); } hide() { this.visible = false; }
  focus() { this.focused += 1; }
  isVisible() { return this.visible; }
  destroy() { this.destroyed = true; this.emit('closed'); }
}
FakeWindow.all = [];
function fakeIpc() {
  const ipc = new EventEmitter(), invokes = new Map();
  ipc.handle = (ch, fn) => { invokes.set(ch, fn); };
  ipc.removeHandler = ch => { invokes.delete(ch); };
  return ipc;
}

function setup(t, saved = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-top-'));
  fs.writeFileSync(path.join(dataDir, 'hub-pet.json'), JSON.stringify({ enabled: true, introduced: true, clickHinted: true, ...saved }));
  FakeWindow.all = [];
  const ipcMain = fakeIpc(), screenEv = new EventEmitter(), power = new EventEmitter();
  const display = { workArea: { x: 0, y: 0, width: 1600, height: 1000 } };
  const screen = Object.assign(screenEv, { getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) });
  const powerMonitor = Object.assign(power, { getSystemIdleTime: () => 0 });
  const c = createHubPetController({ BrowserWindow: FakeWindow, ipcMain, noticeBus: new NoticeBus(), dataDir,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: path.join(__dirname, '../renderer/hub-pet/pet.html'), preloadPath: 'fixture-preload.js',
    screen, powerMonitor, now: () => Date.now(), watchFullscreen: false, logger: { warn() {} }, sendToRenderer() {} });
  c.start();
  const win = c.getWindow();
  win.showInactive();
  t.after(() => { c.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { c, win, ipcMain, screen, powerMonitor, dataDir };
}

test('default: the pet is topmost, re-raised without focusing, and a recheck timer runs', t => {
  const { c, win } = setup(t);
  assert.equal(c.getSettings().alwaysTop, true);
  assert.equal(win.top, true);
  assert.ok(win.calls.includes('top:screen-saver'));
  assert.equal(c._top.watching(), true);
  win.calls = [];
  c._top.apply(true);
  assert.deepEqual(win.calls, ['top:screen-saver', 'moveTop']);
  assert.equal(win.focused, 0, 'never focuses');
  assert.equal(win.shown, 0, 'never uses show() (which would activate)');
});

test('yields while the menu is open, while dragging-like busy states and when the foreground app is fullscreen', t => {
  const { c, win, ipcMain } = setup(t);
  ipcMain.emit('hub-pet:menu', { sender: win.webContents });
  const menu = FakeWindow.all.find(w => w.opts.title === 'AI Hub 桌宠菜单');
  ipcMain.emit('hub-pet-menu:ready', { sender: menu.webContents });
  menu.visible = true;
  win.calls = [];
  c._top.apply(true);
  assert.deepEqual(win.calls, [], 'menu stays above the pet');
  menu.visible = false;
  c._top.setScreenFull(true);
  win.calls = [];
  c._top.apply(true);
  assert.deepEqual(win.calls, [], 'fullscreen video / slideshow is not covered by a forced raise');
  c._top.setScreenFull(false);
  c._top.apply(true);
  assert.ok(win.calls.includes('moveTop'));
});

test('the right-click toggle turns topmost off (normal window, no rechecks), remembers it, and turns it back on', t => {
  const { c, win, ipcMain, dataDir } = setup(t);
  ipcMain.emit('hub-pet:menu', { sender: win.webContents });
  const menu = FakeWindow.all.find(w => w.opts.title === 'AI Hub 桌宠菜单');
  ipcMain.emit('hub-pet-menu:ready', { sender: menu.webContents });
  const state = () => menu.sent.filter(m => m.channel === 'hub-pet-menu:state').at(-1).payload;
  assert.equal(state().alwaysTop, true);
  menu.visible = true;
  ipcMain.emit('hub-pet-menu:act', { sender: menu.webContents }, { type: 'alwaysTop', value: false });
  assert.equal(win.top, false);
  assert.equal(c._top.watching(), false);
  assert.equal(state().alwaysTop, false);
  win.calls = [];
  c._top.apply(true);
  assert.deepEqual(win.calls, [], 'stays a normal window');
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'hub-pet.json'), 'utf8'));
  assert.equal(saved.alwaysTop, false, 'remembered on this machine');
  menu.calls = [];
  ipcMain.emit('hub-pet-menu:act', { sender: menu.webContents }, { type: 'alwaysTop', value: true });
  assert.equal(c.getWindow().top, true);
  assert.equal(c._top.watching(), true);
  assert.ok(menu.calls.includes('moveTop'), 'menu is lifted back above the pet after turning it on');
});

test('display changes and unlock / resume re-raise once (debounced), and stop clears the pending timer', t => {
  const { c, win, screen, powerMonitor } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  win.calls = [];
  screen.emit('display-removed'); screen.emit('display-added'); screen.emit('display-metrics-changed');
  t.mock.timers.tick(1600);
  assert.equal(win.calls.filter(x => x === 'moveTop').length, 1, 'three display events → one raise');
  win.calls = [];
  powerMonitor.emit('resume');
  t.mock.timers.tick(1600);
  assert.ok(win.calls.includes('moveTop'), 'resume');
  powerMonitor.emit('unlock-screen');
  assert.equal(c._top.pending().reTop, true);
  c.stop();
  assert.equal(c._top.pending().reTop, false, 'stop clears the pending re-raise');
});

test('a stripped topmost flag is restored with backoff (1s → 2s → 4s … ≤30s), never while yielding, and the backoff resets once it sticks', t => {
  const { c, win } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const strip = () => { win.top = false; win.emit('always-on-top-changed', {}, false); };
  strip();
  t.mock.timers.tick(999); assert.equal(win.top, false);
  t.mock.timers.tick(1); assert.equal(win.top, true, 'restored after 1s');
  strip(); t.mock.timers.tick(1999); assert.equal(win.top, false); t.mock.timers.tick(1); assert.equal(win.top, true, 'then 2s');
  strip(); strip(); strip();
  assert.equal(c._top.pending().delay, 8000, 'repeated strips while one restore is pending do not stack timers');
  t.mock.timers.tick(4000); assert.equal(win.top, true, 'then 4s');
  for (let i = 0; i < 6; i++) { strip(); t.mock.timers.tick(30000); }
  assert.equal(c._top.pending().delay, 30000, 'capped at 30s');
  c._top.tick();
  assert.equal(c._top.pending().delay, 1000, 'resets once the flag sticks');
  // 让位期间（前台全屏）被摘：不补回。
  c._top.setScreenFull(true);
  strip(); t.mock.timers.tick(1000);
  assert.equal(win.top, false, 'yielding: leave it alone');
  c._top.setScreenFull(false);
  c._top.tick();
  assert.equal(win.top, true, 'next recheck after yielding restores it');
  strip();
  assert.equal(c._top.pending().restore, true);
  c.stop();
  assert.equal(c._top.pending().restore, false, 'stop clears the restore timer');
});

test('hidden pet: rechecks do not touch the window; showing it sets topmost and raises once', t => {
  const { c, win } = setup(t);
  win.hide();
  win.calls = [];
  c._top.tick();
  assert.deepEqual(win.calls, []);
  win.showInactive();
  assert.deepEqual(win.calls, ['top:screen-saver', 'moveTop']);
  assert.equal(win.focused, 0);
});

test('settings: alwaysTop defaults on for old files, keeps booleans, ignores non-booleans', () => {
  const { normalize, defaults } = require('../core/hub-pet/settings');
  assert.equal(defaults().alwaysTop, true);
  assert.equal(normalize({ enabled: true }, defaults()).alwaysTop, true, 'old file without the field');
  assert.equal(normalize({ alwaysTop: false }, defaults()).alwaysTop, false);
  for (const bad of ['false', 0, 1, null, 'yes', {}]) assert.equal(normalize({ alwaysTop: bad }, defaults()).alwaysTop, true, JSON.stringify(bad));
  assert.equal(normalize({ alwaysTop: 'true' }, { ...defaults(), alwaysTop: false }).alwaysTop, false, 'non-boolean keeps the previous value');
});
