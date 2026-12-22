'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { AgentCenterCloud, pageScript } = require('../core/skill-plaza/agentcenter-cloud');
const { catalog } = require('../core/skill-plaza/full-catalog');
const { codehubIssue: site } = require('../core/app-update/openx-config');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { pipeConnection } = require('../main/w3-edge-pipe');
const { openMarketPage } = require('../core/skill-plaza/market-page');
const { readInner } = require('../core/skill-plaza/inner-catalog');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 重放 w3-login-center 捕获异常时的返回形状，另用真实的管道定时器覆盖 timeout。
async function run(t, source, failure) {
  const inner = source === 'inner';
  const origin = inner ? site.origin : 'https://agent.example.org';
  const host = new URL(origin).host;
  const login = host.replace(/^(agent|open\.codehub)\./, 'login.');
  let event, reads = 0, rechecks = 0, time = 0;
  const now = () => time;
  t.mock.method(Date, 'now', now);
  const value = v => ({ result: { result: { value: v } } });
  const page = {
    on(fn) { event = fn; }, off() { event = null; }, closed: false,
    async send(method, params) {
      if (method === 'Page.navigate') {
        event?.({ method: 'Network.requestWillBeSent', params: { request: {
          url: origin + '/mcpService/query', headers: { 'X-CSRF-TOKEN': 'fixture' } } } });
        if (failure === 'offline') return { result: { errorText: 'net::ERR_INTERNET_DISCONNECTED' } };
        if (failure === 'nav-timeout') return { closed: true };
        return { result: { frameId: '1' } };
      }
      if (method !== 'Runtime.evaluate') return {};
      if (params.expression === 'location.host' || params.expression === 'location.origin') {
        if (failure !== 'read-timeout' && failure !== 'bad-json' && failure !== 'wrong-host') time += 21000;
        if (failure === 'location-timeout') return { closed: true };
        const domain = failure === 'login' ? login : failure === 'read-timeout' || failure === 'bad-json' || failure === 'wrong-host' ? host : 'chromewebdata';
        return value(params.expression === 'location.host' ? domain : domain === 'chromewebdata' ? 'null' : 'https://' + domain);
      }
      reads++;
      if (failure === 'bad-json') return value('not json');
      if (failure === 'wrong-host') return value(JSON.stringify({ host: 'chromewebdata', results: [] }));
      return { closed: true };
    },
  };
  const center = { withPage: async (_, fn) => {
    const r = await fn(page);
    if (r.needsLogin) rechecks++;
    return r;
  } };
  const cloud = new AgentCenterCloud({ domain: () => 'example.org', center: () => center, now });
  const res = await catalog(cloud, { source, signal: new AbortController().signal, notify() {} });
  assert.equal(event ?? null, null);
  if (failure === 'login') {
    assert.equal(rechecks, 1);
    assert.equal(res.needsLogin, true);
    assert.equal(reads, 0);
  } else {
    assert.equal(rechecks, 0, '网络故障不能触发门户复查');
    assert.equal(Object.hasOwn(res, 'needsLogin'), false);
    assert.match(res.error, /网络|超时|连不上|重试/);
    assert.equal(!!reads, ['read-timeout', 'bad-json', 'wrong-host'].includes(failure));
  }
}
for (const source of ['official', 'inner']) {
  for (const failure of ['offline', 'nav-timeout', 'error-page', 'location-timeout', 'read-timeout', 'login']) {
    test(source + ' ' + failure, t => run(t, source, failure));
  }
}
for (const failure of ['bad-json','wrong-host']) test('official ' + failure, t => run(t, 'official', failure));

for (const host of ['agent.example.org', 'login.example.org']) {
  test('跨域跳转时首次探测上下文已销毁，仍识别最终落点 ' + host, async () => {
    let reads = 0;
    const page = { send: async method => {
      if (method === 'Page.navigate') return { result: {} };
      if (++reads === 1) return { error: { code: -32000, message: 'Execution context was destroyed.' } };
      return { result: { result: { value: host } } };
    } };
    const r = await openMarketPage(page, 'https://agent.example.org', '官方市场', null,
      { now: () => reads * 11000 });
    assert.equal(reads, 2);
    if (host.startsWith('login.')) assert.equal(r.needsLogin, true);
    else assert.equal(r, null);
  });
}

test('跳转期间持续切换上下文仍受原等待时限约束', async () => {
  let time = 0;
  const page = { send: async method => {
    if (method === 'Page.navigate') return { result: {} };
    time += 21000;
    return { error: { code: -32000, message: 'Execution context was destroyed.' } };
  } };
  const r = await openMarketPage(page, 'https://agent.example.org', '官方市场', null, { now: () => time });
  assert.ok(r.error && !r.needsLogin);
});

// 让真实的 Edge 管道定时器到期。仅用不回应的内存流替代浏览器。
for (const op of ['Page.navigate', 'Runtime.evaluate', 'inner-read']) {
  test('Edge 管道超时后停止探测或明确报告全部仓库超时 ' + op, async t => {
    const writer = new EventEmitter();
    writer.write = () => true;
    const conn = pipeConnection({ stdio: [null, null, null, writer, new EventEmitter()] });
    const keepAlive = setTimeout(() => {}, 3000);
    t.after(() => clearTimeout(keepAlive));
    const timeout = await conn.send('Runtime.evaluate', {}, 5);
    assert.equal(timeout.timeout, true);
    assert.equal(conn.closed, false);
    let probes = 0;
    const page = { closed: conn.closed, send: async (method, params) => {
      if (method === 'Page.navigate') return method === op ? timeout : { result: {} };
      if (params.expression === 'location.host') {
        probes++;
        if (op === 'inner-read') return { result: { result: { value: new URL(site.origin).host } } };
      }
      return timeout;
    } };
    const r = op === 'inner-read'
      ? await readInner({ withPage: (_, visit) => visit(page) }, new AbortController().signal)
      : await openMarketPage(page, 'https://agent.example.org', '官方市场', null, { now: () => probes * 10000 });
    assert.equal(probes, op === 'Page.navigate' ? 0 : 1);
    assert.match(r.error, /网络/);
    assert.ok(!r.needsLogin);
  });
}

test('内源单仓超时不遮蔽其余三仓，刷新失败保留完整离线缓存', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-network-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let fail = true, reads = 0;
  const center = { withPage: async (_, visit) => visit({
    async send(method, params) {
      if (method === 'Page.navigate') return { result: {} };
      if (params.expression === 'location.host') return { result: { result: { value: new URL(site.origin).host } } };
      if (++reads === 1 && fail) return { closed: true };
      return { result: { result: { value: { url: site.repoUrl, list: [{ name: 'developer-test-agent' }] } } } };
    },
  }) };
  const cloud = new AgentCenterCloud({ dataDir, domain: () => 'example.org', center: () => center });
  const options = { source: 'inner', refresh: true, signal: new AbortController().signal, notify() {} };
  const partial = await catalog(cloud, options);
  assert.equal(partial.items.length, 3);
  assert.match(partial.error, /重试/);
  assert.equal(fs.readdirSync(dataDir).length, 0);
  reads = 0; fail = false;
  const full = await catalog(cloud, options);
  assert.equal(full.items.length, 4);
  const file = path.join(dataDir, 'skill-plaza-inner-v1.json');
  const before = fs.readFileSync(file);
  reads = 0; fail = true;
  let displayed;
  const stale = await catalog(cloud, { ...options, notify: old => { displayed = old; } });
  assert.ok(stale.stale && stale.error && !stale.needsLogin);
  assert.ok(displayed.cached && displayed.items.length === 4 && !stale.items);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('官方网关 502 错误页不触发登录，401 仍提示认证', async () => {
  const script = pageScript([{ key: 'skills', url: '/skills' }], 'fixture');
  for (const status of [502, 401]) {
    const text = await vm.runInNewContext(script, {
      location: { host: 'agent.example.org' },
      fetch: async () => ({ status, headers: { get: () => 'text/html' } }),
    });
    assert.equal(!!JSON.parse(text).results[0].login, status === 401);
  }
});
