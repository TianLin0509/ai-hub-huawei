'use strict';
// 反馈 B（2026-12-09）界面遮挡与跳动：模型菜单放置、取消固定后左缘反复弹出、决策行放不下时换段。界面实测见 tests/capture-20261209-fbB-occlusion-cdp.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const { anchoredMenuPlacement } = require('../renderer/model-ui');

const chip = { top: 800, bottom: 824, left: 380 };
const vp = { viewportWidth: 1440, viewportHeight: 900 };

test('模型菜单：下面放不下、上面放得下 → 开在 chip 上方，底边离 chip 8px，不限高', () => {
  const p = anchoredMenuPlacement({ anchor: chip, contentHeight: 400, width: 360, ...vp });
  assert.equal(p.side, 'above');
  assert.equal(p.top + 400, chip.top - 8);
  assert.equal(p.maxHeight, 0);
});

test('模型菜单：内容比上方空间还高 → 限高到上方空间（菜单内滚动），整块在窗口内、不盖住 chip', () => {
  const short = { ...vp, viewportHeight: 560 };
  const a = { top: 470, bottom: 494, left: 380 };
  const p = anchoredMenuPlacement({ anchor: a, contentHeight: 600, width: 360, ...short });
  assert.equal(p.side, 'above');
  assert.ok(p.top >= 8, 'top 在窗口内：' + p.top);
  assert.equal(p.maxHeight, a.top - 8 - 8);
  assert.ok(p.top + p.maxHeight <= a.top - 8 + 1, '不盖住 chip');
  // 以前的算法：放不下就 top=8、整块按内容高度往下伸，底部伸出窗口 / 盖住 chip
});

test('模型菜单：锚点在上半屏 → 往下开；下方也不够时限高到下方空间', () => {
  const top = { top: 60, bottom: 84, left: 20 };
  assert.equal(anchoredMenuPlacement({ anchor: top, contentHeight: 300, width: 360, ...vp }).side, 'below');
  const p = anchoredMenuPlacement({ anchor: top, contentHeight: 2000, width: 360, ...vp, viewportHeight: 500 });
  assert.equal(p.side, 'below');
  assert.equal(p.top, 88);
  assert.equal(p.maxHeight, 500 - 84 - 4 - 8);
});

test('模型菜单：左右夹在窗口内；内容变高时会重排（ResizeObserver）', () => {
  assert.equal(anchoredMenuPlacement({ anchor: { top: 800, bottom: 824, left: 1300 }, contentHeight: 100, width: 360, ...vp }).left, 1440 - 360 - 8);
  const src = fs.readFileSync(path.join(ROOT, 'renderer/model-ui.js'), 'utf8');
  assert.match(src, /menu\._placeObserver = new view\.ResizeObserver/);
  assert.match(src, /menu\.style\.maxHeight = place\.maxHeight \+ 'px'/);
});

test('功能导航取消固定后：弹出期间左缘感应条保留（把手隐藏），鼠标停在左缘不再反复弹出 / 收起（#722）', () => {
  const css = fs.readFileSync(path.join(ROOT, 'renderer/styles/navigation-hover.css'), 'utf8');
  assert.match(css, /\.app-container\.rail-preview #rail-edge-trigger \{ display:block; width:12px; z-index:999; \}/);
  assert.match(css, /\.app-container\.rail-preview #rail-edge-trigger span \{ opacity:0; \}/);
});

test('决策行放不下时换成两段：问题一行、选项 chip 折行（#686）；一行放得下时不打 data-wrap', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer/pty-attention-controls.js'), 'utf8');
  assert.match(src, /function fitWrap\(\)/);
  assert.match(src, /element\.hidden = false;\r?\n\s+fitWrap\(\);/);
  const css = fs.readFileSync(path.join(ROOT, 'renderer/styles.css'), 'utf8');
  assert.match(css, /\.pty-choice-inline\[data-wrap='1'\] \.pty-choice-options \{ order: 5; flex: 1 1 100%; flex-wrap: wrap;/);
});
