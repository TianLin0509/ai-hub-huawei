'use strict';
// R3 返工（双审）：P0 本机配置线路不崩、Claude 覆盖层按会话线路写；P1 旧版冻结开关、Codex 模型清单、DSH 选号后定范围、
// 主进程权威回填线路字段、本机配置线路固定；P2 热附着 NO_PROXY、DSH 本机配置不放行、移交退出只认明确切换态；
// 与 R2 多源合流：命名 API 源的 DSH 范围与卡片 ⇄ 终端交接不丢网关 id。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r3-rework-'));
process.env.CLAUDE_HUB_DATA_DIR = TEMP;
const tmp = () => fs.mkdtempSync(path.join(TEMP, 'd-'));
const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const registry = require('../core/channel/registry');
const cardRunMode = require('../core/card-run-mode');
const priv = require('../core/session-manager')._private;

test('P0-1 Codex 本机配置线路没选模型（currentModel 为空）：不崩，线程与回合参数不带 model', () => {
  const home = tmp();
  const out = priv.buildNativeCodexOptions({ kind: 'codex', cwd: tmp(), currentModel: null, effort: 'low', codexSpeedTier: 'inherit' }, {}, { CODEX_HOME: home });
  assert.equal('model' in out.threadParams, false);
  assert.equal('model' in out.turnParams, false);
  const withModel = priv.buildNativeCodexOptions({ kind: 'codex', cwd: tmp(), currentModel: { id: 'm-1' }, effort: 'low', codexSpeedTier: 'inherit' }, {}, { CODEX_HOME: home });
  assert.equal(withModel.threadParams.model, 'm-1');
  assert.equal(withModel.turnParams.model, 'm-1');
});

test('P0-2 / P0-3 Claude 结构化：按会话线路（claudeConnectionValues）判断，公司版本机配置没选模型时不带 --model', t => {
  const prev = process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE;
  process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE = path.join(__dirname, 'fixtures', 'claude-stream.js');
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE; else process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE = prev; });
  const env = { CLAUDE_CONFIG_DIR: tmp() };
  const local = { COMPANY_CLI: true, CLAUDE_BACKEND: 'local', CLAUDE_API_BASE_URL: '', CLAUDE_API_KEY: '', CLAUDE_API_MODEL: '' };
  const driver = priv.createNativeClaudeDriver('r3-local', 'claude', { channelStructured: true, claudeConnectionValues: local }, tmp(), env, false);
  assert.equal(driver.options.launchArgs.includes('--model'), false, '不带 --model，沿用 Claude Code 自己的默认模型');
  const picked = priv.createNativeClaudeDriver('r3-picked', 'claude', { model: 'opus[1m]', channelStructured: true, claudeConnectionValues: local }, tmp(), env, false);
  assert.equal(picked.options.launchArgs[picked.options.launchArgs.indexOf('--model') + 1], 'opus[1m]');
  assert.match(read('core/session-manager.js'), /const cv = opts\.claudeConnectionValues \|\| getConfigValues\(\);/);
});

test('P1-1 旧版整表冻结的 {claude:false, codeagent:false, dsh:false} 按新默认值；写过 defaultsRev 后显式 false 永久保持', () => {
  const frozen = { claude: false, codeagent: false, dsh: false };
  assert.deepEqual(registry.normalizeStructuredSwitches(frozen), { claude: true, codeagent: false, dsh: true, codex: true, opencode: true, kimi: true, pi: true, qwen: true, glm: true });
  assert.equal(registry.structuredEnabledFor('claude', frozen), true);
  const kept = { claude: false, codeagent: false, dsh: false, defaultsRev: 2 };
  assert.deepEqual(registry.normalizeStructuredSwitches(kept), { claude: false, codeagent: false, dsh: false, codex: true, opencode: true, kimi: true, pi: true, qwen: true, glm: true });
  assert.equal(registry.normalizeStructuredSwitches({ claude: false, codeagent: true, dsh: false }).claude, false, 'CodeAgent 开过说明是用户动过');
  const hubConfig = require('../core/hub-config');
  const next = hubConfig.withStructuredPrimaryInJson({ runtime: { structuredPrimaryByKind: frozen } }, 'codex', false);
  assert.deepEqual(next.runtime.structuredPrimaryByKind, { codex: false, defaultsRev: 2 }, '旧冻结值不带进新写入');
  const { buildConfigJsonUpdate } = require('../main/ipc/config-handlers.js');
  const merged = buildConfigJsonUpdate({ runtime: { structuredPrimaryByKind: frozen } }, { structuredPrimaryByKind: { claude: true, codeagent: false, dsh: false, codex: true } });
  assert.deepEqual(merged.runtime.structuredPrimaryByKind, { dsh: false, defaultsRev: 2 }, '设置页只写用户真正改动的一家');
});

test('P1-2 Codex 模型清单：公司设置的多个模型进启动值；命名 API 账号按当前账号补清单，不被版本哈希抹掉', t => {
  t.mock.method(require('../core/own-api-secrets'), 'safeStorage', () => require('./helpers/fake-safe-storage'));
  assert.match(read('core/company-api-config.js'), /config\.codexApiModels = Array\.isArray\(p\.modelList\)/);
  assert.match(read('core/session-manager.js'), /CODEX_API_MODEL_LIST: Array\.isArray\(config\.codexApiModels\)/);
  const profiles = require('../core/cli-api-profiles');
  const dataDir = tmp();
  const made = profiles.withProfile({ providers: { codex: {} } }, { kind: 'codex', profileAction: 'save', label: 'own',
    baseURL: 'https://own.example/v1', apiKey: 'sk-x', model: 'm-a', models: ['m-a', 'm-b'] });
  const id = profiles.profiles(made, 'codex')[0].id;
  const launch = profiles.prepareLaunch('codex', { cliApiProfileId: id }, { raw: made, dataDir, values: { CODEX_API_MODEL_LIST: ['global-only'] } });
  assert.deepEqual(launch.values.CODEX_API_MODEL_LIST, ['m-a', 'm-b'], '账号自己的清单，不串全局清单');
  const resumed = profiles.prepareLaunch('codex', { cliApiProfileId: id, cliApiRevision: launch.meta.cliApiRevision, codexSid: 'x' }, { raw: made, dataDir, values: {} });
  assert.deepEqual(resumed.values.CODEX_API_MODEL_LIST, ['m-a', 'm-b'], '恢复时按同 id 同地址的当前账号补清单');
});

test('P1-3 DSH 家目录范围在选号之后算：指定不同 CodeAgent 账号的会话不串宿主', () => {
  const src = read('core/session-manager.js');
  const pin = src.indexOf("opts = { ...opts, companyProxyPick: undefined, companyProxyAccount: companyProxyPin ? companyProxyPin.id : undefined };");
  const scope = src.indexOf('dshLaunchOpts({ ...opts, ...scopeModel }, dshLaunchConfig())');
  const card = src.indexOf("dshCardScope = opts.cardScope || cardRunMode.dshCardScope(dshLaunchConfig(), { ...opts, ...scopeModel });");
  assert.ok(pin > 0 && scope > pin && card > pin, '范围计算在选号写回之后');
  const config = { dshBackend: 'proxy', dshUpstream: '', dshApiModel: 'm' };
  assert.notEqual(cardRunMode.dshCardScope(config, { companyProxyAccount: 'acc001' }), cardRunMode.dshCardScope(config, { companyProxyAccount: 'acc002' }));
});

test('P1-4 线路与 DSH 字段进对外视图并由主进程权威回填；RESUME_META_FIELDS 带线路与命名账号', () => {
  const { RESUME_META_FIELDS } = require('../main/ipc/persistence-handlers');
  for (const f of ['companyRoute', 'cliApiProfileId', 'cliApiProfileLabel', 'cliApiRevision', 'companyGatewayId', 'dshScope', 'dshTerminalLog']) assert.ok(RESUME_META_FIELDS.includes(f), f);
  const src = read('main/ipc/persistence-handlers.js');
  assert.match(src, /\.\.\.titleMetadata\(authoritative\), \.\.\.routeMetadata\(authoritative\)/);
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  const pub = sm._toPublic({ id: 'p', kind: 'deepseek-acp', dshScope: 'a'.repeat(24), dshTerminalLog: 'x.jsonl', cliApiProfileId: 'own1', cliApiRevision: 'b'.repeat(64) });
  assert.equal(pub.dshScope, 'a'.repeat(24));
  assert.equal(pub.dshTerminalLog, 'x.jsonl');
  assert.equal(pub.cliApiProfileId, 'own1');
});

test('P1-5 本机配置线路固定：全局改成自有接口后交接 / 恢复仍走本机配置，只改这一家', () => {
  const pin = priv.pinLocalRoute('codex-resume');
  const values = { COMPANY_CLI: true, CODEX_BACKEND: 'api', CODEX_API_BASE_URL: 'https://x', CODEX_API_KEY: 'k', CODEX_API_MODEL: 'm', CODEX_API_MODEL_LIST: ['m'], CLAUDE_BACKEND: 'api', CLAUDE_API_KEY: 'c' };
  const out = pin(values);
  assert.deepEqual([out.CODEX_BACKEND, out.CODEX_API_BASE_URL, out.CODEX_API_KEY, out.CODEX_API_MODEL], ['local', '', '', '']);
  assert.deepEqual(out.CODEX_API_MODEL_LIST, []);
  assert.equal(out.CLAUDE_BACKEND, 'api', '别的家不动');
  assert.equal(priv.pinLocalRoute('claude')(values).CLAUDE_API_KEY, '');
  assert.equal(priv.pinLocalRoute('deepseek-acp'), null);
  assert.match(read('core/session-manager.js'), /opts\.companyRoute === 'local' \? pinLocalRoute\(kind\) : null/);
});

test('P1-6 Codex 冷接终端：Windows 下 sqlite_home 用 TOML 字面串、带 unelevated 沙箱，主进程不重复拼', () => {
  const src = read('core/channel/adapters/codex.js');
  assert.match(src, /'-c','sqlite_home='\+sqliteHomeValue\(sqliteHome\)/);
  assert.match(src, /'-c','windows\.sandbox="unelevated"'/);
  assert.match(read('core/session-manager.js'), /codexPtySqliteHome && !\/sqlite_home=\/\.test\(cmd\)/);
});

test('P2-1 热附着环境：会话级 NO_PROXY 保留并补上本机回环', () => {
  const { CodexAppServerClient } = require('../main/codex-app-server-client');
  const client = Object.create(CodexAppServerClient.prototype);
  Object.assign(client, { closed: false, socket: {}, endpoint: 'ws://127.0.0.1:1', connectionToken: 't', options: { env: { NO_PROXY: 'own.example' } } });
  const remote = client.remoteAttachment();
  const value = remote.env.NO_PROXY || remote.env.no_proxy;
  assert.match(value, /own\.example/);
  assert.match(value, /127\.0\.0\.1/);
});

test('P2-2 DSH 没配接口（本机配置）不放行；有反代 / 自有接口 / 点名源才放行', () => {
  const base = { companyCli: true, dshBackend: 'local' };
  assert.equal(registry.structuredRouteAllowed('dsh', base, {}), false);
  assert.equal(registry.structuredRouteAllowed('dsh', base, { companyGatewayId: 'src2' }), true);
  assert.equal(registry.structuredRouteAllowed('dsh', { ...base, dshBackend: 'api' }, {}), true);
  assert.equal(registry.structuredRouteAllowed('codex', { companyCli: true, codexBackend: 'local' }, {}), true, 'Codex / Claude 本机配置照常放行');
  assert.match(read('renderer/workspace-controller.js'), /kind === 'deepseek-acp' \? \['proxy', 'api'\] : \['proxy', 'api', 'local'\]/);
});

test('P2-3 移交退出只认明确切换态或适配器标记：普通忙碌（重连准备）期间的真崩溃不吞', () => {
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  const handle = { managedByChannel: true };
  const entry = { info: { id: 'x', kind: 'deepseek-acp' }, pty: handle };
  sm.sessions.set('x', entry);
  const c = sm.getChannelController();
  c.register('x', { kind: 'deepseek-acp', channel: 'structured', channelPrimary: 'structured', key: 'hub:x' });
  c.pendingOps?.set?.('x', Promise.resolve());
  assert.equal(sm._channelHandoffExit('x', entry, handle), false, '只是忙，不算移交');
  handle.channelHandoffStop = true;
  assert.equal(sm._channelHandoffExit('x', entry, handle), true, '适配器主动结束的句柄算移交');
  c.pendingOps?.delete?.('x');
  c.unregister('x');
  sm.sessions.delete('x');
  assert.match(read('core/channel/adapters/dsh.js'), /handle\.channelHandoffStop = true/);
});

test('R2 合流：点名 API 源的 DSH 范围按「反代 + 网关」算，不拼全局自有接口；默认网关的目录不变', () => {
  const globalApi = { companyCli: true, dshBackend: 'api', dshApiBaseUrl: 'https://own.example', dshApiKey: 'sk-1', dshApiModel: 'm' };
  const named = cardRunMode.dshCardScope(globalApi, { companyGatewayId: 'src2', companyRoute: 'proxy', companyUpstream: 'gateway', model: 'm' });
  const expected = createHash('sha256').update(JSON.stringify(['proxy', 'gateway', 'm', '', 'gateway:src2'])).digest('hex').slice(0, 24);
  assert.equal(named, expected, '不带全局 base / key 指纹');
  const proxyDefault = { companyCli: true, dshBackend: 'proxy', dshUpstream: 'gateway', dshApiModel: 'm' };
  const legacy = createHash('sha256').update(JSON.stringify(['proxy', 'gateway', 'm', ''])).digest('hex').slice(0, 24);
  assert.equal(cardRunMode.dshCardScope(proxyDefault, { companyGatewayId: 'default' }), legacy, '默认网关的老目录一字不变');
  assert.equal(cardRunMode.dshCardScope(proxyDefault, {}), legacy);
  assert.notEqual(cardRunMode.dshCardScope(globalApi, {}), cardRunMode.dshCardScope({ ...globalApi, dshApiBaseUrl: 'https://b.example' }, {}), '没点名源时自有接口仍隔离');
});

test('R2 合流：卡片 ⇄ 终端冷接的内存 meta 带上命名源网关 id 与线路', () => {
  const { buildSessionResumeMeta } = require('../core/session-capabilities');
  const meta = buildSessionResumeMeta({ id: 'g', kind: 'claude', companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'src2', cwd: TEMP });
  assert.deepEqual([meta.companyRoute, meta.companyUpstream, meta.companyGatewayId], ['proxy', 'gateway', 'src2']);
  const local = buildSessionResumeMeta({ id: 'l', kind: 'codex', companyRoute: 'local', cwd: TEMP });
  assert.equal(local.companyRoute, 'local');
  assert.equal(local.companyGatewayId, undefined);
  assert.ok(registry.structuredEligibility('deepseek-acp', { companyGatewayId: 'src2' }, { config: { companyCli: true, dshBackend: 'local' } }).ok, '命名源的 DSH 卡片可建');
});

test('Codex 自有接口模型目录：默认 low、五档、允许贴图、未知模型窗口 256000', () => {
  const { apiModelCatalog } = require('../core/codex-api-home');
  const m = apiModelCatalog(['own-m'])['models'][0];
  assert.equal(m.default_reasoning_level, 'low');
  assert.deepEqual(m.supported_reasoning_levels.map(x => x.effort), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(m.input_modalities, ['text', 'image']);
  assert.equal(m.context_window, 256000);
});

test('新建结构化会话前置探测：仅有自定义 .cmd 包装脚本时自动退回 PTY，真实原生/npm 包或测试夹具照常走结构化', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const sm = require('../core/session-manager');
  const canDirect = sm._test?.canDirectLaunchStructured || sm._private?.canDirectLaunchStructured;
  assert.equal(typeof canDirect, 'function');

  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-r3-direct-'));
  const fakeBin = path.join(box, 'fake-bin');
  const emptyAppData = path.join(box, 'roaming');
  const emptyLocal = path.join(box, 'local');
  for (const d of [fakeBin, emptyAppData, emptyLocal]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(fakeBin, 'claude.cmd'), '@echo off\r\npowershell -File "%~dp0fake.ps1" %*\r\n');
  fs.writeFileSync(path.join(fakeBin, 'codex.cmd'), '@echo off\r\necho fake codex\r\n');

  const shellOnlyEnv = {
    PATH: fakeBin,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    USERPROFILE: box,
    HOME: box,
    APPDATA: emptyAppData,
    LOCALAPPDATA: emptyLocal,
    CLAUDE_HUB_DATA_DIR: path.join(box, 'data'),
  };
  assert.equal(canDirect('claude', {}, shellOnlyEnv), false, '自定义 claude.cmd 外壳脚本自动退回 PTY');
  if (process.platform === 'win32') {
    assert.equal(canDirect('codex', {}, shellOnlyEnv), false, '自定义 codex.cmd 外壳脚本自动退回 PTY');
  }
  assert.equal(canDirect('claude', {}, { ...shellOnlyEnv, CLAUDE_HUB_CLAUDE_STREAM_FIXTURE: 'fixture.js' }), true, 'Claude 流夹具照常走结构化');
  assert.equal(canDirect('codex', {}, { ...shellOnlyEnv, CLAUDE_HUB_CODEX_APP_SERVER_FIXTURE: 'fixture.js' }), true, 'Codex 服务夹具照常走结构化');

  const nativeBin = path.join(box, 'native-bin');
  fs.mkdirSync(nativeBin, { recursive: true });
  fs.writeFileSync(path.join(nativeBin, 'claude.exe'), 'MZ');
  fs.writeFileSync(path.join(nativeBin, 'codex.exe'), 'MZ');
  const nativeEnv = { ...shellOnlyEnv, PATH: nativeBin };
  if (process.platform === 'win32') {
    assert.equal(canDirect('claude', {}, nativeEnv), true, '原生 claude.exe 直连走结构化');
    assert.equal(canDirect('codex', {}, nativeEnv), true, '原生 codex.exe 直连走结构化');
  }
  fs.rmSync(box, { recursive: true, force: true });
});
