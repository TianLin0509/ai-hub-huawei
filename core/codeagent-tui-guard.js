'use strict';
// 卡片模式的「后台」终端（CodeAgent TUI，--server-url 指向共享 serve）专用的本机转发口。
//
// 为什么要有它（2026-12-07 黄区实证，serve 访问日志 + 会话记录）：TUI 在中断等操作时会调 POST /api/v2/instance/dispose，
// 把这个工作目录的实例整个拆掉。卡片的事件流随之断开；卡片 1 秒后能重订上，但正在跑的那一轮之后的事件再也到不了新订阅，
// 卡片几十分钟收不到任何内容，最后误报「连接中断，服务端结果未知」。Hub 自己从不调这个接口。
//
// 做法：TUI 改连这个只听 127.0.0.1 的转发口；其余请求（含事件流、WebSocket 升级）原样转给 serve，认证头原样带过去
// （转发口不加任何权限）；只有拆实例请求就地回「成功」、不转发，并报给会话记一笔（会话那边一律不补发，原因见
// codeagent-serve-session.js onTuiGuardEvent）。TUI 发的停止（abort）照常转发，按停止照样会停。
// 退路：config.json runtime.liteParity.tuiDisposeGuard = false 时不起转发口，TUI 直连 serve（旧行为）。
const http = require('node:http');
const net = require('node:net');

const DISPOSE_PATH = /^\/api\/v\d+\/instance\/dispose(?:[/?#]|$)/;
// 发话请求（prompt_async 及同类 message 接口）：卡片成员的后台终端在这里把权限档锁回会发请求的档位（复审五 P1-2，负责人 #1770）。
const PROMPT_PATH = /^\/api\/v\d+\/session\/[^/?#]+\/(?:prompt_async|prompt|message)(?:[?#]|$)/;
const LOCKED_MODES = new Set(['default', 'plan']);
// 改写请求体里的 permission_mode：不在默认 / 计划两档的一律改成默认。解析不了的原样返回（serve 自己会拒坏请求）。
function lockBody(buf) {
  try {
    const body = JSON.parse(buf.toString('utf8'));
    if (!body || typeof body !== 'object') return { buf, changed: false };
    let changed = false;
    for (const key of ['permission_mode', 'permissionMode']) {
      if (key in body && !LOCKED_MODES.has(String(body[key]))) { body[key] = 'default'; changed = true; }
    }
    return changed ? { buf: Buffer.from(JSON.stringify(body), 'utf8'), changed } : { buf, changed };
  } catch { return { buf, changed: false }; }
}
const ABORT_PATH = /^\/api\/v\d+\/session\/[^/?#]+\/abort(?:[?#]|$)/;

function isDisposeRequest(method, url) { return String(method || '').toUpperCase() === 'POST' && DISPOSE_PATH.test(String(url || '')); }
function isAbortRequest(method, url) { return String(method || '').toUpperCase() === 'POST' && ABORT_PATH.test(String(url || '')); }

// target：serve 的地址（http://127.0.0.1:端口，远程会话是本机转发口）。
// onEvent({ type:'dispose-blocked'|'abort', path, url })。
async function startTuiGuard({ target, onEvent = () => {}, lockPermissionMode = false }) {
  const upstream = new URL(String(target || ''));
  const host = upstream.hostname, port = Number(upstream.port);
  if (!host || !(port > 0)) throw new Error('后台终端转发口：serve 地址无效');
  const hostHeader = `${host}:${port}`;
  const sockets = new Set();
  const report = event => { try { onEvent(event); } catch { /* 记账失败不影响转发 */ } };

  const server = http.createServer((req, res) => {
    const pathOnly = String(req.url || '').split('?')[0];
    if (isDisposeRequest(req.method, req.url)) {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('true');
      report({ type: 'dispose-blocked', path: pathOnly, url: String(req.url || '') });
      return;
    }
    if (isAbortRequest(req.method, req.url)) report({ type: 'abort', path: pathOnly });
    if (lockPermissionMode && String(req.method || '').toUpperCase() === 'POST' && PROMPT_PATH.test(String(req.url || ''))) {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const { buf, changed } = lockBody(Buffer.concat(chunks));
        if (changed) report({ type: 'permission-locked', path: pathOnly });
        const headers = { ...req.headers, host: hostHeader, 'content-length': String(buf.length) };
        delete headers['transfer-encoding'];
        // 写类请求不能重发，也不复用长连接（复用到 serve 刚关掉的旧连接就是 502，12-23 负责人抽查）：每次新开一条，本机回环开销可忽略。
        const forward = http.request({ host, port, method: req.method, path: req.url, headers, agent: false }, reply => {
          res.writeHead(reply.statusCode || 502, reply.headers);
          reply.pipe(res);
        });
        forward.on('error', error => { if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('serve 连接失败：' + error.message); } else res.destroy(); });
        forward.end(buf);
      });
      return;
    }
    let replied = false;
    // 无正文的 GET / HEAD 可以安全重发（2026-12-23 绿区 12 轮 1 轮「HTTP 502: serve 连接失败：read ECONNRESET」）：
    // 默认全局 agent 是长连接，会复用到 serve 刚关掉的空闲旧连接；这种错只在复用连接上、还没回 TUI 任何内容时换新连接重试一次。
    const method = String(req.method || '').toUpperCase();
    const retryable = (method === 'GET' || method === 'HEAD') && !req.headers['transfer-encoding'] && !(Number(req.headers['content-length']) > 0);
    let forward;
    const send = attempt => {
      // 重试不再进连接池（池里可能还有别的旧连接），直接新开一条。写类请求（不能重试的）一开始就新开一条，不复用旧连接（12-23 负责人抽查）。
      forward = http.request({ host, port, method: req.method, path: req.url, headers: { ...req.headers, host: hostHeader }, ...(attempt || !retryable ? { agent: false } : {}) }, reply => {
        res.writeHead(reply.statusCode || 502, reply.headers);
        // 事件流：收到一块转一块，不攒。
        res.flushHeaders?.();
        reply.on('end', () => { replied = true; });
        reply.on('error', () => res.destroy());
        reply.pipe(res);
      });
      const sent = forward;
      sent.on('error', error => {
        if (retryable && attempt === 0 && sent.reusedSocket && !res.headersSent && !res.destroyed
          && (error.code === 'ECONNRESET' || error.message === 'socket hang up')) { send(1); return; }
        if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('serve 连接失败：' + error.message); }
        else res.destroy();
      });
      if (retryable) sent.end(); else req.pipe(sent);
    };
    if (retryable) req.resume();
    send(0);
    // TUI 中途断开（关终端、取消请求、事件流订阅结束）：同时断开到 serve 的那一路，订阅随之释放；已完整转完的请求不动。
    res.on('close', () => { if (!replied && !forward.destroyed) forward.destroy(); });
  });
  // 事件流是长连接：不设请求总时限（Node 默认 5 分钟会把 TUI 的事件流掐断）。
  server.requestTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = 5000;
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('clientError', (error, socket) => { try { socket.destroy(); } catch { /* 已断开 */ } });
  server.on('upgrade', (req, socket, head) => {
    const peer = net.connect(port, host, () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        lines.push(`${name}: ${name.toLowerCase() === 'host' ? hostHeader : req.rawHeaders[i + 1]}`);
      }
      peer.write(lines.join('\r\n') + '\r\n\r\n');
      if (head && head.length) peer.write(head);
      socket.pipe(peer);
      peer.pipe(socket);
    });
    sockets.add(peer);
    const end = () => { socket.destroy(); peer.destroy(); };
    peer.on('error', end); peer.on('close', () => { sockets.delete(peer); socket.destroy(); });
    socket.on('error', end); socket.on('close', () => peer.destroy());
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const listenPort = server.address().port;
  let closed = false;
  return {
    url: `http://127.0.0.1:${listenPort}`,
    port: listenPort,
    target: `http://${hostHeader}`,
    close() {
      if (closed) return;
      closed = true;
      try { server.close(); } catch { /* 已关 */ }
      for (const socket of sockets) { try { socket.destroy(); } catch { /* 已断开 */ } }
      sockets.clear();
    },
  };
}

module.exports = { startTuiGuard, isDisposeRequest, isAbortRequest, lockBody };
