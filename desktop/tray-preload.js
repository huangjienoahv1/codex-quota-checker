'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// 与主窗口分开，速览页不能访问账号历史、用卡和程序联动。
contextBridge.exposeInMainWorld('quickQuota', {
  onSnapshot: (callback) => { ipcRenderer.on('tray-panel:snapshot', (_event, data) => callback(data)); },
  refresh: () => ipcRenderer.invoke('tray-panel:action', 'refresh'),
  overview: () => ipcRenderer.invoke('tray-panel:action', 'overview'),
  dismiss: () => ipcRenderer.invoke('tray-panel:action', 'dismiss'),
});
