/** 桌面主进程与扩展后台共用。只返回额度和计数，不返回聊天、标题或标识。 */
const PRO_MODELS = new Map([['gpt-6-pro', 'GPT-6 Pro'], ['gpt-5-6-pro', 'GPT-5.6 Sol Pro']]);
const PAGE_SIZE = 50;
const MAX_LIST_PAGES = 30;
const MAX_CHATS = 120;
const MAX_RANGE_MS = 32 * 86400000;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
const SCAN_TIMEOUT_MS = 120000;
const CONCURRENCY = 2;
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const count = (n) => Number.isSafeInteger(n) && n >= 0;
function timestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value * 1000;
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value)
    ? Date.parse(value) : NaN;
}

/** 仅接受明确指向 Pro 的条目。通用 reason 限制只有重置时间吻合时才用于确认耗尽。 */
export function readProLimits(data) {
  const rows = [];
  if (!Array.isArray(data?.model_limits)) return { rows, warning: '接口未提供模型限制列表。' };
  const blocked = Array.isArray(data.blocked_features) ? data.blocked_features : [];
  let warning = null;
  for (const [slug, label] of PRO_MODELS) {
    const matches = data.model_limits.filter((entry) => entry?.model_slug === slug);
    if (!matches.length) continue;
    const [item] = matches;
    const time = timestamp(item.resets_after ?? item.reset_after);
    const resetAt = Number.isFinite(time) ? time : null;
    const remaining = count(item.remaining) ? item.remaining : null;
    const reason = resetAt !== null && blocked.some((entry) =>
      entry?.name === 'reason' && timestamp(entry.resets_after) === resetAt);
    if (matches.length !== 1 || (item.remaining != null && remaining == null) ||
        (reason && remaining > 0) || (resetAt === null && (item.resets_after ?? item.reset_after) != null)) {
      warning = '部分 Pro 限额字段异常或冲突，请在 ChatGPT 核对。';
      continue;
    }
    if (remaining === null && resetAt === null) {
      warning = 'Pro 限制信息不完整，无法确认剩余次数。';
      continue;
    }
    rows.push({ label, remaining, resetAt, exhausted: remaining === 0 || reason });
  }
  return { rows, warning };
}

function userParent(node, mapping) {
  const visited = new Set();
  while (node?.parent && !visited.has(node.parent)) {
    visited.add(node.parent);
    node = mapping[node.parent];
    if (node?.message?.author?.role === 'user') return node.message.id || node.id;
  }
  return null;
}

/** 仅统计用户可见的成功最终答复。相同轮次的工具事件、评论、多份最终答复只计一次。 */
function collectTurns(detail, since, until, turns, warnings) {
  const mapping = detail?.mapping;
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping) || !Object.keys(mapping).length) {
    warnings.add('部分会话缺少消息结构');
    return false;
  }
  for (const node of Object.values(mapping)) {
    const msg = node?.message;
    const meta = msg?.metadata;
    if (msg?.author?.role !== 'assistant' || msg.end_turn !== true ||
        msg.status !== 'finished_successfully' || meta?.is_visually_hidden_from_conversation ||
        (msg.recipient != null && msg.recipient !== 'all') ||
        (msg.channel != null && msg.channel !== 'final')) continue;
    const model = meta?.resolved_model_slug || meta?.model_slug;
    if (model && !PRO_MODELS.has(model)) continue;
    const time = timestamp(msg.create_time);
    if (time < since || time > until) continue;
    if (!model || !Number.isFinite(time)) {
      warnings.add('部分答复缺少模型或时间');
      continue;
    }
    const exchange = meta.turn_exchange_id;
    const parent = !exchange && userParent(node, mapping);
    const key = exchange || parent || msg.id;
    if (!validId(key)) {
      warnings.add('部分 Pro 回复缺少有效轮次标识');
      continue;
    }
    if (!exchange && !parent) warnings.add('部分回复只能按消息去重');
    turns.add((exchange ? 'turn:' : parent ? 'user:' : 'message:') + key);
  }
  return true;
}

/** 限制响应解压后的字节数。拒绝跳转和跨账号响应，不将接口正文带入日志或报错。 */
function makeReader({ token, accountId, web }, signal) {
  let totalBytes = 0;
  return async (path) => {
    if (signal.aborted) throw new Error('读取聊天超时或已取消');
    let response;
    try {
      response = await fetch('https://chatgpt.com/backend-api/' + path, {
        headers: { Authorization: 'Bearer ' + token, 'chatgpt-account-id': accountId, Accept: 'application/json',
          ...(web ? {} : { 'User-Agent': 'codex_cli_rs/1.0', originator: 'codex_cli_rs' }) },
        redirect: 'error', cache: 'no-store', credentials: web ? 'include' : 'omit',
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('HTTP ' + response.status);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let size = 0, text = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        totalBytes += value.byteLength;
        if (size > MAX_BODY_BYTES || totalBytes > MAX_TOTAL_BYTES) {
          await reader.cancel();
          throw new Error('超出读取大小限制');
        }
        text += decoder.decode(value, { stream: true });
      }
      const data = JSON.parse(text + decoder.decode());
      if (data?.account_id && data.account_id !== accountId) throw new Error('工作区不匹配');
      return data;
    } catch (err) {
      if (/^(HTTP \d{3}|超出读取大小限制|工作区不匹配)$/.test(err.message)) throw err;
      if (err instanceof SyntaxError) throw new Error('聊天接口返回格式异常');
      throw new Error(signal.aborted || err.name === 'TimeoutError' ? '读取聊天超时或已取消' : '聊天接口网络请求失败');
    }
  };
}

/** 普通与归档列表使用 offset，项目列表和项目会话使用 cursor。按会话 ID 去重。 */
async function listChats(read, accountId, since, warnings) {
  const ids = new Set();
  let pages = 0;
  const add = (items) => {
    let allOlder = items.length > 0;
    for (const item of items) {
      if (item?.workspace_id && item.workspace_id !== accountId) {
        warnings.add('已排除工作区不匹配的会话');
        continue;
      }
      const updated = timestamp(item?.update_time);
      if (updated < since) continue;
      allOlder = false;
      if (!validId(item?.id)) warnings.add('部分会话标识无效');
      else if (ids.size < MAX_CHATS) ids.add(item.id);
      else if (!ids.has(item.id)) warnings.add('达到 ' + MAX_CHATS + ' 个会话上限');
    }
    return allOlder && items.some((item) => item && !item.pinned_time);
  };
  const page = async (path) => {
    if (++pages > MAX_LIST_PAGES) throw new Error('达到列表分页上限');
    const data = await read(path);
    if (!Array.isArray(data?.items)) throw new Error('聊天列表结构异常');
    if (data.has_missing_conversations) warnings.add('服务器提示有会话未返回');
    return data;
  };
  for (const archived of [false, true]) {
    let offset = 0;
    while (true) {
      const data = await page('conversations?order=updated&limit=' + PAGE_SIZE + '&offset=' + offset +
        (archived ? '&is_archived=true' : ''));
      if (data.offset !== offset) throw new Error('聊天列表分页位置异常');
      const old = add(data.items);
      offset += data.items.length;
      if (old || (count(data.total) && offset >= data.total)) break;
      if (!data.items.length || (data.total == null && data.items.length < PAGE_SIZE)) {
        if (data.total != null || data.cursor) warnings.add('聊天列表分页不完整');
        break;
      }
      if (ids.size >= MAX_CHATS) { warnings.add('聊天列表未读取完'); break; }
    }
  }
  async function pagesByCursor(path, visit, cursor = null) {
    const visited = new Set();
    do {
      if (visited.has(cursor)) throw new Error('项目列表返回重复分页标识');
      visited.add(cursor);
      const data = await page(path + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''));
      await visit(data.items);
      if (!Object.hasOwn(data, 'cursor') || (data.cursor != null && typeof data.cursor !== 'string')) {
        throw new Error('项目分页格式异常');
      }
      cursor = data.cursor;
    } while (cursor);
  }
  await pagesByCursor('gizmos/snorlax/sidebar', async (items) => {
    for (const item of items) {
      const project = item?.gizmo?.gizmo ?? item?.gizmo;
      const id = project?.id;
      if (!validId(id) || !id.startsWith('g-p-')) { warnings.add('部分项目无法识别'); continue; }
      if (project.workspace_id && project.workspace_id !== accountId) { warnings.add('已排除其他工作区项目'); continue; }
      await pagesByCursor('gizmos/' + id + '/conversations', add, '0');
    }
  });
  return [...ids];
}

/** 只在手动操作时运行。结果缺少覆盖范围时仅报告已观察轮次，避免把漏算显示成可用余额。 */
export async function estimateProUsage(auth, { since, limit }, cancelSignal) {
  const until = Date.now();
  if (!auth?.token || !auth.accountId) throw new Error('请先登录并选择 ChatGPT 账户。');
  if (!Number.isSafeInteger(since) || since > until || since < until - MAX_RANGE_MS) {
    throw new Error('起点须在过去 32 天内。');
  }
  if (!count(limit) || !limit) throw new Error('请填写有效的周期总次数。');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SCAN_TIMEOUT_MS);
  const signal = cancelSignal ? AbortSignal.any([controller.signal, cancelSignal]) : controller.signal;
  const read = makeReader(auth, signal);
  const warnings = new Set(), turns = new Set();
  try {
    const ids = await listChats(read, auth.accountId, since, warnings);
    let index = 0, scanned = 0;
    async function scanNext() {
      while (index < ids.length && !signal.aborted) {
        const id = ids[index++];
        const detail = await read('conversation/' + id);
        if ((detail?.conversation_id ?? detail?.id) !== id || (detail.workspace_id && detail.workspace_id !== auth.accountId)) {
          throw new Error('会话与当前查询范围不匹配');
        }
        if (detail.owner != null && (!auth.userId || (detail.owner.user_id ?? detail.owner.id ?? detail.owner) !== auth.userId)) {
          warnings.add('已跳过归属不明的共享聊天');
          continue;
        }
        if (collectTurns(detail, since, until, turns, warnings)) scanned++;
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, scanNext));
    if (cancelSignal?.aborted) throw new Error('已取消聊天历史估算。');
    if (controller.signal.aborted) throw new Error('读取超时，请缩短统计范围。');
    const used = turns.size;
    return { since, until, limit, used, scanned, remaining: warnings.size || used > limit ? null : limit - used,
      warnings: [...warnings] };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
