'use strict';
// 发布前审查（第二轮）回归：非流式错误体的鉴权直停、拉起反代可取消、反代保活、公司版进展卡未开启不代写、纯网关蒸馏可走接口、冒烟脚本无个人信息。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rt = require('../core/feature-runtime');
const scheduler = require('../core/feature-runtime/scheduler');

function setup(fetchImpl, ensureProxy = async () => {}) {
  scheduler.reset(); scheduler.configure({ slots: 4, reserveForCaption: 1, batchMax: 1 });
  rt.configure({ fetchImpl, ensureProxy, route: ({ model }) => ({ baseURL: 'http://127.0.0.1:1/v1', key: 'k', model: model || 'm' }), dataDir: 'X',
    detect: () => ({ company: true, gateway: false }), routes: () => ({ featurePreference: () => null, featureMode: () => '' }) });
}
const user = [{ role: 'user', content: 'hi' }];

test('非流式 200 响应体里的鉴权错误（type）直停、不降级', async () => {
  let n = 0;
  setup(async () => { n++; return new Response(JSON.stringify({ error: { type: 'authentication_error', message: 'login' } }), { status: 200, headers: { 'content-type': 'application/json' } }); });
  const r = await rt.runInterface({ feature: 'forum', messages: user });
  assert.equal(r.failure.kind, 'auth'); assert.equal(r.failure.fallback, false); assert.equal(n, 1);
});

test('首次拉起反代时用户取消：立即返回已取消，不等拉起结束', async () => {
  setup(async () => { throw new Error('不该请求'); }, () => new Promise(r => setTimeout(r, 5000)));
  const ac = new AbortController(); setTimeout(() => ac.abort(), 30);
  const t0 = Date.now();
  const r = await rt.runInterface({ feature: 'forum', messages: user, signal: ac.signal });
  assert.equal(r.failure.kind, 'aborted'); assert.ok(Date.now() - t0 < 1000);
  const r2 = await rt.runToolLoop({ feature: 'desk', messages: user, signal: AbortSignal.abort(), tools: [{ name: 't', description: 't', parameters: { type: 'object', properties: {} }, run: async () => 1 }] });
  assert.equal(r2.failure.kind, 'aborted');
});

test('反代保活：接口调用进行中或刚用过算在用，主进程反代 isEnabled 已接上', async () => {
  let release;
  setup(() => new Promise(r => { release = () => r(new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', { headers: { 'content-type': 'text/event-stream' } })); }));
  const p = rt.runInterface({ feature: 'forum', messages: user });
  await new Promise(r => setImmediate(r));
  assert.equal(rt.inUse(), true);
  release(); await p;
  assert.equal(rt.inUse(), true, '10 分钟内用过仍算在用');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /isEnabled:[\s\S]{0,1200}require\('\.\/core\/feature-runtime'\)\.inUse\(\)/);
});

test('公司版进展卡：没在设置里选后端或方式时不调接口（走原路径，按公司策略不代写）；选了才走接口', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-explicit-'));
  const cfg = require('../core/company-api-config'), dd = require('../core/data-dir'), routes = require('../core/codeagent-assistant-route');
  const orig = { isCompany: cfg.isCompany, get: dd.getHubDataDir };
  cfg.isCompany = () => true; dd.getHubDataDir = () => dir;
  try {
    let asked = 0;
    const runtime = { resolveRuntime: () => ({ mode: 'interface', source: 'company', model: '', chain: [] }), runInterface: async () => { asked++; return { ok: true, text: '一句话', model: 'm' }; } };
    const PC = require('../main/progress-card-service');
    let legacyRan = 0;
    const spawnImpl = () => { legacyRan++; throw new Error('legacy'); };
    const summarize = PC.haikuSummarizer({ runtime, spawnImpl });
    await summarize('x').catch(() => {});
    assert.equal(asked, 0, '未开启不调接口');
    routes.setFeatureMode(dir, 'progress', 'interface');
    const out = await summarize('x');
    assert.equal(asked, 1); assert.match(String(out?.text ?? out), /一句话/);
  } finally { cfg.isCompany = orig.isCompany; dd.getHubDataDir = orig.get; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('冒烟脚本不含称呼与项目名', () => {
  const src = fs.readFileSync(path.join(__dirname, 'smoke-interface-text.js'), 'utf8');
  // 要拦的词用 Unicode 码点拼出，测试文件本身也不出现明文。
  const banned = [[0x7ed9, 0x7530, 0x54e5, 0x770b], [0x516d, 0x5c0f, 0x533a]].map(cs => String.fromCodePoint(...cs));
  for (const w of banned) assert.equal(src.includes(w), false);
});

test('蒸馏自己：本机没有 CodeAgent、接口方式可用（纯网关用户）时后端是接口，不判成「只统计」', () => {
  const { createSelfDistillService } = require('../main/self-distill-service');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-gw-'));
  try {
    const runtime = { resolveRuntime: () => ({ mode: 'interface', source: 'gateway', model: '', chain: [] }) };
    let svc = createSelfDistillService({ dataDir, getAssistant: () => null, resolveBackend: () => null, findCommand: () => '', interfaceRuntime: () => runtime });
    assert.match(svc.status().backendLabel, /接口/);
    svc = createSelfDistillService({ dataDir, getAssistant: () => null, resolveBackend: () => null, findCommand: () => '', interfaceRuntime: null });
    assert.match(svc.status().backendLabel, /只统计/, '没注入运行时照旧');
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('首次打开竞态：没指定模型、内置默认模型 404「未注册」时等目录更新换默认模型重试一次，不降级；指定了模型不重试', async () => {
  let current = 'GLM-5.2-WX'; const asked = [];
  scheduler.reset();
  rt.configure({ ensureProxy: async () => {}, dataDir: 'X', detect: () => ({ company: true, gateway: false }), routes: () => ({ featurePreference: () => null, featureMode: () => '' }),
    route: ({ model }) => ({ baseURL: 'http://127.0.0.1:1/v1', key: 'k', model: model || current }),
    fetchImpl: async (url, init) => {
      const m = JSON.parse(init.body).model; asked.push(m);
      if (m === 'GLM-5.2-WX') { setTimeout(() => { current = 'Glm-5.3'; }, 0); return new Response(JSON.stringify({ error: { message: 'The model is not registered, please request other model' } }), { status: 404 }); }
      return new Response('data: {"choices":[{"delta":{"content":"好"}}]}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    } });
  const r = await rt.runInterface({ feature: 'help', messages: user });
  assert.equal(r.ok, true); assert.equal(r.model, 'Glm-5.3'); assert.deepEqual(asked, ['GLM-5.2-WX', 'Glm-5.3']);
  asked.length = 0; current = 'GLM-5.2-WX';
  const r2 = await rt.runInterface({ feature: 'help', messages: user, model: 'GLM-5.2-WX' });
  assert.equal(r2.ok, false); assert.deepEqual(asked, ['GLM-5.2-WX'], '调用方指定的模型不擅自换');
  asked.length = 0; current = 'GLM-5.2-WX';
  const r3 = await rt.runToolLoop({ feature: 'desk', messages: user, tools: [{ name: 't', description: 't', parameters: { type: 'object', properties: {} }, run: async () => 1 }] });
  assert.equal(r3.ok, true); assert.deepEqual(asked, ['GLM-5.2-WX', 'Glm-5.3']);
});

test('默认模型不写死：没指定模型时先等账号模型目录落盘再选默认（等到就用目录里的默认）；网关与指定模型不等', async () => {
  let ready = false; const routed = [];
  scheduler.reset();
  rt.configure({ ensureProxy: async () => {}, dataDir: 'X', detect: () => ({ company: true, gateway: false }), routes: () => ({ featurePreference: () => null, featureMode: () => '' }),
    waitCatalogWithInjectedRoute: true, catalogWaitMs: 3000, catalogReady: () => ready,
    route: ({ model }) => { routed.push(ready); return { baseURL: 'http://127.0.0.1:1/v1', key: 'k', model: model || (ready ? 'Glm-5.3' : 'GLM-5.2-WX') }; },
    fetchImpl: async () => new Response('data: {"choices":[{"delta":{"content":"好"}}]}\n\n', { headers: { 'content-type': 'text/event-stream' } }) });
  setTimeout(() => { ready = true; }, 300);
  const t0 = Date.now();
  const r = await rt.runInterface({ feature: 'help', messages: user });
  assert.equal(r.model, 'Glm-5.3'); assert.ok(Date.now() - t0 >= 250); assert.deepEqual(routed, [true]);
  ready = false; routed.length = 0;
  await rt.runInterface({ feature: 'help', messages: user, model: 'deepseek-v4.1-flash-1017' });
  assert.deepEqual(routed, [false], '指定了模型不等目录');
  routed.length = 0;
  await rt.runInterface({ feature: 'help', messages: user, source: 'gateway' });
  assert.deepEqual(routed, [false], '网关不等公司模型目录');
  rt.configure({ waitCatalogWithInjectedRoute: false, catalogWaitMs: 8000 });
});

test('审查：目录一直不落盘时每个数据目录只等一次；网关 404 不走换默认模型重试', async () => {
  const client = require('../core/feature-runtime/client');
  client.resetCatalogWait();
  const asked = [];
  scheduler.reset();
  rt.configure({ ensureProxy: async () => {}, dataDir: 'Y', detect: () => ({ company: true, gateway: true }), routes: () => ({ featurePreference: () => null, featureMode: () => '' }),
    waitCatalogWithInjectedRoute: true, catalogWaitMs: 400, catalogReady: () => false,
    route: ({ model }) => ({ baseURL: 'http://127.0.0.1:1/v1', key: 'k', model: model || 'GLM-5.2-WX' }),
    fetchImpl: async (url, init) => { asked.push(JSON.parse(init.body).model); return new Response(JSON.stringify({ error: { message: 'The model is not registered' } }), { status: 404 }); } });
  let t0 = Date.now();
  await rt.runInterface({ feature: 'help', messages: user, source: 'gateway' });
  assert.ok(Date.now() - t0 < 300, '网关不等公司模型目录'); assert.equal(asked.length, 1, '网关 404 不重试');
  t0 = Date.now();
  await rt.runInterface({ feature: 'forum', messages: user, source: 'company' });
  const first = Date.now() - t0;
  assert.ok(first >= 380, '第一次等满上限');
  t0 = Date.now(); asked.length = 0;
  rt.configure({ fetchImpl: async () => new Response('data: {"choices":[{"delta":{"content":"好"}}]}\n\n', { headers: { 'content-type': 'text/event-stream' } }) });
  await rt.runInterface({ feature: 'forum', messages: user, source: 'company' });
  assert.ok(Date.now() - t0 < 200, '同一数据目录第二次不再等');
  rt.configure({ waitCatalogWithInjectedRoute: false, catalogWaitMs: 8000 });
  client.resetCatalogWait();
});
