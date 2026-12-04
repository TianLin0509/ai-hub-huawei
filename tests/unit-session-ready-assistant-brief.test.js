'use strict';
// Issue #121：公司助理的简报会话回答完成后，不再按「回答已完成」弹系统通知（正文是给程序读的 JSON）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { isDesktopNotificationReady } = require('../renderer/session-ready-notifier');
const { TITLES } = require('../core/company-assistant/session-titles');

const ready = extra => ({
  id: 's1', kind: 'codeagent', title: 'x', status: 'idle', unreadCount: 1,
  attentionState: 'reply-ready', runtimeState: 'completed', lastCompletedAt: Date.now(), ...extra,
});

test('简报会话（公司助理 · 简报）完成后不弹通知；普通会话、助理问答照旧', () => {
  assert.equal(isDesktopNotificationReady(ready({})), true, '夹具本身是「已完成、该弹」的状态');
  assert.equal(isDesktopNotificationReady(ready({ purpose: 'company-assistant', title: TITLES.brief })), false);
  assert.equal(isDesktopNotificationReady(ready({ purpose: 'company-assistant', title: TITLES.desk })), true, '助理问答照旧提醒');
  assert.equal(isDesktopNotificationReady(ready({ title: TITLES.brief })), true, '只认公司助理的简报会话，别的会话同名不受影响');
});

test('服务端建会话用的标题与渲染端认的是同一份', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'core', 'company-assistant', 'service.js'), 'utf8');
  assert.match(src, /const \{ TITLES \} = require\('\.\/session-titles'\);/);
  assert.equal(TITLES.brief, '公司助理 · 简报');
});
