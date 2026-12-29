'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('filekong', {
  call: (method, ...args) => ipcRenderer.invoke('api', method, args),
  on: (channel, fn) => {
    if (['queue', 'finish', 'conflict', 'login', 'question-close', 'open-settings'].includes(channel)) ipcRenderer.on(channel, (_e, data) => fn(data));
  },
  pathOf: (file) => webUtils.getPathForFile(file),
});
