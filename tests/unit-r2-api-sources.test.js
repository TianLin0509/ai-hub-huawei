'use strict';
// R2（2026-12-07）多个命名 API 源同时启用 + 非对话模型过滤与勾选：
// 1. 非对话模型（含带斜杠命名空间前缀的）零漏网、常见对话模型零误杀，并给出分类原因；
// 2. 老用户零迁移：gateway.json 原样作为默认源，config.json 里各工具的自有接口（api 连接、own_api 暂存、api_profiles、DSH）去重合成命名源；
// 3. 多源存储、勾选子集、首次拉取的默认勾选规则；保存 Key 只拉模型表、不跑流式体检；测速默认只测已勾选；
// 4. 启动中心：只为已启用源的勾选模型出卡；点卡建会话直接带源标识、不改写全局设置；会话内切模只列本源；
// 5. 会话 Key 与 Codex 目录按源区分；点名源的会话改走本机反代的该源。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const catalog = require('../core/api-gateway-catalog');
const gateway = require('../core/api-gateway');
const sources = require('../core/api-sources');
const cards = require('../renderer/launch-model-cards');
const proxy = require('../core/company-model-proxy');
const route = require('../core/api-source-route');
const picker = require('../renderer/api-source-models');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'r2-sources-'));
const safe = { isEncryptionAvailable: () => true, encryptString: s => Buffer.from('enc:' + s), decryptString: b => String(b).replace(/^enc:/, '') };
// 模拟一个 OpenAI 兼容接口：/models 回给定列表，/api/pricing 404，其余记下来。
function fakeFetch(models, { anthropic = false } = {}) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    const u = String(url);
    const reply = (status, body) => ({ ok: status < 400, status, text: async () => body, body: null });
    if (u.endsWith('/models')) return reply(200, JSON.stringify({ data: models.map(id => ({ id })) }));
    if (u.endsWith('/messages')) return anthropic ? reply(400, JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'bad' } })) : reply(404, 'not found');
    return reply(404, 'not found');
  };
  return { impl, calls };
}

const NON_CHAT = ['BAAI/bge-m3', 'BAAI/bge-reranker-v2-m3', 'openai/whisper-large-v3', 'black-forest-labs/FLUX.1-dev', 'text-embedding-3-small', 'jina-embeddings-v3',
  'voyage-3', 'm3e-base', 'intfloat/multilingual-e5-large', 'netease-youdao/bce-embedding-base_v1', 'Alibaba-NLP/gte-Qwen2-7B-instruct', 'tts-1-hd',
  'FunAudioLLM/CosyVoice2-0.5B', 'FunAudioLLM/SenseVoiceSmall', 'paraformer-realtime-v2', 'hexgrad/Kokoro-82M', 'fishaudio/fish-speech-1.5', 'RVC-Boss/GPT-SoVITS',
  'dall-e-3', 'sora-2', 'stabilityai/stable-diffusion-3.5-large', 'Kwai-Kolors/Kolors', 'THUDM/CogVideoX-5b', 'cogview-4', 'Wan-AI/Wan2.1-T2V-14B',
  'Wan-AI/Wan2.2-I2V-A14B', 'doubao-seedream-4-0', 'kling-v2', 'gpt-image-1', 'openai/clip-vit-large-patch14', 'google/siglip-so400m', 'stepfun-ai/GOT-OCR2_0',
  'PaddlePaddle/PaddleOCR', 'omni-moderation-latest', 'meta-llama/Llama-Guard-3-8B', 'Qwen/Qwen3Guard-Gen-8B', 'google/shieldgemma-2b',
  'Skywork/Skywork-Reward-Llama-3.1-8B', 'sdxl-turbo', 'tencent/HunyuanVideo', 'hunyuan-dit-v1.2', 'midjourney-v7', 'qwen3-asr-flash', 'chattts',
  'seedance-1-0-pro', 'provider:text-embedding-v4'];
const CHAT = ['deepseek-v4.1-flash', 'glm-5.3-flash', 'Qwen/Qwen3-235B-A22B', 'claude-sonnet-4-5', 'gpt-5', 'o3-mini', 'Qwen2.5-VL-72B-Instruct',
  'deepseek-ai/DeepSeek-R1', 'moonshotai/Kimi-K2-Instruct', 'gemini-2.5-pro', 'Qwen/Qwen2.5-Coder-32B-Instruct', 'THUDM/GLM-4.1V-9B-Thinking',
  'internlm/internlm3-8b-instruct', 'MiniMax-M2', 'gpt-4o-mini', 'qwen-max', 'ERNIE-4.5-300B-A47B', 'Pro/deepseek-ai/DeepSeek-V3', 'doubao-seed-1-6',
  'step-3', 'hunyuan-t1', 'llama-3.3-70b', 'mistral-large-latest', 'GLM-5.2-WX', 'gemma-3-27b-it', 'Qwen/QwQ-32B', 'claude-3-5-haiku', 'o1', 'grok-4',
  'codestral-latest', 'qwen3-coder-plus', 'kimi-k2-0905-preview', 'deepseek-chat', 'deepseek-reasoner', 'glm-4.5-air', 'yi-lightning', 'gpt-oss-120b',
  'openai/gpt-oss-20b', 'Qwen/Qwen3-Next-80B-A3B-Instruct', 'zai-org/GLM-4.6', 'claude-opus-4-1-20250805', 'gpt-5-codex', 'deepseek-v3.2-exp', 'glm-4.5v'];

test('非对话模型：46 个（含斜杠、冒号命名空间前缀）0 漏网；44 个常见对话模型 0 误杀', () => {
  assert.ok(NON_CHAT.length >= 26 && CHAT.length >= 26);
  assert.deepEqual(NON_CHAT.filter(id => catalog.isChatModel({ id })), [], '漏网的非对话模型');
  assert.deepEqual(CHAT.filter(id => !catalog.isChatModel({ id })), [], '误杀的对话模型');
});

test('分类：对话 / 非对话分开，非对话带白话原因；不截断原始列表', () => {
  const many = Array.from({ length: 80 }, (_, i) => `chat-model-${i}`);
  const r = catalog.partitionChatModels([...many, 'BAAI/bge-m3', 'tts-1', 'sora-2', 'omni-moderation-latest', 'gpt-5', 'gpt-5']);
  assert.equal(r.chatModels.length, 81, '80 个以上也一个不少，重复的去掉');
  assert.deepEqual(r.nonChatModels.map(x => [x.id, x.kind, x.reason]), [
    ['BAAI/bge-m3', 'embedding', '向量/重排'], ['tts-1', 'audio', '语音'], ['sora-2', 'image', '生图/视频'], ['omni-moderation-latest', 'moderation', '审核/其他']]);
  // 目录里标了接口类型时按目录判断（名字看不出来的也能认出）
  const cat = { models: [{ id: 'mystery-1', chat: false, endpoints: ['embeddings'], tags: [] }, { id: 'ok-1', chat: true, endpoints: [], tags: [] }] };
  const r2 = catalog.partitionChatModels(['mystery-1', 'ok-1'], cat);
  assert.deepEqual(r2.chatModels, ['ok-1']);
  assert.equal(r2.nonChatModels[0].reason, '向量/重排');
});

test('probe：拉 /models 后区分对话与非对话模型，原始全表另给', async () => {
  const { impl } = fakeFetch(['deepseek-v4.1-flash', 'BAAI/bge-m3', 'glm-5.3-flash', 'tts-1']);
  const r = await gateway.probe({ baseURL: 'http://gw.test/v1', apiKey: 'k', fetchImpl: impl });
  assert.deepEqual(r.models, ['deepseek-v4.1-flash', 'glm-5.3-flash']);
  assert.deepEqual(r.nonChatModels.map(x => x.id), ['BAAI/bge-m3', 'tts-1']);
  assert.equal(r.keyModels.length, 4);
});

test('老用户零迁移：gateway.json 作默认源（模型一张不少），config 里的自有接口按「地址 + Key」去重合成，原文件不动', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'api-gateway'), { recursive: true });
  const legacy = { baseURL: 'http://gw.test/v1', encryptedKey: safe.encryptString('sk-gw').toString('base64'), models: ['m1', 'm2', 'm3'], model: 'm2', customModels: ['m9'] };
  fs.writeFileSync(path.join(dir, 'api-gateway', 'gateway.json'), JSON.stringify(legacy));
  const before = fs.readFileSync(path.join(dir, 'api-gateway', 'gateway.json'), 'utf8');
  // 老用户没存过勾选：全部展示
  assert.deepEqual(gateway.read(dir).enabledModels, ['m1', 'm2', 'm3', 'm9']);
  const config = {
    providers: {
      claude: { backend: 'api', base_url: 'https://claude-own.test', api_key: 'sk-claude', model: 'c1', model_list: ['c1', 'c2'] },
      codex: { backend: 'proxy', upstream: 'gateway', model: 'm1', own_api: { base_url: 'https://own.test/v1', encrypted_api_key: safe.encryptString('sk-own').toString('base64'), model: 'o1' },
        api_profiles: [{ id: 'p1', label: '供应商 A', baseURL: 'https://own.test/v1', apiKey: 'sk-own', model: 'o2', modelList: ['o2', 'o3'] },
          { id: 'p2', label: '同一网关', baseURL: 'http://gw.test/v1', apiKey: 'sk-gw', model: 'm1' }] },
    },
    acp: { companyApi: { baseURL: 'https://dsh-own.test/v1', encryptedApiKey: safe.encryptString('sk-dsh').toString('base64'), model: 'd1' } },
  };
  const r = sources.migrate(dir, { config, safeStorage: safe });
  assert.equal(r.migrated, true);
  const list = sources.list(dir);
  assert.deepEqual(list.map(s => s.label), ['API 网关', 'Claude Code 自有接口', 'Codex 自有接口', 'DSH 自有接口']);
  assert.deepEqual(list[0].enabledModels, ['m1', 'm2', 'm3', 'm9'], '默认源的模型一张不少');
  const claude = list[1];
  assert.equal(claude.baseURL, 'https://claude-own.test/v1', 'Claude Code 的 Anthropic 地址补成 /v1');
  assert.equal(claude.supportsAnthropic, true);
  assert.deepEqual(claude.enabledModels, ['c1', 'c2']);
  const own = list[2];
  assert.deepEqual(own.enabledModels, ['o1', 'o2', 'o3'], 'own_api 与 api_profiles 同一个接口合并成一个源');
  assert.equal(list.every(s => s.enabled && s.keySet), true);
  assert.ok(list.slice(1).every(s => /^src_[0-9a-f]{8}$/.test(s.id)), '源 id 可拼进反代会话标识');
  assert.equal(gateway.decryptKey(gateway.scope(dir, own.id), safe), 'sk-own', '明文 Key 加密后落盘，能解回');
  assert.equal(fs.readFileSync(path.join(dir, 'api-gateway', 'gateway.json'), 'utf8'), before, 'gateway.json 原样');
  const disk = fs.readFileSync(sources.file(dir), 'utf8');
  assert.doesNotMatch(disk, /sk-claude|sk-own|sk-dsh/, 'sources.json 里没有明文 Key');
  assert.equal(sources.migrate(dir, { config, safeStorage: safe }).migrated, false, '已有 sources.json 不再合成');
  // 没有任何旧配置：不写文件，界面只显示一个空的默认源
  const empty = tmp();
  assert.equal(sources.migrate(empty, { config: {}, safeStorage: safe }).migrated, false);
  assert.equal(fs.existsSync(sources.file(empty)), false);
  assert.deepEqual(sources.list(empty).map(s => [s.id, s.keySet]), [['default', false]]);
});

test('添加源：第一个进默认源（gateway.json 兼容）；之后的进 sources.json；保存只拉 /models，不跑流式体检', async () => {
  const dir = tmp();
  const f1 = fakeFetch(['deepseek-v4.1-flash', 'glm-5.3-flash', 'BAAI/bge-m3']);
  const a = await sources.add(dir, { label: '部门网关', baseURL: 'http://gw.test/v1', apiKey: 'sk-a' }, { safeStorage: safe, fetchImpl: f1.impl });
  assert.equal(a.ok, true); assert.equal(a.id, 'default');
  assert.equal(JSON.parse(fs.readFileSync(gateway.file(dir), 'utf8')).label, '部门网关');
  assert.equal(f1.calls.some(c => /chat\/completions/.test(c.url)), false, '保存不跑流式体检');
  const many = Array.from({ length: 20 }, (_, i) => `vendor/model-${i}`);
  const f2 = fakeFetch([...many, 'deepseek-v4.1-flash', 'qwen3-coder-plus', 'BAAI/bge-m3', 'tts-1'], { anthropic: true });
  const b = await sources.add(dir, { label: '自建 vLLM', baseURL: 'http://vllm.test/v1', apiKey: 'sk-b' }, { safeStorage: safe, fetchImpl: f2.impl });
  assert.equal(b.ok, true); assert.match(b.id, /^src_[0-9a-f]{8}$/);
  assert.equal(f2.calls.some(c => /chat\/completions/.test(c.url)), false);
  const src = sources.get(dir, b.id);
  assert.equal(src.models.length, 22);
  assert.deepEqual(src.nonChatModels.map(x => x.id), ['BAAI/bge-m3', 'tts-1']);
  assert.equal(src.enabledModels.length, 6, '超过 8 个对话模型时默认只勾 6 个');
  assert.ok(src.enabledModels.includes('deepseek-v4.1-flash') && src.enabledModels.includes('qwen3-coder-plus'), '先勾推荐与常见主力');
  assert.equal(src.supportsAnthropic, true, '新源探测到原生 /v1/messages');
  assert.deepEqual(sources.get(dir, 'default').enabledModels, ['deepseek-v4.1-flash', 'glm-5.3-flash'], '≤8 个全勾');
  // 两个源同时启用
  assert.deepEqual(sources.enabledSources(dir).map(s => s.id), ['default', b.id]);
  // 默认源 gateway.json 的写入同步到 sources.json 的镜像
  gateway.setModel(dir, 'glm-5.3-flash');
  assert.equal(sources.readFile(dir).sources.find(s => s.id === 'default').model, 'glm-5.3-flash');
  // 勾选、快模型、停用
  const scope = gateway.scope(dir, b.id);
  gateway.setEnabledModels(scope, ['vendor/model-3', 'BAAI/bge-m3', 'not-there']);
  assert.deepEqual(gateway.read(scope).enabledModels, ['vendor/model-3', 'BAAI/bge-m3'], '不认识的名字丢掉；非对话模型可手动勾回');
  assert.ok(gateway.allModels(scope).includes('BAAI/bge-m3'), '手动勾回的非对话模型反代也认');
  gateway.setFastModel(scope, 'vendor/model-3');
  assert.equal(gateway.read(scope).fastModel, 'vendor/model-3');
  assert.throws(() => gateway.setFastModel(scope, 'nope'));
  sources.update(dir, b.id, { enabled: false });
  assert.deepEqual(sources.enabledSources(dir).map(s => s.id), ['default'], '停用后不展示');
  assert.deepEqual(gateway.read(scope).enabledModels, ['vendor/model-3', 'BAAI/bge-m3'], '停用不删勾选');
  assert.equal(gateway.read(scope).keySet, true, '停用不删密文');
  sources.update(dir, b.id, { enabled: true });
  // 删除
  sources.remove(dir, b.id);
  assert.equal(sources.get(dir, b.id), null);
  // 验证不通过不留半个源
  const bad = await sources.add(dir, { label: 'x', baseURL: 'http://bad.test/v1', apiKey: 'k' }, { safeStorage: safe, fetchImpl: async () => ({ ok: false, status: 401, text: async () => '{"error":{"message":"Invalid token"}}' }) });
  assert.equal(bad.ok, false);
  assert.deepEqual(sources.ids(dir), ['default']);
});

test('测速默认只测已勾选的模型（勾选 + 手填），all=true 才测全部', async () => {
  const dir = tmp();
  const f = fakeFetch(Array.from({ length: 12 }, (_, i) => `m${i}`));
  await sources.add(dir, { baseURL: 'http://gw.test/v1', apiKey: 'sk' }, { safeStorage: safe, fetchImpl: f.impl });
  gateway.setEnabledModels(dir, ['m2', 'm5']);
  const health = require('../core/api-gateway-healthcheck');
  const original = health.run;
  const tested = [];
  health.run = async ({ models }) => { tested.push([...models]); return models.map(id => ({ id, ok: true, firstMs: 500 })); };
  try {
    const r = await gateway.healthcheck(dir, { safeStorage: safe, fetchImpl: f.impl });
    assert.equal(r.ok, true);
    assert.deepEqual(tested[0], ['m2', 'm5']);
    await gateway.healthcheck(dir, { safeStorage: safe, fetchImpl: f.impl, all: true });
    assert.equal(tested[1].length, 12);
  } finally { health.run = original; }
  const choices = gateway.modelChoices(dir, { all: true });
  assert.equal(choices.find(c => c.id === 'm2').ok, true, '结果累积保留');
});

test('保存 Key、打开设置页都不再自动全量体检（主进程与设置页源码）', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'config-handlers.js'), 'utf8');
  const saveBlock = main.slice(main.indexOf('const saveGateway = async'), main.indexOf("ipcMain.handle('api-gateway:save'"));
  assert.doesNotMatch(saveBlock, /startHealthcheck\(/, '保存 Key 不启动体检');
  const ui = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-api-settings.js'), 'utf8');
  const openBlock = ui.slice(ui.indexOf("void ipcRenderer.invoke('api-gateway:catalog')"), ui.indexOf("const clearButton = target.querySelector('[data-api-action=\"gw-clear\"]')"));
  assert.doesNotMatch(openBlock, /runHealth\(/, '打开设置页不自动体检');
});

test('启动中心：只为已启用源的勾选模型出卡，卡上写源名；点卡建会话直接带源标识，不改写全局设置', () => {
  const provider = { backend: 'local', companyModels: [], own: { backend: 'local' }, gatewayModels: [{ id: 'gw-1' }],
    apiSources: [{ id: 'src_1234abcd', label: '自建 vLLM', models: [{ id: 'q1' }, { id: 'q2', ok: false }] }, { id: 'BAD ID', label: 'x', models: [{ id: 'z' }] }, { id: 'src_empty000', label: '空', models: [] }] };
  const list = cards.cardsFor('claude', provider, null, { source: 'gateway', gatewayId: 'src_1234abcd', model: 'q2' }, { codeagentInstalled: true });
  const gw = list.filter(c => c.source === 'gateway');
  assert.deepEqual(gw.map(c => c.id), ['gw:gw-1', 'gw@src_1234abcd:q1', 'gw@src_1234abcd:q2']);
  assert.deepEqual(gw.map(c => c.sourceText), ['API 网关', '自建 vLLM', '自建 vLLM']);
  assert.deepEqual(gw.filter(c => c.checked).map(c => c.id), ['gw@src_1234abcd:q2']);
  assert.deepEqual(cards.parseGatewayCardId('gw@src_1234abcd:vendor/m:x'), { gatewayId: 'src_1234abcd', model: 'vendor/m:x' });
  assert.deepEqual(cards.parseGatewayCardId('gw:glm'), { gatewayId: 'default', model: 'glm' });
  const pick = { source: 'gateway', gatewayId: 'src_1234abcd', model: 'q1' };
  assert.equal(cards.saveRequest('claude', provider, pick), null, '非默认源不改写全局设置');
  assert.deepEqual(cards.sourceLaunchOpts(pick), { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'src_1234abcd', model: 'q1' });
  // 会话内切模：只列这个会话所属源的模型
  const options = cards.modelOptions('claude', provider, null, { codeagentInstalled: true });
  const forSession = cards.optionsForSession(options, { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'src_1234abcd' });
  assert.deepEqual(forSession.map(o => o.id), ['q1', 'q2']);
  const legacySession = cards.optionsForSession(options, { companyRoute: 'proxy', companyUpstream: 'gateway' });
  assert.deepEqual(legacySession.map(o => o.id), ['gw-1'], '没有源 id 的老会话 = 默认源');
  // 群聊成员点名了非默认源：不参与全局来源的保存
  assert.deepEqual(cards.memberSaveRequests([{ kind: 'claude', model: 'q1', companyGatewayId: 'src_1234abcd' }], { claude: provider }), []);
});

test('会话 Key 与 Codex 目录按源区分；老网关会话不变', () => {
  const endpoint = { key: 'K'.repeat(32), port: 1 };
  assert.equal(proxy.sessionKey(endpoint, 'sess-1', '', { gateway: true }), `${endpoint.key}.sess-1__gw`);
  assert.equal(proxy.sessionKey(endpoint, 'sess-1', '', { gateway: true, gatewayId: 'default' }), `${endpoint.key}.sess-1__gw`);
  assert.equal(proxy.sessionKey(endpoint, 'sess-1', '', { gateway: true, gatewayId: 'src_1234abcd' }), `${endpoint.key}.sess-1__gw_src_1234abcd`);
  assert.equal(proxy.sessionKey(endpoint, 'sess-1', '', { gateway: true, gatewayId: '../evil' }), `${endpoint.key}.sess-1__gw`, '坏的源 id 落到默认源');
  assert.equal(path.basename(proxy.codexHome('D:/d', { gateway: true })), 'codex-api-gateway');
  assert.equal(path.basename(proxy.codexHome('D:/d', { gateway: true, gatewayId: 'src_1234abcd' })), 'codex-api-gateway-src_1234abcd');
});

test('点名 API 源的会话：只在公司版、带合法源 id 时生效；Claude / Codex / DSH 各自只改这一个会话的线路', () => {
  assert.equal(route.sessionSource('claude', { companyGatewayId: 'src_1234abcd' }, false), null, '公开版不生效');
  assert.equal(route.sessionSource('claude', {}, true), null, '老会话照旧');
  assert.equal(route.sessionSource('claude', { companyGatewayId: 'src_1234abcd', companyRoute: 'api' }, true), null);
  assert.deepEqual(route.sessionSource('codex-resume', { companyGatewayId: 'src_1234abcd' }, true), { gatewayId: 'src_1234abcd' });
  assert.equal(route.sessionSource('gemini', { companyGatewayId: 'src_1234abcd' }, true), null);
  assert.deepEqual(route.launchValues({ CLAUDE_BACKEND: 'api', X: 1 }, 'claude'), { CLAUDE_BACKEND: 'proxy', CLAUDE_UPSTREAM: 'gateway', X: 1 });
  assert.deepEqual(route.launchValues({ CODEX_BACKEND: 'local' }, 'codex'), { CODEX_BACKEND: 'proxy', CODEX_UPSTREAM: 'gateway' });
  assert.deepEqual(route.dshConfig({ dshBackend: 'api' }), { dshBackend: 'proxy', dshUpstream: 'gateway' });
});

test('会话记录落盘：网关线路下保存合法的源 id，恢复时原样读回；坏的 id 不落盘', () => {
  const saved = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = tmp();
  try {
    const store = require('../core/session-store');
    store.saveSessionFile('r2-src-ok', { id: 'r2-src-ok', hubId: 'r2-src-ok', kind: 'claude', companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'src_1234abcd' });
    const ok = store.loadSessionFile('r2-src-ok');
    assert.equal(ok.companyGatewayId, 'src_1234abcd'); assert.equal(ok.companyUpstream, 'gateway');
    store.saveSessionFile('r2-src-bad', { id: 'r2-src-bad', hubId: 'r2-src-bad', kind: 'claude', companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: '../x' });
    assert.equal(store.loadSessionFile('r2-src-bad').companyGatewayId, undefined);
  } finally { if (saved === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = saved; }
});

test('设置页模型勾选面板：搜索、分页、隐藏的非对话模型、快捷勾选', () => {
  const source = { id: 'src_1', models: Array.from({ length: 30 }, (_, i) => `m${i}`), customModels: ['mine'], enabledModels: ['m1', 'm2', 'mine'],
    nonChatModels: [{ id: 'BAAI/bge-m3', reason: '向量/重排' }], fastModel: '' };
  const choices = [{ id: 'm1', ok: true, firstMs: 1200 }, { id: 'm2', ok: false }];
  const html = picker.pickerHtml(source, choices, {});
  assert.match(html, /共拉到 31 个对话模型，已勾选 3 个/);
  assert.match(html, /已自动隐藏非对话模型（1 个）/);
  assert.match(html, /第 1 \/ 2 页/, '超过一页按页显示，不出长滚动条');
  assert.match(html, /首字 1\.2 秒/); assert.match(html, /测速失败/);
  assert.doesNotMatch(html, /bge-m3/, '非对话模型默认不显示');
  assert.match(picker.pickerHtml(source, choices, { showHidden: true, query: 'bge' }), /BAAI\/bge-m3/);
  assert.doesNotMatch(picker.pickerHtml(source, choices, { query: 'm2' }), /data-src-model="m1"/);
  assert.deepEqual(picker.nextEnabled('drop-failed', source, choices), ['m1', 'mine']);
  assert.deepEqual(picker.nextEnabled('check-none', source, choices), []);
  assert.equal(picker.nextEnabled('check-all', source, choices).length, 31);
  assert.deepEqual(picker.nextEnabled('toggle', source, choices, { id: 'm5', checked: true }), ['m1', 'm2', 'mine', 'm5']);
  const bar = picker.barHtml([{ id: 'default', label: 'API 网关', keySet: true, enabled: true, models: ['a', 'b'], customModels: [], enabledModels: ['a'] }], 'default');
  assert.match(bar, /已勾 1 \/ 2/); assert.match(bar, /\+ 添加 API 源/);
});

// ---------- 返工回归（2026-12-07 异构主审 #12） ----------
function withDataDir(t, dir) {
  const prev = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; });
}

test('P0-1 启动前检查：点名 API 源的会话只看该源有没有 Key，不被全局 DSH/本机配置/默认源缺 Key 误拦', async t => {
  const api = require('../core/company-api-config');
  if (!api.isCompany()) { t.skip('公开版没有这条检查'); return; }
  const dir = tmp(); withDataDir(t, dir);
  // 默认源没配 Key，只有一个非默认源
  fs.mkdirSync(path.join(dir, 'api-gateway'), { recursive: true });
  const f = fakeFetch(['q1', 'q2']);
  await sources.add(dir, { label: '占位默认', baseURL: 'http://gw.test/v1', apiKey: 'sk-a' }, { safeStorage: safe, fetchImpl: f.impl });
  const b = await sources.add(dir, { label: '自建', baseURL: 'http://vllm.test/v1', apiKey: 'sk-b' }, { safeStorage: safe, fetchImpl: f.impl });
  gateway.clear(dir); // 默认源 Key 清掉
  const opts = { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: b.id };
  // 全局 DSH 还没选来源、Claude 本机配置 Key 解不开：都不该拦点名源的会话
  assert.doesNotThrow(() => api.assertLaunchConfigured('deepseek-acp', { dshBackend: 'local' }, opts));
  assert.doesNotThrow(() => api.assertLaunchConfigured('claude', { claudeBackend: 'api', claudeApiKeyNeedsInput: true }, opts));
  assert.doesNotThrow(() => api.assertLaunchConfigured('codex-resume', { codexBackend: 'local' }, opts));
  // 没点名的会话照旧按全局配置拦
  assert.throws(() => api.assertLaunchConfigured('deepseek-acp', { dshBackend: 'local' }, {}), /DSH 还没选模型来源/);
  // 点名的源 Key 没了、或源已删：说清是这个源的问题
  assert.throws(() => api.assertLaunchConfigured('claude', {}, { ...opts, companyGatewayId: 'default' }), err => err.code === 'API_SOURCE_KEY_MISSING');
  sources.remove(dir, b.id);
  assert.throws(() => api.assertLaunchConfigured('claude', {}, opts), err => err.code === 'API_SOURCE_KEY_MISSING');
});

test('P0-2 启动前拉起反代：点名 API 源的会话走「只要本机反代在跑」，不等公司上游；有启用源时共享主机客户端也在本机起反代', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const fn = main.slice(main.indexOf('async function ensureSessionLaunchAuth'), main.indexOf('const [auth, namespace]'));
  assert.match(fn, /const apiSource = !featureGateway && require\('\.\/core\/api-source-route'\)\.sessionSource\(kind, opts \|\| \{\}/);
  assert.match(fn, /else if \(featureGateway \|\| apiSource \|\| require\('\.\/core\/company-model-proxy'\)\.usesGateway/);
  assert.ok(fn.indexOf('apiSource ||') < fn.indexOf('usesProxy(kind'), '点名源的分支排在公司上游就绪检查之前');
  const route = main.slice(main.indexOf('const usesGatewayRoute = () =>'), main.indexOf('const companyProxyService = new'));
  assert.match(route, /list\(getHubDataDir\(\)\)\.some\(s => s\.keySet\)/);
});

test('P0-3 会话源 id 一路带着：渲染层三处拷贝、结构化 /model 白名单都按会话所属的源', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.equal((renderer.match(/companyGatewayId/g) || []).length >= 5, true, '三处拷贝都带上 companyGatewayId');
  assert.match(renderer, /if \(session\.companyGatewayId\) local\.companyGatewayId = session\.companyGatewayId;/);
  const sm = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(sm, /const pick = source => source \? \{ companyRoute: source\.companyRoute, companyUpstream: source\.companyUpstream, companyGatewayId: source\.companyGatewayId,/);
  // 白名单：按源取勾选的模型
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'api-gateway'), { recursive: true });
  fs.writeFileSync(gateway.file(dir), JSON.stringify({ baseURL: 'http://gw.test/v1', encryptedKey: 'eA==', models: ['d1', 'd2'] }));
  sources.writeRawOf(dir, 'src_1234abcd', { label: 'x', baseURL: 'http://x.test/v1', encryptedKey: 'eA==', models: ['x1', 'x2', 'x3'], enabledModels: ['x2'] });
  const prev = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = dir;
  try {
    assert.deepEqual(proxy.gatewayShownIds(dir, 'src_1234abcd'), ['x2']);
    const ids = require('../core/claude-route-models').routeModelIds('claude', { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'src_1234abcd' });
    assert.ok(ids && ids.includes('x2') && !ids.includes('d1'), '结构化 /model 按会话所属源的模型校验');
  } finally { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; }
});

test('P1-1 迁移与地址加固：加密不可用不写盘；坏地址、解不开的旧密文跳过；非默认源地址坏了不回退默认网关；非法源 id 报错', async () => {
  const cfg = { providers: { codex: { backend: 'api', base_url: 'https://own.test/v1?x=1', api_key: 'sk-q', model: 'o1' },
    claude: { backend: 'api', base_url: 'https://c.test', encrypted_api_key: Buffer.from('garbage').toString('base64'), model: 'c1' } },
    acp: { companyApi: { baseURL: 'https://dsh.test/v1', apiKey: 'sk-d', model: 'd1' } } };
  const noEnc = tmp();
  assert.equal(sources.migrate(noEnc, { config: cfg, safeStorage: { ...safe, isEncryptionAvailable: () => false } }).migrated, false);
  assert.equal(fs.existsSync(sources.file(noEnc)), false);
  const strict = { ...safe, decryptString: b => { const t = String(b); if (!t.startsWith('enc:')) throw new Error('bad'); return t.slice(4); } };
  const dir = tmp();
  sources.migrate(dir, { config: cfg, safeStorage: strict });
  assert.deepEqual(sources.list(dir).map(s => s.label), ['DSH 自有接口'], '带参数的地址、解不开的密文都没迁');
  sources.writeRawOf(dir, 'src_badbase0', { label: 'bad', baseURL: 'not a url', encryptedKey: 'eA==', models: ['m'] });
  const bad = gateway.read(gateway.scope(dir, 'src_badbase0'));
  assert.equal(bad.baseURL, '', '坏地址给空串，不回退默认网关');
  const calls = [];
  const r = await gateway.healthcheck(gateway.scope(dir, 'src_badbase0'), { safeStorage: safe, fetchImpl: async url => { calls.push(url); return { ok: true, status: 200, text: async () => '{}' }; } });
  assert.equal(r.ok, false); assert.equal(calls.length, 0, '一个请求都不发');
  const saved = await gateway.save(gateway.scope(dir, 'src_badbase0'), { baseURL: '', apiKey: 'sk' }, { safeStorage: safe, fetchImpl: async url => { calls.push(url); return { ok: true, status: 200, text: async () => '{}' }; } });
  assert.equal(saved.ok, false); assert.equal(calls.length, 0, '非默认源空地址不落到默认网关');
  assert.throws(() => gateway.scope(dir, '../evil'), /API 源标识不对/);
  const main = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'config-handlers.js'), 'utf8');
  const get = main.slice(main.indexOf("ipcMain.handle('company-api:get'"), main.indexOf("const raw = readConfigJsonForUpdate();", main.indexOf("ipcMain.handle('company-api:get'")));
  assert.match(get, /api-sources'\)\.migrate\(/, '启动中心读设置时也合成一次');
  const save = main.slice(main.indexOf('const saveGateway = async'), main.indexOf("ipcMain.handle('api-gateway:save'"));
  assert.match(save, /code: 'key_needed'/, '默认源改地址不重粘 Key 要拦');
});

test('P1-2 群聊成员：默认源也带源 id，同名模型按「模型 + 源」选中；带源 id 的成员都不改写全局来源', () => {
  const provider = { backend: 'local', companyModels: [], own: { backend: 'local' }, gatewayModels: [{ id: 'same' }],
    apiSources: [{ id: 'src_1234abcd', label: '自建', models: [{ id: 'same' }] }] };
  const options = cards.modelOptions('claude', provider, null, { codeagentInstalled: true });
  assert.deepEqual(options.filter(o => o.route === 'gateway').map(o => o.gatewayId), ['default', 'src_1234abcd']);
  assert.deepEqual(cards.memberSaveRequests([{ kind: 'claude', model: 'same', companyGatewayId: 'default' }], { claude: provider }), []);
  // B11：建群成员的模型下拉在成员配置弹窗里，取值是网关卡编号（gw@<源>:<模型>），写回时由 applyFieldValues 点名源（与详细配置同一份代码）。
  const dialog = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'group-member-dialog.js'), 'utf8');
  assert.match(dialog, /detailModal\.applyFieldValues\(spec\(\), state\.fields, values\)/);
  const picked = require('../renderer/member-detail-modal').applyFieldValues({ kind: 'claude', model: 'same' },
    [{ key: 'model', scope: 'spec', type: 'select', value: 'gw:same' }], { model: 'gw@src_1234abcd:same' });
  assert.deepEqual([picked.model, picked.companyGatewayId], ['same', 'src_1234abcd']);
  const wc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workspace-controller.js'), 'utf8');
  assert.doesNotMatch(wc, /selection\.companyGatewayId !== 'default'/);
});

test('P1-3 老网关会话（没有源 id）恢复、分支都固定在默认源上', () => {
  const source = { id: 'old1', kind: 'claude', ccSessionId: '00000000-0000-4000-8000-0000000000aa', cwd: os.tmpdir(), companyRoute: 'proxy', companyUpstream: 'gateway', currentModel: { id: 'glm-5.3-flash' } };
  const plan = require('../core/session-fork-plan').planSessionFork({ source });
  assert.equal(plan.ok !== false, true);
  assert.deepEqual([plan.opts.companyRoute, plan.opts.companyUpstream, plan.opts.companyGatewayId], ['proxy', 'gateway', 'default']);
  const resume = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'resume-session-handlers.js'), 'utf8');
  assert.match(resume, /companyGatewayId: meta\.companyGatewayId \|\| 'default'/);
});

test('P2 名字过滤不误杀能对话的 audio 多模态与相近名字；启动中心默认选中带上源 id', () => {
  for (const id of ['gpt-4o-audio-preview', 'qwen2-audio-instruct', 'step-audio-chat', 'voyager-chat', 'model-e500', 'sd-chat', 'fluxion-7b', 'embedded-coder']) {
    assert.equal(catalog.isChatModel({ id }), true, id);
  }
  for (const id of ['whisper-1', 'sd3-medium', 'intfloat/e5-large', 'voyage-3-lite', 'kling-v2.1', 'FLUX.1-schnell', 'text-moderation-007', 'audio-tts-1']) {
    assert.equal(catalog.isChatModel({ id }), false, id);
  }
  const onlyOther = { backend: 'local', companyDefault: true, companyModels: [], own: { backend: 'local' }, apiSources: [{ id: 'src_1234abcd', label: '自建', models: [{ id: 'q1' }] }] };
  assert.deepEqual(cards.defaultPick('claude', onlyOther, { codeagentInstalled: false }), { source: 'gateway', gatewayId: 'src_1234abcd', model: 'q1' });
  const preferred = { backend: 'local', companyModels: [], own: { backend: 'local' }, gatewayModels: [{ id: 'g1' }], apiSources: [{ id: 'src_1234abcd', label: '自建', models: [{ id: 'q1' }] }] };
  assert.deepEqual(cards.defaultPick('claude', preferred, { codeagentInstalled: true, preferred: 'q1' }), { source: 'gateway', gatewayId: 'src_1234abcd', model: 'q1' });
});

test('独立审查加固：防无 Key 幽灵源、Claude 纯 Anthropic 迁移源只给 Claude 出卡、删源热更新失败必重启反代', async () => {
  const dir = tmp();
  assert.throws(() => gateway.setFastModel(gateway.scope(dir, 'src_deadbeef'), 'm1'), /已不存在/);
  assert.equal(sources.list(dir).some(s => s.id === 'src_deadbeef'), false, '不会写出无 Key 幽灵源');

  const cfg = {
    providers: { claude: { backend: 'api', base_url: 'http://anth.inner:8080', api_key: 'sk-a', model: 'claude-own' } },
  };
  sources.migrate(dir, { config: cfg, safeStorage: safe });
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  try {
    const view = require('../core/company-api-config').settings(cfg);
    assert.equal((view.claude.apiSources || []).length, 1, 'Claude 启动中心能看到迁移来的 Anthropic 源');
    assert.equal((view.codex.apiSources || []).length, 0, 'Codex 不展示纯 Anthropic 迁移源');
    assert.equal((view['deepseek-acp'].apiSources || []).length, 0, 'DSH 不展示纯 Anthropic 迁移源');
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev;
  }

  const svcSrc = fs.readFileSync(path.join(__dirname, '..', 'main', 'company-proxy-service.js'), 'utf8');
  assert.match(svcSrc, /if \(!settings \|\| removedAny\) await this\.restart\(\);/);
});
