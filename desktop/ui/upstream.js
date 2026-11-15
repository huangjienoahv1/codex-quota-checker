'use strict';

/** 官方统计与本地核对独立显示，缺失字段不能显示为零或替代订阅额度。 */
(() => {
  const el = (id) => document.getElementById(id);
  const MAX_DAYS = 366;
  const number = (value) => Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString('zh-CN') : '未提供';
  const metrics = { lifetimeTokens: '累计 token', peakDailyTokens: '单日最高 token', longestRunningTurnSec: '最长任务（秒）', currentStreakDays: '当前连续使用（天）', longestStreakDays: '最长连续使用（天）' };
  const node = (tag, text, className = '') => {
    const item = document.createElement(tag); item.textContent = text; item.className = className; return item;
  };
  window.addEventListener('quota-activity', ({ detail: result }) => {
    const summary = el('official-activity-summary'), rows = el('official-activity-rows');
    summary.replaceChildren(); rows.replaceChildren(); el('official-activity-days').hidden = true;
    if (!result) { el('official-activity-status').textContent = '正在查询官方统计…'; return; }
    const activity = result.activity;
    el('official-activity-status').textContent = activity ? '采集于 ' + new Date(result.fetchedAt).toLocaleString('zh-CN') :
      '未获取：' + (result.activity_error || result.usage_error || '接口未提供统计');
    if (!activity) return;
    for (const [key, title] of Object.entries(metrics)) {
      const card = node('article', '', 'quota-card');
      card.append(node('h3', title), node('strong', number(activity.summary[key]))); summary.append(card);
    }
    const days = activity.dailyUsageBuckets;
    if (days === null) { el('official-activity-status').textContent += ' · 接口未提供每日明细'; return; }
    for (const day of [...days].sort((a, b) => b.startDate.localeCompare(a.startDate)).slice(0, MAX_DAYS)) {
      const row = node('tr', ''); row.append(node('td', day.startDate), node('td', number(day.tokens))); rows.append(row);
    }
    el('official-activity-days').hidden = false;
    el('official-activity-count').textContent = days.length ? `共 ${days.length} 天，显示最近 ${Math.min(days.length, MAX_DAYS)} 天。` : '官方返回了空的每日明细。';
  });

  let busy = false, revision = 0;
  const run = el('ccusage-run'), range = el('ccusage-days'), status = el('ccusage-status');
  const invalidate = () => {
    revision++; el('ccusage-results').hidden = true; el('ccusage-rows').replaceChildren();
    status.textContent = '目录或日期范围已改变，请重新运行 ccusage 核对。'; status.classList.remove('error');
  };
  range.addEventListener('change', invalidate);
  window.addEventListener('history-source-changed', invalidate);
  run.addEventListener('click', async () => {
    if (busy) return;
    busy = true; run.disabled = true; range.disabled = true;
    const request = ++revision;
    status.textContent = '正在离线运行 ccusage，最多等待一分钟…'; status.classList.remove('error'); el('ccusage-results').hidden = true;
    try {
      const response = await window.historyApp.ccusage({ days: Number(range.value) });
      if (request !== revision) return;
      if (!response.ok) throw new Error(response.error);
      const data = response.data, root = el('ccusage-rows'); root.replaceChildren();
      for (const item of [{ date: '合计', ...data.totals }, ...data.rows]) {
        const row = node('tr', '');
        for (const value of [item.date, ...['inputTokens', 'cacheReadTokens', 'outputTokens', 'totalTokens'].map((key) => number(item[key]))]) row.append(node('td', value));
        root.append(row);
      }
      el('ccusage-results').hidden = false;
      status.textContent = `ccusage v${data.version} 已完成 · ${data.home} · 共 ${data.totalRows} 天，展示最近 ${data.rows.length} 天；合计覆盖所选完整范围。该结果未套用上方模型、来源或项目筛选。`;
    } catch (error) {
      if (request === revision) { status.textContent = '核对失败：' + error.message; status.classList.add('error'); }
    } finally { busy = false; run.disabled = false; range.disabled = false; }
  });
})();
