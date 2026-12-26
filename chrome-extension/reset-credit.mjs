/** 桌面和插件共用。只允许兑换用户选中的一张卡，绝不交给服务端选卡。 */
export function usableCredit(card) {
  return typeof card?.id === 'string' && Boolean(card.id.trim()) &&
    card.status === 'available' && card.reset_type === 'codex_rate_limits' &&
    (card.expires_at === null || (typeof card.expires_at === 'string' && Date.parse(card.expires_at) > Date.now()));
}

export function selectedCredit(data, id) {
  const matches = data?.credits?.filter((card) => card.id === id);
  if (matches?.length !== 1 || !usableCredit(matches[0]) ||
      (data.available_count != null && !(Number.isSafeInteger(data.available_count) && data.available_count > 0))) {
    throw new Error('所选重置卡已不可用、已到期或明细不完整，请刷新后核对。');
  }
  return matches[0];
}

export function resetDetails(account, card, usage, windowLabel) {
  const limits = usage.rate_limit;
  const windows = [limits.primary_window, limits.secondary_window].map((win, i) => {
    if (!win) return null;
    return windowLabel(win, i ? '长期窗口' : '短期窗口') + '剩余 ' + (100 - win.used_percent) + '%';
  }).filter(Boolean);
  const expiry = card.expires_at === null ? '无到期限制' : new Date(card.expires_at).toLocaleString('zh-CN') + ' 到期';
  return [account, card.title || '重置卡', expiry, windows.join('，') || '未提供额度窗口'].join('\n');
}

export const UNKNOWN_RESULT = '兑换结果未确认，请先刷新并核对官方用量。请勿改用其他卡重试。';

/** 先保存请求号，超时、断线或进程退出后再次确认同一张卡仍复用它。 */
export async function redeemSelected({ requestId, save, clear, check, send }) {
  const id = requestId ?? crypto.randomUUID();
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
    throw new Error('本机兑换请求记录异常，已停止用卡。请到官方用量页核对。');
  }
  if (!requestId) await save(id);
  try { await check(); }
  catch (error) {
    if (!requestId) {
      try { await clear(); }
      catch { throw new Error(error.message + ' 未发送兑换请求，本机请求号清理失败。'); }
    }
    throw error;
  }
  let outcome;
  try { outcome = await send(id); }
  catch (error) {
    const reason = error.rpcCode === -32601 ? '当前 Codex CLI 不支持兑换，请升级或前往官方用量页。' :
      error.rpcCode === -32602 ? '当前 Codex CLI 不接受兑换参数，请升级后再试。' :
      [401, 403].includes(error.httpStatus) ? error.message : null;
    if (reason) {
      try { await clear(); }
      catch { return { message: reason + ' 本机请求号清理失败。' }; }
      return { message: reason };
    }
    return { unknown: true, message: UNKNOWN_RESULT };
  }
  let message;
  switch (outcome) {
    case 'reset': message = '重置卡已使用，符合条件的额度已重置。'; break;
    case 'alreadyRedeemed': message = '该次兑换此前已成功，没有重复扣卡。'; break;
    case 'noCredit': message = '服务端未找到可用重置卡。'; break;
    case 'nothingToReset': message = '当前没有可重置的额度，未使用重置卡。'; break;
    default: return { unknown: true, message: UNKNOWN_RESULT };
  }
  try { await clear(); }
  catch { message += ' 本机请求号清理失败，请核对最新额度。'; }
  return { success: outcome === 'reset' || outcome === 'alreadyRedeemed', message };
}
