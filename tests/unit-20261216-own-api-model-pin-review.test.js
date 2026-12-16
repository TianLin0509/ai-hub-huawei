'use strict';
// G1 修复（231ab2fd5）复审三项 P1 的回归：
// P1-1 终端交回结构化卡片时按会话记录取模型（claude-native-tail.resumeModel）仍会用网关回报名 dsv41 作 --model；
// P1-2 已被旧版写坏（fixedModel=dsv41、来源 cli）的会话恢复时要能确认原选择并改回；
// P1-3 线路模型表里有大小写 / 上下文后缀不同的两项时，跟随不能把用户选的那项换成另一项。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-own-api-pin-review-'));
const prevDataDir = process.env.CLAUDE_HUB_DATA_DIR;
process.env.CLAUDE_HUB_DATA_DIR = tmp;
test.after(() => {
  if (prevDataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prevDataDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const actual = require('../core/session-actual-model');
const tail = require('../core/claude-native-tail');
const routes = require('../core/claude-route-models');
const pins = require('../core/session-model-pin');
const { sessionModelId } = require('../core/session-capabilities');

// company-api:save backend='api' 落盘的形态（providers.claude）。
function writeOwnApiConfig(modelList) {
  const claude = { backend: 'api', base_url: 'https://gateway.example.invalid/v1', model: 'deepseek-v4.1-flash',
    ...(modelList ? { model_list: modelList } : {}) };
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ providers: { claude } }, null, 2));
}

// 终端里答过一轮后的 Claude 会话记录尾部（assistant.message.model 是网关回报名）。
function terminalRows(model) {
  return [
    { type: 'user', uuid: 'u1', permissionMode: 'bypassPermissions', timestamp: '2026-12-16T00:30:00.000Z',
      message: { role: 'user', content: '终端里问一句' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-16T00:30:04.000Z',
      message: { id: 'msg_t', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: '好的' }],
        stop_reason: 'end_turn', usage: { input_tokens: 900, output_tokens: 2 } } },
  ];
}

// session-manager 结构化交接用的同一组调用：线路模型表 + 记录尾部 + resumeModel。
function handoffModel(route, current, rows) {
  const routeIds = routes.routeModelIds('claude', route);
  const seen = tail.latestRuntime(rows);
  return tail.resumeModel(current, seen.model, { routeIds });
}

test('P1-1 自有接口：终端交回卡片，网关回报 dsv41 时仍以原模型启动', () => {
  writeOwnApiConfig();
  assert.equal(handoffModel({ companyRoute: 'api' }, 'deepseek-v4.1-flash', terminalRows('dsv41')), 'deepseek-v4.1-flash');
});

test('P1-1 自有接口：终端里 /model 换成表里另一项，交回卡片跟随', () => {
  writeOwnApiConfig(['deepseek-v4.1-flash', 'deepseek-v4.1-pro']);
  assert.equal(handoffModel({ companyRoute: 'api' }, 'deepseek-v4.1-flash', terminalRows('deepseek-v4.1-pro')), 'deepseek-v4.1-pro');
});

test('P1-1 订阅线路：交接沿用原家族规则（opus[1m] 保留、换家族跟随）', () => {
  assert.equal(handoffModel({}, 'opus[1m]', terminalRows('claude-opus-4-1-20250805')), 'opus[1m]');
  assert.equal(handoffModel({}, 'opus[1m]', terminalRows('claude-sonnet-4-5-20250929')), 'claude-sonnet-4-5-20250929');
});

// 走真正的交接启动函数（session-manager createNativeClaudeDriver），断言最终 --model 参数。
test('P1-1 交接启动：自有接口会话从终端交回结构化，--model 仍是 deepseek-v4.1-flash', t => {
  writeOwnApiConfig();
  const prevFixture = process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE;
  process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE = path.join(__dirname, 'fixtures', 'claude-stream.js');
  t.after(() => { if (prevFixture === undefined) delete process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE; else process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE = prevFixture; });
  const { createNativeClaudeDriver } = require('../core/session-manager')._private;
  const home = fs.mkdtempSync(path.join(tmp, 'home-')), cwd = fs.mkdtempSync(path.join(tmp, 'cwd-'));
  const id = require('node:crypto').randomUUID();
  const dir = path.join(home, 'projects', path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id + '.jsonl'), terminalRows('dsv41').map(r => JSON.stringify(r)).join('\n') + '\n');
  const base = { model: 'deepseek-v4.1-flash', effort: 'low', resumeCCSessionId: id,
    channelRuntime: 'structured', channelPrimary: 'structured', channelStructured: true };
  const modelArg = driver => driver.options.launchArgs[driver.options.launchArgs.indexOf('--model') + 1];
  // 线路只在这次启动的实际线路里（opts、会话信息都没有 companyRoute）。
  const viaLaunch = createNativeClaudeDriver('s-own-1', 'claude', { ...base, launchRoute: () => ({ companyRoute: 'api' }) }, cwd, { CLAUDE_CONFIG_DIR: home }, false);
  assert.equal(modelArg(viaLaunch), 'deepseek-v4.1-flash');
  // 线路只在会话信息里。
  const viaInfo = createNativeClaudeDriver('s-own-2', 'claude', { ...base, routeInfo: () => ({ companyRoute: 'api' }) }, cwd, { CLAUDE_CONFIG_DIR: home }, false);
  assert.equal(modelArg(viaInfo), 'deepseek-v4.1-flash');
});

// 旧版 actualModelFields 写坏后的落盘形态（绿区 G1 重启前一刻）。
function pollutedSession(extra = {}) {
  return { id: '33bebaeb-1111-2222-3333-444444444444', hubId: '33bebaeb-1111-2222-3333-444444444444', kind: 'claude',
    runtimeBackend: 'claude-stream-json', companyRoute: 'api', status: 'dormant',
    fixedModel: 'dsv41', modelPinSource: 'cli', modelChange: null,
    currentModel: { id: 'dsv41', displayName: 'dsv41' },
    actualModel: { id: 'dsv41', launchModel: 'deepseek-v4.1-flash', terminalSwitch: true }, ...extra };
}

test('P1-2 已写坏的自有接口会话：恢复迁移改回原启动模型，恢复启动参数不再是 dsv41', () => {
  writeOwnApiConfig();
  const meta = { ...pollutedSession(), ...pins.migrateModelPin(pollutedSession()) };
  assert.equal(meta.fixedModel, 'deepseek-v4.1-flash');
  assert.equal(meta.currentModel.id, 'deepseek-v4.1-flash');
  assert.notEqual(meta.modelPinSource, 'cli');
  assert.deepEqual(meta.actualModel, { id: 'dsv41', launchModel: 'deepseek-v4.1-flash' });
  assert.equal(sessionModelId(meta), 'deepseek-v4.1-flash');
  // 修好的记录再迁移一次不再变。
  assert.equal(pins.migrateModelPin(meta).fixedModel, 'deepseek-v4.1-flash');
});

test('P1-2 确认不了原选择（已按坏值重启、用户自己选的、订阅线路）时不动', () => {
  writeOwnApiConfig();
  const relaunched = pollutedSession({ actualModel: { id: 'dsv41', launchModel: 'dsv41' } });
  assert.equal(pins.migrateModelPin(relaunched).fixedModel, 'dsv41');
  assert.equal(pins.migrateModelPin(pollutedSession({ modelPinSource: 'user' })).fixedModel, 'dsv41');
  const sub = pollutedSession({ companyRoute: undefined, fixedModel: 'claude-sonnet-4-5', currentModel: { id: 'claude-sonnet-4-5' },
    actualModel: { id: 'claude-sonnet-4-5', launchModel: 'opus', terminalSwitch: true } });
  assert.equal(pins.migrateModelPin(sub).fixedModel, 'claude-sonnet-4-5');
});

test('P1-3 模型表有大小写不同的两项：回报的正是所选那项时固定模型不被换成另一项', () => {
  writeOwnApiConfig(['deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash']);
  const session = { id: 's3', kind: 'claude', companyRoute: 'api', fixedModel: 'DeepSeek-V4.1-Flash', modelPinSource: 'user',
    currentModel: { id: 'DeepSeek-V4.1-Flash' } };
  const fields = actual.actualModelFields(session, 'DeepSeek-V4.1-Flash');
  assert.equal(fields.fixedModel, undefined);
  assert.equal(fields.modelPinSource, undefined);
  // 有歧义（只差大小写、两项都在表里）时保留原固定模型。
  assert.equal(actual.actualModelFields(session, 'DEEPSEEK-V4.1-FLASH').fixedModel, undefined);
});

test('P1-3 严格匹配顺序：完整相等 → 忽略大小写唯一 → 去上下文后缀唯一 → 歧义不认', () => {
  assert.equal(actual.matchRouteModel(['opus', 'opus[1m]'], 'opus[1m]'), 'opus[1m]');
  assert.equal(actual.matchRouteModel(['opus', 'opus[1m]'], 'opus'), 'opus');
  assert.equal(actual.matchRouteModel(['Kimi-K2'], 'kimi-k2'), 'Kimi-K2');
  assert.equal(actual.matchRouteModel(['sonnet[1m]'], 'sonnet'), 'sonnet[1m]');
  assert.equal(actual.matchRouteModel(['opus', 'opus[1m]'], 'OPUS[2m]'), '');
  assert.equal(actual.matchRouteModel(['a-b', 'A-B'], 'a-B'), '');
  assert.equal(actual.matchRouteModel(['deepseek-v4.1-flash'], 'dsv41'), '');
});

// Antigravity 复审 A：带线路前缀的名字（deepseek/deepseek-v4.1-pro ↔ deepseek-v4.1-pro）去掉前缀后唯一才认。
test('A 线路前缀：回报 deepseek/deepseek-v4.1-pro 跟随到表里的 deepseek-v4.1-pro；多线路同名有歧义时不认', () => {
  writeOwnApiConfig(['deepseek-v4.1-flash', 'deepseek-v4.1-pro']);
  const session = { id: 's4', kind: 'claude', companyRoute: 'api', fixedModel: 'deepseek-v4.1-flash', modelPinSource: 'created',
    currentModel: { id: 'deepseek-v4.1-flash' } };
  const fields = actual.actualModelFields(session, 'deepseek/deepseek-v4.1-pro');
  assert.equal(fields.fixedModel, 'deepseek-v4.1-pro');
  assert.equal(fields.currentModel.id, 'deepseek-v4.1-pro');
  assert.equal(actual.matchRouteModel(['openai/deepseek-v4.1-pro'], 'deepseek-v4.1-pro'), 'openai/deepseek-v4.1-pro');
  assert.equal(actual.matchRouteModel(['volc/ds-x', 'ascend/ds-x'], 'ds-x'), '');
});

// Antigravity 复审 B：API 网关 / 命名 API 源按这个源放行的全部模型核对，不只是勾选展示的几个。
test('B 命名 API 源：终端 /model 切到已放行但没勾选的模型时跟随，内部名照旧不认', () => {
  const sources = require('../core/api-sources');
  sources.writeRawOf(tmp, 'src_1234abcd', { label: 'x', baseURL: 'http://x.test/v1', encryptedKey: 'eA==', models: ['x1', 'x2', 'x3'], enabledModels: ['x2'] });
  const session = { id: 's5', kind: 'claude', companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'src_1234abcd',
    fixedModel: 'x2', modelPinSource: 'created', currentModel: { id: 'x2' } };
  const fields = actual.actualModelFields(session, 'x3');
  assert.equal(fields.fixedModel, 'x3');
  assert.equal(actual.actualModelFields(session, 'dsv41').fixedModel, undefined);
  // 自动投递的 /model 白名单仍按勾选展示的（默认参数不变）。
  assert.deepEqual(routes.routeModelIds('claude', session), ['x2']);
});
