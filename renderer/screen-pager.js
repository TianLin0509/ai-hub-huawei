'use strict';
/**
 * 按屏幕高度分页（2026-12-05）：一个 Tab 一屏，长内容不靠整页滚动，按容器实际高度切页。
 *
 * pageStarts  纯函数：给每个块相对第一块的上下沿和容器可用高度，算出每页从第几块开始。
 * perPage     纯函数：等高行（列表）每页放几行。
 * positionStore 本机记住「停在哪个页签、第几页」：读坏了或存不进去都不报错，回到第 1 页。
 * mountPager  DOM：把 box 的直接子块分页显示，pager 里放「上一页 / 第 N / M 页 / 下一页」；
 *             容器尺寸变化（窗口变矮、侧栏开合）自动重算，页码由调用方记住（getPage / setPage）。
 */

// items: [{ top, bottom, heading }]，坐标相对容器内容区；cap: 容器可用高度（px）。
// 规则：一页从块 s 开始，连续放入直到 bottom_j - top_s 超过 cap；单块比一页还高时独占一页（容器自身兜底滚动）；
// 页末是标题时把标题挪到下一页，避免标题和正文分家。
function pageStarts(items, cap) {
  const n = Array.isArray(items) ? items.length : 0;
  if (!n) return [0];
  const room = Math.max(1, Number(cap) || 0);
  const starts = [];
  let s = 0;
  while (s < n) {
    starts.push(s);
    let j = s;
    while (j + 1 < n && items[j + 1].bottom - items[s].top <= room) j++;
    if (j > s && j + 1 < n && items[j].heading) j--;
    s = j + 1;
  }
  return starts;
}

function perPage(avail, rowHeight) {
  const h = Number(rowHeight) || 0;
  if (h <= 0) return 1;
  return Math.max(1, Math.floor((Number(avail) || 0) / h));
}

// 行高不等的列表（摘要 1–3 行）：每页条数按「到目前为止量到的最高一行」算，最高行只增不减，
// 所以条数只会变少、不会回涨，重绘最多几轮就停（r2：按当前页最高行算会 6→3→5→3 来回震荡）。
// key（筛选条件、列表宽度）变了才从头量。
function rowFit() {
  let key = null, tallest = 0;
  return {
    next(boxHeight, rowHeights, k) {
      if (k !== key) { key = k; tallest = 0; }
      for (const h of rowHeights || []) if (Number(h) > tallest) tallest = Number(h);
      return perPage(boxHeight, tallest);
    },
  };
}

// 正文分页的块：长列表按列表项拆开（有序列表保留原编号），其余按顶层块。
function flattenBlocks(box) {
  const out = [];
  for (const el of [...box.children]) {
    if ((el.tagName === 'UL' || el.tagName === 'OL') && el.children.length > 1) {
      const start = el.tagName === 'OL' ? (Number(el.getAttribute('start')) || 1) : 1;
      [...el.children].forEach((li, i) => { if (el.tagName === 'OL' && li.tagName === 'LI' && !li.hasAttribute('value')) li.value = start + i; out.push(li); });
    } else out.push(el);
  }
  return out;
}

// 每页条数变了：按当前页第一条所在位置换算新页码，原来看到的第一条仍在新页上，不会被跳过。
function repage(page, oldSize, newSize) {
  const first = Math.max(0, Math.floor(Number(page) || 0)) * Math.max(1, Number(oldSize) || 1);
  return Math.floor(first / Math.max(1, Number(newSize) || 1));
}

function clampPage(page, pages) {
  const p = Math.floor(Number(page) || 0);
  return Math.min(Math.max(0, p), Math.max(0, (Number(pages) || 1) - 1));
}

function positionStore(storage, key) {
  const read = () => {
    try {
      const v = JSON.parse((storage && storage.getItem(key)) || '{}');
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch { return {}; }
  };
  const write = value => { try { if (storage) storage.setItem(key, JSON.stringify(value)); } catch {} };
  return { read, write };
}

const HEADING = /^H[1-6]$/;

function mountPager({ box, pager, getPage, setPage, items: pickItems, label }) {
  const kids = () => (pickItems ? pickItems(box) : [...box.children]);
  let starts = [0];
  let ro = null;
  let lastH = -1;
  let lastW = -1;
  // 拆开的列表项：整组都不在本页时把外层列表也藏起来，免得空列表占位
  const groupOf = el => { let g = el; while (g && g.parentElement && g.parentElement !== box) g = g.parentElement; return g && g !== el && g.parentElement === box ? g : null; };
  const show = () => {
    const list = kids();
    const pages = starts.length;
    const page = clampPage(getPage(), pages);
    const from = starts[page], to = page + 1 < pages ? starts[page + 1] : list.length;
    const groups = new Map();
    list.forEach((el, i) => {
      el.hidden = i < from || i >= to;
      const g = groupOf(el);
      if (g) groups.set(g, (groups.get(g) || false) || !el.hidden);
    });
    groups.forEach((visible, g) => { g.hidden = !visible; });
    box.scrollTop = 0;
    pager.hidden = pages <= 1;
    const info = pager.querySelector('[data-pager-info]');
    if (info) info.textContent = `第 ${page + 1} / ${pages} 页`;
    const prev = pager.querySelector('[data-pager="-1"]'), next = pager.querySelector('[data-pager="1"]');
    if (prev) prev.disabled = page <= 0;
    if (next) next.disabled = page >= pages - 1;
  };
  const measure = () => {
    if (!box.isConnected || !box.clientHeight) return;
    const list = kids();
    list.forEach(el => { el.hidden = false; const g = groupOf(el); if (g) g.hidden = false; });
    // 先按「需要翻页」留出页码条的位置量，一页放得下时再收起页码条。
    pager.hidden = false;
    const cs = getComputedStyle(box);
    const base = box.getBoundingClientRect().top + (parseFloat(cs.borderTopWidth) || 0) - box.scrollTop;
    const cap = box.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
    const first = list[0] ? list[0].getBoundingClientRect().top - base - (parseFloat(cs.paddingTop) || 0) : 0;
    const rects = list.map(el => { const r = el.getBoundingClientRect(); return { top: r.top - base, bottom: r.bottom - base, heading: HEADING.test(el.tagName) }; });
    // 拆开的列表跨页时外层列表的上下边距会在下一页再出现一次，多留一点余量
    const split = list.some(el => groupOf(el));
    starts = pageStarts(rects, cap - Math.max(0, first) - (split ? 24 : 2));
    // 一页放得下时 show() 收起页码条，容器只会更高，仍是一页。
    show();
    lastH = box.clientHeight; lastW = box.clientWidth;
  };
  pager.addEventListener('click', e => {
    const b = e.target.closest('[data-pager]');
    if (!b || b.disabled) return;
    // 记住的页码可能比现在的页数大（窗口变高后页数变少）：先收回再加减，第一次点「上一页」就有反应
    setPage(clampPage(clampPage(getPage(), starts.length) + Number(b.dataset.pager), starts.length));
    show();
  });
  if (typeof ResizeObserver === 'function') {
    // 拖动窗口时一帧只量一次
    let queued = false;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : fn => setTimeout(fn, 16);
    ro = new ResizeObserver(() => {
      if (!box.isConnected) { ro.disconnect(); return; }
      if (queued) return;
      queued = true;
      raf(() => { queued = false; if (box.isConnected && (box.clientHeight !== lastH || box.clientWidth !== lastW)) measure(); });
    });
    ro.observe(box);
  }
  measure();
  if (label) pager.setAttribute('aria-label', label);
  return { measure, pages: () => starts.length, disconnect: () => ro && ro.disconnect() };
}

module.exports = { pageStarts, perPage, rowFit, flattenBlocks, repage, clampPage, positionStore, mountPager };
