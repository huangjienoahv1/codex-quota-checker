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

/** 悬停、菜单和小面板共用截止时间。面板只接收展示字段。 */
function traySummary(result, windowLabel, now = Date.now()) {
  if (!result || result.usage_error || !result.usage) {
    const message = result ? 'Codex 额度查询失败，请刷新' : 'Codex 额度待查询';
    return { lines: [message], panel: { message } };
  }
  const lines = [`Codex · ${localTime.format(result.fetchedAt)} 采集`];
  const panel = { fetchedAt: result.fetchedAt, windows: [] };
  const forecasts = [];
  let nextChange = Infinity;
  let percent = null;
  let expired = false;
  const schedule = (time) => { nextChange = Math.min(nextChange, time); };
  const limit = result.usage.rate_limit;
  for (const [key, fallback] of [['primary', '短期窗口'], ['secondary', '长期窗口']]) {
    const win = limit?.[key + '_window'];
    const label = windowLabel(win, fallback);
    const row = { label };
    panel.windows.push(row);
    if (!Number.isFinite(win?.used_percent)) {
      row.message = win == null ? '未提供' : '数据异常';
      lines.push(label + row.message);
      continue;
    }
    const reset = Number.isFinite(win.reset_at) ? win.reset_at * SECOND_MS :
      Number.isFinite(win.reset_after_seconds) ? result.fetchedAt + win.reset_after_seconds * SECOND_MS : null;
    const remaining = Math.max(0, Math.min(100, 100 - win.used_percent));
    row.tone = remaining <= LOW_PERCENT ? 'low' : remaining <= MEDIUM_PERCENT ? 'medium' : 'normal';
    const balance = `${label} 剩余 ${remaining.toFixed(0)}%`;
    percent = Math.min(percent ?? 100, remaining);
    if (!validTime(reset)) { row.remaining = remaining; lines.push(balance + ' · 重置时间未知'); }
    else if (reset <= now) {
      expired = true;
      row.message = '已到重置时间，请刷新';
      lines.push(label + row.message);
    } else {
      row.remaining = remaining;
      row.resetAt = reset;
      schedule(reset);
      lines.push(`${balance} · ${localTime.format(reset)} 重置`);
      const estimate = result.forecast?.[key];
      if (estimate?.resetAt !== reset || remaining <= 0) continue;
      if (estimate.depletionAt === null) row.forecast = '预计重置前不会耗尽';
      else if (validTime(estimate.depletionAt) && estimate.depletionAt < reset) {
        if (estimate.depletionAt <= now) row.forecast = '已到预计耗尽时间，请刷新';
        else {
          schedule(estimate.depletionAt);
          row.forecast = `预计 ${localTime.format(estimate.depletionAt)} 耗尽`;
        }
      }
      if (row.forecast) forecasts.push(label + row.forecast);
    }
  }
  panel.credits = creditLine(result, now, (expiry) => { schedule(expiry); panel.expiry = expiry; });
  lines.push(panel.credits);
  return { lines, forecasts, nextChange, percent: expired ? null : percent, panel };
}

// 16 像素托盘使用点阵数字，不依赖系统字体或隐藏的浏览器窗口。
const DIGITS = [
  [7, 5, 5, 5, 7], [2, 6, 2, 2, 7], [7, 1, 7, 4, 7], [7, 1, 7, 1, 7], [5, 5, 7, 1, 1],
  [7, 4, 7, 1, 7], [7, 4, 7, 5, 7], [7, 1, 1, 1, 1], [7, 5, 7, 5, 7], [7, 5, 7, 1, 7],
];
const ICON_SIZE = 16;
const LOW_PERCENT = 10, MEDIUM_PERCENT = 30;

function trayBitmap(percent) {
  const value = Math.round(percent);
  const background = percent <= LOW_PERCENT ? 0xffb33e3a : percent <= MEDIUM_PERCENT ? 0xff996012 : 0xff147d64;
  const pixels = Buffer.alloc(ICON_SIZE * ICON_SIZE * 4);
  const pixel = (x, y, color) => pixels.writeUInt32LE(color, (y * ICON_SIZE + x) * 4);
  for (let y = 0; y < ICON_SIZE; y++) {
    for (let x = 0; x < ICON_SIZE; x++) {
      if (Math.min(x, 15 - x) + Math.min(y, 15 - y) >= 2) pixel(x, y, background);
    }
  }
  // 100 的首位只画竖线，两个零各占 5 像素。
  if (value === 100) {
    for (let y = 3; y < 13; y++) {
      for (const x of [1, 2, 4, 5, 7, 8, 10, 11, 13, 14]) pixel(x, y, 0xffffffff);
      if (y < 5 || y >= 11) { pixel(6, y, 0xffffffff); pixel(12, y, 0xffffffff); }
    }
  } else {
    let left = value < 10 ? 5 : 1;
    for (const digit of String(value)) {
      DIGITS[digit].forEach((row, y) => {
        for (let x = 0; x < 6; x++) {
          if (row & (4 >> Math.floor(x / 2))) {
            pixel(left + x, 3 + y * 2, 0xffffffff);
            pixel(left + x, 4 + y * 2, 0xffffffff);
          }
        }
      });
      left += 8;
    }
  }
  return pixels;
}

module.exports = { traySummary, trayBitmap, ICON_SIZE };
