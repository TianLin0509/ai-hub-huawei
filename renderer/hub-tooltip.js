'use strict';

// 全局悬停卡（2026-11-01 用户选定 C：白卡片 + 指向箭头，替换系统黑底白字的原生 title 提示）。
// 接管方式：鼠标移到带 title 的元素上时，先把 title 挪到 data-hub-tip（压住系统提示），离开时还回去，
// 所以平时读 el.title 的代码不受影响。停留 350ms 出现；离开 220ms 后收起。
// 纯文字提示不接鼠标，点击落到它下面的按钮；卡片里带按钮、或内容超高要滚动的才接鼠标，移进去不消失（2026-12-23）。
// 多行文字自动排版：第一行做标题，「标签：内容」行排成两列，其余行原样。需要自定义内容的元素
// 用 registerRich(selector, el => Node|null) 提供卡片节点（比如账号卡片的「测到 Claude」按钮）。

const SHOW_DELAY = 350;
// 2026-12-06：收起宽限 150ms → 220ms（移向卡片途中不消失）；卡片已开着时移到相邻按钮，60ms 后直接换内容，
// 中间不先收起再等 350ms，避免一闪一闪。
const HIDE_DELAY = 220;
const WARM_DELAY = 60;
const KV = /^([^：:\n]{1,8})[：:]\s*(.+)$/;
// 2026-12-08：锚点在卡片显示期间被重绘或移除时收不到 mouseout，卡片会一直留着（权限确认条确认后整行消失最常见）。
// 卡片显示期间每 400ms 看一眼锚点，已脱离页面或不可见就立刻收起；收起即停表。
const ANCHOR_CHECK_MS = 400;
const TIP_MAX = 200;

// title 里不塞整段命令或 JSON：最多 8 行、约 200 字，多出的用「…」收尾（完整内容在卡片或详情里看）。
function clipTip(text, max = TIP_MAX) {
  let s = String(text == null ? '' : text).replace(/\r\n?/g, '\n').trim();
  const lines = s.split('\n');
  let cut = lines.length > 8;
  if (cut) s = lines.slice(0, 8).join('\n');
  if (s.length > max) { s = s.slice(0, max); cut = true; }
  return cut ? s.replace(/\s+$/, '') + '…' : s;
}

// 纯函数，单测直接测：把多行提示拆成 标题 / 两列 / 普通行。
function parseTip(text) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (lines.length <= 1) return { simple: lines[0] || '' };
  const [title, ...rest] = lines;
  const items = rest.map(line => {
    const m = line.match(KV);
    return m ? { k: m[1], v: m[2] } : { text: line };
  });
  return { title, items };
}

// 放在哪边：优先 下 → 上；贴近左右边缘的元素（侧栏、右侧看板）改成朝屏幕中间的一侧。
// prefer='top'（元素带 data-tip-side="top"，如启动中心字段标签旁的 ⓘ）：先放上方，免得盖住标签下面的下拉框；放不下再翻到下方。
// avoid：要接鼠标的卡片尽量不盖住的按钮区域；放得下的几边里选盖住最少的，一样多就按原来的顺序。
function placement(rect, card, view, prefer = '', avoid = []) {
  const gap = 10;
  const fits = {
    bottom: rect.bottom + gap + card.height <= view.height,
    top: rect.top - gap - card.height >= 0,
    right: rect.right + gap + card.width <= view.width,
    left: rect.left - gap - card.width >= 0,
  };
  // prefer='right'（设置菜单这类居中竖排列表）：放右边、放不下翻左边，不压住下面的项（2026-12-11 功能大全审查 P1-3）。
  const order = prefer === 'top' ? ['top', 'bottom', 'right', 'left']
    : prefer === 'right' ? ['right', 'left', 'bottom', 'top']
    // prefer='bottom'（会话栏一排快捷图标）：贴左边的默认朝右，会盖住旁边那个图标、把点击吃掉（2026-12-23 真机）。
    : prefer === 'bottom' ? ['bottom', 'top', 'right', 'left']
    : rect.right > view.width * 0.72 ? ['left', 'bottom', 'top', 'right']
    : rect.left < view.width * 0.22 && rect.width < view.width * 0.3 ? ['right', 'bottom', 'top', 'left']
      : ['bottom', 'top', 'right', 'left'];
  const at = side => {
    if (side === 'bottom' || side === 'top') return {
      // 小图标（prefer=top）：卡片从图标处向右展开、箭头靠左，不往左探进旁边的导航栏。
      x: prefer === 'top' ? rect.left + rect.width / 2 - 24 : rect.left + rect.width / 2 - card.width / 2,
      y: side === 'bottom' ? rect.bottom + gap : rect.top - gap - card.height };
    return { x: side === 'right' ? rect.right + gap : rect.left - gap - card.width, y: rect.top + Math.min(rect.height, 40) / 2 - 18 };
  };
  const clamp = p => ({ x: Math.max(8, Math.min(p.x, view.width - card.width - 8)), y: Math.max(8, Math.min(p.y, view.height - card.height - 8)) });
  const covers = side => { const p = clamp(at(side)); return avoid.filter(r => r.left < p.x + card.width && r.right > p.x && r.top < p.y + card.height && r.bottom > p.y).length; };
  const open = order.filter(s => fits[s]);
  const side = (avoid.length ? open.map(s => [s, covers(s)]).sort((a, b) => a[1] - b[1])[0]?.[0] : open[0]) || order[0];
  let { x, y } = at(side);
  // 四边都放不下（超高卡片）：留在锚点上下空间较大的那一侧，并把卡片高度限到那一侧的空间里滚动，
  // 不再夹到屏幕最顶端、离锚点老远（右上角「残影」的样子）。
  if (!Object.values(fits).some(Boolean)) {
    const below = view.height - rect.bottom - gap - 8;
    const above = rect.top - gap - 8;
    const down = below >= above;
    const maxHeight = Math.max(40, Math.floor(down ? below : above));
    const h = Math.min(card.height, maxHeight);
    x = Math.max(8, Math.min(rect.left + rect.width / 2 - card.width / 2, view.width - card.width - 8));
    y = Math.max(8, down ? rect.bottom + gap : rect.top - gap - h);
    const caret = Math.max(14, Math.min(rect.left + rect.width / 2 - x, card.width - 14));
    return { side: down ? 'bottom' : 'top', x: Math.round(x), y: Math.round(y), caret: Math.round(caret), maxHeight };
  }
  ({ x, y } = clamp({ x, y }));
  // 箭头指向元素中心，夹在卡片边内。
  const caret = side === 'bottom' || side === 'top'
    ? Math.max(14, Math.min(rect.left + rect.width / 2 - x, card.width - 14))
    : Math.max(12, Math.min(rect.top + Math.min(rect.height, 40) / 2 - y, card.height - 12));
  return { side, x: Math.round(x), y: Math.round(y), caret: Math.round(caret) };
}

function installHubTooltip(doc = globalThis.document, { win = globalThis.window, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
  if (!doc?.body || doc.__hubTooltip) return doc?.__hubTooltip || null;
  const card = doc.createElement('div');
  card.className = 'hub-tip';
  card.setAttribute('role', 'tooltip');
  card.hidden = true;
  doc.body.appendChild(card);
  const rich = [];
  let anchor = null, showTimer = null, hideTimer = null, watchTimer = null;
  const stopWatch = () => { if (watchTimer) { clearIntervalFn(watchTimer); watchTimer = null; } };
  // 锚点还在页面上且看得见（display:none 或所在子树被收起时 getClientRects 为空）。
  const anchorAlive = el => !!el && el.isConnected && (typeof el.getClientRects !== 'function' || el.getClientRects().length > 0);
  const startWatch = () => {
    if (watchTimer) return;
    watchTimer = setIntervalFn(() => {
      if (card.hidden || !anchor) { stopWatch(); return; }
      if (!anchorAlive(anchor)) hideNow();
    }, ANCHOR_CHECK_MS);
  };

  const restore = el => {
    if (el && el.hasAttribute('data-hub-tip') && !el.hasAttribute('title')) el.setAttribute('title', el.getAttribute('data-hub-tip'));
    if (el) el.removeAttribute('data-hub-tip');
  };
  function hideNow() {
    clearTimeoutFn(showTimer); clearTimeoutFn(hideTimer); stopWatch();
    if (anchor) { anchor.removeAttribute('aria-describedby'); restore(anchor); }
    anchor = null;
    card.hidden = true;
    card.classList.remove('is-on');
  }
  const scheduleHide = () => { clearTimeoutFn(showTimer); clearTimeoutFn(hideTimer); hideTimer = setTimeoutFn(hideNow, HIDE_DELAY); };

  function fill(el) {
    card.textContent = '';
    for (const { selector, build } of rich) {
      if (el.matches(selector)) {
        let node = null;
        try { node = build(el); } catch {}
        if (node) { card.classList.add('is-rich'); card.appendChild(node); return true; }
      }
    }
    const tip = parseTip(el.getAttribute('data-hub-tip'));
    card.classList.toggle('is-rich', !tip.simple && tip.simple !== '');
    if (tip.simple !== undefined) {
      if (!tip.simple) return false;
      card.textContent = tip.simple;
      return true;
    }
    const head = doc.createElement('div'); head.className = 'hub-tip-title'; head.textContent = tip.title; card.appendChild(head);
    let grid = null;
    for (const item of tip.items) {
      if (item.k) {
        if (!grid) { grid = doc.createElement('div'); grid.className = 'hub-tip-kv'; card.appendChild(grid); }
        const k = doc.createElement('span'); k.textContent = item.k;
        const v = doc.createElement('div'); v.textContent = item.v;
        grid.append(k, v);
      } else {
        grid = null;
        const p = doc.createElement('div'); p.className = 'hub-tip-line'; p.textContent = item.text; card.appendChild(p);
      }
    }
    return true;
  }

  const INTERACTIVE = 'button, a[href], input, select, textarea, [role="button"]';
  // 真正看得见的按钮（被弹窗、整页盖住的不算；锚点自己和它的里外层不算）。
  function buttonsNear(el) {
    if (typeof doc.querySelectorAll !== 'function') return [];
    return [...doc.querySelectorAll(INTERACTIVE)].filter(b => !card.contains(b) && !el.contains(b) && !b.contains(el))
      .filter(b => {
        const r = b.getBoundingClientRect(), hit = r.width > 0 && r.height > 0 && doc.elementFromPoint?.(r.left + r.width / 2, r.top + r.height / 2);
        return !!hit && b.contains(hit);
      }).map(b => b.getBoundingClientRect());
  }
  function show(el) {
    if (!el.isConnected) return false;
    if (!fill(el)) return false;
    // 模态窗口在浏览器顶层，页面上的提示即使提高 z-index 也会被遮住。
    // 复用同一张提示卡，跟随当前按钮进入窗口或回到普通页面。
    const host = el.closest?.('dialog:modal') || doc.body;
    if (card.parentNode !== host) host.appendChild(card);
    card.hidden = false;
    card.classList.remove('is-on');
    card.classList.toggle('is-hint', !!el.dataset?.hubTipFocus && el.dataset.hubTipFocus !== 'keyboard');
    const view = { width: doc.documentElement.clientWidth, height: doc.documentElement.clientHeight };
    // 先回到左上角再量尺寸：上一次贴着右边缘时，残留的 left 会把卡片挤窄、量出来的宽度偏小，文字被迫多折行。
    card.style.left = '0px';
    card.style.top = '0px';
    card.style.maxHeight = '';
    card.classList.remove('takes-mouse');
    delete card.dataset.side; // 上次的箭头会把可滚动高度撑大几像素，短提示会被误判成超高
    const withButton = !!card.querySelector?.(INTERACTIVE), tall = () => card.scrollHeight > card.clientHeight + 1;
    const box = card.getBoundingClientRect();
    const pos = placement(el.getBoundingClientRect(), { width: box.width, height: box.height }, view, el.dataset?.tipSide || '', withButton || tall() ? buttonsNear(el) : []);
    if (pos.maxHeight) card.style.maxHeight = pos.maxHeight + 'px';
    card.classList.toggle('takes-mouse', withButton || tall());
    card.dataset.side = pos.side;
    card.style.left = pos.x + 'px';
    card.style.top = pos.y + 'px';
    card.style.setProperty('--hub-tip-caret', pos.caret + 'px');
    el.setAttribute('aria-describedby', 'hub-tip');
    card.id = 'hub-tip';
    win?.requestAnimationFrame ? win.requestAnimationFrame(() => card.classList.add('is-on')) : card.classList.add('is-on');
    startWatch();
    return true;
  }

  function target(node) {
    const el = node?.closest?.('[title],[data-hub-tip]');
    if (!el || el === doc.documentElement || el === doc.body) return null;
    if (el.closest('svg') && el.tagName.toLowerCase() !== 'svg') return null;
    // 已有自己浮层的元素不接管，避免出现两张卡：资源占用 Top 3、问题目录。终端里也不接管。
    if (el.closest('[data-no-hub-tip], .xterm, [data-resource-kind], .card-question-nav-item')) return null;
    return el;
  }

  doc.addEventListener('mouseover', event => {
    if (card.contains(event.target)) { clearTimeoutFn(hideTimer); return; }
    const el = target(event.target);
    if (el === anchor) { clearTimeoutFn(hideTimer); return; }
    if (!el) { if (anchor) scheduleHide(); return; }
    const warm = !card.hidden && !!anchor;
    if (warm) {
      // 卡片保持显示，只把上一个锚点还原，等新内容填进来。
      clearTimeoutFn(showTimer); clearTimeoutFn(hideTimer);
      anchor.removeAttribute('aria-describedby'); restore(anchor); anchor = null;
    } else hideNow();
    if (el.hasAttribute('title')) {
      const text = el.getAttribute('title');
      if (!text) { if (warm) hideNow(); return; }
      el.setAttribute('data-hub-tip', text);
      el.removeAttribute('title');
    }
    anchor = el;
    showTimer = setTimeoutFn(() => { if (anchor === el && !show(el) && warm) { card.hidden = true; card.classList.remove('is-on'); } }, warm ? WARM_DELAY : SHOW_DELAY);
  }, true);
  doc.addEventListener('mouseout', event => {
    if (!anchor) return;
    const to = event.relatedTarget;
    if (to && (anchor.contains(to) || card.contains(to))) return;
    if (card.contains(event.target) || anchor.contains(event.target)) scheduleHide();
  }, true);
  // 点击、滚动、按键、窗口失焦时立即收起，不挡后续操作。
  doc.addEventListener('mousedown', event => { if (!card.contains(event.target)) hideNow(); }, true);
  doc.addEventListener('keydown', () => hideNow(), true);
  doc.addEventListener('scroll', event => { if (!card.contains(event.target)) hideNow(); }, true);
  win?.addEventListener?.('blur', hideNow);
  // 窗口缩放后锚点（如会话栏拖拽边）会挪走却收不到 mouseout，提示会一直留在原位压住标题栏：缩放即收起并清掉挂起的计时。
  win?.addEventListener?.('resize', hideNow);
  // 键盘可达（data-hub-tip-focus，如启动中心的 ⓘ 说明图标）：Tab 聚焦即显示，失焦收起。
  doc.addEventListener('focusin', event => {
    const el = event.target?.closest?.('[data-hub-tip-focus]');
    if (!el || el === anchor || !target(el)) return;
    // 'keyboard'：能点的按钮只在键盘移过来时显示，鼠标点一下不冒出来挡着。
    if (el.dataset.hubTipFocus === 'keyboard' && !el.matches(':focus-visible')) return;
    hideNow();
    if (el.hasAttribute('title')) {
      const text = el.getAttribute('title');
      if (!text) return;
      el.setAttribute('data-hub-tip', text);
      el.removeAttribute('title');
    }
    anchor = el;
    show(el);
  }, true);
  doc.addEventListener('focusout', event => { if (anchor && event.target === anchor) scheduleHide(); }, true);

  const api = {
    registerRich(selector, build) { rich.push({ selector, build }); },
    hide: hideNow,
    get anchor() { return anchor; },
    element: card,
  };
  doc.__hubTooltip = api;
  return api;
}

module.exports = { installHubTooltip, parseTip, placement, clipTip, SHOW_DELAY, HIDE_DELAY, ANCHOR_CHECK_MS };
