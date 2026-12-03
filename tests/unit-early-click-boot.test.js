'use strict';
// 启动早期点击接住（renderer/early-click-boot.js，2026-12-04「绝不没有响应」）：
// 主界面脚本挂上前点骨架按钮，要立刻显示「准备中…」并记下；启动收尾时原样补点一次，之后不再介入。
// 用一个最小的假 DOM 跑真实脚本（依赖里没有 jsdom）；另有对 index.html / renderer.js 接线位置的合同检查。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'renderer/early-click-boot.js'), 'utf8');

function makeEl(doc, { id = '', homeCreate = '', match = true } = {}) {
  const el = {
    id, disabled: false, isConnected: true, children: [], attrs: {}, clicks: 0,
    dataset: homeCreate ? { homeCreate } : {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    removeAttribute(k) { delete this.attrs[k]; },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    appendChild(c) { this.children.push(c); c.parent = this; },
    querySelector(sel) { return sel === '.hub-early-busy' ? this.children.find(c => c.className === 'hub-early-busy') || null : null; },
    querySelectorAll(sel) { return sel === '.hub-early-busy' ? this.children.filter(c => c.className === 'hub-early-busy') : []; },
    closest() { return match ? el : null; },
    click() { this.clicks++; },
  };
  doc.all.push(el);
  return el;
}

function boot() {
  const listeners = [];
  const doc = {
    all: [], head: { appendChild() {} }, documentElement: {},
    getElementById(id) { return id === 'hub-early-click-style' ? null : this.all.find(e => e.id === id && e.isConnected) || null; },
    querySelector(sel) { const m = /data-home-create="([^"]+)"/.exec(sel); return m ? this.all.find(e => e.dataset.homeCreate === m[1] && e.isConnected) || null : null; },
    createElement() { const n = { className: '', textContent: '' }; n.remove = () => { const p = n.parent; if (p) p.children.splice(p.children.indexOf(n), 1); }; return n; },
    addEventListener(type, fn, capture) { listeners.push({ type, fn, capture }); },
    removeEventListener(type, fn) { const i = listeners.findIndex(l => l.type === type && l.fn === fn); if (i >= 0) listeners.splice(i, 1); },
  };
  const winListeners = {}, timers = [];
  const win = { addEventListener(type, fn) { winListeners[type] = fn; } };
  const fakeTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  vm.runInNewContext(SRC, { window: win, document: doc, console, setTimeout: fakeTimeout });
  const click = target => {
    const ev = { target, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; } };
    for (const l of listeners.filter(x => x.type === 'click')) l.fn(ev);
    return ev;
  };
  // 触发 load，再把到期的计时器（≤ ms）依次跑掉。
  const elapse = ms => { if (winListeners.load) { winListeners.load(); delete winListeners.load; }
    for (const t of timers.splice(0)) { if (t.ms <= ms) t.fn(); else timers.push(t); } };
  return { doc, win, listeners, click, elapse, timers, api: win.__hubEarlyClicks };
}

test('挂上前点按钮：立刻「准备中…」、拦下这次点击并记下', () => {
  const { doc, click, api } = boot();
  const btn = makeEl(doc, { id: 'home-create-session', homeCreate: 'session' });
  const ev = click(btn);
  assert.ok(ev.prevented && ev.stopped);
  assert.strictEqual(btn.getAttribute('aria-busy'), 'true');
  assert.strictEqual(btn.dataset.earlyClick, 'pending');
  assert.deepStrictEqual(btn.children.map(c => c.textContent), ['准备中…']);
  assert.strictEqual(api.pending(), 1);
  click(btn);
  assert.strictEqual(btn.children.length, 1, '连点不重复加标记');
  assert.strictEqual(api.pending(), 1);
});

test('点了别的按钮以最后一次为准；不相干的点击不拦', () => {
  const { doc, click, api } = boot();
  const a = makeEl(doc, { id: 'home-create-session', homeCreate: 'session' });
  const b = makeEl(doc, { id: 'btn-new' });
  click(a); click(b);
  assert.strictEqual(a.getAttribute('aria-busy'), null);
  assert.strictEqual(a.children.length, 0);
  assert.strictEqual(b.getAttribute('aria-busy'), 'true');
  assert.strictEqual(api.pending(), 1);
  const other = makeEl(doc, { id: 'x', match: false });
  const ev = click(other);
  assert.ok(!ev.prevented && !ev.stopped);
});

test('drain：撤掉接住、恢复按钮、原样补点一次；之后不再介入', () => {
  const { doc, click, api, listeners } = boot();
  const btn = makeEl(doc, { id: 'home-create-session', homeCreate: 'session' });
  click(btn);
  assert.strictEqual(api.drain(), 1);
  assert.strictEqual(btn.clicks, 1);
  assert.strictEqual(btn.getAttribute('aria-busy'), null);
  assert.strictEqual(btn.children.length, 0);
  assert.strictEqual(api.ready(), true);
  assert.strictEqual(listeners.filter(l => l.type === 'click').length, 0);
  assert.strictEqual(api.drain(), 0, '只补一次');
  assert.strictEqual(btn.clicks, 1);
});

test('drain：记下的按钮被重画替换了，按 id 或按钮类型找当前那个补点；禁用的不点', () => {
  const { doc, click, api } = boot();
  const old = makeEl(doc, { homeCreate: 'group' });
  click(old);
  old.isConnected = false;
  const fresh = makeEl(doc, { homeCreate: 'group' });
  api.drain();
  assert.strictEqual(old.clicks, 0);
  assert.strictEqual(fresh.clicks, 1);

  const s2 = boot();
  const b = makeEl(s2.doc, { id: 'btn-new' });
  s2.click(b);
  b.disabled = true;
  s2.api.drain();
  assert.strictEqual(b.clicks, 0);
});

test('cancel：恢复按钮、不补点，可带一句提示且过几秒自动消失；之后 drain 不再补点', () => {
  const { doc, click, api, listeners, elapse } = boot();
  const btn = makeEl(doc, { id: 'home-create-session', homeCreate: 'session' });
  click(btn);
  assert.strictEqual(api.cancel('请再点一次'), 1);
  assert.strictEqual(btn.clicks, 0);
  assert.strictEqual(btn.getAttribute('aria-busy'), null);
  assert.deepStrictEqual(btn.children.map(c => c.className + ':' + c.textContent), ['hub-early-hint:请再点一次']);
  assert.strictEqual(listeners.filter(l => l.type === 'click').length, 0);
  assert.strictEqual(api.drain(), 0);
  assert.strictEqual(btn.clicks, 0);
  elapse(4000);
  assert.strictEqual(btn.children.length, 0, '提示自动消失');

  const s2 = boot();
  const b2 = makeEl(s2.doc, { id: 'btn-new' });
  s2.click(b2);
  assert.strictEqual(s2.api.cancel(), 1);
  assert.strictEqual(b2.children.length, 0, '不给提示时只恢复按钮');
});

test('超时兜底：页面加载后 15 秒仍没收尾就放弃这一下（不补点）并提示再点一次', () => {
  const { doc, click, api, elapse } = boot();
  const btn = makeEl(doc, { id: 'home-create-session', homeCreate: 'session' });
  click(btn);
  elapse(14999);
  assert.strictEqual(api.ready(), false);
  elapse(15000);
  assert.strictEqual(api.ready(), true);
  assert.strictEqual(btn.clicks, 0, '不去点可能还没初始化完的处理');
  assert.deepStrictEqual(btn.children.map(c => c.textContent), ['请再点一次']);
});

test('点击接住出错不影响页面：异常被吞掉、只记日志', () => {
  const { click, api } = boot();
  const bad = { closest() { throw new Error('boom'); } };
  const warn = console.warn; let warned = 0; console.warn = () => { warned++; };
  try { assert.doesNotThrow(() => click(bad)); } finally { console.warn = warn; }
  assert.strictEqual(warned, 1);
  assert.strictEqual(api.pending(), 0);
});

test('没人点：drain 什么也不做', () => {
  const { api } = boot();
  assert.strictEqual(api.drain(), 0);
});

test('接线合同：骨架先装接住、聊天遮罩默认隐藏、启动「回到主页」之后才补点', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
  const early = html.indexOf('<script src="early-click-boot.js">');
  const main = html.indexOf('<script src="renderer.js">');
  assert.ok(early > 0 && (main < 0 || early < main), 'early-click-boot.js 要在主界面脚本之前加载');
  assert.match(html, /<div id="msg-overlay" class="msg-overlay hidden"><\/div>/, '遮罩默认隐藏，否则挂上前盖住首页接走点击');
  const js = fs.readFileSync(path.join(ROOT, 'renderer/renderer.js'), 'utf8');
  const drain = js.indexOf('earlyClicks.drain()');
  const escape2 = js.indexOf('if (startupOnHome) escapeToHome();');
  assert.ok(escape2 > 0 && drain > escape2, '补点要在启动「回到主页」之后，否则启动中心刚打开就被收掉');
  const settle = js.slice(drain - 400, drain + 200);
  assert.match(settle, /startupOnHome && !launcherOpenBeforeHome && !activeSessionId\) earlyClicks\.drain\(\)/, '只有仍在主页、启动中心没开时才补点');
  assert.match(settle, /else earlyClicks\.cancel\(\)/, '其余情况只恢复按钮');
  assert.strictEqual(js.indexOf('earlyClicks.drain()', drain + 1), -1, '只在一处补点');
  assert.strictEqual((js.match(/__hubEarlyClicks/g) || []).length, 1, '只在启动收尾一处接线');
});
