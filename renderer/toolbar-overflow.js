'use strict';

// 会话顶栏窄窗收纳（#2647）：放不下时按优先级（先收的在前）把次要控件收进「⋯ 更多操作」，菜单里同图标同文字、点了效果一致。
// 宽度够时什么都不收、「⋯」照旧不显示；只靠 ResizeObserver / MutationObserver 触发，不轮询。
const PRIORITY = ['.session-turn-speed', '#btn-card-width', '#cp-view-toggle', '#session-layout-buttons', '#btn-session-immersive'];

function labelOf(el) {
  const text = (el.getAttribute('aria-label') || el.textContent || el.title || '').replace(/\s+/g, ' ').trim();
  return text.split('（')[0];
}

// 先全放开，再按优先级逐个收，直到放得下；返回收起的元素。
// squeezedWidth()：顶栏没溢出、只是产品名被截断时返回其当前宽度（否则 null）。收完仍不比收之前宽，说明是左侧锁死的宽度
// （公司版 Ctrl+B 折叠、拖窄会话栏），全部还原。按收完整体比，不按单个比：第一个控件可能比「⋯」本身还窄。
// dropOnly(el)：放不下时直接藏起、不进「⋯」的控件（清爽视图的卡片宽度按钮：基线清爽下本就不显示，左下「主题」里能选；
// 收进「⋯」会让「⋯」自己冒出来占掉同样宽度，接着把视图开关也挤进去）。
function fit(bar, items, tight, squeezedWidth = () => null, dropOnly = () => false) {
  bar.classList.remove('tb-overflowing');
  for (const el of items) el.classList.remove('tb-collapsed');
  const collapsed = [], dropped = [];
  const before = squeezedWidth();
  for (const el of items) {
    if (!tight()) break;
    if (!el.getClientRects().length) continue;
    if (dropOnly(el)) { el.classList.add('tb-collapsed'); dropped.push(el); continue; }
    bar.classList.add('tb-overflowing');
    el.classList.add('tb-collapsed');
    collapsed.push(el);
  }
  const after = before === null || !(collapsed.length + dropped.length) ? null : squeezedWidth();
  if (after !== null && after <= before) {
    for (const el of [...collapsed, ...dropped]) el.classList.remove('tb-collapsed');
    bar.classList.remove('tb-overflowing');
    return [];
  }
  return collapsed;
}

function initToolbarOverflow({ document, window }) {
  const bar = document.getElementById('app-toolbar');
  const actions = document.getElementById('toolbar-more-actions');
  const more = document.getElementById('btn-toolbar-more');
  if (!bar || !actions || !more || !window.ResizeObserver) return null;
  const box = document.createElement('div');
  box.id = 'toolbar-more-overflow';
  actions.prepend(box);
  let collapsed = [], queued = false;
  const truncated = el => !!el && el.getClientRects().length > 0 && el.scrollWidth > el.clientWidth + 1;
  // 放不下 = 顶栏内容溢出（右侧按钮被挤到窗口按钮下面），或产品名被挤得截断。
  const overflow = () => bar.scrollWidth > bar.clientWidth + 1;
  const identity = () => document.getElementById('hub-identity');
  const tight = () => overflow() || truncated(identity());
  const squeezedWidth = () => (!overflow() && truncated(identity()) ? identity().clientWidth : null);
  function paint() {
    box.replaceChildren();
    for (const el of collapsed) {
      if (el.hidden) continue;
      const sources = el.matches('button') ? [el] : [...el.querySelectorAll('button')].filter(b => !b.hidden);
      for (const src of sources.length ? sources : [el]) {
        const row = document.createElement('button');
        row.type = 'button';
        const icon = src.querySelector('svg');
        if (icon) row.append(icon.cloneNode(true));
        const text = document.createElement('span'); text.textContent = labelOf(src);
        const on = src.getAttribute('aria-pressed') === 'true' || src.getAttribute('aria-selected') === 'true';
        const mark = document.createElement('span'); mark.className = 'ho-key'; mark.textContent = on ? '✓' : '';
        row.append(text, mark);
        if (src === el && !el.matches('button')) row.disabled = true; else row.addEventListener('click', () => src.click());
        row.disabled ||= !!src.disabled;
        box.append(row);
      }
    }
  }
  function run() {
    queued = false;
    const crumb = document.getElementById('toolbar-crumb');
    const sessionView = !!crumb && crumb.dataset.mode !== 'view';
    const clean = document.documentElement.dataset.cardStyle === 'clean';
    collapsed = fit(bar, PRIORITY.map(s => bar.querySelector(s)).filter(Boolean), sessionView ? tight : () => false, squeezedWidth,
      el => clean && el.id === 'btn-card-width');
    paint();
  }
  const schedule = () => { if (!queued) { queued = true; window.requestAnimationFrame(run); } };
  const ro = new window.ResizeObserver(schedule);
  const mo = new window.MutationObserver(schedule);
  const watch = () => { ro.observe(bar); for (const el of bar.children) ro.observe(el); for (const s of PRIORITY) { const el = bar.querySelector(s); if (el) mo.observe(el, { attributes: true, attributeFilter: ['hidden'] }); } };
  new window.MutationObserver(() => { watch(); schedule(); }).observe(bar, { childList: true });
  const crumb = document.getElementById('toolbar-crumb');
  if (crumb) mo.observe(crumb, { attributes: true, attributeFilter: ['data-mode'] });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-card-style'] }); // 经典/清爽切换：清爽下宽度按钮放不下就藏、不进「⋯」
  more.addEventListener('click', paint);
  watch(); schedule();
  return { run, collapsed: () => collapsed.slice() };
}

module.exports = { PRIORITY, labelOf, fit, initToolbarOverflow };
