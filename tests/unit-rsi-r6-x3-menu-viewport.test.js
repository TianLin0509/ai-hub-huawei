'use strict';
// RSI r6 X3（#574 同类）：会话/终端右键菜单之外的 4 处浮层，原来也只做「超出底部就整体上翻」，
// 菜单比点击点以上空间还高时 top 变负、顶部被裁。改为共用 renderer/menu-viewport.js 的 placeMenuInViewport 四边夹紧。
//   选中文字右键菜单、路径链接右键菜单、群聊浮层菜单（加入群聊…）、终端图片预览浮窗。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { placeMenuInViewport } = require('../renderer/menu-viewport');
const { createCardSelectionContextMenuController } = require('../renderer/card-selection-context-menu');
const { createPathLinkContextMenuController } = require('../renderer/path-link-context-menu');
const { openFloatingMenu } = require('../renderer/groupchat-fork-ui');

function fakeMenu(width, naturalHeight) {
  const style = {};
  return {
    style,
    getBoundingClientRect() {
      const cap = style.maxHeight ? parseFloat(style.maxHeight) : Infinity;
      const height = Math.min(naturalHeight, cap);
      const left = parseFloat(style.left) || 0;
      const top = parseFloat(style.top) || 0;
      return { left, top, width, height, right: left + width, bottom: top + height };
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => false,
    addEventListener() {},
  };
}
const inside = (menu, win) => {
  const r = menu.getBoundingClientRect();
  return r.left >= 0 && r.top >= 0 && r.right <= win.innerWidth && r.bottom <= win.innerHeight;
};
const raf = fn => fn();

test('选中文字右键菜单：1280×680 视口点在中部、菜单比上方空间高，顶部不被裁', () => {
  const win = { innerWidth: 1280, innerHeight: 680 };
  const menu = fakeMenu(200, 420);
  const c = createCardSelectionContextMenuController({ document: {}, window: win, menuEl: menu, requestAnimationFrameFn: raf });
  assert.equal(c.open('一段文字', 600, 300), true);
  assert.ok(parseFloat(menu.style.top) >= 0, `top=${menu.style.top}`); // 旧逻辑 300-420=-120
  assert.ok(inside(menu, win));
});

test('路径链接右键菜单：右下角点击、窗口很矮时夹紧并限高滚动', () => {
  const win = { innerWidth: 1280, innerHeight: 260 };
  const menu = fakeMenu(220, 300);
  const c = createPathLinkContextMenuController({ document: {}, window: win, menuEl: menu, requestAnimationFrameFn: raf,
    normalizeLocalPathForOpen: p => p, getSessionCwd: () => 'D:/x', getActiveSessionId: () => 's1' });
  assert.equal(c.open('https://example.com/a', 1270, 250), true);
  assert.equal(menu.style.maxHeight, '252px');
  assert.equal(menu.style.overflowY, 'auto');
  assert.ok(inside(menu, win));
});

test('群聊浮层菜单（加入群聊…）：保留 320px 限高，底部点击时整体在窗口内', () => {
  const win = { innerWidth: 1280, innerHeight: 680 };
  let appended = null;
  const doc = {
    defaultView: win,
    getElementById: () => null,
    body: { appendChild(el) { appended = el; } },
    addEventListener() {}, removeEventListener() {},
    createElement() { const m = fakeMenu(240, 600); m.appendChild = () => {}; m.remove = () => {}; return m; },
  };
  const menu = openFloatingMenu({ document: doc, id: 'x', x: 1200, y: 200, items: [] });
  assert.equal(appended, menu);
  assert.equal(menu.style.maxHeight, '320px');
  assert.ok(parseFloat(menu.style.top) >= 4, `top=${menu.style.top}`); // 旧逻辑 Math.max(4, 200-320)=4 能过，但右侧是 1200-240
  assert.ok(inside(menu, win));
  const low = openFloatingMenu({ document: { ...doc, defaultView: { innerWidth: 1280, innerHeight: 300 } }, id: 'y', x: 10, y: 10, items: [] });
  assert.equal(low.style.maxHeight, '292px', '窗口比 320 还矮时按窗口限高');
});

test('终端图片预览浮窗：带 12px 间距，翻转后仍不压在鼠标下，且不越出窗口', () => {
  const win = { innerWidth: 1280, innerHeight: 680 };
  const tip = fakeMenu(400, 300);
  assert.deepEqual(placeMenuInViewport(tip, 100, 100, win, undefined, { gap: 12 }), { left: 112, top: 112 });
  const p = placeMenuInViewport(tip, 1200, 600, win, undefined, { gap: 12 });
  assert.deepEqual(p, { left: 788, top: 288 });
  const p2 = placeMenuInViewport(tip, 640, 200, { innerWidth: 1280, innerHeight: 360 }, undefined, { gap: 12 });
  assert.ok(p2.top >= 4 && p2.top + 300 <= 356, `top=${p2.top}`); // 旧逻辑 200-300-12=-112
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'terminal-input-controller.js'), 'utf8');
  assert.match(src, /placeMenuInViewport\(previewTooltip, x, y, window, undefined, \{ gap: pad \}\)/);
});

test('4 处调用点都不再保留旧的「只上翻」写法', () => {
  for (const f of ['card-selection-context-menu.js', 'path-link-context-menu.js', 'groupchat-fork-ui.js', 'terminal-input-controller.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', f), 'utf8');
    assert.doesNotMatch(src, /rect\.bottom > window\.innerHeight/, f);
    assert.match(src, /placeMenuInViewport/, f);
  }
});
