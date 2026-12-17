'use strict';
// 做页编号写成字符串或小数（2026-12-14）：栏头 head.num、公式分项 n 写成 "3"、"020"、3.5 时，
// 以前要么写出生僻字符（"3" → U+16BC2），要么抛 RangeError 整页出不来。现在 1–20 的整数（含数字字符串）换带圈数字，其余原样写文字。
const test = require('node:test'), assert = require('node:assert/strict');
const engine = require('../core/company-assistant/ppt-make-engine');

const body = { type: 'text', items: ['要点一'] };
const headPage = num => ({ title: '示意：一句结论', row: [{ type: 'panel', head: { text: '栏名', style: 'solid-red', num }, body }] });
const build = spec => engine.buildSlide(spec, {});
const textRuns = xml => [...xml.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map(m => m[1]).join('|');
// 写进成品的文字里不能有 U+10000 以上的字符（以前的乱码就落在那里）
const noAstral = xml => assert.ok(![...textRuns(xml)].some(ch => ch.codePointAt(0) > 0xFFFF), textRuns(xml));

test('栏头编号：数字与数字字符串都写成带圈数字', () => {
  for (const [num, want] of [[3, '③'], ['3', '③'], ['20', '⑳'], [' 7 ', '⑦'], [1, '①'], ['1', '①']]) {
    const { xml } = build(headPage(num));
    assert.ok(textRuns(xml).includes(want), `${JSON.stringify(num)} → ${textRuns(xml)}`);
    noAstral(xml);
  }
});

test('栏头编号：以前会抛错的写法现在照常出页', () => {
  for (const [num, want] of [['020', '⑳'], [3.5, '3.5'], ['3.5', '3.5'], ['0', '0'], [0, '0'], ['21', '21'], ['a', 'a'], ['', ''], ['1.0', '1.0'], ['2.0', '2.0'], ['+3', '+3'], ['0x10', '0x10'], ['1e1', '1e1']]) {
    let xml;
    assert.doesNotThrow(() => { ({ xml } = build(headPage(num))); }, `${JSON.stringify(num)} 抛错`);
    if (want) assert.ok(textRuns(xml).includes(want), `${JSON.stringify(num)} → ${textRuns(xml)}`);
    noAstral(xml);
  }
});

test('公式分项编号：n 写成字符串也是带圈数字', () => {
  const spec = { title: '示意：一句结论', col: [{ type: 'formula', parts: ['y = ', { t: 'a·x', n: '2', label: '增益' }] }] };
  const { xml } = build(spec);
  assert.ok(textRuns(xml).includes('② 增益'), textRuns(xml));
  noAstral(xml);
});

test('编号写成特殊对象：不抛错照常出页', () => {
  assert.doesNotThrow(() => build(headPage({ toString: 0 })));
  assert.doesNotThrow(() => build({ title: '示意：一句结论', col: [{ type: 'formula', parts: ['y = ', { t: 'a·x', n: { toString: 0 }, label: '增益' }] }] }));
});

test('燕尾进程条、时间轴、路线格：当前项 now 写成字符串时照样高亮（与写数字逐字节相同）', () => {
  const specs = {
    chevrons: now => ({ type: 'chevrons', items: ['一', '二', '三'], now }),
    timeline: now => ({ type: 'timeline', nodes: ['阶段一', '阶段二', '阶段三'], now }),
    grid: now => ({ type: 'grid', cols: ['一', '二', '三'], rows: [{ head: '行', cells: ['格', '格', '格'] }], now }),
  };
  for (const [name, mk] of Object.entries(specs)) {
    const xmlOf = now => build({ title: '示意：一句结论', col: [mk(now)] }).xml;
    const num = xmlOf(1), none = xmlOf(undefined);
    assert.notEqual(num, none, `${name}：now:1 应该有高亮`);
    for (const s of ['1', ' 1 ']) assert.equal(xmlOf(s), num, `${name}：now:${JSON.stringify(s)} 应与 now:1 相同`);
    assert.equal(xmlOf('x'), none, `${name}：写错的 now 照旧不高亮`);
  }
});

test('公式字号 sz 写成非数字时按默认字号出页，不写出非法字号', () => {
  const xmlOf = sz => build({ title: '示意：一句结论', col: [{ type: 'formula', sz, parts: ['y = ', { t: 'a·x', n: 1, label: '增益' }] }] }).xml;
  assert.equal(xmlOf('abc'), xmlOf(undefined));
  assert.equal(xmlOf('22'), xmlOf(22));
  assert.ok(!/sz="NaN"/.test(xmlOf('abc')));
  // 与旧写法逐字节相同的几种：数字 0、空串按默认；字符串 "0"、纯空格照旧落到最小字号
  assert.equal(xmlOf(0), xmlOf(undefined));
  assert.equal(xmlOf(''), xmlOf(undefined));
  assert.equal(xmlOf('0'), xmlOf(12));
  assert.equal(xmlOf(' '), xmlOf(12));
  assert.doesNotThrow(() => xmlOf({ toString: 0 }));
  assert.equal(xmlOf({ toString: 0 }), xmlOf(undefined));
});
