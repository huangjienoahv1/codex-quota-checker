'use strict';

/** 历史界面只调用固定 IPC；首次打开只展示路径，不扫描、不监测、不执行修复。 */
(() => {
  const MAX_SELECTED = 200;
  const PAGE_SIZE = 100;
  const el = (id) => document.getElementById(id);
  let records = [];
  let selected = new Set();
  let plan = null;
  let fullPlan = null;
  let logPlan = null;
  let bodyMatches = null;
  let bodyQuery = '';
  const MAX_HIGHLIGHTS = 1000;
  let busy = false;
  let initialized = false;
  let shown = PAGE_SIZE;
  let viewRevision = 0;
  let operationView = null;
  let operationKind = null;
  const historyViews = ['browse', 'projects', 'repair', 'backups'];
  const controls = ['history-scan', 'history-repair-scan', 'history-go-repair', 'history-source', 'history-database', 'history-watch', 'history-preview', 'history-apply', 'history-export', 'history-backups', 'history-backup-all', 'history-select-all', 'history-unarchive', 'history-body-mode', 'history-body-search', 'history-search', 'history-filter', 'full-restore-apply',
    'history-range', 'history-from', 'history-to', 'history-scope', 'history-scan-mode', 'history-clear-selection', 'history-go-backup',
    'history-backup-mode', 'history-backup-from', 'history-backup-to', 'history-backup-name', 'history-log-preview', 'history-log-create',
    'history-backup-range', 'history-backup-filter-from', 'history-backup-filter-to', 'history-backup-kind', 'history-backup-status', 'history-backup-query', 'history-backup-filter', 'history-backup-reset'];

  const dateText = (date) => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  const sizeText = (bytes) => (bytes / (1024 * 1024)).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' MB';

  function presetRange(select, from, to) {
    const value = el(select).value;
    if (value === 'custom') return;
    if (value === 'all') { el(from).value = ''; el(to).value = ''; return; }
    const end = new Date(), start = new Date(end);
    start.setDate(start.getDate() - Number(value) + 1);
    el(from).value = dateText(start); el(to).value = dateText(end);
  }

  function rangeOptions(from, to) {
    const start = el(from).value, end = el(to).value;
    if (!start || !end) throw new Error('请选择完整的开始和结束日期。');
    if (start > end) throw new Error('开始日期不能晚于结束日期。');
    return { from: start, to: end };
  }

  function updateRangeControls() {
    for (const id of ['history-from', 'history-to']) el(id).disabled = busy || el('history-range').value === 'all';
    for (const id of ['history-backup-from', 'history-backup-to']) el(id).disabled = busy || el('history-backup-mode').value === 'selected';
    for (const id of ['history-backup-filter-from', 'history-backup-filter-to']) el(id).disabled = busy || el('history-backup-range').value === 'all';
  }

  /** 子页签只切换可见区域，保留搜索、勾选、日期及预览，不触发 IPC。 */
  function showHistoryView(view, focus = false) {
    if (!historyViews.includes(view)) return;
    el('history-panel').dataset.historyView = view;
    for (const name of historyViews) {
      const active = name === view, tab = el('history-tab-' + name);
      tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1;
      el('history-view-' + name).hidden = !active;
    }
    const notice = el('history-message');
    notice.hidden = !notice.textContent || (notice.dataset.view !== 'shared' && notice.dataset.view !== view);
    el('history-operation-progress').hidden = !busy || !operationKind || operationView !== view;
    if (focus) el('history-tab-' + view).focus();
  }

  function updateSelectionActions() {
    const empty = selected.size === 0;
    el('history-repair-selection').textContent = empty ? '尚未选择聊天' : `已选择 ${selected.size} 条聊天`;
    for (const id of ['history-preview', 'history-export', 'history-go-repair', 'history-clear-selection', 'history-go-backup']) el(id).disabled = busy || empty;
    el('history-backup-selection').textContent = empty ? '聊天浏览中尚未选择记录' : `聊天浏览中已选 ${selected.size} 条聊天`;
    el('history-log-preview').disabled = busy || (el('history-backup-mode').value === 'selected' && empty);
    el('history-log-create').disabled = busy || !logPlan;
    el('history-body-search').disabled = busy || records.length === 0;
    el('history-apply').disabled = busy || !plan;
    el('full-restore-apply').disabled = busy || !fullPlan;
  }

  async function call(name, ...args) {
    const response = await window.historyApp[name](...args);
    if (!response.ok) throw new Error(response.error);
    return response.data;
  }

  function message(text, error = false) {
    const view = operationView || el('history-panel').dataset.historyView;
    el('history-message').textContent = text;
    el('history-message').dataset.view = view;
    el('history-message').classList.toggle('error', error);
    el('history-message').hidden = !text || (view !== 'shared' && view !== el('history-panel').dataset.historyView);
  }

  function invalidatePlan() { plan = null; fullPlan = null; logPlan = null; el('history-plan').hidden = true; el('full-restore-plan').hidden = true; el('history-log-plan').hidden = true; updateSelectionActions(); }

  /** 操作期间禁用入口并让出渲染时间；错误明确显示，取消不当作成功。 */
  async function work(action, progress, view = el('history-panel').dataset.historyView, kind = null) {
    if (busy) return;
    busy = true;
    operationView = view;
    operationKind = kind;
    el('history-operation-progress').hidden = true;
    controls.forEach((id) => { el(id).disabled = true; });
    message(progress);
    try { await action(); }
    catch (error) { message(error.message, true); }
    finally { busy = false; operationView = null; operationKind = null; el('history-operation-progress').hidden = true; controls.forEach((id) => { el(id).disabled = false; }); updateRangeControls(); updateSelectionActions(); }
  }

  function filtered() {
    const term = el('history-search').value.trim().toLocaleLowerCase();
    const filter = el('history-filter').value;
    return records.filter((item) => (filter !== 'issues' || item.issues.length) && (filter !== 'archived' || item.archived) &&
      (el('history-body-mode').checked ? bodyQuery === term && bodyMatches?.has(item.key) :
        !term || [item.title, item.cwd, item.provider, item.id].some((value) => String(value).toLocaleLowerCase().includes(term))));
  }

  function highlight(node, text) {
    const term = el('history-body-mode').checked ? bodyQuery : '';
    if (!term) { node.textContent = text; return; }
    const lower = text.toLocaleLowerCase();
    let offset = 0, count = 0, index;
    while ((index = lower.indexOf(term, offset)) >= 0 && count < MAX_HIGHLIGHTS) {
      node.append(document.createTextNode(text.slice(offset, index)));
      const mark = document.createElement('mark'); mark.textContent = text.slice(index, index + term.length); node.append(mark);
      offset = index + term.length; count++;
    }
    node.append(document.createTextNode(text.slice(offset)));
  }

  /** 标题、正文、路径和诊断均使用 textContent，历史文本不能注入 HTML 或脚本。 */
  function renderList() {
    updateSelectionActions();
    const visible = filtered();
    el('history-count').textContent = `${visible.length} 条记录 · 已选 ${selected.size} 条`;
    el('history-select-all').checked = visible.length > 0 && visible.every((item) => selected.has(item.key));
    el('history-select-all').indeterminate = visible.some((item) => selected.has(item.key)) && !el('history-select-all').checked;
    const list = el('history-list');
    list.replaceChildren();
    if (!visible.length) {
      const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = '没有匹配的记录'; list.append(empty);
    }
    visible.slice(0, shown).forEach((item) => {
      const row = document.createElement('div'); row.className = 'history-record';
      const check = document.createElement('input'); check.type = 'checkbox'; check.checked = selected.has(item.key);
      check.setAttribute('aria-label', '选中 ' + item.title);
      check.addEventListener('change', () => {
        if (busy) { check.checked = selected.has(item.key); return; }
        if (check.checked && selected.size >= MAX_SELECTED) { check.checked = false; message('一次最多选择 200 条会话。', true); return; }
        if (check.checked) selected.add(item.key); else selected.delete(item.key);
        invalidatePlan(); renderList();
      });
      const button = document.createElement('button'); button.className = 'record-button';
      const title = document.createElement('strong'); title.textContent = item.title;
      const meta = document.createElement('span'); meta.textContent = `${item.provider} · ${item.archived ? '已归档' : '未归档'} · ${new Date(item.updatedAt).toLocaleDateString('zh-CN')}`;
      const cwd = document.createElement('span'); cwd.className = 'record-cwd'; cwd.textContent = item.cwd || '项目路径未提供';
      const issues = document.createElement('span'); issues.className = 'record-issues'; issues.textContent = item.issues.join(' · ') || '未发现索引或供应商异常';
      button.append(title, meta, cwd, issues);
      if (el('history-body-mode').checked) for (const snippet of bodyMatches?.get(item.key) || []) {
        const match = document.createElement('span'); match.className = 'search-snippet';
        match.append(document.createTextNode(snippet.role + '：')); highlight(match, snippet.text); button.append(match);
      }
      button.addEventListener('click', () => showRecord(item));
      row.append(check, button); list.append(row);
    });
    if (visible.length > shown) {
      const more = document.createElement('button'); more.className = 'small load-more'; more.textContent = '加载更多记录';
      more.addEventListener('click', () => { shown += PAGE_SIZE; renderList(); }); list.append(more);
    }
  }

  async function showRecord(item) {
    if (busy) return;
    const revision = ++viewRevision;
    await work(async () => {
      const view = await call('read', item.key);
      if (revision !== viewRevision) return;
      const root = el('history-view'); root.replaceChildren();
      const heading = document.createElement('h3'); heading.textContent = view.title;
      const id = document.createElement('p'); id.className = 'hint'; id.textContent = '会话 ID：' + view.id;
      root.append(heading, id);
      if (view.warnings.length) { const note = document.createElement('p'); note.className = 'record-issues'; note.textContent = view.warnings.join('；'); root.append(note); }
      if (!view.messages.length) { const empty = document.createElement('p'); empty.textContent = '没有可识别的用户与助手文字。原始记录仍保留。'; root.append(empty); }
      view.messages.forEach((entry) => {
        const article = document.createElement('section'); article.className = 'chat-message ' + entry.role;
        const label = document.createElement('strong'); label.textContent = (entry.role === 'user' ? '用户' : '助手') + (entry.timestamp ? ' · ' + new Date(entry.timestamp).toLocaleString('zh-CN') : '');
        const text = document.createElement('pre'); highlight(text, entry.text);
        article.append(label, text); root.append(article);
      });
      const firstMatch = root.querySelector('mark');
      if (firstMatch) firstMatch.scrollIntoView({ block: 'center' });
      message('已读取选中记录；没有修改原始会话。');
    }, '正在读取记录…');
  }

  async function scan() {
    const options = { scope: el('history-scope').value, mode: el('history-scan-mode').value,
      ...(el('history-range').value === 'all' ? {} : rangeOptions('history-from', 'history-to')) };
    renderScan(await call('scan', options));
    el('switch-notice').hidden = true;
  }

  function renderScan(result) {
    invalidatePlan(); viewRevision++;
    el('history-view').replaceChildren();
    bodyMatches = null; bodyQuery = '';
    records = result.records; selected = new Set(); shown = PAGE_SIZE;
    el('history-home').textContent = result.home;
    el('history-provider').textContent = '当前供应商：' + result.provider;
    const warnings = el('history-warnings'); warnings.replaceChildren();
    const notes = ['快速扫描优先读取首行与索引，详细诊断读取前 300 行；浏览、导出及修复验证按需读取完整文件。诊断提示不等于已确认 Codex 侧边栏隐藏。',
      '状态库：' + (result.dbPath || '未选定或不存在'), ...result.warnings];
    notes.forEach((text) => { const item = document.createElement('li'); item.textContent = text; warnings.append(item); });
    el('history-diagnostics').hidden = false;
    renderList();
    const summary = result.summary;
    message(`扫描完成，共 ${records.length} 条本地记录。` + (summary ? `耗时 ${(summary.elapsedMs / 1000).toFixed(1)} 秒，跳过范围外 ${summary.skipped} 个文件，复用 ${summary.reused} 个未变化文件。` : '') + '未修改任何文件。');
  }

  async function backups() {
    const options = { kind: el('history-backup-kind').value, status: el('history-backup-status').value, query: el('history-backup-query').value,
      ...(el('history-backup-range').value === 'all' ? {} : rangeOptions('history-backup-filter-from', 'history-backup-filter-to')) };
    const list = await call('backups', options);
    el('history-backup-count').textContent = `当前筛选 ${list.length} 份备份 · 合计 ${sizeText(list.reduce((sum, item) => sum + (item.bytes || 0), 0))}`;
    const root = el('history-backup-list'); root.replaceChildren();
    if (!list.length) { const empty = document.createElement('p'); empty.className = 'hint'; empty.textContent = '当前筛选下没有备份，可重置筛选或创建备份。'; root.append(empty); }
    const labels = { applied: '已修复，可还原', restored: '已还原', prepared: '操作中断或状态未确认', 'rolled-back': '修复已回滚', 'needs-attention': '需要人工处理', 'undo-prepared': '撤销中断，需人工检查', invalid: '清单损坏', copying: '备份未完成', completed: '备份完成', failed: '备份失败，请勿用于恢复' };
    list.forEach((backup) => {
      const row = document.createElement('div'); row.className = 'backup-row';
      const full = backup.kind === 'full';
      if (backup.kind === 'logs') {
        const text = document.createElement('span');
        text.textContent = `${backup.name || '聊天日志备份'} · ${new Date(backup.createdAt).toLocaleString('zh-CN')} · ${backup.count} 个文件 · ${sizeText(backup.bytes)} · ${labels[backup.status] || backup.status}` +
          (backup.range ? ` · 聊天日期 ${backup.range.from} 至 ${backup.range.to}` : ' · 按已选聊天');
        const open = document.createElement('button'); open.className = 'small'; open.textContent = '打开日志备份';
        open.addEventListener('click', () => work(async () => { await call('openBackup', backup.id); message('已打开原始日志备份；整库恢复请使用全量备份。'); }, '正在打开日志备份…'));
        const verify = document.createElement('button'); verify.className = 'small'; verify.textContent = '校验备份'; verify.disabled = backup.status !== 'completed';
        verify.addEventListener('click', () => work(async () => { const result = await call('verifyLogBackup', backup.id); message(`日志备份校验通过：${result.files} 个文件，${sizeText(result.bytes)}。`); }, '正在逐个校验日志备份的大小和 SHA-256…'));
        row.append(text, open, verify); root.append(row); return;
      }
      if (backup.kind === 'restore') {
        const note = document.createElement('span'); note.textContent = '全量恢复安全记录 · ' + backup.createdAt + ' · ' + backup.status;
        const open = document.createElement('button'); open.className = 'small'; open.textContent = '打开安全记录';
        open.addEventListener('click', () => work(async () => { await call('openBackup', backup.id); }, '正在打开安全记录…'));
        row.append(note, open); root.append(row); return;
      }
      const text = document.createElement('span'); text.textContent = `${backup.createdAt ? new Date(backup.createdAt).toLocaleString('zh-CN') : '未知时间'} · ${full ? '全量备份 · ' + backup.count + ' 个会话文件' : (backup.kind === 'project-membership' ? '项目归属备份 · ' : '修复备份 · ') + backup.count + ' 条'} · ${labels[backup.status] || backup.status}`;
      if (full) {
        text.textContent += ' · ' + (backup.bytes / (1024 * 1024)).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' MB';
        const open = document.createElement('button'); open.className = 'small'; open.textContent = '打开此备份';
        open.addEventListener('click', () => work(async () => { await call('openBackup', backup.id); message('已打开全量备份目录。'); }, '正在打开备份…'));
        const restoreFull = document.createElement('button'); restoreFull.className = 'small'; restoreFull.textContent = '校验并预览恢复'; restoreFull.disabled = backup.status !== 'completed';
        restoreFull.addEventListener('click', () => work(async () => {
          invalidatePlan(); fullPlan = await call('previewFullRestore', backup.id);
          el('full-restore-summary').textContent = fullPlan.warning + '\n恢复 ' + fullPlan.restoreFiles + ' 个文件，替换 ' + fullPlan.overwrite + ' 个，补回 ' + fullPlan.create + ' 个，另存 ' + fullPlan.remove + ' 个现有文件。';
          const entries = el('full-restore-entries'); entries.replaceChildren();
          fullPlan.entries.forEach((entry) => { const li = document.createElement('li'); li.textContent = entry.action + '：' + entry.file; entries.append(li); });
          if (fullPlan.truncated) { const li = document.createElement('li'); li.textContent = '预览列表只显示前 100 项，执行范围为上面的全部文件数量。'; entries.append(li); }
          el('full-restore-plan').hidden = false; message('备份校验和预览完成，尚未恢复。预览有效期 10 分钟；执行前请退出所有相关 Codex 会话。');
        }, '正在校验全部备份文件并生成恢复预览…'));
        row.append(text, open, restoreFull); root.append(row); return;
      }
      const restore = document.createElement('button'); restore.className = 'small'; restore.textContent = '撤销此修复'; restore.disabled = backup.status !== 'applied';
      restore.addEventListener('click', () => work(async () => {
        const result = await call(backup.kind === 'project-membership' ? 'restoreProjects' : 'restore', backup.id);
        if (result.canceled) { message('已取消还原。'); return; }
        invalidatePlan(); records = []; selected.clear(); renderList();
        window.dispatchEvent(new Event('history-source-changed'));
        el('history-view').replaceChildren(); await backups();
        message(`已撤销 ${result.count} 条记录的对应修复。请重新扫描，并重启 Codex 查看结果。` + (result.warning || ''), Boolean(result.warning));
      }, '正在还原备份…'));
      row.append(text, restore); root.append(row);
    });
  }

  document.querySelectorAll('#history-panel [data-history-target]').forEach((button) => {
    button.addEventListener('click', () => showHistoryView(button.dataset.historyTarget, button.getAttribute('role') !== 'tab'));
  });
  for (const [index, name] of historyViews.entries()) el('history-tab-' + name).addEventListener('keydown', (event) => {
    let next;
    if (event.key === 'ArrowRight') next = (index + 1) % historyViews.length;
    else if (event.key === 'ArrowLeft') next = (index + historyViews.length - 1) % historyViews.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = historyViews.length - 1;
    else return;
    event.preventDefault(); showHistoryView(historyViews[next], true);
  });
  function resetScan() {
    records = []; selected.clear(); bodyMatches = null; bodyQuery = ''; viewRevision++;
    invalidatePlan(); renderList(); el('history-view').replaceChildren(); el('history-diagnostics').hidden = true;
    message('扫描范围已变更，请点击“扫描记录”载入指定范围。');
  }

  function resetBackupFilters() {
    el('history-backup-range').value = 'all'; el('history-backup-kind').value = 'all';
    el('history-backup-status').value = 'all'; el('history-backup-query').value = '';
    presetRange('history-backup-range', 'history-backup-filter-from', 'history-backup-filter-to'); updateRangeControls();
  }

  presetRange('history-range', 'history-from', 'history-to');
  el('history-backup-from').value = el('history-from').value; el('history-backup-to').value = el('history-to').value;
  updateRangeControls(); updateSelectionActions();
  el('history-range').addEventListener('change', () => { presetRange('history-range', 'history-from', 'history-to'); updateRangeControls(); resetScan(); });
  for (const id of ['history-from', 'history-to']) el(id).addEventListener('change', () => { el('history-range').value = 'custom'; resetScan(); });
  for (const id of ['history-scope', 'history-scan-mode']) el(id).addEventListener('change', resetScan);
  el('history-clear-selection').addEventListener('click', () => { selected.clear(); invalidatePlan(); renderList(); });
  el('history-go-backup').addEventListener('click', () => { el('history-backup-mode').value = 'selected'; invalidatePlan(); updateRangeControls(); });
  for (const id of ['history-backup-mode', 'history-backup-from', 'history-backup-to']) el(id).addEventListener('change', () => { invalidatePlan(); updateRangeControls(); });
  el('history-log-preview').addEventListener('click', () => work(async () => {
    invalidatePlan();
    const mode = el('history-backup-mode').value;
    const options = mode === 'selected' ? { mode, keys: [...selected] } : { mode, ...rangeOptions('history-backup-from', 'history-backup-to') };
    logPlan = await call('previewLogBackup', options);
    el('history-log-summary').textContent = `${logPlan.count} 个原始日志文件，预计 ${sizeText(logPlan.bytes)}。` +
      (logPlan.range ? `聊天日期：${logPlan.range.from} 至 ${logPlan.range.to}。` : '范围：聊天浏览中已选记录及其同路径副本。') +
      `保存目录：${logPlan.backupRoot}。不包含聊天索引、数据库或登录凭据。预览有效期 10 分钟，尚未创建备份。`;
    const list = el('history-log-files'); list.replaceChildren();
    for (const file of logPlan.files) { const item = document.createElement('li'); item.textContent = file; list.append(item); }
    if (logPlan.truncated) { const item = document.createElement('li'); item.textContent = '仅展示前 20 个文件；执行范围为上方全部文件数量。'; list.append(item); }
    el('history-log-plan').hidden = false;
    message('备份范围已确认，请核对文件数量和大小后创建。');
  }, '正在只读统计日志备份范围…', 'backups'));
  el('history-log-create').addEventListener('click', () => work(async () => {
    if (!logPlan) throw new Error('请先预览日志备份范围。');
    let result;
    try { result = await call('backupLogs', logPlan.token, el('history-backup-name').value); }
    catch (error) {
      invalidatePlan();
      let detail = '';
      try { await backups(); } catch (failure) { detail = '；备份列表读取失败：' + failure.message; }
      throw new Error(error.message + detail);
    }
    invalidatePlan(); resetBackupFilters();
    let detail = '';
    try { await backups(); } catch (error) { detail = '；备份列表读取失败：' + error.message; }
    message(`日志备份完成：${result.files} 个文件，${sizeText(result.bytes)}。保存位置：${result.directory}。${detail}`);
  }, '正在复制并校验所选聊天日志…', 'backups', 'backup'));
  el('history-backup-range').addEventListener('change', () => { presetRange('history-backup-range', 'history-backup-filter-from', 'history-backup-filter-to'); updateRangeControls(); });
  for (const id of ['history-backup-filter-from', 'history-backup-filter-to']) el(id).addEventListener('change', () => { el('history-backup-range').value = 'custom'; });
  el('history-backup-filter').addEventListener('click', () => work(async () => { await backups(); message('已按备份创建时间、类型及状态筛选。'); }, '正在筛选本机备份…', 'backups'));
  el('history-backup-reset').addEventListener('click', () => work(async () => { resetBackupFilters(); await backups(); message('已重置筛选并读取全部备份。'); }, '正在读取全部备份…', 'backups'));
  el('tab-history').addEventListener('click', async () => {
    if (!initialized) {
      try { const info = await call('info'); el('history-home').textContent = info.home; initialized = true; }
      catch (error) { message(error.message, true); }
    }
  });
  el('history-scan').addEventListener('click', () => work(scan, '正在只读扫描会话与索引…', 'browse', 'scan'));
  el('history-repair-scan').addEventListener('click', () => work(scan, '正在只读扫描会话与索引…', 'repair', 'scan'));
  el('history-database').addEventListener('click', () => work(async () => {
    const result = await call('chooseDatabase');
    if (!result) { message('已取消选择状态库。'); return; }
    window.dispatchEvent(new Event('history-source-changed'));
    el('history-watch').checked = false;
    await scan();
  }, '正在选择状态库…'));
  el('history-source').addEventListener('click', () => work(async () => {
    const result = await call('chooseHome');
    if (!result) { message('已取消选择目录。'); return; }
    window.dispatchEvent(new Event('history-source-changed'));
    el('history-home').textContent = result.home; el('history-provider').textContent = '供应商：待扫描'; el('history-watch').checked = false;
    records = []; bodyMatches = null; bodyQuery = ''; selected.clear(); invalidatePlan(); renderList(); el('history-view').replaceChildren();
    el('history-diagnostics').hidden = true; el('history-backup-list').replaceChildren();
    message('已更换数据目录。请点击扫描；切换监测已关闭。');
  }, '正在选择数据目录…'));
  el('history-search').addEventListener('input', () => { bodyMatches = null; bodyQuery = ''; shown = PAGE_SIZE; renderList(); });
  el('history-filter').addEventListener('change', () => { shown = PAGE_SIZE; renderList(); });
  el('history-body-mode').addEventListener('change', () => { bodyMatches = null; bodyQuery = ''; shown = PAGE_SIZE; renderList(); message(el('history-body-mode').checked ? '输入关键词后点击搜索正文。' : '已切换为标题与元数据搜索。'); });
  el('history-body-search').addEventListener('click', () => work(async () => {
    bodyMatches = null; bodyQuery = ''; el('history-body-mode').checked = true; renderList();
    const report = await call('search', el('history-search').value);
    bodyMatches = new Map(report.matches.map((match) => [match.key, match.snippets])); bodyQuery = report.query.toLocaleLowerCase(); shown = PAGE_SIZE;
    renderList(); message('正文搜索完成：' + report.matches.length + ' 个会话命中，读取 ' + report.scanned + ' / ' + report.total + ' 个文件。' +
      (report.limited ? '结果不完整（最多 2000 个文件、512 MB、200 个命中），未命中不代表不存在。' : '') + report.warnings.join('；'));
  }, '正在只读搜索聊天正文…'));
  el('full-restore-apply').addEventListener('click', () => work(async () => {
    if (!fullPlan) throw new Error('请先生成全量恢复预览。');
    const result = await call('applyFullRestore', fullPlan.token);
    if (result.canceled) { message('已取消全量恢复。'); return; }
    invalidatePlan(); records = []; selected.clear(); bodyMatches = null; bodyQuery = ''; renderList(); el('history-view').replaceChildren();
    el('history-watch').checked = false; await backups();
    message('已恢复 ' + result.files + ' 个文件。恢复前安全记录：' + result.directory + '。请重新扫描并重启 Codex 核对。' + result.warnings.join('；'), Boolean(result.warnings.length));
  }, '正在另存当前资料并恢复到备份时间点…'));
  el('history-select-all').addEventListener('change', () => {
    const visible = filtered();
    if (el('history-select-all').checked) {
      for (const item of visible) { if (selected.size >= MAX_SELECTED) break; selected.add(item.key); }
      if (visible.length > MAX_SELECTED) message('当前结果超过 200 条，只选中前 200 条。');
    } else visible.forEach((item) => selected.delete(item.key));
    invalidatePlan(); renderList();
  });
  el('history-unarchive').addEventListener('change', invalidatePlan);
  el('history-preview').addEventListener('click', () => work(async () => {
    invalidatePlan();
    plan = await call('preview', [...selected], el('history-unarchive').checked);
    if (!plan.token) { invalidatePlan(); message('选中的记录没有需要修复的字段，未执行任何写入。'); return; }
    const list = el('history-plan-items'); list.replaceChildren();
    plan.entries.forEach((entry) => {
      const item = document.createElement('li'); item.textContent = entry.title + '：' + entry.actions.join('；') +
        '\n供应商：' + entry.beforeProvider + ' → ' + entry.targetProvider + '\n文件：' + entry.from +
        (entry.to !== entry.from ? ' → ' + entry.to : '');
      list.append(item);
    });
    el('history-plan').hidden = false;
    message(`预览完成，目标供应商 ${plan.provider}。尚未修改文件；执行前请退出 Codex 与相关 CLI。`);
  }, '正在验证选中记录并生成修复预览…'));
  el('history-apply').addEventListener('click', () => work(async () => {
    if (!plan) throw new Error('请先生成修复预览。');
    const result = await call('apply', plan.token);
    if (result.canceled) { message('已取消修复。'); return; }
    invalidatePlan(); records = []; selected.clear(); renderList(); el('history-view').replaceChildren(); await backups();
    message(result.warning || `修复已完成，备份 ID：${result.backupId}。请重新扫描，并重启 Codex 查看结果。`, Boolean(result.warning));
  }, '正在备份并修复选中记录…'));
  el('history-export').addEventListener('click', () => work(async () => {
    const result = await call('export', [...selected]);
    message(result.canceled ? '已取消导出。' : 'Markdown 已导出到：' + result.file);
  }, '正在整理选中记录…'));
  el('history-backups').addEventListener('click', () => work(async () => { await backups(); message('已读取当前数据目录的备份。'); }, '正在读取备份列表…'));
  el('history-backup-all').addEventListener('click', () => work(async () => {
    let result;
    try {
      result = await call('backupAll');
    } catch (error) {
      // 即使目录复制失败，也展示未完成状态；列表读取失败不能掩盖原始备份错误。
      let detail = '';
      try { await backups(); } catch (listError) { detail = '；备份列表读取失败：' + listError.message; }
      throw new Error(error.message + detail);
    }
    let detail = '';
    try { await backups(); } catch (listError) { detail = '；备份列表刷新失败：' + listError.message; }
    message(`全量备份完成：${result.count} 个会话文件，共 ${result.files} 个文件，${(result.bytes / (1024 * 1024)).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} MB。保存位置：${result.directory}${detail}`);
  }, '正在备份全部聊天…', 'backups', 'backup'));
  window.historyApp.onBackupProgress((progress) => {
    if (busy && operationKind === 'backup') {
      message(progress.verifying ? '全部文件已复制，正在核对源数据是否变化…' : `正在备份聊天：${progress.completed} / ${progress.total} 个文件…`);
      const bar = el('history-operation-progress'); bar.max = Math.max(1, progress.total); bar.value = progress.completed;
      bar.hidden = operationView !== el('history-panel').dataset.historyView;
    }
  });
  window.historyApp.onScanProgress((progress) => {
    if (busy && operationKind === 'scan') {
      message(progress.phase === 'listing' ? `正在检查日志范围，已发现 ${progress.discovered} 个文件，跳过 ${progress.skipped} 个范围外文件…` :
        `正在读取日志：${progress.completed} / ${progress.total} 个文件，已复用 ${progress.reused} 个未变化文件…`);
      const bar = el('history-operation-progress');
      if (progress.phase === 'listing') bar.removeAttribute('value');
      else { bar.max = Math.max(1, progress.total); bar.value = progress.completed; }
      bar.hidden = operationView !== el('history-panel').dataset.historyView;
    }
  });
  el('history-backup-folder').addEventListener('click', () => work(async () => { await call('openBackups'); message('已打开备份目录。'); }, '正在打开备份目录…'));
  el('history-watch').addEventListener('change', () => work(async () => {
    try { const result = await call('watch', el('history-watch').checked); message(result.watching ? '切换监测已开启，仅提醒，不自动修改历史。' : '切换监测已关闭。'); }
    catch (error) { el('history-watch').checked = false; throw error; }
  }, '正在更新切换监测…'));
  window.addEventListener('project-membership-updated', () => work(async () => { invalidatePlan(); await backups(); message('修复备份列表已更新。'); }, '正在更新项目修复备份列表…', 'backups'));
  window.historyApp.onNotice((notice) => {
    if (notice.report) renderScan(notice.report);
    invalidatePlan();
    const banner = el('switch-notice'); banner.hidden = false; banner.textContent = notice.error || notice.message;
    if (notice.error) el('history-watch').checked = false;
  });
})();
