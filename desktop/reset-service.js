'use strict';

const fs = require('node:fs').promises;
const path = require('node:path');
const { createHash } = require('node:crypto');
const { connectAppServer } = require('./app-server-client');
const { normalizeLimits } = require('./official-quota');
const { WEEK_SECONDS } = require('./monitor-service');
const { selectedCredit, usableCredit, resetDetails, redeemSelected } =
  require('../chrome-extension/reset-credit.mjs');

const ACCOUNT_CHANGED = '账号已切换或身份无法核实，已取消用卡。请重新刷新。';
const ENABLE_REFRESH = '请先在“后台监控与提醒”开启并保存定时查询，再设置自动用卡。';
const SECOND_MS = 1000;

function weeklyWindow(usage) {
  const limit = usage?.rate_limit;
  return [limit?.primary_window, limit?.secondary_window].find((win) =>
    win?.limit_window_seconds === WEEK_SECONDS && win.reset_at * SECOND_MS > Date.now());
}

/** 自动授权只在本次运行中有效，绑定身份与卡号，手动与自动共用锁。 */
class ResetService {
  constructor({ core, directory, confirm, enabled, connect = connectAppServer }) {
    this.core = core;
    this.directory = directory;
    this.confirm = confirm;
    this.enabled = enabled;
    this.connect = connect;
    this.busy = false;
    this.armed = null;
    this.completed = new Set();
  }

  cancel() { this.armed = null; }

  describe(result) {
    const ready = result.source === 'app-server' && !result.usage_error && !result.credits_error &&
      result.identityKey && result.accountId && result.usage?.email;
    if (ready) {
      for (const card of result.credits?.credits || []) {
        card.canRedeem = usableCredit(card) && !this.completed.has(card.id);
      }
    }
    if (this.armed && (!ready || this.armed.identityKey !== result.identityKey || !this.enabled() ||
        !result.credits?.credits.some((card) => card.canRedeem && card.id === this.armed.creditId))) {
      this.cancel();
      result.resetNotice = '账号、卡片或定时查询状态发生变化，已取消自动用卡。';
    }
    result.armedCreditId = this.armed?.creditId ?? null;
    return result;
  }

  checkAccount(target) {
    const local = this.core.readQuotaIdentity();
    if (!target.identityKey || !target.accountId || local.identityKey !== target.identityKey ||
        local.accountId !== target.accountId) throw new Error(ACCOUNT_CHANGED);
  }

  async inspect(client, target) {
    this.checkAccount(target);
    const { account } = await client.request('account/read', { refreshToken: false });
    if (account?.type !== 'chatgpt' || !account.email || account.email !== target.email) throw new Error(ACCOUNT_CHANGED);
    const limits = await client.request('account/rateLimits/read');
    if (limits.accountId != null && limits.accountId !== target.accountId) throw new Error(ACCOUNT_CHANGED);
    this.checkAccount(target);
    const { usage, credits } = normalizeLimits(limits, account);
    this.core.validateUsage(usage);
    return { usage, card: selectedCredit(credits, target.creditId) };
  }

  async run(target, mode) {
    if (this.busy) throw new Error('正在处理重置卡，请勿重复操作。');
    this.busy = true;
    let client;
    try {
      this.checkAccount(target);
      client = await this.connect();
      const first = await this.inspect(client, target);
      const scheduling = mode === 'schedule';
      if (mode !== 'automatic') {
        if (scheduling && !this.enabled()) throw new Error(ENABLE_REFRESH);
        if (scheduling && !weeklyWindow(first.usage)) throw new Error('未获取到有效的周额度窗口，无法自动用卡。');
        const detail = resetDetails(target.email + ' · ' + target.accountId, first.card, first.usage, this.core.quotaWindowLabel);
        if (!await this.confirm(detail, scheduling)) return { message: '已取消操作。' };
        this.checkAccount(target);
        if (scheduling) {
          if (!this.enabled()) throw new Error(ENABLE_REFRESH);
          if (!usableCredit(first.card)) throw new Error('重置卡已到期，请刷新核对。');
          this.armed = target;
          return { message: '已开启一次自动用卡，仅在本次运行中有效。' };
        }
      }
      // 对话框可能长时间停留，确认后在同一个官方连接重新读取。
      const current = mode === 'automatic' ? first : await this.inspect(client, target);
      if (mode === 'automatic' && (this.armed !== target || !this.enabled() || weeklyWindow(current.usage)?.used_percent !== 100)) {
        return { message: '自动授权已取消或周额度未耗尽，未用卡。' };
      }
      const hash = createHash('sha256').update(JSON.stringify([target.identityKey, target.creditId])).digest('hex');
      const file = path.join(this.directory, 'reset-' + hash + '.pending');
      const requestId = await fs.readFile(file, 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw new Error('无法读取本机兑换记录，未提交用卡请求。');
        return null;
      });
      if (mode === 'automatic' && requestId != null) throw new Error('这张卡有未确认的兑换记录，请核对官方用量后手动处理。');
      const response = await redeemSelected({
        requestId,
        save: async (id) => {
          try { await fs.writeFile(file, id, { flag: 'wx', mode: 0o600 }); }
          catch { throw new Error('无法保存本机兑换请求号，未提交用卡请求。'); }
        },
        clear: () => fs.unlink(file),
        check: () => {
          this.checkAccount(target);
          if (this.completed.has(target.creditId) || !usableCredit(current.card)) throw new Error('重置卡已使用或已到期。');
          if (mode === 'automatic' && (this.armed !== target || !this.enabled() ||
              weeklyWindow(current.usage)?.used_percent !== 100)) {
            throw new Error('自动授权已取消或周额度未耗尽。');
          }
          this.cancel();
        },
        send: async (id) => (await client.consumeCredit(target.creditId, id)).outcome,
      });
      if (response.success) this.completed.add(target.creditId);
      return { ...response, refresh: true };
    } finally {
      client?.close();
      this.busy = false;
    }
  }

  async action(snapshot, identityKey, creditId, mode) {
    if (mode === 'cancel') {
      const active = this.armed;
      if (!active || active.creditId !== creditId || active.identityKey !== identityKey) {
        throw new Error('该自动用卡计划已结束，请刷新核对。');
      }
      this.cancel();
      return { message: '已取消自动用卡。' };
    }
    if (!['manual', 'schedule'].includes(mode) || !identityKey || snapshot?.identityKey !== identityKey ||
        snapshot.source !== 'app-server' || !snapshot.usage?.email || snapshot.usage_error || snapshot.credits_error) {
      throw new Error(ACCOUNT_CHANGED);
    }
    if (this.armed && (this.armed.creditId !== creditId || mode === 'schedule')) {
      throw new Error('已有自动用卡计划，请先取消。');
    }
    if (!selectedCredit(snapshot.credits, creditId).canRedeem) throw new Error('该卡暂不能使用，请刷新后核对。');
    return this.run({ identityKey, creditId, email: snapshot.usage.email, accountId: snapshot.accountId }, mode);
  }

  async onTimer(snapshot) {
    const target = this.armed;
    if (!target || this.busy || !this.enabled() || snapshot.identityKey !== target.identityKey ||
        snapshot.source !== 'app-server' || snapshot.usage_error || snapshot.credits_error ||
        weeklyWindow(snapshot.usage)?.used_percent !== 100) return null;
    try { return await this.run(target, 'automatic'); }
    catch (error) { return { message: '本次计划已结束。' + error.message }; }
    finally { if (this.armed === target) this.cancel(); }
  }
}

module.exports = { ResetService };
