'use strict';
// 说明书和功能大全写的入口位置要和默认「精简侧栏」一致（2026-12-25）：改了侧栏默认样式没改说明书，用户照着找会找不到。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const { DEFAULT_PINS } = require('../renderer/rail-mode');
const index = require('../core/help-ask/feature-index.json');

test('功能大全里每个左侧入口写的位置，与默认精简侧栏一致', () => {
  const pinned = new Set(['btn-home', ...DEFAULT_PINS]);
  const bottom = new Set(['btn-profile', 'btn-rail-accounts', 'btn-options']);
  const pages = index.items.filter(i => i.kind === 'page' && i.steps.length === 1 && !i.where.startsWith('设置 → '));
  assert.ok(pages.length >= 13, String(pages.length));
  for (const p of pages) {
    const id = p.steps[0].click.replace(/^#/, '');
    const want = pinned.has(id) ? '左侧栏' : bottom.has(id) ? '左侧栏底部' : '左侧「更多」（可固定）';
    assert.equal(p.where, want, p.name);
  }
});

test('说明书写清默认精简侧栏、如何固定到左侧以及如何切回完整侧栏或 6 大类', () => {
  for (const file of ['manual-member.md', 'manual-public.md']) {
    const full = path.join(ROOT, 'core/help-ask', file);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    assert.match(text, /固定的会放到左侧栏/);
    assert.match(text, /用回完整侧栏/);
    assert.match(text, /设置 → 界面与侧栏 → 侧栏与主页 →「左侧功能栏」/);
    assert.match(text, /6 大类分组/);
    assert.ok(!/（左侧导航）/.test(text), file);
  }
});
