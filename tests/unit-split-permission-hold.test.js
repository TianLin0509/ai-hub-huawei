'use strict';
// 分屏右屏会话换权限（2026-12-07）：终端会话按新档重启时会话先休眠再拉起，右屏原地保持并在起来后挂回；
// 切换结束时同一会话的所有权限选择框一起退出「切换中…」（重启后新挂的那个也要）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSessionSplit } = require('../renderer/session-split.js');
const { mountPermissionChip } = require('../renderer/composer-permission.js');

class El {
  constructor(tag, doc) {
    this.tagName = tag; this.ownerDocument = doc; this.children = []; this.parent = null; this.dataset = {}; this.attrs = {}; this.hidden = false;
    this.className = ''; this.textContent = ''; this.innerHTML = ''; this.value = ''; this.clientWidth = 1200; this.listeners = {};
    this.style = { setProperty() {}, display: '' };
    const self = this;
    this.classList = {
      toggle(name, on) { const set = new Set(self.className.split(/\s+/).filter(Boolean)); const want = on === undefined ? !set.has(name) : !!on; if (want) set.add(name); else set.delete(name); self.className = [...set].join(' '); return want; },
      contains(name) { return self.className.split(/\s+/).includes(name); },
    };
  }
  append(...kids) { for (const k of kids) { k.parent = this; this.children.push(k); } }
  prepend(...kids) { for (const k of kids) k.parent = this; this.children.unshift(...kids); }
  before(node) { if (this.parent) { const i = this.parent.children.indexOf(this); this.parent.children.splice(i, 0, node); node.parent = this.parent; } }
  insertBefore(node, ref) { const i = this.children.indexOf(ref); node.parent = this; this.children.splice(i < 0 ? this.children.length : i, 0, node); }
  replaceChildren(...kids) { this.children = []; this.append(...kids); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener() {}
  setAttribute(k, v) { this.attrs[k] = v; }
  getBoundingClientRect() { return { left: 0, width: this.clientWidth }; }
  querySelector(sel) {
    const match = el => sel.startsWith('.') ? el.classList.contains(sel.slice(1)) : (/^\[data-session-layout="(\w+)"\]$/.exec(sel) || [])[1] === el.dataset.sessionLayout;
    for (const k of this.children) { if (match(k)) return k; const d = k.querySelector(sel); if (d) return d; }
    return null;
  }
}
const makeDoc = () => { const doc = { createElement: tag => new El(tag, doc), addEventListener() {}, removeEventListener() {} }; return doc; };

function setupSplit() {
  const doc = makeDoc();
  const host = doc.createElement('div');
  const primary = doc.createElement('div'); primary.className = 'terminal-panel'; host.append(primary);
  const buttons = doc.createElement('div');
  for (const mode of ['single', 'two']) { const b = doc.createElement('button'); b.dataset.sessionLayout = mode; buttons.append(b); }
  const store = new Map([['s1', { id: 's1', status: 'idle' }], ['s2', { id: 's2', status: 'idle' }], ['s3', { id: 's3', status: 'idle' }]]);
  const created = [], disposed = [], focused = [];
  const split = createSessionSplit({ document: doc, window: { ResizeObserver: class { observe() {} }, queueMicrotask: fn => fn() }, primary, buttons, services: {
    primaryId: () => 's1', otherView: () => null, sessions: () => [...store.values()], session: id => store.get(id), onFocus() {}, resize() {}, alert: msg => { throw new Error(msg); },
    openStatus: async () => ({ available: true }), ensureOpen: async () => {}, sameIdentity: () => false, focusPrimary() {}, selectPrimary: async () => {},
    createView: id => { created.push(id); return { sessionId: id, dispose() { disposed.push(id); }, setVisible() {}, updateStatus() {}, focus() { focused.push(id); }, resize() {} }; },
  } });
  const rightPanel = host.querySelector('.split-secondary');
  return { split, store, created, disposed, focused, rightPanel };
}

test('右屏会话按新档重启：右屏写明正在重启，休眠事件不清右屏，重启结束挂回同一会话', async () => {
  const { split, store, created, disposed, rightPanel } = setupSplit();
  await split.setLayout('two');
  await split.route('s2', 'right');
  assert.equal(split.secondary().sessionId, 's2');
  assert.equal(split.hold('s1'), false, '不在右屏的会话不接管');
  assert.equal(split.hold('s2', '正在按新权限重启这个会话…'), true);
  assert.deepEqual(disposed, ['s2']);
  assert.equal(split.secondary(), null);
  assert.ok(rightPanel.querySelector('.split-holding'), '右屏显示正在重启');
  // 重启中：会话先休眠（closed）、再拉起（created）——右屏不被清空，也不被别处接走。
  store.get('s2').status = 'dormant';
  split.closed('s2');
  assert.ok(rightPanel.querySelector('.split-holding'), '休眠事件没有清掉右屏');
  assert.equal(split.layout(), 'two');
  store.get('s2').status = 'idle';
  assert.equal(split.handlesCreated('s2'), true);
  await split.release('s2');
  assert.equal(split.secondary().sessionId, 's2', '重启结束挂回右屏');
  assert.deepEqual(created, ['s2', 's2']);
  assert.equal(rightPanel.querySelector('.split-holding'), null);
});

test('右屏重启期间用户换了右屏会话或关了分屏：重启结束不再把原会话挂回', async () => {
  let f = setupSplit();
  await f.split.setLayout('two'); await f.split.route('s2', 'right');
  f.split.hold('s2');
  await f.split.route('s3', 'right');
  await f.split.release('s2');
  assert.equal(f.split.secondary().sessionId, 's3');

  f = setupSplit();
  await f.split.setLayout('two'); await f.split.route('s2', 'right');
  f.split.hold('s2');
  await f.split.setLayout('single');
  await f.split.release('s2');
  assert.equal(f.split.secondary(), null);
  assert.equal(f.split.layout(), 'single');
  // 关分屏后该会话再休眠，按普通关闭处理（不再被扣着）。
  assert.equal(f.split.handlesCreated('s2'), false);
});

function mountChip(session, invokeSwitch) {
  const doc = makeDoc();
  const composer = doc.createElement('div'), tuning = doc.createElement('div');
  return mountPermissionChip({ composer, tuningControls: tuning, getSession: () => session, sessionId: session.id, ipcRenderer: null,
    storage: { getItem: () => null, setItem() {} }, invokeSwitch, setTimer: () => 0, clearTimer() {} });
}

test('切换结束时同一会话所有选择框一起刷新：重启后新挂的选择框不再停在「切换中…」', async () => {
  const session = { id: 'perm-x', kind: 'claude', permissionMode: 'default' };
  let finish;
  const first = mountChip(session, () => new Promise(r => { finish = r; }));
  const pending = first.apply('acceptEdits');
  // 终端按新档重启：输入栏重建（或右屏挂回），新挂一个选择框，旧的拆掉。
  const second = mountChip(session, async () => ({ ok: true }));
  assert.match(second.element.textContent, /切换中|正在重启以切换/);
  first.dispose();
  session.permissionMode = 'acceptEdits';
  await new Promise(r => setImmediate(r));
  finish({ ok: true, mode: 'acceptEdits', route: 'restart' });
  await pending;
  assert.doesNotMatch(second.element.textContent, /切换中|正在重启以切换/);
  assert.equal(second.element.dataset.mode, 'acceptEdits');
  const other = mountChip({ id: 'perm-y', kind: 'claude', permissionMode: 'plan' }, async () => ({ ok: true }));
  assert.equal(other.element.dataset.mode, 'plan', '别的会话不受影响');
  second.dispose(); other.dispose();
});

test('审查 P2-1：重启期间用户自己把同一会话点回右屏，切换结束不清空、不重挂', async () => {
  const f = setupSplit();
  await f.split.setLayout('two'); await f.split.route('s2', 'right');
  f.split.hold('s2');
  await f.split.route('s2', 'right');
  assert.equal(f.split.secondary().sessionId, 's2');
  const mounted = f.split.secondary();
  await f.split.release('s2');
  assert.equal(f.split.secondary(), mounted, '仍是用户点开的那个视图');
  assert.deepEqual(f.created, ['s2', 's2']);
  assert.deepEqual(f.disposed, ['s2'], '只拆过重启前那个视图');
  // 之后它再休眠按普通关闭处理，不再被扣着。
  assert.equal(f.split.handlesCreated('s2'), false);
});

test('审查 P2-2：挂回不抢焦点——重启期间焦点去了左屏，挂回后焦点仍在左屏；焦点本在右屏才给右屏', async () => {
  let f = setupSplit();
  await f.split.setLayout('two'); await f.split.route('s2', 'right');
  f.split.hold('s2');
  await f.split.route('s1', 'left');
  assert.equal(f.split.focusedId(), 's1');
  f.focused.length = 0;
  await f.split.release('s2');
  assert.equal(f.split.secondary().sessionId, 's2', '照样挂回右屏');
  assert.equal(f.split.focusedId(), 's1', '焦点留在左屏');
  assert.deepEqual(f.focused, [], '没有让右屏输入框抢焦点');

  f = setupSplit();
  await f.split.setLayout('two'); await f.split.route('s2', 'right');
  f.split.hold('s2');
  f.focused.length = 0;
  await f.split.release('s2');
  assert.equal(f.split.focusedId(), 's2');
  assert.deepEqual(f.focused, ['s2'], '焦点本在右屏：挂回后输入框拿到焦点');
});
