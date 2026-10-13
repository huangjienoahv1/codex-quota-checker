'use strict';

/** 仅保存用户设置、账户哈希和数值检查点，不保存令牌、邮件或完整接口响应。 */
const fs = require('node:fs').promises;
const crypto = require('node:crypto');
const MINUTE_MS = 60000;
const HOUR_MS = 60 * MINUTE_MS;
const MAX_ACCOUNTS = 8;
const MAX_NOTICES = 256;
const INTERVALS = [5, 15, 30, 60];
const DEFAULT_SETTINGS = Object.freeze({ autoRefresh: false, intervalMinutes: 15, tray: false,
  lowAlerts: true, resetAlerts: true, cardAlerts: true, lowThreshold: 20, cardHours: 24,
  backupReminder: false, backupDays: 7 });
const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');

function validateSettings(value) {
  if (!value || Object.keys(DEFAULT_SETTINGS).some((key) => typeof value[key] !== typeof DEFAULT_SETTINGS[key]) ||
      !INTERVALS.includes(value.intervalMinutes) || ![10, 20, 30].includes(value.lowThreshold) ||
      ![6, 12, 24, 48].includes(value.cardHours) || ![1, 3, 7, 14].includes(value.backupDays)) {
    throw new Error('监控设置无效，请使用页面提供的选项。');
  }
  return Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map((key) => [key, value[key]]));
}

class MonitorService {
  constructor(file, deliver) {
    this.file = file;
    this.deliver = deliver;
    this.settings = { ...DEFAULT_SETTINGS };
    this.accounts = {};
    this.notices = {};
    this.queue = Promise.resolve();
  }

  async load() {
    try {
      const data = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.settings = validateSettings(data.settings);
      const validHash = (key) => /^[a-f0-9]{64}$/.test(key);
      this.accounts = Object.fromEntries(Object.entries(data.accounts || {}).filter(([key]) => validHash(key)).slice(-MAX_ACCOUNTS));
      this.notices = Object.fromEntries(Object.entries(data.notices || {}).filter(([key, value]) => validHash(key) && Number.isFinite(value)).slice(-MAX_NOTICES));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('监控设置无法读取，后台监控未启用：' + error.message);
    }
    return { ...this.settings };
  }

  serial(action) {
    const task = this.queue.then(action);
    this.queue = task.catch(() => {});
    return task;
  }

  async save() {
    const temp = this.file + '.' + crypto.randomUUID() + '.tmp';
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify({ settings: this.settings, accounts: this.accounts, notices: this.notices }));
      await handle.sync();
    } finally { await handle.close(); }
    await fs.rename(temp, this.file);
  }

  update(value) {
    const next = validateSettings(value);
    return this.serial(async () => {
      const previous = this.settings;
      this.settings = next;
      try { await this.save(); } catch (error) { this.settings = previous; throw error; }
      return { ...next };
    });
  }

  /** 先发送成功再记录；系统拒绝通知时向界面报告，不记录为已送达。 */
  async announce(key, title, body, repeatAfter = Infinity) {
    const id = hash(key);
    if (Number.isFinite(this.notices[id]) && Date.now() - this.notices[id] < repeatAfter) return;
    await this.deliver(title, body);
    this.notices[id] = Date.now();
    this.notices = Object.fromEntries(Object.entries(this.notices).slice(-MAX_NOTICES));
  }

  observe(result) {
    return this.serial(async () => {
      if (!this.settings.autoRefresh || result.usage_error || !result.usage || !result.accountId) return;
      const key = hash(result.accountId);
      const previous = this.accounts[key] || {};
      const current = {};
      const windows = result.usage.rate_limit || {};
      for (const [name, label] of [['primary_window', '短期额度'], ['secondary_window', '长期额度']]) {
        const win = windows[name];
        if (!win || !Number.isFinite(win.used_percent)) continue;
        const remaining = Math.max(0, Math.min(100, 100 - win.used_percent));
        const resetAt = Number.isFinite(win.reset_at) ? win.reset_at * 1000 :
          Number.isFinite(win.reset_after_seconds) ? result.fetchedAt + win.reset_after_seconds * 1000 : null;
        const old = previous[name];
        const recovery = old && Number.isFinite(old.remaining) && old.remaining <= 0 && remaining > 0;
        const reset = old && Number.isFinite(old.resetAt) && old.resetAt <= Date.now() && resetAt > old.resetAt && remaining > old.remaining;
        if (this.settings.resetAlerts && (recovery || reset)) {
          await this.announce(`${key}:${name}:reset:${old.resetAt}:${resetAt}`, 'Codex 额度已恢复', `${label}本次查询剩余 ${remaining.toFixed(0)}%。`);
        }
        if (this.settings.lowAlerts && remaining <= this.settings.lowThreshold &&
            (!old || old.remaining > this.settings.lowThreshold || reset)) {
          await this.announce(`${key}:${name}:low:${resetAt}`, 'Codex 额度不足', `${label}剩余 ${remaining.toFixed(0)}%，阈值 ${this.settings.lowThreshold}%。`);
        }
        current[name] = { remaining, resetAt };
      }
      if (this.settings.cardAlerts && !result.credits_error) {
        for (const card of result.credits?.credits || []) {
          const expiry = typeof card.expires_at === 'number' ? card.expires_at * 1000 : Date.parse(card.expires_at);
          if (card.status !== 'available' || !Number.isFinite(expiry) || expiry <= Date.now() || expiry - Date.now() > this.settings.cardHours * HOUR_MS) continue;
          await this.announce(`${key}:card:${card.id || card.title}:${expiry}`, 'Codex 重置卡即将到期',
            `${card.title || '重置卡'}将于 ${new Date(expiry).toLocaleString('zh-CN')} 到期，请前往官方用量页处理。`);
        }
      }
      delete this.accounts[key];
      this.accounts[key] = current;
      this.accounts = Object.fromEntries(Object.entries(this.accounts).slice(-MAX_ACCOUNTS));
      await this.save();
    });
  }

  remindBackup(home, latest) {
    return this.serial(async () => {
      if (!this.settings.backupReminder) return;
      const completedAt = latest ? Date.parse(latest.createdAt) : 0;
      if (completedAt && Date.now() - completedAt < this.settings.backupDays * 24 * HOUR_MS) return;
      await this.announce('backup:' + hash(home), 'Codex 聊天备份提醒',
        latest ? `最近完整备份已超过 ${this.settings.backupDays} 天，请退出 Codex 后备份。` : '当前数据目录尚无完整备份，请退出 Codex 后备份。', 24 * HOUR_MS);
      await this.save();
    });
  }
}

module.exports = { MonitorService, DEFAULT_SETTINGS };
