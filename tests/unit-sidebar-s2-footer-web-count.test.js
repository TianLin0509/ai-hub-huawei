'use strict';
// Opus B 页脚（2026-12-10）：S2 把网页分组的标题按钮挪进页脚后，网页会话增删时数字照常更新、不抛错（审查 P0-1）。
// 用一个极小的假 DOM（标签树 + 类名查询 + MutationObserver 回调）跑 renderer/sidebar-v3.js 的真实代码。
const test = require('node:test');
const assert = require('node:assert/strict');

class El {
  constructor(tag, doc) { this.tagName = String(tag).toUpperCase(); this.doc = doc; this.children = []; this.parent = null; this.dataset = {}; this.attrs = {}; this.hidden = false; this.text = ''; this.listeners = {}; this.cls = new Set();
    const self = this;
    this.classList = { add: (...c) => c.forEach(x => self.cls.add(x)), remove: (...c) => c.forEach(x => self.cls.delete(x)), contains: c => self.cls.has(c), toggle: (c, on) => ((on ?? !self.cls.has(c)) ? self.cls.add(c) : self.cls.delete(c)) }; }
  get className() { return [...this.cls].join(' '); }
  set className(v) { this.cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get id() { return this.attrs.id || ''; }
  set id(v) { this.attrs.id = String(v); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  get textContent() { return this.text + this.children.map(c => c.textContent).join(''); }
  set textContent(v) { this.children = []; this.text = String(v); this.doc._mutate(this); }
  set innerHTML(html) {
    this.children = []; this.text = '';
    const stack = [this];
    for (const m of String(html).matchAll(/<(\/?)(\w+)([^>]*)>|([^<]+)/g)) {
      const top = stack[stack.length - 1];
      if (m[4]) { top.text += m[4]; continue; }
      if (m[1]) { stack.pop(); continue; }
      const el = new El(m[2], this.doc); el.parent = top; top.children.push(el);
      const c = /class="([^"]*)"/.exec(m[3]); if (c) el.className = c[1];
      const id = /id="([^"]*)"/.exec(m[3]); if (id) el.id = id[1];
      if (!/\/$/.test(m[3]) && !['path', 'circle'].includes(m[2])) stack.push(el);
    }
  }
  _detach() { if (this.parent) { this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; } }
  append(...ns) { for (const n of ns) { n._detach(); n.parent = this; this.children.push(n); } this.doc._mutate(this); }
  appendChild(n) { this.append(n); return n; }
  prepend(n) { n._detach(); n.parent = this; this.children.unshift(n); this.doc._mutate(this); }
  after(n) { const p = this.parent; if (!p) return; n._detach(); n.parent = p; p.children.splice(p.children.indexOf(this) + 1, 0, n); this.doc._mutate(p); }
  insertBefore(n, ref) { n._detach(); n.parent = this; const i = this.children.indexOf(ref); this.children.splice(i < 0 ? this.children.length : i, 0, n); }
  remove() { const p = this.parent; this._detach(); if (p) this.doc._mutate(p); }
  *walk() { for (const c of this.children) { yield c; yield* c.walk(); } }
  querySelectorAll(sel) { const want = String(sel).replace(/^\./, ''); return [...this.walk()].filter(e => e.cls.has(want)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  closest() { return null; }
}

function makeDoc() {
  const doc = { observers: [], documentElement: { dataset: {} } };
  doc._mutate = target => { for (const o of doc.observers) { let n = target; while (n) { if (n === o.node) { o.fn(); break; } n = n.parent; } } };
  doc.createElement = tag => new El(tag, doc);
  doc.body = new El('body', doc);
  doc.getElementById = id => [...doc.body.walk()].find(e => e.id === id) || null;
  doc.querySelector = sel => { if (sel === '#session-sidebar .sidebar-header') return null; return doc.body.querySelector(sel.split(' ').pop()); };
  const win = { MutationObserver: class { constructor(fn) { this.fn = fn; } observe(node) { doc.observers.push({ node, fn: this.fn }); } } };
  doc.defaultView = win;
  return { doc, win };
}

test('S2 页脚：网页分组标题挪进页脚后，网页会话增删时数字照常更新、不抛错（审查 P0-1）', () => {
  const { installSidebarV3 } = require('../renderer/sidebar-v3');
  const { doc, win } = makeDoc();
  const sidebar = doc.createElement('aside'); sidebar.id = 'session-sidebar'; doc.body.append(sidebar);
  const list = doc.createElement('div'); list.id = 'session-list'; sidebar.append(list);
  const web = doc.createElement('div'); web.id = 'web-session-list'; sidebar.append(web);
  installSidebarV3({ document: doc, window: win, storage: null });
  const group = doc.getElementById('sidebar-web-group');
  const foot = doc.getElementById('sidebar-v3-foot');
  const head = group.querySelector('.sidebar-web-head');
  assert.ok(group && foot && head, '网页分组、页脚、分组标题都在');
  // 模拟 session-list-renderer.js s2ArrangeFooter：把标题按钮挪进页脚
  foot.prepend(head);
  const item = () => { const e = doc.createElement('div'); e.className = 'ws-standalone-item'; return e; };
  assert.doesNotThrow(() => web.append(item(), item()));
  assert.equal(head.querySelector('.sidebar-web-n').textContent, '2', '挪走后数字仍更新为 2');
  assert.equal(group.hidden, false);
  assert.doesNotThrow(() => web.append(item()));
  assert.equal(head.querySelector('.sidebar-web-n').textContent, '3');
});
