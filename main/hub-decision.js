'use strict';
// 启动、多选退出、权限等由主进程发起。用独立、无网页权限的本地窗口，
// 不让主页面替用户确认授权，也不接收来自其他窗口的答复。
const path = require('node:path');
const { translateOptions } = require('./i18n-main');
let pending = Promise.resolve(), visible = null;
function focusHubDecision() {
  if (!visible || visible.isDestroyed()) return;
  if (visible.isMinimized()) visible.restore();
  visible.show();
  visible.focus();
}
function askHubDecision(options, parent = null) {
  focusHubDecision();
  const next = () => present(translateOptions(options), parent);
  const job = pending.then(next, next);
  pending = job;
  return job;
}
function present(options, parent) {
  const { BrowserWindow, screen } = require('electron');
  const cancelled = { response: options.cancelId, checkboxChecked: false };
  if (parent?.isDestroyed()) return Promise.resolve(cancelled);
  // 托盘或最小化时不能把确认绑给不可见的父窗。保留任务栏入口和发起窗口的生命周期。
  const modal = parent && parent.isVisible() && !parent.isMinimized();
  const bounds = modal ? screen.getDisplayMatching(parent.getBounds()) : screen.getPrimaryDisplay();
  const maxHeight = Math.max(200, bounds.workAreaSize.height - 48);
  const width = Math.min(options.buttons.length > 2 ? 570 : 484, bounds.workAreaSize.width - 32);
  let theme;
  try {
    const dirs = require('../core/data-dir');
    theme = require('../core/theme-store').readTheme((dirs.getClientDataDir || dirs.getHubDataDir)());
  }
  catch { theme = ''; }
  const win = new BrowserWindow({
    show: false, frame: false, resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
    title: options.title, width, height: Math.min(350, maxHeight), autoHideMenuBar: true,
    ...(modal ? { parent, modal: true, skipTaskbar: true } : {}),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
      partition: 'hub-decision', preload: path.join(__dirname, 'hub-decision-preload.js') },
  });
  return new Promise((resolve, reject) => {
    const wc = win.webContents;
    let done = false, shown = false;
    const timer = setTimeout(() => fail(new Error('确认窗口加载超时')), 15000);
    const finish = (result, error) => {
      if (done) return;
      done = true;
      if (visible === win) visible = null;
      parent?.removeListener("closed", cancel);
      clearTimeout(timer);
      if (!win.isDestroyed()) win.destroy();
      if (error) reject(error);
      else resolve(result);
    };
    const fail = error => finish(cancelled, error);
    const cancel = () => finish(cancelled);
    parent?.once('closed', cancel);
    win.once('closed', cancel);
    wc.once('render-process-gone', () => fail(new Error('确认窗口已关闭，操作已取消')));
    wc.on('will-navigate', e => e.preventDefault());
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.ipc.on('hub-decision:ready', (event, height) => {
      if (done || shown || event.senderFrame !== wc.mainFrame || !Number.isFinite(height)) return;
      shown = true;
      clearTimeout(timer);
      try {
        win.setContentSize(width, Math.min(maxHeight, Math.max(162, Math.ceil(height))));
        win.center();
        visible = win;
        win.show();
      } catch (error) { fail(error); }
    });
    wc.ipc.on('hub-decision:answer', (event, response, checked) => {
      if (done || !shown || event.senderFrame !== wc.mainFrame) return;
      if (!Number.isInteger(response) || response < 0 || response >= options.buttons.length) return finish(cancelled);
      finish({ response, checkboxChecked: !!options.checkboxLabel && checked === true });
    });
    Promise.resolve().then(() => win.loadFile(path.join(__dirname, '../renderer/hub-decision.html'))).then(() => {
      if (!done) wc.send('hub-decision:render', options, theme);
    }).catch(fail);
  });
}
module.exports = { askHubDecision, focusHubDecision };
