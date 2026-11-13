'use strict';

/** 日期和勾选只影响本次检查；首次打开不读取聊天，不自动执行修复。 */
(() => {
  const MAX_SELECTED = 200;
  const el = (id) => document.getElementById(id);
  let records = [], selected = new Set(), plan = null, busy = false;
  const dateText = (date) => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');

  function message(text, error = false) {
    el('project-message').textContent = text;
    el('project-message').hidden = !text;
    el('project-message').classList.toggle('error', error);
  }

  function invalidate(clear = false) {
    plan = null; el('project-plan').hidden = true;
    if (clear) { records = []; selected.clear(); el('project-results').hidden = true; el('project-rows').replaceChildren(); }
  }

  function preset() {
    if (el('project-range').value === 'custom') return;
    const end = new Date(), start = new Date(end);
    start.setDate(start.getDate() - Number(el('project-range').value) + 1);
    el('project-from').value = dateText(start); el('project-to').value = dateText(end);
  }

  async function call(name, ...args) {
    const response = await window.historyApp[name](...args);
    if (!response.ok) throw new Error(response.error);
    return response.data;
  }

  async function work(action, text) {
    if (busy) return;
    busy = true;
    el('project-repair').querySelectorAll('input, select, button').forEach((control) => { control.disabled = true; });
    message(text);
    try { await action(); }
    catch (error) { message(error.message, true); }
    finally {
      busy = false;
      el('project-repair').querySelectorAll('input, select, button').forEach((control) => { control.disabled = false; });
      el('project-rows').querySelectorAll('input[data-blocked]').forEach((control) => { control.disabled = true; });
      selectionCount();
      el('project-apply').disabled = !plan;
    }
  }

  function selectionCount() {
    el('project-preview').disabled = busy || selected.size === 0;
    el('project-count').textContent = `${records.length} 条 · ${records.filter((record) => record.needsRepair).length} 条待修复 · 已选 ${selected.size} 条`;
    const possible = records.filter((record) => record.repairable);
    el('project-select-all').checked = possible.length > 0 && possible.every((record) => selected.has(record.id));
    el('project-select-all').indeterminate = selected.size > 0 && !el('project-select-all').checked;
  }

  function render() {
    const root = el('project-rows'); root.replaceChildren();
    for (const record of records) {
      const row = document.createElement('tr'), select = document.createElement('td');
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox';
      checkbox.setAttribute('aria-label', '选中 ' + record.title); checkbox.checked = selected.has(record.id);
      checkbox.disabled = !record.repairable;
      if (!record.repairable) checkbox.dataset.blocked = 'true';
      checkbox.addEventListener('change', () => {
        if (busy) { checkbox.checked = selected.has(record.id); return; }
        if (checkbox.checked && selected.size >= MAX_SELECTED) { checkbox.checked = false; message('一次最多选择 200 条聊天。', true); return; }
        if (checkbox.checked) selected.add(record.id); else selected.delete(record.id);
        invalidate(); selectionCount();
      });
      select.append(checkbox); row.append(select);
      for (const text of [record.title, new Date(record.updatedAt).toLocaleString('zh-CN'), record.project || '不自动归类', [record.basis, record.reason].filter(Boolean).join(' · ')]) {
        const cell = document.createElement('td'); cell.textContent = text; row.append(cell);
      }
      root.append(row);
    }
    selectionCount();
  }

  preset();
  el('project-range').addEventListener('change', () => { preset(); invalidate(true); message('日期范围已改变，请重新检查。'); });
  for (const id of ['project-from', 'project-to']) el(id).addEventListener('change', () => {
    el('project-range').value = 'custom'; invalidate(true); message('自定义日期已改变，请重新检查。');
  });
  el('project-inspect').addEventListener('click', () => work(async () => {
    invalidate(true);
    const result = await call('inspectProjects', { from: el('project-from').value, to: el('project-to').value });
    records = result.records;
    selected = new Set(records.filter((record) => record.repairable && record.needsRepair && record.basis !== '工作目录精确匹配').slice(0, MAX_SELECTED).map((record) => record.id));
    render(); el('project-results').hidden = false;
    message(`检查完成：${result.from} 至 ${result.to}。${result.warning}` +
      (!records.some((record) => record.needsRepair) ? '当前范围没有待修复项，无需执行。' : '') +
      (result.limited ? '本次仅展示最近 2000 条，请缩小日期范围后重查。' : '没有写入任何数据。'));
  }, '正在只读检查项目关联…'));
  el('project-select-all').addEventListener('change', () => {
    selected = el('project-select-all').checked ? new Set(records.filter((record) => record.repairable).slice(0, MAX_SELECTED).map((record) => record.id)) : new Set();
    invalidate(); render();
    if (records.filter((record) => record.repairable).length > MAX_SELECTED && selected.size) message('已选择前 200 条可修复记录，其余需另批处理。');
  });
  el('project-preview').addEventListener('click', () => work(async () => {
    invalidate();
    const result = await call('previewProjects', [...selected]);
    if (result.noChanges) { message(result.warning); return; }
    plan = result;
    el('project-plan-warning').textContent = plan.warning;
    const root = el('project-plan-items'); root.replaceChildren();
    for (const entry of plan.entries) {
      const item = document.createElement('li'); item.textContent = `${entry.title} → ${entry.project}`; root.append(item);
    }
    el('project-plan').hidden = false; message('项目修复预览已生成，尚未写入。请核对后退出 Codex，再执行修复。');
  }, '正在验证所选项目归属…'));
  el('project-apply').addEventListener('click', () => work(async () => {
    if (!plan) throw new Error('请先生成项目修复预览。');
    const result = await call('applyProjects', plan.token);
    if (result.canceled) { message('已取消项目修复。'); return; }
    invalidate(true);
    if (result.alreadyApplied) { message('此修复请求已处理，本次未重复写入或创建备份。请重新检查当前归属。'); return; }
    window.dispatchEvent(new Event('project-membership-updated'));
    message(`已写入 ${result.count} 条项目关联，备份可在“备份与还原”中撤销。请重新打开 Codex，选择“按项目分组”并展开目标项目核对。` + (result.warning || ''), Boolean(result.warning));
  }, '正在备份并修复所选项目归属…'));
  window.addEventListener('history-source-changed', () => { invalidate(true); message('数据源或恢复状态已改变，请重新检查项目归属。'); });
})();
