'use strict';
// 全新数据目录、每个接口化功能各自当第一个调用方（2026-12-06 全新用户验收：第一个用到模型的功能是 PPT 做页时整条失败）：
// 反代还在做首次签名初始化时，第一个调用方都要先等反代就绪、再发请求并成功，不因「谁先用」而不同；
// 首次初始化暂时性失败一次时，下一个调用方会让反代重做（main/company-proxy-service.js ensureReady，另见 unit-company-model-proxy）。
const test = require('node:test');
const assert = require('node:assert/strict');
const rt = require('../core/feature-runtime');
const client = require('../core/feature-runtime/client');
const scheduler = require('../core/feature-runtime/scheduler');
const catalog = require('../core/feature-runtime/catalog');

const SSE = text => new Response(`data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
const tool = { name: 'look', description: 'read', parameters: { type: 'object', properties: {} }, run: async () => 'ok' };

function freshProxy() {
  // 模拟反代首次初始化：第一个 ensureProxy 要 150 毫秒才就绪；就绪前到达的请求会被拒（503「正在准备」）。
  let ready = false, initializing = null;
  const events = [];
  const ensureProxy = async () => {
    events.push('ensure');
    if (ready) return;
    initializing ||= new Promise(r => setTimeout(() => { ready = true; events.push('ready'); r(); }, 150));
    await initializing;
  };
  const fetchImpl = async () => {
    events.push(ready ? 'fetch' : 'fetch-before-ready');
    if (!ready) return new Response(JSON.stringify({ error: { message: '公司模型反代正在准备公司上游' } }), { status: 503 });
    return SSE('好');
  };
  return { ensureProxy, fetchImpl, events };
}

for (const f of catalog.FEATURES.filter(x => x.modes.some(m => catalog.PROXY_MODES.includes(m)))) {
  test(`全新目录、${f.label}（${f.id}）第一个用：先等反代就绪再请求，一次成功`, async () => {
    const proxy = freshProxy();
    client.resetCatalogWait(); scheduler.reset();
    rt.configure({ ensureProxy: proxy.ensureProxy, fetchImpl: proxy.fetchImpl, dataDir: 'fresh-' + f.id,
      detect: () => ({ company: true, gateway: false }), routes: () => ({ featurePreference: () => null, featureMode: () => '' }),
      route: ({ model }) => ({ baseURL: 'http://127.0.0.1:1/v1', key: 'k', model: model || 'GLM-5.2-WX' }) });
    rt.revert(f.id);
    const messages = [{ role: 'user', content: 'hi' }];
    const first = f.modes.find(m => catalog.PROXY_MODES.includes(m));
    const r = first === 'toolloop'
      ? await rt.runToolLoop({ feature: f.id, messages, tools: [tool] })
      : await rt.runInterface({ feature: f.id, messages });
    assert.equal(r.ok, true, `${f.id}: ${JSON.stringify(r.failure || null)}`);
    assert.deepEqual(proxy.events.slice(0, 3), ['ensure', 'ready', 'fetch'], '就绪前不发请求');
    assert.ok(!proxy.events.includes('fetch-before-ready'));
    assert.equal(rt.downgraded(f.id), null, '没有因为首次初始化被降级');
  });
}
