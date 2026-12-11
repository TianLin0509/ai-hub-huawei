'use strict';
// #1084：超长深层路径只靠跨目录子序列命中时，打分不能变负被当成不匹配。
const test = require('node:test');
const assert = require('node:assert/strict');
const { scorePathEntry } = require('../core/preview-path-search');

const deep = Array.from({ length: 16 }, (_, i) => `workspace_segment_${i}`).join('/') + '/alpha_beta_gamma.js';

test('16 层深路径跨目录子序列命中仍返回非负分', () => {
  const entry = { name: 'alpha_beta_gamma.js', relativePath: deep, isDirectory: false };
  assert.ok(deep.length > 300);
  assert.ok(scorePathEntry(entry, 'segment15abg') >= 0);
});

test('深层目录条目跨首尾目录命中同样保留', () => {
  const dir = deep.replace(/\/alpha_beta_gamma\.js$/, '/zeta_final');
  const entry = { name: 'zeta_final', relativePath: dir, isDirectory: true };
  assert.ok(scorePathEntry(entry, 'w0zf') >= 0);
});

test('不匹配仍返回 -1，短路径命中排在深路径之前', () => {
  const entry = { name: 'alpha_beta_gamma.js', relativePath: deep, isDirectory: false };
  assert.equal(scorePathEntry(entry, 'zzzqqq'), -1);
  const shallow = { name: 'alpha_beta_gamma.js', relativePath: 'src/workspace_segment_15/alpha_beta_gamma.js', isDirectory: false };
  assert.ok(scorePathEntry(shallow, 'segment15abg') > scorePathEntry(entry, 'segment15abg'));
});
