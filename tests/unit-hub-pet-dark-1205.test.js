'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createThemeController } = require('../renderer/theme-controller');
const { readInitialTheme } = require('../core/theme-config');
const { registerSessionIpc } = require('../main/ipc/session-handlers');
const { createHubPetController } = require('../main/hub-pet-controller');

const NOON = new Date(2026, 11, 5, 12).getTime();
const THEME_CHANNEL = 'hub-pet:theme';
const AREA = { x: 0, y: 0, width: 1600, height: 1000 };

function rendererTheme(onThemeApplied) {
  const attrs = new Map();
  const storage = new Map();
  const localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) };
  const root = {
    getAttribute: name => attrs.get(name),
    setAttribute: (name, value) => attrs.set(name, value),
  };
  root.setAttribute('data-theme', readInitialTheme(localStorage));
  const document = { documentElement: root, getElementById: () => null };
  const theme = createThemeController({ document, localStorage, terminalCache: new Map(), openConfigModal() {}, onThemeApplied });
  return { theme };
}

function createRig(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-pet-dark-'));
  const windows = new Map();
  class FakeWindow extends EventEmitter {
    constructor({ width, height }) {
      super();
      this.bounds = { x: 0, y: 0, width, height };
      this.visible = false;
      this.destroyed = false;
      this.webContents = new EventEmitter();
      this.sent = [];
      this.webContents.send = (channel, payload) => this.sent.push({ channel, payload });
    }
    loadFile(file) { windows.set(path.basename(file), this); return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    getBounds() { return { ...this.bounds }; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    isAlwaysOnTop() { return true; }
    show() { this.visible = true; }
    showInactive() { this.show(); }
    focus() {}
    hide() { this.visible = false; this.emit('hide'); }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const ipcMain = new EventEmitter();
  ipcMain.handle = () => {};
  const mainWindow = { webContents: {} };
  const sendTheme = id => ipcMain.emit('hub:ui-theme', { sender: mainWindow.webContents }, id);
  const display = { workArea: AREA };
  const bus = new EventEmitter();
  bus.hasTodos = () => true;
  bus.todos = () => ({ today: [], later: [], done: [] });
  bus.reminders = () => [];
  const controller = createHubPetController({
    BrowserWindow: FakeWindow, ipcMain, noticeBus: bus, dataDir, getMainWindow: () => mainWindow,
    htmlPath: path.join(__dirname, '../renderer/hub-pet/pet.html'),
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'),
    screen: { getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: 100, y: 100 }) },
    powerMonitor: { getSystemIdleTime: () => 0 },
    now: () => NOON, watchFullscreen: false,
  });
  let disposed = false;
  const dispose = () => { if (!disposed) { disposed = true; controller.dispose(); } };
  t.after(() => { dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  const send = (file, channel, payload) => ipcMain.emit(channel, { sender: windows.get(file).webContents }, payload);
  const load = file => windows.get(file).webContents.emit('did-finish-load');
  function showPet() {
    controller.setSettings({ enabled: true, mode: 'quiet' });
    load('pet.html');
  }
  function showMenu() {
    send('pet.html', 'hub-pet:menu');
    load('pet-menu.html');
  }
  function showTodo() {
    send('pet-menu.html', 'hub-pet-menu:act', { type: 'todo' });
    send('pet-todo.html', 'hub-pet-todo:ready');
  }
  async function showInbox() {
    controller.notify({ sessionId: 's1', title: '测试会话', body: '测试消息', completedAt: NOON - 1500 });
    send('pet.html', 'hub-pet:press', { target: 'dot' });
    send('pet.html', 'hub-pet:release');
    send('pet.html', 'hub-pet:inbox-expand');
    const inbox = windows.get('pet-inbox.html');
    assert.ok(inbox);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(inbox.isVisible(), true);
  }

  return { ipcMain, windows, showPet, showMenu, showTodo, showInbox, send, sendTheme, dispose };
}

test('Hub 主题经已有 IPC 立即同步桌宠四个窗口，浅色状态省略 dark', async t => {
  const r = createRig(t);
  const sessionThemes = [];
  registerSessionIpc(r.ipcMain, {
    sessionManager: { setPresentationTheme: theme => sessionThemes.push(theme) },
    sendToRenderer() {},
  });
  const { theme } = rendererTheme(r.sendTheme);
  assert.equal(theme.getTheme(), 'codex');
  r.showPet();
  r.showMenu();
  r.showTodo();
  await r.showInbox();

  const themeMessages = win => win.sent.filter(x => x.channel === THEME_CHANNEL).map(x => x.payload);
  const check = expected => {
    for (const [file, win] of r.windows) assert.deepEqual(themeMessages(win), expected, file);
  };
  assert.equal(r.windows.size, 4);
  check([]);

  theme.setTheme('frost');
  check([{ dark: true }]);
  theme.setTheme('dark');
  r.sendTheme('unknown');
  r.ipcMain.emit('hub:ui-theme', { sender: {} }, 'codex');
  check([{ dark: true }]);

  const inbox = r.windows.get('pet-inbox.html');
  const messagesBefore = inbox.sent.filter(x => x.channel === 'hub-pet-inbox:state').length;
  for (const id of ['codex', 'claude', 'hub', 'slate']) {
    theme.setTheme(id);
    check([{ dark: true }, {}]);
  }
  theme.setTheme('dark');
  check([{ dark: true }, {}, { dark: true }]);
  assert.equal(inbox.sent.filter(x => x.channel === 'hub-pet-inbox:state').length, messagesBefore);
  assert.deepEqual(sessionThemes, ['codex', 'frost', 'dark', 'unknown', 'codex', 'codex', 'claude', 'hub', 'slate', 'dark']);
});

test('先选择深色，再打开或重开桌宠小窗，显示前收到当前主题', async t => {
  const r = createRig(t);
  r.sendTheme('dark');
  assert.equal(r.windows.size, 0);
  r.showPet();
  r.showMenu();
  r.showTodo();
  await r.showInbox();
  for (const [file, win] of r.windows) {
    assert.deepEqual(win.sent.find(x => x.channel === THEME_CHANNEL)?.payload, { dark: true }, file);
  }
  r.send('pet-inbox.html', 'hub-pet-inbox:close');
  r.sendTheme('codex');
  await r.showInbox();
  assert.equal(r.windows.get('pet-inbox.html').sent.some(x => x.channel === THEME_CHANNEL), false);
});

test('桌宠销毁时移除它自己的主题监听，保留会话主题同步', t => {
  const r = createRig(t);
  const listener = () => {};
  r.ipcMain.on('hub:ui-theme', listener);
  assert.equal(r.ipcMain.listenerCount('hub:ui-theme'), 2);
  r.dispose();
  assert.deepEqual(r.ipcMain.listeners('hub:ui-theme'), [listener]);
});

test('四个桌宠 preload 在主题状态省略 dark 时恢复浅色', () => {
  for (const file of ['pet', 'pet-menu', 'pet-todo', 'pet-inbox']) {
    const ipcRenderer = new EventEmitter();
    const classes = new Set();
    const context = {
      require: () => ({ ipcRenderer, contextBridge: { exposeInMainWorld() {} } }),
      document: { body: { classList: { toggle: (name, on) => on ? classes.add(name) : classes.delete(name) } } },
    };
    const filename = path.join(__dirname, '../renderer/hub-pet', file + '-preload.js');
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
    assert.equal(classes.has('dark'), false, file);
    ipcRenderer.emit(THEME_CHANNEL, {}, { dark: true });
    assert.equal(classes.has('dark'), true, file);
    ipcRenderer.emit(THEME_CHANNEL, {}, {});
    assert.equal(classes.has('dark'), false, file);
  }
});
