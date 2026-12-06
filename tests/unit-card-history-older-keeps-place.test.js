'use strict';
// 卡片视图拖滚动条到顶、点「↑ 加载更早对话」后跳回最底部（2026-12-06 压测）：跟随滚动状态仍是「贴底」，
// 加载收尾按它把视图拉回底部。现在点按钮先让跟随滚动停下，收尾按看着的那张卡回位；程序自己往前翻（找最新提问）不受影响。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCardHistoryPager } = require('../renderer/card-history-pager');

function fakeContainer() {
  const kids = [];
  return { kids, querySelector: () => kids[0] || null, prepend(el) { kids.unshift(el); } };
}
function fakeDoc() {
  return { createElement: () => { const el = { listeners: {}, addEventListener(t, fn) { el.listeners[t] = fn; }, remove() {} }; return el; } };
}

test('点「加载更早对话」：先通知跟随滚动停下，再加载', async () => {
  const order = [];
  const pager = createCardHistoryPager({ document: fakeDoc(), activeId: () => 'A',
    load: async () => { order.push('load'); }, onUserOlder: id => order.push('pause:' + id) });
  const box = fakeContainer();
  pager.get('A').more = true;
  pager.render('A', box);
  box.kids[0].listeners.click();
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(order, ['pause:A', 'load']);
});

test('程序往前翻页（找最新提问）不停跟随；正在读取时再点也不重复', async () => {
  const order = [];
  let release;
  const pager = createCardHistoryPager({ document: fakeDoc(), activeId: () => 'A',
    load: () => { order.push('load'); return new Promise(r => { release = r; }); }, onUserOlder: () => order.push('pause') });
  const box = fakeContainer();
  pager.get('A').more = true;
  pager.render('A', box);
  const p = pager.more('A', box);
  box.kids[0].listeners.click();
  release(); await p;
  assert.deepEqual(order, ['load']);
});

test('renderer 把按钮接到跟随滚动的 pause', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.match(src, /onUserOlder: id => \{ if \(id === activeSessionId\) cardFollowScroll\.pause\(\); \}/);
});
