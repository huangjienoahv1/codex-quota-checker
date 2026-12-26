import { SELECTION_KEY, fetchUsage } from './core.js';

export const PLAN_KEY = 'creditPlans';
export const PLAN_ALARM = 'credit-plan-check';
export const LEADS = [30, 60, 360, 1440];
const MINUTE = 60000;
const WEEK = 7 * 86400;
const HISTORY_LIMIT = 20;
const SUBMITTING = '正在兑换，如处理中断请核对官方用量';
const WEEKLY = '周额度耗尽';
const TIMED = '到达预约时间';
const UNUSED = '未使用';
const same = (a, b) => a.userId === b?.userId && a.accountId === b?.accountId;
const matches = (a, b) => same(a, b) && a.creditId === b.creditId;
const expiry = (row) => row.expiresAt ?? Infinity;
const localTime = (time) => new Date(time).toLocaleString('zh-CN', { hour12: false });

export function describePlan(row) {
  return [row.weekly && '周额度耗尽', row.at && localTime(row.at),
    row.lead && '到期前 ' + (row.lead < 60 ? row.lead + ' 分钟' : row.lead / 60 + ' 小时') +
      '（' + localTime(row.expiresAt - row.lead * MINUTE) + '）'].filter(Boolean).join(' 或 ');
}

export function makePlan(scope, card, { weekly, at, lead }) {
  const expiresAt = card.expires_at === null ? null : Date.parse(card.expires_at);
  const now = Date.now();
  if (typeof weekly !== 'boolean' || (!weekly && !at && !lead)) throw new Error('请至少选择一个用卡条件。');
  if (at !== null && (!Number.isSafeInteger(at) || at <= now || at >= (expiresAt ?? Infinity))) {
    throw new Error('指定时间须晚于当前时间且早于卡片到期时间。');
  }
  if (lead !== null && (!LEADS.includes(lead) || !expiresAt || expiresAt - lead * MINUTE <= now)) {
    throw new Error('临期触发时间已过或无到期时间，请调整提前量。');
  }
  return { userId: scope.userId, accountId: scope.accountId, creditId: card.id, title: card.title || '重置卡',
    weekly, at, lead, expiresAt, active: true, revision: crypto.randomUUID(), message: '等待触发', updated: now };
}

export async function readPlans() {
  return (await chrome.storage.local.get(PLAN_KEY))[PLAN_KEY] ?? [];
}

export async function syncPlanAlarm(rows = null) {
  const active = (rows ?? await readPlans()).some((row) => row.active);
  const alarm = await chrome.alarms.get(PLAN_ALARM);
  if (active && !alarm) {
    const when = (Math.floor(Date.now() / MINUTE) + 1) * MINUTE;
    await chrome.alarms.create(PLAN_ALARM, { periodInMinutes: 1, when });
  }
  if (!active && alarm) await chrome.alarms.clear(PLAN_ALARM);
}

// 所有写操作只在 worker 中串行执行。网络请求不占用队列，允许用户在复核期间取消。
let writes = Promise.resolve();
function edit(change) {
  const task = writes.then(async () => {
    const rows = await readPlans();
    if (!change(rows)) return;
    const next = [...rows.filter((row) => row.active), ...rows.filter((row) => !row.active)
      .sort((a, b) => b.updated - a.updated).slice(0, HISTORY_LIMIT)];
    if (next.some((row) => row.active)) await syncPlanAlarm(next);
    await chrome.storage.local.set({ [PLAN_KEY]: next });
    if (!next.some((row) => row.active)) await syncPlanAlarm(next);
  });
  // 失败仍由调用方处理，队列不因前一次失败而中断。
  writes = task.then(() => undefined, () => undefined);
  return task;
}

function finish(row, message) {
  Object.assign(row, { active: false, message, updated: Date.now() });
}

export function savePlan(plan) {
  return edit((rows) => {
    const index = rows.findIndex((row) => matches(row, plan));
    if (index < 0) rows.push(plan);
    else if (rows[index].active) rows[index] = plan;
    else rows.unshift(plan);
    return true;
  });
}

export function cancelPlan(scope) {
  return edit((rows) => {
    const row = rows.find((item) => matches(item, scope) && item.revision === scope.revision && item.active);
    if (!row) throw new Error('预约已变更或已提交，请查看最新状态。');
    finish(row, '已取消');
    return true;
  });
}

function due(row, now = Date.now()) {
  return (row.at && row.at <= now) || (row.lead && row.expiresAt - row.lead * MINUTE <= now);
}

function trigger(row, usage) {
  const windows = [usage.rate_limit.primary_window, usage.rate_limit.secondary_window].filter(Boolean);
  if (!windows.length || windows.some((win) => !Number.isFinite(win.used_percent) ||
      win.used_percent < 0 || win.used_percent > 100)) throw new Error('无法确认当前用量。');
  if (row.weekly && windows.some((win) => win.limit_window_seconds === WEEK &&
      win.used_percent === 100 && Number.isSafeInteger(win.reset_at) && win.reset_at * 1000 > Date.now())) return WEEKLY;
  if (!due(row)) return null;
  return windows.some((win) => win.used_percent > 0) ? TIMED : UNUSED;
}

// 在发送之前落盘关闭本次授权。进程中断时保留待核对状态，重启不会重复提交。
export function claim(scope, plan, usage) {
  return edit((rows) => {
    const active = rows.filter((row) => row.active && same(row, scope));
    const row = active.find((item) => matches(item, scope));
    if (plan && (!row || row.revision !== plan.revision || expiry(row) <= Date.now() ||
        ![WEEKLY, TIMED].includes(trigger(row, usage)))) {
      throw new Error('预约已取消、已修改或用量已变化。');
    }
    if (row) finish(row, SUBMITTING);
    for (const other of active) {
      if (other !== row && (due(other) || (usage && trigger(other, usage) === WEEKLY))) {
        finish(other, '同次检查已选中另一张卡，本次预约已跳过');
      }
    }
    return Boolean(row || active.some((item) => !item.active));
  });
}

export function recordResult(scope, message, revision) {
  return edit((rows) => {
    const row = rows.find((item) => matches(item, scope) &&
      (revision ? item.revision === revision : item.message === SUBMITTING));
    if (!row || (!row.active && row.message !== SUBMITTING)) return false;
    finish(row, message);
    return true;
  });
}

export async function checkPlans(checkScope, redeem) {
  const chosen = (await chrome.storage.local.get(SELECTION_KEY))[SELECTION_KEY];
  const rows = (await readPlans()).filter((row) => row.active && same(row, chosen))
    .sort((a, b) => expiry(a) - expiry(b));
  const candidates = [];
  for (const row of rows) {
    if (expiry(row) <= Date.now()) await recordResult(row, '已过期，未使用', row.revision);
    else if (row.weekly || due(row)) candidates.push(row);
  }
  if (!candidates.length) return;
  let selected;
  try {
    const session = await checkScope(chosen.userId, chosen.accountId);
    const usage = await fetchUsage(session.accessToken, chosen.accountId);
    for (const row of candidates) {
      const reason = trigger(row, usage);
      if (!reason) continue;
      if (reason === UNUSED) {
        await recordResult(row, '额度完全未使用，已跳过', row.revision);
        continue;
      }
      selected = row;
      await redeem(row, reason);
      break;
    }
  } catch (error) {
    if (selected) await recordResult(selected, '已停止：' + error.message, selected.revision);
    else await edit((stored) => {
      let changed = false;
      for (const row of stored) {
        if (row.active && row.message !== '等待复查：' + error.message &&
            candidates.some((item) => item.revision === row.revision)) {
          row.message = '等待复查：' + error.message;
          row.updated = Date.now();
          changed = true;
        }
      }
      return changed;
    });
  }
}
