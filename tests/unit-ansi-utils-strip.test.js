'use strict';
// core/ansi-utils.js stripAnsi：终端输出清洗（Issue #1040）。
// 截断的 OSC 窗口标题后紧跟颜色码时不能吞正文；CSI 按 ECMA-48 通用语法整体剥除。
const test = require('node:test'), assert = require('node:assert/strict');
const { stripAnsi, cleanReason } = require('../core/ansi-utils');

test('截断的 OSC 标题止于下一个 ESC，后面的颜色码和正文保留正文', () => {
  assert.equal(stripAnsi('\x1b]0;truncated-title\x1b[31mhello\x1b[0m'), 'hello');
  assert.equal(stripAnsi('\x1b]0;title\x1b[31mhello\x1b[0m'), 'hello');
  assert.equal(stripAnsi('a\x1b]0;t\x1b[1;32mb\x1b]0;u'), 'ab');
});

test('CSI 按 ECMA-48 整体剥除：键盘增强协议、光标形状、功能键、冒号参数、软重置', () => {
  assert.equal(stripAnsi('\x1b[2 q\x1b[4:3m\x1b[!p\x1b[>0u\x1b[15~ok'), 'ok');
  assert.equal(stripAnsi('\x1b[>1u\x1b[<u\x1b[=1;1u\x1b[?2004h\x1b[@x'), 'x');
  assert.equal(stripAnsi('\x1b[38:2::255:0:0mred\x1b[m'), 'red');
});

test('DCS 设备控制串与 8 位 C1 CSI 不残留载荷', () => {
  assert.equal(stripAnsi('A\x1bP1$r0m\x1b\\B\x9b32mC\x9b0m'), 'ABC');
});

test('原有行为不变：完整 OSC、超链接、字符集切换、杂项转义、控制字符、换行制表保留', () => {
  assert.equal(stripAnsi('\x1b]0;title\x07x\x1b]8;;https://a.b\x1b\\link\x1b]8;;\x1b\\'), 'xlink');
  assert.equal(stripAnsi('\x1b(B\x1b)0\x1b=\x1b>\x1b7\x1b8a\x00\x08b'), 'ab');
  assert.equal(stripAnsi('第一行\r\n\t第二行 [不是转义] 100%'), '第一行\r\n\t第二行 [不是转义] 100%');
  assert.equal(stripAnsi('\x1b[31m请登录\x1b[0m'), '请登录');
});

test('cleanReason 走同一清洗，残留不再出现', () => {
  assert.equal(cleanReason('\x1b[>1u\x1b[2 q错误：\x1b]0;t\x1b[31m网络超时\x1b[0m'), '错误：网络超时');
});

test('截断 OSC 后紧跟另一条完整 OSC（标题或超链接）不吞正文（复审 P1）', () => {
  assert.equal(stripAnsi('\x1b]0;trunc\x1b]0;ok\x07hello'), 'hello');
  assert.equal(stripAnsi('\x1b]0;trunc\x1b]8;;https://a.b\x1b\\hello\x1b]8;;\x1b\\'), 'hello');
  assert.equal(stripAnsi('\x1b]0;a\x1b]0;b\x1b]0;c\x1b\\正文'), '正文');
});

test('贴近真实 CLI 启动输出的复合序列：清屏、键盘协议、光标形状、截断标题、中文提示混排', () => {
  const raw = '\x1b[?1049h\x1b[2J\x1b[H\x1b[>1u\x1b[?2004h\x1b]0;✳ Claude Code\x1b[2 q'
    + '\x1b[38;2;215;119;87m╭─ 欢迎使用\x1b[39m\r\n\x1b]0;trunc\x1b]8;;file:///D:/a.md\x1b\\a.md\x1b]8;;\x1b\\ 已打开\x1b[<u\x1b[?25h';
  assert.equal(stripAnsi(raw), '╭─ 欢迎使用\r\na.md 已打开');
  // 截断的 CSI 后接中文：中文不在终结字节范围，不被吞
  assert.match(stripAnsi('\x1b[31你好'), /你好$/);
});
