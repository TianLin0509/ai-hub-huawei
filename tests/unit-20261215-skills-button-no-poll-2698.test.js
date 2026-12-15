'use strict';
// 「技能 ▾」按钮模式只列技能、不用命令清单：命令探测进行中也不该每秒整体重建列表，
// 否则滚动位置每秒被拉回顶部，最长 90 秒（#2698）。「/」模式仍要轮询等命令清单。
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
  const controller = skills.mountCodeAgentSkillPicker({ ...f, ...t, host, sessionId: 'test', storage: { getItem() {}, setItem() {}, removeItem() {} },
    getSession: () => ({ kind: 'codeagent', createdAt: 1000 }),
    ipcRenderer: { invoke: async (...args) => { calls.push(args); return { ok: true, skills: many, commands: [], commandsProbe: { state: 'reading' } }; } },
    readText: () => f.input.textContent, replaceText: text => { f.input.textContent = text; }, saveDraft() {}, openModel() {} });
  return { ...f, controller, calls, list: f.document.body.querySelector('.fi-skill-list') };
}

test('按钮模式打开技能列表：命令探测进行中也不轮询，滚动位置不被拉回顶部', async () => {
  const t = timers(), f = mount(t);
  f.controller.open(); await new Promise(setImmediate);
  assert.equal(f.calls.length, 1);
  assert.equal(f.list.querySelectorAll('.fi-skill-option').length, 40);
  f.list.scrollTop = 300; // 用户往下滚
  await t.advance(1000);
  assert.equal(f.list.scrollTop, 300, '滚动位置不应被重建拉回顶部');
  await t.advance(90000);
  assert.equal(f.calls.length, 1, '按钮模式不应再轮询 codeagent:skills');
  assert.equal(t.pending.size, 0);
  f.controller.dispose();
});

test('「/」模式在命令探测进行中照旧每秒轮询（行为不变）', async () => {
  const t = timers(), f = mount(t);
  f.input.textContent = '/'; f.input.dispatchEvent({ type: 'input' }); await new Promise(setImmediate);
  assert.equal(f.calls.length, 1); assert.equal(t.pending.size, 1);
  await t.advance(1000); assert.equal(f.calls.length, 2);
  f.controller.dispose();
});
