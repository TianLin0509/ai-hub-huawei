'use strict';
// CodeHub CLI 一键静默安装与本机定位模块（2026-12-08）：
//   1. 从公司内部软件源直接拉取 Windows x64 原生单文件包（@codehub/codehub-cli-windows-amd64），
//      核对 npm 元数据 sha512 校验值，在内存中解开 gzip tar 只提取 codehub-cli.exe；
//   2. 不依赖本机 Node / npm / 管理员权限，不改 .npmrc，不运行包内安装脚本；
//   3. 全部子进程（版本核验、可选写入用户 PATH）严格带 windowsHide: true，无弹窗无抢焦点；
//   4. 内部软件源地址优先读用户 .npmrc 的 @codehub:registry，其次复用已登记的公司内部软件源配置，不在本文件硬编码域名。
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createHash, randomUUID } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');

const PACKAGE_NAME = '@codehub/codehub-cli-windows-amd64';
const PACKAGE_PATH = '@codehub%2fcodehub-cli-windows-amd64';
const EXE_NAME = 'codehub-cli.exe';
const MAX_META = 8 * 1024 * 1024;
const MAX_TARBALL = 64 * 1024 * 1024;
const MAX_UNPACKED = 128 * 1024 * 1024;
const MAX_USER_PATH = 2047;
const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const POWERSHELL_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const ADD_USER_PATH_SCRIPT = `$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$target=[Console]::In.ReadToEnd().Trim()
if (-not $target) { [Console]::Out.Write('bad-input'); exit 0 }
$key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true)
if ($null -eq $key) { [Console]::Out.Write('unreadable'); exit 0 }
try {
  $kind=[Microsoft.Win32.RegistryValueKind]::ExpandString
  $raw=''
  if ($key.GetValueNames() -contains 'Path') {
    $kind=$key.GetValueKind('Path')
    if ($kind -ne [Microsoft.Win32.RegistryValueKind]::String -and $kind -ne [Microsoft.Win32.RegistryValueKind]::ExpandString) {
      [Console]::Out.Write('unreadable'); exit 0
    }
    $val=$key.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($null -ne $val) { $raw=[string]$val }
  }
  $norm={ param($s) $s.Trim().TrimEnd('\\','/').ToLowerInvariant() }
  $targetNorm=& $norm $target
  $items=@($raw.Split(';') | Where-Object { $_.Trim().Length -gt 0 })
  foreach ($it in $items) {
    if ((& $norm $it) -eq $targetNorm) { [Console]::Out.Write('present'); exit 0 }
  }
  $next=(@($items)+@($target)) -join ';'
  if ($next.Length -gt ${MAX_USER_PATH}) { [Console]::Out.Write('too-long'); exit 0 }
  $key.SetValue('Path',$next,$kind)
  [Console]::Out.Write('added')
} finally {
  $key.Dispose()
}
`;

const fail = (code, message) => Object.assign(new Error(message), { code });

function isValidSemver(value) {
  const s = String(value || '').trim();
  return s.length > 0 && s.length <= 64 && STRICT_SEMVER_RE.test(s) && !s.includes('..');
}

function isSafeLocalPath(filePath, platform = process.platform) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  if (platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(filePath) && !filePath.slice(2).includes(':');
  }
  return path.isAbsolute(filePath);
}

function extractRootDomain(urlString) {
  try {
    const host = new URL(String(urlString || '').trim()).hostname.toLowerCase().replace(/\.$/, '');
    const labels = host.split('.').filter(Boolean);
    if (labels.length < 2) return '';
    const domain = labels.slice(-2).join('.');
    return /^[a-z0-9-]{2,63}\.[a-z]{2,10}$/.test(domain) ? domain : '';
  } catch {
    return '';
  }
}

function defaultFetch() {
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.fetch === 'function') {
      return (...args) => electron.net.fetch(...args);
    }
  } catch { /* 纯 Node 环境 */ }
  return globalThis.fetch;
}

function normalizeRegistry(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.protocol !== 'https:') return '';
    url.search = '';
    url.hash = '';
    return url.href.endsWith('/') ? url.href : url.href + '/';
  } catch {
    return '';
  }
}

function fallbackCompanyRegistry() {
  try {
    const wl = require('./company-assistant/welink-install');
    if (wl && typeof wl.resolveRegistry === 'function') return wl.resolveRegistry();
  } catch { /* 公开树裁剪或未提供时忽略 */ }
  return '';
}

// 复用仓库已批准的内部软件源与内源站点域名后缀（动态推导，不在公开模块硬编码域名）。
function approvedRegistryDomains(fallbackRegistryFn = fallbackCompanyRegistry) {
  const domains = new Set();
  try {
    const fb = typeof fallbackRegistryFn === 'function' ? fallbackRegistryFn() : '';
    const d = extractRootDomain(fb);
    if (d) domains.add(d);
  } catch { /* 忽略 */ }
  try {
    const openxCfg = require('./app-update/openx-config');
    const d = extractRootDomain(openxCfg && openxCfg.fileSite);
    if (d) domains.add(d);
  } catch { /* 公开树裁剪时忽略 */ }
  return [...domains];
}

function isApprovedRegistryUrl(value, allowedDomains = []) {
  const norm = normalizeRegistry(value);
  if (!norm || !Array.isArray(allowedDomains) || !allowedDomains.length) return false;
  let host = '';
  try {
    host = new URL(norm).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return false;
  }
  return allowedDomains.some(raw => {
    const domain = String(raw || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
    return !!domain && (host === domain || host.endsWith('.' + domain));
  });
}

function readNpmrcCodehubRegistry(file = path.join(os.homedir(), '.npmrc'), { allowedDomains = null } = {}) {
  try {
    const text = fsSync.readFileSync(file, 'utf8');
    const hit = text
      .split(/\r?\n/)
      .map(line => line.match(/^\s*@codehub:registry\s*=\s*(\S+)\s*$/i))
      .find(Boolean);
    if (!hit) return '';
    const domains = Array.isArray(allowedDomains) ? allowedDomains : approvedRegistryDomains();
    return isApprovedRegistryUrl(hit[1], domains) ? normalizeRegistry(hit[1]) : '';
  } catch {
    return '';
  }
}

function resolveRegistry({ registry = '', readNpmrc = readNpmrcCodehubRegistry, fallbackRegistry = fallbackCompanyRegistry, allowedDomains = null } = {}) {
  const domains = Array.isArray(allowedDomains) ? allowedDomains : approvedRegistryDomains(fallbackRegistry);
  const explicit = normalizeRegistry(registry);
  if (explicit) {
    if (!Array.isArray(allowedDomains) || isApprovedRegistryUrl(explicit, domains)) return explicit;
  }
  const fromNpmrc = normalizeRegistry(readNpmrc());
  if (fromNpmrc && isApprovedRegistryUrl(fromNpmrc, domains)) return fromNpmrc;
  return normalizeRegistry(fallbackRegistry());
}

function parseMetadata(text, registry) {
  let meta;
  try {
    meta = JSON.parse(String(text || '').replace(/^\uFEFF/, ''));
  } catch {
    throw fail('CODEHUB_INSTALL_META', '内部软件源返回的包信息无效，可能被网络确认页挡住了');
  }
  const version = meta?.['dist-tags']?.latest;
  if (!isValidSemver(version)) {
    throw fail('CODEHUB_INSTALL_META', '内部软件源没有给出可用的版本号');
  }
  const dist = meta.versions?.[version]?.dist || {};
  const hash = String(dist.integrity || '').match(/^sha512-([A-Za-z0-9+/]{86}==)$/)?.[1];
  if (!hash) {
    throw fail('CODEHUB_INSTALL_META', '内部软件源缺少安装包校验值，已停止安装');
  }
  let tarball;
  try {
    tarball = new URL(dist.tarball);
  } catch {
    throw fail('CODEHUB_INSTALL_META', '内部软件源没有给出安装包地址');
  }
  const regHost = new URL(registry).hostname;
  if (tarball.protocol !== 'https:' || tarball.hostname !== regHost) {
    throw fail('CODEHUB_INSTALL_META', '安装包地址不在内部软件源上，已停止安装');
  }
  return { version, tarball: tarball.href, sha512: hash };
}

// 内存解包 npm tgz：只认普通文件，跳过 PAX 扩展头并拒绝目录逃逸，仅提取 codehub-cli.exe 与 package.json。
function readPackage(tgz) {
  let tar;
  try {
    tar = zlib.gunzipSync(tgz, { maxOutputLength: MAX_UNPACKED });
  } catch {
    throw fail('CODEHUB_INSTALL_PACKAGE', '安装包无法解开，已停止安装');
  }
  let exe = null;
  let packageJson = null;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const text = (start, length) => {
      const raw = header.subarray(start, start + length);
      const end = raw.indexOf(0);
      return raw.subarray(0, end < 0 ? length : end).toString('utf8');
    };
    const size = parseInt(text(124, 12).trim(), 8);
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length) {
      throw fail('CODEHUB_INSTALL_PACKAGE', '安装包内容不完整，已停止安装');
    }
    const type = String.fromCharCode(header[156] || 48);
    const prefix = text(345, 155);
    const base = text(0, 100);
    const name = prefix ? `${prefix}/${base}` : base;
    if (type === '0' || type === '\0') {
      if (/^[^/\\]+\/codehub-cli\.exe$/i.test(name)) exe = tar.subarray(offset + 512, offset + 512 + size);
      if (/^[^/\\]+\/package\.json$/i.test(name)) packageJson = tar.subarray(offset + 512, offset + 512 + size);
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  let info = null;
  try { info = JSON.parse(String(packageJson || '').replace(/^\uFEFF/, '')); } catch { /* 下面校验 */ }
  if (info?.name !== PACKAGE_NAME) {
    throw fail('CODEHUB_INSTALL_PACKAGE', '安装包不是预期的 codehub-cli Windows 包，已停止安装');
  }
  if (!exe || exe.length < 2 || exe[0] !== 0x4d || exe[1] !== 0x5a) {
    throw fail('CODEHUB_INSTALL_PACKAGE', '安装包里没有有效的 Windows 可执行程序');
  }
  const pkgVersion = String(info.version || '').trim();
  if (!isValidSemver(pkgVersion)) {
    throw fail('CODEHUB_INSTALL_PACKAGE', '安装包版本号格式无效，已停止安装');
  }
  return { exe: Buffer.from(exe), version: pkgVersion };
}

function runFile(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 256 * 1024,
      ...options,
    }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve(String(stdout || ''));
    });
  });
}

function runPowerShellWithStdin(file, args, { input = '', timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child = null;
    const finish = (err, out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { child?.kill(); } catch { /* 已退出 */ }
        reject(Object.assign(err, { stdout, stderr }));
      } else {
        resolve(out);
      }
    };
    const timer = setTimeout(() => finish(new Error('POWERSHELL_TIMEOUT')), Math.max(1000, timeoutMs));
    timer.unref?.();
    try {
      child = spawn(file, args, { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
      child.on('error', err => finish(err));
      child.stdin?.on('error', err => finish(err));
      child.stdout?.on('data', chunk => {
        stdout += Buffer.from(chunk).toString('utf8');
        if (stdout.length > 65536) finish(new Error('POWERSHELL_OUTPUT_TOO_LARGE'));
      });
      child.stderr?.on('data', chunk => {
        if (stderr.length < 4096) stderr += Buffer.from(chunk).toString('utf8');
      });
      child.on('close', code => {
        if (code !== 0) finish(new Error(`POWERSHELL_EXIT_${code}`));
        else finish(null, stdout);
      });
      child.stdin?.end(String(input || ''), 'utf8');
    } catch (err) {
      finish(err);
    }
  });
}

// 查找 Hub 托管安装目录或用户已安装的 codehub-cli（只读文件系统检查，不起进程）。
function defaultInstallDir(env = process.env) {
  if (env.AI_HUB_CODEHUB_CLI_DIR) return path.resolve(env.AI_HUB_CODEHUB_CLI_DIR);
  const dataDir = (env.CLAUDE_HUB_DATA_DIR && String(env.CLAUDE_HUB_DATA_DIR).trim())
    || (() => { try { return require('./data-dir').getHubDataDir(); } catch { return path.join(os.homedir(), '.claude-session-hub'); } })();
  return path.join(dataDir, 'tools', 'codehub-cli');
}

function compareSemverDesc(a, b) {
  const pa = String(a || '').split(/[.-]/).map(x => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = String(b || '').split(/[.-]/).map(x => (/^\d+$/.test(x) ? Number(x) : x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va === vb) continue;
    if (typeof va === 'number' && typeof vb === 'number') return vb - va;
    return String(vb).localeCompare(String(va));
  }
  return 0;
}

function findInstalledCodehubCli({ env = process.env, installDir = '', fsModule = fsSync, platform = process.platform } = {}) {
  const isFile = p => { try { return !!p && fsModule.statSync(p).isFile(); } catch { return false; } };

  // 1. 优先查用户 PATH 中的 codehub-cli.exe（跳过 . 等相对路径和 UNC 路径，防当前目录劫持或网络卡死）
  const pathRaw = String(env.Path ?? env.PATH ?? '');
  for (const dir of pathRaw.split(path.delimiter).map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
    if (!path.isAbsolute(dir) || !isSafeLocalPath(dir, platform)) continue;
    const exe = path.join(dir, EXE_NAME);
    if (isFile(exe)) return { command: exe, argsPrefix: [], source: 'path', kind: 'exe' };
  }

  // 2. npm 全局平台原生 exe（免二次启 node wrapper）
  const npmRoots = [
    env.APPDATA ? path.join(env.APPDATA, 'npm', 'node_modules') : '',
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'npm', 'node_modules') : '',
  ].filter(r => r && isSafeLocalPath(r, platform));
  for (const root of npmRoots) {
    const nativeExe = path.join(root, '@codehub', 'codehub-cli-windows-amd64', EXE_NAME);
    if (isFile(nativeExe)) return { command: nativeExe, argsPrefix: [], source: 'npm-native', kind: 'exe' };
    const nestedExe = path.join(root, '@codehub', 'codehub-cli', 'node_modules', '@codehub', 'codehub-cli-windows-amd64', EXE_NAME);
    if (isFile(nestedExe)) return { command: nestedExe, argsPrefix: [], source: 'npm-native', kind: 'exe' };
    const wrapperBase = path.join(root, '@codehub', 'codehub-cli');
    try {
      const pkg = JSON.parse(fsModule.readFileSync(path.join(wrapperBase, 'package.json'), 'utf8'));
      const bin = typeof pkg.bin === 'string' ? pkg.bin : Object.values(pkg.bin || {})[0];
      if (bin) {
        const entry = path.join(wrapperBase, bin);
        if (isFile(entry)) return { command: process.execPath, argsPrefix: [entry], source: 'npm-wrapper', kind: 'node', envPatch: { ELECTRON_RUN_AS_NODE: '1' } };
      }
    } catch { /* 未装或不可读 */ }
  }

  // 3. Hub 托管安装目录（按版本号倒序选最新可用版）
  const managedRoot = installDir || defaultInstallDir(env);
  try {
    if (managedRoot && fsModule.existsSync(managedRoot)) {
      const direct = path.join(managedRoot, EXE_NAME);
      if (isFile(direct)) return { command: direct, argsPrefix: [], source: 'hub-managed', kind: 'exe' };
      const dirs = fsModule.readdirSync(managedRoot, { withFileTypes: true })
        .filter(d => d.isDirectory() && /^\d+\.\d+\.\d+/.test(d.name))
        .map(d => d.name)
        .sort(compareSemverDesc);
      for (const ver of dirs) {
        const exe = path.join(managedRoot, ver, EXE_NAME);
        if (isFile(exe)) return { command: exe, argsPrefix: [], source: 'hub-managed', version: ver, kind: 'exe' };
      }
    }
  } catch { /* 目录不可读 */ }

  return null;
}

// 经无头 PowerShell + .NET Registry API 以纯 UTF-8 读写 HKCU\Environment\Path：
// 既避免中文 Windows 上 reg.exe 输出 GBK 导致含中文目录的 PATH 乱码，又保留 REG_EXPAND_SZ 中未展开的 %VAR%。
async function addUserPath(dir, { run = runPowerShellWithStdin, env = process.env, platform = process.platform } = {}) {
  const cleanDir = String(dir || '').trim();
  if (!cleanDir || !path.isAbsolute(cleanDir) || !isSafeLocalPath(cleanDir, platform)) {
    return { added: false, reason: 'invalid-dir' };
  }
  const same = item => item.trim().replace(/[\\/]+$/, '').toLowerCase() === cleanDir.replace(/[\\/]+$/, '').toLowerCase();
  const addProcess = () => {
    const current = env.Path ?? env.PATH ?? '';
    if (!current.split(';').some(same)) {
      const next = current ? `${current};${cleanDir}` : cleanDir;
      if ('Path' in env || !('PATH' in env)) env.Path = next;
      else env.PATH = next;
    }
  };
  let status = '';
  try {
    status = String(await run(
      POWERSHELL_EXE,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ADD_USER_PATH_SCRIPT],
      { input: cleanDir, timeoutMs: 15000 },
    ) || '').trim();
  } catch {
    return { added: false, reason: 'unreadable' };
  }
  if (status === 'added') {
    addProcess();
    return { added: true };
  }
  if (status === 'present') {
    addProcess();
    return { added: false, reason: 'present' };
  }
  if (status === 'too-long') return { added: false, reason: 'too-long' };
  return { added: false, reason: status || 'unreadable' };
}

function createCodehubCliInstaller({
  dir = defaultInstallDir(),
  fetchImpl = null,
  registry = '',
  readNpmrc = readNpmrcCodehubRegistry,
  fallbackRegistry = fallbackCompanyRegistry,
  onState = () => {},
  verify = null,
  updatePath = null,
  now = Date.now,
} = {}) {
  let state = { phase: 'idle' };
  let pending = null;
  const snapshot = () => ({ ...state });
  const set = patch => {
    state = { ...state, ...patch, at: now() };
    try { onState(snapshot()); } catch { /* 界面关闭不打断安装 */ }
  };

  async function getBytes(fetchFn, url, limit, timeoutMs) {
    let response;
    try {
      response = await fetchFn(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/json, application/octet-stream, */*' },
      });
    } catch {
      throw fail('CODEHUB_INSTALL_NETWORK', '连不上公司内部软件源，请确认已连公司内网或 VPN 后重试');
    }
    if (!response || !response.ok) {
      throw fail('CODEHUB_INSTALL_HTTP', `内部软件源暂时不可用（HTTP ${response ? response.status : '异常'}）`);
    }
    const cl = Number(response.headers?.get?.('content-length') || 0);
    if (cl > limit) throw fail('CODEHUB_INSTALL_SIZE', '安装包大小超出预期，已停止安装');
    let body;
    try { body = Buffer.from(await response.arrayBuffer()); }
    catch { throw fail('CODEHUB_INSTALL_NETWORK', '下载中断了，请重试'); }
    if (body.length > limit) throw fail('CODEHUB_INSTALL_SIZE', '安装包大小超出预期，已停止安装');
    return body;
  }

  async function perform({ addToPath = false } = {}) {
    const job = path.join(dir, 'install-' + randomUUID());
    set({ phase: 'checking', message: '正在查询 codehub-cli 最新版本…', error: null, version: '' });
    try {
      const base = resolveRegistry({ registry, readNpmrc, fallbackRegistry });
      if (!base) throw fail('CODEHUB_INSTALL_NO_SOURCE', '未找到内部软件源配置，请先确认内网 npm 配置');
      const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : defaultFetch();
      const metaRaw = await getBytes(fetchFn, new URL(PACKAGE_PATH, base).href, MAX_META, 25000);
      const meta = parseMetadata(metaRaw.toString('utf8'), base);
      set({ phase: 'downloading', message: `正在下载 codehub-cli ${meta.version}…`, version: meta.version });
      const tgz = await getBytes(fetchFn, meta.tarball, MAX_TARBALL, 180000);
      set({ phase: 'verifying', message: '正在校验安装包并验证程序…' });
      if (createHash('sha512').update(tgz).digest('base64') !== meta.sha512) {
        throw fail('CODEHUB_INSTALL_HASH', '安装包校验不通过，已停止安装，请重试');
      }
      const unpacked = readPackage(tgz);
      if (!isValidSemver(unpacked.version) || unpacked.version !== meta.version) {
        throw fail('CODEHUB_INSTALL_PACKAGE', '安装包版本与软件源元数据不一致，已停止安装');
      }
      await fs.mkdir(job, { recursive: true });
      const trial = path.join(job, EXE_NAME);
      await fs.writeFile(trial, unpacked.exe);
      try {
        await (verify || (file => runFile(file, ['--version'])))(trial);
      } catch {
        throw fail('CODEHUB_INSTALL_RUN', '程序已下载但试运行失败，可能被安全策略拦截');
      }
      const installVersion = meta.version;
      const resolvedRoot = path.resolve(dir);
      const finalDir = path.resolve(dir, installVersion);
      if (!finalDir.startsWith(resolvedRoot + path.sep)) {
        throw fail('CODEHUB_INSTALL_PACKAGE', '安装包版本号路径异常，已停止安装');
      }
      const finalExe = path.join(finalDir, EXE_NAME);
      await fs.mkdir(finalDir, { recursive: true });
      try {
        await fs.rename(trial, finalExe);
      } catch (error) {
        const existing = await fs.stat(finalExe).catch(() => null);
        if (!existing || existing.size !== unpacked.exe.length) throw error;
      }
      let pathResult = { added: false, reason: 'skipped' };
      if (addToPath) {
        try { pathResult = await (updatePath || addUserPath)(finalDir); } catch { pathResult = { added: false, reason: 'failed' }; }
      }
      set({
        phase: 'done',
        message: `codehub-cli ${installVersion} 已安装`,
        version: installVersion,
        path: finalExe,
        pathAdded: !!pathResult.added,
      });
    } catch (error) {
      set({
        phase: 'error',
        error: error.message || '安装失败',
        code: error.code || 'CODEHUB_INSTALL_FAILED',
        message: '安装未完成：' + (error.message || '未知错误'),
      });
    } finally {
      await fs.rm(job, { recursive: true, force: true }).catch(() => {});
    }
    return snapshot();
  }

  function install(opts = {}) {
    if (!pending) pending = perform(opts).finally(() => { pending = null; });
    return pending;
  }

  return { install, snapshot, dir: () => dir };
}

module.exports = {
  PACKAGE_NAME,
  PACKAGE_PATH,
  EXE_NAME,
  STRICT_SEMVER_RE,
  isValidSemver,
  isSafeLocalPath,
  approvedRegistryDomains,
  isApprovedRegistryUrl,
  readNpmrcCodehubRegistry,
  resolveRegistry,
  parseMetadata,
  readPackage,
  findInstalledCodehubCli,
  defaultInstallDir,
  createCodehubCliInstaller,
  addUserPath,
};
