'use strict';

/** 桌面和插件共用交互。只保留当前页面、当前身份下的一次统计摘要。 */
window.createProPanel = function createProPanel(run, historySetting) {
  const panel = document.getElementById('pro-panel');
  const el = (tag, parent, text = '', className = '') => {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = className;
    parent.append(node);
    return node;
  };
  const server = el('div', panel, '', 'pro-server');
  server.setAttribute('role', 'status');
  const estimate = el('div', panel, '', 'pro-estimate');
  estimate.setAttribute('role', 'status');
  const label = el('label', panel, '', 'pro-toggle');
  const toggle = el('input', label);
  toggle.type = 'checkbox';
  toggle.disabled = true;
  label.append('允许读取聊天历史估算 Pro 次数');
  const notice = el('div', panel, '', 'pro-warning');
  notice.setAttribute('role', 'alert');
  const box = el('div', panel);
  box.hidden = true;
  el('p', box, 'GPT-6 Pro 和 GPT-5.6 Sol Pro 合并计数。月初或周一只是估算起点，请按实际重置时间调整。', 'hint');
  const controls = el('div', box, '', 'pro-controls');
  const preset = el('select', el('label', controls, '估算方案'));
  const presets = [
    ['', '选择方案'], ['standard', 'Business Standard · 15 次/月', 15],
    ['premium', 'Business Premium · 50 次/周', 50], ['custom', '自定义'],
  ];
  for (const [key, title] of presets) el('option', preset, title).value = key;
  const since = el('input', el('label', controls, '起点（本地时间）'));
  since.type = 'datetime-local';
  const limit = el('input', el('label', controls, '周期总次数'));
  limit.type = 'number';
  limit.min = '1';
  limit.step = '1';
  const button = el('button', controls, '估算 Pro 次数', 'small');
  button.type = 'button';
  el('p', box, '点击后只读获取当前账号的普通、归档及项目聊天详情，仅在本机内存统计。删除、临时或共享聊天可能漏计。', 'hint');
  let scope = null, revision = 0, busy = false, summary = null, limits = null, cached = false;
  let enabled = false;
  const dateText = (time) => new Date(time).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  function updateControls() {
    const unavailable = !enabled || !scope || busy || toggle.disabled;
    box.hidden = !enabled || !scope;
    preset.disabled = since.disabled = unavailable;
    limit.disabled = unavailable || preset.value !== 'custom';
    button.disabled = unavailable || !preset.value;
    button.textContent = busy ? '正在统计…' : '估算 Pro 次数';
  }
  function clearEstimate() {
    revision++;
    summary = null;
    estimate.replaceChildren();
  }
  function choosePreset() {
    clearEstimate();
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    if (preset.value === 'premium') start.setDate(start.getDate() - (start.getDay() + 6) % 7);
    else start.setDate(1);
    since.value = new Date(start.getTime() - start.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    limit.value = presets[preset.selectedIndex]?.[2] ?? '';
    updateControls();
  }
  function showEstimate() {
    if (!summary) return;
    const { since, until, limit, used, scanned, remaining, warnings } = summary;
    estimate.replaceChildren();
    const balance = remaining == null || limits?.rows?.length ? '' : ' · 估算剩余 ' + remaining + ' / ' + limit + ' 次';
    el('strong', estimate, '识别到 ' + used + ' 轮 Pro 对话' + balance);
    el('div', estimate, dateText(since) + ' 至 ' + dateText(until) + ' · 已读 ' + scanned + ' 个会话 · 仅供估算', 'hint');
    if (warnings.length) el('div', estimate, '统计不完整，未计算余额。' + warnings.join('，'), 'pro-warning');
    if (used > limit) el('div', estimate, '识别次数超过设定上限，请核对周期和总次数。', 'pro-warning');
  }
  function showServer() {
    const rows = limits?.rows ?? [];
    const lines = rows.map((row) => {
      const time = row.resetAt;
      if (time != null && time <= Date.now()) return row.label + ' 已到重置时间，请刷新确认';
      const state = row.exhausted ? '额度已耗尽' : row.remaining != null ? '剩余 ' + row.remaining + ' 次' : '使用受限';
      return row.label + ' ' + state + (time == null ? '' : ' · ' + dateText(time) + ' 重置');
    });
    if (limits?.warning) lines.push(limits.warning);
    const text = (cached ? '上次查询 · ' : '') + (lines.join('\n') || '接口未提供 Pro 剩余次数，也未返回 Pro 限制提示。');
    if (server.textContent !== text) server.textContent = text;
    server.classList.toggle('pro-warning', Boolean(limits?.warning || rows.some((row) => row.exhausted || row.remaining == null)));
  }
  async function syncSetting(value) {
    toggle.disabled = true;
    notice.textContent = '';
    if (value === false) {
      preset.value = '';
      choosePreset();
      box.hidden = true;
    }
    try {
      enabled = (await historySetting(value)) === true;
      toggle.checked = enabled;
    } catch (error) {
      toggle.checked = enabled;
      notice.textContent = '历史读取设置未生效，请重试。' + error.message;
    } finally {
      toggle.disabled = false;
      updateControls();
    }
  }
  toggle.addEventListener('change', () => syncSetting(toggle.checked));
  void syncSetting();
  preset.addEventListener('change', choosePreset);
  since.addEventListener('input', clearEstimate);
  limit.addEventListener('input', clearEstimate);
  button.addEventListener('click', async () => {
    if (!enabled || toggle.disabled || !scope || busy || !preset.value) return;
    clearEstimate();
    const start = new Date(since.value).getTime();
    if (!Number.isFinite(start) || !Number.isSafeInteger(limit.valueAsNumber) || limit.valueAsNumber < 1) {
      estimate.textContent = '请填写有效的起点和周期总次数。';
      return;
    }
    const current = revision;
    busy = true;
    updateControls();
    estimate.textContent = '正在读取聊天历史，最长约两分钟…';
    try {
      const response = await run(scope, { since: start, limit: limit.valueAsNumber });
      if (current !== revision) return;
      if (!response?.ok) throw new Error(response?.error || '未收到统计结果。');
      summary = response.data;
      showEstimate();
    } catch (error) {
      if (current === revision) estimate.textContent = '估算失败，请核对登录和网络。' + error.message;
    } finally {
      busy = false;
      updateControls();
    }
  });
  return {
    update(next, data, isCached = false) {
      if (scope !== next) {
        scope = next;
        preset.value = '';
        choosePreset();
      }
      limits = data;
      cached = isCached;
      panel.hidden = !scope && !data;
      updateControls();
      showServer();
      showEstimate();
    },
    tick() { if (limits?.rows?.length) showServer(); },
  };
};
