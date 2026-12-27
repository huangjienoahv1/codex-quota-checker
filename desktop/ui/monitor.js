'use strict';

(() => {
  const BOOLEAN_KEYS = ['autoRefresh', 'tray', 'lowAlerts', 'resetAlerts', 'cardAlerts', 'backupReminder', 'weeklyAlerts', 'resetRecheck'];
  const NUMBER_KEYS = ['intervalMinutes', 'lowThreshold', 'cardHours', 'backupDays', 'weeklyHours'];
  const status = document.getElementById('monitor-status');
  const save = document.getElementById('monitor-save');
  const field = (key) => document.getElementById('monitor-' + key);
  const quickKey = field('quickKey');
  const keyStatus = document.getElementById('quick-key-status');
  const actionRows = document.getElementById('action-rows');
  const actionStatus = document.getElementById('action-status');
  let choosing = false;
  let enabled = false;
  let actions;
  function renderActions(state) {
    if (!state?.supported) return;
    actions = state;
    document.getElementById('quota-actions').hidden = false;
    actionStatus.textContent = state.message || '未授权任何程序。关闭定时查询或切换账号会取消联动。';
    actionRows.replaceChildren();
    for (const event of state.events) {
      const row = document.createElement('div');
      const file = document.createElement('span');
      file.textContent = event.file || '未开启';
      row.append(event.label, file);
      for (const remove of [false, true]) {
        const button = document.createElement('button');
        button.className = 'small';
        button.textContent = remove ? '关闭' : event.file ? '更换程序' : '选择程序';
        button.setAttribute('aria-label', event.label + ' · ' + button.textContent);
        button.disabled = choosing || (remove ? !event.file : !enabled);
        button.addEventListener('click', () => configure(event.id, remove));
        row.append(button);
      }
      actionRows.append(row);
    }
  }
  async function configure(id, remove) {
    choosing = true;
    renderActions(actions);
    let failure;
    try { actions = await window.quotaApp.configureAction(id, remove); }
    catch (error) { failure = error.message; }
    finally { choosing = false; renderActions(actions); }
    if (failure) actionStatus.textContent = failure;
  }
  window.quotaApp.onUpdate((data) => renderActions(data.actionState));
  window.quotaApp.onActionsChanged(renderActions);
  window.quotaApp.onMonitorNotice((message) => { status.textContent = message; });
  function fill({ settings, shortcutError }) {
    enabled = settings.autoRefresh;
    quickKey.value = settings.quickKey;
    keyStatus.textContent = shortcutError || (settings.quickKey
      ? `按 ${settings.quickKey} ${settings.tray ? '打开或关闭额度速览' : '打开额度概览'}。`
      : '快捷键默认关闭。开启后可从任意应用查看上次采集的额度。');
    keyStatus.classList.toggle('error', Boolean(shortcutError));
    BOOLEAN_KEYS.forEach((key) => { field(key).checked = settings[key]; });
    NUMBER_KEYS.forEach((key) => { field(key).value = String(settings[key]); });
  }
  save.disabled = true;
  window.quotaApp.settings().then((result) => {
    quickKey.replaceChildren(...result.quickKeys.map((key) => new Option(key || '关闭', key)));
    fill(result); renderActions(result.actionState); status.textContent = result.error || '设置保存在本机，保存后立即生效。';
    save.disabled = false;
  }).catch((error) => { status.textContent = '设置读取失败：' + error.message; });
  save.addEventListener('click', async () => {
    const settings = { quickKey: quickKey.value };
    BOOLEAN_KEYS.forEach((key) => { settings[key] = field(key).checked; });
    NUMBER_KEYS.forEach((key) => { settings[key] = Number(field(key).value); });
    save.disabled = true;
    try {
      const saved = await window.quotaApp.saveSettings(settings);
      fill(saved); renderActions(saved.actionState);
      status.textContent = saved.shortcutError ? '已保存设置，快捷键未生效。' : '已保存，立即生效。托盘菜单可退出程序；未开启托盘时关闭窗口即退出。';
    } catch (error) { status.textContent = '保存失败：' + error.message; }
    finally { save.disabled = false; }
  });
})();
