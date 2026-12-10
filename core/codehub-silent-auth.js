'use strict';
// CodeHub 免无头浏览器静默鉴权与直连引擎（2026-12-08）：
// 背景：原先一键反馈提 Issue、查反馈进展等都要冷启动无头 Edge 借 Cookie/CSRF（10–30 秒，且易遇锁库或超时）。
// 实测表明，内源 CodeHub REST API (/api/v4/*) 除 Private-Token 外还原生支持 x-auth-token（IDaaS/W3 令牌，有效期约 3 天）。
//
// 多级免浏览器凭据链（全过程仅驻留内存，绝不写盘、绝不打日志、绝不碰 mtoken/refreshToken 以免踢掉原工具登录）：
//   L0 进程内存热缓存（已验证且未过期，0 ms）
//   L1 环境变量显式覆写（CODEHUB_X_AUTH_TOKEN > CODEHUB_TOKEN > CODEHUB_TOKEN_FILE）
//   L2 本机 CodeAgent 个人账号凭据（~/.cac/.credentials.json 的 idaasOAuth.xAuthToken / devUCOAuth.accessToken，
//      Windows DPAPI 隐藏窗口内存中解密；全员开箱零配置无感，首次约 0.6s，后续 0ms）
//   L3 本机已配置登录的 codehub-cli（~/.config/codehub-cli/config.yml 存在对应主机时调 auth token，隐藏窗口）
//   无可用静默凭据或明确 401 未登录（零 POST 发出）时，由上层无缝回落原有无头 Edge 路径。
//
// 另提供 OpenX JWT 极速换票（tryExchangeOpenxJwt）：仅当 CodeAgent 凭据中 SSO Cookie 仍在有效期内（30 分钟）时，
// 免浏览器向 /openxApi/index/admin/login 换出 24h OpenX JWT；已过期则 0 ms 跳过，无缝回落原有 Edge 路径。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { findInstalledCodehubCli } = require('./codehub-cli-install');

const POWERSHELL_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const DPAPI_SCRIPT = `$ErrorActionPreference='Stop'
try {
  Add-Type -AssemblyName System.Security
  [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
  $cipher=[Console]::In.ReadToEnd().Trim()
  $bytes=[Convert]::FromBase64String($cipher)
  $plain=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::Out.Write([Text.UTF8Encoding]::new($false,$true).GetString($plain))
  exit 0
} catch { exit 1 }
`;
const DPAPI_HEADER = Buffer.from('01000000d08c9ddf0115d1118c7a00c04fc297eb', 'hex');
const MAX_CRED_FILE_BYTES = 256 * 1024;
const MAX_TOKEN_FILE_BYTES = 8 * 1024;
const MAX_TOKEN_BYTES = 16 * 1024;
const MIN_VALIDITY_MS = 60 * 1000;
const CACHE_TTL_MS = 60 * 60 * 1000;
const VERIFY_TTL_MS = 5 * 60 * 1000;
const MAX_REJECTED = 16;
const DEFAULT_VERIFY_TIMEOUT_MS = 6000;
const DEFAULT_API_TIMEOUT_MS = 12000;
const DEFAULT_CLI_TIMEOUT_MS = 6000;
const MAX_API_RESPONSE_BYTES = 4 * 1024 * 1024;
const COOKIE_KEY_ORDER = [
  'hwssot', 'hwssot3', 'hwsso_login', 'login_sid', 'login_uid',
  'login_logFlag', 'hwsso_uniportal', 'suid', 'hwssot1', 'sso_cookie', 'cookie',
];

// Electron 主进程中 net.fetch 在 redirect:'manual' 遇 3xx 会直接抛 "Redirect was cancelled" 且丢弃 Location。
// 这里复用 electron.net.request（与 net.fetch 同走系统代理与企业证书），监听 'redirect' 事件后立刻 abort 禁止跟随，
// 既能安全拿到同源 Location 换票，又保证 x-auth-token / Cookie 绝不发往跳转目标主机。
function createElectronManualFetch(electronNet) {
  return (url, { method = 'GET', headers = {}, body = undefined, redirect = 'manual', signal = null } = {}) => new Promise((resolve, reject) => {
    let request;
    try {
      request = electronNet.request({
        url,
        method,
        redirect: redirect === 'manual' ? 'manual' : 'error',
        credentials: 'omit',
        useSessionCookies: false,
      });
    } catch (error) {
      reject(error);
      return;
    }

    let settled = false;
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onAbort = () => {
      try { request.abort(); } catch { /* 已关闭 */ }
      const err = new Error('aborted');
      err.name = 'AbortError';
      finish(reject, err);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (headers && typeof headers === 'object') {
      try {
        for (const [key, val] of Object.entries(headers)) {
          if (val != null) request.setHeader(key, String(val));
        }
      } catch (error) {
        try { request.abort(); } catch { /* 已关闭 */ }
        finish(reject, error);
        return;
      }
    }

    request.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
      try { request.abort(); } catch { /* 已中止跟随 */ }
      const headerMap = new Map();
      if (responseHeaders && typeof responseHeaders === 'object') {
        for (const [k, v] of Object.entries(responseHeaders)) {
          headerMap.set(String(k).toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v ?? ''));
        }
      }
      if (redirectUrl) headerMap.set('location', String(redirectUrl));
      const status = Number(statusCode) || 302;
      finish(resolve, {
        ok: false,
        status,
        redirected: true,
        type: 'default',
        headers: { get: k => headerMap.get(String(k || '').toLowerCase()) ?? null },
        text: async () => '',
      });
    });

    request.on('response', response => {
      const headerMap = new Map();
      if (response && response.headers && typeof response.headers === 'object') {
        for (const [k, v] of Object.entries(response.headers)) {
          headerMap.set(String(k).toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v ?? ''));
        }
      }
      const chunks = [];
      let totalBytes = 0;
      let truncated = false;
      const status = Number(response && response.statusCode) || 0;
      const makeResp = text => ({
        ok: status >= 200 && status < 300,
        status,
        redirected: false,
        type: 'default',
        headers: { get: k => headerMap.get(String(k || '').toLowerCase()) ?? null },
        text: async () => text,
      });
      response.on('data', chunk => {
        if (settled || truncated) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (totalBytes + buf.length > MAX_API_RESPONSE_BYTES) {
          const remain = Math.max(0, MAX_API_RESPONSE_BYTES - totalBytes);
          if (remain > 0) chunks.push(buf.subarray(0, remain));
          totalBytes = MAX_API_RESPONSE_BYTES;
          truncated = true;
          try { request.abort(); } catch { /* 已截断 */ }
          finish(resolve, makeResp(Buffer.concat(chunks, totalBytes).toString('utf8')));
          return;
        }
        chunks.push(buf);
        totalBytes += buf.length;
      });
      response.on('end', () => {
        if (settled || truncated) return;
        const text = chunks.length ? Buffer.concat(chunks, totalBytes).toString('utf8') : '';
        finish(resolve, makeResp(text));
      });
      response.on('error', error => finish(reject, error));
    });

    request.on('error', error => finish(reject, error));

    try {
      if (body != null && method !== 'GET' && method !== 'HEAD') {
        request.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : String(body));
      }
      request.end();
    } catch (error) {
      try { request.abort(); } catch { /* 已关闭 */ }
      finish(reject, error);
    }
  });
}

function defaultFetch() {
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.request === 'function') {
      return createElectronManualFetch(electron.net);
    }
    if (electron && electron.net && typeof electron.net.fetch === 'function') {
      return (...args) => electron.net.fetch(...args);
    }
  } catch { /* 纯 Node 环境 */ }
  return globalThis.fetch;
}

function safeTokenValue(value) {
  const s = String(value || '').trim();
  return s.length > 0 && Buffer.byteLength(s, 'utf8') <= MAX_TOKEN_BYTES && !/[\x00-\x20\x7f]/.test(s) ? s : '';
}

function validDpapiCiphertext(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_CRED_FILE_BYTES) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length > DPAPI_HEADER.length
    && bytes.toString('base64') === value
    && bytes.subarray(0, DPAPI_HEADER.length).equals(DPAPI_HEADER);
}

// 仅接受本地盘符路径（Windows）或 POSIX 绝对路径，拒绝 UNC 网络共享路径以免同步读卡死主进程。
function isSafeLocalPath(filePath, platform = process.platform) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  if (platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(filePath) && !filePath.slice(2).includes(':');
  }
  return path.isAbsolute(filePath);
}

function createDpapiDecryptor({ spawnProcess = spawn, platform = process.platform } = {}) {
  return function decryptDpapi(ciphertext, { signal = null, timeoutMs = 8000 } = {}) {
    if (platform !== 'win32') return Promise.reject(new Error('DPAPI_UNSUPPORTED_PLATFORM'));
    const cipher = String(ciphertext || '').trim();
    if (!validDpapiCiphertext(cipher)) return Promise.reject(new Error('DPAPI_CIPHERTEXT_INVALID'));
    if (signal?.aborted) return Promise.reject(new Error('DPAPI_ABORTED'));
    return new Promise((resolve, reject) => {
      let child = null;
      let timer = null;
      let settled = false;
      let chunks = [];
      let totalBytes = 0;

      const clearChunks = () => {
        for (const buf of chunks) buf.fill(0);
        chunks = [];
        totalBytes = 0;
      };
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        clearChunks();
        if (err) {
          try { child?.kill(); } catch { /* 已退出 */ }
          reject(err);
        } else {
          resolve(value);
        }
      };
      const onAbort = () => finish(new Error('DPAPI_ABORTED'));
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish(new Error('DPAPI_TIMEOUT')), Math.max(1000, Math.min(30000, timeoutMs)));
      timer.unref?.();

      try {
        child = spawnProcess(
          POWERSHELL_EXE,
          ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', DPAPI_SCRIPT],
          { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] },
        );
        child.on('error', () => finish(new Error('DPAPI_FAILED')));
        child.stdin?.on('error', () => finish(new Error('DPAPI_FAILED')));
        child.stdout?.on('error', () => finish(new Error('DPAPI_FAILED')));
        child.stderr?.on('data', () => { /* 忽略 stderr 避免敏感回显 */ });
        child.stdout?.on('data', chunk => {
          if (settled) return;
          totalBytes += chunk.length;
          if (totalBytes > MAX_TOKEN_BYTES) {
            finish(new Error('DPAPI_OUTPUT_TOO_LARGE'));
            return;
          }
          chunks.push(Buffer.from(chunk));
        });
        child.on('close', code => {
          if (settled) return;
          if (code !== 0) {
            finish(new Error('DPAPI_FAILED'));
            return;
          }
          let joined = null;
          let text = '';
          try {
            joined = Buffer.concat(chunks);
            text = new TextDecoder('utf-8', { fatal: true }).decode(joined).trim();
          } catch {
            finish(new Error('DPAPI_DECODE_FAILED'));
            return;
          } finally {
            joined?.fill(0);
          }
          if (!text || Buffer.byteLength(text, 'utf8') > MAX_TOKEN_BYTES) {
            finish(new Error('DPAPI_EMPTY_OUTPUT'));
            return;
          }
          finish(null, text);
        });
        child.stdin?.end(cipher, 'ascii');
      } catch {
        finish(new Error('DPAPI_FAILED'));
      }
    });
  };
}

function normalizeExpiryMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
}

function resolveCodeAgentCredentialFile(env = process.env) {
  try {
    const cfg = require('./codeagent-config');
    const dir = cfg.resolveCodeAgentConfigDir(env).configDir;
    if (dir) return path.join(dir, '.credentials.json');
  } catch { /* 回退默认目录 */ }
  const home = env.USERPROFILE || env.HOME || os.homedir();
  return home ? path.join(home, '.cac', '.credentials.json') : '';
}

function parseCodeAgentCredentialsFile(filePath, { fsModule = fs, platform = process.platform } = {}) {
  if (!isSafeLocalPath(filePath, platform)) return null;
  let stat;
  try { stat = fsModule.statSync(filePath); } catch { return null; }
  if (!stat || !stat.isFile() || stat.size <= 0 || stat.size > MAX_CRED_FILE_BYTES) return null;
  let text = '';
  try { text = fsModule.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''); } catch { return null; }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// 从 CodeAgent 凭据文件中提取候选令牌描述（不解密、不碰 mtoken/refreshToken）。
function extractCodeAgentCandidates(parsed, nowMs = Date.now()) {
  if (!parsed || typeof parsed !== 'object') return [];
  const out = [];
  const idaas = parsed.idaasOAuth && typeof parsed.idaasOAuth === 'object' ? parsed.idaasOAuth : null;
  if (idaas && typeof idaas.xAuthToken === 'string' && idaas.xAuthToken.trim()) {
    const expiresAt = normalizeExpiryMs(idaas.xAuthExpires || idaas.expiresAt);
    if (!expiresAt || expiresAt - nowMs > MIN_VALIDITY_MS) {
      out.push({
        source: 'codeagent-idaas',
        headerName: 'x-auth-token',
        rawToken: idaas.xAuthToken.trim(),
        expiresAt: expiresAt || (nowMs + CACHE_TTL_MS),
      });
    }
  }
  const devuc = parsed.devUCOAuth && typeof parsed.devUCOAuth === 'object' ? parsed.devUCOAuth : null;
  if (devuc && typeof devuc.accessToken === 'string' && devuc.accessToken.trim()) {
    const expiresAt = normalizeExpiryMs(devuc.expiresAt);
    if (!expiresAt || expiresAt - nowMs > MIN_VALIDITY_MS) {
      out.push({
        source: 'codeagent-devuc',
        headerName: 'x-auth-token',
        rawToken: devuc.accessToken.trim(),
        expiresAt: expiresAt || (nowMs + CACHE_TTL_MS),
      });
    }
  }
  return out;
}

// 轻量解析 ~/.config/codehub-cli/config.yml，判断是否配置了目标 host 及认证模式（不引入 YAML 依赖）。
function detectCodehubCliProfile(origin, { env = process.env, fsModule = fs, platform = process.platform } = {}) {
  const home = env.USERPROFILE || env.HOME || os.homedir();
  if (!home) return null;
  const cfgPath = path.join(home, '.config', 'codehub-cli', 'config.yml');
  if (!isSafeLocalPath(cfgPath, platform)) return null;
  let text = '';
  try {
    const st = fsModule.statSync(cfgPath);
    if (!st.isFile() || st.size <= 0 || st.size > 64 * 1024) return null;
    text = fsModule.readFileSync(cfgPath, 'utf8');
  } catch {
    return null;
  }
  let targetHost = '';
  try { targetHost = new URL(origin).host.toLowerCase(); } catch { targetHost = ''; }
  if (!targetHost) return null;
  const escaped = targetHost.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const idx = text.toLowerCase().search(new RegExp(`https?:\\/\\/${escaped}(?![a-z0-9.-])`, 'i'));
  if (idx < 0) return null;
  const slice = text.slice(Math.max(0, idx - 120), Math.min(text.length, idx + 400));
  const m = slice.match(/auth_type\s*:\s*["']?([a-z0-9_-]+)["']?/i);
  const authType = m ? m[1].toLowerCase() : 'private-token';
  return {
    configured: true,
    authType,
    headerName: authType === 'idaas' ? 'x-auth-token' : 'Private-Token',
  };
}

function runCodehubCliToken(cli, origin, { env = process.env, timeoutMs = DEFAULT_CLI_TIMEOUT_MS, signal = null, execFileImpl = execFile } = {}) {
  return new Promise(resolve => {
    if (!cli || !cli.command || signal?.aborted) return resolve('');
    const cleanEnv = { ...env, ...(cli.envPatch || {}) };
    delete cleanEnv.CODEHUB_TOKEN;
    delete cleanEnv.CODEHUB_X_AUTH_TOKEN;
    delete cleanEnv.CODEHUB_TOKEN_FILE;
    const args = [...(cli.argsPrefix || []), 'auth', 'token', '--host', origin];
    try {
      execFileImpl(cli.command, args, {
        env: cleanEnv,
        windowsHide: true,
        timeout: timeoutMs,
        encoding: 'utf8',
        maxBuffer: 128 * 1024,
        ...(signal ? { signal } : {}),
      }, (error, stdout) => {
        if (error) return resolve('');
        const firstLine = String(stdout || '').trim().split(/\r?\n/)[0] || '';
        resolve(safeTokenValue(firstLine));
      });
    } catch {
      resolve('');
    }
  });
}

function buildOrderedCookieHeader(cookiesObj) {
  if (!cookiesObj || typeof cookiesObj !== 'object') return '';
  if (Array.isArray(cookiesObj)) {
    return cookiesObj
      .filter(c => c && c.name && c.value != null)
      .map(c => `${c.name}=${c.value}`)
      .join('; ');
  }
  const keys = Object.keys(cookiesObj).filter(k => cookiesObj[k] != null && String(cookiesObj[k]) !== '');
  keys.sort((a, b) => {
    const ia = COOKIE_KEY_ORDER.indexOf(a);
    const ib = COOKIE_KEY_ORDER.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });
  return keys.map(k => `${k}=${cookiesObj[k]}`).join('; ');
}

function normalizeOrigin(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    return /^https?:$/.test(u.protocol) ? u.origin : '';
  } catch {
    return '';
  }
}

function normalizeIssueItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const iid = Number(raw.iid ?? raw.id) || 0;
  if (iid <= 0) return null;
  return {
    iid,
    id: Number(raw.id) || iid,
    title: String(raw.title || ''),
    state: String(raw.state || ''),
    labels: Array.isArray(raw.labels) ? raw.labels.map(x => String(x || '')).filter(Boolean) : [],
    userNotesCount: Math.max(0, Number(raw.user_notes_count) || 0),
    createdAt: raw.created_at || null,
    updatedAt: raw.updated_at || null,
    closedAt: raw.closed_at || null,
    webUrl: typeof raw.web_url === 'string' && /^https?:\/\//i.test(raw.web_url) ? raw.web_url : '',
  };
}

function createCodehubSilentAuth({
  env = process.env,
  fsModule = fs,
  fetchImpl = null,
  decryptDpapi = createDpapiDecryptor(),
  cliFinder = opts => findInstalledCodehubCli(opts),
  cliTokenRunner = runCodehubCliToken,
  credentialFileResolver = resolveCodeAgentCredentialFile,
  now = Date.now,
  platform = process.platform,
  logger = console,
} = {}) {
  const cacheByOrigin = new Map(); // origin -> { headerName, token, source, expiresAt, verifiedAt, userId }
  const rejected = [];

  const getFetch = override => (typeof override === 'function' ? override : (typeof fetchImpl === 'function' ? fetchImpl : defaultFetch()));

  function isRejected(token) {
    const t = safeTokenValue(token);
    return !t || rejected.includes(t);
  }

  function rejectToken(token, origin = '') {
    const t = safeTokenValue(token);
    if (!t) return;
    if (!rejected.includes(t)) {
      rejected.push(t);
      if (rejected.length > MAX_REJECTED) rejected.shift();
    }
    if (origin) {
      const hit = cacheByOrigin.get(origin);
      if (hit && hit.token === t) cacheByOrigin.delete(origin);
    } else {
      for (const [k, v] of cacheByOrigin.entries()) {
        if (v.token === t) cacheByOrigin.delete(k);
      }
    }
  }

  function getCached(origin) {
    const hit = cacheByOrigin.get(origin);
    if (!hit) return null;
    const t = now();
    if (t >= hit.expiresAt || isRejected(hit.token)) {
      cacheByOrigin.delete(origin);
      return null;
    }
    return hit;
  }

  function remember(origin, cred) {
    const t = now();
    const until = Math.min(cred.expiresAt || (t + CACHE_TTL_MS), t + CACHE_TTL_MS);
    if (until <= t || isRejected(cred.token)) return null;
    const entry = {
      headerName: cred.headerName,
      token: cred.token,
      source: cred.source,
      expiresAt: until,
      verifiedAt: cred.verifiedAt || 0,
      userId: cred.userId || 0,
    };
    cacheByOrigin.set(origin, entry);
    return entry;
  }

  // 快速只读检测（零子进程、零网络）：本机是否存在可用的静默凭据候选，供 state() 展示能力。
  function probeCandidate({ origin = '' } = {}) {
    const normOrigin = normalizeOrigin(origin);
    if (normOrigin) {
      const hit = getCached(normOrigin);
      if (hit) return { available: true, source: hit.source, cached: true };
    }
    if (safeTokenValue(env.CODEHUB_X_AUTH_TOKEN)) return { available: true, source: 'env-x-auth', cached: false };
    if (safeTokenValue(env.CODEHUB_TOKEN)) return { available: true, source: 'env-token', cached: false };
    if (env.CODEHUB_TOKEN_FILE && isSafeLocalPath(String(env.CODEHUB_TOKEN_FILE).trim(), platform)) {
      try {
        const st = fsModule.statSync(String(env.CODEHUB_TOKEN_FILE).trim());
        if (st.isFile() && st.size > 0 && st.size <= MAX_TOKEN_FILE_BYTES) return { available: true, source: 'env-token-file', cached: false };
      } catch { /* 不存在 */ }
    }
    const credFile = credentialFileResolver(env);
    const parsed = parseCodeAgentCredentialsFile(credFile, { fsModule, platform });
    const cacCands = extractCodeAgentCandidates(parsed, now());
    if (cacCands.length) return { available: true, source: cacCands[0].source, cached: false };
    if (normOrigin) {
      const prof = detectCodehubCliProfile(normOrigin, { env, fsModule, platform });
      if (prof && prof.configured && cliFinder({ env, fsModule })) {
        return { available: true, source: 'codehub-cli', cached: false };
      }
    }
    return { available: false, source: '', cached: false };
  }

  // 按优先级收集本机静默凭据（按需逐个解密，不提前做多余工作）。
  async function* iterateCredentials(origin, { signal = null } = {}) {
    const normOrigin = normalizeOrigin(origin);
    if (!normOrigin) return;

    // L0: 内存热缓存
    const cached = getCached(normOrigin);
    if (cached) yield cached;

    const yielded = new Set(cached ? [cached.token] : []);
    const emit = cred => {
      if (!cred || !safeTokenValue(cred.token) || isRejected(cred.token) || yielded.has(cred.token)) return null;
      yielded.add(cred.token);
      return cred;
    };

    // L1: 环境变量显式覆写
    const envXAuth = safeTokenValue(env.CODEHUB_X_AUTH_TOKEN);
    if (envXAuth) {
      const c = emit({ headerName: 'x-auth-token', token: envXAuth, source: 'env-x-auth', expiresAt: now() + CACHE_TTL_MS });
      if (c) yield c;
    }
    const envTok = safeTokenValue(env.CODEHUB_TOKEN);
    if (envTok) {
      const c = emit({ headerName: 'Private-Token', token: envTok, source: 'env-token', expiresAt: now() + CACHE_TTL_MS });
      if (c) yield c;
    }
    const tokenFile = String(env.CODEHUB_TOKEN_FILE || '').trim();
    if (tokenFile && isSafeLocalPath(tokenFile, platform)) {
      try {
        const st = fsModule.statSync(tokenFile);
        if (st.isFile() && st.size > 0 && st.size <= MAX_TOKEN_FILE_BYTES) {
          const line = fsModule.readFileSync(tokenFile, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)[0] || '';
          const c = emit({ headerName: 'Private-Token', token: safeTokenValue(line), source: 'env-token-file', expiresAt: now() + CACHE_TTL_MS });
          if (c) yield c;
        }
      } catch { /* 读取失败忽略 */ }
    }

    // L2: 本机 CodeAgent 个人凭据（DPAPI 内存中解密）
    const credFile = credentialFileResolver(env);
    const parsed = parseCodeAgentCredentialsFile(credFile, { fsModule, platform });
    for (const cand of extractCodeAgentCandidates(parsed, now())) {
      if (signal?.aborted) return;
      let token = '';
      if (validDpapiCiphertext(cand.rawToken)) {
        try {
          token = safeTokenValue(await decryptDpapi(cand.rawToken, { signal }));
        } catch {
          token = '';
        }
      } else {
        token = safeTokenValue(cand.rawToken);
      }
      const c = emit({ headerName: cand.headerName, token, source: cand.source, expiresAt: cand.expiresAt });
      if (c) yield c;
    }

    // L3: 本机已登录的 codehub-cli
    if (signal?.aborted) return;
    const prof = detectCodehubCliProfile(normOrigin, { env, fsModule, platform });
    if (prof && prof.configured) {
      const cli = cliFinder({ env, fsModule });
      if (cli) {
        const tok = await cliTokenRunner(cli, normOrigin, { env, signal });
        const c = emit({ headerName: prof.headerName, token: tok, source: 'codehub-cli', expiresAt: now() + CACHE_TTL_MS });
        if (c) yield c;
      }
    }
  }

  async function apiRequest(fetchFn, url, { method = 'GET', cred, body = null, timeoutMs = DEFAULT_API_TIMEOUT_MS, signal = null } = {}) {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    if (signal) {
      if (signal.aborted) ac.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => ac.abort(), Math.max(1000, timeoutMs));
    timer.unref?.();
    const headers = { Accept: 'application/json', [cred.headerName]: cred.token };
    if (body != null) headers['Content-Type'] = 'application/json';
    try {
      const res = await fetchFn(url, {
        method,
        headers,
        ...(body != null ? { body: JSON.stringify(body) } : {}),
        redirect: 'manual',
        cache: 'no-store',
        signal: ac.signal,
      });
      if (!res) return { status: 0, ok: false, err: 'empty-response' };
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        return { status: res.status || 302, ok: false, redirected: true, json: null, text: '' };
      }
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON */ }
      return { status: res.status, ok: !!res.ok, redirected: false, json, text: text.slice(0, 240) };
    } catch (error) {
      const name = (error && error.name) || '';
      const msg = (error && error.message) || 'fetch-error';
      // 兼容调用方显式注入 electron.net.fetch 时 redirect:'manual' 抛出的取消重定向错误，按 302 重定向识别而非网络故障。
      if (!ac.signal.aborted && /redirect was cancelled/i.test(String(msg))) {
        return { status: 302, ok: false, redirected: true, json: null, text: '' };
      }
      return { status: 0, ok: false, redirected: false, aborted: ac.signal.aborted, err: String(ac.signal.aborted ? 'timeout' : (name || msg)).slice(0, 80) };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  // 解析并验证一个可用的静默凭据（写前必过，只读缓存 5 分钟免重复 GET /user）。
  async function resolveVerifiedCredential({ origin, fetchImpl: customFetch, signal = null, verifyTimeoutMs = DEFAULT_VERIFY_TIMEOUT_MS, forceVerify = false } = {}) {
    const normOrigin = normalizeOrigin(origin);
    if (!normOrigin) return { ok: false, code: 'bad-config', reason: '缺少有效的 CodeHub 地址' };
    const fetchFn = getFetch(customFetch);
    if (typeof fetchFn !== 'function') return { ok: false, code: 'no-fetch', reason: '网络能力不可用' };

    let sawNetworkError = false;
    let sawUnauth = false;
    let lastReason = '';

    for await (const cred of iterateCredentials(normOrigin, { signal })) {
      if (signal?.aborted) return { ok: false, code: 'aborted', reason: '已取消' };
      if (!forceVerify && cred.verifiedAt && now() - cred.verifiedAt < VERIFY_TTL_MS) {
        return { ok: true, cred };
      }
      const check = await apiRequest(fetchFn, `${normOrigin}/api/v4/user`, {
        method: 'GET',
        cred,
        timeoutMs: verifyTimeoutMs,
        signal,
      });
      if (check.ok && check.json && (check.json.id || check.json.username)) {
        const saved = remember(normOrigin, { ...cred, verifiedAt: now(), userId: Number(check.json.id) || 0 });
        return { ok: true, cred: saved || cred };
      }
      if (check.status === 401 || check.status === 403 || check.redirected) {
        sawUnauth = true;
        rejectToken(cred.token, normOrigin);
        lastReason = `${cred.source} 凭据未通过校验（HTTP ${check.status || 302}）`;
        continue;
      }
      sawNetworkError = true;
      lastReason = check.status ? `CodeHub 校验返回 HTTP ${check.status}` : `连接 CodeHub 校验失败（${check.err || '网络异常'}）`;
      break;
    }

    if (sawNetworkError) return { ok: false, code: 'network', fallbackToEdge: true, reason: lastReason };
    if (sawUnauth) return { ok: false, code: 'needs-login', needsLogin: true, fallbackToEdge: true, reason: lastReason };
    return { ok: false, code: 'no-credential', fallbackToEdge: true, reason: '本机暂无可用的免浏览器 CodeHub 凭据' };
  }

  // 一键反馈附图（2026-12-10）：建单前逐张传到 CodeHub 上传接口（GitLab 兼容 /projects/:id/uploads），拿回 Markdown 嵌进正文。
  async function uploadImages(fetchFn, normOrigin, pid, cred, images, signal) {
    const IMG = require('./hub-feedback-images');
    const lines = [];
    const failed = [];
    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      let md = '';
      const ac = new AbortController();
      const onAbort = () => ac.abort();
      if (signal) { if (signal.aborted) ac.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
      const timer = setTimeout(() => ac.abort(), 15000);
      timer.unref?.();
      try {
        const { body, contentType } = IMG.buildMultipart(img);
        const res = await fetchFn(`${normOrigin}/api/v4/projects/${pid}/uploads`, {
          method: 'POST', headers: { Accept: 'application/json', [cred.headerName]: cred.token, 'Content-Type': contentType },
          body, redirect: 'manual', cache: 'no-store', signal: ac.signal,
        });
        if (res && res.ok) {
          let json = null;
          try { json = JSON.parse(await res.text()); } catch { /* 非 JSON */ }
          md = IMG.uploadMarkdown(json, img.name);
        }
      } catch { /* 记为失败 */ } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
      if (md) lines.push(md); else failed.push(i);
    }
    return { lines, failed };
  }

  // 免无头浏览器直连提交 Issue（严格两阶段：先只读校验凭据，再发单次 POST；POST 后任何不明结果 100% 判 uncertain）。
  async function createIssue({
    origin,
    projectId,
    title,
    description,
    labels = [],
    images = [],
    fetchImpl: customFetch = null,
    signal = null,
    verifyTimeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
    apiTimeoutMs = DEFAULT_API_TIMEOUT_MS,
    onProgress = null,
  } = {}) {
    const started = now();
    const normOrigin = normalizeOrigin(origin);
    const pid = Number(projectId) || 0;
    const cleanTitle = String(title || '').trim();
    if (!normOrigin || !pid || !cleanTitle) {
      return { ok: false, code: 'bad-input', fallbackToEdge: false, uncertain: false, reason: '缺少仓库配置或反馈标题', tookMs: 0 };
    }
    const fetchFn = getFetch(customFetch);
    const emit = (stage, extra) => { try { onProgress?.({ stage, ...(extra || {}) }); } catch { /* 进度回调不影响提交 */ } };

    emit('checking-login', { pass: 'direct', passIndex: 1 });
    const resolved = await resolveVerifiedCredential({ origin: normOrigin, fetchImpl: fetchFn, signal, verifyTimeoutMs });
    if (!resolved.ok) {
      return {
        ok: false,
        code: resolved.code || 'no-credential',
        needsLogin: !!resolved.needsLogin,
        fallbackToEdge: resolved.fallbackToEdge !== false,
        uncertain: false,
        writePhaseTracked: true,
        writePhaseEntered: false,
        reason: resolved.reason || '本机暂无免浏览器凭据',
        tookMs: now() - started,
      };
    }

    const cred = resolved.cred;
    const cleanLabels = (Array.isArray(labels) ? labels : []).map(x => String(x || '').trim()).filter(Boolean).slice(0, 6);
    const endpoint = `${normOrigin}/api/v4/projects/${pid}/issues`;
    const imgs = Array.isArray(images) ? images : [];
    let up = { lines: [], failed: [] };
    if (imgs.length) {
      emit('uploading-images', { pass: 'direct', passIndex: 1, count: imgs.length });
      up = await uploadImages(fetchFn, normOrigin, pid, cred, imgs, signal);
    }
    const fullDescription = String(description || '') + require('./hub-feedback-images').issueImagesSection(up.lines, up.failed.length);
    const imageResult = imgs.length ? { imagesUploaded: up.lines.length, imagesFailed: up.failed } : {};
    const firstBody = { title: cleanTitle, description: fullDescription };
    if (cleanLabels.length) firstBody.labels = cleanLabels.join(',');

    emit('writing', { pass: 'direct', passIndex: 1, source: cred.source });
    let res = await apiRequest(fetchFn, endpoint, { method: 'POST', cred, body: firstBody, timeoutMs: apiTimeoutMs, signal });

    // 与无头 Edge 脚本口径一致：带 labels 返回明确未创建的 400/403/422 时，去掉 labels 重试一次。
    if (!res.ok && !res.redirected && cleanLabels.length && (res.status === 400 || res.status === 403 || res.status === 422)) {
      res = await apiRequest(fetchFn, endpoint, {
        method: 'POST',
        cred,
        body: { title: cleanTitle, description: fullDescription },
        timeoutMs: apiTimeoutMs,
        signal,
      });
    }

    const tookMs = now() - started;
    if (res.redirected) {
      return {
        ok: false,
        code: 'uncertain',
        uncertain: true,
        fallbackToEdge: false,
        writePhaseTracked: true,
        writePhaseEntered: true,
        status: res.status || 302,
        reason: `内源接口发生重定向（HTTP ${res.status || 302}），已禁止自动跟随，无法确认是否已创建`,
        tookMs,
      };
    }
    if (res.ok && res.json && (res.json.iid != null || res.json.id != null)) {
      const iid = Number(res.json.iid ?? res.json.id) || 0;
      if (iid > 0) {
        const webUrl = typeof res.json.web_url === 'string' ? res.json.web_url : '';
        logger.info?.(`[codehub-silent-auth] 免浏览器直连提交内源 Issue #${iid}（来源 ${cred.source}，${tookMs} ms）`);
        return { ok: true, iid, webUrl, via: `direct-${cred.source}`, source: cred.source, status: res.status, tookMs, ...imageResult };
      }
    }
    if (res.ok) {
      return {
        ok: false,
        code: 'uncertain',
        uncertain: true,
        fallbackToEdge: false,
        writePhaseTracked: true,
        writePhaseEntered: true,
        status: res.status,
        reason: `内源返回已受理（HTTP ${res.status}），但缺少 Issue 编号回执，无法确认是否已创建`,
        tookMs,
      };
    }
    if (res.status === 0 || res.status >= 500) {
      return {
        ok: false,
        code: 'uncertain',
        uncertain: true,
        fallbackToEdge: false,
        writePhaseTracked: true,
        writePhaseEntered: true,
        status: res.status || 0,
        reason: res.status
          ? `内源服务返回 ${res.status}，无法确认是否已创建`
          : `提交请求发出后未收到确认响应（${res.err || '超时'}）`,
        tookMs,
      };
    }
    if (res.status === 401) {
      rejectToken(cred.token, normOrigin);
      return {
        ok: false,
        code: 'needs-login',
        needsLogin: true,
        fallbackToEdge: true,
        uncertain: false,
        writePhaseTracked: true,
        writePhaseEntered: false,
        status: 401,
        reason: '免浏览器令牌在提交时失效，将改用浏览器通道重试',
        tookMs,
      };
    }
    if (res.status === 403) {
      const detail = (res.json && (res.json.message || res.json.error || res.json.errorMsg || res.json.error_msg)) || '';
      return {
        ok: false,
        code: 'forbidden',
        fallbackToEdge: false,
        uncertain: false,
        status: 403,
        reason: '当前账号暂无接口提单权限' + (detail ? `（${String(detail).slice(0, 60)}）` : ''),
        tookMs,
      };
    }
    const msg = (res.json && (res.json.message || res.json.error || res.json.errorMsg || res.json.error_msg)) || res.text || `HTTP ${res.status}`;
    return {
      ok: false,
      code: 'api-error',
      fallbackToEdge: false,
      uncertain: false,
      status: res.status,
      reason: `内源接口返回 ${res.status}：${String(msg).slice(0, 80)}`,
      tookMs,
    };
  }

  // 免浏览器只读查询「我提交的 Issue」列表（兼容 CodeHub 返回数组或 { opened, closed, all, issues } 两种结构）。
  async function listMyIssues({ origin, projectId, state = 'all', limit = 20, fetchImpl: customFetch = null, signal = null, timeoutMs = DEFAULT_API_TIMEOUT_MS } = {}) {
    const started = now();
    const normOrigin = normalizeOrigin(origin);
    const pid = Number(projectId) || 0;
    if (!normOrigin || !pid) return { ok: false, code: 'bad-input', items: [], tookMs: 0 };
    const fetchFn = getFetch(customFetch);
    const resolved = await resolveVerifiedCredential({ origin: normOrigin, fetchImpl: fetchFn, signal });
    if (!resolved.ok) return { ok: false, noAuth: true, code: resolved.code, reason: resolved.reason, items: [], tookMs: now() - started };

    const perPage = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
    const qs = new URLSearchParams({ scope: 'created_by_me', per_page: String(perPage) });
    if (state && state !== 'all') qs.set('state', String(state));
    const res = await apiRequest(fetchFn, `${normOrigin}/api/v4/projects/${pid}/issues?${qs.toString()}`, {
      method: 'GET',
      cred: resolved.cred,
      timeoutMs,
      signal,
    });
    if (res.status === 401 || res.redirected) {
      rejectToken(resolved.cred.token, normOrigin);
      return { ok: false, noAuth: true, code: 'needs-login', items: [], tookMs: now() - started };
    }
    if (!res.ok || !res.json) {
      return { ok: false, code: 'api-error', status: res.status, items: [], tookMs: now() - started };
    }
    const rawList = Array.isArray(res.json) ? res.json : (Array.isArray(res.json.issues) ? res.json.issues : []);
    return {
      ok: true,
      source: resolved.cred.source,
      items: rawList.map(normalizeIssueItem).filter(Boolean),
      counts: Array.isArray(res.json) ? null : {
        opened: Number(res.json.opened) || 0,
        closed: Number(res.json.closed) || 0,
        all: Number(res.json.all) || rawList.length,
      },
      tookMs: now() - started,
    };
  }

  // 免浏览器只读查询单条 Issue 评论列表（过滤系统事件，返回人工回复摘要）。
  async function queryIssueNotes({ origin, projectId, iid, limit = 5, fetchImpl: customFetch = null, signal = null, timeoutMs = DEFAULT_API_TIMEOUT_MS, cred: existingCred = null } = {}) {
    const normOrigin = normalizeOrigin(origin);
    const pid = Number(projectId) || 0;
    const numIid = Number(iid) || 0;
    if (!normOrigin || !pid || numIid <= 0) return { ok: false, notes: [] };
    const fetchFn = getFetch(customFetch);
    let cred = existingCred;
    if (!cred) {
      const resolved = await resolveVerifiedCredential({ origin: normOrigin, fetchImpl: fetchFn, signal });
      if (!resolved.ok) return { ok: false, noAuth: true, notes: [] };
      cred = resolved.cred;
    }
    const perPage = Math.max(1, Math.min(20, Math.floor(Number(limit) || 5)));
    const res = await apiRequest(fetchFn, `${normOrigin}/api/v4/projects/${pid}/issues/${numIid}/notes?per_page=${perPage}&sort=desc`, {
      method: 'GET',
      cred,
      timeoutMs,
      signal,
    });
    if (res.status === 401 || res.redirected) {
      rejectToken(cred.token, normOrigin);
      return { ok: false, noAuth: true, notes: [] };
    }
    if (!res.ok || !Array.isArray(res.json)) return { ok: false, status: res.status, notes: [] };
    const notes = res.json
      .filter(n => n && !n.system && typeof n.body === 'string' && n.body.trim())
      .map(n => ({
        id: Number(n.id) || 0,
        author: String((n.author && (n.author.nick_name || n.author.name)) || '').slice(0, 40),
        createdAt: n.created_at || null,
        excerpt: String(n.body).replace(/\s+/g, ' ').trim().slice(0, 140),
      }));
    return { ok: true, notes };
  }

  // 批量查询指定 Issue 编号的实时状态与最新维护者回复（供「我的反馈」页面毫秒级刷新，绝不拉起无头 Edge）。
  async function queryIssuesProgress({ origin, projectId, iids = [], includeLatestNote = true, fetchImpl: customFetch = null, signal = null, timeoutMs = DEFAULT_API_TIMEOUT_MS } = {}) {
    const started = now();
    const normOrigin = normalizeOrigin(origin);
    const pid = Number(projectId) || 0;
    const uniqueIids = [...new Set((Array.isArray(iids) ? iids : []).map(x => Number(x)).filter(n => Number.isSafeInteger(n) && n > 0))].slice(0, 20);
    if (!normOrigin || !pid || !uniqueIids.length) {
      return { ok: true, items: {}, tookMs: 0 };
    }
    const fetchFn = getFetch(customFetch);
    const resolved = await resolveVerifiedCredential({ origin: normOrigin, fetchImpl: fetchFn, signal });
    if (!resolved.ok) {
      return { ok: false, noAuth: true, code: resolved.code, reason: resolved.reason, items: {}, tookMs: now() - started };
    }
    const cred = resolved.cred;
    const items = {};
    const queue = [...uniqueIids];
    const worker = async () => {
      while (queue.length && !signal?.aborted) {
        const iid = queue.shift();
        const r = await apiRequest(fetchFn, `${normOrigin}/api/v4/projects/${pid}/issues/${iid}`, {
          method: 'GET',
          cred,
          timeoutMs,
          signal,
        });
        if (r.status === 401 || r.redirected) {
          rejectToken(cred.token, normOrigin);
          return;
        }
        if (!r.ok || !r.json) continue;
        const norm = normalizeIssueItem(r.json);
        if (!norm) continue;
        if (includeLatestNote && norm.userNotesCount > 0) {
          const nr = await queryIssueNotes({ origin: normOrigin, projectId: pid, iid, limit: 5, fetchImpl: fetchFn, signal, timeoutMs, cred });
          if (nr.ok && nr.notes.length) norm.latestNote = nr.notes[0];
        }
        items[iid] = norm;
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, uniqueIids.length) }, worker));
    return { ok: true, source: cred.source, items, tookMs: now() - started };
  }

  // OpenX JWT 极速免浏览器换票（利用 CodeAgent 30 分钟内有效 SSO Cookie，向 /openxApi/index/admin/login 换取 24h JWT）。
  // Cookie 已过期或不存在时 0 ms 返回空串，不发网络、不打扰原有 Edge 兜底链路。
  async function tryExchangeOpenxJwt({ openxOrigin, fetchImpl: customFetch = null, signal = null, timeoutMs = 5000 } = {}) {
    const normOrigin = normalizeOrigin(openxOrigin);
    if (!normOrigin || signal?.aborted) return '';
    const credFile = credentialFileResolver(env);
    const parsed = parseCodeAgentCredentialsFile(credFile, { fsModule, platform });
    const idaas = parsed && parsed.idaasOAuth && typeof parsed.idaasOAuth === 'object' ? parsed.idaasOAuth : null;
    if (!idaas || typeof idaas.cookies !== 'string' || !idaas.cookies.trim()) return '';
    const cookieExp = normalizeExpiryMs(idaas.cookieExpires);
    if (!cookieExp || cookieExp - now() <= MIN_VALIDITY_MS) return '';

    let plainCookies = '';
    const rawCookies = idaas.cookies.trim();
    if (validDpapiCiphertext(rawCookies)) {
      try { plainCookies = await decryptDpapi(rawCookies, { signal, timeoutMs }); } catch { return ''; }
    } else {
      plainCookies = rawCookies;
    }
    if (!plainCookies) return '';

    let cookieHeader = plainCookies;
    if (plainCookies.startsWith('{') || plainCookies.startsWith('[')) {
      try { cookieHeader = buildOrderedCookieHeader(JSON.parse(plainCookies)); } catch { return ''; }
    }
    if (!cookieHeader) return '';

    const fetchFn = getFetch(customFetch);
    if (typeof fetchFn !== 'function') return '';
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    if (signal) {
      if (signal.aborted) ac.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => ac.abort(), Math.max(1000, timeoutMs));
    timer.unref?.();
    try {
      const loginUrl = `${normOrigin}/openxApi/index/admin/login?redirectUrl=${encodeURIComponent(`${normOrigin}/callback.html`)}`;
      const res = await fetchFn(loginUrl, {
        method: 'GET',
        headers: { Cookie: cookieHeader, Accept: 'text/html,application/json' },
        redirect: 'manual',
        cache: 'no-store',
        signal: ac.signal,
      });
      if (!res || res.status < 300 || res.status >= 400) return '';
      const loc = String(res.headers?.get?.('location') || '');
      if (!loc) return '';
      let locUrl;
      try { locUrl = new URL(loc, normOrigin); } catch { return ''; }
      if (locUrl.origin !== normOrigin) return '';
      return safeTokenValue(locUrl.searchParams.get('token') || '');
    } catch {
      return '';
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  function clearCache() {
    cacheByOrigin.clear();
  }

  function resetAll() {
    cacheByOrigin.clear();
    rejected.length = 0;
  }

  return {
    probeCandidate,
    resolveVerifiedCredential,
    createIssue,
    listMyIssues,
    queryIssueNotes,
    queryIssuesProgress,
    tryExchangeOpenxJwt,
    clearCache,
    resetAll,
  };
}

let shared = null;
function sharedCodehubSilentAuth() {
  if (!shared) shared = createCodehubSilentAuth();
  return shared;
}
function _setSharedCodehubSilentAuth(inst) {
  shared = inst || null;
}

module.exports = {
  createCodehubSilentAuth,
  createElectronManualFetch,
  sharedCodehubSilentAuth,
  _setSharedCodehubSilentAuth,
  createDpapiDecryptor,
  validDpapiCiphertext,
  extractCodeAgentCandidates,
  detectCodehubCliProfile,
  buildOrderedCookieHeader,
  normalizeIssueItem,
  safeTokenValue,
  DPAPI_HEADER,
  MIN_VALIDITY_MS,
  CACHE_TTL_MS,
  VERIFY_TTL_MS,
};
