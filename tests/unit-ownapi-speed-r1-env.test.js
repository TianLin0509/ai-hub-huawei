'use strict';
// 自有 API 提速 R1（2026-12-07）：启动参数与环境变量一侧的单测。
//   - 默认思考档 low（Codex 目录三档可调、DSH 公司 / 自有接口、新建会话默认值），非公司版默认值不变；
//   - DSH 自有接口带上同源其他模型；Codex 自有接口 config.toml 补齐提速项；
//   - Claude / DSH 直连自有接口清外网代理、后台小模型用选定模型、关非必要流量；反代子进程不带外网代理，CodeAgent 命令行拿回原值。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const proxy = require('../core/company-model-proxy');

test('Codex 目录：默认 low，low / medium / high 三档都能选', () => {
  const entry = proxy.codexCatalog(['m1'], 'd', [{ id: 'm1', input: 200000 }]).models[0];
  assert.equal(entry.default_reasoning_level, 'low');
  assert.deepEqual(entry.supported_reasoning_levels.map(l => l.effort), ['low', 'medium', 'high']);
});

test('DSH 公司模型路线：默认思考档 low，三档可选', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'company-model-proxy.js'), 'utf8');
  const route = src.slice(src.indexOf('function dshRoute('), src.indexOf('function dshOwnRoute('));
  assert.match(route, /reasoning: 'low'/);
  assert.match(route, /reasoningEfforts: \{ low: 'low', medium: 'medium', high: 'high' \}/);
});

test('DSH 自有接口：同源其他模型去重合并、未知模型保持 128K 安全窗口 / 32768 / 三档思考，默认 low', () => {
  const route = proxy.dshOwnRoute({ baseURL: 'http://10.0.0.1/v1/', apiKey: 'k', model: 'a', modelList: ['b', 'a', ' ', 'c'] });
  assert.equal(route.baseURL, 'http://10.0.0.1/v1');
  assert.equal(route.model, 'a');
  assert.equal(route.providerConfig.reasoning, 'low');
  assert.deepEqual(route.providerConfig.models.map(m => m.id), ['a', 'b', 'c']);
  for (const m of route.providerConfig.models) {
    assert.equal(m.contextWindow, 128000);
    assert.equal(m.maxTokens, 32768);
    assert.deepEqual(m.reasoningEfforts, { low: 'low', medium: 'medium', high: 'high' });
  }
  assert.deepEqual(proxy.dshOwnRoute({ baseURL: 'http://x/v1', model: 'only' }).providerConfig.models.map(m => m.id), ['only']);
});

test('DSH 自有接口：模型表来自配置；直连时接口主机进 NO_PROXY 且保留会话代理供子进程使用', () => {
  const acp = require('../core/acp-profiles');
  assert.deepEqual(acp.dshOwnModelList({ acp: { companyApi: { modelList: ['a', 'b', ''] } } }), ['a', 'b']);
  assert.deepEqual(acp.dshOwnModelList({ dshApiModels: ['x'] }), ['x']);
  assert.deepEqual(acp.dshOwnModelList({}), []);
  const env = { HTTP_PROXY: 'http://p:1', https_proxy: 'http://p:1', ALL_PROXY: 'socks://p', NO_PROXY: 'corp.local', OTHER: '1' };
  acp.clearOwnRouteProxy(env, 'http://llm.inner.example:8000/v1');
  assert.equal(env.HTTP_PROXY, 'http://p:1');
  assert.equal(env.https_proxy, 'http://p:1');
  assert.equal(env.ALL_PROXY, 'socks://p');
  assert.equal(env.OTHER, '1');
  for (const name of ['NO_PROXY', 'no_proxy']) {
    const parts = env[name].split(',');
    for (const host of ['127.0.0.1', 'localhost', 'llm.inner.example']) assert.ok(parts.includes(host), `${name} 有 ${host}`);
  }
  assert.ok(env.NO_PROXY.split(',').includes('corp.local'), '原有 NO_PROXY 保留');
});

test('Codex 自有接口 config.toml：默认 low，关联网搜索与更新检查，provider 不走 WebSocket、空闲 10 分钟才断', t => {
  const { writeCodexApiHome } = require('../core/codex-api-home');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-codex-api-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // 自有接口与官方接口各用一个目录（同一目录里 Hub 不接管的键会保留下来）。
  const ownHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-codex-api-own-'));
  t.after(() => fs.rmSync(ownHome, { recursive: true, force: true }));
  writeCodexApiHome(ownHome, { provider: 'own', baseUrl: 'http://10.0.0.1/v1', model: 'm', wireApi: 'responses', projectDir: ownHome });
  const text = fs.readFileSync(path.join(ownHome, 'config.toml'), 'utf8');
  assert.match(text, /^model_reasoning_effort = "low"$/m);
  assert.match(text, /^web_search = "disabled"$/m);
  assert.match(text, /^check_for_update_on_startup = false$/m);
  const provider = text.slice(text.indexOf('[model_providers.own]'));
  assert.match(provider, /^supports_websockets = false$/m);
  assert.match(provider, /^stream_idle_timeout_ms = 600000$/m);
  writeCodexApiHome(home, { provider: 'openai-api', baseUrl: 'https://api.openai.com/v1', model: 'm', projectDir: home, reasoningEffort: 'max' });
  const official = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
  assert.doesNotMatch(official, /web_search = "disabled"/, 'OpenAI 官方接口保留联网搜索');
  assert.match(official, /^model_reasoning_effort = "max"$/m, '调用方显式传的档位照写');
});

test('新建会话默认思考档：公司版 Claude / Codex 为 low，非公司版不变（Claude/Codex high、其余 max）', () => {
  const d = require('../core/session-creation-defaults');
  assert.equal(d.defaultEffortFor('claude'), 'high');
  assert.equal(d.defaultEffortFor('codex'), 'high');
  assert.equal(d.defaultEffortFor('gemini'), 'max');
  assert.equal(d.defaultEffortFor('claude', { companyApi: true }), 'low');
  assert.equal(d.defaultEffortFor('codex', { companyApi: true }), 'low');
  assert.equal(d.defaultEffortFor('codeagent', { companyApi: true }), 'high', 'CodeAgent 不在此列');
  assert.equal(d.COMPANY_API_DEFAULT_EFFORT, 'low');
});

test('Claude 公司版直连自有接口：后台小模型用选定模型（不覆盖用户预设）、关非必要流量、接口主机进 NO_PROXY 且保留会话外网代理', () => {
  const { _private } = require('../core/session-manager');
  const env = { HTTP_PROXY: 'http://p:1', HTTPS_PROXY: 'http://p:1', CLAUDE_CODE_SUBAGENT_MODEL: 'user-pick', PATH: 'x' };
  const backend = _private.applyClaudeSessionEnv(env, { COMPANY_CLI: true, CLAUDE_BACKEND: 'api', CLAUDE_API_BASE_URL: 'http://10.1.2.3:9000/anthropic', CLAUDE_API_KEY: 'sk-x', CLAUDE_API_MODEL: 'glm' }, { model: 'qwen' });
  assert.equal(backend, 'api');
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://10.1.2.3:9000/anthropic');
  assert.equal(env.ANTHROPIC_MODEL, 'qwen');
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'qwen');
  assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, 'qwen');
  assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, 'user-pick');
  for (const [k, v] of Object.entries({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1', DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' })) assert.equal(env[k], v, k);
  assert.equal(env.HTTP_PROXY, 'http://p:1');
  assert.equal(env.HTTPS_PROXY, 'http://p:1');
  assert.ok(env.NO_PROXY.split(',').includes('10.1.2.3'));
  assert.ok(env.no_proxy.split(',').includes('10.1.2.3'));
  assert.equal(env.PATH, 'x');
});

test('Claude 公司版没填自有接口（沿用 CLI 自己的登录）：环境不动', () => {
  const { _private } = require('../core/session-manager');
  const env = { HTTP_PROXY: 'http://p:1' };
  _private.applyClaudeSessionEnv(env, { COMPANY_CLI: true, CLAUDE_BACKEND: 'local' }, {});
  assert.deepEqual(env, { HTTP_PROXY: 'http://p:1' });
});

test('[P2-4] Claude 公司版自有接口：--settings 覆盖层也带上后台小模型 / 子任务模型（会话环境已有的值优先）', () => {
  const { connectionEnv } = require('../core/claude-connection-settings');
  const out = connectionEnv({ COMPANY_CLI: true, CLAUDE_BACKEND: 'api', CLAUDE_API_BASE_URL: 'http://10.0.0.1/anthropic', CLAUDE_API_KEY: 'k', CLAUDE_API_MODEL: 'glm' },
    { CLAUDE_CODE_SUBAGENT_MODEL: 'user-pick' }, 'qwen');
  assert.equal(out.ANTHROPIC_MODEL, 'qwen');
  assert.equal(out.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'qwen');
  assert.equal(out.ANTHROPIC_SMALL_FAST_MODEL, 'qwen');
  assert.equal(out.CLAUDE_CODE_SUBAGENT_MODEL, 'user-pick');
  const cliOnly = connectionEnv({ COMPANY_CLI: true, CLAUDE_BACKEND: 'local', CLAUDE_API_MODEL: 'glm' }, {}, '');
  assert.equal('ANTHROPIC_DEFAULT_HAIKU_MODEL' in cliOnly, false, '只填了模型、沿用 CLI 自己登录的不动小模型');
});

test('[P2-5] 含 % 的 CODEX_HOME：脚本路径、hooks.json 写法与部署一致都是 powershell', () => {
  const integration = require('../core/codex-hook-integration');
  const home = path.join(os.tmpdir(), 'pct%home');
  assert.match(integration.hubHookScriptPath(home), /session-hub-hook\.(ps1|py)$/);
  const merged = integration.mergeHubCodexHooks({}, integration.hubHookScriptPath(home)).hooksFile;
  assert.doesNotMatch(merged.hooks.Stop[0].hooks[0].command, /session-hub-hook\.cmd/);
});

test('反代子进程不带外网代理；首次签名起的 CodeAgent 命令行拿回原值', async () => {
  const { stripProxyEnv } = require('../main/company-proxy-service');
  const env = { HTTP_PROXY: 'http://p:1', https_proxy: 'http://p:2', NODE_USE_ENV_PROXY: '1', NO_PROXY: 'a', KEEP: 'k' };
  stripProxyEnv(env);
  assert.equal(env.HTTP_PROXY, undefined);
  assert.equal(env.https_proxy, undefined);
  assert.equal(env.NODE_USE_ENV_PROXY, undefined);
  assert.equal(env.NO_PROXY, 'a');
  assert.equal(env.KEEP, 'k');
  const { restoreInheritedProxyEnv } = await import('../core/company-proxy/inherited-proxy-env.mjs');
  const cli = restoreInheritedProxyEnv({ ...env });
  assert.equal(cli.HTTP_PROXY, 'http://p:1');
  assert.equal(cli.https_proxy, 'http://p:2');
  assert.equal(cli.NODE_USE_ENV_PROXY, '1');
  assert.equal(cli.AI_HUB_INHERITED_PROXY_ENV, undefined);
  const { cliEnvironment } = await import('../core/company-proxy/native-stamp.mjs');
  const stamped = cliEnvironment(env, { temp: 'T', configDir: '' }).env;
  assert.equal(stamped.HTTP_PROXY, 'http://p:1', '签名探测用的 CodeAgent 环境照旧带代理');
  const clean = stripProxyEnv({ PATH: 'x' });
  assert.equal(clean.AI_HUB_INHERITED_PROXY_ENV, undefined, '本来就没有代理时不留标记');
});
