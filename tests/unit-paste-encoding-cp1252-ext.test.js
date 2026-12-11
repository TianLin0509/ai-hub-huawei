'use strict';
// #1067：粘贴乱码检测要覆盖 CP1252 0x80-0x9F 里的 ˆ˜™ŒœŠšŸŽžƒ 这 11 个扩展码位。
const test = require('node:test');
const assert = require('node:assert/strict');
const { inspectPasteText } = require('../renderer/paste-text-encoding');

const W = '\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178';
const garble = text => Array.from(Buffer.from(text, 'utf8'), b => (b >= 0x80 && b < 0xa0 ? W[b - 0x80] : String.fromCharCode(b))).join('');

test('次字节落在扩展码位的高频汉字乱码能恢复', () => {
  const text = '我的是在有能成都动面';
  const g = garble(text);
  assert.match(g, /[\u02c6\u02dc\u2122\u0152\u0153\u0160\u0161\u0178\u017d\u017e\u0192]/);
  assert.deepEqual(inspectPasteText(g), { original: g, restored: text });
});

test('只由扩展码位构成的短串仍不误判', () => {
  assert.equal(inspectPasteText('Œuvre™ Šš Žž ƒ'), null);
  assert.equal(inspectPasteText('naïve café résumé'), null);
});

test('原本能恢复的长句照常恢复', () => {
  const text = '今天下午开会讨论项目进展和下一步计划';
  assert.equal(inspectPasteText(garble(text)).restored, text);
});
