'use strict';
// #2647 会话顶栏窄窗收纳：放不下时按优先级把次要控件收进「⋯ 更多操作」，宽度够时一切照旧。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { PRIORITY, labelOf, fit } = require('../renderer/toolbar-overflow');

const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n');
function classList() {
  const set = new Set();
  return { add: c => set.add(c), remove: c => set.delete(c), contains: c => set.has(c) };
}
// 假顶栏：每个控件占 width 像素，收起（tb-collapsed）或自己藏起（shown=false）就不占位；「⋯」出现占 28px。
function fakeBar(avail, widths) {
  const bar = { classList: classList() };
  const items = widths.map(([name, width, shown = true]) => {
    const el = { name, width, shown, classList: classList() };
    el.getClientRects = () => (el.shown && !el.classList.contains('tb-collapsed') ? [{}] : []);
    return el;
  });
  const used = () => items.reduce((n, el) => n + (el.getClientRects().length ? el.width : 0), 0) + (bar.classList.contains('tb-overflowing') ? 28 : 0);
  return { bar, items, tight: () => used() > avail };
}

test('priority: lowest first, the core controls are never collapsed', () => {
  assert.deepStrictEqual(PRIORITY, ['.session-turn-speed']); // 其余四组 2026-12-22 起在「样式」面板里
  for (const core of ['#unisearch-bar', '#w3-login-pill', '#toolbar-more-wrap', '#toolbar-crumb', '#btn-toolbar-style', '#btn-exit-split']) assert.ok(!PRIORITY.includes(core));
});

test('wide enough: nothing collapsed and no ⋯ (same as before)', () => {
  const { bar, items, tight } = fakeBar(1000, [['speed', 60], ['width', 30], ['view', 130], ['layout', 60], ['full', 26]]);
  assert.deepStrictEqual(fit(bar, items, tight), []);
  assert.equal(bar.classList.contains('tb-overflowing'), false);
  assert.ok(items.every(el => !el.classList.contains('tb-collapsed')));
});

test('narrow: collapse in priority order until it fits, ⋯ width counted, self-hidden controls skipped', () => {
  const { bar, items, tight } = fakeBar(220, [['speed', 60], ['width', 30, false], ['view', 130], ['layout', 60], ['full', 26]]);
  const out = fit(bar, items, tight).map(el => el.name);
  // 306 → 收速度（+28 的「⋯」）274 → 宽度按钮本来藏着跳过 → 收视图切换 144，放得下，布局和全屏保留
  assert.deepStrictEqual(out, ['speed', 'view']);
  assert.equal(bar.classList.contains('tb-overflowing'), true);
  assert.equal(items[3].classList.contains('tb-collapsed'), false);
});

test('widening again restores everything (refit starts from all shown)', () => {
  const env = fakeBar(20, [['speed', 60], ['width', 30], ['view', 130], ['layout', 60], ['full', 26]]);
  assert.equal(fit(env.bar, env.items, env.tight).length, 5);
  const wide = fakeBar(1000, []);
  assert.deepStrictEqual(fit(env.bar, env.items, wide.tight), []);
  assert.equal(env.bar.classList.contains('tb-overflowing'), false);
  assert.ok(env.items.every(el => !el.classList.contains('tb-collapsed')));
});

test('menu label: same wording as the button (aria-label, text, then title; hint in brackets dropped)', () => {
  const el = (attrs, text = '') => ({ getAttribute: k => attrs[k] ?? null, textContent: text, title: attrs.title || '' });
  assert.equal(labelOf(el({ 'aria-label': '全屏', title: '全屏：当前会话铺满屏幕，Esc 退出' })), '全屏');
  assert.equal(labelOf(el({ 'aria-label': '卡片宽度：标准（点一下切到「宽」；左下「主题」里也能选）' })), '卡片宽度：标准');
  assert.equal(labelOf(el({}, ' 清爽 ')), '清爽');
  assert.equal(labelOf(el({}, '当前快速 · 上轮生成 ≈42 tok/s')), '当前快速 · 上轮生成 ≈42 tok/s');
});

test('wiring: observers only (no polling), CSS shows ⋯ only while overflowing, legacy session-view rule kept', () => {
  const src = read('renderer/toolbar-overflow.js');
  assert.match(src, /new window\.ResizeObserver/);
  // 唯一的定时器是量过之后的一次性放行（窗口没显示、没有下一帧时补量最后一次），不自己续期，不是轮询。
  assert.doesNotMatch(src, /setInterval/); assert.equal(src.match(/setTimeout/g).length, 1);
  assert.match(src, /row\.addEventListener\('click', \(\) => src\.click\(\)\)/, 'menu row triggers the original control');
  assert.match(read('renderer/renderer.js'), /require\('\.\/toolbar-overflow'\)\.initToolbarOverflow\(\{ document, window \}\)/);
  const css = read('renderer/styles/session-titlebar.css');
  assert.match(css, /#app-toolbar:has\(#toolbar-crumb\[data-mode="session"\]\) #toolbar-more-wrap \{ display: none; \}/);
  assert.match(css, /#app-toolbar \.tb-collapsed \{ display: none !important; \}/);
  assert.match(css, /#app-toolbar\.tb-overflowing:has\(#toolbar-crumb:not\(\[data-mode="view"\]\)\) #toolbar-more-wrap \{ display: block; \}/);
  // 整页功能（*-page-open）里「⋯」仍被 hw-shell 的 !important 藏住
  assert.match(read('renderer/styles/hw-shell.css'), /body\[class\*="-page-open"\] #app-toolbar :is\(#toolbar-more-wrap/);
});

test('product name squeezed by the left area (not by right buttons): nothing collapsed, no ⋯', () => {
  // 公司版 Ctrl+B 折叠或拖窄会话栏时品牌区宽度由左侧锁死：收右侧按钮不会让它变宽，不该把 5 个控件全扫进「⋯」
  const { bar, items } = fakeBar(1000, [['speed', 60], ['width', 30], ['view', 130], ['layout', 60], ['full', 26]]);
  assert.deepStrictEqual(fit(bar, items, () => true, () => 100), []);
  assert.equal(bar.classList.contains('tb-overflowing'), false);
  assert.ok(items.every(el => !el.classList.contains('tb-collapsed')));
});

test('product name widens as buttons collapse: keep collapsing until it is no longer truncated', () => {
  const { bar, items } = fakeBar(1000, [['speed', 60], ['width', 30], ['view', 130], ['layout', 60], ['full', 26]]);
  const shown = () => items.filter(el => el.getClientRects().length).reduce((n, el) => n + el.width, 0);
  const idWidth = () => { const w = 400 - shown(); return w >= 220 ? null : w; }; // 天然 220px，按钮让出的宽度归品牌区
  assert.deepStrictEqual(fit(bar, items, () => idWidth() !== null, idWidth).map(el => el.name), ['speed', 'width', 'view']);
});

test('first collapsed control narrower than ⋯: keep going, product name still ends up wider', () => {
  const { bar, items } = fakeBar(1000, [['speed', 20], ['width', 30, false], ['view', 130], ['layout', 60], ['full', 26]]);
  const used = () => items.filter(el => el.getClientRects().length).reduce((n, el) => n + el.width, 0) + (bar.classList.contains('tb-overflowing') ? 28 : 0);
  const idWidth = () => { const w = 400 - used(); return w >= 300 ? null : w; };
  assert.deepStrictEqual(fit(bar, items, () => idWidth() !== null, idWidth).map(el => el.name), ['speed', 'view', 'layout']);
});

test('menu rows skip hidden sub-buttons and mirror disabled state', () => {
  const src = read('renderer/toolbar-overflow.js');
  assert.match(src, /filter\(b => !b\.hidden\)/);
  assert.match(src, /row\.disabled \|\|= !!src\.disabled/);
});
