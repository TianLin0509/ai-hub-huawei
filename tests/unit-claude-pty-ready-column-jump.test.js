'use strict';
// Claude Code 2.1.322 真实启动缓冲（隔离 Hub 录制，tests/diag-claude-pty-startup-buffer.js）：
// 底栏用「跳到第 N 列」（ESC[nG）隔开单词。手动审批档的底栏只有「⏸ manual mode on」，没有 shift+tab，
// 剥控制码时把单词拼成一串就认不出就绪，新会话 60 秒内每条消息白等 20 秒（2026-12-03 负责人 #176）。
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs'), path = require('node:path');
const detector = require('../core/group-chat-cli-ready-detector');
const { stripAnsi } = require('../core/host-shell-detector');

const dir = path.join(__dirname, 'fixtures', 'claude-pty-startup');
const manual = fs.readFileSync(path.join(dir, '20261203-claude-2.1.322-manual-mode.txt'), 'utf8');
const bypass = fs.readFileSync(path.join(dir, '20261203-claude-2.1.322-bypass.txt'), 'utf8');

test('跳列定位还原成单词间隔', () => {
  assert.match(detector.terminalText(manual), /manual mode on/);
  assert.match(detector.terminalText(bypass), /bypass permissions on \(shift\+tab to cycle\)/);
});

test('手动审批档的启动画面能判就绪（改前永远判不出）', () => {
  assert.equal(detector.isReady('t-manual', 'claude', manual, { lastOutputAt: Date.now() - 5000 }), true);
  detector.cleanup('t-manual');
});

test('免批准档照旧能判就绪', () => {
  assert.equal(detector.isReady('t-bypass', 'claude', bypass, { lastOutputAt: Date.now() - 5000 }), true);
  detector.cleanup('t-bypass');
});

test('宿主 Shell 检测的文本还原也认跳列', () => {
  if (typeof stripAnsi !== 'function') return;
  assert.match(stripAnsi('a\x1b[5Gb'), /a b/);
});

test('跳到第 1 列是行首定位：不加前导空格，agy 输入框的强标记照样认得出（审查 12-03）', () => {
  const agy = '\x1b[1G─────\n\x1b[G> \n\x1b[1G─────\n\x1b[G? for shortcuts';
  assert.equal(detector.terminalText(agy), '─────\n> \n─────\n? for shortcuts');
  // HUB-H 的强标记快路径也要求缓冲够 MIN_BUF_LEN（500），前面垫一段启动输出再判就绪。
  assert.equal(detector.isReady('t-agy', 'gemini', 'boot output\n'.repeat(50) + agy), true);
  detector.cleanup('t-agy');
});

test('运行态底栏规则对还原后的手动审批底栏有效', () => {
  const { classifyTerminalRuntime } = require('../core/terminal-runtime-state');
  const lines = detector.terminalText(manual).split('\n');
  const r = classifyTerminalRuntime('claude', lines);
  assert.notEqual(r.state, 'running', '空闲的启动画面不能读成在跑');
});
