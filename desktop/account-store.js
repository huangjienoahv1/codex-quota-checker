'use strict';

/** 独立账号快照库：仅持久化白名单字段，不保存凭据、完整响应或原始错误正文。 */
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const SECOND_MS = 1000;
const MAX_TEXT_LENGTH = 160;
const PAGE_SIZE = 20;
const MINUTE_MS = 60 * SECOND_MS;
const FORECAST_SAMPLES = 3;
const MIN_SPAN_MS = 10 * MINUTE_MS;
const MAX_SPAN_MS = 24 * 60 * MINUTE_MS;
const MIN_DROP = 2;
const RESET_TOLERANCE_MS = 2 * SECOND_MS;
const FORMAT_VERSION = 2;
const STATE = Object.freeze({ OK: 'ok', ERROR: 'error' });
const AVAILABLE = 'available';
const PERSONAL_PLANS = new Set(['free', 'plus', 'pro', 'go']);
const HASH = /^[a-f0-9]{64}$/;
const text = (value) => typeof value === 'string' ? value.trim().slice(0, MAX_TEXT_LENGTH) : '';
const validTime = (value) => Number.isFinite(value) && value > 0 && value <= 8640000000000000 ? value : null;

/** 可选模型窗口损坏不能当成成功的空列表，否则会清掉上次成功快照。 */
function validUsage(usage) {
  const validWindows = (limits, requireWindow) => {
    if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return false;
    const windows = [limits.primary_window, limits.secondary_window];
    if (windows.some((win) => win != null && !Number.isFinite(win.used_percent))) return false;
    return windows.some((win) => win != null) || (!requireWindow &&
      typeof limits.allowed === 'boolean' && typeof limits.limit_reached === 'boolean');
  };
  if (!validWindows(usage?.rate_limit, false)) return false;
  const extra = usage.additional_rate_limits;
  return extra == null || (Array.isArray(extra) && extra.every((item) => validWindows(item?.rate_limit, true)));
}

function normalizeWindow(win, name, model = '') {
  if (!win || !Number.isFinite(win.used_percent)) return null;
  return { name, model, remaining: Math.max(0, Math.min(100, 100 - win.used_percent)),
    windowSeconds: Number.isSafeInteger(win.limit_window_seconds) && win.limit_window_seconds > 0 ? win.limit_window_seconds : null,
    resetAt: null };
}

/** 相对重置秒数在采集时转成绝对时刻，后续读取不能重新起算。 */
function usageSnapshot(usage, fetchedAt) {
  const windows = [];
  const collect = (limits, model = '') => {
    for (const [key, name] of [['primary_window', '短期窗口'], ['secondary_window', '长期窗口']]) {
      const win = limits?.[key];
      const item = normalizeWindow(win, name, model);
      if (!item) continue;
      item.resetAt = Number.isFinite(win.reset_at) ? validTime(win.reset_at * SECOND_MS) :
        Number.isFinite(win.reset_after_seconds) && win.reset_after_seconds >= 0 ? validTime(fetchedAt + win.reset_after_seconds * SECOND_MS) : null;
      windows.push(item);
    }
  };
  collect(usage.rate_limit);
  for (const extra of Array.isArray(usage.additional_rate_limits) ? usage.additional_rate_limits : []) {
    collect(extra?.rate_limit, text(extra?.limit_name) || text(extra?.metered_feature) || '模型专属额度');
  }
  return { windows };
}

/** 只比较连续、同一重置周期的真实样本。额度回升（包括用卡）后重新积累。 */
function forecastWindow(items, name) {
  const current = items[0];
  const find = (row) => row.usage?.windows.find((win) => !win.model && win.name === name);
  const win = find(current);
  if (!win?.windowSeconds || !win.remaining || !(win.resetAt > current.fetchedAt) ||
      win.resetAt - current.fetchedAt > win.windowSeconds * SECOND_MS) return null;
  let oldest = current.fetchedAt, remaining = win.remaining, samples = 1;
  for (const item of items.slice(1)) {
    const past = find(item);
    if (!past || past.windowSeconds !== win.windowSeconds || !past.resetAt ||
        Math.abs(past.resetAt - win.resetAt) > RESET_TOLERANCE_MS ||
        item.fetchedAt < win.resetAt - win.windowSeconds * SECOND_MS ||
        item.fetchedAt >= oldest || current.fetchedAt - item.fetchedAt > MAX_SPAN_MS ||
        !Number.isFinite(past.remaining) || past.remaining < remaining) break;
    oldest = item.fetchedAt;
    remaining = past.remaining;
    samples++;
  }
  const span = current.fetchedAt - oldest;
  const drop = remaining - win.remaining;
  if (samples < FORECAST_SAMPLES || span < MIN_SPAN_MS || drop < MIN_DROP) return null;
  const estimate = current.fetchedAt + Math.ceil(span * win.remaining / drop);
  return { samples, spanMinutes: Math.round(span / MINUTE_MS), resetAt: win.resetAt,
    depletionAt: estimate < win.resetAt ? estimate : null };
}

function cardsSnapshot(credits) {
  return credits.credits.filter((card) => card.status === AVAILABLE).map((card) => ({
    title: text(card.title) || '重置卡',
    expiresAt: validTime(typeof card.expires_at === 'number' ? card.expires_at * SECOND_MS :
      typeof card.expires_at === 'string' ? Date.parse(card.expires_at) : NaN),
  })).sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
}

/** 只合并展示和历史，不重写原始采集或影响本机用卡、预测的身份。 */
function groupedAccounts(rows, current) {
  const groups = new Map();
  for (const row of rows) {
    const browserKey = row.key === current?.identityKey && current.browserKey || row.browserKey;
    const groupKey = browserKey || row.key;
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(row);
  }
  // 旧版个人订阅没有跨端标识。仅在同邮箱、同个人套餐且无冲突时折叠，团队不能按邮箱推断。
  const personal = new Map();
  for (const [key, group] of groups) {
    const { label, plan } = group[0];
    if (!label || !PERSONAL_PLANS.has(plan.toLowerCase())) continue;
    const signature = JSON.stringify([label.trim().toLowerCase(), plan.toLowerCase()]);
    if (!personal.has(signature)) personal.set(signature, []);
    personal.get(signature).push(key);
  }
  for (const keys of personal.values()) {
    if (keys.length !== 2 || keys.every((key) => groups.get(key).some((row) => row.browserKey))) continue;
    groups.get(keys[0]).push(...groups.get(keys[1]));
    groups.delete(keys[1]);
  }
  return Array.from(groups.values(), (group) => {
    group.sort((a, b) => b.lastAttemptAt - a.lastAttemptAt);
    const latest = group[0];
    const best = (field) => group.reduce((a, b) => b[field] > a[field] ? b : a);
    const usage = best('usageFetchedAt'), cards = best('cardsFetchedAt');
    const owner = group.find((row) => row.alias) || group.find((row) => row.browserKey) || latest;
    const { browserKey, ...account } = latest;
    return { ...account, key: owner.key, alias: owner.alias, keys: group.map((row) => row.key),
      label: usage.label || owner.label, plan: usage.plan, usage: usage.usage, usageFetchedAt: usage.usageFetchedAt,
      cards: cards.cards, cardsFetchedAt: cards.cardsFetchedAt, cardsAvailableCount: cards.cardsAvailableCount };
  });
}

class AccountStore {
  constructor(file, identity = () => null) { this.file = file; this.db = null; this.identity = identity; }

  /** SQLite 事务保证采集记录和最新成功指针同时写入，损坏库不自动重建。 */
  open() {
    if (this.db) return this.db;
    let db;
    try {
      if (!fs.existsSync(this.file)) fs.closeSync(fs.openSync(this.file, 'wx', 0o600));
      db = new DatabaseSync(this.file, { allowExtension: false });
      db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000; PRAGMA synchronous = FULL;');
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (![0, 1, FORMAT_VERSION].includes(version)) throw new Error('账号记录版本不受支持，请使用兼容版本的程序。');
      if (version === 0) {
        db.exec(`BEGIN IMMEDIATE;
          CREATE TABLE accounts (
            key TEXT PRIMARY KEY, label TEXT NOT NULL, alias TEXT NOT NULL DEFAULT '', plan TEXT NOT NULL,
            latest_id INTEGER, usage_id INTEGER, cards_id INTEGER
          );
          CREATE TABLE samples (
            id INTEGER PRIMARY KEY, account_key TEXT NOT NULL REFERENCES accounts(key),
            fetched_at INTEGER NOT NULL, usage_state TEXT NOT NULL, cards_state TEXT NOT NULL,
            usage_json TEXT, cards_json TEXT
          );
          CREATE INDEX samples_account_id ON samples(account_key, id DESC);
          PRAGMA user_version = ${FORMAT_VERSION};
          COMMIT;`);
      }
      if (version === 1) {
        db.prepare('SELECT key, label, plan, latest_id, usage_id, cards_id FROM accounts LIMIT 0').all();
        db.prepare('SELECT id, account_key, fetched_at, usage_state, cards_state, usage_json, cards_json FROM samples LIMIT 0').all();
        db.exec(`BEGIN IMMEDIATE; ALTER TABLE accounts ADD COLUMN alias TEXT NOT NULL DEFAULT ''; PRAGMA user_version = ${FORMAT_VERSION}; COMMIT;`);
      }
      // 提前检查实际表结构；失败时不覆盖旧资料，也不伪装为空面板。
      db.prepare('SELECT key, label, alias, plan, latest_id, usage_id, cards_id FROM accounts LIMIT 0').all();
      db.prepare('SELECT id, account_key, fetched_at, usage_state, cards_state, usage_json, cards_json FROM samples LIMIT 0').all();
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS account_links (
          local_key TEXT PRIMARY KEY REFERENCES accounts(key), browser_key TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chrome_profiles (
          profile TEXT PRIMARY KEY, account_key TEXT NOT NULL REFERENCES accounts(key)
        );
        COMMIT;`);
      this.db = db;
      return db;
    } catch (error) {
      if (db) db.close();
      throw new Error('账号记录库无法打开，原文件未重建：' + error.message);
    }
  }

  /** 插件与当前登录可能同时查询，旧快照不能覆盖刚刚写入的更新数据。 */
  recordBrowser({ identityKey, fetchedAt, usage, credits }, profile) {
    if (typeof identityKey !== 'string' || !/^[a-f0-9]{64}$/.test(identityKey) ||
        !validTime(fetchedAt) || fetchedAt > Date.now() || !validUsage(usage)) {
      throw new Error('插件返回的身份、采集时间或额度无效，未覆盖原记录。');
    }
    const latest = this.open().prepare(`SELECT s.fetched_at FROM accounts a
      JOIN samples s ON s.id = a.latest_id WHERE a.key = ?`).get(identityKey);
    if (latest && latest.fetched_at >= fetchedAt) throw new Error('此账号已有同一时间或更新的记录，已保留原记录。');
    const cardsOk = Array.isArray(credits?.credits) && credits.credits.every((card) => card?.status === AVAILABLE);
    this.record({ identityKey, fetchedAt, usage, credits: cardsOk ? credits : null }, profile);
    return this.summary({ identityKey, fetchedAt, usage }, cardsOk);
  }

  summary({ identityKey, fetchedAt, usage }, cardsOk) {
    const windows = usageSnapshot(usage, fetchedAt).windows.filter((win) => !win.model);
    return { label: text(usage.email) || identityKey.slice(0, 12), windows, cardsOk };
  }

  profileKey(profile) {
    return this.open().prepare('SELECT account_key FROM chrome_profiles WHERE profile = ?').get(profile)?.account_key;
  }

  /** 旧插件的 savedAt 原样回传。仅接受两次不同毫秒时间都唯一匹配同一账号的情况。 */
  legacyProfileKey(times) {
    const recent = this.open().prepare(`SELECT account_key, fetched_at FROM samples
      WHERE usage_state = ? ORDER BY id DESC LIMIT 500`).all(STATE.OK);
    const matches = recent.filter((row) => times.has(row.fetched_at));
    if (matches.length < 2 || matches[0].fetched_at === matches[1].fetched_at ||
        matches[0].account_key !== matches[1].account_key) return null;
    const latest = new Set(matches.slice(0, 2).map((row) => row.fetched_at));
    return matches.filter((row) => latest.has(row.fetched_at)).length === 2 ? matches[0].account_key : null;
  }

  bindProfile(profile, key) {
    this.open().prepare(`INSERT INTO chrome_profiles(profile, account_key) VALUES (?, ?)
      ON CONFLICT(profile) DO UPDATE SET account_key = excluded.account_key`).run(profile, key);
  }

  record(result, profile = null) {
    if (!/^[a-f0-9]{64}$/.test(result.identityKey || '')) throw new Error('缺少稳定的用户或账户标识，本次未记录，已有账号数据保持不变。');
    if (!validTime(result.fetchedAt)) throw new Error('采集时间无效，本次未记录。');
    const db = this.open();
    const key = result.identityKey;
    const usageOk = !result.usage_error && validUsage(result.usage);
    const cardsOk = !result.credits_error && Array.isArray(result.credits?.credits) && result.credits.credits.every((card) => card && typeof card.status === 'string');
    const usage = usageOk ? JSON.stringify(usageSnapshot(result.usage, result.fetchedAt)) : null;
    const cards = cardsOk ? JSON.stringify({ items: cardsSnapshot(result.credits), availableCount:
      Number.isSafeInteger(result.credits.available_count) && result.credits.available_count >= 0 ? result.credits.available_count : result.credits.credits.filter((card) => card.status === AVAILABLE).length }) : null;
    const label = usageOk ? text(result.usage.email) : '';
    const plan = usageOk ? text(result.usage.plan_type) : '';
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO accounts (key, label, plan) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING').run(key, label, plan);
      if (profile && usageOk) this.bindProfile(profile, key);
      if (!profile && usageOk && HASH.test(result.browserKey || '')) {
        db.prepare(`INSERT INTO account_links(local_key, browser_key) VALUES (?, ?)
          ON CONFLICT(local_key) DO UPDATE SET browser_key = excluded.browser_key`).run(key, result.browserKey);
      }
      const inserted = db.prepare(`INSERT INTO samples (account_key, fetched_at, usage_state, cards_state, usage_json, cards_json)
        VALUES (?, ?, ?, ?, ?, ?)`).run(key, result.fetchedAt, usageOk ? STATE.OK : STATE.ERROR, cardsOk ? STATE.OK : STATE.ERROR, usage, cards);
      const id = Number(inserted.lastInsertRowid);
      db.prepare(`UPDATE accounts SET latest_id = ?, usage_id = CASE WHEN ? THEN ? ELSE usage_id END,
        cards_id = CASE WHEN ? THEN ? ELSE cards_id END,
        label = CASE WHEN ? != '' THEN ? ELSE label END,
        plan = CASE WHEN ? THEN ? ELSE plan END WHERE key = ?`).run(id, Number(Boolean(usageOk)), id, Number(cardsOk), id, label, label, Number(Boolean(usageOk)), plan, key);
      db.exec('COMMIT');
      return id;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  forecast(key, sampleId) {
    const { items } = this.history(key, null, false);
    if (items[0]?.id !== sampleId || !items[0].usage) return null;
    return { primary: forecastWindow(items, '短期窗口'), secondary: forecastWindow(items, '长期窗口') };
  }

  list() {
    const rows = this.open().prepare(`SELECT a.key, a.label, a.alias, a.plan, s.fetched_at AS lastAttemptAt,
      l.browser_key AS browserKey,
      s.usage_state AS usageState, s.cards_state AS cardsState,
      u.fetched_at AS usageFetchedAt, u.usage_json AS usageJson,
      c.fetched_at AS cardsFetchedAt, c.cards_json AS cardsJson
      FROM accounts a JOIN samples s ON s.id = a.latest_id
      LEFT JOIN account_links l ON l.local_key = a.key
      LEFT JOIN samples u ON u.id = a.usage_id LEFT JOIN samples c ON c.id = a.cards_id
      ORDER BY s.id DESC`).all().map((row) => {
      const { usageJson, cardsJson, ...account } = row;
      return { ...account, usage: usageJson === null ? null : JSON.parse(usageJson), ...decodeCards(cardsJson) };
    });
    return groupedAccounts(rows, this.identity());
  }

  /** 游标只控制同账号记录的分页，不能拼接 SQL 或路径。 */
  history(key, before = null, grouped = true) {
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) ||
        (before !== null && (!Number.isSafeInteger(before) || before <= 0))) throw new Error('账号或分页参数无效。');
    const keys = grouped ? this.list().find((row) => row.keys.includes(key))?.keys || [key] : [key];
    const rows = this.open().prepare(`SELECT id, fetched_at AS fetchedAt, usage_state AS usageState,
      cards_state AS cardsState, usage_json AS usageJson, cards_json AS cardsJson
      FROM samples WHERE account_key IN (${keys.map(() => '?').join(',')}) AND (? IS NULL OR id < ?)
      ORDER BY id DESC LIMIT ?`).all(...keys, before, before, PAGE_SIZE + 1);
    const hasMore = rows.length > PAGE_SIZE;
    const items = rows.slice(0, PAGE_SIZE).map(({ usageJson, cardsJson, ...row }) => ({ ...row,
      usage: usageJson === null ? null : JSON.parse(usageJson), ...decodeCards(cardsJson) }));
    return { items, next: hasMore ? items[items.length - 1].id : null };
  }

  close() { if (this.db) { this.db.close(); this.db = null; } }

  rename(key, alias) {
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) || typeof alias !== 'string' || alias.trim().length > MAX_TEXT_LENGTH || /[\x00-\x1f\x7f]/.test(alias)) throw new Error('账号别名无效，最多 160 字，不支持控制字符。');
    if (!this.open().prepare('UPDATE accounts SET alias = ? WHERE key = ?').run(alias.trim(), key).changes) throw new Error('账号记录不存在，请重新读取。');
  }
}

/** 兼容旧版本的数组快照，保留官方可能大于明细条数的可用总数。 */
function decodeCards(raw) {
  const data = raw === null ? null : JSON.parse(raw);
  return { cards: data === null ? null : Array.isArray(data) ? data : data.items,
    cardsAvailableCount: data === null ? null : Array.isArray(data) ? data.length : data.availableCount };
}

module.exports = { AccountStore };
