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
