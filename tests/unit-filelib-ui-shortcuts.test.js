'use strict';
// 统一搜索接管 Ctrl+K（2026-12-11）：Ctrl+K 打开统一搜索；统一搜索没挂上（返回 false 或抛错）时退回原命令面板；
// Ctrl+Shift+K、Ctrl+Shift+F 不交给统一搜索（会话搜索的 Ctrl+Shift+F 在 global-session-search 里，不变）。
// paletteItems 把原命令面板的条目一个不少地交给统一搜索的「功能」组。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const { createKeyboardShortcuts } = require(path.join(ROOT, 'renderer', 'keyboard-shortcuts.js'));

function make(openUnifiedSearch) {
  const calls = [];
  const fakeDoc = { body: { classList: new Set() }, getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, createElement: () => ({ style: {}, addEventListener() {}, appendChild() {}, querySelector: () => null, setAttribute() {} }) };
  const sessions = new Map([['A', { id: 'A', kind: 'claude', title: 'SRS 对齐线', lastMessageTime: 2 }], ['B', { id: 'B', kind: 'codex', title: '周报', lastMessageTime: 1 }]]);
  const sc = createKeyboardShortcuts({ document: fakeDoc, ipcRenderer: {}, clipboard: {}, sessions, terminalCache: new Map(),
    getActiveSessionId: () => 'A', getCurrentFontSize: () => 14, escapeToHome() {}, toggleSidebar() {},
    openTerminalSearch() { calls.push('terminal-search'); }, selectSession(id) { calls.push('select:' + id); }, openPreviewQuickOpen() {}, setFontSize() {},
    closeSession() {}, closeSessionRequest() {}, createWorkspaceSession() {}, copyText() {},
    getRecentFiles: () => [{ name: 'a.md', path: 'D:\\a.md' }], openFile: p => calls.push('file:' + p), showMessage() {},
    openUnifiedSearch: openUnifiedSearch && (() => { calls.push('unified'); return openUnifiedSearch(); }) });
  const press = (key, { shiftKey = false } = {}) => {
    let prevented = false;
    try {
      sc.handleKeydown({ ctrlKey: true, metaKey: false, altKey: false, shiftKey, key, code: 'Key' + key.toUpperCase(), target: { closest: () => null },
        preventDefault() { prevented = true; }, stopPropagation() {}, stopImmediatePropagation() {} });
    } catch (error) { calls.push('palette-fallback-threw:' + error.message.slice(0, 30)); }
    return prevented;
  };
  return { sc, press, calls };
}

test('Ctrl+K 打开统一搜索，不再开原命令面板', () => {
  const h = make(() => true);
  assert.equal(h.press('k'), true);
  assert.deepEqual(h.calls, ['unified']);
});

test('统一搜索没挂上（返回 false / 抛错）时 Ctrl+K 退回原命令面板', () => {
  for (const impl of [() => false, () => { throw new Error('boom'); }]) {
    const h = make(impl);
    h.press('k');
    assert.equal(h.calls[0], 'unified');
    assert.equal(h.calls.length >= 1, true);
    assert.ok(!h.calls.includes('select:A'));
  }
});

test('Ctrl+Shift+F、Ctrl+Shift+K 不交给统一搜索', () => {
  const h = make(() => true);
  h.press('f', { shiftKey: true });
  h.press('k', { shiftKey: true });
  assert.ok(!h.calls.includes('unified'), h.calls.join(','));
});

test('Ctrl+Shift+F 由历史搜索快捷键转入同一顶栏', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'global-session-search.js'), 'utf8');
  assert.match(src, /event\.shiftKey && String\(event\.key\)\.toLowerCase\(\) === 'f'/);
  assert.match(src, /window\.__unifiedSearch\.open\(\)/);
});

test('paletteItems：功能、常用命令、打开中的会话、最近文件四类都交给统一搜索，且各条带 run', () => {
  const h = make(() => true);
  const all = h.sc.paletteItems('');
  assert.deepEqual(Object.keys(all).sort(), ['actions', 'features', 'files', 'sessions']);
  assert.ok(all.actions.length > 0, '空输入时有常用命令');
  const targets = all.actions.map(a => a.searchTarget);
  assert.ok(targets.every(Boolean));
  assert.equal(new Set(targets).size, targets.length);
  assert.deepEqual(h.sc.paletteItems('').actions.map(a => a.searchTarget), targets);
  assert.deepEqual(all.sessions.map(s => s.label), ['SRS 对齐线', '周报']);
  assert.deepEqual(all.sessions.map(s => s.hubSessionId), ['A', 'B']);
  assert.equal(all.files[0].title, 'D:\\a.md');
  for (const group of Object.values(all)) for (const it of group) assert.equal(typeof it.run, 'function');
  all.sessions[0].run();
  assert.ok(h.calls.includes('select:A'));
  const q = h.sc.paletteItems('周报');
  assert.deepEqual(q.sessions.map(s => s.label), ['周报']);
  assert.ok(Array.isArray(h.sc.paletteItems('考勤').features));
  // 功能与设置的条目与原命令面板同源（都由 _cmdkFeatureItems 用 feature-search 算），统一搜索的「功能」组不会少项。
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'keyboard-shortcuts.js'), 'utf8');
  assert.ok((src.match(/_cmdkFeatureItems\(q\)/g) || []).length >= 2, '原面板与 paletteItems 都用 _cmdkFeatureItems');
});
