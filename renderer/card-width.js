'use strict';

// 卡片宽度（2026-12-04）：大屏上会话卡片默认只占中间 880px，两侧空。
// 「⋯ 更多操作」里给三档：标准（默认，布局一像素不动）/ 宽（最多 1200px）/ 铺满（占满卡片区）。
// 选择记在本机；标准档不在页面上留任何标记，样式只对「宽」「铺满」生效（styles/card-width.css）。

const STORAGE_KEY = 'hub.cardWidth.v1';
const MODES = Object.freeze(['standard', 'wide', 'fill']);
const LABELS = Object.freeze({ standard: '标准', wide: '宽', fill: '铺满' });
const TIPS = Object.freeze({
  standard: '卡片标准宽度（默认）',
  wide: '卡片加宽，最多 1200px',
  fill: '卡片铺满整个卡片区',
});
const STANDARD_PX = 880;
const CLEAN_STANDARD_PX = 720; // 清爽视图的标准档阅读栏（styles/clean-paper.css 的 --cp-col）
const WIDE_PX = 1200;

function normalizeCardWidth(value) {
  return MODES.includes(value) ? value : 'standard';
}

// 某档在给定卡片区可用宽度下的实际卡片宽度（与 CSS 的 min(100%, 上限) 一致）。
function cardColumnWidth(mode, available) {
  const room = Math.max(0, Math.floor(Number(available) || 0));
  const m = normalizeCardWidth(mode);
  if (m === 'fill') return room;
  return Math.min(room, m === 'wide' ? WIDE_PX : STANDARD_PX);
}

function loadCardWidth(storage) {
  try { return normalizeCardWidth(storage?.getItem(STORAGE_KEY)); } catch (_) { return 'standard'; }
}

function saveCardWidth(storage, mode) {
  const m = normalizeCardWidth(mode);
  try {
    if (m === 'standard') storage?.removeItem(STORAGE_KEY); else storage?.setItem(STORAGE_KEY, m);
  } catch (_) {}
  return m;
}

function applyCardWidth(root, mode) {
  const m = normalizeCardWidth(mode);
  if (m === 'standard') delete root.dataset.cardWidth; else root.dataset.cardWidth = m;
  return m;
}

// 工具栏快捷按钮（Issue #142：同事在 203 版仍找不到「⋯」里的开关）：只在会话卡片视图、且卡片两侧确实有空位
// （或已经调宽过、要能调回来）时出现；点一下按 标准 → 宽 → 铺满 → 标准 轮换，悬停提示写当前档和下一档。
// 小屏、后台分屏、非会话页都不出现，不给界面加噪音。
const ROOM_SLACK_PX = 160;
const NEXT = Object.freeze({ standard: 'wide', wide: 'fill', fill: 'standard' });
function quickButtonVisible({ sessionView, split, mode, available, clean = false }) {
  if (!sessionView || split) return false;
  const base = clean ? CLEAN_STANDARD_PX : STANDARD_PX;
  return normalizeCardWidth(mode) !== 'standard' || (Number(available) || 0) >= base + ROOM_SLACK_PX;
}
function quickButtonTitle(mode) {
  const m = normalizeCardWidth(mode);
  return `卡片宽度：${LABELS[m]}（点一下切到「${LABELS[NEXT[m]]}」；左下「主题」里也能选）`;
}
const QUICK_ICON = '<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4v12M17 4v12"/><path d="M6.5 10h7M8.5 7.5 6 10l2.5 2.5M11.5 7.5 14 10l-2.5 2.5"/></svg>';

function createQuickButton(doc, { get, set }) {
  const anchor = doc.getElementById('backstage-control');
  if (!anchor || !anchor.parentNode || typeof doc.createElement !== 'function') return null;
  const btn = doc.createElement('button');
  btn.type = 'button';
  btn.id = 'btn-card-width';
  btn.className = 'card-width-quick';
  btn.hidden = true;
  btn.innerHTML = QUICK_ICON;
  btn.addEventListener('click', () => set(NEXT[get()]));
  anchor.before(btn);
  const overlay = () => doc.getElementById('msg-overlay');
  const sync = () => {
    const mode = get();
    const o = overlay();
    const visible = quickButtonVisible({
      sessionView: !anchor.hidden && !!o && o.offsetParent !== null,
      split: anchor.dataset.layout === 'split',
      mode,
      available: o ? o.clientWidth : 0,
      clean: doc.documentElement.dataset.cardStyle === 'clean',
    });
    if (btn.hidden === visible) btn.hidden = !visible;
    const title = quickButtonTitle(mode);
    if (btn.title !== title) { btn.title = title; btn.setAttribute('aria-label', title); }
    btn.dataset.mode = mode;
    btn.setAttribute('aria-pressed', String(mode !== 'standard'));
  };
  const win = doc.defaultView;
  win?.addEventListener?.('resize', sync);
  if (win?.MutationObserver) {
    new win.MutationObserver(sync).observe(anchor, { attributes: true, attributeFilter: ['hidden', 'data-layout'] });
    // 经典 ↔ 清爽切换时标准档宽度不同（880 / 720），按钮该不该出现要重算。
    new win.MutationObserver(sync).observe(doc.documentElement, { attributes: true, attributeFilter: ['data-card-style'] });
  }
  if (win?.ResizeObserver) {
    let watched = null;
    const ro = new win.ResizeObserver(sync);
    const watch = () => { const o = overlay(); if (o && o !== watched) { if (watched) ro.unobserve(watched); ro.observe(o); watched = o; } };
    watch();
    if (win.MutationObserver) new win.MutationObserver(watch).observe(doc.body, { childList: true, subtree: false });
  }
  sync();
  return { element: btn, sync };
}

// 在左下「主题」弹层里、显示预设那一行下面插一行分段按钮（2026-12-06 前在「⋯ 更多操作」里）；工具栏再放一个就近的快捷按钮（见上）。
function createCardWidthControl({ document: doc, storage, onChange = () => {} }) {
  const root = doc.documentElement;
  let mode = applyCardWidth(root, loadCardWidth(storage));
  const anchor = doc.getElementById('display-preset-switch');
  if (!anchor || !anchor.parentNode) return { get mode() { return mode; }, set() {} };
  const group = doc.createElement('div');
  group.id = 'card-width-switch';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', '卡片宽度');
  const label = doc.createElement('span');
  label.className = 'card-width-label';
  label.textContent = '卡片宽度';
  group.append(label);
  const buttons = MODES.map(m => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.dataset.cardWidth = m;
    b.textContent = LABELS[m];
    b.title = TIPS[m];
    group.append(b);
    return b;
  });
  const paint = () => { for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.cardWidth === mode)); };
  const set = next => {
    const m = normalizeCardWidth(next);
    if (m === mode) { paint(); return mode; }
    mode = applyCardWidth(root, saveCardWidth(storage, m));
    paint();
    onChange(mode);
    return mode;
  };
  for (const b of buttons) b.addEventListener('click', () => set(b.dataset.cardWidth));
  group.addEventListener('click', event => event.stopPropagation()); // 在左栏「主题」浮层里：不冒泡，免得二级页面当成换页退出（#2987）
  anchor.after(group);
  paint();
  const quick = createQuickButton(doc, { get: () => mode, set: next => { const m = set(next); quick?.sync(); return m; } });
  const setBoth = next => { const m = set(next); quick?.sync(); return m; };
  for (const b of buttons) b.addEventListener('click', () => quick?.sync());
  return { get mode() { return mode; }, set: setBoth, element: group, quick: quick?.element || null };
}

module.exports = {
  STORAGE_KEY, MODES, LABELS, STANDARD_PX, CLEAN_STANDARD_PX, WIDE_PX,
  normalizeCardWidth, cardColumnWidth, loadCardWidth, saveCardWidth, applyCardWidth, createCardWidthControl,
  quickButtonVisible, quickButtonTitle, ROOM_SLACK_PX,
};
