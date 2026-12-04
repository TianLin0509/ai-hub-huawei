'use strict';
// 悬停快捷钮加「记待办」、改图标、钮旁小标签（2026-12-05）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createHubPetController } = require('../main/hub-pet-controller');

const NOON = new Date(2026, 11, 5, 12).getTime();

function rig(t, { todos = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-quick-'));
  const sent = [];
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
  const bus = new EventEmitter();
  bus.reminders = () => [];
  bus.acknowledgeReminders = ids => ids;
  bus.hasTodos = () => todos;
  const c = createHubPetController({ BrowserWindow: FakeWindow, ipcMain, noticeBus: bus, dataDir: root,
    assetsDir: path.join(__dirname, '../renderer/assets/hub-pet'), htmlPath: 'fixture.html', preloadPath: 'fixture-preload.js',
    screen: { getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    powerMonitor: { getSystemIdleTime: () => 0 }, now: () => NOON, watchFullscreen: false, logger: { warn() {}, info() {} },
    sendToRenderer: () => {}, focusPrimaryWindow: () => {} });
  t.after(() => { c.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const state = () => sent.filter(x => x.channel === 'hub-pet:state').map(x => x.payload).pop();
  const quick = type => ipcMain.emit('hub-pet:quick', { sender: c.getWindow().webContents }, type);
  return { c, state, quick, setTodos: v => { todos = v; } };
}

test('待办可用时状态里带 quickTodo，点「记待办」走右键菜单「添加待办…」同一条路径：打开待办卡片并聚焦输入框', t => {
  const r = rig(t, { todos: true });
  r.c.setSettings({ enabled: true });
  assert.equal(r.state().quickTodo, true);
  const calls = [];
  r.c._todoCard.open = opts => { calls.push(opts); return true; };
  r.quick('todo');
  assert.deepEqual(calls, [{ focus: 'add' }]);
});

test('待办不可用时 quickTodo 为假（渲染端不露这颗钮）；就算收到 todo 也不开助理、不报错', t => {
  const r = rig(t, { todos: false });
  r.c.setSettings({ enabled: true });
  assert.equal(r.state().quickTodo, false);
  assert.doesNotThrow(() => r.quick('todo'));
  assert.equal(r.c._todoCard.visible(), false);
});

const html = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '../renderer/hub-pet/pet.js'), 'utf8');

test('四颗钮都是内联 SVG 图标、没有系统 title、没有内联 style（窗口 CSP 不允许）', () => {
  const block = html.slice(html.indexOf('<div id="quick"'), html.indexOf('<span id="quick-tip"'));
  const buttons = block.match(/<button[^>]*data-q="(\w+)"/g).map(b => /data-q="(\w+)"/.exec(b)[1]);
  assert.deepEqual(buttons, ['ask', 'inbox', 'pet', 'todo']);
  assert.equal((block.match(/<svg /g) || []).length, 4);
  assert.doesNotMatch(block, /\btitle=/);
  assert.doesNotMatch(block, /\bstyle=/);
  assert.match(html, /<span id="quick-tip" class="quick-tip" hidden><\/span>/);
  assert.match(js, /\[data-q="todo"\]'\)\.hidden = state\.quickTodo !== true/);
});

test('钮旁小标签的字：问助理 / 看消息（N 条） / 摸摸它 / 记待办', () => {
  const begin = js.indexOf('  function quickTipText(');
  const end = js.indexOf('\n  function ', begin + 10);
  const textFor = (q, state) => vm.runInNewContext(js.slice(begin, end) + '\nquickTipText(q);', { q, state });
  assert.equal(textFor('ask', { quickAsk: true }), '问助理');
  assert.equal(textFor('ask', { quickAsk: false }), '打开助理');
  assert.equal(textFor('inbox', { dots: 3 }), '看消息（3 条）');
  assert.equal(textFor('inbox', { dots: 0 }), '暂时没有消息');
  assert.equal(textFor('pet', {}), '摸摸它');
  assert.equal(textFor('todo', {}), '记待办');
});

test('复审 P2-1：鼠标停在钮上不动时状态变了，标签和钮跟着刷新；所指的钮被隐藏就收起标签', () => {
  assert.match(js, /else if \(!quickEl\.hidden\) \{ fillQuick\(\); layoutOverlays\(\); if \(tipFor\) quickTip\(tipFor, true\); \}/);
  assert.match(js, /if \(!btn \|\| btn\.hidden \|\| quickEl\.hidden/);
  assert.match(js, /if \(!force && tipFor === btn/);
});
