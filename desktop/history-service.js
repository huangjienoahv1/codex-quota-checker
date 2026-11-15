'use strict';

/**
 * 本地历史服务：显式扫描 → 只读诊断 → 修复预览 → 备份及选中修复 → 条件还原。
 * 不在模块加载时读取用户数据，不改登录、模型或数据库结构；所有写入由桌面确认触发。
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { parse: parseToml } = require('smol-toml');
const DEFAULT_PROVIDER = 'openai';
const INDEX_NAME = 'session_index.jsonl';
const SESSION_DIRS = ['sessions', 'archived_sessions'];
const SCAN_LINE_LIMIT = 300;
const SCAN_CONCURRENCY = 4;
const SCAN_CACHE_LIMIT = 2000;
const SCAN_MODE = { QUICK: 'quick', DIAGNOSTIC: 'diagnostic' };
const SCAN_DB_FIELDS = ['id', 'name', 'title', 'cwd', 'model_provider', 'archived', 'has_user_event', 'rollout_path', 'updated_at', 'updated_at_ms'];
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
const ZSTD_WINDOW_LOG_MAX = 27;
const MAX_VIEW_CHARS = 4 * 1024 * 1024;
const MAX_SELECTION = 200;
const PLAN_TTL_MS = 10 * 60 * 1000;
const WATCH_INTERVAL_MS = 5000;
const FORMAT_VERSION = 1;
const FULL_BACKUP_KIND = 'full';
const LOG_BACKUP_KIND = 'logs';
const LOG_BACKUP_MODE = { RANGE: 'range', SELECTED: 'selected' };
const MAX_BACKUP_NAME = 80;
const BACKUP_PREVIEW_LIMIT = 20;
const BACKUP_KINDS = new Set(['all', FULL_BACKUP_KIND, LOG_BACKUP_KIND, 'repair', 'project-membership', 'restore']);
const BACKUP_ATTENTION_STATUSES = new Set(['failed', 'copying', 'prepared', 'needs-attention', 'undo-prepared', 'invalid']);
const BACKUP_FILTER_STATUSES = new Set(['all', 'completed', 'applied', 'restored', 'attention']);
const SESSION_SCOPE = { ALL: 'all', ACTIVE: 'active', ARCHIVED: 'archived' };
const FULL_BACKUP_STATUS = { COPYING: 'copying', COMPLETED: 'completed', FAILED: 'failed' };
const BACKUP_FILE_KIND = { SESSION: 'session', INDEX: 'index', DATABASE: 'database' };
const FULL_BACKUP_INDEXES = [INDEX_NAME, 'history.jsonl'];
const CHAT_DATABASE_PATTERN = /^(?:state|thread_history)_\d+\.sqlite$/;
const BACKUP_PROGRESS_INTERVAL_MS = 250;
const json = (value) => JSON.stringify(value);
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const statDate = (value) => new Date(value);
const defaultHome = () => path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
const isCompressedSession = (file) => file.endsWith('.jsonl.zst');
const isSessionFile = (file) => file.endsWith('.jsonl') || isCompressedSession(file);
const logicalSessionPath = (file) => isCompressedSession(file) ? file.slice(0, -4) : file;
const statSignature = (stat) => json([stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino]);
let zstdIntegrityError;

/** 日历日期使用本机时区，结束日取下一天零点，兼容夏令时和月底。 */
function dateRange(options) {
  const parse = (value) => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('请选择有效的开始和结束日期。');
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(year, month - 1, day);
    if (year < 2000 || date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) throw new Error('日期不存在。');
    return date;
  };
  const from = parse(options?.from), end = parse(options?.to);
  if (from > end) throw new Error('开始日期不能晚于结束日期。');
  const until = new Date(end); until.setDate(until.getDate() + 1);
  return { from: options.from, to: options.to, start: from.getTime(), until: until.getTime() };
}

function updatedTime(row, stat) {
  const time = Number(row?.updated_at_ms) || Number(row?.updated_at) * 1000;
  return Number.isFinite(time) && time > 0 ? time : stat.mtimeMs;
}

/** 旧 Node 的 Zstandard 实现会静默接受截断帧；仅在原生完整性校验可靠时开放读取。 */
function assertZstdIntegrity() {
  if (zstdIntegrityError === undefined) {
    let message = null;
    if (typeof zlib.createZstdDecompress !== 'function' || typeof zlib.zstdCompressSync !== 'function') {
      message = '当前运行环境不支持 Zstandard，请使用新版桌面程序或支持 Zstandard 的 Node.js。';
    } else {
      const probe = zlib.zstdCompressSync(Buffer.from('Zstandard integrity probe'));
      let rejected = false;
      try { zlib.zstdDecompressSync(probe.subarray(0, -1)); } catch { rejected = true; }
      if (!rejected) message = '当前 Node.js 的 Zstandard 实现无法识别截断文件，已停止读取压缩会话。请升级 Node.js 或使用新版桌面程序。';
    }
    zstdIntegrityError = message;
  }
  if (zstdIntegrityError) throw new Error(zstdIntegrityError);
}

/** 可选文件缺失不等于读取失败；权限、损坏和其他 I/O 异常继续向调用方报告。 */
async function optionalFile(file) {
  try { return await fsp.readFile(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

/** 拒绝符号链接及越界路径，防止从会话索引中的任意路径修改其他文件。 */
async function regularFile(file, root) {
  const resolved = await fsp.realpath(file);
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error('文件不在已选择的数据目录内：' + file);
  }
  const stat = await fsp.lstat(file);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('不支持符号链接或非普通文件：' + file);
  return stat;
}

/** 流式读取普通及 Zstandard JSONL；压缩内容按解压后的大小限流，不写出临时明文。 */
async function readRecords(file, visitor, limit = Infinity, maxBytes = isCompressedSession(file) ? MAX_DECOMPRESSED_BYTES : Infinity) {
  const compressed = isCompressedSession(file);
  if (compressed) assertZstdIntegrity();
  const decoder = compressed ? zlib.createZstdDecompress({ params: { [zlib.constants.ZSTD_d_windowLogMax]: ZSTD_WINDOW_LOG_MAX } }) : null;
  const input = fs.createReadStream(file);
  if (decoder) input.on('error', (error) => decoder.destroy(error));
  const stream = decoder ? input.pipe(decoder) : input;
  let pending = Buffer.alloc(0);
  let lines = 0;
  let errors = 0;
  let bytes = 0;
  const visit = (raw) => {
    lines++;
    const text = raw.toString('utf8').replace(/^\uFEFF/, '').trim();
    if (!text) return;
    let record;
    try { record = JSON.parse(text); } catch { errors++; return; }
    visitor(record, lines);
  };
  try {
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (bytes > maxBytes) throw new Error('会话读取超过本次字节上限（压缩文件按解压后计），已停止读取。');
      pending = Buffer.concat([pending, chunk]);
      let offset;
      while ((offset = pending.indexOf(10)) >= 0) {
        if (offset > MAX_LINE_BYTES) throw new Error('JSONL 单行超过 16 MB，已停止读取。');
        visit(pending.subarray(0, offset));
        pending = pending.subarray(offset + 1);
        if (lines >= limit) return { errors, limited: true, bytes };
      }
      if (pending.length > MAX_LINE_BYTES) throw new Error('JSONL 单行超过 16 MB，已停止读取。');
    }
    if (pending.length) visit(pending);
    return { errors, limited: false, bytes };
  } catch (error) {
    error.readBytes = bytes;
    throw error;
  } finally { stream.destroy(); input.destroy(); }
}

/** 只遍历指定会话目录，不跟随目录符号链接，不扫描凭据或应用私有缓存。 */
async function* sessionFiles(directory, strict = false) {
  let entries;
  try {
    if ((await fsp.lstat(directory)).isSymbolicLink()) throw new Error('会话目录不能是符号链接：' + directory);
    entries = await fsp.readdir(directory, { withFileTypes: true });
  }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (strict && entry.isSymbolicLink()) throw new Error('全量备份不支持会话目录中的符号链接：' + file);
    if (entry.isDirectory()) yield* sessionFiles(file, strict);
    else if (entry.isFile() && isSessionFile(entry.name)) yield file;
  }
}

/** 只读视图按逻辑路径去重：同目录普通版优先，sessions 优先于 archived_sessions。备份仍遍历全部副本。 */
async function* logicalSessionFiles(home) {
  const seen = new Set();
  for (const directory of SESSION_DIRS) {
    const root = path.join(home, directory);
    const candidates = new Map();
    for await (const file of sessionFiles(root)) {
      const key = logicalSessionPath(path.relative(root, file));
      if (!candidates.has(key) || !isCompressedSession(file)) candidates.set(key, file);
    }
    for (const [key, file] of candidates) {
      if (seen.has(key)) continue;
      seen.add(key);
      yield file;
    }
  }
}

/** 保留索引中每一行的原始换行和文字；新增及撤销只作用于本次选中的 ID。 */
function indexLines(buffer) {
  const lines = (buffer?.toString('utf8') || '').match(/[^\n]*\n|[^\n]+$/g) || [];
  return lines.map((raw) => {
    const text = raw.replace(/^\uFEFF/, '').trim();
    if (!text) return { raw, record: null };
    return { raw, record: JSON.parse(text) };
  });
}

/** SQLite 扫描以只读打开；写入不创建数据库、不迁移表结构、不加载扩展。 */
function openDatabase(file, readOnly = true) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('状态数据库不是普通文件。');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly, allowExtension: false });
  db.exec('PRAGMA busy_timeout = 1000');
  return db;
}

/** 指纹由全文件字节计算，防止预览后继续写入的会话被旧版本覆盖。 */
async function fileHash(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** 同目录暂存并同步到磁盘，之后由调用方执行原子替换。 */
async function stageBuffer(file, buffer, mode) {
  const temp = file + '.quota-' + crypto.randomUUID() + '.tmp';
  const handle = await fsp.open(temp, 'wx', mode || 0o600);
  try { await handle.writeFile(buffer); await handle.sync(); }
  catch (error) { await fsp.unlink(temp).catch(() => {}); throw error; }
  finally { await handle.close(); }
  return temp;
}

/** 写入目标必须位于数据根目录内，且所有已存在的父目录不能是符号链接。 */
async function safeDestination(file, root) {
  const relative = path.relative(root, path.resolve(file));
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('写入目标越出数据目录。');
  const parts = relative.split(path.sep);
  let current = root;
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    try {
      const stat = await fsp.lstat(current);
      if (stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory())) throw new Error('写入路径包含链接或非目录：' + current);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

/** 仅替换 session_meta 首行，逐字节复制其余正文，保留 CRLF/LF 与权限。 */
async function stageSession(file, provider, stat) {
  const input = await fsp.open(file, 'r');
  const chunks = [];
  let position = 0;
  let end = -1;
  try {
    while (end < 0 && position <= MAX_LINE_BYTES) {
      const chunk = Buffer.alloc(64 * 1024);
      const { bytesRead } = await input.read(chunk, 0, chunk.length, position);
      if (!bytesRead) break;
      chunks.push(chunk.subarray(0, bytesRead));
      position += bytesRead;
      end = Buffer.concat(chunks).indexOf(10);
    }
  } finally { await input.close(); }
  const head = Buffer.concat(chunks);
  if (end < 0) throw new Error('会话缺少完整的首行元数据，不能改写。');
  const original = head.subarray(0, end).toString('utf8');
  const meta = JSON.parse(original.replace(/^\uFEFF/, '').trim());
  if (meta.type !== 'session_meta' || !meta.payload?.id) throw new Error('首行不是有效的会话元数据。');
  meta.payload.model_provider = provider;
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  const newline = original.endsWith('\r') ? '\r\n' : '\n';
  const temp = file + '.quota-' + crypto.randomUUID() + '.tmp';
  const output = await fsp.open(temp, 'wx', stat.mode);
  try {
    await output.writeFile(bom + json(meta) + newline);
    for await (const chunk of fs.createReadStream(file, { start: end + 1 })) await output.writeFile(chunk);
    await output.sync();
  } catch (error) { await fsp.unlink(temp).catch(() => {}); throw error; }
  finally { await output.close(); }
  await fsp.utimes(temp, stat.atime, stat.mtime);
  return temp;
}

/** 可见文本只从消息字段提取，不把 session_meta、认证字段或加密状态当作聊天正文。 */
function messageText(payload) {
  if (typeof payload.message === 'string') return payload.message;
  if (!Array.isArray(payload.content)) return '';
  return payload.content.filter((part) => ['input_text', 'output_text', 'text'].includes(part.type))
    .map((part) => part.text || '').join('\n');
}

/** 搜索、浏览和导出共用可见消息口径；推理与工具输出不作为正文。 */
function visibleMessage(record) {
  const payload = record.payload || {};
  let role, text, format;
  if (record.type === 'event_msg' && ['user_message', 'agent_message'].includes(payload.type)) {
    role = payload.type === 'user_message' ? 'user' : 'assistant';
    text = typeof payload.message === 'string' ? payload.message : '';
    format = 'event';
  } else if (record.type === 'response_item' && payload.type === 'message' &&
      ['user', 'assistant'].includes(payload.role) && payload.channel !== 'analysis') {
    role = payload.role; text = messageText(payload); format = 'response';
  } else if (record.type === 'event_msg' && payload.type === 'item_completed' &&
      ['UserMessage', 'AgentMessage'].includes(payload.item?.type) && payload.item.channel !== 'analysis') {
    role = payload.item.type === 'UserMessage' ? 'user' : 'assistant';
    text = typeof payload.item.text === 'string' ? payload.item.text : messageText(payload.item);
    format = 'item';
  }
  return role && text ? { role, text, timestamp: record.timestamp || '', format } : null;
}

class HistoryService {
  constructor(backupRoot, notify) {
    this.home = defaultHome();
    this.backupRoot = backupRoot;
    this.notify = notify;
    this.records = new Map();
    this.plan = null;
    this.timer = null;
    this.busy = false;
    this.databaseChoice = null;
  }

  /** 桌面选择目录后才验证；更换目录即取消监测、旧扫描及旧预览。 */
  async setHome(home) {
    if (this.busy) throw new Error('有历史操作正在执行，请稍后更换目录。');
    const resolved = await fsp.realpath(home);
    if (!(await fsp.stat(resolved)).isDirectory()) throw new Error('请选择 Codex 数据文件夹。');
    this.stopWatch();
    this.home = resolved;
    this.fullRestorePlan = null;
    this.records.clear();
    this.plan = null;
    this.scanContext = null;
    this.scanCache = null; this.scanOptions = null; this.logBackupPlan = null;
    this.databaseChoice = null;
    return { home: this.home };
  }

  /** 解析完整 TOML，支持新旧数据库位置；有多个候选库时要求明确选择，不猜活跃库。 */
  async context() {
    this.home = await fsp.realpath(this.home);
    const configBytes = await optionalFile(path.join(this.home, 'config.toml'));
    const config = configBytes ? parseToml(configBytes.toString('utf8')) : {};
    const provider = config.model_provider || DEFAULT_PROVIDER;
    if (typeof provider !== 'string' || !provider.trim()) throw new Error('配置中的 model_provider 无效。');
    const configured = config.sqlite_home || (path.resolve(this.home) === defaultHome() ? process.env.CODEX_SQLITE_HOME : null);
    const directories = configured
      ? [path.resolve(this.home, String(configured).replace(/^~(?=$|[\\/])/, os.homedir()))]
      : [path.join(this.home, 'sqlite'), this.home];
    const candidates = [];
    for (const directory of directories) {
      let entries;
      try { entries = await fsp.readdir(directory, { withFileTypes: true }); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      for (const entry of entries) {
        if (entry.isFile() && /^state_\d+\.sqlite$/.test(entry.name)) candidates.push(path.join(directory, entry.name));
      }
    }
    const indexBuffer = await optionalFile(path.join(this.home, INDEX_NAME));
    let index = [];
    let indexError = null;
    try { index = indexLines(indexBuffer); } catch (error) { indexError = '侧边栏索引损坏：' + error.message; }
    return { provider, configHash: digest(configBytes || ''), candidates, databaseDirectories: directories,
      dbPath: candidates.includes(this.databaseChoice) ? this.databaseChoice : candidates.length === 1 ? candidates[0] : null,
      index, indexBuffer, indexError };
  }

  /** 多库时由用户明确选择当前目录的候选状态库，不修改 Codex 配置。 */
  async setDatabase(file) {
    return this.exclusive(async () => {
      const context = await this.context();
      const chosen = path.resolve(file);
      if (!context.candidates.includes(chosen)) throw new Error('请选择当前数据源中检测到的 state_数字.sqlite 文件。');
      this.stopWatch(); this.databaseChoice = chosen;
      this.records.clear(); this.plan = null; this.scanContext = null; this.logBackupPlan = null;
      return { dbPath: chosen };
    });
  }

  /** 独占本工具的扫描与写入，避免并发 IPC 刷新替换操作所依据的快照。 */
  async exclusive(action) {
    if (this.busy) throw new Error('历史操作正在进行，请等待完成。');
    this.busy = true;
    try { return await action(); } finally { this.busy = false; }
  }

  /** 只读扫描指定目录，综合会话首部、SQLite 和侧边栏索引给出逐条诊断。 */
  async scan(options = {}, progress = () => {}) {
    return this.exclusive(async () => {
      this.plan = null; this.logBackupPlan = null;
      const started = Date.now();
      const range = options.from || options.to ? dateRange(options) : null;
      const scope = options.scope || SESSION_SCOPE.ALL;
      const mode = options.mode || SCAN_MODE.DIAGNOSTIC;
      if (!Object.values(SESSION_SCOPE).includes(scope)) throw new Error('聊天日志范围无效。');
      if (!Object.values(SCAN_MODE).includes(mode)) throw new Error('扫描方式无效。');
      const context = await this.context();
      const warnings = [];
      const rows = new Map(), rowsByPath = new Map();
      if (context.candidates.length > 1 && !context.dbPath) warnings.push('发现多个状态库，已禁用修复。请点击“选择状态库”明确 Codex 当前使用的数据库。候选：' + context.candidates.join('；'));
      else if (!context.dbPath) warnings.push('没有状态数据库：可浏览和导出；完整索引恢复需先由 Codex 创建其数据库。');
      if (context.indexError) warnings.push(context.indexError);
      let columns = [];
      if (context.dbPath) {
        let db;
        try {
          db = openDatabase(context.dbPath);
          columns = db.prepare('PRAGMA table_info(threads)').all();
          if (!columns.some((col) => col.name === 'id')) throw new Error('数据库没有可识别的 threads 表。');
          const fields = SCAN_DB_FIELDS.filter((name) => columns.some((col) => col.name === name));
          for (const row of db.prepare('SELECT ' + fields.join(', ') + ' FROM threads').all()) {
            rows.set(row.id, row);
            if (row.rollout_path) rowsByPath.set(logicalSessionPath(path.resolve(row.rollout_path)), row);
          }
        } catch (error) { warnings.push('SQLite 读取失败，已禁用修复：' + error.message); columns = []; rows.clear(); rowsByPath.clear(); }
        finally { db?.close(); }
      }
      const index = new Map(context.index.filter((line) => line.record?.id).map((line) => [line.record.id, line.record]));
      const records = new Map(), found = new Set(), candidates = [], cache = new Map();
      let discovered = 0, skipped = 0, reused = 0, completed = 0, lastProgress = 0;
      const report = (phase, force = false) => {
        if (force || Date.now() - lastProgress >= BACKUP_PROGRESS_INTERVAL_MS) {
          lastProgress = Date.now(); progress({ phase, discovered, skipped, completed, total: candidates.length, reused });
        }
      };
      report('listing', true);
      const inspect = async (file) => {
        try {
          const stat = await regularFile(file, this.home);
          const row = rowsByPath.get(logicalSessionPath(path.resolve(file)));
          const archived = path.relative(this.home, file).split(path.sep)[0] === 'archived_sessions' || Boolean(row?.archived);
          const time = updatedTime(row, stat);
          if ((range && (time < range.start || time >= range.until)) ||
              (scope === SESSION_SCOPE.ACTIVE && archived) || (scope === SESSION_SCOPE.ARCHIVED && !archived)) { skipped++; return; }
          candidates.push({ file, stat });
        } catch (error) { warnings.push(path.relative(this.home, file) + '：' + error.message); }
        report('listing');
      };
      let batch = [];
      for await (const file of logicalSessionFiles(this.home)) {
        discovered++; batch.push(file);
        if (batch.length >= SCAN_CONCURRENCY) { await Promise.all(batch.map(inspect)); batch = []; }
      }
      await Promise.all(batch.map(inspect));
      const parse = async ({ file, stat }) => {
        try {
          const lineLimit = mode === SCAN_MODE.QUICK ? 1 : SCAN_LINE_LIMIT;
          const signature = statSignature(stat) + ':' + mode;
          let data = this.scanCache?.get(file);
          if (data?.signature === signature) reused++;
          else {
            let meta = null, turn = null, firstUser = '';
            const visit = (record, line) => {
              if (line === 1 && record.type === 'session_meta') meta = record.payload;
              if (!turn && record.type === 'turn_context') turn = record.payload;
              if (!firstUser) { const message = visibleMessage(record); if (message?.role === 'user') firstUser = message.text; }
            };
            let parsed = await readRecords(file, visit, lineLimit);
            const row = rows.get(meta?.id);
            if (mode === SCAN_MODE.QUICK && meta?.id && !(row?.name || row?.title || index.get(meta.id)?.thread_name)) {
              parsed = await readRecords(file, visit, SCAN_LINE_LIMIT);
            }
            if (statSignature(await regularFile(file, this.home)) !== statSignature(stat)) throw new Error('扫描期间日志发生变化，请重新扫描。');
            data = { signature, meta, turn, firstUser, errors: parsed.errors };
          }
          const { meta, turn, firstUser } = data;
          if (!meta?.id || typeof meta.id !== 'string') throw new Error('没有有效的 session_meta 首行。');
          if (cache.size < SCAN_CACHE_LIMIT) cache.set(file, data);
          const row = rows.get(meta.id) || null;
          const archived = path.relative(this.home, file).split(path.sep)[0] === 'archived_sessions' || Boolean(row?.archived);
          const title = row?.name || index.get(meta.id)?.thread_name || row?.title || firstUser.slice(0, 120) || meta.id;
          const issues = [];
          if ((meta.model_provider || DEFAULT_PROVIDER) !== context.provider || (row && row.model_provider !== context.provider)) issues.push('供应商不一致（可能隐藏）');
          if (!row) issues.push('SQLite 索引缺失');
          if (row?.has_user_event === 0 && firstUser) issues.push('用户消息标记缺失（可能隐藏）');
          if (!index.has(meta.id)) issues.push('侧边栏索引缺失');
          if (archived) issues.push('已归档');
          if (row && logicalSessionPath(path.resolve(row.rollout_path || '')) !== logicalSessionPath(path.resolve(file))) issues.push('索引文件路径不一致');
          if (isCompressedSession(file)) issues.push('压缩会话只读（可备份与恢复）');
          if (data.errors) issues.push('扫描范围内存在损坏记录');
          found.add(meta.id);
          const key = digest(path.relative(this.home, file));
          records.set(key, { key, id: meta.id, file, meta, turn, row, stat, firstUser, title, archived, issues, malformed: data.errors });
        } catch (error) { warnings.push(path.relative(this.home, file) + '：' + error.message); }
        finally { completed++; report('reading'); }
      };
      report('reading', true);
      for (let offset = 0; offset < candidates.length; offset += SCAN_CONCURRENCY) {
        await Promise.all(candidates.slice(offset, offset + SCAN_CONCURRENCY).map(parse));
      }
      const counts = new Map();
      for (const item of records.values()) counts.set(item.id, (counts.get(item.id) || 0) + 1);
      for (const item of records.values()) if (counts.get(item.id) > 1) {
        item.duplicate = true;
        item.issues.push('会话 ID 重复，禁止修复');
      }
      if (!range && scope === SESSION_SCOPE.ALL) {
        for (const row of rows.values()) if (!found.has(row.id)) warnings.push('索引中的会话文件未找到：' + row.id);
      } else warnings.push('本次仅扫描指定日期和归档范围，不检查范围外的缺失文件。');
      if (mode === SCAN_MODE.QUICK) warnings.push('快速扫描优先读取首行元数据和现有索引，不检查正文损坏；缺少标题时补读前 300 行。需要进一步检查时选择“详细诊断”。');
      this.records = records; this.scanCache = cache; this.scanOptions = { ...options };
      this.scanContext = { ...context, columns, warnings };
      report('reading', true);
      return { home: this.home, provider: context.provider, dbPath: context.dbPath, warnings,
        summary: { discovered, skipped, reused, elapsedMs: Date.now() - started },
        records: [...records.values()].map((item) => ({ key: item.key, id: item.id, title: item.title, cwd: item.row?.cwd || item.meta.cwd || '',
          provider: item.meta.model_provider || DEFAULT_PROVIDER, dbProvider: item.row?.model_provider || null,
          archived: item.archived, issues: item.issues, file: item.file, size: item.stat.size, updatedAt: updatedTime(item.row, item.stat) }))
          .sort((a, b) => b.updatedAt - a.updatedAt) };
    });
  }

  selected(keys) {
    if (!Array.isArray(keys) || !keys.length || keys.length > MAX_SELECTION) throw new Error('请选择 1 至 200 条会话。');
    return [...new Set(keys)].map((key) => {
      const record = this.records.get(key);
      if (!record) throw new Error('记录已失效，请重新扫描。');
      return record;
    });
  }

  /** 按日志顺序读取混合格式；只合并同角色、同文字、同时刻的跨格式镜像。 */
  async read(key, forExport = false) {
    const [item] = this.selected([key]);
    const before = await regularFile(item.file, this.home);
    const messages = [], seen = new Map();
    let length = 0, truncated = false;
    const parsed = await readRecords(item.file, (record) => {
      const message = visibleMessage(record);
      if (!message || truncated) return;
      const key = digest(json([message.role, message.text, message.timestamp]));
      if (message.timestamp && seen.has(key) && seen.get(key) !== message.format) return;
      length += message.text.length;
      if (length > MAX_VIEW_CHARS) { truncated = true; return; }
      seen.set(key, message.format);
      const { role, text, timestamp } = message;
      messages.push({ role, text, timestamp });
    });
    const after = await regularFile(item.file, this.home);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || before.ino !== after.ino) {
      throw new Error('读取期间会话发生变化，请稍后重新打开。');
    }
    if (forExport && truncated) throw new Error('文本超过 4 MB，已停止导出，避免把截断内容当成完整备份。原始 JSONL 仍保留。');
    return { title: item.title, id: item.id, messages,
      warnings: [...(parsed.errors ? ['存在 ' + parsed.errors + ' 条损坏记录，未修改原文件。'] : []),
        ...(truncated ? ['预览文字超过 4 MB，后续内容未显示。'] : [])] };
  }

  /** 重建缺失行只使用实际会话及 turn_context；无法推导的必填字段使预览失败。 */
  rowFor(item, context, unarchive) {
    const createdMs = Date.parse(item.meta.timestamp);
    const turn = item.turn || {};
    const sandbox = turn.sandbox_policy;
    const values = { id: item.id, rollout_path: item.file, created_at: Math.floor(createdMs / 1000),
      updated_at: Math.floor(item.stat.mtimeMs / 1000), created_at_ms: createdMs, updated_at_ms: Math.floor(item.stat.mtimeMs),
      source: typeof item.meta.source === 'string' ? item.meta.source : item.meta.source ? json(item.meta.source) : undefined,
      model_provider: context.provider, cwd: item.meta.cwd || turn.cwd, title: item.title,
      sandbox_policy: sandbox ? (typeof sandbox === 'string' ? sandbox : json(sandbox)) : undefined,
      approval_mode: typeof turn.approval_policy === 'string' ? turn.approval_policy : turn.approval_policy ? json(turn.approval_policy) : undefined,
      archived: item.archived && !unarchive ? 1 : 0, first_user_message: item.firstUser,
      has_user_event: item.firstUser ? 1 : 0, cli_version: item.meta.cli_version,
      model: turn.model, model_reasoning_effort: turn.reasoning_effort, originator: item.meta.originator };
    const insert = {};
    for (const column of context.columns) {
      const value = values[column.name];
      if (value !== undefined && !(typeof value === 'number' && !Number.isFinite(value))) insert[column.name] = value;
      else if (column.notnull && column.dflt_value === null && !column.pk) throw new Error('无法重建 ' + item.id + '：缺少必要字段 ' + column.name + '。');
    }
    return insert;
  }

  /** 修复预览冻结选中会话、索引、配置及数据库行；归档恢复必须单独勾选。 */
  /** 日期范围外也可能存在重复 ID；修复前只读核对全部日志首行，不能仅依据当前列表。 */
  async assertUniqueSessionIds(items) {
    const counts = new Map(items.map((item) => [item.id, 0]));
    const inspect = async (file) => {
      await regularFile(file, this.home);
      let id = null;
      const result = await readRecords(file, (record) => { if (record.type === 'session_meta') id = record.payload?.id; }, 1);
      if (result.errors || typeof id !== 'string' || !id) throw new Error('有日志首行无法识别，不能确认会话 ID 唯一性。请执行详细诊断并处理提示后再修复。');
      if (counts.has(id)) counts.set(id, counts.get(id) + 1);
    };
    let batch = [];
    for await (const file of logicalSessionFiles(this.home)) {
      batch.push(file);
      if (batch.length >= SCAN_CONCURRENCY) { await Promise.all(batch.map(inspect)); batch = []; }
    }
    await Promise.all(batch.map(inspect));
    if ([...counts.values()].some((count) => count !== 1)) throw new Error('会话 ID 不唯一或文件已变化，禁止修复；请扫描全部日期和全部聊天检查冲突。');
  }

  async preview(keys, unarchive = false) {
    return this.exclusive(async () => {
      this.plan = null;
      const context = await this.context();
      if (!this.scanContext?.columns.length || !context.dbPath || context.dbPath !== this.scanContext.dbPath) {
        throw new Error('状态数据库不可用或有多个候选，请先解决扫描提示再预览修复。');
      }
      if (context.indexError) throw new Error(context.indexError + '；本工具不会覆盖损坏索引。');
      const items = this.selected(keys);
      if (items.some((item) => isCompressedSession(item.file))) throw new Error('压缩会话不支持元数据修复。请先在 Codex 中打开该会话，恢复为普通日志后重新扫描；可直接浏览、搜索、导出及全量备份恢复。');
      await this.assertUniqueSessionIds(items);
      const entries = [];
      const db = openDatabase(context.dbPath);
      try {
        for (const item of items) {
          if (item.duplicate || item.malformed) throw new Error('重复 ID 或损坏会话不能修复：' + item.title);
          const stat = await regularFile(item.file, this.home);
          if (stat.size !== item.stat.size || stat.mtimeMs !== item.stat.mtimeMs || stat.ctimeMs !== item.stat.ctimeMs || stat.ino !== item.stat.ino) {
            throw new Error('会话已变化，请重新扫描：' + item.title);
          }
          // 扫描只读前 300 行；真正修复必须从完整日志取得用户消息与上下文，不能把扫描截断当作字段缺失。
          const verified = { ...item, firstUser: '', turn: null };
          const complete = await readRecords(item.file, (record) => {
            if (!verified.turn && record.type === 'turn_context') verified.turn = record.payload;
            if (!verified.firstUser) {
              const message = visibleMessage(record);
              if (message?.role === 'user') verified.firstUser = message.text;
            }
          });
          if (complete.errors) throw new Error('完整会话中存在损坏记录，不能修复：' + item.title);
          const hash = await fileHash(item.file);
          const after = await regularFile(item.file, this.home);
          if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs || stat.ino !== after.ino) {
            throw new Error('验证期间会话发生变化，请重新扫描：' + item.title);
          }
          const row = db.prepare('SELECT * FROM threads WHERE id = ?').get(item.id) || null;
          const move = Boolean(unarchive && path.relative(this.home, item.file).split(path.sep)[0] === 'archived_sessions');
          const target = move ? path.join(this.home, 'sessions', path.relative(path.join(this.home, 'archived_sessions'), item.file)) : item.file;
          await safeDestination(target, this.home);
          if (move && await optionalFile(target)) throw new Error('取消归档的目标文件已存在，不能覆盖：' + target);
          const changes = {};
          if (row && row.model_provider !== context.provider) changes.model_provider = context.provider;
          if (row && row.rollout_path !== target) changes.rollout_path = target;
          if (row?.has_user_event === 0 && verified.firstUser) changes.has_user_event = 1;
          if (row && unarchive && row.archived) {
            changes.archived = 0;
            if (this.scanContext.columns.some((col) => col.name === 'archived_at')) changes.archived_at = null;
          }
          const insert = row ? null : this.rowFor(verified, { ...context, columns: this.scanContext.columns }, unarchive);
          if (insert) insert.rollout_path = target;
          const indexBefore = context.index.filter((line) => line.record?.id === item.id).map((line) => line.raw);
          entries.push({ key: item.key, id: item.id, title: item.title, file: item.file, target, move,
            providerChange: (item.meta.model_provider || DEFAULT_PROVIDER) !== context.provider,
            hash, rowBefore: row, changes, insert, indexBefore,
            fileTimes: { atime: stat.atimeMs, mtime: stat.mtimeMs, mode: stat.mode },
            indexAdd: !indexBefore.length ? { id: item.id, thread_name: item.title, updated_at: new Date(item.stat.mtimeMs).toISOString() } : null });
        }
      } finally { db.close(); }
      const token = crypto.randomUUID();
      const changesOnly = entries.filter((entry) => entry.providerChange || entry.move || entry.insert || entry.indexAdd || Object.keys(entry.changes).length);
      if (!changesOnly.length) return { token: null, provider: context.provider, entries: [] };
      this.plan = { token, createdAt: Date.now(), home: this.home, context, entries: changesOnly };
      return { token, provider: context.provider, entries: changesOnly.map((entry) => ({ id: entry.id, title: entry.title,
        beforeProvider: entry.rowBefore?.model_provider || this.records.get(entry.key).meta.model_provider || DEFAULT_PROVIDER,
        targetProvider: context.provider, from: entry.file, to: entry.target,
        actions: [...(entry.providerChange ? ['对齐会话供应商'] : []), ...(entry.insert ? ['重建 SQLite 索引行'] : Object.keys(entry.changes).length ? ['修复 SQLite 元数据'] : []),
          ...(entry.indexAdd ? ['补充侧边栏索引'] : []), ...(entry.move ? ['将选中归档文件移回 sessions'] : [])] })) };
    });
  }

  /** 修复及还原前冻结数据库写锁，并验证预览快照，避免覆盖正在运行的 Codex。 */
  async assertPlan(plan, db) {
    if (plan.home !== this.home || Date.now() - plan.createdAt > PLAN_TTL_MS) throw new Error('预览已过期，请重新预览。');
    const current = await this.context();
    if (current.configHash !== plan.context.configHash || current.dbPath !== plan.context.dbPath ||
        digest(current.indexBuffer || '') !== digest(plan.context.indexBuffer || '')) throw new Error('配置或索引已变化，请重新扫描。');
    await this.assertUniqueSessionIds(plan.entries);
    for (const entry of plan.entries) {
      await regularFile(entry.file, this.home);
      await safeDestination(entry.target, this.home);
      if (await fileHash(entry.file) !== entry.hash || json(db.prepare('SELECT * FROM threads WHERE id = ?').get(entry.id) || null) !== json(entry.rowBefore)) {
        throw new Error('会话或数据库行已变化，请重新扫描：' + entry.title);
      }
    }
  }

  /** 局部日志备份只保存原始日志，不伪装成含索引、数据库的完整恢复点。 */
  async previewLogBackup(options = {}) {
    return this.exclusive(async () => {
      this.logBackupPlan = null;
      const context = await this.context();
      const entries = [], files = new Set();
      const add = async (file, expectedStat = null) => {
        const stat = await regularFile(file, this.home);
        if (expectedStat && statSignature(expectedStat) !== statSignature(stat)) throw new Error('所选日志已变化，请重新扫描后再备份。');
        if (!files.has(file)) {
          files.add(file); entries.push({ file, backupFile: path.relative(this.home, file), signature: statSignature(stat), size: stat.size });
        }
      };
      let range = null;
      if (options.mode === LOG_BACKUP_MODE.SELECTED) {
        for (const item of this.selected(options.keys)) {
          await add(item.file, item.stat);
          const other = isCompressedSession(item.file) ? logicalSessionPath(item.file) : item.file + '.zst';
          try { await fsp.lstat(other); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
          await add(other);
        }
      } else if (options.mode === LOG_BACKUP_MODE.RANGE) {
        range = dateRange(options);
        const times = new Map();
        if (context.dbPath) {
          const db = openDatabase(context.dbPath);
          try {
            const columns = db.prepare('PRAGMA table_info(threads)').all();
            const fields = ['rollout_path', 'updated_at', 'updated_at_ms'].filter((name) => columns.some((col) => col.name === name));
            if (fields.includes('rollout_path')) for (const row of db.prepare('SELECT ' + fields.join(', ') + ' FROM threads').all()) {
              if (row.rollout_path) times.set(logicalSessionPath(path.resolve(row.rollout_path)), row);
            }
          } finally { db.close(); }
        }
        for (const directory of SESSION_DIRS) for await (const file of sessionFiles(path.join(this.home, directory), true)) {
          const stat = await regularFile(file, this.home);
          const time = updatedTime(times.get(logicalSessionPath(path.resolve(file))), stat);
          if (time >= range.start && time < range.until) await add(file);
        }
      } else throw new Error('请选择按日期范围或按已选聊天备份。');
      if (!entries.length) throw new Error('所选范围没有可备份的聊天日志。');
      entries.sort((a, b) => a.backupFile.localeCompare(b.backupFile));
      const bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
      const token = crypto.randomUUID();
      this.logBackupPlan = { token, home: this.home, created: Date.now(), entries, mode: options.mode, range, provider: context.provider };
      return { token, count: entries.length, bytes, mode: options.mode, range,
        files: entries.slice(0, BACKUP_PREVIEW_LIMIT).map((entry) => entry.backupFile), truncated: entries.length > BACKUP_PREVIEW_LIMIT,
        backupRoot: this.backupRoot };
    });
  }

  async backupLogs(token, name = '', progress = () => {}) {
    return this.exclusive(async () => {
      const plan = this.logBackupPlan;
      if (!plan || plan.token !== token || plan.home !== this.home || Date.now() - plan.created > PLAN_TTL_MS) throw new Error('日志备份预览已失效，请重新预览。');
      if (typeof name !== 'string' || name.trim().length > MAX_BACKUP_NAME) throw new Error('备份名称最多 80 字。');
      for (const entry of plan.entries) if (statSignature(await regularFile(entry.file, this.home)) !== entry.signature) throw new Error('预览后的日志发生变化，请重新预览。');
      const isInside = (root) => {
        const relative = path.relative(this.home, root);
        return !relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
      };
      if (isInside(path.resolve(this.backupRoot))) throw new Error('备份目录不能位于 Codex 数据目录内。');
      await fsp.mkdir(this.backupRoot, { recursive: true, mode: 0o700 });
      const root = await fsp.realpath(this.backupRoot);
      if (isInside(root)) throw new Error('备份目录实际指向 Codex 数据目录内，已停止备份。');
      const id = crypto.randomUUID(), directory = path.join(root, id);
      await fsp.mkdir(directory, { mode: 0o700 });
      this.logBackupPlan = null;
      const manifest = { version: FORMAT_VERSION, kind: LOG_BACKUP_KIND, id, home: this.home, name: name.trim(),
        createdAt: new Date().toISOString(), provider: plan.provider, status: FULL_BACKUP_STATUS.COPYING,
        mode: plan.mode, range: plan.range, count: plan.entries.length, entries: [], bytes: 0,
        scope: 'selected raw session logs; no indexes, databases, credentials, configuration or attachments' };
      try {
        await this.saveManifest(directory, manifest);
        let lastProgress = 0;
        for (const entry of plan.entries) {
          if (statSignature(await regularFile(entry.file, this.home)) !== entry.signature) throw new Error('备份期间源日志发生变化。');
          const target = path.join(directory, entry.backupFile);
          await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
          await fsp.copyFile(entry.file, target, fs.constants.COPYFILE_EXCL);
          await fsp.chmod(target, 0o600);
          const hash = await fileHash(target);
          if (hash !== await fileHash(entry.file) || statSignature(await regularFile(entry.file, this.home)) !== entry.signature) throw new Error('复制期间源日志发生变化。');
          const size = (await fsp.stat(target)).size;
          manifest.entries.push({ source: entry.file, backupFile: entry.backupFile, kind: BACKUP_FILE_KIND.SESSION, size, sha256: hash });
          manifest.bytes += size;
          if (Date.now() - lastProgress >= BACKUP_PROGRESS_INTERVAL_MS || manifest.entries.length === plan.entries.length) {
            lastProgress = Date.now(); progress({ completed: manifest.entries.length, total: plan.entries.length, kind: LOG_BACKUP_KIND });
          }
        }
        progress({ completed: manifest.entries.length, total: plan.entries.length, kind: LOG_BACKUP_KIND, verifying: true });
        for (const entry of plan.entries) if (statSignature(await regularFile(entry.file, this.home)) !== entry.signature) throw new Error('备份期间所选日志发生变化。');
        manifest.status = FULL_BACKUP_STATUS.COMPLETED; manifest.completedAt = new Date().toISOString();
        await this.saveManifest(directory, manifest);
        return { id, directory, count: manifest.count, files: manifest.entries.length, bytes: manifest.bytes };
      } catch (error) {
        manifest.status = FULL_BACKUP_STATUS.FAILED; manifest.error = error.message;
        let detail = '';
        try { await this.saveManifest(directory, manifest); } catch (failure) { detail = '；失败状态保存失败：' + failure.message; }
        throw new Error('日志备份未完成：' + error.message + detail + '。部分文件保留在：' + directory);
      }
    });
  }

  /** 独立校验备份副本，不读取或改写当前聊天，不将局部备份交给全量恢复。 */
  async verifyLogBackup(id) {
    return this.exclusive(async () => {
      const directory = await this.backupDirectory(id);
      const manifest = JSON.parse(await fsp.readFile(path.join(directory, 'manifest.json'), 'utf8'));
      if (manifest.kind !== LOG_BACKUP_KIND || manifest.status !== FULL_BACKUP_STATUS.COMPLETED ||
          !Array.isArray(manifest.entries) || !manifest.entries.length || manifest.count !== manifest.entries.length) throw new Error('只能校验已完成且清单有效的日志备份。');
      let bytes = 0;
      const seen = new Set();
      for (const entry of manifest.entries) {
        if (typeof entry.backupFile !== 'string' || !isSessionFile(entry.backupFile) || seen.has(entry.backupFile) ||
            entry.kind !== BACKUP_FILE_KIND.SESSION || !Number.isSafeInteger(entry.size) || entry.size < 0 ||
            typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('日志备份清单字段无效。');
        seen.add(entry.backupFile);
        const file = path.resolve(directory, entry.backupFile);
        const stat = await regularFile(file, directory);
        if (stat.size !== entry.size || await fileHash(file) !== entry.sha256) throw new Error('日志备份副本校验失败：' + entry.backupFile);
        bytes += stat.size;
      }
      return { files: manifest.entries.length, bytes };
    });
  }

  /** 全量备份清单独立于 UI 扫描及选中项，保留原始 JSONL，包括损坏记录。 */
  async fullBackupInventory() {
    const context = await this.context();
    const entries = [];
    const signature = (stat) => stat ? [stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino] : null;
    const add = async (source, root, backupFile, kind) => {
      const stat = await regularFile(source, root);
      let wal = null;
      if (kind === BACKUP_FILE_KIND.DATABASE) {
        try {
          const walStat = await fsp.lstat(source + '-wal');
          if (walStat.isSymbolicLink()) throw new Error('全量备份不支持数据库 WAL 符号链接：' + source);
          wal = walStat.size ? signature(await regularFile(source + '-wal', root)) : null;
        }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      entries.push({ source, backupFile, kind, signature: signature(stat), wal });
    };
    for (const directory of SESSION_DIRS) {
      for await (const file of sessionFiles(path.join(this.home, directory), true)) {
        await add(file, this.home, path.relative(this.home, file), BACKUP_FILE_KIND.SESSION);
      }
    }
    for (const name of FULL_BACKUP_INDEXES) {
      const file = path.join(this.home, name);
      try { await fsp.lstat(file); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      await add(file, this.home, name, BACKUP_FILE_KIND.INDEX);
    }
    const roots = new Set();
    for (const directory of context.databaseDirectories) {
      let root;
      try { root = await fsp.realpath(directory); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (roots.has(root)) continue;
      roots.add(root);
      const files = await fsp.readdir(root, { withFileTypes: true });
      for (const file of files) {
        if (!CHAT_DATABASE_PATTERN.test(file.name)) continue;
        const source = path.join(root, file.name);
        const relative = path.relative(this.home, source);
        const external = relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
        await add(source, root, external ? path.join('external-sqlite', String(roots.size), file.name) : relative, BACKUP_FILE_KIND.DATABASE);
      }
    }
    entries.sort((a, b) => a.source.localeCompare(b.source));
    return { entries, provider: context.provider, configHash: context.configHash };
  }

  /** 独立全量备份只写新目录；SQLite 使用官方备份 API，把已提交 WAL 合入快照。 */
  async backupAll(progress = () => {}, alreadyExclusive = false) {
    const action = async () => {
      this.home = await fsp.realpath(this.home);
      const inside = path.relative(this.home, path.resolve(this.backupRoot));
      if (!inside || (inside !== '..' && !inside.startsWith('..' + path.sep) && !path.isAbsolute(inside))) {
        throw new Error('备份目录不能位于 Codex 数据目录内，请更换数据目录。');
      }
      const inventory = await this.fullBackupInventory();
      if (!inventory.entries.length) throw new Error('当前目录没有可备份的会话、索引或聊天数据库。');
      await fsp.mkdir(this.backupRoot, { recursive: true, mode: 0o700 });
      const backupRoot = await fsp.realpath(this.backupRoot);
      const realInside = path.relative(this.home, backupRoot);
      if (!realInside || (realInside !== '..' && !realInside.startsWith('..' + path.sep) && !path.isAbsolute(realInside))) {
        throw new Error('备份目录实际指向 Codex 数据目录内，已停止备份。');
      }
      const id = crypto.randomUUID();
      const directory = path.join(this.backupRoot, id);
      await fsp.mkdir(directory, { mode: 0o700 });
      const manifest = { version: FORMAT_VERSION, kind: FULL_BACKUP_KIND, id, home: this.home,
        createdAt: new Date().toISOString(), provider: inventory.provider, status: FULL_BACKUP_STATUS.COPYING,
        count: inventory.entries.filter((entry) => entry.kind === BACKUP_FILE_KIND.SESSION).length, entries: [], bytes: 0,
        scope: 'sessions, archived_sessions, session_index.jsonl, history.jsonl, state/thread_history SQLite snapshots' };
      await this.saveManifest(directory, manifest);
      let lastProgress = 0;
      try {
        for (const entry of inventory.entries) {
          const target = path.join(directory, entry.backupFile);
          await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
          if (entry.kind === BACKUP_FILE_KIND.DATABASE) {
            const { backup } = require('node:sqlite');
            const source = openDatabase(entry.source);
            try { await backup(source, target); } finally { source.close(); }
            const snapshot = openDatabase(target, false);
            try {
              snapshot.exec('PRAGMA journal_mode = DELETE');
              const checks = snapshot.prepare('PRAGMA quick_check').all();
              if (checks.length !== 1 || checks[0].quick_check !== 'ok') throw new Error('数据库快照完整性检查失败：' + entry.source);
            } finally { snapshot.close(); }
          } else {
            await fsp.copyFile(entry.source, target, fs.constants.COPYFILE_EXCL);
          }
          await fsp.chmod(target, 0o600);
          const hash = await fileHash(target);
          if (entry.kind !== BACKUP_FILE_KIND.DATABASE && hash !== await fileHash(entry.source)) {
            throw new Error('复制期间源文件发生变化：' + entry.source);
          }
          const size = (await fsp.stat(target)).size;
          manifest.entries.push({ source: entry.source, backupFile: entry.backupFile, kind: entry.kind, size, sha256: hash });
          manifest.bytes += size;
          if (Date.now() - lastProgress >= BACKUP_PROGRESS_INTERVAL_MS || manifest.entries.length === inventory.entries.length) {
            lastProgress = Date.now();
            progress({ completed: manifest.entries.length, total: inventory.entries.length });
          }
        }
        progress({ completed: manifest.entries.length, total: inventory.entries.length, verifying: true });
        const current = await this.fullBackupInventory();
        if (current.configHash !== inventory.configHash || json(current.entries) !== json(inventory.entries)) {
          throw new Error('备份期间聊天文件、索引、数据库或配置发生变化，请退出相关 Codex 会话后重新备份。');
        }
        manifest.status = FULL_BACKUP_STATUS.COMPLETED;
        manifest.completedAt = new Date().toISOString();
        await this.saveManifest(directory, manifest);
        return { id, directory, count: manifest.count, files: manifest.entries.length, bytes: manifest.bytes };
      } catch (error) {
        manifest.status = FULL_BACKUP_STATUS.FAILED;
        manifest.error = error.message;
        let detail = '';
        try { await this.saveManifest(directory, manifest); }
        catch (saveError) { detail = '；备份状态保存失败：' + saveError.message; }
        throw new Error('全量备份未完成：' + error.message + detail + '。部分文件保留在：' + directory);
      }
    };
    return alreadyExclusive ? action() : this.exclusive(action);
  }

  /** 仅允许打开当前数据源的 UUID 备份目录，不接受来自页面的任意文件路径。 */
  async backupDirectory(id) {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw new Error('备份标识无效。');
    const directory = path.join(this.backupRoot, id);
    const file = path.join(directory, 'manifest.json');
    await regularFile(file, await fsp.realpath(this.backupRoot));
    const manifest = JSON.parse((await fsp.readFile(file)).toString('utf8'));
    if (manifest.version !== FORMAT_VERSION || manifest.id !== id || manifest.home !== this.home) throw new Error('备份格式或数据源不匹配。');
    return directory;
  }

  /** 修改前建立完整数据库快照及选中会话副本，备份不包含 auth.json。 */
  async createBackup(plan) {
    await fsp.mkdir(this.backupRoot, { recursive: true, mode: 0o700 });
    const id = crypto.randomUUID();
    const directory = path.join(this.backupRoot, id);
    await fsp.mkdir(directory, { mode: 0o700 });
    const { backup } = require('node:sqlite');
    const source = openDatabase(plan.context.dbPath);
    try { await backup(source, path.join(directory, 'state.sqlite')); } finally { source.close(); }
    const entries = [];
    for (let index = 0; index < plan.entries.length; index++) {
      const entry = plan.entries[index];
      const name = 'session-' + index + '.jsonl';
      await fsp.copyFile(entry.file, path.join(directory, name), fs.constants.COPYFILE_EXCL);
      await fsp.chmod(path.join(directory, name), 0o600);
      if (await fileHash(path.join(directory, name)) !== entry.hash) throw new Error('备份期间会话发生变化，已停止：' + entry.title);
      entries.push({ ...entry, backupFile: name });
    }
    if (plan.context.indexBuffer) await fsp.writeFile(path.join(directory, INDEX_NAME), plan.context.indexBuffer, { mode: 0o600, flag: 'wx' });
    const manifest = { version: FORMAT_VERSION, id, createdAt: new Date().toISOString(), home: this.home,
      dbPath: plan.context.dbPath, provider: plan.context.provider, status: 'prepared', entries };
    await this.saveManifest(directory, manifest);
    return { directory, manifest };
  }

  async saveManifest(directory, manifest) {
    const file = path.join(directory, 'manifest.json');
    const temp = await stageBuffer(file, Buffer.from(json(manifest)), 0o600);
    await fsp.rename(temp, file);
  }

  /** 只操作已有表；列名来自已识别 schema/服务内构造值，值全部参数绑定。 */
  insertRow(db, row) {
    const columns = Object.keys(row);
    const quote = (name) => '"' + name.replaceAll('"', '""') + '"';
    db.prepare('INSERT INTO threads (' + columns.map(quote).join(',') + ') VALUES (' + columns.map(() => '?').join(',') + ')')
      .run(...columns.map((column) => row[column]));
  }

  updateRow(db, id, changes) {
    const columns = Object.keys(changes);
    if (!columns.length) return;
    db.prepare('UPDATE threads SET ' + columns.map((column) => '"' + column.replaceAll('"', '""') + '" = ?').join(',') + ' WHERE id = ?')
      .run(...columns.map((column) => changes[column]), id);
  }

  /** 用户确认已退出 Codex 后执行；跨文件失败自动回滚，进程中断可从备份恢复。 */
  async apply(token) {
    return this.exclusive(async () => {
      const plan = this.plan;
      if (!plan || plan.token !== token) throw new Error('没有有效的修复预览。');
      this.plan = null;
      const db = openDatabase(plan.context.dbPath, false);
      let transaction = false;
      let saved;
      const applied = [];
      const staged = [];
      let indexChanged = false;
      let indexWrittenHash;
      const indexPath = path.join(this.home, INDEX_NAME);
      try {
        db.exec('BEGIN IMMEDIATE'); transaction = true;
        await this.assertPlan(plan, db);
        await safeDestination(indexPath, this.home);
        saved = await this.createBackup(plan);
        for (const entry of plan.entries) {
          const stat = await regularFile(entry.file, this.home);
          const temp = entry.providerChange ? await stageSession(entry.file, plan.context.provider, stat) : null;
          if (temp) staged.push(temp);
          entry.appliedHash = temp ? await fileHash(temp) : entry.hash;
          if (await fileHash(entry.file) !== entry.hash) throw new Error('会话正在写入，已停止修复：' + entry.title);
          if (entry.move) {
            await safeDestination(entry.target, this.home);
            await fsp.mkdir(path.dirname(entry.target), { recursive: true });
            await safeDestination(entry.target, this.home);
            await regularFile(entry.file, this.home);
            if (temp) {
              // 不先删除原文件：目标采用排他复制，之后移走原文件，异常由备份还原。
              await fsp.copyFile(temp, entry.target, fs.constants.COPYFILE_EXCL);
              applied.push(entry);
              await fsp.unlink(entry.file);
            } else {
              await fsp.copyFile(entry.file, entry.target, fs.constants.COPYFILE_EXCL);
              applied.push(entry);
              await fsp.unlink(entry.file);
            }
            await fsp.utimes(entry.target, stat.atime, stat.mtime);
          } else if (temp) { await fsp.rename(temp, entry.file); applied.push(entry); }
          if (entry.insert) this.insertRow(db, entry.insert);
          else this.updateRow(db, entry.id, entry.changes);
        }
        const additions = plan.entries.filter((entry) => entry.indexAdd);
        if (additions.length) {
          const original = plan.context.indexBuffer || Buffer.alloc(0);
          const suffix = (original.length && original[original.length - 1] !== 10 ? '\n' : '') + additions.map((entry) => json(entry.indexAdd) + '\n').join('');
          if (digest((await optionalFile(indexPath)) || '') !== digest(original)) throw new Error('侧边栏索引正在变化，已停止修复。');
          const updated = Buffer.concat([original, Buffer.from(suffix)]);
          indexWrittenHash = digest(updated);
          const temp = await stageBuffer(indexPath, updated);
          staged.push(temp); await fsp.rename(temp, indexPath); indexChanged = true;
        }
        const indexAfter = indexLines(await optionalFile(indexPath));
        for (const entry of saved.manifest.entries) {
          entry.afterHash = await fileHash(entry.target);
          entry.rowAfter = db.prepare('SELECT * FROM threads WHERE id = ?').get(entry.id) || null;
          entry.indexAfter = indexAfter.filter((line) => line.record?.id === entry.id).map((line) => line.raw);
        }
        // 写入预期结果的日志先于提交，若进程中断，恢复页会保留 prepared 状态供人工检查。
        await this.saveManifest(saved.directory, saved.manifest);
        db.exec('COMMIT'); transaction = false;
        saved.manifest.status = 'applied';
        this.records.clear(); this.scanContext = null;
        try { await this.saveManifest(saved.directory, saved.manifest); }
        catch (error) { return { backupId: saved.manifest.id, warning: '修复已提交，但备份状态更新失败：' + error.message }; }
        this.records.clear();
        return { backupId: saved.manifest.id, count: plan.entries.length };
      } catch (error) {
        const failures = [];
        if (transaction) { try { db.exec('ROLLBACK'); } catch (rollback) { failures.push(rollback.message); } }
        if (saved) {
          for (const entry of [...applied].reverse()) {
            try {
              const stored = saved.manifest.entries.find((item) => item.key === entry.key);
              if (await fileHash(entry.target) !== entry.appliedHash) throw new Error('会话已被其他进程改变，未覆盖：' + entry.target);
              const existing = entry.move ? await optionalFile(entry.file) : null;
              if (existing && digest(existing) !== entry.hash) throw new Error('原路径重新出现文件，未覆盖：' + entry.file);
              if (!existing) await fsp.copyFile(path.join(saved.directory, stored.backupFile), entry.file);
              await fsp.utimes(entry.file, statDate(stored.fileTimes.atime), statDate(stored.fileTimes.mtime));
              if (entry.move) await fsp.unlink(entry.target);
            } catch (rollback) { failures.push(rollback.message); }
          }
          if (indexChanged) {
            try {
              if (digest((await optionalFile(indexPath)) || '') !== indexWrittenHash) throw new Error('索引已被其他进程改变，未覆盖。');
              if (plan.context.indexBuffer) await fsp.writeFile(indexPath, plan.context.indexBuffer);
              else await fsp.unlink(indexPath);
            } catch (rollback) { failures.push(rollback.message); }
          }
          saved.manifest.status = failures.length ? 'needs-attention' : 'rolled-back';
          await this.saveManifest(saved.directory, saved.manifest).catch((rollback) => failures.push(rollback.message));
        }
        throw new Error(error.message + (failures.length ? '\n回滚未完成，请保留备份并停止使用 Codex：' + failures.join('；') : '\n本次已执行的修改已回滚。'));
      } finally {
        db.close();
        for (const temp of staged) await fsp.unlink(temp).catch((error) => { if (error.code !== 'ENOENT') this.notify({ error: '临时文件清理失败：' + temp }); });
      }
    });
  }

  /** 备份目录仅接受本工具生成的 UUID；跨目录备份不会用于当前数据源还原。 */
  async backupManifest(id) {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw new Error('备份标识无效。');
    const directory = path.join(this.backupRoot, id);
    const manifest = JSON.parse((await fsp.readFile(path.join(directory, 'manifest.json'))).toString('utf8'));
    if (manifest.version !== FORMAT_VERSION || manifest.id !== id || manifest.home !== this.home) throw new Error('备份格式或数据源不匹配。');
    if (!Array.isArray(manifest.entries) || !manifest.entries.length || manifest.entries.length > MAX_SELECTION ||
        manifest.entries.some((entry) => !/^session-\d+\.jsonl$/.test(entry.backupFile))) throw new Error('备份条目无效。');
    await regularFile(path.join(directory, 'manifest.json'), this.backupRoot);
    return { directory, manifest };
  }

  async backups(options = {}) {
    const range = options.from || options.to ? dateRange(options) : null;
    const kind = options.kind || 'all', status = options.status || 'all';
    if (!BACKUP_KINDS.has(kind) || !BACKUP_FILTER_STATUSES.has(status)) throw new Error('备份筛选条件无效。');
    if (options.query != null && typeof options.query !== 'string') throw new Error('备份搜索条件无效。');
    const query = (options.query || '').trim().toLocaleLowerCase();
    const list = [];
    let entries;
    try { entries = await fsp.readdir(this.backupRoot, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const data = await optionalFile(path.join(this.backupRoot, entry.name, 'manifest.json'));
      if (!data) continue;
      try {
        const manifest = JSON.parse(data.toString('utf8'));
        if (manifest.home === this.home) list.push({ id: manifest.id, createdAt: manifest.createdAt, status: manifest.status,
          count: manifest.kind === FULL_BACKUP_KIND ? manifest.count : manifest.entries.length,
            kind: manifest.kind || 'repair', bytes: manifest.bytes || 0, provider: manifest.provider,
            name: typeof manifest.name === 'string' ? manifest.name : '', range: manifest.kind === LOG_BACKUP_KIND ? manifest.range : null });
      } catch { list.push({ id: entry.name, status: 'invalid', count: 0, createdAt: '', provider: '备份清单损坏' }); }
    }
    return list.filter((item) => {
      const time = Date.parse(item.createdAt);
      return (!range || (time >= range.start && time < range.until)) && (kind === 'all' || item.kind === kind) &&
        (status === 'all' || (status === 'attention' ? BACKUP_ATTENTION_STATUSES.has(item.status) : item.status === status)) &&
        (!query || [item.name, item.id].some((value) => String(value || '').toLocaleLowerCase().includes(query)));
    }).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  }

  search(query) { return this.exclusive(() => require('./history-tools').searchHistory(this, query)); }

  storage() { return this.exclusive(() => require('./history-tools').storageReport(this)); }

  previewFullRestore(id) { return this.exclusive(() => require('./full-restore').previewFullRestore(this, id)); }

  applyFullRestore(token) { return this.exclusive(() => require('./full-restore').applyFullRestore(this, token)); }

  /** 条件还原只撤销本次涉及的行及索引；写前记录撤销副本，异常或中断后由备份页提示人工处理。 */
  async restore(id) {
    return this.exclusive(async () => {
      const { directory, manifest } = await this.backupManifest(id);
      if (manifest.status !== 'applied') throw new Error('此备份不是已完成修复，不能自动还原；请保留目录进行人工检查。');
      const context = await this.context();
      if (context.dbPath !== manifest.dbPath || context.indexError) throw new Error('数据源状态变化或索引损坏，不能还原。');
      const db = openDatabase(manifest.dbPath, false);
      const staged = [];
      const replaced = [];
      let indexOriginal;
      let indexReplaced = false;
      let indexWrittenHash;
      let committed = false;
      let undoStarted = false;
      let preserveRollback = false;
      const rollbackFiles = new Set();
      try {
        db.exec('BEGIN IMMEDIATE');
        indexOriginal = await optionalFile(path.join(this.home, INDEX_NAME));
        const lines = indexLines(indexOriginal);
        for (const entry of manifest.entries) {
          await safeDestination(entry.file, this.home);
          await safeDestination(entry.target, this.home);
          await regularFile(entry.target, this.home);
          await regularFile(path.join(directory, entry.backupFile), directory);
          if (await fileHash(entry.target) !== entry.afterHash || await fileHash(path.join(directory, entry.backupFile)) !== entry.hash ||
              json(db.prepare('SELECT * FROM threads WHERE id = ?').get(entry.id) || null) !== json(entry.rowAfter)) {
            throw new Error('会话或备份在修复后已变化，已拒绝覆盖：' + entry.title);
          }
          if (entry.move && await optionalFile(entry.file)) throw new Error('原归档路径已有文件，不能覆盖。');
          const indexNow = lines.filter((line) => line.record?.id === entry.id).map((line) => line.raw);
          if (json(indexNow) !== json(entry.indexAfter)) throw new Error('选中记录的侧边栏索引已变化，不能还原。');
        }
        // 撤销同样是跨文件写操作。先保存索引及写前日志，再替换正文；中断后不能仍显示“可还原”。
        const indexBackup = indexOriginal === null ? null : 'undo-index-' + crypto.randomUUID() + '.jsonl';
        if (indexBackup) {
          const file = path.join(directory, indexBackup);
          await fsp.writeFile(file, indexOriginal, { mode: 0o600, flag: 'wx' });
          staged.push(file); rollbackFiles.add(file);
        }
        manifest.status = 'prepared';
        manifest.undo = { createdAt: new Date().toISOString(), indexBackup, indexHash: digest(indexOriginal || ''), entries: [] };
        undoStarted = true;
        await this.saveManifest(directory, manifest);
        // 为还原自身保留修复后副本，若后续文件/数据库操作失败可回到还原前。
        for (const entry of manifest.entries) {
          const rollback = entry.target + '.quota-undo-' + crypto.randomUUID() + '.tmp';
          await fsp.copyFile(entry.target, rollback, fs.constants.COPYFILE_EXCL);
          staged.push(rollback);
          rollbackFiles.add(rollback);
          if (await fileHash(rollback) !== entry.afterHash || await fileHash(entry.target) !== entry.afterHash) {
            throw new Error('撤销准备期间会话发生变化，已拒绝覆盖：' + entry.title);
          }
          manifest.undo.entries.push({ file: entry.file, target: entry.target, rollback });
          await this.saveManifest(directory, manifest);
          const original = await fsp.readFile(path.join(directory, entry.backupFile));
          if (digest(original) !== entry.hash) throw new Error('撤销准备期间备份发生变化，已停止：' + entry.title);
          await fsp.mkdir(path.dirname(entry.file), { recursive: true });
          await safeDestination(entry.file, this.home);
          const temp = await stageBuffer(entry.file, original, (await fsp.stat(entry.target)).mode);
          staged.push(temp);
          await fsp.rename(temp, entry.file);
          replaced.push({ entry, rollback });
          if (entry.move) await fsp.unlink(entry.target);
          await fsp.utimes(entry.file, statDate(entry.fileTimes.atime), statDate(entry.fileTimes.mtime));
          if (!entry.rowBefore) db.prepare('DELETE FROM threads WHERE id = ?').run(entry.id);
          else this.updateRow(db, entry.id, entry.rowBefore);
        }
        const addedIds = new Set(manifest.entries.filter((entry) => entry.indexAdd).map((entry) => entry.id));
        if (addedIds.size) {
          const text = lines.filter((line) => !addedIds.has(line.record?.id)).map((line) => line.raw).join('');
          const indexPath = path.join(this.home, INDEX_NAME);
          await safeDestination(indexPath, this.home);
          if (digest((await optionalFile(indexPath)) || '') !== digest(indexOriginal || '')) throw new Error('还原期间索引发生变化。');
          const temp = await stageBuffer(indexPath, Buffer.from(text)); staged.push(temp);
          indexWrittenHash = digest(Buffer.from(text));
          await fsp.rename(temp, indexPath); indexReplaced = true;
        }
        db.exec('COMMIT'); committed = true;
        this.records.clear(); this.plan = null; this.scanContext = null;
        manifest.status = 'restored';
        delete manifest.undo;
        await this.saveManifest(directory, manifest);
        this.records.clear(); this.plan = null;
        return { count: manifest.entries.length };
      } catch (error) {
        const failures = [];
        if (!committed) {
          try { db.exec('ROLLBACK'); } catch (rollback) { failures.push(rollback.message); }
          for (const { entry, rollback } of [...replaced].reverse()) {
            try {
              if (await fileHash(entry.file) !== entry.hash) throw new Error('还原后的会话又发生变化，未覆盖：' + entry.file);
              const existing = entry.move ? await optionalFile(entry.target) : null;
              if (existing && digest(existing) !== entry.afterHash) throw new Error('目标路径重新出现文件，未覆盖：' + entry.target);
              if (!existing) await fsp.copyFile(rollback, entry.target);
              if (entry.move) await fsp.unlink(entry.file);
            } catch (failure) { failures.push(failure.message); }
          }
          if (indexReplaced) {
            try {
              const indexPath = path.join(this.home, INDEX_NAME);
              if (digest((await optionalFile(indexPath)) || '') !== indexWrittenHash) throw new Error('索引已被其他进程改变，未覆盖。');
              await fsp.writeFile(indexPath, indexOriginal || Buffer.alloc(0));
            }
            catch (failure) { failures.push(failure.message); }
          }
          if (undoStarted) {
            manifest.status = failures.length ? 'needs-attention' : 'applied';
            manifest.undo.error = error.message;
            manifest.undo.rollbackErrors = [...failures];
            if (!failures.length) delete manifest.undo;
            try { await this.saveManifest(directory, manifest); }
            catch (failure) { failures.push('撤销状态保存失败：' + failure.message); }
          }
        }
        preserveRollback = committed || failures.length > 0;
        throw new Error((committed ? '还原已提交，但备份状态更新失败：' : '') + error.message +
          (failures.length ? '\n自动回滚未完成，请保留备份：' + failures.join('；') : '') +
          (undoStarted ? '\n安全记录：' + directory : ''));
      } finally {
        db.close();
        for (const file of staged) {
          if (preserveRollback && rollbackFiles.has(file)) continue;
          await fsp.unlink(file).catch((error) => { if (error.code !== 'ENOENT') this.notify({ error: '临时文件清理失败：' + file }); });
        }
      }
    });
  }

  /** 切换检测仅比较账号标识的哈希与供应商，不传递令牌，不自动修改任何会话。 */
  async identity() {
    const configBytes = await optionalFile(path.join(this.home, 'config.toml'));
    const config = configBytes ? parseToml(configBytes.toString('utf8')) : {};
    const authBytes = await optionalFile(path.join(this.home, 'auth.json'));
    let identity = 'no-auth-file';
    if (authBytes) {
      const auth = JSON.parse(authBytes.toString('utf8'));
      let claims = {};
      const jwt = auth.tokens?.id_token;
      if (typeof jwt === 'string' && jwt.split('.').length === 3) {
        claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
      }
      identity = json([auth.auth_mode || '', auth.tokens?.account_id || '', claims.sub || '', claims['https://api.openai.com/auth']?.chatgpt_account_id || '']);
    }
    return digest(json([config.model_provider || DEFAULT_PROVIDER, identity]));
  }

  async startWatch() {
    this.stopWatch();
    const generation = this.watchGeneration;
    let previous = await this.identity();
    if (generation !== this.watchGeneration) return { watching: false };
    let checking = false;
    this.timer = setInterval(async () => {
      if (checking || this.busy) return;
      checking = true;
      try {
        const current = await this.identity();
        if (generation !== this.watchGeneration) return;
        if (current !== previous) {
          if (this.busy) return;
          const report = await this.scan(this.scanOptions || {});
          if (generation !== this.watchGeneration) return;
          previous = current;
          const suspicious = report.records.filter((item) => item.issues.some((issue) => issue.includes('供应商不一致'))).length;
          this.notify({ changed: true, report, message: '检测到账号或供应商变化，只读扫描发现 ' + suspicious + ' 条供应商不一致的记录。请查看诊断后选择是否恢复，尚未修改历史。' });
        }
      } catch (error) {
        if (generation === this.watchGeneration) { this.stopWatch(); this.notify({ error: '切换监测已停止：' + error.message }); }
      }
      finally { checking = false; }
    }, WATCH_INTERVAL_MS);
    return { watching: true };
  }

  stopWatch() {
    this.watchGeneration = (this.watchGeneration || 0) + 1;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    return { watching: false };
  }
}

module.exports = { dateRange, HistoryService, readRecords, sessionFiles, logicalSessionFiles, isSessionFile, regularFile, safeDestination, fileHash, openDatabase, messageText, visibleMessage };
