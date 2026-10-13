'use strict';

(() => {
  const el = (id) => document.getElementById('usage-' + id);
  const number = (value) => value === null ? '未知' : value.toLocaleString('zh-CN', { maximumFractionDigits: 0 });
  let report = null, samples = [], busy = false;
  function status(text, error = false) { el('status').textContent = text; el('status').classList.toggle('error', error); }
  function summary(rows) {
    const input = rows.reduce((sum, row) => sum + row.inputTokens, 0);
    const output = rows.reduce((sum, row) => sum + row.outputTokens, 0);
    const cache = rows.some((row) => row.cachedInputTokens === null) ? null : rows.reduce((sum, row) => sum + row.cachedInputTokens, 0);
    return { input, output, cache, total: input + output };
  }
  function render() {
    if (!report) return;
    const rows = samples.filter((row) => (!el('model').value || row.model === el('model').value) &&
      (!el('source').value || row.source === el('source').value) && (!el('project').value || row.project === el('project').value));
    const total = summary(rows);
    el('results').hidden = false;
    el('input').textContent = number(total.input); el('cache').textContent = number(total.cache); el('output').textContent = number(total.output);
    el('cache-rate').textContent = total.cache !== null && total.input ? '缓存占输入 ' + (total.cache / total.input * 100).toFixed(1) + '%' : '缓存占比未知或没有输入';
    const groups = new Map();
    const dimension = el('group').value;
    rows.forEach((row) => {
      const key = dimension === 'day' ? new Date(row.timestamp).toLocaleDateString('sv-SE') :
        dimension === 'session' ? row.sessionId : row[dimension];
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    });
    const ranked = [...groups].map(([key, values]) => ({ key, count: values.length, ...summary(values) }));
    ranked.sort((a, b) => dimension === 'day' ? b.key.localeCompare(a.key) : b.total - a.total);
    el('groups').replaceChildren();
    for (const group of ranked.slice(0, 50)) {
      const row = document.createElement('tr');
      [group.key, number(group.count), number(group.input), number(group.cache), number(group.output), number(group.total)].forEach((text) => {
        const td = document.createElement('td'); td.textContent = text; row.append(td);
      });
      el('groups').append(row);
    }
    el('count').textContent = `${number(rows.length)} 条有效响应计数 · ${new Set(rows.map((row) => row.sessionId)).size} 个会话 · 排行显示 ${Math.min(groups.size, 50)} / ${groups.size} 项` +
      (rows.length ? '' : ' · 当前范围没有有效计数，请扩大范围或清除筛选');
  }
  function options(id, values, title) {
    const select = el(id); select.replaceChildren();
    for (const value of ['', ...[...new Set(values)].sort()]) {
      const option = document.createElement('option'); option.value = value; option.textContent = value || title; select.append(option);
    }
  }
  async function scan() {
    if (busy) return;
    busy = true; el('scan').disabled = true; el('days').disabled = true;
    report = null; samples = []; el('results').hidden = true; el('diagnostics').hidden = true;
    status('正在只读统计本机用量…');
    try {
      const response = await window.historyApp.usage({ days: Number(el('days').value) });
      if (!response.ok) throw new Error(response.error);
      report = response.data; el('home').textContent = report.home;
      samples = report.sessions.flatMap((session) => session.samples.map((sample) => ({ ...sample, sessionId: session.id })));
      options('model', samples.map((row) => row.model), '全部模型');
      options('source', samples.map((row) => row.source), '全部来源');
      options('project', samples.map((row) => row.project), '全部项目');
      render(); el('warnings').replaceChildren();
      report.warnings.forEach((text) => { const li = document.createElement('li'); li.textContent = text; el('warnings').append(li); });
      el('diagnostics').hidden = !report.warnings.length;
      status(`分析完成：检查 ${report.scanned} / ${report.totalFiles} 个文件，去重 ${report.duplicates} 条，排除 ${report.foreignRecords} 条归属不符、${report.skipped} 条无效计数。`);
    } catch (error) { report = null; status(error.message, true); }
    finally { busy = false; el('scan').disabled = false; el('days').disabled = false; }
  }
  document.getElementById('tab-usage').addEventListener('click', async () => {
    try {
      const response = await window.historyApp.info();
      if (!response.ok) throw new Error(response.error);
      el('home').textContent = response.data.home;
      if (report && report.home !== response.data.home) { report = null; samples = []; el('results').hidden = true; el('diagnostics').hidden = true; status('目录已更换，请重新分析。'); }
    } catch (error) { status(error.message, true); }
  });
  el('scan').addEventListener('click', scan);
  el('days').addEventListener('change', () => { report = null; samples = []; el('results').hidden = true; el('diagnostics').hidden = true; status('时间范围已更换，请重新分析。'); });
  ['model', 'source', 'project', 'group'].forEach((id) => el(id).addEventListener('change', render));
})();
