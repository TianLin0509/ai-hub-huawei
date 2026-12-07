'use strict';
// Issue #574（RSI r6 排 5）：「右键弹窗超出窗口，部分选项点不到」（1920×1080 便携屏）。
// 根因：原来只做「超出底部就整体上翻 top = y - height」，菜单比点击点以上的空间还高时 top 变负，顶部几项被裁。
// 修复：placeMenuInViewport 上下左右夹紧到窗口内，菜单比窗口高时限高 + 内部滚动；会话菜单与终端菜单共用。
const test = require('node:test');
const assert = require('node:assert/strict');
const { placeMenuInViewport, createSessionContextMenuController, createTerminalContextMenuController } = require('../renderer/context-menus');

// 假菜单：自然尺寸固定，max-height 生效时高度被截短（和浏览器一致）。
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

test('#574 会话菜单：1080p 屏 150% 缩放（视口约 1280×680）点在中部，菜单整体在窗口内、顶部不被裁', () => {
  const win = { innerWidth: 1280, innerHeight: 680 };
  const menu = fakeMenu(200, 520);
  const c = createSessionContextMenuController({ document: {}, window: win, contextMenuEl: menu, sessions: new Map(), meetings: {}, ipcRenderer: {}, requestAnimationFrameFn: fn => fn() });
  c.open('nope', 300, 300); // 旧逻辑：top = 300 - 520 = -220，顶部 220px 被裁
  assert.ok(parseFloat(menu.style.top) >= 0, `top=${menu.style.top}`);
  assert.ok(inside(menu, win));
});

test('#574 菜单比窗口还高：限高为窗口高度并内部滚动', () => {
  const win = { innerWidth: 1440, innerHeight: 400 };
  const menu = fakeMenu(200, 560);
  const pos = placeMenuInViewport(menu, 100, 350, win);
  assert.equal(menu.style.maxHeight, '392px');
  assert.equal(menu.style.overflowY, 'auto');
  assert.equal(pos.top, 4);
  assert.ok(inside(menu, win));
});

test('#574 四边夹紧：右下角翻转、左上角不越界、空间够时就放在点击点', () => {
  const win = { innerWidth: 1440, innerHeight: 900 };
  const m1 = fakeMenu(200, 300);
  assert.deepEqual(placeMenuInViewport(m1, 100, 100, win), { left: 100, top: 100 }, '空间够时不动');
  const m2 = fakeMenu(200, 300);
  assert.deepEqual(placeMenuInViewport(m2, 1430, 880, win), { left: 1230, top: 580 }, '右下角向左上翻');
  const m3 = fakeMenu(200, 300);
  const p3 = placeMenuInViewport(m3, 150, 750, { innerWidth: 300, innerHeight: 900 });
  assert.ok(p3.left >= 4 && p3.left + 200 <= 296, `left=${p3.left}`);
  assert.ok(inside(m3, { innerWidth: 300, innerHeight: 900 }));
});

test('#574 终端右键菜单同样夹紧', () => {
  const win = { innerWidth: 1280, innerHeight: 300 };
  const menu = fakeMenu(160, 80);
  const c = createTerminalContextMenuController({ document: {}, window: win, termCtxMenuEl: menu, requestAnimationFrameFn: fn => fn() });
  c.open('', 1279, 299);
  assert.ok(inside(menu, win));
});
