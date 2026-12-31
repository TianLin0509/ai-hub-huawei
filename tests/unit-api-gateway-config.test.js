'use strict';

// 2026-11-19 API 网关（部门 API key 用户）：Key 加密保存、保存前先验证、线路切换与会话环境。
// 用假的 safeStorage 与假的网关 fetch，不碰真实网关和真实 key。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gateway = require('../core/api-gateway');
const MODELS = ['qwen-aw-35b', 'deepseek-v4.1-flash', 'qwen3.8-27b', 'glm-5.3-flash'];
const fakeSafe = { isEncryptionAvailable: () => true, encryptString: s => Buffer.from('enc:' + s), decryptString: b => String(b).replace(/^enc:/, '') };
function fakeFetch({ key = 'sk-good', down = false } = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push(url);
    if (down) throw new Error('ECONNREFUSED');
    if (init.headers.authorization !== 'Bearer ' + key) return new Response('{"error":{"message":"Invalid token","type":"new_api_error"}}', { status: 401 });
    if (url.endsWith('/models')) return new Response(JSON.stringify({ data: MODELS.map(id => ({ id })) }), { status: 200 });
    if (url.endsWith('/api/usage/token/')) return new Response(JSON.stringify({ code: true, data: { total_used: 25103, total_granted: 0, total_available: -25103, unlimited_quota: true, expires_at: 0 } }), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  return { impl, calls };
}
function tempDir(t) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-cfg-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; }

test('首次保存：先验证再加密落盘，默认模型选 deepseek-v4.1-flash，文件里没有明文 key', async t => {
  const dir = tempDir(t);
  assert.equal(gateway.read(dir).keySet, false);
  assert.equal(gateway.read(dir).baseURL, gateway.DEFAULT_BASE_URL, '地址默认预填');
  const f = fakeFetch();
  const r = await gateway.save(dir, { apiKey: ' sk-good ' }, { safeStorage: fakeSafe, fetchImpl: f.impl });
  assert.equal(r.ok, true);
  assert.deepEqual(r.models, MODELS);
  assert.equal(r.model, 'deepseek-v4.1-flash');
  assert.equal(r.keySet, true);
  const onDisk = fs.readFileSync(gateway.file(dir), 'utf8');
  assert.doesNotMatch(onDisk, /sk-good/);
  assert.equal(gateway.decryptKey(dir, fakeSafe), 'sk-good');
  assert.equal(r.choices.find(c => c.id === 'glm-5.3-flash').note, '', '能力不再写死：没体检、没目录时不编说明（体检后见 unit-ascend-healthcheck）');
});

test('key 错误或网关不通：不落盘，返回白话原因与下一步', async t => {
  const dir = tempDir(t);
  const bad = await gateway.save(dir, { apiKey: 'sk-bad' }, { safeStorage: fakeSafe, fetchImpl: fakeFetch().impl });
  assert.equal(bad.ok, false); assert.equal(bad.code, 'bad_key'); assert.match(bad.message, /重新粘贴/);
  const down = await gateway.save(dir, { apiKey: 'sk-good' }, { safeStorage: fakeSafe, fetchImpl: fakeFetch({ down: true }).impl });
  assert.equal(down.ok, false); assert.equal(down.code, 'unreachable'); assert.match(down.message, /内网/);
  assert.equal(fs.existsSync(gateway.file(dir)), false);
  await assert.rejects(gateway.save(dir, { apiKey: 'sk good\n' }, { safeStorage: fakeSafe, fetchImpl: fakeFetch().impl }), /不能包含空格或换行/);
  await assert.rejects(gateway.save(dir, { baseURL: 'ftp://x' , apiKey: 'sk-good' }, { safeStorage: fakeSafe, fetchImpl: fakeFetch().impl }), /网关地址/);
});

test('只改模型或地址时沿用已存的 key；用量接口读得出已用量与不限额', async t => {
  const dir = tempDir(t);
  await gateway.save(dir, { apiKey: 'sk-good' }, { safeStorage: fakeSafe, fetchImpl: fakeFetch().impl });
  const again = await gateway.save(dir, { model: 'glm-5.3-flash' }, { safeStorage: fakeSafe, fetchImpl: fakeFetch().impl });
  assert.equal(again.ok, true); assert.equal(again.model, 'glm-5.3-flash');
  assert.equal(gateway.resolveModel(dir, 'claude-haiku-4-5'), 'glm-5.3-flash', '表外名字落到默认模型');
  assert.equal(gateway.resolveModel(dir, 'qwen3.8-27b'), 'qwen3.8-27b');
  if (require('../core/coding-model-policy').enabled()) {
    assert.equal(gateway.resolveModel(dir, 'deepseek-v4.1-pro-1214'), gateway.chooseModel(dir, 'deepseek-v4.1-pro-1214').id, '默认不抛错');
    assert.equal(gateway.chooseModel(dir, 'deepseek-v4.1-pro-1214').retired, 'deepseek-v4.1-pro-1214');
    assert.throws(() => gateway.resolveModel(dir, 'deepseek-v4.1-pro-1214', { strict: true }), { code: 'MODEL_NOT_IN_CATALOG', notSent: true });
    assert.equal(gateway.resolveModel(dir, 'GLM-5.3-FLASH'), 'glm-5.3-flash');
  }
  const u = await gateway.usage({ baseURL: gateway.read(dir).baseURL, apiKey: 'sk-good', fetchImpl: fakeFetch().impl });
  assert.deepEqual({ ok: u.ok, used: u.used, unlimited: u.unlimited }, { ok: true, used: 25103, unlimited: true });
  gateway.clear(dir);
  assert.equal(gateway.read(dir).keySet, false);
});

test('自有地址的别名保持旧行为，不套用部门接口型号检查', t => {
  const dir = tempDir(t);
  gateway.writeRaw(dir, { baseURL: 'https://models.example.invalid/v1', encryptedKey: 'fake',
    models: ['alpha', 'beta'], model: 'beta' });
  assert.equal(gateway.resolveModel(dir, 'glm-5.9'), 'beta');
  assert.equal(gateway.resolveModel(dir, 'alpha'), 'alpha');
});

test('线路：选「API 网关」= 经反代 + 网关上游；切回公司模型或自有接口时去掉网关标记', async t => {
  const dir = tempDir(t);
  const prev = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; });
  const api = require('../core/company-api-config');
  assert.throws(() => api.withSettings({}, { kind: 'claude', backend: 'gateway' }), /粘贴 API key/, '没存 key 时不让切');
  await gateway.save(dir, { apiKey: 'sk-good' }, { safeStorage: fakeSafe, fetchImpl: fakeFetch().impl });
  let raw = api.withSettings({}, { kind: 'claude', backend: 'gateway', model: 'glm-5.3-flash' });
  raw = api.withSettings(raw, { kind: 'deepseek-acp', backend: 'gateway' });
  assert.deepEqual(raw.providers.claude, { backend: 'proxy', model: 'glm-5.3-flash', upstream: 'gateway' });
  assert.deepEqual(raw.acp.companyApi, { backend: 'proxy', model: 'deepseek-v4.1-flash', upstream: 'gateway' });
  assert.equal(api.anyProxy(raw), true, '网关会话也要本机反代在跑');
  assert.equal(api.anyGateway(raw), true);
  const view = api.settings(raw);
  assert.equal(view.claude.upstream, 'gateway'); assert.equal(api.gatewayView().keySet, true);
  if (api.isCompany()) {
    const config = api.applyCompanyConfig({}, raw);
    assert.equal(config.claudeBackend, 'proxy'); assert.equal(config.claudeUpstream, 'gateway'); assert.equal(config.dshUpstream, 'gateway');
    const proxy = require('../core/company-model-proxy');
    assert.equal(proxy.usesGateway('claude', config), true);
    assert.equal(proxy.usesGateway('codex', config), false);
    api.assertLaunchConfigured('claude', config); // 有 key：不报错
  }
  const back = api.withSettings(raw, { kind: 'claude', backend: 'proxy', model: 'GLM-5.2-WX' });
  assert.equal('upstream' in back.providers.claude, false, '切回公司模型后没有网关标记');
  const own = api.withSettings(raw, { kind: 'claude', baseURL: 'https://example.com', apiKey: 'k', model: 'm' });
  assert.equal('upstream' in own.providers.claude, false, '切到自有接口后没有网关标记');
});

test('会话环境：Claude 会话的 key 带 __gw、模型照网关表；Codex 用独立 home 与网关模型目录', async t => {
  const dir = tempDir(t);
  await gateway.save(dir, { apiKey: 'sk-good', model: 'qwen3.8-27b' }, { safeStorage: fakeSafe, fetchImpl: fakeFetch().impl });
  const proxy = require('../core/company-model-proxy');
  proxy.ensureEndpoint(dir);
  const env = { ANTHROPIC_API_KEY: 'x' };
  const chosen = proxy.applyClaudeEnv(env, { dataDir: dir, sessionId: 'sess-1', model: 'glm-5.3-flash', gateway: true });
  assert.equal(chosen, 'glm-5.3-flash');
  assert.match(env.ANTHROPIC_AUTH_TOKEN, /\.sess-1__gw$/);
  assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, 'glm-5.3-flash');
  assert.equal('ANTHROPIC_API_KEY' in env, false);
  assert.doesNotMatch(JSON.stringify(env), /sk-good/, '网关 key 不进会话环境，只在反代里');
  const company = {}, coding = require('../core/coding-model-policy').enabled();
  require('../core/company-proxy/model-catalog.cjs').writeCache(dir, { schema: 1, accounts: { personal: { models: proxy.MODEL_IDS.map(id => ({ id })) } } });
  if (coding) assert.throws(() => proxy.launchModel('glm-5.3-flash', { dataDir: dir, strict: true }),
    { code: 'MODEL_NOT_IN_CATALOG', notSent: true }, '当场点名的网关型号不在公司模型表时禁止误切默认型号');
  proxy.applyClaudeEnv(company, { dataDir: dir, sessionId: 'sess-2', model: coding ? proxy.MODEL_IDS[0] : 'glm-5.3-flash' });
  assert.equal(company.ANTHROPIC_MODEL, proxy.MODEL_IDS[0], '公司模型会话不受影响');
  assert.doesNotMatch(company.ANTHROPIC_AUTH_TOKEN, /__gw/);
  const codexEnv = {};
  proxy.applyCodexEnv(codexEnv, { dataDir: dir, sessionId: 'sess-3', model: 'deepseek-v4.1-flash', projectDir: dir, gateway: true });
  assert.equal(path.basename(codexEnv.CODEX_HOME), 'codex-api-gateway');
  const catalog = JSON.parse(fs.readFileSync(path.join(codexEnv.CODEX_HOME, 'company-model-catalog.json'), 'utf8'));
  assert.deepEqual(catalog.models.map(m => m.slug), MODELS);
  assert.match(fs.readFileSync(path.join(codexEnv.CODEX_HOME, 'config.toml'), 'utf8'), /model = "deepseek-v4.1-flash"/);
  const dsh = proxy.dshRoute({ dataDir: dir, sessionId: 'sess-4', model: '', gateway: true });
  assert.equal(dsh.model, 'qwen3.8-27b');
  assert.match(dsh.key, /__gw$/);
  assert.deepEqual(dsh.providerConfig.models.map(m => m.id), MODELS);
  assert.ok(dsh.providerConfig.models.every(m => m.input === undefined));
  // 11-28 夜测：网关 GLM 常在 16384 处被截断、中途断流后 Codex 不重试——网关路线放宽，公司上游不动
  assert.ok(dsh.providerConfig.models.every(m => m.maxTokens === 32768), '网关路线 DSH 单步输出上限 32768');
  assert.match(fs.readFileSync(path.join(codexEnv.CODEX_HOME, 'config.toml'), 'utf8'), /stream_max_retries = 2/);
  const companyCodex = {};
  proxy.applyCodexEnv(companyCodex, { dataDir: dir, sessionId: 'sess-5', model: '', projectDir: dir });
  // R61：公司上游也交给 Codex 重发 2 次（出字后反代没法重试）
  assert.match(fs.readFileSync(path.join(companyCodex.CODEX_HOME, 'config.toml'), 'utf8'), /stream_max_retries = 2/);
  // 11-28 白天复测：公司上游同样会截断（5 次），一并放到 32768（与反代全局上限、Claude Code 的 32000 一致）
  assert.ok(proxy.dshRoute({ dataDir: dir, sessionId: 'sess-6', model: '' }).providerConfig.models.every(m => m.maxTokens === 32768));
});

test('验证 key 时网关先回响应头、正文卡住：在超时内结束并提示连不上，不会一直「正在验证」', async () => {
  const fetchImpl = async (_url, { signal }) => new Response(new ReadableStream({ start(c) { signal.addEventListener('abort', () => c.error(new Error('aborted'))); } }), { status: 200 });
  const started = Date.now();
  const r = await gateway.probe({ baseURL: 'http://gw.test/v1', apiKey: 'k', fetchImpl, timeoutMs: 50 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'unreachable');
  assert.ok(Date.now() - started < 2000);
});

test('群聊成员：当前走公司线路时选网关模型，保存成网关线路（不是自有接口）；选公司模型仍走公司线路', () => {
  const cards = require('../renderer/launch-model-cards.js');
  const provider = { backend: 'proxy', upstream: 'company', companyModels: [{ id: 'GLM-5.2-WX' }], gatewayModels: [{ id: 'glm-5.3-flash' }, { id: 'qwen-aw-35b' }] };
  assert.deepEqual(cards.memberSaveRequests([{ kind: 'claude', model: 'glm-5.3-flash' }], { claude: provider }), [{ kind: 'claude', backend: 'gateway', model: 'glm-5.3-flash' }]);
  assert.deepEqual(cards.memberSaveRequests([{ kind: 'claude', model: 'GLM-5.2-WX' }], { claude: provider }), [{ kind: 'claude', backend: 'proxy', model: 'GLM-5.2-WX' }]);
  // 已选中的自有接口恰好也叫这个名字：保留自有接口，不悄悄换到网关。
  const own = { backend: 'own', apiProfiles: [{ id: 'x', model: 'glm-5.3-flash' }], selectedProfileId: 'x', gatewayModels: [{ id: 'glm-5.3-flash' }] };
  assert.deepEqual(cards.memberSaveRequests([{ kind: 'claude', model: 'glm-5.3-flash' }], { claude: own }), [{ kind: 'claude', profileAction: 'select', profileId: 'x' }]);
  const plainApi = { backend: 'api', model: 'glm-5.3-flash', gatewayModels: [{ id: 'glm-5.3-flash' }] };
  assert.ok(!cards.memberSaveRequests([{ kind: 'claude', model: 'glm-5.3-flash' }], { claude: plainApi }).some(r => r.backend === 'gateway'), '没有命名 profile 的自有接口也保留');
});

test('发现配置不读内容，授权只读指定来源，预览不泄露秘密，领取限原窗口一次', t => {
  const { createDetector } = require('../core/api-gateway-detect');
  const home = tempDir(t);
  const base = 'https://gw.example.invalid/team/v1', value = 'generated-test-secret';
  const env = { OPENAI_BASE_URL: base, OPENAI_API_KEY: value, DEEPSEEK_API_KEY: 'unrelated' };
  const reads = [];
  let when = 0;
  const detector = createDetector({ home, appData: home, now: () => when, env: new Proxy(env, {
    get(o, name) { reads.push(name); return o[name]; },
  }) });
  fs.mkdirSync(path.join(home, '.claude'));
  fs.mkdirSync(path.join(home, '.codex'));
  const file = path.join(home, '.claude', 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: value } }));
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model_provider = "gw"\n[model_providers.gw]\nbase_url = "' + base + '"\nenv_key = "OPENAI_API_KEY"\n');
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"OPENAI_API_KEY":"never-read"}');
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (p, opts) => { reads.push(p); return read(p, opts); });
  const a = { sender: { id: 1 } }, b = { sender: { id: 2 } };
  const found = detector.detect(a);
  assert.deepEqual(found.map(o => o.source), ['OPENAI 环境变量', 'Claude Code 设置', 'Codex 设置和对应的模型环境变量']);
  assert.deepEqual(reads, []);
  assert.ok(found.every(x => !x.masked && !x.baseURL));
  assert.equal(detector.take(a, found[1].id), null);
  assert.equal(detector.preview(b, found[1].id).ok, false);
  const result = detector.preview(a, found[1].id);
  assert.deepEqual(reads, [file]);
  assert.equal(JSON.stringify(result).includes(value), false);
  const [choice] = result.choices;
  assert.equal(choice.protocol, 'anthropic');
  assert.equal(choice.baseURL, base);
  assert.equal(detector.take(b, choice.id), null);
  assert.equal(detector.take(a, choice.id).key, value);
  assert.equal(detector.take(a, choice.id), null);
  const codex = detector.preview(a, found[2].id).choices[0];
  assert.equal(codex.baseURL, base);
  detector.discard(a, [codex.id]);
  assert.equal(detector.take(a, codex.id), null);
  const envChoice = detector.preview(a, found[0].id).choices[0];
  assert.equal(envChoice.baseURL, base);
  when += 300001;
  assert.equal(detector.take(a, envChoice.id), null);
  assert.ok(!reads.some(n => String(n).endsWith('auth.json') || n === 'DEEPSEEK_API_KEY'));
});
test('按同一对象配对，多个地址不猜测，Codex 不读登录凭据或非模型环境变量', () => {
  const { jsonPairs, tomlPair } = require('../core/api-gateway-detect');
  const baseURL = 'https://models.example.invalid/v1';
  assert.deepEqual(jsonPairs(JSON.stringify({ providers: [
    { apiBase: baseURL, model: 'chat', apiKey: 'first-only' },
    { base_url: baseURL + '/other', api_key: 'second-only' },
    { apiBase: baseURL, apiKey: 'one', apiToken: 'two' },
    { apiBase: baseURL, base_url: baseURL + '/other', apiKey: 'ambiguous' },
    { apiBase: baseURL + '?query=1', apiKey: 'query' },
    { apiBase: '/', apiKey: 'no-fallback' }, { apiBase: '///', apiKey: 'blocked' },
    { apiBase: 'https:wrong.invalid', apiKey: 'no-fallback' },
    { apiBase: baseURL }, { apiKey: 'unpaired' },
  ] })).map(p => [p.baseURL, p.key]), [[baseURL, 'first-only'], [baseURL + '/other', 'second-only']]);
  assert.deepEqual(jsonPairs('models:\n - apiBase: ' + baseURL), []);
  const toml = "model_provider = 'gw'\n[model_providers.gw]\nbase_url = '" + baseURL + "'\n";
  const env = { OPENAI_API_KEY: 'selected', OTHER: 'other' };
  assert.equal(tomlPair(toml, env), null);
  assert.equal(tomlPair(toml + 'env_key = "OTHER"', env), null);
  assert.equal(tomlPair(toml + "env_key = 'OPENAI_API_KEY'", env).key, 'selected');
  assert.equal(tomlPair(toml.replace("'gw'", "'another'") + "env_key = 'OPENAI_API_KEY'", env), null);
});
