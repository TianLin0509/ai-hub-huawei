'use strict';
// Issue #1008「每个对话需要有个地方显示所在工作区的目录」：
// 1) HUB-H 窄窗（<1280，或宽导航 <1440）不再把标题栏的工作目录段整段藏掉，只截短；
// 2) 点工作目录名弹小菜单：完整路径、复制路径、在资源管理器中打开、文件管理；点下有反馈、失败有一行原因和「重试」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const { createCrumbWorkspaceMenu, closeCrumbWorkspaceMenu, adoptCrumbWorkspaceMenu, workspaceTooltip } = require('../renderer/crumb-workspace-menu');

// ---- 极简 DOM：只够 file-manager-popover 用 ----
class El {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.dataset = {}; this.listeners = {}; this.textContent = ''; this.className = ''; this.disabled = false; this.parent = null; this.title = ''; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k]; }
  append(...nodes) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
  replaceChildren() { this.children = []; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener() {}
  get isConnected() { return true; }
  get offsetWidth() { return 272; }
  get offsetHeight() { return 120; }
  getBoundingClientRect() { return { left: 100, right: 180, bottom: 40 }; }
  get style() { return this._style ||= {}; }
  focus() {}
  contains(n) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
  all() { return this.children.flatMap(c => [c, ...c.all()]); }
  querySelectorAll() { return this.all().filter(e => e.tagName === 'BUTTON' && !e.disabled); }
  querySelector() { return this.querySelectorAll()[0] || null; }
  async click() { for (const fn of this.listeners.click || []) await fn({}); }
}
function fakeDoc() {
  const body = new El('body');
  const listeners = new Set();
  return { body, listeners, activeElement: null, createElement: tag => new El(tag),
    addEventListener(type, fn) { listeners.add(type + ':' + fn.name); }, removeEventListener(type, fn) { listeners.delete(type + ':' + fn.name); } };
}
const btnBy = (d, action) => d.body.all().find(e => e.tagName === 'BUTTON' && e.dataset.crumbAction === action);
const tick = () => new Promise(r => setImmediate(r));

function setup(over = {}) {
  const d = fakeDoc();
  const anchor = new El('button');
  const log = [];
  const menu = createCrumbWorkspaceMenu({
    document: d, window: { innerWidth: 1440, innerHeight: 900 }, anchor, key: over.key ?? null,
    getCwd: () => over.cwd ?? 'D:\\AIWork\\20261211-demo',
    isRemote: () => !!over.remote,
    copy: text => { log.push(['copy', text]); },
    reveal: over.reveal || (async target => { log.push(['reveal', target]); return ''; }),
    openFiles: () => log.push(['files']),
    notify: (text, level) => log.push(['notify', text, level || 'info']),
  });
  return { d, anchor, menu, log };
}

test('悬停提示给完整路径和点击能做什么；没有目录时说明原因', () => {
  assert.match(workspaceTooltip('D:\\AIWork\\x'), /工作目录：D:\\AIWork\\x/);
  assert.match(workspaceTooltip('D:\\AIWork\\x'), /复制路径/);
  assert.equal(workspaceTooltip(''), '当前会话没有工作目录');
});

test('点开菜单：第一行是完整路径，三个动作都可点', () => {
  const { d, anchor, menu } = setup();
  menu.toggle();
  assert.equal(anchor.attrs['aria-expanded'], 'true');
  const pathLine = d.body.all().find(e => e.className === 'crumb-workspace-path');
  assert.equal(pathLine.textContent, 'D:\\AIWork\\20261211-demo');
  for (const a of ['copy', 'reveal', 'files']) assert.ok(btnBy(d, a) && !btnBy(d, a).disabled, a);
});

test('复制路径：写剪贴板、提示一行、菜单收起', async () => {
  const { d, menu, log } = setup();
  menu.toggle();
  await btnBy(d, 'copy').click();
  assert.deepEqual(log[0], ['copy', 'D:\\AIWork\\20261211-demo']);
  assert.deepEqual(log[1], ['notify', '已复制工作目录路径', 'info']);
  assert.equal(menu.isOpen(), false);
});

test('在资源管理器中打开：成功关菜单；失败留原因、按钮变「重试」', async () => {
  const ok = setup();
  ok.menu.toggle();
  await btnBy(ok.d, 'reveal').click();
  assert.deepEqual(ok.log[0], ['reveal', 'D:\\AIWork\\20261211-demo']);
  assert.equal(ok.menu.isOpen(), false);

  let release;
  const bad = setup({ reveal: () => new Promise(r => { release = r; }) });
  bad.menu.toggle();
  const b = btnBy(bad.d, 'reveal');
  const pending = b.click();
  await tick();
  assert.equal(b.textContent, '正在打开…', '点下立刻有变化');
  assert.equal(b.disabled, true);
  release('找不到路径');
  await pending;
  assert.equal(bad.menu.isOpen(), true);
  const again = btnBy(bad.d, 'reveal');
  assert.match(again.textContent, /^重试/);
  assert.equal(again.disabled, false);
  const err = bad.d.body.all().find(e => e.className === 'crumb-workspace-err');
  assert.equal(err && err.textContent, '打不开这个文件夹：找不到路径', '原因留在菜单里，不只是一闪而过的提示');
  assert.equal(err.attrs.role, 'status');
});

test('标题栏重建（切会话/切页）时收起菜单：浮层移除、document 监听解绑；同一时刻只开一个', () => {
  const a = setup(), b = setup();
  a.menu.toggle();
  assert.equal(a.d.body.children.length, 1);
  assert.ok(a.d.listeners.size > 0);
  b.menu.toggle();
  assert.equal(a.menu.isOpen(), false, '开第二个时第一个收起');
  assert.equal(a.d.body.children.length, 0);
  closeCrumbWorkspaceMenu();
  assert.equal(b.menu.isOpen(), false);
  assert.equal(b.d.body.children.length, 0, '不留孤儿浮层');
  assert.equal(b.d.listeners.size, 0, 'pointerdown 监听已解绑');
  assert.equal(b.anchor.attrs['aria-expanded'], 'false');
  closeCrumbWorkspaceMenu(); // 没开着时调用也不出错
});

test('同一会话的标题栏重画（频繁）不关菜单，菜单转挂到新按钮；换了会话才关', () => {
  const a = setup({ key: 's1' });
  a.menu.toggle();
  closeCrumbWorkspaceMenu({ keepKey: 's1' });
  assert.equal(a.menu.isOpen(), true, '同会话重画后菜单还开着');
  const fresh = new El('button');
  assert.equal(adoptCrumbWorkspaceMenu('s2', fresh), null, '别的会话不接');
  assert.equal(adoptCrumbWorkspaceMenu('s1', fresh), a.menu);
  assert.equal(fresh.attrs['aria-expanded'], 'true');
  a.menu.toggle();
  assert.equal(a.menu.isOpen(), false, '再点新按钮能收起');
  assert.equal(fresh.attrs['aria-expanded'], 'false', '收起时更新的是新按钮');
  a.menu.toggle();
  closeCrumbWorkspaceMenu({ keepKey: 's2' });
  assert.equal(a.menu.isOpen(), false, '切到别的会话就关');
  assert.equal(adoptCrumbWorkspaceMenu('s1', new El('button')), null, '关了之后不再转挂');
});

test('远程会话：标明远程目录，「在资源管理器中打开」置灰，仍可复制路径', () => {
  const { d, menu } = setup({ cwd: '/home/dev/proj', remote: true });
  menu.toggle();
  assert.match(d.body.all().find(e => e.className === 'fm-popover-heading').textContent, /远程/);
  assert.equal(btnBy(d, 'reveal').disabled, true);
  assert.equal(btnBy(d, 'copy').disabled, false);
  menu.close();
});

test('文件管理仍能从菜单一键打开', async () => {
  const { d, menu, log } = setup();
  menu.toggle();
  await btnBy(d, 'files').click();
  assert.deepEqual(log, [['files']]);
});

test('没有工作目录：动作置灰、路径行说明原因', () => {
  const { d, menu } = setup({ cwd: '' });
  menu.toggle();
  assert.equal(d.body.all().find(e => e.className === 'crumb-workspace-path').textContent, '这个会话没有工作目录');
  for (const a of ['copy', 'reveal', 'files']) assert.equal(btnBy(d, a).disabled, true);
});

test('HUB-H 窄窗不再整段藏工作目录名（只藏 Agent 标识、目录名截短）', () => {
  const css = fs.readFileSync(path.join(root, 'renderer', 'styles', 'hw-float.css'), 'utf8');
  assert.doesNotMatch(css, /#toolbar-crumb :is\([^)]*\.crumb-workspace[^)]*\)\s*\{\s*display:\s*none/);
  assert.match(css, /#toolbar-crumb \.crumb-workspace \{ max-width: 96px; flex-shrink: 4; \}/);
});

test('renderer 的面包屑点击接到小菜单，提示用完整路径', () => {
  const src = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  const fn = /function paintCrumbWorkspace[\s\S]*?\n}\n/.exec(src)[0];
  assert.match(fn, /adoptCrumbWorkspaceMenu\(sessionId, btn\) \|\| crumbMenus\.createCrumbWorkspaceMenu/);
  assert.match(fn, /key: sessionId/);
  assert.match(fn, /workspaceTooltip\(session\.cwd\)/);
  assert.match(fn, /onFallback: \(\) => menu\.toggle\(\)/);
  assert.match(fn, /invoke\('open-path'/);
  assert.match(fn, /isRemote: \(\) => !!\(sessions\.get\(sessionId\) \|\| session\)\.codeagentRemote/);
  // 两处重建标题栏（视图页、会话）都在 replaceChildren 前收起菜单
  // 切页：总是收起；切会话：只保留同一会话的菜单
  assert.match(src, /closeCrumbWorkspaceMenu\(\);[^\n]*\n\s*toolbarCrumbEl\.replaceChildren\(\)/);
  assert.match(src, /closeCrumbWorkspaceMenu\(\{ keepKey: sessionId \}\);\n\s*crumb\.replaceChildren\(\)/);
});
