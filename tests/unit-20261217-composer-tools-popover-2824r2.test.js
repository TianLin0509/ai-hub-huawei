'use strict';
// #2824 返工（审查 P1-1 / P1-2 / 矮窗裁切）：「工具」弹层弹到输入框上方后，
// P1-1：输入栏 .geometry-locked 让 .fi-content-stack 成为 z-index:1 的层叠上下文，弹层（150）被锁在里面，
//       输入框上方的排队条/提问卡（.codex-native-controls，40，不透明）、命令回执（.codex-command-feedback，100）盖住并吞掉点击；
// P1-2：整条输入栏自身 z-index:60，左右分屏右屏的「回到最新」（.split-jump-latest，68）压住弹层；
// 矮窗分屏：弹层是 absolute，会被面板 overflow:hidden 裁掉顶部。
// 修法：打开态用 :has 解开内容层层叠锁、把输入栏抬到 150；弹层打开时改 position:fixed 并夹在所在面板和视口内。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const zOf = (css, selRe) => {
  const m = css.match(new RegExp(selRe.source + '[^{]*\\{([^}]*)\\}', selRe.flags));
  assert.ok(m, '找到规则 ' + selRe);
  const z = m[1].match(/z-index:\s*(-?\d+|auto)/);
  assert.ok(z, '规则里有 z-index：' + m[0]);
  return z[1] === 'auto' ? 'auto' : Number(z[1]);
};

test('打开态：内容层不再锁层级，整条输入栏压过提示带、命令回执、分屏「回到最新」', () => {
  const ew = read('renderer/styles/editor-workspace.css');
  const nativeZ = zOf(read('renderer/styles.css'), /^\.codex-native-controls /m);
  const feedbackZ = zOf(read('renderer/styles/task-presets.css'), /^\.codex-command-feedback /m);
  const lockedZ = zOf(read('renderer/styles/task-presets.css'), /^\.floating-input-bar\.geometry-locked > \.fi-content-stack /m);
  const jumpZ = zOf(read('renderer/session-split.css'), /\.split-secondary \.split-jump-latest /);
  assert.equal(lockedZ, 1, '前提：锁定几何后内容层是 z-index:1 的层叠上下文');
  const openBar = ew.match(/^[^\n{]*\.floating-input-bar:has\(\.composer-tools-popover:not\(\[hidden\]\)\)\s*\{([^}]*)\}/m);
  assert.ok(openBar, '有「弹层打开时」作用在整条输入栏上的规则');
  const barZ = Number((openBar[1].match(/z-index:\s*(\d+)/) || [])[1]);
  for (const [name, z] of [['提示带', nativeZ], ['命令回执', feedbackZ], ['回到最新', jumpZ], ['输入栏默认', 60]]) {
    assert.ok(barZ > z, '打开态输入栏层级 ' + barZ + ' 应高于' + name + ' ' + z);
  }
  const unlock = ew.match(/^[^\n{]*\.floating-input-bar\.geometry-locked:has\(\.composer-tools-popover:not\(\[hidden\]\)\)\s*>\s*\.fi-content-stack\s*\{([^}]*)\}/m);
  assert.ok(unlock, '有「弹层打开时」解开 .fi-content-stack 层叠上下文的规则');
  assert.match(unlock[1], /z-index:\s*auto/);
  const popZ = zOf(ew, /^\.composer-tools-popover /m);
  assert.ok(popZ > nativeZ && popZ > feedbackZ, '弹层自身层级 ' + popZ + ' 高于提示带和命令回执');
});

// 极简假 DOM：只实现 composer-tools-menu.js 用到的接口。
function el(rect) {
  const L = {};
  const e = {
    hidden: false, style: {}, attrs: {}, children: [], className: '', textContent: '', title: '', type: '', rect,
    setAttribute(k, v) { e.attrs[k] = String(v); }, getAttribute: k => e.attrs[k] ?? null,
    addEventListener(t, f) { (L[t] ||= []).push(f); }, removeEventListener(t, f) { L[t] = (L[t] || []).filter(x => x !== f); },
    fire(t, ev = {}) { for (const f of [...(L[t] || [])]) f({ target: e, preventDefault() {}, stopPropagation() {}, ...ev }); },
    count: t => (L[t] || []).length,
    append(...n) { for (const x of n) { x.parentElement = e; e.children.push(x); } }, prepend(...n) { e.append(...n); },
    querySelectorAll: () => [], contains(n) { for (let x = n; x; x = x.parentElement) if (x === e) return true; return false; },
    closest: () => null, focus() {},
    getBoundingClientRect: () => e.rect || { left: 0, top: 0, width: 0, height: 0 },
  };
  return e;
}
function setup({ composerRect, paneRect, vw = 1440, vh = 900 }) {
  const win = el(); win.innerWidth = vw; win.innerHeight = vh;
  const doc = el(); doc.defaultView = win;
  const observed = [];
  win.ResizeObserver = class { constructor(cb) { this.cb = cb; } observe() { observed.push(this); } disconnect() { const i = observed.indexOf(this); if (i >= 0) observed.splice(i, 1); } };
  doc.createElement = () => { const x = el(); x.ownerDocument = doc; return x; };
  const composer = el(composerRect); composer.ownerDocument = doc;
  const pane = el(paneRect); composer.closest = sel => (/split-secondary|terminal-panel/.test(sel) ? pane : null);
  const attach = el(); const tuning = el(); const bridge = el();
  const { mountComposerToolsMenu } = require('../renderer/composer-tools-menu.js');
  const api = mountComposerToolsMenu({ composer, tuningControls: tuning, bridgeToolbar: bridge, attach });
  const menu = composer.children.find(c => c.className === 'composer-tools-popover');
  const toggle = tuning.children[0];
  menu.rect = { left: 0, top: 0, width: 154, height: 118 };
  return { win, doc, composer, pane, menu, toggle, api, observed };
}

test('打开时弹层改 fixed，贴在输入框上沿外侧，水平夹在视口内', () => {
  const t = setup({ composerRect: { left: 300, top: 700, width: 800, height: 150 }, paneRect: { left: 280, top: 40, width: 860, height: 860 } });
  t.toggle.fire('click');
  assert.equal(t.menu.hidden, false);
  assert.equal(t.menu.style.position, 'fixed');
  assert.equal(t.menu.style.bottom, 'auto');
  assert.equal(t.menu.style.left, '310px');
  assert.equal(t.menu.style.top, (700 - 118 - 4) + 'px', '底边离输入框上沿 4px');
  // 窗口变窄：右边夹紧
  t.win.innerWidth = 400; t.composer.rect = { left: 300, top: 700, width: 100, height: 150 };
  t.win.fire('resize');
  assert.equal(t.menu.style.left, (400 - 154 - 8) + 'px');
});

test('矮窗分屏：上方放不下时顶到面板上沿内，不被面板裁掉', () => {
  const t = setup({ composerRect: { left: 900, top: 150, width: 400, height: 220 }, paneRect: { left: 880, top: 100, width: 440, height: 315 }, vw: 1280, vh: 453 });
  t.toggle.fire('click');
  assert.equal(t.menu.style.top, '104px', '夹到面板上沿 +4px，而不是 150-118-4=28px 跑到面板外被裁');
  // 输入框随打字长高 / 窗口滚动后重算
  t.composer.rect = { left: 900, top: 330, width: 400, height: 80 };
  assert.ok(t.observed.length, '打开期间观察输入框尺寸');
  t.observed[0].cb();
  assert.equal(t.menu.style.top, (330 - 118 - 4) + 'px');
  t.composer.rect = { left: 900, top: 300, width: 400, height: 80 };
  t.doc.fire('scroll');
  assert.equal(t.menu.style.top, (300 - 118 - 4) + 'px');
});

test('关闭（再点、Esc、点外面）后复位定位并撤掉监听', () => {
  const t = setup({ composerRect: { left: 300, top: 700, width: 800, height: 150 }, paneRect: { left: 280, top: 40, width: 860, height: 860 } });
  const base = { resize: t.win.count('resize'), scroll: t.doc.count('scroll') };
  for (const how of ['toggle', 'esc', 'outside']) {
    t.toggle.fire('click');
    assert.equal(t.win.count('resize'), base.resize + 1, how + '：打开后监听窗口缩放');
    if (how === 'toggle') t.toggle.fire('click');
    if (how === 'esc') t.composer.fire('keydown', { key: 'Escape' });
    if (how === 'outside') t.doc.fire('pointerdown', { target: el() });
    assert.equal(t.menu.hidden, true, how + '：已收起');
    for (const k of ['position', 'bottom', 'left', 'top']) assert.ok(!t.menu.style[k], how + '：' + k + ' 已复位');
    assert.equal(t.win.count('resize'), base.resize, how + '：撤掉 resize 监听');
    assert.equal(t.doc.count('scroll'), base.scroll, how + '：撤掉 scroll 监听');
    assert.equal(t.observed.length, 0, how + '：撤掉 ResizeObserver');
  }
  t.toggle.fire('click'); t.api.dispose();
  assert.equal(t.win.count('resize'), base.resize, 'dispose 也撤掉监听');
});
