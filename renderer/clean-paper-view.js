'use strict';
// 卡片视图「经典 | 清爽」一键切换（2026-12-11）。
// 经典：改版前的界面原样，本文件只在标题栏加一个分段开关；从清爽切回经典时，清爽注入的节点与类全部撤掉。
// 清爽 · 纸面：样式全部在 styles/clean-paper.css（只在 html[data-card-style="clean"] 下生效）；
// 本文件补清爽下要用的几样小部件：≡ 全部功能、上下文占用条、资源告警小点、「⋯ 更多」、Ctrl+K 指令面板、
// 本会话目录、产出物文件卡的打开 / 预览 / 所在文件夹、思考折叠、对话流内授权卡、状态行提示小点、会话栏「⋯」。
// 所有入口都是「点原按钮」，行为与经典一致。取值与默认值判定在 core/card-view-style.js。
// 性能（审查 B5）：卡片只增量处理（MutationObserver 记下变动的卡片，只画这几张）；滚动只节流更新目录高亮
// （二分查找，不写 DOM）；输入框相关的状态每 500ms 看一眼（窗口不可见时停表）。
(function () {
  const style = require('../core/card-view-style');
  const i18n = require('../core/i18n');
  const t = (text, ...args) => { try { return i18n.t(text, ...args); } catch { return text; } };
  // 「N 个问题」：英文要分单复数，1 单独一个词条
  const qCount = n => (n === 1 ? t('1 个问题') : t('{0} 个问题', n));
  const doc = document;
  const root = doc.documentElement;
  const $ = (sel, el = doc) => el.querySelector(sel);
  const $$ = (sel, el = doc) => Array.from(el.querySelectorAll(sel));
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const isClean = () => root.dataset.cardStyle === 'clean';
  const stats = { cardPaints: 0, fullScans: 0, refreshMs: 0, refreshes: 0, scrollUpdates: 0 };

  const P = {
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    grid: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
    spark: '<path d="M12 3l1.8 5.4L19 10l-5.2 1.6L12 17l-1.8-5.4L5 10l5.2-1.6z"/>',
    home: '<path d="M4 11l8-6 8 6v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z"/>',
    video: '<rect x="3" y="7" width="13" height="10" rx="2"/><path d="M16 11l5-3v8l-5-3"/>',
    slides: '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M12 16v4M8 20h8M7 9h6M7 12h9"/>',
    building: '<path d="M5 20V5a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v15M15 9h3a1 1 0 0 1 1 1v10M3 20h18M8 8h4M8 12h4M8 16h4"/>',
    cal: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M8 3v4M16 3v4M9 14l2 2 4-4"/>',
    chat: '<path d="M5 5h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-8l-4 3v-3H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/>',
    doc: '<path d="M7 3h7l5 5v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>',
    box: '<path d="M4 8l8-4 8 4-8 4z"/><path d="M4 8v8l8 4 8-4V8M12 12v8"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 7l2 2M14 9l2 2"/>',
    clock: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
    bars: '<path d="M5 20V12M10 20V6M15 20v-9M20 20V9"/>',
    folder: '<path d="M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/>',
    skill: '<path d="M14 4l6 6-9 9H5v-6z"/><path d="M12 6l6 6"/>',
    team: '<circle cx="9" cy="8" r="3"/><path d="M3 19c0-3 2.7-5 6-5s6 2 6 5M16 5a3 3 0 0 1 0 6M18 14c2 .6 3 2.3 3 5"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 3.6-6 8-6s8 2 8 6"/>',
    user2: '<circle cx="10" cy="8" r="4"/><path d="M3 20c0-4 3.2-6 7-6 1.4 0 2.6.3 3.7.8M17 14l1.5 3 3 .4-2.2 2 .6 3-2.9-1.5"/>',
    palette: '<path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.6-.9 1.2-1.8-.5-1.1.2-2.2 1.4-2.2H17a4 4 0 0 0 4-4c0-5.5-4-10-9-10z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10" cy="7" r="1"/><circle cx="15" cy="7.5" r="1"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>',
    book: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5M8 7h7"/>',
    help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14M12 17.5v.01"/>',
    share: '<circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.3 10.8l7.4-3.6M8.3 13.2l7.4 3.6"/>',
    clip: '<path d="M20 11.5l-8 8a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7L9.7 17.2a1.7 1.7 0 0 1-2.4-2.4L15 7"/>',
    shield: '<path d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6z"/>',
    brain: '<path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 3 3h0V4zM15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-3 3V4z"/>',
    bolt: '<path d="M13 3L5 14h6l-1 7 8-11h-6z"/>',
    ask: '<path d="M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-6l-4 3v-3H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/><path d="M10 9.5a2 2 0 1 1 2.8 1.8c-.5.2-.8.6-.8 1.2M12 14.5v.01"/>',
    term: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12 15h5"/>',
    eye: '<path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="2.5"/>',
    wand: '<path d="M5 19L15 9M14 4v2M19 9h2M17.5 5.5l1.5-1.5M10 4l.5 1.5M19 13l1.5.5"/>',
    down: '<path d="M6 9l6 6 6-6"/>',
    more: '<circle cx="6" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="18" cy="12" r="1.3"/>',
    search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    list: '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
    split: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>',
    full: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    swap: '<path d="M7 7h12l-3-3M17 17H5l3 3"/>',
    open: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  };
  const icon = (name, size = 16) => `<svg class="cp-i" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name] || P.grid}</svg>`;

  // ---------- 取值与记忆 ----------
  // 记在本机 localStorage（与主题 hub.theme 同一机制，跨重启保留）；多个 Hub 窗口之间靠 storage 事件同步。
  // AI_HUB_CARD_STYLE 指定时优先于记录、只本次生效、不写记录（审查 B4）。
  let current = 'classic';
  let forced = '';
  function readRecord() { try { return localStorage.getItem(style.STORAGE_KEY); } catch { return null; } }
  function writeRecord(rec) { try { localStorage.setItem(style.STORAGE_KEY, JSON.stringify(rec)); } catch { /* 存不下就只本次生效 */ } }
  const initialSavedStyle = style.parseRecord(readRecord())?.style || '';
  if (initialSavedStyle === 'clean') { current = 'clean'; root.dataset.cardStyle = 'clean'; }
  function apply(next) {
    const prev = current;
    const prevCleanAttr = root.dataset.cardStyle === 'clean';
    current = style.normalizeStyle(next) || 'classic';
    const changed = current !== prev || (current === 'clean') !== prevCleanAttr;
    if (current === 'clean') root.dataset.cardStyle = 'clean';
    else delete root.dataset.cardStyle;
    paintToggle();
    if (current === 'clean') { startLoop(); ensureCleanParts(); markAllDirty(); scheduleRefresh(); }
    else if (prev === 'clean' || current !== prev) cleanup();
    if (!changed) return;
    try { window.dispatchEvent(new CustomEvent('hub:card-style-changed', { detail: { style: current } })); } catch { /* 无 */ }
    try { if (typeof scheduleSessionListRender === 'function') scheduleSessionListRender(); } catch { /* 无 */ }
  }
  function setStyle(next) {
    const s = style.normalizeStyle(next);
    if (!s) return;
    forced = '';
    writeRecord(style.userRecord(s));
    apply(s);
  }
  async function boot() {
    let facts = null;
    try { const r = await ipcRenderer.invoke('card-view-style:facts'); if (r && r.ok) facts = r; } catch { /* 拿不到判据按老用户处理 */ }
    forced = style.normalizeStyle(facts && facts.forced);
    if (forced) { apply(forced); return; }
    const resolved = style.resolve({ record: readRecord(), facts: facts || { historyFiles: ['unknown'] } });
    if (resolved.changed) writeRecord(resolved.record);
    apply(resolved.style);
  }
  window.addEventListener('storage', e => {
    if (e.key !== style.STORAGE_KEY || forced) return;
    const rec = style.parseRecord(e.newValue);
    if (rec && rec.style !== current) apply(rec.style);
  });

  // 切回经典：撤掉清爽注入的全部节点、类和属性，经典 DOM 与改动前一致（只留标题栏开关）。
  const INJECTED = '.cp-fi, .cp-facts, .cp-end, .cp-auth, .cp-status-auth, .cp-note-dot, .cp-more-btn, .cp-k-hint, #cp-menu-btn, #cp-back-chat, #cp-ctx, #cp-alert, #cp-toc, #cp-all-sessions, #cp-side-more';
  const CLASSES = ['cp-tools-open', 'cp-stuck', 'cp-auth-inflow', 'cp-think-open', 'cp-folded', 'cp-has-turns', 'cp-seg-open', 'cp-done', 'cp-proxied'];
  const ATTRS = ['data-cp-title', 'data-cp-sub', 'data-cp-ph', 'data-cp-label', 'data-cp-seen'];
  function cleanup() {
    closeAll();
    $$(INJECTED).forEach(n => n.remove());
    for (const c of CLASSES) $$('.' + c).forEach(n => n.classList.remove(c));
    for (const a of ATTRS) $$('[' + a + ']').forEach(n => n.removeAttribute(a));
    doc.body.classList.remove('cp-footer-peek', 'cp-rail-proxy', 'cp-rail-measure');
    dirty.clear();
    overlayDirty.clear();
    stopLoop();   // 经典下真正停表：观察器断开、500ms 定时器停掉，切回清爽再恢复
  }

  // ---------- 标题栏：分段开关（两种视图同一位置） ----------
  function ensureToggle() {
    const bar = $('#app-toolbar');
    if (!bar || $('#cp-view-toggle')) return;
    const tg = doc.createElement('div');
    tg.id = 'cp-view-toggle';
    tg.className = 'cp-view-toggle';
    tg.setAttribute('role', 'tablist');
    tg.title = '卡片视图样式：经典 / 清爽（Ctrl+Shift+L 切换）';
    tg.innerHTML = `<button type="button" role="tab" data-card-style-pick="classic">${icon('grid', 13)}<span>经典</span></button><button type="button" role="tab" data-card-style-pick="clean">${icon('spark', 13)}<span>清爽</span></button>`;
    tg.addEventListener('click', e => { const b = e.target.closest('[data-card-style-pick]'); if (b) setStyle(b.dataset.cardStylePick); });
    const anchor = $('#btn-card-width') || $('#session-layout-buttons');
    if (anchor && anchor.parentElement === bar) bar.insertBefore(tg, anchor); else bar.appendChild(tg);
    paintToggle();
  }
  function paintToggle() {
    $$('#cp-view-toggle [data-card-style-pick]').forEach(b => {
      const on = b.dataset.cardStylePick === current;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', String(on));
    });
  }

  // ---------- 清爽下的标题栏部件 ----------
  const SECONDARY_PAGE_CLASS = /-page-open$|^(rules|hub-workspace|accounts|capabilities|web-session|web-roundtable)-open$/;
  const SECONDARY_PANEL_IDS = [
    'skill-plaza-page', 'team-page', 'avatar-page', 'weclaw-page', 'qingzhou-page', 'cloud-page',
    'assistant-page', 'wireless-page', 'account-page', 'codeagent-accounts-page', 'hub-workspace',
    'rules-panel', 'writing-panel', 'xresearch-panel', 'study-panel', 'progress-panel',
    'welink-blackboard-page', 'web-workspace-page', 'web-session-panel', 'web-roundtable-panel', 'memo-panel',
    'company-rooms-panel', 'company-meeting-page', 'company-ppt-page', 'company-assistant-page',
    'company-forum-page', 'company-attendance-page', 'company-w3-page', 'annual-badges-page',
  ];
  function isSecondaryPageOpen() {
    if ([...doc.body.classList].some(c => SECONDARY_PAGE_CLASS.test(c))) return true;
    for (const id of SECONDARY_PANEL_IDS) {
      const el = doc.getElementById(id);
      if (el && !el.hidden && el.style.display !== 'none' && getComputedStyle(el).display !== 'none') return true;
    }
    return false;
  }
  function paintBackButton() {
    const btn = $('#cp-back-chat');
    if (!btn) return;
    const show = isClean() && isSecondaryPageOpen();
    if (btn.hidden !== !show) btn.hidden = !show;
  }
  function ensureCleanParts() {
    const bar = $('#app-toolbar');
    if (!bar) return;
    if (!$('#cp-menu-btn')) {
      const b = doc.createElement('button');
      b.type = 'button'; b.id = 'cp-menu-btn'; b.className = 'cp-menu-btn'; b.title = '全部功能';
      b.setAttribute('aria-label', '全部功能');
      b.innerHTML = icon('menu', 18);
      b.addEventListener('click', e => { e.stopPropagation(); togglePop('func', b); });
      bar.insertBefore(b, bar.firstChild);
    }
    if (!$('#cp-back-chat')) {
      const back = doc.createElement('button');
      back.type = 'button'; back.id = 'cp-back-chat'; back.className = 'cp-back-chat';
      back.hidden = true;
      back.title = '关闭当前功能页，返回对话';
      back.setAttribute('aria-label', '返回对话');
      back.textContent = '← 返回对话';
      back.addEventListener('click', e => {
        e.stopPropagation();
        closeAll();
        if (typeof window.__hubReturnToConversation === 'function') window.__hubReturnToConversation();
        else doc.getElementById('btn-home')?.click();
        paintBackButton();
      });
      const menuBtn = $('#cp-menu-btn');
      bar.insertBefore(back, menuBtn ? menuBtn.nextSibling : bar.firstChild);
    }
    paintBackButton();
    if (!$('#cp-ctx')) {
      const c = doc.createElement('div');
      c.id = 'cp-ctx'; c.className = 'cp-ctx'; c.hidden = true;
      c.title = '上下文占用，接近上限时变色';
      c.innerHTML = '<span>上下文</span><span class="cp-meter"><i></i></span><b></b>';
      bar.insertBefore(c, $('#cp-view-toggle') || null);
    }
    if (!$('#cp-alert')) {
      const a = doc.createElement('button');
      a.type = 'button'; a.id = 'cp-alert'; a.className = 'cp-alert'; a.hidden = true;
      a.innerHTML = '<i></i><span></span>';
      a.addEventListener('click', e => { e.stopPropagation(); togglePop('status', a); });
      bar.insertBefore(a, $('#cp-ctx'));
    }
  }

  // ---------- 弹层 ----------
  let pop = null;
  let modalGuard = null; // 赋值在指令面板一节（modal-layer-guard.js）
  function closeAll() {
    // 开别的弹层（≡、更多、指令面板）前先收工具浮层，免得后面 Esc 先关到看不见的那层（审查 r2 P1）
    if (typeof closeToolPops === 'function') closeToolPops(null);
    if (pop) { pop.observer?.disconnect(); pop.el.remove(); pop = null; }
    closePalette();
    stopRailProxy();
  }
  function togglePop(key, anchor) {
    if (pop && pop.key === key) { closeAll(); return; }
    closeAll();
    const el = doc.createElement('div');
    el.className = 'cp-pop cp-pop-' + key;
    el.id = 'cp-pop';
    const html = POPS[key]();
    el.innerHTML = html;
    doc.body.appendChild(el);
    pop = { key, el };
    if (key === 'toc') pop.tocSig = tocSig;
    if (key === 'notes') {
      const bar = activeBar();
      pop.bar = bar;
      pop.html = html;
      pop.anchor = anchor;
      // 只在弹窗打开时跟踪提示变化，慢磁盘的结果也能同步；关窗即释放。
      pop.observer = new MutationObserver(() => paintNotes(bar));
      for (const n of railNotes(bar)) pop.observer.observe(n, {
        subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'disabled'],
      });
    }
    el.addEventListener('click', onPopClick);
    place(el, anchor);
  }
  function place(el, anchor) {
    const r = anchor.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight, vw = innerWidth, vh = innerHeight;
    let x = r.left, y = r.bottom + 8;
    if (r.top > vh / 2) y = r.top - h - 8;
    if (x + w > vw - 8) x = r.right - w;
    el.style.left = Math.max(8, Math.min(vw - w - 8, x)) + 'px';
    el.style.top = Math.max(50, Math.min(vh - h - 8, y)) + 'px';
  }
  // 回答头部「工具 N 条」的明细在清爽下是浮层（styles/clean-paper.css）：点它以外的地方、按 Esc 就收起，不一直盖着正文。
  // 宽度、方向、最大高度按所在会话区（.msg-overlay）的可见范围算（审查 P1-2：分屏、卡片靠底部时不出界）。
  const openToolPops = () => $$('.turn-card .turn-head details.chat-process[open]');
  const closeToolPops = except => {
    if (!isClean()) return 0;
    let n = 0;
    for (const d of openToolPops()) if (d !== except) { d.open = false; n++; }
    return n;
  };
  function placeToolPop(d) {
    const body = d.querySelector(':scope > .chat-process-body');
    const area = d.closest('.msg-overlay, #msg-overlay');
    if (!body || !area) return;
    const a = area.getBoundingClientRect(), s = d.getBoundingClientRect();
    const pad = 12, gap = 6;
    const maxw = Math.max(200, Math.min(620, a.right - a.left - 2 * pad));
    // 左边对齐「工具 N 条」，放不下就往左挪，不出会话区
    const left = Math.min(0, (a.right - pad) - (s.left + maxw));
    const below = a.bottom - s.bottom - gap - pad, above = s.top - a.top - gap - pad;
    const up = below < 220 && above > below;
    const maxh = Math.max(120, Math.min(480, up ? above : below));
    d.style.setProperty('--cp-tp-maxw', maxw + 'px');
    d.style.setProperty('--cp-tp-left', Math.max(a.left + pad - s.left, left) + 'px');
    d.style.setProperty('--cp-tp-maxh', maxh + 'px');
    d.style.setProperty('--cp-tp-top', up ? 'auto' : `calc(100% + ${gap}px)`);
    d.style.setProperty('--cp-tp-bottom', up ? `calc(100% + ${gap}px)` : 'auto');
  }
  // 卡片底部「▸ 工具 N 条」与卡头明细同步箭头和 aria-expanded（审查 P1-3：点外面 / Esc 收起后箭头不回位）
  function syncFootTools(d) {
    const btn = d.closest('.turn-card')?.querySelector('[data-foot-tools]');
    if (!btn) return;
    btn.setAttribute('aria-expanded', String(d.open));
    const arrow = btn.firstChild;
    if (arrow && arrow.nodeType === 3) arrow.nodeValue = arrow.nodeValue.replace(/^[▸▾]/, d.open ? '▾' : '▸');
  }
  doc.addEventListener('toggle', e => {
    const d = e.target;
    if (!d || !d.matches || !d.matches('.turn-head details.chat-process')) return;
    syncFootTools(d);
    if (d.open && isClean()) placeToolPop(d);
  }, true);
  window.addEventListener('resize', () => { if (isClean()) openToolPops().forEach(placeToolPop); });
  // Esc 先收起工具浮层，再交给会话全屏等其他 Esc（审查 P1-4：全屏的 Esc 在 document 捕获阶段，这里挂在更早的 window 捕获阶段）
  // 前景层（指令面板、≡ / 更多弹层、查看全文对话框、右键菜单、启动中心等弹窗）开着时让它们先处理 Esc（审查 r2 P1）
  const FG_LAYERS = 'dialog[open], #card-selection-context-menu, #path-link-context-menu, #context-menu, .fm-context-menu';
  const foregroundOpen = () => !!(pal || pop || $$(FG_LAYERS).some(el => el.getClientRects().length && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden')
    || (modalGuard && modalGuard(doc)));
  window.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.isComposing || !isClean() || !openToolPops().length || foregroundOpen()) return;
    closeToolPops(null);
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
  doc.addEventListener('mousedown', e => {
    const t = e.target;
    // 点卡片底部「▸ 工具 N 条」由它自己的点击来开关（审查 P1-3：否则这里先收起、点击又打开，第二次点收不起）
    const foot = t.closest && t.closest('[data-foot-tools]');
    // 点在前景层（查看全文对话框、右键菜单）里不收背后的工具浮层
    if (!(t.closest && t.closest(FG_LAYERS))) closeToolPops((t.closest && t.closest('.turn-head details.chat-process')) || (foot && foot.closest('.turn-card')?.querySelector('.turn-head details.chat-process')));
    if (pop && !pop.el.contains(e.target) && !e.target.closest('#cp-menu-btn,#cp-alert,.cp-more-btn,.cp-note-dot,#cp-side-more')) closeAll();
    // 浮起的底部状态栏：点它以外的地方就收起（审查 S4）
    if (doc.body.classList.contains('cp-footer-peek') && !e.target.closest('#hub-system-footer, #cp-pop, #cp-alert, #disk-release-panel, #memory-release-panel')) doc.body.classList.remove('cp-footer-peek');
  }, true);
  doc.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (pop) closeAll();
    if (pal) closePalette();   // 指令面板里输入框失焦时也能按 Esc 关掉
    doc.body.classList.remove('cp-footer-peek');
  });

  // ---------- ≡ 全部功能：原竖栏 + 状态栏入口 ----------
  // 原按钮在完整界面里看得见就列。清爽下原竖栏收起，量的时候临时按经典布局排出（看不见、不可点）；
  // 同时打上 data-hub-probe，精简首页（新人一道题选了干活 / 办公）收起的入口也照样列出（审查 B6）。
  // 「规则」组（规则 / 资源 / 账号 / 回顾）在经典里是悬停展开的子菜单：组按钮看得见，组里各项都列。
  // 清单之外、竖栏里新出现的可见按钮也自动收进来（动态兜底），以后新增入口清爽不漏。
  const RAIL_SKIP = new Set(['rail-pin', 'btn-rail-group-rules', 'btn-display-settings', 'btn-hub-more']);
  function visibleInRail(el) {
    if (!el) return false;
    const group = el.closest('.rail-group');
    if (group && !el.matches('[data-rail-group-trigger]')) {
      if (el.hidden || el.style.display === 'none') return false;
      const trigger = group.querySelector('[data-rail-group-trigger]');
      return !!trigger && trigger.getClientRects().length > 0 && getComputedStyle(trigger).visibility !== 'hidden';
    }
    if (el.hidden || el.closest('[hidden]')) return false;
    return el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  }
  function measureRail() {
    const out = { known: new Set(), extra: [] };
    const body = doc.body;
    const hadMeasure = body.classList.contains('cp-rail-measure');
    const hadProbe = root.hasAttribute('data-hub-probe');
    if (isClean() && !hadMeasure) body.classList.add('cp-rail-measure');
    if (!hadProbe) root.setAttribute('data-hub-probe', '');
    try {
      const covered = new Set();
      for (const e of style.FUNCTION_ENTRIES) {
        const el = e.selector && $(e.selector);
        if (!el || !el.closest('#scene-rail') || el.closest('#options-menu, #theme-menu')) continue;
        covered.add(el);
        if (visibleInRail(el)) out.known.add(e.id);
      }
      for (const el of $$('#scene-rail button[id]')) {
        if (covered.has(el) || RAIL_SKIP.has(el.id) || el.closest('#options-menu, #theme-menu, .rail-group-menu')) continue;
        if (!visibleInRail(el)) continue;
        const label = (el.querySelector('.btn-label, .rail-utility-label')?.textContent || el.getAttribute('aria-label') || el.title || '').trim();
        if (label) out.extra.push({ id: 'dyn:' + el.id, label, selector: '#' + el.id, group: 'rail', icon: 'grid' });
      }
    } finally {
      if (!hadMeasure) body.classList.remove('cp-rail-measure');
      if (!hadProbe) root.removeAttribute('data-hub-probe');
    }
    return out;
  }
  function functionEntries() {
    const m = measureRail();
    const seen = new Set();
    const listed = style.FUNCTION_ENTRIES.filter(e => {
      if (!e.selector) return true;
      const el = $(e.selector);
      if (!el) return false;
      if (el.closest('#scene-rail') && !el.closest('#options-menu, #theme-menu')) return m.known.has(e.id);
      // 状态栏与设置菜单里的入口：按钮存在且本身没被隐藏就列（设置菜单平时收起，不算隐藏）
      return !el.hidden && el.style.display !== 'none';
    }).filter(e => {
      const key = e.selector ? $(e.selector) : e.id;
      if (seen.has(key)) return false;
      seen.add(key); return true;
    });
    const rail = listed.filter(e => e.group === 'rail');
    const foot = listed.filter(e => e.group !== 'rail');
    return [...rail, ...m.extra, ...foot];
  }
  function entryById(id) { return id.startsWith('dyn:') ? { id, selector: '#' + id.slice(4), group: 'rail' } : style.FUNCTION_ENTRIES.find(x => x.id === id); }
  function labelOf(e) {
    if (e.id && e.id.startsWith('dyn:')) return e.label;
    const el = e.selector && $(e.selector);
    const txt = el && (el.querySelector('.btn-label,.rail-utility-label')?.textContent || '').trim();
    return txt || e.label;
  }

  const POPS = {
    notes(notes = railNotes(activeBar())) {
      return `<div class="cp-ph">${esc(t('提示'))}</div>` + notes.map((n, i) => {
        const btns = $$('button', n).map((b, j) => `<button type="button" class="cp-btn" data-cp-note="${i}:${j}"${b.disabled ? ' disabled' : ''}>${esc((b.textContent || '').trim())}</button>`).join('');
        return `<div class="cp-note cp-note-full">${esc(noteText(n))}</div>` + (btns ? `<div class="cp-acts">${btns}</div>` : '');
      }).join('<div class="cp-sep"></div>');
    },
    side() {
      const side = $('#session-sidebar');
      const tab = (side && side.dataset.sideTab) || $('#session-sidebar .sidebar-seg [data-side-tab].on')?.dataset.sideTab || 'session';
      const mode = $('#session-sidebar [data-sidebar-group-mode][aria-pressed="true"]')?.dataset.sidebarGroupMode || 'time';
      const mark = on => (on ? icon('check', 14) : '');
      const tabs = $$('#session-sidebar .sidebar-seg [data-side-tab]').map(b => {
        const label = (b.childNodes[0]?.textContent || b.textContent || '').trim();
        return `<button type="button" class="cp-mi" data-cp-side="tab:${esc(b.dataset.sideTab)}">${icon(b.dataset.sideTab === 'assistant' ? 'spark' : 'chat', 16)}<span>${esc(label)}</span><span class="cp-r">${mark(b.dataset.sideTab === tab)}</span></button>`;
      }).join('');
      const modes = $$('#session-sidebar [data-sidebar-group-mode]').map(b => {
        const m = b.dataset.sidebarGroupMode;
        return `<button type="button" class="cp-mi" data-cp-side="mode:${esc(m)}">${icon(m === 'time' ? 'clock' : 'folder', 16)}<span>${esc(m === 'time' ? t('按时间排列') : t('按目录排列'))}</span><span class="cp-r">${mark(m === mode)}</span></button>`;
      }).join('');
      const batch = typeof window.__hubEnterBatchSelect === 'function' ? `<div class="cp-sep"></div><button type="button" class="cp-mi" data-cp-side="batch">${icon('check', 16)}<span>${esc(t('多选管理'))}</span><span class="cp-r">${esc(t('批量归档 / 删除'))}</span></button>` : '';
      const more = $('#session-sidebar .s2-more') ? `<div class="cp-sep"></div><button type="button" class="cp-mi" data-cp-side="more">${icon('more', 16)}<span>${esc(t('列表选项…'))}</span><span class="cp-r">${esc(t('详细信息、全部已读、图例'))}</span></button>` : '';
      return `<div class="cp-ph">${esc(t('会话列表'))}</div>${tabs}${modes ? '<div class="cp-sep">' + '</div>' + modes : ''}${batch}${more}`;
    },
    func() {
      const all = functionEntries();
      const rail = all.filter(e => e.group === 'rail');
      const foot = all.filter(e => e.group !== 'rail');
      return `<div class="cp-ph">全部功能<span class="cp-sub">${esc(t('{0} 个入口', rail.length))}</span></div>
        <div class="cp-fgrid">${rail.map(e => `<button type="button" class="cp-fg" data-cp-fn="${esc(e.id)}">${icon(e.icon, 20)}<span>${esc(labelOf(e))}</span></button>`).join('')}</div>
        <div class="cp-sep"></div>
        <div class="cp-lk">${foot.map(e => `<button type="button" data-cp-fn="${esc(e.id)}">${icon(e.icon, 13)}${esc(e.label)}</button>`).join('')}</div>`;
    },
    toc() {
      const qs = questionTexts();
      return `<div class="cp-ph">${esc(t('问题目录'))}<span class="cp-sub">${esc(qCount(qs.length))}</span></div>
        ${qs.length ? qs.map((q, i) => `<button type="button" class="cp-mi" data-cp-q="${i}">${icon('list', 16)}<span class="cp-ell">${esc(q.length > 40 ? q.slice(0, 40) + '…' : q)}</span></button>`).join('') : '<div class="cp-note">本会话还没有问题。</div>'}`;
    },
    status() {
      return `<div class="cp-ph">系统状态<span class="cp-sub">${esc(alertText() || '各项正常')}</span></div>
        <div class="cp-note">完整的资源、会话与网关状态显示在底部状态栏。</div>
        <div class="cp-acts"><button type="button" class="cp-btn pri" data-cp-act="footer-peek">显示状态栏</button></div>`;
    },
    more() {
      const bar = activeBar();
      const items = moreEntries(bar);
      const qs = questionTexts().length;
      return `<div class="cp-ph">更多操作<span class="cp-sub">当前会话</span></div>
        ${items.map(e => `<button type="button" class="cp-mi" data-cp-more="${esc(e.id)}">${icon(e.icon, 16)}<span>${esc(e.label)}</span><span class="cp-r">${esc(moreRight(e, bar))}</span></button>`).join('')}
        ${qs ? `<button type="button" class="cp-mi" data-cp-act="toc">${icon('list', 16)}<span>${esc(t('问题目录'))}</span><span class="cp-r">${esc(qCount(qs))}</span></button>` : ''}
        <div class="cp-ft"><span>全部操作</span><span><kbd>Ctrl</kbd> <kbd>K</kbd></span></div>`;
    },
  };

  // ---------- 「⋯ 更多」：原工具行里清爽收起的控件 ----------
  // 只列经典工具行里看得见的控件：临时展开原工具行量一下，量完收回。清单之外新出现的可见控件（以后新加的按钮）
  // 自动收进来（动态兜底）；清爽工具栏本来就常显的（附件、工具、模型、语音、发送）不重复列。
  const SHOWN_IN_CLEAN = '.composer-tools-toggle, .composer-attach, .composer-model, .cp-more-btn, .cp-k-hint, .voice-button, .floating-input-send, .floating-input-stop';
  const MORE_SCAN = '.composer-tuning-controls > button, .composer-tuning-controls > .composer-chip, .composer-session-actions button, .composer-rail > button';
  function moreEntries(bar) {
    if (!bar) return [];
    const had = bar.classList.contains('cp-tools-open');
    if (!had) bar.classList.add('cp-tools-open');
    try {
      const vis = el => !!el && !el.hidden && el.getClientRects().length > 0;
      const covered = new Set();
      const known = style.MORE_ENTRIES.filter(e => {
        const el = bar.querySelector(e.selector);
        if (el) covered.add(el);
        return vis(el);
      });
      const extra = [];
      for (const el of $$(MORE_SCAN, bar)) {
        if (covered.has(el) || el.matches(SHOWN_IN_CLEAN) || el.closest(SHOWN_IN_CLEAN + ', .native-draft-error, .composer-queued-note') || !vis(el)) continue;
        const label = ((el.getAttribute('aria-label') || el.textContent || el.title || '').replace(/\s+/g, ' ').trim()).slice(0, 24);
        if (!label) continue;
        el.dataset.cpSeen = el.dataset.cpSeen || ('m' + Math.random().toString(36).slice(2, 8));
        extra.push({ id: 'dyn:' + el.dataset.cpSeen, label, selector: `[data-cp-seen="${el.dataset.cpSeen}"]`, icon: 'grid' });
      }
      return [...known, ...extra];
    } finally { if (!had) bar.classList.remove('cp-tools-open'); }
  }
  function moreRight(e, bar) {
    const el = bar && bar.querySelector(e.selector);
    if (!el) return '';
    if (/^(permission|thinking|speed|claude-account|codex-account|antigravity-account)$/.test(e.id)) return (el.textContent || '').replace(/^[^·]*·\s*/, '').replace(/[▾\s]+$/, '').trim().slice(0, 20);
    if (e.id === 'answers-only') return el.classList.contains('active') || el.getAttribute('aria-pressed') === 'true' ? '已开启' : '';
    return '';
  }
  function questionNav() {
    try {
      if (typeof cardQuestionNavigator !== 'undefined' && cardQuestionNavigator) return cardQuestionNavigator;
    } catch { /* 无 */ }
    return window.__hubCardQuestionNavigator || null;
  }
  function questionCards() { const ov = $('#msg-overlay'); return ov ? userCards(ov) : []; }
  function domQuestionTexts() { return questionCards().map(u => ((u.querySelector('.conversation-user-text,.turn-body')?.textContent) || '').replace(/\s+/g, ' ').trim()); }
  function questionTexts() {
    const nav = questionNav();
    if (nav && typeof nav.getState === 'function') {
      const st = nav.getState();
      if (st && Array.isArray(st.summaries) && st.summaries.length > 0) return st.summaries;
    }
    return domQuestionTexts();
  }
  function scrollToQuestion(i) {
    const nav = questionNav();
    if (nav && typeof nav.scrollToQuestion === 'function') {
      const st = typeof nav.getState === 'function' ? nav.getState() : null;
      if (st && i >= 0 && i < st.count && nav.scrollToQuestion(i)) return;
    }
    const card = questionCards()[i];
    if (card) card.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }
  function onPopClick(e) {
    const nb = e.target.closest('[data-cp-note]');
    if (nb) {
      const [i, j] = nb.dataset.cpNote.split(':').map(Number);
      const note = railNotes(activeBar())[i];
      const target = note ? $$('button', note)[j] : null;
      // 切换会话或提示顺序变化时，不把旧按钮的点击转给另一个动作。
      if (pop?.bar !== activeBar()) { closeAll(); return; }
      if (target && !target.disabled && pop.html === POPS.notes()) target.click();
      paintNotes(activeBar());
      return;
    }
    const sd = e.target.closest('[data-cp-side]');
    if (sd) {
      const [what, val] = sd.dataset.cpSide.split(':');
      closeAll();
      if (what === 'tab') { const b = $(`#session-sidebar .sidebar-seg [data-side-tab="${val}"]`); if (b) b.click(); }
      else if (what === 'mode') { const b = $(`#session-sidebar [data-sidebar-group-mode="${val}"]`); if (b) b.click(); }
      else if (what === 'batch') { window.__hubEnterBatchSelect?.(); }
      else if (what === 'more') {
        // 原「⋯」菜单贴着页签行弹出：页签行临时现身在会话栏顶部，菜单关上（点别处）后收回
        const side = $('#session-sidebar');
        side.classList.add('cp-seg-open');
        setTimeout(() => { const b = $('#session-sidebar .s2-more'); if (b) b.click(); }, 0);
        const off = ev => {
          if (ev.target.closest('.sidebar-seg, [role=menu], .context-menu, [class*=menu]')) return;
          side.classList.remove('cp-seg-open'); doc.removeEventListener('mousedown', off, true);
        };
        setTimeout(() => doc.addEventListener('mousedown', off, true), 0);
      }
      return;
    }
    const fn = e.target.closest('[data-cp-fn]');
    if (fn) { runFunction(fn.dataset.cpFn); return; }
    const more = e.target.closest('[data-cp-more]');
    if (more) { runMore(more.dataset.cpMore); return; }
    const q = e.target.closest('[data-cp-q]');
    if (q && pop && pop.key === 'toc') { const i = Number(q.dataset.cpQ); closeAll(); scrollToQuestion(i); return; }
    const act = e.target.closest('[data-cp-act]');
    if (act && act.dataset.cpAct === 'toc') { const anchor = activeBar()?.querySelector('.cp-more-btn') || $('#cp-menu-btn'); closeAll(); togglePop('toc', anchor); return; }
    if (act && act.dataset.cpAct === 'footer-peek') { closeAll(); doc.body.classList.add('cp-footer-peek'); }
  }
  function runFunction(id) {
    const entry = entryById(id);
    closeAll();
    if (!entry) return;
    if (id === 'status') { doc.body.classList.add('cp-footer-peek'); return; }
    const el = $(entry.selector);
    if (!el) return;
    // 等这次点击事件走完再点原按钮：原弹层「点外面就关」的监听不会把刚打开的菜单又关上。
    // 主题、设置的菜单是原竖栏里贴着原按钮弹出的：菜单开着的这段时间让竖栏透明地摆在左上（只露出菜单），菜单关上就收回。
    setTimeout(() => { if (el.closest('#scene-rail')) railProxy(); el.click(); }, 0);
  }
  let proxyTimer = 0;
  function stopRailProxy() { if (proxyTimer) { clearInterval(proxyTimer); proxyTimer = 0; } doc.body.classList.remove('cp-rail-proxy'); }
  function railProxy() {
    stopRailProxy();
    doc.body.classList.add('cp-rail-proxy');
    let ticks = 0;
    proxyTimer = setInterval(() => {
      ticks += 1;
      const open = $$('#scene-rail #theme-menu, #scene-rail #options-menu, #scene-rail .rail-group-menu').some(m => m.style.display !== 'none' && !m.hidden && m.getClientRects().length);
      if (ticks > 2 && !open) stopRailProxy();
    }, 400);
  }
  // 「更多」里的项：把原工具行临时展开（浮在输入框上方，原控件贴着自己弹菜单），再点原控件。
  function runMore(id) {
    const bar = activeBar();
    const entry = id.startsWith('dyn:') ? { selector: `[data-cp-seen="${id.slice(4)}"]` } : style.MORE_ENTRIES.find(x => x.id === id);
    closeAll();
    if (!entry || !bar) return;
    bar.classList.add('cp-tools-open');
    const el = bar.querySelector(entry.selector);
    if (el) setTimeout(() => el.click(), 0);
  }
  function activeBar() {
    return $$('.floating-input-bar.visible').find(b => b.getClientRects().length) || $('.floating-input-bar.visible') || null;
  }

  // ---------- 输入框：⋯ 更多 + Ctrl K 提示 ----------
  function ensureComposerParts() {
    const ph = t('输入任务，/ 调用技能，# 添加文件，↑↓ 查看历史');
    $$('.floating-input-bar .floating-input-box').forEach(box => { if (box.dataset.cpPh !== ph) box.dataset.cpPh = ph; });
    $$('.floating-input-bar .composer-rail').forEach(rail => {
      if (rail.querySelector('.cp-more-btn')) return;
      const more = doc.createElement('button');
      more.type = 'button'; more.className = 'cp-more-btn';
      more.title = '更多：权限、推理强度、技能、问一下、后台…';
      more.innerHTML = `${icon('more', 16)}<span>更多</span><i class="cp-bdot"></i>`;
      more.addEventListener('click', e => {
        e.stopPropagation();
        const bar = rail.closest('.floating-input-bar');
        if (bar && bar.classList.contains('cp-tools-open')) { bar.classList.remove('cp-tools-open'); return; }
        togglePop('more', more);
      });
      const hint = doc.createElement('button');
      hint.type = 'button'; hint.className = 'cp-k-hint'; hint.textContent = 'Ctrl K 全部操作';
      hint.addEventListener('click', () => openPalette());
      const tuning = rail.querySelector('.composer-tuning-controls');
      rail.insertBefore(more, tuning ? tuning.nextSibling : rail.firstChild);
      const mic = rail.querySelector('.voice-button') || rail.querySelector('.floating-input-send');
      rail.insertBefore(hint, mic || null);
    });
  }

  // ---------- 卡片区：增量处理 ----------
  function sessionOf(id) { try { return typeof sessions !== 'undefined' && sessions.get ? sessions.get(id) : null; } catch { return null; } }
  function activeId() { try { return typeof activeSessionId !== 'undefined' ? activeSessionId : ''; } catch { return ''; } }
  const KIND_NAMES = { codeagent: 'CodeAgent', claude: 'Claude Code', codex: 'Codex', gemini: 'Antigravity', kimi: 'Kimi Code', deepseek: 'DeepSeek', 'deepseek-acp': 'DSH', qwen: 'Qwen Code' };
  const dirty = new Set();          // 待处理的卡片
  const overlayDirty = new Set();   // 顶层卡片增删过的卡片层（要重算问题列表）
  const userCache = new WeakMap();  // 卡片层 → 用户问题卡列表
  function userCards(ov) {
    let list = userCache.get(ov);
    if (!list || overlayDirty.has(ov)) {
      // 只数用户真正提的问题：系统提醒、团队消息这类折成一行的（data-notice-kind）不算。
      list = $$(':scope > .turn-card.user:not([data-notice-kind])', ov);
      userCache.set(ov, list);
      overlayDirty.delete(ov);
      stats.fullScans += 1;
    }
    return list;
  }
  function markAllDirty() {
    for (const ov of $$('.msg-overlay')) {
      overlayDirty.add(ov);
      for (const c of $$(':scope > .turn-card', ov)) dirty.add(c);
    }
  }
  const isOwn = n => n && n.nodeType === 1 && (/(^|\s)cp-/.test(n.className && n.className.baseVal === undefined ? n.className : '') || n.closest?.('.cp-auth, .cp-facts, .cp-end, .cp-fi'));
  function onMutations(list) {
    if (!isClean()) return;
    let any = false;
    for (const m of list) {
      if (m.type === 'childList' && [...m.addedNodes, ...m.removedNodes].every(n => n.nodeType !== 1 || isOwn(n))) continue;
      const target = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      if (!target) continue;
      if (target.classList && target.classList.contains('msg-overlay')) {
        overlayDirty.add(target);
        for (const n of m.addedNodes) if (n.nodeType === 1 && n.classList.contains('turn-card')) dirty.add(n);
        any = true;
        continue;
      }
      const card = target.closest('.turn-card');
      if (card) { dirty.add(card); any = true; }
    }
    if (any) scheduleRefresh();
  }
  function paintOverlayHead(ov) {
    const s = sessionOf(activeId());
    const qs = questionTexts().length;
    const title = s ? (s.title || '') : '';
    const kind = s ? (KIND_NAMES[s.kind] || s.kind || '') : '';
    const count = qCount(qs);
    const sub = qs ? (kind ? `${kind} · ${count}` : count) : kind;
    if (ov.dataset.cpTitle !== title) ov.dataset.cpTitle = title;
    if (ov.dataset.cpSub !== sub) ov.dataset.cpSub = sub;
    const any = qs > 0 || !!ov.querySelector(':scope > .turn-card.user');
    if (ov.classList.contains('cp-has-turns') !== any) ov.classList.toggle('cp-has-turns', any);
  }
  // 卡片放宽后左页边放不下悬停信息（32px 间距 + 170px）→ 这一层加 cp-tight（clean-paper.css 把悬停信息挪进卡片内）。
  // 每个卡片层各自算（分屏右侧也要）；标准档不加。
  function paintTight() {
    const widened = !!doc.documentElement.dataset.cardWidth;
    for (const o of $$('.msg-overlay')) {
      const tight = widened && o.clientWidth > 0 && (parseFloat(getComputedStyle(o).paddingLeft) || 0) < 202;
      if (o.classList.contains('cp-tight') !== tight) o.classList.toggle('cp-tight', tight);
      // 分屏窄栏：「工具 N 条」和悬停的「复制 / 引用 / 更多」一行放不下，操作条改放到这一行上方（398）。
      const style = getComputedStyle(o), inner = o.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
      const narrow = o.clientWidth > 0 && inner < 480;
      if (o.classList.contains('cp-narrow') !== narrow) o.classList.toggle('cp-narrow', narrow);
    }
  }
  // 本会话目录：文字只在问题列表变了时重画；当前项随滚动节流更新（二分查找，只读不写）
  let tocSig = '';
  function paintToc(ov) {
    const host = $('.session-workspace') || doc.body;
    let toc = $('#cp-toc');
    if (!toc) {
      toc = doc.createElement('nav');
      toc.id = 'cp-toc'; toc.className = 'cp-toc'; toc.hidden = true;
      toc.addEventListener('click', e => { const a = e.target.closest('[data-cp-q]'); if (a) scrollToQuestion(Number(a.dataset.cpQ)); });
      host.appendChild(toc);
      tocSig = '';
    }
    const texts = questionTexts();
    const sig = texts.length + '|' + texts.join('\u0001');
    if (pop && pop.key === 'toc' && pop.tocSig !== sig) {
      pop.tocSig = sig;
      pop.el.innerHTML = POPS.toc();
    }
    // 卡片宽度选了「宽」「铺满」：目录按它实际落的位置判断（挂在整个工作区上，中心 + 644px 起占 180px），
    // 必须整段落在主会话右页边里（分屏时不压到右侧会话）；标准档不变。
    let roomy = true;
    if (doc.documentElement.dataset.cardWidth) {
      const o = ov.getBoundingClientRect(), hr = host.getBoundingClientRect(), pr = parseFloat(getComputedStyle(ov).paddingRight) || 0;
      const left = hr.left + hr.width / 2 + (doc.documentElement.dataset.cardWidth === 'wide' ? 644 : 404);
      roomy = left >= o.right - pr && left + 180 <= o.right;
    }
    // 右页边放得下 180px 目录才显示（窄窗、分屏下收起，问题目录仍可从「更多」与 Ctrl+K 打开）
    const visible = !ov.classList.contains('hidden') && texts.length > 1 && ov.clientWidth >= 1168 && roomy;
    if (toc.hidden !== !visible) toc.hidden = !visible;
    if (!visible) return;
    if (sig !== tocSig) {
      tocSig = sig;
      toc.innerHTML = `<h5>${esc(t('本会话目录'))}</h5>` + texts.map((q, i) => `<a data-cp-q="${i}" title="${esc(q)}">${esc(q.length > 30 ? q.slice(0, 30) + '…' : q)}</a>`).join('');
    }
    markTocActive(ov);
  }
  function markTocActive(ov) {
    const toc = $('#cp-toc');
    if (!toc || toc.hidden) return;
    const users = userCards(ov);
    if (!users.length) return;
    stats.scrollUpdates += 1;
    const line = ov.scrollTop + 80;
    let lo = 0, hi = users.length - 1, cur = 0;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (users[mid].offsetTop <= line) { cur = mid; lo = mid + 1; } else hi = mid - 1; }
    if (ov.scrollTop + ov.clientHeight >= ov.scrollHeight - 4) cur = users.length - 1;
    const links = toc.children;
    const totalCount = Math.max(0, links.length - 1);
    const offset = Math.max(0, totalCount - users.length);
    const active = Math.min(totalCount - 1, offset + cur);
    for (let i = 1; i < links.length; i++) { const on = i - 1 === active; if (links[i].classList.contains('on') !== on) links[i].classList.toggle('on', on); }
  }
  const EXT_COLORS = { pptx: 'pptx', ppt: 'pptx', xlsx: 'xlsx', xls: 'xlsx', csv: 'xlsx', docx: 'docx', doc: 'docx', md: 'md', pdf: 'pdf' };
  function paintCardFiles(card) {
    for (const d of card.querySelectorAll('.turn-file')) {
      const sum = d.querySelector(':scope > summary.turn-file-chip');
      if (!sum) continue;
      const link = d.querySelector('a.rt-file-link[data-path]');
      const p = link ? link.dataset.path : '';
      if (!sum.querySelector(':scope > .cp-fi')) {
        const name = (p.split(/[\\/]/).pop() || sum.textContent || '').trim();
        const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1] || '';
        const fi = doc.createElement('span');
        fi.className = 'cp-fi'; fi.dataset.ext = EXT_COLORS[ext.toLowerCase()] || 'other';
        fi.textContent = (ext || 'FILE').toUpperCase().slice(0, 4);
        sum.insertBefore(fi, sum.firstChild);
      }
      if (p && !sum.querySelector(':scope > .cp-facts')) {
        const acts = doc.createElement('span');
        acts.className = 'cp-facts';
        acts.innerHTML = `<button type="button" data-cp-file="open">打开</button><button type="button" data-cp-file="preview">预览</button><button type="button" data-cp-file="folder" title="打开所在文件夹">${icon('folder', 15)}</button>`;
        acts.dataset.path = p;
        sum.appendChild(acts);
      }
    }
  }
  async function fileAction(kind, p) {
    try {
      if (kind === 'preview' && typeof openPathInHub === 'function') { await openPathInHub(p); return; }
      if (kind === 'folder') { await ipcRenderer.invoke('show-in-folder', p); return; }
      if (kind === 'open') {
        if (!(await require('./executable-path').confirmIfExecutable(p))) return;
        const err = await ipcRenderer.invoke('open-path', p);
        if (err && typeof showMessage === 'function') showMessage(t('打开失败：{0}', String(err)));
      }
    } catch (e) { if (typeof showMessage === 'function') showMessage(t('操作失败：{0}', String(e && e.message || e))); }
  }
  function onOverlayClick(e) {
    if (!isClean()) return;
    if (onAuthClick(e)) return;
    const f = e.target.closest('[data-cp-file]');
    if (f) { e.preventDefault(); e.stopPropagation(); void fileAction(f.dataset.cpFile, f.parentElement.dataset.path); return; }
    // 思考：清爽下折叠成一枚小标签，点标签展开 / 收起
    const tl = e.target.closest('.chat-progress-timeline');
    if (tl && (e.target === tl || tl.classList.contains('cp-folded'))) {
      const card = tl.closest('.turn-card');
      if (card) { card.classList.toggle('cp-think-open'); dirty.add(card); scheduleRefresh(); e.preventDefault(); e.stopPropagation(); }
    }
  }
  // 每轮结尾：完成写「本轮完成 · 用时」（用时取卡头完成标里的时长），中断 / 出错也给终态分隔（审查 S4）
  function durationText(raw) {
    const s = String(raw || '').trim();
    let m = s.match(/^(\d+):(\d{2}):(\d{2})$/);
    if (m) return t('{0} 小时 {1} 分', +m[1], m[2]);
    m = s.match(/^(\d+):(\d{2})$/);
    if (m) return t('{0} 分 {1} 秒', +m[1], m[2]);
    m = s.match(/^([\d.]+)\s*s$/i);
    if (m) return t('{0} 秒', Math.round(+m[1]));
    return s;
  }
  function paintCardEnd(card) {
    const foot = card.querySelector('.turn-foot-meta');
    if (!foot) return;
    const chip = card.querySelector('.turn-done-chip');
    let end = foot.querySelector(':scope > .cp-end');
    let text = '', tone = 'ok';
    if (chip && chip.classList.contains('completed')) {
      const dur = durationText((chip.textContent.split('·')[1] || '').trim());
      text = dur ? t('本轮完成 · 用时 {0}', dur) : t('本轮完成');
    } else if (chip && chip.classList.contains('interrupted')) { text = t('本轮已中断'); tone = 'warn'; }
    else if (chip && chip.classList.contains('failed')) { text = t('本轮出错'); tone = 'err'; }
    if (!text) { if (end) end.remove(); if (foot.classList.contains('cp-done')) foot.classList.remove('cp-done'); return; }
    if (!end) { end = doc.createElement('span'); end.className = 'cp-end'; foot.insertBefore(end, foot.firstChild); }
    if (!foot.classList.contains('cp-done')) foot.classList.add('cp-done');
    const sig = tone + '|' + text;
    if (end.dataset.text !== sig) { end.dataset.text = sig; end.dataset.tone = tone; end.innerHTML = `${icon(tone === 'ok' ? 'check' : 'more', 13)}<span>${esc(text)}</span>`; }
  }
  function paintCardThinking(card) {
    const label = t('思考');
    for (const tl of card.querySelectorAll('.chat-progress-timeline')) {
      if (tl.dataset.cpLabel !== label) tl.dataset.cpLabel = label;
      const fold = !card.classList.contains('cp-think-open');
      if (tl.classList.contains('cp-folded') !== fold) tl.classList.toggle('cp-folded', fold);
    }
  }
  function paintCard(card) {
    if (!card.isConnected) return;
    stats.cardPaints += 1;
    paintCardFiles(card);
    if (card.classList.contains('assistant')) { paintCardEnd(card); paintCardThinking(card); }
    // 原位重画会清掉 <details> 上算好的位置变量、又把 open 恢复回来（不再触发 toggle）：补算一次（审查 r2 P1）
    const tp = card.querySelector('.turn-head details.chat-process[open]');
    if (tp && isClean()) placeToolPop(tp);
  }

  // ---------- 状态：上下文、资源告警、后台小点 ----------
  function alertText() {
    const hi = $$('#hub-system-footer .strip-resource-high');
    if (!hi.length) return '';
    return hi.map(n => (n.querySelector('.strip-label')?.textContent || '').trim() + ' ' + (n.querySelector('b')?.textContent || '').trim()).filter(Boolean).slice(0, 2).join(' · ');
  }
  function paintStatus(bar) {
    // 上下文占用：取输入框上下文环的已用百分比（--composer-ctx-pct；环旁数字是「剩余」，不能直接用，审查 S1）；
    // 该后端拿不到数据（环隐藏或「未知」）就不显示
    const budget = bar && bar.querySelector('.composer-context-budget');
    const ring = budget && budget.querySelector('.composer-ctx');
    const used = budget && !budget.hidden && ring && !ring.hidden ? parseFloat(ring.style.getPropertyValue('--composer-ctx-pct')) : NaN;
    const ctx = $('#cp-ctx');
    if (ctx) {
      const ok = Number.isFinite(used);
      if (ctx.hidden !== !ok) ctx.hidden = !ok;
      const pct = ok ? Math.max(0, Math.min(100, Math.round(used))) : 0;
      const label = ok ? pct + '%' : '';
      const b = ctx.querySelector('b');
      if (b.textContent !== label) b.textContent = label;
      const w = pct + '%';
      const bar2 = ctx.querySelector('.cp-meter i');
      if (bar2.style.width !== w) bar2.style.width = w;
      if (ctx.classList.contains('warn') !== (ok && pct >= 80)) ctx.classList.toggle('warn', ok && pct >= 80);
      if (budget && budget.title && ctx.title !== budget.title) ctx.title = budget.title;
    }
    const a = $('#cp-alert');
    if (a) {
      const txt = alertText();
      if (a.hidden !== !txt) a.hidden = !txt;
      const span = a.querySelector('span');
      if (span.textContent !== txt) span.textContent = txt;
      const tip = txt ? '资源占用超过阈值，点开查看' : '';
      if (a.title !== tip) a.title = tip;
    }
    // 疑似卡住：状态行里出现「点这里看后台」时，「更多」上亮一个小点
    if (bar) {
      const stuck = !!bar.querySelector('.composer-status-action[data-action-kind="channel-open-backstage"]:not([hidden])');
      if (bar.classList.contains('cp-stuck') !== stuck) bar.classList.toggle('cp-stuck', stuck);
    }
  }

  // ---------- 授权放进对话流（三层轻提示第 3 层） ----------
  // CodeAgent 等引擎的授权原本是贴着输入框的一行（.native-quiet-request），没有输入项的授权面板（form.codex-native-request）同理。
  // 清爽下在所属那一轮的回答里画一张浅橙卡，按钮就是点原按钮（回复、出错提示都走原逻辑）；原来那一行收起。
  // 需要填写内容的（提问、填表）仍留在输入框上方原位。
  const PATH_RE = /\s([A-Za-z]:[\\/].*|\/.*|~[\\/].*)$/;
  const isFold = b => /\bnative-(?:card|strip)-fold\b/.test(String(b.className || ''));
  function authRequests(bar) {
    if (!bar) return [];
    return $$('.native-quiet-request, form.codex-native-request', bar)
      .filter(f => !f.querySelector('input:not([type=hidden]), textarea, select') && !f.closest('[hidden]') && $$('button', f).some(b => !isFold(b)));
  }
  function authModel(f) {
    const id = f.dataset.requestId || '';
    let what = '', path = '';
    if (f.classList.contains('native-quiet-request')) {
      const q = (f.querySelector('.native-quiet-question')?.textContent || '').trim().replace(/^允许\s*/, '').replace(/[？?]$/, '');
      const parts = q.split('：');
      what = parts[0]; path = parts.slice(1).join('：');
      const m = !path && what.match(PATH_RE);
      if (m) { path = m[1]; what = what.slice(0, m.index).trim(); }
    } else {
      what = (f.querySelector('strong, h4')?.textContent || '').trim() || t('操作');
      path = (f.querySelector('pre, code')?.textContent || '').trim().split(/\r?\n/)[0];
    }
    const buttons = $$('button', f).filter(b => !isFold(b)).map((b, i) => {
      const text = (b.textContent || '').trim();
      return { i, label: text === '允许' ? t('允许一次') : text, kind: b.dataset.kind || '', disabled: !!b.disabled };
    });
    const error = (f.querySelector('.native-strip-error, .codex-native-error')?.textContent || '').trim();
    return { id, what, path, buttons, error };
  }
  function lastAssistantContent(ov) {
    for (let n = ov.lastElementChild; n; n = n.previousElementSibling) {
      if (n.classList.contains('turn-card') && n.classList.contains('assistant')) return n.querySelector('.turn-content');
    }
    return null;
  }
  function paintAuth(ov, bar) {
    const forms = authRequests(bar);
    const host = forms.length ? lastAssistantContent(ov) : null;
    // 画进对话流的授权，原来那一行打上标记收起（只在清爽下、且确实画进了对话流时）
    for (const f of bar ? bar.querySelectorAll('.cp-proxied') : []) if (!host || !forms.includes(f)) f.classList.remove('cp-proxied');
    if (host) for (const f of forms) if (!f.classList.contains('cp-proxied')) f.classList.add('cp-proxied');
    const want = host ? forms.map(authModel) : [];
    for (const card of ov.querySelectorAll('.cp-auth')) {
      if (!want.some(w => w.id === card.dataset.requestId) || card.parentElement !== host) card.remove();
    }
    const s = sessionOf(activeId());
    const kind = s ? (KIND_NAMES[s.kind] || s.kind || 'AI') : 'AI';
    want.forEach(m => {
      let card = $$(':scope > .cp-auth', host).find(c => c.dataset.requestId === m.id);
      const sig = JSON.stringify(m) + kind;
      if (card && card.dataset.sig === sig) return;
      if (!card) { card = doc.createElement('div'); card.className = 'cp-auth'; card.dataset.requestId = m.id; host.appendChild(card); }
      card.dataset.sig = sig;
      const primary = b => b.kind === 'allow_once' || (!b.kind && b.i === 0);
      const quiet = b => /^reject/.test(b.kind) || /^(拒绝|取消|跳过)$/.test(b.label);
      const btns = m.buttons.map(b => `<button type="button" class="cp-auth-b${primary(b) ? ' pri' : quiet(b) ? ' ghost' : ''}" data-cp-auth="${b.i}"${b.disabled ? ' disabled' : ''}>${esc(b.label)}</button>`).join('');
      card.innerHTML = `<div class="cp-auth-h">${icon('shield', 15)}<span>${esc(t('需要授权'))} · ${esc(m.what)}</span></div>`
        + `<div class="cp-auth-w">${esc(t('{0} 请求执行这项操作，确认后继续本轮任务。', kind))}</div>`
        + (m.path ? `<div class="cp-auth-p">${esc(m.path)}</div>` : '')
        + `<div class="cp-auth-bs">${btns}</div>`
        + (m.error ? `<div class="cp-auth-e">${esc(m.error)}</div>` : '');
    });
    if (bar) {
      if (bar.classList.contains('cp-auth-inflow') !== want.length > 0) bar.classList.toggle('cp-auth-inflow', want.length > 0);
      paintAuthStatus(bar, want.length);
    }
  }
  function paintAuthStatus(bar, n) {
    const st = bar.querySelector('.composer-status');
    if (!st) return;
    let span = st.querySelector('.cp-status-auth');
    if (!n) { if (span) span.remove(); return; }
    if (!span) {
      span = doc.createElement('span'); span.className = 'cp-status-auth';
      const txt = st.querySelector('.composer-status-text');
      if (txt) txt.after(span); else st.appendChild(span);
    }
    const text = t('等待确认 · 对话中有 {0} 项授权待处理', n);
    if (span.textContent !== text) span.textContent = text;
  }
  function onAuthClick(e) {
    const b = e.target.closest('[data-cp-auth]');
    if (!b) return false;
    const card = b.closest('.cp-auth');
    const form = authRequests(activeBar()).find(f => (f.dataset.requestId || '') === card.dataset.requestId);
    const target = form ? $$('button', form).filter(x => !isFold(x))[Number(b.dataset.cpAuth)] : null;
    e.preventDefault(); e.stopPropagation();
    if (target) { $$('button', card).forEach(x => { x.disabled = true; }); target.click(); setTimeout(tick, 50); }
    return true;
  }

  // ---------- 输入框工具行里的长提示（草稿没存下、排队提示等）：收成状态行末尾一个小点 ----------
  const NOTE_SEL = '.native-draft-error, .composer-queued-note';
  function railNotes(bar) {
    if (!bar) return [];
    return $$(NOTE_SEL, bar).filter(n => !n.hidden && n.style.display !== 'none' && (n.textContent || '').trim());
  }
  function noteText(n) { return ((n.querySelector('.native-draft-error-text') || n).textContent || '').trim(); }
  function paintNotes(bar) {
    if (pop?.key === 'notes' && (pop.bar !== bar || !pop.anchor.isConnected)) closeAll();
    if (!bar) return;
    const st = bar.querySelector('.composer-status');
    if (!st) return;
    const notes = railNotes(bar);
    if (pop?.key === 'notes') {
      if (!notes.length) closeAll();
      else {
        const html = POPS.notes(notes);
        if (pop.html !== html) {
          pop.html = html;
          pop.el.innerHTML = html;
          place(pop.el, pop.anchor);
        }
      }
    }
    let dot = st.querySelector('.cp-note-dot');
    if (!notes.length) { if (dot) dot.remove(); return; }
    if (!dot) {
      dot = doc.createElement('button');
      dot.type = 'button'; dot.className = 'cp-note-dot';
      dot.innerHTML = '<i></i>';
      dot.addEventListener('click', e => { e.stopPropagation(); togglePop('notes', dot); });
      st.appendChild(dot);
    }
    const title = notes.map(noteText).join('\n');
    if (dot.title !== title) dot.title = title;
  }

  // ---------- 会话栏：页签行（会话 / 助理、目录 / 时间）收进标题旁的「⋯」；全部 N 个会话 ----------
  function ensureSidebarMenu() {
    const row = $('#session-sidebar .sidebar-head-row');
    if (!row || $('#cp-side-more')) return;
    const b = doc.createElement('button');
    b.type = 'button'; b.id = 'cp-side-more'; b.className = 'cp-side-more';
    b.title = t('会话列表：会话 / 助理、排列方式');
    b.innerHTML = icon('more', 16);
    b.addEventListener('click', e => { e.stopPropagation(); togglePop('side', b); });
    row.appendChild(b);
  }
  function paintSidebar() {
    const list = $('#session-list');
    if (!list) return;
    let all = $('#cp-all-sessions');
    if (!all) {
      all = doc.createElement('button');
      all.type = 'button'; all.id = 'cp-all-sessions'; all.className = 'cp-all-sessions';
      all.addEventListener('click', () => { window.__unifiedSearch?.open(); });
      list.insertAdjacentElement('afterend', all);
    }
    let n = 0;
    try { n = typeof sessions !== 'undefined' ? sessions.size : 0; } catch { /* 无 */ }
    const text = t('全部 {0} 个会话 ›', n);
    if (all.textContent !== text) all.textContent = text;
  }

  // ---------- Ctrl+K 指令面板 ----------
  let pal = null, palItems = [], palShown = [], palSel = 0;
  function closePalette() { if (pal) { pal.remove(); pal = null; } palItems = []; palShown = []; }
  function buildPaletteItems() {
    const it = [];
    const add = (g, ico, label, note, run, keys) => it.push({ g, ico, label, note: note || '', run, keys: keys || '' });
    const bar = activeBar();
    const sid = activeId();
    const moreClick = id => () => runMore(id);
    const cmd = id => style.PALETTE_COMMANDS.find(x => x.id === id) || {};
    if (sid && bar) {
      const entries = moreEntries(bar);
      const has = new Set(entries.map(e => e.id));
      const model = bar.querySelector('.composer-model');
      if (model && model.getClientRects().length) add('当前会话', 'spark', cmd('switch-model').label, (model.textContent || '').trim(), () => setTimeout(() => model.click(), 0));
      if (has.has('ask')) add('当前会话', 'ask', cmd('ask').label, cmd('ask').note, moreClick('ask'));
      if (has.has('backstage')) add('当前会话', 'term', cmd('backstage').label, cmd('backstage').note, moreClick('backstage'));
      add('当前会话', 'list', cmd('toc').label, qCount(questionTexts().length), () => setTimeout(() => togglePop('toc', bar.querySelector('.cp-more-btn') || $('#cp-menu-btn')), 0));
      if (has.has('skills')) add('当前会话', 'skill', cmd('skills').label, cmd('skills').note, moreClick('skills'), '/');
      if (has.has('thinking')) add('当前会话', 'brain', cmd('thinking').label, moreRight({ id: 'thinking', selector: '.composer-thinking' }, bar), moreClick('thinking'));
      if (has.has('permission')) add('当前会话', 'shield', cmd('permission').label, moreRight({ id: 'permission', selector: '.composer-permission' }, bar), moreClick('permission'));
      if (has.has('answers-only')) add('当前会话', 'eye', cmd('answers-only').label, '', moreClick('answers-only'));
      for (const e of entries) {
        if (['ask', 'backstage', 'skills', 'thinking', 'permission', 'answers-only'].includes(e.id)) continue;
        add('当前会话', e.icon || 'grid', e.label, moreRight(e, bar), moreClick(e.id));
      }
      add('当前会话', 'swap', cmd('fork').label, '', () => doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true, bubbles: true })), cmd('fork').keys);
    }
    add('协作', 'team', cmd('team').label, cmd('team').note, () => { const m = $('#btn-new-more') || $('#btn-new'); if (m) m.click(); setTimeout(() => { const g = $('#launch-intent-group'); if (g) g.click(); }, 60); });
    add('会话', 'plus', cmd('new-session').label, '', () => { const b = $('#btn-new'); if (b) b.click(); }, cmd('new-session').keys);
    add('会话', 'search', cmd('search-history').label, cmd('search-history').note, () => { window.__unifiedSearch?.open(); }, cmd('search-history').keys);
    try {
      const rows = $$('#session-list .session-item').map(n => n.dataset.sessionId || n.dataset.id).filter(Boolean);
      const ids = rows.length ? [...new Set(rows)] : (typeof sessions !== 'undefined' ? [...sessions.keys()] : []);
      ids.slice(0, 40).forEach(id => { const s = sessionOf(id); if (s) add('会话', 'chat', t('切换到：{0}', s.title || s.kind || id), KIND_NAMES[s.kind] || s.kind || '', () => { if (typeof selectSession === 'function') selectSession(id); }); });
    } catch { /* 无 */ }
    functionEntries().forEach(e => add(e.group === 'rail' ? '功能页' : '帮助', e.icon, labelOf(e), '', () => runFunction(e.id)));
    add('视图', 'grid', cmd('view-classic').label, '改版前的界面', () => setStyle('classic'), 'Ctrl Shift L');
    const single = $('.session-layout-button[data-session-layout="single"]');
    const two = $('.session-layout-button[data-session-layout="two"]');
    if (two) add('视图', 'split', cmd('split').label, '', () => two.click());
    if (single) add('视图', 'grid', cmd('single').label, '', () => single.click());
    if ($('#btn-session-immersive')) add('视图', 'full', cmd('fullscreen').label, '', () => $('#btn-session-immersive').click());
    return it;
  }
  // 输入了字时追加：功能与设置（与经典 Ctrl+K 同源的功能索引）、最近文件（审查 S5）
  function searchExtras(q) {
    const out = [];
    if (!q) return out;
    try {
      const fs = require('./feature-search.js');
      const notify = msg => { if (typeof showMessage === 'function') showMessage(msg); };
      fs.availableResults(doc, window, fs.searchFeatures(q, undefined, { limit: 6 })).forEach(({ item, mode }) => out.push({ g: '功能与设置', ico: 'gear', label: item.name,
        note: mode === 'enable' ? item.where + ' · 未开启' : item.where, run: () => { void fs.runFeature(item, { document: doc, window, showMessage: notify }); }, keys: '' }));
    } catch { /* 功能索引不可用就只用本地清单 */ }
    try {
      if (typeof previewPanel !== 'undefined' && typeof previewPanel.getRecentFiles === 'function' && typeof window.openPreviewPanel === 'function') {
        (previewPanel.getRecentFiles() || []).filter(f => f && f.path && fuzzy(q, (f.name || '') + ' ' + f.path)).slice(0, 5)
          .forEach(f => out.push({ g: '最近文件', ico: 'doc', label: f.name || f.path, note: require('./filelib-format').recentFolder(f.path), fullPath: f.path, run: () => window.openPreviewPanel(f.path, { preview: true }), keys: '' }));
      }
    } catch { /* 无 */ }
    return out;
  }
  function openPalette() {
    closeAll();
    palItems = buildPaletteItems();
    pal = doc.createElement('div');
    pal.id = 'cp-pal'; pal.className = 'cp-pal-wrap';
    pal.innerHTML = `<div class="cp-pal-scrim"></div><div class="cp-pal" role="dialog" aria-label="全部操作"><div class="cp-pal-in">${icon('search', 18)}<input type="text" spellcheck="false" placeholder="搜索操作、会话、功能页，例如：后台、模型、组队"><kbd>Esc</kbd></div><div class="cp-pal-l"></div><div class="cp-pal-ft"><span><kbd>↑</kbd><kbd>↓</kbd> 选择</span><span><kbd>Enter</kbd> 执行</span><span><kbd>Esc</kbd> 关闭</span><span class="cp-sp"></span><span class="cp-pal-n"></span></div></div>`;
    doc.body.appendChild(pal);
    const input = pal.querySelector('input');
    pal.querySelector('.cp-pal-scrim').addEventListener('mousedown', closePalette);
    input.addEventListener('input', () => { palSel = 0; paintPalette(input.value); });
    pal.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePalette(); }
    });
    input.addEventListener('keydown', e => {
      const n = palShown.length;
      if (e.key === 'ArrowDown') { e.preventDefault(); palSel = Math.min(n - 1, palSel + 1); markSel(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); palSel = Math.max(0, palSel - 1); markSel(); }
      else if (e.key === 'Enter') { e.preventDefault(); runPal(palSel); }
    });
    pal.querySelector('.cp-pal-l').addEventListener('click', e => { const b = e.target.closest('.cp-pal-i'); if (b) runPal(Number(b.dataset.i)); });
    palSel = 0; paintPalette('');
    setTimeout(() => input.focus(), 0);
  }
  function fuzzy(q, s) { q = q.toLowerCase(); s = String(s || '').toLowerCase(); if (s.includes(q)) return true; let i = 0; for (const ch of s) { if (ch === q[i]) i++; if (i === q.length) return true; } return false; }
  function paintPalette(q) {
    if (!pal) return;
    q = (q || '').trim();
    palShown = q ? searchExtras(q).concat(palItems.filter(x => fuzzy(q, x.g + ' ' + x.label + ' ' + x.note))) : palItems;
    const l = pal.querySelector('.cp-pal-l');
    let h = '', g = '';
    palShown.forEach((x, i) => {
      if (x.g !== g) { g = x.g; h += `<div class="cp-pal-g">${esc(g)}</div>`; }
      h += `<button type="button" class="cp-pal-i${i === palSel ? ' sel' : ''}" data-i="${i}"${x.fullPath ? ` title="${esc(x.fullPath)}"` : ''}>${icon(x.ico, 16)}<span class="cp-pal-t">${esc(x.label)}</span><span class="cp-pal-d">${esc(x.note)}</span>${x.keys ? `<span class="cp-pal-k">${x.keys.split(' ').map(k => `<kbd>${esc(k)}</kbd>`).join('')}</span>` : ''}</button>`;
    });
    l.innerHTML = h || '<div class="cp-pal-none">没有匹配的操作</div>';
    pal.querySelector('.cp-pal-n').textContent = t('共 {0} 项操作', palShown.length);
  }
  function markSel() { if (!pal) return; $$('.cp-pal-i', pal).forEach((b, i) => { b.classList.toggle('sel', i === palSel); if (i === palSel) b.scrollIntoView({ block: 'nearest' }); }); }
  function runPal(i) { const x = palShown[i]; closePalette(); if (x && typeof x.run === 'function') { try { x.run(); } catch (e) { console.warn('[clean-paper] 指令失败', e && e.message); } } }

  // 快捷键：Ctrl+Shift+L 两种视图互切（两种视图都可用；长按不反复切、弹窗开着不切）；清爽下 Ctrl+K 打开本面板（经典仍是原来的面板）。
  try { modalGuard = require('./modal-layer-guard.js').isBlockingModalOpen; } catch { modalGuard = null; }
  window.addEventListener('keydown', e => {
    const k = (e.key || '').toLowerCase();
    if (e.ctrlKey && e.shiftKey && !e.altKey && (k === 'l' || e.code === 'KeyL')) {
      if (modalGuard && modalGuard(doc)) return;   // 弹窗开着：不切、也不吞键，交给弹窗自己处理
      e.preventDefault(); e.stopPropagation();
      if (e.repeat) return;
      setStyle(current === 'clean' ? 'classic' : 'clean');
      return;
    }
    if (!isClean()) return;
    if (e.ctrlKey && !e.shiftKey && !e.altKey && (k === 'k' || e.code === 'KeyK')) {
      if (!pal && modalGuard && modalGuard(doc)) return;   // 弹窗开着不叠开指令面板
      e.preventDefault(); e.stopPropagation();
      if (e.repeat) return;
      if (pal) closePalette(); else openPalette();
    }
  }, true);

  // ---------- 刷新 ----------
  let raf = 0;
  function scheduleRefresh() { if (raf) return; raf = requestAnimationFrame(() => { raf = 0; refresh(); }); }
  // 把已经发生、还没画的卡片变动立刻画完（加载更早记录量高度之前调）。
  function settle() {
    if (!isClean() || !observer) return;
    watchOverlays(); // 刚打开的分屏可能还没登记
    onMutations(observer.takeRecords());
    if (!raf && !dirty.size && !overlayDirty.size) return;
    cancelAnimationFrame(raf); raf = 0; refresh();
  }
  // 卡片层：只画变动过的卡片
  function refresh() {
    if (!isClean()) return;
    const t0 = performance.now();
    for (const card of dirty) paintCard(card);
    dirty.clear();
    const ov = $('#msg-overlay');
    if (ov) { paintOverlayHead(ov); paintAuth(ov, activeBar()); paintToc(ov); }
    paintTight();
    // 问题列表只有主卡片层用；分屏右侧等其他卡片层的标记在这里清掉，免得空闲时每拍都刷、并长期引用已拆掉的节点
    for (const o of overlayDirty) if (o !== ov) overlayDirty.delete(o);
    stats.refreshes += 1; stats.refreshMs += performance.now() - t0;
  }
  // 外框与输入框：每 500ms 看一眼（窗口不可见时停表）；只写有变化的部分
  const seenOverlays = new WeakSet();   // 已挂过点击 / 滚动监听的卡片层（监听只挂一次）
  let observed = new WeakSet();         // 当前观察器在看的卡片层（停表时随观察器一起清空）
  let observer = null;
  function watchOverlays() {
    for (const ov of $$('.msg-overlay')) {
      if (observer && !observed.has(ov)) {
        observed.add(ov);
        observer.observe(ov, { childList: true, subtree: true });
        overlayDirty.add(ov);
        for (const c of ov.querySelectorAll(':scope > .turn-card')) dirty.add(c);
      }
      if (seenOverlays.has(ov)) continue;
      seenOverlays.add(ov);
      ov.addEventListener('click', onOverlayClick, true);
      if (ov.id === 'msg-overlay') {
        let last = 0, timer = 0;
        ov.addEventListener('scroll', () => {
          if (!isClean()) return;
          const now = performance.now();
          if (now - last >= 120) { last = now; markTocActive(ov); return; }
          clearTimeout(timer); timer = setTimeout(() => { last = performance.now(); markTocActive(ov); }, 130);
        }, { passive: true });
      }
    }
  }
  // 只在清爽下跑：观察器与 500ms 定时器（窗口不可见时也停）；经典下两者都不存在
  let loop = null;
  let bodyClassObserver = null;
  function startLoop() {
    if (!observer) { observer = new MutationObserver(onMutations); observed = new WeakSet(); watchOverlays(); }
    if (!bodyClassObserver && doc.body) {
      bodyClassObserver = new MutationObserver(() => { if (isClean()) paintBackButton(); });
      bodyClassObserver.observe(doc.body, { attributes: true, attributeFilter: ['class'] });
    }
    if (!loop) {
      try { loop = require('./visible-interval.js').visibleInterval(tick, 500, { doc, label: 'clean-paper' }); }
      catch { const id = setInterval(tick, 500); loop = { dispose: () => clearInterval(id) }; }
    }
  }
  function stopLoop() {
    if (observer) { observer.disconnect(); observer = null; observed = new WeakSet(); }
    if (bodyClassObserver) { bodyClassObserver.disconnect(); bodyClassObserver = null; }
    if (loop) { loop.dispose(); loop = null; }
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
  }
  function tick() {
    if (!isClean()) return;
    ensureToggle();
    ensureCleanParts();
    ensureComposerParts();
    ensureSidebarMenu();
    watchOverlays();
    const bar = activeBar();
    const ov = $('#msg-overlay');
    // 目录随卡片层宽度显隐（进出分屏、改窗口宽度时卡片不一定有变动，这里每拍核一次；文字没变不重画）
    if (ov) { paintOverlayHead(ov); paintAuth(ov, bar); paintToc(ov); }
    paintTight();
    paintNotes(bar);
    paintStatus(bar);
    paintBackButton();
    paintSidebar();
    if (dirty.size || overlayDirty.size) scheduleRefresh();
  }
  function init() {
    // 开关只在启动时放一次；标题栏还没渲染出来时短暂重试（最多约 10 秒），之后不再轮询
    let tries = 0;
    (function placeToggle() { ensureToggle(); if (!$('#cp-view-toggle') && ++tries < 40) setTimeout(placeToggle, 250); })();
    try { i18n.onLanguageChange(() => { tocSig = ''; if (isClean()) { $$('.cp-auth').forEach(n => { n.dataset.sig = ''; }); markAllDirty(); tick(); } }); } catch { /* 无 */ }
    void boot();
  }
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', init); else init();

  // 自检用：清爽注入的节点 / 类 / 属性还剩几处（切回经典后应为 0；只认本功能自己的名字，不碰别的 cp- 前缀样式）
  function residue() {
    const sel = [INJECTED, ...CLASSES.map(c => '.' + c), ...ATTRS.map(a => '[' + a + ']')].join(', ');
    return $$(sel).filter(n => !n.closest('#cp-view-toggle')).map(n => n.id || String(n.className)).slice(0, 20);
  }
  window.__hubCardViewStyle = { settle, residue, get: () => current, set: setStyle, apply, openPalette, functionEntries, moreEntries: () => moreEntries(activeBar()), buildPaletteItems, refresh: () => { if (!isClean()) return; markAllDirty(); tick(); refresh(); }, stats };
})();
