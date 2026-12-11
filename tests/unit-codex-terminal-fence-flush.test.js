'use strict';
// Codex 原生终端：回答以代码块结尾且末尾无换行时，结束收尾不能把关闭围栏 ``` 原样显示出来（Issue #1062）。
const test = require('node:test'), assert = require('node:assert/strict');
const { CodexTerminalPresentation, MarkdownStream } = require('../core/codex-terminal-presentation');

const plain = s => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');

test('代码块结尾无换行：finish 时关闭围栏画成分隔线，不残留 ```，代码态结束', () => {
  let out = '';
  const p = new CodexTerminalPresentation(s => { out += s; });
  p.agent({ id: 'a1', phase: 'final_answer', text: 'text\n```js\nconst a = 1;\n```' });
  p.finish('completed');
  const text = plain(out);
  assert.doesNotMatch(text, /```/);
  assert.match(text, /const a = 1;\n {2}──\n/);
  assert.equal(p.items.get('a1').stream.code, false);
});

test('MarkdownStream.flush(final) 结束代码态；不带 final 的暂时刷新维持原行为', () => {
  let out = '';
  const s = new MarkdownStream(t => { out += t; });
  s.feed('```\nx\n```');
  s.flush({ final: true });
  assert.equal(s.code, false);
  assert.doesNotMatch(plain(out), /```/);

  let out2 = '';
  const s2 = new MarkdownStream(t => { out2 += t; });
  s2.feed('```\nx\n```');
  s2.flush();
  assert.match(plain(out2), /```$/);
});

test('prompt 开新一轮前的收尾同样按结束处理', () => {
  let out = '';
  const p = new CodexTerminalPresentation(s => { out += s; });
  p.agent({ id: 'a1', phase: 'final_answer', text: '```py\nprint(1)\n```' });
  p.prompt('下一个问题');
  assert.doesNotMatch(plain(out), /```/);
});

test('正常带换行的代码块与普通正文不受影响', () => {
  let out = '';
  const p = new CodexTerminalPresentation(s => { out += s; });
  p.agent({ id: 'a1', phase: 'final_answer', text: '说明\n```js\nlet b;\n```\n结尾' });
  p.finish('completed');
  const text = plain(out);
  assert.match(text, /── js\nlet b;\n {2}──\n结尾/);
});
