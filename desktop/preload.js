'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// 只暴露固定动作，不把文件、凭据或任意 IPC 能力交给页面。
contextBridge.exposeInMainWorld('quotaApp', {
  refresh: () => ipcRenderer.invoke('quota:refresh'),
  openUsage: () => ipcRenderer.invoke('quota:open-usage'),
});

contextBridge.exposeInMainWorld('historyApp', {
  info: () => ipcRenderer.invoke('history:info'),
  chooseHome: () => ipcRenderer.invoke('history:choose-home'),
  chooseDatabase: () => ipcRenderer.invoke('history:choose-database'),
  scan: () => ipcRenderer.invoke('history:scan'),
  speed: (options) => ipcRenderer.invoke('history:speed', options),
  read: (key) => ipcRenderer.invoke('history:read', key),
  preview: (keys, unarchive) => ipcRenderer.invoke('history:preview', keys, unarchive),
  apply: (token) => ipcRenderer.invoke('history:apply', token),
  backups: () => ipcRenderer.invoke('history:backups'),
  backupAll: () => ipcRenderer.invoke('history:backup-all'),
  openBackup: (id) => ipcRenderer.invoke('history:open-backup', id),
  openBackups: () => ipcRenderer.invoke('history:open-backups'),
  restore: (id) => ipcRenderer.invoke('history:restore', id),
  watch: (enabled) => ipcRenderer.invoke('history:watch', enabled),
  export: (keys) => ipcRenderer.invoke('history:export', keys),
  onNotice: (callback) => {
    const listener = (_event, notice) => callback(notice);
    ipcRenderer.on('history:notice', listener);
    return () => ipcRenderer.removeListener('history:notice', listener);
  },
  onBackupProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('history:backup-progress', listener);
    return () => ipcRenderer.removeListener('history:backup-progress', listener);
  },
});
