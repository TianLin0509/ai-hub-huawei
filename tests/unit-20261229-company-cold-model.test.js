'use strict';
// 千问群聊首次打开，签名先就绪，启动时取回的模型目录稍后才落盘。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const models = require('../core/company-proxy/model-catalog.cjs');
const api = require('../core/company-api-config');
const hr = require('../core/hub-route-proxy');
const proxy = require('../core/company-model-proxy');
const qwen = require('../core/qwen-acp-profile');
const { CompanyProxyService, readyFailureMessage } = require('../main/company-proxy-service');
const current = ['deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214', 'Glm-5.3'];
const raw = { acp: { companyApi: { backend: 'proxy' } } };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cold-catalog-'));
  const old = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => {
    if (old == null) delete process.env.CLAUDE_HUB_DATA_DIR;
    else process.env.CLAUDE_HUB_DATA_DIR = old;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  proxy.ensureEndpoint(dir);
  const config = api.applyCompanyConfig({}, raw);
  const save = (list = current) => models.writeCache(dir, { schema: 1, accounts: { personal: { models: list.map(id => ({ id })) } } });
  return { dir, config, save };
}

test('首次建群只等正在进行的目录查询，群成员实际启动用新目录', async t => {
  const { dir, config, save } = fixture(t);
  const service = new CompanyProxyService({ dataDir: dir, isEnabled: () => true });
  service.child = { pid: 1 };
  service.state = 'not-ready';
  let reads = 0;
  service.request = async url => {
    assert.equal(url, '/admin/status');
    if (++reads === 2) save();
    return { ready: true, modelCatalog: { initializing: reads === 1 } };
  };
  await service.poll();
  const step = service.ensureReady.bind(service);
  service.ensureReady = options => step({ ...options, timeoutMs: 1000, stepMs: 5 });
  await hr.prepareRouteLaunch('qwen', {}, config, service, { dataDir: dir, readyFailureMessage });
  assert.equal(qwen.resolveLaunch({ id: 'group' }, config, dir, {}).model, 'hub-company/Glm-5.3');
  await hr.prepareRouteLaunch('qwen', {}, config, service, { dataDir: dir, readyFailureMessage });
  assert.equal(reads, 2, '已就绪的后续会话不再查一次');
});

test('先读取启动配置、再刷新目录，未点名的成员取当时可用的默认模型', t => {
  const { dir, config, save } = fixture(t);
  save();
  assert.equal(qwen.defaultQwenModel(config, {}, { dataDir: dir }), 'hub-company/Glm-5.3');
  assert.equal(proxy.dshRoute({ dataDir: dir, sessionId: 'cold', model: config.dshApiModel }).model, 'Glm-5.3');
  save([current[1]]);
  assert.equal(qwen.defaultQwenModel(config, {}, { dataDir: dir }), 'hub-company/' + current[1]);
  save(['GLM-5.2-WX', ...current]);
  assert.equal(qwen.defaultQwenModel(config, {}, { dataDir: dir }), 'hub-company/GLM-5.2-WX');
});

test('千问当场点名的型号不可用时报错不换；恢复等默认路径换成可用的并带回换了什么；仍接受同名与旧列表中的千问占位符', t => {
  const { dir, save } = fixture(t);
  save();
  const config = api.applyCompanyConfig({}, raw);
  const routes = qwen.availableRoutes(config, {}, { dataDir: dir });
  for (const name of ['hub-company/GLM-5.2-WX', 'deepseek-v4.1-flash-9999']) {
    const model = qwen.groupDefaultModel(name, routes);
    assert.throws(() => qwen.resolveLaunch({ id: 'named', model, strictModel: true }, config, dir, {}),
      e => e.code === 'MODEL_NOT_IN_CATALOG' && e.notSent === true);
    const launch = qwen.resolveLaunch({ id: 'named', model }, config, dir, {});
    assert.deepEqual(launch.modelChange, { from: name.replace('hub-company/', ''), to: launch.modelId });
    assert.ok(current.includes(launch.modelId));
  }
  assert.equal(qwen.resolveLaunch({ id: 'named', model: 'hub-company/' + current[1] }, config, dir, {}).modelId, current[1]);
  assert.equal(qwen.groupDefaultModel('qwen3.8-max', routes), 'hub-company/Glm-5.3');
});

test('取目录期间启动中心只提示正在准备，超时不建群，网关不等公司目录', async t => {
  const { dir, config } = fixture(t);
  const service = new CompanyProxyService({ dataDir: dir, isEnabled: () => true });
  service.child = { pid: 1 };
  service.state = 'running';
  service.lastStatus = { ready: true, modelCatalog: { initializing: true } };
  const details = { dataDir: dir, readyFailureMessage };
  const step = service.ensureReady.bind(service);
  service.ensureReady = options => step({ ...options, timeoutMs: 0 });
  assert.equal((await hr.prepareForStatus('qwen', config, service, details)).pending, true);
  await assert.rejects(hr.prepareForLaunch('qwen', {}, config, service, details), /模型列表/);
  await hr.prepareForLaunch('qwen', {}, { ...config, dshUpstream: 'gateway' }, service, details);
  await hr.prepareForLaunch('qwen', { model: 'hub-own/a' }, config, service, details);
});

test('建群界面查询时端点已存在，签名或首轮目录未完成都不提供旧公司选项', async t => {
  const { dir, config, save } = fixture(t);
  const ipc = new Map();
  let state;
  const service = { ensureRunning: async () => state };
  require('../main/ipc/acp-handlers').registerAcpIpc({ handle: (id, fn) => ipc.set(id, fn) },
    { getConfig: () => config, companyProxy: () => service });
  const status = () => ipc.get('qwen:status')(null, { background: false });
  for (state of [{ state: 'not-ready', code: 'INITIALIZING' }, { state: 'running', catalogPending: true }]) {
    const waiting = await status();
    assert.equal(waiting.companyRoute.pending, true);
    assert.ok(!waiting.models.some(m => m.id.startsWith('hub-company/')));
    assert.ok(!waiting.defaultModel.startsWith('hub-company/'));
    assert.ok(!waiting.routes.some(r => r.id === 'company'));
  }
  save();
  state = { state: 'running' };
  assert.equal((await status()).defaultModel, 'hub-company/Glm-5.3');
  assert.deepEqual(proxy.companyModelIds(dir), current);
});

test('旧 DSH 首选已下架仍能枚举公司线路，没点名用当前默认，当场点名不改，旧设置不覆盖', t => {
  const { dir, save } = fixture(t);
  const old = 'GLM-5.2-WX';
  const config = api.applyCompanyConfig({}, { acp: { companyApi: { backend: 'proxy', model: old } } });
  save();
  const opts = { dataDir: dir, sessionId: 'saved' };
  const route = require('../core/pi-cli-profile').availableRoutes(config, {}, opts).find(r => r.id === 'company');
  assert.deepEqual(route?.models, current);
  assert.equal(qwen.defaultQwenModel(config, {}, opts), 'hub-company/Glm-5.3');
  assert.equal(qwen.resolveLaunch({ id: 'new', model: 'hub-company/' + current[1] }, config, dir, {}).modelId, current[1]);
  assert.throws(() => qwen.resolveLaunch({ id: 'old', model: 'hub-company/' + old, strictModel: true }, config, dir, {}), { code: 'MODEL_NOT_IN_CATALOG' });
  assert.throws(() => proxy.dshRoute({ ...opts, model: old, strict: true }), { code: 'MODEL_NOT_IN_CATALOG' });
  assert.equal(qwen.resolveLaunch({ id: 'old', model: 'hub-company/' + old }, config, dir, {}).modelId, 'Glm-5.3', '恢复旧会话换成同家族可用的');
  assert.equal(proxy.dshRoute({ ...opts, model: old }).model, 'Glm-5.3');
  assert.equal(config.dshApiModel, old);
  save([...current, old]);
  assert.equal(qwen.defaultQwenModel(config, {}, opts), 'hub-company/' + old);
});
