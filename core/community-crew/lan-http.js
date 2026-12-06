'use strict';
// 替代 Windows SMB 共享文件夹（445 端口）：不开共享目录、不改目录 ACL、不需要管理员确认即可建队/入队/收发；
// 借鉴本仓库「号池内网共享」（main/lan-pool-gateway.js）与「反馈收件机」（main/feedback-receiver.js）的成熟做法：
//   - 只接受公司内网来源 IP（core/intranet-address.js），拒绝浏览器 Origin / Sec-Fetch-Site；
//   - 响应体仍保持原有 AES-256-GCM 密文，大文件（blobs）走流式传输，内存占用极低；
const fs = require('node:fs');
const fsp = fs.promises;
const http = require('node:http');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const intranet = require('../intranet-address');
const seal = require('./seal');
const { powershell } = require('./lan-share');

const DEFAULT_PORT = 18768;
const PORT_TRY_SPAN = 10;
const MAX_SMALL_BYTES = 16 * 1024 * 1024;
const MAX_HELLO_BYTES = 16 * 1024;
const MAX_MATE_BYTES = 256 * 1024;
const INVITE_RPM = 20;
const AUTH_FAIL_RPM = 30;
const GLOBAL_AUTH_FAIL_RPM = 120;
const HELLO_RPM = 30;
const IDLE_SOCKET_TIMEOUT_MS = 60000;
const ID_RE = /^[0-9a-f]{8,64}$/;
const INDEX_RE = /^\d{1,4}$/;

const portOk = p => Number.isInteger(Number(p)) && Number(p) >= 1024 && Number(p) <= 65535;
const normIp = ip => String(ip || '').replace(/^::ffff:/, '').replace(/^\[|\]$/g, '');

function insideRoot(root, target) {
  const r = path.resolve(root).toLowerCase(), t = path.resolve(target).toLowerCase();
  return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

function bearerOf(req) {
  const raw = String((req.headers && req.headers.authorization) || '');
  const m = raw.match(/^Bearer\s+([^\s]{16,256})$/i);
  return m ? m[1] : '';
}

function createWindowLimiter(max, windowMs = 60000, now = Date.now) {
  const hits = new Map();
  return {
    hit(key) {
      const t = now(), arr = (hits.get(key) || []).filter(x => t - x < windowMs);
      arr.push(t);
      hits.set(key, arr);
      if (hits.size > 4000) {
        for (const [k, v] of hits) if (!v.some(x => t - x < windowMs)) hits.delete(k);
      }
      return arr.length > max;
    },
    over(key) {
      const t = now(), arr = (hits.get(key) || []).filter(x => t - x < windowMs);
      if (arr.length) hits.set(key, arr); else hits.delete(key);
      return arr.length >= max;
    },
  };
}

function sendJson(res, status, obj) {
  if (res.destroyed || res.headersSent) return;
  const text = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

// ---------- 本机 HTTP 信箱服务端 ----------
// authLookup(crewId) => { token, dir } | null（dir 是本机该团队自己的密文目录，含 card.bin / feed.bin / blobs/）
// inviteLookup(inviteId) => { token, file } | null
// onHello({ crewId, buf, remoteIp }) => Promise<{ ok }>
function createCrewHttpServer({
  mailboxRoot,
  isEnabled = () => true,
  authLookup,
  inviteLookup,
  onHello = async () => ({ ok: true }),
  // 团队 tab v2（2026-12-06）：/mate/v1/* 交给队友层处理，同一端口、同一套内网来源与限流闸门；没有队友层时这些路径一律 404（旧版行为）。
  mateHandler = null,
  host = '0.0.0.0',
  port = DEFAULT_PORT,
  preferredPort = () => 0,
  now = Date.now,
  logger = console,
} = {}) {
  let server = null, listeningPort = 0, ephemeral = false, lastError = '', gen = 0;
  const sockets = new Set();
  const inviteLim = createWindowLimiter(INVITE_RPM, 60000, now);
  const authFailLim = createWindowLimiter(AUTH_FAIL_RPM, 60000, now);
  const authFailGlobalLim = createWindowLimiter(GLOBAL_AUTH_FAIL_RPM, 60000, now);
  const helloLim = createWindowLimiter(HELLO_RPM, 60000, now);

  async function serveFile(req, res, file, { allowNotModified = true, stream = false } = {}) {
    if (!mailboxRoot || !insideRoot(mailboxRoot, file)) return sendJson(res, 403, { error: 'forbidden' });
    let lst;
    try { lst = await fsp.lstat(file); } catch (e) {
      return sendJson(res, e && e.code === 'ENOENT' ? 404 : 500, { error: e && e.code === 'ENOENT' ? 'not-found' : 'read-error' });
    }
    if (lst.isSymbolicLink() || !lst.isFile()) return sendJson(res, 404, { error: 'not-found' });
    let fh = null;
    try {
      fh = await fsp.open(file, 'r');
      const st = await fh.stat();
      if (!st.isFile()) return sendJson(res, 404, { error: 'not-found' });
      const etag = `"${Math.floor(st.mtimeMs)}:${st.size}:${st.ino || 0}"`;
      if (allowNotModified && req.headers['if-none-match'] === etag) {
        res.writeHead(304, { etag, 'cache-control': 'no-store' });
        res.end();
        return;
      }
      if (stream || st.size > 256 * 1024) {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': st.size,
          etag,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        const owned = fh;
        fh = null;
        const rs = owned.createReadStream({ autoClose: true });
        rs.on('error', () => { if (!res.destroyed) res.destroy(); });
        res.on('close', () => rs.destroy());
        rs.pipe(res);
        return;
      }
      const buf = await fh.readFile();
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': buf.length,
        etag,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(buf);
    } catch (e) {
      if (!res.headersSent) {
        sendJson(res, e && e.code === 'ENOENT' ? 404 : 500, { error: e && e.code === 'ENOENT' ? 'not-found' : 'read-error' });
      } else if (!res.destroyed) {
        res.destroy();
      }
    } finally {
      if (fh) await fh.close().catch(() => {});
    }
  }

  async function handle(req, res) {
    const ip = normIp(req.socket && req.socket.remoteAddress);
    if (!isEnabled()) { req.resume(); return sendJson(res, 503, { error: 'offline' }); }
    if (!intranet.isIntranetIPv4(ip)) { req.resume(); return sendJson(res, 403, { error: 'forbidden' }); }
    if (req.headers.origin || req.headers['sec-fetch-site']) { req.resume(); return sendJson(res, 403, { error: 'forbidden' }); }
    if (authFailGlobalLim.over(ip)) { req.resume(); return sendJson(res, 429, { error: 'rate-limited' }); }

    let pathname = '';
    try { pathname = new URL(req.url, 'http://crew').pathname; } catch { req.resume(); return sendJson(res, 400, { error: 'bad-url' }); }
    const token = bearerOf(req);

    if (pathname.startsWith('/mate/v1/')) {
      const handler = typeof mateHandler === 'function' ? mateHandler() : null;
      if (!handler) { req.resume(); return sendJson(res, 404, { error: 'not-found' }); }
      const scopeKey = `${ip}:mate`;
      if (authFailLim.over(scopeKey)) { req.resume(); return sendJson(res, 429, { error: 'rate-limited' }); }
      if (req.method !== 'POST') { req.resume(); return sendJson(res, 405, { error: 'method-not-allowed' }); }
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > MAX_MATE_BYTES) { req.resume(); return sendJson(res, 413, { error: 'too-large' }); }
      const chunks = []; let size = 0, over = false;
      for await (const c of req) {
        size += c.length;
        if (size > MAX_MATE_BYTES) { over = true; break; }
        chunks.push(c);
      }
      if (over) return sendJson(res, 413, { error: 'too-large' });
      let r;
      try {
        r = await handler({ pathname, headers: req.headers || {}, body: Buffer.concat(chunks), remoteIp: ip, token });
      } catch { r = null; }
      if (!r || r.status === 403) {
        authFailLim.hit(scopeKey);
        authFailGlobalLim.hit(ip);
        return sendJson(res, 403, { error: 'forbidden' });
      }
      if (r.status === 429) return sendJson(res, 429, { error: 'rate-limited' });
      if (res.destroyed || res.headersSent) return undefined;
      const buf = Buffer.isBuffer(r.body) ? r.body : Buffer.from(JSON.stringify(r.body || {}));
      res.writeHead(r.status || 200, { 'content-type': Buffer.isBuffer(r.body) ? 'application/octet-stream' : 'application/json; charset=utf-8', 'content-length': buf.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(buf);
      return undefined;
    }

    // 1) 获取邀请包：GET /crew/v1/invites/:inviteId
    const inv = pathname.match(/^\/crew\/v1\/invites\/([0-9a-f]{8,64})$/);
    if (inv) {
      if (req.method !== 'GET') { req.resume(); return sendJson(res, 405, { error: 'method-not-allowed' }); }
      if (inviteLim.hit(ip)) { req.resume(); return sendJson(res, 429, { error: 'rate-limited' }); }
      const scopeKey = `${ip}:inv`;
      if (authFailLim.over(scopeKey)) { req.resume(); return sendJson(res, 429, { error: 'rate-limited' }); }
      const entry = inviteLookup ? inviteLookup(inv[1]) : null;
      if (!entry || !token || !seal.safeEqual(token, entry.token)) {
        authFailLim.hit(scopeKey);
        authFailGlobalLim.hit(ip);
        req.resume();
        return sendJson(res, 403, { error: 'forbidden' });
      }
      return serveFile(req, res, entry.file, { allowNotModified: false });
    }

    // 2) 团队路由：/crew/v1/crews/:crewId/(card|feed|hello|blobs/:shareId/:index)
    const cm = pathname.match(/^\/crew\/v1\/crews\/([0-9a-f]{8,64})\/(.+)$/);
    if (!cm) {
      authFailGlobalLim.hit(ip);
      req.resume();
      return sendJson(res, 403, { error: 'forbidden' });
    }
    const crewId = cm[1], tail = cm[2];
    const scopeKey = `${ip}:crew:${crewId}`;
    if (authFailLim.over(scopeKey)) { req.resume(); return sendJson(res, 429, { error: 'rate-limited' }); }
    const auth = authLookup ? authLookup(crewId) : null;
    if (!auth || !token || !seal.safeEqual(token, auth.token)) {
      authFailLim.hit(scopeKey);
      authFailGlobalLim.hit(ip);
      req.resume();
      return sendJson(res, 403, { error: 'forbidden' });
    }

    if (req.method === 'GET' && tail === 'card') {
      return serveFile(req, res, path.join(auth.dir, 'card.bin'));
    }
    if (req.method === 'GET' && tail === 'feed') {
      return serveFile(req, res, path.join(auth.dir, 'feed.bin'));
    }
    const bm = tail.match(/^blobs\/([0-9a-f]{8,64})\/(\d{1,4})$/);
    if (req.method === 'GET' && bm) {
      const shareId = bm[1], idx = Number(bm[2]);
      if (!ID_RE.test(shareId) || !INDEX_RE.test(bm[2]) || idx < 0 || idx >= 3000) {
        req.resume();
        return sendJson(res, 400, { error: 'bad-blob' });
      }
      return serveFile(req, res, path.join(auth.dir, 'blobs', shareId, `${idx}.bin`), { allowNotModified: false, stream: true });
    }
    if (req.method === 'POST' && tail === 'hello') {
      if (helloLim.hit(ip)) { req.resume(); return sendJson(res, 429, { error: 'rate-limited' }); }
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > MAX_HELLO_BYTES) { req.resume(); return sendJson(res, 413, { error: 'too-large' }); }
      const chunks = []; let size = 0, over = false;
      for await (const c of req) {
        size += c.length;
        if (size > MAX_HELLO_BYTES) { over = true; break; }
        chunks.push(c);
      }
      if (over) return sendJson(res, 413, { error: 'too-large' });
      const buf = Buffer.concat(chunks);
      const r = await onHello({ crewId, buf, remoteIp: ip });
      return sendJson(res, r && r.ok ? 200 : 400, r && r.ok ? { ok: true } : { ok: false, error: (r && r.error) || 'invalid' });
    }
    req.resume();
    return sendJson(res, 404, { error: 'not-found' });
  }

  function listenOnce(tryPort) {
    return new Promise((resolve, reject) => {
      const s = http.createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => {
        void handle(req, res).catch(() => {
          if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
          else res.destroy();
        });
      });
      // 大文件流式传输不限总耗时，但 60 秒无任何数据收发即断开，防慢速连接占满名额。
      s.requestTimeout = 0;
      s.setTimeout(IDLE_SOCKET_TIMEOUT_MS);
      s.headersTimeout = 15000;
      s.keepAliveTimeout = 5000;
      s.maxConnections = 64;
      s.on('connection', socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
      });
      s.once('error', err => { try { s.close(); } catch { /* 未监听 */ } reject(err); });
      s.listen(tryPort, host, () => {
        s.removeAllListeners('error');
        s.on('error', e => { lastError = String((e && e.message) || e).slice(0, 120); });
        resolve(s);
      });
    });
  }

  async function start() {
    if (server) return status();
    if (!isEnabled()) return status();
    const myGen = gen;
    const fixedRange = port === 0 ? [] : Array.from({ length: PORT_TRY_SPAN + 1 }, (_, i) => port + i).filter(portOk);
    const pref = Number(typeof preferredPort === 'function' ? preferredPort() : 0) || 0;
    const ordered = fixedRange.includes(pref) ? [pref, ...fixedRange.filter(p => p !== pref)] : fixedRange;
    const candidates = port === 0 ? [0] : [...ordered, 0];
    let last = null;
    for (const p of candidates) {
      if (gen !== myGen || !isEnabled()) return status();
      let s = null;
      try {
        s = await listenOnce(p);
      } catch (e) {
        last = e;
        if (e && e.code !== 'EADDRINUSE' && e.code !== 'EACCES') break;
        continue;
      }
      // 监听中途切纯离线或被 stop()：立刻关闭新建的监听套接字，严守纯离线零监听。
      if (gen !== myGen || !isEnabled()) {
        await new Promise(resolve => s.close(() => resolve()));
        return status();
      }
      server = s;
      listeningPort = server.address().port;
      ephemeral = port > 0 && !fixedRange.includes(listeningPort);
      lastError = '';
      return status();
    }
    if (gen !== myGen || !isEnabled()) return status();
    lastError = String((last && (last.code || last.message)) || '端口监听失败').slice(0, 120);
    logger.warn?.('[crew-http] 端口监听失败：', lastError);
    return status();
  }

  async function stop() {
    gen++;
    const s = server;
    server = null;
    listeningPort = 0;
    ephemeral = false;
    for (const sock of sockets) { try { sock.destroy(); } catch { /* 已关 */ } }
    sockets.clear();
    if (s) await new Promise(resolve => s.close(() => resolve()));
  }

  function status() {
    return { listening: !!(server && server.listening), port: listeningPort, ephemeral, error: lastError };
  }

  return { start, stop, status };
}

// ---------- 直连内网 HTTP 客户端（绕过公司代理，防 SSRF） ----------
function makeNetError(code, message) {
  return Object.assign(new Error(message), { code });
}

function assertIntranetTarget(ip, port) {
  if (!intranet.acceptableIPv4(ip)) throw makeNetError('CREW_NON_INTRANET', '拒绝连接非公司内网地址');
  if (!portOk(port)) throw makeNetError('CREW_BAD_PORT', '端口号无效');
}

function httpRequest({ ip, port, reqPath, method = 'GET', token = '', etag = '', body = null, timeoutMs = 5000, maxBytes = MAX_SMALL_BYTES, signal = null, activeSet = null, headers: extraHeaders = null }) {
  assertIntranetTarget(ip, port);
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(makeNetError('ABORT_ERR', '已取消'));
    const headers = { 'cache-control': 'no-store', ...(extraHeaders || {}) };
    if (token) headers.authorization = `Bearer ${token}`;
    if (etag) headers['if-none-match'] = etag;
    if (body) {
      headers['content-type'] = 'application/octet-stream';
      headers['content-length'] = Buffer.byteLength(body);
    }
    let done = false, timer = null;
    const req = http.request({ host: ip, port: Number(port), path: reqPath, method, headers }, res => {
      if (res.statusCode === 304) { res.resume(); return finish(null, { status: 304, etag: res.headers.etag || etag, buf: null }); }
      const chunks = []; let size = 0;
      res.on('data', c => {
        size += c.length;
        if (size > maxBytes) { req.destroy(); finish(makeNetError('CREW_TOO_LARGE', '对端回复超过大小上限')); return; }
        chunks.push(c);
      });
      res.on('end', () => finish(null, { status: res.statusCode || 0, etag: String(res.headers.etag || ''), buf: Buffer.concat(chunks) }));
      res.on('error', e => finish(e));
    });
    const finish = (err, val) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (activeSet) activeSet.delete(req);
      if (err) reject(err); else resolve(val);
    };
    const onAbort = () => { req.destroy(); finish(makeNetError('ABORT_ERR', '已取消')); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (activeSet) activeSet.add(req);
    if (timeoutMs > 0) {
      timer = setTimeout(() => { req.destroy(); finish(makeNetError('ETIMEDOUT', '连接超时')); }, timeoutMs);
      timer.unref?.();
    }
    req.on('error', e => finish(e));
    if (body) req.end(body); else req.end();
  });
}

// 流式下载并边下边解密大文件（blobs）：不整份读进内存，严格执行 maxBytes 与离线中止。
async function fetchEncryptedBlob({ ip, port, crewId, shareId, index, token, key, dst, maxBytes = Infinity, signal = null, activeSet = null }) {
  assertIntranetTarget(ip, port);
  if (maxBytes !== Infinity && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) throw new Error('文件接收上限无效');
  const tmpEnc = dst + '.enc.part';
  await new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(makeNetError('ABORT_ERR', '已取消'));
    const headers = { authorization: `Bearer ${token}`, 'cache-control': 'no-store' };
    let done = false;
    const req = http.request({ host: ip, port: Number(port), path: `/crew/v1/crews/${crewId}/blobs/${shareId}/${index}`, method: 'GET', headers }, res => {
      if (res.statusCode === 404) { res.resume(); return finish(makeNetError('ENOENT', '对方已撤回或文件已过期')); }
      if (res.statusCode === 403 || res.statusCode === 401) { res.resume(); return finish(makeNetError('EACCES', '对端拒绝访问（口令不匹配）')); }
      if (res.statusCode !== 200) { res.resume(); return finish(makeNetError('CREW_HTTP_' + res.statusCode, `对端返回 HTTP ${res.statusCode}`)); }
      // 密文头+认证标签多 32 字节（HCR1 + 12 IV + 16 TAG）
      const encCap = maxBytes === Infinity ? Infinity : maxBytes + 64;
      let bytes = 0;
      const limit = new Transform({
        transform(chunk, _enc, cb) {
          bytes += chunk.length;
          if (bytes > encCap) { req.destroy(); cb(new Error('文件实际大小超过接收上限')); return; }
          cb(null, chunk);
        },
      });
      const ws = fs.createWriteStream(tmpEnc);
      pipeline(res, limit, ws).then(() => finish(null), e => finish(e));
    });
    const finish = err => {
      if (done) return;
      done = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      if (activeSet) activeSet.delete(req);
      if (err) reject(err); else resolve();
    };
    const onAbort = () => { req.destroy(); finish(makeNetError('ABORT_ERR', '已取消')); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (activeSet) activeSet.add(req);
    req.setTimeout(30000, () => { req.destroy(); finish(makeNetError('ETIMEDOUT', '文件下载超时')); });
    req.on('error', e => finish(e));
    req.end();
  }).catch(async e => {
    await fsp.rm(tmpEnc, { force: true }).catch(() => {});
    throw e;
  });
  try {
    return await seal.openFile(key, tmpEnc, dst, { maxBytes });
  } finally {
    await fsp.rm(tmpEnc, { force: true }).catch(() => {});
  }
}

// 仅放行本程序（-Program）监听的单个高位 TCP 端口（域/专用网络，绝不开公共网络，也不碰 445 文件共享），并先清理历史旧端口规则。
async function openPortFirewall(port, { timeoutMs = 120000, spawnImpl, programPath = process.execPath } = {}) {
  const p = Number(port);
  if (!portOk(p)) throw new Error('团队端口尚未就绪');
  const ruleName = `AI Hub Crew Port ${p}`;
  const cleanProg = typeof programPath === 'string' && programPath && !/[\x00-\x1f\r\n]/.test(programPath) ? programPath : '';
  const psProg = cleanProg ? cleanProg.replace(/'/g, "''") : '';
  const progArg = psProg ? ` -Program '${psProg}'` : '';
  const inner = [
    `$ErrorActionPreference='Stop'`,
    `$name='${ruleName}'`,
    `try {`,
    `  $same = Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue`,
    `  if ($same) { $same | Remove-NetFirewallRule -ErrorAction SilentlyContinue | Out-Null }`,
    `  New-NetFirewallRule -DisplayName $name -Direction Inbound -Protocol TCP -LocalPort ${p}${progArg} -Profile Domain,Private -Action Allow | Out-Null`,
    `  $check = @(Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue | Where-Object { [string]$_.Enabled -eq 'True' })`,
    `  if (-not $check.Count) { exit 2 }`,
    `  Get-NetFirewallRule -DisplayName 'AI Hub Crew Port *' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -ne $name } | Remove-NetFirewallRule -ErrorAction SilentlyContinue | Out-Null`,
    `  exit 0`,
    `} catch { exit 3 }`,
  ].join('; ');
  const encoded = Buffer.from(inner, 'utf16le').toString('base64');
  const outer = `$r = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encoded}'; $r.ExitCode`;
  let code;
  try { code = await powershell(outer, { timeoutMs, spawnImpl }); }
  catch (e) {
    if (/cancel|取消|拒绝|denied/i.test(e.message)) throw new Error('没有完成管理员确认，防火墙没有改');
    throw e;
  }
  if (String(code).trim() !== '0') throw new Error(`没能放行端口 ${p}（可能没有管理员权限，或公司策略不允许改防火墙）`);
  return { ok: true, port: p };
}

module.exports = {
  DEFAULT_PORT,
  PORT_TRY_SPAN,
  portOk,
  normIp,
  createCrewHttpServer,
  httpRequest,
  fetchEncryptedBlob,
  openPortFirewall,
};
