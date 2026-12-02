'use strict';
// 2026-12-02「绝不没有响应」：进度条显示已用时间；同一组件再点安装等同一次的结果，不误报失败。
const test = require('node:test');
const assert = require('node:assert');
const view = require('../renderer/download-progress-view');

test('进度条：进行中带 startedAt 显示已用时间，完成后不显示', () => {
  const now = 1_000_000;
  assert.equal(view.fmtElapsed(5_000), '已用 5 秒');
  assert.equal(view.fmtElapsed(65_000), '已用 1 分 05 秒');
  assert.equal(view.view({ phase: 'installing', startedAt: now - 42_000 }, { now }).elapsed, '已用 42 秒');
  assert.equal(view.view({ phase: 'done', startedAt: now - 42_000 }, { now }).elapsed, '');
  assert.equal(view.view({ phase: 'installing' }, { now }).elapsed, '');
  assert.match(view.html({ phase: 'installing', message: '正在静默安装…', startedAt: Date.now() - 3000 }), /dlp-elapsed"> · 已用 3 秒/);
});
