'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { randomBytes, createHash } = require('node:crypto');

const HOST = '127.0.0.1';
const PROFILE = /^(Default|Profile [0-9]+)$/;
const EXTENSION_ID = /^[a-p]{32}$/;
const CONNECT_MS = 30000;
const QUERY_MS = 150000;
const MAX_BYTES = 128 * 1024;
const LEGACY_CACHE_BYTES = 512 * 1024;
const profileId = (profile) => profile.extensionId + '/' + profile.id;
const userData = () => path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'User Data');
const randomKey = () => randomBytes(32).toString('hex');
const fingerprint = (key) => createHash('sha256').update(key).digest('hex').slice(0, 8).toUpperCase();

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('无法读取 Chrome 配置 ' + path.basename(file) + '，请稍后重新扫描。');
  }
}

// 只识别本项目已解压的插件。个人资料名称和扩展 ID 都从 Chrome 配置读取。
async function findExtension(folder) {
  for (const file of ['Secure Preferences', 'Preferences']) {
    const settings = (await readJson(path.join(folder, file)))?.extensions?.settings;
    for (const [id, item] of Object.entries(settings || {})) {
      if (!EXTENSION_ID.test(id) || typeof item?.path !== 'string' || !path.isAbsolute(item.path) ||
          item.path.startsWith('\\\\') || path.basename(item.path) !== 'chrome-extension') continue;
      const manifest = await readJson(path.join(item.path, 'manifest.json'));
      if (manifest?.name !== 'Codex 额度查询' || manifest.background?.service_worker !== 'background.js') continue;
      if (item.state === 0 || item.disable_reasons?.length || Number(item.disable_reasons) > 0) {
        return { issue: '请在此资料中启用插件' };
      }
      try { await fs.access(path.join(item.path, 'desktop.html')); }
      catch { return { issue: '请更新并重新加载插件' }; }
      return { extensionId: id };
    }
  }
  return { issue: '未检测到插件' };
}

async function scanProfiles() {
  const root = userData();
  const cache = (await readJson(path.join(root, 'Local State')))?.profile?.info_cache;
  if (!cache) throw new Error('未找到 Chrome 个人资料，请先在 Chrome 中登录并安装插件。');
  const profiles = [];
  for (const [id, info] of Object.entries(cache)) {
    if (!PROFILE.test(id)) continue;
    const name = typeof info?.name === 'string' && info.name.trim() || id;
    try { profiles.push({ id, name, ...await findExtension(path.join(root, id)) }); }
    catch (error) { profiles.push({ id, name, issue: error.message }); }
  }
  return profiles.sort((a, b) => Number(!!a.issue) - Number(!!b.issue) || a.id.localeCompare(b.id, 'en', { numeric: true }));
}

// 1.3.0 未记录资料与账号的关系。只在首次识别时从本插件最近的缓存中匹配采集时间。
async function legacyTimes(profile) {
  const folder = path.join(userData(), profile.id, 'Local Extension Settings', profile.extensionId);
  const file = (await fs.readdir(folder)).filter((name) => /^\d+\.log$/.test(name)).sort().pop();
  if (!file) return new Set();
  const handle = await fs.open(path.join(folder, file), 'r');
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, LEGACY_CACHE_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, size - buffer.length);
    const cache = buffer.toString('utf8', 0, bytesRead);
    return new Set(Array.from(cache.matchAll(/"savedAt":([\deE.+-]+)[,}]/g), (match) => Number(match[1])));
  } finally { await handle.close(); }
}

async function chromePath() {
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
    if (!base) continue;
    const file = path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe');
    try { await fs.access(file); return file; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  throw new Error('未找到 Windows 版 Google Chrome。');
}

async function pairingKey(file) {
  try { await fs.writeFile(file, randomKey(), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const key = await fs.readFile(file, 'utf8');
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('桌面配对文件损坏，请检查 chrome-pairing.key。');
  return key;
}

// 每次只接受指定插件的两次请求。随机路径仅随插件私有页的片段传递，配对密钥不进命令行。
function receiveQuota(executable, profile, key, signal) {
  return new Promise((resolve, reject) => {
    const origin = 'chrome-extension://' + profile.extensionId;
    const nonce = randomKey();
    let connected = false, finished = false, timer;
    function finish(error, data) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      server.close();
      server.closeIdleConnections();
      if (error) { server.closeAllConnections(); reject(error); }
      else resolve(data);
    }
    const abort = () => finish(new Error('查询已取消。'));
    const server = http.createServer({ requestTimeout: 5000, headersTimeout: 5000 }, (req, res) => {
      res.setHeader('Connection', 'close');
      res.setHeader('Cache-Control', 'no-store');
      if (finished || req.method !== 'POST' || req.headers.host !== HOST + ':' + server.address().port ||
          req.headers.origin !== origin || req.url !== '/' + nonce + (connected ? '/result' : '/connect')) {
        res.writeHead(403).end(); return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      if (!connected) {
        connected = true;
        clearTimeout(timer);
        timer = setTimeout(() => finish(new Error('等待配对或查询超时，请重新查询。')), QUERY_MS);
        res.end(key);
        return;
      }
      const chunks = [];
      let size = 0;
      req.on('error', () => finish(new Error('插件回传中断，请重新查询。')));
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) finish(new Error('插件返回数据过大，未写入账号记录。'));
        else chunks.push(chunk);
      });
      req.on('end', () => {
        if (finished) return;
        let data;
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { finish(new Error('插件返回数据格式错误。')); return; }
        res.end('ok');
        finish(null, data);
      });
    });
    server.on('error', () => finish(new Error('无法建立本机插件连接。')));
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    server.listen(0, HOST, () => {
      if (finished) return;
      const url = origin + '/desktop.html#' + server.address().port + '/' + nonce;
      timer = setTimeout(() => finish(new Error('未收到插件响应，请在此资料的 chrome://extensions 重新加载插件后重试。')), CONNECT_MS);
      try {
        const child = spawn(executable, ['--profile-directory=' + profile.id, url], {
          stdio: 'ignore', detached: true,
        });
        child.once('error', () => finish(new Error('Chrome 启动失败。')));
        child.unref();
      } catch (error) { finish(error); }
    });
  });
}

class ChromeQuota {
  constructor(directory, accounts, readIdentity, refreshLocal) {
    this.file = path.join(directory, 'chrome-pairing.key');
    this.accounts = accounts;
    this.readIdentity = readIdentity || (() => null);
    this.refreshLocal = refreshLocal;
    this.batch = null;
    this.completed = new Map();
    this.pending = null;
  }

  async binding(profile) {
    const id = profileId(profile);
    const known = this.accounts.profileKey(id);
    if (known) return known;
    let times;
    try { times = await legacyTimes(profile); }
    catch (error) {
      if (error.code !== 'ENOENT') console.warn('旧版插件采集时间无法读取，将通过插件识别。', error.code);
      return null;
    }
    const key = this.accounts.legacyProfileKey(times);
    if (key) this.accounts.bindProfile(id, key);
    return key;
  }

  localIdentity(key) {
    if (!key) return null;
    const identity = this.readIdentity();
    return identity?.identityKey && [identity.identityKey, identity.browserKey].includes(key) ? identity : null;
  }

  async list() {
    if (process.platform !== 'win32') return null;
    const profiles = await scanProfiles();
    const code = profiles.some((p) => p.extensionId) ? fingerprint(await pairingKey(this.file)) : '';
    const data = [];
    for (const profile of profiles) {
      const { id, name, issue } = profile;
      const key = profile.extensionId && await this.binding(profile);
      data.push({ id, name, issue, local: !!this.localIdentity(key), known: !!key });
    }
    return { code, profiles: data };
  }

  async query(id, batch, identify = false) {
    if (this.pending) throw new Error('已有 Chrome 查询正在进行。');
    if (process.platform !== 'win32' || typeof id !== 'string' || !PROFILE.test(id)) throw new Error('Chrome 个人资料无效。');
    const controller = new AbortController();
    this.pending = controller;
    try {
      if (!batch || batch !== this.batch) { this.batch = batch; this.completed.clear(); }
      const profile = (await scanProfiles()).find((item) => item.id === id);
      if (!profile?.extensionId) throw new Error(profile?.issue || '个人资料已变更，请重新扫描。');
      const key = identify ? null : await this.binding(profile);
      controller.signal.throwIfAborted();
      if (key && this.completed.has(key)) return { ...this.completed.get(key), duplicate: true };
      // 每份资料在执行前重新读取本机身份，切换登录后不能沿用扫描页的匹配结论。
      const local = this.localIdentity(key);
      if (local) {
        const result = await this.refreshLocal({ expectedIdentityKey: local.identityKey });
        controller.signal.throwIfAborted();
        if (result.usage_error || result.account_record_error) throw new Error(result.usage_error || result.account_record_error);
        if (result.identityKey !== local.identityKey || this.localIdentity(key)?.identityKey !== local.identityKey) {
          throw new Error('查询期间本机登录已切换，请重新查询。');
        }
        const summary = { ...this.accounts.summary(result, !result.credits_error && !!result.credits), local: true };
        this.completed.set(key, summary);
        return summary;
      }
      const executable = await chromePath(), pairing = await pairingKey(this.file);
      controller.signal.throwIfAborted();
      const result = await receiveQuota(executable, profile, pairing, controller.signal);
      controller.signal.throwIfAborted();
      if (!result?.ok) throw new Error(result?.error || '插件未返回有效额度。');
      if (this.completed.has(result.identityKey)) {
        this.accounts.bindProfile(profileId(profile), result.identityKey);
        return { ...this.completed.get(result.identityKey), duplicate: true };
      }
      const summary = this.accounts.recordBrowser(result, profileId(profile));
      this.completed.set(result.identityKey, summary);
      return summary;
    } finally { this.pending = null; }
  }

  cancel() { this.pending?.abort(); }
}

module.exports = { ChromeQuota };
