'use strict';
// Issue #2293：「一个半小时」「两个半小时」被算成 30 分钟（时间正则跳过了「一个」只认到「半」）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { extract } = require('../core/orchestration/budget-intent');

test('#2293 「一个半小时」「两个半小时」按 90、150 分钟算', () => {
  assert.equal(extract('时长控制在一个半小时').timeCapMin, 90);
  assert.equal(extract('最多两个半小时').timeCapMin, 150);
  assert.equal(extract('总时间不超过1个半小时').timeCapMin, 90);
});

test('#2293 「一个小时」「半小时」「90分钟」「2小时」照常', () => {
  assert.equal(extract('最多一个小时').timeCapMin, 60);
  assert.equal(extract('时长控制在半小时').timeCapMin, 30);
  assert.equal(extract('最多90分钟').timeCapMin, 90);
  assert.equal(extract('最多2小时').timeCapMin, 120);
  assert.equal(extract('只做3轮').roundCap, 3);
});
