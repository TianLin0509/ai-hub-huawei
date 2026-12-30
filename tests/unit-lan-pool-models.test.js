'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const pool = require('../core/lan-pool');
const proxy = require('../core/company-model-proxy');
const catalog = require('../core/company-proxy/model-catalog.cjs');
const { LanPoolService } = require('../main/lan-pool-service');
const { LanPoolGateway } = require('../main/lan-pool-gateway');
const current = 'deepseek-v4.1-flash-1214', old = 'deepseek-v4.1-flash-1017';

async function pair(t, ids = [current]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-shared-catalog-'));
  const host = path.join(root, 'host'), dataDir = path.join(root, 'client');
  const before = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = host;
  t.after(() => {
    if (before === undefined) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = before;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const setModels = list => catalog.writeCache(host, { schema: 1, accounts: { personal: { models: list.map(id => ({ id })) } } });
  setModels(ids);
  pool.write(host, { host: { enabled: true, members: [] } });
  const { secret } = pool.addMember(host, { name: 'test' });
  const calls = [];
  const upstream = http.createServer(async (req, res) => {
    let text = ''; for await (const data of req) text += data;
    calls.push(JSON.parse(text).model);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: calls.at(-1), choices: [] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const gateway = new LanPoolGateway({ dataDir: host, host: '127.0.0.1', getReady: () => true,
    getEndpoint: () => ({ port: upstream.address().port, key: 'test'.repeat(10) }),
    getSnapshot: async () => pool.quotaSnapshot({ rows: [] }, {}) });
  const service = new LanPoolService({ dataDir, proxyService: { state: 'stopped' } });
  t.after(async () => {
    await service.stop(); await gateway.stop();
    upstream.closeAllConnections(); await new Promise(done => upstream.close(done));
  });
  await gateway.start(0);
  const invite = { address: 'http://127.0.0.1:' + gateway.status().port, key: secret };
  return { dataDir, host, service, setModels, invite, calls, args: { dataDir, sessionId: 'test', model: current } };
}

test('共享主机更新模型后，三种工具和网关实际请求都保留指定的日期版本', async t => {
  const { dataDir, service, invite, args, calls } = await pair(t);
  assert.ok(proxy.companyModelIds(dataDir).includes(old));
  await service.connect(invite);
  assert.deepEqual((await service.snapshot()).models, [current]);
  assert.equal(proxy.launchModel(current, { dataDir }), current);
  assert.deepEqual(proxy.companyModelIds(dataDir), [current]);
  const env = {};
  proxy.applyClaudeEnv(env, args);
  assert.equal(env.ANTHROPIC_MODEL, current);
  const home = proxy.applyCodexEnv({}, { ...args, projectDir: dataDir });
  assert.ok(fs.readFileSync(path.join(home, 'config.toml'), 'utf8').includes('model = "' + current + '"'));
  const route = proxy.dshRoute(args);
  assert.equal(route.model, current);
  assert.equal(route.baseURL, invite.address + '/v1');
  const r = await fetch(route.baseURL + '/chat/completions', { method: 'POST',
    headers: { authorization: 'Bearer ' + route.key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: route.model, messages: [{ role: 'user', content: 'test' }] }) });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).model, current);
  assert.deepEqual(calls, [current]);
  await service.disconnect();
  assert.ok(proxy.companyModelIds(dataDir).includes(old));
  assert.equal(catalog.readCache(dataDir), null);
});

test('已连接的旧客户端首次刷新即同步，未变更不重写，换机失败保留原配置，当场点名缺少的版本时拒绝降级', async t => {
  const { dataDir, service, invite, args, setModels, calls } = await pair(t, [old]);
  pool.write(dataDir, { client: { enabled: true, ...invite } });
  await service.snapshot({ force: true });
  assert.throws(() => proxy.dshRoute({ ...args, strict: true }), /共享主机/);
  assert.equal(proxy.dshRoute(args).model, old, '恢复旧会话换成主机现有的同家族型号');
  setModels([current]);
  await service.snapshot({ force: true });
  assert.equal(proxy.dshRoute(args).model, current);
  const file = path.join(dataDir, 'lan-pool', 'settings.json');
  const unchanged = fs.statSync(file, { bigint: true }).ino;
  await service.snapshot({ force: true });
  assert.equal(fs.statSync(file, { bigint: true }).ino, unchanged);
  await assert.rejects(service.connect({ ...invite, key: '0'.repeat(48) }), /无效|撤销/);
  assert.equal(proxy.dshRoute(args).model, current);
  assert.deepEqual(calls, []);
});

test('连接保存失败可回退，旧状态回执不得覆盖新连接或断开操作', async t => {
  const { dataDir, service, invite, setModels, args } = await pair(t);
  await service.connect(invite);
  setModels([old]);
  await assert.rejects(service.connect(invite, { saveRoutes() { throw new Error('synthetic-save'); } }), /synthetic-save/);
  assert.equal(proxy.dshRoute(args).model, current);
  assert.deepEqual((await service.snapshot()).models, [current]);
  const pending = service.snapshot({ force: true });
  await service.disconnect();
  await pending;
  assert.equal(pool.publicSettings(dataDir).client, null);
  assert.equal(pool.clientCatalog(dataDir), null);
});

test('共享目录只接受有效的模型名，本机同名能力保留，未知型号不推断图片能力', async t => {
  const { dataDir, service, invite } = await pair(t, [current, old]);
  const list = [current, current.toUpperCase(), {}, null, '\nbad', 'not a model', '$(invalid)', old];
  assert.deepEqual(pool.catalogIds(list), [current, old]);
  catalog.writeCache(dataDir, { schema: 1, accounts: { personal: { models: [{ id: old, input: 123456, textOnly: false }, { id: 'own-only' }] } } });
  await service.connect(invite);
  const [a, b] = proxy.companyModels(dataDir);
  assert.equal(a.id, current); assert.equal(a.textOnly, null);
  assert.equal(b.id, old); assert.equal(b.textOnly, false); assert.equal(b.input, 123456);
  assert.deepEqual(proxy.companyModelIds(dataDir), [current, old]);
  assert.equal(proxy.launchModel(old, { dataDir }), old);
  await service.disconnect();
  assert.deepEqual(proxy.companyModelIds(dataDir), [old, 'own-only']);
});

test('设置页连接后从已验证的共享目录选择默认模型，断开恢复三种工具', async t => {
  const { dataDir, service, invite } = await pair(t);
  const handlers = new Map(), previous = { providers: { claude: { backend: 'proxy', model: old } } };
  let config = previous;
  require('../main/ipc/lan-pool-handlers').registerLanPoolIpc({ handle: (name, fn) => handlers.set(name, fn) }, {
    service, readConfig: () => config, saveConfig: next => { config = next; }, clearConfig() {}, changed() {},
    proxyService: { async syncWithConfig() {} },
  });
  // The settings renderer uses the process data directory, the host snapshot its own list.
  const original = pool.quotaSnapshot;
  t.mock.method(pool, 'quotaSnapshot', (...args) => ({ ...original(...args), models: [current] }));
  process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  const connected = await handlers.get('lan-pool:connect')(null, invite);
  assert.ok(connected.client?.connected, connected.error);
  assert.equal(config.providers.claude.model, current);
  assert.equal(config.providers.codex.model, current);
  assert.equal(config.acp.companyApi.model, current);
  await handlers.get('lan-pool:disconnect')(null);
  assert.deepEqual(config.providers.claude, previous.providers.claude);
  assert.equal(config.providers.codex, undefined);
  assert.equal(config.acp.companyApi, undefined);
});

test('升级后首轮刷新前可以检查配置，主机换版后只在目录变化时更新启动中心', async t => {
  const { dataDir, service, invite } = await pair(t);
  const api = require('../core/company-api-config');
  const runtime = require('../core/feature-runtime/client');
  const raw = { providers: { claude: { backend: 'proxy', model: old }, codex: { backend: 'proxy', model: old } },
    acp: { companyApi: { backend: 'proxy', model: old } } };
  process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  assert.equal(api.isCompany(), true);
  pool.write(dataDir, { client: { ...invite, enabled: true } });
  const initial = api.applyCompanyConfig({}, raw);
  const config = require('../core/hub-config');
  assert.equal(config.getConfigPath(), path.join(dataDir, 'config.json'));
  fs.writeFileSync(config.getConfigPath(), JSON.stringify(raw));
  config.clearConfigCache();
  t.after(() => config.clearConfigCache());
  assert.equal(config.getConfig().codexApiModel, old);
  const events = [];
  require('../main/ipc/lan-pool-handlers').registerLanPoolIpc({ handle() {} }, {
    service, clearConfig: () => events.push('clear'), changed: () => events.push('changed'),
  });
  for (const kind of ['claude', 'codex']) assert.doesNotThrow(() => api.assertLaunchConfigured(kind, initial, { model: current }));
  assert.equal(proxy.dshRoute({ dataDir, model: current }).model, current, '主机清单还没回来：不判断，原样往下传');
  const original = pool.quotaSnapshot;
  t.mock.method(pool, 'quotaSnapshot', (...args) => ({ ...original(...args), models: [current] }));
  await service.snapshot({ force: true });
  await service.snapshot({ force: true });
  assert.deepEqual(events, ['clear', 'changed']);
  assert.equal(runtime.deps.catalogReady(dataDir), true);
  for (const kind of ['claude', 'codex']) {
    assert.doesNotThrow(() => api.assertLaunchConfigured(kind, initial, { model: current }));
    assert.doesNotThrow(() => api.assertLaunchConfigured(kind, initial, {}));
    assert.throws(() => api.assertLaunchConfigured(kind, initial, { model: old, strictModel: true }), /共享主机/);
    assert.doesNotThrow(() => api.assertLaunchConfigured(kind, initial, { model: old }));
  }
  const refreshed = config.getConfig();
  for (const kind of ['claude', 'codex', 'dsh']) assert.equal(refreshed[kind + 'ApiModel'], current);
  assert.equal(raw.providers.claude.model, old);
  assert.equal(proxy.applyClaudeEnv({}, { dataDir, model: old }), current);
  assert.throws(() => proxy.launchModel(old, { dataDir, strict: true }), /共享主机/);
});

test('启动中心只重置已从共享主机下线的选项，保留用户可用的选择、其他来源和本机选择', () => {
  const { refreshedSharedPick } = require('../renderer/launch-model-cards');
  const shared = { shared: true }, provider = { model: current, companyModels: [{ id: 'GLM-5.2-WX' }, { id: current }] };
  const stale = { source: 'company', model: old };
  assert.deepEqual(refreshedSharedPick(stale, provider, shared), { source: 'company', model: current });
  assert.equal(refreshedSharedPick(stale, provider, { shared: false }), stale);
  assert.equal(refreshedSharedPick(stale, {}, shared), stale);
  for (const pick of [{ source: 'company', model: 'GLM-5.2-WX' }, { source: 'gateway', model: old }, { source: 'own', model: old }]) {
    assert.equal(refreshedSharedPick(pick, provider, shared), pick);
  }
});
