'use strict';

// #574：右键菜单在小窗口（1080p 便携屏 150% 缩放后视口只有约 1280×680）里，原来只做「超出底部就整体上翻」，
// 菜单比点击点以上的空间还高时 top 变负，顶部几项被裁掉点不到。这里上下左右都夹紧在窗口内（留 4px 边），
// 菜单比窗口还高时限高为窗口高度、内部滚动。
// RSI r6 X3：单独成模块，会话/终端菜单、选中文字菜单、路径链接菜单、群聊浮层菜单、终端预览浮窗共用同一套夹紧。
//   opts.gap：浮层离点击点的间距（预览浮窗跟着鼠标，翻转时也隔开 gap，不压在鼠标下）；
//   opts.maxHeight：调用方原本的限高（如群聊浮层 320px），与「窗口高 - 2×边距」取小。
const MENU_EDGE_MARGIN = 4;
function placeMenuInViewport(menuEl, x, y, win, margin = MENU_EDGE_MARGIN, opts = {}) {
  const vw = Number(win?.innerWidth) || 0;
  const vh = Number(win?.innerHeight) || 0;
  const gap = Number(opts.gap) || 0;
  const cap = Number(opts.maxHeight) > 0 ? Number(opts.maxHeight) : Infinity;
  menuEl.style.maxHeight = `${Math.max(0, Math.min(cap, vh - margin * 2))}px`;
  menuEl.style.overflowY = 'auto';
  // 先放到左上角量尺寸，避免贴右边时被视口挤窄；rAF 内完成，用户看不到中间态。
  menuEl.style.left = '0px';
  menuEl.style.top = '0px';
  const rect = menuEl.getBoundingClientRect();
  let left = x + gap;
  let top = y + gap;
  if (left + rect.width > vw - margin) left = x - gap - rect.width;
  if (top + rect.height > vh - margin) top = y - gap - rect.height;
  left = Math.min(Math.max(left, margin), Math.max(margin, vw - margin - rect.width));
  top = Math.min(Math.max(top, margin), Math.max(margin, vh - margin - rect.height));
  menuEl.style.left = `${Math.round(left)}px`;
  menuEl.style.top = `${Math.round(top)}px`;
  return { left: Math.round(left), top: Math.round(top) };
}

module.exports = { placeMenuInViewport, MENU_EDGE_MARGIN };
