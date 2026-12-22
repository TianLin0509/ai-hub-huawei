'use strict';
// 卡片（共享 serve）建会话时选带括号、空格、线路前缀的模型（2026-12-16 同事反馈，v5.6.343）：
// 选「GLM-5.3-Auto(Volcano-MaaS) · W3」发「你好」，卡片报「模型名称无效」回落终端。根因：建会话时先用只许字母数字 ._- 的规则
// 卡原始显示名（v5.6.80 起），中途换模型却交给清单认——两条路口径不一。修后两条路都按 serve 模型清单认成 id 再校验。
const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { CodeAgentServeClient } = require('../core/codeagent-serve-client');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');

// 清单样本按公司真机 /api/v2/config/providers 的结构（providers[].models 是 id → 详情的表）。
// 名字写法取自真实菜单与清单：带括号的线路名（id 与显示名相同、或 id 是内部名）、带空格、Custom 组的「供应商/名字」。
const PROVIDERS = { providers: [
  { id: 'w3', name: 'Built-in', status: 'available', models: {
    'GLM-5.3-Auto(Volcano-MaaS)': { id: 'GLM-5.3-Auto(Volcano-MaaS)', display_name: 'GLM-5.3-Auto(Volcano-MaaS)' },
    'maas-glm-5-2-tencent': { id: 'maas-glm-5-2-tencent', display_name: 'GLM-5.2-Auto(Tencent-MaaS)' },
    'kimi-k3-ascend': { id: 'kimi-k3-ascend', display_name: 'Kimi K3 (Ascend)' },
    'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto' },
  } },
  { id: 'cannbotprovider', name: 'Custom', status: 'available', models: {
    'GLM-5.3': { id: 'GLM-5.3', display_name: 'GLM-5.3' },
  } },
] };

async function fakeServe(t, { model = '', provider = '', body = PROVIDERS } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
      if (req.url.startsWith('/api/v2/config/providers')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(body)); }
      if (req.method === 'POST' && req.url.startsWith('/api/v2/session')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ id: 'ses_1' })); }
      res.writeHead(404); res.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = new CodeAgentServeClient({ host: { port: server.address().port, token: 't' }, cwd: __dirname, model, provider });
  return { client, calls };
}

// 走真实的建会话顺序：AcpSession.start 先 session/new（_create），再 configure({ model }, starting=true)。
async function startCard(t, model, provider = '') {
  const { client, calls } = await fakeServe(t, { model, provider });
  const session = Object.create(CodeAgentServeSession.prototype);
  Object.assign(session, { client, options: { model, provider }, active: null, bootstrapping: true, start: async () => {}, persist() {}, emit() {} });
  await client.request('session/new', {});
  const result = await session.configure({ model }, true);
  const created = calls.find(c => c.method === 'POST');
  return { result, created, client, calls };
}

const CASES = [
  // [选中的显示名, 线路, 期望 id, 期望线路]
  ['GLM-5.3-Auto(Volcano-MaaS)', '', 'GLM-5.3-Auto(Volcano-MaaS)', 'w3'],
  ['GLM-5.3-Auto(Volcano-MaaS)', 'w3', 'GLM-5.3-Auto(Volcano-MaaS)', 'w3'],
  ['GLM-5.2-Auto(Tencent-MaaS)', '', 'maas-glm-5-2-tencent', 'w3'],
  ['GLM-5.2-Auto(Tencent-MaaS)', 'w3', 'maas-glm-5-2-tencent', 'w3'],
  ['Kimi K3 (Ascend)', '', 'kimi-k3-ascend', 'w3'],
  ['cannbotprovider/GLM-5.3', '', 'GLM-5.3', 'cannbotprovider'],
  ['GLM-5.2-WX-Auto', '', 'GLM-5.2-WX-Auto', 'w3'],
];

for (const [name, provider, id, route] of CASES) {
  test(`卡片建会话：选「${name}」${provider ? '（线路 ' + provider + '）' : ''}按清单认成 ${id}，不报「模型名称无效」`, async t => {
    const { result, created, client } = await startCard(t, name, provider);
    assert.equal(result.modelId, id);
    assert.equal(client.model, id);
    assert.equal(client.provider, route);
    // 建会话请求里带的就是清单里的 id 和线路，不是显示名，也没有空着按服务端默认模型发。
    assert.deepEqual(created.body.model, { providerID: route, id });
  });
}

test('卡片建会话：清单里认不出、名字又不是合法 id（控制字符、空格且清单没有）时仍报「模型名称无效」', async t => {
  await assert.rejects((async () => (await startCard(t, 'No Such Model (X)')).result)(), /模型名称无效/);
});

test('中途换模型与建会话同一口径：带括号的显示名两条路都认成同一个 id', async t => {
  const { client } = await fakeServe(t, { model: 'GLM-5.2-WX-Auto', provider: 'w3' });
  const session = Object.create(CodeAgentServeSession.prototype);
  Object.assign(session, { client, options: {}, active: null, modelSwitchInFlight: new Set(), bootstrapping: true, start: async () => {}, persist() {}, emit() {} });
  const mid = await session.configure({ model: 'GLM-5.2-Auto(Tencent-MaaS)' });
  const { result: atStart } = await startCard(t, 'GLM-5.2-Auto(Tencent-MaaS)');
  assert.equal(mid.modelId, 'maas-glm-5-2-tencent');
  assert.equal(session.modelSwitchInFlight.size, 0);
  assert.equal(atStart.modelId, mid.modelId);
});

// ---- 审查 P1 补充 ----
async function startWith(t, body, model, { failCatalog = false, clientModel = model, clientProvider = '' } = {}) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url.startsWith('/api/v2/config/providers')) {
        if (failCatalog) { res.writeHead(503); return res.end('{}'); }
        res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(body));
      }
      if (req.method === 'POST') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ id: 'ses_1' })); }
      res.writeHead(404); res.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = new CodeAgentServeClient({ host: { port: server.address().port, token: 't' }, cwd: __dirname, model: clientModel, provider: clientProvider });
  const session = Object.create(CodeAgentServeSession.prototype);
  Object.assign(session, { client, options: { model: clientModel, provider: clientProvider }, active: null, bootstrapping: true, start: async () => {}, persist() {}, emit() {} });
  await client.request('session/new', {});
  const result = await session.configure({ model }, true);
  return { result, client };
}

test('审查：「供应商/名字」写法、同一 id 挂两条线路时选前缀那条线路', async t => {
  const body = { providers: [
    { id: 'w3', status: 'available', models: { 'GLM-5.3': { id: 'GLM-5.3' } } },
    { id: 'cannbotprovider', status: 'available', models: { 'GLM-5.3': { id: 'GLM-5.3' } } },
  ] };
  const { client } = await startWith(t, body, 'cannbotprovider/GLM-5.3');
  assert.equal(client.model, 'GLM-5.3');
  assert.equal(client.provider, 'cannbotprovider');
});

test('审查：显示名精确命中优先于另一条 id 的规范化命中', async t => {
  const body = { providers: [{ id: 'w3', status: 'available', models: {
    a: { id: 'model-plus', display_name: 'Qwen3-Coder+' }, b: { id: 'qwen3-coder', display_name: 'Qwen3-Coder' } } }] };
  const { client } = await startWith(t, body, 'Qwen3-Coder+');
  assert.equal(client.model, 'model-plus');
});

test('审查：启动回放的模型和建连接时不同、没给线路时按清单重认线路，不沿用旧线路', async t => {
  const body = { providers: [
    { id: 'w3', status: 'available', models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto' } } },
    { id: 'cannbotprovider', status: 'available', models: { 'custom-model': { id: 'custom-model' } } },
  ] };
  const { client } = await startWith(t, body, 'custom-model', { clientModel: 'GLM-5.2-WX-Auto', clientProvider: 'w3' });
  assert.equal(client.model, 'custom-model');
  assert.equal(client.provider, 'cannbotprovider');
});

test('审查：读不到模型清单时，带括号的显示名不悄悄按服务端默认模型发，明说认不出', async t => {
  await assert.rejects(startWith(t, PROVIDERS, 'GLM-5.2-Auto(Tencent-MaaS)', { failCatalog: true }), /暂时无法确认选定的模型 GLM-5.2-Auto\(Tencent-MaaS\)/);
});

test('审查：接回已有会话（session/load）时带括号的显示名同样认成 id、补上线路', async t => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url.startsWith('/api/v2/config/providers')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(PROVIDERS)); }
      if (req.method === 'GET' && /^\/api\/v2\/session\/ses_old(?:\?|$)/.test(req.url)) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ id: 'ses_old' })); }
      res.writeHead(404); res.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const model = 'GLM-5.2-Auto(Tencent-MaaS)';
  const client = new CodeAgentServeClient({ host: { port: server.address().port, token: 't' }, cwd: __dirname, model });
  const session = Object.create(CodeAgentServeSession.prototype);
  Object.assign(session, { client, options: { model }, active: null, bootstrapping: true, start: async () => {}, persist() {}, emit() {} });
  await client.request('session/load', { sessionId: 'ses_old' });
  const result = await session.configure({ model }, true);
  assert.equal(result.modelId, 'maas-glm-5-2-tencent');
  assert.equal(client.provider, 'w3');
});
