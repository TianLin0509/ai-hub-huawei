'use strict';
// Issue #210（v5.6.233）：「在已有会话增加群聊时，不同职责无法下滑选择」。
// 根因：群聊外壳是 auto 行的网格，成员栏（群成员 + 展开的临时职责帽）一高就把整行撑出外壳，
// 被外层 overflow:hidden 裁掉，成员栏自己又不能滚动；窗口矮（1440×768）时后几顶职责帽看不到也选不到。
// 真实界面验收见 tests/e2e-20261208-duty-hats-scroll-cdp.js（--height=768 修前失败、修后通过）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'meeting-room-chat-flow.css'), 'utf8');
const rule = selector => {
  const re = new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
  const m = re.exec(css);
  assert.ok(m, `missing rule ${selector}`);
  return m[2].replace(/\/\*[\s\S]*?\*\//g, '');
};

test('#210: group chat shell pins its row to the shell height so the member column cannot overflow it', () => {
  const shell = rule('.mr-gc-shell');
  assert.match(shell, /grid-template-rows:\s*minmax\(0,\s*1fr\)/);
  assert.match(shell, /height:\s*100%/);
});

test('#210: member column (members + duty hats) scrolls on its own when taller than the window', () => {
  const side = rule('.mr-gc-side');
  assert.match(side, /overflow-y:\s*auto/);
  assert.match(side, /min-height:\s*0/);
  assert.match(side, /overscroll-behavior:\s*contain/, '滚到底不带动外层');
  // 折叠成员栏的规则仍在（不改变默认体验）
  assert.match(rule('.mr-gc-shell.side-collapsed .mr-gc-side'), /display:\s*none/);
});

test('#210: picking a duty hat re-renders the panel but keeps the member column scroll position', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-room.js'), 'utf8');
  const capture = src.slice(src.indexOf('function _captureGroupChatScroll('), src.indexOf('function _restoreGroupChatScroll('));
  const restore = src.slice(src.indexOf('function _restoreGroupChatScroll('), src.indexOf('function _scrollMeetingContentToBottom('));
  assert.match(capture, /sideScrollTop:\s*side \? side\.scrollTop : 0/);
  assert.match(restore, /side\.scrollTop = snapshot\.sideScrollTop/);
  // 选职责帽走 refreshGroupChatPanel，它在重绘前后做 capture / restore
  const handler = src.slice(src.indexOf('async function _handleDutyHatChange('), src.indexOf('function _memberRemoveErrorText('));
  assert.match(handler, /refreshGroupChatPanel\(refreshedMeeting\)/);
});
