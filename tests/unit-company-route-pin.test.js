'use strict';
// 公司模型会话固定线路（2026-12-09 反馈雷达 #2「升到 280 选不到 CodeAgent 模型 / key 无效」）：
// 建会话时走「公司模型」（经本机反代 → CodeAgent 账号）的 Claude / Codex / DSH 会话，以前重启、休眠恢复、改建时不固定线路，
// 按当时的全局接入方式重新起。第一次保存网关 key（粘贴或一键领免费 key）会把三个工具的全局接入方式切到网关，
// 升级重启后老会话就悄悄变成网关会话：会话内模型菜单只剩网关模型、请求发去网关（key 不对就报「key 无效」）。
// 撤掉 core/api-source-route.js companyPinned 及其接线，下面的用例会失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const route = require('../core/api-source-route');
const coding = require('../core/coding-model-policy').enabled();
const unavailable = { code: 'MODEL_NOT_IN_CATALOG', notSent: true };

test('companyPinned：只认公司版 + Claude/Codex/DSH + 公司模型线路（没有网关上游、没有源 id）', () => {
  assert.equal(route.companyPinned('claude', { companyRoute: 'proxy' }, true), true);
  assert.equal(route.companyPinned('codex-resume', { companyRoute: 'proxy' }, true), true);
  assert.equal(route.companyPinned('deepseek-acp', { companyRoute: 'proxy' }, true), true);
  assert.equal(route.companyPinned('claude', { companyRoute: 'proxy' }, false), false, '公开版不生效');
  assert.equal(route.companyPinned('claude', {}, true), false, '新会话（没有线路记录）照旧跟全局');
  assert.equal(route.companyPinned('claude', { companyRoute: 'proxy', companyUpstream: 'gateway' }, true), false, '网关会话走 sessionSource');
  assert.equal(route.companyPinned('claude', { companyRoute: 'proxy', companyGatewayId: 'src_1' }, true), false);
  assert.equal(route.companyPinned('claude', { companyRoute: 'api' }, true), false);
  assert.equal(route.companyPinned('codeagent', { companyRoute: 'proxy' }, true), false);
  assert.equal(route.companyPinned('claude', null, true), false);
});

test('companyLaunchValues / companyDshConfig：全局是网关时，这一个会话改回公司模型线路，别的值不动', () => {
  const global = { COMPANY_CLI: true, CLAUDE_BACKEND: 'proxy', CLAUDE_UPSTREAM: 'gateway', CODEX_BACKEND: 'proxy', CODEX_UPSTREAM: 'gateway', CLAUDE_API_MODEL: 'glm-5.3' };
  const c = route.companyLaunchValues(global, 'claude-resume');
  assert.equal(c.CLAUDE_BACKEND, 'proxy'); assert.equal(c.CLAUDE_UPSTREAM, ''); assert.equal(c.CODEX_UPSTREAM, 'gateway', '只改本工具');
  assert.equal(c.CLAUDE_API_MODEL, 'glm-5.3', '模型名沿用；公司线路认不了时 launchModel 回到公司默认模型');
  assert.equal(route.companyLaunchValues(global, 'codex').CODEX_UPSTREAM, '');
  assert.equal(global.CLAUDE_UPSTREAM, 'gateway', '不改全局对象');
  const d = route.companyDshConfig({ companyCli: true, dshBackend: 'api', dshUpstream: 'gateway', dshApiModel: 'x' });
  assert.deepEqual([d.dshBackend, d.dshUpstream, d.dshApiModel], ['proxy', '', 'x']);
});

// 本机已有公司模型目录（没有目录时不判断型号在不在，原样往下传）。
function withCatalog(dataDir) {
  const catalog = require('../core/company-proxy/model-catalog.cjs');
  catalog.writeCache(dataDir, { schema: 1, accounts: { personal: { models: catalog.BUILTIN.map(m => ({ ...m })) } } });
  return dataDir;
}
test('公司线路不把网关独有型号发给 CodeAgent：默认换成公司型号，当场点名须明确告知不可用', t => {
  const proxy = require('../core/company-model-proxy');
  const dataDir = withCatalog(fs.mkdtempSync(path.join(os.tmpdir(), 'company-pin-model-')));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const only = 'Qwen/Qwen3-235B-A22B';
  assert.equal(proxy.launchModel(only, { gateway: false, dataDir }), proxy.companyDefaultModel(dataDir));
  if (coding) assert.throws(() => proxy.launchModel(only, { gateway: false, dataDir, strict: true }), unavailable);
  assert.equal(proxy.launchModel('', { gateway: false }), proxy.DEFAULT_MODEL);
});

test('carryFields：公司模型会话改建时带回 companyRoute=proxy；网关会话口径不变', () => {
  assert.deepEqual(route.carryFields({ kind: 'codex', companyRoute: 'proxy' }), { companyRoute: 'proxy' });
  assert.deepEqual(route.carryFields({ kind: 'deepseek-acp', companyRoute: 'proxy', companyProxyAccount: 'acct-1' }), { companyRoute: 'proxy', companyProxyAccount: 'acct-1' });
  assert.deepEqual(route.carryFields({ kind: 'claude', companyRoute: 'proxy', companyUpstream: 'gateway' }),
    { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'default' });
  assert.deepEqual(route.carryFields({ kind: 'powershell', companyRoute: 'proxy' }), {});
  // 带回的字段再起会话时被认成固定公司线路
  assert.equal(route.companyPinned('codex', route.carryFields({ kind: 'codex', companyRoute: 'proxy' }), true), true);
});

function dshSandbox(t) {
  const proxy = require('../core/company-model-proxy');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'company-pin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'data');
  fs.mkdirSync(proxy.proxyDir(data), { recursive: true });
  withCatalog(data);
  fs.writeFileSync(proxy.endpointFile(data), JSON.stringify({ port: 18080, key: 'a'.repeat(40) }));
  fs.mkdirSync(path.join(data, 'api-gateway'), { recursive: true });
  const gateway = require('../core/api-gateway');
  fs.writeFileSync(gateway.file(data), JSON.stringify({ baseURL: gateway.DEFAULT_BASE_URL, encryptedKey: 'x',
    models: ['Qwen/Qwen3-235B-A22B'], model: 'Qwen/Qwen3-235B-A22B' }));
  assert.deepEqual(gateway.read(data).models, ['Qwen/Qwen3-235B-A22B'], '对照来源须由工作台正常识别');
  const entry = path.join(root, 'dsh.js'); fs.writeFileSync(entry, '');
  const node = path.join(root, 'node.exe'); fs.writeFileSync(node, '');
  const bridge = path.join(root, 'bridge'); fs.mkdirSync(bridge); fs.writeFileSync(path.join(bridge, 'package.json'), '{}');
  const config = { companyCli: true, dshBackend: 'proxy', dshUpstream: 'gateway',
    acp: { nodePath: node, providers: { 'deepseek-acp': { entryPath: entry, bridgePath: bridge } } } };
  return (opts) => require('../core/acp-profiles').buildAcpOptions('deepseek-acp', { id: 's1', cwd: root, ...opts }, config, data, { ...process.env });
}

test('DSH：公司模型会话恢复时全局已是网关 → 仍按公司模型起（模型不是网关模型、模型表是公司模型）', t => {
  const build = dshSandbox(t);
  const company = proxyDefault();
  const pinned = build({ companyRoute: 'proxy', model: company });
  assert.equal(pinned.model, company);
  const gatewayOnly = 'Qwen/Qwen3-235B-A22B';
  assert.equal(build({}).model, gatewayOnly, '未选线路和型号才沿用全局默认值');
  assert.equal(build({ model: gatewayOnly }).model, gatewayOnly);
  const drifted = () => build({ model: company });
  const pinnedGatewayName = () => build({ companyRoute: 'proxy', model: gatewayOnly });
  assert.equal(drifted().model, gatewayOnly);
  assert.equal(pinnedGatewayName().model, company);
});
function proxyDefault() { return require('../core/company-model-proxy').DEFAULT_MODEL; }

test('改建（关掉再新建）与休眠恢复都带回公司模型线路；session-manager 新建、原地重拉都按它起', () => {
  const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  const resume = read('main/ipc/resume-session-handlers.js');
  assert.match(resume, /meta\.companyRoute === 'proxy' && meta\.companyUpstream !== 'gateway'[^\n]*\n\s*\? \{ companyRoute: 'proxy' \}/);
  const handlers = read('main/ipc/session-handlers.js');
  assert.match(handlers, /old\.companyRoute === 'proxy' && old\.companyUpstream !== 'gateway'[^\n]*\n\s*\? \{ companyRoute: 'proxy' \}/);
  const sm = read('core/session-manager.js');
  assert.match(sm, /const companyPin = !gatewayRoute && !apiLaunch && !apiSource && require\('\.\/api-source-route'\)\.companyPinned\(kind, opts/);
  assert.match(sm, /companyPin \? require\('\.\/api-source-route'\)\.companyLaunchValues\(getConfigValues\(\), kind\)/);
  assert.match(sm, /companyPinned\(kind, s\.info \|\| \{\}, !!getConfigValues\(\)\.COMPANY_CLI\) \? require\('\.\/api-source-route'\)\.companyLaunchValues/);
  // 线路记录（companyRoute）和 DSH 的卡片作用域都按固定后的配置算，不按全局
  assert.match(sm, /isDshCli \? \(\['proxy', 'api'\]\.includes\(dshLaunchConfig\(\)\.dshBackend\)/);
  assert.match(sm, /cardRunMode\.dshCardScope\(dshLaunchConfig\(\), \{ \.\.\.opts, \.\.\.scopeModel \}\)/);
});

test('休眠恢复 meta → overlay 也保留 companyRoute=proxy（原地重建、回落改建）', () => {
  const { overlayLaunchConfig } = require('../core/session-launch-config');
  const merged = overlayLaunchConfig({ cwd: 'D:/w' }, { kind: 'claude', companyRoute: 'proxy' });
  assert.equal(merged.companyRoute, 'proxy');
  assert.equal(route.companyPinned('claude', merged, true), true);
});


// ---- 2026-12-09 审查返工（Antigravity 需返工 P1-1 ~ P1-4、P2-1）----

test('P1-1 启动前门禁：固定在公司模型线路的会话不按全局接入方式拦（全局切网关没 key / DSH 本机配置 / Codex 自有接口没填完）', t => {
  const companyApi = require('../core/company-api-config');
  if (!companyApi.isCompany()) { t.skip('公开版没有这道门禁'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-gate-'));
  const prev = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; fs.rmSync(dir, { recursive: true, force: true }); });
  const pinned = { companyRoute: 'proxy' };
  assert.doesNotThrow(() => companyApi.assertLaunchConfigured('claude-resume', { companyCli: true, claudeBackend: 'proxy', claudeUpstream: 'gateway' }, pinned));
  assert.doesNotThrow(() => companyApi.assertLaunchConfigured('deepseek-acp-resume', { companyCli: true, dshBackend: 'local' }, pinned));
  assert.doesNotThrow(() => companyApi.assertLaunchConfigured('codex-resume', { companyCli: true, codexBackend: 'api', codexApiKey: 'k' }, pinned));
  // 对照：没有线路记录的会话照旧按全局拦
  assert.throws(() => companyApi.assertLaunchConfigured('claude', { companyCli: true, claudeBackend: 'proxy', claudeUpstream: 'gateway' }, {}), /API 网关还没配置好/);
});

test('P1-1 反代就绪检查：固定公司模型的会话走「等公司上游就绪 / 共享主机」分支，排在网关分支之前', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = src.indexOf('async function ensureSessionLaunchAuth');
  const fn = src.slice(start, src.indexOf('// Both checks are read-only', start));
  assert.match(fn, /const companyPin = !featureGateway && !apiSource && require\('\.\/core\/api-source-route'\)\.companyPinned\(kind, opts \|\| \{\}, !!getHubConfig\(\)\.companyCli\);/);
  assert.match(fn, /if \(featureSource === 'company' \|\| companyPin\) \{[\s\S]*?companyProxyService\.ensureReady\(firstCatalogWait\(\)\)/);
  assert.ok(fn.indexOf('companyPin) {') < fn.indexOf('usesGateway(kind'), '公司模型分支在网关分支之前');
});

test('P1-2 全局切网关后，公司模型会话的下拉在反代没就绪 / 启动中 / 冷却时仍列公司模型（装了 CodeAgent）', () => {
  const cards = require('../renderer/launch-model-cards');
  const COMPANY = [{ id: 'GLM-5.2-WX', label: 'GLM-5.2-WX' }, { id: 'deepseek-v4.1-flash-1017', label: 'DeepSeek V4.1 Flash' }];
  const provider = { backend: 'proxy', upstream: 'gateway', model: 'qwen-aw-35b', companyModels: COMPANY, models: COMPANY,
    gatewayModels: [{ id: 'qwen-aw-35b', note: '' }], own: { backend: 'local', model: '' }, companyDefault: false };
  const companySession = { kind: 'claude', companyRoute: 'proxy' };
  for (const status of [null, { state: 'starting' }, { state: 'not-ready', code: 'INITIALIZING' }, { state: 'running', accounts: [] }]) {
    const list = cards.optionsForSession(cards.modelOptions('claude', provider, status, { codeagentInstalled: true }), companySession);
    assert.deepEqual(list.map(o => o.id), COMPANY.map(m => m.id), JSON.stringify(status));
  }
  // 没装 CodeAgent 的网关用户照旧不列用不了的公司模型；启动中心的卡片仍按就绪隐藏
  assert.equal(cards.modelOptions('claude', provider, null, { codeagentInstalled: false }).some(o => o.route === 'company'), false);
  if (typeof cards.cardsFor === 'function') assert.equal(cards.cardsFor('claude', provider, null, null, { codeagentInstalled: true }).some(c => c.source === 'company'), false);
});

test('P1-3 Codex 原地重拉：全局切网关后，公司模型 Codex 会话仍用自己的模型，不被改写成网关默认模型', async t => {
  if (!require('../core/company-api-config').isCompany()) { t.skip('公开版没有公司模型线路'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-codex-'));
  const prev = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = dir;
  const sm = require('../core/session-manager');
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; sm.clearSessionManagerConfigCache?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ providers: { codex: { backend: 'proxy', upstream: 'gateway', model: 'deepseek-v4.1-flash' } } }));
  fs.mkdirSync(path.join(dir, 'api-gateway'));
  fs.writeFileSync(path.join(dir, 'api-gateway', 'gateway.json'), JSON.stringify({ encryptedKey: 'x', models: ['deepseek-v4.1-flash', 'glm-5.3-flash'], model: 'deepseek-v4.1-flash' }));
  sm.clearSessionManagerConfigCache?.();
  const manager = new sm.SessionManager();
  const run = async info => {
    const written = [];
    manager.sessions.set(info.id, { info: { cwd: dir, ...info }, pty: { write: c => written.push(c), options: { env: {} }, pid: 1 } });
    manager.relaunchCli(info.id);
    await new Promise(r => setTimeout(r, 1500));
    manager.sessions.delete(info.id);
    return (written.join('').match(/--model '([^']*)'/) || [])[1];
  };
  assert.equal(await run({ id: 'cx-pin', kind: 'codex', companyRoute: 'proxy', currentModel: { id: 'GLM-5.2-WX' } }), 'GLM-5.2-WX');
  assert.equal(await run({ id: 'cx-gw', kind: 'codex', companyRoute: 'proxy', companyUpstream: 'gateway', currentModel: { id: 'glm-5.3-flash' } }), 'glm-5.3-flash', '网关会话按网关表');
});

test('P1-4 分支与 DSH 卡片兜底回落：公司模型会话带回 companyRoute=proxy；整群分支的未发言成员带线路', () => {
  const { planSessionFork } = require('../core/session-fork-plan');
  const sid = '8fc2f692-84b3-48fe-883e-d6cf86435feb';
  let checked = 0;
  for (const kind of ['claude', 'codex', 'deepseek-acp']) {
    const plan = planSessionFork({ source: { id: 's-' + kind, kind, agentRuntime: 'pty', companyRoute: 'proxy', companyProxyAccount: 'acc12345',
      ccSessionId: sid, codexSid: sid, acpSid: sid, transcriptPath: 'D:/x.jsonl', currentModel: { id: 'GLM-5.2-WX' } } });
    if (!plan.ok) continue;
    checked += 1;
    assert.equal(plan.opts.companyRoute, 'proxy', kind); assert.equal(plan.opts.companyUpstream, undefined, kind);
    assert.equal(plan.opts.companyProxyAccount, 'acc12345', kind);
  }
  assert.ok(checked >= 1, '至少一种会话能分支');
  const gw = planSessionFork({ source: { id: 's-g', kind: 'deepseek-acp', agentRuntime: 'pty', companyRoute: 'proxy', companyUpstream: 'gateway', acpSid: sid, currentModel: { id: 'x' } } });
  if (gw.ok) assert.equal(gw.opts.companyUpstream, 'gateway', '网关会话口径不变');
  const { unboundLaunchOpts } = require('../core/dsh-card-fallback');
  assert.equal(unboundLaunchOpts({ kind: 'deepseek-acp', companyRoute: 'proxy', cardScope: 'a'.repeat(24) }, null).companyRoute, 'proxy');
  const src = fs.readFileSync(path.join(__dirname, '..', 'main/ipc/groupchat-fork-handlers.js'), 'utf8');
  assert.match(src, /\.\.\.require\('\.\.\/\.\.\/core\/api-source-route'\)\.carryFields\(session\),\s*\};\s*try \{\s*const created = await addMeetingSubInternal/);
});

test('P2-1 旧卡片试点：固定公司模型的 Claude / DSH 会话在全局改成自有接口后仍按卡片判定', () => {
  const cardRunMode = require('../core/card-run-mode');
  const config = { companyCli: true, claudeBackend: 'api', dshBackend: 'local' };
  assert.equal(cardRunMode.isCardSession('claude', { cardRunMode: 'card', companyRoute: 'proxy' }, config), true);
  assert.equal(cardRunMode.isCardSession('deepseek-acp', { cardRunMode: 'card', companyRoute: 'proxy' }, config), true);
  assert.equal(cardRunMode.isCardSession('claude', { cardRunMode: 'card' }, config), false, '对照：没有线路记录照旧按全局');
});
