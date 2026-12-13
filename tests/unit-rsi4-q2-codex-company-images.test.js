'use strict';
// Issue #191：Codex 接公司多模态模型时把原图交给模型；纯文字模型照旧（目录只收文字、图片换占位文字、走读图转述）。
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
const mkTmp = prefix => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); TMP.push(d); return d; };
// 指定 base64 长度的内联图（只看体积，内容无所谓）。
const bigImage = chars => 'data:image/png;base64,' + 'A'.repeat(chars);

function dataDirWithCatalog() {
  const dir = mkTmp('q2-191-');
  fs.mkdirSync(path.join(dir, 'company-model-proxy'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'company-model-proxy', 'model-catalog.json'), JSON.stringify({ schema: 1, at: 1, accounts: { personal: { at: 1, models: [
    { id: TEXT, label: TEXT, input: 200000, output: 32768, textOnly: true },
    { id: VL, label: VL, input: 128000, output: 16384, textOnly: false },
  ] } } }), 'utf8');
  return dir;
}

// 与 core/company-proxy/l1-provider.mjs imageParts 同一套形状：只认 text 段和 { type, image_url: { url: data:image… } } 段。
function l1AcceptsUserContent(content) {
  const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  return Array.isArray(content) && content.some(p => p?.type === 'image_url') && content.every(p =>
    (isObj(p) && p.type === 'text' && typeof p.text === 'string' && Object.keys(p).length === 2)
    || (isObj(p) && p.type === 'image_url' && Object.keys(p).length === 2 && isObj(p.image_url) && Object.keys(p.image_url).length === 1 && /^data:image\//.test(p.image_url.url)));
}

test('#191 公司模型清单带上 textOnly，Codex 目录给多模态模型 text+image，纯文字模型仍只收文字', () => {
  const proxy = require('../core/company-model-proxy');
  const dir = dataDirWithCatalog();
  const models = proxy.companyModels(dir);
  assert.equal(models.find(m => m.id === VL).textOnly, false);
  assert.equal(models.find(m => m.id === TEXT).textOnly, true);
  const cat = proxy.codexCatalog(proxy.companyModelIds(dir), undefined, models, { cap: Infinity });
  assert.deepEqual(cat.models.find(m => m.slug === VL).input_modalities, ['text', 'image']);
  assert.deepEqual(cat.models.find(m => m.slug === TEXT).input_modalities, ['text']);
});

test('#191 内置兜底清单（没拉到目录）一律按纯文字', () => {
  const proxy = require('../core/company-model-proxy');
  const empty = mkTmp('q2-191-empty-');
  const models = proxy.companyModels(empty);
  assert.ok(models.length > 0);
  assert.ok(models.every(m => m.textOnly === true));
  assert.ok(proxy.codexCatalog(proxy.companyModelIds(empty), undefined, models).models.every(m => m.input_modalities.length === 1));
});

test('#191 反代 Codex 适配：多模态公司模型保留用户贴的图（去掉 detail，形状过公司上游校验），纯文字模型仍换占位文字', async () => {
  const { createCodexAdapter } = await import('../core/company-proxy/adapters.mjs');
  const { codexKeepsImages } = await import('../core/company-proxy/server.mjs');
  const models = [{ id: TEXT, textOnly: true }, { id: VL, textOnly: false }];
  const adapter = createCodexAdapter({ defaultModel: TEXT, resolve: n => n, keepImages: model => codexKeepsImages(models, model, { gateway: false }), companyImages: true });
  const input = [{ role: 'user', content: [{ type: 'input_text', text: '看图' }, { type: 'input_image', image_url: IMG, detail: 'high' }] }];
  const vl = adapter.convertRequest({ model: VL, stream: true, input: structuredClone(input) });
  const user = vl.messages.find(m => m.role === 'user');
  assert.deepEqual(user.content, [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: IMG } }]);
  assert.ok(l1AcceptsUserContent(user.content), '公司上游 l1-provider 认这种形状');
  const plain = adapter.convertRequest({ model: TEXT, stream: true, input: structuredClone(input) });
  const textUser = plain.messages.find(m => m.role === 'user');
  assert.equal(typeof textUser.content, 'string');
  assert.doesNotMatch(textUser.content, /base64/);
});

test('#191 反代 Codex 适配：view_image 工具返回的图对多模态模型补成紧随的 user 消息，外链图不转发', async () => {
  const { createCodexAdapter } = await import('../core/company-proxy/adapters.mjs');
  const adapter = createCodexAdapter({ defaultModel: TEXT, resolve: n => n, keepImages: model => model === VL, companyImages: true });
  const out = adapter.convertRequest({ model: VL, stream: true, input: [
    { role: 'user', content: [{ type: 'input_text', text: '看看 D:/a.png' }] },
    { type: 'function_call', call_id: 'c1', name: 'view_image', arguments: '{"path":"D:/a.png"}' },
    { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: IMG, detail: 'original' }] },
    { role: 'user', content: [{ type: 'input_text', text: '再看这个' }, { type: 'input_image', image_url: 'https://example.com/x.png' }] },
  ] });
  const picked = out.messages.filter(m => m.role === 'user' && Array.isArray(m.content));
  assert.equal(picked.length, 1);
  assert.deepEqual(picked[0].content.filter(p => p.type === 'image_url'), [{ type: 'image_url', image_url: { url: IMG } }]);
  assert.ok(l1AcceptsUserContent(picked[0].content));
  const last = out.messages[out.messages.length - 1];
  assert.equal(typeof last.content, 'string', '外链图不发给公司上游，换成占位文字');
});

test('#191 只有公司线路的多模态模型才保留图片：网关会话、纯文字模型、未知模型都不保留', async () => {
  const { codexKeepsImages } = await import('../core/company-proxy/server.mjs');
  const models = [{ id: TEXT, textOnly: true }, { id: VL, textOnly: false }, { id: 'Old-Cache', label: 'x' }];
  assert.equal(codexKeepsImages(models, VL, { gateway: false }), true);
  assert.equal(codexKeepsImages(models, VL, { gateway: true }), false);
  assert.equal(codexKeepsImages(models, TEXT, { gateway: false }), false);
  assert.equal(codexKeepsImages(models, 'Old-Cache', { gateway: false }), false);
  assert.equal(codexKeepsImages(models, 'nope', { gateway: false }), false);
});

test('#191 读图转述：Codex 选了多模态公司模型不再转述（由模型直接看原图）；纯文字模型、Claude 会话照旧转述', () => {
  const bridge = require('../core/vision-bridge');
  const dir = dataDirWithCatalog();
  const modelCatalog = require('../core/company-proxy/model-catalog.cjs');
  const before = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir; // 会话模型名按这份目录归一（launchModel 读 Hub 数据目录）
  bridge.reset();
  bridge.configure({ dataDir: () => dir, companyCatalog: d => modelCatalog.readCache(d) });
  try {
    assert.equal(bridge.sessionRoute({ id: 'a', kind: 'codex', companyRoute: 'proxy', currentModel: VL }), null);
    assert.deepEqual(bridge.sessionRoute({ id: 'b', kind: 'codex', companyRoute: 'proxy', currentModel: TEXT }), { upstream: 'company', model: TEXT });
    // 统一图片（Q2u）：Claude 也接通了直发，多模态模型不再转述；DSH 未接通直发，仍先转述。
    assert.equal(bridge.sessionRoute({ id: 'c', kind: 'claude', companyRoute: 'proxy', currentModel: VL }), null);
    assert.deepEqual(bridge.sessionRoute({ id: 'd', kind: 'deepseek-acp', companyRoute: 'proxy', currentModel: VL }), { upstream: 'company', model: VL });
  } finally {
    if (before === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = before;
    bridge.configure({ dataDir: () => require('../core/data-dir').getHubDataDir(), companyCatalog: d => { try { return modelCatalog.readCache(d); } catch { return null; } } });
  }
});

// ---------- 返工（复审 P2-1/2/3）----------
async function companyAdapter() {
  const { createCodexAdapter } = await import('../core/company-proxy/adapters.mjs');
  return createCodexAdapter({ defaultModel: TEXT, resolve: n => n, keepImages: model => model === VL, companyImages: true });
}
const imageUrls = out => out.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(p => p.type === 'image_url').map(p => p.image_url.url) : []);
const allText = out => out.messages.map(m => typeof m.content === 'string' ? m.content : (m.content || []).filter(p => p.type === 'text').map(p => p.text).join(' ')).join(' ');

test('#191 P2-1 多轮多图：无状态重放只带最近 4 张，更早的历史图换占位文字', async () => {
  const adapter = await companyAdapter();
  const input = [];
  for (let i = 0; i < 6; i++) {
    input.push({ role: 'user', content: [{ type: 'input_text', text: `第${i}轮` }, { type: 'input_image', image_url: `data:image/png;base64,IMG${i}AAAA` }] });
    input.push({ role: 'assistant', content: [{ type: 'output_text', text: `答${i}` }] });
  }
  const out = adapter.convertRequest({ model: VL, stream: true, input });
  assert.deepEqual(imageUrls(out), [2, 3, 4, 5].map(i => `data:image/png;base64,IMG${i}AAAA`));
  assert.match(allText(out), /第0轮\s*\[图片\]/, '较早的图换成占位文字（占位文字以 adapters.mjs placeholder 为准）');
  assert.match(allText(out), /第1轮\s*\[图片\]/, '第 2 张较早的图同样换占位');
  assert.match(allText(out), /第0轮/, '文字照常保留');
});

test('#191 P2-1 超大图（base64 超过 5 MB）不发送，写明「图片过大未发送」', async () => {
  const adapter = await companyAdapter();
  const huge = bigImage(5 * 1024 * 1024 + 16);
  const out = adapter.convertRequest({ model: VL, stream: true, input: [{ role: 'user', content: [{ type: 'input_text', text: '看图' }, { type: 'input_image', image_url: huge }, { type: 'input_image', image_url: IMG }] }] });
  assert.deepEqual(imageUrls(out), [IMG]);
  assert.match(allText(out), /图片过大未发送/);
});

test('#191 P2-1 图片总体积不超过预算（16 MB），超出的旧图换占位', async () => {
  const adapter = await companyAdapter();
  const four = 4 * 1024 * 1024;
  const input = [0, 1, 2, 3].map(i => ({ role: 'user', content: [{ type: 'input_text', text: `图${i}` }, { type: 'input_image', image_url: bigImage(four) + i }] }));
  const out = adapter.convertRequest({ model: VL, stream: true, input });
  const total = imageUrls(out).reduce((n, u) => n + u.length, 0);
  assert.ok(total <= 16 * 1024 * 1024, `total ${total}`);
  assert.equal(imageUrls(out).length, 3, '最新的 3 张在预算内，最旧的一张降级');
  assert.ok(imageUrls(out)[2].endsWith('3'), '保留的是最近的');
});

test('#191 P2-3 单条消息分段不超过 32：大量文字段合并、图片段封顶', async () => {
  const adapter = await companyAdapter();
  const content = [];
  for (let i = 0; i < 40; i++) content.push({ type: 'input_text', text: `段${i}` }, { type: 'input_image', image_url: `data:image/png;base64,P${i}AAAA` });
  const out = adapter.convertRequest({ model: VL, stream: true, input: [{ role: 'user', content }] });
  const user = out.messages.find(m => m.role === 'user');
  assert.ok(user.content.length <= 32, `segments ${user.content.length}`);
  assert.ok(l1AcceptsUserContent(user.content));
  assert.ok(user.content.filter(p => p.type === 'image_url').length <= 4);
  assert.match(allText(out), /段0[\s\S]*段39/, '文字一段不丢');
});

test('#191 P2-2 只有输入模态明确含 image 才算能看图（audio/pdf 这类不算）', () => {
  const catalog = require('../core/company-proxy/model-catalog.cjs');
  const entry = (id, input) => ({ modelId: id, name: id, routModels: [{ modelId: id, modelLevel: 'large', input: 1000, output: 100, modalities: JSON.stringify({ input, output: ['text'] }) }] });
  const models = catalog.parseCatalog({ data: [entry('M-Audio', ['text', 'audio']), entry('M-Pdf', ['text', 'pdf']), entry('M-Img', ['text', 'IMAGE']), entry('M-Txt', ['text'])] });
  const byId = Object.fromEntries(models.map(m => [m.id, m.textOnly]));
  assert.deepEqual(byId, { 'M-Audio': true, 'M-Pdf': true, 'M-Img': false, 'M-Txt': true });
});
