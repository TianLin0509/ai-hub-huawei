'use strict';
// 原生记录裁剪：工具结果有图片和短文字时，短文字没被截断就不拼「以上是 Hub 保留的开头 4096 字…」（Issue #1014）。
const test = require('node:test'), assert = require('node:assert/strict');
const { KEEP_CHARS, OMITTED_IMAGE, trimFramesForJournal } = require('../core/native-transcript-trim');

const frame = content => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content }] } });
const resultOf = frames => frames[0].message.content[0];

test('图片 + 短文字：图片照旧省略，短文字原样，不带截断提示', () => {
  const out = resultOf(trimFramesForJournal([frame([
    { type: 'text', text: 'ok' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'x'.repeat(5000) } },
  ])]));
  assert.equal(out.content[0].text, 'ok');
  assert.equal(out.content[1].source.data, '');
  assert.equal(out.content[1].hubOmitted, OMITTED_IMAGE);
});

test('文字真被截断时照旧追加截断提示（含与图片同在的情况）', () => {
  const long = 'a'.repeat(KEEP_CHARS + 100);
  const out = resultOf(trimFramesForJournal([frame([
    { type: 'text', text: long },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'x'.repeat(10) } },
  ])]));
  assert.ok(out.content[0].text.startsWith('a'.repeat(KEEP_CHARS)));
  assert.match(out.content[0].text, /以上是 Hub 保留的开头 4096 字/);
  assert.equal(out.content[1].hubOmitted, OMITTED_IMAGE);

  const plain = resultOf(trimFramesForJournal([frame(long)]));
  assert.match(plain.content, /以上是 Hub 保留的开头 4096 字/);
});
