'use strict';
const STORAGE_KEY = 'hub.navigationOrder.v1';
const HW_STORAGE_KEY = 'hub.navigationOrder.hw.v1';

// 用户保存过的顺序优先；后来新增的按钮（如 2026-10-12 的「规则」）插到它在默认顺序里
// 的后一个按钮前面，默认排在最后的新按钮仍然接在末尾。
// 改过名的入口：旧顺序里的旧 id 换成新 id，留在原位置（2026-10-27「开发」换成「进展」）。
const RENAMED = { 'btn-ran': 'btn-progress' };
// 2026-12-25：原 Beta 入口取消特殊分组后变为普通入口，支持长按拖动与键盘排序；
// 老用户已保存过顺序且不含这些入口时，首次仍排在末尾原位置，不打乱已有排序。
const TAIL_DEFAULT_ORDER = Object.freeze([
  'btn-avatar',
  'btn-teammates',
  'btn-weclaw',
  'btn-community',
  'btn-welink-blackboard',
  'btn-qingzhou',
]);
function defaultAvailableOrder(ids) {
  const rank = id => TAIL_DEFAULT_ORDER.indexOf(id);
  return ids
    .map((id, i) => ({ id, i, tail: rank(id) }))
    .sort((a, b) => (a.tail >= 0) - (b.tail >= 0) || a.tail - b.tail || a.i - b.i)
    .map(x => x.id);
}
function normalizeNavigationOrder(saved, available) {
  const orderedAvailable = defaultAvailableOrder(available);
  const allowed = new Set(orderedAvailable), seen = new Set();
  const order = (Array.isArray(saved) ? saved : []).map(id => RENAMED[id] || id).filter(id => {
    if (!allowed.has(id) || seen.has(id)) return false;
    seen.add(id); return true;
  });
  const missing = orderedAvailable.filter(id => !seen.has(id));
  for (const id of missing.reverse()) {
    const next = orderedAvailable.slice(orderedAvailable.indexOf(id) + 1).find(other => order.includes(other));
    order.splice(next ? order.indexOf(next) : order.length, 0, id);
  }
  return order;
}

function installNavigationOrder(doc = globalThis.document) {
  const list = doc?.querySelector('#scene-rail .rail-navigation');
  if (!list || list.dataset.orderInstalled) return;
  list.dataset.orderInstalled = 'true';
  const win = doc.defaultView, rail = doc.getElementById('scene-rail');
  // 2026-10-24：只排 rail 的一级入口（普通按钮或 .rail-group 分组容器）。分组里的成员
  // 是展开条的一部分，不能参与拖动 —— 否则 list.append 会把它们从 dock 里拽出来。
  const entryOf = el => (el && (el.classList.contains('btn-shell-nav') || el.classList.contains('rail-group')) ? el : null);
  const titleNode = el => (el && el.classList.contains('rail-group') ? el.querySelector('.rail-group-trigger') : el);
  const entryId = el => (el && el.classList.contains('rail-group') ? titleNode(el)?.id : el?.id) || '';
  // 2026-12-08 #71：HUB-H 的大部分入口（助理、会议、论坛、考勤、PPT、会议室……）是各页面模块在这之后
  // 才插进导航的。原来只登记安装那一刻已有的入口，后插的既拖不动、也不能当落点，看起来就是「有框线拖不动」，
  // 顺序也存不下。现在入口一律按导航里的实时内容判断，后插的入口按已保存的顺序归位。
  // 精简侧栏的「更多」始终在最后，位置交给样式表。退出后继续用原先的自定义顺序。
  const isCompactMore = el => el.id === 'btn-hub-more' && doc.documentElement?.dataset?.hubCompact !== undefined;
  const isEntry = el => !!(entryOf(el) && entryId(el) && !isCompactMore(el));
  const entries = () => [...list.children].filter(isEntry);
  // 公司版外壳（hw-shell）用 CSS order 把每个入口钉在固定位置，挪 DOM 看不出变化——这是 #71「拖不动」的主因。
  // 用户排过序后，给每个子节点写上和 DOM 位置一致的内联 order，屏幕顺序才跟着变；分组小标题此时不再有意义，隐藏。
  // 公司版用单独的键：旧版里长按过的人存下过一份当时看不见的顺序，不能升级后突然把导航打乱。
  let editing = false, pending = null, dragging = null, timer = null, suppressUntil = 0;
  // 公司版判断不能只看 data-hw-shell：导航排序比外壳先安装，首帧还没打上这个标记。
  let companyTarget = false;
  try { companyTarget = require('../core/distribution').target === 'company'; } catch {}
  const hwShell = () => companyTarget || !!doc.documentElement?.dataset?.hwShell;
  const key = () => (hwShell() ? HW_STORAGE_KEY : STORAGE_KEY);
  let storage;
  try { storage = win.localStorage; } catch {}
  const readSaved = () => { try { const v = JSON.parse(storage.getItem(key())); return Array.isArray(v) ? v : null; } catch { return null; } };
  const paint = () => {
    const custom = !!readSaved() || editing;
    list.classList.toggle('nav-custom-order', custom);
    // 只动自己写过的 order（dataset.navOrder 记号），值没变就不写，免得触发别人的样式观察器。
    [...list.children].forEach((el, i) => {
      if (!el.style) return;
      if (custom && !isCompactMore(el)) {
        if (el.style.getPropertyValue?.('order') !== String(i) || !el.dataset.navOrder) { el.style.setProperty('order', String(i), 'important'); el.dataset.navOrder = '1'; }
      } else if (el.dataset.navOrder) { el.style.removeProperty('order'); delete el.dataset.navOrder; }
    });
  };
  // 进入编辑前先把 DOM 顺序对齐到屏幕上看到的顺序，拖动从眼前的样子开始。
  const adoptVisualOrder = () => {
    const kids = [...list.children];
    const rank = el => { const v = Number(win.getComputedStyle?.(el)?.order); return Number.isFinite(v) ? v : 0; };
    const sorted = kids.map((el, i) => ({ el, i, r: rank(el) })).sort((a, b) => a.r - b.r || a.i - b.i).map(x => x.el);
    if (sorted.some((el, i) => el !== kids[i])) list.append(...sorted);
  };
  const decorate = button => {
    // 分组的标题由 rail-groups.js 动态生成（会带上「当前：xxx」），这里只登记后缀，
    // 由它拼进 title；普通入口照旧直接追加。
    const node = titleNode(button);
    if (isCompactMore(button)) {
      node.removeAttribute('aria-keyshortcuts');
      delete node.dataset.titleSuffix;
      return;
    }
    if (!node || node.dataset.titleSuffix) return;
    node.dataset.orderHint = node.title;
    node.dataset.titleSuffix = ' · 长按调整顺序';
    if (!node.classList.contains('rail-group-trigger')) node.title += ' · 长按调整顺序';
    node.setAttribute('aria-keyshortcuts', 'F2');
    node.querySelectorAll('img').forEach(e => e.draggable = false);
  };
  const applySaved = () => {
    const current = entries();
    [...list.children].filter(el => entryOf(el) && entryId(el)).forEach(decorate);
    const saved = readSaved();
    if (!saved) return paint();
    const byId = new Map(current.map(e => [entryId(e), e]));
    if (byId.size !== current.length) return; // 有重复 id 时不排，免得每次都对不上、反复挪动
    const wanted = normalizeNavigationOrder(saved, current.map(entryId));
    if (!wanted.every((id, i) => entryId(current[i]) === id)) list.append(...wanted.map(id => byId.get(id)));
    paint(); // 已就位时不动 DOM，观察器也就不会再触发
  };
  const done = doc.createElement('button');
  done.type = 'button'; done.id = 'nav-edit-done'; done.textContent = '完成'; done.hidden = true;
  done.title = '保存顺序并结束编辑 (Escape)';
  rail.querySelector('.rail-drawer-head').append(done);
  let snapshot = '';
  const orderNow = () => JSON.stringify(entries().map(entryId));
  // 只在顺序真的变了（或之前就排过）时保存；长按了又没挪，不留下自定义顺序。
  const persist = () => {
    const now = orderNow();
    if (!readSaved() && now === snapshot) return;
    try { storage?.setItem(key(), now); } catch {}
  };
  const cancelTimer = () => { if (timer !== null) win.clearTimeout(timer); timer = null; };
  const setEditing = value => {
    if (value && !editing) { if (!readSaved()) adoptVisualOrder(); snapshot = orderNow(); }
    editing = value; rail.classList.toggle('rail-editing', value); done.hidden = !value;
    if (!value) { cancelTimer(); dragging?.classList.remove('nav-dragging'); dragging = null; pending = null; persist(); suppressUntil = Date.now() + 350; }
    paint();
  };
  const beginDrag = button => { dragging = button; button.classList.add('nav-dragging'); };
  const buttonAt = target => {
    const hit = target?.closest?.('.rail-group-trigger, .btn-shell-nav');
    if (!hit) return null;
    const entry = entryOf(hit.classList.contains('rail-group-trigger') ? hit.closest('.rail-group') : hit);
    return entry && entry.parentNode === list && isEntry(entry) ? entry : null;
  };
  list.addEventListener('pointerdown', e => {
    const button = buttonAt(e.target);
    if (!button || e.button !== 0) return;
    pending = { button, x:e.clientX, y:e.clientY, pointerId:e.pointerId };
    if (editing) { e.preventDefault(); button.setPointerCapture(e.pointerId); beginDrag(button); return; }
    cancelTimer();
    timer = win.setTimeout(() => {
      timer = null;
      if (!pending) return;
      setEditing(true); suppressUntil = Date.now() + 350;
      button.setPointerCapture(pending.pointerId); beginDrag(button);
    }, 550);
  });
  doc.addEventListener('pointermove', e => {
    if (!pending) return;
    if (!editing) {
      if (Math.hypot(e.clientX-pending.x,e.clientY-pending.y)>7) { cancelTimer(); pending=null; }
      return;
    }
    if (!dragging) return;
    e.preventDefault();
    const bounds=list.getBoundingClientRect();
    if(e.clientY<bounds.top+22) list.scrollTop-=12;
    if(e.clientY>bounds.bottom-22) list.scrollTop+=12;
    const target=buttonAt(doc.elementFromPoint(e.clientX,e.clientY));
    if (!target || target===dragging) return;
    const box=target.getBoundingClientRect();
    list.insertBefore(dragging, e.clientY < box.top+box.height/2 ? target : target.nextSibling);
    paint();
  }, {passive:false});
  const endDrag = () => { cancelTimer(); pending=null; dragging?.classList.remove('nav-dragging'); if(dragging) persist(); dragging=null; };
  doc.addEventListener('pointerup',endDrag);
  doc.addEventListener('pointercancel',endDrag);
  win.addEventListener('blur',endDrag);
  doc.addEventListener('click', e => {
    if (buttonAt(e.target) && (editing || Date.now()<suppressUntil)) { e.preventDefault(); e.stopImmediatePropagation(); }
  },true);
  doc.addEventListener('pointerdown', e => { if(editing&&!rail.contains(e.target))setEditing(false); },true);
  list.addEventListener('contextmenu',e=>{ if(editing) e.preventDefault(); });
  doc.addEventListener('keydown', e => {
    const button=buttonAt(e.target);
    if(button&&e.key==='F2'){e.preventDefault();setEditing(true);return;}
    if(!editing)return;
    if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();setEditing(false);return;}
    if(!button||!e.altKey||!['ArrowUp','ArrowDown'].includes(e.key))return;
    e.preventDefault();
    const visible = entries().filter(n => !win.getComputedStyle || win.getComputedStyle(n).display !== 'none');
    const order = visible.length ? visible : entries(), i = order.indexOf(button);
    if(e.key==='ArrowUp'&&i>0)list.insertBefore(button,order[i-1]);
    if(e.key==='ArrowDown'&&i>=0&&i<order.length-1)list.insertBefore(button,order[i+1].nextSibling);
    paint();titleNode(button)?.focus();persist();
  },true);
  done.addEventListener('click',()=>setEditing(false));
  doc.addEventListener('hub:navigation-layout',()=>{if(editing)setEditing(false);});
  // 后插进导航的入口：补上提示并按保存的顺序归位（拖动中不动，免得和手上的拖动打架）。
  applySaved();
  if (win.MutationObserver) {
    const changes = new win.MutationObserver(() => { if (!dragging) applySaved(); });
    changes.observe(list, { childList:true });
    if (doc.documentElement) changes.observe(doc.documentElement, { attributes:true, attributeFilter:['data-hub-compact'] });
  }
  return { finish:()=>setEditing(false) };
}

module.exports = { STORAGE_KEY, HW_STORAGE_KEY, normalizeNavigationOrder, installNavigationOrder };
