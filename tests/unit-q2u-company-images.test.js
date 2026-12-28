'use strict';
// 公司线路用户图与工具图由选定模型接收。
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

// ---------------------------------------------------------------- 反代层
async function adapters() { return import('../core/company-proxy/adapters.mjs'); }

test('#191 反代一处判断：公司及部门网关不按模型能力拦图', async () => {
  const { keepsImages } = await import('../core/company-proxy/server.mjs');
  const models = [{ id: TEXT, textOnly: true }, { id: VL, textOnly: false }];
  assert.equal(keepsImages(models, VL, { gateway: false }), true);
  assert.equal(keepsImages(models, VL, { gateway: true, baseURL: 'https://10.1.2.3/v1' }), true);
  assert.equal(keepsImages(models, VL, { gateway: true }), false);
  assert.equal(keepsImages(models, TEXT, { gateway: false }), true);
  assert.equal(keepsImages(models, 'nope', { gateway: false }), true);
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

test('#191 Claude 适配：显式关闭图片时请求体与改动前逐字节一致（tool_result 不补 user 消息）', async () => {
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

test('#191 DSH 适配（Qwen/Kimi/pi/OpenCode/DSH 共用的 chat 入口）：启用时保留 user 图与 tool 图，显式关闭时逐字节不变', async () => {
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
test('#191 pi 公司线路：所有公司模型都允许读图工具送原图', () => {
  const pi = require('../core/pi-cli-profile');
  const proxy = require('../core/company-model-proxy');
  const dir = dataDirWithCatalog(); proxy.ensureEndpoint(dir);
  const [company] = pi.availableRoutes({ companyCli: true }, {}, { dataDir: dir, sessionId: 's' });
  const input = id => company.providerConfig.models.find(m => m.id === id).input;
  assert.deepEqual(input(VL), ['text', 'image']);
  assert.deepEqual(input(TEXT), ['text', 'image']);
  assert.deepEqual(company.imageModels, [TEXT, VL]);
});

test('#191 Kimi 公司线路：所有公司模型允许图片输入', () => {
  const kimi = require('../core/kimi-acp-profile');
  const route = { provider: 'hub-company', baseURL: 'http://127.0.0.1:1/v1', models: [TEXT, VL], imageModels: [TEXT, VL], contextOf: () => 128000, thinking: true };
  const toml = kimi.kimiConfigToml(route, VL);
  const block = id => toml.split('[models.').find(b => b.startsWith(`"hub-company/${id}"`));
  assert.match(block(VL), /capabilities = \[ "tool_use", "thinking", "image_in" \]/);
  assert.match(block(TEXT), /capabilities = \[ "tool_use", "thinking", "image_in" \]\s*$/);
  const legacy = kimi.kimiConfigToml({ ...route, imageModels: undefined }, VL);
  assert.doesNotMatch(legacy, /image_in/);
});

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

test('卡片发送时即使目录标为文字、原文引用历史转述，也必须附带原图', () => {
  const file = pastedImage();
  const text = '看图 "' + file + '"\n[读图转述] 下面是 Old 把图片转成的文字';
  for (const kind of ['kimi', 'qwen', 'opencode','pi','deepseek-acp']) {
    for (const model of [TEXT, VL, 'hub-company/deepseek-v4.1-flash-1214']) {
      const out = cardSession(kind, model, ACP_IMAGE)._planAttachments(text, {});
      assert.deepEqual(out.attachments, [{ type: 'localImage', path: file }], kind);
      assert.equal(out.imageNote, '');
    }
  }
});

test('#191 P2-2 pi 卡片 + 公司多模态模型：不显示「当前模型不读图片」反向灰字；纯文字模型按 201eccaf8 起的口径也不挂此灰字', () => {
  const file = pastedImage();
  const noImage = { promptCapabilities: { image: false } };
  const vl = cardSession('pi', `company-proxy/${VL}`, noImage)._planAttachments(`看图 ${file}`, {});
  assert.deepEqual(vl.attachments, []);
  assert.equal(vl.imageNote, '');
  const plain = cardSession('pi', 'deepseek/deepseek-v4-flash', noImage)._planAttachments(`看图 ${file}`, {});
  // 201eccaf8（图片只做转发）起，模型不收图时照常按路径文字发出，不再挂「当前模型不读图片」灰字。
  assert.equal(plain.imageNote, '');
});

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
