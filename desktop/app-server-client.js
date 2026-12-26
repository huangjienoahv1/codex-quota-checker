'use strict';

/** 官方 stdio JSON-RPC：常规查询只读，指定卡片兑换使用独立入口。 */
const { spawn } = require('node:child_process');
const fs = require('node:fs').promises;
const path = require('node:path');
const os = require('node:os');
const ALLOWED_METHODS = new Set(['initialize', 'account/read', 'account/rateLimits/read', 'account/usage/read']);
const CONSUME_METHOD = 'account/rateLimitResetCredit/consume';
const REQUEST_TIMEOUT_MS = 25000;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const activeClients = new Set();

const CODEX_NOT_FOUND = '未找到可访问的 Codex CLI，请安装 Codex 或通过 CODEX_CLI_PATH 指定 codex.exe / codex 的绝对路径。';
const LOOKUP_MISS_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']);

async function isExecutableFile(file) {
  try {
    if (!(await fs.stat(file)).isFile()) return false;
    await fs.access(file, process.platform === 'win32' ? require('node:fs').constants.F_OK : require('node:fs').constants.X_OK);
    return true;
  } catch (error) {
    if (LOOKUP_MISS_CODES.has(error.code)) return false;
    throw new Error('检查 Codex CLI 文件失败，请检查安装位置与文件访问权限。');
  }
}

async function findCodex() {
  if (process.env.CODEX_CLI_PATH) {
    if (!path.isAbsolute(process.env.CODEX_CLI_PATH)) throw new Error('CODEX_CLI_PATH 必须是 Codex 可执行文件的绝对路径。');
    if (!(await isExecutableFile(process.env.CODEX_CLI_PATH))) throw new Error('CODEX_CLI_PATH 指定的文件不存在、不可访问或不可执行，请检查配置。');
    return process.env.CODEX_CLI_PATH;
  }
  const windows = process.platform === 'win32';
  const directories = (process.env.PATH || '').split(path.delimiter);
  if (!windows) directories.push('/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.codex', 'bin'));
  // 直接检查文件，避免依赖 where.exe 及其本地代码页错误输出；忽略空路径和相对路径。
  for (const directory of directories) {
    const clean = directory.trim().replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(clean)) continue;
    const file = path.join(clean, windows ? 'codex.exe' : 'codex');
    if (await isExecutableFile(file)) return file;
  }
  if (windows && process.env.ProgramFiles) {
    // 从资源管理器启动时可能没有 CLI 的 PATH；商店版将 CLI 随应用安装在包内。
    const root = path.join(process.env.ProgramFiles, 'WindowsApps');
    let packages;
    try { packages = await fs.readdir(root, { withFileTypes: true }); }
    catch (error) {
      if (!LOOKUP_MISS_CODES.has(error.code)) throw new Error('读取 Codex 安装目录失败，请通过 CODEX_CLI_PATH 指定 CLI。');
      packages = [];
    }
    const names = packages.filter((entry) => entry.isDirectory() && /^OpenAI\.Codex_[\d.]+_(?:x64|arm64|x86)__[\w]+$/.test(entry.name))
      .map((entry) => entry.name).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    for (const name of names) {
      const file = path.join(root, name, 'app', 'resources', 'codex.exe');
      if (await isExecutableFile(file)) return file;
    }
  }
  throw new Error(CODEX_NOT_FOUND);
}

class AppServerClient {
  constructor(child) {
    this.child = child; this.nextId = 0; this.pending = new Map(); this.buffer = ''; this.closed = false;
    this.failure = null; activeClients.add(this);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let newline;
      while ((newline = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, newline); this.buffer = this.buffer.slice(newline + 1);
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) { this.fail(new Error('官方查询返回过大的消息，已停止读取。')); return; }
        if (!line.trim()) continue;
        let message;
        try { message = JSON.parse(line); }
        catch { this.fail(new Error('官方查询返回了无法识别的 JSON-RPC 消息。')); return; }
        const task = this.pending.get(message.id);
        if (task) {
          this.pending.delete(message.id); clearTimeout(task.timer);
          // 不把服务端原始错误或日志交给页面，避免凭据和完整响应泄露。
          if (message.error) task.reject(Object.assign(new Error(`${task.method} 调用失败（RPC ${Number.isInteger(message.error.code) ? message.error.code : '未知'}）。`),
            { rpcCode: message.error.code }));
          else if (Object.hasOwn(message, 'result')) task.resolve(message.result);
          else task.reject(new Error('官方查询响应缺少结果。'));
        } else if (message.method && Object.hasOwn(message, 'id')) {
          this.send({ id: message.id, error: { code: -32601, message: 'Read-only client' } });
        }
      }
      if (Buffer.byteLength(this.buffer) > MAX_LINE_BYTES) this.fail(new Error('官方查询消息超过读取上限。'));
    });
    child.stderr.resume(); // 持续排空诊断流，原始日志不保存、不显示。
    child.stdout.on('error', () => this.fail(new Error('Codex 官方查询响应流中断。')));
    child.stderr.on('error', () => this.fail(new Error('Codex 官方查询诊断流中断。')));
    child.on('error', () => this.fail(new Error('无法启动 Codex 官方查询进程，请检查 CLI 路径。')));
    child.on('exit', () => this.fail(new Error('Codex 官方查询进程已退出。')));
    child.stdin.on('error', () => this.fail(new Error('Codex 官方查询连接中断。')));
  }

  send(message) {
    if (!this.closed) this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  request(method, params) {
    if (!ALLOWED_METHODS.has(method)) return Promise.reject(new Error('不支持的只读查询方法。'));
    return this.#call(method, params);
  }

  consumeCredit(creditId, idempotencyKey) {
    if (typeof creditId !== 'string' || !creditId.trim() || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      return Promise.reject(new Error('兑换需要指定重置卡和请求号。'));
    }
    return this.#call(CONSUME_METHOD, { creditId, idempotencyKey });
  }

  #call(method, params) {
    if (this.closed || this.failure) return Promise.reject(this.failure || new Error('官方查询连接已关闭。'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error(`${method} 查询超时，请检查网络和 Codex 登录。`)), REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer, method }); this.send({ id, method, params });
    });
  }

  fail(error) {
    this.failure ||= error;
    for (const task of this.pending.values()) { clearTimeout(task.timer); task.reject(error); }
    this.pending.clear(); this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true; activeClients.delete(this);
    for (const task of this.pending.values()) { clearTimeout(task.timer); task.reject(new Error('官方查询已取消。')); }
    this.pending.clear(); this.child.stdin.end(); this.child.kill();
  }
}

async function connectAppServer() {
  const file = await findCodex();
  const client = new AppServerClient(spawn(file, ['app-server', '--stdio', '-c', 'analytics.enabled=false'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  }));
  try {
    await client.request('initialize', { clientInfo: { name: 'codex_quota_desktop', title: 'Codex 额度查询', version: '1.0.0' } });
    client.send({ method: 'initialized' });
    return client;
  } catch (error) { client.close(); throw error; }
}

module.exports = { AppServerClient, connectAppServer, closeAppServers: () => { for (const client of activeClients) client.close(); } };
