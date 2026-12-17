'use strict';
// 启动中心 F1 · 连接管理「添加来源」粘贴示例（2026-12-10）：
// 每个示例经真实识别函数得到预期的地址、Key、模型；中英两版结果一致；示例里只有假数据，没有真实域名或像真 Key 的串。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EXAMPLES, describeExample, exampleText } = require('../renderer/launch-f1-paste-examples');
const { DEFAULT_BASE_URL } = require('../core/api-gateway');

const GW_HOST = new URL(DEFAULT_BASE_URL).host;
const EXPECT = {
  notice: { keyMasked: 'sk-…1234', url: '', model: 'glm-4.6', kind: null },
  key: { keyMasked: 'sk-…5678', url: '', model: '', kind: null },
  env: { keyMasked: 'sk-…9abc', url: 'https://api.example.com/v1', model: 'qwen3-coder-plus', kind: 'own' },
  curl: { keyMasked: 'sk-…def0', url: 'https://api.example.com/v1', model: 'deepseek-chat', kind: 'own' },
};

test('四类示例齐全：部门通知、只有 Key、环境变量、curl', () => {
  assert.deepEqual(EXAMPLES.map(e => e.id), ['notice', 'key', 'env', 'curl']);
});

for (const lang of ['zh', 'en']) {
  for (const [id, want] of Object.entries(EXPECT)) {
    test(`示例 ${id}（${lang}）经真实识别函数得到预期结果`, () => {
      const d = describeExample(id, { lang, defaultHost: GW_HOST });
      assert.equal(d.keyMasked, want.keyMasked);
      assert.ok(d.key.startsWith('sk-x'));
      assert.equal(d.url, want.url);
      assert.equal(d.model, want.model);
      assert.equal(d.kind, want.kind);
      assert.deepEqual(d.problems.map(p => p.code), want.url ? [] : ['need_url']);
    });
  }
}

test('示例只有假数据：地址只用 example.com，不含部门网关域名，Key 低于公开版扫描门槛', () => {
  const PROVIDER_KEY = /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b/; // 与 scripts/audit-public.js 的 provider key 规则一致
  const src = fs.readFileSync(path.join(__dirname, '../renderer/launch-f1-paste-examples.js'), 'utf8');
  assert.ok(!src.toLowerCase().includes(GW_HOST.toLowerCase()), '示例源码含部门网关域名');
  assert.doesNotMatch(src, PROVIDER_KEY);
  for (const e of EXAMPLES) {
    for (const lang of ['zh', 'en']) {
      const text = exampleText(e, lang);
      assert.ok(!text.toLowerCase().includes(GW_HOST.toLowerCase()));
      assert.doesNotMatch(text, PROVIDER_KEY);
      for (const m of text.matchAll(/https?:\/\/([^/\s"']+)/g)) assert.match(m[1], /(^|\.)example\.com$/, `非示例域名：${m[1]}`);
      for (const k of text.match(/\bsk-[A-Za-z0-9_-]+/g) || []) {
        assert.match(k, /^sk-x+[0-9a-f]{4}$/, `不像占位的 Key：${k}`);
        // 复审 P2-1：sk- 后正好 12 位——够识别下限，又低于仓库里密钥识别 / 脱敏规则的 16、20、24 位门槛
        assert.equal(k.length - 3, 12, `示例 Key 长度：${k}`);
      }
      assert.doesNotMatch(text, /\bsk-[A-Za-z0-9_-]{16,}/); // secret-guard 等 ≥16 位规则
      assert.doesNotMatch(text, /\bsk-[A-Za-z0-9_-]{20,200}\b/); // api-gateway-detect
    }
  }
});

test('未知示例返回 null', () => {
  assert.equal(describeExample('nope'), null);
});
