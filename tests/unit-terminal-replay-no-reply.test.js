'use strict';
// 回灌终端历史快照时不把 xterm 对旧查询的回答写回 CLI（2026-12-06 压测：界面重新载入后，下一句提示词前面多出
// 「ESC[?1;2c」——快照里的 DA1 查询被 xterm 再答一遍写进了 CLI 输入框；真 Claude 收到这个 ESC 还可能打断正在跑的一轮）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isTerminalProtocolReply } = require('../renderer/terminal-input-controller');

const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');

test('回灌快照期间置标记，结束（含出错）一定复位', () => {
  assert.match(src, /cached\._replayingSnapshot = true;\r?\n  try \{ await replayTerminalSnapshot\(cached, snapshot\); \} finally \{ cached\._replayingSnapshot = false; \}/);
});

test('终端输入：回灌期间只丢协议应答，普通按键照常发', () => {
  const body = /terminal\.onData\(\(data\) => \{([\s\S]*?)\n  \}\);/.exec(src);
  assert.ok(body);
  assert.match(body[1], /if \(terminalCache\.get\(sessionId\)\?\._replayingSnapshot && isTerminalProtocolReply\(data\)\) return;/);
  assert.ok(body[1].indexOf('_replayingSnapshot') < body[1].indexOf("ipcRenderer.send('terminal-input'"));
  assert.equal(isTerminalProtocolReply('\x1b[?1;2c'), true);
  assert.equal(isTerminalProtocolReply('\x1b[12;1R'), true);
  assert.equal(isTerminalProtocolReply('[?2004;1$y'), true, 'DECRQM 私有模式应答');
  assert.equal(isTerminalProtocolReply('[4;2$y'), true, 'DECRQM ANSI 模式应答');
  assert.equal(isTerminalProtocolReply('[0n'), true, 'DSR 状态应答');
  assert.equal(isTerminalProtocolReply('a'), false);
  assert.equal(isTerminalProtocolReply('[A'), false, '方向键不是应答');
  assert.equal(isTerminalProtocolReply('\r'), false);
});
