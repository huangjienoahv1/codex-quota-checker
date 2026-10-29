'use strict';

/** 只读取官方公共状态，不读取账号、凭据或聊天资料。 */
const STATUS_URL = 'https://status.openai.com/';
const SUMMARY_URL = STATUS_URL + 'api/v2/summary.json';
const COMPONENTS_URL = STATUS_URL + 'api/v2/components.json';
const REQUEST_TIMEOUT_MS = 12000;
const CACHE_MS = 60000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_INCIDENTS = 10;
const CODEX_NAMES = new Set(['Codex', 'Codex Web', 'Codex API', 'CLI', 'VS Code extension', 'Codex in ChatGPT Desktop']);
const OVERALL_LABELS = Object.freeze({ none: '所有服务正常', minor: '部分服务异常', major: '服务严重异常', critical: '服务大范围异常', maintenance: '维护中' });
const COMPONENT_LABELS = Object.freeze({ operational: '正常', degraded_performance: '性能下降', partial_outage: '部分中断', major_outage: '严重中断', under_maintenance: '维护中' });
const INCIDENT_LABELS = Object.freeze({ investigating: '调查中', identified: '已定位', monitoring: '观察恢复中', scheduled: '计划维护', in_progress: '维护中', verifying: '验证中' });
const stateLabel = (labels, value) => Object.hasOwn(labels, value) ? labels[value] : '状态未知';
const parsedTime = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const limitedText = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';

async function readJson(fetcher, url) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: 'error', credentials: 'omit', cache: 'no-store' });
  if (!response.ok) throw new Error('官方状态接口返回 HTTP ' + response.status);
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error('官方状态响应超过大小限制');
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('官方状态接口未返回有效 JSON'); }
}

function normalizeStatus(summary, details, fetchedAt) {
  if (!summary?.page?.id || typeof summary.status?.indicator !== 'string' || !Array.isArray(summary.incidents) || !Array.isArray(details?.components) ||
      summary.incidents.some((item) => !item || typeof item.name !== 'string' || typeof item.status !== 'string')) {
    throw new Error('官方状态数据结构未识别，请打开官网核对');
  }
  const relevant = details.components.filter((item) => item && CODEX_NAMES.has(item.name));
  if (relevant.some((item) => item.page_id !== summary.page.id)) throw new Error('官方组件与状态页标识不一致');
  const components = relevant.map((item) => ({
    name: item.name, status: typeof item.status === 'string' ? item.status : 'unknown',
    label: stateLabel(COMPONENT_LABELS, item.status), updatedAt: parsedTime(item.updated_at),
  }));
  const active = summary.incidents.filter((item) => item && !['resolved', 'postmortem', 'completed'].includes(item.status));
  const incidents = active.slice(0, MAX_INCIDENTS).map((item) => {
    if (typeof item.name !== 'string' || typeof item.status !== 'string') throw new Error('官方事件数据结构未识别');
    const updates = Array.isArray(item.incident_updates) ? item.incident_updates : [];
    const latest = [...updates].sort((a, b) => (parsedTime(b?.display_at || b?.created_at) || 0) - (parsedTime(a?.display_at || a?.created_at) || 0))[0];
    return { name: limitedText(item.name, 300), status: item.status, label: stateLabel(INCIDENT_LABELS, item.status),
      body: limitedText(latest?.body, 3000), updatedAt: parsedTime(item.updated_at) };
  });
  return { fetchedAt, updatedAt: parsedTime(summary.page.updated_at), indicator: summary.status.indicator,
    label: stateLabel(OVERALL_LABELS, summary.status.indicator), description: limitedText(summary.status.description, 300),
    components, incidents, incidentCount: active.length };
}

/** 手动与自动查询共用在途请求；一分钟内复用成功结果，失败不缓存为正常。 */
function createStatusReader(fetcher = globalThis.fetch) {
  let snapshot = null, pending = null;
  return function readStatus() {
    if (pending) return pending;
    if (snapshot && Date.now() - snapshot.fetchedAt < CACHE_MS) return Promise.resolve(snapshot);
    pending = Promise.all([readJson(fetcher, SUMMARY_URL), readJson(fetcher, COMPONENTS_URL)])
      .then(([summary, details]) => {
        snapshot = normalizeStatus(summary, details, Date.now());
        return snapshot;
      }).finally(() => { pending = null; });
    return pending;
  };
}

module.exports = { createStatusReader, normalizeStatus, STATUS_URL };
