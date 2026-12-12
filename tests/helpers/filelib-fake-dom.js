'use strict';
// 仅供测试：文件库 + 统一搜索（2026-12-11）单测用的极简假 DOM。仓库没有 jsdom，这里只实现两个界面模块真正用到的那几样：
// getElementById / createElement / body.append / 事件监听 / innerHTML（按字符串存）/ querySelector（按选择器缓存一个子元素）/
// querySelectorAll('[data-slot]')（从 innerHTML 里解析出 data-slot，每个槽位一个稳定元素）。界面画成什么由断言直接读 innerHTML。

function classList() {
  const set = new Set();
  return {
    add: (...c) => c.forEach(x => set.add(x)), remove: (...c) => c.forEach(x => set.delete(x)),
    toggle: (c, on) => { const v = on === undefined ? !set.has(c) : !!on; if (v) set.add(c); else set.delete(c); return v; },
    contains: c => set.has(c), [Symbol.iterator]: () => set.values(),
  };
}

function createFakeDocument({ ids = ['app-toolbar', 'btn-home'] } = {}) {
  const doc = { activeElement: null };
  const byId = new Map();

  function makeEl(tag = 'div') {
    const listeners = {};
    const cache = new Map();
    let html = '';
    const el = {
      tagName: String(tag).toUpperCase(), id: '', className: '', dataset: {}, style: {}, hidden: false, value: '', textContent: '', disabled: false,
      attrs: {}, children: [], parentElement: null, offsetParent: null, classList: classList(), listeners,
      get innerHTML() { return html; },
      set innerHTML(v) { html = String(v); cache.clear(); },
      setAttribute(k, v) { el.attrs[k] = String(v); }, getAttribute: k => (k in el.attrs ? el.attrs[k] : null), removeAttribute(k) { delete el.attrs[k]; },
      addEventListener(t, fn) { (listeners[t] ||= []).push(fn); }, removeEventListener(t, fn) { listeners[t] = (listeners[t] || []).filter(f => f !== fn); },
      // 测试里触发事件：返回事件对象，便于看 preventDefault 有没有被调。
      fire(t, extra = {}) {
        const ev = { type: t, target: el, defaultPrevented: false, preventDefault() { ev.defaultPrevented = true; }, stopPropagation() {}, stopImmediatePropagation() {}, ...extra };
        for (const fn of [...(listeners[t] || [])]) fn(ev);
        return ev;
      },
      querySelector(sel) {
        if (!cache.has(sel)) { const c = makeEl(/input|\[data-us-q\]|\[data-fl-filter\]/.test(sel) ? 'input' : 'div'); c.parentElement = el; cache.set(sel, c); }
        return cache.get(sel);
      },
      querySelectorAll(sel) {
        if (sel !== '[data-slot]') return [];
        const out = [];
        for (const m of html.matchAll(/data-slot="([\w-]+)"/g)) {
          const key = 'slot:' + m[1];
          if (!cache.has(key)) { const c = makeEl('div'); c.dataset.slot = m[1]; c.parentElement = el; cache.set(key, c); }
          out.push(cache.get(key));
        }
        return out;
      },
      append(...nodes) { for (const n of nodes) { n.parentElement = el; el.children.push(n); if (n.id) byId.set(n.id, n); } },
      after(n) { if (el.parentElement) el.parentElement.append(n); },
      contains(n) { for (let x = n; x; x = x.parentElement) if (x === el) return true; return false; },
      closest: () => null,
      getBoundingClientRect: () => ({ left: 400, top: 8, right: 1000, bottom: 44, width: 600, height: 36 }),
      focus() { doc.activeElement = el; el.fire('focus'); },
      blur() { if (doc.activeElement === el) doc.activeElement = doc.body; },
      select() {}, scrollIntoView() {}, click() { el.fire('click'); },
      slot: name => el.querySelectorAll('[data-slot]').find(s => s.dataset.slot === name) || null,
    };
    return el;
  }

  doc.body = makeEl('body');
  doc.documentElement = makeEl('html');
  doc.activeElement = doc.body;
  const docListeners = {};
  Object.assign(doc, {
    createElement: makeEl,
    getElementById: id => byId.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(t, fn) { (docListeners[t] ||= []).push(fn); },
    removeEventListener() {},
    listeners: docListeners,
  });
  for (const id of ids) { const e = makeEl(); e.id = id; doc.body.append(e); }
  const win = { innerWidth: 1440, innerHeight: 900, addEventListener() {}, removeEventListener() {}, CSS: { escape: s => String(s) } };
  return { document: doc, window: win, byId: id => byId.get(id) || null };
}

module.exports = { createFakeDocument };
