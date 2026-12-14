'use strict';
// 首页样式（2026-12-09 新人一道题）：精简干活 / 精简办公 / 完整界面，记在 onboarding.json（主进程 onboarding:*）。
//   精简干活：左栏只留主页和规则组，主页只留「新建会话」一张卡；
//   精简办公：左栏留主页、规则组和助理、会议、PPT、考勤，主页换成这四张卡，没有会话时收起会话栏；
//   其余入口都收进左栏的「更多」，一点就能打开；工具栏右侧常驻「切换到完整界面」，切过去 6 秒内可撤销。
//   完整界面就是原来的样子，只在主页右上角多一个「首页样式」小按钮，可切回精简首页。
// 左栏隐藏靠 styles/onboarding.css 的白名单（与下面 RAIL_ALLOW 同一份名单，单测比对两边一致），不改各入口自己的显示逻辑。
const LAYOUTS = Object.freeze(['agent', 'office', 'full']);
const RAIL_ALLOW = Object.freeze({
  agent: Object.freeze(['btn-home', 'rail-group-rules']),
  // 文件库（2026-12-11）进精简办公：办公同事最常做的就是找回 Agent 产出的文件。
  office: Object.freeze(['btn-home', 'rail-group-rules', 'btn-file-library', 'btn-company-assistant', 'btn-company-meeting', 'btn-company-ppt', 'btn-company-attendance']),
});
const OFFICE_TILES = Object.freeze([
  { target: 'btn-company-ppt', title: '做 PPT', desc: '说个主题，一分钟出一页', icon: '<svg viewBox="0 0 24 24"><path d="M3 4h18v12H3zM12 16v4M8 20h8M7 12l3-3 2 2 4-4"/></svg>' },
  { target: 'btn-company-meeting', title: '会议纪要', desc: '录音变成结论和待办', icon: '<svg viewBox="0 0 24 24"><path d="M3 7h12v10H3zM15 10l6-3v10l-6-3"/></svg>' },
  { target: 'btn-company-assistant', title: '助理', desc: '消息、待办和到点提醒', icon: '<svg viewBox="0 0 24 24"><path d="M6 16v-5a6 6 0 1 1 12 0v5l2 2H4zM10 20a2 2 0 0 0 4 0"/></svg>' },
  { target: 'btn-company-attendance', title: '考勤', desc: '打卡和异常一眼看清', icon: '<svg viewBox="0 0 24 24"><path d="M4 5h16v15H4zM4 9h16M8 3v4M16 3v4M9 14l2 2 4-4"/></svg>' },
]);
// 尝鲜（Beta）入口：第一次点开时记一笔，供心跳的「三大类用没用过」。
const BETA_IDS = Object.freeze(['btn-avatar', 'btn-teammates', 'btn-weclaw', 'btn-community', 'btn-welink-blackboard', 'btn-qingzhou']);
const UTILITY_HIDE = Object.freeze(['btn-desktop-organizer']);
const CACHE_KEY = 'hub.homeLayout';
// 侧栏偏好独立于首页，默认沿用各个首页原来的布局。只记入口，不改功能开关。
const RAIL_KEY = 'hub.compactRail.v1';
const DEFAULT_PINS = Object.freeze(['btn-company-assistant', 'btn-company-meeting', 'btn-company-ppt']);
function readCompactRail(storage) {
  let saved;
  try { saved = JSON.parse(storage?.getItem(RAIL_KEY)); } catch {}
  const pins = Array.isArray(saved?.pins) ? saved.pins.filter(id => typeof id === 'string') : DEFAULT_PINS;
  return { enabled: saved?.enabled === true, pins: new Set(pins) };
}
const LAYOUT_LABEL = Object.freeze({ agent: '精简首页 · 干活', office: '精简首页 · 办公', full: '完整界面' });

const normalize = layout => (LAYOUTS.includes(layout) ? layout : 'full');
const isSimple = layout => layout === 'agent' || layout === 'office';

// 「更多」列出被首页收起的入口。独立精简侧栏还要让已固定的入口能在这里取消固定。
// 「本来会不会显示」要连样式表一起看（审查 P1-5）：「进展」由 progress-view.css 常藏、「整理」在当前版本由 edition-trim 注入样式关掉，
// 只看 hidden 和内联 style 会把它们也列进「更多」。做法：给根节点临时打上 data-hub-probe（精简首页的白名单规则对它不生效），
// 同步读一遍各入口的计算样式再去掉——全程在同一个任务里，不出帧，界面不会闪。
function hiddenEntries(doc, layout, { compact = false } = {}) {
  if (!compact && !isSimple(layout)) return [];
  const list = doc.querySelector('#scene-rail .rail-navigation');
  if (!list) return [];
  const allow = new Set(compact ? ['btn-home', 'btn-hub-more'] : [...RAIL_ALLOW[layout], 'btn-hub-more']);
  const candidates = [...list.children].filter(el => el.classList && el.classList.contains('btn-shell-nav') && el.id && !allow.has(el.id));
  // 左栏下方工具区里精简首页也收起的入口（styles/onboarding.css 同名单）。
  for (const id of UTILITY_HIDE) { const el = doc.getElementById(id); if (el) candidates.push(el); }
  return availableEntries(doc, candidates);
}

// 只绕过导航布局本身的折叠；发行版、可选功能、入口自身的隐藏规则仍然生效。
function availableEntries(doc, candidates) {
  const view = doc.defaultView, root = doc.documentElement;
  const probing = !!(view?.getComputedStyle && root && !root.hasAttribute('data-hub-probe'));
  if (probing) root.setAttribute('data-hub-probe', '');
  try {
    return candidates.filter(el => el && el.isConnected !== false && !el.hidden && !el.disabled && el.style.display !== 'none'
      && el.getAttribute('aria-hidden') !== 'true' && el.getAttribute('aria-disabled') !== 'true'
      && (!view?.getComputedStyle || view.getComputedStyle(el).display !== 'none'));
  } finally { if (probing) root.removeAttribute('data-hub-probe'); }
}

function mount({ document: doc, ipcRenderer, window: win = doc && doc.defaultView, distribution = require('../core/distribution'),
  notice = opts => require('./ui-feedback').showHubNotice({ document: doc, ...opts }) } = {}) {
  if (!doc || !ipcRenderer || typeof ipcRenderer.invoke !== 'function') return null;
  if (distribution.target !== 'company') return null;
  const html = doc.documentElement;
  let storage;
  try { storage = win?.localStorage; } catch {}
  const compact = readCompactRail(storage);
  let layout = 'full', answered = false, popover = null, homeMenu = null, betaNoted = false, collapsedSidebar = false, sidebarTries = 0, sidebarTimer = null,
    userSidebarAt = 0, userExpanded = false;

  function injectStyle() {
    if (doc.getElementById('onboarding-style')) return;
    const link = doc.createElement('link'); link.id = 'onboarding-style'; link.rel = 'stylesheet'; link.href = 'styles/onboarding.css'; doc.head.append(link);
  }
  const el = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };

  function ensureMoreButton() {
    const list = doc.querySelector('#scene-rail .rail-navigation');
    if (!list) return null;
    let b = doc.getElementById('btn-hub-more');
    if (!b) {
      b = el('button', 'btn-shell-nav hub-more'); b.type = 'button'; b.id = 'btn-hub-more';
      b.setAttribute('aria-haspopup', 'true'); b.setAttribute('aria-expanded', 'false');
      // 结构照其他入口（renderer/company-ppt-page.js）：图标位放 22px 的 svg，文字位写「更多」；还收着几个功能用右上角小角标。
      b.innerHTML = '<span class="btn-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><path d="M16.75 13.5v6.5M13.5 16.75H20"/></svg></span><span class="btn-label">更多</span><b class="hub-more-n" aria-hidden="true"></b>';
      b.addEventListener('click', event => { event.stopPropagation(); togglePopover(); });
      // 只在创建时放一次，之后不挪位置：Beta 分组（renderer/rail-beta-group.js）会把 Beta 入口挪到末尾，两边抢末尾会来回挪。
      list.append(b);
    }
    const n = compact.enabled ? 0 : hiddenEntries(doc, layout).length;
    const badge = b.querySelector('.hub-more-n');
    const text = n ? String(n) : '';
    if (badge.textContent !== text) badge.textContent = text;
    const title = n ? `还有 ${n} 个功能，点这里打开` : '更多功能';
    if (b.title !== title) b.title = title;
    return b;
  }
  // 固定仅影响这些元素在紧凑模式下能否通过布局过滤。原按钮仍由原模块管理，
  // 不移动 DOM，不写 display 或 order，保留原本的长按排序、Beta 分组和版本限制。
  function syncRail() {
    html.toggleAttribute('data-hub-compact', compact.enabled);
    if (compact.enabled || isSimple(layout)) ensureMoreButton();
    for (const entry of doc.querySelectorAll('#scene-rail .rail-navigation > [id], #scene-rail .rail-utilities > .btn-shell-nav[id]')) {
      entry.toggleAttribute('data-hub-pinned', compact.enabled && compact.pins.has(entry.id));
    }
  }
  function saveRail() {
    try { storage.setItem(RAIL_KEY, JSON.stringify({ enabled: compact.enabled, pins: [...compact.pins] })); }
    catch { notice({ text: '这次调整只在当前窗口生效。请检查本机存储空间后重试。', timeoutMs: 5000 }); }
    syncRail();
  }
  function toggleCompact() {
    closePopover();
    compact.enabled = !compact.enabled;
    doc.getElementById('options-compact-rail')?.setAttribute('aria-checked', String(compact.enabled));
    saveRail();
  }
  function installRailSettings() {
    const menu = doc.getElementById('options-menu');
    if (!menu) return;
    const anchor = menu.querySelector('#options-rail-wide, .options-divider');
    // 设置页与旧的命令入口共用同一个开关。个人资料直接用侧栏原按钮，主题由设置页打开。
    const toggle = el('button', 'options-item hub-rail-action', '精简侧栏');
    toggle.type = 'button';
    toggle.id = 'options-compact-rail';
    toggle.setAttribute('role', 'menuitemcheckbox');
    toggle.setAttribute('aria-checked', String(compact.enabled));
    toggle.title = '单独精简左侧导航，首页不变。在「更多」里固定常用功能。';
    toggle.addEventListener('click', event => {
      event.stopPropagation();
      menu.style.display = 'none';
      toggleCompact();
    });
    menu.insertBefore(toggle, anchor);
  }
  function compactMenu(box, entryButton) {
    box.classList.add('hub-compact-pop');
    const pin = (target, label) => {
      const b = el('button', 'hub-rail-pin');
      b.type = 'button'; b.dataset.pin = target.id;
      b.setAttribute('role', 'menuitemcheckbox');
      const paint = () => {
        const on = compact.pins.has(target.id);
        b.setAttribute('aria-checked', String(on));
        b.textContent = on ? '已固定' : '固定';
        b.title = (on ? '从侧栏移除' : '固定到侧栏') + ' · ' + label;
        b.setAttribute('aria-label', b.title);
      };
      b.addEventListener('click', () => {
        if (compact.pins.has(target.id)) compact.pins.delete(target.id);
        else compact.pins.add(target.id);
        paint(); saveRail();
      });
      paint();
      return b;
    };
    const main = [], beta = [];
    for (const entry of hiddenEntries(doc, layout, { compact: true })) {
      (BETA_IDS.includes(entry.id) || entry.querySelector(':scope > .rail-beta') ? beta : main).push(entry);
    }
    // 定时发送是命令，复用原菜单项的语言和事件，不作为可固定的导航页。
    const [scheduled] = availableEntries(doc, [doc.getElementById('options-scheduled-prompts')]);
    if (scheduled) main.push(scheduled);
    const section = (title, items, group) => {
      if (!items.length) return;
      const h = el('div', 'hub-more-title', title);
      if (group) h.append(pin(group, title));
      const grid = el('div', 'hub-rail-grid');
      for (const entry of items) {
        const row = el('div', 'hub-rail-row'), button = entryButton(entry, entry === scheduled ? entry.textContent : '');
        row.append(button);
        if (!group && entry !== scheduled) row.append(pin(entry, button.querySelector('.hub-more-label').textContent));
        grid.append(row);
      }
      box.append(h, grid);
    };
    section('更多功能', main);
    const [rules] = availableEntries(doc, [doc.getElementById('rail-group-rules')]);
    if (rules) section('规则与资源', availableEntries(doc, [...rules.querySelectorAll('.rail-group-menu .btn-shell-nav')]), rules);
    section('Beta', beta);
  }
  function ensureSwitchButton() {
    const bar = doc.getElementById('app-toolbar');
    if (!bar) return;
    let b = doc.getElementById('hub-layout-switch');
    if (!b) {
      b = el('button', 'hub-layout-switch'); b.type = 'button'; b.id = 'hub-layout-switch';
      b.title = '点错了？一键回到原来的完整界面';
      b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4h18v16H3zM9 4v16"/></svg><span>切换到完整界面</span>';
      b.addEventListener('click', () => { void switchTo('full'); });
      const end = doc.getElementById('toolbar-window-controls');
      if (end && end.parentElement === bar) bar.insertBefore(b, end); else bar.append(b);
    }
  }
  function ensureOfficeTiles() {
    const portals = doc.querySelector('#empty-state .home-welcome-portals');
    if (!portals || doc.getElementById('hub-office-entries')) return;
    const box = el('div', 'hub-office-entries'); box.id = 'hub-office-entries';
    for (const t of OFFICE_TILES) {
      const b = el('button', 'home-entry hub-office-entry'); b.type = 'button'; b.dataset.hubOpen = t.target;
      b.innerHTML = `<span class="home-entry-icon" aria-hidden="true">${t.icon}</span><span class="home-entry-text"><strong></strong><span></span></span>`;
      b.querySelector('strong').textContent = t.title; b.querySelector('.home-entry-text span').textContent = t.desc;
      b.addEventListener('click', () => {
        const target = doc.getElementById(t.target);
        if (target) target.click();
        else notice({ text: `「${t.title}」还在加载，过几秒再点一次；一直打不开请到「更多」里找。`, timeoutMs: 5000 });
      });
      box.append(b);
    }
    const error = doc.getElementById('home-welcome-error');
    if (error && error.parentElement === portals) portals.insertBefore(box, error); else portals.append(box);
  }
  function ensureHomeStyleButton() {
    const tools = doc.querySelector('#empty-state .home-welcome-tools');
    if (!tools || doc.getElementById('hub-home-style')) return;
    const b = el('button', 'hub-home-style'); b.type = 'button'; b.id = 'hub-home-style';
    b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4h18v16H3zM9 4v16"/></svg><span>首页样式</span>';
    b.addEventListener('click', event => { event.stopPropagation(); toggleHomeMenu(b); });
    tools.prepend(b);
  }

  function closePopover() {
    if (!popover) return;
    popover.remove(); popover = null;
    doc.getElementById('btn-hub-more')?.setAttribute('aria-expanded', 'false');
    doc.dispatchEvent(new win.Event('hub:rail-group-closed'));
  }
  function togglePopover() {
    if (popover) return closePopover();
    const button = doc.getElementById('btn-hub-more');
    if (!button) return;
    popover = el('div', 'hub-more-pop'); popover.setAttribute('role', 'menu');
    if (!compact.enabled) popover.append(el('div', 'hub-more-title', '更多功能'));
    const entries = compact.enabled ? [] : hiddenEntries(doc, layout);
    function entryButton(entry, caption = '') {
      const item = el('button', 'hub-more-item'); item.type = 'button'; item.setAttribute('role', 'menuitem');
      const icon = entry.querySelector('.btn-icon');
      if (icon) item.append(icon.cloneNode(true));
      const label = (caption || entry.querySelector('.btn-label')?.textContent || entry.getAttribute('aria-label') || entry.title || '').trim();
      item.append(el('span', 'hub-more-label', label));
      if (entry.title && entry.title !== label) item.title = entry.title;
      item.addEventListener('click', () => { closePopover(); if (availableEntries(doc, [entry]).length) entry.click(); });
      return item;
    }
    if (compact.enabled) compactMenu(popover, entryButton);
    else if (!entries.length) popover.append(el('div', 'hub-more-empty', '其他功能都已经在左栏了'));
    else for (const entry of entries) popover.append(entryButton(entry));
    const full = el('button', 'hub-more-full', compact.enabled ? '恢复原侧栏' : '切换到完整界面'); full.type = 'button';
    full.addEventListener('click', () => { closePopover(); if (compact.enabled) toggleCompact(); else void switchTo('full'); });
    popover.append(full);
    doc.body.append(popover);
    const r = button.getBoundingClientRect();
    popover.style.left = Math.round(r.right + 8) + 'px';
    popover.style.top = Math.max(8, Math.min(Math.round(r.top - 8), (win?.innerHeight || 900) - popover.offsetHeight - 8)) + 'px';
    button.setAttribute('aria-expanded', 'true');
  }
  function closeHomeMenu() { homeMenu?.remove(); homeMenu = null; }
  function toggleHomeMenu(anchor) {
    if (homeMenu) return closeHomeMenu();
    homeMenu = el('div', 'hub-more-pop hub-home-menu'); homeMenu.setAttribute('role', 'menu');
    homeMenu.append(el('div', 'hub-more-title', '首页样式（随时可换）'));
    for (const value of LAYOUTS) {
      const item = el('button', 'hub-more-item' + (value === layout ? ' is-current' : ''), LAYOUT_LABEL[value]); item.type = 'button'; item.setAttribute('role', 'menuitemradio');
      item.setAttribute('aria-checked', String(value === layout));
      item.addEventListener('click', () => { closeHomeMenu(); if (value !== layout) void switchTo(value); });
      homeMenu.append(item);
    }
    doc.body.append(homeMenu);
    const r = anchor.getBoundingClientRect();
    homeMenu.style.left = Math.max(8, Math.round(r.right - homeMenu.offsetWidth)) + 'px';
    homeMenu.style.top = Math.round(r.bottom + 6) + 'px';
  }

  function syncSidebar() {
    // 精简办公且还没有会话：收起会话栏（只改外观，不动用户自己的折叠偏好）；切走或有了会话就恢复。
    // 列表里没有会话时也有一个常驻占位条目（resident-placeholder），不算会话。
    const hasSessions = !!doc.querySelector('#session-list .session-item:not(.resident-placeholder)');
    // 用户自己点开过会话栏（展开按钮、Ctrl+B、命令面板「切换侧栏」）就不再替他收。
    const want = layout === 'office' && !hasSessions && !userExpanded;
    const sidebar = win && win.__hubSidebar;
    if (want && !collapsedSidebar) {
      // 启动时按缓存先套样式，这时会话栏的接口（renderer.js 后面才挂 window.__hubSidebar）可能还没有：
      // 真收起了才记「已收起」，没有就稍后再试，免得以后再也不收（审查 P1-3）。
      if (sidebar && typeof sidebar.collapseForPanel === 'function') { sidebar.collapseForPanel(); collapsedSidebar = true; }
      else retrySidebar();
    } else if (!want && collapsedSidebar) { if (sidebar && typeof sidebar.restore === 'function') sidebar.restore(); collapsedSidebar = false; }
  }
  function retrySidebar() {
    if (sidebarTimer || sidebarTries >= 50) return;
    sidebarTries += 1;
    sidebarTimer = setTimeout(() => { sidebarTimer = null; syncSidebar(); }, sidebarTries === 1 ? 0 : 200);
  }

  function apply(next) {
    if (normalize(next) !== layout) userExpanded = false;
    layout = normalize(next);
    html.dataset.hubLayout = layout;
    try { win?.localStorage?.setItem(CACHE_KEY, layout); } catch { /* 存不下就每次读主进程 */ }
    if (isSimple(layout)) ensureSwitchButton();
    syncRail();
    if (layout === 'office') ensureOfficeTiles();
    if (answered) ensureHomeStyleButton();
    closePopover(); closeHomeMenu();
    syncSidebar();
  }

  async function switchTo(next, { undo = true } = {}) {
    const prev = layout;
    let r;
    try { r = await ipcRenderer.invoke('onboarding:layout', { layout: next }); } catch (error) { r = { ok: false, error: error.message }; }
    if (!r || !r.ok) { notice({ level: 'error', text: `首页样式没换成：${(r && r.error) || '未知原因'}，请再试一次。`, timeoutMs: 6000 }); return false; }
    answered = true;
    apply(r.layout || next);
    if (undo && prev !== layout) {
      notice({ key: 'hub-layout-switch', text: layout === 'full' ? '已切换到完整界面，以后打开也是这样。' : `已切换到「${LAYOUT_LABEL[layout]}」。`,
        actions: [{ label: '撤销', onClick: () => switchTo(prev, { undo: false }) }], timeoutMs: 6000 });
    }
    return true;
  }

  async function refresh() {
    let state = null;
    try { state = await ipcRenderer.invoke('onboarding:state', {}); } catch { state = null; }
    if (!state) return;
    answered = !!state.answered;
    apply(state.layout);
  }

  injectStyle();
  installRailSettings();
  // 首页缓存和状态可以晚到或缺失，不让侧栏偏好等它们，也不代写首页选择。
  let cached;
  try { cached = storage?.getItem(CACHE_KEY); } catch {}
  if (LAYOUTS.includes(cached)) apply(cached);
  else syncRail();
  ipcRenderer.on('onboarding:changed', (_event, payload) => { answered = true; apply(payload && payload.layout); });
  doc.addEventListener('click', event => {
    if (popover && !popover.contains(event.target) && !event.target.closest?.('#btn-hub-more')) closePopover();
    if (homeMenu && !homeMenu.contains(event.target) && !event.target.closest?.('#hub-home-style')) closeHomeMenu();
    const nav = event.target && event.target.closest ? event.target.closest('#scene-rail .btn-shell-nav') : null;
    if (nav && !betaNoted && (BETA_IDS.includes(nav.id) || nav.querySelector(':scope > .rail-beta'))) { betaNoted = true; void ipcRenderer.invoke('onboarding:beta').catch(() => {}); }
  }, true);
  doc.addEventListener('keydown', event => { if (event.key === 'Escape') { closePopover(); closeHomeMenu(); } });
  // 左栏入口是各页面陆续加进来的、会话列表随时变：变了就重算「更多」的数字和会话栏收起。
  const list = doc.querySelector('#scene-rail .rail-navigation');
  const sessions = doc.getElementById('session-list');
  if (typeof win?.MutationObserver === 'function') {
    // 入口增减只看直接子节点；入口自己显示 / 隐藏看子孙的 hidden、style。「更多」按钮自己只改 title 和角标文字，不会触发这两个。
    let queued = false;
    const recount = () => {
      if (queued || (!compact.enabled && !isSimple(layout))) return;
      queued = true;
      setTimeout(() => { queued = false; syncRail(); }, 50);
    };
    if (list) {
      new win.MutationObserver(recount).observe(list, { childList: true });
      new win.MutationObserver(recount).observe(list, { attributes: true, subtree: true, attributeFilter: ['hidden', 'style'] });
    }
    if (sessions) new win.MutationObserver(() => syncSidebar()).observe(sessions, { childList: true });
    new win.MutationObserver(() => { closePopover(); recount(); }).observe(html, { attributes: true, attributeFilter: ['data-of-nav-hidden'] });
    // 「回到主页」（启动时、按 ESC、点主页）会把会话栏强制展开（shell-controller escapeToHome）：精简办公还没有会话时再收回去，
    // 否则重开后会话栏又展开了（审查 P1-3 实测：启动先收起，约 0.2 秒后被启动收尾的「回到主页」展开）。
    // 刚点过展开按钮、按过 Ctrl+B 或在命令面板里切换过的，是用户自己要展开，记下来不再收。
    const app = doc.getElementById('app-container');
    if (app) {
      new win.MutationObserver(() => {
        if (app.classList.contains('sidebar-collapsed') || !collapsedSidebar) return;
        if (Date.now() - userSidebarAt < 1000) { userExpanded = true; syncSidebar(); return; }
        const sidebar = win.__hubSidebar;
        if (layout === 'office' && !userExpanded && sidebar && typeof sidebar.collapseForPanel === 'function') sidebar.collapseForPanel();
      }).observe(app, { attributes: true, attributeFilter: ['class'] });
    }
  }
  doc.addEventListener('click', event => {
    if (event.isTrusted && event.target && event.target.closest && event.target.closest('#btn-expand-sidebar, .hub-cmdk-panel')) userSidebarAt = Date.now();
  }, true);
  doc.addEventListener('keydown', event => {
    if (event.isTrusted && (((event.ctrlKey || event.metaKey) && /^b$/i.test(event.key)) || (event.key === 'Enter' && event.target && event.target.closest && event.target.closest('.hub-cmdk-panel')))) userSidebarAt = Date.now();
  }, true);
  void refresh();
  const api = { apply, switchTo, refresh, get layout() { return layout; } };
  if (win) win.__hubHomeLayout = api;
  return api;
}

module.exports = { LAYOUTS, RAIL_ALLOW, OFFICE_TILES, BETA_IDS, UTILITY_HIDE, LAYOUT_LABEL, hiddenEntries, readCompactRail, availableEntries, mount };
