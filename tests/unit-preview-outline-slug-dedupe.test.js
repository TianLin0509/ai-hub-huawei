'use strict';
// 预览大纲锚点：带后缀的锚点也要查重登记，「Foo / Foo 1 / Foo」不能生成两个 foo-1（Issue #970）。
const test = require('node:test'), assert = require('node:assert/strict');
const { createHeadingSlug } = require('../renderer/preview-outline');

const slugs = list => { const used = new Map(); return list.map(t => createHeadingSlug(t, used)); };
const unique = arr => new Set(arr).size === arr.length;

test('Foo / Foo 1 / Foo：三个锚点互不相同', () => {
  const out = slugs(['Foo', 'Foo 1', 'Foo']);
  assert.ok(unique(out), out.join(','));
  assert.deepEqual(out, ['foo', 'foo-1', 'foo-2']);
});

test('中文标题同样不撞；先出现带后缀的再出现同名也不撞', () => {
  assert.ok(unique(slugs(['步骤', '步骤 1', '步骤'])));
  const out = slugs(['Foo', 'Foo', 'Foo 1', 'Foo 1']);
  assert.ok(unique(out), out.join(','));
});

test('原有行为：首次用原名，重复依次加 -1、-2；空标题落到 section', () => {
  assert.deepEqual(slugs(['A', 'A', 'A', '']), ['a', 'a-1', 'a-2', 'section']);
});
