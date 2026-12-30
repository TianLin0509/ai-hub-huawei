'use strict';
// 界面脚本一挂上，Ctrl+N、会话栏快捷图标就能打开启动窗口；启动收尾随后会「回到主页」并收起所有弹层，
// 以前把用户刚打开的启动窗口也一起藏了，看着就是「点了没反应」。这里跑 renderer.js 里真实的那段收尾和真实的 shell-controller。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { createShellController } = require('../renderer/shell-controller');

function settle({ open }) {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  const from = src.indexOf('  let launcherOpenBeforeHome = false, startupOnHome = false;'), to = src.indexOf('  // 界面进程崩溃或卡死被救援后', from);
  assert.ok(from > 0 && to > from);
  const node = () => ({ style: { display: '' }, innerHTML: '', classList: { add() {}, remove() {}, toggle() {} }, insertBefore() {} });
  const input = { focused: 0, focus() { this.focused += 1; document.activeElement = this; } };
  const menuEl = { ...node(), style: { display: open ? 'flex' : 'none' }, contains: el => el === input };
  const document = { activeElement: open ? input : null, getElementById: () => null, querySelectorAll: () => [] };
  const shell = createShellController({ document, menuEl, terminalPanelEl: node(), emptyStateEl: node(), terminalCache: new Map(), setActiveSessionId() {}, setActiveMeetingId() {}, applySidebarCollapsed() {},
    preserveAndClearTerminalPanel() {}, applyViewMode() {}, renderSessionList() {} });
  let home = 0;
  const run = new Function('bootStep', 'currentAppToolbarView', 'menuEl', 'sessionOpenIntent', 'activeMeetingId', 'escapeToHome', 'document', src.slice(from, to));
  run((_name, fn) => fn(), () => '主页', menuEl, 0, null, () => { home += 1; document.activeElement = null; shell.escapeToHome(); }, document);
  return { menuEl, home, input };
}

test('收尾前用户已打开启动窗口：照样回到主页，但窗口留着、光标还在里面', () => {
  const got = settle({ open: true });
  assert.equal(got.home, 1); assert.equal(got.menuEl.style.display, 'flex'); assert.equal(got.input.focused, 1);
});

test('没打开启动窗口：收尾不会凭空弹出来', () => {
  const got = settle({ open: false });
  assert.equal(got.home, 1); assert.equal(got.menuEl.style.display, 'none');
});
