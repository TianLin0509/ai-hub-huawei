'use strict';
// 说明书和功能大全写的「在哪一类」要和左侧功能栏实际分组一致（2026-12-25）：改了分组没改说明书，用户照着找会找不到。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const { CATS } = require('../renderer/rail-categories');
const index = require('../core/help-ask/feature-index.json');

test('功能大全里每个左侧入口写的位置，和功能栏的分组一致', () => {
  const place = new Map();
  for (const c of CATS) for (const id of c.items) place.set('#' + id, `左侧「${c.name}」`);
  for (const id of ['btn-profile', 'btn-rail-accounts', 'btn-theme', 'btn-options']) place.set('#' + id, '左下角头像菜单');
  const pages = index.items.filter(i => i.kind === 'page' && i.steps.length === 1 && !i.where.startsWith('设置 → ')); // 「主题」写的是设置里的位置
  assert.ok(pages.length >= 13, String(pages.length));
  for (const p of pages) {
    const want = place.get(p.steps[0].click);
    assert.ok(want, `${p.name}（${p.steps[0].click}）不在任何一类`);
    assert.equal(p.where.split('→')[0], want, p.name);
  }
});

test('说明书写清怎么切回原来的侧栏、怎么换回来，不再让人去「左侧导航」找', () => {
  for (const file of ['manual-member.md', 'manual-public.md']) {
    const full = path.join(ROOT, 'core/help-ask', file);
    if (!fs.existsSync(full)) continue; // 公开版不带成员版说明书
    const text = fs.readFileSync(full, 'utf8');
    assert.match(text, /左下角头像 →「切回原来的侧栏」/);
    assert.match(text, /「左侧功能归成 6 类」/);
    assert.ok(!/（左侧导航）/.test(text), file);
  }
});
