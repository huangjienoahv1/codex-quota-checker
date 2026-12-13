'use strict';

/** 桌面入口：窗口 → 固定 IPC → 共用查询模块；凭据只留在主进程内存。 */
const { app, BrowserWindow, ipcMain, shell, dialog, Tray, Menu, Notification, net } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const CORE_PATH = app.isPackaged
  ? path.join(process.resourcesPath, 'codex-quota.js')
  : path.join(__dirname, '..', 'local', 'codex-quota.js');
const quotaCore = require(CORE_PATH);
const { createOfficialQuery } = require('./official-quota');
const queryQuota = createOfficialQuery(quotaCore);
const { closeAppServers } = require('./app-server-client');
const { readCcusage } = require('./ccusage-service');
const { HistoryService } = require('./history-service');
const { ProjectMembershipService } = require('./project-membership');
const { createSpeedScanner } = require('./speed-service');
const { MonitorService, ResetRecheck } = require('./monitor-service');
const { AccountStore } = require('./account-store');
const { createStatusReader, STATUS_URL } = require('./status-service');
const readStatus = createStatusReader((url, options) => net.fetch(url, options));
const scanSpeed = createSpeedScanner();
const fs = require('node:fs').promises;
const PAGE_PATH = path.join(__dirname, 'ui', 'index.html');
const PAGE_URL = pathToFileURL(PAGE_PATH).href;
const USAGE_URL = 'https://chatgpt.com/codex/cloud/settings/analytics#usage';
let mainWindow = null;
let pendingQuery = null;
let estimatingPro = false;
let currentQuotaIdentity = null;
let history = null;
let monitor = null;
let monitorLoadError = null;
let accounts = null;
let accountRecordError = null;
let lastQueryFailed = false;
let tray = null;
let refreshTimer = null;
let reminderTimer = null;
let quitting = false;
let generation = 0;
const MINUTE_MS = 60000;
const REMINDER_INTERVAL_MS = 60 * MINUTE_MS;
const NOTIFICATION_TIMEOUT_MS = 10000;
const MAX_EXPORT_CHARS = 20 * 1024 * 1024;
const recheck = new ResetRecheck(quotaCore.readQuotaIdentity, (identity) => refreshQuota({ expectedIdentityKey: identity }), (message) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('quota:monitor-notice', message);
});

/** 固定 IPC 包装：历史错误作为结构化结果返回，不让页面依赖 Electron 异常前缀。 */
function historyHandler(name, action) {
  ipcMain.handle('history:' + name, async (event, ...args) => {
    checkSender(event);
    try { return { ok: true, data: await action(...args) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
}

/** 写操作最后一步使用系统确认；默认取消，并明确要求关闭 Codex 及其 CLI。 */
async function confirmHistoryWrite(action) {
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'warning', title: action, buttons: ['取消', '已退出 Codex，继续'],
    defaultId: 0, cancelId: 0,
    message: '请先退出 Codex 桌面应用及所有使用此数据目录的 CLI / IDE 会话。',
    detail: '继续后会修改所选会话与索引。程序会验证预览快照并保留备份；不能保证跨账号或供应商继续聊天。',
    noLink: true,
  });
  return result.response === 1;
}

/** 所有历史操作均由用户点击触发；启动只创建服务，不读取实际记录或凭据。 */
function registerHistory() {
  history = new HistoryService(path.join(app.getPath('userData'), 'history-backups'), (notice) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('history:notice', notice);
  });
  historyHandler('info', () => ({ home: history.home, backupRoot: history.backupRoot }));
  historyHandler('ccusage', (options) => history.exclusive(() => readCcusage(history.home, options)));
  const projects = new ProjectMembershipService(history);
  historyHandler('project-inspect', (options) => history.exclusive(() => projects.inspect(options)));
  historyHandler('project-preview', (ids) => history.exclusive(() => projects.preview(ids)));
  historyHandler('project-apply', async (token) => {
    if (!(await confirmHistoryWrite('修复所选聊天的项目归属'))) return { canceled: true };
    return history.exclusive(() => projects.apply(token));
  });
  historyHandler('project-restore', async (id) => {
    if (!(await confirmHistoryWrite('撤销项目归属修复'))) return { canceled: true };
    return history.exclusive(() => projects.restore(id));
  });
  historyHandler('choose-home', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { title: '选择 Codex 数据目录（包含 sessions 的 .codex 文件夹）', properties: ['openDirectory'] });
    return result.canceled ? null : history.setHome(result.filePaths[0]);
  });
  historyHandler('scan', (options) => history.scan(options, (progress) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('history:scan-progress', progress);
  }));
  historyHandler('speed', (options) => history.exclusive(() => scanSpeed(history.home, { days: options?.days })));
  historyHandler('usage', (options) => history.exclusive(() => scanSpeed(history.home, { days: options?.days, metric: 'usage' })));
  historyHandler('search', (query) => history.search(query));
  historyHandler('storage', () => history.storage());
  historyHandler('preview-full-restore', (id) => history.previewFullRestore(id));
  historyHandler('apply-full-restore', async (token) => {
    const answer = await dialog.showMessageBox(mainWindow, {
      type: 'warning', title: '恢复全量聊天备份', buttons: ['取消', '已退出 Codex，恢复到备份时间点'],
      defaultId: 0, cancelId: 0, noLink: true,
      message: '请先退出使用该数据目录的全部 Codex 桌面、CLI 和 IDE 会话。',
      detail: '恢复前会另存当前资料，备份之后的会话与索引移入安全记录。仅恢复当前原始数据目录，不支持跨机器或跨版本迁移；不恢复登录凭据、配置或项目文件。',
    });
    if (answer.response !== 1) return { canceled: true };
    return history.applyFullRestore(token);
  });
  historyHandler('choose-database', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { title: '选择当前 Codex 使用的状态数据库',
      defaultPath: history.home, properties: ['openFile'], filters: [{ name: 'SQLite 状态库', extensions: ['sqlite'] }] });
    return result.canceled ? null : history.setDatabase(result.filePaths[0]);
  });
  historyHandler('read', (key) => history.exclusive(() => history.read(key)));
  historyHandler('preview', (keys, unarchive) => history.preview(keys, unarchive === true));
  historyHandler('apply', async (token) => {
    if (!(await confirmHistoryWrite('执行选中会话修复'))) return { canceled: true };
    return history.apply(token);
  });
  historyHandler('backups', (options) => history.backups(options));
  historyHandler('preview-log-backup', (options) => history.previewLogBackup(options));
  historyHandler('backup-logs', (token, name) => history.backupLogs(token, name, (progress) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('history:backup-progress', progress);
  }));
  historyHandler('verify-log-backup', (id) => history.verifyLogBackup(id));
  historyHandler('backup-all', () => history.backupAll((progress) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('history:backup-progress', progress);
  }));
  historyHandler('open-backup', async (id) => {
    const error = await shell.openPath(await history.backupDirectory(id));
    if (error) throw new Error('备份目录无法打开：' + error);
    return null;
  });
  historyHandler('open-backups', async () => {
    const error = await shell.openPath(history.backupRoot);
    if (error) throw new Error('备份目录尚不存在或无法打开：' + error);
    return null;
  });
  historyHandler('restore', async (id) => {
    if (!(await confirmHistoryWrite('撤销选中备份对应的修复'))) return { canceled: true };
    return history.restore(id);
  });
  historyHandler('watch', (enabled) => enabled === true ? history.startWatch() : history.stopWatch());
  historyHandler('export', (keys) => history.exclusive(async () => {
    const records = history.selected(keys);
    const sections = ['# Codex 聊天记录导出\n\n仅包含可见用户与助手文字，不包含加密推理、工具输出或图片附件。\n'];
    let size = sections[0].length;
    for (const item of records) {
      const view = await history.read(item.key, true);
      if (view.warnings.length) throw new Error('记录存在损坏内容，未导出：' + item.title + '；' + view.warnings.join('；'));
      const section = '\n## ' + view.title.replace(/[\r\n]/g, ' ') + '\n\n会话 ID：' + view.id + '\n' +
        view.messages.map((message) => '\n### ' + (message.role === 'user' ? '用户' : '助手') +
          (message.timestamp ? ' · ' + message.timestamp : '') + '\n\n' + message.text + '\n').join('');
      size += section.length;
      if (size > MAX_EXPORT_CHARS) throw new Error('导出文字超过 20 MB，请减少选中会话。尚未写入文件。');
      sections.push(section);
    }
    const result = await dialog.showSaveDialog(mainWindow, { title: '导出选中聊天记录', defaultPath: 'codex-history-export.md', filters: [{ name: 'Markdown', extensions: ['md'] }] });
    if (result.canceled) return { canceled: true };
    await fs.writeFile(result.filePath, sections.join('\n'), { encoding: 'utf8', mode: 0o600 });
    return { file: result.filePath, count: records.length };
  }));
}

/** 只接受本地顶层窗口发起的动作，子框架或跳转后的页面不能调用查询。 */
function checkSender(event) {
  if (!mainWindow || event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame ||
      event.senderFrame.url !== PAGE_URL) {
    throw new Error('请求来源无效。');
  }
}

/** 托盘模式关闭时隐藏窗口；重复启动只激活现有窗口。 */
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1080, height: 800, minWidth: 700, minHeight: 600,
    title: 'Codex 额度查询', backgroundColor: '#f5f7f9', show: false,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  mainWindow.setMenu(null);
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  mainWindow.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  mainWindow.webContents.session.setPermissionCheckHandler(() => false);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('close', (event) => { if (tray && !quitting) { event.preventDefault(); mainWindow.hide(); } });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadFile(PAGE_PATH).catch((error) => {
    dialog.showErrorBox('窗口加载失败', error.message);
    app.quit();
  });
}

/** 手动和定时刷新合并查询，通知只依据成功的实际响应。 */
function refreshQuota(options = {}) {
  if (options.expectedIdentityKey && quotaCore.readQuotaIdentity().identityKey !== options.expectedIdentityKey) {
    return Promise.reject(Object.assign(new Error('账号已切换，取消重置复查。'), { code: 'ACCOUNT_CHANGED' }));
  }
  if (!pendingQuery) {
    const requestedGeneration = generation;
    pendingQuery = queryQuota(options)
      .then(async (data) => {
        const result = { ...data, fetchedAt: Date.now() };
        accountRecordError = null;
        try { accounts.record(result); }
        catch (error) {
          accountRecordError = '账号记录保存失败：' + error.message;
          result.account_record_error = accountRecordError;
        }
        if (requestedGeneration === generation) {
          try { await monitor.observe(result); }
          catch (error) { result.monitor_error = '通知或监控检查点保存失败：' + error.message; }
          recheck.schedule(result, monitor.settings);
        }
        if (tray) {
          const windows = result.usage?.rate_limit;
          const values = [windows?.primary_window, windows?.secondary_window].filter((win) => Number.isFinite(win?.used_percent)).map((win) => Math.max(0, Math.min(100, 100 - win.used_percent)));
          tray.setToolTip(result.usage_error ? 'Codex 额度查询失败' : values.length ? 'Codex 剩余额度 ' + Math.min(...values).toFixed(0) + '%' : 'Codex 未提供百分比窗口');
        }
        return result;
      })
      .catch((error) => ({ usage_error: error.message }))
      .then((result) => {
        lastQueryFailed = Boolean(result.usage_error);
        currentQuotaIdentity = lastQueryFailed ? null : result.identityKey;
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('quota:update', result);
        return result;
      })
      .finally(() => { pendingQuery = null; });
  }
  return pendingQuery;
}

function showWindow() {
  if (!mainWindow) createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show(); mainWindow.focus();
}

async function checkBackupReminder() {
  if (!monitor.settings.backupReminder || history.busy) return;
  try {
    const latest = (await history.backups()).find((item) => item.kind === 'full' && item.status === 'completed');
    await monitor.remindBackup(history.home, latest);
  } catch (error) {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('quota:monitor-notice', '备份提醒检查失败：' + error.message);
  }
}

function configureMonitor() {
  generation++;
  recheck.cancel();
  clearInterval(refreshTimer); clearInterval(reminderTimer);
  const settings = monitor.settings;
  if (settings.tray && !tray) {
    tray = new Tray(path.join(__dirname, 'assets', 'icon.png'));
    tray.setToolTip('Codex 额度查询');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开额度查询', click: showWindow },
      { label: '刷新额度', click: () => { void refreshQuota(); } },
      { type: 'separator' }, { label: '退出', click: () => { quitting = true; app.quit(); } },
    ]));
    tray.on('double-click', showWindow);
  } else if (!settings.tray && tray) { tray.destroy(); tray = null; showWindow(); }
  if (settings.autoRefresh) {
    refreshTimer = setInterval(() => { void refreshQuota(); }, settings.intervalMinutes * MINUTE_MS);
    void refreshQuota();
  }
  if (settings.backupReminder) {
    reminderTimer = setInterval(() => { void checkBackupReminder(); }, REMINDER_INTERVAL_MS);
    void checkBackupReminder();
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
  app.whenReady().then(async () => {
    accounts = new AccountStore(path.join(app.getPath('userData'), 'quota-records.sqlite'));
    ipcMain.handle('quota:accounts', (event) => {
      checkSender(event);
      try { return { ok: true, data: accounts.list(), recordError: accountRecordError, lastQueryFailed }; }
      catch (error) { return { ok: false, error: error.message }; }
    });
    ipcMain.handle('quota:account-history', (event, key, before) => {
      checkSender(event);
      try { return { ok: true, data: accounts.history(key, before) }; }
      catch (error) { return { ok: false, error: error.message }; }
    });
    ipcMain.handle('quota:account-rename', (event, key, alias) => {
      checkSender(event);
      try { accounts.rename(key, alias); return { ok: true }; }
      catch (error) { return { ok: false, error: error.message }; }
    });
    monitor = new MonitorService(path.join(app.getPath('userData'), 'monitor-settings.json'), async (title, body) => {
      if (!Notification.isSupported()) throw new Error('当前系统不支持桌面通知');
      const notification = new Notification({ title, body, icon: path.join(__dirname, 'assets', 'icon.png') });
      notification.on('click', showWindow);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { notification.close(); reject(new Error('系统通知未确认发送，请检查系统通知设置')); }, NOTIFICATION_TIMEOUT_MS);
        notification.once('show', () => { clearTimeout(timer); resolve(); });
        notification.once('failed', (_event, error) => { clearTimeout(timer); reject(new Error('系统通知发送失败：' + error)); });
        try { notification.show(); } catch (error) { clearTimeout(timer); reject(error); }
      });
    });
    try { await monitor.load(); } catch (error) { monitorLoadError = error.message; }
    ipcMain.handle('quota:settings', (event) => { checkSender(event); return { settings: monitor.settings, error: monitorLoadError }; });
    ipcMain.handle('quota:save-settings', async (event, settings) => {
      checkSender(event);
      const saved = await monitor.update(settings); monitorLoadError = null; configureMonitor(); return saved;
    });
    ipcMain.handle('quota:refresh', (event) => {
      checkSender(event);
      return refreshQuota();
    });
    ipcMain.handle('quota:estimate-pro', async (event, identityKey, options) => {
      checkSender(event);
      if (!identityKey || identityKey !== currentQuotaIdentity) return { ok: false, error: '请先刷新当前账号的额度。' };
      if (estimatingPro) return { ok: false, error: '正在统计 Pro 次数，请稍后重试。' };
      estimatingPro = true;
      try {
        const data = await quotaCore.estimateProUsage(identityKey, options);
        if (identityKey !== currentQuotaIdentity) throw new Error('账号已切换，请重新查询。');
        return { ok: true, data };
      } catch (error) { return { ok: false, error: error.message }; }
      finally { estimatingPro = false; }
    });
    ipcMain.handle('quota:open-usage', (event) => {
      checkSender(event);
      return shell.openExternal(USAGE_URL);
    });
    ipcMain.handle('quota:service-status', async (event) => {
      checkSender(event);
      try { return { ok: true, data: await readStatus() }; }
      catch (error) { return { ok: false, error: error.message }; }
    });
    ipcMain.handle('quota:open-status', (event) => {
      checkSender(event);
      return shell.openExternal(STATUS_URL);
    });
    registerHistory();
    createWindow();
    configureMonitor();
  }).catch((error) => {
    dialog.showErrorBox('启动失败', error.message);
    app.quit();
  });
  app.on('window-all-closed', () => { if (!tray) app.quit(); });
  app.on('before-quit', () => { quitting = true; recheck.cancel(); closeAppServers(); clearInterval(refreshTimer); clearInterval(reminderTimer); history?.stopWatch(); accounts?.close(); });
}
