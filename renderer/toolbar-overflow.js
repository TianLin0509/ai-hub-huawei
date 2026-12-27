'use strict';

// 会话顶栏窄窗收纳（#2647）：放不下时按优先级（先收的在前）把次要控件收进「⋯ 更多操作」，菜单里同图标同文字、点了效果一致。
// 宽度够时什么都不收、「⋯」照旧不显示；只靠 ResizeObserver / MutationObserver 触发，不轮询。
// 2026-12-22 起视图开关、宽度、布局、全屏都在「样式」面板里（renderer/toolbar-style-panel.js），顶栏只剩回答速度可收。
const PRIORITY = ['.session-turn-speed'];

// 路径放不下时省中段：保留盘符和最后一级，中间能留几级留几级；从最完整的开始依次给出。
function pathCandidates(full) {
  const text = String(full || ''), sep = text.includes('\\') ? '\\' : '/';
  const parts = text.split(/[\\/]/);
  if (parts.length < 4) return [text, ...(parts.length > 1 && parts[parts.length - 1] ? ['…' + sep + parts[parts.length - 1]] : [])];
  const out = [text], mid = parts.length - 2; // 去掉头尾后的级数
  for (let keep = mid - 1; keep >= 0; keep -= 1) {
    const tail = Math.ceil(keep / 2), head = keep - tail;
    out.push([...parts.slice(0, 1 + head), '…', ...parts.slice(parts.length - 1 - tail)].join(sep));
  }
  out.push('…' + sep + parts[parts.length - 1]);
  return out;
}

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
  const crumb = document.getElementById('toolbar-crumb');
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
  // 就地改文字，不换文字节点：换节点会让全页的 :has() 样式重算，一次约 14 毫秒，省几级路径就要几次（2026-12-23 实测）。
  function setText(el, text) {
    if (el.textContent === text) return;
    const node = el.firstChild;
    if (node && node.nodeType === 3 && !node.nextSibling) node.data = text; else el.textContent = text;
  }
  let fitted = null; // 上次量出来的路径写法
  // 会话视图让位顺序：产品名后的空白、搜索框收短由样式先让（flex-shrink）；还放不下，搜索框变图标 → 收起版本号（定稿图窄窗只有产品名）→ 路径省中段 → w3 失效只留「重新登录」 → 标题省略。
  function fitCrumb() {
    const path = crumb.querySelector('.crumb-workspace'), title = crumb.querySelector('.terminal-title');
    bar.classList.remove('tb-search-icon', 'tb-no-version', 'tb-w3-short', 'tb-title-cut');
    if (!path || !title) return;
    const list = pathCandidates(path.dataset.fullPath || path.textContent), setPath = text => { setText(path, text); fitted = { full: list[0], text }; };
    setPath(list[0]);
    const cramped = () => bar.scrollWidth > bar.clientWidth + 1 || title.scrollWidth > title.clientWidth + 1 || crumb.scrollWidth > crumb.clientWidth + 1;
    if (!cramped()) return;
    bar.classList.add('tb-search-icon');
    if (cramped()) bar.classList.add('tb-no-version');
    for (let i = 1; cramped() && i < list.length; i += 1) setPath(list[i]);
    if (cramped()) bar.classList.add('tb-w3-short'); // w3 失效时只留「重新登录」
    if (cramped()) bar.classList.add('tb-title-cut');
    const tip = title.textContent;
    if (title.title !== tip) title.title = tip;
  }
  function run() {
    const sessionView = !!crumb && crumb.dataset.mode !== 'view' && document.documentElement.dataset.catTabs === undefined;   // 功能页签占着这一段时，会话名和路径不参与排版
    const clean = document.documentElement.dataset.cardStyle === 'clean';
    if (sessionView) fitCrumb(); else bar.classList.remove('tb-search-icon', 'tb-no-version', 'tb-w3-short', 'tb-title-cut');
    collapsed = fit(bar, PRIORITY.map(s => bar.querySelector(s)).filter(Boolean), sessionView ? tight : () => false, squeezedWidth,
      el => clean && el.id === 'btn-card-width');
    paint();
  }
  const schedule = () => { if (!queued) { queued = true; window.requestAnimationFrame(() => { queued = false; measureNow(); }); } };
  // 内容变了当场量（画面更新之前）；量一次要重排几回，所以同一帧里后来的并成一次、到下一帧再量。
  // 窗口没显示时没有下一帧，改由定时器补上最后一次，否则重画写回的完整路径会把窗口按钮挤出窗外。
  let measured = false, again = false;
  const measureNow = () => {
    if (measured) {
      again = true;
      // 重画写回的是完整路径：先填上次量好的写法（不重排），免得等到下一次量之前溢出一下
      const path = crumb?.querySelector('.crumb-workspace');
      if (path && fitted && path.dataset.fullPath === fitted.full) setText(path, fitted.text);
      return;
    }
    measured = true;
    // 量宽抛错也要放行下一次，否则顶栏从此不再重排
    try { run(); } finally {
      let done = false;
      const next = () => {
        if (done) return;
        done = true; window.clearTimeout(timer); measured = false;
        if (again) { again = false; measureNow(); }
      };
      const timer = window.setTimeout(next, 50);
      window.requestAnimationFrame(next);
    }
  };
  const ro = new window.ResizeObserver(schedule);
  const mo = new window.MutationObserver(measureNow);
  const watch = () => {
    ro.observe(bar);
    for (const el of bar.children) ro.observe(el);
    for (const s of PRIORITY) {
      const el = bar.querySelector(s);
      if (el) mo.observe(el, { attributes: true, attributeFilter: ['hidden'] });
    }
    // 清爽视图的告警和上下文是动态插入的。它们出现或文字变长时先给窗口按钮留位，
    // 沿用标题的同帧合并，避免隐藏窗口等不到 ResizeObserver 后的下一帧。
    for (const id of ['cp-alert', 'cp-ctx']) {
      const el = document.getElementById(id);
      if (el) mo.observe(el, { attributes: true, attributeFilter: ['hidden'], childList: true, characterData: true, subtree: true });
    }
  };
  new window.MutationObserver(() => { watch(); measureNow(); }).observe(bar, { childList: true });
  // 标题、完整路径是后填或后改的，也要重新量；上面 setPath 自己改路径文字引起的变化不算，否则会没完没了。
  const onCrumbText = records => { if (records.some(r => r.type === 'attributes' || !(r.target.closest ? r.target : r.target.parentElement)?.closest('.crumb-workspace'))) measureNow(); };
  if (crumb) new window.MutationObserver(onCrumbText).observe(crumb, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['data-full-path', 'data-mode'] });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-card-style'] }); // 经典/清爽切换：清爽下宽度按钮放不下就藏、不进「⋯」
  more.addEventListener('click', paint);
  watch(); schedule();
  return { run, collapsed: () => collapsed.slice() };
}

module.exports = { PRIORITY, pathCandidates, labelOf, fit, initToolbarOverflow };
