'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cw = require('../renderer/card-width');
const { fitSessionWidth, sessionRoom, createDisplayPresets, PHONE, DESKTOP_SESSION_WIDTH } = require('../renderer/display-presets');

function memoryStorage(init = {}) {
  const map = new Map(Object.entries(init));
  return { getItem: k => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k), map };
}
function fakeRoot() { return { dataset: {} }; }

test('卡片列宽：标准 880 / 宽 1200 / 铺满 = 卡片区宽，窄时都不超过可用宽度', () => {
  assert.equal(cw.cardColumnWidth('standard', 2000), 880);
  assert.equal(cw.cardColumnWidth('wide', 2000), 1200);
  assert.equal(cw.cardColumnWidth('fill', 2000), 2000);
  assert.equal(cw.cardColumnWidth('standard', 700), 700);
  assert.equal(cw.cardColumnWidth('wide', 1000), 1000);
  assert.equal(cw.cardColumnWidth('fill', -5), 0);
  assert.equal(cw.cardColumnWidth('乱写', 2000), 880, '未知档位按标准算');
});

test('档位归一：只认三档，其他一律回到标准', () => {
  for (const m of cw.MODES) assert.equal(cw.normalizeCardWidth(m), m);
  for (const bad of [null, undefined, '', 'WIDE', 'full', 1200]) assert.equal(cw.normalizeCardWidth(bad), 'standard');
});

test('持久化：宽 / 铺满写进本机，选回标准就删掉记录；存储坏了也不报错', () => {
  const s = memoryStorage();
  assert.equal(cw.loadCardWidth(s), 'standard');
  cw.saveCardWidth(s, 'wide');
  assert.equal(s.getItem(cw.STORAGE_KEY), 'wide');
  assert.equal(cw.loadCardWidth(s), 'wide');
  cw.saveCardWidth(s, 'fill');
  assert.equal(cw.loadCardWidth(s), 'fill');
  cw.saveCardWidth(s, 'standard');
  assert.equal(s.map.has(cw.STORAGE_KEY), false);
  assert.equal(cw.loadCardWidth(memoryStorage({ [cw.STORAGE_KEY]: 'garbage' })), 'standard');
  const broken = { getItem() { throw new Error('x'); }, setItem() { throw new Error('x'); }, removeItem() { throw new Error('x'); } };
  assert.equal(cw.loadCardWidth(broken), 'standard');
  assert.equal(cw.saveCardWidth(broken, 'wide'), 'wide');
});

test('标准档页面上不留任何标记（默认布局原样），宽 / 铺满才打标记', () => {
  const root = fakeRoot();
  cw.applyCardWidth(root, 'wide');
  assert.equal(root.dataset.cardWidth, 'wide');
  cw.applyCardWidth(root, 'fill');
  assert.equal(root.dataset.cardWidth, 'fill');
  cw.applyCardWidth(root, 'standard');
  assert.equal('cardWidth' in root.dataset, false);
});

test('样式只挂在 data-card-width 上：没有标记时不改任何卡片规则', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'card-width.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@(container|media)[^{]*\{/g, ''); // 外层条件只收窄生效范围，里面的规则照样要限定在宽 / 铺满档
  const selectors = css.split('}').map(r => r.split('{')[0].trim()).filter(Boolean);
  for (const sel of selectors) {
    if (sel.startsWith('#card-width-switch') || sel.startsWith('.card-width-quick')) continue; // 两个开关自身的样式
    for (const part of sel.split(',')) assert.match(part.trim(), /^:root\[data-card-width/, `规则必须限定在宽 / 铺满档：${part.trim()}`);
  }
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.ok(html.includes('href="styles/card-width.css"'), 'index.html 引入了 card-width.css');
});

test('会话栏让位：窗口变窄时拖宽过的会话栏缩回，主区至少留 640px，但不窄过默认宽', () => {
  assert.equal(fitSessionWidth(null, 1000, DESKTOP_SESSION_WIDTH), null, '没拖过不管（默认布局不变）');
  assert.equal(fitSessionWidth(560, 2560, DESKTOP_SESSION_WIDTH), 560);
  assert.equal(fitSessionWidth(560, 1100, DESKTOP_SESSION_WIDTH), 460);
  assert.equal(fitSessionWidth(560, 700, DESKTOP_SESSION_WIDTH), 224, '再窄也不低于电脑默认 224');
  assert.equal(fitSessionWidth(160, 700, DESKTOP_SESSION_WIDTH), 160, '用户拖窄的不会被放宽');
  assert.equal(fitSessionWidth(PHONE.sessionWidth, 600, PHONE.sessionWidth), 200, '手机预设默认宽不受窗口影响');
  assert.equal(fitSessionWidth(400, NaN, 224), 400, '拿不到窗口宽度时保持原值');
});

test('会话栏让位扣掉左侧导航实测宽（导航展开到 232px 时主区仍留 640px）', () => {
  const doc = { defaultView: { innerWidth: 1440 }, getElementById: id => (id === 'scene-rail' ? { getBoundingClientRect: () => ({ width: 232 }) } : null) };
  assert.equal(sessionRoom(doc), 1208);
  assert.equal(fitSessionWidth(560, sessionRoom(doc), DESKTOP_SESSION_WIDTH), 560);
  doc.defaultView.innerWidth = 1100;
  assert.equal(fitSessionWidth(560, sessionRoom(doc), DESKTOP_SESSION_WIDTH), 228, '1100 − 232 − 640');
  const noRail = { defaultView: { innerWidth: 1100 }, getElementById: () => null };
  assert.equal(sessionRoom(noRail), 1100);
});

// 最小 DOM 替身：只实现 createDisplayPresets 用到的接口。
function fakeDom({ innerWidth, railWidth, saved }) {
  const listeners = {};
  const observers = [];
  const el = (extra = {}) => ({
    style: { props: {}, setProperty(k, v) { this.props[k] = v; }, removeProperty(k) { delete this.props[k]; } },
    dataset: {}, hidden: true, children: [], textContent: '',
    setAttribute() {}, addEventListener() {}, append(...n) { this.children.push(...n); }, appendChild(n) { this.children.push(n); },
    querySelectorAll() { return []; }, querySelector() { return el(); }, contains() { return false; },
    get nextElementSibling() { return { textContent: '' }; }, ...extra,
  });
  const rail = el({ getBoundingClientRect: () => ({ width: railWidth }) });
  const view = {
    innerWidth,
    addEventListener: (t, fn) => { (listeners[t] ||= []).push(fn); },
    requestAnimationFrame: fn => fn(),
    ResizeObserver: class { constructor(fn) { this.fn = fn; observers.push(this); } observe() {} },
  };
  const root = el();
  const nodes = { 'display-preset-switch': el(), 'display-preset-settings': el(), 'btn-display-settings': el(), 'scene-rail': rail };
  const document = { documentElement: root, defaultView: view, getElementById: id => nodes[id] || null, createElement: () => el(), addEventListener() {} };
  const storage = memoryStorage(saved ? { 'hub.displayPresets.v1': JSON.stringify(saved) } : {});
  return { document, view, root, rail, listeners, observers, storage };
}
function makePresets(dom) {
  return createDisplayPresets({ document: dom.document, storage: dom.storage, fontSize: 16, zoomLevel: 0, applyFont() {}, applyTerminalFont() {}, applyZoom() {}, onLayoutChange() {} });
}

test('窗口缩放联动：拖宽的会话栏随窗口变窄让位、放大还原，存下的值不变', () => {
  const dom = fakeDom({ innerWidth: 2560, railWidth: 44, saved: { mode: 'desktop', desktop: { sessionWidth: 560 } } });
  const presets = makePresets(dom);
  presets.init();
  assert.equal(dom.root.style.props['--display-session-width'], '560px');
  dom.view.innerWidth = 1100;
  dom.listeners.resize.forEach(fn => fn());
  assert.equal(dom.root.style.props['--display-session-width'], '416px', '1100 − 44 − 640');
  dom.view.innerWidth = 2560;
  dom.listeners.resize.forEach(fn => fn());
  assert.equal(dom.root.style.props['--display-session-width'], '560px');
  assert.equal(JSON.parse(dom.storage.getItem('hub.displayPresets.v1')).desktop.sessionWidth, 560);
});

test('左侧导航变宽时也重算（不是窗口缩放事件）', () => {
  const dom = fakeDom({ innerWidth: 1100, railWidth: 44, saved: { mode: 'desktop', desktop: { sessionWidth: 400 } } });
  makePresets(dom).init();
  assert.equal(dom.root.style.props['--display-session-width'], '400px');
  dom.rail.getBoundingClientRect = () => ({ width: 232 });
  dom.observers.forEach(o => o.fn());
  assert.equal(dom.root.style.props['--display-session-width'], '228px');
});

test('没拖过会话栏时，窗口怎么缩放都不写宽度变量（默认布局不变）', () => {
  const dom = fakeDom({ innerWidth: 800, railWidth: 44 });
  makePresets(dom).init();
  dom.listeners.resize.forEach(fn => fn());
  assert.equal('--display-session-width' in dom.root.style.props, false);
});

test('工具栏卡片宽度按钮（Issue #142）：只在会话卡片视图、两侧有空位或已调宽时出现；提示写当前档和下一档', () => {
  const { quickButtonVisible, quickButtonTitle, STANDARD_PX, ROOM_SLACK_PX } = require('../renderer/card-width');
  const roomy = STANDARD_PX + ROOM_SLACK_PX;
  assert.equal(quickButtonVisible({ sessionView: true, split: false, mode: 'standard', available: roomy }), true);
  assert.equal(quickButtonVisible({ sessionView: true, split: false, mode: 'standard', available: roomy - 1 }), false, '小屏两侧没空位：不出现');
  assert.equal(quickButtonVisible({ sessionView: true, split: false, mode: 'wide', available: 600 }), true, '已经调宽过：窄屏也要能调回来');
  assert.equal(quickButtonVisible({ sessionView: true, split: true, mode: 'standard', available: 2000 }), false, '后台分屏：不出现');
  assert.equal(quickButtonVisible({ sessionView: false, split: false, mode: 'standard', available: 2000 }), false, '非会话页：不出现');
  assert.equal(quickButtonTitle('standard'), '卡片宽度：标准（点一下切到「宽」；「⋯ 更多操作」里也能选）');
  assert.match(quickButtonTitle('wide'), /宽（点一下切到「铺满」/);
  assert.match(quickButtonTitle('fill'), /铺满（点一下切到「标准」/);
  assert.match(quickButtonTitle('???'), /标准/);
});
