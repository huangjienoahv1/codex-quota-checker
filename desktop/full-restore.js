'use strict';

/** 同目录、同版本资料的完整恢复。跨文件操作保留写前日志和原文件，禁止恢复凭据与配置。 */
const fs = require('node:fs').promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { regularFile, safeDestination, fileHash, openDatabase, isSessionFile } = require('./history-service');
const PLAN_TTL_MS = 10 * 60000;
const FORMAT_VERSION = 1;
const MAX_MANIFEST_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 200000;
const SESSION_ROOTS = ['sessions', 'archived_sessions'];
const INDEX_NAMES = ['session_index.jsonl', 'history.jsonl'];
const DATABASE_NAME = /^(?:state|thread_history)_\d+\.sqlite$/;
const digest = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** 当前配置中的数据库目录缺失时，从最近的实际父目录解析目标；断开的链接仍报错。 */
async function configuredDatabaseRoot(directory) {
  let current = path.resolve(directory);
  const missing = [];
  while (true) {
    let stat;
    try { stat = await fs.lstat(current); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw new Error('数据库目录没有有效父目录：' + directory);
      missing.unshift(path.basename(current)); current = parent; continue;
    }
    // 已存在的链接只接受能解析到真实目录的情况，不把断开的链接当作缺失目录。
    const real = await fs.realpath(current);
    if ((!stat.isDirectory() && !stat.isSymbolicLink()) || !(await fs.stat(real)).isDirectory()) {
      throw new Error('数据库路径的父级不是目录：' + current);
    }
    return path.join(real, ...missing);
  }
}

async function backupData(service, id) {
  const directory = await service.backupDirectory(id);
  const manifestFile = path.join(directory, 'manifest.json');
  if ((await regularFile(manifestFile, await fs.realpath(service.backupRoot))).size > MAX_MANIFEST_BYTES) throw new Error('备份清单超过 32 MB，无法安全预览。');
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
  const context = await service.context();
  if (manifest.version !== FORMAT_VERSION || manifest.id !== id || manifest.home !== service.home ||
      manifest.kind !== 'full' || manifest.status !== 'completed' || !Array.isArray(manifest.entries) ||
      !manifest.entries.length || manifest.entries.length > MAX_ENTRIES) throw new Error('只能恢复已完成且条目有效的全量备份。');
  const databaseRoots = [];
  for (const directory of context.databaseDirectories) databaseRoots.push(await configuredDatabaseRoot(directory));
  const entries = [], sources = new Set(), backupFiles = new Set();
  for (const entry of manifest.entries) {
    if (typeof entry.source !== 'string' || typeof entry.backupFile !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256) ||
        !Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error('备份条目字段无效。');
    const source = path.resolve(entry.source);
    const relative = path.relative(service.home, source);
    const parts = relative.split(path.sep);
    let root;
    if (entry.kind === 'session' && SESSION_ROOTS.includes(parts[0]) && isSessionFile(source)) root = service.home;
    else if (entry.kind === 'index' && INDEX_NAMES.includes(relative)) root = service.home;
    else if (entry.kind === 'database' && DATABASE_NAME.test(path.basename(source)) &&
        databaseRoots.includes(path.dirname(source))) root = path.dirname(source);
    if (!root || sources.has(source)) throw new Error('备份包含越界、重复或不支持的目标：' + source);
    await safeDestination(source, root);
    const backupFile = path.resolve(directory, entry.backupFile);
    await safeDestination(backupFile, directory);
    if (backupFiles.has(backupFile)) throw new Error('备份文件路径重复。');
    const stat = await regularFile(backupFile, directory);
    if (stat.size !== entry.size || await fileHash(backupFile) !== entry.sha256) throw new Error('备份校验失败：' + entry.backupFile);
    if (entry.kind === 'database') {
      const db = openDatabase(backupFile);
      try {
        const check = db.prepare('PRAGMA quick_check').all();
        if (check.length !== 1 || check[0].quick_check !== 'ok') throw new Error('备份数据库完整性检查失败。');
      } finally { db.close(); }
    }
    sources.add(source); backupFiles.add(backupFile);
    entries.push({ ...entry, source, root, backupPath: backupFile });
  }
  return { directory, manifest, entries, configHash: context.configHash, manifestHash: await fileHash(manifestFile) };
}

async function currentState(service, targetEntries) {
  const inventory = await service.fullBackupInventory();
  const files = new Map();
  for (const entry of inventory.entries) files.set(entry.source, entry);
  for (const entry of targetEntries) if (!files.has(entry.source)) files.set(entry.source, entry);
  const databases = [...files.values()].filter((entry) => entry.kind === 'database');
  for (const entry of databases) for (const suffix of ['-wal', '-shm']) files.set(entry.source + suffix, { ...entry, root: entry.root || path.dirname(entry.source), source: entry.source + suffix, kind: 'sidecar' });
  const result = [];
  for (const entry of [...files.values()].sort((a, b) => a.source.localeCompare(b.source))) {
    const root = entry.root || (entry.kind === 'database' ? path.dirname(entry.source) : service.home);
    await safeDestination(entry.source, root);
    let stat;
    try { stat = await regularFile(entry.source, root); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    result.push({ source: entry.source, root, exists: Boolean(stat), hash: stat ? await fileHash(entry.source) : null,
      // SQLite 只读连接也会触碰 SHM 时间；仍校验其字节、大小和文件标识。
      signature: stat ? entry.kind === 'sidecar' && entry.source.endsWith('-shm') ?
        [stat.size, stat.ino] : [stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino] : null });
  }
  return { files: result, configHash: inventory.configHash, fingerprint: digest([inventory.configHash, result]) };
}

async function previewFullRestore(service, id) {
  service.fullRestorePlan = null;
  if ((await service.backups()).some((item) => item.kind === 'restore' && ['prepared', 'needs-attention'].includes(item.status))) {
    throw new Error('当前目录有未完成的全量恢复，请先打开安全记录处理，不能叠加恢复。');
  }
  const data = await backupData(service, id);
  const state = await currentState(service, data.entries);
  const targets = new Map(data.entries.map((entry) => [entry.source, entry]));
  const changed = state.files.filter((file) => file.exists && targets.has(file.source) && file.hash !== targets.get(file.source).sha256);
  const created = state.files.filter((file) => !file.exists && targets.has(file.source));
  const removed = state.files.filter((file) => file.exists && !targets.has(file.source));
  const token = crypto.randomUUID();
  service.fullRestorePlan = { token, createdAt: Date.now(), home: service.home, id, data, state };
  return { token, backupId: id, createdAt: data.manifest.createdAt, restoreFiles: data.entries.length,
    overwrite: changed.length, create: created.length, remove: removed.length,
    entries: [...changed, ...created, ...removed].slice(0, 100).map((file) => ({ file: file.source, action: !file.exists ? '恢复缺失文件' : targets.has(file.source) ? '替换为备份版本' : '移入恢复前资料（不永久删除）' })),
    truncated: changed.length + created.length + removed.length > 100,
    warning: '恢复到该备份时间点。备份后的会话和数据库版本将另存，退出所有相关 Codex 会话后才能执行；登录凭据、配置、项目文件保持不变。' };
}

async function applyFullRestore(service, token) {
  const plan = service.fullRestorePlan;
  service.fullRestorePlan = null;
  if (!plan || token !== plan.token || plan.home !== service.home || Date.now() - plan.createdAt > PLAN_TTL_MS) throw new Error('恢复预览已失效，请重新预览。');
  const validate = async (afterSafetyBackup = false) => {
    const data = await backupData(service, plan.id);
    const state = await currentState(service, data.entries);
    let unchanged = state.fingerprint === plan.state.fingerprint;
    if (!unchanged && afterSafetyBackup && state.configHash === plan.state.configHash) {
      const previous = new Map(plan.state.files.map((file) => [file.source, file]));
      // 安全备份打开 WAL 模式数据库时可能初始化缺失的 SHM / 空 WAL。
      // 仅允许这些新增附属文件；原数据库、原 WAL、会话和索引必须完全一致。
      unchanged = state.files.length === previous.size && state.files.every((file) => {
        const old = previous.get(file.source);
        if (!old) return false;
        if (digest(file) === digest(old)) return true;
        const suffix = file.source.endsWith('.sqlite-shm') ? '-shm' : file.source.endsWith('.sqlite-wal') ? '-wal' : null;
        const database = suffix && previous.get(file.source.slice(0, -suffix.length));
        return !old.exists && file.exists && database?.exists &&
          (suffix === '-shm' || suffix === '-wal' && file.signature[0] === 0);
      });
      if (unchanged) plan.state = state;
    }
    if (data.manifestHash !== plan.data.manifestHash || !unchanged) {
      throw new Error('备份或目标数据已变化，未执行恢复，请重新扫描和预览。');
    }
    return data;
  };
  let data = await validate();
  // 无现存聊天时不制造空备份；有数据时先复用完整备份和一致性检查。
  const inventory = await service.fullBackupInventory();
  const safety = inventory.entries.length ? await service.backupAll(() => {}, true) : null;
  data = await validate(Boolean(safety));
  service.stopWatch();
  const operationId = crypto.randomUUID();
  const directory = path.join(service.backupRoot, operationId);
  await fs.mkdir(path.join(directory, 'previous'), { recursive: true, mode: 0o700 });
  const journal = { version: 1, kind: 'restore', id: operationId, home: service.home,
    createdAt: new Date().toISOString(), status: 'prepared', backupId: plan.id, safetyBackupId: safety?.id || null,
    entries: plan.state.files.map((file, index) => ({ ...file, rollback: file.source + '.quota-' + operationId + '.rollback',
      archive: path.join(directory, 'previous', String(index)), moved: false })), installed: [] };
  const stages = [];
  try {
    for (const entry of data.entries) {
      await safeDestination(entry.source, entry.root);
      await fs.mkdir(path.dirname(entry.source), { recursive: true, mode: 0o700 });
      const stage = entry.source + '.quota-' + operationId + '.restore';
      await fs.copyFile(entry.backupPath, stage, require('node:fs').constants.COPYFILE_EXCL);
      stages.push({ source: entry.source, stage });
      await fs.chmod(stage, 0o600);
      const handle = await fs.open(stage, 'r+');
      try { await handle.sync(); } finally { await handle.close(); }
      if (await fileHash(stage) !== entry.sha256) throw new Error('恢复暂存文件校验失败。');
    }
    await validate();
    await service.saveManifest(directory, journal);
    for (const entry of journal.entries) {
      if (!entry.exists) continue;
      await safeDestination(entry.source, entry.root);
      if (await fileHash(entry.source) !== entry.hash) throw new Error('写入前目标文件发生变化。');
      await fs.rename(entry.source, entry.rollback);
      entry.moved = true;
      await service.saveManifest(directory, journal);
    }
    for (const entry of stages) {
      try { await fs.lstat(entry.source); throw new Error('恢复目标出现新文件，已停止：' + entry.source); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      await fs.rename(entry.stage, entry.source);
      journal.installed.push(entry.source);
      await service.saveManifest(directory, journal);
    }
    const restored = await currentState(service, data.entries);
    const expected = new Map(data.entries.map((entry) => [entry.source, entry.sha256]));
    if (restored.configHash !== data.configHash || restored.files.some((file) =>
      expected.has(file.source) ? !file.exists || file.hash !== expected.get(file.source) : file.exists)) {
      throw new Error('恢复后数据或配置再次变化，停止确认并尝试回滚。');
    }
    journal.status = 'completed';
    await service.saveManifest(directory, journal);
  } catch (error) {
    const failures = [];
    for (const file of [...journal.installed].reverse()) {
      try {
        if (await fileHash(file) !== data.entries.find((entry) => entry.source === file)?.sha256) throw new Error('恢复后文件再次变化，拒绝删除');
        await fs.unlink(file);
      } catch (rollbackError) { failures.push(file + '：' + rollbackError.message); }
    }
    for (const entry of [...journal.entries].reverse()) {
      if (!entry.moved) continue;
      try {
        try { await fs.lstat(entry.source); throw new Error('原位置已有文件，拒绝回滚覆盖'); }
        catch (existsError) { if (existsError.code !== 'ENOENT') throw existsError; }
        await fs.rename(entry.rollback, entry.source);
      } catch (rollbackError) { failures.push(entry.source + '：' + rollbackError.message); }
    }
    journal.status = failures.length ? 'needs-attention' : 'rolled-back';
    journal.error = error.message; journal.rollbackErrors = failures;
    try { await service.saveManifest(directory, journal); } catch (saveError) { failures.push('恢复日志保存失败：' + saveError.message); }
    throw new Error('全量恢复失败：' + error.message + (failures.length ? '；需要人工检查：' + failures.join('；') : '；已撤销本次替换') + '。安全记录：' + directory);
  } finally {
    for (const entry of stages) {
      try { await fs.unlink(entry.stage); }
      catch (error) { if (error.code !== 'ENOENT') service.notify({ error: '暂存文件清理失败：' + entry.stage }); }
    }
  }
  // 已成功安装，归档原版本失败只报告保留位置，不反向撤销成功恢复。
  const warnings = [];
  for (const entry of journal.entries.filter((item) => item.moved)) {
    try {
      await fs.copyFile(entry.rollback, entry.archive, require('node:fs').constants.COPYFILE_EXCL);
      if (await fileHash(entry.archive) !== entry.hash) throw new Error('原版本归档校验失败');
      await fs.unlink(entry.rollback);
    } catch (error) { warnings.push('原版本仍保留于 ' + entry.rollback + '：' + error.message); }
  }
  journal.warnings = warnings;
  try { await service.saveManifest(directory, journal); } catch (error) { warnings.push('最终恢复日志更新失败：' + error.message); }
  service.records.clear(); service.plan = null; service.scanContext = null;
  return { files: data.entries.length, safetyBackupId: safety?.id || null, directory, warnings };
}

module.exports = { previewFullRestore, applyFullRestore };
