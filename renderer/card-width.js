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

// 在「⋯ 更多操作」里、显示预设那一行下面插一行分段按钮。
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
  anchor.after(group);
  paint();
  return { get mode() { return mode; }, set, element: group };
}

module.exports = {
  STORAGE_KEY, MODES, LABELS, STANDARD_PX, WIDE_PX,
  normalizeCardWidth, cardColumnWidth, loadCardWidth, saveCardWidth, applyCardWidth, createCardWidthControl,
};
