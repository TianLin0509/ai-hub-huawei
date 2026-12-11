'use strict';
// Issue #1080（第 4 点）：Codex 后台历史正好在第 40 条读完全部内容时，seedHistory 仍报「还有更多」，
// 界面多给一次「加载更多」，点了是空的。
const test = require('node:test');
const assert = require('node:assert/strict');
const { CodexBackstage } = require('../core/codex-backstage.js');

function backstage(turns) {
  const b = new CodexBackstage({ history: new Map(turns.map(t => [t.id, t])), options: {} });
  b.loaded = [];
  b.item = (turnId, item) => b.loaded.push(turnId + ':' + item.id);
  b.turn = turn => b.loaded.push(turn.id + ':turn');
  return b;
}
const items = (n, p = 'i') => Array.from({ length: n }, (_, i) => ({ id: p + i }));
const more = b => !!b.historyCursor && b.historyCursor.turn >= 0; // read() 的 historyMore 口径

test('#1080 exactly 40 items in one turn: no "load more" after the first page', () => {
  const b = backstage([{ id: 't1', status: 'completed', items: items(40) }]);
  assert.equal(b.seedHistory(), false);
  assert.equal(more(b), false);
  assert.equal(b.loaded.length, 40);
});

test('#1080 exactly 40 entries across turns, with an empty oldest turn: no "load more"', () => {
  const b = backstage([
    { id: 't0', status: 'completed', items: [] },
    { id: 't1', status: 'failed', items: items(19) },
    { id: 't2', status: 'completed', items: items(20) },
  ]);
  assert.equal(b.seedHistory(), false);
  assert.equal(b.loaded.length, 40);
  assert.equal(more(b), false);
});

test('#1080 41 entries: "load more" stays and the next page brings the last one', () => {
  const b = backstage([{ id: 't1', status: 'completed', items: items(41) }]);
  assert.equal(b.seedHistory(), true);
  assert.equal(b.loaded.length, 40);
  assert.equal(b.seedHistory(), false);
  assert.deepEqual(b.loaded.slice(40), ['t1:i0']);
});

test('#1080 a failed oldest turn with no items still counts as more history', () => {
  const b = backstage([
    { id: 't0', status: 'failed', items: [] },
    { id: 't1', status: 'completed', items: items(40) },
  ]);
  assert.equal(b.seedHistory(), true);
  assert.equal(b.seedHistory(), false);
  assert.deepEqual(b.loaded.slice(40), ['t0:turn']);
});
