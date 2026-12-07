'use strict';
// 深色 / 冷杉看不清（RSI r6 排 7，#576 / 群反馈「重命名看不清字」）：静态守住三处根因，真实界面对比度见 tests/e2e-r6y2-dark-readability-cdp.js。
// ① 重命名框文字色取了全仓没定义的 --fg-primary，兜底深灰在深底上对比度只有 1.3；
// ② 会话里的模型选择列表底色用 --session-waiting，冷杉下是 12% 透明的蓝，后面的文字透上来压住选项；
// ③ 按钮形的选项带系统按钮灰底，深色下对比度 3.9。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const renderer = path.join(__dirname, '..', 'renderer');

function cssFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(d => d.isDirectory() ? (d.name === 'vendor' ? [] : cssFiles(path.join(dir, d.name))) : d.name.endsWith('.css') ? [path.join(dir, d.name)] : []);
}
const all = cssFiles(renderer).map(f => ({ f, s: fs.readFileSync(f, 'utf8') }));
const defined = new Set(all.flatMap(({ s }) => [...s.matchAll(/(--[\w-]+)\s*:/g)].map(m => m[1])));
const rulesOf = (file, selector) => {
  const s = fs.readFileSync(path.join(renderer, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  return [...s.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m => m[1].includes(selector)).map(m => ({ sel: m[1].trim(), body: m[2] }));
};

test('重命名框：所有颜色都取已定义的主题变量，不靠写死的兜底色', () => {
  const rules = [...rulesOf('styles/sidebar-v2.css', '.hub-name-')];
  assert.ok(rules.length >= 5);
  for (const { sel, body } of rules) {
    for (const [, name] of body.matchAll(/var\((--[\w-]+)/g)) assert.ok(defined.has(name), `${sel} 用了没定义的 ${name}`);
    assert.equal(/#[0-9a-f]{3,8}\b/i.test(body), false, `${sel} 不写死十六进制颜色`);
  }
});

test('任何样式都不再引用没定义的 --fg-primary', () => {
  const hits = all.filter(({ s }) => s.includes('var(--fg-primary')).map(({ f }) => path.relative(renderer, f));
  assert.deepEqual(hits, []);
});

test('#576 模型选择列表：浮层用不透明的 --surface-overlay，悬停用 --surface-hover；按钮形选项去掉系统灰底', () => {
  const menu = rulesOf('styles/account-config-preview.css', '.model-picker-menu').find(r => r.sel === '.model-picker-menu');
  assert.match(menu.body, /background:\s*var\(--surface-overlay\)/);
  const hover = rulesOf('styles/account-config-preview.css', '.model-picker-item:hover').find(r => r.sel === '.model-picker-item:hover');
  assert.match(hover.body, /background:\s*var\(--surface-hover\)/);
  const btn = rulesOf('styles/account-config-preview.css', 'button.model-picker-item').find(r => r.sel.startsWith(':where('));
  assert.match(btn.body, /background:\s*transparent/);
  assert.match(btn.body, /border:\s*0/);
});
