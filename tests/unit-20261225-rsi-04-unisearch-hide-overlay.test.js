'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ROOT = process.env.HUB_TEST_ROOT ? path.resolve(process.env.HUB_TEST_ROOT) : path.join(__dirname, '..');

test('R1-4 顶栏统一搜索：从下拉直接跳往目标会话时自动收起全屏功能页，不留 Token/考勤等全屏遮挡', async () => {
  const { createUnifiedSearch } = require(path.join(ROOT, 'renderer', 'unified-search.js'));
  const { createMockIpc } = require(path.join(ROOT, 'tests', 'helpers', 'filelib-mock-ipc.js'));
  const { createFakeDocument } = require(path.join(ROOT, 'tests', 'helpers', 'filelib-fake-dom.js'));

  const { document, window, byId } = createFakeDocument();
  let hiddenFullPages = 0;
  let jumpedSession = 0;
  window.__hubTokenHide = () => { hiddenFullPages += 1; };
  const ipc = createMockIpc();
  const api = createUnifiedSearch({
    document,
    window,
    ipcRenderer: ipc,
    paletteItems: () => ({
      features: [],
      actions: [],
      sessions: [{ hubSessionId: 's1', label: '无线调度对齐会话', sub: 'claude', run: () => { jumpedSession += 1; } }],
      files: [],
    }),
  });
  try {
    api.open('无线调度');
    const t0 = Date.now();
    while (!api.state().dropdown.groups.length && Date.now() - t0 < 1500) await new Promise(r => setTimeout(r, 10));
    const input = byId('unisearch-input') || byId('unisearch-bar').querySelector('input');
    input.fire('keydown', { key: 'ArrowDown' });
    input.fire('keydown', { key: 'Enter' });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(jumpedSession, 1);
    assert.equal(hiddenFullPages, 1, '跳转到打开中会话时必须调用 hideOtherFullPages 收起全屏覆盖层');
  } finally {
    api.close();
    ipc.dispose?.();
  }
});
