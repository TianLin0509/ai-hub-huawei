'use strict';
// W3 单点登录主进程 Cookie 罐与纯 HTTP 核验器：
//   - 内存维护按域分桶的单点 Cookie（父域单点 Cookie 优先，避免子域陈旧值遮蔽新根域值）；
//   - 支持经系统 safeStorage（Windows DPAPI 当前用户绑定）加密持久化到 <数据目录>/w3-login/sso-cookies.enc，
//     解决真实门户单点 Cookie 为会话型（expires=-1）导致重启后无法秒级恢复登录态的问题；系统加密不可用时退回纯内存，绝不明文落盘；
//   - 提供纯 Node HTTPS 门户账号核验、滑动会话 Set-Cookie 续期吸收，以及本机已登录 CodeAgent 有效期内单点 Cookie 的只读免窗复用；
//   - 严禁把任何 Cookie 值、账号、令牌写进日志或返回给渲染进程。
const fs = require('node:fs');
const path = require('node:path');
const C = require('./cookies');
const getHttp = () => require('./http');
const getL2 = () => require('./local-callback');

const CORE_SSO_NAMES = new Set(['hwsso_login', 'hwssot', 'hwssot3', 'login_uid', 'login_sid', 'login_logFlag', 'suid']);
const ENC_FILE = 'sso-cookies.enc';
const MAX_TRUST_MS = 4.5 * 3600 * 1000; // W3 服务端单点会话寿命约 4–5 小时

function resolveCodeAgentCredFile(env = process.env) {
  try {
    const dir = require('../codeagent-config').resolveCodeAgentConfigDir(env)?.configDir;
    if (dir) return path.join(dir, '.credentials.json');
  } catch { /* 回退默认目录 */ }
  const home = env.USERPROFILE || env.HOME || require('node:os').homedir();
  return home ? path.join(home, '.cac', '.credentials.json') : '';
}

function isSafeLocalFile(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  if (process.platform === 'win32') return /^[A-Za-z]:[\\/]/.test(filePath) && !filePath.slice(2).includes(':');
  return path.isAbsolute(filePath);
}

function readSafeJsonFile(filePath) {
  if (!isSafeLocalFile(filePath)) return null;
  let st;
  try { st = fs.statSync(filePath); } catch { return null; }
  if (!st?.isFile?.() || st.size <= 0 || st.size > 512 * 1024) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function defaultSafeStorage() {
  try {
    const el = require('electron');
    if (el && el.safeStorage && typeof el.safeStorage.isEncryptionAvailable === 'function') return el.safeStorage;
  } catch { /* 纯 Node 单测环境 */ }
  return null;
}

function normalizeHost(raw) {
  return String(raw || '').trim().toLowerCase().replace(/^\./, '').replace(/^\[|\]$/g, '');
}

function parseSetCookieLine(line, fallbackHost, nowMs) {
  const parts = String(line || '').split(';').map(s => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  const eq = parts[0].indexOf('=');
  if (eq <= 0) return null;
  const name = parts[0].slice(0, eq).trim();
  const value = parts[0].slice(eq + 1).trim();
  if (!name) return null;
  let domain = normalizeHost(fallbackHost);
  let hostOnly = true;
  let cookiePath = '/';
  let secure = false;
  let httpOnly = false;
  let sameSite = '';
  let expires = 0;
  let expired = false;
  for (const attr of parts.slice(1)) {
    const i = attr.indexOf('=');
    const k = (i < 0 ? attr : attr.slice(0, i)).trim().toLowerCase();
    const v = i < 0 ? '' : attr.slice(i + 1).trim();
    if (k === 'domain' && v) {
      const d = normalizeHost(v);
      if (domain === d || domain.endsWith('.' + d)) {
        domain = d;
        hostOnly = false;
      }
    } else if (k === 'path' && v.startsWith('/')) {
      cookiePath = v;
    } else if (k === 'secure') {
      secure = true;
    } else if (k === 'httponly') {
      httpOnly = true;
    } else if (k === 'samesite' && /^(strict|lax|none)$/i.test(v)) {
      sameSite = v[0].toUpperCase() + v.slice(1).toLowerCase();
    } else if (k === 'max-age') {
      const sec = Number(v);
      if (Number.isFinite(sec)) {
        if (sec <= 0) expired = true;
        else expires = Math.floor(nowMs / 1000) + sec;
      }
    } else if (k === 'expires' && !expires) {
      const ms = Date.parse(v);
      if (Number.isFinite(ms)) {
        if (ms <= nowMs) expired = true;
        else expires = Math.floor(ms / 1000);
      }
    }
  }
  return { name, value, domain, hostOnly, path: cookiePath, secure, httpOnly, sameSite, expires, expired };
}

function createW3CookieJar({
  dataDir = '',
  portalUrl = () => '',
  now = Date.now,
  safeStorage = undefined,
  request = undefined,
  env = process.env,
  testHooks = false,
  codeAgentAuth = undefined,
} = {}) {
  const reqFn = typeof request === 'function' ? request : opts => getHttp().nodeRequest(opts);
  const storage = safeStorage !== undefined ? safeStorage : defaultSafeStorage();
  const encPath = dataDir ? path.join(dataDir, 'w3-login', ENC_FILE) : '';
  let entries = []; // [{ name, value, domain, hostOnly, path, secure, httpOnly, sameSite, expires }]
  let savedAt = 0;
  let verifiedAt = 0;

  function canEncrypt() {
    try { return !!(encPath && storage && storage.isEncryptionAvailable()); } catch { return false; }
  }

  function currentScope() {
    let u = '';
    try { u = portalUrl() || ''; } catch { u = ''; }
    return { url: u, scope: C.scopeForPortal(u) };
  }

  function persist() {
    if (!canEncrypt()) return false;
    if (!entries.length) {
      try { fs.rmSync(encPath, { force: true }); } catch { /* 已删 */ }
      return true;
    }
    try {
      const payload = JSON.stringify({
        v: 1,
        savedAt: savedAt || now(),
        verifiedAt: verifiedAt || 0,
        cookies: entries,
      });
      const cipher = storage.encryptString(payload);
      fs.mkdirSync(path.dirname(encPath), { recursive: true });
      const tmp = `${encPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, cipher.toString('base64'), 'utf8');
      fs.renameSync(tmp, encPath);
      return true;
    } catch {
      return false;
    }
  }

  function load() {
    if (!canEncrypt() || !fs.existsSync(encPath)) return false;
    try {
      const raw = fs.readFileSync(encPath, 'utf8').trim();
      if (!raw) return false;
      const plain = storage.decryptString(Buffer.from(raw, 'base64'));
      const data = JSON.parse(plain);
      const t = now();
      if (!data || data.v !== 1 || !Array.isArray(data.cookies)) return false;
      const age = t - (Number(data.savedAt) || 0);
      if (!(Number(data.savedAt) > 0) || age < -60000 || age >= MAX_TRUST_MS) {
        clear();
        return false;
      }
      const tSec = t / 1000;
      const valid = data.cookies.filter(c => c && typeof c.name === 'string' && c.name && typeof c.value === 'string'
        && typeof c.domain === 'string' && c.domain && (!c.expires || c.expires > tSec));
      if (!valid.length) {
        clear();
        return false;
      }
      entries = valid;
      savedAt = Number(data.savedAt) || t;
      verifiedAt = Number(data.verifiedAt) || 0;
      return true;
    } catch {
      try { fs.rmSync(encPath, { force: true }); } catch { /* 损坏密文直接清掉 */ }
      return false;
    }
  }

  function clear() {
    entries = [];
    savedAt = 0;
    verifiedAt = 0;
    if (encPath) {
      try { fs.rmSync(encPath, { force: true }); } catch { /* 不存在 */ }
    }
  }

  function storeCookies(all, { confirmed = false, persistDisk = true } = {}) {
    const { url, scope } = currentScope();
    if (!scope || !scope.parent) return [];
    const { params } = C.prepareCookies(all, { portalUrl: url });
    const t = now();
    const tSec = t / 1000;
    const byKey = new Map();
    for (const e of entries) {
      if (!e.expires || e.expires > tSec) byKey.set(`${e.domain}|${e.hostOnly ? 1 : 0}|${e.path || '/'}|${e.name}`, e);
    }
    let updated = 0;
    for (const c of params) {
      if (!c || !c.name || typeof c.value !== 'string') continue;
      const dom = String(c.domain || '').toLowerCase();
      let host = '';
      if (dom) host = normalizeHost(dom);
      else if (c.url) { try { host = normalizeHost(new URL(c.url).hostname); } catch { host = ''; } }
      if (!host) continue;
      if (host !== scope.parent && !host.endsWith('.' + scope.parent)) continue;
      const hostOnly = !dom.startsWith('.');
      // 父域写入同名认证 Cookie 时淘汰子域同名旧值，防止网关优先读到陈旧子域桶
      if (!hostOnly && host === scope.parent) {
        for (const [k, v] of byKey) {
          if (v.name === c.name && v.domain !== host && v.domain.endsWith('.' + host)) byKey.delete(k);
        }
      }
      const expires = Number.isFinite(c.expires) && c.expires > 0 ? c.expires : 0;
      if (expires && expires <= tSec) continue;
      const item = {
        name: c.name,
        value: c.value,
        domain: host,
        hostOnly,
        path: c.path || '/',
        secure: !!c.secure,
        httpOnly: c.httpOnly !== false,
        sameSite: ['Strict', 'Lax', 'None'].includes(c.sameSite) ? c.sameSite : '',
        expires,
      };
      byKey.set(`${item.domain}|${item.hostOnly ? 1 : 0}|${item.path}|${item.name}`, item);
      updated += 1;
    }
    if (!updated) return entries.slice();
    entries = [...byKey.values()];
    savedAt = t;
    if (confirmed) verifiedAt = t;
    if (persistDisk) persist();
    return entries.slice();
  }

  function mergeSetCookies(targetUrl, setCookieHeaders = []) {
    if (!Array.isArray(setCookieHeaders) || !setCookieHeaders.length) return false;
    let host = '';
    try { host = normalizeHost(new URL(targetUrl).hostname); } catch { return false; }
    const { scope } = currentScope();
    if (!scope || !scope.parent) return false;
    const t = now();
    const byKey = new Map(entries.map(e => [`${e.domain}|${e.hostOnly ? 1 : 0}|${e.path || '/'}|${e.name}`, e]));
    let changed = false;
    for (const line of setCookieHeaders) {
      const parsed = parseSetCookieLine(line, host, t);
      if (!parsed) continue;
      if (parsed.domain !== scope.parent && !parsed.domain.endsWith('.' + scope.parent)) continue;
      const key = `${parsed.domain}|${parsed.hostOnly ? 1 : 0}|${parsed.path}|${parsed.name}`;
      if (parsed.expired) {
        if (byKey.delete(key)) changed = true;
      } else {
        const { expired: _drop, ...item } = parsed;
        byKey.set(key, item);
        changed = true;
      }
    }
    if (changed) {
      entries = [...byKey.values()];
      savedAt = t;
      persist();
    }
    return changed;
  }

  function headerForHost(targetHost, { secure = true } = {}) {
    if (!entries.length) return '';
    const h = normalizeHost(targetHost);
    if (!h) return '';
    const { scope } = currentScope();
    if (!scope || !scope.parent) return '';
    if (h !== scope.parent && !h.endsWith('.' + scope.parent)) return '';
    const t = now();
    if (savedAt && t - savedAt >= MAX_TRUST_MS) return '';
    const tSec = t / 1000;
    const matched = entries.filter(c => {
      if (c.expires && c.expires <= tSec) return false;
      if (c.secure && !secure) return false;
      return c.hostOnly ? h === c.domain : (h === c.domain || h.endsWith('.' + c.domain));
    });
    // 子域先放，根域（!hostOnly 且域名更短）后放覆盖同名陈旧子域值
    matched.sort((a, b) => Number(b.hostOnly) - Number(a.hostOnly) || b.domain.length - a.domain.length);
    const byName = new Map();
    for (const c of matched) byName.set(c.name, c.value);
    return [...byName.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  function toCdpCookies() {
    const t = now();
    if (!entries.length || (savedAt && t - savedAt >= MAX_TRUST_MS)) return [];
    const tSec = t / 1000;
    return entries
      .filter(c => !c.expires || c.expires > tSec)
      .map(c => ({
        name: c.name,
        value: c.value,
        domain: c.hostOnly ? c.domain : '.' + c.domain,
        path: c.path || '/',
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        ...(c.sameSite ? { sameSite: c.sameSite } : {}),
        session: !c.expires,
        expires: c.expires || -1,
      }));
  }

  function hasCoreSso() {
    const list = toCdpCookies();
    return list.some(c => CORE_SSO_NAMES.has(c.name));
  }

  function estimatedExpiresAt() {
    if (!entries.length || !hasCoreSso()) return 0;
    const authList = entries.filter(c => CORE_SSO_NAMES.has(c.name));
    if (authList.some(c => c.name === 'hwsso_login') && authList.every(c => c.expires > 0)) {
      let min = 0;
      for (const c of authList) if (!min || c.expires < min) min = c.expires;
      return min ? Math.round(min * 1000) : 0;
    }
    // 会话型单点 Cookie（真实 W3 全部为 expires=0）且已通过安全加密落盘：给保守有效时间戳供重启秒级恢复
    if (canEncrypt() && verifiedAt > 0) return verifiedAt + 4 * 3600 * 1000;
    return 0;
  }

  async function verifyPortalAccount({ cookieHeader = '', signal = null, timeoutMs = 6000 } = {}) {
    const { url } = currentScope();
    if (!url) return { ok: false, netError: true, code: 'NO_PORTAL_URL' };
    let origin = '', host = '', isHttps = true;
    try {
      const parsed = new URL(url);
      origin = parsed.origin;
      host = parsed.hostname;
      isHttps = parsed.protocol === 'https:';
    } catch {
      return { ok: false, netError: true, code: 'BAD_PORTAL_URL' };
    }
    const hdr = cookieHeader || headerForHost(host, { secure: isHttps });
    if (!hdr) return { ok: false, empty: true, unauth: true };
    try {
      const target = `${origin}${getHttp().ACCOUNT_PATH}`;
      const res = await reqFn({
        url: target,
        method: 'GET',
        timeoutMs,
        signal,
        headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest', Cookie: hdr },
      });
      if (res.status === 200) {
        let j = null;
        try { j = JSON.parse(res.text); } catch { j = null; }
        if (j && j.uid) {
          if (!cookieHeader) {
            // 只在确认登录有效时吸收续期 Cookie：网关 5xx 错误页带的清除头不能删掉凭据。
            if (res.setCookie?.length) mergeSetCookies(target, res.setCookie);
            verifiedAt = now();
            persist();
          }
          return { ok: true };
        }
        return { ok: false, unauth: true, status: 200 };
      }
      // 门户账号接口在没登录或登录过期时回 421（No login user found.），不是断网。
      if ([301, 302, 303, 307, 308, 401, 403, 421].includes(res.status)) {
        return { ok: false, unauth: true, status: res.status };
      }
      return { ok: false, netError: true, status: res.status };
    } catch (e) {
      if (e?.code === 'ABORT_ERR' || signal?.aborted) throw e;
      return { ok: false, netError: true, code: String(e?.code || 'ERR') };
    }
  }

  // Layer 0B：本机 CodeAgent 30 分钟有效期内的单点 Cookie 免窗口只读复用（仅白名单内的 7 枚单点 Cookie，并经门户账号接口实测核验）
  async function tryAdoptCodeAgentSso({ signal = null } = {}) {
    if (env.AI_HUB_W3_CODEAGENT_SSO === '0') return null;
    if (testHooks && env.AI_HUB_W3_CODEAGENT_SSO !== '1' && !codeAgentAuth) return null;
    const { url } = currentScope();
    const L2 = getL2();
    const domain = L2.portalDomain(url);
    if (!domain) return null;
    try {
      let rawHeader = '';
      if (typeof codeAgentAuth === 'function') {
        rawHeader = await codeAgentAuth({ domain, signal });
      } else {
        const silent = require('../codehub-silent-auth');
        const credFile = (codeAgentAuth && typeof codeAgentAuth.credFile === 'string' && codeAgentAuth.credFile)
          ? codeAgentAuth.credFile
          : resolveCodeAgentCredFile(env);
        const parsed = readSafeJsonFile(credFile);
        const idaas = parsed?.idaasOAuth;
        if (!idaas || typeof idaas.cookies !== 'string' || !idaas.cookies.trim()) return null;
        const exp = Number(idaas.cookieExpires) || 0;
        const expMs = exp > 0 && exp < 1e12 ? exp * 1000 : exp;
        if (!expMs || expMs - now() <= 60000) return null;
        const raw = idaas.cookies.trim();
        let plain = raw;
        if (silent.validDpapiCiphertext?.(raw)) {
          const decryptDpapi = silent.createDpapiDecryptor?.();
          if (typeof decryptDpapi !== 'function') return null;
          plain = await decryptDpapi(raw, { signal, timeoutMs: 4000 });
        }
        if (!plain) return null;
        if (plain.startsWith('{') || plain.startsWith('[')) {
          try { plain = silent.buildOrderedCookieHeader(JSON.parse(plain)); } catch { return null; }
        }
        rawHeader = String(plain || '');
      }
      if (!rawHeader) return null;
      const picked = L2.pickAccepted(rawHeader);
      if (!picked || !picked.hwsso_login) return null;
      const verifyHdr = Object.entries(picked).map(([k, v]) => `${k}=${v}`).join('; ');
      const v = await verifyPortalAccount({ cookieHeader: verifyHdr, signal });
      if (!v.ok) return null;
      const cdpCookies = L2.toCdpCookies(picked, domain);
      storeCookies(cdpCookies, { confirmed: true });
      return cdpCookies;
    } catch (e) {
      if (e?.code === 'ABORT_ERR' || signal?.aborted) throw e;
      return null;
    }
  }

  return {
    load,
    persist,
    clear,
    storeCookies,
    mergeSetCookies,
    headerForHost,
    toCdpCookies,
    hasCoreSso,
    estimatedExpiresAt,
    verifyPortalAccount,
    tryAdoptCodeAgentSso,
    get savedAt() { return savedAt; },
    get verifiedAt() { return verifiedAt; },
    MAX_TRUST_MS,
    ENC_FILE,
  };
}

module.exports = { createW3CookieJar, MAX_TRUST_MS, ENC_FILE };
