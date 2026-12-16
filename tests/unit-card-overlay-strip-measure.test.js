'use strict';
// 卡片视图输入框上方的黑条（2026-12-04）：唤醒状态行浮在输入栏上方，不算进卡片层要让出的高度（重发条照旧计入）；
// 真实 DOM 用例见 tests/e2e-card-overlay-strip-measure-cdp.js；
// 输入栏子元素增删时要补量，免得提示条收起后卡片层底边停在高处、露出后面终端的黑底。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');

test('唤醒浮条已并入状态行：量输入栏高度不再有要跳过的浮层', () => {
  // 2026-12-07：唤醒进度写进输入框状态行（renderer/wake-surface.js lineFor），唤醒条 DOM 不再存在。
  assert.ok(!src.includes('FLOATING_BAR_OVERLAY_STRIPS'));
  assert.ok(!src.includes('wake-status-strip'));
  const fn = src.slice(src.indexOf('function measureFloatingBarVisualHeight'), src.indexOf('function measureFloatingBarVisualHeight') + 900);
  // #2795 起先取 style 再判 display（顺带跳过收起后悬浮的「展开输入框」）。
  assert.ok(fn.includes("const style = getComputedStyle(child);") && fn.includes("if (style.display === 'none') continue;"));
});

test('输入栏子元素增删时重量卡片层底边，断开时一并断开', () => {
  const fn = src.slice(src.indexOf('function observeTerminalPanelChrome'), src.indexOf('// ── T1 冷杉 v2'));
  assert.ok(fn.includes('childObserver = new MutationObserver((records) => {'));
  assert.ok(fn.includes('if (n.nodeType === 1) observer.observe(n);'), '后挂上的子元素纳入尺寸观察');
  assert.ok(fn.includes('childObserver.observe(bar, { childList: true });'));
  assert.ok(fn.includes('return { disconnect() { observer.disconnect(); childObserver?.disconnect(); } };'));
});
