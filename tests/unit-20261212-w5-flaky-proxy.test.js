'use strict';
// W5 真机驱动用的可开关代理（tests/helpers/w5-flaky-proxy.js）：本机回环上验 CONNECT 隧道、普通 HTTP 转发、断网掐断在途 + 拒新、恢复。
const test = require('node:test'), assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { startFlakyProxy } = require('./helpers/w5-flaky-proxy.js');

function origin() {
  return new Promise(resolve => {
    const s = http.createServer((req, res) => {
      if (req.url === '/slow') { res.write('partial'); return; } // 不结束：用来测断网掐断在途连接
      res.end('hello ' + req.url);
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}
const viaPlain = (proxyPort, targetPort, p) => new Promise((resolve, reject) => {
  const req = http.request({ agent: false, host: '127.0.0.1', port: proxyPort, method: 'GET', path: `http://127.0.0.1:${targetPort}${p}`, headers: { host: `127.0.0.1:${targetPort}` } }, res => {
    let body = ''; res.on('data', d => { body += d; }); res.on('end', () => resolve(body));
  });
  req.on('error', reject); req.setTimeout(3000, () => req.destroy(new Error('timeout'))); req.end();
});
const viaConnect = (proxyPort, targetPort, p) => new Promise((resolve, reject) => {
  const sock = net.connect(proxyPort, '127.0.0.1', () => sock.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`));
  let stage = 0, buf = '';
  sock.on('data', d => {
    buf += d.toString();
    if (stage === 0 && /\r\n\r\n/.test(buf)) { assert.match(buf, /^HTTP\/1\.1 200/); stage = 1; buf = ''; sock.write(`GET ${p} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`); }
  });
  sock.on('end', () => resolve(buf)); sock.on('close', () => resolve(buf)); sock.on('error', reject);
  sock.setTimeout(3000, () => sock.destroy(new Error('timeout')));
});

test('代理：CONNECT 和普通 HTTP 都能转发；断网时拒新连接并掐断在途的；恢复后照常', async () => {
  const o = await origin();
  const port = o.address().port;
  const proxy = await startFlakyProxy();
  try {
    assert.match(await viaPlain(proxy.port, port, '/a'), /hello \/a/);
    assert.match(await viaConnect(proxy.port, port, '/b'), /hello \/b/);
    assert.equal(proxy.stat.connects, 2);
    // 在途连接：断网时被掐断。
    const inflight = new Promise(resolve => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: `http://127.0.0.1:${port}/slow` }, res => { res.on('data', () => {}); res.on('close', () => resolve('closed')); res.on('error', () => resolve('closed')); });
      req.on('error', () => resolve('closed')); req.end();
    });
    await new Promise(r => setTimeout(r, 200));
    proxy.down();
    assert.equal(await inflight, 'closed');
    await assert.rejects(viaPlain(proxy.port, port, '/c'));
    assert.equal(proxy.stat.refused, 1);
    proxy.up();
    assert.match(await viaPlain(proxy.port, port, '/d'), /hello \/d/);
    assert.ok(proxy.stat.events.some(e => /DOWN/.test(e)) && proxy.stat.events.some(e => /UP$/.test(e)));
  } finally { proxy.close(); o.close(); }
});
