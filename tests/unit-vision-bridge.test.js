'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const bridge = require('../core/vision-bridge');

test('普通会话不再调用其它模型转述，不改写用户消息', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.equal(main.includes('vision-bridge-prompt'), false);
  assert.equal(bridge.prepare, undefined);
});

test('网关不允许向公司外地址送图', () => {
  assert.equal(bridge.intranetUrl('https://10.9.8.7/v1'), true);
  assert.equal(bridge.intranetUrl('https://example.org/v1'), false);
  assert.equal(bridge.intranetUrl('file:///x'), false);
});

test('adapter: ordinary chat requests still turn images into placeholder text', async () => {
  const { createDshAdapter } = await import('../core/company-proxy/adapters.mjs');
  const content = [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }];
  const plain = createDshAdapter({ defaultModel: 'GLM-5.2-WX', resolve: x => x }).convertRequest({ model: 'GLM-5.3', messages: [{ role: 'user', content }] });
  assert.equal(typeof plain.messages[0].content, 'string');
  assert.match(plain.messages[0].content, /\[图片\]/);
  assert.doesNotMatch(plain.messages[0].content, /只支持文本|未转发/, '2026-12-11：占位中性，不写「只支持文本」');
  const vision = createDshAdapter({ defaultModel: 'GLM-5.2-WX', resolve: x => x, keepImages: () => true }).convertRequest({ model: 'X-VL', messages: [{ role: 'user', content }] });
  assert.deepEqual(vision.messages[0].content, [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }]);
});

test('adapter: vision requests never forward remote image URLs', async () => {
  const { createDshAdapter } = await import('../core/company-proxy/adapters.mjs');
  const out = createDshAdapter({ defaultModel: 'm', resolve: x => x, keepImages: () => true })
    .convertRequest({ model: 'X-VL', messages: [{ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] });
  assert.equal(typeof out.messages[0].content, 'string');
  assert.doesNotMatch(out.messages[0].content, /example\.com/);
});

test('server: VL names allowed outside the catalog', async () => {
  const { VISION_TAG, VISION_MODEL } = await import('../core/company-proxy/server.mjs');
  assert.ok(VISION_TAG.test('feature-vision'));
  assert.ok(!VISION_TAG.test('feature-text'));
  assert.ok(!VISION_TAG.test('hub-session-1'));
  assert.ok(VISION_MODEL.test('Qwen3.6-27B-CodeAgent-VL'));
  assert.ok(!VISION_MODEL.test('GLM-5.3'));
  assert.ok(!VISION_MODEL.test('deepseek-v4.1-flash-1017'));
  // 复审 P2-1：标识只认 feature-vision 与探针，非对话的 VL 名字（向量、生图）不放行。
  assert.ok(VISION_TAG.test('feature-vision-probe'));
  assert.ok(!VISION_TAG.test('feature-visionx'));
  assert.ok(!VISION_TAG.test('feature-vision-anything'));
  assert.ok(!VISION_MODEL.test('qwen3-vl-embedding-8b'));
  assert.ok(!VISION_MODEL.test('Qwen-VL-image-gen'));
});

test('P1-3: feature-runtime client reports the real status from x-company-proxy-status', async () => {
  const client = require('../core/feature-runtime/client');
  const saved = { ...client.deps };
  client.configure({ fetchImpl: async () => ({ ok: false, status: 400, headers: { get: h => (h === 'x-company-proxy-status' ? '503' : null) }, text: async () => '{"error":{"message":"上游忙"}}' }) });
  try {
    await assert.rejects(client.chat({ baseURL: 'http://127.0.0.1:1/v1', key: 'k', model: 'm', messages: [{ role: 'user', content: 'x' }] }), e => e.status === 503);
  } finally { client.configure(saved); }
});

test('P1-4: pool->personal fallback caused by the vision request shows no "switched to personal account" banner', () => {
  const { NOTICE } = require('../main/company-proxy-service');
  const ev = { type: 'fallback_personal', reason: 'model', model: 'Qwen3.6-27B-CodeAgent-VL' };
  assert.equal(NOTICE.fallback_personal({ ...ev, session: 'feature-vision' }) || '', '');
  assert.equal(NOTICE.fallback_personal({ ...ev, session: 'feature-vision-probe' }) || '', '');
  assert.match(NOTICE.fallback_personal({ ...ev, session: 'hub-1' }), /个人 CodeAgent 账号/);
});
