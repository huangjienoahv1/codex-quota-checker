'use strict';

(() => {
  const REFRESH_MS = 5 * 60000;
  const STALE_MS = 10 * 60000;
  const el = (id) => document.getElementById('service-' + id);
  const time = (value) => value === null ? '未提供' : new Date(value).toLocaleString('zh-CN', { hour12: false });
  let busy = false, snapshot = null, lastAttempt = 0;
  function badge(text, state) {
    const span = document.createElement('span'); span.className = 'service-badge'; span.textContent = text;
    span.dataset.level = state === 'operational' || state === 'none' ? 'ok' :
      ['major', 'critical', 'major_outage'].includes(state) ? 'error' :
        ['minor', 'maintenance', 'degraded_performance', 'partial_outage', 'under_maintenance'].includes(state) ? 'warning' : 'unknown';
    return span;
  }
  function render(data) {
    el('summary').replaceChildren(badge('OpenAI 整体：' + data.label, data.indicator));
    el('components').replaceChildren();
    for (const item of data.components) el('components').append(badge(item.name + '：' + item.label, item.status));
    if (!data.components.length) el('components').textContent = '接口未提供可识别的 Codex 组件，状态未知。';
    el('events').replaceChildren();
    el('events-title').textContent = `官方当前事件（全部服务）：${data.incidentCount} 项`;
    for (const item of data.incidents) {
      const article = document.createElement('article');
      const title = document.createElement('strong'); title.textContent = item.label + ' · ' + item.name;
      const body = document.createElement('p'); body.textContent = item.body || '官方未提供事件详情，请打开官网查看。';
      const updated = document.createElement('p'); updated.className = 'hint'; updated.textContent = '事件更新：' + time(item.updatedAt);
      article.append(title, body, updated); el('events').append(article);
    }
    if (!data.incidentCount) el('events').textContent = '本次接口未返回进行中的事件。';
    if (data.incidentCount > data.incidents.length) {
      const more = document.createElement('p'); more.textContent = '仅展示前 ' + data.incidents.length + ' 项，其余请查看官网。'; el('events').append(more);
    }
    el('updated').textContent = '采集：' + time(data.fetchedAt) + ' · 官方更新：' + time(data.updatedAt);
  }
  async function refresh() {
    if (busy) return;
    busy = true; lastAttempt = Date.now(); el('refresh').disabled = true;
    el('message').textContent = '正在读取官方状态…'; el('message').classList.remove('error');
    try {
      const result = await window.quotaApp.serviceStatus();
      if (!result.ok) throw new Error(result.error);
      snapshot = result.data; render(snapshot); el('card').classList.remove('service-stale');
      el('message').textContent = '显示官方最近采集结果；不代表当前账号或网络一定可用。';
    } catch (error) {
      el('card').classList.add('service-stale'); el('message').classList.add('error');
      el('message').textContent = '查询失败：' + error.message + (snapshot ? '。下方保留上次结果，不能作为当前状态。' : '。当前状态未知。');
      if (!snapshot) el('summary').replaceChildren(badge('OpenAI 整体：状态未知', 'unknown'));
    } finally { busy = false; el('refresh').disabled = false; }
  }
  function automatic() {
    if (snapshot && Date.now() - snapshot.fetchedAt > STALE_MS && !busy) {
      el('card').classList.add('service-stale');
      if (!el('message').classList.contains('error')) el('message').textContent = '上次采集已超过 10 分钟，结果已过期，请刷新。';
    }
    if (!document.hidden && !document.getElementById('quota-panel').hidden && Date.now() - lastAttempt >= REFRESH_MS) void refresh();
  }
  el('refresh').addEventListener('click', refresh);
  el('open').addEventListener('click', async () => {
    try { await window.quotaApp.openStatus(); }
    catch (error) { el('message').textContent = '打开官方状态页失败：' + error.message; }
  });
  document.addEventListener('visibilitychange', automatic);
  document.getElementById('tab-quota').addEventListener('click', automatic);
  setInterval(automatic, 30000);
  void refresh();
})();
