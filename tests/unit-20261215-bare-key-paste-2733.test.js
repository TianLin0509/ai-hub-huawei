'use strict';
// #2733：启动中心「添加来源」界面写「只有一串 Key？直接粘进来就行」，但不带 sk- 前缀、没有 key: 标签的裸 Key 报「未识别到 API Key」。
const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePastedSource } = require('../renderer/launch-f1-paste');

const BARE = ['Ab3dE5fG7hI9jK1lM3nO5', 'pQ7rS9tU1vW3xY5zA7bC9dE1f'].join(''); // 假 key，运行时拼接（防公开审计误报）
const HEX = ['0a1b2c3d4e5f6a7b', '8c9d0e1f2a3b4c5d'].join('');
const codes = r => r.problems.map(p => p.code);
const OPT = { defaultHost: 'gw.example' };

test('只粘一串不带 sk- 的 Key 也能识别', () => {
  for (const k of [BARE, HEX, `\n  ${BARE}  \n`, `"${BARE}"`]) {
    const r = parsePastedSource(k, OPT);
    assert.equal(r.key, k.trim().replace(/"/g, ''), k);
    assert.ok(!codes(r).includes('no_key'), k);
    assert.equal(r.kind, null, '没写地址、又不是 sk- 开头：不再默认当部门网关（12-16 需求，见 unit-20261216-bare-key-need-url-2733）');
  }
});

test('自建地址 + 裸 Key 两行：识别 Key、判自建', () => {
  for (const text of [`https://maas.team.example/v1\n${BARE}`, `地址：https://maas.team.example/v1\n${BARE}`, `${BARE} https://maas.team.example/v1`]) {
    const r = parsePastedSource(text, OPT);
    assert.equal(r.key, BARE, text);
    assert.equal(r.url, 'https://maas.team.example/v1');
    assert.equal(r.kind, 'own');
  }
});

test('普通文字、地址、路径、域名不当成 Key', () => {
  for (const text of [
    '部门 API 已开通，地址稍后发',
    '文档 https://wiki.team.example/page/123',
    'https://maas.team.example/v1',
    'C:\\Users\\example-user\\Documents\\config2024.json',
    '/home/someone/projects/model-server-2024/config',
    'api-gateway-2024.models.team.example',
    'pleaseCheckTheDocumentation',
    `${BARE} ${HEX}`,
    `请用这个 ${BARE}`,
  ]) {
    const r = parsePastedSource(text, OPT);
    assert.equal(r.key, '', text);
    assert.ok(codes(r).includes('no_key'), text);
  }
});

test('审查 r1：单贴模型名、单贴模型配置赋值仍识别为模型、提示缺 Key', () => {
  for (const [text, model] of [
    ['claude-3-5-sonnet-20241022', 'claude-3-5-sonnet-20241022'],
    ['OPENAI_MODEL=gpt-4o-2024-08-06', 'gpt-4o-2024-08-06'],
    ['https://maas.team.example/v1\nQwen3-Coder-480B-A35B-Instruct', 'Qwen3-Coder-480B-A35B-Instruct'],
    ['SOME_SETTING=abc123def456ghi789jkl0', ''],
  ]) {
    const r = parsePastedSource(text, OPT);
    assert.equal(r.key, '', text);
    assert.ok(codes(r).includes('no_key'), text);
    if (model) assert.equal(r.model, model, text);
  }
  // 末尾带 = 填充的裸 Key 仍认
  const padded = ['QWxhZGRpbjpvcGVuIHNlc2FtZTEyMzQ1Njc4OTA', '='].join('');
  assert.equal(parsePastedSource(padded, OPT).key, padded);
});

test('审查 r2：打码的裸 Key 按打码提示；地址环境变量 + 裸 Key 能识别；模型名与非 Key 赋值仍排除', () => {
  for (const text of ['Ab3dE5fG7hI9...12345678', 'Ab3dE5fG7hI9…12345678', 'Ab3dE5fG7hI9***12345678',
    // 审查 r3：末尾打码（省略号在最后）也按打码提示，不能清掉尾部标点后当成可用 Key
    'Ab3dE5fG7hI9KlMnOpQr1234...', 'Ab3dE5fG7hI9KlMnOpQr1234…', '"Ab3dE5fG7hI9KlMnOpQr1234...",', 'Ab3dE5fG7hI9KlMnOpQr1234***']) {
    const r = parsePastedSource(text, OPT);
    assert.equal(r.key, '', text);
    assert.ok(codes(r).includes('key_masked'), text);
  }
  for (const text of [`OPENAI_BASE_URL=https://maas.team.example/v1\n${BARE}`, `base_url = https://maas.team.example/v1\n${BARE}`,
    `"OPENAI_BASE_URL": "https://maas.team.example/v1",\n${BARE}`, `地址：maas.team.example/v1\n${BARE}`]) {
    const r = parsePastedSource(text, OPT);
    assert.equal(r.key, BARE, text);
    assert.equal(r.url, 'https://maas.team.example/v1', text);
    assert.equal(r.kind, 'own', text);
  }
  for (const text of ['OPENAI_MODEL=GLM-5.2-WX', 'ANTHROPIC_MODEL=claude-3-7-sonnet', 'claude-sonnet-4-5-20250929', 'Qwen2.5-Coder-32B-Instruct',
    'DeepSeek-V3-0324-FP8', 'FOO_BAR=abc123def456ghi789jkl', `https://maas.team.example/v1\nclaude-sonnet-4-5-20250929`]) {
    const r = parsePastedSource(text, OPT);
    assert.equal(r.key, '', text);
    assert.ok(codes(r).includes('no_key'), text);
  }
});
