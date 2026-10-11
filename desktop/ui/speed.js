'use strict';

/** 只展示主进程返回的数值与元数据；会话内容始终使用 textContent。 */
(() => {
  const PAGE_SIZE = 100;
  const el = (id) => document.getElementById(id);
  const number = (value, digits = 0) => value === null ? '—' : value.toLocaleString('zh-CN', { maximumFractionDigits: digits });
  let report = null;
  let samples = [];
  let shown = PAGE_SIZE;
  let busy = false;

  async function call(name, ...args) {
    const response = await window.historyApp[name](...args);
    if (!response.ok) throw new Error(response.error);
    return response.data;
  }

  function message(text, error = false) {
    el('speed-message').textContent = text;
    el('speed-message').classList.toggle('error', error);
    el('speed-message').hidden = !text;
  }

  function summarize(rows) {
    const output = rows.reduce((sum, row) => sum + row.outputTokens, 0);
    const seconds = rows.reduce((sum, row) => sum + row.seconds, 0);
    const nonReasoning = rows.some((row) => row.nonReasoningTokens === null) ? null :
      rows.reduce((sum, row) => sum + row.nonReasoningTokens, 0);
    return { output, seconds, speed: seconds ? output / seconds : null,
      nonReasoningSpeed: seconds && nonReasoning !== null ? nonReasoning / seconds : null };
  }

  function cell(row, text) { const td = document.createElement('td'); td.textContent = text; row.append(td); }

  function render() {
    if (!report) return;
    const model = el('speed-model').value;
    const effort = el('speed-effort').value;
    const source = el('speed-source').value;
    const session = el('speed-session').value;
    const rows = samples.filter((row) => (!model || row.model === model) && (!effort || row.effort === effort) &&
      (!source || row.source === source) && (!session || row.sessionId === session));
    const summary = summarize(rows);
    el('speed-results').hidden = false;
    el('speed-total').textContent = number(summary.speed, 2);
    el('speed-non-reasoning').textContent = number(summary.nonReasoningSpeed, 2);
    el('speed-tokens').textContent = number(summary.output);
    el('speed-duration').textContent = number(summary.seconds, 2) + ' 秒';
    el('speed-count').textContent = `${number(rows.length)} 个请求样本 · ${new Set(rows.map((row) => row.sessionId)).size} 个会话`;
    const grouped = new Map();
    rows.forEach((row) => {
      const key = JSON.stringify([row.model, row.effort]);
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(row);
    });
    const groups = el('speed-groups'); groups.replaceChildren();
    for (const list of grouped.values()) {
      const stats = summarize(list);
      const row = document.createElement('tr');
      [list[0].model, list[0].effort, number(list.length), number(stats.output), number(stats.seconds, 2),
        number(stats.speed, 2), number(stats.nonReasoningSpeed, 2)].forEach((text) => cell(row, text));
      groups.append(row);
    }
    const details = el('speed-samples'); details.replaceChildren();
    rows.slice(0, shown).forEach((sample) => {
      const row = document.createElement('tr');
      [new Date(sample.timestamp).toLocaleString('zh-CN'), sample.model + ' / ' + sample.effort,
        sample.source, number(sample.outputTokens), number(sample.reasoningTokens), number(sample.seconds, 3),
        number(sample.tokensPerSecond, 2), sample.sessionId].forEach((text) => cell(row, text));
      details.append(row);
    });
    el('speed-more').hidden = rows.length <= shown;
    el('speed-empty').hidden = rows.length > 0;
  }

  function options(id, values, all) {
    const select = el(id);
    const previous = select.value;
    select.replaceChildren();
    const first = document.createElement('option'); first.value = ''; first.textContent = all; select.append(first);
    values.forEach(([value, label]) => {
      const option = document.createElement('option'); option.value = value; option.textContent = label; select.append(option);
    });
    if (values.some(([value]) => value === previous)) select.value = previous;
  }

  async function scan() {
    if (busy) return;
    busy = true;
    el('speed-scan').disabled = true; el('speed-days').disabled = true;
    // 刷新失败时不继续把旧结果显示为本次统计。
    report = null; samples = []; el('speed-results').hidden = true; el('speed-diagnostics').hidden = true;
    message('正在只读分析本地会话，请稍候…');
    try {
      report = await call('speed', { days: Number(el('speed-days').value) });
      el('speed-home').textContent = report.home;
      samples = report.sessions.flatMap((session) => session.samples.map((sample) => ({ ...sample, sessionId: session.id })));
      samples.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      options('speed-model', [...new Set(samples.map((row) => row.model))].sort().map((model) => [model, model]), '全部模型');
      options('speed-effort', [...new Set(samples.map((row) => row.effort))].sort().map((effort) => [effort, effort]), '全部推理档位');
      options('speed-source', [...new Set(samples.map((row) => row.source))].sort().map((source) => [source, source]), '全部来源');
      options('speed-session', report.sessions.map((session) => [session.id, session.id + ' · ' + session.file]), '全部会话');
      shown = PAGE_SIZE; render();
      const warnings = el('speed-warnings'); warnings.replaceChildren();
      report.warnings.forEach((text) => { const item = document.createElement('li'); item.textContent = text; warnings.append(item); });
      el('speed-diagnostics').hidden = !report.warnings.length;
      message(`分析完成 · 检查 ${report.scanned} / ${report.totalFiles} 个文件（${report.cachedFiles} 个复用内存结果）` +
        ` · 去重 ${report.duplicates} 条用量记录 · 排除 ${report.foreignRecords} 条归属不符记录、${report.skipped} 个无效样本` +
        ` · ${new Date(report.fetchedAt).toLocaleString('zh-CN')}`);
    } catch (error) { report = null; samples = []; message(error.message, true); }
    finally { busy = false; el('speed-scan').disabled = false; el('speed-days').disabled = false; }
  }

  el('tab-speed').addEventListener('click', async () => {
    try {
      const info = await call('info');
      el('speed-home').textContent = info.home;
      if (report && report.home !== info.home) { report = null; samples = []; el('speed-results').hidden = true; el('speed-diagnostics').hidden = true; message('数据目录已更换，请重新分析。'); }
    } catch (error) { message(error.message, true); }
  });
  el('speed-scan').addEventListener('click', scan);
  el('speed-days').addEventListener('change', () => {
    report = null; samples = []; el('speed-results').hidden = true; el('speed-diagnostics').hidden = true;
    message('时间范围已更换，请点击“分析输出速度”。');
  });
  ['speed-model', 'speed-effort', 'speed-source', 'speed-session'].forEach((id) => el(id).addEventListener('change', () => { shown = PAGE_SIZE; render(); }));
  el('speed-more').addEventListener('click', () => { shown += PAGE_SIZE; render(); });
})();
