'use strict';
// Issue #191 统一图片：公司线路的所有后端先接读图转述；模型目录声明能看图、且后端已接通直发时才直发原图。
// 纯文字模型、网关、自有接口、订阅直连的请求体不变。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const VL = 'Qwen3.6-27B-Test-VL';
const TEXT = 'GLM-5.3';
const IMG = 'data:image/png;base64,iVBORw0KGgo=';
const TMP = [];
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }); });

function dataDirWithCatalog() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q2u-'));
  TMP.push(dir);
  fs.mkdirSync(path.join(dir, 'company-model-proxy'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'company-model-proxy', 'model-catalog.json'), JSON.stringify({ schema: 1, at: 1, accounts: { personal: { at: 1, models: [
    { id: TEXT, label: TEXT, input: 200000, output: 32768, textOnly: true },
    { id: VL, label: VL, input: 128000, output: 16384, textOnly: false },
  ] } } }), 'utf8');
  return dir;
}
// 与 core/company-proxy/l1-provider.mjs imageParts 同一套形状。
function l1AcceptsUserContent(content) {
  const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  return Array.isArray(content) && content.length <= 32 && content.some(p => p?.type === 'image_url') && content.every(p =>
    (isObj(p) && p.type === 'text' && typeof p.text === 'string' && Object.keys(p).length === 2)
    || (isObj(p) && p.type === 'image_url' && Object.keys(p).length === 2 && isObj(p.image_url) && Object.keys(p.image_url).length === 1 && /^data:image\//.test(p.image_url.url)));
}

// ---------------------------------------------------------------- 读图转述层
function withBridge(config, fn) {
  const bridge = require('../core/vision-bridge');
  const modelCatalog = require('../core/company-proxy/model-catalog.cjs');
  const dir = dataDirWithCatalog();
  const before = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  bridge.reset();
  const saved = { dataDir: bridge.deps.dataDir, companyCatalog: bridge.deps.companyCatalog, hubConfig: bridge.deps.hubConfig };
  bridge.configure({ dataDir: () => dir, companyCatalog: d => modelCatalog.readCache(d), hubConfig: () => config });
  try { return fn(bridge); } finally {
    bridge.configure(saved);
    if (before === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = before;
  }
}
const COMPANY = { companyCli: true, dshBackend: 'proxy', dshUpstream: '' };
const CLI = [
  { kind: 'qwen', prefix: 'hub-company' },
  { kind: 'kimi', prefix: 'hub-company' },
  { kind: 'pi', prefix: 'company-proxy' },
  { kind: 'opencode', prefix: 'hub-company' },
];

for (const { kind, prefix } of CLI) {
  test(`#191 ${kind} 公司线路 + 纯文字模型：接上读图转述（以前图片只剩路径）`, () => withBridge(COMPANY, bridge => {
    assert.deepEqual(bridge.sessionRoute({ id: 's', kind, currentModel: `${prefix}/${TEXT}` }), { upstream: 'company', model: TEXT });
  }));
  test(`#191 ${kind} 卡片只报裸模型名时按 ${kind}:company 认公司线路`, () => withBridge(COMPANY, bridge => {
    assert.deepEqual(bridge.sessionRoute({ id: 's', kind, currentModel: TEXT, acpProfileId: `${kind}:company` }), { upstream: 'company', model: TEXT });
  }));
  test(`#191 ${kind} 非公司线路（自有接口、DeepSeek、套餐、自带登录）不转述，行为不变`, () => withBridge(COMPANY, bridge => {
    for (const p of ['hub-own', 'hub-deepseek', 'hub-tokenplan', 'deepseek']) assert.equal(bridge.sessionRoute({ id: 's', kind, currentModel: `${p}/${TEXT}` }), null, p);
    assert.equal(bridge.sessionRoute({ id: 's', kind, currentModel: TEXT, acpProfileId: `${kind}:native` }), null);
    assert.equal(bridge.sessionRoute({ id: 's', kind, currentModel: TEXT }), null);
  }));
  test(`#191 ${kind} 公司版选了 API 网关上游 / 不是公司版：不转述，行为不变`, () => {
    withBridge({ ...COMPANY, dshUpstream: 'gateway' }, bridge => assert.equal(bridge.sessionRoute({ id: 's', kind, currentModel: `${prefix}/${TEXT}` }), null));
    withBridge({ companyCli: false }, bridge => assert.equal(bridge.sessionRoute({ id: 's', kind, currentModel: `${prefix}/${TEXT}` }), null));
  });
}

test('#191 直发与转述按「后端已接通直发 × 模型能看图」统一决定', () => withBridge(COMPANY, bridge => {
  for (const kind of bridge.DIRECT_KINDS) {
    const prefix = (CLI.find(c => c.kind === kind) || {}).prefix;
    const session = prefix ? { id: 's', kind, currentModel: `${prefix}/${VL}` } : { id: 's', kind, companyRoute: 'proxy', currentModel: VL };
    assert.equal(bridge.sessionRoute(session), null, `${kind} 多模态模型直发`);
  }
  for (const { kind, prefix } of CLI) if (!bridge.DIRECT_KINDS.has(kind)) {
    assert.deepEqual(bridge.sessionRoute({ id: 's', kind, currentModel: `${prefix}/${VL}` }), { upstream: 'company', model: VL }, `${kind} 未接通直发：多模态模型也先转述`);
  }
  assert.ok(bridge.DIRECT_KINDS.has('codex'));
}));

// ---------------------------------------------------------------- 反代层
async function adapters() { return import('../core/company-proxy/adapters.mjs'); }

test('#191 反代一处判断：公司线路 + 目录声明能看图才保留图片；网关、纯文字、未知模型都不保留', async () => {
  const { keepsImages } = await import('../core/company-proxy/server.mjs');
  const models = [{ id: TEXT, textOnly: true }, { id: VL, textOnly: false }];
  assert.equal(keepsImages(models, VL, { gateway: false }), true);
  assert.equal(keepsImages(models, VL, { gateway: true }), false);
  assert.equal(keepsImages(models, TEXT, { gateway: false }), false);
  assert.equal(keepsImages(models, 'nope', { gateway: false }), false);
});

test('#191 Claude 适配：多模态模型保留用户贴的 image 块与读图工具返回的图（补成紧随的 user 消息）', async () => {
  const { createClaudeAdapter } = await adapters();
  const adapter = createClaudeAdapter({ defaultModel: TEXT, resolve: n => n, companyImages: m => m === VL });
  const body = () => ({ model: VL, max_tokens: 1000, messages: [
    { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'D:/a.png' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }] }] },
  ] });
  const out = adapter.convertRequest(body());
  const withImages = out.messages.filter(m => Array.isArray(m.content));
  assert.equal(withImages.length, 2, '用户贴的图 + 工具返回的图');
  for (const m of withImages) { assert.equal(m.role, 'user'); assert.ok(l1AcceptsUserContent(m.content), JSON.stringify(m.content)); }
  const tool = out.messages.find(m => m.role === 'tool');
  assert.equal(typeof tool.content, 'string');
  const toolIdx = out.messages.indexOf(tool);
  assert.ok(Array.isArray(out.messages[toolIdx + 1].content), '图紧跟在 tool 消息后面');
});

test('#191 Claude 适配：纯文字模型 / 不开图片时请求体与改动前逐字节一致（tool_result 不补 user 消息）', async () => {
  const { createClaudeAdapter } = await adapters();
  const body = () => ({ model: TEXT, max_tokens: 1000, messages: [
    { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'D:/a.png' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }] }] },
  ] });
  const legacy = JSON.stringify(createClaudeAdapter({ defaultModel: TEXT, resolve: n => n }).convertRequest(body()));
  const gated = JSON.stringify(createClaudeAdapter({ defaultModel: TEXT, resolve: n => n, companyImages: m => m === VL }).convertRequest(body()));
  assert.equal(gated, legacy);
  assert.doesNotMatch(legacy, /base64/);
});

test('#191 DSH 适配（Qwen/Kimi/pi/OpenCode/DSH 共用的 chat 入口）：多模态模型保留 user 图与 tool 图，纯文字模型逐字节不变', async () => {
  const { createDshAdapter } = await adapters();
  const body = model => ({ model, stream: true, messages: [
    { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: IMG, detail: 'auto' } }] },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'Read image' }, { type: 'image_url', image_url: { url: IMG } }] },
  ] });
  const gated = createDshAdapter({ defaultModel: TEXT, resolve: n => n, companyImages: m => m === VL });
  const vl = gated.convertRequest(body(VL));
  const users = vl.messages.filter(m => m.role === 'user' && Array.isArray(m.content));
  assert.equal(users.length, 2);
  for (const m of users) assert.ok(l1AcceptsUserContent(m.content), JSON.stringify(m.content));
  assert.equal(typeof vl.messages.find(m => m.role === 'tool').content, 'string');
  const legacy = JSON.stringify(createDshAdapter({ defaultModel: TEXT, resolve: n => n }).convertRequest(body(TEXT)));
  assert.equal(JSON.stringify(gated.convertRequest(body(TEXT))), legacy);
  // 读图转述自己的请求（keepImages 不带模型参数也为真）照旧保留图片。
  const vision = createDshAdapter({ defaultModel: TEXT, resolve: n => n, keepImages: () => true }).convertRequest({ model: 'X-VL', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: IMG } }] }] });
  assert.deepEqual(vision.messages[0].content, [{ type: 'image_url', image_url: { url: IMG } }]);
});

test('#191 三个入口共用体积预算：最近 4 张、单张 5 MB、合计 16 MB、单条 ≤32 段', async () => {
  const { createDshAdapter, createClaudeAdapter } = await adapters();
  const dsh = createDshAdapter({ defaultModel: TEXT, resolve: n => n, companyImages: m => m === VL });
  const messages = [];
  for (let i = 0; i < 6; i++) messages.push({ role: 'user', content: [{ type: 'text', text: `第${i}轮` }, { type: 'image_url', image_url: { url: `data:image/png;base64,IMG${i}AAAA` } }] }, { role: 'assistant', content: `答${i}` });
  messages.push({ role: 'user', content: [{ type: 'text', text: 'big' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(5 * 1024 * 1024 + 8) } }] });
  const out = dsh.convertRequest({ model: VL, stream: true, messages });
  const urls = out.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(p => p.type === 'image_url').map(p => p.image_url.url) : []);
  assert.deepEqual(urls, [2, 3, 4, 5].map(i => `data:image/png;base64,IMG${i}AAAA`));
  assert.match(JSON.stringify(out.messages), /图片过大未发送/);
  const many = [];
  for (let i = 0; i < 40; i++) many.push({ type: 'text', text: `段${i}` }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: `P${i}AAAA` } });
  const claude = createClaudeAdapter({ defaultModel: TEXT, resolve: n => n, companyImages: m => m === VL }).convertRequest({ model: VL, max_tokens: 100, messages: [{ role: 'user', content: many }] });
  const user = claude.messages.find(m => m.role === 'user');
  assert.ok(l1AcceptsUserContent(user.content), `segments ${user.content.length}`);
});

// ---------------------------------------------------------------- CLI 声明层
test('#191 pi 公司线路：多模态模型声明 input 含 image，纯文字模型仍只有 text；网关线路不声明', () => {
  const pi = require('../core/pi-cli-profile');
  const proxy = require('../core/company-model-proxy');
  const dir = dataDirWithCatalog(); proxy.ensureEndpoint(dir);
  const [company] = pi.availableRoutes({ companyCli: true }, {}, { dataDir: dir, sessionId: 's' });
  const input = id => company.providerConfig.models.find(m => m.id === id).input;
  assert.deepEqual(input(VL), ['text', 'image']);
  assert.deepEqual(input(TEXT), ['text']);
  assert.deepEqual(company.imageModels, [VL]);
});

test('#191 Kimi 公司线路：多模态模型 capabilities 带 image_in，纯文字模型不变', () => {
  const kimi = require('../core/kimi-acp-profile');
  const route = { provider: 'hub-company', baseURL: 'http://127.0.0.1:1/v1', models: [TEXT, VL], imageModels: [VL], contextOf: () => 128000, thinking: true };
  const toml = kimi.kimiConfigToml(route, VL);
  const block = id => toml.split('[models.').find(b => b.startsWith(`"hub-company/${id}"`));
  assert.match(block(VL), /capabilities = \[ "tool_use", "thinking", "image_in" \]/);
  assert.match(block(TEXT), /capabilities = \[ "tool_use", "thinking" \]\s*$/);
  const legacy = kimi.kimiConfigToml({ ...route, imageModels: undefined }, VL);
  assert.doesNotMatch(legacy, /image_in/);
});

test('#191 直发名单：Codex、Claude、pi、Kimi 已接通；Qwen、OpenCode、DSH 声明字段本机查不实，只转述', () => {
  const bridge = require('../core/vision-bridge');
  assert.deepEqual([...bridge.DIRECT_KINDS].sort(), ['claude', 'codex', 'kimi', 'pi']);
});

// ---------------------------------------------------------------- 复审返工（P1-1、P2-1/2/3）
function cardSession(kind, model, caps) {
  const { AcpSession } = require('../core/acp-session');
  return Object.assign(Object.create(AcpSession.prototype), { options: { kind }, currentModel: model, capabilities: caps });
}
function pastedImage() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q2u-img-')); TMP.push(dir);
  fs.mkdirSync(path.join(dir, 'images'));
  const file = path.join(dir, 'images', '20261212150000-abcdef.png'); // Hub 粘贴图的存放形状
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'vision-probe.png'), file);
  return file;
}
const ACP_IMAGE = { promptCapabilities: { image: true } };

test('#191 P1-1 卡片 + 公司线路纯文字模型：已读图转述的消息不再附带原图，保留转述灰字', () => withBridge(COMPANY, bridge => {
  const file = pastedImage();
  const text = bridge.bridgedText(`看图 ${file}`, [{ file, text: '图里写着 hello' }], 'Qwen3.6-27B-CodeAgent-VL');
  for (const kind of ['kimi', 'qwen', 'opencode']) for (const model of [`hub-company/${TEXT}`, `hub-company/${VL}`]) {
    const out = cardSession(kind, model, ACP_IMAGE)._planAttachments(text, {});
    assert.deepEqual(out.attachments, [], `${kind} ${model}`);
    assert.equal(out.imageNote, '图片已由 Qwen3.6-27B-VL 转成文字交给当前模型');
  }
}));

test('#191 P1-1 直发后端 + 能看图模型（没转述）：原图照常作为附件带上', () => withBridge(COMPANY, () => {
  const file = pastedImage();
  const out = cardSession('kimi', `hub-company/${VL}`, ACP_IMAGE)._planAttachments(`看图 ${file}`, {});
  assert.deepEqual(out.attachments, [{ type: 'localImage', path: file }]);
}));

test('#191 P1-1 modelLacksVision 剥掉公司线路前缀再认已知纯文字模型', () => {
  const { modelLacksVision } = require('../core/image-input-support');
  assert.equal(modelLacksVision('hub-company/GLM-5.2-WX'), true);
  assert.equal(modelLacksVision('company-proxy/deepseek-v4.1-flash-1017'), true);
  assert.equal(modelLacksVision(`hub-company/${VL}`), false);
  assert.equal(modelLacksVision('hub-own/GLM-5.2-WX'), false, '其他线路前缀不剥（行为不变）');
});

test('#191 P2-1 公司线路前缀按后端精确匹配：pi 只认 company-proxy/，其余只认 hub-company/', () => withBridge(COMPANY, bridge => {
  assert.equal(bridge.sessionRoute({ id: 's', kind: 'pi', currentModel: `hub-company/${TEXT}` }), null);
  assert.equal(bridge.sessionRoute({ id: 's', kind: 'kimi', currentModel: `company-proxy/${TEXT}` }), null);
  assert.deepEqual(bridge.sessionRoute({ id: 's', kind: 'pi', currentModel: `company-proxy/${TEXT}` }), { upstream: 'company', model: TEXT });
}));

test('#191 P2-2 pi 卡片 + 公司多模态模型：不显示「当前模型不读图片」反向灰字；纯文字模型按 201eccaf8 起的口径也不挂此灰字', () => withBridge(COMPANY, () => {
  const file = pastedImage();
  const noImage = { promptCapabilities: { image: false } };
  const vl = cardSession('pi', `company-proxy/${VL}`, noImage)._planAttachments(`看图 ${file}`, {});
  assert.deepEqual(vl.attachments, []);
  assert.equal(vl.imageNote, '');
  const plain = cardSession('pi', 'deepseek/deepseek-v4-flash', noImage)._planAttachments(`看图 ${file}`, {});
  // 201eccaf8（图片只做转发）起，模型不收图时照常按路径文字发出，不再挂「当前模型不读图片」灰字。
  assert.equal(plain.imageNote, '');
}));

test('#191 P2-3 Claude 同条 user 里 [tool_result(图), 文字] 合成一条 user 消息，不出现两条连续 user', async () => {
  const { createClaudeAdapter } = await adapters();
  const out = createClaudeAdapter({ defaultModel: TEXT, resolve: n => n, companyImages: m => m === VL }).convertRequest({ model: VL, max_tokens: 100, messages: [
    { role: 'user', content: [{ type: 'text', text: '读图' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }] }, { type: 'text', text: '<system-reminder>x</system-reminder>' }] },
  ] });
  for (let i = 1; i < out.messages.length; i++) assert.ok(!(out.messages[i].role === 'user' && out.messages[i - 1].role === 'user'), `连续 user @${i}`);
  const last = out.messages[out.messages.length - 1];
  assert.ok(l1AcceptsUserContent(last.content));
  assert.match(JSON.stringify(last.content), /system-reminder/);
});
