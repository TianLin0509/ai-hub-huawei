'use strict';
// 右下角通知卡点击：指向某一页的通知（考勤提醒 sessionId='page:attendance'）打开那一页；会话、助理照旧（2026-12-08 考勤打磨 r1）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createDesktopNotificationController } = require('../main/desktop-notification-controller');

function rig() {
  const windows = [], sent = [];
  class Window extends EventEmitter {
    constructor() { super(); windows.push(this); this.webContents = new EventEmitter(); this.webContents.send = () => {}; }
    setAlwaysOnTop() {} setBounds() {} isDestroyed() { return false; }
    loadFile() { queueMicrotask(() => this.webContents.emit('did-finish-load')); }
    hide() {} destroy() {} showInactive() {}
  }
  const ipcMain = new EventEmitter();
  const controller = createDesktopNotificationController({ BrowserWindow: Window, ipcMain, waitForPaint: async () => {}, setTimeoutFn: () => 1, clearTimeoutFn: () => {}, now: () => 1000,
    sendToRenderer: (ch, p) => sent.push([ch, p]), focusPrimaryWindow: () => {} });
  return { controller, windows, ipcMain, sent };
}

test('考勤提醒的通知卡点开去考勤页，不进助理页', async () => {
  const r = rig();
  await r.controller.show({ sessionId: 'page:attendance', title: '今天已满 8 小时，可以下班了', body: 'x', kind: 'assistant', noticeKind: 'attendance' });
  r.ipcMain.emit('desktop-notification:open', { sender: r.windows[0].webContents }, { sessionId: 'page:attendance' });
  assert.deepEqual(r.sent.filter(([ch]) => ch !== 'desktop-notification:state'), [['hub-pet:open-page', { page: 'attendance' }]]);
  r.controller.dispose();
});

test('助理提醒照旧走 open-session', async () => {
  const r = rig();
  await r.controller.show({ sessionId: 'company-assistant', title: '简报', body: 'x', kind: 'assistant', noticeKind: 'brief' });
  r.ipcMain.emit('desktop-notification:open', { sender: r.windows[0].webContents }, { sessionId: 'company-assistant' });
  const chans = r.sent.map(([ch, p]) => ch + ':' + p.sessionId);
  assert.ok(chans.includes('desktop-notification:open-session:company-assistant'));
  assert.ok(!r.sent.some(([ch]) => ch === 'hub-pet:open-page'));
  r.controller.dispose();
});
