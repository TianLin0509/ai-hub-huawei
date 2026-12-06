'use strict';
// 界面进程报错去掉 Electron 的「Error invoking remote method '…': Error:」前缀（renderer/ipc-error-text.js）；其余脚本之前装好。
try { require('./ipc-error-text.js').installIpcErrorCleaner(require('electron').ipcRenderer); } catch (error) { console.warn('[ipc-error] 初始化失败：', error && error.message); }
