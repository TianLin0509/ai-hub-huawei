'use strict';
// 整页上按 Ctrl+N：打开启动窗口不收 Token 页（Esc 后要回到原页），真进了会话 / 群聊 / 主页才收。真机用例 tests/e2e-20261222-long-copy-wrap-cdp.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const read = f => fs.readFileSync(path.join(__dirname, '..', 'renderer', f), 'utf8').replace(/\r\n/g, '\n');
const body = (src, head) => { const from = src.indexOf(head); assert.ok(from >= 0, head); return src.slice(from, src.indexOf('\n  }\n', from)); };

test('打开启动窗口时不收 Token 页', () => {
  assert.doesNotMatch(body(read('workspace-controller.js'), '  function openNewSessionModal('), /__codeagentAccountsHide/);
});
test('凡是收起个人主页、规则页的地方（进会话、进群聊、新会话上屏、回主页）也收 Token 页', () => {
  const lines = read('renderer.js').split('\n');
  const at = lines.flatMap((l, i) => (/^  window\.__rulesHide\?\.\(\);/.test(l) ? [i] : []));
  assert.ok(at.length >= 4, String(at.length));
  for (const i of at) assert.match(lines[i + 1], /^  window\.__codeagentAccountsHide\?\.\(\);/, `renderer.js:${i + 1}`);
});
