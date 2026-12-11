'use strict';
// 用量解析的 stripAnsi 与 core/ansi-utils 同病（Issue #1040 同源，分诊表包 C）：
// ST（ESC \）结尾的 OSC（标题、超链接）后面只要再出现一个 BEL 结尾的 OSC，中间的正文整段被吞，
// 「Context 40% left」这类用量信息就读不到；ECMA-48 的 CSI（ESC[>1u、ESC[2 q、ESC[15~）剥不干净。
const test = require('node:test');
const assert = require('node:assert/strict');
const { stripAnsi, parseCodexUsage, parseGeminiUsage } = require('../main/usage/agent-usage-parser.js');

test('ST-terminated OSC followed later by a BEL OSC does not swallow the text between', () => {
  const buf = '\x1b]8;;https://chatgpt.com/codex\x1b\\Codex\x1b]8;;\x1b\\\r\n'
    + '  gpt-5.5 high · Context 40% left\r\n'
    + '\x1b]0;codex\x07';
  assert.equal(stripAnsi(buf), 'Codex\r\n  gpt-5.5 high · Context 40% left\r\n');
  assert.equal(parseCodexUsage(stripAnsi(buf)).contextPct, 60);
});

test('truncated OSC stops at the next ESC instead of eating the rest', () => {
  assert.equal(stripAnsi('\x1b]0;title\x1b[31mhello\x1b[0m'), 'hello');
  assert.equal(parseGeminiUsage(stripAnsi('\x1b]0;gemini\x1b[2m(80% context left)\x1b[0m')).contextPct, 20);
});

test('ECMA-48 CSI forms leave no residue', () => {
  assert.equal(stripAnsi('\x1b[>1u\x1b[2 q\x1b[?25lok\x1b[15~\x1b[4:3m\x1b[<u'), 'ok');
});

test('plain colors, BEL titles and charset switches are still removed as before', () => {
  assert.equal(stripAnsi('\x1b(B\x1b[1;32mContext 12% left\x1b[0m\x1b]0;t\x07'), 'Context 12% left');
  assert.equal(stripAnsi('no escapes · 5h 80% left'), 'no escapes · 5h 80% left');
});

test('a long OSC with no terminator on a 1 MB buffer stays fast', () => {
  const buf = ('\x1b]0;' + 'x'.repeat(50) + ' text ').repeat(20000);
  const t0 = Date.now();
  stripAnsi(buf);
  assert.ok(Date.now() - t0 < 1000, 'linear time');
});
