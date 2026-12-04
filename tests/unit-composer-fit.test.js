'use strict';
// 输入框工具条放不下时按级别让位（巡逻 2026-12-05：1440 宽、额度面板展开时一打字就出横向滚动条、「速度」被截）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fitComposer, needsRefit, mountComposerFit, MAX_FIT, RELAX_WIDEN_PX } = require('../renderer/composer-fit');

const ROOT = path.join(__dirname, '..');

// 假布局：每一级让出一定宽度；needs 是 0 级时内容需要的宽度，avail 是工具条实际能给的宽度。
function layout({ needs, avail, savings = [0, 60, 40, Infinity] }) {
  const composer = { dataset: {} };
  const level = () => Number(composer.dataset.fit || 0);
  const width = () => { let w = needs; for (let i = 1; i <= level(); i += 1) w -= savings[i]; return Math.max(w, 0); };
  const tuningControls = {
    getClientRects: () => [{}],
    get scrollWidth() { return Math.max(Math.ceil(width()), avail); },
    get clientWidth() { return avail; },
  };
  return { composer, tuningControls };
}

test('放得下时不加任何级别（默认体验不变）', () => {
  const { composer, tuningControls } = layout({ needs: 600, avail: 700 });
  assert.equal(fitComposer(composer, tuningControls, null), 0);
  assert.equal(composer.dataset.fit, undefined);
});

test('多出的宽度不超过「Enter 发送」提示时只收提示', () => {
  const { composer, tuningControls } = layout({ needs: 740, avail: 700 });
  assert.equal(fitComposer(composer, tuningControls, null), 1);
  assert.equal(composer.dataset.fit, '1');
});

test('收提示还不够就收紧小标签，再不够就换行，最多到 3 级', () => {
  const two = layout({ needs: 790, avail: 700 });
  assert.equal(fitComposer(two.composer, two.tuningControls, null), 2);
  const three = layout({ needs: 1200, avail: 700 });
  assert.equal(fitComposer(three.composer, three.tuningControls, null), MAX_FIT);
  assert.equal(three.composer.dataset.fit, '3');
});

test('变宽后回落到 0 级，提示重新出现', () => {
  const l = layout({ needs: 790, avail: 700 });
  fitComposer(l.composer, l.tuningControls, null);
  assert.equal(l.composer.dataset.fit, '2');
  l.tuningControls.getClientRects = () => [{}];
  Object.defineProperty(l.tuningControls, 'clientWidth', { get: () => 900 });
  Object.defineProperty(l.tuningControls, 'scrollWidth', { get: () => 900 });
  assert.equal(fitComposer(l.composer, l.tuningControls, null), 0);
  assert.equal(l.composer.dataset.fit, undefined);
});

test('整行（rail）溢出也算放不下；不可见时不改级别', () => {
  const { composer, tuningControls } = layout({ needs: 600, avail: 700 });
  const rail = { scrollWidth: 900, clientWidth: 800 };
  assert.equal(fitComposer(composer, tuningControls, rail), MAX_FIT);
  const hidden = layout({ needs: 1200, avail: 700 });
  hidden.tuningControls.getClientRects = () => [];
  hidden.composer.dataset.fit = '1';
  assert.equal(fitComposer(hidden.composer, hidden.tuningControls, null), 1);
});

test('只在溢出、容器变宽或小标签变少时才重测：每秒时钟、按键、3 级换行后的第二排空白都不触发', () => {
  const over = layout({ needs: 740, avail: 700 });
  assert.equal(needsRefit(over.composer, over.tuningControls, null), true, '溢出：要升级');
  const fits = layout({ needs: 600, avail: 700 });
  assert.equal(needsRefit(fits.composer, fits.tuningControls, null), false, '0 级且放得下：不重测');
  // 3 级换行后放得下：记下当时的容器宽度和小标签数
  const kids = [{ hidden: false }, { hidden: false }, { hidden: false }];
  const l = layout({ needs: 1200, avail: 500 });
  l.tuningControls.children = kids;
  let width = 500;
  Object.defineProperty(l.tuningControls, 'clientWidth', { get: () => width });
  assert.equal(fitComposer(l.composer, l.tuningControls, null), 3);
  assert.deepEqual(l.composer._composerFitBasis, { width: 500, kids: 3 });
  Object.defineProperty(l.tuningControls, 'scrollWidth', { get: () => width });
  assert.equal(needsRefit(l.composer, l.tuningControls, null), false, '时钟走一秒、宽度没变：不重测');
  width = 500 + RELAX_WIDEN_PX + 10;
  assert.equal(needsRefit(l.composer, l.tuningControls, null), true, '容器变宽：试着回退');
  width = 500;
  kids[2].hidden = true;
  assert.equal(needsRefit(l.composer, l.tuningControls, null), true, '小标签变少：试着回退');
  const hidden = layout({ needs: 1200, avail: 700 });
  hidden.tuningControls.getClientRects = () => [];
  assert.equal(needsRefit(hidden.composer, hidden.tuningControls, null), false, '不可见：不动');
});

test('挂载：尺寸、文字、显隐、停止键出现时下一帧检查；销毁后停掉观察器与待跑的帧', () => {
  const frames = []; const observed = []; const cancelled = []; let disconnected = 0;
  const window = {
    requestAnimationFrame: fn => { frames.push(fn); return frames.length; }, cancelAnimationFrame: id => cancelled.push(id),
    ResizeObserver: class { constructor(cb) { this.cb = cb; } observe(t) { observed.push(['resize', t]); } disconnect() { disconnected += 1; } },
    MutationObserver: class { constructor(cb) { this.cb = cb; window.__mutate = cb; } observe(t, o) { observed.push(['mutation', t, o]); } disconnect() { disconnected += 1; } },
  };
  const { composer, tuningControls } = layout({ needs: 740, avail: 700 });
  const rail = { scrollWidth: 700, clientWidth: 700 };
  const fit = mountComposerFit({ window, composer, tuningControls, rail });
  assert.equal(frames.length, 1, '挂载时排一次');
  frames.shift()();
  assert.equal(composer.dataset.fit, '1');
  assert.deepEqual(observed.map(o => o[0]), ['resize', 'resize', 'mutation']);
  assert.deepEqual(observed[2][2].attributeFilter, ['hidden', 'class']);
  window.__mutate();
  assert.equal(frames.length, 1, '变化后排下一帧');
  fit.dispose();
  assert.equal(disconnected, 2);
  assert.equal(cancelled.length, 1, '待跑的帧被取消');
  window.__mutate();
  assert.equal(frames.length, 1, '销毁后不再排帧');
  assert.doesNotThrow(() => mountComposerFit({}).refit());
});

test('接线与样式：1 级只收「Enter 发送」；2、3 级压过公司版小标签样式；3 级输入栏解开定高向上长', () => {
  const renderer = fs.readFileSync(path.join(ROOT, 'renderer/renderer.js'), 'utf8');
  assert.match(renderer, /require\('\.\/composer-fit'\)\.mountComposerFit\(\{ window, composer, tuningControls, rail: composerRail, onChange: /);
  assert.match(renderer, /composerSize\.dispose\(\);\r?\n\s*bar\._composerFit\?\.dispose\(\);/);
  assert.match(renderer, /if \(speedChip\.dataset\.rawLabel !== speedText\)/, '速度标签值变了才写');
  const css = fs.readFileSync(path.join(ROOT, 'renderer/styles/fixed-session-layout.css'), 'utf8');
  assert.match(css, /\.composer\[data-fit\] \.composer-hint \{ display: none; \}/);
  assert.match(css, /:root body :is\(#terminal-panel, \.split-secondary, \.gms-member-view, \.terminal-panel\) \.composer:is\(\[data-fit='2'\], \[data-fit='3'\]\) \.composer-tuning-controls :is\(\.composer-chip, \.fi-bridge-reference\) \{ padding: 0 5px; \}/);
  assert.match(css, /\.composer\[data-fit='3'\] \.composer-tuning-controls \{ flex-wrap: wrap; overflow-x: visible;/);
  assert.match(css, /\.composer\[data-fit='3'\] \.floating-input-box \{ height: calc\(1lh \+ 18px\);/);
  assert.match(css, /\.floating-input-bar\.visible:has\(\.composer\[data-fit='3'\]\) \{ flex-basis: auto; height: auto; min-height: 164px; max-height: 240px; \}/);
  assert.match(renderer, /stopBtn\.dataset\.rawLabel !== '停止'/, '停止键文字值变了才写');
  assert.match(renderer, /if \(modelChip\.hidden !== !rail\.model\.visible\)/, '小标签显隐值变了才写');
});


test('上下文余量：内容没变就不写 DOM（每秒时钟重画不触发重排）', () => {
  const { createComposerContext } = require('../renderer/composer-context');
  let writes = 0;
  const node = () => { const n = { dataset: {}, style: { setProperty() { writes += 1; } }, attrs: {}, children: [],
    set hidden(v) { writes += 1; this._h = v; }, get hidden() { return this._h; },
    set textContent(v) { writes += 1; this._t = v; }, get textContent() { return this._t; },
    set title(v) { writes += 1; this._title = v; }, get title() { return this._title; },
    setAttribute() { writes += 1; }, removeAttribute() { writes += 1; }, appendChild() {}, append() {} }; return n; };
  const ctx = createComposerContext({ createElement: node });
  const c = { visible: true, percent: 30, level: 'ok', title: '已用 30%' };
  ctx.update(c, 'GLM');
  const first = writes;
  assert.ok(first > 0);
  for (let i = 0; i < 5; i += 1) ctx.update({ ...c }, 'GLM');
  assert.equal(writes, first, '同样内容重画 5 次不写 DOM');
  ctx.update({ ...c, percent: 31 }, 'GLM');
  assert.ok(writes > first, '变了才写');
});

test('拖过输入框高度的用户：工具条排成多排（3 级）时整栏让出高度锁按内容长高，回到 2 级再按原样锁高', () => {
  const { mountComposerSize, HEIGHT_KEY } = require('../renderer/composer-size');
  const style = () => { const m = new Map(); return { m, setProperty: (k, v, p) => m.set(k, p ? `${v}!${p}` : v), removeProperty: k => m.delete(k), getPropertyValue: k => m.get(k) || '' }; };
  let fit = '';
  const panel = { clientHeight: 900 };
  const input = { style: style(), getClientRects: () => [{}], getBoundingClientRect: () => ({ height: 120 }) };
  const handle = { setAttribute() {}, addEventListener() {}, setPointerCapture() {} };
  // 栏高照真实情形：锁了就是锁的值；height:auto 时 3 级按内容 260，退出 3 级的那一刻内容栈回绝对定位、栏塌回样式表的 164；
  // 从没写过行内高度时，样式表 164 + 拖高后输入框撑出的 210。
  const host = { style: style(), classList: { contains: () => false }, closest: () => panel, prepend() {},
    getBoundingClientRect: () => {
      const h = host.style.m.get('height');
      if (h && h !== 'auto') return { height: parseFloat(h) };
      if (h === 'auto') return { height: fit === '3' ? 260 : 164 };
      return { height: 210 };
    },
    querySelector: sel => (sel === '.composer[data-fit="3"]' && fit === '3' ? {} : null) };
  const doc = { createElement: tag => (tag === 'div' ? Object.assign(handle, { className: '', title: '', tabIndex: 0 }) : { setAttribute() {}, addEventListener() {} }) };
  const before = { parentNode: { insertBefore() {} } };
  const win = { ResizeObserver: class { observe() {} disconnect() {} } };
  const size = mountComposerSize({ document: doc, window: win, storage: { getItem: k => (k === HEIGHT_KEY ? '120' : null), setItem() {} }, host, input, before });
  assert.equal(host.style.m.get('height'), '210px', '平时：按一排工具条锁高');
  fit = '3';
  size.apply();
  assert.equal(host.style.m.get('height'), 'auto', '3 级：整栏按内容长高');
  assert.equal(host.style.m.get('max-height'), 'none');
  assert.equal(input.style.m.get('height'), '120px!important', '输入框仍是用户拖的高度');
  fit = '2';
  size.apply();
  assert.equal(host.style.m.get('height'), '210px', '3 级（栏塌回 164）退回 2 级：用缓存的单排高度恢复，不压扁');
  fit = '3'; size.apply(); fit = ''; size.apply();
  assert.equal(host.style.m.get('height'), '210px', '再来回一次仍正常');
  const renderer = fs.readFileSync(path.join(ROOT, 'renderer/renderer.js'), 'utf8');
  assert.match(renderer, /mountComposerFit\(\{ window, composer, tuningControls, rail: composerRail, onChange: \(\) => composerSize\.apply\(\) \}\)/);
});

test('级别变了才回调 onChange（输入栏高度偏好据此重算）', () => {
  const frames = []; const calls = [];
  const window = { requestAnimationFrame: fn => { frames.push(fn); return frames.length; }, cancelAnimationFrame() {} };
  const { composer, tuningControls } = layout({ needs: 740, avail: 700 });
  mountComposerFit({ window, composer, tuningControls, rail: null, onChange: level => calls.push(level) });
  frames.shift()();
  assert.deepEqual(calls, ['1']);
});
