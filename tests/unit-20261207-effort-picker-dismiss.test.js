'use strict';
// #534：思考档下拉点页面其他地方要能关掉。终端、卡片会在冒泡阶段拦掉 click，所以关闭必须挂在捕获阶段的 pointerdown 上；Esc 也能关。
const test = require('node:test');
const assert = require('node:assert');

function fakeDom() {
  const docListeners = [];
  const mk = () => {
    const el = { children: [], dataset: {}, style: {}, className: '', handlers: {}, parent: null, removed: false,
      addEventListener(name, fn) { this.handlers[name] = fn; }, setAttribute() {},
      appendChild(child) { child.parent = this; this.children.push(child); return child; },
      append(...xs) { xs.forEach(x => this.appendChild(x)); },
      replaceChildren(...xs) { this.children = []; xs.forEach(x => this.appendChild(x)); },
      remove() { this.removed = true; if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); },
      contains(t) { for (let n = t; n; n = n.parent) if (n === this) return true; return false; },
      querySelectorAll() { return []; },
      getBoundingClientRect: () => ({ top: 0, bottom: 20, left: 0, width: 200, height: 20 }) };
    el.classList = { add: n => { el.className += ' ' + n; }, contains: n => el.className.split(' ').includes(n) };
    Object.defineProperty(el, 'innerHTML', { get() { return this.markup || ''; }, set(v) { this.markup = v; this.children = []; } });
    return el;
  };
  const body = mk();
  const document = { createElement: mk, body, defaultView: {},
    addEventListener(type, fn, capture) { docListeners.push({ type, fn, capture: capture === true || capture?.capture === true }); },
    removeEventListener(type, fn, capture) { const c = capture === true || capture?.capture === true; const i = docListeners.findIndex(l => l.type === type && l.fn === fn && l.capture === c); if (i >= 0) docListeners.splice(i, 1); } };
  // 模拟浏览器派发：先捕获阶段，再目标的冒泡；stop=true 表示路径上有元素在冒泡阶段 stopPropagation（终端、卡片就这样）
  const dispatch = (type, target, { stop = false, key } = {}) => {
    let stopped = false;
    const ev = { type, target, key, preventDefault() {}, stopPropagation() { stopped = true; } };
    for (const l of docListeners.filter(l => l.type === type && l.capture)) l.fn(ev);
    if (!stop && !stopped) for (const l of docListeners.filter(l => l.type === type && !l.capture)) l.fn(ev);
  };
  return { document, body, mk, dispatch, docListeners };
}

function setup() {
  const dom = fakeDom();
  const session = { kind: 'claude', runtimeBackend: 'claude-stream-json', currentModel: { id: 'opus' }, effort: 'low' };
  const ui = require('../renderer/model-ui').createModelUiController({ document: dom.document, terminalPanelEl: {}, sessions: new Map([['s', session]]),
    getActiveSessionId: () => 's', escapeHtml: String, setTimeoutFn: fn => fn(), ipcRenderer: { on() {}, invoke: async () => ({}) } });
  const anchor = dom.body.appendChild(dom.mk());
  const terminal = dom.body.appendChild(dom.mk());
  const menu = ui.showEffortPicker(anchor, 's', { efforts: ['low', 'medium', 'high'] });
  return { ...dom, ui, anchor, terminal, menu, isOpen: () => !menu.removed };
}
// 真实操作是一次点击 = pointerdown + click
const clickOn = (t, target, opts) => { t.dispatch('pointerdown', target, opts); t.dispatch('click', target, opts); };

test('#534 点到会拦截冒泡的区域（终端）也能关掉思考档下拉', () => {
  const t = setup();
  assert.ok(t.menu && t.isOpen());
  clickOn(t, t.terminal, { stop: true });
  assert.equal(t.isOpen(), false, '点终端后下拉应关闭');
  assert.equal(t.docListeners.length, 0, '关闭后文档监听全部撤掉');
});

test('#534 点下拉内部与触发按钮不关；按 Esc 关', () => {
  const t = setup();
  const item = t.menu.children.find(c => c.dataset?.effort === 'medium');
  clickOn(t, item);
  assert.ok(t.isOpen(), '点下拉内部不应被当成「其他地方」');
  t.dispatch('pointerdown', t.anchor);
  assert.ok(t.isOpen(), '按下触发按钮交给按钮自己的 click 处理');
  t.dispatch('keydown', t.terminal, { key: 'a' });
  assert.ok(t.isOpen());
  t.dispatch('keydown', t.terminal, { key: 'Escape' });
  assert.equal(t.isOpen(), false, 'Esc 应关闭');
  assert.equal(t.docListeners.length, 0);
});

test('#534 Esc 关下拉后不再往下传，不会顺带退出群聊聚焦等模式', () => {
  const t = setup();
  let modeExited = false;
  t.document.addEventListener('keydown', e => { if (e.key === 'Escape') modeExited = true; }); // 冒泡阶段的模式 Esc 处理
  t.dispatch('keydown', t.terminal, { key: 'Escape' });
  assert.equal(t.isOpen(), false);
  assert.equal(modeExited, false, '下拉开着时 Esc 只关下拉');
  t.dispatch('keydown', t.terminal, { key: 'Escape' });
  assert.equal(modeExited, true, '下拉关掉后 Esc 照常交给页面');
});

for (const kind of ['model', 'speed']) test(`#534 ${kind === 'model' ? '模型' : '速度'}下拉同样：点终端、按 Esc 都能关，点下拉内部不关`, async () => {
  const dom = fakeDom();
  const session = { kind: 'codex', runtimeBackend: 'codex-app-server', currentModel: { id: 'gpt-5' } };
  const ui = require('../renderer/model-ui').createModelUiController({ document: dom.document, terminalPanelEl: {}, sessions: new Map([['s', session]]),
    getActiveSessionId: () => 's', escapeHtml: String, setTimeoutFn: fn => fn(), ipcRenderer: { on() {}, invoke: async () => ({}) } });
  const anchor = dom.body.appendChild(dom.mk()), terminal = dom.body.appendChild(dom.mk());
  const open = async () => { const p = kind === 'model' ? ui.showModelPicker(anchor, 's') : ui.showSpeedPicker(anchor, 's'); await p.catch(() => {}); return dom.body.children.find(c => /model-picker-menu/.test(c.className) && !c.removed); };
  let menu = await open();
  assert.ok(menu, '下拉已打开');
  dom.dispatch('pointerdown', menu); assert.ok(!menu.removed, '点下拉内部不关');
  dom.dispatch('pointerdown', terminal, { stop: true }); assert.ok(menu.removed, '点终端关闭');
  menu = await open();
  dom.dispatch('keydown', terminal, { key: 'Escape' }); assert.ok(menu.removed, 'Esc 关闭');
  assert.equal(dom.docListeners.length, 0, '监听全部撤掉');
});
