'use strict';

const { contextBridge, ipcRenderer } = require('electron');

ipcRenderer.on('hub-pet:theme', (_event, state) => {
  document.body?.classList.toggle('dark', state?.dark === true);
});

contextBridge.exposeInMainWorld('hubPetInbox', {
  close: () => ipcRenderer.send('hub-pet-inbox:close'),
  open: id => ipcRenderer.invoke('hub-pet-inbox:act', { type: 'open', id }),
  read: id => ipcRenderer.invoke('hub-pet-inbox:act', { type: 'read', id }),
  readAll: ids => ipcRenderer.invoke('hub-pet-inbox:act', { type: 'all', ids }),
  onState: fn => { if (typeof fn === 'function') ipcRenderer.on('hub-pet-inbox:state', (_event, items) => fn(items)); },
});
