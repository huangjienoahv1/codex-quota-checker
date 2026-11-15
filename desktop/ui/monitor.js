'use strict';

(() => {
  const BOOLEAN_KEYS = ['autoRefresh', 'tray', 'lowAlerts', 'resetAlerts', 'cardAlerts', 'backupReminder', 'weeklyAlerts', 'resetRecheck'];
  const NUMBER_KEYS = ['intervalMinutes', 'lowThreshold', 'cardHours', 'backupDays', 'weeklyHours'];
  const status = document.getElementById('monitor-status');
  const save = document.getElementById('monitor-save');
  const field = (key) => document.getElementById('monitor-' + key);
  window.quotaApp.onMonitorNotice((message) => { status.textContent = message; });
  function fill(settings) {
    BOOLEAN_KEYS.forEach((key) => { field(key).checked = settings[key]; });
    NUMBER_KEYS.forEach((key) => { field(key).value = String(settings[key]); });
  }
  save.disabled = true;
  window.quotaApp.settings().then((result) => {
    fill(result.settings); status.textContent = result.error || '设置保存在本机，保存后立即生效。';
    save.disabled = false;
  }).catch((error) => { status.textContent = '设置读取失败：' + error.message; });
  save.addEventListener('click', async () => {
    const settings = {};
    BOOLEAN_KEYS.forEach((key) => { settings[key] = field(key).checked; });
    NUMBER_KEYS.forEach((key) => { settings[key] = Number(field(key).value); });
    save.disabled = true;
    try {
      fill(await window.quotaApp.saveSettings(settings));
      status.textContent = '已保存，立即生效。托盘菜单可退出程序；未开启托盘时关闭窗口即退出。';
    } catch (error) { status.textContent = '保存失败：' + error.message; }
    finally { save.disabled = false; }
  });
})();
