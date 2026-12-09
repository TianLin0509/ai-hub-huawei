'use strict';
// OneBox 免浏览器内存态客户端（core/onebox-mcp/client.js）：
//   - 纯 Node >= 22 内置模块（https / http / net / tls / crypto / WebSocket），零第三方依赖；
//   - 严禁明文密码与磁盘 Cookie 落盘：全部 SSO Cookie、WAPCSRFTOKEN、xUserToken 仅驻留主进程内存；
//   - 三段鉴权链：
//       1) SPES5 纯 HTTP 四步免密（200ms 快探 18080/63735，Origin + Referer 双头，优先 /getSpesInfo v3，仅本机回环放行自签证书，远端严校系统 CA）；
//       2) 回退 w3LoginCenter 临时页或注入的 cookieProvider；
//       3) OneBox /login/authforword + /loginajax/successinfo 换取 WAPCSRFTOKEN 与 xUserToken（401/302/过期自动刷新重试 1 次）；
//   - 首期仅开放高确定性操作：
//       * readDocument：在线表格（xls/xlsx，支持非活动表懒加载）/ 在线文档（doc/docx）/ 在线幻灯片（ppt/pptx）；
//       * writeSpreadsheet：仅限在线表格 write_range / append_rows / create_sheet（硬拒绝 doc/ppt 及任何破坏性命令）；
//       * listSpace：只读云空间目录列表与关键词检索（上限 50 条，绝不提供删除/分享/写接口）。
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const policy = require('./policy');
const codec = require('./codec');

const GROUP = '20230922035034-9147342a44';
const APP_ID = 'AKPsaKMpUqluwOUX';
const THIRD_APP_ID = 'AK20210901JXNSXO';
const DEFAULT_MD5 = 'f39bfa4c6d082581f7dca6223be51257';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36';
const OFFICE_TYPE_MAP = { s: 'et', w: 'word', p: 'wpp' };
const SSO_COOKIE_NAMES = new Set(['hwsso_login', 'login_sid', 'hwssot3', 'x_sso_token']);
const AUTH_TTL_MS = 20 * 60 * 1000;
const SPES_TCP_TIMEOUT_MS = 200;
const SPES_HTTP_TIMEOUT_MS = 2000;
const HTTP_TIMEOUT_MS = 20000;
const WS_TIMEOUT_MS = 25000;
const MAX_HTTP_RESPONSE_BYTES = 8 * 1024 * 1024; // 8 MB 硬上限，防慢滴灌/超大响应拖垮主进程
const WRITE_CHUNK_SIZE = 200;
const MAX_REDIRECTS = 8;

const NEED_LOGIN_MSG = '尚未登录 OneBox 或登录态已过期：请先在 HUB-H 右上角登录 W3 或开启 xGate 免密';

function makeAbortError(reason) {
  return Object.assign(new Error('操作已取消或超时'), { name: 'AbortError', cause: reason });
}
function makeTimeoutError(message) {
  return Object.assign(new Error(message), { name: 'TimeoutError' });
}
function isAbortOrTimeout(err) {
  return !!err && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

class OneboxAuthError extends Error {
  constructor(message = NEED_LOGIN_MSG, { needsLogin = true, code = 'need-login' } = {}) {
    super(message);
    this.name = 'OneboxAuthError';
    this.needsLogin = needsLogin;
    this.code = code;
  }
}

function isDomainValidForCookieScope(clean) {
  // 拒绝无点号的顶级公共后缀（如 com / cn / org / localhost）作为跨子域 Domain
  if (!clean || !clean.includes('.')) return false;
  if (clean.startsWith('.') || clean.endsWith('.') || clean.includes('..')) return false;
  return true;
}

class MemoryCookieJar {
  constructor() {
    this.entries = new Map(); // key = `${domain}|${name}`
  }

  clear() {
    this.entries.clear();
  }

  set(name, value, domain, { hostOnly = false, path = '/' } = {}) {
    const n = String(name || '').trim();
    if (!n) return;
    const d = policy.lowerHost(domain).replace(/^\./, '');
    if (!d) return;
    const effectiveHostOnly = !!hostOnly || !isDomainValidForCookieScope(d);
    const key = `${d}|${n.toLowerCase()}`;
    this.entries.set(key, { name: n, value: String(value ?? ''), domain: d, hostOnly: effectiveHostOnly, path });
  }

  seedRoot(cookies, rootDomain) {
    const root = policy.lowerHost(rootDomain).replace(/^\./, '');
    for (const c of Array.isArray(cookies) ? cookies : []) {
      if (!c || !c.name) continue;
      const d = c.domain ? policy.lowerHost(c.domain).replace(/^\./, '') : root;
      const target = d && (d === root || d.endsWith('.' + root)) ? d : root;
      const hostOnly = c.domain ? !String(c.domain).startsWith('.') && d !== root : false;
      this.set(c.name, c.value, target, { hostOnly });
    }
  }

  ingestSetCookie(headers, requestHost) {
    const raw = Array.isArray(headers) ? headers : (headers && (headers['set-cookie'] || headers['Set-Cookie']));
    if (!raw) return;
    const list = Array.isArray(raw) ? raw : [raw];
    const reqHost = policy.lowerHost(requestHost);
    for (const line of list) {
      const parts = String(line || '').split(';').map(s => s.trim()).filter(Boolean);
      if (!parts.length) continue;
      const eq = parts[0].indexOf('=');
      if (eq <= 0) continue;
      const name = parts[0].slice(0, eq).trim();
      const value = parts[0].slice(eq + 1);
      let domain = reqHost;
      let hostOnly = true;
      let expired = false;
      let rejected = false;
      for (const attr of parts.slice(1)) {
        const ae = attr.indexOf('=');
        const k = (ae >= 0 ? attr.slice(0, ae) : attr).trim().toLowerCase();
        const v = ae >= 0 ? attr.slice(ae + 1).trim() : '';
        if (k === 'domain' && v) {
          const clean = policy.lowerHost(v).replace(/^\./, '');
          // RFC 6265 防跨站与顶级公共后缀 Cookie 注入：无点号（如 Domain=com）或不匹配请求主机时整条丢弃
          if (!isDomainValidForCookieScope(clean) || net.isIP(clean.replace(/^\[|\]$/g, ''))) {
            rejected = true;
            break;
          }
          if (reqHost === clean || reqHost.endsWith('.' + clean)) {
            domain = clean;
            hostOnly = false;
          } else {
            rejected = true;
            break;
          }
        } else if (k === 'max-age' && Number(v) <= 0) {
          expired = true;
        }
      }
      if (rejected) continue;
      if (expired) {
        this.entries.delete(`${domain}|${name.toLowerCase()}`);
      } else {
        this.set(name, value, domain, { hostOnly });
      }
    }
  }

  matchesHost(entry, hostname) {
    const h = policy.lowerHost(hostname);
    if (!h) return false;
    if (entry.hostOnly) return h === entry.domain;
    return h === entry.domain || h.endsWith('.' + entry.domain);
  }

  forHost(hostname) {
    // 域桶优先写入，主机桶覆盖同名（与浏览器一致）
    const byName = new Map();
    const list = [...this.entries.values()].filter(e => this.matchesHost(e, hostname));
    list.sort((a, b) => Number(a.hostOnly) - Number(b.hostOnly) || a.domain.length - b.domain.length);
    for (const e of list) byName.set(e.name, e.value);
    return [...byName.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  get(name, hostname = '') {
    const target = String(name || '').toLowerCase();
    let best = null;
    for (const e of this.entries.values()) {
      if (e.name.toLowerCase() !== target) continue;
      if (hostname && !this.matchesHost(e, hostname)) continue;
      if (!best || e.domain.length > best.domain.length || (e.hostOnly && !best.hostOnly)) best = e;
    }
    return best ? best.value : '';
  }

  hasAnySsoCookie() {
    for (const e of this.entries.values()) {
      if (SSO_COOKIE_NAMES.has(e.name.toLowerCase()) && e.value) return true;
    }
    return false;
  }
}

let systemCaMerged = false;
function ensureSystemCaForWs() {
  if (systemCaMerged) return;
  systemCaMerged = true;
  try {
    if (typeof tls.getCACertificates === 'function' && typeof tls.setDefaultCACertificates === 'function') {
      const merged = [...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])];
      tls.setDefaultCACertificates(merged);
    }
  } catch { /* 保持默认根证书 */ }
}

function buildSystemCa() {
  try {
    if (typeof tls.getCACertificates === 'function') {
      return [...new Set([...tls.rootCertificates, ...tls.getCACertificates('system')])];
    }
  } catch { /* 回退 Node 默认根证书 */ }
  return undefined;
}

// 严格按 '&' 与首个 '=' 切分 SPES5 表单响应，绝不用 URLSearchParams（避免 Base64 中的 '+' 被破坏成空格）。
function parseRawFormPairs(body) {
  const out = {};
  for (const part of String(body || '').split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1);
    if (k && !['__proto__', 'constructor', 'prototype'].includes(k)) out[k] = v;
  }
  return out;
}

function defaultTcpProbe(port, { host = '127.0.0.1', timeoutMs = SPES_TCP_TIMEOUT_MS, signal = null } = {}) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    let done = false;
    const onAbort = () => finish(false);
    const finish = ok => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      try { sock.destroy(); } catch { /* 已关 */ }
      resolve(ok);
    };
    const sock = net.createConnection({ host, port });
    signal?.addEventListener('abort', onAbort, { once: true });
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

function buildW(fileId, md5, linkCode) {
  let w = `_w_appid=${APP_ID}&_w_third_appid=${THIRD_APP_ID}&_w_third_file_id=${encodeURIComponent(fileId)}`
    + `&file_id=${encodeURIComponent(fileId)}&route_key=&_w_md5=${encodeURIComponent(md5 || DEFAULT_MD5)}`;
  if (linkCode) w += `&_w_link_code=${encodeURIComponent(linkCode)}`;
  return w + '&_w_open_type=edit&lang=zh-CN&_w_siteId=2&_w_tokentype=1';
}

function isAuthExpiredError(err) {
  if (!err) return false;
  if (err instanceof OneboxAuthError || err.authExpired) return true;
  const msg = String(err.message || err);
  return /SessionDeleted|cookie expired|token illegal|Unauthorized|\b401\b|空间 API 30[12]|authfor/i.test(msg);
}

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function normalizeNode(item, oneboxOrigin) {
  const isFolder = item.type === 0;
  const name = String(item.name || '');
  const dot = name.lastIndexOf('.');
  const ext = !isFolder && dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  let url = '';
  const linkCode = item.linkCode || item.shareCode || item.viewCode || '';
  if (typeof item.url === 'string' && item.url.startsWith(oneboxOrigin + '/')) {
    url = item.url;
  } else if (linkCode && /^[A-Za-z0-9_-]{6,80}$/.test(String(linkCode))) {
    url = `${oneboxOrigin}/v/${linkCode}`;
  } else if (item.id !== undefined && item.id !== null) {
    url = `${oneboxOrigin}/#/files?parentId=${encodeURIComponent(String(item.parentId ?? 0))}&nodeId=${encodeURIComponent(String(item.id))}`;
  }
  return {
    id: item.id,
    name,
    type: isFolder ? 'folder' : (ext || 'file'),
    size: Number(item.size) || 0,
    parentId: item.parentId ?? 0,
    updatedAt: item.modifiedAt ? new Date(item.modifiedAt).toISOString() : (item.updatedAt || null),
    url,
  };
}

class OneboxClient {
  constructor({
    domain = () => '',
    center = () => null,
    cookieProvider = null,
    tcpProbe = defaultTcpProbe,
    WebSocketImpl = null,
    spesPorts = [18080, 63735],
    spesHost = '127.0.0.1',
    spesScheme = 'https',
    endpoints = null,
    allowTestOrigins = false,
    authTtlMs = AUTH_TTL_MS,
    httpTimeoutMs = HTTP_TIMEOUT_MS,
    wsTimeoutMs = WS_TIMEOUT_MS,
    maxResponseBytes = MAX_HTTP_RESPONSE_BYTES,
    now = () => Date.now(),
  } = {}) {
    this.domainFn = typeof domain === 'function' ? domain : () => String(domain || '');
    this.centerFn = typeof center === 'function' ? center : () => center;
    this.cookieProvider = typeof cookieProvider === 'function' ? cookieProvider : null;
    this.tcpProbe = tcpProbe;
    this.WebSocketImpl = WebSocketImpl || globalThis.WebSocket;
    this.spesPorts = Array.isArray(spesPorts) ? spesPorts : [18080, 63735];
    this.spesHost = spesHost;
    this.spesScheme = spesScheme;
    this.allowTestOrigins = allowTestOrigins === true;
    this.testEndpoints = this.allowTestOrigins && endpoints ? endpoints : null;
    this.authTtlMs = authTtlMs;
    this.httpTimeoutMs = httpTimeoutMs;
    this.wsTimeoutMs = wsTimeoutMs;
    this.maxResponseBytes = maxResponseBytes;
    this.now = now;

    // 远端严格使用系统 CA 校验；仅本地回环 SPES5 放行自签证书。
    this._remoteHttpsAgent = new https.Agent({ ca: buildSystemCa(), rejectUnauthorized: true, keepAlive: true });
    this._spesLoopbackAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: false });

    // 纯内存认证态（不落盘、不存密码）
    this._auth = null; // { jar, csrfToken, xUserToken, ownerId, via, at }
  }

  close() {
    this.clearAuth();
    try { this._remoteHttpsAgent.destroy(); } catch { /* 已关 */ }
    try { this._spesLoopbackAgent.destroy(); } catch { /* 已关 */ }
  }

  clearAuth() {
    if (this._auth?.jar) this._auth.jar.clear();
    this._auth = null;
  }

  resolveEnv() {
    const rawDomain = this.domainFn() || '';
    const hosts = policy.hostsForDomain(rawDomain);
    if (!hosts && !this.testEndpoints) {
      throw new OneboxAuthError('尚未识别到公司域名：请先在 HUB-H 中完成一次 W3 登录或域名识别', { needsLogin: false, code: 'no-domain' });
    }
    const oneboxOrigin = this.testEndpoints?.oneboxOrigin || `https://${hosts.onebox}`;
    const webofficeOrigin = this.testEndpoints?.webofficeOrigin || `https://${hosts.weboffice}`;
    const webofficeWsOrigin = this.testEndpoints?.webofficeWsOrigin || webofficeOrigin.replace(/^http/i, 'ws');
    const loginOrigin = this.testEndpoints?.loginOrigin || `https://${hosts.login}`;
    const allowedHosts = new Set([
      new URL(oneboxOrigin).hostname.toLowerCase(),
      new URL(webofficeOrigin).hostname.toLowerCase(),
      new URL(loginOrigin).hostname.toLowerCase(),
    ]);
    if (hosts) {
      allowedHosts.add(hosts.onebox);
      allowedHosts.add(hosts.weboffice);
      allowedHosts.add(hosts.login);
      allowedHosts.add(hosts.w3);
    }
    const cookieRoot = this.testEndpoints ? new URL(oneboxOrigin).hostname.toLowerCase() : hosts.domain;
    return {
      domain: hosts?.domain || new URL(oneboxOrigin).hostname.toLowerCase(),
      cookieRoot,
      hosts,
      oneboxOrigin,
      webofficeOrigin,
      webofficeWsOrigin,
      loginOrigin,
      allowedHosts,
    };
  }

  // 底层受控 HTTP/HTTPS 请求（远端严校证书，仅本地 SPES5 回环允许自签；支持 AbortSignal、总时长硬超时与响应体字节上限）。
  _rawRequest(rawUrl, { method = 'GET', headers = {}, body = null, timeoutMs = this.httpTimeoutMs, loopbackSpes = false, signal = null } = {}) {
    if (signal?.aborted) return Promise.reject(makeAbortError(signal.reason));
    return new Promise((resolve, reject) => {
      let u;
      try { u = new URL(rawUrl); } catch { reject(new Error('无效请求地址')); return; }
      const isHttps = u.protocol === 'https:';
      if (!isHttps && !this.allowTestOrigins && !loopbackSpes) {
        reject(new Error('仅允许使用 HTTPS 访问 OneBox 接口'));
        return;
      }
      const mod = isHttps ? https : http;
      const payload = body === null || body === undefined ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
      const reqHeaders = {
        'User-Agent': UA,
        ...headers,
        ...(payload ? { 'Content-Length': payload.length } : {}),
      };
      const opts = {
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      };
      if (isHttps) {
        if (loopbackSpes) {
          const h = u.hostname.toLowerCase();
          if (h !== 'localhost' && h !== '127.0.0.1') {
            reject(new Error('SPES5 自签放行仅限本地回环地址'));
            return;
          }
          opts.agent = this._spesLoopbackAgent;
        } else {
          opts.agent = this._remoteHttpsAgent;
        }
      }

      let settled = false;
      let totalTimer = null;
      let req = null;
      const cleanup = () => {
        if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
        signal?.removeEventListener('abort', onAbort);
      };
      const doneResolve = val => { if (settled) return; settled = true; cleanup(); resolve(val); };
      const doneReject = err => { if (settled) return; settled = true; cleanup(); reject(err); };
      const onAbort = () => {
        const err = makeAbortError(signal?.reason);
        try { req?.destroy(err); } catch { /* 已关 */ }
        doneReject(err);
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      if (timeoutMs > 0) {
        totalTimer = setTimeout(() => {
          const err = makeTimeoutError('HTTP 请求总时长超时');
          try { req?.destroy(err); } catch { /* 已关 */ }
          doneReject(err);
        }, timeoutMs);
        totalTimer.unref?.();
      }

      req = mod.request(u, opts, res => {
        const chunks = [];
        let totalBytes = 0;
        res.on('error', doneReject);
        res.on('data', c => {
          if (settled) return;
          totalBytes += c.length;
          if (totalBytes > this.maxResponseBytes) {
            const err = new Error(`HTTP 响应体超过上限（${this.maxResponseBytes} 字节）`);
            doneReject(err);
            try { res.destroy(); } catch { /* 已关 */ }
            try { req.destroy(); } catch { /* 已关 */ }
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => doneResolve({
          status: res.statusCode || 0,
          headers: res.headers || {},
          body: Buffer.concat(chunks),
          url: rawUrl,
        }));
      });
      req.on('timeout', () => {
        const err = makeTimeoutError('HTTP 请求空闲超时');
        doneReject(err);
        try { req.destroy(); } catch { /* 已关 */ }
      });
      req.on('error', doneReject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  // 携带内存 Cookie Jar 发起请求，手动安全跟跳（绝不把 Cookie 发到非白名单域名）。
  async _jarRequest(jar, rawUrl, { method = 'GET', headers = {}, body = null, followRedirects = true, allowedHosts, timeoutMs = this.httpTimeoutMs, signal = null } = {}) {
    let curUrl = rawUrl;
    let curMethod = method;
    let curBody = body;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (signal?.aborted) throw makeAbortError(signal.reason);
      const u = new URL(curUrl);
      const cookie = jar.forHost(u.hostname);
      const reqHeaders = { ...headers, ...(cookie ? { Cookie: cookie } : {}) };
      const res = await this._rawRequest(curUrl, { method: curMethod, headers: reqHeaders, body: curBody, timeoutMs, signal });
      jar.ingestSetCookie(res.headers, u.hostname);
      if (!followRedirects || ![301, 302, 303, 307, 308].includes(res.status) || !res.headers.location) {
        return res;
      }
      const nextUrl = new URL(res.headers.location, curUrl).toString();
      const check = policy.checkRedirectTarget(nextUrl, allowedHosts, { insecureTest: this.allowTestOrigins });
      if (!check.ok) {
        throw new Error(check.message);
      }
      curUrl = check.url;
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && curMethod === 'POST')) {
        curMethod = 'GET';
        curBody = null;
      }
    }
    throw new Error('HTTP 重定向次数过多');
  }

  // ---------- 鉴权第 1 层：SPES5 纯 HTTP 四步免密（< 1.5s，零浏览器） ----------
  async _trySpesLogin(env, signal = null) {
    if (signal?.aborted) throw makeAbortError(signal.reason);
    const probes = await Promise.all(this.spesPorts.map(async port => ({
      port,
      online: await this.tcpProbe(port, { host: this.spesHost, timeoutMs: SPES_TCP_TIMEOUT_MS, signal }).catch(() => false),
    })));
    if (signal?.aborted) throw makeAbortError(signal.reason);
    const onlinePorts = new Set(probes.filter(p => p.online).map(p => p.port));
    if (onlinePorts.size === 0) return null;

    const jar = new MemoryCookieJar();
    let targetUrl = env.oneboxOrigin + '/';
    const loginOriginHeader = env.hosts ? `https://${env.hosts.login}` : env.loginOrigin;

    // Step 0: 优先经 OneBox /login/authforword 跟跳到 login1，以提取业务 x_app_id 与 redirect；未跳到登录页时回退直访 login1
    let s0 = await this._jarRequest(jar, `${env.oneboxOrigin}/login/authforword`, {
      followRedirects: true,
      allowedHosts: env.allowedHosts,
      headers: { Accept: 'text/html,application/xhtml+xml' },
      timeoutMs: 8000,
      signal,
    }).catch(() => null);
    let landedLogin = false;
    try {
      if (s0 && s0.status === 200) {
        const u0 = new URL(s0.url);
        if (u0.pathname.includes('/login1')) landedLogin = true;
      }
    } catch { landedLogin = false; }
    if (!landedLogin) {
      s0 = await this._jarRequest(jar, `${env.loginOrigin}/login1/?redirect=${encodeURIComponent(targetUrl)}`, {
        followRedirects: true,
        allowedHosts: env.allowedHosts,
        headers: { Accept: 'text/html,application/xhtml+xml' },
        timeoutMs: 8000,
        signal,
      });
    }
    let appId = '';
    try {
      const u0 = new URL(s0.url);
      appId = u0.searchParams.get('x_app_id') || '';
      const redParam = u0.searchParams.get('redirect') || '';
      if (redParam) {
        const redCheck = policy.checkRedirectTarget(redParam, env.allowedHosts, { insecureTest: this.allowTestOrigins });
        if (redCheck.ok) targetUrl = redCheck.url;
      }
    } catch { appId = ''; }

    // Step 1: 拉取挑战参数（certificate, stimeStamp, random, spesMode）
    const s1 = await this._jarRequest(
      jar,
      `${env.loginOrigin}/login1/rest/hwidcenter/spes-info?_t=${this.now()}&x_app_id=${encodeURIComponent(appId)}`,
      {
        followRedirects: false,
        allowedHosts: env.allowedHosts,
        headers: { Accept: 'application/json', Referer: `${loginOriginHeader}/login1/` },
        timeoutMs: 8000,
        signal,
      }
    );
    if (s1.status !== 200) return null;
    let infoJson;
    try { infoJson = JSON.parse(s1.body.toString('utf8')); } catch { return null; }
    const info = infoJson?.result || infoJson;
    if (!info || info.spesLoginSwitch !== 'on' || ['1', '2'].includes(String(info.spesLogoutFlg || ''))) return null;
    if (!info.certificate || !info.stimeStamp || !info.random) return null;

    // Step 2: 调本机 SPES5 签名（严格带 Origin + Referer 双头，优先 /getSpesInfo v3，sTimeStamp 大写 T）
    const p0 = this.spesPorts[0];
    const p1 = this.spesPorts[1];
    const candidates = [];
    if (p0 && onlinePorts.has(p0)) candidates.push([p0, 'getSpesInfo', 'v3']);
    if (p1 && onlinePorts.has(p1)) candidates.push([p1, 'getSpesInfo', 'v3']);
    if (p0 && onlinePorts.has(p0)) candidates.push([p0, 'getSpesInfo', 'v1']);
    if (p1 && onlinePorts.has(p1)) candidates.push([p1, 'getDeviceAuthInfo', 'v1']);
    if (p0 && onlinePorts.has(p0)) candidates.push([p0, 'getDeviceAuthInfo', 'v1']);

    let spesData = null;
    for (const [port, iface, ver] of candidates) {
      if (signal?.aborted) throw makeAbortError(signal.reason);
      const formBody = [
        `version=${encodeURIComponent(ver)}`,
        `certificate=${encodeURIComponent(info.certificate)}`,
        `sTimeStamp=${encodeURIComponent(info.stimeStamp)}`,
        'cTimeStamp=',
        'account=',
      ].join('&');
      const localHost = this.spesScheme === 'https' && this.spesHost === '127.0.0.1' ? 'localhost' : this.spesHost;
      try {
        const res = await this._rawRequest(`${this.spesScheme}://${localHost}:${port}/${iface}`, {
          method: 'POST',
          loopbackSpes: true,
          timeoutMs: SPES_HTTP_TIMEOUT_MS,
          signal,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Origin: loginOriginHeader,
            Referer: `${loginOriginHeader}/`,
          },
          body: formBody,
        });
        if (res.status !== 200) continue;
        const parsed = parseRawFormPairs(res.body.toString('utf8'));
        if (parsed.key && parsed.content && String(parsed.enablePwFree || '').includes('w3login')) {
          spesData = {
            version: parsed.version || ver || 'v1',
            key: parsed.key,
            content: parsed.content,
          };
          break;
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        /* 继续下一候选 */
      }
    }
    if (!spesData) return null;

    // Step 3: 服务端校验设备签名（携带标准 idss_fp 指纹骨架与提取的 x_app_id）
    const fpNow = this.now();
    const fingerPrint = {
      version: '1.7.4',
      cid: typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
      data: { nlg: 'zh-CN', npf: 'Win32' },
      meta: { timeStart: fpNow - 150, time: 15, domFp: 'ready', domFpStart: fpNow - 120, domFpTime: 8 },
    };
    const s3 = await this._jarRequest(
      jar,
      `${env.loginOrigin}/login1/rest/hwidcenter/spes-verify?x_app_id=${encodeURIComponent(appId)}`,
      {
        method: 'POST',
        followRedirects: false,
        allowedHosts: env.allowedHosts,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Origin: loginOriginHeader,
          Referer: `${loginOriginHeader}/`,
        },
        body: JSON.stringify({
          version: spesData.version,
          key: spesData.key,
          content: spesData.content,
          fingerPrint,
          appId,
          random: info.random,
          targetUrl,
        }),
        timeoutMs: 8000,
        signal,
      }
    );
    if (s3.status !== 200) return null;
    let verifyJson;
    try { verifyJson = JSON.parse(s3.body.toString('utf8')); } catch { return null; }
    const vRes = verifyJson?.result || verifyJson;
    if (String(vRes?.code) !== '200' || !vRes?.spesKey) return null;

    // Step 4: 换取 .<domain> SSO Cookie Jar
    const s4 = await this._jarRequest(
      jar,
      `${env.loginOrigin}/login1/rest/hwidcenter/spes-login?x_app_id=${encodeURIComponent(appId)}`,
      {
        method: 'POST',
        followRedirects: false,
        allowedHosts: env.allowedHosts,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Origin: loginOriginHeader,
          Referer: `${loginOriginHeader}/`,
        },
        body: JSON.stringify({
          version: spesData.version,
          key: spesData.key,
          content: spesData.content,
          targetUrl,
          appId,
          spesKey: vRes.spesKey,
          random: info.random,
        }),
        timeoutMs: 8000,
        signal,
      }
    );
    if (s4.status !== 200) return null;
    let loginJson;
    try { loginJson = JSON.parse(s4.body.toString('utf8')); } catch { return null; }
    const lRes = loginJson?.result || loginJson;
    const statusOk = loginJson?.statusCode === 0 || loginJson?.statusText === 0 || loginJson?.statusText === 'SUCCESS'
      || lRes?.statusCode === 0 || lRes?.statusText === 0;
    if (!statusOk || lRes?.bifactor === true) return null;
    if (lRes?.redirect) {
      let resolvedRed = '';
      try { resolvedRed = new URL(lRes.redirect, env.loginOrigin).toString(); } catch { resolvedRed = ''; }
      const redCheck = resolvedRed ? policy.checkRedirectTarget(resolvedRed, env.allowedHosts, { insecureTest: this.allowTestOrigins }) : { ok: false };
      if (redCheck.ok) {
        await this._jarRequest(jar, redCheck.url, { followRedirects: true, allowedHosts: env.allowedHosts, timeoutMs: 8000, signal }).catch(() => {});
      }
    }
    if (!jar.hasAnySsoCookie()) return null;
    return { jar, via: 'spes5' };
  }

  // ---------- 鉴权第 2 层：回退 cookieProvider 或 w3LoginCenter 临时页 ----------
  async _tryCenterFallback(env, signal = null) {
    if (this.cookieProvider) {
      const cookies = await this.cookieProvider({ domain: env.domain, oneboxOrigin: env.oneboxOrigin, signal });
      if (Array.isArray(cookies) && cookies.length) {
        const jar = new MemoryCookieJar();
        jar.seedRoot(cookies, env.cookieRoot);
        return { jar, via: 'cookie-provider' };
      }
      return null;
    }
    const center = this.centerFn();
    if (!center || typeof center.withPage !== 'function') return null;
    const oneboxHost = new URL(env.oneboxOrigin).hostname.toLowerCase();
    const res = await center.withPage({ feature: 'onebox-mcp', signal }, async page => {
      // 直访 /login/authforword 触发登录跳转，避免首屏 SPA 在跳转前误判已落地 oneboxHost
      await page.send('Page.navigate', { url: `${env.oneboxOrigin}/login/authforword` }, 10000);
      const deadline = this.now() + 20000;
      let cookies = [];
      while (this.now() < deadline && !page.closed) {
        if (signal?.aborted) throw makeAbortError(signal.reason);
        const ev = await page.send(
          'Runtime.evaluate',
          { expression: 'JSON.stringify({ h: location.hostname, p: location.pathname })', returnByValue: true },
          4000
        );
        let curHost = '';
        let curPath = '';
        try {
          const parsed = JSON.parse(String(ev?.result?.result?.value || '{}'));
          curHost = policy.lowerHost(parsed.h || '');
          curPath = String(parsed.p || '');
        } catch { /* 等待页面稳定 */ }
        if (curHost === oneboxHost && !curPath.startsWith('/login')) {
          const got = await page.send('Network.getCookies', { urls: [env.oneboxOrigin, env.webofficeOrigin, env.loginOrigin] }, 6000);
          const list = got?.result?.cookies || [];
          const hasAuth = list.some(c => {
            const n = String(c?.name || '').toLowerCase();
            return n === 'wapcsrftoken' || SSO_COOKIE_NAMES.has(n);
          });
          if (hasAuth) {
            cookies = list;
            break;
          }
        }
        await new Promise(r => setTimeout(r, 400));
      }
      if (!cookies.length) return { ok: false, needsLogin: true };
      return { ok: true, cookies };
    });
    if (!res?.ok || !Array.isArray(res.cookies) || !res.cookies.length) return null;
    const jar = new MemoryCookieJar();
    jar.seedRoot(res.cookies, env.cookieRoot);
    return { jar, via: 'w3-center' };
  }

  // ---------- 鉴权第 3 层：OneBox authforword + successinfo 换内存票据 ----------
  async _exchangeOneboxTickets(jar, env, signal = null) {
    const oneboxHost = new URL(env.oneboxOrigin).hostname.toLowerCase();
    // ① 若尚未持有 WAPCSRFTOKEN，则经 /login/authforword（白名单内跟跳）落地业务态收割 WAPCSRFTOKEN
    let csrfToken = jar.get('WAPCSRFTOKEN', oneboxHost);
    let csrfRes = null;
    if (!csrfToken) {
      csrfRes = await this._jarRequest(jar, `${env.oneboxOrigin}/login/authforword`, {
        followRedirects: true,
        allowedHosts: env.allowedHosts,
        headers: { Accept: '*/*' },
        timeoutMs: 10000,
        signal,
      });
      csrfToken = jar.get('WAPCSRFTOKEN', oneboxHost);
    }
    if (!csrfToken && csrfRes && (csrfRes.status === 401 || csrfRes.status === 403)) {
      throw new OneboxAuthError(NEED_LOGIN_MSG);
    }

    // ② GET /loginajax/successinfo 换 realTimeToken → xUserToken
    const xutRes = await this._jarRequest(jar, `${env.oneboxOrigin}/loginajax/successinfo?${this.now()}`, {
      followRedirects: false,
      allowedHosts: env.allowedHosts,
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        ...(csrfToken ? { Csrftoken: csrfToken } : {}),
      },
      timeoutMs: 10000,
      signal,
    });
    if (!csrfToken) csrfToken = jar.get('WAPCSRFTOKEN', oneboxHost);
    let realTimeToken = '';
    if (xutRes.status === 200) {
      try {
        const j = JSON.parse(xutRes.body.toString('utf8'));
        realTimeToken = String(j?.data?.userPermission?.parameter?.realTimeToken || '');
      } catch { realTimeToken = ''; }
    }
    let xUserToken = '';
    if (realTimeToken) {
      xUserToken = JSON.stringify({ xUserToken: Buffer.from(realTimeToken, 'utf8').toString('base64') });
      const webofficeHost = new URL(env.webofficeOrigin).hostname.toLowerCase();
      jar.set(`${APP_ID}_token`, xUserToken, webofficeHost, { hostOnly: false });
      jar.set('realTimeToken', realTimeToken, env.domain, { hostOnly: false });
    } else {
      xUserToken = jar.get(`${APP_ID}_token`);
    }

    if (!csrfToken || !xUserToken) {
      throw new OneboxAuthError(NEED_LOGIN_MSG);
    }
    return { csrfToken, xUserToken };
  }

  async ensureAuth({ forceRefresh = false, signal = null } = {}) {
    if (signal?.aborted) throw makeAbortError(signal.reason);
    const env = this.resolveEnv();
    if (!forceRefresh && this._auth && (this.now() - this._auth.at) < this.authTtlMs) {
      return { ...this._auth, env };
    }
    this.clearAuth();

    let session = null;
    try { session = await this._trySpesLogin(env, signal); } catch (err) {
      if (isAbortOrTimeout(err) && signal?.aborted) throw err;
      session = null;
    }
    if (!session) {
      if (signal?.aborted) throw makeAbortError(signal.reason);
      try { session = await this._tryCenterFallback(env, signal); } catch (err) {
        if (isAbortOrTimeout(err) && signal?.aborted) throw err;
        session = null;
      }
    }
    if (!session) {
      throw new OneboxAuthError(NEED_LOGIN_MSG);
    }

    const tickets = await this._exchangeOneboxTickets(session.jar, env, signal);
    this._auth = {
      jar: session.jar,
      csrfToken: tickets.csrfToken,
      xUserToken: tickets.xUserToken,
      ownerId: '',
      via: session.via,
      at: this.now(),
    };
    return { ...this._auth, env };
  }

  // 鉴权过期自动刷新并重试 1 次（中止/超时绝不重试）。
  async withAuthRetry(fn, { signal = null } = {}) {
    let auth = await this.ensureAuth({ forceRefresh: false, signal });
    try {
      return await fn(auth);
    } catch (err) {
      if (isAbortOrTimeout(err) || signal?.aborted || !isAuthExpiredError(err)) throw err;
      auth = await this.ensureAuth({ forceRefresh: true, signal });
      return await fn(auth);
    }
  }

  // ---------- 文档解析与 WebOffice HTTP / WS 操作 ----------

  async resolveDocument(auth, docId, linkCodeHint = null, signal = null) {
    const { env, jar } = auth;
    const pageUrl = `${env.oneboxOrigin}/v/${encodeURIComponent(docId)}?type=1`;
    const res = await this._jarRequest(jar, pageUrl, {
      followRedirects: false,
      allowedHosts: env.allowedHosts,
      headers: { Accept: 'text/html,application/xhtml+xml' },
      signal,
    });
    if (res.status === 301 || res.status === 302 || res.status === 401 || res.status === 403) {
      const err = new OneboxAuthError(NEED_LOGIN_MSG);
      err.authExpired = true;
      throw err;
    }
    if (res.status !== 200) {
      throw new Error(`OneBox 文档页访问失败（HTTP ${res.status}）`);
    }
    const html = res.body.toString('utf8');
    const titleMatch = html.match(/<title[^>]*>([^<]{1,200})<\/title>/i);
    const title = titleMatch ? titleMatch[1].trim() : '';
    const tm = html.match(/weboffice\/office\/([swp])\/(\d+_\d+)/);
    const officeType = tm ? tm[1] : 's';
    const openType = OFFICE_TYPE_MAP[officeType] || 'et';
    const lc = html.match(/_w_link_code=([a-f0-9]{16,64})/i) || html.match(/var\s+linkCode\s*=\s*'([a-f0-9]{16,64})'/i);
    const linkCode = (lc && lc[1]) || linkCodeHint || null;

    const fullMatch = html.match(/weboffice\/office\/[swp]\/?(\d+_\d+)[^"']*?_w_md5=([a-f0-9]{32})/i);
    if (fullMatch) {
      return { fileId: fullMatch[1], md5: fullMatch[2], officeType, openType, linkCode, title };
    }
    const fid = html.match(/var\s+fileId\s*=\s*'(\d+)'/);
    const oid = html.match(/var\s+ownerId\s*=\s*'(\d+)'/);
    const md5 = html.match(/_w_md5=([a-f0-9]{32})/i);
    if (fid && oid) {
      return { fileId: `${oid[1]}_${fid[1]}`, md5: md5 ? md5[1] : null, officeType, openType, linkCode, title };
    }
    throw new Error('未能从文档页提取文件标识（可能无权限或链接不是在线文档）');
  }

  async openOffice(auth, { fileId, md5, linkCode, openType, readonly = false, signal = null }) {
    const { env, jar, xUserToken } = auth;
    const connid = crypto.randomBytes(16).toString('hex');
    const W = buildW(fileId, md5, linkCode);
    const url = `${env.webofficeOrigin}/weboffice/api/v3/office/file/${encodeURIComponent(fileId)}/open/${encodeURIComponent(openType)}`;
    const res = await this._jarRequest(jar, url, {
      method: 'POST',
      followRedirects: false,
      allowedHosts: env.allowedHosts,
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        'x-user-token': xUserToken,
        'x-app-id': APP_ID,
        'x-user-query': W,
        Origin: env.webofficeOrigin,
        Referer: env.webofficeOrigin + '/',
      },
      body: JSON.stringify({
        connid,
        args: { password: '', readonly: !!readonly, modifyPassword: '', sync: true, startVersion: 0, endVersion: 0 },
        ex_args: {},
        group: GROUP,
      }),
      signal,
    });
    if (res.status === 401) {
      const err = new OneboxAuthError(NEED_LOGIN_MSG);
      err.authExpired = true;
      throw err;
    }
    if (res.status !== 200) {
      const text = res.body.toString('utf8').slice(0, 240);
      if (/20010/.test(text)) {
        throw new Error('没有该文档的访问或编辑权限（errno 20010）：请确认当前账号在浏览器里可以正常打开/编辑此文档');
      }
      if (/SessionDeleted|token illegal|Unauthorized/i.test(text)) {
        const err = new OneboxAuthError(NEED_LOGIN_MSG);
        err.authExpired = true;
        throw err;
      }
      throw new Error(`打开在线文档失败（HTTP ${res.status}）`);
    }
    return { initBuf: res.body, connid, W };
  }

  async getWsToken(auth, { fileId, connid, W, openType, signal = null }) {
    const { env, jar, xUserToken } = auth;
    const url = `${env.webofficeOrigin}/weboffice/api/v3/office/session/${encodeURIComponent(fileId)}/${encodeURIComponent(openType)}?first`;
    const res = await this._jarRequest(jar, url, {
      method: 'POST',
      followRedirects: false,
      allowedHosts: env.allowedHosts,
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        'x-user-token': xUserToken,
        'x-app-id': APP_ID,
        'x-user-query': W,
        Origin: env.webofficeOrigin,
        Referer: env.webofficeOrigin + '/',
      },
      body: JSON.stringify({ token: xUserToken, group: GROUP, connid, fileid: '', front_ver: '' }),
      signal,
    });
    if (res.status === 401 || res.status === 403) {
      const err = new OneboxAuthError(NEED_LOGIN_MSG);
      err.authExpired = true;
      throw err;
    }
    if (res.status !== 200) throw new Error(`获取 WebSocket 会话令牌失败（HTTP ${res.status}）`);
    const j = JSON.parse(res.body.toString('utf8'));
    if (!j || !j.token) throw new Error('服务端未返回 WebSocket 会话令牌');
    return j.token;
  }

  async openWsSession(auth, { fileId, connid, W, openType, info, readonly = false, signal = null }) {
    if (signal?.aborted) throw makeAbortError(signal.reason);
    const wsToken = await this.getWsToken(auth, { fileId, connid, W, openType, signal });
    if (signal?.aborted) throw makeAbortError(signal.reason);
    const WS = this.WebSocketImpl;
    if (typeof WS !== 'function') throw new Error('当前 Node 运行时不支持内置 WebSocket（需 Node >= 22）');
    const wsUrl = `${auth.env.webofficeWsOrigin}/weboffice/websocket/v2?${W}&office_type=${encodeURIComponent(openType)}`;
    // wss 连接前合并 Windows 系统企业根证书到默认信任池，保证内置 WebSocket 信任企业 CA
    if (wsUrl.startsWith('wss:')) ensureSystemCaForWs();
    const cookie = auth.jar.forHost(new URL(auth.env.webofficeOrigin).hostname);
    // Node 22/24 undici WebSocket 通过第二参数对象同时传 protocols 与 headers（含 Origin）
    const ws = new WS(wsUrl, {
      protocols: [wsToken],
      headers: { Origin: auth.env.webofficeOrigin, ...(cookie ? { Cookie: cookie } : {}) },
    });
    const pendingAcks = new Map();
    let closed = false;
    let opened = false;
    let seq = 1;
    let handshakeReject = null;
    let handshakeTimer = null;

    const failAllPending = err => {
      for (const [k, p] of pendingAcks) {
        clearTimeout(p.timer);
        pendingAcks.delete(k);
        p.reject(err);
      }
    };

    const onSignalAbort = () => {
      const err = makeAbortError(signal?.reason);
      closed = true;
      if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
      if (!opened && handshakeReject) {
        const rej = handshakeReject;
        handshakeReject = null;
        rej(err);
      }
      failAllPending(err);
      try { ws.close(); } catch { /* 已关 */ }
    };
    signal?.addEventListener('abort', onSignalAbort, { once: true });

    const decodeIncoming = async raw => {
      if (typeof raw === 'string') return { isBinary: false, data: raw };
      if (raw instanceof ArrayBuffer) return { isBinary: true, data: new Uint8Array(raw) };
      if (ArrayBuffer.isView(raw)) return { isBinary: true, data: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) };
      if (raw && typeof raw.arrayBuffer === 'function') {
        const ab = await raw.arrayBuffer();
        return { isBinary: true, data: new Uint8Array(ab) };
      }
      return { isBinary: false, data: String(raw || '') };
    };

    try {
      await new Promise((resolve, reject) => {
        if (signal?.aborted) { reject(makeAbortError(signal.reason)); return; }
        handshakeReject = reject;
        handshakeTimer = setTimeout(() => {
          handshakeTimer = null;
          handshakeReject = null;
          try { ws.close(); } catch { /* 已关 */ }
          reject(makeTimeoutError('WebSocket 连接或握手超时'));
        }, this.wsTimeoutMs);

        ws.onopen = () => {
          if (closed || signal?.aborted) { try { ws.close(); } catch { /* 已关 */ } return; }
          ws.send(JSON.stringify({
            cmd: 'session.open',
            seq: 0,
            args: {
              connid,
              open_args: {
                password: '', readonly: !!readonly, modifyPassword: '', sync: true,
                dateRange: 'today', startVersion: 0, endVersion: 0, disableCalc: false, passwordLevel: 0,
              },
            },
          }));
        };

        ws.onmessage = async event => {
          let msg;
          try { msg = await decodeIncoming(event.data); } catch { return; }
          if (!opened) {
            if (!msg.isBinary && msg.data.includes('session.open')) {
              opened = true;
              handshakeReject = null;
              if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
              resolve();
            }
            return;
          }
          if (!msg.isBinary) {
            if (!msg.data.includes('"event":"ack"') && !msg.data.includes('"event": "ack"')) return;
            try {
              const ack = JSON.parse(msg.data);
              const p = pendingAcks.get(ack.sequence);
              if (!p) return;
              clearTimeout(p.timer);
              pendingAcks.delete(ack.sequence);
              const hasErr = ack.result && ack.result.error === true;
              p.resolve({
                ok: !hasErr,
                error: hasErr ? `errno:${ack.result.errno} ${ack.result.reason || ''}`.trim() : 'none',
                result: ack.result || null,
              });
            } catch { /* 忽略非 ack 文本帧 */ }
            return;
          }
          try {
            const top = codec.decodeFrame(msg.data);
            if (top.event !== 'ack') return;
            const p = pendingAcks.get(top.sequence);
            if (!p) return;
            clearTimeout(p.timer);
            pendingAcks.delete(top.sequence);
            const r = top.result && top.result.byteLength ? codec.decodeFrame(top.result) : null;
            const hasErr = !!(r && r.error === true);
            p.resolve({
              ok: !hasErr,
              error: hasErr ? `errno:${r.errno} ${r.reason || ''}`.trim() : 'none',
              denyType: (r && r.denyType) || 'noDeny',
              result: r,
            });
          } catch { /* 忽略非 ack 二进制广播 */ }
        };

        ws.onerror = () => {
          const err = new Error('WebSocket 连接异常');
          if (!opened) {
            if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
            handshakeReject = null;
            reject(err);
          } else {
            failAllPending(err);
          }
        };

        ws.onclose = () => {
          closed = true;
          if (!opened) {
            if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
            const rej = handshakeReject;
            handshakeReject = null;
            if (rej) rej(new Error('WebSocket 握手前已关闭'));
          } else {
            failAllPending(new Error('WebSocket 连接已断开'));
          }
        };
      });
    } catch (err) {
      signal?.removeEventListener('abort', onSignalAbort);
      try { ws.close(); } catch { /* 已关 */ }
      throw err;
    }

    const sendFrameAndWait = (frameSeq, frameBuf) => new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(makeAbortError(signal.reason)); return; }
      if (closed) { reject(new Error('WebSocket 连接已关闭')); return; }
      const timer = setTimeout(() => {
        pendingAcks.delete(frameSeq);
        reject(makeTimeoutError(`WebSocket 命令超时（seq=${frameSeq}）`));
      }, this.wsTimeoutMs);
      pendingAcks.set(frameSeq, { resolve, reject, timer });
      ws.send(frameBuf);
    });

    return {
      info,
      async exec(commands) {
        if (signal?.aborted) throw makeAbortError(signal.reason);
        const curSeq = seq++;
        const frame = codec.buildWorkbookExecFrame({
          sheetOid: info.sheetOid,
          sheetIdx: info.sheetIdx,
          sheetName: info.sheetName,
          seq: curSeq,
          commands,
          dataVer: info.dataVer,
          taskVer: info.taskVer,
          reachVer: info.dataVer,
          fmlaResVer: info.fmlaResVer || info.dataVer,
        });
        const r = await sendFrameAndWait(curSeq, frame);
        if (r?.result?.versions?.[0]) {
          const v = r.result.versions[0];
          if (v.dataVer !== undefined) info.dataVer = v.dataVer;
          if (v.taskVer !== undefined) info.taskVer = v.taskVer;
        }
        return r;
      },
      async query(queryArgs) {
        if (signal?.aborted) throw makeAbortError(signal.reason);
        const curSeq = seq++;
        const frame = codec.buildWorkbookQueryFrame(curSeq, queryArgs);
        return sendFrameAndWait(curSeq, frame);
      },
      close() {
        closed = true;
        signal?.removeEventListener('abort', onSignalAbort);
        failAllPending(new Error('会话已关闭'));
        try { ws.close(); } catch { /* 已关 */ }
      },
    };
  }

  async _lazyEnsureLoaded(wsSess, info, row, col, signal = null) {
    if (signal?.aborted) throw makeAbortError(signal.reason);
    const oid = info.sheetOid;
    let dv = info.dataVer || 0;
    const covers = res => codec.blockCellAt(codec.fillBlocks(res), row, col).covered;
    const r1 = await wsSess.query(codec.buildLazyBlocksQuery({ sheetOid: oid, activeOid: oid, dataVer: dv, row, col, withLoad: false }));
    if (r1?.result && covers(r1.result)) return r1.result;
    if (r1?.result?.curDataVer > 0) dv = r1.result.curDataVer;
    if (signal?.aborted) throw makeAbortError(signal.reason);
    await wsSess.query(codec.buildLazyBlocksQuery({ sheetOid: oid, activeOid: oid, dataVer: dv, row, col, withLoad: true }));
    if (signal?.aborted) throw makeAbortError(signal.reason);
    const r3 = await wsSess.query(codec.buildLazyBlocksQuery({ sheetOid: oid, activeOid: oid, dataVer: dv, row, col, withLoad: false }));
    return r3?.result || null;
  }

  async _collectSheetBlocks(wsSess, info, { maxScanRow = 50000, emptyStreakLimit = 4, signal = null } = {}) {
    const map = new Map();
    let maxRowSeen = -1;
    let maxColSeen = -1;
    let emptyStreak = 0;
    for (let r = 0; r <= maxScanRow; r += 64) {
      if (signal?.aborted) throw makeAbortError(signal.reason);
      const res = await this._lazyEnsureLoaded(wsSess, info, r, 0, signal);
      if (res?.curDataVer > 0) info.dataVer = res.curDataVer;
      const blocks = codec.fillBlocks(res);
      if (!blocks.length) break;
      let found = false;
      for (const b of blocks) {
        const key = `${b.topRow ?? 0}:${b.leftCol ?? 0}`;
        if (!map.has(key)) map.set(key, b);
        codec.forEachBlockCell([b], (rr, cc, cell) => {
          if (codec.cellText(cell) !== '') {
            found = true;
            if (rr > maxRowSeen) maxRowSeen = rr;
            if (cc > maxColSeen) maxColSeen = cc;
          }
        });
      }
      if (!found) {
        emptyStreak += 1;
        if (emptyStreak >= emptyStreakLimit) break;
      } else {
        emptyStreak = 0;
      }
    }
    return { blocks: [...map.values()], maxRow: maxRowSeen, maxCol: maxColSeen };
  }

  // ---------- 工具 1：onebox_read（只读，支持 xls/xlsx、doc/docx、ppt/pptx） ----------
  async readDocument({ docId, url, linkCode = null, sheet = '', range = '', signal = null }) {
    const parsedRange = range ? policy.parseRange(range) : null;
    return this.withAuthRetry(async auth => {
      const meta = await this.resolveDocument(auth, docId, linkCode, signal);
      const opened = await this.openOffice(auth, { ...meta, readonly: true, signal });

      // Word 在线文档
      if (meta.openType === 'word') {
        const decoded = codec.decodeFrame(opened.initBuf);
        const doc = codec.extractDocContent(decoded);
        const clamped = policy.truncateTextByBytes(doc.text, policy.MAX_READ_BYTES);
        return {
          ok: true,
          via: auth.via,
          docType: 'doc',
          openType: 'word',
          title: meta.title || doc.docInfo?.title || '',
          url,
          text: clamped.text,
          totalChars: clamped.totalChars,
          stats: doc.stats,
          truncated: clamped.truncated,
        };
      }

      // PPT 在线幻灯片
      if (meta.openType === 'wpp') {
        const decoded = codec.decodeFrame(opened.initBuf);
        const ppt = codec.extractPptOutline(decoded);
        const clamped = policy.truncateTextByBytes(ppt.outline, policy.MAX_READ_BYTES);
        return {
          ok: true,
          via: auth.via,
          docType: 'ppt',
          openType: 'wpp',
          title: meta.title,
          url,
          slideCount: ppt.slideCount,
          slides: ppt.slides.slice(0, 120),
          outline: clamped.text,
          fonts: ppt.fonts.slice(0, 40),
          curDataVer: ppt.curDataVer,
          truncated: clamped.truncated || ppt.slides.length > 120,
        };
      }

      // 在线表格（xls/xlsx）：块级 Map 去重 + 64×32 已查块集合，杜绝逐格懒加载风暴与 O(n²) 复制
      const info = codec.decodeWorkbookInit(opened.initBuf, sheet || '');
      if (info.isDoc || info.sheetIdx < 0) {
        return {
          ok: false,
          code: 'sheet-not-found',
          message: info.sheetNames.length
            ? `未找到工作表「${sheet}」，可用工作表：${info.sheetNames.join('、')}`
            : '未能解析表格工作表结构',
        };
      }

      const grid = codec.findSheetGrid(info.decoded, info.sheetOid);
      const blockMap = new Map();
      const queriedBlocks = new Set(); // key = `${Math.floor(r / 64)}:${Math.floor(c / 32)}`
      let blockListCache = null;
      const mergeBlocks = list => {
        let changed = false;
        for (const b of list || []) {
          const key = `${b.topRow ?? 0}:${b.leftCol ?? 0}`;
          const prev = blockMap.get(key);
          if (!prev || (b.blockRows?.length || 0) >= (prev.blockRows?.length || 0)) {
            blockMap.set(key, b);
            changed = true;
          }
        }
        if (changed) blockListCache = null;
      };
      const getBlocks = () => (blockListCache ||= [...blockMap.values()]);
      if (grid?.data?.blocks) mergeBlocks(grid.data.blocks);

      let lazy = false;
      let wsSess = null;
      try {
        const ensureWs = async () => {
          if (!wsSess) {
            wsSess = await this.openWsSession(auth, {
              fileId: meta.fileId, connid: opened.connid, W: opened.W, openType: meta.openType, info, readonly: true, signal,
            });
          }
          return wsSess;
        };

        const queryBlockOnce = async (row, col) => {
          const br = Math.floor(row / 64);
          const bc = Math.floor(col / 32);
          const qKey = `${br}:${bc}`;
          if (queriedBlocks.has(qKey)) return false;
          queriedBlocks.add(qKey);
          lazy = true;
          const sess = await ensureWs();
          const res = await this._lazyEnsureLoaded(sess, info, br * 64, bc * 32, signal);
          const extra = codec.fillBlocks(res);
          if (extra.length) mergeBlocks(extra);
          return extra.length > 0;
        };

        // 确定读取范围：未指定 range 时从当前网格（或懒加载首块）推导 usedRange 并按安全上限截断
        let box = parsedRange;
        let rangeTruncated = false;
        if (!box) {
          if (!grid) await queryBlockOnce(0, 0);
          let maxR = -1;
          let maxC = -1;
          codec.forEachBlockCell(getBlocks(), (rr, cc, cell) => {
            if (codec.cellText(cell) !== '') {
              if (rr > maxR) maxR = rr;
              if (cc > maxC) maxC = cc;
            }
          });
          if (maxR < 0 || maxC < 0) {
            return {
              ok: true,
              via: auth.via,
              docType: 'xls',
              openType: 'et',
              title: meta.title,
              url,
              sheet: info.sheetName,
              sheets: info.sheetNames,
              range: 'A1:A1',
              rows: [],
              rowCount: 0,
              colCount: 0,
              truncated: false,
              lazy,
            };
          }
          const cappedCols = Math.min(maxC, policy.DEFAULT_READ_COLS - 1);
          const maxRowsByBudget = Math.max(1, Math.floor(policy.MAX_READ_CELLS / (cappedCols + 1)));
          const cappedRows = Math.min(maxR, policy.DEFAULT_READ_ROWS - 1, maxRowsByBudget - 1);
          if (cappedRows < maxR || cappedCols < maxC) rangeTruncated = true;
          box = {
            rowFrom: 0, rowTo: cappedRows, colFrom: 0, colTo: cappedCols,
            normalized: `${policy.rcToCell(0, 0)}:${policy.rcToCell(cappedRows, cappedCols)}`,
          };
        } else if (!grid) {
          const rStart = Math.floor(box.rowFrom / 64) * 64;
          const cStart = Math.floor(box.colFrom / 32) * 32;
          for (let r = rStart; r <= box.rowTo; r += 64) {
            for (let c = cStart; c <= box.colTo; c += 32) {
              await queryBlockOnce(r, c);
            }
          }
        }

        const rawRows = [];
        for (let r = box.rowFrom; r <= box.rowTo; r += 1) {
          const rowArr = [];
          for (let c = box.colFrom; c <= box.colTo; c += 1) {
            let hit = codec.blockCellAt(getBlocks(), r, c);
            if (!hit.covered) {
              const fetched = await queryBlockOnce(r, c);
              if (fetched) hit = codec.blockCellAt(getBlocks(), r, c);
            }
            rowArr.push(hit.value);
          }
          rawRows.push(rowArr);
        }
        const bounded = policy.truncateRowsByBytes(rawRows, policy.MAX_READ_BYTES);
        return {
          ok: true,
          via: auth.via,
          docType: 'xls',
          openType: 'et',
          title: meta.title,
          url,
          sheet: info.sheetName,
          sheets: info.sheetNames,
          range: box.normalized,
          rows: bounded.rows,
          rowCount: bounded.rows.length,
          colCount: box.colTo - box.colFrom + 1,
          truncated: rangeTruncated || bounded.truncated,
          lazy,
        };
      } finally {
        wsSess?.close();
      }
    }, { signal });
  }

  // ---------- 工具 2：onebox_sheet_write（仅限在线表格 write_range / append_rows / create_sheet） ----------
  async writeSpreadsheet({ docId, url, linkCode = null, op, sheet = '', startCell = 'A1', startRow = 0, startCol = 0, rows = [], totalCells = 0, allowFormula = false, signal = null }) {
    return this.withAuthRetry(async auth => {
      const meta = await this.resolveDocument(auth, docId, linkCode, signal);
      // 硬安全护栏：拒绝未端到端验证的 doc / ppt 写入
      if (meta.openType !== 'et') {
        return {
          ok: false,
          code: 'unsupported-write-type',
          message: `安全护栏：当前仅允许写入在线表格（xls/xlsx），拒绝写入 ${meta.openType === 'word' ? 'Word 文档' : 'PPT 幻灯片'}`,
        };
      }
      const opened = await this.openOffice(auth, { ...meta, readonly: false, signal });
      const initSheet = op === 'create_sheet' ? '' : (sheet || '');
      const info = codec.decodeWorkbookInit(opened.initBuf, initSheet);
      if (info.isDoc || info.sheetIdx < 0) {
        return {
          ok: false,
          code: 'sheet-not-found',
          message: info.sheetNames.length
            ? `未找到目标工作表「${sheet}」，可用工作表：${info.sheetNames.join('、')}`
            : '未能解析表格工作表结构',
        };
      }
      if (op === 'create_sheet' && info.sheetNames.includes(sheet)) {
        return { ok: false, code: 'sheet-exists', message: `工作表「${sheet}」已存在，请换一个名称` };
      }

      const wsSess = await this.openWsSession(auth, {
        fileId: meta.fileId, connid: opened.connid, W: opened.W, openType: 'et', info, readonly: false, signal,
      });
      try {
        if (op === 'create_sheet') {
          const r = await wsSess.exec([codec.buildSheetAddCommand(sheet)]);
          if (!r.ok) return { ok: false, code: 'ws-write-failed', message: `新建工作表失败：${policy.redactForLog(r.error)}` };
          return { ok: true, via: auth.via, op, url, sheet, existingSheets: info.sheetNames };
        }

        let targetStartRow = startRow;
        const targetStartCol = startCol;
        if (op === 'append_rows') {
          // 若当前表有 init 网格则直接从网格和 WS 块集合找最后一行，再从 maxRow + 1 追加
          const grid = codec.findSheetGrid(info.decoded, info.sheetOid);
          let maxRow = -1;
          if (grid?.data?.blocks) {
            codec.forEachBlockCell(grid.data.blocks, (rr, _cc, cell) => {
              if (codec.cellText(cell) !== '' && rr > maxRow) maxRow = rr;
            });
          }
          const collected = await this._collectSheetBlocks(wsSess, info, { signal });
          if (collected.maxRow > maxRow) maxRow = collected.maxRow;
          targetStartRow = maxRow + 1;
        }

        const commands = [];
        let cbId = 0;
        for (let r = 0; r < rows.length; r += 1) {
          for (let c = 0; c < rows[r].length; c += 1) {
            cbId += 1;
            commands.push(codec.buildSetFormulaCommand({
              row: targetStartRow + r,
              col: targetStartCol + c,
              value: rows[r][c],
              sheetOid: info.sheetOid,
              sheetIdx: info.sheetIdx,
              sheetName: info.sheetName,
              callBackId: cbId,
              allowFormula,
            }));
          }
        }

        const chunks = chunkArray(commands, WRITE_CHUNK_SIZE);
        let writtenCells = 0;
        for (const ch of chunks) {
          if (signal?.aborted) throw makeAbortError(signal.reason);
          const r = await wsSess.exec(ch);
          if (!r.ok) {
            return {
              ok: false,
              code: 'ws-write-failed',
              message: `表格写入失败（已写入 ${writtenCells}/${commands.length} 格）：${policy.redactForLog(r.error)}`,
              writtenCells,
              totalCells: commands.length,
            };
          }
          writtenCells += ch.length;
        }
        return {
          ok: true,
          via: auth.via,
          op,
          url,
          sheet: info.sheetName,
          startCell: policy.rcToCell(targetStartRow, targetStartCol),
          rowsWritten: rows.length,
          writtenCells,
          totalCells: totalCells || commands.length,
          frames: chunks.length,
        };
      } finally {
        wsSess.close();
      }
    }, { signal });
  }

  // ---------- 工具 3：onebox_space_list（只读云空间列表/检索，绝无删除接口） ----------
  async _spaceRequest(auth, method, apiPath, body = null, signal = null) {
    const { env, jar, csrfToken } = auth;
    const sep = apiPath.includes('?') ? '&' : '?';
    const fullUrl = `${env.oneboxOrigin}${apiPath}${sep}t=${this.now()}`;
    const res = await this._jarRequest(jar, fullUrl, {
      method,
      followRedirects: false,
      allowedHosts: env.allowedHosts,
      headers: {
        CSRFToken: csrfToken,
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: env.oneboxOrigin,
        Referer: env.oneboxOrigin + '/',
      },
      body,
      signal,
    });
    if ([301, 302, 401, 403].includes(res.status)) {
      const err = new OneboxAuthError(NEED_LOGIN_MSG);
      err.authExpired = true;
      throw err;
    }
    if (res.status !== 200) throw new Error(`云空间只读接口异常（HTTP ${res.status}）`);
    let j;
    try { j = JSON.parse(res.body.toString('utf8')); } catch { throw new Error('云空间接口返回非 JSON 数据'); }
    if (j.code !== 200) throw new Error(`云空间只读接口拒绝（code=${j.code}）`);
    return j.data;
  }

  async _resolveOwnerId(auth, signal = null) {
    if (auth.ownerId) return auth.ownerId;
    const data = await this._spaceRequest(auth, 'GET', '/perfect/user/accountinfo?refresh=true', null, signal);
    if (!data || data.id === undefined || data.id === null) throw new Error('未能获取当前云空间用户标识');
    auth.ownerId = String(data.id);
    if (this._auth) this._auth.ownerId = auth.ownerId;
    return auth.ownerId;
  }

  async listSpace({ query = '', segments = [], limit = policy.MAX_SPACE_ITEMS, signal = null }) {
    const capped = Math.min(policy.MAX_SPACE_ITEMS, Math.max(1, limit || policy.MAX_SPACE_ITEMS));
    return this.withAuthRetry(async auth => {
      const ownerId = await this._resolveOwnerId(auth, signal);
      if (query) {
        const body = `ownerId=${encodeURIComponent(ownerId)}&name=${encodeURIComponent(query)}&pageNumber=1&orderField=modifiedAt&pageSize=${capped}&desc=true&token=&mode=new&exactSearch=0&fileType=all&withPath=1`;
        const data = await this._spaceRequest(auth, 'POST', '/perfect/nodes/search', body, signal);
        const content = Array.isArray(data?.content) ? data.content : [];
        const items = content.slice(0, capped).map(it => normalizeNode(it, auth.env.oneboxOrigin));
        return {
          ok: true,
          via: auth.via,
          mode: 'search',
          query,
          count: items.length,
          truncated: content.length > capped || data?.lastPage === false,
          items,
        };
      }

      // 按目录路径逐级定位只读 parentId
      let parentId = 0;
      const walked = [];
      for (const seg of segments) {
        if (signal?.aborted) throw makeAbortError(signal.reason);
        const listBody = `ownerId=${encodeURIComponent(ownerId)}&parentId=${encodeURIComponent(String(parentId))}&pageNumber=1&pageSize=200&orderField=modifiedAt&desc=true&token=&mode=new`;
        const dirData = await this._spaceRequest(auth, 'POST', '/perfect/folders/list', listBody, signal);
        const entries = Array.isArray(dirData?.content) ? dirData.content : [];
        const hit = entries.find(e => e && e.type === 0 && String(e.name || '') === seg);
        if (!hit) {
          return { ok: false, code: 'folder-not-found', message: `未找到云空间目录「/${[...walked, seg].join('/')}」` };
        }
        parentId = hit.id;
        walked.push(seg);
      }

      const body = `ownerId=${encodeURIComponent(ownerId)}&parentId=${encodeURIComponent(String(parentId))}&pageNumber=1&pageSize=${capped}&orderField=modifiedAt&desc=true&token=&mode=new`;
      const data = await this._spaceRequest(auth, 'POST', '/perfect/folders/list', body, signal);
      const content = Array.isArray(data?.content) ? data.content : [];
      const items = content.slice(0, capped).map(it => normalizeNode(it, auth.env.oneboxOrigin));
      return {
        ok: true,
        via: auth.via,
        mode: 'list',
        path: '/' + walked.join('/'),
        count: items.length,
        truncated: content.length > capped || data?.lastPage === false,
        items,
      };
    }, { signal });
  }
}

module.exports = {
  OneboxClient,
  OneboxAuthError,
  MemoryCookieJar,
  parseRawFormPairs,
  buildW,
  defaultTcpProbe,
  ensureSystemCaForWs,
  MAX_HTTP_RESPONSE_BYTES,
  NEED_LOGIN_MSG,
};
