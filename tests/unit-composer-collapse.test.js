'use strict';
// 会话输入框「收起」：全局偏好跨会话、跨重启保持；别处写字临时展开且不改偏好；群聊等不传 persistKey 的照旧只管自己。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { mountComposerCollapse, SESSION_COMPOSER_KEY, BROADCAST_EVENT } = require('../renderer/composer-collapse');

function emitter() {
  const handlers = new Map();
  return {
    addEventListener(type, fn) { if (!handlers.has(type)) handlers.set(type, new Set()); handlers.get(type).add(fn); },
    removeEventListener(type, fn) { handlers.get(type)?.delete(fn); },
    dispatchEvent(event) { for (const fn of [...(handlers.get(event.type) || [])]) fn(event); return true; },
    count(type) { return handlers.get(type)?.size || 0; },
  };
}
function el(tag = 'div') {
  const classes = new Set();
  const node = Object.assign(emitter(), {
    tagName: tag.toUpperCase(), id: '', children: [], parentNode: null, attrs: {}, hidden: false, focused: 0,
    classList: { contains: c => classes.has(c), toggle: (c, v) => { if (v ?? !classes.has(c)) classes.add(c); else classes.delete(c); }, add: c => classes.add(c) },
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k]; },
    append(...kids) { for (const k of kids) { k.parentNode = this; this.children.push(k); } },
    insertBefore(k, ref) { k.parentNode = this; this.children.splice(this.children.indexOf(ref), 0, k); },
    querySelector(sel) { const cls = sel.slice(1); for (const k of this.children) { if (k.className === cls) return k; const hit = k.querySelector?.(sel); if (hit) return hit; } return null; },
    focus() { this.focused++; },
  });
  return node;
}
function memoryStorage(seed = {}) {
  const map = new Map(Object.entries(seed));
  return { getItem: k => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k), map };
}
function fakeWindow() {
  const win = emitter();
  win.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
  return win;
}
function mountSession({ window, storage }) {
  const host = el(); const rail = el(); const send = el('button'); const input = el();
  rail.append(send); host.append(rail);
  const document = { createElement: el, defaultView: window };
  let resized = 0;
  const api = mountComposerCollapse({ document, window, host, before: send, input, storage, persistKey: SESSION_COMPOSER_KEY,
    revealOnInput: true, onResize: () => { resized++; } });
  const collapseBtn = host.querySelector('.composer-collapse');
  const expandBtn = host.querySelector('.composer-expand');
  const click = btn => btn.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
  return { host, input, api, collapseBtn, expandBtn, click, resized: () => resized };
}

test('收起是全局偏好：存进 storage，新挂的会话输入框（切会话、新建会话、重启 Hub 后）直接是收起的', () => {
  const storage = memoryStorage();
  const window = fakeWindow();
  const a = mountSession({ window, storage });
  assert.equal(a.api.isCollapsed(), false, '默认不收起，默认体验不变');
  assert.equal(a.expandBtn.hidden, true);
  a.click(a.collapseBtn);
  assert.equal(a.api.isCollapsed(), true);
  assert.equal(a.expandBtn.hidden, false, '收起后有明显的「展开输入框」');
  assert.equal(a.expandBtn.textContent, '展开输入框');
  assert.equal(storage.getItem(SESSION_COMPOSER_KEY), '1');
  assert.equal(a.resized(), 1);
  // 切到另一个会话 / 新建会话：新挂的输入框按偏好收起。
  const b = mountSession({ window, storage });
  assert.equal(b.api.isCollapsed(), true);
  // 重启 Hub：新窗口、同一份 localStorage。
  const afterRestart = mountSession({ window: fakeWindow(), storage: memoryStorage(Object.fromEntries(storage.map)) });
  assert.equal(afterRestart.api.isCollapsed(), true);
  // 展开也是全局：清掉偏好，其他已挂着的输入框跟着展开。
  b.click(b.expandBtn);
  assert.equal(storage.getItem(SESSION_COMPOSER_KEY), null);
  assert.equal(a.api.isCollapsed(), false, '已挂着的另一个会话输入框同步展开');
  assert.equal(b.input.focused, 1, '点展开后光标回到输入框');
});

test('已挂着的其他会话输入框（分屏、另一个窗口）跟着收起，且不抢焦点', () => {
  const storage = memoryStorage();
  const window = fakeWindow();
  const a = mountSession({ window, storage });
  const b = mountSession({ window, storage });
  a.click(a.collapseBtn);
  assert.equal(b.api.isCollapsed(), true);
  assert.equal(b.expandBtn.focused, 0, '跟着收起的输入框不抢焦点');
  // 另一个 Hub 窗口改了偏好：storage 事件。
  window.dispatchEvent({ type: 'storage', key: SESSION_COMPOSER_KEY, newValue: null });
  assert.equal(a.api.isCollapsed(), false);
  assert.equal(b.api.isCollapsed(), false);
});

test('收起时别处往输入框写字（引用、回复、继续）：只临时展开这一个，全局偏好不变', () => {
  const storage = memoryStorage({ [SESSION_COMPOSER_KEY]: '1' });
  const window = fakeWindow();
  const a = mountSession({ window, storage });
  const b = mountSession({ window, storage });
  a.input.dispatchEvent({ type: 'input' });
  assert.equal(a.api.isCollapsed(), false, '被写字的输入框展开，人看得见要发什么');
  assert.equal(b.api.isCollapsed(), true, '其他会话仍收起');
  assert.equal(storage.getItem(SESSION_COMPOSER_KEY), '1', '偏好不变，下一个会话仍收起');
  assert.equal(mountSession({ window, storage }).api.isCollapsed(), true);
  // 展开状态下打字不影响任何东西。
  a.input.dispatchEvent({ type: 'input' });
  assert.equal(storage.getItem(SESSION_COMPOSER_KEY), '1');
});

test('拆掉输入栏时解绑全局监听，不漏', () => {
  const window = fakeWindow();
  const a = mountSession({ window, storage: memoryStorage() });
  assert.equal(window.count(BROADCAST_EVENT), 1);
  assert.equal(window.count('storage'), 1);
  a.api.dispose();
  assert.equal(window.count(BROADCAST_EVENT), 0);
  assert.equal(window.count('storage'), 0);
  assert.equal(a.input.count('input'), 0);
});

test('群聊等不传 persistKey 的输入框照旧：状态只属于自己，不写 storage', () => {
  const storage = memoryStorage();
  const window = fakeWindow();
  const host = el(); const send = el('button'); host.append(send);
  const api = mountComposerCollapse({ document: { createElement: el, defaultView: window }, window, host, before: send, input: el(), storage });
  host.querySelector('.composer-collapse').dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
  assert.equal(api.isCollapsed(), true);
  assert.equal(storage.map.size, 0);
  assert.equal(window.count(BROADCAST_EVENT), 0);
});

test('收起的会话输入栏只藏输入区：AI 的提问 / 权限确认块（fi-content-stack 里）照常露出', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/styles/session-immersive.css'), 'utf8');
  assert.match(css, /\.composer-is-collapsed > :not\(\.composer-expand\):not\(\.composer-collapsed-info\):not\(\.fi-content-stack\)/);
  assert.match(css, /\.floating-input-bar\.composer-is-collapsed > \.fi-content-stack > \.composer \{ display: none !important; \}/);
  assert.match(css, /\.floating-input-bar\.visible\.composer-is-collapsed \{[^}]*height: auto !important;/);
});
