'use strict';

/** 只读分析已有会话，不请求模型、不读取凭据；日志只能提供有效速度估算。 */
const fs = require('node:fs').promises;
const path = require('node:path');
const { readRecords, logicalSessionFiles } = require('./history-service');
const DAY_MS = 24 * 60 * 60 * 1000;
const ALLOWED_DAYS = [1, 7, 30, 0];
const MAX_FILES = 2000;
const MAX_FILE_BYTES = 128 * 1024 * 1024;
const MAX_SCAN_BYTES = 512 * 1024 * 1024;
const MAX_SAMPLES = 50000;
const MAX_CACHE_FILES = 128;
const MAX_CACHE_SAMPLES = MAX_SAMPLES;
const MIRROR_WINDOW_MS = 5000;
const UNKNOWN = '未记录';
const CALL_TYPES = new Set(['function_call', 'custom_tool_call']);
const OUTPUT_TYPES = new Set(['function_call_output', 'custom_tool_call_output']);
const END_TYPES = new Set(['task_complete', 'task_completed', 'turn_aborted']);
const ITEM_OUTPUT_TYPES = new Set(['AgentMessage', 'Reasoning', 'Plan']);
const ITEM_TOOL_TYPES = new Set(['CommandExecution', 'DynamicToolCall', 'CollabAgentToolCall']);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const timestamp = (value) => typeof value === 'string' ? Date.parse(value) : NaN;
const text = (value) => typeof value === 'string' && value.trim() ? value : '';
const usageKey = (usage) => usage ? JSON.stringify([usage.input_tokens, usage.cached_input_tokens,
  usage.output_tokens, usage.reasoning_output_tokens, usage.total_tokens]) : null;
const fileKey = (stat) => JSON.stringify([stat.size, stat.mtimeMs, stat.ctimeMs, stat.dev, stat.ino]);

/** 请求终点在工具调用发出时保存，不能用之后到达的工具结果覆盖它。 */
function createAnalyzer(since = 0) {
  let boundary = NaN;
  let request = null;
  let model = UNKNOWN;
  let effort = UNKNOWN;
  let createdAt = 0;
  let sessionId = '';
  let executionId = '';
  let project = UNKNOWN;
  let source = UNKNOWN;
  let turnId = '';
  let continuity = 0;
  let previousTotal = null;
  let observation = null;
  let lastTime = NaN;
  let skipped = 0;
  let duplicates = 0;
  let foreignRecords = 0;
  const responses = new Map();
  const pendingCalls = new Set();
  const samples = [];
  const usageSamples = [];
  let usageSkipped = 0;
  let overflow = false;
  const reset = () => { boundary = NaN; request = null; pendingCalls.clear(); };

  function observeOutput(time, callId = null) {
    if (!request) request = { start: pendingCalls.size ? NaN : boundary, model, effort };
    request.end = time;
    if (callId) pendingCalls.add(callId);
  }

  function sampleFor(current, usage, mismatch) {
    if (!current || current.end < since || current.start < createdAt) return null;
    const seconds = (current.end - current.start) / 1000;
    const reasoning = usage?.reasoning_output_tokens;
    if (mismatch || !count(usage?.output_tokens) || usage.output_tokens === 0 ||
        !Number.isFinite(seconds) || seconds <= 0 || current.model === UNKNOWN ||
        (reasoning !== undefined && (!count(reasoning) || reasoning > usage.output_tokens))) {
      skipped++; return null;
    }
    const sample = { model: current.model, effort: current.effort, source,
      timestamp: new Date(current.end).toISOString(), outputTokens: usage.output_tokens,
      reasoningTokens: reasoning ?? null,
      nonReasoningTokens: reasoning === undefined ? null : usage.output_tokens - reasoning,
      seconds, tokensPerSecond: usage.output_tokens / seconds };
    if (samples.length >= MAX_SAMPLES) { overflow = true; return null; }
    samples.push(sample);
    return sample;
  }

  /** 账本不依赖测速边界；缺失缓存计数保留为未知，绝不补零。 */
  function accountFor(usage, mismatch, time) {
    if (time < since || time < createdAt) return null;
    if (mismatch || !count(usage?.input_tokens) || !count(usage?.output_tokens) ||
        (usage.cached_input_tokens !== undefined && (!count(usage.cached_input_tokens) || usage.cached_input_tokens > usage.input_tokens)) ||
        !Number.isSafeInteger(usage.input_tokens + usage.output_tokens) ||
        (usage.total_tokens !== undefined && usage.total_tokens !== usage.input_tokens + usage.output_tokens)) {
      usageSkipped++; return null;
    }
    const row = { model, effort, source, project, timestamp: new Date(time).toISOString(),
      inputTokens: usage.input_tokens, cachedInputTokens: usage.cached_input_tokens ?? null,
      outputTokens: usage.output_tokens, totalTokens: usage.input_tokens + usage.output_tokens };
    if (usageSamples.length >= MAX_SAMPLES) { overflow = true; return null; }
    usageSamples.push(row); return row;
  }

  function visit(event) {
    const p = event.payload || {};
    const time = timestamp(event.timestamp);
    if (event.type === 'session_meta') {
      sessionId = typeof p.id === 'string' ? p.id : '';
      project = text(p.cwd) || UNKNOWN;
      executionId = text(p.session_id) || sessionId;
      source = p.thread_source === 'subagent' || p.source?.subagent ? 'subagent' :
        text(p.originator) || text(p.source) || UNKNOWN;
      createdAt = timestamp(p.timestamp) || time || 0;
      return;
    }
    if (!Number.isFinite(time)) { reset(); continuity++; return; }
    if (Number.isFinite(lastTime) && time < lastTime) { reset(); continuity++; }
    lastTime = time;
    if (event.type === 'turn_context') {
      turnId = text(p.turn_id) || turnId;
      model = typeof p.model === 'string' ? p.model : UNKNOWN;
      effort = typeof p.effort === 'string' ? p.effort :
        (typeof p.collaboration_mode?.settings?.reasoning_effort === 'string' ? p.collaboration_mode.settings.reasoning_effort : UNKNOWN);
      return;
    }
    if (event.type === 'event_msg' && (p.type === 'task_started' || p.type === 'turn_started')) {
      reset(); continuity++; turnId = text(p.turn_id);
      model = UNKNOWN; effort = UNKNOWN; boundary = time; return;
    }
    if (event.type === 'event_msg' && END_TYPES.has(p.type)) { reset(); return; }
    if (event.type === 'compacted') { reset(); continuity++; return; }
    // 分页日志用 ItemCompleted 保存输出；工具结束时间只能开启下一请求，不能作为模型终点。
    if (event.type === 'event_msg' && (p.type === 'item_started' || p.type === 'item_completed')) {
      if (p.thread_id !== sessionId || (turnId && p.turn_id !== turnId)) return;
      const item = p.item || {};
      const completed = p.type === 'item_completed';
      const start = Number.isSafeInteger(p.started_at_ms) && p.started_at_ms > 0 ? p.started_at_ms : time;
      const end = Number.isSafeInteger(p.completed_at_ms) && p.completed_at_ms > 0 ? p.completed_at_ms : time;
      if (completed && item.type === 'UserMessage') {
        if (request || pendingCalls.size) { reset(); continuity++; return; }
        boundary = end;
      } else if (completed && ITEM_OUTPUT_TYPES.has(item.type)) {
        observeOutput(end);
      } else if (ITEM_TOOL_TYPES.has(item.type)) {
        if (!text(item.id)) { reset(); return; }
        if (!completed || !pendingCalls.has(item.id)) {
          observeOutput(start, item.id);
          // 只有工具完成事件、没有派发时间时，不能把工具运行耗时算作模型耗时。
          if (completed && !(Number.isSafeInteger(p.started_at_ms) && p.started_at_ms > 0)) {
            request.start = NaN; request.missingDispatch = true;
          }
        }
        if (completed) { pendingCalls.delete(item.id); if (!pendingCalls.size) boundary = end; }
      } else if (completed && item.type === 'FunctionCallOutput') {
        pendingCalls.delete(item.id); if (!pendingCalls.size) boundary = end;
      }
      return;
    }
    if (event.type === 'response_item') {
      if (p.type === 'message' && p.role === 'user') {
        // 生成期间插入的用户消息不能当作该请求的开始时间。
        if (request || pendingCalls.size) { reset(); continuity++; return; }
        boundary = time;
      } else if (OUTPUT_TYPES.has(p.type)) {
        pendingCalls.delete(p.call_id);
        if (!pendingCalls.size) boundary = time;
      } else if ((p.type === 'message' && p.role === 'assistant') || p.type === 'reasoning' || CALL_TYPES.has(p.type)) {
        observeOutput(time, CALL_TYPES.has(p.type) ? p.call_id : null);
      }
      return;
    }
    const owned = event.type === 'token_usage_record';
    if (!owned && (event.type !== 'event_msg' || p.type !== 'token_count' || !p.info)) return;
    if (owned && (p.thread_id !== sessionId || p.session_id !== executionId || !text(p.response_id) ||
        !text(p.turn_id) || (turnId && p.turn_id !== turnId))) {
      foreignRecords++; reset(); return;
    }
    const usage = owned ? p.usage : p.info.last_token_usage;
    const total = owned ? p.thread_token_usage : p.info.total_token_usage;
    const key = usageKey(usage);
    const fingerprint = usageKey(total);
    if (owned && responses.has(p.response_id)) {
      const previous = responses.get(p.response_id);
      // 同一响应出现冲突计数时不能任取一个；排除已经采纳的样本。
      if (previous.key !== key) {
        if (previous.sample) { samples.splice(samples.indexOf(previous.sample), 1); previous.sample = null; }
        if (previous.usageSample) { usageSamples.splice(usageSamples.indexOf(previous.usageSample), 1); previous.usageSample = null; }
        usageSkipped++; skipped++;
      } else duplicates++;
      return;
    }
    // 只合并有累计快照或同一已知 turn 内重置证据的相邻新旧格式镜像。
    // 不按 token 数相同就合并不同请求，也不凭累计计数下降认定为新用量。
    const mirror = observation && observation.owned !== owned && observation.continuity === continuity &&
      observation.key === key && (!request || request === observation.request) &&
      (fingerprint && fingerprint === observation.fingerprint || time === observation.time ||
        (turnId && observation.turnId === (owned ? p.turn_id : turnId) &&
          time - observation.time >= 0 && time - observation.time <= MIRROR_WINDOW_MS &&
          count(total?.output_tokens) && count(usage?.output_tokens) && total.output_tokens <= usage.output_tokens));
    if (mirror) {
      duplicates++;
      if (owned) {
        if (!observation.sample && observation.mismatch && observation.rejected) {
          skipped--; observation.sample = sampleFor(observation.request, usage, false);
        }
        if (observation.sample) observation.sample.responseId = p.response_id;
        if (!observation.usageSample && observation.usageRejected) { usageSkipped--; observation.usageSample = accountFor(usage, false, observation.time); }
        responses.set(p.response_id, { key, sample: observation.sample, usageSample: observation.usageSample });
        observation.owned = true;
      }
      if (!owned && total) previousTotal = { fingerprint, input: total.input_tokens, output: total.output_tokens };
      return;
    }
    // 心跳会重复上一请求的 last_token_usage，必须用累计快照去重。
    if (!owned && fingerprint && fingerprint === previousTotal?.fingerprint) { duplicates++; return; }
    const cumulativeMismatch = !owned && total && previousTotal && count(total.output_tokens) &&
      count(previousTotal.output) && count(usage?.output_tokens) && total.output_tokens - previousTotal.output !== usage.output_tokens;
    const cumulativeUsageMismatch = cumulativeMismatch || (!owned && total && previousTotal && count(total.input_tokens) &&
      count(previousTotal.input) && count(usage?.input_tokens) && total.input_tokens - previousTotal.input !== usage.input_tokens);
    if (!owned && total) previousTotal = { fingerprint, input: total.input_tokens, output: total.output_tokens };
    const current = request;
    request = null;
    if (!pendingCalls.size && !(boundary > current?.end) &&
        !(current?.missingDispatch && boundary === current.end)) boundary = time;
    const beforeSkipped = skipped;
    const beforeUsageSkipped = usageSkipped;
    const usageSample = accountFor(usage, cumulativeUsageMismatch, time);
    const sample = sampleFor(current, usage, cumulativeMismatch);
    observation = { owned, key, fingerprint, request: current, sample, mismatch: cumulativeMismatch,
      usageSample, usageRejected: usageSkipped > beforeUsageSkipped, rejected: skipped > beforeSkipped, continuity, time, turnId: owned ? p.turn_id : turnId };
    if (owned) {
      if (sample) sample.responseId = p.response_id;
      responses.set(p.response_id, { key, sample, usageSample });
    }
  }

  return { visit, result: () => ({ sessionId, source, project, samples, usageSamples, usageSkipped, overflow, skipped, duplicates, foreignRecords }) };
}

/** 对读取期间变化的日志拒绝出数，避免把半行、追加内容或旧快照当作完整结果。 */
async function analyzeFile(file, since = 0, maxBytes = MAX_FILE_BYTES) {
  const before = await fs.lstat(file);
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('不支持符号链接或非普通会话文件');
  if (before.size > MAX_FILE_BYTES) throw new Error('单会话超过 128 MB，未统计');
  const analyzer = createAnalyzer(since);
  let read;
  try {
    read = await readRecords(file, analyzer.visit, Infinity, maxBytes);
    const after = await fs.stat(file);
    if (fileKey(before) !== fileKey(after)) throw new Error('会话正在写入，请稍后刷新');
    if (read.errors) throw new Error(`存在 ${read.errors} 行损坏 JSON，未统计该会话`);
    const result = analyzer.result();
    if (result.overflow) throw new Error('单会话用量或测速计数超过 50000 条，未统计该会话');
    return { ...result, readBytes: read.bytes };
  } catch (error) {
    error.readBytes ??= read?.bytes || 0;
    throw error;
  }
}

/** 按用户选择的数据目录扫描；限制范围时明确报告，绝不悄悄把部分结果当作全量。 */
async function scanSpeed(home, options = {}, cache = null) {
  if (!ALLOWED_DAYS.includes(options.days)) throw new Error('请选择有效的统计时间范围。');
  const since = options.days ? Date.now() - options.days * DAY_MS : 0;
  const metric = options.metric === 'usage' ? 'usageSamples' : 'samples';
  const root = await fs.realpath(home);
  const files = [];
  const warnings = [];
  for await (const file of logicalSessionFiles(root)) {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) { warnings.push(`${file}：不是普通会话文件，未统计。`); continue; }
    files.push({ file, size: stat.size, modified: stat.mtimeMs, key: fileKey(stat) });
  }
  files.sort((a, b) => b.modified - a.modified);
  if (files.length > MAX_FILES) warnings.push(`共有 ${files.length} 个文件，本次最多读取最近修改的 ${MAX_FILES} 个。`);
  let bytes = 0;
  let scanned = 0;
  let cachedFiles = 0;
  let readBytes = 0;
  let skipped = 0;
  let duplicates = 0;
  let foreignRecords = 0;
  let sampleCount = 0;
  const sessions = new Map();
  const seenIds = new Set();
  const duplicateIds = new Set();
  for (const item of files.slice(0, MAX_FILES)) {
    const name = path.relative(root, item.file);
    if (item.size > MAX_FILE_BYTES) { warnings.push(`${name}：单会话超过 128 MB，未统计。`); continue; }
    if (bytes + item.size > MAX_SCAN_BYTES || sampleCount >= MAX_SAMPLES) {
      warnings.push('已达到本次扫描上限（512 MB 或 50000 个样本），后续文件未统计。'); break;
    }
    bytes += item.size; scanned++;
    try {
      let cached = cache?.get(item.file);
      let result;
      if (cached?.key === item.key) {
        if (fileKey(await fs.lstat(item.file)) !== item.key) throw new Error('会话正在写入，请稍后刷新');
        result = cached.result;
        if (bytes + Math.max(0, result.readBytes - item.size) > MAX_SCAN_BYTES) {
          warnings.push('已达到本次扫描上限（512 MB，压缩文件按解压后计），后续文件未统计。'); break;
        }
        bytes += Math.max(0, result.readBytes - item.size);
        cachedFiles++;
        cache.delete(item.file); cache.set(item.file, cached);
      } else {
        cache?.delete(item.file);
        result = await analyzeFile(item.file, 0, Math.min(MAX_FILE_BYTES, MAX_SCAN_BYTES - bytes + item.size));
        readBytes += result.readBytes;
        bytes += Math.max(0, result.readBytes - item.size);
        if (fileKey(await fs.lstat(item.file)) !== item.key) throw new Error('会话正在写入，请稍后刷新');
        if (cache && result.samples.length + result.usageSamples.length <= MAX_CACHE_SAMPLES) {
          cache.set(item.file, { key: item.key, result });
          let retained = [...cache.values()].reduce((sum, value) => sum + (value.result.samples.length + value.result.usageSamples.length), 0);
          while (cache.size > MAX_CACHE_FILES || retained > MAX_CACHE_SAMPLES) {
            const oldest = cache.keys().next().value;
            retained -= cache.get(oldest).result.samples.length + cache.get(oldest).result.usageSamples.length; cache.delete(oldest);
          }
        }
      }
      result = { ...result, samples: result[metric].filter((sample) => Date.parse(sample.timestamp) >= since) };
      skipped += metric === 'usageSamples' ? result.usageSkipped : result.skipped;
      duplicates += result.duplicates; foreignRecords += result.foreignRecords;
      if (!result.sessionId) { warnings.push(`${name}：缺少会话 ID，未统计。`); continue; }
      if (seenIds.has(result.sessionId) || duplicateIds.has(result.sessionId)) {
        sampleCount -= sessions.get(result.sessionId)?.samples.length || 0;
        sessions.delete(result.sessionId); duplicateIds.add(result.sessionId);
        warnings.push(`${name}：会话 ID 重复，已排除该 ID 的所有文件。`); continue;
      }
      seenIds.add(result.sessionId);
      if (!result.samples.length) continue;
      // 明细限制以完整会话为单位，不截断单个会话后冒充全量统计。
      if (sampleCount + result.samples.length > MAX_SAMPLES) { warnings.push(`${name}：样本数量超过本次上限，未统计该会话。`); continue; }
      sampleCount += result.samples.length;
      sessions.set(result.sessionId, { id: result.sessionId, source: result.source, project: result.project, file: name, samples: result.samples });
    } catch (error) {
      bytes += Math.max(0, (error.readBytes || 0) - item.size);
      readBytes += error.readBytes || 0;
      warnings.push(`${name}：${error.message}`);
    }
  }
  if (cache) {
    const present = new Set(files.map((item) => item.file));
    for (const file of cache.keys()) if (!present.has(file)) cache.delete(file);
  }
  return { home: root, scanned, cachedFiles, readBytes, totalFiles: files.length, skipped, duplicates, foreignRecords, warnings,
    fetchedAt: Date.now(), sessions: [...sessions.values()] };
}

/** 缓存只保留本机内存中的数值；换目录或文件元数据变化后重新读取。 */
function createSpeedScanner() {
  const cache = new Map();
  let currentHome = '';
  return async (home, options) => {
    const root = await fs.realpath(home);
    if (root !== currentHome) { cache.clear(); currentHome = root; }
    return scanSpeed(root, options, cache);
  };
}

module.exports = { createAnalyzer, analyzeFile, scanSpeed, createSpeedScanner };
