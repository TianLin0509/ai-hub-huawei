'use strict';
// CodeAgent 版本兼容（2026-10-28 用户：很多同事是 1.2605，CSOP 官方当前分发的就是 1.2605.05.01；Hub 按 1.2615 做的）。
// 做法：启动前读一次这台电脑上 CodeAgent 的 --help，它不认的启动参数就不传（连同参数值一起去掉），其余原样。
// 所有版本都按本机 --help 探测，不用版本号推断能力；帮助读不到时原样启动。
// 帮助里一个参数可能写成别名（2615 的 --append-system-prompt-file 只以 --append-system-prompt[-file] 出现），见 ALIASES。
// 同一命令 6 小时内只读一次；结果同时原子落盘到 Hub 数据目录 cache/codeagent-capabilities.json，Hub 重启后按程序文件 stamp 懒加载复用；
// 程序文件变了（大小、修改时间、shim package 或 invocation 身份）马上重新认，判断不出变化的升级最晚 6 小时在后台重新认。
// 同步入口只读缓存；冷缓存原样启动，由 prepare 在后台读好，避免探测 CLI 阻塞界面。

// Hub 会传的参数各带几个值：0 = 开关；1 = 一个值；'many' = 后面跟到下一个 -- 参数为止（--mcp-config 可以给多个文件）。
const ARITY = Object.freeze({
  '--disable-update': 0, '--skip-safe-check': 0, '--strict-mcp-config': 0, '--fork-session': 0,
  '--no-chrome': 0, '--disable-slash-commands': 0, '--continue': 0,
  '--setting-sources': 1, '--settings': 1, '--model': 1, '--effort': 1, '--permission-mode': 1, '--append-system-prompt-file': 1,
  '--disabled-mcp-servers': 1, '--add-dir': 1, '--session-id': 1, '--system-prompt-file': 1, '--tools': 1,
  '--mcp-config': 'many',
});
// 帮助里出现其中任何一个写法就算认这个参数。
const ALIASES = Object.freeze({ '--append-system-prompt-file': ['--append-system-prompt'], '--system-prompt-file': ['--system-prompt'], '--resume': ['-r'] });
// --resume 可以不带值（打开选择列表），也可以带会话 id：值不以 -- 开头才算它的。
const OPTIONAL_VALUE = new Set(['--resume']);

const HELP_TTL_MS = 6 * 3600 * 1000;
const CLI_TIMEOUT_MS = 4000;
const CACHE_SCHEMA_VERSION = 1;
const CACHE_FILE_NAME = 'codeagent-capabilities.json';
const MAX_CACHE_FILE_BYTES = 256 * 1024;
const MAX_CACHE_WRITE_BYTES = 96 * 1024;
const MAX_CACHE_ENTRIES = 16;
const MAX_HELP_TEXT_BYTES = 48 * 1024;
const MAX_VERSION_LEN = 128;
const MAX_FIELD_LEN = 2048;
const VALID_VERSION = /^\d+\.\d+(?:\.\d+)*(?:[A-Za-z0-9.+-]*)$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const helpCache = new Map();
const pendingProbes = new Map();
let probeSeq = 0;
let loadedDiskFile = null;

function cacheFilePath({ dataDir, env } = {}) {
  let dir = typeof dataDir === 'string' ? dataDir.trim() : '';
  if (!dir && env && typeof env.CLAUDE_HUB_DATA_DIR === 'string') dir = env.CLAUDE_HUB_DATA_DIR.trim();
  if (!dir && typeof process.env.CLAUDE_HUB_DATA_DIR === 'string') dir = process.env.CLAUDE_HUB_DATA_DIR.trim();
  // 单测进程（NODE_TEST_CONTEXT）未显式指定数据目录时不读写本机真实数据目录。
  if (!dir && !process.env.NODE_TEST_CONTEXT) {
    try { dir = require('./data-dir').getHubDataDir(); } catch { dir = ''; }
  }
  return dir ? require('node:path').join(dir, 'cache', CACHE_FILE_NAME) : '';
}
function isValidVersion(value) {
  return typeof value === 'string' && value.length <= MAX_VERSION_LEN && (value === '' || VALID_VERSION.test(value));
}
function isValidKey(key) {
  return typeof key === 'string' && key.length > 0 && key.length <= MAX_FIELD_LEN && !UNSAFE_KEYS.has(key);
}
function normalizeDiskEntry(command, raw) {
  if (!isValidKey(command) || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!isValidVersion(raw.version)) return null;
  if (typeof raw.file !== 'string' || !raw.file || raw.file.length > MAX_FIELD_LEN) return null;
  if (typeof raw.stamp !== 'string' || !raw.stamp || raw.stamp.length > MAX_FIELD_LEN) return null;
  if (typeof raw.text !== 'string' || !raw.text || Buffer.byteLength(raw.text, 'utf8') > MAX_HELP_TEXT_BYTES) return null;
  if (usableHelp(raw.text) !== raw.text) return null;
  if (typeof raw.at !== 'number' || !Number.isFinite(raw.at) || raw.at < 0) return null;
  return { text: raw.text, at: raw.at, version: raw.version, file: raw.file, stamp: raw.stamp };
}
function readDiskEntries(file) {
  const out = new Map();
  if (!file) return out;
  try {
    const fs = require('node:fs');
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_CACHE_FILE_BYTES) return out;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
    if (parsed.version !== CACHE_SCHEMA_VERSION) return out;
    if (!parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) return out;
    for (const [command, entry] of Object.entries(parsed.entries)) {
      const clean = normalizeDiskEntry(command, entry);
      if (clean) out.set(command, clean);
      if (out.size >= MAX_CACHE_ENTRIES) break;
    }
  } catch { /* 文件不存在、损坏或不可读：忽略落盘缓存，不影响启动 */ }
  return out;
}
function ensureDiskLoaded(options) {
  const file = cacheFilePath(options);
  if (!file || loadedDiskFile === file) return;
  if (loadedDiskFile && loadedDiskFile !== file) {
    for (const [cmd, cached] of helpCache) {
      if (cached.fromDisk) helpCache.delete(cmd);
    }
  }
  loadedDiskFile = file;
  for (const [command, entry] of readDiskEntries(file)) {
    if (!helpCache.has(command)) {
      helpCache.set(command, { ...entry, seq: 0, fromDisk: true, diskVerified: false });
    }
  }
}
function persistDiskCache(command, entry, options) {
  const file = cacheFilePath(options);
  if (!file) return false;
  const clean = normalizeDiskEntry(command, entry);
  if (!clean) return false;
  const merged = readDiskEntries(file);
  for (const [cmd, cached] of helpCache) {
    if (cached.fromDisk) continue;
    const item = normalizeDiskEntry(cmd, cached);
    if (!item) continue;
    const existing = merged.get(cmd);
    if (!existing || item.at >= existing.at) merged.set(cmd, item);
  }
  merged.set(command, clean);

  // 最新写入的条目优先保留，其余按时间从新到旧截断，控制文件在几十 KB 内。
  const ordered = [[command, clean], ...[...merged.entries()]
    .filter(([cmd]) => cmd !== command)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_CACHE_ENTRIES - 1)];

  let payload = '';
  while (ordered.length > 0) {
    const entries = Object.create(null);
    for (const [cmd, item] of ordered) entries[cmd] = item;
    const text = JSON.stringify({ version: CACHE_SCHEMA_VERSION, entries });
    if (Buffer.byteLength(text, 'utf8') <= MAX_CACHE_WRITE_BYTES) { payload = text; break; }
    if (ordered.length === 1) return false;
    ordered.pop();
  }
  if (!payload) return false;

  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, file);
    loadedDiskFile = file;
    return true;
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 清理临时文件失败不影响主流程 */ }
    return false;
  }
}

function fileStamp(file) {
  try { const s = require('fs').statSync(file); return { stamp: `${s.size}:${s.mtimeMs}`, mtimeMs: s.mtimeMs }; }
  catch { return { stamp: '', mtimeMs: 0 }; }
}
// npm can replace its package without changing the .cmd launcher at all.
function shimPackageStamp(file) {
  if (!/\.cmd$/i.test(file)) return '';
  try {
    const fs = require('node:fs'), path = require('node:path');
    if (fs.statSync(file).size > 128 * 1024) return '';
    const source = fs.readFileSync(file, 'utf8');
    const targets = [...source.matchAll(/(?:%dp0%|%~dp0)[\\/]*(node_modules[\\/](?:@[^\\/"\s]+[\\/])?[^\\/"\s]+)/gi)];
    return [...new Set(targets.map(match => path.resolve(path.dirname(file), match[1].replace(/[\\/]/g, path.sep), 'package.json')))]
      .map(packageFile => {
        let version = '';
        try { version = JSON.parse(fs.readFileSync(packageFile, 'utf8')).version || ''; } catch { /* Missing packages invalidate too. */ }
        return `|${packageFile}:${fileStamp(packageFile).stamp}:${version}`;
      }).join('');
  } catch { return ''; }
}
// 程序文件身份。文件还在就不重新搜索 PATH，建会话时只多一次 stat。
function locate(command, knownFile = '', invocation) {
  const invocationStamp = invocation ? `|${[invocation.file, ...(invocation.identityFiles || [])].map(file => `${file}:${fileStamp(file).stamp}`).join('|')}|${(invocation.args || []).join('\0')}` : '';
  const known = knownFile ? fileStamp(knownFile) : null;
  if (known && known.stamp) return { file: knownFile, ...known, stamp: known.stamp + shimPackageStamp(knownFile) + invocationStamp };
  let file = '';
  try { file = require('./codeagent-config').commandFile(command); } catch { /* 按找不到算 */ }
  const identity = file ? fileStamp(file) : { stamp: '', mtimeMs: 0 };
  return { file, ...identity, stamp: identity.stamp + shimPackageStamp(file) + invocationStamp };
}
function isFresh(hit, command, nowMs, invocation) {
  return !!hit && nowMs - hit.at < HELP_TTL_MS && locate(command, hit.file, invocation).stamp === hit.stamp;
}
function matchesDiskEntry(hit, command, invocation) {
  if (!hit || !hit.file || !hit.stamp) return false;
  const loc = locate(command, hit.diskVerified ? hit.file : '', invocation);
  if (!loc.file || loc.file !== hit.file || !loc.stamp || loc.stamp !== hit.stamp) return false;
  hit.diskVerified = true;
  return true;
}
function isDiskFresh(hit, nowMs) {
  const age = nowMs - hit.at;
  return age >= 0 && age < HELP_TTL_MS;
}
// 后起的探测优先：程序被替换时，先起的旧结果晚到也不覆盖新结果。
function store(command, ticket, version, text, nowMs, diskOptions) {
  const hit = helpCache.get(command);
  if (hit && hit.seq > ticket.seq) return;
  // 落盘缓存同 stamp 后台刷新若彻底失败（超时/报错，version 与 help 均为空），保留原有效能力，避免开机抢 CPU 退化。
  const keepDisk = hit && hit.fromDisk && hit.stamp === ticket.stamp && !text && !version && hit.text;
  const entry = {
    text: keepDisk ? hit.text : text,
    at: nowMs,
    version: keepDisk ? hit.version : version,
    file: ticket.file,
    stamp: ticket.stamp,
    seq: ticket.seq,
  };
  helpCache.set(command, entry);
  if (!keepDisk) persistDiskCache(command, entry, diskOptions);
}
const parseVersion = text => (/\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/.exec(text) || [''])[0];
const usableHelp = text => (/(?:^|\s)--[a-z]/m.test(text) ? text : '');

// 返回缓存的帮助文本；没有当前程序的缓存时返回空串，保持启动参数不变。
function readHelp(command, { exec, platform, kill, invocation, now = Date.now, dataDir, env } = {}) {
  ensureDiskLoaded({ dataDir, env });
  const hit = helpCache.get(command);
  if (!hit) return '';
  if (hit.fromDisk) {
    if (!matchesDiskEntry(hit, command, invocation)) return '';
    if (isDiskFresh(hit, now())) return hit.text;
    // 落盘缓存不受 6 小时 TTL 阻断：先用旧结果，同时后台静默刷新。
    void startProbe(command, hit, { exec, platform, kill, invocation, now, dataDir, env });
    return hit.text;
  }
  if (isFresh(hit, command, now(), invocation)) return hit.text;
  // 同一程序的过期结果先用，后台更新；发消息时不再同步等待 CLI。
  if (locate(command, hit.file, invocation).stamp === hit.stamp) {
    void prepare(command, { exec, platform, kill, invocation, now, dataDir, env });
    return hit.text;
  }
  return '';
}

// 后台探测 CLI（隐藏窗口、4 秒、失败算空）。计时自己管，并结束整棵进程树：
// 子进程的子进程占着输出管道时，execFile 的回调可能迟迟不来，不能让建会话跟着等。
function runCliAsync(command, flag, { exec = require('child_process').execFile, platform = process.platform, kill = killTree, invocation } = {}) {
  return new Promise(resolve => {
    let child = null, timer = null, settled = false;
    const finish = text => { if (settled) return; settled = true; clearTimeout(timer); resolve(text); };
    try {
      const opts = { encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 };
      const callback = (error, stdout) => finish(error ? '' : String(stdout || ''));
      child = invocation ? exec(invocation.file, [...(invocation.args || []), flag], { ...opts, env: invocation.env }, callback)
        : platform === 'win32'
        ? exec(require('./windows-powershell').windowsPowerShellPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', require('./codeagent-config').commandHead(command) + ' ' + flag], opts, callback)
        : exec(command, [flag], opts, callback);
      child?.on?.('error', () => finish(''));
      timer = setTimeout(() => { finish(''); kill(child, platform); }, CLI_TIMEOUT_MS);
      timer.unref?.();
    } catch { finish(''); }
  });
}
function killTree(child, platform = process.platform) {
  const pid = child && child.pid;
  try {
    if (pid && platform === 'win32') require('child_process').execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    else child?.kill?.();
  } catch { /* 已退出 */ }
}

// 启动时的版本提醒可能刚读过版本：能用就不再起进程，读不出来时由后台探测补齐。
async function sharedVersion(command, ticket, prior) {
  if (prior && prior.stamp !== ticket.stamp) return '';
  const shared = require('./codeagent-version-probe').peekCodeAgentVersion(command, { notBefore: ticket.mtimeMs });
  if (!shared) return '';
  let timer = null;
  const limit = new Promise(resolve => { timer = setTimeout(() => resolve(''), CLI_TIMEOUT_MS); timer.unref?.(); });
  try { return await Promise.race([shared, limit]); }
  catch { return ''; }
  finally { clearTimeout(timer); }
}

function startProbe(command, prior, { exec, platform, kill, invocation, now = Date.now, dataDir, env } = {}) {
  const location = locate(command, '', invocation);
  const running = pendingProbes.get(command);
  if (running && running.stamp === location.stamp) return running.promise;
  const ticket = { seq: ++probeSeq, ...location };
  const promise = (async () => {
    const options = { exec, platform, kill, invocation };
    const shared = await sharedVersion(command, ticket, prior);
    // 两个只读探测并行，未知版本不能把首次启动等待从 4 秒叠成 8 秒。
    const [version, help] = await Promise.all([
      shared || runCliAsync(command, '--version', options).then(parseVersion),
      runCliAsync(command, '--help', options),
    ]);
    const text = usableHelp(help);
    store(command, ticket, version, text, now(), { dataDir, env });
  })().catch(() => {}).finally(() => { if (pendingProbes.get(command)?.promise === promise) pendingProbes.delete(command); });
  pendingProbes.set(command, { stamp: ticket.stamp, promise });
  return promise;
}

// 后台读好兼容信息，永不 reject。同一命令同一程序文件的并发调用共用一次探测；缓存有效时立即返回。
function prepare(command, { exec, platform, kill, invocation, now = Date.now, dataDir, env } = {}) {
  ensureDiskLoaded({ dataDir, env });
  const prior = helpCache.get(command);
  const currentNow = now();
  if (prior && prior.fromDisk) {
    if (matchesDiskEntry(prior, command, invocation)) {
      if (isDiskFresh(prior, currentNow)) return Promise.resolve();
      // 落盘缓存超过 6 小时但程序文件 stamp 未变：立即放行建会话，同时后台刷新。
      void startProbe(command, prior, { exec, platform, kill, invocation, now, dataDir, env });
      return Promise.resolve();
    }
  }
  if (prior && !prior.fromDisk && isFresh(prior, command, currentNow, invocation)) return Promise.resolve();
  return startProbe(command, prior, { exec, platform, kill, invocation, now, dataDir, env });
}
function prepareForKind(kind, options) {
  return require('./cli-capabilities').prepareForKind(kind, options);
}

function cachedVersion(command, { invocation, dataDir, env } = {}) {
  ensureDiskLoaded({ dataDir, env });
  const hit = helpCache.get(command);
  if (!hit) return '';
  if (hit.fromDisk && !matchesDiskEntry(hit, command, invocation)) return '';
  return hit.version || '';
}

function flagListed(help, flag) {
  return new RegExp('(?:^|[\\s,])' + flag.replace(/[-]/g, '\\-') + '(?:[\\s=,<\\[]|$)', 'm').test(help);
}

// 返回 { args, dropped }。help 为空时原样返回。
function filterArgs(args, help) {
  if (!help) return { args: args.slice(), dropped: [] };
  const out = [], dropped = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    const known = Object.prototype.hasOwnProperty.call(ARITY, a) || OPTIONAL_VALUE.has(a);
    if (!known || [a, ...(ALIASES[a] || [])].some(f => flagListed(help, f))) { out.push(args[i]); continue; }
    dropped.push(a);
    if (OPTIONAL_VALUE.has(a)) { if (i + 1 < args.length && !String(args[i + 1]).startsWith('-')) i++; continue; }
    const n = ARITY[a];
    if (n === 'many') { while (i + 1 < args.length && !String(args[i + 1]).startsWith('--')) i++; }
    else i += n;
  }
  return { args: out, dropped };
}

module.exports = { ARITY, ALIASES, readHelp, prepare, prepareForKind, cachedVersion, flagListed, filterArgs, _helpCache: helpCache };
