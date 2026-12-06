'use strict';
// 整页功能盖住会话时，作用在当前会话上的快捷键不生效（2026-12-06 压测/审查：Ctrl+W 会关掉被盖住看不见的会话）。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { createKeyboardShortcuts } = require(path.join(__dirname, '..', 'renderer', 'keyboard-shortcuts.js'));

function make(bodyClasses) {
  const calls = [];
  const fakeDoc = { body: { classList: new Set(bodyClasses) }, getElementById: () => null, querySelectorAll: () => [], addEventListener() {} };
  const sessions = new Map([['A', { id: 'A', kind: 'claude', lastMessageTime: 2 }], ['B', { id: 'B', kind: 'claude', lastMessageTime: 1 }]]);
  const sc = createKeyboardShortcuts({ document: fakeDoc, ipcRenderer: {}, clipboard: {}, sessions, terminalCache: new Map([['A', { terminal: { getSelection: () => '看不见的终端里的选区' } }]]),
    getActiveSessionId: () => 'A', getCurrentFontSize: () => 14, escapeToHome() {}, toggleSidebar() {},
    openTerminalSearch() { calls.push('search'); }, selectSession(id) { calls.push('select:' + id); }, openPreviewQuickOpen() {}, setFontSize() {},
    closeSession() { calls.push('close'); }, closeSessionRequest() { calls.push('close'); }, createWorkspaceSession() {}, copyText(t) { calls.push('copy:' + t); } });
  const press = (key, shiftKey = false) => {
    let prevented = false;
    try {
      sc.handleKeydown({ ctrlKey: true, metaKey: false, altKey: false, shiftKey, key, code: 'Key' + key.toUpperCase(), target: { closest: () => null },
        preventDefault() { prevented = true; }, stopPropagation() {}, stopImmediatePropagation() {} });
    } catch { /* 部分动作依赖真实 DOM */ }
    return prevented;
  };
  return { press, calls };
}

for (const cls of ['company-ppt-page-open', 'rules-open', 'hub-workspace-open']) {
  test(`整页（${cls}）开着：Ctrl+W 不关看不见的会话、Ctrl+F 不在它的终端里搜，但按键仍被 Hub 接管`, () => {
    const h = make([cls]);
    assert.equal(h.press('w'), true, 'Ctrl+W 仍拦下，不交给窗口默认行为');
    assert.equal(h.press('f'), true);
    assert.equal(h.press('Tab'), true, 'Ctrl+Tab 拦下但不切会话');
    assert.equal(h.press('2'), true, 'Ctrl+2 拦下但不切会话');
    assert.deepEqual(h.calls, []);
  });
}

test('在会话视图里照常：Ctrl+F 打开终端搜索', () => {
  const h = make([]);
  h.press('f');
  assert.deepEqual(h.calls, ['search']);
});

test('在会话视图里 Ctrl+2 照常切到第 2 个会话', () => {
  const h = make([]);
  h.press('2');
  assert.ok(h.calls.some(c => c.startsWith('select:')), h.calls.join(','));
});

test('整页开着：Ctrl+Shift+C 不复制被盖住的终端选区，也不拦，留给页面自己的复制', () => {
  const h = make(['company-ppt-page-open']);
  assert.equal(h.press('c', true), false);
  assert.deepEqual(h.calls, []);
});

test('在会话视图里 Ctrl+Shift+C 照常复制终端选区', () => {
  const h = make([]);
  assert.equal(h.press('c', true), true);
  assert.deepEqual(h.calls, ['copy:看不见的终端里的选区']);
});
