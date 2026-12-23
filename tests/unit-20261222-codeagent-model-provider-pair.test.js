'use strict';
// CodeAgent 卡片会话的模型和线路必须成对写回、成对取用（用户反馈 #2997 / #2998，2026-12-22）：
// #2997 卡片里打 /model 换了模型，重建会话后又回到旧模型——只有下拉切换写回档案，/model 走的 configure 不写回。
// #2998 自动换模型后线路还留着旧模型的（如 rams 线路配 glm-5.3），serve 报模型不存在；线路已定时客户端也不核对清单。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { CodeAgentServeClient } = require('../core/codeagent-serve-client');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
const pins = require('../core/session-model-pin');

// 清单结构同公司真机 /api/v2/config/providers：rams 线路没有 glm-5.3，w3 线路有。
const PROVIDERS = { providers: [
  { id: 'rams', name: 'RAMS', status: 'available', models: { 'kimi-k3': { id: 'kimi-k3', display_name: 'Kimi K3' } } },
  { id: 'w3', name: 'Built-in', status: 'available', models: {
    'glm-5.3': { id: 'glm-5.3', display_name: 'GLM-5.3' },
    'kimi-k3': { id: 'kimi-k3', display_name: 'Kimi K3' },
  } },
] };

async function fakeServe(t, { model = '', provider = '', status = 200 } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
      if (req.url.startsWith('/api/v2/config/providers')) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(status === 200 ? JSON.stringify(PROVIDERS) : '{}');
      }
      if (req.method === 'POST' && req.url.startsWith('/api/v2/session')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ id: 'ses_1' })); }
      res.writeHead(404); res.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = new CodeAgentServeClient({ host: { port: server.address().port, token: 't' }, cwd: __dirname, model, provider });
  return { client, calls };
}

test('#2997 卡片里 /model 换模型：configure 把新模型和它的线路成对报出（会话管理据此写回档案）', async t => {
  const { client } = await fakeServe(t, { model: 'kimi-k3', provider: 'rams' });
  const events = [];
  const session = Object.create(CodeAgentServeSession.prototype);
  Object.assign(session, { client, options: { model: 'kimi-k3', provider: 'rams' }, active: null, bootstrapping: false, modelSwitchInFlight: new Set(),
    start: async () => {}, persist() {}, emit(name, payload) { events.push([name, payload]); } });
  // acp-session.js 的 /model X 走的就是 configure({ model })（不带线路）。
  await session.configure({ model: 'glm-5.3' });
  const changed = events.find(([name]) => name === 'model-changed');
  assert.ok(changed, '换模型成功后要报 model-changed，否则档案里还是旧模型');
  assert.equal(changed[1].model, 'glm-5.3');
  assert.equal(changed[1].provider, 'w3', '线路跟着新模型一起报，不留旧线路 rams');
  // 会话管理自己发起的自动替换不当成用户选择报出。
  events.length = 0;
  await session.configure({ model: 'kimi-k3', auto: true });
  assert.equal(events.some(([name]) => name === 'model-changed'), false);
  // 会话管理监听它，把模型、线路、来源成对写回档案并落盘。
  const manager = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  const block = manager.slice(manager.indexOf("ptyProcess.on('model-changed'"), manager.indexOf("ptyProcess.on('bound'"));
  for (const field of ['fixedModel', 'codeagentUserModel', "modelPinSource: 'user'", 'codeagentModelProvider', 'saveSessionFile']) assert.ok(block.includes(field), field);
});

function pinFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-provider-pair-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cac = path.join(root, '.cac'), data = path.join(root, 'data');
  fs.mkdirSync(cac, { recursive: true }); fs.mkdirSync(data, { recursive: true });
  // 账号默认模型 glm-5.3（同家族、在权威清单里）：旧模型 glm-5.2 下线时按它自动替代。
  fs.writeFileSync(path.join(cac, 'settings.json'), JSON.stringify({ model: 'glm-5.3' }));
  const pool = { account: { models: ['glm-5.3', 'kimi-k3'], modelsAuthoritative: true } };
  return { dataDir: data, configDir: cac, command: 'codeagent', pool };
}

test('#2998 模型被自动换掉时线路一起作废：存档和启动都不再拿旧线路配新模型', t => {
  const opts = pinFixture(t);
  const pin = pins.resolveCodeAgentPin({ fixedModel: 'glm-5.2', codeagentModelProvider: 'rams', codeagentModelProviderLabel: 'RAMS' }, opts);
  assert.equal(pin.fixedModel, 'glm-5.3', '前提：旧模型不在清单里，按账号默认替代');
  assert.equal(pin.modelChanged, true);
  assert.equal(pin.providerStale, true);
  const fields = pins.modelPinFields(pin);
  assert.equal(fields.codeagentModelProvider, '', '存档时线路清空，由 serve 按新模型重认');
  assert.equal(fields.codeagentModelProviderLabel, '');
  // 模型没换：线路照旧保留，不清。
  const kept = pins.resolveCodeAgentPin({ fixedModel: 'kimi-k3', codeagentModelProvider: 'rams' }, opts);
  assert.equal(kept.fixedModel, 'kimi-k3');
  assert.equal(kept.providerStale, undefined);
  assert.equal(Object.hasOwn(pins.modelPinFields(kept), 'codeagentModelProvider'), false);
});

test('#2998 线路已定也按清单核对：rams 没有 glm-5.3、w3 有，建会话改用 w3', async t => {
  const { client, calls } = await fakeServe(t, { model: 'glm-5.3', provider: 'rams' });
  await client.request('session/new', {});
  assert.equal(client.provider, 'w3');
  assert.deepEqual(calls.find(c => c.method === 'POST').body.model, { providerID: 'w3', id: 'glm-5.3' });
});

test('线路已定且配套、或清单读不到：照旧用原线路，不拦', async t => {
  const ok = await fakeServe(t, { model: 'kimi-k3', provider: 'rams' });
  await ok.client.request('session/new', {});
  assert.deepEqual(ok.calls.find(c => c.method === 'POST').body.model, { providerID: 'rams', id: 'kimi-k3' });
  const down = await fakeServe(t, { model: 'glm-5.3', provider: 'rams', status: 500 });
  await down.client.request('session/new', {});
  assert.deepEqual(down.calls.find(c => c.method === 'POST').body.model, { providerID: 'rams', id: 'glm-5.3' });
});

test('审查 P1：卡片换模型解除原模型暂停；自动修复不记成用户选择；自动替换存实际跑的模型', () => {
  const manager = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  const listener = manager.slice(manager.indexOf("ptyProcess.on('model-changed'"), manager.indexOf("ptyProcess.on('bound'"));
  for (const field of ['modelConfirmationRequired: false', "modelUnavailableReason: ''", 'codeagentModelPick: false', 'modelChange: null']) assert.ok(listener.includes(field), field);
  const ready = manager.slice(manager.indexOf('async ensureSessionModelReady'), manager.indexOf('_recordManagedCodexLaunch'));
  assert.match(ready, /served\?\.modelId \|\| pin\.fixedModel/);
  assert.match(ready, /currentModel: \{ id: actual/);
  const handlers = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'session-handlers.js'), 'utf8');
  assert.match(handlers, /switchCodeAgentServeModel\(sessionId, session, target, '', \{ auto: true \}\)/, '模型被拒后的自动修复按 auto 切');
  const sw = handlers.slice(handlers.indexOf('async function switchCodeAgentServeModel'), handlers.indexOf('const pendingModelSelections'));
  const autoBranch = sw.slice(sw.indexOf('updateSessionMeta(sessionId, auto'), sw.indexOf(': { currentModel'));
  assert.equal(autoBranch.includes('codeagentUserModel'), false, '自动修复不写用户选择');
  assert.equal(autoBranch.includes("modelPinSource: 'user'"), false);
  assert.match(sw, /configure\(\{ model: modelId, provider, auto \}\)/);
});

test('审查 P1：原线路这次只是不可用时不悄悄换线路；主进程清空的线路不在存档合并里复活', async t => {
  const body = { providers: [
    { id: 'rams', name: 'RAMS', status: 'unavailable', models: { 'glm-5.3': { id: 'glm-5.3', display_name: 'GLM-5.3' } } },
    PROVIDERS.providers[1],
  ] };
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/api/v2/config/providers')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(body)); }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ id: 'ses_1' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = new CodeAgentServeClient({ host: { port: server.address().port, token: 't' }, cwd: __dirname, model: 'glm-5.3', provider: 'rams' });
  await client.request('session/new', {});
  assert.equal(client.provider, 'rams', '线路暂时不可用照实交给 serve 报，不改走 w3');
  const persist = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'persistence-handlers.js'), 'utf8');
  assert.match(persist, /isCodeAgentKind\(authoritative\.kind\) && !Object\.keys\(route\)\.length\)[\s\S]{0,120}delete session\.codeagentModelProvider/);
});

test('总负责人 12-23：清单接口挂住不回时，新建会话约 2 秒内照原线路发出（不再多等 20 秒）', async t => {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(req.method + ' ' + req.url.split('?')[0]);
    if (req.url.startsWith('/api/v2/config/providers')) return; // 一直不回
    let raw = ''; req.on('data', d => { raw += d; });
    req.on('end', () => { calls.push(raw); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ id: 'ses_1' })); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); return new Promise(resolve => server.close(resolve)); });
  const client = new CodeAgentServeClient({ host: { port: server.address().port, token: 't' }, cwd: __dirname, model: 'glm-5.3', provider: 'rams' });
  const started = Date.now();
  await client.request('session/new', {});
  const ms = Date.now() - started;
  console.log(`[timing] 清单挂住时新建耗时 ${ms} ms`);
  assert.ok(ms < 3500, `新建等了 ${ms} ms`);
  assert.equal(client.provider, 'rams', '核不了就照原线路');
  assert.match(calls.find(c => c.includes('providerID')) || '', /"providerID":"rams"/);
});

test('正常情况新建耗时（前后对比用）与线路改正写回：按自动处理，不记成用户选择', async t => {
  const { client } = await fakeServe(t, { model: 'kimi-k3', provider: 'rams' });
  const started = Date.now();
  await client.request('session/new', {});
  console.log(`[timing] 正常清单时新建耗时 ${Date.now() - started} ms`);
  const fixed = await fakeServe(t, { model: 'glm-5.3', provider: 'rams' });
  const events = [];
  fixed.client.on('route-corrected', e => events.push(e));
  await fixed.client.request('session/new', {});
  assert.deepEqual(events.map(e => [e.model, e.provider]), [['glm-5.3', 'w3']]);
  const session = fs.readFileSync(path.join(__dirname, '..', 'core', 'codeagent-serve-session.js'), 'utf8');
  assert.match(session, /on\('route-corrected'[\s\S]{0,300}auto: true/);
  const manager = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  const listener = manager.slice(manager.indexOf("ptyProcess.on('model-changed'"), manager.indexOf("ptyProcess.on('bound'"));
  assert.match(listener, /change\.auto \? \{ codeagentModelProvider: change\.provider/);
});

test('Codex 增量建议：线路已定时连接阶段就预读清单，新建会话复用这一份（清单只读 1 次）', async t => {
  const { client, calls } = await fakeServe(t, { model: 'glm-5.3', provider: 'rams' });
  client._subscribe = async () => {};
  Object.assign(client.host, { ensure: async () => {}, on() {}, off() {}, removeListener() {} });
  await client.start();
  assert.ok(client.providerRead, '连接阶段发起了清单预读');
  await client.providerRead; // 预读是异步发出的：等它回来再数服务端收到的请求
  assert.equal(calls.filter(c => c.url.startsWith('/api/v2/config/providers')).length, 1, '连接阶段已经读了一次');
  await client.request('session/new', {});
  assert.equal(calls.filter(c => c.url.startsWith('/api/v2/config/providers')).length, 1, '新建会话复用预读，不再现查');
  assert.equal(client.provider, 'w3');
});
