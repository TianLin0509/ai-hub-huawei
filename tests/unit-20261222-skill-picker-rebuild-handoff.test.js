'use strict';
// 卡片方式没起来、原地改回终端时，整个输入框拆掉重建（renderer.js session-suspended → session-created）：
// 用户正开着的技能列表随旧输入框一起没了，要重新点；成员版构建「Verify packaged team skill installation and picker」
// 从 v5.6.308 起每版都败在这里（2026-12-22 复现）。现在拆之前记下开着的列表和搜索词，新输入框挂好后原样打开。
const test = require('node:test');
const assert = require('node:assert/strict');
const skills = require('../renderer/composer-codeagent-skills');

// 最小 DOM：列表清空重建时 scrollTop 归零、scrollIntoView 把父容器滚到该项，模拟浏览器行为。
class Node {
  constructor(document, tag, text = '') { this.ownerDocument = document; this.tagName = tag?.toUpperCase(); this.nodeType = tag ? 1 : 3; this.valueText = text; this.childNodes = []; this.dataset = {}; this.style = {}; this.listeners = {}; this.attributes = {}; this.scrollTop = 0; }
  get textContent() { return this.nodeType === 3 ? this.valueText : this.valueText + this.childNodes.map(node => node.textContent).join(''); }
  set textContent(text) { if (this.nodeType === 3) this.valueText = String(text); else { this.replaceChildren(); if (String(text)) this.append(this.ownerDocument.createTextNode(String(text))); } }
  get children() { return this.childNodes.filter(node => node.nodeType === 1); }
  get nextSibling() { const nodes = this.parentNode?.childNodes || []; return nodes[nodes.indexOf(this) + 1] || null; }
  append(...nodes) { for (let node of nodes) { if (typeof node === 'string') node = this.ownerDocument.createTextNode(node); node.remove(); node.parentNode = this; this.childNodes.push(node); } }
  appendChild(node) { this.append(node); return node; }
  insertBefore(node, before) { node.remove(); const at = this.childNodes.indexOf(before); node.parentNode = this; this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, node); }
  replaceChildren(...nodes) { for (const node of this.childNodes) node.parentNode = null; this.childNodes = []; this.valueText = ''; this.scrollTop = 0; this.rebuilds = (this.rebuilds || 0) + 1; this.append(...nodes); }
  remove() { if (this.parentNode) { const list = this.parentNode.childNodes; list.splice(list.indexOf(this), 1); this.parentNode = null; } }
  contains(node) { return node === this || this.childNodes.some(child => child.contains(node)); }
  matches(selector) { if (selector.startsWith('.')) return !!this.className?.split(' ').includes(selector.slice(1)); return false; }
  querySelectorAll(selector) { return this.childNodes.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  setAttribute(key, value) { this.attributes[key] = value; }
  getAttribute(key) { return this.attributes[key]; }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  removeEventListener(name, fn) { this.listeners[name] = (this.listeners[name] || []).filter(item => item !== fn); }
  dispatchEvent(event) { event.target ||= this; for (const fn of this.listeners[event.type] || []) fn(event); return true; }
  focus() { this.ownerDocument.activeElement = this; }
  scrollIntoView() { if (this.parentNode) this.parentNode.scrollTop = this.parentNode.children.indexOf(this) * 30; }
  getBoundingClientRect() { return { left: 20, top: 500, width: 400, height: 30 }; }
}
function dom() {
  const document = { createElement: tag => new Node(document, tag), createTextNode: text => new Node(document, null, text) };
  document.head = new Node(document, 'head'); document.body = new Node(document, 'body');
  document.getElementById = id => [...document.head.childNodes, ...document.body.childNodes].find(node => node.id === id);
  document.addEventListener = () => {}; document.removeEventListener = () => {};
  const input = document.createElement('div'); document.body.append(input);
  const selection = { isCollapsed: true, rangeCount: 1, getRangeAt: () => ({ startContainer: input, startOffset: input.textContent.length }) };
  document.createRange = () => ({ selectNodeContents(node) { this.root = node; }, setEnd(_node, offset) { this.end = offset; }, toString() { return this.root.textContent.slice(0, this.end); } });
  const window = { innerWidth: 1000, getSelection: () => selection, Event: class { constructor(type) { this.type = type; } } };
  return { document, window, input };
}
function timers() {
  let clock = 0, id = 0; const pending = new Map();
  return { now: () => clock, pending,
    setTimer: (fn, ms) => { const key = ++id; pending.set(key, { at: clock + ms, fn }); return key; },
    clearTimer: key => pending.delete(key),
    async advance(ms) {
      const end = clock + ms;
      for (;;) {
        const next = [...pending].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        clock = next[1].at; pending.delete(next[0]); next[1].fn(); await new Promise(setImmediate);
      }
      clock = end; await new Promise(setImmediate);
    } };
}
function mount(t) {
  const f = dom(), calls = [], host = f.document.createElement('div'); f.document.body.append(host);
  const many = Array.from({ length: 40 }, (_, i) => ({ name: 'skill-' + String(i).padStart(2, '0'), description: '技能 ' + i }));
  const controller = skills.mountCodeAgentSkillPicker({ ...f, ...t, host, sessionId: t.sessionId || 'test', storage: { getItem() {}, setItem() {}, removeItem() {} },
    getSession: () => ({ kind: 'codeagent', createdAt: 1000 }),
    ipcRenderer: { invoke: async (...args) => { calls.push(args); return { ok: true, skills: many, commands: [], commandsProbe: { state: 'reading' } }; } },
    readText: () => f.input.textContent, replaceText: text => { f.input.textContent = text; }, saveDraft() {}, openModel() {} });
  return { ...f, controller, calls, list: f.document.body.querySelector('.fi-skill-list') };
}

const popupOf = f => f.document.body.querySelectorAll('.fi-skill-picker').find(p => !p.hidden) || null;

test('输入框重建：开着的技能列表和搜索词带到新输入框，原样打开', async () => {
  const t = { ...timers(), sessionId: 's-fallback' };
  const old = mount(t);
  old.controller.open(); await new Promise(setImmediate);
  const search = old.document.body.querySelector('.fi-skill-search');
  search.value = 'skill-1'; search.dispatchEvent({ type: 'input' });
  assert.equal(skills.rememberOpenPicker('s-fallback', old.controller, 1000), true);
  old.controller.dispose();
  const next = mount(t);
  const state = skills.takeOpenPicker('s-fallback', 2000);
  assert.deepEqual({ mode: state.mode, query: state.query }, { mode: 'button', query: 'skill-1' });
  next.controller.reopen(state); await new Promise(setImmediate);
  const popup = popupOf(next);
  assert.ok(popup, '新输入框的技能列表已打开');
  assert.equal(next.document.body.querySelector('.fi-skill-search').value, 'skill-1', '搜索词没丢');
  assert.ok(next.list.querySelectorAll('.fi-skill-option').every(o => o.textContent.includes('skill-1')), '按搜索词过滤');
  assert.equal(skills.takeOpenPicker('s-fallback', 2000), null, '只交接一次');
  next.controller.dispose();
});

test('没开着的不交接；超过 1 分钟或别的会话不交接', async () => {
  const t = { ...timers(), sessionId: 's-closed' };
  const f = mount(t);
  assert.equal(skills.rememberOpenPicker('s-closed', f.controller, 1000), false, '没开着不记');
  assert.equal(skills.takeOpenPicker('s-closed', 1000), null);
  f.controller.open(); await new Promise(setImmediate);
  skills.rememberOpenPicker('s-closed', f.controller, 1000);
  assert.equal(skills.takeOpenPicker('other', 1000), null, '别的会话拿不到');
  assert.equal(skills.takeOpenPicker('s-closed', 1000 + 61000), null, '超过 1 分钟作废');
  f.controller.dispose();
});

test('「/」列表同样交接：新输入框按 / 模式和原搜索词打开', async () => {
  const t = { ...timers(), sessionId: 's-slash' };
  const old = mount(t);
  old.input.textContent = '/sk'; old.input.dispatchEvent({ type: 'input' }); await new Promise(setImmediate);
  assert.equal(skills.rememberOpenPicker('s-slash', old.controller, 1000), true);
  old.controller.dispose();
  const next = mount(t);
  const state = skills.takeOpenPicker('s-slash', 1500);
  assert.equal(state.mode, 'slash');
  next.controller.reopen(state); await new Promise(setImmediate);
  assert.ok(popupOf(next), '新输入框的「/」列表已打开');
  assert.equal(next.document.body.querySelector('.fi-skill-search').value, state.query);
  next.controller.dispose();
});

test('重建前选中的是第二项：新输入框里仍选中它，Enter 插入的就是它（R18）', async () => {
  const t = { ...timers(), sessionId: 's-select' };
  const old = mount(t);
  old.controller.open(); await new Promise(setImmediate);
  old.controller.onKeyDown({ key: 'ArrowDown', preventDefault() {} });
  const before = old.list.querySelectorAll('.fi-skill-option').find(o => o.getAttribute('aria-selected') === 'true').textContent;
  assert.match(before, /skill-01/);
  skills.rememberOpenPicker('s-select', old.controller, 1000);
  old.controller.dispose();
  const next = mount(t);
  next.controller.reopen(skills.takeOpenPicker('s-select', 1200)); await new Promise(setImmediate); await new Promise(setImmediate);
  const after = next.list.querySelectorAll('.fi-skill-option').find(o => o.getAttribute('aria-selected') === 'true').textContent;
  assert.equal(after, before, '选中项没退回第一项');
  next.controller.dispose();
});

test('「/」列表重建后键盘回到新输入框（Esc 能关）；技能按钮不可见时贴着输入框弹出（R18）', async () => {
  const t = { ...timers(), sessionId: 's-focus' };
  const old = mount(t);
  old.input.textContent = '/sk'; old.input.dispatchEvent({ type: 'input' }); await new Promise(setImmediate);
  skills.rememberOpenPicker('s-focus', old.controller, 1000);
  old.controller.dispose();
  const next = mount(t);
  next.document.activeElement = next.document.body;
  next.controller.button.getClientRects = () => []; // 清爽视图把按钮收进「更多」
  next.input.getBoundingClientRect = () => ({ left: 77, top: 600, width: 400, height: 30 });
  next.controller.reopen(skills.takeOpenPicker('s-focus', 1200)); await new Promise(setImmediate);
  assert.equal(next.document.activeElement, next.input, '焦点回到新输入框');
  const popup = popupOf(next);
  assert.ok(popup);
  assert.equal(popup.style.left, '77px', '按钮看不见时贴着输入框');
  assert.equal(next.controller.onKeyDown({ key: 'Escape', preventDefault() {} }), true);
  assert.equal(popupOf(next), null, 'Esc 关掉');
  next.controller.dispose();
});
