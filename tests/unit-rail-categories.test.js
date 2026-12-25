'use strict';
// 左侧功能栏大类：旧顺序怎么变成页签顺序、红点怎么认、旧顺序不被改写。界面本身由 e2e-20261224-rail-categories-cdp.js 真点。
const test = require('node:test');
const assert = require('node:assert/strict');
const { readState, sortItems, hasDot, CATS, KEY } = require('../renderer/rail-categories');
const store = init => { const m = new Map(Object.entries(init)); return { get length() { return m.size; }, key: i => [...m.keys()][i], getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) }; };

test('an old order becomes the tab order; entries never sorted keep their place behind', () => {
  const office = CATS.find(c => c.id === 'office').items;
  assert.deepEqual(sortItems(office, ['btn-file-library', 'btn-home', 'btn-company-ppt']), ['btn-file-library', 'btn-company-ppt', 'btn-company-meeting', 'btn-company-rooms']);
  assert.deepEqual(sortItems(office, []), office);
  assert.deepEqual(sortItems(['btn-rules', 'btn-rail-capabilities', 'btn-rail-memo', 'btn-skill-plaza'], ['btn-skill-plaza', 'btn-rail-group-rules']), ['btn-skill-plaza', 'btn-rules', 'btn-rail-capabilities', 'btn-rail-memo']);
});
test('first use copies the old order and tells old users once; later the two are separate', () => {
  const old = JSON.stringify(['btn-company-ppt']), s = store({ 'hub.navigationOrder.hw.v1': old });
  const first = readState(s);
  assert.deepEqual([first.classic, first.order, first.told], [false, ['btn-company-ppt'], false]);
  s.setItem(KEY, JSON.stringify({ classic: true, order: ['btn-file-library'], told: true }));
  assert.deepEqual([readState(s).classic, readState(s).order], [true, ['btn-file-library']]);
  assert.equal(s.getItem('hub.navigationOrder.hw.v1'), old);
  assert.equal(readState(store({ [KEY]: '坏的' })).classic, false);
});
test('dots: unread classes and visible badges count, hidden badges do not', () => {
  const b = (className, badges = []) => ({ className, querySelectorAll: () => badges });
  assert.equal(hasDot(b('btn-shell-nav has-unread')), true);
  assert.equal(hasDot(b('assistant-has-unread')), true);
  assert.equal(hasDot(b('btn-shell-nav', [{ hidden: true }])), false);
  assert.equal(hasDot(b('btn-shell-nav', [{ hidden: true }, { hidden: false }])), true);
  assert.equal(hasDot(null), false);
});
test('slow start: the one-time notice waits until the splash is gone instead of expiring behind it', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../renderer/rail-categories.js'), 'utf8');
  const body = src.slice(src.indexOf('const tell = '), src.indexOf('if (!state.told) void'));
  const run = new Function('state', 'root', 'doc', 'win', 'save', 'notice', body + 'return tell;');
  const state = { told: false }, later = [], said = []; let splash = true;
  const tell = run(state, { dataset: {} }, { querySelector: () => splash }, { setTimeout: fn => later.push(fn) }, () => {}, n => said.push(n));
  tell(); assert.deepEqual([state.told, said.length, later.length], [false, 0, 1]);
  splash = false; later.shift()(); assert.deepEqual([state.told, said.length], [true, 1]);
  tell(); assert.equal(said.length, 1);
});
