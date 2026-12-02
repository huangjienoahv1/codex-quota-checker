'use strict';

/** 固定版本原生统计工具：只读取所选目录，离线运行，不加载用户级 ccusage 配置。 */
const path = require('node:path');
const { promisify } = require('node:util');
const { dependencies } = require('./package.json');
const execFile = promisify(require('node:child_process').execFile);
const TIMEOUT_MS = 60000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_ROWS = 366;
const unpacked = (file) => file.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');

function nativeBinary() {
  try {
    return unpacked(require.resolve(`@ccusage/ccusage-${process.platform}-${process.arch}/bin/ccusage${process.platform === 'win32' ? '.exe' : ''}`));
  } catch { throw new Error('未包含当前平台的 ccusage 原生程序，请重新构建对应系统和架构的桌面包。'); }
}

function normalizeReport(data) {
  if (!Array.isArray(data?.daily)) throw new Error('ccusage 报表结构未识别。');
  const rows = data.daily.map((row) => {
    if (!row || typeof row.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.date) ||
        !['inputTokens', 'cacheReadTokens', 'outputTokens', 'totalTokens'].every((key) => Number.isSafeInteger(row[key]) && row[key] >= 0)) throw new Error('ccusage 报表包含无效用量，未展示统计。');
    return { date: row.date, inputTokens: row.inputTokens, cacheReadTokens: row.cacheReadTokens, outputTokens: row.outputTokens, totalTokens: row.totalTokens };
  });
  const totals = {};
  for (const key of ['inputTokens', 'cacheReadTokens', 'outputTokens', 'totalTokens']) {
    totals[key] = rows.reduce((sum, row) => sum + row[key], 0);
    if (!Number.isSafeInteger(totals[key])) throw new Error('ccusage 用量总数超过可精确展示范围。');
  }
  rows.sort((a, b) => b.date.localeCompare(a.date));
  return { rows: rows.slice(0, MAX_ROWS), totalRows: rows.length, totals, version: dependencies.ccusage };
}

async function readCcusage(home, options) {
  if (!path.isAbsolute(home) || home.includes(',') || ![0, 7, 30].includes(options?.days)) throw new Error('ccusage 目录或日期范围无效，目录不能包含逗号。');
  const days = options.days;
  const binary = nativeBinary();
  const dateText = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const today = new Date();
  const args = ['codex', 'daily', '--json', '--offline', '--no-cost', '--no-color', '--config', unpacked(path.join(__dirname, 'assets', 'ccusage-config.json'))];
  if (days) {
    const since = new Date(); since.setDate(since.getDate() - days + 1);
    args.push('--since', dateText(since));
  }
  args.push('--until', dateText(today), '--timezone', Intl.DateTimeFormat().resolvedOptions().timeZone);
  let stdout;
  try {
    ({ stdout } = await execFile(binary, args, { cwd: home, windowsHide: true,
      env: { ...process.env, CODEX_HOME: home, LOG_LEVEL: '0', NO_COLOR: '1' }, timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES }));
  } catch (error) {
    if (error.killed || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('ccusage 查询超时或输出超过 16 MB，请缩小日期范围。');
    throw new Error('ccusage 未能完成统计，请确认原生程序完整、数据目录可读且日志格式受支持。');
  }
  let data;
  try { data = JSON.parse(stdout); } catch { throw new Error('ccusage 未返回有效 JSON 报表。'); }
  return { ...normalizeReport(data), home, days, fetchedAt: Date.now() };
}

module.exports = { readCcusage, normalizeReport, nativeBinary };
