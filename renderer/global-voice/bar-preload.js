'use strict';
// 全局语音浮条的 preload：只开放录音识别用的 voice:* 与浮条自己的 gv:* 几条 IPC。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gv', {
  config: () => ipcRenderer.invoke('voice:config', ''),
  start: (id, sampleRate) => ipcRenderer.invoke('voice:start', { id, project: '', sampleRate }),
  audio: (id, data) => ipcRenderer.invoke('voice:audio', { id, data }),
  stop: id => ipcRenderer.invoke('voice:stop', id),
  cancel: id => ipcRenderer.invoke('voice:cancel', id),
  onVoiceEvent: fn => ipcRenderer.on('voice:event', (_e, payload) => fn(payload)),
  onCommand: fn => ipcRenderer.on('gv:cmd', (_e, payload) => fn(payload)),
  report: payload => ipcRenderer.send('gv:report', payload),
  action: payload => ipcRenderer.send('gv:action', payload),
});
