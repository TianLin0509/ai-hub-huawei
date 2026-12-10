'use strict';
// 问题目录闪烁（2026-12-04，Issue #81 #98 + 群反馈：群聊里 AI 思考中目录一直闪，固定展开也闪）。
// 根因两处：① 群聊每次局部更新都让目录整表清空重建（列表回顶、高亮与标题栏重画）；② 群聊整面板重画时目录被销毁重建，
// 新目录先按默认展开宽度量了一次布局再收起，带着过渡动画就从 232px 缩回 38px，标题计数也先按还没滚回原位的消息区算成「1/N」。
// 这里用最小的假 DOM 守住：列表没变不动 DOM、变了只换变的那条、重建的目录接着显示旧目录的第几问与列表位置、
// 窄窗点过的「固定」重建后还在、新目录第一次排版前不带过渡。真实浏览器逐帧对比见 tests/e2e-question-directory-flicker-cdp.js。
const test = require('node:test'), assert = require('node:assert/strict');
const { createCardQuestionNavigator } = require('../renderer/card-question-navigator');

class ClassList {
  constructor() { this.set = new Set(); }
  add(...c) { c.forEach(x => this.set.add(x)); }
  remove(...c) { c.forEach(x => this.set.delete(x)); }
  contains(c) { return this.set.has(c); }
  toggle(c, force) { const on = force === undefined ? !this.set.has(c) : !!force; if (on) this.set.add(c); else this.set.delete(c); return on; }
}
class El {
  constructor(name = '') {
    this.name = name; this.classList = new ClassList(); this.dataset = {}; this.attrs = new Map(); this.children = []; this.parentNode = null;
    this.hidden = false; this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 0; this.clientWidth = 0; this.top = 0; this._text = '';
    this.listeners = {}; this.isConnected = true; this.tabIndex = 0; this.title = ''; this.writes = { innerHTML: 0, insert: 0, remove: 0 };
    const props = new Map();
    this.style = { setProperty: (k, v) => props.set(k, v), getPropertyValue: k => props.get(k) || '' };
  }
  set innerHTML(v) { this.writes.innerHTML++; this._html = v; }
  get innerHTML() { return this._html || ''; }
  set textContent(v) { this._text = String(v); }
  get textContent() { return this._text; }
  get innerText() { return this._text; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  hasAttribute(k) { return this.attrs.has(k); }
  removeAttribute(k) { this.attrs.delete(k); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener() {}
  dispatch(type) { (this.listeners[type] || []).forEach(fn => fn({ preventDefault() {} })); }
  append(...nodes) { nodes.forEach(n => this.appendChild(n)); }
  appendChild(n) { return this.insertBefore(n, null); }
  insertBefore(n, ref) {
    this.writes.insert++;
    if (n.parentNode) n.parentNode.children.splice(n.parentNode.children.indexOf(n), 1);
    const at = ref ? this.children.indexOf(ref) : -1;
    if (at < 0) this.children.push(n); else this.children.splice(at, 0, n);
    n.parentNode = this; return n;
  }
  replaceWith(n) {
    const parent = this.parentNode; if (!parent) return;
    parent.writes.replace = (parent.writes.replace || 0) + 1;
    if (n.parentNode) n.parentNode.children.splice(n.parentNode.children.indexOf(n), 1);
    parent.children[parent.children.indexOf(this)] = n; n.parentNode = parent; this.parentNode = null;
  }
  remove() { if (this.parentNode) { this.parentNode.writes.remove++; this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; } }
  replaceChildren(...nodes) { this.writes.remove += this.children.length; this.children.forEach(c => { c.parentNode = null; }); this.children = []; nodes.forEach(n => this.appendChild(n)); }
  querySelector(sel) { return (this.parts && this.parts[sel]) || null; }
  querySelectorAll(sel) { return (this.all && this.all[sel]) || []; }
  closest() { return null; }
  getBoundingClientRect() { return { top: this.top, height: this.clientHeight || 40, width: 0, bottom: this.top + 40 }; }
  getClientRects() { return [1]; }
  focus() {}
  get offsetTop() { return 0; }
  get offsetHeight() { return 40; }
}
const doc = { createElement: name => new El(name), createDocumentFragment: () => new El('#fragment') };
function makeRoot() {
  const root = new El('nav');
  const track = new El('track'), toggle = new El('toggle'), count = new El('count'), tooltip = new El('tooltip');
  const fold = new El('fold'), unfold = new El('unfold'), foldCount = new El('fold-count');
  root.parts = { '.card-question-nav-track': track, '.question-directory-toggle': toggle, '.question-directory-count': count, '.card-question-nav-tooltip': tooltip,
    '.question-directory-fold': fold, '.question-directory-unfold': unfold, '.question-directory-fold-count': foldCount };
  return { root, track, toggle, count, fold, unfold, foldCount };
}
const storage = new Map();
const win = { localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) }, matchMedia: () => ({ matches: false }) };

// 一个群聊面板：消息区 + 目录；questions 个提问卡，meta 可改。
function mount({ sid, questions = 24, width = 1100, atBottom = true, metas = null }) {
  const layout = new El('layout'); layout.clientWidth = width;
  const overlay = new El('overlay'); overlay.parentElement = layout;
  overlay.clientHeight = 800; overlay.scrollHeight = atBottom ? 800 : 5000; overlay.scrollTop = 0;
  const cards = Array.from({ length: questions }, (_, i) => { const c = new El('card'); c.top = atBottom ? 0 : i * 200; c._text = `第 ${i + 1} 个问题`; return c; });
  const frames = [];
  const parts = makeRoot();
  const nav = createCardQuestionNavigator({ document: doc, window: win, overlay, root: parts.root, layoutElement: layout,
    getActiveSessionId: () => sid, getCurrentView: () => 'card',
    getEntries: () => cards.map((card, i) => ({ card, text: card._text, meta: metas ? metas[i] : '用户提问' })),
    requestAnimationFrame: cb => { frames.push(cb); return frames.length; }, cancelAnimationFrame: () => {} });
  const flush = () => { while (frames.length) frames.shift()(); };
  return { nav, overlay, layout, cards, frames, flush, ...parts };
}

test('列表没变时反复刷新不动目录 DOM：不清空重建、不重写折叠按钮图标', () => {
  const p = mount({ sid: 'group:a' });
  p.nav.refresh();
  assert.equal(p.track.children.length, 24);
  assert.equal(p.count.textContent, '24/24');
  const before = { ...p.track.writes }, toggleWrites = p.toggle.writes.innerHTML, buttons = [...p.track.children];
  for (let i = 0; i < 50; i++) p.nav.refresh();
  assert.deepEqual(p.track.writes, before, '目录列表没有任何插入或删除');
  assert.equal(p.toggle.writes.innerHTML, toggleWrites, '折叠按钮图标只写过一次');
  assert.ok(p.track.children.every((b, i) => b === buttons[i]), '按钮还是原来那些');
  assert.equal(p.count.textContent, '24/24');
});

test('只有一条变了（如「N 位成员已回复」）时只换那一条，其余按钮原样保留', () => {
  const metas = Array.from({ length: 24 }, () => '用户提问');
  const p = mount({ sid: 'group:b', metas });
  p.nav.refresh();
  const buttons = [...p.track.children], removes = p.track.writes.remove;
  metas[5] = '2 位成员已回复';
  p.nav.refresh();
  assert.equal(p.track.children.length, 24);
  assert.ok(p.track.children.every((b, i) => i === 5 ? b !== buttons[i] : b === buttons[i]));
  assert.equal(p.track.writes.remove - removes, 0, '没有删除');
  assert.equal(p.track.writes.replace, 1, '换掉的那条原位替换，其余按钮一个都不挪');
  p.cards.push(Object.assign(new El('card'), { _text: '第 25 个问题' })); metas.push('用户提问');
  p.nav.refresh();
  assert.equal(p.track.children.length, 25);
  assert.ok(p.track.children.slice(0, 24).every((b, i) => i === 5 || b === buttons[i]), '追加新问题不重建前面的');
});

test('群聊整面板重画后新建的目录：接着显示第几问与列表位置，不先闪成「1/N」；第一次排版前不带过渡', () => {
  const first = mount({ sid: 'group:c' });
  first.nav.refresh();
  assert.equal(first.count.textContent, '24/24');
  first.track.scrollTop = 673; first.track.dispatch('scroll'); // 用户滚动目录列表（真实滚动会发 scroll 事件；销毁时不再读 scrollTop，#1227）
  first.nav.dispose();
  // 重画：消息区是新的，还没滚回原位（scrollTop=0，按位置算会是第 1 问）
  const second = mount({ sid: 'group:c', atBottom: false });
  assert.ok(second.root.classList.contains('directory-instant'), '新目录先关掉过渡');
  second.nav.init(); // 绑定消息区滚动（init 也排了一次刷新，下面 flush 时执行，结果相同）
  second.nav.refresh();
  assert.equal(second.count.textContent, '24/24', '沿用旧目录的第几问');
  assert.equal(second.track.scrollTop, 673, '列表滚动位置接着旧的');
  second.flush(); // 两帧后恢复过渡
  assert.ok(!second.root.classList.contains('directory-instant'));
  // 群聊把消息区滚回原位之后，按真实位置算（这里滚到底 → 最后一问）
  second.overlay.scrollTop = 4200; second.overlay.dispatch('scroll'); second.flush();
  assert.equal(second.count.textContent, '24/24');
  // 用户自己滚到顶部 → 第 1 问
  second.overlay.scrollTop = 0; second.overlay.dispatch('scroll'); second.flush();
  assert.equal(second.count.textContent, '1/24');
  second.nav.dispose();
});

test('沿用的第几问在 600 ms 内没有滚动也会按真实位置改回来', async () => {
  const first = mount({ sid: 'group:d' });
  first.nav.refresh(); first.nav.dispose();
  const second = mount({ sid: 'group:d', atBottom: false });
  second.nav.refresh();
  assert.equal(second.count.textContent, '24/24');
  await new Promise(r => setTimeout(r, 650));
  assert.equal(second.count.textContent, '1/24');
  second.nav.dispose();
});

test('窄窗里点过的「固定」在群聊重画后还在；窗口变宽后作废', () => {
  const first = mount({ sid: 'group:e', width: 700 });
  first.nav.init(); first.flush(); // init 给折叠按钮挂上点击，并排一次刷新
  assert.ok(first.root.classList.contains('directory-collapsed'), '窄窗默认收起');
  first.toggle.dispatch('click');
  assert.ok(first.root.classList.contains('directory-pinned'));
  first.nav.dispose();
  const second = mount({ sid: 'group:e', width: 700 });
  second.nav.refresh();
  assert.ok(second.root.classList.contains('directory-pinned'), '重画后仍固定展开');
  second.nav.dispose();
  const wide = mount({ sid: 'group:e', width: 1100 });
  wide.nav.refresh();
  assert.ok(!wide.root.classList.contains('directory-pinned'), '宽窗看宽窗自己的偏好（未固定）');
  wide.nav.dispose();
  const narrowAgain = mount({ sid: 'group:e', width: 700 });
  narrowAgain.nav.refresh();
  assert.ok(narrowAgain.root.classList.contains('directory-pinned'), '只是换了个宽窗实例看过，窄窗的固定不受影响');
  narrowAgain.layout.clientWidth = 1100; narrowAgain.nav.updateLayout();
  narrowAgain.layout.clientWidth = 700; narrowAgain.nav.updateLayout();
  assert.ok(!narrowAgain.root.classList.contains('directory-pinned'), '同一个目录里窗口变宽再变窄，窄窗的固定作废（同原行为）');
  narrowAgain.nav.dispose();
});

test('「收起」：一键收成窄条、不随悬停展开、本机全局记住；新问题到达不自动展开、窄条上的问题数跟着变；默认不收起', () => {
  storage.delete('hub.questionDirectoryFolded.v1');
  const p = mount({ sid: 'group:f' });
  p.nav.init(); p.flush();
  assert.ok(!p.root.classList.contains('directory-folded'), '默认不收起，保持原来的样子');
  p.fold.dispatch('click');
  assert.ok(p.root.classList.contains('directory-folded') && p.root.classList.contains('directory-collapsed'));
  assert.equal(storage.get('hub.questionDirectoryFolded.v1'), '1');
  assert.equal(p.foldCount.textContent, '24');
  p.root.dispatch('mouseenter');
  assert.ok(!p.root.classList.contains('directory-hover-open'), '收起后鼠标移上去不展开、不挡对话');
  const writes = { ...p.track.writes }, classes = [...p.root.classList.set].sort().join(' ');
  p.cards.push(Object.assign(new El('card'), { _text: '第 25 个问题' }));
  p.nav.refresh();
  assert.equal(p.foldCount.textContent, '25', '窄条上的问题数跟着变');
  assert.equal([...p.root.classList.set].sort().join(' '), classes, '新问题到达不改目录状态（不展开、不闪）');
  assert.equal(p.track.writes.remove, writes.remove, '只追加，不重建');
  p.nav.dispose();
  // 全局：别的群、单聊新建的目录也是收起的
  const other = mount({ sid: 'session-x' });
  other.nav.init(); other.flush();
  assert.ok(other.root.classList.contains('directory-folded'));
  other.root.dispatch('click'); // 点窄条空白处展开
  assert.ok(!other.root.classList.contains('directory-folded'));
  assert.equal(storage.get('hub.questionDirectoryFolded.v1'), '0');
  other.fold.dispatch('click'); other.unfold.dispatch('click');
  assert.ok(!other.root.classList.contains('directory-folded'), '展开按钮同样能展开');
  other.nav.dispose();
  storage.delete('hub.questionDirectoryFolded.v1');
});

test('没固定时从窄条展开：直接按悬停展开（不是点了还停在 38px 窄条）', () => {
  storage.delete('hub.questionDirectoryFolded.v1');
  const p = mount({ sid: 'group:g' });
  p.nav.init(); p.flush();
  p.fold.dispatch('click');
  p.unfold.dispatch('click');
  assert.ok(!p.root.classList.contains('directory-collapsed'), '展开可见');
  assert.ok(p.root.classList.contains('directory-hover-open'));
  p.root.dispatch('mouseleave');
  assert.ok(p.root.classList.contains('directory-collapsed'), '鼠标移开照常收回（没固定）');
  p.nav.dispose();
  storage.delete('hub.questionDirectoryFolded.v1');
});

test('问题全部清空时不残留沿用的第几问；新目录沿用期间底栏按钮也沿用旧状态', () => {
  const actionButtons = () => ['top', 'up', 'down', 'latest'].map(action => Object.assign(new El('action'), { dataset: { directoryAction: action }, disabled: false }));
  const first = mount({ sid: 'group:h' });
  first.root.all = { '[data-directory-action]': actionButtons() };
  first.nav.refresh();
  const before = Object.fromEntries(first.root.all['[data-directory-action]'].map(b => [b.dataset.directoryAction, b.disabled]));
  assert.equal(before.latest, true, '在最底下时「回到最新」不可点');
  first.nav.dispose();
  const second = mount({ sid: 'group:h', atBottom: false });
  second.root.all = { '[data-directory-action]': actionButtons() };
  second.nav.refresh();
  const held = Object.fromEntries(second.root.all['[data-directory-action]'].map(b => [b.dataset.directoryAction, b.disabled]));
  assert.deepEqual({ top: held.top, latest: held.latest }, { top: before.top, latest: before.latest }, '首帧底栏不按还没还原的位置变');
  second.cards.length = 0;
  second.nav.refresh();
  second.cards.push(Object.assign(new El('card'), { _text: '新问题', top: 0 }));
  second.nav.refresh();
  assert.equal(second.count.textContent, '1/1', '清空后再来的问题按真实位置算，不沿用清空前的第 24 问');
  second.nav.dispose();
});

test('只加载了最近几张卡（顶上还有「加载更早对话」）时总数带「+」，全部加载后去掉（2026-12-06 压测：只加载 8 张卡时显示 4/4 像是全部）', () => {
  const p = mount({ sid: 'card:older', questions: 4 });
  p.overlay.parts = { ':scope > .card-history-more': new El('button') };
  p.nav.refresh();
  assert.equal(p.count.textContent, '4/4+');
  assert.equal(p.foldCount.textContent, '4+');
  assert.match(p.count.title, /更早的问题还没加载/);
  p.overlay.parts = {};
  p.cards.unshift(Object.assign(new El('card'), { _text: '更早的问题' }));
  p.nav.refresh();
  assert.equal(p.count.textContent, '5/5');
  assert.equal(p.foldCount.textContent, '5');
  assert.equal(p.count.title, '');
});
