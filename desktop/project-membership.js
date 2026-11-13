'use strict';

/** 项目归属修复只处理用户选中的关联；复用历史服务的独占、数据库、备份与路径校验。 */
const fs = require('node:fs').promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { openDatabase, regularFile, safeDestination, fileHash } = require('./history-service');
const STATE_NAME = '.codex-global-state.json';
const KIND = 'project-membership';
const MAX_SELECTION = 200;
const MAX_ROWS = 2000;
const MAX_STATE_BYTES = 32 * 1024 * 1024;
const PLAN_TTL_MS = 10 * 60 * 1000;
const LOCAL_HOST = 'local';
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const encode = (value) => JSON.stringify(value);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const clone = (value) => structuredClone(value);

function normalized(value) {
  if (typeof value !== 'string' || !value) return '';
  const windows = /^[a-zA-Z]:[\\/]|^\\\\/.test(value);
  const cleaned = value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
  return windows ? path.win32.normalize(cleaned).replace(/[\\/]+$/, '').toLowerCase()
    : path.resolve(cleaned).replace(/\/+$/, '');
}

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

/** 写入前检查客户端进程；无法检查时拒绝写入，不把检查失败视为已退出。 */
async function assertCodexStopped() {
  let output;
  if (process.platform === 'win32') {
    const script = "if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 required' }; @(Get-Process -ErrorAction Stop | Where-Object { $_.ProcessName -in @('ChatGPT','Codex','codex','codex-app-server') }).Count";
    output = (await execFile('pwsh.exe', ['-NoProfile', '-Command', script], { windowsHide: true, timeout: 10000 })).stdout.trim();
    if (!/^\d+$/.test(output)) throw new Error('无法确认 Codex 进程状态，已停止写入。');
    if (Number(output) > 0) throw new Error('请先退出 Codex 桌面应用及所有 Codex CLI / IDE 会话，再执行项目归属修复或撤销。');
  } else if (process.platform === 'darwin' || process.platform === 'linux') {
    output = (await execFile('ps', ['-A', '-o', 'comm='], { timeout: 10000 })).stdout;
    if (output.split('\n').some((line) => /^(?:codex|codex-app-server|ChatGPT|Codex)$/i.test(path.basename(line.trim())))) {
      throw new Error('请先退出 Codex 桌面应用及所有 Codex CLI / IDE 会话。');
    }
  } else throw new Error('当前平台无法检查 Codex 是否退出，项目归属修复只允许只读预览。');
}

async function readState(home) {
  const file = path.join(home, STATE_NAME);
  const stat = await regularFile(file, home);
  if (stat.size > MAX_STATE_BYTES) throw new Error('Codex 界面配置超过 32 MB，停止自动处理。');
  const raw = await fs.readFile(file);
  const state = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
  for (const key of ['local-projects', 'thread-project-assignments']) {
    if (!object(state[key])) throw new Error('当前 Codex 项目配置格式不受支持：' + key);
  }
  if (state['thread-project-membership-host-ids'] !== undefined && !object(state['thread-project-membership-host-ids'])) throw new Error('本地主机关联格式不受支持。');
  if (state['projectless-thread-ids'] !== undefined && !Array.isArray(state['projectless-thread-ids'])) throw new Error('独立会话标记格式不受支持。');
  return { file, raw, state };
}

async function replaceState(file, raw, expected, home) {
  await safeDestination(file, home);
  if (hash(await fs.readFile(file)) !== expected) throw new Error('Codex 界面配置已变化，请重新检查。');
  const temporary = file + '.project-repair-' + crypto.randomUUID() + '.tmp';
  const handle = await fs.open(temporary, 'wx', 0o600);
  try { await handle.writeFile(raw); await handle.sync(); } finally { await handle.close(); }
  try {
    if (hash(await fs.readFile(file)) !== expected) throw new Error('写入前配置发生并发变化，已停止。');
    await fs.rename(temporary, file);
  } finally { await fs.unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; }); }
}

function slot(state, key, id) {
  return { exists: Object.hasOwn(state[key] || {}, id), value: state[key]?.[id] ?? null };
}

function putSlot(state, key, id, saved) {
  state[key] ||= {};
  if (saved.exists) state[key][id] = clone(saved.value);
  else delete state[key][id];
}

function catalog(state, db, home) {
  const roots = db.prepare('SELECT project_id, path FROM project_roots ORDER BY position').all();
  const rows = db.prepare('SELECT id, name FROM projects').all();
  const database = new Map(rows.map((row) => [row.id, { ...row, roots: roots.filter((root) => root.project_id === row.id).map((root) => root.path) }]));
  const mappings = state['app-server-project-id-by-legacy-project-id-by-host'] || {};
  const hosts = Object.entries(mappings).filter(([key]) => key.startsWith('local:') && normalized(key.slice(6)) === normalized(home));
  if (hosts.length > 1) throw new Error('同一数据目录有多个项目映射，停止自动修复。');
  const mapping = hosts[0]?.[1] || {};
  const projects = [];
  for (const [id, project] of Object.entries(state['local-projects'])) {
    if (!validId(id) || !object(project) || !Array.isArray(project.rootPaths)) continue;
    const serverId = mapping[id] || id, server = database.get(serverId);
    if (!server || !project.rootPaths.length || !project.rootPaths.every((root) => server.roots.some((value) => normalized(root) === normalized(value)))) continue;
    projects.push({ id, serverId, name: project.name || server.name, roots: project.rootPaths });
  }
  return { projects, fingerprint: hash(encode({ roots, rows, projects })) };
}

class ProjectMembershipService {
  constructor(history, options = {}) {
    this.history = history;
    this.assertIdle = options.assertIdle || assertCodexStopped;
    this.scan = null;
    this.plan = null;
    this.lastApplied = null;
  }

  async inspect(options) {
    this.plan = null; this.scan = null;
    const range = dateRange(options), context = await this.history.context();
    if (!context.dbPath) throw new Error('请先选择唯一的 Codex 状态数据库。');
    const state = await readState(this.history.home), db = openDatabase(context.dbPath);
    try {
      const columns = db.prepare('PRAGMA table_info(threads)').all().map((column) => column.name);
      for (const field of ['id', 'project_id', 'cwd', 'archived', 'updated_at', 'source']) if (!columns.includes(field)) throw new Error('当前数据库缺少项目修复所需字段：' + field);
      const projects = catalog(state.state, db, this.history.home);
      const timestamp = columns.includes('updated_at_ms') ? 'COALESCE(updated_at_ms, updated_at * 1000)' : 'updated_at * 1000';
      const rows = db.prepare(`SELECT * FROM threads WHERE archived = 0 AND ${timestamp} >= ? AND ${timestamp} < ? ORDER BY ${timestamp} DESC, id DESC LIMIT ?`).all(range.start, range.until, MAX_ROWS + 1);
      const records = [], entries = new Map();
      for (const row of rows.slice(0, MAX_ROWS)) {
        if (!validId(row.id) || row.source?.includes('subagent')) continue;
        const assignment = state.state['thread-project-assignments'][row.id];
        const saved = object(assignment) && assignment.projectKind === 'local' ? projects.projects.find((project) => project.id === assignment.projectId) : null;
        const server = projects.projects.filter((project) => project.serverId === row.project_id);
        const byPath = projects.projects.filter((project) => project.roots.some((root) => normalized(root) === normalized(row.cwd)));
        const host = state.state['thread-project-membership-host-ids']?.[row.id];
        const independent = state.state['projectless-thread-ids']?.includes(row.id) ||
          (Object.hasOwn(state.state['thread-project-assignments'], row.id) && assignment === null);
        let target = saved || (server.length === 1 ? server[0] : !assignment && byPath.length === 1 ? byPath[0] : null);
        let reason = '', blocked = false;
        if (independent) { target = null; reason = '已标记为独立聊天，保留原状'; }
        else if (assignment && !saved) { blocked = true; reason = '保存的项目已失效或不属于本地项目'; }
        else if (host && host !== LOCAL_HOST) { blocked = true; reason = '关联到其他主机，不自动迁移'; }
        else if (server.length > 1 || (row.project_id && (!target || target.serverId !== row.project_id))) { blocked = true; reason = '界面与数据库归属冲突，需人工确认'; }
        else if (!target) { blocked = true; reason = byPath.length > 1 ? '工作目录对应多个项目，无法唯一确认' : '没有可确认的已有项目'; }
        const actions = [];
        if (target && !blocked) {
          // Codex 兼容模式以界面项目记录保存归属，数据库 project_id 为空是有效状态。
          // 仅首次按目录确认新归属时写入数据库，不把已保存的界面归属强制迁移。
          const databaseAfter = saved ? row.project_id : target.serverId;
          if (row.project_id !== databaseAfter) actions.push('补齐数据库项目关联');
          if (!saved) actions.push('补齐界面项目关联');
          if (host !== LOCAL_HOST) actions.push('补齐本地主机关联');
          reason = actions.length ? actions.join('、') : '项目归属已保存，无需修复';
          entries.set(row.id, { id: row.id, target, row: clone(row), databaseAfter, needsRepair: actions.length > 0 });
        }
        records.push({ id: row.id, title: row.name || row.title || row.id, cwd: row.cwd,
          updatedAt: row.updated_at_ms ?? row.updated_at * 1000, project: target?.name || '',
          basis: saved ? '原项目记录' : server.length === 1 ? '数据库原归属' : target ? '工作目录精确匹配' : '',
          reason, repairable: Boolean(target && !blocked && actions.length), needsRepair: actions.length > 0 });
      }
      this.scan = { home: this.history.home, context, state, entries, projectsHash: projects.fingerprint, range, createdAt: Date.now() };
      return { from: range.from, to: range.to, records, limited: rows.length > MAX_ROWS,
        warning: '按本机时区和最后更新时间筛选未归档会话；检查结果不能证明 Codex 当前界面是否已显示。' };
    } finally { db.close(); }
  }

  async preview(ids) {
    this.plan = null;
    if (!this.scan || this.scan.home !== this.history.home) throw new Error('请先检查项目归属。');
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_SELECTION || new Set(ids).size !== ids.length) throw new Error('请选择 1 至 200 条不同的聊天。');
    const selected = ids.map((id) => { const entry = this.scan.entries.get(id); if (!entry) throw new Error('所选记录不可修复，请重新检查。'); return entry; });
    const entries = selected.filter((entry) => entry.needsRepair);
    const skipped = selected.length - entries.length;
    const plan = { ...this.scan, token: crypto.randomUUID(), createdAt: Date.now(), entries };
    const db = openDatabase(plan.context.dbPath);
    try { await this.validate(plan, db); } finally { db.close(); }
    if (!entries.length) return { token: null, entries: [], skipped, noChanges: true, warning: '所选聊天的项目归属正常，无需修复；不会写入或创建备份。' };
    this.plan = plan;
    return { token: plan.token, skipped, entries: entries.map((entry) => ({ id: entry.id, title: entry.row.name || entry.row.title || entry.id, project: entry.target.name })),
      warning: '只修复所选聊天的项目关联；请退出 Codex 后执行，完成后重新打开 Codex 核对。预览有效期 10 分钟。' };
  }

  async validate(plan, db) {
    if (plan.home !== this.history.home || Date.now() - plan.createdAt > PLAN_TTL_MS) throw new Error('项目修复预览已过期，请重新检查。');
    const context = await this.history.context(), state = await readState(this.history.home);
    if (context.dbPath !== plan.context.dbPath || context.configHash !== plan.context.configHash || hash(state.raw) !== hash(plan.state.raw) || catalog(state.state, db, this.history.home).fingerprint !== plan.projectsHash) throw new Error('账号配置、项目或索引已变化，请重新检查。');
    for (const entry of plan.entries) if (encode(db.prepare('SELECT * FROM threads WHERE id = ?').get(entry.id)) !== encode(entry.row)) throw new Error('聊天在预览后发生变化，请重新检查。');
  }

  async apply(token) {
    if (typeof token !== 'string') throw new Error('项目归属预览无效。');
    if (this.lastApplied && this.lastApplied.token === token && this.lastApplied.home === this.history.home) {
      return { count: 0, alreadyApplied: true, backupId: this.lastApplied.backupId };
    }
    const plan = this.plan;
    if (!plan || token !== plan.token) throw new Error('项目归属预览无效。');
    await this.assertIdle();
    const db = openDatabase(plan.context.dbPath, false);
    let saved, written = false, committed = false, after;
    try {
      db.exec('BEGIN IMMEDIATE');
      await this.validate(plan, db);
      await fs.mkdir(this.history.backupRoot, { recursive: true, mode: 0o700 });
      const id = crypto.randomUUID(), directory = path.join(this.history.backupRoot, id);
      await fs.mkdir(directory, { mode: 0o700 });
      const source = openDatabase(plan.context.dbPath);
      try { await require('node:sqlite').backup(source, path.join(directory, 'state.sqlite')); } finally { source.close(); }
      const snapshot = openDatabase(path.join(directory, 'state.sqlite'));
      try { if (snapshot.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('数据库备份校验失败。'); } finally { snapshot.close(); }
      await fs.writeFile(path.join(directory, STATE_NAME), plan.state.raw, { mode: 0o600, flag: 'wx' });
      const state = clone(plan.state.state), slots = [];
      for (const entry of plan.entries) {
        for (const [key, value] of [['thread-project-assignments', { projectKind: 'local', projectId: entry.target.id }], ['thread-project-membership-host-ids', LOCAL_HOST]]) {
          const before = slot(state, key, entry.id);
          // 已有项目对象可能携带扩展字段，归属相同则完整保留。
          const unchanged = before.exists && (key === 'thread-project-assignments'
            ? before.value?.projectKind === value.projectKind && before.value?.projectId === value.projectId
            : before.value === value);
          if (!unchanged) {
            slots.push({ key, id: entry.id, before, after: { exists: true, value } });
            putSlot(state, key, entry.id, { exists: true, value });
          }
        }
      }
      after = Buffer.from(encode(state));
      const manifest = { version: 1, kind: KIND, id, home: this.history.home, dbPath: plan.context.dbPath,
        createdAt: new Date().toISOString(), status: 'prepared', globalHash: hash(plan.state.raw), databaseHash: await fileHash(path.join(directory, 'state.sqlite')), slots,
        entries: plan.entries.map((entry) => ({ id: entry.id, projectId: entry.target.id, before: entry.row.project_id, after: entry.databaseAfter })) };
      saved = { directory, manifest };
      await this.history.saveManifest(directory, manifest);
      await this.assertIdle();
      for (const entry of manifest.entries) if (entry.before !== entry.after) db.prepare('UPDATE threads SET project_id = ? WHERE id = ?').run(entry.after, entry.id);
      for (const entry of manifest.entries) if (db.prepare('SELECT project_id FROM threads WHERE id = ?').get(entry.id)?.project_id !== entry.after) throw new Error('数据库项目关联回读失败。');
      await replaceState(plan.state.file, after, hash(plan.state.raw), this.history.home); written = true;
      if (hash(await fs.readFile(plan.state.file)) !== hash(after)) throw new Error('项目索引写入校验失败。');
      db.exec('COMMIT'); committed = true;
      this.lastApplied = { token, home: this.history.home, backupId: id };
      manifest.status = 'applied';
      try { await this.history.saveManifest(directory, manifest); }
      catch (error) { return { count: manifest.entries.length, backupId: id, warning: '关联已写入，但备份状态保存失败：' + error.message }; }
      return { count: manifest.entries.length, backupId: id };
    } catch (error) {
      const failures = [];
      if (!committed) {
        try { if (db.isTransaction) db.exec('ROLLBACK'); } catch (failure) { failures.push(failure.message); }
        if (written) try { await replaceState(plan.state.file, plan.state.raw, hash(after), this.history.home); } catch (failure) { failures.push(failure.message); }
      }
      if (saved) {
        saved.manifest.status = failures.length || committed ? 'needs-attention' : 'rolled-back';
        try { await this.history.saveManifest(saved.directory, saved.manifest); } catch (failure) { failures.push(failure.message); }
      }
      throw new Error(error.message + (failures.length ? '；回滚未完成，请保留备份并停止继续修复：' + failures.join('；') : '；本次未提交的关联修改已回滚。'));
    } finally { db.close(); this.plan = null; this.scan = null; }
  }

  /** 撤销只还原本次涉及的关联字段，保留之后新增的聊天和无关配置。 */
  async restore(id) {
    await this.assertIdle();
    const directory = await this.history.backupDirectory(id), manifest = JSON.parse(await fs.readFile(path.join(directory, 'manifest.json'), 'utf8'));
    const context = await this.history.context();
    if (manifest.kind !== KIND || manifest.status !== 'applied' || manifest.dbPath !== context.dbPath || !Array.isArray(manifest.entries) || !manifest.entries.length || manifest.entries.length > MAX_SELECTION || !Array.isArray(manifest.slots) || manifest.slots.length > manifest.entries.length * 2) throw new Error('此项目修复备份不能自动撤销。');
    const state = await readState(this.history.home), restored = clone(state.state), db = openDatabase(context.dbPath, false);
    let written = false, committed = false, after;
    try {
      db.exec('BEGIN IMMEDIATE');
      await regularFile(path.join(directory, STATE_NAME), directory);
      await regularFile(path.join(directory, 'state.sqlite'), directory);
      if (await fileHash(path.join(directory, 'state.sqlite')) !== manifest.databaseHash) throw new Error('数据库备份校验失败。');
      const original = await fs.readFile(path.join(directory, STATE_NAME));
      if (hash(original) !== manifest.globalHash) throw new Error('原始索引备份校验失败。');
      const originalState = JSON.parse(original.toString('utf8').replace(/^\uFEFF/, ''));
      const seen = new Set();
      const snapshot = openDatabase(path.join(directory, 'state.sqlite'));
      try {
        for (const entry of manifest.entries) {
          if (!validId(entry.id) || seen.has(entry.id) || (entry.before !== null && !validId(entry.before)) || (entry.after !== null && !validId(entry.after))) throw new Error('备份中的会话关联无效。');
          seen.add(entry.id);
          if (entry.projectId !== undefined) {
            const currentAssignment = state.state['thread-project-assignments'][entry.id];
            if (!validId(entry.projectId) || currentAssignment?.projectKind !== 'local' || currentAssignment.projectId !== entry.projectId ||
                state.state['thread-project-membership-host-ids']?.[entry.id] !== LOCAL_HOST) throw new Error('修复后的项目归属已改变，拒绝覆盖。');
          }
          const row = db.prepare('SELECT project_id FROM threads WHERE id = ?').get(entry.id);
          const before = snapshot.prepare('SELECT project_id FROM threads WHERE id = ?').get(entry.id);
          if (!before || before.project_id !== entry.before) throw new Error('备份中的原始归属不一致。');
          if (!row || row.project_id !== entry.after) throw new Error('修复后的项目归属已改变，拒绝覆盖。');
        }
      } finally { snapshot.close(); }
      const slotIds = new Set();
      for (const entry of manifest.slots) {
        const key = entry.key + ':' + entry.id;
        if (!seen.has(entry.id) || !['thread-project-assignments', 'thread-project-membership-host-ids'].includes(entry.key) || slotIds.has(key) || encode(slot(originalState, entry.key, entry.id)) !== encode(entry.before) || encode(slot(restored, entry.key, entry.id)) !== encode(entry.after)) throw new Error('修复后的显示索引已改变或备份损坏，拒绝覆盖。');
        slotIds.add(key); putSlot(restored, entry.key, entry.id, entry.before);
      }
      after = Buffer.from(encode(restored));
      await fs.writeFile(path.join(directory, 'before-undo-' + crypto.randomUUID() + '.json'), state.raw, { mode: 0o600, flag: 'wx' });
      manifest.status = 'undo-prepared'; await this.history.saveManifest(directory, manifest);
      await this.assertIdle();
      for (const entry of manifest.entries) if (entry.before !== entry.after) db.prepare('UPDATE threads SET project_id = ? WHERE id = ?').run(entry.before, entry.id);
      for (const entry of manifest.entries) if (db.prepare('SELECT project_id FROM threads WHERE id = ?').get(entry.id)?.project_id !== entry.before) throw new Error('撤销项目关联回读失败。');
      await replaceState(state.file, after, hash(state.raw), this.history.home); written = true;
      db.exec('COMMIT'); committed = true;
      manifest.status = 'restored';
      try { await this.history.saveManifest(directory, manifest); }
      catch (error) { return { count: manifest.entries.length, warning: '已撤销，但备份状态保存失败：' + error.message }; }
      return { count: manifest.entries.length };
    } catch (error) {
      const failures = [];
      if (!committed) {
        try { if (db.isTransaction) db.exec('ROLLBACK'); } catch (failure) { failures.push(failure.message); }
        if (written) try { await replaceState(state.file, state.raw, hash(after), this.history.home); } catch (failure) { failures.push(failure.message); }
      }
      if (manifest.status === 'undo-prepared') {
        manifest.status = failures.length || committed ? 'needs-attention' : 'applied';
        try { await this.history.saveManifest(directory, manifest); } catch (failure) { failures.push(failure.message); }
      }
      throw new Error(error.message + (failures.length ? '；撤销回滚未完成，请保留备份：' + failures.join('；') : ''));
    } finally { db.close(); this.plan = null; this.scan = null; }
  }
}

module.exports = { ProjectMembershipService, dateRange, normalized, assertCodexStopped };
