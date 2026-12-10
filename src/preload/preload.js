'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('closedChord', {
  getSnapshot: () => ipcRenderer.invoke('cc:get-snapshot'),
  finishAndSleep: () => ipcRenderer.invoke('cc:finish-and-sleep'),
  stopListening: () => ipcRenderer.invoke('cc:stop-listening'),
  updateSettings: (partial) => ipcRenderer.invoke('cc:update-settings', partial),
  onStateChange: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, snapshot) => callback(snapshot);
    ipcRenderer.on('cc:state-changed', listener);
    return () => ipcRenderer.removeListener('cc:state-changed', listener);
  },
  onNotice: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, notice) => callback(notice);
    ipcRenderer.on('cc:notice', listener);
    return () => ipcRenderer.removeListener('cc:notice', listener);
  }
});

