'use strict';
// 提示降级批 D 审查 P2：通用报错不带 sessionId（报错条不多出「重启会话」「换模型」按钮）；原因为空时有兜底文案（报错条不会空白）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');

test('批 D：关闭休眠、换场景、引用会话的通用报错不带 sessionId', () => {
  assert.doesNotMatch(src, /showToast\([^\n]*关闭休眠失败[^\n]*'error', \{ sessionId \}\)/);
  assert.equal((src.match(/const alertError = message => showToast\(message, 'error'\);/g) || []).length, 2);
  assert.doesNotMatch(src, /const alertError = message => showToast\(message, 'error', \{ sessionId \}\);/);
});

test('批 D：分屏切换、分屏路由、新建实例失败时原因为空也有兜底文案', () => {
  assert.match(src, /onError: error => showToast\(\(error && error\.message\) \|\| '切换分屏布局失败，布局保持原样；可再试一次。', 'error'\)/);
  assert.match(src, /alert: message => showToast\(message \|\| '分屏操作失败，布局保持原样；可再试一次。', 'error'\)/);
  assert.match(src, /新建 AI Hub 失败：\$\{\(error && error\.message\) \|\| error \|\| '未知原因'\}/);
});

// 批 D 审查 P1-1/P1-2：前台免打扰与批 B D12 同口径——近 2 分钟有键鼠，且（D13）正看着的就是这个网页会话。
test('批 D P1-2：前台免打扰判断人在不在、看的是不是这个会话', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /return powerMonitor\.getSystemIdleTime\(\) < FOREGROUND_ACTIVE_IDLE_SECONDS;/);
  assert.match(main, /const FOREGROUND_ACTIVE_IDLE_SECONDS = 120;/);
  const web = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'web-sessions-ui.js'), 'utf8');
  assert.match(web, /createActivityTracker\(\{ target: document \}\)/);
  assert.match(web, /webActivity\.recentlyActive\(\)\s*&& !panel\.hidden && shownId === done\.id/);
  assert.match(web, /if \(done\?\.notify && !viewingIt\)/);
  const { ACTIVITY_IDLE_MS } = require('../renderer/viewing-state');
  assert.equal(ACTIVITY_IDLE_MS, 120000, '与主进程 120 秒同口径');
});

test('批 D P2-1：分支群聊防连点', () => {
  const src2 = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'groupchat-fork-ui.js'), 'utf8');
  assert.match(src2, /if \(forkingMeetings\.has\(meetingId\)\) \{ say\('这个群聊正在分支，请稍候…'\); return; \}/);
  assert.match(src2, /finally \{ forkingMeetings\.delete\(meetingId\); \}/);
});
