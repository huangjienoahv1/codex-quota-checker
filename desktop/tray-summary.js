'use strict';

const SECOND_MS = 1000;
const localTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function validTime(ms) {
  return ms > 0 && Number.isFinite(new Date(ms).getTime());
}

function creditLine(result, now, schedule) {
  const summary = result.usage.rate_limit_reset_credits?.available_count;
  if (result.credits_error || !Array.isArray(result.credits?.credits)) {
    return Number.isSafeInteger(summary) && summary >= 0
      ? `重置卡 ${summary} 张 · 明细未获取` : '重置卡未获取';
  }
  const cards = result.credits.credits.filter((card) => card.status === 'available');
  const reported = result.credits.available_count ?? summary;
  const count = Number.isSafeInteger(reported) ? Math.max(reported, cards.length) : cards.length;
  const label = `重置卡 ${count} 张`;
  if (!count) return label;
  let earliest = Infinity;
  let incomplete = count > cards.length;
  for (const card of cards) {
    if (card.expires_at === null && card.canRedeem) continue;
    const expiry = typeof card.expires_at === 'number' ? card.expires_at * SECOND_MS : Date.parse(card.expires_at);
    if (validTime(expiry)) earliest = Math.min(earliest, expiry);
    else incomplete = true;
  }
  if (earliest <= now) return '有重置卡到期，请刷新核对张数';
  if (!Number.isFinite(earliest)) return label + (incomplete ? ' · 到期时间未知' : ' · 无到期限制');
  schedule(earliest);
  return `${label} · ${incomplete ? '已知最早' : '最早'} ${localTime.format(earliest)} 到期`;
}

/** 悬停和菜单共享同一份快照。到达截止时间只撤下旧值，不推断已经恢复。 */
function traySummary(result, windowLabel, now = Date.now()) {
  if (!result) return { lines: ['Codex 额度待查询'] };
  if (result.usage_error || !result.usage) return { lines: ['Codex 额度查询失败，请刷新'] };
  const lines = [`Codex · ${localTime.format(result.fetchedAt)} 采集`];
  let nextChange = Infinity;
  const schedule = (time) => { nextChange = Math.min(nextChange, time); };
  const limit = result.usage.rate_limit;
  for (const [win, fallback] of [[limit?.primary_window, '短期窗口'], [limit?.secondary_window, '长期窗口']]) {
    const label = windowLabel(win, fallback);
    if (!Number.isFinite(win?.used_percent)) {
      lines.push(label + (win == null ? '未提供' : '数据异常'));
      continue;
    }
    const reset = Number.isFinite(win.reset_at) ? win.reset_at * SECOND_MS :
      Number.isFinite(win.reset_after_seconds) ? result.fetchedAt + win.reset_after_seconds * SECOND_MS : null;
    const remaining = Math.max(0, Math.min(100, 100 - win.used_percent));
    const balance = `${label} 剩余 ${remaining.toFixed(0)}%`;
    if (!validTime(reset)) lines.push(balance + ' · 重置时间未知');
    else if (reset <= now) lines.push(label + '已到重置时间，请刷新');
    else {
      schedule(reset);
      lines.push(`${balance} · ${localTime.format(reset)} 重置`);
    }
  }
  lines.push(creditLine(result, now, schedule));
  return { lines, nextChange };
}

module.exports = { traySummary };
