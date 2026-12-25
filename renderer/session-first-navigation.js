'use strict';

function installSessionFirstNavigation(doc = globalThis.document) {
  const app = doc?.getElementById('app-container');
  const trigger = doc?.getElementById('rail-edge-trigger');
  const pin = doc?.getElementById('rail-pin');
  const toggle = doc?.getElementById('btn-toggle-navigation');
  const rail = doc?.getElementById('scene-rail');
  if (!app || !trigger || !pin || !rail || app.dataset.navigationInstalled) return;
  app.dataset.navigationInstalled = 'true';
  require('./navigation-artwork').installNavigationArtwork(doc);
  const win = doc.defaultView;
  let storage;
  try { storage = win.localStorage; } catch {}
  const key = 'hub.navigationExpanded';
  let pinned = true, preview = false, inside = false, suppressed = false, returningFocus = false, closeTimer = null;
  try { pinned = storage?.getItem(key) !== 'false'; } catch {}
  const clearClose = () => { win.clearTimeout(closeTimer); closeTimer = null; };
  const root = doc.documentElement;
  const render = () => {
    const open = pinned || preview;
    const wasOpen = !app.classList.contains('rail-hidden');
    app.classList.toggle('rail-pinned', pinned);
    app.classList.toggle('rail-preview', !pinned && preview);
    app.classList.toggle('rail-hidden', !open);
    // The rail-slot rules read these mirrors on <html>. Asking
    // `:root:has(.app-container:not(.rail-pinned))` instead made the browser
    // restyle the root for every node inserted anywhere: ~400 times per session
    // switch (2026-10-14).
    root.classList.add('hub-app');
    root.classList.toggle('hub-rail-unpinned', !pinned);
    root.classList.toggle('hub-rail-preview', !pinned && preview);
    root.classList.toggle('hub-rail-hidden', !open);
    rail.setAttribute('aria-hidden', String(!open));
    rail.inert = !open;
    pin.setAttribute('aria-pressed', String(pinned));
    pin.setAttribute('aria-label', pinned ? '取消固定并收起导航' : '固定功能导航');
    pin.title = pinned ? '取消固定并收起导航' : '固定功能导航';
    toggle?.setAttribute('aria-expanded', String(open));
    toggle?.setAttribute('aria-label', open ? '隐藏功能导航' : '显示并固定功能导航');
    if (toggle) toggle.title = open ? '隐藏功能导航' : '显示并固定功能导航';
    trigger.setAttribute('aria-expanded', String(open));
    if (wasOpen !== open) doc.dispatchEvent(new win.Event('hub:navigation-layout'));
  };
  // 收起导航后的找回（Issue #159，2026-12-06：「菜单栏被隐藏之后，很难找到再次打开的方式」）：
  // 只靠窗口最左边一条 3px 的淡线，同事看不出来。现在收起时第一次给一行轻提示（只出一次，8 秒自动消失），
  // 写清三种找回方式；另加快捷键 Ctrl+Shift+M 和命令面板（Ctrl+K）里的「显示 / 隐藏功能导航」。
  const HINT_KEY = 'hub.navigationHideHintShown';
  const showHideHint = () => {
    try { if (storage?.getItem(HINT_KEY) === '1') return; storage?.setItem(HINT_KEY, '1'); } catch { return; }
    if (typeof doc.createElement !== 'function' || !doc.body) return;
    const hint = doc.createElement('div');
    hint.className = 'rail-hide-hint';
    hint.setAttribute('role', 'status');
    hint.textContent = '功能导航已收起：鼠标移到窗口最左边会出现，点那条竖线可固定；也可以按 Ctrl+Shift+M。';
    const ok = doc.createElement('button');
    ok.type = 'button'; ok.className = 'rail-hide-hint-ok'; ok.textContent = '知道了';
    const close = () => { win.clearTimeout(timer); hint.remove?.(); };
    ok.addEventListener('click', close);
    hint.appendChild(ok);
    doc.body.appendChild(hint);
    const timer = win.setTimeout(close, 8000);
  };
  const setPinned = (value, { byUser = false } = {}) => {
    clearClose(); pinned = value; preview = false; suppressed = !value && inside;
    try { storage?.setItem(key, String(value)); } catch {}
    render();
    if (!value && byUser) showHideHint();
  };
  // 供全局快捷键 Ctrl+Shift+M（renderer/keyboard-shortcuts.js，捕获阶段，与其他全局快捷键同口径）与命令面板调用：显示并固定 / 收起。
  doc.hubNavigation = { toggle: () => setPinned(!(pinned || preview), { byUser: true }), isOpen: () => pinned || preview };
  const showPreview = () => {
    clearClose();
    if (!pinned && !suppressed) { preview = true; render(); }
  };
  // 悬停时序（2026-12-06）：鼠标只是从窗口左缘掠过时不弹出导航——在左缘停 120ms 才展开（离开即取消）；
  // 点击、键盘聚焦仍立即展开。收起宽限从 180ms 放到 280ms，从导航移去分组展开条或弹层时不会半路收起。
  const OPEN_INTENT_MS = 120, CLOSE_DELAY_MS = 280;
  let openTimer = null;
  const clearOpen = () => { win.clearTimeout(openTimer); openTimer = null; };
  const scheduleClose = () => {
    clearClose();
    if (pinned || !preview) return;
    closeTimer = win.setTimeout(() => {
      closeTimer = null;
      const keyboardFocus = rail.contains(doc.activeElement) && doc.activeElement.matches(':focus-visible');
      const popoverOpen = [...rail.querySelectorAll('#theme-menu,#options-menu')]
        .some(el => win.getComputedStyle(el).display !== 'none');
      // 分组 dock 是 fixed 的，浮在 rail 外面；它开着的时候 rail 不能收，否则手指刚伸过去入口就没了。
      const groupOpen = !!rail.querySelector('.rail-group-menu:not([hidden]), #btn-hub-more[aria-expanded="true"], #rail-me[aria-expanded="true"]');
      if (inside || keyboardFocus || popoverOpen || groupOpen || rail.classList.contains('rail-editing')) return;
      preview = false; render();
    }, CLOSE_DELAY_MS);
  };
  render();
  trigger.addEventListener('pointerenter', () => {
    inside = true; clearClose(); clearOpen();
    openTimer = win.setTimeout(() => { openTimer = null; if (inside) showPreview(); }, OPEN_INTENT_MS);
  });
  trigger.addEventListener('pointerleave', () => { inside = false; clearOpen(); scheduleClose(); });
  trigger.addEventListener('focus', () => {
    if (returningFocus) return;
    suppressed = false; showPreview();
    if (trigger.matches(':focus-visible')) pin.focus({ preventScroll:true });
  });
  trigger.addEventListener('click', () => { clearOpen(); setPinned(true); });
  rail.addEventListener('pointerenter', () => { inside = true; clearClose(); });
  rail.addEventListener('pointerleave', () => { inside = false; scheduleClose(); });
  rail.addEventListener('focusout', scheduleClose);
  trigger.addEventListener('blur', scheduleClose);
  pin.addEventListener('click', () => setPinned(!pinned, { byUser: true }));
  toggle?.addEventListener('click', () => setPinned(!(pinned || preview), { byUser: true }));
  doc.addEventListener('pointermove', event => {
    if (suppressed && !rail.contains(event.target) && !trigger.contains(event.target)) suppressed = false;
  });
  doc.addEventListener('keydown', event => {
    if (event.key === 'Escape' && preview && !rail.classList.contains('rail-editing')) {
      const popover = rail.querySelector('#theme-menu[style*="block"],#options-menu[style*="block"]');
      if (popover) return;
      event.preventDefault(); preview = false; suppressed = true; clearClose(); render();
      returningFocus = true;
      try { trigger.focus({ preventScroll:true }); } finally { returningFocus = false; }
    }
  });
  // Finishing a drag or closing a menu may be the last event while the pointer is outside.
  new win.MutationObserver(scheduleClose).observe(rail, { subtree:true, attributes:true, attributeFilter:['class','style'] });
  // 分组入口（2026-10-24）：规则/资源/账号/回顾、投研/学习/写作/无线 各收成一个入口，
  // 悬停向右展开。先装分组、再装长按排序：排序脚本要读到入口的标题后缀。
  require('./rail-groups').installRailGroups(doc);
  doc.addEventListener('hub:rail-group-closed', scheduleClose);
  require('./navigation-order').installNavigationOrder(doc);
  // 排序装好后再归拢 Beta 入口：它只调相对位置，长按排序照常可用。
  require('./rail-beta-group').installRailBetaGroup(doc);
}

module.exports = { installSessionFirstNavigation };
