'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sidebarRelativeTime } = require('../renderer/sidebar-relative-time');

const now = 10 * 86400000;
test('default labels stay compact and unchanged outside the company shell', () => {
  assert.equal(sidebarRelativeTime(now - 10000, now, { chinese: false }), 'NOW');
  assert.equal(sidebarRelativeTime(now - 5 * 60000, now, { chinese: false }), '5M');
  assert.equal(sidebarRelativeTime(now - 3 * 3600000, now, { chinese: false }), '3H');
  assert.equal(sidebarRelativeTime(now - 2 * 86400000, now, { chinese: false }), '2D');
  assert.equal(sidebarRelativeTime(0, now), '—');
});

test('company shell labels use Chinese words (刚刚 / 12 分 / 3 小时 / 昨天 / 4 天 / 月/日)', () => {
  const noon = new Date(2026, 11, 10, 12, 0, 0).getTime();
  assert.equal(sidebarRelativeTime(noon - 10000, noon, { chinese: true }), '刚刚');
  assert.equal(sidebarRelativeTime(noon - 5 * 60000, noon, { chinese: true }), '5 分');
  assert.equal(sidebarRelativeTime(noon - 3 * 3600000, noon, { chinese: true }), '3 小时');
  assert.equal(sidebarRelativeTime(new Date(2026, 11, 9, 23, 0).getTime(), noon, { chinese: true }), '昨天', '按日历日：昨晚的写昨天');
  assert.equal(sidebarRelativeTime(new Date(2026, 11, 6, 9, 0).getTime(), noon, { chinese: true }), '4 天');
  assert.equal(sidebarRelativeTime(new Date(2026, 10, 28, 9, 0).getTime(), noon, { chinese: true }), '11/28');
});

test('without a document the helper falls back to the compact labels', () => {
  assert.equal(sidebarRelativeTime(now - 10000, now), 'NOW');
});
