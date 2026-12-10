'use strict';
// 窗口真实可见性（2026-12-03 卡顿治理）：主窗口关了后台节流，最小化/收托盘时页面仍被当成「可见」。
// 主进程按窗口状态推真实可见性，界面把 document.hidden 改成「原生 或 真实隐藏」并补发 visibilitychange。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { installRealVisibility, CHANNEL, BODY_CLASS } = require('../renderer/real-visibility.js');
const { installRealVisibilityPush, realWindowHidden } = require('../core/window-keep-rendering.js');

function fakeDocument({ nativeHidden = false } = {}) {
  class FakeDocument extends EventTarget {
    get hidden() { return this._native; }
    get visibilityState() { return this._native ? 'hidden' : 'visible'; }
  }
  const doc = new FakeDocument();
  doc._native = nativeHidden;
  const classes = new Set();
  doc.body = { classList: { toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); }, contains: c => classes.has(c) } };
  return { doc, FakeDocument };
}

test('收到「窗口看不见」：document.hidden 变 true、补发一次 visibilitychange、body 加暂停动画类；恢复后反过来', () => {
  const { doc, FakeDocument } = fakeDocument();
  const ipc = new EventEmitter();
  const api = installRealVisibility({ doc, ipc, DocumentCtor: FakeDocument });
  const seen = [];
  doc.addEventListener('visibilitychange', () => seen.push(doc.hidden));
  assert.equal(doc.hidden, false);
  ipc.emit(CHANNEL, {}, { hidden: true });
  assert.equal(doc.hidden, true);
  assert.equal(doc.visibilityState, 'hidden');
  assert.equal(doc.body.classList.contains(BODY_CLASS), true);
  ipc.emit(CHANNEL, {}, { hidden: true }); // 重复推送不重复派发
  ipc.emit(CHANNEL, {}, { hidden: false });
  assert.deepEqual(seen, [true, false]);
  assert.equal(doc.body.classList.contains(BODY_CLASS), false);
  assert.equal(api.nativeVisibilityState(), 'visible', '原生口径不受影响（黑屏取证用）');
});

test('原生已经隐藏时再收到窗口隐藏，不重复派发事件', () => {
  const { doc, FakeDocument } = fakeDocument();
  const ipc = new EventEmitter();
  installRealVisibility({ doc, ipc, DocumentCtor: FakeDocument });
  let count = 0;
  doc.addEventListener('visibilitychange', () => count++);
  doc._native = true; doc.dispatchEvent(new Event('visibilitychange')); // 浏览器自己判了隐藏
  ipc.emit(CHANNEL, {}, { hidden: true });
  assert.equal(count, 1);
  assert.equal(doc.hidden, true);
});

function fakeWindow() {
  const win = new EventEmitter();
  win.state = { minimized: false, visible: true, destroyed: false };
  win.isMinimized = () => win.state.minimized;
  win.isVisible = () => win.state.visible;
  win.isDestroyed = () => win.state.destroyed;
  win.sent = [];
  win.webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, send: (ch, p) => win.sent.push([ch, p.hidden]) });
  return win;
}

test('主进程：最小化/还原、收托盘/显示时推真实可见性；失焦不算隐藏；页面重载补推一次', () => {
  const win = fakeWindow();
  installRealVisibilityPush(win);
  win.state.minimized = true; win.emit('minimize');
  win.state.minimized = false; win.emit('restore');
  win.state.visible = false; win.emit('hide');
  win.state.visible = true; win.emit('show');
  win.emit('blur'); // 失焦：不推
  win.webContents.emit('did-finish-load');
  assert.deepEqual(win.sent.map(s => s[1]), [true, false, true, false, false]);
  assert.ok(win.sent.every(s => s[0] === 'hub:real-visibility'));
  assert.equal(realWindowHidden({ isDestroyed: () => false, isMinimized: () => false, isVisible: () => true }), false);
});

test('隐藏运行的隔离测试窗口按「看得见」处理，测试行为不变', () => {
  const win = fakeWindow();
  win.state.visible = false;
  installRealVisibilityPush(win, { alwaysVisible: () => true });
  win.webContents.emit('did-finish-load');
  win.emit('hide');
  assert.deepEqual(win.sent.map(s => s[1]), [false]);
});

test('接线：界面一启动就装上；心跳与出帧停顿仍按原生口径；CSS 暂停动画；周期刷新在隐藏时停、回来补刷', () => {
  const root = path.join(__dirname, '..');
  const r = fs.readFileSync(path.join(root, 'renderer/renderer.js'), 'utf8');
  assert.ok(r.indexOf("real-visibility.js').installRealVisibility") < r.indexOf("account-risk-state')"));
  // 心跳仍按原生可见性报（2026-12-10 起顺带当前页面，见 core/crash-restore-plan.js）
  assert.match(r, /ipcRenderer\.send\('hub:renderer-heartbeat', \{ visibility: pageState\(\),/);
  assert.match(r, /if \(!document\.hidden\) scheduleSessionListRender\(\)/);
  const css = fs.readFileSync(path.join(root, 'renderer/styles.css'), 'utf8');
  assert.match(css, /body\.hub-window-hidden \*[\s\S]*animation-play-state: paused !important/);
  assert.match(fs.readFileSync(path.join(root, 'renderer/progress-view.js'), 'utf8'), /if \(document\.hidden\) return;\s*if \(activeId\(\) !== shownFor\) renderStrip\(\)/);
  assert.match(fs.readFileSync(path.join(root, 'renderer/subagent-progress-view.js'), 'utf8'), /!document\.hidden && inCardView\(\)/);
  assert.match(fs.readFileSync(path.join(root, 'main.js'), 'utf8'), /alwaysVisible: \(\) => process\.env\.AI_HUB_REAL_VISIBILITY_E2E !== '1' && \(!!mainWindow\.__hubBackgroundE2E \|\| keepIsolatedE2EWindowHidden\(\)\)/);
  const keep = fs.readFileSync(path.join(root, 'core/window-keep-rendering.js'), 'utf8');
  assert.match(keep, /if \(enabled\) setThrottling\(false\)/, '后台节流保持关闭，黑屏修复不回退');
});
