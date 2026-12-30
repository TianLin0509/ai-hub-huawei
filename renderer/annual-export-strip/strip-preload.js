'use strict';
// 导出小条的 preload：只收进度、只发送按钮名，由主进程按任务状态校验。
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('exportStrip', {
  onView: fn => ipcRenderer.on('annual-export-strip:view', (_e, v) => fn(v)),
  act: name => ipcRenderer.send('annual-export-strip:act', String(name)),
});
