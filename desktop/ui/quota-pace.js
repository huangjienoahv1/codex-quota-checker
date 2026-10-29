'use strict';

/** 仅比较采集时的用量与接口窗口经过比例，不预测耗尽时间、不推测缺失窗口。 */
(() => {
  const SECOND_MS = 1000;
  const FULL_PERCENT = 100;
  const PACE_TOLERANCE_PERCENT = 5;
  function measure(win, fetchedAt, now = Date.now()) {
    if (!win || !Number.isFinite(win.used_percent) || win.used_percent < 0 || win.used_percent > FULL_PERCENT ||
        !Number.isSafeInteger(win.limit_window_seconds) || win.limit_window_seconds <= 0 ||
        !Number.isSafeInteger(fetchedAt) || fetchedAt <= 0 || !Number.isFinite(now) || now < fetchedAt) return null;
    const reset = Number.isFinite(win.reset_at) ? win.reset_at * SECOND_MS :
      Number.isFinite(win.reset_after_seconds) ? fetchedAt + win.reset_after_seconds * SECOND_MS : NaN;
    const windowMs = win.limit_window_seconds * SECOND_MS;
    if (!Number.isSafeInteger(reset) || !Number.isSafeInteger(windowMs) || reset <= fetchedAt || reset - fetchedAt > windowMs) return null;
    if (now >= reset) return { state: 'expired' };
    const elapsedPercent = (1 - (reset - fetchedAt) / windowMs) * FULL_PERCENT;
    const difference = win.used_percent - elapsedPercent;
    const state = difference > PACE_TOLERANCE_PERCENT ? 'ahead' : difference < -PACE_TOLERANCE_PERCENT ? 'behind' : 'steady';
    return { state, elapsedPercent, difference };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { measure };
  else globalThis.QuotaPace = { measure };
})();
