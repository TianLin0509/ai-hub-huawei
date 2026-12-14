'use strict';
// #1158 会议室提交失败后的重试：最多 5 次、间隔不少于 500 毫秒。Hub 设置页与组件 hub_control.py 同一范围；越界保存收回到边界，不报错。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { clampRetry } = require('../renderer/company-rooms-page');

const root = path.resolve(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'renderer/company-rooms-page.js'), 'utf8');
const adapter = fs.readFileSync(path.join(root, 'core/company-assistant/room-component/hub_control.py'), 'utf8');

test('越界值收回到边界，范围内不变', () => {
  assert.deepEqual(clampRetry({ 重试间隔毫秒: 50, 最大重试次数: 30, 提前填表秒数: 60 }), { 重试间隔毫秒: 500, 最大重试次数: 5, 提前填表秒数: 60 });
  assert.deepEqual(clampRetry({ 重试间隔毫秒: 9999, 最大重试次数: 0 }), { 重试间隔毫秒: 3000, 最大重试次数: 1 });
  assert.deepEqual(clampRetry({ 重试间隔毫秒: 800, 最大重试次数: 3 }), { 重试间隔毫秒: 800, 最大重试次数: 3 });
  assert.deepEqual(clampRetry({ 重试间隔毫秒: '', 最大重试次数: 'x' }), { 重试间隔毫秒: 500, 最大重试次数: 5 });
  assert.deepEqual(clampRetry({ 开放时间: '12:00:00' }), { 开放时间: '12:00:00' });
});

test('设置页默认值、输入范围与组件一致', () => {
  assert.match(page, /最大重试次数: 5, 重试间隔毫秒: 500,/);
  assert.match(page, /'整点连点次数', 'number', 'min="1" max="5"'/);
  assert.match(page, /'连点间隔毫秒', 'number', 'min="500" max="3000"/);
  assert.match(page, /最多 5 次 \/ 间隔不少于 500 毫秒/);
  assert.match(adapter, /RETRY_LIMITS = \{'最大重试次数': \(1, 5\), '重试间隔毫秒': \(500, 3000\)\}/);
  assert.match(page, /RETRY_LIMITS = \{ 最大重试次数: \[1, 5\], 重试间隔毫秒: \[500, 3000\] \}/);
});
