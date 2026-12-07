'use strict';
// 后台终端（CodeAgent TUI）的本机转发口（core/codeagent-tui-guard.js）：其余请求原样转给 serve（含事件流、WebSocket 升级），
// 只拦拆实例请求（2026-12-07 黄区实证：TUI 中断时调 POST /api/v2/instance/dispose，卡片事件流被切断）。
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const test = require('node:test');
const { startTuiGuard, isDisposeRequest, isAbortRequest } = require('../core/codeagent-tui-guard');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function upstream(t) {
  const calls = [];
  const streams = new Set();
  const server = http.createServer((req, res) => {
    calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, host: req.headers.host });
    if (req.url.startsWith('/api/v2/event')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"type":"server.connected"}\n\n');
      streams.add(res);
      res.on('close', () => streams.delete(res));
      return;
    }
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      res.writeHead(req.url.includes('missing') ? 404 : 200, { 'Content-Type': 'application/json', 'X-Upstream': '1' });
      res.end(JSON.stringify({ path: req.url, body: Buffer.concat(chunks).toString() }));
    });
  });
  const upgraded = new Set();
  server.on('upgrade', (req, socket) => {
    upgraded.add(socket);
    calls.push({ method: 'UPGRADE', url: req.url, host: req.headers.host });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', data => socket.write('echo:' + data.toString()));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  // 升级后的连接已脱离 HTTP 服务，closeAllConnections 管不到：自己断开，否则 close 一直等。
  t.after(async () => { for (const s of [...streams, ...upgraded]) s.destroy(); server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); });
  return { calls, streams, server, url: `http://127.0.0.1:${server.address().port}`, port: server.address().port };
}

test('只认拆实例与停止请求的写法', () => {
  assert.equal(isDisposeRequest('POST', '/api/v2/instance/dispose'), true);
  assert.equal(isDisposeRequest('post', '/api/v1/instance/dispose?directory=C%3A%5Cw'), true);
  assert.equal(isDisposeRequest('GET', '/api/v2/instance/dispose'), false);
  assert.equal(isDisposeRequest('POST', '/api/v2/instance/disposed'), false);
  assert.equal(isDisposeRequest('POST', '/api/v2/session/x/instance/dispose'), false);
  assert.equal(isAbortRequest('POST', '/api/v2/session/abc-1/abort?directory=x'), true);
  assert.equal(isAbortRequest('POST', '/api/v2/session/abc-1/abort/more'), false);
});

test('普通请求原样转发（方法、正文、认证头、状态码、响应头）；拆实例就地回 true、不转发；停止照常转发并记一笔', async t => {
  const up = await upstream(t);
  const events = [];
  const guard = await startTuiGuard({ target: up.url, onEvent: event => events.push(event) });
  t.after(() => guard.close());
  assert.match(guard.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(guard.target, up.url);

  const res = await fetch(guard.url + '/api/v2/session/s1/prompt_async?directory=x', { method: 'POST', headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' }, body: '{"parts":[]}' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-upstream'), '1');
  assert.deepEqual(await res.json(), { path: '/api/v2/session/s1/prompt_async?directory=x', body: '{"parts":[]}' });
  const forwarded = up.calls.at(-1);
  assert.equal(forwarded.auth, 'Bearer tok', '认证头原样带过去');
  assert.equal(forwarded.host, `127.0.0.1:${up.port}`);

  const missing = await fetch(guard.url + '/api/v2/missing');
  assert.equal(missing.status, 404, '上游的状态码原样回');

  const dispose = await fetch(guard.url + '/api/v2/instance/dispose?directory=x', { method: 'POST', headers: { Authorization: 'Bearer tok' } });
  assert.equal(dispose.status, 200);
  assert.equal(await dispose.text(), 'true');
  assert.ok(!up.calls.some(call => call.url.includes('/instance/dispose')), '拆实例请求没有到 serve');
  assert.deepEqual(events.filter(e => e.type === 'dispose-blocked').map(e => e.path), ['/api/v2/instance/dispose']);

  const abort = await fetch(guard.url + '/api/v2/session/s1/abort', { method: 'POST', headers: { Authorization: 'Bearer tok' } });
  assert.equal(abort.status, 200);
  assert.ok(up.calls.some(call => call.url === '/api/v2/session/s1/abort'), '停止照常转发');
  assert.ok(events.some(e => e.type === 'abort'));
});

test('拆实例请求带查询串也一律就地拦下，记下的地址带查询串', async t => {
  const up = await upstream(t);
  const events = [];
  const guard = await startTuiGuard({ target: up.url, onEvent: event => events.push(event) });
  t.after(() => guard.close());
  const res = await fetch(guard.url + '/api/v2/instance/dispose?directory=y', { method: 'POST', headers: { Authorization: 'Bearer tok' } });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'true');
  assert.ok(!up.calls.some(call => call.url.includes('/instance/dispose')), '没有转给 serve');
  assert.equal(events.at(-1).type, 'dispose-blocked');
  assert.equal(events.at(-1).url, '/api/v2/instance/dispose?directory=y');
});

test('事件流边收边转，不攒到结束；TUI 断开时到 serve 的订阅一并释放；超过 5 分钟的长连接不会被转发口掐断（不设请求时限）', async t => {
  const up = await upstream(t);
  const guard = await startTuiGuard({ target: up.url });
  t.after(() => guard.close());
  const controller = new AbortController();
  const res = await fetch(guard.url + '/api/v2/event?directory=x', { signal: controller.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /server\.connected/);
  for (let i = 0; i < 50 && up.streams.size === 0; i++) await wait(10);
  assert.equal(up.streams.size, 1);
  for (const s of up.streams) s.write('data: {"type":"session.status"}\n\n');
  const second = new TextDecoder().decode((await reader.read()).value);
  assert.match(second, /session\.status/, '上游写一块，TUI 立刻收到一块');
  controller.abort();
  for (let i = 0; i < 100 && up.streams.size > 0; i++) await wait(10);
  assert.equal(up.streams.size, 0, 'TUI 断开后上游订阅释放');
});

test('WebSocket 升级原样转发（双向透传）', async t => {
  const up = await upstream(t);
  const guard = await startTuiGuard({ target: up.url });
  t.after(() => guard.close());
  const socket = net.connect(guard.port, '127.0.0.1');
  t.after(() => socket.destroy());
  await new Promise(resolve => socket.once('connect', resolve));
  socket.write('GET /api/v2/pty?x=1 HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
  let got = '';
  socket.on('data', data => { got += data.toString(); });
  for (let i = 0; i < 100 && !got.includes('101'); i++) await wait(10);
  assert.match(got, /101 Switching Protocols/);
  socket.write('hello');
  for (let i = 0; i < 100 && !got.includes('echo:hello'); i++) await wait(10);
  assert.match(got, /echo:hello/);
  const call = up.calls.find(c => c.method === 'UPGRADE');
  assert.equal(call.url, '/api/v2/pty?x=1');
  assert.equal(call.host, `127.0.0.1:${up.port}`);
});

test('上游连不上回 502；关掉转发口后不再接受连接', async t => {
  const up = await upstream(t);
  const guard = await startTuiGuard({ target: up.url });
  await new Promise(resolve => { up.server.closeAllConnections?.(); up.server.close(resolve); });
  const res = await fetch(guard.url + '/api/v2/session');
  assert.equal(res.status, 502);
  guard.close();
  await assert.rejects(fetch(guard.url + '/api/v2/session'));
  await assert.rejects(startTuiGuard({ target: 'not a url' }));
});
