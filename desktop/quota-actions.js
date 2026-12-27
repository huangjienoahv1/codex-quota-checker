'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const EVENTS = Object.freeze({ exhausted: '额度耗尽', recovered: '额度恢复', expiring: '重置卡临期' });
const HOUR_MS = 3600000;
const SECOND_MS = 1000;
const ENV_KEYS = ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'ProgramFiles', 'ProgramFiles(x86)'];

/** 文件只能来自原生选择框。记录本次选择的文件属性，程序变化后要求重新确认。 */
function inspectProgram(file) {
  const validPath = (value) => /^[a-z]:\\/i.test(value) && path.extname(value).toLowerCase() === '.exe';
  if (!validPath(file)) throw new Error('请选择本机盘符下的 EXE 文件。');
  const real = fs.realpathSync.native(file);
  if (!validPath(real)) throw new Error('请选择本机盘符下的 EXE 文件。');
  const info = fs.statSync(real, { bigint: true });
  if (!info.isFile()) throw new Error('所选程序不是普通文件。');
  return { file: real, stamp: [info.dev, info.ino, info.size, info.mtimeNs].join(':') };
}

function launch(program) {
  const current = inspectProgram(program.file);
  if (current.file !== program.file || current.stamp !== program.stamp) throw new Error('程序文件已变化，请重新选择。');
  const env = Object.fromEntries(ENV_KEYS.filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  return new Promise((resolve, reject) => {
    const child = spawn(program.file, [], {
      shell: false, cwd: path.dirname(program.file), env, stdio: 'ignore', windowsHide: false,
    });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

function snapshot(data, hours, now) {
  const limits = data.usage.rate_limit;
  const windows = new Map();
  for (const name of ['primary_window', 'secondary_window']) {
    const win = limits?.[name];
    if (!Number.isFinite(win?.used_percent) || win.used_percent < 0 || win.used_percent > 100) continue;
    const reset = Number.isFinite(win.reset_at) ? win.reset_at * SECOND_MS :
      Number.isFinite(win.reset_after_seconds) ? data.fetchedAt + win.reset_after_seconds * SECOND_MS : null;
    if (!Number.isSafeInteger(win.limit_window_seconds) || win.limit_window_seconds <= 0 ||
        !(reset > now) || reset - data.fetchedAt > win.limit_window_seconds * SECOND_MS) continue;
    windows.set(name + ':' + win.limit_window_seconds, { used: win.used_percent, reset });
  }
  const expiring = new Set();
  if (!data.credits_error) {
    for (const card of data.credits?.credits || []) {
      const expiry = typeof card.expires_at === 'number' ? card.expires_at * SECOND_MS : Date.parse(card.expires_at);
      if (card.status === 'available' && card.id && expiry > now && expiry - now <= hours * HOUR_MS) {
        expiring.add(card.id + ':' + expiry);
      }
    }
  }
  return { windows, expiring };
}

/** 每条授权仅保留在内存中。以确认时的查询为基准，失败查询和倒计时不能触发程序。 */
class QuotaActions {
  constructor(readIdentity, start = launch) {
    this.readIdentity = readIdentity;
    this.start = start;
    this.rules = new Map();
    this.message = '';
  }

  get count() { return this.rules.size; }

  state() {
    return { supported: process.platform === 'win32', message: this.message,
      events: Object.entries(EVENTS).map(([id, label]) => ({ id, label, file: this.rules.get(id)?.program.file })) };
  }

  clear(message) {
    if (this.rules.size) { this.rules.clear(); this.message = message; }
  }

  remove(id) {
    if (this.rules.delete(id)) this.message = EVENTS[id] + '联动已关闭。';
  }

  applySettings(settings) {
    if (!settings.autoRefresh) this.clear('定时查询已关闭，已取消程序联动。');
    const rule = this.rules.get('expiring');
    if (rule && rule.hours !== settings.cardHours) this.remove('expiring');
  }

  check(data, settings) {
    if (!settings.autoRefresh) throw new Error('请先开启定时查询并保存。');
    if (!data?.identityKey || data.usage_error || !data.usage || data.identityKey !== this.readIdentity().identityKey) {
      throw new Error('无法核实当前账号，请先刷新额度。');
    }
  }

  enable(id, program, data, settings) {
    if (!Object.hasOwn(EVENTS, id)) throw new Error('联动事件无效。');
    this.check(data, settings);
    const baseline = snapshot(data, settings.cardHours, Date.now());
    if (id === 'expiring' ? data.credits_error || !Array.isArray(data.credits?.credits) : !baseline.windows.size) {
      throw new Error('缺少有效的额度窗口或重置卡明细，请刷新后再设置。');
    }
    this.rules.set(id, { program, identity: data.identityKey, baseline, hours: settings.cardHours });
    this.message = EVENTS[id] + '联动已开启，仅本次运行有效。';
  }

  async observe(data, settings) {
    this.applySettings(settings);
    if (!this.rules.size) return;
    if (data.usage_error || !data.usage) return this.clear('查询失败，已取消程序联动，请刷新后重新设置。');
    try { this.check(data, settings); }
    catch (error) { return this.clear('已取消程序联动：' + error.message); }
    const now = Date.now();
    const current = snapshot(data, settings.cardHours, now);
    const pending = new Map();
    for (const [id, rule] of this.rules) {
      if (data.identityKey !== rule.identity) return this.clear('账号已切换，已取消程序联动。');
      let fire = false;
      if (id === 'expiring') {
        for (const card of current.expiring) {
          if (!rule.baseline.expiring.has(card)) { rule.baseline.expiring.add(card); fire = true; }
        }
      } else {
        for (const [key, win] of current.windows) {
          const old = rule.baseline.windows.get(key);
          if (!old) continue;
          if (id === 'exhausted' && old.used < 100 && win.used === 100) fire = true;
          if (id === 'recovered' && win.used < old.used &&
              (old.used === 100 || (now >= old.reset && win.reset > old.reset))) fire = true;
        }
        rule.baseline.windows = current.windows;
      }
      if (fire) {
        const key = rule.program.file.toLowerCase();
        if (!pending.has(key)) pending.set(key, { program: rule.program, ids: [] });
        pending.get(key).ids.push(id);
      }
    }
    // 同一轮多个窗口或事件命中相同文件时只启动一次。先推进基准，避免失败后重复启动。
    const messages = await Promise.all([...pending.values()].map(async ({ program, ids }) => {
      const label = ids.map((id) => EVENTS[id]).join('、');
      try {
        await this.start(program);
        return label + ' · 已启动 ' + path.basename(program.file);
      } catch (error) {
        for (const id of ids) this.remove(id);
        return label + ' · 启动失败，已关闭对应联动：' + error.message;
      }
    }));
    if (messages.length) this.message = new Date().toLocaleTimeString('zh-CN') + ' ' + messages.join('；');
  }
}

module.exports = { QuotaActions, EVENTS, inspectProgram };
