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
const https = require('node:https');
const tls = require('node:tls');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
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

function defaultHttpsGet(url, { headers = {}, timeoutMs = HTTP_TIMEOUT_MS, signal = null, maxBytes = MAX_HTTP_BYTES } = {}) {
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
    const req = https.request(url, { method: 'GET', headers, ...tlsOptions() }, res => {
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
      res.on('end', () => finish(null, { status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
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
    req.end();
  });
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

function createCloudDocsTransport({
  // 2026-12-06：默认经 w3 登录中心（开着时在它的临时页面里取 JWT，令牌只在内存）；关着时与原来一样。
  runInEdge = require('./w3-login-route').centerRunInEdge('clouddocs'),
  w3Paused = () => {
    const route = require('./w3-login-route');
    return !!route.pausedResult(route.getCenter());
  },
  findEdgeFn = findEdge,
  httpsGet = defaultHttpsGet,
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
} = {}) {
  const tokenCache = new Map();   // cacheKey -> { userId, token, expiresAt }
  const cooldowns = new Map();    // cacheKey -> untilMs
  const authInFlight = new Map(); // cacheKey -> { promise, waiters, ctl }
  const nextClockFloor = new Map(); // `${key}|${clientId}` -> 至少从此 clock 起跳，防重投复用同 (clientId, clock)
  let writes = new AbortController();

  const keyOf = cfg => `${cfg.host}|${cfg.docId}|${cfg.code || ''}`;
  const cleanCfg = raw => cleanPulseCloudDoc(raw, allowedHost !== undefined ? { allowedHost } : {});

  function invalidate(rawCfg) {
    const cfg = cleanCfg(rawCfg);
    if (!cfg) return;
    tokenCache.delete(keyOf(cfg));
  }

  function clearCache() {
    tokenCache.clear();
    cooldowns.clear();
    for (const entry of authInFlight.values()) entry.ctl.abort();
    authInFlight.clear();
    writes.abort();
    writes = new AbortController();
  }

  async function acquireAuth(cfg, { signal = null } = {}) {
    if (w3Paused()) return { ok: false, paused: true, reason: '已退出 w3 登录，自动登录已暂停' };
    if (signal && signal.aborted) return { ok: false, aborted: true, reason: '已取消' };
    const key = keyOf(cfg);
    const cached = tokenCache.get(key);
    if (cached && now() + TOKEN_SKEW_MS < cached.expiresAt) {
      return { ok: true, userId: cached.userId, token: cached.token, cached: true };
    }
    const cd = cooldowns.get(key) || 0;
    if (now() < cd) return { ok: false, reason: 'auth-cooldown' };

    let entry = authInFlight.get(key);
    if (!entry) {
      const innerCtl = new AbortController();
      entry = { waiters: 0, ctl: innerCtl, promise: null };
      // 先入表、再用 Promise.resolve().then(...) 异步起跑，且整个函数体都在 try/finally 中，保证无论何种返回必清 authInFlight。
      authInFlight.set(key, entry);
      entry.promise = Promise.resolve().then(async () => {
        try {
          if (typeof findEdgeFn === 'function' && !findEdgeFn(env)) {
            cooldowns.set(key, now() + failCooldownMs);
            return { ok: false, reason: 'no-edge' };
          }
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
          const reason = (v && v.error) || (r && r.error) || 'auth-failed';
          return { ok: false, reason: String(reason).slice(0, 120) };
        } catch (e) {
          if (innerCtl.signal.aborted) return { ok: false, aborted: true, reason: '已取消' };
          cooldowns.set(key, now() + failCooldownMs);
          return { ok: false, reason: String((e && e.message) || e || 'auth-error').slice(0, 120) };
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

  async function readSheet(rawCloudDoc, { signal = null } = {}) {
    const cfg = cleanCfg(rawCloudDoc);
    if (!cfg) return { ok: false, reason: 'bad-clouddoc-config' };
    if (!cfg.appId) return { ok: false, reason: 'missing-app-id' };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const auth = await acquireAuth(cfg, { signal });
      if (!auth.ok) return { ok: false, aborted: !!auth.aborted, reason: auth.reason || 'auth-failed' };
      const r = await fetchWorksheetOnce(cfg, auth, { signal });
      if (r.ok || r.aborted) return r;
      if (r.authFailed && attempt === 0) {
        invalidate(cfg);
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

  async function writePulse(pulse, rawCloudDoc, { signal = null, now: nowFn = now } = {}) {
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

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const auth = await acquireAuth(cfg, { signal });
      if (!auth.ok) return { ok: false, aborted: !!auth.aborted, reason: auth.reason || 'auth-failed' };

      const snap = await fetchWorksheetOnce(cfg, auth, { signal });
      if (!snap.ok) {
        if (snap.aborted) return snap;
        if (snap.authFailed && attempt === 0) { invalidate(cfg); continue; }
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
        if (wr.authFailed && attempt === 0) { invalidate(cfg); continue; }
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
    readSheet,
    writePulse,
    invalidate,
    clearCache,
    _cacheSize: () => tokenCache.size,
  };
}

module.exports = {
  createCloudDocsTransport,
  DEFAULT_TOKEN_TTL_MS,
  TOKEN_SKEW_MS,
  FAIL_COOLDOWN_MS,
  parseJwtExpMs,
  buildJwtAcquireScript,
  tlsOptions,
};
