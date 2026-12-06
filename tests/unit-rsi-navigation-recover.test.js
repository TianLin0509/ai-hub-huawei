'use strict';
// Issue #159（v5.6.206）：「菜单栏被隐藏之后，很难找到再次打开菜单栏的方式」。
// 功能导航收起后只剩窗口最左边一条淡线。现在：收起时第一次给一行轻提示（只一次、8 秒自动消失），
// Ctrl+Shift+M 一键显示并固定 / 收起，命令面板里也有这一项。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

class El {
  constructor(id = '') { this.id = id; this.children = []; this.attrs = {}; this.listeners = {}; this.dataset = {}; this.textContent = ''; this.parent = null;
    const set = new Set(); this.classList = { add: c => set.add(c), remove: c => set.delete(c), contains: c => set.has(c), toggle: (c, on) => { (on ?? !set.has(c)) ? set.add(c) : set.delete(c); } }; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  fire(type, event = {}) { for (const fn of this.listeners[type] || []) fn({ preventDefault() {}, stopPropagation() {}, ...event }); }
  appendChild(node) { node.parent = this; this.children.push(node); return node; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this); this.parent = null; }
  contains(node) { return node === this || this.children.some(c => c.contains(node)); }
  matches() { return false; }
  focus() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
}

function setup(store = new Map()) {
  const ids = ['app-container', 'rail-edge-trigger', 'rail-pin', 'btn-toggle-navigation', 'scene-rail'];
  const nodes = Object.fromEntries(ids.map(id => [id, new El(id)]));
  const body = new El('body'), root = new El('html');
  const timers = [];
  const win = {
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {},
    Event: class { constructor(type) { this.type = type; } }, getComputedStyle: () => ({ display: 'none' }),
    MutationObserver: class { observe() {} },
  };
  const doc = new El('document');
  Object.assign(doc, { documentElement: root, body, defaultView: win, activeElement: null,
    getElementById: id => nodes[id] || null, createElement: () => new El(), dispatchEvent() {} });
  const file = path.join(__dirname, '..', 'renderer', 'session-first-navigation.js'), localRequire = createRequire(file);
  const stub = { installNavigationArtwork() {}, installRailGroups() {}, installNavigationOrder() {}, installRailBetaGroup() {} };
  const context = vm.createContext({ module: { exports: {} }, globalThis: {},
    require: name => (['./navigation-artwork', './rail-groups', './navigation-order', './rail-beta-group'].includes(name) ? stub : localRequire(name)) });
  vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  context.module.exports.installSessionFirstNavigation(doc);
  return { doc, nodes, body, store, timers };
}
const hints = body => body.children.filter(n => n.className === 'rail-hide-hint');

test('#159: hiding the navigation shows a one-time hint naming the ways back (edge, pin, Ctrl+Shift+M)', () => {
  const { nodes, body, store, timers } = setup();
  nodes['rail-pin'].fire('click'); // 取消固定 = 收起
  assert.equal(nodes['app-container'].classList.contains('rail-hidden'), true);
  const [hint] = hints(body);
  assert.ok(hint, '出现一次性提示');
  assert.match(hint.textContent, /最左边/);
  assert.match(hint.textContent, /Ctrl\+Shift\+M/);
  assert.ok(timers.some(t => t.ms === 8000), '8 秒自动消失');
  // 再收起一次不再提示
  nodes['rail-pin'].fire('click'); nodes['rail-pin'].fire('click');
  assert.equal(hints(body).length, 1);
  assert.equal(store.get('hub.navigationHideHintShown'), '1');
});

test('#159: Ctrl+Shift+M brings the hidden navigation back pinned, and hides it again', () => {
  const store = new Map([['hub.navigationExpanded', 'false'], ['hub.navigationHideHintShown', '1']]);
  const { doc, nodes } = setup(store);
  assert.equal(nodes['app-container'].classList.contains('rail-hidden'), true, '前提：启动时是收起的');
  doc.hubNavigation.toggle(); // 全局快捷键 Ctrl+Shift+M 调的就是它（keyboard-shortcuts.js 捕获阶段）
  assert.equal(nodes['app-container'].classList.contains('rail-hidden'), false);
  assert.equal(store.get('hub.navigationExpanded'), 'true', '找回后记成固定');
  doc.hubNavigation.toggle();
  assert.equal(nodes['app-container'].classList.contains('rail-hidden'), true);
  // 快捷键在全局捕获阶段处理器里，和 Ctrl+Shift+B 同口径
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'keyboard-shortcuts.js'), 'utf8');
  const handler = src.slice(src.indexOf('function handleKeydown(e)'), src.indexOf("document.addEventListener('keydown', handleKeydown, true)"));
  assert.match(handler, /e\.key === 'm' \|\| e\.key === 'M' \|\| e\.code === 'KeyM'\) && document\?\.hubNavigation/);
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'session-first-navigation.js'), 'utf8'), /KeyM/, '导航模块自己不再另挂冒泡阶段的监听');
});

test('#159: the startup state (already hidden) does not pop the hint; the command palette lists the toggle', () => {
  const { body } = setup(new Map([['hub.navigationExpanded', 'false']]));
  assert.equal(hints(body).length, 0, '启动时不打扰');
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'keyboard-shortcuts.js'), 'utf8');
  assert.match(src, /显示 \/ 隐藏功能导航', sub: 'Ctrl\+Shift\+M'/);
});

test('#159 review: hint colours use theme variables defined in base.css; Ctrl+Shift+M ignores key repeat and is listed in the shortcut help', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'navigation-hover.css'), 'utf8');
  const base = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles', 'base.css'), 'utf8');
  const block = css.slice(css.indexOf('.rail-hide-hint {'), css.indexOf('}', css.indexOf('.rail-hide-hint {')));
  // 只查颜色类声明（位置里的 --hw-top 等布局变量带默认值，不在 base.css）
  const colours = block.split(/[;\n]/).filter(l => /^\s*(background|color|border)\s*:/.test(l)).join(';');
  assert.ok(colours.includes('var(--'), '夹具前提：颜色用的是主题变量');
  for (const name of colours.match(/var\(--[\w-]+/g).map(v => v.slice(4))) assert.match(base, new RegExp(name + ':'), name + ' 在 base.css 里有定义');
  const keys = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'keyboard-shortcuts.js'), 'utf8');
  assert.match(keys, /KeyM'\) && document\?\.hubNavigation\) \{[\s\S]{0,200}if \(e\.repeat\) return;/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shortcut-help.js'), 'utf8'), /'Ctrl \+ Shift \+ M', '显示 \/ 隐藏功能导航'/);
});
