'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  openFolder: (which) => ipcRenderer.invoke('msp:open-folder', which),
  pickBackup: () => ipcRenderer.invoke('msp:pick-backup'),
  saveBackupAs: () => ipcRenderer.invoke('msp:save-backup-as')
});
