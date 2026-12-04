'use strict';
// 只给隔离 E2E（tests/e2e-meeting-quit-guard-cdp.js）用的入口：加一条测试 IPC 直接调 app.quit()，
// 等同托盘「退出」走真关窗口（beforeunload → will-prevent-unload → hub:quit-blocked）。生产入口不加这条 IPC。
const { app, ipcMain } = require('electron');
ipcMain.on('test:meeting-quit:quit', () => app.quit());
require('../../main-bootstrap');
