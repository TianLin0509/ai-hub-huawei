'use strict';
// ACP 卡片顺序（负责人 #101）：12-02 真机现场的卡片与时间戳原样复现。
const test = require('node:test');
const assert = require('node:assert/strict');
const { orderAcpCards } = require('../renderer/acp-card-order');

test('后发的问答不再插到 /compact 命令和它的结果之间', () => {
  // 真机 DOM 顺序（错的）与各卡所属回合的时间（秒）
  const dom = [
    ['seedU', 0, 'user'], ['seedA', 4.8, 'assistant'], ['cmdCompact', 11.5, 'user'],
    ['askU', 39.0, 'user'], ['askA', 43.2, 'assistant'],
    ['compactA', 11.5, 'assistant'], ['probeU', 30.5, 'user'], ['probeA', 34.7, 'assistant'],
  ];
  const ts = new Map(dom.map(([id, t]) => [id, t * 1000 + 1e12])), role = new Map(dom.map(([id, , r]) => [id, r]));
  const out = orderAcpCards(dom.map(d => d[0]), id => ts.get(id), id => role.get(id));
  assert.deepEqual(out, ['seedU', 'seedA', 'cmdCompact', 'compactA', 'probeU', 'probeA', 'askU', 'askA']);
});

test('拿不到时间的卡（乐观占位等）不动相对位置；同一时刻用户卡在前', () => {
  const ts = { a: 1000, b: undefined, c: 3000, d: 3000 }, role = { a: 'user', b: 'assistant', c: 'assistant', d: 'user' };
  assert.deepEqual(orderAcpCards(['a', 'b', 'c', 'd'], id => ts[id], id => role[id]), ['a', 'b', 'd', 'c']);
});

test('没有时间的通知卡紧跟前一张，不会跳到前一张回答前面（审查 P2）', () => {
  const ts = { u: 1000, a: 2000, n: undefined }, role = { u: 'user', a: 'assistant', n: 'other' };
  assert.deepEqual(orderAcpCards(['u', 'a', 'n'], id => ts[id], id => role[id]), ['u', 'a', 'n']);
});

test('乐观用户卡带发送时刻：排在同一时刻之后的回答前，不被提到更早的回答前面（复审 P1-3）', () => {
  // 旧问答 a(用户 1000)/b(回答 2000)；乐观卡 c 刚发（3000，取自 dataset.submittedAt）；通知 n 没有时间、紧跟 b
  const ts = { a: 1000, b: 2000, n: undefined, c: 3000 }, role = { a: 'user', b: 'assistant', n: 'assistant', c: 'user' };
  assert.deepEqual(orderAcpCards(['a', 'c', 'b', 'n'], id => ts[id], id => role[id]), ['a', 'b', 'n', 'c']);
});

test('renderer 接线：用户卡按 user 类名认，乐观卡读 dataset.submittedAt', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.match(src, /Number\(card\.dataset\.submittedAt\)/);
  assert.match(src, /card=>card\.classList\.contains\('user'\) \? 'user' : 'assistant'/);
});
