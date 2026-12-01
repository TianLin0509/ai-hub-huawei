'use strict';

// 面板边界拖拽（2026-12-01）：平时看不见；鼠标停在边界上，指针变成左右拉动，
// 稍等一下浮出一条细蓝线；按住拖动改宽度，松手记住；双击边界恢复默认；聚焦后可用左右方向键微调。
// 拖拽条是面板旁边一个零宽的兄弟节点（不放进面板里，避免被面板的 overflow 裁掉、也少压住面板自己的滚动条）。
// 面板收起、隐藏（宽度为 0）时拖拽条跟着隐藏。

const KEY_STEP = 16;

function clampWidth(value, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

// 拖动距离换算成新宽度：右边界往右拖变宽，左边界往左拖变宽。
function widthFromDrag({ startWidth, startX, x, edge, min, max }) {
  const delta = edge === 'left' ? startX - x : x - startX;
  return clampWidth(startWidth + delta, min, max);
}

function attachEdgeResizer({ document, window: win, panel, edge = 'right', label, min, max, getWidth, preview, commit, reset, enabled }) {
  if (!document || !panel || !panel.parentNode) return null;
  const sash = document.createElement('div');
  sash.className = 'hub-edge-sash';
  sash.dataset.edge = edge;
  sash.tabIndex = 0;
  sash.setAttribute('role', 'separator');
  sash.setAttribute('aria-orientation', 'vertical');
  sash.setAttribute('aria-label', `调整${label}宽度`);
  sash.title = `拖动调整${label}宽度 · 双击恢复默认`;
  if (edge === 'left') panel.before(sash); else panel.after(sash);

  const limit = () => (typeof max === 'function' ? max() : max);
  const current = () => Math.round(Number(getWidth()) || panel.getBoundingClientRect().width);
  const root = document.documentElement;
  let drag = null;

  // 拖动期间在整个窗口上听移动和松手：鼠标甩出拖拽条、划过预览页也不丢（不只依赖 pointer capture）。
  const target = win || document;
  const onMove = (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    // 在窗口外松手、指针锁定丢了时收不到 pointerup：回来时鼠标键已经松开，就地结束拖动。
    if (event.buttons === 0) { finish(); return; }
    const next = widthFromDrag({ ...drag, x: event.clientX, edge, min, max: limit() });
    if (next === drag.last) return;
    drag.last = next;
    preview(next);
  };
  const finish = () => {
    if (!drag) return;
    const { pointerId, last } = drag;
    drag = null;
    target.removeEventListener('pointermove', onMove, true);
    target.removeEventListener('pointerup', finish, true);
    target.removeEventListener('pointercancel', finish, true);
    target.removeEventListener('blur', finish);
    try { sash.releasePointerCapture(pointerId); } catch (_) {}
    sash.classList.remove('is-dragging');
    root.classList.remove('hub-edge-resizing');
    if (last != null) commit(last);
  };

  sash.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || drag || sash.hidden) return;
    event.preventDefault();
    drag = { pointerId: event.pointerId, startX: event.clientX, startWidth: current(), last: null };
    try { sash.setPointerCapture(event.pointerId); } catch (_) {}
    target.addEventListener('pointermove', onMove, true);
    target.addEventListener('pointerup', finish, true);
    target.addEventListener('pointercancel', finish, true);
    target.addEventListener('blur', finish);
    sash.classList.add('is-dragging');
    root.classList.add('hub-edge-resizing');
  });
  sash.addEventListener('dblclick', (event) => { event.preventDefault(); reset(); });
  sash.addEventListener('keydown', (event) => {
    const grow = edge === 'left' ? 'ArrowLeft' : 'ArrowRight';
    const shrink = edge === 'left' ? 'ArrowRight' : 'ArrowLeft';
    if (event.key !== grow && event.key !== shrink) return;
    event.preventDefault();
    const next = clampWidth(current() + (event.key === grow ? KEY_STEP : -KEY_STEP), min, limit());
    preview(next);
    commit(next);
  });

  // 面板收起、隐藏或被整页遮掉（各页面用 visibility:hidden 藏会话栏，class 挂在 html/body/容器上）时拖拽条一起藏起来；
  // 拖动中途面板被藏（如快捷键收起侧栏），就地结束拖动，不留拖动状态。
  const isHidden = () => {
    if (panel.hidden || panel.getBoundingClientRect().width < 8 || (enabled && !enabled())) return true;
    const view = panel.ownerDocument.defaultView;
    return !!view && view.getComputedStyle(panel).visibility === 'hidden';
  };
  const sync = () => {
    const hidden = isHidden();
    sash.hidden = hidden;
    // 面板自带外边距（如 HUB-H 号池额度栏是四周留 12px 的浮动卡片）时，把拖拽条挪到看得见的卡片边缘上。
    const view = panel.ownerDocument.defaultView;
    if (!hidden && view) {
      const cs = view.getComputedStyle(panel);
      const offset = edge === 'left' ? parseFloat(cs.marginLeft) || 0 : -(parseFloat(cs.marginRight) || 0);
      sash.style.setProperty('--sash-offset', `${offset}px`);
    }
    if (hidden && drag) finish();
  };
  let queued = false;
  const queueSync = () => {
    if (queued) return;
    queued = true;
    const run = () => { queued = false; sync(); };
    if (win && typeof win.requestAnimationFrame === 'function') win.requestAnimationFrame(run); else run();
  };
  if (win && typeof win.ResizeObserver === 'function') new win.ResizeObserver(sync).observe(panel);
  if (win && typeof win.MutationObserver === 'function') {
    new win.MutationObserver(sync).observe(panel, { attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
    const pageClassWatch = new win.MutationObserver(queueSync);
    for (const node of new Set([document.documentElement, document.body, panel.parentElement].filter(Boolean))) {
      pageClassWatch.observe(node, { attributes: true, attributeFilter: ['class'] });
    }
  }
  sync();
  return { element: sash, sync };
}

module.exports = { attachEdgeResizer, widthFromDrag, clampWidth };
