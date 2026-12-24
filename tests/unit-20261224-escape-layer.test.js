'use strict';
// #2987：整页面板上开着「设置」「主题」浮层时，按 Esc 只关浮层；浮层自己的处理先跑、已经关掉了，也要认得出来。
// 点「设置」「主题」不退出当前页的真实界面检查见 tests/e2e-20261224-page-stays-under-settings-cdp.js（旧版技能、资源、回顾三页会退出）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { watchEscapeLayers } = require('../renderer/escape-layer');

function fakeDocument() {
  const capture = [], bubble = [], layer = { open: false, getClientRects() { return this.open ? [1] : []; } };
  return { layer, querySelectorAll: () => [layer], addEventListener: (_type, fn, cap) => (cap ? capture : bubble).push(fn), captures: capture,
    press(key) { for (const fn of [...capture, ...bubble]) fn({ key }); } };
}

test('浮层开着时按 Esc：先关浮层的处理跑过了，页面仍知道这一下不归它；再按一次才轮到页面', () => {
  const doc = fakeDocument(), closed = [];
  const took = watchEscapeLayers(doc), tookAgain = watchEscapeLayers(doc);
  assert.equal(doc.captures.length, 1, '同一个文档只挂一次');
  doc.addEventListener('keydown', e => { if (e.key === 'Escape') doc.layer.open = false; });
  doc.addEventListener('keydown', e => { if (e.key === 'Escape' && !took()) closed.push('a'); });
  doc.addEventListener('keydown', e => { if (e.key === 'Escape' && !tookAgain()) closed.push('b'); });
  doc.layer.open = true;
  doc.press('Escape');
  assert.deepEqual(closed, []);
  doc.press('x'); doc.press('Escape');
  assert.deepEqual(closed, ['a', 'b']);
});
