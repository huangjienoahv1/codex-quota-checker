'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// 只暴露固定动作，不把文件、凭据或任意 IPC 能力交给页面。
contextBridge.exposeInMainWorld('quotaApp', {
  refresh: () => ipcRenderer.invoke('quota:refresh'),
  resetCredit: (identityKey, creditId, mode) => ipcRenderer.invoke('quota:reset-credit', identityKey, creditId, mode),
  estimatePro: (identityKey, options) => ipcRenderer.invoke('quota:estimate-pro', identityKey, options),
  proHistory: (enabled) => ipcRenderer.invoke('quota:pro-history', enabled),
  accounts: () => ipcRenderer.invoke('quota:accounts'),
  chromeProfiles: () => ipcRenderer.invoke('quota:chrome-profiles'),
  queryChrome: (id, batch, identify) => ipcRenderer.invoke('quota:chrome-query', id, batch, identify),
  cancelChrome: () => ipcRenderer.invoke('quota:chrome-cancel'),
  accountHistory: (key, before = null) => ipcRenderer.invoke('quota:account-history', key, before),
  renameAccount: (key, alias) => ipcRenderer.invoke('quota:account-rename', key, alias),
  openUsage: () => ipcRenderer.invoke('quota:open-usage'),
  serviceStatus: () => ipcRenderer.invoke('quota:service-status'),
  openStatus: () => ipcRenderer.invoke('quota:open-status'),
  settings: () => ipcRenderer.invoke('quota:settings'),
  configureAction: (id, remove) => ipcRenderer.invoke('quota:action', id, remove),
  onActionsChanged: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('quota:actions-changed', listener);
    return () => ipcRenderer.removeListener('quota:actions-changed', listener);
  },
  onShowQuota: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('quota:show-overview', listener);
    return () => ipcRenderer.removeListener('quota:show-overview', listener);
  },
  saveSettings: (settings) => ipcRenderer.invoke('quota:save-settings', settings),
  onMonitorNotice: (callback) => {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('quota:monitor-notice', listener);
    return () => ipcRenderer.removeListener('quota:monitor-notice', listener);
  },
  onUpdate: (callback) => {
    const listener = (_event, result) => callback(result);
    ipcRenderer.on('quota:update', listener);
    return () => ipcRenderer.removeListener('quota:update', listener);
  },
});

contextBridge.exposeInMainWorld('historyApp', {
  info: () => ipcRenderer.invoke('history:info'),
  chooseHome: () => ipcRenderer.invoke('history:choose-home'),
  chooseDatabase: () => ipcRenderer.invoke('history:choose-database'),
  scan: (options) => ipcRenderer.invoke('history:scan', options),
  inspectProjects: (options) => ipcRenderer.invoke('history:project-inspect', options),
  previewProjects: (ids) => ipcRenderer.invoke('history:project-preview', ids),
  applyProjects: (token) => ipcRenderer.invoke('history:project-apply', token),
  restoreProjects: (id) => ipcRenderer.invoke('history:project-restore', id),
  speed: (options) => ipcRenderer.invoke('history:speed', options),
  usage: (options) => ipcRenderer.invoke('history:usage', options),
  ccusage: (options) => ipcRenderer.invoke('history:ccusage', options),
  search: (query) => ipcRenderer.invoke('history:search', query),
  storage: () => ipcRenderer.invoke('history:storage'),
  previewFullRestore: (id) => ipcRenderer.invoke('history:preview-full-restore', id),
  applyFullRestore: (token) => ipcRenderer.invoke('history:apply-full-restore', token),
  read: (key) => ipcRenderer.invoke('history:read', key),
  preview: (keys, unarchive) => ipcRenderer.invoke('history:preview', keys, unarchive),
  apply: (token) => ipcRenderer.invoke('history:apply', token),
  backups: (options) => ipcRenderer.invoke('history:backups', options),
  previewLogBackup: (options) => ipcRenderer.invoke('history:preview-log-backup', options),
  backupLogs: (token, name) => ipcRenderer.invoke('history:backup-logs', token, name),
  verifyLogBackup: (id) => ipcRenderer.invoke('history:verify-log-backup', id),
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
  onScanProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('history:scan-progress', listener);
    return () => ipcRenderer.removeListener('history:scan-progress', listener);
  },
});
