'use strict';
// 2026-12-30：型号回执核对。同一型号的不同写法要认得；不同版本、不同规格、另一个日期仍判不一致。
const test = require('node:test');
const assert = require('node:assert/strict');
const { compareReply } = require('../core/company-proxy/reply-model.cjs');

test('同一型号：带短横线日期、WX 线路名、目录构建戳', async () => {
  for (const [asked, got] of [['gpt-4o', 'gpt-4o-2024-08-06'], ['deepseek-v3', 'deepseek-v3-2025-03-24'], ['GLM-5.2-WX', 'Glm-5.2'], ['GLM-5.2-WX-Auto', 'Glm-5.2'],
    ['gpt-4o-2024-08-06', 'gpt-4o-20240806'], ['maas-glm-5-3-260814', 'Glm-5.3'], ['deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash']]) assert.equal(compareReply(asked, got), 'match', `${asked} ← ${got}`);
  const { sameUpstreamModel } = await import('../core/company-proxy/responses-converter.mjs');
  assert.equal(sameUpstreamModel('GLM-5.2-WX', 'Glm-5.2'.toLowerCase()), true);
  assert.equal(sameUpstreamModel('gpt-4o', 'gpt-4o-2024-08-06'), true);
});

test('不是同一个：版本、规格、日期不同', () => {
  for (const [asked, got] of [['GLM-5.2-WX', 'Glm-5.3'], ['maas-glm-5-3-260814', 'Glm-5.2'], ['deepseek-v4.1-flash-1017', 'deepseek-v4.1-pro'],
    ['maas-glm-5-3-260814', 'glm-5-3-261017'], ['deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214'], ['deepseek-v3-2025-03-24', 'deepseek-v3-2024-12-26']]) assert.equal(compareReply(asked, got), 'mismatch', `${asked} ← ${got}`);
  for (const [asked, got] of [['gpt-4o-2024-05-13', 'gpt-4o-2024-08-06'], ['deepseek-v4.1-flash-1017', 'deepseek-v4-flash'], ['gpt-4o', 'gpt-4o-mini-2024-07-18'], ['qwen3-2507', 'qwen3'], ['gpt-4o', 'gpt-4o-2024-13-45']]) assert.notEqual(compareReply(asked, got), 'match', `${asked} ← ${got}`);
});
