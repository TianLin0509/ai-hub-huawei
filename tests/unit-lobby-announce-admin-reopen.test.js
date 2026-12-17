'use strict';
// 2026-12-17 大厅公告管理员面板「关了再点」打不开（357 两实例验收 tests/e2e-community-announce-flow-cdp.js 第 104 行连续失败）。
// 根因：面板「开着」标记只在 dialog 的 close 事件里清；Chromium 把 close 事件推到下一帧派发，隐藏或后台窗口里实测约 0.3 s，
// 这段时间里再点「大厅公告」被当成已开着、静默忽略。修复前的代码上本文件的用例都会失败。
// 用最小假 DOM 在 vm 里跑 renderer/lobby-announce.js；dialog.close() 和 Chromium 一样同步去掉 open、close 事件挂起由用例决定何时派发。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'lobby-announce.js'), 'utf8');

function makeEnv() {
  const pendingClose = [];
  class El {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.parent = null; this.listeners = {}; this.attrs = {}; this.style = {}; this.dataset = {}; this.className = ''; this._text = ''; this.open = false; this.value = ''; }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
    get classList() { const self = this; const list = () => self.className.split(/\s+/).filter(Boolean);
      return { contains: c => list().includes(c), toggle: (c, on) => { const l = list().filter(x => x !== c); if (on) l.push(c); self.className = l.join(' '); } }; }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'open') this.open = true; }
    append(...nodes) { for (const n of nodes) { if (n && typeof n === 'object') { n.parent = this; this.children.push(n); } } }
    appendChild(n) { this.append(n); return n; }
    remove() { if (this.parent) { this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; } }
    get isConnected() { let n = this; while (n.parent) n = n.parent; return n === doc.body || n === doc.head; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    dispatch(type) { const ev = { type, preventDefault() {} }; for (const fn of (this.listeners[type] || []).slice()) fn(ev); }
    click() { this.dispatch('click'); }
    focus() {}
    showModal() { this.open = true; }
    close() { if (!this.open) return; this.open = false; pendingClose.push(this); } // 同 Chromium：open 立即去掉，close 事件下一帧才派发
    querySelector() { return null; }
    all() { return [this, ...this.children.flatMap(c => c.all ? c.all() : [])]; }
  }
  const doc = { createElement: t => new El(t), createTextNode: t => ({ textContent: t }), head: null, body: null };
  doc.head = new El('head'); doc.body = new El('body');
  const ipcRenderer = { on() {}, invoke: async ch => (ch === 'community:announce-host-list' ? { ok: true, items: [], unlocked: false } : { ok: true, items: [] }) };
  const win = {};
  const ctx = { window: win, document: doc, console, setTimeout: () => 0, clearTimeout() {}, Date,
    require: m => (m === '../core/distribution' ? { target: 'company' } : m === 'electron' ? { ipcRenderer } : require(m)) };
  vm.runInNewContext(SRC, ctx, { filename: 'lobby-announce.js' });
  const openDialogs = () => doc.body.all().filter(e => e.tagName === 'DIALOG' && e.open && e.isConnected);
  const flushClose = () => { while (pendingClose.length) pendingClose.shift().dispatch('close'); };
  return { api: win.hubLobbyAnnounce, doc, openDialogs, flushClose, pendingClose };
}
const closeBtn = dlg => dlg.all().find(e => e.tagName === 'BUTTON' && e._text === '关闭');

test('点「关闭」后马上再点「大厅公告」（close 事件还没派发）→ 面板照样打开', async () => {
  const env = makeEnv();
  assert.equal(typeof env.api?.open, 'function');
  await env.api.open();
  const [first] = env.openDialogs();
  assert.ok(first, '第一次能打开');
  closeBtn(first).click();
  assert.equal(env.openDialogs().length, 0, '关掉了');
  await env.api.open(); // 用户「关了再点一次」，close 事件仍挂着
  const again = env.openDialogs();
  assert.equal(again.length, 1, '关了再点：面板没打开');
  env.flushClose(); // 旧面板迟到的 close 事件不能把新面板的状态清掉
  assert.equal(env.openDialogs().length, 1);
  assert.equal(env.openDialogs()[0], again[0]);
  await env.api.open();
  assert.equal(env.openDialogs().length, 1, '真开着时再点不叠第二个');
});

test('Esc 关掉（只有挂起的 close 事件）后马上再点 → 面板照样打开、旧面板移除', async () => {
  const env = makeEnv();
  await env.api.open();
  const [first] = env.openDialogs();
  first.close(); // Esc：浏览器只关 dialog，不点按钮
  await env.api.open();
  assert.equal(env.openDialogs().length, 1, 'Esc 后马上再点：面板没打开');
  assert.equal(first.isConnected, false, '旧面板应已移除');
  env.flushClose();
  assert.equal(env.openDialogs().length, 1);
});
