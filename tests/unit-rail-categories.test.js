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
test('6大类不再默认启用，只在用户于设置里选中时开启；复制旧顺序且不改写旧顺序', () => {
  const { RAIL_MODE_KEY } = require('../renderer/rail-mode');
  const old = JSON.stringify(['btn-company-ppt']), s = store({ 'hub.navigationOrder.hw.v1': old });
  const first = readState(s);
  assert.deepEqual([first.classic, first.order, first.told], [true, ['btn-company-ppt'], true]);
  s.setItem(RAIL_MODE_KEY, JSON.stringify({ mode: 'groups', told: true }));
  s.setItem(KEY, JSON.stringify({ classic: false, order: ['btn-file-library'], told: true }));
  assert.deepEqual([readState(s).classic, readState(s).order], [false, ['btn-file-library']]);
  assert.equal(s.getItem('hub.navigationOrder.hw.v1'), old);
  assert.equal(readState(store({ [KEY]: '坏的' })).classic, true);
});
test('dots: unread classes and visible badges count, hidden badges do not', () => {
  const b = (className, badges = []) => ({ className, querySelectorAll: () => badges });
  assert.equal(hasDot(b('btn-shell-nav has-unread')), true);
  assert.equal(hasDot(b('assistant-has-unread')), true);
  assert.equal(hasDot(b('btn-shell-nav', [{ hidden: true }])), false);
  assert.equal(hasDot(b('btn-shell-nav', [{ hidden: true }, { hidden: false }])), true);
  assert.equal(hasDot(null), false);
});
test('年度徽章在侧栏作为独立限定大类出现，不再收进助理大类；精简侧栏默认也直接显示不收进更多', () => {
  const badges = CATS.find(c => c.id === 'annual-badges');
  const assistant = CATS.find(c => c.id === 'assistant');
  assert.ok(badges && badges.seasonal === true && badges.tag === '限定');
  assert.deepEqual(badges.items, ['btn-annual-badges']);
  assert.ok(!assistant.items.includes('btn-annual-badges'));
  assert.equal(CATS.filter(c => !c.seasonal).length, 6);
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../renderer/styles/onboarding.css'), 'utf8');
  assert.match(css, /:root\[data-hub-compact\]:not\(\[data-hub-probe\]\)\s+#scene-rail\s+\.rail-navigation\s*>\s*:not\([^)]*#btn-annual-badges[^)]*\)/);
  const layoutUi = require('../renderer/hub-layout');
  const item = id => ({ id, hidden: false, disabled: false, style: {}, classList: { contains: c => c === 'btn-shell-nav' }, getAttribute: () => null });
  const list = { children: ['btn-home', 'btn-annual-badges', 'btn-company-meeting', 'btn-hub-more'].map(item) };
  const doc = { querySelector: s => (s === '#scene-rail .rail-navigation' ? list : null), getElementById: () => null, documentElement: { hasAttribute: () => false, setAttribute() {}, removeAttribute() {} }, defaultView: {} };
  assert.deepEqual(layoutUi.hiddenEntries(doc, 'full', { compact: true }).map(e => e.id), ['btn-company-meeting']);
  assert.deepEqual(layoutUi.hiddenEntries(doc, 'agent', { compact: true }).map(e => e.id), ['btn-annual-badges', 'btn-company-meeting']);
});

test('403 的「归成了 6 类」提示已移除，精简侧栏升级提示在启动画面遮盖时等待收起', () => {
  const catSrc = require('node:fs').readFileSync(require('node:path').join(__dirname, '../renderer/rail-categories.js'), 'utf8');
  assert.doesNotMatch(catSrc, /左侧功能归成了 6 类/);
  const layoutSrc = require('node:fs').readFileSync(require('node:path').join(__dirname, '../renderer/hub-layout.js'), 'utf8');
  assert.match(layoutSrc, /boot-splash-layer/);
  assert.match(layoutSrc, /侧栏换成了精简版，其他功能在「更多」里，可以固定到左侧。/);
});
