'use strict';

const { connectAppServer } = require('./app-server-client');
const SECOND_MS = 1000;
const SUMMARY_FIELDS = ['lifetimeTokens', 'peakDailyTokens', 'longestRunningTurnSec', 'currentStreakDays', 'longestStreakDays'];
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const timestamp = (value) => Number.isSafeInteger(value) && value > 0 && value * SECOND_MS <= 8640000000000000;

function normalizeLimits(data, account) {
  if (!data?.rateLimits || typeof data.rateLimits !== 'object') throw new Error('官方额度响应缺少 rateLimits。');
  const window = (value) => {
    if (value == null) return null;
    if (!Number.isFinite(value.usedPercent) || value.usedPercent < 0 || value.usedPercent > 100) throw new Error('官方额度窗口百分比无效。');
    return { used_percent: value.usedPercent,
      limit_window_seconds: Number.isSafeInteger(value.windowDurationMins) && value.windowDurationMins > 0 ? value.windowDurationMins * 60 : null,
      reset_at: timestamp(value.resetsAt) ? value.resetsAt : null };
  };
  const bucket = (value) => ({ primary_window: window(value.primary), secondary_window: window(value.secondary),
    ...(typeof data.ordinaryUsageAllowed === 'boolean' ? { allowed: data.ordinaryUsageAllowed, limit_reached: !data.ordinaryUsageAllowed || Boolean(value.rateLimitReachedType) } :
      value.rateLimitReachedType ? { limit_reached: true } : {}) });
  const usage = { email: account.email, plan_type: data.rateLimits.planType || account.planType,
    rate_limit: bucket(data.rateLimits) };
  if (data.rateLimitsByLimitId != null) {
    usage.additional_rate_limits = (typeof data.rateLimitsByLimitId !== 'object' || Array.isArray(data.rateLimitsByLimitId) ? [['unknown', null]] : Object.entries(data.rateLimitsByLimitId))
      .filter(([id]) => id !== (data.rateLimits.limitId || 'codex'))
      .map(([id, value]) => {
        let rateLimit;
        try { rateLimit = bucket(value || {}); }
        catch { rateLimit = null; } // 展示层明确提示该项损坏，保留主窗口与其他有效项。
        return { limit_name: value?.limitName || id, metered_feature: id, rate_limit: rateLimit };
      });
  }
  const summary = data.rateLimitResetCredits;
  const result = { usage };
  if (summary && count(summary.availableCount)) usage.rate_limit_reset_credits = { available_count: summary.availableCount };
  if (!summary || !count(summary.availableCount) || !Array.isArray(summary.credits)) {
    result.credits_error = '官方接口仅提供重置卡汇总或未提供明细，无法确认每张卡片。';
  } else {
    if (summary.credits.length > summary.availableCount || summary.credits.some((card) => !card || typeof card.status !== 'string' || typeof card.id !== 'string')) {
      result.credits_error = '官方重置卡明细结构无效，保留额度查询结果。';
      return result;
    }
    result.credits = { available_count: summary.availableCount, credits: summary.credits.map((card) => ({ id: card.id, status: card.status,
      reset_type: card.resetType === 'codexRateLimits' ? 'codex_rate_limits' : 'unknown',
      title: typeof card.title === 'string' ? card.title : '重置卡', description: typeof card.description === 'string' ? card.description : null,
      granted_at: timestamp(card.grantedAt) ? new Date(card.grantedAt * SECOND_MS).toISOString() : null,
      expires_at: timestamp(card.expiresAt) ? new Date(card.expiresAt * SECOND_MS).toISOString() : card.expiresAt === null ? null : undefined })) };
  }
  return result;
}

function normalizeActivity(data) {
  if (!data?.summary || typeof data.summary !== 'object' || Array.isArray(data.summary)) throw new Error('官方用量统计结构未识别。');
  const summary = {};
  for (const key of SUMMARY_FIELDS) {
    if (data.summary[key] != null && !count(data.summary[key])) throw new Error('官方用量统计数值无效。');
    summary[key] = data.summary[key] ?? null;
  }
  const dates = new Set();
  if (data.dailyUsageBuckets != null && (!Array.isArray(data.dailyUsageBuckets) || data.dailyUsageBuckets.some((row) => {
    if (!row || !/^\d{4}-\d{2}-\d{2}$/.test(row.startDate) || !count(row.tokens) || dates.has(row.startDate)) return true;
    const date = Date.parse(row.startDate + 'T00:00:00Z');
    if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== row.startDate) return true;
    dates.add(row.startDate); return false;
  }))) throw new Error('官方每日用量数据无效。');
  return { summary, dailyUsageBuckets: data.dailyUsageBuckets ?? null };
}

/** 官方接口失败时保留原因并显式使用旧 HTTP 查询；不调用模型、登录或重置卡兑换接口。 */
function createOfficialQuery(core, connect = connectAppServer) {
  return async ({ expectedIdentityKey = null } = {}) => {
    const before = core.readQuotaIdentity();
    const assertExpected = (identity) => {
      if (expectedIdentityKey && identity.identityKey !== expectedIdentityKey) throw Object.assign(new Error('当前账号已切换，本次重置复查已取消。'), { code: 'ACCOUNT_CHANGED' });
    };
    assertExpected(before);
    let client, result, accountEmail;
    try {
      client = await connect();
      const { account } = await client.request('account/read', { refreshToken: false });
      if (account?.type !== 'chatgpt') throw new Error('官方查询未识别到 ChatGPT 登录，请先在 Codex 登录。');
      accountEmail = account.email;
      const limits = await client.request('account/rateLimits/read');
      const identity = core.readQuotaIdentity(account.email, limits.accountId || undefined);
      assertExpected(identity);
      if (before.identityKey && identity.identityKey !== before.identityKey) throw Object.assign(new Error('查询期间账号发生变化，请重新刷新。'), { code: 'ACCOUNT_CHANGED' });
      result = { ...normalizeLimits(limits, account), ...identity, source: 'app-server' };
      core.validateUsage(result.usage);
      try { result.activity = normalizeActivity(await client.request('account/usage/read')); }
      catch (error) { result.activity_error = error.message; }
    } catch (error) {
      if (error.code === 'ACCOUNT_CHANGED') throw error;
      client?.close(); client = null;
      try { result = await core.queryQuota({ includeFeatures: true, includeIdentity: true }); }
      catch (fallbackError) { throw new Error('官方 App Server 查询失败：' + error.message + '；原 HTTP 查询也未完成：' + fallbackError.message); }
      assertExpected(result);
      result.source = 'http'; result.source_notice = '官方 App Server 查询未完成，已尝试原 HTTP 查询：' + error.message;
      result.activity_error = '官方统计未获取，请检查 Codex CLI 与登录状态。';
      return result;
    } finally { client?.close(); }
    // 功能次数没有对应 RPC，继续单独查询；账号变化时不把新账号的次数混入旧快照。
    try {
      const features = await core.queryQuota({ includeFeatures: true, includeIdentity: true, includeQuota: false });
      if (!result.identityKey || !result.accountId) {
        result.features_error = '无法确认功能额度对应的账号，本次未展示功能次数。';
      } else {
        const after = core.readQuotaIdentity(accountEmail, result.accountId);
        if (features.accountId !== result.accountId || after.identityKey !== result.identityKey || (features.identityKey && features.identityKey !== result.identityKey)) throw Object.assign(new Error('查询期间账号发生变化，请重新刷新。'), { code: 'ACCOUNT_CHANGED' });
        result.features = features.features; result.features_error = features.features_error;
        result.proLimits = features.proLimits;
      }
    } catch (error) {
      if (error.code === 'ACCOUNT_CHANGED') throw error;
      result.features_error = error.message;
    }
    return result;
  };
}

module.exports = { createOfficialQuery, normalizeLimits, normalizeActivity };
