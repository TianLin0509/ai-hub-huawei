'use strict';
// 结构化会话界面 ③④ 的硬约束：纯终端、Claude / DSH 卡片接力试点、CodeAgent-Lite 的回合卡片逐字节不变。
// 快照在结构化改动之前的基线上生成（tests/helpers/turn-card-snapshot-cases.js --write），之后只比对、不重写。
const test = require('node:test');
const assert = require('node:assert/strict');
const { FIXTURE, renderAll } = require('./helpers/turn-card-snapshot-cases');

test('非结构化会话的回合卡片与基线快照逐字节一致（含进行中、等批准、已完成三种回合）', () => {
  const expected = require(FIXTURE);
  const actual = renderAll();
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
  for (const key of Object.keys(expected)) assert.equal(actual[key], expected[key], key);
});
