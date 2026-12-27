'use strict';

const SECOND_MS = 1000;
const MINUTE_SECONDS = 60;
const HOUR_SECONDS = 3600;
const DAY_SECONDS = 86400;
const EXPIRING_SOON_MS = DAY_SECONDS * SECOND_MS;
const LOW_REMAINING_PERCENT = 10;
const MEDIUM_REMAINING_PERCENT = 30;
const PLAN_NAMES = { free: 'Free', prolite: 'Pro Lite', plus: 'Plus', pro: 'Pro', team: 'Team', business: 'Business', enterprise: 'Enterprise' };
const CARD_AVAILABLE = 'available';
const FULL_RESET_TITLE = 'Full reset (Weekly + 5 hr)';
const EXTRA_QUOTA_TITLE = '模型专属额度';
let loading = false;
let resetting = false;
let result = null;
let countdowns = [];
let paceWindows = [];
const element = (id) => document.getElementById(id);
const proPanel = window.createProPanel((key, options) => window.quotaApp.estimatePro(key, options));

/** 本地时间显示；时刻缺失时明确显示未知，不推测到期时间。 */
function dateText(ms) {
  if (!Number.isFinite(ms)) return '时间未知';
  return new Date(ms).toLocaleString('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

/** 每秒更新真实截止时刻的剩余时间，不把倒计时结束当成配额已经恢复。 */
function duration(ms) {
  const seconds = Math.max(0, Math.floor(ms / SECOND_MS));
  const days = Math.floor(seconds / DAY_SECONDS);
  const hours = Math.floor(seconds % DAY_SECONDS / HOUR_SECONDS);
  const minutes = Math.floor(seconds % HOUR_SECONDS / MINUTE_SECONDS);
  if (days) return `${days}天${hours}小时后`;
  if (hours) return `${hours}小时${minutes}分钟后`;
  if (minutes) return `${minutes}分钟后`;
  return `${seconds}秒后`;
}

/** 从接口的绝对时刻或采集时间推导重置时刻，仅用于倒计时。 */
function resetTime(win) {
  if (Number.isFinite(win.reset_at)) return win.reset_at * SECOND_MS;
  if (Number.isFinite(win.reset_after_seconds)) return result.fetchedAt + win.reset_after_seconds * SECOND_MS;
  return null;
}

/** 窗口名称仅取接口实际时长；字段缺失时不猜套餐规则。 */
function windowLabel(win, fallback) {
  const seconds = win?.limit_window_seconds;
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return fallback;
  const day = 86400, hour = 3600, minute = 60;
  const duration = seconds % day === 0 ? (seconds / day === 7 ? '每周' : seconds / day + ' 天') :
    seconds % hour === 0 ? seconds / hour + ' 小时' : seconds % minute === 0 ? seconds / minute + ' 分钟' : seconds + ' 秒';
  return duration + '窗口';
}

/** 节奏始终使用采集时的数值，倒计时变化不会让旧额度看起来自动恢复。 */
function renderPace(target, win) {
  target.hidden = !win;
  const pace = QuotaPace.measure(win, result?.fetchedAt);
  target.dataset.state = pace?.state || 'unknown';
  target.title = '按本次采集用量与接口窗口时长线性比较；差值在 5 个百分点内视为接近，仅供安排用量，不预测实际耗尽时间。';
  if (!pace) { target.textContent = '使用节奏暂不可用（窗口时长或重置时间缺失、异常）'; return; }
  if (pace.state === 'expired') { target.textContent = '已到重置时间，请刷新后查看使用节奏'; return; }
  const difference = Math.abs(pace.difference).toFixed(1);
  target.textContent = (pace.state === 'ahead' ? `消耗快于时间进度 ${difference} 个百分点` :
    pace.state === 'behind' ? `消耗慢于时间进度 ${difference} 个百分点` : '消耗与时间进度接近') +
    ` · 采集时窗口已过 ${pace.elapsedPercent.toFixed(1)}%`;
}

/** 预测只作参考，超过预计时刻后需重新采集。 */
function renderForecast(target, forecast) {
  if (!forecast) {
    target.textContent = '暂无预测 · 需同周期至少 3 次采集，跨度 10 分钟且消耗 ≥ 2 个百分点';
    return;
  }
  const now = Date.now();
  if (now >= forecast.resetAt || (forecast.depletionAt && now >= forecast.depletionAt)) {
    target.textContent = now >= forecast.resetAt ? '已到重置时间，请刷新确认' : '已到预计耗尽时间，请刷新确认';
    return;
  }
  const estimate = forecast.depletionAt ? '预计 ' + dateText(forecast.depletionAt) + ' 耗尽' : '预计重置前不会耗尽';
  target.textContent = estimate + ` · 按近 ${forecast.spanMinutes} 分钟的 ${forecast.samples} 次采集估算`;
}

/** 渲染额度窗口：进度条和大号数字都表示剩余百分比。 */
function renderWindow(id, win) {
  const root = typeof id === 'string' ? element(id) : id;
  if (id === 'primary' || id === 'secondary') {
    root.querySelector('h2').textContent = windowLabel(win, id === 'primary' ? '短期窗口' : '长期窗口');
    root.querySelector('.bar').setAttribute('aria-label', root.querySelector('h2').textContent + '剩余额度');
  }
  const known = win && Number.isFinite(win.used_percent);
  const used = known ? Math.min(100, Math.max(0, win.used_percent)) : null;
  const remaining = known ? 100 - used : null;
  root.querySelector('.percent').textContent = known ? `${remaining.toFixed(0)}%` : '—';
  root.querySelector('.used').textContent = known ? `已用 ${used.toFixed(0)}%` : win == null ? '接口未提供该窗口' : '窗口数据异常';
  root.querySelector('.fill').style.width = known ? `${remaining}%` : '0%';
  root.style.setProperty('--window-color', known && remaining <= LOW_REMAINING_PERCENT ? 'var(--red)' : known && remaining <= MEDIUM_REMAINING_PERCENT ? 'var(--amber)' : 'var(--accent)');
  const bar = root.querySelector('.bar');
  if (known) bar.setAttribute('aria-valuenow', remaining.toFixed(0));
  else bar.removeAttribute('aria-valuenow');
  const reset = known ? resetTime(win) : null;
  root.querySelector('.reset').textContent = reset !== null ? `${dateText(reset)} 重置` : '重置时间未知';
  root.querySelector('.countdown').textContent = '—';
  if (reset !== null) countdowns.push({ element: root.querySelector('.countdown'), time: reset });
  let pace = root.querySelector('.pace');
  if (!pace) { pace = document.createElement('p'); pace.className = 'hint pace'; root.append(pace); }
  renderPace(pace, win);
  let forecast;
  if (id === 'primary' || id === 'secondary') {
    forecast = root.querySelector('.forecast');
    if (!forecast) { forecast = document.createElement('p'); forecast.className = 'hint forecast'; root.append(forecast); }
    forecast.hidden = !known || remaining <= 0 || !Number.isFinite(reset) || !win.limit_window_seconds ||
      !result?.forecast || reset <= result.fetchedAt;
    if (!forecast.hidden) renderForecast(forecast, result.forecast?.[id]);
  }
  if (win) paceWindows.push({ element: pace, win, forecast, id });
}

/** 可选模型额度逐窗口校验；坏数据明确提示，不影响通用额度与有效的其他窗口。 */
function renderExtraQuota(data) {
  const section = element('extra-quota');
  const list = element('extra-quota-windows');
  const warning = element('extra-quota-warning');
  list.replaceChildren(); warning.hidden = true; section.hidden = true;
  const limits = data?.additional_rate_limits;
  if (limits == null) return;
  let malformed = !Array.isArray(limits);
  if (Array.isArray(limits)) limits.forEach((limit) => {
    if (!limit || !limit.rate_limit || typeof limit.rate_limit !== 'object') { malformed = true; return; }
    const name = [limit.limit_name, limit.metered_feature].find((value) => typeof value === 'string' && value.trim()) || EXTRA_QUOTA_TITLE;
    let found = false;
    [['primary_window', '短期窗口'], ['secondary_window', '长期窗口']].forEach(([key, label]) => {
      const win = limit.rate_limit[key];
      if (win == null) return;
      found = true;
      if (!Number.isFinite(win.used_percent)) { malformed = true; return; }
      const row = element('primary').cloneNode(true);
      row.removeAttribute('id');
      row.querySelector('h2').textContent = `${name} · ${windowLabel(win, label)}`;
      row.querySelector('.bar').setAttribute('aria-label', `${name} ${windowLabel(win, label)}剩余额度`);
      list.append(row); renderWindow(row, win);
    });
    if (!found) malformed = true;
  });
  if (malformed) {
    warning.textContent = '部分模型额度结构未识别，未统计这些窗口；请在官方用量页核对。';
    warning.hidden = false;
  }
  section.hidden = !list.children.length && !malformed;
}

/** 显示 ChatGPT 剩余次数，不将独立功能额度并入 Codex 百分比。 */
function renderFeatureLimits(data) {
  if (data) {
    proPanel.update(data.identityKey || null, data.proLimits || { warning: data.features_error || '未获取到模型限制。' });
  } else {
    element('pro-panel').hidden = true;
  }
  const list = element('feature-quota-rows'); list.replaceChildren();
  element('feature-quota-status').textContent = !data ? '等待查询' : data.features_error
    ? '获取失败：' + data.features_error : '以接口实际返回的剩余次数为准';
  for (const feature of data?.features || []) {
    const row = document.createElement('article'); row.className = 'quota-card';
    const title = document.createElement('h2'); title.textContent = feature.label;
    const count = document.createElement('strong'); count.className = 'percent';
    count.textContent = feature.remaining === null ? '—' : String(feature.remaining);
    const unit = document.createElement('p'); unit.className = 'hint';
    unit.textContent = feature.remaining === null ? '接口未提供剩余次数' : '剩余次数';
    const reset = document.createElement('div'); reset.className = 'reset';
    reset.textContent = feature.resetAt === null ? '重置时间未提供' : dateText(feature.resetAt) + ' 重置';
    const countdown = document.createElement('div'); countdown.className = 'countdown';
    row.append(title, count, unit, reset, countdown);
    if (Number.isFinite(feature.resetAt)) countdowns.push({ element: countdown, time: feature.resetAt });
    if (feature.error) { const warning = document.createElement('p'); warning.className = 'hint'; warning.textContent = feature.error; row.append(warning); }
    list.append(row);
  }
}

function resetStatus(message, success = false) {
  const node = element('reset-status');
  node.textContent = message;
  node.hidden = !message;
  node.classList.toggle('success', success);
}

async function resetCredit(identity, cardId, mode) {
  if (resetting || loading || result?.identityKey !== identity) return;
  resetting = true;
  element('cards').querySelectorAll('button').forEach((button) => { button.disabled = true; });
  element('refresh').disabled = true;
  resetStatus(mode === 'cancel' ? '正在取消自动用卡…' : '正在核对账号和卡片…');
  try {
    const reply = await window.quotaApp.resetCredit(identity, cardId, mode);
    if (result?.identityKey === identity) result.armedCreditId = reply.armedCreditId;
    resetStatus(reply.message, reply.success);
  } catch {
    resetStatus('未收到用卡结果，请刷新并核对官方用量，勿重复操作。');
  } finally {
    resetting = false;
    element('refresh').disabled = loading;
    if (!loading && result?.credits && !result.usage_error) { renderCredits(); tick(); }
  }
}

function creditActions(card) {
  const actions = document.createElement('div');
  actions.className = 'ticket-actions';
  if (!card.canRedeem) {
    actions.classList.add('hint');
    actions.textContent = '仅查看';
    return actions;
  }
  const { identityKey, armedCreditId } = result;
  const armed = armedCreditId === card.id;
  const action = (mode, label, style) => {
    const button = document.createElement('button');
    button.className = style;
    button.textContent = label;
    button.disabled = resetting || Boolean(armedCreditId && !armed);
    button.addEventListener('click', () => resetCredit(identityKey, card.id, mode));
    actions.append(button);
  };
  if (armed) action('cancel', '已预约 · 取消自动用卡', 'small armed');
  else action('schedule', '周额度耗尽时使用', 'small');
  action('manual', '立即使用', '');
  return actions;
}

/** 重置卡独立失败时显示真实错误和已知汇总；不把明细失败展示成没有卡片。 */
function renderCredits() {
  countdowns = countdowns.filter((item) => !item.row);
  const list = element('cards');
  list.replaceChildren();
  if (result.credits_error || !result.credits) {
    const count = result.usage?.rate_limit_reset_credits?.available_count;
    element('card-count').textContent = Number.isFinite(count) ? `可用 ${count} 张 · 明细获取失败` : '获取失败';
    const error = document.createElement('div');
    error.className = 'message error';
    error.textContent = result.credits_error || '未获取到重置卡明细。';
    list.append(error);
    return;
  }
  const cards = result.credits.credits.filter((card) => card.status === CARD_AVAILABLE)
    .map((card) => ({ ...card, expiresMs: Date.parse(card.expires_at) }))
    .sort((a, b) => (Number.isFinite(a.expiresMs) ? a.expiresMs : Infinity) - (Number.isFinite(b.expiresMs) ? b.expiresMs : Infinity));
  const knownCount = result.credits.available_count;
  const count = Number.isSafeInteger(knownCount) && knownCount >= cards.length ? knownCount : cards.length;
  element('card-count').textContent = `可用 ${count} 张`;
  if (count > cards.length) {
    const note = document.createElement('p'); note.className = 'hint'; note.textContent = `接口仅提供 ${cards.length} 张明细，总数以官方汇总为准。`; list.append(note);
  }
  if (!cards.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = count ? '接口未提供可展示的卡片明细' : '当前没有可用重置卡';
    list.append(empty);
  }
  cards.forEach((card) => {
    const row = element('card-template').content.firstElementChild.cloneNode(true);
    const fullReset = card.title === FULL_RESET_TITLE || card.title === '完全重置（每周 + 5 小时）';
    row.querySelector('.ticket-name strong').textContent = fullReset ? '完全重置' : card.title || '重置卡';
    row.querySelector('.ticket-name span').textContent = fullReset ? '每周 + 5 小时' : '可用重置卡';
    row.querySelector('.expiry').textContent = Number.isFinite(card.expiresMs) ? `${dateText(card.expiresMs)} 到期` : '到期时间未知';
    const countdown = row.querySelector('.ticket-countdown');
    countdown.textContent = '时间未知';
    if (card.expires_at === null && card.canRedeem) {
      row.querySelector('.expiry').textContent = '无到期限制';
      countdown.hidden = true;
    }
    row.append(creditActions(card));
    if (Number.isFinite(card.expiresMs)) countdowns.push({ element: countdown, time: card.expiresMs, row });
    list.append(row);
  });
}

/** 更新倒计时和即将到期提示，卡片有效性仍以本次官方接口结果为准。 */
function tick() {
  proPanel.tick();
  paceWindows.forEach((item) => {
    renderPace(item.element, item.win);
    if (item.forecast && !item.forecast.hidden) renderForecast(item.forecast, result.forecast?.[item.id]);
  });
  countdowns.forEach((item) => {
    const remaining = item.time - Date.now();
    item.element.textContent = remaining > 0 ? duration(remaining) : item.row ? '已到期 · 请刷新确认' : '已到重置时间 · 请刷新';
    if (item.row) {
      const soon = remaining > 0 && remaining <= EXPIRING_SOON_MS;
      item.row.classList.toggle('soon', soon);
      item.row.classList.toggle('expired', remaining <= 0);
      if (remaining <= 0) item.row.querySelectorAll('button:not(.armed)').forEach((button) => { button.disabled = true; });
      if (soon) item.element.textContent = `即将到期 · ${duration(remaining)}`;
    }
  });
}

/** 刷新时清理旧身份与数据；查询失败只显示真实错误，不残留上个账号信息。 */
async function refresh(snapshot = null) {
  if (loading) return;
  loading = true;
  result = null;
  countdowns = [];
  paceWindows = [];
  element('refresh').disabled = true;
  element('refresh').querySelector('span').textContent = '查询中…';
  element('error').hidden = true;
  element('notice').hidden = true;
  element('email').textContent = '正在读取账号…';
  element('plan').hidden = true;
  element('updated').textContent = '查询中';
  renderWindow('primary', null);
  renderWindow('secondary', null);
  renderExtraQuota(null);
  renderFeatureLimits(null);
  element('card-count').textContent = '等待查询';
  element('cards').replaceChildren();
  window.dispatchEvent(new CustomEvent('quota-activity', { detail: null }));
  try {
    result = snapshot || await window.quotaApp.refresh();
    if (result.resetNotice) resetStatus(result.resetNotice);
    else if (!resetting) resetStatus('');
    window.dispatchEvent(new CustomEvent('quota-activity', { detail: result }));
    if (result.usage_error) throw new Error(result.usage_error);
    const data = result.usage;
    if (!data.rate_limit.primary_window && !data.rate_limit.secondary_window) {
      element('notice').textContent = '接口未提供百分比窗口，请前往官方用量页核对；不据此推断无限额度。';
      element('notice').hidden = false;
    }
    element('email').textContent = data.email || '账号邮箱未提供';
    element('plan').textContent = PLAN_NAMES[data.plan_type] || data.plan_type || '未知计划';
    element('plan').hidden = false;
    element('updated').textContent = `更新于 ${new Date(result.fetchedAt).toLocaleTimeString('zh-CN', { hour12: false })}`;
    renderWindow('primary', data.rate_limit.primary_window);
    renderWindow('secondary', data.rate_limit.secondary_window);
    renderExtraQuota(data);
    renderFeatureLimits(result);
    if (data.rate_limit.limit_reached) {
      element('notice').textContent = '当前限额已用尽，请等待重置或前往官方用量页查看。';
      element('notice').hidden = false;
    }
    renderCredits();
    const notices = [!element('notice').hidden ? element('notice').textContent : '', result.source_notice, result.monitor_error, result.account_record_error, result.forecast_error].filter(Boolean);
    if (notices.length) { element('notice').textContent = notices.join('\n'); element('notice').hidden = false; }
    tick();
    element('status').textContent = (result.source === 'app-server' ? '官方 App Server' : '原 HTTP 查询') + ' · 查询快照仅保存在本机 · 额度以本次查询结果为准';
  } catch (error) {
    element('error').textContent = error.message;
    element('error').hidden = false;
    const notices = [result?.source_notice, result?.account_record_error].filter(Boolean);
    if (notices.length) { element('notice').textContent = notices.join('\n'); element('notice').hidden = false; }
    element('email').textContent = '未能获取账号信息';
    element('updated').textContent = '查询失败';
    element('feature-quota-status').textContent = '未能完成查询，请刷新';
    proPanel.update(null, null);
    element('card-count').textContent = '未查询';
    element('status').textContent = '请处理上方提示后重新刷新';
  } finally {
    loading = false;
    element('refresh').disabled = resetting;
    element('refresh').querySelector('span').textContent = '刷新额度';
  }
}

element('refresh').addEventListener('click', () => refresh());
element('open-usage').addEventListener('click', async () => {
  try { await window.quotaApp.openUsage(); }
  catch (error) {
    element('error').textContent = `打开官方用量页失败：${error.message}`;
    element('error').hidden = false;
  }
});
window.quotaApp.onUpdate((snapshot) => { if (!loading) void refresh(snapshot); });
setInterval(tick, SECOND_MS);
refresh();
