'use strict';

/** 正文搜索和空间体检只读源目录，不创建正文索引、不触碰凭据。 */
const fs = require('node:fs').promises;
const path = require('node:path');
const { readRecords, sessionFiles, regularFile, visibleMessage } = require('./history-service');
const MAX_SEARCH_FILES = 2000;
const MAX_SEARCH_BYTES = 512 * 1024 * 1024;
const MAX_FILE_BYTES = 128 * 1024 * 1024;
const MAX_SEARCH_RESULTS = 200;
const MAX_SNIPPETS = 3;
const SNIPPET_RADIUS = 80;
const LARGE_FILE_BYTES = 128 * 1024 * 1024;
const LOW_FREE_BYTES = 5 * 1024 * 1024 * 1024;
const GROWTH_WARNING_BYTES = 1024 * 1024 * 1024;
const LOW_FREE_RATIO = 0.1;
const MAX_LARGEST_FILES = 30;
const signature = (stat) => JSON.stringify([stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino]);

async function searchHistory(service, query) {
  if (typeof query !== 'string' || !query.trim() || query.length > 200) throw new Error('正文关键词必须为 1 至 200 个字符。');
  if (!service.scanContext) throw new Error('请先扫描与诊断，再搜索正文。');
  const term = query.trim().toLocaleLowerCase();
  const matches = [];
  const warnings = [];
  let bytes = 0, scanned = 0, limited = false;
  const records = [...service.records.values()].sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  for (const item of records) {
    if (scanned >= MAX_SEARCH_FILES || matches.length >= MAX_SEARCH_RESULTS) { limited = true; break; }
    let reservedBytes = 0;
    try {
      const before = await regularFile(item.file, service.home);
      if (before.size > MAX_FILE_BYTES) { warnings.push(item.title + '：超过 128 MB，未搜索'); limited = true; continue; }
      if (bytes + before.size > MAX_SEARCH_BYTES) { limited = true; break; }
      bytes += before.size; reservedBytes = before.size; scanned++;
      const snippets = [];
      const parsed = await readRecords(item.file, (record) => {
        const message = visibleMessage(record);
        if (!message || snippets.length >= MAX_SNIPPETS) return;
        const { text, timestamp } = message;
        const role = message.role === 'user' ? '用户' : '助手';
        const index = text.toLocaleLowerCase().indexOf(term);
        if (index >= 0) {
          const snippet = { role, timestamp, text: text.slice(Math.max(0, index - SNIPPET_RADIUS), index + term.length + SNIPPET_RADIUS) };
          if (!snippets.some((entry) => entry.role === role && entry.timestamp === timestamp && entry.text === snippet.text)) snippets.push(snippet);
        }
      }, Infinity, Math.min(MAX_FILE_BYTES, MAX_SEARCH_BYTES - bytes + before.size));
      bytes += Math.max(0, parsed.bytes - before.size);
      if (signature(before) !== signature(await regularFile(item.file, service.home))) throw new Error('搜索期间会话发生变化，未采用结果');
      if (parsed.errors) { limited = true; warnings.push(item.title + '：损坏 JSON 行 ' + parsed.errors + ' 条，搜索结果不完整'); }
      if (snippets.length) matches.push({ key: item.key, snippets });
    } catch (error) {
      bytes += Math.max(0, (error.readBytes || 0) - reservedBytes);
      limited = true; warnings.push(item.title + '：' + error.message);
    }
  }
  return { query: query.trim(), matches, scanned, total: records.length, bytes, limited, warnings };
}

async function storageReport(service) {
  const home = await fs.realpath(service.home);
  const warnings = [], largest = [];
  let bytes = 0, files = 0;
  for (const directory of ['sessions', 'archived_sessions']) {
    for await (const file of sessionFiles(path.join(home, directory), true)) {
      const stat = await regularFile(file, home);
      bytes += stat.size; files++;
      largest.push({ file: path.relative(home, file), bytes: stat.size, modifiedAt: stat.mtimeMs });
      largest.sort((a, b) => b.bytes - a.bytes);
      if (largest.length > MAX_LARGEST_FILES) largest.pop();
    }
  }
  const context = await service.context();
  const roots = new Set([home]);
  for (const directory of context.databaseDirectories) {
    try { roots.add(await fs.realpath(directory)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const seen = new Set();
  const databases = [];
  for (const root of roots) {
    for (const name of await fs.readdir(root)) {
      if (!/^(?:state|thread_history)_\d+\.sqlite(?:-wal|-shm)?$/.test(name)) continue;
      const file = path.join(root, name);
      if (seen.has(file)) continue;
      seen.add(file);
      const stat = await regularFile(file, root);
      databases.push({ file, bytes: stat.size }); bytes += stat.size;
    }
  }
  const disks = [];
  for (const root of roots) {
    try {
      const stat = await fs.statfs(root);
      const freeBytes = stat.bavail * stat.bsize, totalBytes = stat.blocks * stat.bsize;
      disks.push({ root, freeBytes, totalBytes });
      if (freeBytes < LOW_FREE_BYTES || (totalBytes && freeBytes / totalBytes < LOW_FREE_RATIO)) warnings.push(root + '：剩余空间不足 5 GiB 或 10%，建议尽快备份并检查磁盘。');
    } catch (error) { warnings.push(root + '：磁盘空间读取失败：' + error.message); }
  }
  if (largest.some((file) => file.bytes >= LARGE_FILE_BYTES)) warnings.push('存在超过 128 MB 的会话，正文搜索与测速会跳过；建议保留原始备份后检查异常增长。');
  const previous = service.storageSnapshot;
  const now = Date.now();
  const growthBytes = previous?.home === home ? bytes - previous.bytes : null;
  if (growthBytes >= GROWTH_WARNING_BYTES) warnings.push('自上次体检增长超过 1 GiB，请检查大文件排行。');
  service.storageSnapshot = { home, bytes, time: now };
  return { home, bytes, files, databases, largest, disks, growthBytes, previousAt: previous?.home === home ? previous.time : null,
    fetchedAt: now, warnings, scope: '普通及压缩会话 JSONL（按磁盘实际大小）与聊天数据库 / WAL / SHM；不含项目、工具备份及其他应用缓存。' };
}

module.exports = { searchHistory, storageReport };
