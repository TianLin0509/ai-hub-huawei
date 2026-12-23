'use strict';
// 绿区真机 12 轮里 1 轮：TUI 屏上「Failed to load risks: HTTP 502: serve 连接失败：read ECONNRESET」。
// 根因：转发口用 Node 默认全局 agent（Node 19 起 keepAlive: true）发上游请求，会复用到 serve 刚关掉的空闲连接，
// 读到 ECONNRESET（或 socket hang up），转发口原样翻成 502。
// 修法：GET / HEAD 且没有请求体时，复用连接上的这两种错误、尚未向 TUI 写出响应，就换新连接重试一次；其余方法照旧 502。
const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { startTuiGuard } = require('../core/codeagent-tui-guard');

// 假 serve：每条连接只正常应答第一个请求，之后在这条连接上来的请求一律 RST。
async function resettingUpstream(t) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const socket = req.socket;
    socket.servedCount = (socket.servedCount || 0) + 1;
    calls.push({ method: req.method, url: req.url, nth: socket.servedCount });
    if (socket.servedCount > 1) { socket.resetAndDestroy(); return; }
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ path: req.url }));
    });
  });
  server.keepAliveTimeout = 60000;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); });
  return { calls, url: `http://127.0.0.1:${server.address().port}` };
}

// 客户端扮 TUI：和 TUI 一样用长连接（转发口转给 serve 的也就是 keep-alive）。
const tuiAgent = new http.Agent({ keepAlive: true });
test.after(() => tuiAgent.destroy());
function call(url, method, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, agent: tuiAgent, headers: body ? { 'Content-Type': 'application/json' } : {} }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('GET 复用到被 serve 重置的旧连接：转发口换新连接重试一次，TUI 拿到 200 而不是 502', async t => {
  const up = await resettingUpstream(t);
  const guard = await startTuiGuard({ target: up.url });
  t.after(() => guard.close());
  const first = await call(guard.url + '/api/v2/risks?directory=x', 'GET');
  assert.equal(first.status, 200);
  // 第二个请求会拿到上一条留在池里的空闲连接，serve 在这条连接上直接 RST。
  const second = await call(guard.url + '/api/v2/risks?directory=x', 'GET');
  assert.equal(second.status, 200, '旧代码在这里得到 502：' + second.text);
  assert.deepEqual(JSON.parse(second.text), { path: '/api/v2/risks?directory=x' });
  assert.deepEqual(up.calls.map(c => c.nth), [1, 2, 1], '被重置一次后在新连接上重发');
});

test('POST 不重试也不复用旧连接（负责人 12-23 抽查）：每条都新开连接，serve 照样会 RST 的旧连接碰不上；每条消息只到 serve 一次', async t => {
  for (const lockPermissionMode of [false, true]) {
    const up = await resettingUpstream(t);
    const guard = await startTuiGuard({ target: up.url, lockPermissionMode });
    t.after(() => guard.close());
    const path = lockPermissionMode ? '/api/v2/session/s1/prompt_async' : '/api/v2/session/s1/abort';
    for (let n = 1; n <= 3; n++) {
      const r = await call(guard.url + path, 'POST', JSON.stringify({ n }));
      assert.equal(r.status, 200, (lockPermissionMode ? '改权限档分支' : '通用分支') + ` 第 ${n} 条：旧代码第 2 条起复用到被 RST 的连接得到 502：${r.text}`);
    }
    assert.deepEqual(up.calls.map(c => c.nth), [1, 1, 1], '每条都在新连接上、各只发一次');
  }
});
