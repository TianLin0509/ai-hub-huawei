'use strict';
// 云文档在线表格纯后台读写传输层（2026-12-01）：
// 绿区上报心跳与黄区收件机采集共用同一套协议与内存令牌缓存：
//   1. 24 小时内存 JWT 缓存（绝不落盘、绝不写日志）：每 24 小时只经无头 Edge 打开一次云文档首页完成本机单点登录，
//   2. 读表：纯 Node HTTPS GET /kootable/v1/table/api/workbook/<doc>/worksheets/<sheet>（零 Cookie，叠加系统根证书）
//      → gzip 解压 → Yjs v1 解析；
//   3. 写格：先读最新快照并按设备哈希挑定防撞单元格（不覆写人工与活跃他机，无位即放弃）→
//      按设备固定 clientId + stateVector clock + 历史链尾 origin 构造零膨胀增量更新 →
//      连 WebSocket 发送 Auth + MODEL_CHANGE(editable:true) +（冷启动幂等水合）+ 单格更新 →
//      严格校验服务端 SyncStatus(mt=8) 正向确认（applied===1）→ 轻量读回核对本格确已落盘且未被并发覆写。
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const tls = require('node:tls');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { writeFileAtomic } = require('../core/atomic-write');
const capture = require('./company-edge-capture');
const { findEdge } = require('./edge-headless');
const { cleanPulseCloudDoc } = require('../core/community/pulse-envelope');
const {
  MAX_STATE_BYTES,
  parseSheetState,
  buildCellUpdate,
  encodeAuthFrame,
  encodeSyncStep1Frame,
  encodeSyncUpdateFrame,
  encodeStatelessFrame,
  decodeHocuspocusFrame,
  encodeCloudDocCell,
  decodeCloudDocCell,
  pickCellSlot,
} = require('../core/community/clouddocs-yjs');

const DEFAULT_TOKEN_TTL_MS = 23 * 60 * 60 * 1000;
const EDGE_DAILY_LIMIT_MS = 24 * 60 * 60 * 1000;
const TOKEN_SKEW_MS = 10 * 60 * 1000;
const FAIL_COOLDOWN_MS = 10 * 60 * 1000;
const EDGE_TIMEOUT_MS = 35000;
const HTTP_TIMEOUT_MS = 10000;
const MAX_HTTP_BYTES = 8 * 1024 * 1024;
const WS_TIMEOUT_MS = 12000;
const MODEL_CHANGE_WAIT_MS = 300;
const WS_ACK_WAIT_MS = 3500;
const WS_POST_ACK_MS = 200;
const VERIFY_SETTLE_MS = 350;

let cachedCa = null;
function tlsOptions() {
  try {
    if (typeof tls.getCACertificates !== 'function') return {};
    if (!cachedCa) cachedCa = [...tls.getCACertificates('default'), ...tls.getCACertificates('system')];
    return { ca: cachedCa };
  } catch { return {}; }
}

function escapeRegExp(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseJwtExpMs(token, fallbackMs) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return fallbackMs;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const exp = Number(payload && payload.exp);
    if (Number.isFinite(exp) && exp > 1e9) return exp * 1000;
  } catch { /* 非标准 JWT 格式走兜底时长 */ }
  return fallbackMs;
}

function buildJwtAcquireScript({ docId, code }) {
  const cfg = JSON.stringify({ docId: String(docId || ''), code: String(code || '') });
  return `(async () => {
    const cfg = ${cfg};
    try {
      const ck = document.cookie || '';
      if (!ck.includes('wapp_cloud_doc_csrf_token') && !ck.includes('env_token')) return { ready: false, stage: 'cookie' };
      const ur = await fetch('/koopage/api/user/detail', { credentials: 'include', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000) });
      if (ur.status === 401 || ur.status === 403) return { ready: false, stage: 'user-auth' };
      const uj = await ur.json().catch(() => null);
      const uid = String((uj && (uj.id || uj.userId || (uj.data && (uj.data.id || uj.data.userId)))) || '').trim();
      if (!ur.ok || !uid) return { ready: false, stage: 'user-empty' };
      const jr = await fetch('/koopage/v1/app/api/accesstoken/jwt', {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ document_id: cfg.docId, is_share: true, is_template: false, extraction_code: cfg.code, is_published: false }),
        signal: AbortSignal.timeout(8000),
      });
      if (jr.status === 401) return { ready: false, stage: 'jwt-401' };
      const jj = await jr.json().catch(() => null);
      const token = String((jj && (jj.token || (jj.data && jj.data.token))) || '').trim();
      if (jr.ok && token) return { ready: true, ok: true, userId: uid, token };
      const code = String((jj && (jj.error_code || jj.code || jj.statusCode)) || jr.status);
      return { ready: true, ok: false, status: jr.status, error: 'jwt-' + code };
    } catch (e) {
      return { ready: false, stage: 'err', error: String(e && e.message || e).slice(0, 80) };
    }
  })()`;
}

function defaultHttpsRequest(url, { method = 'GET', headers = {}, body = null, timeoutMs = HTTP_TIMEOUT_MS, signal = null, maxBytes = MAX_HTTP_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(Object.assign(new Error('已取消'), { aborted: true }));
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(val);
    };
    const payload = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
    const reqHeaders = { ...headers, ...(payload ? { 'Content-Length': payload.length } : {}) };
    const req = https.request(url, { method, headers: reqHeaders, ...tlsOptions() }, res => {
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy();
          finish(Object.assign(new Error('响应过大'), { code: 'BODY_TOO_LARGE' }));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => finish(null, { status: res.statusCode || 0, headers: res.headers || {}, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', e => finish(e));
    });
    const onAbort = () => {
      req.destroy();
      finish(Object.assign(new Error('已取消'), { aborted: true }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      req.destroy();
      finish(Object.assign(new Error('请求超时'), { code: 'TIMEOUT' }));
    }, timeoutMs);
    timer.unref?.();
    req.on('error', e => finish(e));
    if (payload) req.write(payload);
    req.end();
  });
}

function defaultHttpsGet(url, opts = {}) {
  return defaultHttpsRequest(url, { ...opts, method: 'GET' });
}

function parentDomainOf(host) {
  const parts = String(host || '').toLowerCase().split('.').filter(Boolean);
  return parts.length >= 3 ? parts.slice(1).join('.') : '';
}

function parseCookieHeaderMap(cookieHeader) {
  const map = new Map();
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name) map.set(name.toLowerCase(), { name, value });
  }
  return map;
}

function mergeSetCookies(map, headers) {
  const raw = headers && (headers['set-cookie'] || headers['Set-Cookie']);
  if (!raw) return;
  for (const line of Array.isArray(raw) ? raw : [raw]) {
    const parts = String(line || '').split(';').map(s => s.trim()).filter(Boolean);
    if (!parts.length) continue;
    const idx = parts[0].indexOf('=');
    if (idx <= 0) continue;
    const name = parts[0].slice(0, idx).trim();
    const value = parts[0].slice(idx + 1).trim();
    if (!name) continue;
    const expired = parts.slice(1).some(a => /^max-age\s*=\s*0\b/i.test(a));
    if (expired) map.delete(name.toLowerCase());
    else map.set(name.toLowerCase(), { name, value });
  }
}

function formatCookieMap(map) {
  return [...map.values()].map(x => `${x.name}=${x.value}`).join('; ');
}

// 借用同进程已有的公司 SSO Cookie 纯 Node HTTPS 换取云文档 24h JWT（零无头 Edge，令牌只在内存）。
async function exchangeJwtWithCookies(cfg, cookieHeader, {
  httpsRequest = defaultHttpsRequest,
  signal = null,
  timeoutMs = HTTP_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  const cookies = parseCookieHeaderMap(cookieHeader);
  if (!cookies.size || !cfg || !cfg.host || !cfg.docId) return null;
  const host = String(cfg.host).toLowerCase();
  const parent = parentDomainOf(host);
  const allowedHost = h => {
    const lh = String(h || '').toLowerCase();
    return lh === host || (!!parent && (lh === parent || lh.endsWith('.' + parent)));
  };
  try {
    // 1. 带已有 SSO Cookie 访问云文档首页（最多跟 5 跳同根域重定向），收下云文档站点的会话/CSRF Cookie。
    let curUrl = `https://${host}/`;
    for (let hop = 0; hop < 5; hop += 1) {
      if (signal && signal.aborted) return null;
      const res = await httpsRequest(curUrl, {
        method: 'GET',
        headers: { Cookie: formatCookieMap(cookies), Accept: 'text/html,application/json' },
        timeoutMs,
        signal,
        maxBytes: 1024 * 1024,
      });
      mergeSetCookies(cookies, res && res.headers);
      const loc = res && res.headers && (res.headers.location || res.headers.Location);
      if (res && [301, 302, 303, 307, 308].includes(res.status) && loc) {
        let nextUrl;
        try { nextUrl = new URL(String(loc), curUrl); } catch { break; }
        if (nextUrl.protocol !== 'https:' || !allowedHost(nextUrl.hostname)) return null;
        curUrl = nextUrl.toString();
        continue;
      }
      break;
    }
    if (signal && signal.aborted) return null;
    const cookieStr = formatCookieMap(cookies);
    if (!cookieStr) return null;
    // 2. 查当前用户 uid。
    const ur = await httpsRequest(`https://${host}/koopage/api/user/detail`, {
      method: 'GET',
      headers: { Cookie: cookieStr, Accept: 'application/json' },
      timeoutMs,
      signal,
      maxBytes: 256 * 1024,
    });
    if (!ur || ur.status !== 200) return null;
    mergeSetCookies(cookies, ur.headers);
    let uj;
    try { uj = JSON.parse(ur.body); } catch { return null; }
    const uid = String((uj && (uj.id || uj.userId || (uj.data && (uj.data.id || uj.data.userId)))) || '').trim();
    if (!uid) return null;
    if (signal && signal.aborted) return null;
    // 3. 换 24h 接口 JWT。
    const jr = await httpsRequest(`https://${host}/koopage/v1/app/api/accesstoken/jwt`, {
      method: 'POST',
      headers: { Cookie: formatCookieMap(cookies), 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ document_id: cfg.docId, is_share: true, is_template: false, extraction_code: cfg.code || '', is_published: false }),
      timeoutMs,
      signal,
      maxBytes: 256 * 1024,
    });
    if (!jr || jr.status !== 200) return null;
    let jj;
    try { jj = JSON.parse(jr.body); } catch { return null; }
    const token = String((jj && (jj.token || (jj.data && jj.data.token))) || '').trim();
    if (!token) return null;
    return { userId: uid, token, expiresAt: parseJwtExpMs(token, now() + DEFAULT_TOKEN_TTL_MS) };
  } catch {
    return null;
  }
}

function defaultLoadWs() {
  return require('ws');
}

function sleepAbortable(ms, signal, timers) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise(resolve => {
    if (signal && signal.aborted) return resolve();
    let t = null;
    const done = () => {
      if (t) { timers.clearTimeout(t); t = null; }
      if (signal) signal.removeEventListener('abort', done);
      resolve();
    };
    if (signal) signal.addEventListener('abort', done, { once: true });
    t = timers.setTimeout(done, ms);
    t?.unref?.();
  });
}

function createCloudDocsTransport(opts = {}) {
  const hasCustomRunInEdge = Object.prototype.hasOwnProperty.call(opts, 'runInEdge') && opts.runInEdge !== undefined;
  const {
    // 2026-12-06：默认经 w3 登录中心（开着时在它的临时页面里取 JWT，令牌只在内存）；关着时与原来一样。
    runInEdge = require('./w3-login-route').centerRunInEdge('clouddocs'),
  w3Paused = () => {
    const route = require('./w3-login-route');
    return !!route.pausedResult(route.getCenter());
  },
  findEdgeFn = findEdge,
  httpsGet = defaultHttpsGet,
  httpsRequest = defaultHttpsRequest,
  WebSocketCtor = null,
  now = Date.now,
  timers = { setTimeout, clearTimeout },
  logger = console,
  env = process.env,
  allowedHost = undefined,
  edgeTimeoutMs = EDGE_TIMEOUT_MS,
  httpTimeoutMs = HTTP_TIMEOUT_MS,
  wsTimeoutMs = WS_TIMEOUT_MS,
  modelChangeWaitMs = MODEL_CHANGE_WAIT_MS,
  wsAckWaitMs = WS_ACK_WAIT_MS,
  wsPostAckMs = WS_POST_ACK_MS,
  verifySettleMs = VERIFY_SETTLE_MS,
  verifyWrite = true,
  failCooldownMs = FAIL_COOLDOWN_MS,
  allowEdge = true,
  edgeMinIntervalMs = 0,
  edgeLimitFile = '',
  borrowAuth = null,
  } = opts;
  const tokenCache = new Map();   // cacheKey -> { userId, token, expiresAt }
  const cooldowns = new Map();    // cacheKey -> untilMs
  const lastEdgeAt = new Map();   // cacheKey -> 最近一次真正拉起无头 Edge 的时刻（用于 24h 硬限频）
  const authInFlight = new Map(); // cacheKey -> { promise, waiters, ctl }
  const nextClockFloor = new Map(); // `${key}|${clientId}` -> 至少从此 clock 起跳，防重投复用同 (clientId, clock)
  let writes = new AbortController();

  // 2026-12-10（包3#3 第二轮返工）：24 小时 Edge 限频时间戳落盘（只存纯数字 lastEdgeAt，不含任何凭据或文档信息），
  // 防止重启 Hub 清零内存导致普通用户每次重启又拉起无头 Edge；系统时间回拨超过 1 分钟自动修复不锁死。
  function loadPersistedEdgeAt() {
    if (!edgeLimitFile) return 0;
    try {
      const raw = JSON.parse(fs.readFileSync(edgeLimitFile, 'utf8'));
      const v = Number(raw && raw.lastEdgeAt);
      return Number.isFinite(v) && v > 0 ? v : 0;
    } catch { return 0; }
  }
  function savePersistedEdgeAt(at) {
    if (!edgeLimitFile) return;
    try {
      fs.mkdirSync(path.dirname(edgeLimitFile), { recursive: true });
      writeFileAtomic(fs, edgeLimitFile, JSON.stringify({ lastEdgeAt: at }) + '\n');
    } catch { /* 存不下时本次运行内仍按内存限频 */ }
  }
  let persistedEdgeAt = loadPersistedEdgeAt();
  function isEdgeRateLimited(key) {
    if (!(edgeMinIntervalMs > 0)) return false;
    const t = now();
    if (persistedEdgeAt > t + 60 * 1000) {
      persistedEdgeAt = 0;
      savePersistedEdgeAt(0);
    }
    const memAt = lastEdgeAt.get(key) || 0;
    const prev = Math.max(memAt > t + 60 * 1000 ? 0 : memAt, persistedEdgeAt);
    return prev > 0 && t - prev < edgeMinIntervalMs;
  }
  function recordEdgeLaunch(key) {
    const at = now();
    lastEdgeAt.set(key, at);
    persistedEdgeAt = at;
    savePersistedEdgeAt(at);
  }

  const keyOf = cfg => `${cfg.host}|${cfg.docId}|${cfg.code || ''}`;
  const cleanCfg = raw => cleanPulseCloudDoc(raw, allowedHost !== undefined ? { allowedHost } : {});

  function invalidate(rawCfg) {
    const cfg = cleanCfg(rawCfg);
    if (!cfg) return;
    tokenCache.delete(keyOf(cfg));
  }

  function resetCooldown() {
    cooldowns.clear();
  }

  function clearCache() {
    tokenCache.clear();
    cooldowns.clear();
    for (const entry of authInFlight.values()) entry.ctl.abort();
    authInFlight.clear();
    writes.abort();
    writes = new AbortController();
  }

  function seedAuth(rawCfg, { userId = '', token = '', expiresAt = 0 } = {}) {
    const cfg = cleanCfg(rawCfg);
    if (!cfg || !userId || !token) return false;
    const exp = Number(expiresAt) > 0 ? Number(expiresAt) : parseJwtExpMs(token, now() + DEFAULT_TOKEN_TTL_MS);
    tokenCache.set(keyOf(cfg), { userId: String(userId), token: String(token), expiresAt: exp });
    cooldowns.delete(keyOf(cfg));
    return true;
  }

  function peekAuth(rawCfg) {
    if (w3Paused()) return null;
    const cfg = cleanCfg(rawCfg);
    if (!cfg) return null;
    const cached = tokenCache.get(keyOf(cfg));
    if (!cached || now() + TOKEN_SKEW_MS >= cached.expiresAt) return null;
    return { userId: cached.userId, token: cached.token, expiresAt: cached.expiresAt };
  }

  function hasCachedAuth(rawCfg) {
    return !!peekAuth(rawCfg);
  }

  async function tryBorrowAuth(cfg, signal) {
    if (typeof borrowAuth !== 'function' || w3Paused() || (signal && signal.aborted)) return null;
    try {
      const b = await borrowAuth(cfg, { signal });
      if (!b || w3Paused() || (signal && signal.aborted)) return null;
      if (b.userId && b.token) {
        if (seedAuth(cfg, b)) {
          const hit = tokenCache.get(keyOf(cfg));
          return hit ? { ok: true, userId: hit.userId, token: hit.token, cached: false, borrowed: true } : null;
        }
        return null;
      }
      if (typeof b.cookies === 'string' && b.cookies.trim()) {
        const ex = await exchangeJwtWithCookies(cfg, b.cookies, { httpsRequest, signal, timeoutMs: httpTimeoutMs, now });
        if (ex && !w3Paused() && !(signal && signal.aborted) && seedAuth(cfg, ex)) {
          const hit = tokenCache.get(keyOf(cfg));
          return hit ? { ok: true, userId: hit.userId, token: hit.token, cached: false, borrowed: true } : null;
        }
      }
    } catch { /* 借口令失败时静默回退 */ }
    return null;
  }

  async function acquireAuth(cfg, { signal = null, allowEdge: callAllowEdge = allowEdge, skipBorrow = false } = {}) {
    if (w3Paused()) return { ok: false, paused: true, reason: '已退出 w3 登录，自动登录已暂停' };
    if (signal && signal.aborted) return { ok: false, aborted: true, reason: '已取消' };
    const key = keyOf(cfg);
    const cached = tokenCache.get(key);
    if (cached && now() + TOKEN_SKEW_MS < cached.expiresAt) {
      return { ok: true, userId: cached.userId, token: cached.token, cached: true };
    }
    const canBorrow = !skipBorrow && typeof borrowAuth === 'function';
    if (!canBorrow && !callAllowEdge) return { ok: false, reason: 'no-token' };
    if (!canBorrow && isEdgeRateLimited(key)) {
      return { ok: false, reason: 'no-token', rateLimited: true };
    }
    if (!canBorrow) {
      const cd = cooldowns.get(key) || 0;
      if (now() < cd) return { ok: false, reason: 'auth-cooldown' };
    }

    let entry = authInFlight.get(key);
    if (!entry) {
      const innerCtl = new AbortController();
      entry = { waiters: 0, ctl: innerCtl, promise: null };
      // 先入表、再用 Promise.resolve().then(...) 异步起跑，且整个函数体都在 try/finally 中，保证无论何种返回必清 authInFlight。
      authInFlight.set(key, entry);
      entry.promise = Promise.resolve().then(async () => {
        try {
          if (canBorrow) {
            const borrowed = await tryBorrowAuth(cfg, innerCtl.signal);
            if (borrowed) return borrowed;
            if (innerCtl.signal.aborted) return { ok: false, aborted: true, reason: '已取消' };
            if (w3Paused()) return { ok: false, paused: true, reason: '已退出 w3 登录，自动登录已暂停' };
          }
          if (!callAllowEdge) return { ok: false, reason: 'no-token' };
          if (isEdgeRateLimited(key)) {
            return { ok: false, reason: 'no-token', rateLimited: true };
          }
          const cd = cooldowns.get(key) || 0;
          if (now() < cd) return { ok: false, reason: 'auth-cooldown' };
          const centerOk = !hasCustomRunInEdge && require('./w3-login-route').centerEnabled();
          if (!centerOk && typeof findEdgeFn === 'function' && !findEdgeFn(env)) {
            cooldowns.set(key, now() + failCooldownMs);
            return { ok: false, reason: 'no-edge' };
          }
          recordEdgeLaunch(key);
          const r = await runInEdge({
            url: `https://${cfg.host}/`,
            readyUrl: new RegExp('^https://' + escapeRegExp(cfg.host) + '/', 'i'),
            script: buildJwtAcquireScript({ docId: cfg.docId, code: cfg.code || '' }),
            accept: v => !!(v && v.ready === true),
            signal: innerCtl.signal,
            timeoutMs: edgeTimeoutMs,
            loginGraceMs: Math.max(6000, edgeTimeoutMs - 6000),
            pollMs: 1000,
            copyLoginState: false,
            allowInteractive: true,
            tag: 'hub-edge-clouddocs-auth',
            logger,
            env,
          });
          if (innerCtl.signal.aborted) return { ok: false, aborted: true, reason: '已取消' };
          const v = r && r.ok ? r.value : null;
          if (v && v.ok && v.userId && v.token) {
            const expiresAt = parseJwtExpMs(v.token, now() + DEFAULT_TOKEN_TTL_MS);
            tokenCache.set(key, { userId: v.userId, token: v.token, expiresAt });
            cooldowns.delete(key);
            return { ok: true, userId: v.userId, token: v.token, cached: false };
          }
          cooldowns.set(key, now() + failCooldownMs);
          const detail = String((v && v.error) || (r && r.error) || 'auth-failed').slice(0, 120);
          // 启用 24h 限频时，本周期唯一一次无头 Edge 已失败，标为 no-token 让上层立即可走机器人兜底。
          return edgeMinIntervalMs > 0
            ? { ok: false, reason: 'no-token', detail }
            : { ok: false, reason: detail };
        } catch (e) {
          if (innerCtl.signal.aborted) return { ok: false, aborted: true, reason: '已取消' };
          cooldowns.set(key, now() + failCooldownMs);
          const detail = String((e && e.message) || e || 'auth-error').slice(0, 120);
          return edgeMinIntervalMs > 0
            ? { ok: false, reason: 'no-token', detail }
            : { ok: false, reason: detail };
        } finally {
          if (authInFlight.get(key) === entry) authInFlight.delete(key);
        }
      });
    }

    entry.waiters += 1;
    let onAbort = null;
    try {
      if (!signal) return await entry.promise;
      return await new Promise(resolve => {
        let settled = false;
        const done = val => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(val);
        };
        onAbort = () => {
          entry.waiters = Math.max(0, entry.waiters - 1);
          if (entry.waiters === 0) entry.ctl.abort();
          done({ ok: false, aborted: true, reason: '已取消' });
        };
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        entry.promise.then(res => {
          if (!settled) entry.waiters = Math.max(0, entry.waiters - 1);
          done(res);
        });
      });
    } finally {
      if (!signal) entry.waiters = Math.max(0, entry.waiters - 1);
    }
  }

  async function fetchWorksheetOnce(cfg, auth, { signal = null } = {}) {
    if (w3Paused()) return { ok: false, paused: true, reason: '已退出 w3 登录，自动登录已暂停' };
    if (!cfg.appId) return { ok: false, reason: 'missing-app-id' };
    const url = `https://${cfg.host}/kootable/v1/table/api/workbook/${encodeURIComponent(cfg.docId)}/worksheets/${encodeURIComponent(cfg.sheetId)}`;
    const headers = {
      appId: cfg.appId,
      userId: auth.userId,
      token: auth.token,
      'Content-Type': 'application/json',
    };
    let res;
    try {
      res = await httpsGet(url, { headers, timeoutMs: httpTimeoutMs, signal, maxBytes: MAX_HTTP_BYTES });
    } catch (e) {
      if ((e && e.aborted) || (signal && signal.aborted)) return { ok: false, aborted: true, reason: '已取消' };
      return { ok: false, reason: `fetch-err:${String((e && e.code) || (e && e.message) || e).slice(0, 80)}` };
    }
    if (res.status === 401 || res.status === 403) return { ok: false, authFailed: true, reason: `http-${res.status}` };
    if (res.status !== 200) return { ok: false, reason: `http-${res.status}` };
    let json;
    try { json = JSON.parse(res.body); } catch { return { ok: false, reason: 'bad-json' }; }
    const sc = Number(json && json.statusCode);
    if (sc === 401 || sc === 403) return { ok: false, authFailed: true, reason: `api-${sc}` };
    const b64 = json && json.data && typeof json.data.state === 'string' ? json.data.state : '';
    if (!b64) return { ok: false, reason: `empty-state:${sc || 'unknown'}` };
    try {
      const rawBuf = zlib.gunzipSync(Buffer.from(b64, 'base64'), { maxOutputLength: MAX_STATE_BYTES });
      const state = parseSheetState(rawBuf);
      return { ok: true, rawBuf, state };
    } catch (e) {
      return { ok: false, reason: `parse-err:${String((e && e.message) || e).slice(0, 80)}` };
    }
  }

  async function readSheet(rawCloudDoc, { signal = null, allowEdge: callAllowEdge = allowEdge } = {}) {
    const cfg = cleanCfg(rawCloudDoc);
    if (!cfg) return { ok: false, reason: 'bad-clouddoc-config' };
    if (!cfg.appId) return { ok: false, reason: 'missing-app-id' };
    let skipBorrow = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const auth = await acquireAuth(cfg, { signal, allowEdge: callAllowEdge, skipBorrow });
      if (!auth.ok) return { ok: false, aborted: !!auth.aborted, reason: auth.reason || 'auth-failed' };
      const r = await fetchWorksheetOnce(cfg, auth, { signal });
      if (r.ok || r.aborted) return r;
      if (r.authFailed && attempt === 0) {
        invalidate(cfg);
        skipBorrow = !!auth.borrowed;
        if (!callAllowEdge && (skipBorrow || typeof borrowAuth !== 'function')) return { ok: false, reason: 'no-token' };
        continue;
      }
      return r;
    }
    return { ok: false, reason: 'auth-retry-exhausted' };
  }

  function sendCellUpdateViaWs(cfg, auth, { baseStateBuf, httpState, buildForState, clientIdHint, signal = null }) {
    if (w3Paused()) return Promise.resolve({ ok: false, paused: true, reason: '已退出 w3 登录，自动登录已暂停' });
    return new Promise(resolve => {
      if (signal && signal.aborted) return resolve({ ok: false, aborted: true, reason: '已取消' });
      const WS = WebSocketCtor || defaultLoadWs();
      const targetId = `${cfg.docId}_${cfg.sheetId}`;
      const q = new URLSearchParams({
        targetId,
        workbookId: cfg.docId,
        worksheetId: cfg.sheetId,
        userId: auth.userId,
        docType: 'sheet',
        appId: cfg.appId,
        editable: 'true',
        'X-Trace-Id': 'hub-' + crypto.randomBytes(6).toString('hex'),
        tableType: 'table_document',
      });
      const wsUrl = `wss://${cfg.host}/kootable/ws?${q.toString()}`;
      let ws;
      try {
        ws = new WS(wsUrl, { ...tlsOptions(), headers: { Origin: `https://${cfg.host}` }, handshakeTimeout: wsTimeoutMs });
      } catch (e) {
        return resolve({ ok: false, reason: `ws-init:${String((e && e.message) || e).slice(0, 80)}` });
      }

      let done = false;
      let sentSwitch = false;
      let scheduledUpdate = false;
      let sentUpdate = false;
      let hydrated = false;
      let expectedAcks = 0;
      let acks = 0;
      let chosenCellKey = '';
      let chosenBuilt = null;
      let switchTimer = null;
      let ackTimer = null;
      let postAckTimer = null;

      const clearAllTimers = () => {
        if (totalTimer) { timers.clearTimeout(totalTimer); totalTimer = null; }
        if (switchTimer) { timers.clearTimeout(switchTimer); switchTimer = null; }
        if (ackTimer) { timers.clearTimeout(ackTimer); ackTimer = null; }
        if (postAckTimer) { timers.clearTimeout(postAckTimer); postAckTimer = null; }
      };
      const finish = res => {
        if (done) return;
        done = true;
        clearAllTimers();
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        try { ws.close(); } catch { /* 已关 */ }
        resolve(res);
      };
      const onAbort = () => finish({ ok: false, aborted: true, reason: '已取消' });
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      const send = frame => {
        signal?.throwIfAborted();
        ws.send(frame);
        signal?.throwIfAborted();
      };

      let totalTimer = timers.setTimeout(() => {
        finish({ ok: false, reason: sentUpdate ? 'ws-ack-timeout' : 'ws-timeout', acks, expectedAcks });
      }, wsTimeoutMs);
      totalTimer?.unref?.();

      ws.on('open', () => {
        if (done) return;
        try { send(encodeAuthFrame(targetId, auth.token)); }
        catch (e) { finish({ ok: false, reason: `ws-send-auth:${String(e && e.message || e).slice(0, 60)}` }); }
      });

      ws.on('message', data => {
        if (done) return;
        let frame;
        try { frame = decodeHocuspocusFrame(Buffer.isBuffer(data) ? data : Buffer.from(data)); } catch { return; }
        if (frame.targetId !== targetId) return;
        if (frame.type === 2) {
          if (frame.sub === 1) {
            finish({ ok: false, authFailed: true, reason: 'ws-auth-denied' });
            return;
          }
          if (frame.sub === 2 && !sentSwitch) {
            sentSwitch = true;
            try {
              send(encodeSyncStep1Frame(targetId));
              send(encodeStatelessFrame(targetId, JSON.stringify({
                messageType: 'MODEL_CHANGE',
                message: { editable: true },
                clientId: clientIdHint,
              })));
            } catch (e) {
              finish({ ok: false, reason: `ws-send-switch:${String(e && e.message || e).slice(0, 60)}` });
            }
          }
        } else if (frame.type === 0 && frame.syncType === 1 && !scheduledUpdate) {
          scheduledUpdate = true;
          const isCold = frame.payload.length <= 2;
          // 热文档时直接解析 WS SyncStep2（服务端内存实时状态）选槽与取 clock，消除 HTTP 快照落盘延迟带来的旧 clock / 并发窗口！
          let liveState = httpState;
          if (!isCold && frame.payload.length > 2) {
            try {
              const parsed = parseSheetState(frame.payload);
              if (parsed && parsed.cellDataId && parsed.rowIds.length >= 2 && parsed.colIds.length >= 1) liveState = parsed;
            } catch { /* 解析失败回退 httpState */ }
          }
          switchTimer = timers.setTimeout(() => {
            switchTimer = null;
            if (done) return;
            const builtRes = buildForState(liveState);
            if (!builtRes || !builtRes.ok) {
              finish({ ok: false, reason: (builtRes && builtRes.reason) || 'build-update-failed' });
              return;
            }
            chosenCellKey = builtRes.cellKey;
            chosenBuilt = builtRes.built;
            try {
              if (isCold && baseStateBuf && baseStateBuf.length > 10) {
                send(encodeSyncUpdateFrame(targetId, baseStateBuf));
                expectedAcks += 1;
                hydrated = true;
              }
              send(encodeSyncUpdateFrame(targetId, chosenBuilt.update));
              expectedAcks += 1;
              sentUpdate = true;
              ackTimer = timers.setTimeout(() => {
                ackTimer = null;
                finish(acks >= expectedAcks
                  ? { ok: true, acks, hydrated, cellKey: chosenCellKey, built: chosenBuilt }
                  : { ok: false, reason: 'ws-no-ack', acks, expectedAcks });
              }, wsAckWaitMs);
              ackTimer?.unref?.();
            } catch (e) {
              finish({ ok: false, reason: `ws-send-update:${String(e && e.message || e).slice(0, 60)}` });
            }
          }, modelChangeWaitMs);
          switchTimer?.unref?.();
        } else if (frame.type === 8) {
          // 必须校验 SyncStatus 正向确认（applied === true / rawStatus === 1）：只读被拒回 0，绝不误判成功！
          if (!frame.applied) {
            finish({ ok: false, reason: 'ws-write-rejected', rawStatus: frame.rawStatus });
            return;
          }
          acks += 1;
          if (sentUpdate && acks >= expectedAcks && !postAckTimer) {
            postAckTimer = timers.setTimeout(() => {
              postAckTimer = null;
              finish({ ok: true, acks, hydrated, cellKey: chosenCellKey, built: chosenBuilt });
            }, wsPostAckMs);
            postAckTimer?.unref?.();
          }
        }
      });

      ws.on('close', code => {
        if (done) return;
        if (sentUpdate && acks >= expectedAcks) return finish({ ok: true, acks, hydrated, cellKey: chosenCellKey, built: chosenBuilt });
        if (code === 4001 || code === 4401 || code === 4403) return finish({ ok: false, authFailed: true, reason: `ws-close-${code}` });
        finish({ ok: false, reason: `ws-close-${code || 0}`, acks, expectedAcks });
      });

      ws.on('error', e => {
        finish({ ok: false, reason: `ws-err:${String((e && e.code) || (e && e.message) || e).slice(0, 80)}` });
      });
      if (signal?.aborted) onAbort();
    });
  }

  async function writePulse(pulse, rawCloudDoc, { signal = null, now: nowFn = now, allowEdge: callAllowEdge = allowEdge } = {}) {
    signal = signal ? AbortSignal.any([signal, writes.signal]) : writes.signal;
    const cfg = cleanCfg(rawCloudDoc);
    if (!cfg) return { ok: false, reason: 'bad-clouddoc-config' };
    if (!cfg.appId) return { ok: false, reason: 'missing-app-id' };
    const at = typeof nowFn === 'function' ? nowFn() : now();
    const cellText = encodeCloudDocCell(pulse, at);
    if (!cellText) return { ok: false, reason: 'bad-pulse' };
    const { deriveClientId } = require('../core/community/clouddocs-yjs');
    const fixedClientId = deriveClientId(pulse.iid);
    const floorKey = `${keyOf(cfg)}|${fixedClientId}`;

    let skipBorrow = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const auth = await acquireAuth(cfg, { signal, allowEdge: callAllowEdge, skipBorrow });
      if (!auth.ok) return { ok: false, aborted: !!auth.aborted, reason: auth.reason || 'auth-failed' };

      const snap = await fetchWorksheetOnce(cfg, auth, { signal });
      if (!snap.ok) {
        if (snap.aborted) return snap;
        if (snap.authFailed && attempt === 0) {
          invalidate(cfg);
          skipBorrow = !!auth.borrowed;
          if (!callAllowEdge && (skipBorrow || typeof borrowAuth !== 'function')) return { ok: false, reason: 'no-token' };
          continue;
        }
        return snap;
      }

      const { rawBuf, state: httpState } = snap;
      if (!httpState.cellDataId || httpState.rowIds.length < 2 || httpState.colIds.length < 1) {
        return { ok: false, reason: 'sheet-layout-empty' };
      }

      const buildForState = liveState => {
        if (!liveState || !liveState.cellDataId || liveState.rowIds.length < 2 || liveState.colIds.length < 1) {
          return { ok: false, reason: 'sheet-layout-empty' };
        }
        const cellKey = pickCellSlot(pulse.iid, liveState.rowIds, liveState.colIds, { cells: liveState.cells, nowMs: at });
        if (!cellKey) return { ok: false, reason: 'no-cell-slot' };
        const svClk = liveState.stateVector instanceof Map ? (liveState.stateVector.get(fixedClientId) || 0) : 0;
        const floorClk = nextClockFloor.get(floorKey) || 0;
        const nextClock = Math.max(svClk, floorClk);
        try {
          const built = buildCellUpdate({
            cellDataId: liveState.cellDataId,
            cellKey,
            text: cellText,
            existing: liveState.cells[cellKey] || null,
            tail: liveState.cellTails ? (liveState.cellTails[cellKey] || null) : null,
            clientId: fixedClientId,
            clock: nextClock,
            stateVector: liveState.stateVector,
          });
          return { ok: true, cellKey, built };
        } catch (e) {
          return { ok: false, reason: `encode-err:${String((e && e.message) || e).slice(0, 80)}` };
        }
      };

      const wr = await sendCellUpdateViaWs(cfg, auth, {
        baseStateBuf: rawBuf,
        httpState,
        buildForState,
        clientIdHint: fixedClientId,
        signal,
      });
      if (!wr.ok) {
        if (wr.aborted) return wr;
        if (wr.authFailed && attempt === 0) {
          invalidate(cfg);
          skipBorrow = !!auth.borrowed;
          if (!callAllowEdge && (skipBorrow || typeof borrowAuth !== 'function')) return { ok: false, reason: 'no-token' };
          continue;
        }
        return wr;
      }
      if (wr.built && Number.isSafeInteger(wr.built.clock)) {
        nextClockFloor.set(floorKey, Math.max(nextClockFloor.get(floorKey) || 0, wr.built.clock + 1));
      }
      const cellKey = wr.cellKey;

      // 可选 HTTP 读回校验（注：部分协同服务端落盘防抖可能数秒，按 verifyWrite 控制）。
      if (verifyWrite) {
        await sleepAbortable(verifySettleMs, signal, timers);
        if (signal && signal.aborted) return { ok: false, aborted: true, reason: '已取消' };
        const chk = await fetchWorksheetOnce(cfg, auth, { signal });
        if (chk.aborted) return chk;
        if (!chk.ok) return { ok: false, reason: `verify-${chk.reason || 'failed'}` };
        const landed = chk.state.cells && chk.state.cells[cellKey];
        const dec = landed ? decodeCloudDocCell(landed.value) : null;
        if (!dec || dec.pulse.iid !== pulse.iid || dec.at < at) {
          if (attempt === 0) continue;
          return { ok: false, reason: 'write-verify-mismatch', cellKey };
        }
      }
      return { ok: true, cellKey, acks: wr.acks, hydrated: wr.hydrated };
    }
    return { ok: false, reason: 'write-retry-exhausted' };
  }

  return {
    acquireAuth,
    seedAuth,
    peekAuth,
    hasCachedAuth,
    readSheet,
    writePulse,
    invalidate,
    resetCooldown,
    clearCache,
    allowEdge: () => !!allowEdge,
    edgeMinIntervalMs: () => Number(edgeMinIntervalMs) || 0,
    _cacheSize: () => tokenCache.size,
  };
}

module.exports = {
  createCloudDocsTransport,
  DEFAULT_TOKEN_TTL_MS,
  EDGE_DAILY_LIMIT_MS,
  TOKEN_SKEW_MS,
  FAIL_COOLDOWN_MS,
  parseJwtExpMs,
  buildJwtAcquireScript,
  exchangeJwtWithCookies,
  tlsOptions,
};
