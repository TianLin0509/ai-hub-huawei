'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgent, listModelChoices } = require('../core/company-assistant/annual-badges-agent');
const { personalChat } = require('../core/company-assistant/annual-badges-model');

const company = { mode: 'company', source: 'company', model: 'quality' };
const department = { mode: 'gateway', source: 'gateway', model: 'same-model' };
const own = { ...department, gatewayId: 'src_demo' };
const print = { mode: 'print', source: 'company', model: 'quality' };
const messages = [{ role: 'user', content: '示例：请整理年度故事' }];

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badge-model-choice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function routes() {
  const sent = [], groups = [
    ['company', '公司模型', company], ['default', '部门 API', department],
    ['src_demo', '自有 API · 示例来源', own], ['print', '命令行兜底', print],
  ].map(([id, label, value]) => ({ id, label, choices: [{ ...value, label: value.model, available: true }] }));
  const deps = {
    listModelChoices: () => ({ groups, preferred: company }),
    choice: () => ({ resolve: () => ({ choice: null, selected: null }) }),
    prefs: () => ({}),
    runtime: () => ({
      resolveRuntime: () => ({ ...department, mode: 'interface' }),
      runInterface: async request => { sent.push({ path: 'gateway', request }); return { ok: true, text: '已写好' }; },
    }),
    personal: async request => { sent.push({ path: 'company', request }); return { content: '已写好' }; },
    print: async (selected, prompt, options) => { sent.push({ path: 'print', selected, options }); return '已写好'; },
    sourceName: () => '自有 API · 示例来源',
  };
  return { groups, deps, sent };
}

test('模型目录优先当前助理接口，其次本人快模型，已退权、开启共享和停用的来源保留原因', t => {
  const dataDir = directory(t), chooser = require('../core/feature-agent-choice');
  const resolver = require('../core/feature-runtime/resolve');
  t.mock.method(resolver, 'available', () => ({ company: true, gateway: true }));
  t.mock.method(resolver, 'gatewayReady', () => true);
  let pick = own, shared = false, loggedIn = true;
  const backends = [
    { kind: 'claude', ifaceModels: [
      { id: 'quality', source: 'company' }, { id: 'personal-flash', source: 'company' },
      { id: 'pool-only', source: 'company' }, { id: 'same-model', source: 'gateway' },
      { id: 'same-model', source: 'gateway', gatewayId: own.gatewayId, gatewayLabel: '示例来源' },
    ] },
    { kind: 'codeagent', available: true, models: [{ id: 'quality' }] },
  ];
  const deps = {
    choice: () => ({ ...chooser, catalog: () => backends, resolve: () => ({}), proxyStatus: () => null }),
    prefs: () => ({ pick }),
    runtime: () => ({ resolveRuntime: () => ({ ...(pick || { source: 'company', model: '' }), mode: 'interface' }) }),
    shared: () => shared, personalLogin: () => loggedIn, personalModels: () => [{ id: 'quality' }, { id: 'personal-flash' }],
    sourceName: () => '自有 API · 示例来源',
    sources: () => [{ id: own.gatewayId, label: '示例来源', enabled: true, keySet: true }, { id: 'src_off', label: '停用来源', enabled: false }],
  };
  const list = () => listModelChoices(dataDir, deps);
  let result = list();
  assert.equal(result.preferred.gatewayId, own.gatewayId);
  assert.equal(result.preferred.model, own.model);
  const all = result.groups.flatMap(g => g.choices), pool = all.find(c => c.model === 'pool-only');
  assert.equal(pool.available, false);
  assert.match(pool.reason, /本人|账号/);
  assert.equal(all.filter(c => c.model === department.model && c.available).length, 2, '同名模型保留两个不同接收方');
  const disabled = all.find(c => c.gatewayId === 'src_off');
  assert.equal(disabled.available, false);
  assert.match(disabled.reason, /停用/);
  pick = null;
  assert.equal(list().preferred.model, 'personal-flash');
  shared = true;
  result = list();
  assert.equal(result.preferred.mode, 'gateway');
  const afterSharing = result.groups.flatMap(g => g.choices).filter(c => c.mode === 'company');
  assert.ok(afterSharing.length > 0 && afterSharing.every(c => !c.available && /共享/.test(c.reason)));
  shared = false;
  loggedIn = false;
  const signedOut = list().groups.flatMap(g => g.choices).filter(c => c.source === 'company');
  assert.ok(signedOut.some(c => c.mode === 'print' && c.model === 'quality'));
  assert.ok(signedOut.every(c => !c.available && /登录/.test(c.reason)), '缓存目录和 CLI 不能代替有效登录');
  backends.find(b => b.kind === 'codeagent').available = false;
  assert.ok(list().groups.find(g => g.id === 'print').choices.every(c => !c.available && c.reason));
});

test('年度徽章单次选模型：同名的部门和自有来源各自接收，明确选的公司模型带上数据目录', async t => {
  const { deps, sent } = routes(), dataDir = directory(t);
  for (const choice of [company, department, own]) {
    const agent = createAgent({ dataDir, choice, deps });
    assert.equal(agent.blocked, undefined);
    assert.ok(agent.label.includes(choice.model), '运行和结果使用确切模型名');
    if (choice.gatewayId) assert.match(agent.label, /示例来源/);
    assert.equal((await agent.chat({ messages })).content, '已写好');
  }
  assert.deepEqual(sent.map(x => x.path), ['company', 'gateway', 'gateway']);
  assert.equal(sent[0].request.dataDir, dataDir);
  for (const [i, choice] of [company, department, own].entries()) {
    assert.equal(sent[i].request.model, choice.model);
    assert.deepEqual(sent[i].request.messages, messages);
    if (choice.mode === 'gateway') {
      assert.equal(sent[i].request.strictModel, true);
      assert.equal(sent[i].request.feature, 'annualBadges');
      assert.equal(sent[i].request.source, choice.source);
      assert.equal(sent[i].request.gatewayId, choice.gatewayId || '', '默认部门来源也须显式限定');
    }
  }
  const legacy = createAgent({ dataDir, deps });
  assert.equal(legacy.mode, 'gateway');
  assert.equal(legacy.model, department.model, '未传入时仍跟随助理');
});

test('已移除、停用、来源与模式不符的选择在发送前拦下，同名项也不能替代', async t => {
  const { groups, deps, sent } = routes(), dataDir = directory(t);
  groups.find(g => g.id === 'src_demo').choices[0].available = false;
  for (const choice of [
    own, { ...company, model: 'unlisted' }, { ...department, gatewayId: 'unknown' },
    { ...company, source: 'gateway' }, { ...department, model: 'line\nbreak' },
    { ...own, gatewayId: '../default' }, {},
  ]) {
    const agent = createAgent({ dataDir, choice, deps });
    assert.ok(agent.blocked, JSON.stringify(choice));
    await assert.rejects(agent.chat({ messages }));
  }
  assert.equal(sent.length, 0);
});

test('显式选择网关失败只报该来源的错误，命令行只在点选后接收', async t => {
  const { deps, sent } = routes(), dataDir = directory(t);
  let attempts = 0;
  deps.runtime = () => ({
    runInterface: async request => {
      assert.equal(request.gatewayId, own.gatewayId);
      attempts++;
      return { ok: false, failure: { kind: 'proxy', message: '示例来源暂时连不上' } };
    },
  });
  await assert.rejects(createAgent({ dataDir, deps, choice: own }).chat({ messages }), /示例来源暂时连不上/);
  assert.deepEqual([attempts, sent.length], [1, 0]);
  deps.gatewayReady = () => false;
  await assert.rejects(createAgent({ dataDir, deps, choice: own }).chat({ messages }));
  assert.equal(attempts, 1, '页面确认后、发送前停用来源，网关不再接收');
  deps.personal = async () => { throw require('../core/feature-runtime/failure').fail('proxy', '本机接口断开'); };
  await assert.rejects(createAgent({ dataDir, deps, choice: company }).chat({ messages }), /本机接口断开/);
  assert.deepEqual(sent, [], '明确点选接口后，即使接口中断也不能改发命令行');
  const agent = createAgent({ dataDir, deps, choice: print });
  assert.equal((await agent.chat({ messages })).content, '已写好');
  assert.deepEqual(sent.map(x => x.path), ['print']);
  assert.equal(sent[0].selected.model, print.model);
  assert.deepEqual([sent[0].options.personal, sent[0].options.crew], [true, true]);
});

test('真实接口发送使用本次数据目录，网关目录刚变化时不会悄悄发给替代模型', async t => {
  const dataDir = directory(t), other = directory(t), { deps } = routes();
  const client = require('../core/feature-runtime/client'), before = { ...client.deps };
  t.after(() => client.configure(before));
  const requested = [], delivered = [];
  let model = own.model;
  client.configure({
    dataDir: other, ensureProxy: async () => {},
    route: request => { requested.push(request); return { baseURL: 'http://127.0.0.1:1/v1', key: 'fixture', model }; },
    fetchImpl: async (_url, options) => {
      delivered.push({ model: JSON.parse(options.body).model, redirect: options.redirect });
      return new Response(JSON.stringify({ choices: [{ message: { content: '已写好' } }] }), { headers: { 'content-type': 'application/json' } });
    },
  });
  deps.runtime = () => client;
  const agent = createAgent({ dataDir, choice: own, deps });
  assert.equal((await agent.chat({ messages })).content, '已写好');
  model = 'another-model';
  await assert.rejects(agent.chat({ messages }), { code: 'MODEL_SELECTION_CHANGED' });
  assert.deepEqual(delivered, [{ model: own.model, redirect: 'error' }]);
  for (const r of requested) assert.deepEqual([r.dataDir, r.source, r.gatewayId, r.model], [dataDir, own.source, own.gatewayId, own.model]);
});

test('本机代理为同名模型生成两个不同的接收方，来源停用后旧选择停止发送', async t => {
  const dir = directory(t), gw = require('../core/api-gateway'), sources = require('../core/api-sources');
  const client = require('../core/feature-runtime/client'), chooser = require('../core/feature-agent-choice');
  const stored = { baseURL: 'http://127.0.0.1:1/v1', encryptedKey: 'Zml4dHVyZQ==', models: [own.model], model: own.model };
  fs.mkdirSync(path.dirname(gw.file(dir)), { recursive: true });
  fs.writeFileSync(gw.file(dir), JSON.stringify(stored));
  sources.writeRawOf(dir, own.gatewayId, { ...stored, label: '示例来源', enabled: true });
  require('../core/company-model-proxy').ensureEndpoint(dir);
  t.mock.method(require('../core/company-api-config'), 'isCompany', () => true);
  t.mock.method(require('../core/codeagent-pool'), 'readCredentials', () => ({}));
  t.mock.method(chooser, 'resolve', () => ({}));
  t.mock.method(chooser, 'catalog', () => [{ kind: 'claude', ifaceModels: [
    { id: own.model, source: 'gateway' },
    { id: own.model, source: 'gateway', gatewayId: own.gatewayId, gatewayLabel: '示例来源' },
  ] }]);
  const before = { ...client.deps }, recipients = [];
  t.after(() => client.configure(before));
  client.configure({ route: null, ensureProxy: async () => {}, fetchImpl: async (url, options) => {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/);
    assert.equal(options.redirect, 'error');
    assert.equal(JSON.parse(options.body).model, own.model);
    recipients.push(options.headers.authorization.split('__gw').pop());
    return new Response(JSON.stringify({ choices: [{ message: { content: '已写好' } }] }), { headers: { 'content-type': 'application/json' } });
  } });
  const direct = createAgent({ dataDir: dir, choice: department });
  const named = createAgent({ dataDir: dir, choice: own });
  for (const agent of [direct, named]) {
    assert.equal(agent.blocked, undefined);
    assert.equal((await agent.chat({ messages })).content, '已写好');
  }
  sources.writeRawOf(dir, own.gatewayId, { ...stored, label: '示例来源', enabled: false });
  await assert.rejects(named.chat({ messages }), { code: 'MODEL_SELECTION_CHANGED' });
  assert.deepEqual(recipients, ['', '_' + own.gatewayId]);
});

test('个人直连接受指定目录与精确模型，无权限或开启共享时不发送，未指定仍选快模型', async t => {
  const dataDir = directory(t), other = directory(t);
  const client = require('../core/feature-runtime/client');
  const catalog = require('../core/company-proxy/model-catalog.cjs');
  const proxy = require('../core/company-model-proxy');
  // 两个目录分别有不同的模型。进程默认目录故意指向另一份隔离目录。
  t.mock.method(require('../core/data-dir'), 'getHubDataDir', () => other);
  for (const [dir, models] of [[dataDir, ['quality', 'personal-flash']], [other, ['other-flash']]]) {
    proxy.ensureEndpoint(dir);
    catalog.writeCache(dir, { schema: 1, accounts: {
      personal: { models: models.map(id => ({ id })) }, pool: { models: [{ id: 'pool-only' }] },
    } });
  }
  const sent = [];
  const before = { ...client.deps };
  t.after(() => client.configure(before));
  client.configure({ dataDir: other, ensureProxy: async () => {}, route: () => ({}),
    fetchImpl: async (url, o) => {
      sent.push({ url, pin: o.headers.authorization, redirect: o.redirect, body: JSON.parse(o.body) });
      return new Response(JSON.stringify({ choices: [{ message: { content: '测试回复' } }] }), { headers: { 'content-type': 'application/json' } });
    },
  });
  const ask = (extra = {}) => personalChat({ dataDir, messages, signal: new AbortController().signal, check() {}, progress() {}, ...extra });
  for (const extra of [{ model: 'quality' }, {}, { fast: false }]) assert.equal((await ask(extra)).content, '测试回复');
  assert.deepEqual(sent.map(s => s.body.model), ['quality', 'personal-flash', 'quality']);
  for (const s of sent) {
    assert.match(s.url, /^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/);
    assert.match(s.pin, /\.annual-badges__pin_personal$/);
    assert.equal(s.redirect, 'error');
  }
  for (const model of ['other-flash', 'pool-only', 'removed-model']) await assert.rejects(ask({ model }));
  fs.mkdirSync(path.join(dataDir, 'lan-pool'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'lan-pool', 'settings.json'), JSON.stringify({ client: { enabled: true } }));
  await assert.rejects(ask({ model: 'quality' }), /shared|共享/);
  assert.equal(sent.length, 3, '只接收过本人目录里选中的三次请求');
});

test('上次选择用来源和模型共同匹配，已停用或移除时高亮当前推荐', () => {
  const { preferredChoice } = require('../renderer/annual-badges-modal');
  const { groups } = routes();
  const current = () => preferredChoice(groups, own, company);
  assert.deepEqual(current(), groups[2].choices[0]);
  groups[2].choices[0].available = false;
  assert.deepEqual(current(), groups[0].choices[0]);
  groups[0].choices[0].available = false;
  assert.deepEqual(current(), groups[1].choices[0]);
  assert.ok(!preferredChoice([], own, company));
});

test('写故事与年度来信运行页不展示令人混淆的「切到后台」按钮', () => {
  const pageSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'annual-badges-page.js'), 'utf8');
  const letterSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'annual-badges-letter.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'annual-badges-page.css'), 'utf8');
  assert.doesNotMatch(pageSrc, /切到后台|data-ab="background"/);
  assert.doesNotMatch(letterSrc, /切到后台|data-ab="background"/);
  assert.match(cssSrc, /\.ab-letter-run > :not\(\.ab-frame\):not\(\.ab-confetti\)/);
});
