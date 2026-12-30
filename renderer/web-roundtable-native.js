'use strict';

// 原生网页在渲染层上方。弹窗、菜单出现时先让出鼠标和键盘，临时垫图只用于遮挡期间。
// 屏幕很窄时五个采样点可能都碰不到菜单，单独识别可见的展开层。
const OVERLAYS = [
  'dialog[open]', '[aria-modal="true"]', '[role="menu"]', '[role="listbox"]',
  '.wrt-menu', '.wrt-pop', '.wrt-timeline', '.header-overflow-menu', '.rail-group-menu',
  '.context-menu', '.dropdown-menu', '.popup-menu', '[class$="-menu"]', '[class*="-menu "]',
].join(',');
function hasOverlay(document, boxes) {
  if (document.hidden || document.querySelector('dialog.hub-dialog[open]')) return true;
  for (const el of document.querySelectorAll(OVERLAYS)) {
    if (el.hidden || !el.getClientRects().length || el.closest('.wrt-md')) continue;
    const css = document.defaultView.getComputedStyle(el);
    if (css.visibility !== 'visible') continue;
    if (el.matches('dialog, [aria-modal="true"], [role="menu"], .wrt-pop, .wrt-timeline') ||
        css.position === 'absolute' || css.position === 'fixed') return true;
  }
  return boxes.some(el => {
    const r = el.getBoundingClientRect();
    return [[.5, .5], [.05, .05], [.95, .05], [.05, .95], [.95, .95]].some(([a, b]) => {
      const hit = document.elementFromPoint(r.left + r.width * a, r.top + r.height * b);
      return hit && !el.contains(hit);
    });
  });
}

function createNativePages({ window, document, root, slot, call, report, currentTable }) {
  let active = false, last = '', frame = 0, token = 0, watch = null, parked = false;
  let failedKey = '', retryAt = 0;
  const resize = window.ResizeObserver && new window.ResizeObserver(sync);
  const observe = window.MutationObserver && new window.MutationObserver(changes => {
    if (changes.some(m => m.type === 'attributes'
      ? m.target.matches(OVERLAYS + ',dialog') || m.target.contains(root)
      : [...m.addedNodes, ...m.removedNodes].some(n => n.nodeType === 1 && (n.matches(OVERLAYS) || n.querySelector(OVERLAYS))))) sync();
  });

  function removeShots() {
    for (const node of root.querySelectorAll('.wrt-native > img[data-wrt-shot]')) node.remove();
  }
  function measure() {
    frame = 0;
    if (!active) return;
    const tableId = currentTable()?.id;
    const boxes = !tableId || document.hidden || root.closest('[hidden]') || !root.getClientRects().length ||
      window.getComputedStyle(root).visibility !== 'visible' ? [] :
      [...root.querySelectorAll('[data-wrt-native]')].filter(el => el.offsetWidth && el.offsetHeight).slice(0, 3);
    const cells = boxes.map(el => {
      const r = el.getBoundingClientRect();
      const x = Math.max(0, r.left), y = Math.max(0, r.top);
      return { id: el.dataset.wrtNative, zoom: Number(el.dataset.wrtScale) / 100 || 1, wheel: 'wrtWheel' in el.dataset,
        bounds: { x, y, width: Math.min(window.innerWidth, r.right) - x, height: Math.min(window.innerHeight, r.bottom) - y,
          dpr: window.devicePixelRatio || 1 } };
    }).filter(c => c.bounds.width > 0 && c.bounds.height > 0);
    const covered = !!cells.length && hasOverlay(document, boxes);
    const key = cells.length ? JSON.stringify([tableId, cells, covered]) : '';
    if (last === key) return;
    // 弹层/菜单打开要立刻让出原生网页层，不被此前布局报错的 1 秒退避挡住。
    if (!(covered && !parked) && failedKey === key && Date.now() < retryAt) return;
    const mine = ++token;
    // 两条调用按发出顺序执行。截图慢或者失败时，弹层也能立即操作。
    if (last && covered && !parked) {
      void call('web-sessions:snapshot', { slot }).then(({ shots }) => {
        if (mine !== token || !parked) return;
        for (const shot of shots || []) {
          const box = boxes.find(el => el.dataset.wrtNative === shot.id);
          if (!box || !box.isConnected || !shot.image) continue;
          const img = document.createElement('img');
          img.dataset.wrtShot = ''; img.alt = ''; img.src = shot.image;
          box.append(img);
        }
      }).catch(() => {});
    }
    if (!covered) removeShots();
    parked = covered;
    last = key;
    void call('web-sessions:layout', { slot, tableId, cells, covered }).then(() => {
      if (mine === token) failedKey = '';
    }).catch(error => {
      if (mine !== token) return;
      // 回滚本轮去重与让位标记，下一次正常测量可重新定位或立即让位。连续失败不重复打扰。
      last = null;
      if (covered) parked = false;
      retryAt = Date.now() + 1000;
      if (failedKey !== key) report(error);
      failedKey = key;
    });
  }
  function sync() {
    if (active && !frame) frame = window.requestAnimationFrame(measure);
  }
  function syncNow() {
    if (!active) return;
    if (frame) { window.cancelAnimationFrame(frame); frame = 0; }
    measure();
  }
  function visibility() {
    if (frame) { window.cancelAnimationFrame(frame); frame = 0; }
    measure();
  }
  function start() {
    if (active) { sync(); return; }
    active = true;
    resize?.observe(root);
    resize?.observe(root.querySelector('.wrt-reading-scroll'));
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('resize', sync);
    observe?.observe(document.body, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['open', 'hidden', 'aria-hidden', 'class', 'style'] });
    watch = setInterval(sync, 300); // 只在圆桌显示时校正滚动、缩放或纯 CSS 造成的位置变化
    sync();
  }
  function stop() {
    if (!active) return;
    active = false;
    token++;
    resize?.disconnect();
    observe?.disconnect();
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('resize', sync);
    clearInterval(watch);
    if (frame) window.cancelAnimationFrame(frame);
    frame = 0;
    if (last) void call('web-sessions:layout', { slot, cells: [] }).catch(() => {});
    parked = false; last = ''; failedKey = ''; retryAt = 0;
    removeShots();
  }
  return { start, sync, syncNow, stop };
}

module.exports = { createNativePages, hasOverlay };
