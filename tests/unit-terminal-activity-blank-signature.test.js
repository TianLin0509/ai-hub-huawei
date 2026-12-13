'use strict';
// 后台普通 Shell 清屏或进出全屏程序后，画面里暂时没有提示符（签名为空）：
// 不应记未读、不应前移最近活动时间，也不应清掉已读基线（Issue #2387）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTerminalActivityMonitor } = require('../renderer/terminal-activity-monitor.js');

function setup(lines) {
  const screen = { lines };
  const terminal = { buffer: { active: {
    get length() { return screen.lines.length; },
    getLine: i => ({ translateToString: () => screen.lines[i] }),
  } } };
  const session = {
    id: 's1', kind: 'powershell', status: 'idle',
    lastOutputPreview: 'npm run dev', readSignature: 'npm run dev',
    unreadCount: 0, lastMessageTime: 1000,
  };
  const sessions = new Map([['s1', session]]);
  const terminalCache = new Map([['s1', { opened: true, terminal }]]);
  const monitor = createTerminalActivityMonitor({
    sessions, terminalCache,
    getActiveSessionId: () => 'other',
    renderSessionList() {}, schedulePersist() {}, updateStreamingIndicator() {},
    hasSemanticCardWorking: () => false, hasSemanticWorking: () => false,
  });
  return { monitor, session, screen };
}

test('清屏后画面无提示符：不记未读、不改已读基线和活动时间', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const { monitor, session } = setup([]);
  monitor.onTerminalOutput('s1', 300);
  t.mock.timers.tick(2100);
  assert.equal(session.unreadCount, 0);
  assert.equal(session.readSignature, 'npm run dev');
  assert.equal(session.lastMessageTime, 1000);
});

test('进出全屏程序：退出后旧提示符复现也不重复计数', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const { monitor, session, screen } = setup(['Full-screen view']);
  monitor.onTerminalOutput('s1', 300);
  t.mock.timers.tick(2100);
  screen.lines = ['> npm run dev', 'ready in 300 ms'];
  monitor.onTerminalOutput('s1', 300);
  t.mock.timers.tick(2100);
  assert.equal(session.unreadCount, 0);
  assert.equal(session.readSignature, 'npm run dev');
});

test('对照：出现新提示符照常 +1 并更新基线', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const { monitor, session } = setup(['> npm run dev', 'done', '> git status']);
  monitor.onTerminalOutput('s1', 300);
  t.mock.timers.tick(2100);
  assert.equal(session.unreadCount, 1);
  assert.equal(session.readSignature, 'git status');
  assert.equal(session.lastMessageTime, 102100);
});
