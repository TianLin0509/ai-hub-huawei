'use strict';
// Issue #71（v5.6.192）：「长按会出现调整顺序的框线，但是无法拖动」。
// 根因：导航排序只登记安装那一刻已有的入口；HUB-H 的助理、会议、论坛、考勤、PPT、会议室等入口
// 是各页面模块之后才插进导航的，既拖不动、也不能当落点，顺序也存不下。
const test = require('node:test');
const assert = require('node:assert/strict');
const { installNavigationOrder, STORAGE_KEY, HW_STORAGE_KEY } = require('../renderer/navigation-order');
// 公司版发行（community-edition.json 的 target=company）一律用公司键，不等外壳打标记
const DEFAULT_KEY = require('../core/distribution').target === 'company' ? HW_STORAGE_KEY : STORAGE_KEY;

class El {
  constructor(id = '', classes = []) {
    this.id = id; this.children = []; this.parentNode = null; this.dataset = {}; this.title = id; this.hidden = false; this.attrs = {}; this.listeners = {};
    const set = new Set(classes);
    this.classList = { add: c => set.add(c), remove: c => set.delete(c), contains: c => set.has(c), toggle: (c, on) => ((on ?? !set.has(c)) ? set.add(c) : set.delete(c)) };
    const props = {};
    this.style = { setProperty: (k, v, p) => { props[k] = { v, p }; }, getPropertyPriority: k => props[k]?.p || '', removeProperty: k => { delete props[k]; }, get order() { return props.order?.v ?? ''; } };
    this.cssOrder = 0;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  fire(t, e) { for (const fn of this.listeners[t] || []) fn(e); }
  _detach() { if (this.parentNode) { const p = this.parentNode; p.children = p.children.filter(c => c !== this); this.parentNode = null; } }
  append(...nodes) { for (const n of nodes) { n._detach(); n.parentNode = this; this.children.push(n); } this._mutated?.(); }
  insertBefore(n, ref) { n._detach(); n.parentNode = this; const i = ref ? this.children.indexOf(ref) : -1; i < 0 ? this.children.push(n) : this.children.splice(i, 0, n); this._mutated?.(); }
  contains(n) { return n === this || this.children.some(c => c.contains(n)); }
  closest(sel) { const want = sel.split(',').map(s => s.trim().replace(/^\./, '')); for (let e = this; e; e = e.parentNode) if (want.some(c => e.classList.contains(c))) return e; return null; }
  querySelector(sel) { return sel === '.rail-drawer-head' ? this.head : null; }
  querySelectorAll() { return []; }
  get nextSibling() { const c = this.parentNode?.children || []; return c[c.indexOf(this) + 1] || null; }
  setPointerCapture() {}
  focus() {}
  getBoundingClientRect() { const i = this.parentNode ? this.parentNode.children.indexOf(this) : 0; return { top: i * 40, bottom: i * 40 + 40, height: 40, left: 0, right: 60 }; }
}

function setup(saved, { hw = false, key = hw ? HW_STORAGE_KEY : DEFAULT_KEY } = {}) {
  const store = new Map(saved ? [[key, JSON.stringify(saved)]] : []);
  const rail = new El('scene-rail'); rail.head = new El('head');
  const list = new El('list', ['rail-navigation']); list.parentNode = rail;
  const observers = [];
  const listeners = {};
  const win = {
    localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
    getComputedStyle: el => ({ order: el.style.order || String(el.cssOrder) }),
    setTimeout: fn => { win.pending = fn; return 1; }, clearTimeout: () => {}, addEventListener() {},
    MutationObserver: class { constructor(fn) { this.fn = fn; observers.push(this); } observe(node) { node._mutated = () => queueMicrotask(() => this.fn([])); } },
  };
  const doc = {
    defaultView: win, documentElement: { dataset: hw ? { hwShell: '1' } : {} },
    querySelector: sel => (sel === '#scene-rail .rail-navigation' ? list : null),
    getElementById: id => (id === 'scene-rail' ? rail : null),
    createElement: () => new El(),
    addEventListener: (t, fn) => (listeners[t] ||= []).push(fn),
    elementFromPoint: (x, y) => list.children[Math.floor(y / 40)] || null,
  };
  const fire = (t, e) => { for (const fn of listeners[t] || []) fn({ preventDefault() {}, stopImmediatePropagation() {}, ...e }); };
  const nav = id => new El(id, ['btn-shell-nav']);
  // 屏幕上看到的顺序：按生效的 order 排，同值按 DOM 先后（模拟 flex 布局）
  const visual = () => list.children.map((el, i) => ({ el, i, o: Number(win.getComputedStyle(el).order) })).sort((a, b) => a.o - b.o || a.i - b.i).map(x => x.el.id);
  return { visual, store, list, win, doc, fire, nav, ids: () => list.children.map(c => c.id) };
}
const tick = () => new Promise(r => setImmediate(r));

test('#71 精简模式下已排序的「更多」固定在 Beta 后，退出后恢复老顺序', async () => {
  const saved = ['btn-hub-more', 'btn-home'];
  const t = setup(saved, { hw: true });
  const more = t.nav('btn-hub-more'), beta = t.nav('btn-community');
  beta.classList.add('rail-beta-member');
  beta.cssOrder = 90;
  t.list.append(t.nav('btn-home'), beta, more);
  installNavigationOrder(t.doc);
  await tick();
  assert.equal(t.visual()[0], more.id);
  t.doc.documentElement.dataset.hubCompact = '';
  more.cssOrder = 95;
  t.doc.documentElement._mutated();
  await tick();
  assert.equal(more.style.order, '');
  assert.equal(t.visual().at(-1), more.id);
  assert.equal(more.attrs['aria-keyshortcuts'], undefined);
  t.list.fire('pointerdown', { target: more, button: 0, pointerId: 1 });
  assert.equal(t.win.pending, undefined, '长按更多不进入拖排');
  delete t.doc.documentElement.dataset.hubCompact;
  more.cssOrder = 0;
  t.doc.documentElement._mutated();
  await tick();
  assert.equal(t.visual()[0], more.id);
  assert.equal(more.attrs['aria-keyshortcuts'], 'F2');
  assert.deepEqual(JSON.parse(t.store.get(HW_STORAGE_KEY)), saved);
});

test('#71: an entry inserted after install can be long-pressed, dragged and used as a drop target', async () => {
  const t = setup();
  t.list.append(t.nav('btn-home'), t.nav('btn-rules'));
  installNavigationOrder(t.doc);
  // 页面模块之后才插进来的 HUB-H 入口
  const meeting = t.nav('btn-company-meeting'), forum = t.nav('btn-company-forum');
  t.list.insertBefore(meeting, t.list.children[1]);
  t.list.insertBefore(forum, t.list.children[2]);
  await tick();
  assert.deepEqual(t.ids(), ['btn-home', 'btn-company-meeting', 'btn-company-forum', 'btn-rules']);
  assert.match(meeting.title, /长按调整顺序/, '后插的入口也带长按提示');

  // 长按后插入口，拖到最后一个入口下半部
  t.list.fire('pointerdown', { target: meeting, button: 0, clientX: 10, clientY: 50, pointerId: 1, preventDefault() {} });
  t.win.pending();
  t.fire('pointermove', { clientX: 10, clientY: 3 * 40 + 35 });
  assert.deepEqual(t.ids(), ['btn-home', 'btn-company-forum', 'btn-rules', 'btn-company-meeting'], '后插入口能拖动');
  // 再把 home 拖到后插入口 forum 上方（后插入口当落点）
  t.fire('pointerup', {});
  const home = t.list.children[0];
  t.list.fire('pointerdown', { target: home, button: 0, clientX: 10, clientY: 10, pointerId: 2, preventDefault() {} });
  t.fire('pointermove', { clientX: 10, clientY: 1 * 40 + 30 });
  t.fire('pointerup', {});
  assert.deepEqual(t.ids(), ['btn-company-forum', 'btn-home', 'btn-rules', 'btn-company-meeting']);
  assert.deepEqual(JSON.parse(t.store.get(DEFAULT_KEY)), ['btn-company-forum', 'btn-home', 'btn-rules', 'btn-company-meeting'], '后插入口的位置也保存');
});

test('#71: after restart, late-inserted entries return to the saved order; untouched users keep the default order', async () => {
  const t = setup(['btn-company-forum', 'btn-home', 'btn-rules', 'btn-company-meeting']);
  t.list.append(t.nav('btn-home'), t.nav('btn-rules'));
  installNavigationOrder(t.doc);
  t.list.insertBefore(t.nav('btn-company-meeting'), t.list.children[1]);
  await tick();
  t.list.insertBefore(t.nav('btn-company-forum'), t.list.children[2]);
  await tick();
  assert.deepEqual(t.ids(), ['btn-company-forum', 'btn-home', 'btn-rules', 'btn-company-meeting']);

  const fresh = setup();
  fresh.list.append(fresh.nav('btn-home'), fresh.nav('btn-rules'));
  installNavigationOrder(fresh.doc);
  fresh.list.insertBefore(fresh.nav('btn-company-meeting'), fresh.list.children[1]);
  await tick();
  assert.deepEqual(fresh.ids(), ['btn-home', 'btn-company-meeting', 'btn-rules'], '没排过序的人：默认顺序不变');
  assert.equal(fresh.store.has(DEFAULT_KEY), false);
});

test('#71: company shell pins entries with CSS order — dragging now changes what is on screen; stale invisible order is ignored', async () => {
  // 旧版长按过的人留下的 v1 顺序（当时屏幕上看不出来），升级后不能突然生效
  const t = setup(['btn-rules', 'btn-meeting', 'btn-home'], { hw: true, key: STORAGE_KEY });
  const home = t.nav('btn-home'), meeting = t.nav('btn-meeting'), rules = t.nav('btn-rules');
  // DOM 顺序 rules, home, meeting；CSS order 把屏幕顺序钉成 home(1) meeting(2) rules(3)
  rules.cssOrder = 3; home.cssOrder = 1; meeting.cssOrder = 2;
  t.list.append(rules, home, meeting);
  installNavigationOrder(t.doc);
  await tick();
  assert.deepEqual(t.visual(), ['btn-home', 'btn-meeting', 'btn-rules'], '升级后默认顺序不变');

  // 长按 home 又不挪：不留下自定义顺序，屏幕顺序不变
  t.list.fire('pointerdown', { target: home, button: 0, clientX: 10, clientY: 10, pointerId: 1, preventDefault() {} });
  t.win.pending();
  t.fire('pointerup', {});
  assert.deepEqual(t.visual(), ['btn-home', 'btn-meeting', 'btn-rules'], '进入编辑时屏幕顺序不跳');
  // 拖 home 到 rules 下半部（DOM 已对齐成屏幕顺序：home meeting rules）
  t.list.fire('pointerdown', { target: home, button: 0, clientX: 10, clientY: 10, pointerId: 1, preventDefault() {} });
  t.fire('pointermove', { clientX: 10, clientY: 2 * 40 + 35 });
  assert.deepEqual(t.visual(), ['btn-meeting', 'btn-rules', 'btn-home'], '拖动时屏幕顺序跟着变');
  t.fire('pointerup', {});
  assert.deepEqual(JSON.parse(t.store.get(HW_STORAGE_KEY)), ['btn-meeting', 'btn-rules', 'btn-home']);
  assert.equal(t.list.classList.contains('nav-custom-order'), true, '排过序后隐藏分组小标题');
});

test('#71: company shell — long-press then finish without moving leaves default order and saves nothing', async () => {
  const t = setup(null, { hw: true });
  const home = t.nav('btn-home'), rules = t.nav('btn-rules');
  rules.cssOrder = 2; home.cssOrder = 1;
  t.list.append(rules, home);
  installNavigationOrder(t.doc);
  t.list.fire('pointerdown', { target: home, button: 0, clientX: 10, clientY: 10, pointerId: 1, preventDefault() {} });
  t.win.pending();
  t.fire('pointerup', {});
  t.fire('keydown', { target: home, key: 'Escape' });
  assert.equal(t.store.has(HW_STORAGE_KEY), false);
  assert.equal(home.style.order, '', '退出编辑后撤掉内联 order，回到默认外观');
  assert.equal(t.list.classList.contains('nav-custom-order'), false);
  assert.deepEqual(t.visual(), ['btn-home', 'btn-rules']);
});

// ---- r7 审查返工：和 Beta 归拢（rail-beta-group.js）共处 ----
// 用带样式观察的假 DOM 同时装上两个模块（审查探针同款），保存的顺序里 Beta 入口排在普通入口前面。
function betaWorld(saved, { hw = false } = {}) {
  let moves = 0;
  const observers = [];
  const notify = node => { for (const o of observers) if (o.targets.has(node) || (o.sub && [...o.targets].some(t => t.contains(node)))) o.queue(); };
  class N {
    constructor(id = '', classes = []) {
      this.id = id; this.children = []; this.parentNode = null; this.dataset = {}; this.title = id; this.hidden = false; this.beta = false; this.listeners = {};
      const set = new Set(classes), self = this;
      this.classList = { add: (...c) => c.forEach(x => set.add(x)), remove: (...c) => c.forEach(x => set.delete(x)), contains: c => set.has(c),
        toggle: (c, on) => { const v = on ?? !set.has(c), was = set.has(c); v ? set.add(c) : set.delete(c); if (was !== v) notify(self); return v; } };
      const props = {};
      this.style = { display: '', setProperty(k, v, p) { props[k] = { v, p }; notify(self); }, getPropertyValue: k => props[k]?.v || '', getPropertyPriority: k => props[k]?.p || '', removeProperty(k) { delete props[k]; notify(self); }, get order() { return props.order?.v || ''; } };
    }
    setAttribute() {} focus() {}
    addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
    fire(t, e) { for (const fn of this.listeners[t] || []) fn(e); }
    _detach() { if (this.parentNode) { const p = this.parentNode; p.children = p.children.filter(c => c !== this); this.parentNode = null; } }
    append(...ns) { for (const n of ns) { n._detach(); n.parentNode = this; this.children.push(n); } moves++; notify(this); }
    insertBefore(n, ref) { n._detach(); n.parentNode = this; const i = ref ? this.children.indexOf(ref) : -1; i < 0 ? this.children.push(n) : this.children.splice(i, 0, n); moves++; notify(this); }
    remove() { if (this.parentNode) { const p = this.parentNode; this._detach(); moves++; notify(p); } }
    get nextElementSibling() { const c = this.parentNode?.children || []; return c[c.indexOf(this) + 1] || null; }
    get nextSibling() { return this.nextElementSibling; }
    contains(n) { return n === this || this.children.some(c => c.contains(n)); }
    closest(sel) { const want = sel.split(',').map(s => s.trim().replace(/^\./, '')); for (let e = this; e; e = e.parentNode) if (want.some(c => e.classList.contains(c))) return e; return null; }
    querySelector(sel) { if (sel === '.rail-drawer-head') return this.head; if (sel === ':scope > .rail-beta') return this.beta ? {} : null; return null; }
    querySelectorAll() { return []; }
    setPointerCapture() {}
    getBoundingClientRect() { const i = this.parentNode ? this.parentNode.children.indexOf(this) : 0; return { top: i * 40, bottom: i * 40 + 40, height: 40 }; }
  }
  class MO { constructor(fn) { this.fn = fn; this.targets = new Set(); this.q = false; observers.push(this); } observe(n, opt) { this.targets.add(n); this.sub = this.sub || !!opt.subtree; } queue() { if (!this.q) { this.q = true; queueMicrotask(() => { this.q = false; this.fn([]); }); } } }
  const store = new Map([[hw ? HW_STORAGE_KEY : DEFAULT_KEY, JSON.stringify(saved)]]);
  const listeners = {};
  const win = { localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }, getComputedStyle: el => ({ order: el.style.order || '0' }),
    setTimeout: fn => { win.pending = fn; return 1; }, clearTimeout() {}, addEventListener() {}, MutationObserver: MO };
  const rail = new N('scene-rail'); rail.head = new N('head');
  const list = new N('list', ['rail-navigation']); list.parentNode = rail; rail.children.push(list);
  const doc = { defaultView: win, documentElement: { dataset: hw ? { hwShell: '1' } : {} }, querySelector: s => (s === '#scene-rail .rail-navigation' ? list : null),
    getElementById: id => (id === 'scene-rail' ? rail : null), createElement: () => new N(), addEventListener: (t, fn) => (listeners[t] ||= []).push(fn),
    elementFromPoint: (x, y) => list.children[Math.floor(y / 40)] || null };
  for (const [id, b] of [['btn-home', 0], ['btn-a', 0], ['btn-b', 0], ['btn-welink', 1], ['btn-community', 1]]) { const e = new N(id, ['btn-shell-nav']); e.beta = !!b; e.parentNode = list; list.children.push(e); }
  const fire = (t, e) => { for (const fn of listeners[t] || []) fn({ preventDefault() {}, stopImmediatePropagation() {}, ...e }); };
  return { list, store, win, fire, doc, moves: () => moves, ids: () => list.children.map(c => c.id || c.className) };
}
// 等观察器安静下来；超过上限就算互相挪动不止
async function settle(w, limit = 200) {
  for (let i = 0; i < limit; i++) { const before = w.moves(); await new Promise(r => setImmediate(r)); if (w.moves() === before) return i; }
  return -1;
}

test('#71 返工 P0: saved order with a Beta entry first does not ping-pong with the Beta group (renderer would hang)', async () => {
  const { installRailBetaGroup } = require('../renderer/rail-beta-group');
  for (const hw of [false, true]) {
    for (const saved of [['btn-welink', 'btn-home', 'btn-a', 'btn-b', 'btn-community'], ['btn-b', 'btn-community', 'btn-a', 'btn-welink', 'btn-home']]) {
      const w = betaWorld(saved, { hw });
      installNavigationOrder(w.doc);
      installRailBetaGroup(w.doc);
      assert.notEqual(await settle(w), -1, `hw=${hw} saved=${saved}`);
      const ids = w.ids();
      assert.deepEqual(ids.slice(-2), ['btn-welink', 'btn-community'], 'Beta 入口留在末尾');
      // 普通入口仍按保存的顺序排
      assert.deepEqual(ids.filter(id => ['btn-home', 'btn-a', 'btn-b'].includes(id)), saved.filter(id => ['btn-home', 'btn-a', 'btn-b'].includes(id)));
    }
  }
});

test('#71 返工 P1: Beta entries are not draggable or drop targets, and keep their order 90 after editing (no snap-back)', async () => {
  const { installRailBetaGroup } = require('../renderer/rail-beta-group');
  const w = betaWorld(['btn-home', 'btn-a', 'btn-b'], { hw: true });
  installNavigationOrder(w.doc);
  installRailBetaGroup(w.doc);
  await settle(w);
  const welink = w.list.children.find(c => c.id === 'btn-welink');
  assert.match(welink.title, /Beta 入口固定在末尾/, 'title explains Beta entries are fixed');
  assert.equal(welink.style.order, '90');
  // 长按 WeLink：不启动拖动
  w.list.fire('pointerdown', { target: welink, button: 0, clientX: 5, clientY: 5, pointerId: 1, preventDefault() {} });
  assert.equal(w.win.pending, undefined, 'long-press on a Beta entry does not start a drag');
  // 长按 home 进入编辑，拖到 WeLink 上：WeLink 不是落点，home 不会跑进 Beta 组
  const home = w.list.children.find(c => c.id === 'btn-home');
  w.list.fire('pointerdown', { target: home, button: 0, clientX: 5, clientY: 5, pointerId: 2, preventDefault() {} });
  w.win.pending();
  const wi = w.list.children.indexOf(welink);
  w.fire('pointermove', { clientX: 5, clientY: wi * 40 + 30 });
  w.fire('pointerup', {});
  w.fire('keydown', { target: home, key: 'Escape' });
  assert.notEqual(await settle(w), -1);
  assert.deepEqual(w.ids().slice(-2), ['btn-welink', 'btn-community']);
  assert.equal(welink.style.order, '90', 'Beta order not overwritten by sorting');
  assert.ok(Number(home.style.order) < 89, 'normal entries stay before the Beta group');
});
