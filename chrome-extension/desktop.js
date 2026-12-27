'use strict';

import { PAIR_KEY, QUERY_MESSAGE } from './core.js';

const PAIR_TIMEOUT_MS = 75000;
const LOCAL_TIMEOUT_MS = 5000;
const status = document.getElementById('status');
const pair = document.getElementById('pair');
const text = (value) => typeof value === 'string' ? value.trim().slice(0, 160) : '';

async function digest(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, '0')).join('');
}

async function authorize(key) {
  const hash = await digest(key);
  if ((await chrome.storage.local.get(PAIR_KEY))[PAIR_KEY] === hash) return true;
  status.textContent = '请核对桌面程序的配对码';
  document.getElementById('code').textContent = hash.slice(0, 8).toUpperCase();
  pair.hidden = false;
  const approved = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), PAIR_TIMEOUT_MS);
    for (const id of ['allow', 'deny']) {
      document.getElementById(id).onclick = () => { clearTimeout(timer); resolve(id === 'allow'); };
    }
  });
  pair.hidden = true;
  if (approved) await chrome.storage.local.set({ [PAIR_KEY]: hash });
  return approved;
}

function limits(value) {
  const windowData = (win) => win == null ? null : {
    used_percent: win.used_percent, limit_window_seconds: win.limit_window_seconds,
    reset_at: win.reset_at, reset_after_seconds: win.reset_after_seconds,
  };
  return { allowed: value?.allowed, limit_reached: value?.limit_reached,
    primary_window: windowData(value?.primary_window), secondary_window: windowData(value?.secondary_window) };
}

// 仅从本次成功查询中挑选账号面板需要的字段，不回传原始 ID、卡号、缓存或错误正文。
async function collect() {
  const response = await chrome.runtime.sendMessage({ type: QUERY_MESSAGE });
  const data = response?.snapshot;
  if (!response?.ok || !data?.usage || data.cached || data.lastError || !data.accountId || !data.userId) {
    if (response?.accounts?.length) return { error: '请先在这个插件弹窗中选择查询账户。' };
    if (/401|登录|会话令牌/.test(response?.error)) return { error: '请在此 Chrome 资料中重新登录 ChatGPT。' };
    if (/403/.test(response?.error)) return { error: '访问受限，请核对账户权限和网络。' };
    return { error: '未获得实时额度，请打开该资料的插件查看原因。' };
  }
  const usage = data.usage;
  const user = data.userId.includes('@') ? ['email', data.userId.trim().toLowerCase()] : ['subject', data.userId];
  const identityKey = await digest(JSON.stringify([data.accountId, user]));
  const extra = usage.additional_rate_limits;
  const credits = !data.creditsError && !data.creditsPending && Array.isArray(data.credits?.credits)
    ? { available_count: data.credits.available_count, credits: data.credits.credits.filter((card) => card.status === 'available')
      .map((card) => ({ status: 'available', title: text(card.title), expires_at: card.expires_at })) } : null;
  return { ok: true, identityKey, fetchedAt: data.savedAt, credits, usage: {
    email: text(usage.email), plan_type: text(usage.plan_type), rate_limit: limits(usage.rate_limit),
    additional_rate_limits: Array.isArray(extra) ? extra.map((item) => ({
      limit_name: text(item?.limit_name), metered_feature: text(item?.metered_feature), rate_limit: limits(item?.rate_limit),
    })) : extra == null ? null : false,
  } };
}

async function run() {
  const match = /^#([1-9][0-9]{0,4})\/([a-f0-9]{64})$/.exec(location.hash);
  history.replaceState(null, '', location.pathname);
  if (!match || Number(match[1]) > 65535 || window.top !== window) throw new Error('invalid request');
  const endpoint = 'http://127.0.0.1:' + match[1] + '/' + match[2];
  const send = async (route, body) => {
    const response = await fetch(endpoint + route, { method: 'POST', body, redirect: 'error',
      credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(LOCAL_TIMEOUT_MS) });
    if (!response.ok) throw new Error('connection rejected');
    return response.text();
  };
  const key = await send('/connect', '');
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('invalid desktop');
  let result;
  try {
    if (await authorize(key)) {
      status.textContent = '正在查询此个人资料的额度和重置卡…';
      result = await collect();
      if ((await chrome.storage.local.get(PAIR_KEY))[PAIR_KEY] !== await digest(key)) {
        result = { error: '已解除桌面配对，本次结果未回传。' };
      }
    } else result = { error: '配对已取消或超时。' };
  } catch { result = { error: '插件查询失败，请重新加载插件后重试。' }; }
  await send('/result', JSON.stringify(result));
  status.textContent = '请返回桌面账号面板查看结果。可以关闭本页。';
  window.close();
}

run().catch(() => { status.textContent = '桌面连接已失效或被阻止，请从账号面板重新发起查询。'; });
