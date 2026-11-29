'use strict';
// 实时字幕悬浮窗的 preload：只开放字幕自己用的几条 IPC。
const { contextBridge, ipcRenderer } = require('electron');

function on(channel, fn) {
  if (typeof fn !== 'function') return;
  ipcRenderer.on(channel, (_event, payload) => fn(payload));
}

contextBridge.exposeInMainWorld('meetingCaption', {
  onLine: fn => on('meeting-caption:line', fn),
  onStatus: fn => on('meeting-caption:status', fn),
  onPrefs: fn => on('meeting-caption-overlay:prefs', fn),
  setSize: size => ipcRenderer.send('meeting-caption-overlay:size', size === 'large' ? 'large' : 'normal'),
});
