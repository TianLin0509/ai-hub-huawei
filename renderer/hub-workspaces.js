'use strict';

// Navigation and layout only. Existing controllers still own their data, actions,
// request epochs, and timers. Moving their DOM keeps event handlers and drafts.
function createHubWorkspaces({ document, window, memory, capabilities, memo, search, beforeOpen = () => {} }) {
  const root = document.createElement('section');
  root.id = 'hub-workspace';
  root.hidden = true;
  root.innerHTML = '<header class="hw-head"><div><h1></h1><p></p></div><button type="button" class="hw-button" data-hw-close>返回</button></header><nav class="hw-tabs" aria-label="工作空间分区"></nav><nav class="hw-context-tabs" aria-label="当前会话内容" hidden></nav><div class="hw-content"></div>';
  document.body.appendChild(root);
  const content = root.querySelector('.hw-content');
  let area = '', section = '', current = '', changing = false;
  const last = { resources: 'tools', review: 'memo' };
  const origins = new Map();
  const controllers = { memory, capabilities, memo, search };
  const paneIds = { memory: 'memory-page', capabilities: 'capability-page', memo: 'memo-panel', search: 'search-modal' };

  function mount(name) {
    const pane = document.getElementById(paneIds[name]);
    if (!pane) return;
    if (!origins.has(pane)) origins.set(pane, { parent: pane.parentNode, next: pane.nextSibling });
    content.appendChild(pane);
    pane.classList.add('hw-embedded');
    if (name === 'search') { pane.setAttribute('role', 'region'); pane.removeAttribute('aria-modal'); }
  }
  function unmount() {
    for (const [pane, origin] of origins) {
      pane.classList.remove('hw-embedded');
      origin.parent.insertBefore(pane, origin.next?.parentNode === origin.parent ? origin.next : null);
      if (pane.id === 'search-modal') { pane.setAttribute('role', 'dialog'); pane.setAttribute('aria-modal', 'true'); }
    }
    origins.clear();
  }
  function stopPane() {
    if (!current) return;
    const name = current;
    current = '';
    if (name === 'search') search.close({ restoreFocus: false });
    else controllers[name].close();
  }
  function paint(scope) {
    const resource = area === 'resources';
    root.dataset.area = area;
    root.dataset.section = section;
    const history = section === 'history';
    const title = history ? ({ pinned: '置顶管理', dormant: '归档' }[scope] || '会话筛选') : resource ? '资源' : '回顾';
    root.querySelector('h1').textContent = title;
    root.querySelector('.hw-head p').textContent = history ? '' : resource ? '工具、记忆，以及当前会话的使用证据。' : '记下当下，找回聊过的事。';
    root.setAttribute('aria-label', title);
    // R2-2 方案 A（2026-12-25）：资源页拍平为单层页签（本机已装能力 / AI 覆盖对比 / 记忆 / 当前会话回执），消除多层横排嵌套。
    const options = resource
      ? [['tools', '本机已装能力'], ...(capabilities.hasUnifiedTools ? [['unified','我装的']] : []), ['coverage', 'AI 覆盖对比'], ['memory', '记忆'], ['context', '当前会话回执']]
      : history ? [] : [['memo', '备忘']];
    root.querySelector('.hw-tabs').hidden = options.length < 2;
    root.querySelector('.hw-tabs').innerHTML = options.map(([key, name]) => `<button type="button" data-hw-tab="${key}" aria-pressed="${section === key}">${name}</button>`).join('');
    const secondary = root.querySelector('.hw-context-tabs');
    secondary.hidden = true;
    secondary.innerHTML = [['memory', '上下文'], ['capabilities', '工具回执']].map(([key, name]) => `<button type="button" data-hw-context="${key}" aria-pressed="${current === key}">${name}</button>`).join('');
    for (const [id, active] of [['btn-rail-capabilities', resource], ['btn-rail-memo', !resource]]) {
      const button = document.getElementById(id);
      button?.classList.toggle('hw-active', active);
      button?.setAttribute('aria-expanded', String(active));
      if (active) button?.setAttribute('aria-current', 'page'); else button?.removeAttribute('aria-current');
    }
  }
  function open(nextArea, nextSection, options = {}) {
    if (!['resources', 'review'].includes(nextArea)) return;
    const palette = nextArea === 'review' && require('./search-palette.js').isPaletteLayout(window.localStorage);
    // 从顶栏打开的会话筛选不改变下次点击「回顾」的去向。
    nextSection = nextSection || (nextArea === 'review' ? 'memo' : last[nextArea]);
    if (palette && nextSection === 'history') {
      if (!root.hidden) close();
      search.open({ ...options, embedded: true });
      return;
    }
    const name = nextArea === 'review' ? (nextSection === 'memo' ? 'memo' : 'search')
      : (nextSection === 'tools' || nextSection === 'coverage' || (capabilities.hasUnifiedTools && nextSection === 'unified')) ? 'capabilities'
      : nextSection === 'context' && options.runtime !== false ? 'capabilities' : 'memory';
    // Do not tear down a page just because its selected rail entry is clicked.
    if (!root.hidden && area === nextArea && section === nextSection && current === name && !options.query && !options.scope) return;
    changing = true;
    try {
      beforeOpen();
      stopPane();
      // Close floating quick-note / standalone panels before docking.
      memo.close(); memory.close(); capabilities.close();
      area = nextArea; section = nextSection; last[area] = section;
      current = name;
      // 别的全屏页认不出这里打开了，要收起。规则页和进展页留在下面：它们打开时藏了会话区、收起时不恢复，收了再点「返回」就只剩空白。
      require('./fullpage-hide').hideOtherFullPages(window, ['__rulesHide', '__progressHide', '__ranHide', '__devBoardHide']);
      document.body.classList.add('hub-workspace-open');
      root.hidden = false;
      paint(options.scope);
      let pending;
      if (name === 'memory') pending = memory.open({ tab: section === 'context' ? 'context' : undefined, preserve: true });
      else if (name === 'capabilities') pending = capabilities.open({ tab: section === 'context' ? 'runtime' : section === 'tools' ? 'catalog' : section });
      else if (name === 'search') search.open({ ...options, embedded: true });
      else memo.open();
      mount(name);
      // Each controller guards its own stale requests. Report genuine errors in
      // the existing feedback UI, without routing an old response to a new page.
      // 批 D（D46）：技术错误改右下角轻提示并给下一步，不再弹模态框。
      if (pending?.catch) pending.catch(error => { const text = '页面加载失败：' + (error?.message || String(error)) + '，可切到别的页再切回来重试'; const toast = typeof window !== 'undefined' && (window.__hubErrorToast || window.__hubToast); if (typeof toast === 'function') toast(text); else require('./ui-feedback').showHubAlert(text); });
    } finally { changing = false; }
  }
  function close() {
    if (root.hidden || changing) return;
    changing = true;
    try {
      stopPane(); unmount(); root.hidden = true;
      document.body.classList.remove('hub-workspace-open');
      for (const id of ['btn-rail-capabilities', 'btn-rail-memo']) {
        const button = document.getElementById(id);
        button?.classList.remove('hw-active');
        button?.setAttribute('aria-expanded', 'false');
        button?.removeAttribute('aria-current');
      }
    } finally { changing = false; }
  }
  function panelClosed(name) { if (!changing && current === name && !root.hidden) close(); }
  root.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.hasAttribute('data-hw-close')) close();
    else if (button.dataset.hwTab) {
      const tab = button.dataset.hwTab;
      open(area, tab);
      root.querySelector(`[data-hw-tab="${tab}"]`)?.focus();
    } else if (button.dataset.hwContext) {
      const context = button.dataset.hwContext;
      open('resources', 'context', { runtime: context === 'capabilities' });
      root.querySelector(`[data-hw-context="${context}"]`)?.focus();
    }
  });
  // Capture only the two merged entries; leave all other rail behavior intact.
  document.addEventListener('click', event => {
    // 6 大类和头像按钮（.rail-cat）自己不换页，换页时会再点对应的原按钮，这里不能提前收起。
    const button = event.target.closest('#scene-rail button:not(.rail-cat)');
    if (!button) return;
    if (button.id === 'btn-rail-capabilities' || button.id === 'btn-rail-memo' || button.id === 'btn-rail-memory') {
      event.preventDefault(); event.stopImmediatePropagation();
      const targetArea = button.id === 'btn-rail-memo' ? 'review' : 'resources';
      open(targetArea, button.id === 'btn-rail-memory' ? 'memory' : undefined);
    // 「设置」「主题」只是在当前页上开浮层，不算换页（#2987）；浮层里的按钮同理。
    } else if (!button.dataset.railGroupTrigger && !button.closest('#options-menu, #theme-menu')
      && !['rail-pin', 'rail-edge-trigger', 'nav-edit-done', 'btn-options', 'btn-theme'].includes(button.id)) close();
  }, true);
  const layerTookEscape = require('./escape-layer').watchEscapeLayers(document);
  document.addEventListener('keydown', event => {
    // Search owns Escape while reading history; dialogs and editors keep their
    // native key handling. Context/library controllers notify panelClosed.
    if (event.key === 'Escape' && !root.hidden && current === 'memo' && !layerTookEscape() && !document.querySelector('dialog[open], .hub-feedback-overlay')) close();
  });
  const position = () => {
    const top = document.getElementById('app-toolbar')?.getBoundingClientRect().bottom || 58;
    document.documentElement.style.setProperty('--hw-top', `${top}px`);
  };
  position(); window.addEventListener('resize', position);
  // 回顾按钮的提示跟着布局走：浮层版只有备忘，旧版整页还有搜索历史（启动时和切换布局后各同步一次）。
  function syncRailTitle() {
    document.getElementById('btn-rail-memo')?.setAttribute('title', '回顾 · 备忘');
  }
  syncRailTitle();
  return { open, close, panelClosed, syncRailTitle, isOpen: () => !root.hidden };
}

module.exports = { createHubWorkspaces };
