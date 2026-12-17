'use strict';
// #2301 R2（2026-12-17）：先打开再关掉更新窗口，紧接着从设置菜单点「检查更新」，窗口一闪就没了，只剩右上角的新版提示。
// 根因：Chromium 的 dialog.close() 不当场派发 close 事件，而是排到下一帧（窗口不在前台不出帧时可迟到几百毫秒，
// 绿区与本机隔离 Hub 实测 close 调用后约 750 ms 才到）。这期间菜单 openDialog() 拿到的还是同一个元素、重新 showModal，
// 迟到的 close 回调随后 dialog.remove()，把刚重新打开的窗口拆掉。
// 本测试在 vm 里加载真实 renderer/app-update.js，用「close 事件排队、手动出帧」的极简 DOM 复现；f88b6c1ec 上失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load(rendererFile = process.env.LATE_CLOSE_RENDERER_FILE || path.join(__dirname, '../renderer/app-update.js')) {
  const byId = new Map();
  const frameQueue = [];   // 模拟 Chromium：close 事件排到下一帧
  const body = { kids: new Set(), appendChild(c) { this.kids.add(c); c.parent = this; return c; } };
  class El {
    constructor(tag) { this.tag = tag; this.style = {}; this.dataset = {}; this.listeners = {}; this.innerHTML = ''; this.textContent = ''; this.open = false;
      this.classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } }; }
    set id(v) { this._id = v; byId.set(v, this); } get id() { return this._id; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    dispatch(type, event) { return Promise.all((this.listeners[type] || []).map(fn => fn(event))); }
    appendChild(c) { return c; } append() {} setAttribute() {} insertAdjacentHTML() {} querySelector() { return null; } querySelectorAll() { return []; }
    remove() { this.parent?.kids.delete(this); this.parent = null; }
    showModal() { this.open = true; }
    close() { if (!this.open) return; this.open = false; frameQueue.push(() => (this.listeners.close || []).forEach(fn => fn({ type: 'close' }))); }
  }
  const document = { head: new El('head'), body, getElementById: id => byId.get(id) || null, createElement: tag => new El(tag),
    addEventListener() {}, dispatchEvent() {} };
  const menu = new El('div'); menu.id = 'options-menu';
  const state = { phase: 'idle', current: '5.6.351', latest: null };
  const listeners = {};
  const ipcRenderer = { on(ch, fn) { (listeners[ch] ||= []).push(fn); }, async invoke(ch) { if (ch === 'app-update:get-state') return state; return null; } };
  const store = new Map();
  const context = { console, setTimeout, clearTimeout, setInterval: () => 0, CustomEvent: class { constructor(t) { this.type = t; } },
    window: {}, document,
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
    require(id) {
      if (id === '../core/distribution') return { productName: 'Hub', editionBadge: '内测先锋版', updateConfig: { sources: [] } };
      if (id === 'electron') return { ipcRenderer, shell: { openExternal: async () => {} } };
      if (id.startsWith('../core/')) return require(id);
      if (id.startsWith('./')) return require('../renderer/' + id.slice(2));
      throw new Error('意外的 require ' + id);
    } };
  vm.runInNewContext(fs.readFileSync(rendererFile, 'utf8'), context, { filename: rendererFile });
  for (const fn of listeners['app-update:state'] || []) fn({}, state);
  const openDialogs = () => [...body.kids].filter(e => e.tag === 'dialog' && e.open);
  const flushFrame = () => { while (frameQueue.length) frameQueue.shift()(); };
  const clickClose = () => { const d = [...body.kids].find(e => e.tag === 'dialog'); return d.dispatch('click', { target: { closest: () => ({ dataset: { au: 'close' } }) } }); };
  return { win: context.window, byId, openDialogs, flushFrame, clickClose };
}

test('#2301：关窗后下一帧到来前从菜单重新打开，迟到的 close 不把新开的窗口拆掉', async () => {
  const h = load();
  h.win.__appUpdate.open();
  assert.equal(h.openDialogs().length, 1, '被动打开后应有一个更新窗');
  await h.clickClose();
  assert.equal(h.openDialogs().length, 0, '点关闭后窗口应关上');
  await h.byId.get('options-check-update').dispatch('click', {});
  assert.equal(h.openDialogs().length, 1, '点菜单「检查更新」后窗口应打开');
  h.flushFrame();   // 迟到的 close 事件此刻才派发
  assert.equal(h.openDialogs().length, 1, '迟到的 close 不应拆掉重新打开的窗口');
});

test('#2301：正常关窗（出帧后再打开）照旧拆掉旧窗、再开一个新的', async () => {
  const h = load();
  h.win.__appUpdate.open();
  await h.clickClose();
  h.flushFrame();
  assert.equal(h.openDialogs().length, 0, '关窗出帧后应已拆掉');
  h.win.__appUpdate.open();
  assert.equal(h.openDialogs().length, 1, '再次打开应有且只有一个窗口');
});
