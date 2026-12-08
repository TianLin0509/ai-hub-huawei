'use strict';
// 设置 →「字体与大小」（2026-12-08）：界面大小按百分比、旧缩放级别迁移、会话栏标题字号、界面字体、重启后保持。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const presets = require('../renderer/display-presets.js');
const appearance = require('../renderer/appearance-settings.js');
const { CARD_FONT_STACKS } = require('../renderer/card-display-settings.js');

function memoryStorage(init = {}) {
  const data = { ...init };
  return {
    getItem: k => (k in data ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); },
    removeItem: k => { delete data[k]; },
    data,
  };
}

function el(extra = {}) {
  const listeners = {};
  return {
    style: { props: {}, setProperty(k, v) { this.props[k] = v; }, removeProperty(k) { delete this.props[k]; } },
    dataset: {}, hidden: true, children: [], textContent: '', value: '', options: [],
    classList: { contains: () => false },
    listeners,
    setAttribute() {}, hasAttribute: () => false,
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    fire(type) { (listeners[type] || []).forEach(fn => fn({ target: this })); },
    append(...n) { this.children.push(...n); }, appendChild(n) { this.children.push(n); },
    querySelectorAll() { return []; }, querySelector() { return el(); }, contains() { return false; },
    get nextElementSibling() { return { textContent: '' }; },
    ...extra,
  };
}

function fakeDocument({ nodes = {}, hwShell = false, canvasWidths = null, resets = [] } = {}) {
  const root = el({ hasAttribute: name => hwShell && name === 'data-hw-shell' });
  const view = { innerWidth: 1440, addEventListener() {}, requestAnimationFrame: fn => fn() };
  const base = { 'display-preset-switch': el(), 'display-preset-settings': el(), 'btn-display-settings': el(), ...nodes };
  return {
    documentElement: root,
    defaultView: view,
    getElementById: id => base[id] || nodes[id] || null,
    querySelector: () => null,
    querySelectorAll: sel => (sel === '[data-appearance-reset]' ? resets : []),
    createElement: tag => (tag === 'canvas' && canvasWidths
      ? { getContext: () => ({ font: '', measureText() { return { width: canvasWidths(this.font) }; } }) }
      : el()),
    addEventListener() {},
  };
}

function makePresets(document, storage, extra = {}) {
  const calls = { zoom: [] };
  const api = presets.createDisplayPresets({
    document, storage, fontSize: 16, applyFont() {}, applyTerminalFont() {},
    applyZoom: p => calls.zoom.push(p), onLayoutChange() {}, ...extra,
  });
  return { api, calls };
}

test('迁移：旧缩放级别（每档 1.2 倍）换算成最接近的 5% 档，并限在 90%–150%', () => {
  assert.equal(presets.zoomLevelToPercent(0), 100);
  assert.equal(presets.zoomLevelToPercent(1), 120);
  assert.equal(presets.zoomLevelToPercent(-1), 90, '83% → 85% 档再抬到下限 90%');
  assert.equal(presets.zoomLevelToPercent(2), 145, '144% → 145%，升级后不明显变小');
  assert.equal(presets.zoomLevelToPercent(3), 150, '173% 压到上限 150%');
  assert.equal(presets.zoomLevelToPercent(4), 150);
  assert.equal(presets.zoomLevelToPercent(-3), 90);
  assert.equal(presets.zoomLevelToPercent(5), 150);
  assert.equal(presets.zoomLevelToPercent('坏值'), 100);
});

test('迁移：存过的显示参数里只有 zoomLevel 时读成 zoomPercent；已有 zoomPercent 的以它为准', () => {
  const s1 = memoryStorage({ [presets.STORAGE_KEY]: JSON.stringify({ mode: 'desktop', desktop: { zoomLevel: 1 }, phone: { zoomLevel: -1 } }) });
  const st1 = presets.loadPresets(s1, { fontSize: 16, zoomLevel: 0 });
  assert.equal(st1.desktop.zoomPercent, 120);
  assert.equal(st1.phone.zoomPercent, 90);
  assert.equal('zoomLevel' in st1.desktop, false, '旧字段不再写回');
  const s2 = memoryStorage({ [presets.STORAGE_KEY]: JSON.stringify({ desktop: { zoomLevel: 3, zoomPercent: 105 } }) });
  assert.equal(presets.loadPresets(s2, {}).desktop.zoomPercent, 105);
  // 从没开过显示参数面板：只有旧的全局缩放键（由 renderer.js 传进来的级别）。
  assert.equal(presets.loadPresets(memoryStorage(), { fontSize: 16, zoomLevel: 1 }).desktop.zoomPercent, 120);
  assert.equal(presets.loadPresets(memoryStorage(), { fontSize: 16, zoomPercent: 110 }).desktop.zoomPercent, 110);
  assert.equal(presets.loadPresets(memoryStorage(), {}).desktop.zoomPercent, 100, '新用户默认 100%');
});

test('取值范围：界面大小 90–150 按 5% 取整，标题字号 11–15，没设置保持 null（跟随主题）', () => {
  assert.equal(presets.normalizeZoomPercent(97), 95);
  assert.equal(presets.normalizeZoomPercent(98), 100);
  assert.equal(presets.normalizeZoomPercent(60), 90);
  assert.equal(presets.normalizeZoomPercent(300), 150);
  assert.equal(presets.normalizeZoomPercent(147), 145);
  const p = presets.normalizeProfile({ sessionTitleFontSize: 9, zoomPercent: 171 }, {});
  assert.equal(p.sessionTitleFontSize, 11);
  assert.equal(p.zoomPercent, 150);
  assert.equal(presets.normalizeProfile({ sessionTitleFontSize: 40 }, {}).sessionTitleFontSize, 15);
  assert.equal(presets.normalizeProfile({}, { sessionTitleFontSize: null }).sessionTitleFontSize, null);
});

test('会话栏标题字号：设置后打开覆盖开关并写变量，恢复默认后撤掉，回到主题原字号', () => {
  const document = fakeDocument();
  const { api } = makePresets(document, memoryStorage());
  api.init();
  assert.equal(document.documentElement.dataset.sessionTitleFont, undefined, '默认不覆盖');
  assert.equal(api.sessionTitleFont(), 12, '公开版主题默认 12px');
  assert.equal(api.update('sessionTitleFontSize', 11), 11);
  assert.equal(document.documentElement.dataset.sessionTitleFont, 'custom');
  assert.equal(document.documentElement.style.props['--display-session-title-font'], '11px');
  assert.equal(api.update('sessionTitleFontSize', null), null);
  assert.equal(document.documentElement.dataset.sessionTitleFont, undefined);
  assert.equal(document.documentElement.style.props['--display-session-title-font'], undefined);
  // 公司外壳的默认是 14px。
  const hw = fakeDocument({ hwShell: true });
  assert.equal(presets.defaultSessionTitleFont(hw), 14);
});

test('CSS：标题字号覆盖规则用两个 id，压得过公司外壳（一个 id）的标题字号，且只在设置过时生效', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'display-presets.css'), 'utf8');
  assert.match(css, /:root\[data-session-title-font\] body #session-sidebar #session-list :is\(\.sl-title,\.session-name\) \{ font-size:var\(--display-session-title-font\); \}/);
  const hw = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'hw-mid.css'), 'utf8');
  const hwRule = hw.split('\n').find(l => /\.sl-title \{ font-size/.test(l));
  assert.ok(hwRule && (hwRule.match(/#/g) || []).length === 1, '公司外壳标题规则仍只有一个 id');
});

test('两边同步：显示参数面板改的和「字体与大小」改的是同一份数据，并都会通知刷新', () => {
  const storage = memoryStorage();
  const document = fakeDocument();
  const { api, calls } = makePresets(document, storage);
  api.init();
  const seen = [];
  api.onChange(profile => seen.push(profile.zoomPercent));
  api.update('zoomPercent', 112);
  assert.equal(api.profile.zoomPercent, 110);
  assert.equal(calls.zoom.at(-1), 110, '缩放立即生效（按百分比）');
  api.record('zoomPercent', 120); // 工具栏 A+/A− 与面板滑块走 record
  assert.deepEqual(seen.slice(-2), [110, 120]);
  assert.equal(JSON.parse(storage.getItem(presets.STORAGE_KEY)).desktop.zoomPercent, 120);
});

test('重启后保持：界面大小、标题字号、界面字体从本机存储读回', () => {
  const storage = memoryStorage();
  const first = makePresets(fakeDocument(), storage).api;
  first.init();
  first.update('zoomPercent', 90);
  first.update('sessionTitleFontSize', 13);
  storage.setItem(appearance.UI_FONT_KEY, 'dengxian');
  // 模拟重开：新文档、同一份存储。
  const document = fakeDocument();
  const { api, calls } = makePresets(document, storage);
  api.init();
  assert.equal(api.profile.zoomPercent, 90);
  assert.equal(calls.zoom.at(-1), 90);
  assert.equal(document.documentElement.style.props['--display-session-title-font'], '13px');
  assert.equal(appearance.loadUiFont(storage), 'dengxian');
});

test('界面字体：选中后覆盖通用字体变量（公开版与公司外壳都改），系统默认时全部撤掉', () => {
  const document = fakeDocument();
  assert.equal(appearance.applyUiFont(document, 'yahei'), 'yahei');
  const props = document.documentElement.style.props;
  for (const name of ['--hub-ui-font', '--font-sans', '--hw-font']) assert.match(props[name], /^"Microsoft YaHei UI"/);
  assert.equal(document.documentElement.dataset.uiFont, 'yahei');
  assert.equal(appearance.applyUiFont(document, '乱写'), 'system');
  assert.deepEqual(Object.keys(props), []);
  assert.equal(document.documentElement.dataset.uiFont, undefined);
  assert.match(CARD_FONT_STACKS.system, /^var\(--hub-ui-font, /, '卡片字体默认项跟随界面字体');
});

test('界面字体：本机没装的选项置灰并注明，当前选中的仍可见', () => {
  // 只有 DengXian 让字宽变化（视为已装），其余都和后备字体一样宽（视为没装）。
  const canvasWidths = font => (font.includes('DengXian') ? 120 : 100);
  const option = (value) => ({ value, disabled: false, textContent: '' });
  const options = ['system', 'yahei', 'dengxian', 'sourcehan'].map(option);
  const font = el({ options });
  const zoom = el(); const title = el(); const note = el();
  const resets = [el({ dataset: { appearanceReset: 'uiFont' } }), el({ dataset: { appearanceReset: 'zoomPercent' } })];
  const storage = memoryStorage({ [appearance.UI_FONT_KEY]: 'sourcehan' });
  const document = fakeDocument({ canvasWidths, resets, nodes: { 'cfg-ui-zoom': zoom, 'cfg-ui-font-family': font, 'cfg-session-title-font': title, 'cfg-appearance-note': note } });
  const { api, calls } = makePresets(document, storage);
  api.init();
  const ui = appearance.mountAppearanceSettings({ document, storage, displayPresets: api });
  const byId = Object.fromEntries(options.map(o => [o.value, o]));
  assert.equal(byId.system.disabled, false);
  assert.equal(byId.dengxian.disabled, false);
  assert.equal(byId.yahei.disabled, true);
  assert.match(byId.yahei.textContent, /本机未安装/);
  assert.equal(byId.sourcehan.disabled, false, '当前选中的即使没装也不置灰');
  assert.equal(note.hidden, false);
  // 拖动界面大小：立即生效、两边数据一致。
  zoom.value = '115'; zoom.fire('input');
  assert.equal(calls.zoom.at(-1), 115);
  assert.equal(api.profile.zoomPercent, 115);
  // 选字体：立即套用并记住。
  font.value = 'dengxian'; font.fire('change');
  assert.equal(ui.font, 'dengxian');
  assert.equal(storage.getItem(appearance.UI_FONT_KEY), 'dengxian');
  assert.match(document.documentElement.style.props['--font-sans'], /DengXian/);
  // 恢复默认。
  resets[0].fire('click');
  assert.equal(ui.font, 'system');
  assert.equal(storage.getItem(appearance.UI_FONT_KEY), null);
  resets[1].fire('click');
  assert.equal(api.profile.zoomPercent, 100);
  assert.equal(zoom.value, '100');
});

test('页面接线：设置页有「字体与大小」页签和三项控件，渲染进程挂上模块，缩放改用百分比', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  for (const id of ['cfg-ui-zoom', 'cfg-ui-font-family', 'cfg-session-title-font', 'cfg-appearance-section']) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(html, /id="cfg-ui-zoom" min="90" max="150" step="5"/);
  const { TABS } = require('../renderer/config-settings-tabs.js');
  assert.ok(TABS.some(t => t.id === 'appearance' && t.label === '字体与大小'));
  const renderer = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');
  assert.match(renderer, /appearance-settings'\)\.mountAppearanceSettings\(/, '渲染进程挂上「字体与大小」模块');
  assert.ok(renderer.includes('webFrame.setZoomFactor(percent / 100)'));
  assert.ok(!/webFrame\.setZoomLevel\(/.test(renderer), '不再按 1.2 倍一档的缩放级别');
});

test('加载顺序：renderer.js 先于设置弹窗 HTML 执行时，字体先套上，控件等页面解析完再接线', () => {
  const storage = memoryStorage({ [appearance.UI_FONT_KEY]: 'yahei' });
  const nodes = {};
  const document = fakeDocument({ nodes });
  document.readyState = 'loading';
  let ready = null;
  document.addEventListener = (type, fn) => { if (type === 'DOMContentLoaded') ready = fn; };
  const { api } = makePresets(document, storage);
  api.init();
  const ui = appearance.mountAppearanceSettings({ document, storage, displayPresets: api });
  assert.equal(document.documentElement.dataset.uiFont, 'yahei', '字体在接线前就生效');
  assert.equal(typeof ready, 'function');
  const zoom = el(); const font = el({ options: [] }); const title = el();
  Object.assign(nodes, { 'cfg-ui-zoom': zoom, 'cfg-ui-font-family': font, 'cfg-session-title-font': title });
  ready();
  zoom.value = '95'; zoom.fire('input');
  assert.equal(api.profile.zoomPercent, 95, '接线后拖动立即生效');
  assert.equal(ui.font, 'yahei');
  assert.equal(typeof ui.refreshFonts, 'function');
});

test('标题默认字号不滞后：没单独设置时改「输入框与标题字号」，标题字号默认值跟着重量', () => {
  const document = fakeDocument();
  const root = document.documentElement;
  // 公开主题的标题 = 输入框与标题字号 − 1（display-presets.css），这里用计算样式模拟。
  const sample = {};
  document.querySelector = sel => (sel.includes('sl-title') ? sample : null);
  document.defaultView.getComputedStyle = () => ({ fontSize: `${parseInt(root.style.props['--display-ui-font'] || '13px', 10) - 1}px` });
  const { api } = makePresets(document, memoryStorage());
  api.init();
  assert.equal(api.sessionTitleFont(), 12);
  api.update('uiFontSize', 15);
  assert.equal(api.sessionTitleFont(), 14, '改后立即量到新的默认字号');
  api.record('uiFontSize', 12); // 显示参数面板走 record
  assert.equal(api.sessionTitleFont(), 11);
  api.update('sessionTitleFontSize', 13);
  assert.equal(api.sessionTitleFont(), 13, '单独设置后以它为准');
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'display-presets.js'), 'utf8');
  assert.match(source, /uiFontSize:'输入框与标题字号'/, '面板里的名字写明它也管标题');
});
