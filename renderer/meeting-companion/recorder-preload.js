'use strict';
// 全天伴侣录音页的 preload：只开放收命令（mcomp:cmd）和交录音块 / 状态（mcomp:event）两条。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mcomp', {
  onCommand: fn => ipcRenderer.on('mcomp:cmd', (_e, payload) => fn(payload)),
  send: payload => ipcRenderer.send('mcomp:event', payload),
});
