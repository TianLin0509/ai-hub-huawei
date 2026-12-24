'use strict';
// 内源 398 发版前外审：「功能使用的 Agent」走接口时选来源的 4 处——停用的来源还在收请求、代理没跑时误报没有登录、
// 一键切卡片后仍发给原来选的来源、另加的自有 API 被写成部门 API key。每条在 21e6c88c0 上都会失败。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const routes = require('../core/codeagent-assistant-route'), rt = require('../core/feature-runtime'), sources = require('../core/api-sources'), gw = require('../core/api-gateway');
const choice = require('../core/feature-agent-choice'), catalog = require('../core/feature-runtime/catalog'), assistantRoute = require('../core/assistant-gateway-route');
const RAW = { encryptedKey: 'x', baseURL: 'http://127.0.0.1:9/v1', models: ['gw-a', 'gw-b'], enabledModels: ['gw-a', 'gw-b'], model: 'gw-a' };
// 有没有 key、有没有 CodeAgent 用真的检测（只钉住「本机装没装 CodeAgent」），不替换判断结果。
function setup(t, { codeagent = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iface-p1-'));
  t.mock.method(require('../core/data-dir'), 'getHubDataDir', () => dir);
  t.mock.method(assistantRoute, 'codeagentMissing', () => !codeagent);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  gw.writeRaw(dir, RAW);
  sources.writeRawOf(dir, 'src_mine', { ...RAW, encryptedKey: 'y', label: '组里的' }, { create: true });
  rt.configure({ dataDir: () => dir });
  const plan = f => { const p = rt.resolveRuntime(f, { dataDir: dir }); return [p.source, p.model, p.gatewayId || '']; };
  return { dir, plan };
}

test('停用默认的部门 key 后，新请求不再发给它（有没有 CodeAgent 都一样）；重新启用就恢复', t => {
  for (const codeagent of [false, true]) {
    const { dir, plan } = setup(t, { codeagent });
    routes.setFeaturePreference(dir, 'forum', { kind: 'claude', source: 'gateway', model: 'gw-b' }); choice.bumpBackends();
    assert.deepEqual(plan('forum'), ['gateway', 'gw-b', '']);
    sources.update(dir, 'default', { enabled: false }); choice.bumpBackends();
    assert.deepEqual(plan('forum'), codeagent ? ['company', '', ''] : [null, '', ''], '停用后');
    sources.update(dir, 'default', { enabled: true }); choice.bumpBackends();
    assert.deepEqual(plan('forum'), ['gateway', 'gw-b', '']);
    t.mock.restoreAll();
  }
});

test('外壳用部门 key、本机代理没跑或正在启动：第三格照样列公司模型；外壳那格的可选项和首选不变', t => {
  const { dir } = setup(t), companyApi = require('../core/company-api-config');
  const config = companyApi.withSettings({}, { kind: 'claude', backend: 'gateway', model: 'gw-a' });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  t.mock.method(require('../core/hub-config'), 'readConfigJsonForUpdate', () => config);
  t.after(() => choice.setRuntime({ proxyStatus: null }));
  t.mock.method(require('../core/community-provider'), 'assertProviderAvailable', () => {});
  const ca = path.join(dir, 'ca'); fs.mkdirSync(ca); fs.writeFileSync(path.join(ca, 'settings.json'), '{}'); // 本机装了 CodeAgent
  const env = { ...process.env, AI_HUB_CODEAGENT_CONFIG_DIR: ca, CODEAGENT3_CONFIG_DIR: ca };
  for (const state of ['stopped', 'starting']) {
    choice.setRuntime({ proxyStatus: () => ({ state }) });
    const row = choice.catalog(dir, { env, findCommand: k => (['claude', 'codeagent'].includes(k) ? process.execPath : '') }).find(b => b.kind === 'claude');
    assert.ok(row.models.length && !row.models.some(m => m.source === 'company'), `外壳那格不变（${state}）`);
    assert.equal(row.defaultSource, 'gateway');
    const help = choice.state(dir, { backends: [{ kind: 'codeagent', label: 'CodeAgent', available: true, models: [] }, row] }).features.find(f => f.id === 'help');
    const g = help.iface.groups.find(x => /^公司模型/.test(x.label));
    assert.ok(g.options.some(o => o.id && !o.unavailable), `第三格能选公司模型（${state}）：${JSON.stringify(g)}`);
    assert.ok(!g.options.some(o => /没有可用的 CodeAgent 登录/.test(o.label)));
  }
});

test('一键切到卡片模式：接口那格选过的来源和临时改用一起清；写到一半失败时原样还原', t => {
  const { dir, plan } = setup(t);
  const backends = [{ kind: 'codeagent', label: 'CodeAgent', available: true, models: [] }, { kind: 'codeagent-lite', label: '卡片', available: true, models: [] }];
  const ids = choice.FEATURES.filter(f => f.kinds.includes('codeagent-lite') && !f.noPreset && catalog.featuresOfSetting(f.id).length && f.id !== 'meeting').map(f => f.id);
  assert.ok(ids.length >= 2, '有支持卡片模式的功能可测');
  const [a, b] = ids, pick = { source: 'gateway', model: 'gw-b', gatewayId: 'src_mine' }, fid = catalog.featuresOfSetting(a)[0].id;
  routes.setFeatureInterface(dir, a, pick); routes.setFeatureInterface(dir, b, pick); choice.bumpBackends();
  assert.deepEqual(plan(fid), ['gateway', 'gw-b', 'src_mine']);
  // 写第二行时失败：两行都回到原样
  const real = routes.setFeaturePreference; let n = 0;
  const m = t.mock.method(routes, 'setFeaturePreference', (...args) => { n += 1; if (n === 2) throw new Error('磁盘写不进去'); return real(...args); });
  assert.throws(() => choice.applyPreset(dir, 'codeagent-lite', { backends }), /磁盘写不进去/);
  m.mock.restore();
  assert.deepEqual([routes.featureInterface(dir, a), routes.featureInterface(dir, b), routes.featurePreference(dir, a)], [pick, pick, null]);
  rt.noteDowngrade?.(fid, 'print', 'interface', 'x');
  assert.equal(choice.applyPreset(dir, 'codeagent-lite', { backends }).ok, true);
  assert.equal(routes.featurePreference(dir, a).kind, 'codeagent-lite');
  assert.deepEqual([routes.featureInterface(dir, a), routes.featureInterface(dir, b)], [null, null]);
  assert.equal(plan(fid)[2], '', '不再发给原来选的来源'); assert.notEqual(plan(fid)[0], 'gateway');
});

test('选了另加的自有 API：问问 Hub、论坛和「整理」都写它的名字，不写成部门 API key', async t => {
  const { dir } = setup(t), label = require('../core/feature-route-label'), pick = { source: 'gateway', model: 'gw-b', gatewayId: 'src_mine' };
  for (const id of ['help', 'forum', 'text']) routes.setFeatureInterface(dir, id, pick); choice.bumpBackends();
  const engine = require('../core/help-ask/engine').createHelpAskEngine({ dataDir: dir, edition: 'member', env: {}, getConfig: () => ({}), findCommand: () => null, runOnce: () => { throw new Error('不该走到'); },
    runtime: { ...rt, runFeature: async () => ({ ok: true, text: '答', source: 'gateway', model: 'gw-b' }) } });
  assert.equal(engine.state().route.label, '自有 API「组里的」 接口');
  assert.equal((await engine.ask({ question: '怎么改主题' })).engineLabel, '自有 API「组里的」 接口');
  for (const f of ['forum', 'text']) assert.equal(label.describe(f, { runtime: rt, dataDir: dir }).label, '自有 API「组里的」 接口', f);
  const tasks = Object.assign(Object.create(require('../core/company-ai-tasks').CompanyAiTasks.prototype), { d: { runtime: { ...rt, runInterface: async () => ({ ok: true, text: '好', source: 'gateway', model: 'gw-b' }) } }, runSession: () => { throw new Error('不该走到'); } });
  const r = await tasks.run({ text: '整理一下' });
  assert.equal(require('../renderer/prompt-polish').routeAfter(r, null).label, '自有 API「组里的」 接口');
  routes.setFeatureInterface(dir, 'help', { source: 'gateway', model: 'gw-b' }); choice.bumpBackends();
  assert.equal(engine.state().route.label, '部门 API key 接口', '真是部门 key 时叫法不变');
});
