'use strict';
// 桌宠待办卡片的渲染端（2026-11-26）。数据由主进程推来（hub-pet-todo:state），增删改都经 invoke 交给主进程，回来的就是最新状态。
(function () {
  const api = window.hubPetTodo;
  const $ = id => document.getElementById(id);
  const card = $('card'), input = $('input'), hint = $('hint');
  let state = { today: [], later: [], done: [] }, open = { later: false, done: false }, busy = false, previewSeq = 0, previewTimer = null;
  const URG_ORDER = ['green', 'yellow', 'red'], URG_NAME = { green: '绿灯 · 不急', yellow: '黄灯 · 尽快', red: '红灯 · 紧急' };
  let drag = null, heldState = null, focusId = null;

  function row(item, list) {
    const li = document.createElement('li');
    li.className = 'trow' + (item.done ? ' done' : '');
    li.dataset.id = item.id;
    li.dataset.list = list;
    if (!item.done) { li.tabIndex = 0; li.setAttribute('aria-label', item.title + '（' + (URG_NAME[item.urgency] || URG_NAME.green) + '，Alt+↑↓ 调整顺序）'); }
    const grip = document.createElement('span'); grip.className = 'grip'; grip.textContent = '⋮⋮'; grip.setAttribute('aria-hidden', 'true');
    // 紧急程度小圆点（2026-12-04）：绿→黄→红循环；点下立刻变色，主进程存好后以它推回的为准。
    const urg = document.createElement('button'); urg.type = 'button';
    const level = URG_NAME[item.urgency] ? item.urgency : 'green';
    urg.className = 'urg u-' + level; urg.disabled = !!item.done;
    urg.title = item.done ? URG_NAME[level] : URG_NAME[level] + ' · 点一下切换紧急程度';
    urg.setAttribute('aria-label', '紧急程度：' + URG_NAME[level] + (item.done ? '' : '，点一下切换'));
    urg.dataset.level = level;
    // 连点不吞：本地按按钮当前显示的颜色往下切一档，主进程也按存储里的最新值循环（不传 level），两边各点几下就走几档。
    urg.addEventListener('click', () => {
      const next = URG_ORDER[(URG_ORDER.indexOf(urg.dataset.level) + 1) % URG_ORDER.length];
      urg.dataset.level = next; urg.className = 'urg u-' + next;
      act({ type: 'urgency', id: item.id });
    });
    const chk = document.createElement('button'); chk.type = 'button'; chk.className = 'chk';
    chk.setAttribute('aria-label', item.done ? '改回未完成：' + item.title : '完成：' + item.title);
    chk.addEventListener('click', () => act({ type: item.done ? 'reopen' : 'done', id: item.id }));
    const tx = document.createElement('span'); tx.className = 'tx'; tx.title = item.title + (item.fromSession ? '（会话建的提醒）' : '');
    if (item.fromSession) { const s = document.createElement('span'); s.className = 'src'; s.textContent = '会话'; tx.appendChild(s); }
    if (item.daily) { const s = document.createElement('span'); s.className = 'src'; s.textContent = item.missed ? '每日·错过' : '每日'; tx.appendChild(s); }
    tx.appendChild(document.createTextNode(item.title));
    li.append(grip, urg, chk, tx);
    if (item.when) { const tm = document.createElement('span'); tm.className = 'tm' + (item.due && !item.done ? ' due' : ''); tm.textContent = item.when; li.appendChild(tm); }
    if (!item.done) {
      const del = document.createElement('button'); del.type = 'button'; del.className = 'del'; del.textContent = '×'; del.title = '删掉这条';
      del.setAttribute('aria-label', '删掉：' + item.title);
      del.addEventListener('click', () => act({ type: 'remove', id: item.id }));
      li.appendChild(del);
    }
    return li;
  }
  function fill(id, items, list) { const el = $(id); el.replaceChildren(...items.map(item => row(item, list))); }

  function render(s) {
    if (drag && drag.on) { if (s) heldState = s; return; }   // 拖着的时候不重画，松手后再用最新的
    drag = null;   // 按下还没拖开（<4px）时来了新状态：旧的行要被换掉，放弃这次按下，免得拖着一个已离开页面的节点
    if (s) state = s;
    const today = state.today || [], later = state.later || [], done = state.done || [];
    $('title').textContent = `今天 · ${today.length} 件`;
    fill('today', today, 'today');
    fill('later', later, 'later');
    fill('done', done, 'done');
    $('empty').hidden = today.length > 0;
    $('tog-later').textContent = `${open.later ? '▾' : '▸'} 稍后 ${later.length}`;
    $('tog-done').textContent = `${open.done ? '▾' : '▸'} 已完成 ${done.length}`;
    $('tog-later').setAttribute('aria-expanded', String(open.later));
    $('tog-done').setAttribute('aria-expanded', String(open.done));
    $('later').hidden = !open.later || !later.length;
    $('done').hidden = !open.done || !done.length;
    if (state.error) showHint(state.error, true);
    if (focusId) { const el = card.querySelector(`.trow[data-id="${CSS.escape(focusId)}"]`); focusId = null; if (el) el.focus(); }
    resize();
  }
  function resize() { requestAnimationFrame(() => api.size({ width: Math.ceil(document.body.scrollWidth), height: Math.ceil(card.getBoundingClientRect().bottom + 18) })); }
  function showHint(text, err, warn) { hint.textContent = text || ''; hint.hidden = !text; hint.classList.toggle('err', !!err); hint.classList.toggle('warn', !!warn); resize(); }

  async function act(payload) {
    const r = await api.act(payload);
    if (r && r.state) render(r.state);
    if (r && r.error) showHint(r.error, true);
  }
  async function add() {
    const text = input.value.trim();
    if (!text || busy) return;
    busy = true;
    try {
      const r = await api.add(text);
      if (r && r.ok) { input.value = ''; showHint(r.warn ? r.warn.replace('先按', '已按') : '', false, !!r.warn); render(r.state); }
      else showHint((r && r.error) || '没记上，请再试一次', true);
    } finally { busy = false; }
  }
  // 边打字边说「几点提醒」：让人当场看到认出的时间，认错了可以改。
  function preview() {
    clearTimeout(previewTimer);
    const text = input.value.trim(), seq = ++previewSeq;
    if (!text) { showHint('', false); return; }
    previewTimer = setTimeout(async () => {
      const r = await api.preview(text);
      if (seq !== previewSeq || !r) return;
      showHint(r.warn || (r.when ? `${r.when} 提醒` : r.later ? '放进「稍后」' : ''), false, !!r.warn);
    }, 120);
  }

  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); add(); }
  });
  input.addEventListener('input', preview);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') api.act({ type: 'close' }); });
  $('open-assistant').addEventListener('click', () => api.act({ type: 'assistant' }));
  // 稍后、已完成一次只展开一个，卡片不会长出屏幕。
  $('tog-later').addEventListener('click', () => { open.later = !open.later; if (open.later) open.done = false; render(); });
  $('tog-done').addEventListener('click', () => { open.done = !open.done; if (open.done) open.later = false; render(); });

  // 拖动排序（2026-12-04 改用指针事件）：按住一行上下拖，这一行本身就是占位（蓝框），跟着鼠标在同一组里挪到哪就落在哪，
  // 能拖到最后一位；松手后把这组的新顺序交给主进程记下。在按钮上按下不算拖。
  const idsOf = list => [...list.querySelectorAll('.trow')].map(el => el.dataset.id);
  card.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const li = e.target.closest && e.target.closest('.trow');
    if (!li || li.classList.contains('done') || e.target.closest('button')) return;
    drag = { li, list: li.parentNode, y: e.clientY, on: false, before: idsOf(li.parentNode).join('|'), pointer: e.pointerId };
  });
  function dragMove(e) {
    if (!drag) return;
    if (!drag.on) {
      if (Math.abs(e.clientY - drag.y) < 4) return;
      drag.on = true; drag.li.classList.add('dragging'); card.classList.add('sorting');
      try { drag.li.setPointerCapture(drag.pointer); } catch (_) {}
    }
    e.preventDefault();
    const rows = [...drag.list.querySelectorAll('.trow')].filter(el => el !== drag.li);
    const next = rows.find(el => { const b = el.getBoundingClientRect(); return e.clientY < b.top + b.height / 2; });
    if (next) { if (drag.li.nextElementSibling !== next) drag.list.insertBefore(drag.li, next); }
    else if (drag.list.lastElementChild !== drag.li) drag.list.appendChild(drag.li);
    // 清单自己会滚：拖到上下边缘时跟着滚。
    const box = drag.list.getBoundingClientRect();
    if (e.clientY < box.top + 14) drag.list.scrollTop -= 8; else if (e.clientY > box.bottom - 14) drag.list.scrollTop += 8;
  }
  function dragEnd(cancel) {
    const d = drag; drag = null;
    if (!d) return;
    card.classList.remove('sorting'); d.li.classList.remove('dragging');
    const ids = idsOf(d.list);
    if (d.on && !cancel && ids.join('|') !== d.before) { focusId = d.li.dataset.id; act({ type: 'reorder', ids }); }
    else if (d.on) render(heldState || state);
    heldState = null;
  }
  window.addEventListener('pointermove', dragMove);
  window.addEventListener('pointerup', () => dragEnd(false));
  window.addEventListener('pointercancel', () => dragEnd(true));
  window.addEventListener('blur', () => dragEnd(true));
  // 键盘：Tab 选中一行，按 Alt+↑ / Alt+↓ 上下挪一位。
  card.addEventListener('keydown', e => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    const li = document.activeElement && document.activeElement.closest && document.activeElement.closest('.trow');
    if (!li || li.classList.contains('done')) return;
    e.preventDefault();
    const sib = e.key === 'ArrowUp' ? li.previousElementSibling : li.nextElementSibling;
    if (!sib) return;
    if (e.key === 'ArrowUp') li.parentNode.insertBefore(li, sib); else li.parentNode.insertBefore(sib, li);
    focusId = li.dataset.id; li.focus();
    act({ type: 'reorder', ids: idsOf(li.parentNode) });
  });

  api.onState(s => render(s));
  api.onOpen(o => {
    card.style.setProperty('--ox', o && o.side === 'right' ? '0' : '100%');
    card.classList.remove('in'); void card.offsetWidth; card.classList.add('in');
    input.focus();
    if (input.value) input.select();
  });
  window.__hubPetTodoDebug = () => ({ state, open, hint: hint.hidden ? '' : hint.textContent, rows: card.querySelectorAll('.trow').length, height: card.getBoundingClientRect().height });
  render();
  api.ready();
})();
