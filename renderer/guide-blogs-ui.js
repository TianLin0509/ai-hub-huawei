'use strict';

// 新手指引（2026-12-10）：底栏「问问 Hub」左边的「新手指引」按钮 + 弹窗，按「入门 → 日常 → 进阶 → 办公助手」分组列出
// 稼先上的上手攻略，点「去看看」用系统浏览器打开；另在有对应攻略的页面标题栏右侧、以及设置菜单里几个弹窗的标题行，
// 挂一个小号、低对比的「📖 使用指南」文字链接（悬停才变品牌色）。攻略清单只在 core/guide-blogs.json 一处。
// 弹层照「用户群」的做法：挂 body、点外面或 Esc 关、与用户群/分享弹层互斥；状态栏心跳重绘按钮时弹层不受影响。
const guides = require('../core/guide-blogs.js');

const PANEL_ID = 'hub-guide-panel';
const CORNER_ID = 'hub-page-guide';
const BUTTON_TITLE = '新手指引：第一次用？按顺序看这几篇上手攻略（稼先帖子，用浏览器打开）';
const BUTTON_LABEL = '新手指引';
const CORNER_LABEL = '使用指南';
const OPENED_HINT = '已在浏览器打开';
const COMING_LABEL = '即将上线';

const state = { open: false, group: '' };

const ICON = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false"><path d="M8 3.6C6.6 2.6 4.6 2.2 2 2.3v9.9c2.6-.1 4.6.3 6 1.3 1.4-1 3.4-1.4 6-1.3V2.3c-2.6-.1-4.6.3-6 1.3Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 3.6v9.9" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';

function escapeText(value) {
  return String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function guideButtonHtml({ open = state.open, groups = guides.guideGroups() } = {}) {
  if (!groups.length) return '';
  return `<button type="button" class="strip-guide" data-hub-guide aria-haspopup="dialog" aria-controls="${PANEL_ID}" aria-expanded="${open ? 'true' : 'false'}" title="${BUTTON_TITLE}">${ICON}<span class="strip-guide-label">${BUTTON_LABEL}</span></button>`;
}

// 功能入口 → 角落链接挂在哪。左侧导航的页面看导航按钮是否为当前页（aria-current），链接放标题栏右侧；
// 设置菜单打开的弹窗，链接放弹窗标题行、关闭按钮左边（root 是弹窗根节点，重绘后据它补回）；主题菜单放菜单最下面一行。
// 主页只在真的停在主页（不是会话）时算。
const DIALOG_HEADS = {
  '#options-scheduled-prompts': { root: '.sched-overlay', head: '.sched-head', before: '.sched-close' },
  '#options-feedback': { root: '.hub-feedback-dialog', head: '.au-head', before: '.au-close' },
  '#options-optional-features': { root: '.optional-features-dialog', head: '.au-head', before: '.au-close' },
  '#options-env-check': { root: '#env-check-dialog', head: '.ec-head', before: '.ec-close' },
  '#options-versions': { root: '.vp-dialog', head: '.vp-head', before: '.vp-close' },
  '#btn-theme': { root: '#theme-menu', head: '', before: '' },
};

const STYLE = `
#sidebar-strip .strip-guide { display:inline-flex; align-items:center; gap:3px; flex:none; height:22px; padding:0 7px 0 6px; border:1px solid var(--border-subtle, #d7dde6); border-radius:11px; background:transparent; color:var(--brand, #3478f6); font:500 11px/1 var(--font-sans, 'Microsoft YaHei', sans-serif); white-space:nowrap; cursor:pointer; }
#sidebar-strip .strip-guide:hover, #sidebar-strip .strip-guide[aria-expanded='true'] { background:var(--brand-tint, #eaf2ff); border-color:var(--brand, #3478f6); }
#sidebar-strip .strip-guide:focus-visible { outline:2px solid var(--brand, #3478f6); outline-offset:1px; }
#hub-system-footer[data-density='minimal'] #sidebar-strip .strip-guide-label { display:none; }
#${PANEL_ID} { position:fixed; z-index:2200; width:480px; max-width:calc(100vw - 16px); max-height:calc(100vh - 64px); overflow-y:auto; box-sizing:border-box; padding:12px 14px 10px; border:1px solid var(--border-mid, #c9d1dc); border-radius:10px; background:var(--surface-overlay, #fff); color:var(--fg-default, #1f2933); box-shadow:var(--shadow-lg, 0 8px 26px rgba(20,35,55,.12)); font:12px/1.6 var(--font-sans, 'Microsoft YaHei', sans-serif); }
#${PANEL_ID}[hidden] { display:none; }
#${PANEL_ID} .hg-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
#${PANEL_ID} .hg-head strong { font-size:14px; }
#${PANEL_ID} .hg-close { flex:none; width:22px; height:22px; border:0; border-radius:5px; background:transparent; color:var(--fg-muted, #66707d); font-size:16px; line-height:1; cursor:pointer; }
#${PANEL_ID} .hg-close:hover { background:var(--surface-hover, #eef1f5); }
#${PANEL_ID} .hg-hint { margin:2px 0 8px; color:var(--fg-muted, #66707d); }
#${PANEL_ID} .hg-tabs { display:flex; gap:4px; margin-bottom:4px; border-bottom:1px solid var(--border-subtle, #e3e7ee); }
#${PANEL_ID} .hg-tab { height:28px; padding:0 10px; border:0; border-bottom:2px solid transparent; margin-bottom:-1px; background:transparent; color:var(--fg-muted, #66707d); font:inherit; cursor:pointer; }
#${PANEL_ID} .hg-tab small { margin-left:3px; color:var(--fg-muted, #66707d); }
#${PANEL_ID} .hg-tab[aria-selected='true'] { color:var(--brand, #3478f6); border-bottom-color:var(--brand, #3478f6); font-weight:600; }
#${PANEL_ID} .hg-group-hint { margin:4px 0 2px; color:var(--fg-muted, #66707d); font-size:11px; }
#${PANEL_ID} .hg-list[hidden] { display:none; }
#${PANEL_ID} .hg-row { display:flex; align-items:center; gap:10px; padding:6px 0; border-top:1px solid var(--border-subtle, #eef1f5); }
#${PANEL_ID} .hg-row:first-of-type { border-top:0; }
#${PANEL_ID} .hg-ep { flex:none; min-width:30px; color:var(--fg-muted, #66707d); font:600 11px/1 Consolas, 'Cascadia Mono', monospace; }
#${PANEL_ID} .hg-main { flex:1; min-width:0; display:flex; flex-direction:column; }
#${PANEL_ID} .hg-title { font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
#${PANEL_ID} .hg-learn { color:var(--fg-muted, #66707d); font-size:11px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
#${PANEL_ID} .hg-go { flex:none; height:26px; min-width:64px; padding:0 10px; border:1px solid var(--brand, #3478f6); border-radius:6px; background:transparent; color:var(--brand, #3478f6); font:inherit; cursor:pointer; white-space:nowrap; }
#${PANEL_ID} .hg-go:hover:not(:disabled) { background:var(--brand-tint, #eaf2ff); }
#${PANEL_ID} .hg-go:disabled { opacity:.6; cursor:progress; }
#${PANEL_ID} .hg-go[data-state='error'] { border-color:var(--status-danger, #c62828); color:var(--status-danger, #c62828); }
#${PANEL_ID} .hg-soon { flex:none; min-width:64px; text-align:center; color:var(--fg-muted, #66707d); font-size:11px; }
#${PANEL_ID} .hg-row[data-coming='true'] .hg-title { color:var(--fg-muted, #66707d); }
#${PANEL_ID} .hg-status { min-height:18px; margin:6px 0 0; color:var(--fg-muted, #66707d); }
#${PANEL_ID} .hg-status[data-level='ok'] { color:var(--status-success, #1a7f37); }
#${PANEL_ID} .hg-status[data-level='error'] { color:var(--status-danger, #c62828); }
.hub-page-guide { display:inline-flex; align-items:center; gap:3px; flex:none; height:20px; padding:0 4px; border:0; border-radius:4px; background:transparent; color:var(--fg-muted, #8a93a0); opacity:.75; font:400 11px/1 var(--font-sans, 'Microsoft YaHei', sans-serif); white-space:nowrap; cursor:pointer; -webkit-app-region:no-drag; }
.hub-page-guide:hover, .hub-page-guide:focus-visible { color:var(--brand, #3478f6); opacity:1; text-decoration:underline; outline:none; }
.hub-page-guide[hidden] { display:none; }
.hub-page-guide[aria-busy='true'] { cursor:progress; }
#${CORNER_ID} { position:absolute; top:50%; transform:translateY(-50%); z-index:5; }
#${CORNER_ID}.hg-compact .hub-page-guide-label { display:none; }
#${CORNER_ID}.hg-no-room { display:none; }
.hub-page-guide.hg-in-head { margin-left:auto; margin-right:6px; }
#theme-menu > .hg-menu-row { display:flex; justify-content:flex-end; margin:6px 0 0; }
#theme-menu > .hg-menu-row > .hub-page-guide { width:auto; margin:0; padding:0 4px; border:0; background:transparent; }
`;

function panelHtml(groups, current) {
  const tabs = groups.map(group => {
    const ready = group.items.filter(item => item.href).length;
    return `<button type="button" class="hg-tab" role="tab" data-hg-tab="${escapeText(group.id)}" aria-selected="${group.id === current ? 'true' : 'false'}">${escapeText(group.name)}<small>${ready}/${group.items.length}</small></button>`;
  }).join('');
  const lists = groups.map(group => `<div class="hg-list" role="tabpanel" data-hg-list="${escapeText(group.id)}"${group.id === current ? '' : ' hidden'}>`
    + (group.hint ? `<p class="hg-group-hint">${escapeText(group.hint)}</p>` : '')
    + group.items.map(item => `<div class="hg-row" data-hg-ep="${escapeText(item.ep)}"${item.href ? '' : ' data-coming="true"'}><span class="hg-ep">${escapeText(item.ep)}</span>`
      + `<span class="hg-main"><span class="hg-title" data-i18n-skip title="${escapeText(item.title)}">${escapeText(item.title)}</span><span class="hg-learn"><span>学完能做：</span><span data-i18n-skip title="${escapeText(item.learn)}">${escapeText(item.learn)}</span></span></span>`
      + (item.href ? `<button type="button" class="hg-go" data-hg-open="${escapeText(item.href)}" title="在浏览器打开稼先帖子">去看看</button>` : `<span class="hg-soon">${COMING_LABEL}</span>`)
      + '</div>').join('')
    + '</div>').join('');
  return `<div class="hg-head"><strong>${BUTTON_LABEL}</strong><button type="button" class="hg-close" data-hg-close aria-label="关闭">×</button></div>`
    + '<p class="hg-hint">第一次用？按顺序看这几篇就能上手。攻略发在稼先「AI HUB」号，点「去看看」用浏览器打开。</p>'
    + `<div class="hg-tabs" role="tablist">${tabs}</div>${lists}`
    + '<p class="hg-status" data-hg-status role="status" aria-live="polite"></p>';
}

// 打开稼先帖子：只放行清单里已发布帖子的规范链接，交给系统浏览器的是规范化后的地址；结果回给调用方显示（打开中 → 已打开 / 原因）。
async function openGuide(href, shell) {
  const url = guides.normalizeGuideUrl(href);
  if (!url) return { ok: false, error: '链接不在允许的站点内' };
  if (!shell || typeof shell.openExternal !== 'function') return { ok: false, error: '浏览器打开功能不可用' };
  try { await shell.openExternal(url); return { ok: true }; }
  catch (error) { return { ok: false, error: (error && error.message) || '浏览器没有响应' }; }
}

function attachGuideBlogs({ document: doc, shell, onOpen } = {}) {
  const groups = guides.guideGroups();
  const strip = doc && doc.getElementById('sidebar-strip');
  if (!strip || !groups.length || doc.getElementById(PANEL_ID)) return null;
  const win = doc.defaultView;
  const style = doc.createElement('style');
  style.id = 'hub-guide-style'; style.textContent = STYLE;
  doc.head.appendChild(style);
  state.group = groups[0].id;
  const panel = doc.createElement('section');
  panel.id = PANEL_ID; panel.hidden = true;
  panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', BUTTON_LABEL);
  panel.innerHTML = panelHtml(groups, state.group);
  doc.body.appendChild(panel);
  const status = panel.querySelector('[data-hg-status]');
  const button = () => strip.querySelector('[data-hub-guide]');
  const syncButton = () => button()?.setAttribute('aria-expanded', state.open ? 'true' : 'false');
  const setStatus = (text, level) => { status.textContent = text; if (level) status.dataset.level = level; else delete status.dataset.level; };

  function position() {
    if (panel.hidden) return;
    let rect = (button() || strip).getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) rect = (doc.getElementById('footer-status-details') || strip).getBoundingClientRect();
    const width = doc.documentElement.clientWidth;
    panel.style.left = `${Math.max(8, Math.min(rect.left, width - panel.offsetWidth - 8))}px`;
    panel.style.bottom = `${Math.max(8, doc.documentElement.clientHeight - rect.top + 6)}px`;
  }
  function selectGroup(id) {
    if (!groups.some(group => group.id === id)) return;
    state.group = id;
    for (const tab of panel.querySelectorAll('[data-hg-tab]')) tab.setAttribute('aria-selected', tab.dataset.hgTab === id ? 'true' : 'false');
    for (const list of panel.querySelectorAll('[data-hg-list]')) list.hidden = list.dataset.hgList !== id;
    position();
  }
  function open(group) {
    onOpen?.();
    state.open = true; panel.hidden = false; setStatus('');
    if (group) selectGroup(group);
    syncButton(); position();
  }
  function close() {
    if (!state.open) return;
    state.open = false; panel.hidden = true; syncButton();
  }
  // 点下立刻有反馈：按钮变「打开中…」，浏览器接手后写「已在浏览器打开」，失败写原因、按钮变「重试」。
  async function openFrom(target, href, { onDone } = {}) {
    target.disabled = true; target.setAttribute('aria-busy', 'true'); target.textContent = '打开中…';
    const result = await openGuide(href, shell);
    target.disabled = false; target.removeAttribute('aria-busy');
    if (result.ok) { target.textContent = '去看看'; delete target.dataset.state; }
    else { target.textContent = '重试'; target.dataset.state = 'error'; }
    onDone?.(result);
    return result;
  }

  strip.addEventListener('click', event => {
    if (!event.target.closest?.('[data-hub-guide]')) return;
    event.preventDefault();
    if (state.open) close(); else open();
  });
  panel.addEventListener('click', event => {
    if (event.target.closest('[data-hg-close]')) { close(); button()?.focus(); return; }
    const tab = event.target.closest('[data-hg-tab]');
    if (tab) { selectGroup(tab.dataset.hgTab); return; }
    const go = event.target.closest('[data-hg-open]');
    if (go && !go.disabled) {
      setStatus('正在用浏览器打开…');
      void openFrom(go, go.dataset.hgOpen, { onDone: result => setStatus(result.ok ? OPENED_HINT : `打不开：${result.error}。可点「重试」，或把问题告诉「问问 Hub」`, result.ok ? 'ok' : 'error') });
    }
  });
  doc.addEventListener('pointerdown', event => {
    if (state.open && !panel.contains(event.target) && !event.target.closest?.('[data-hub-guide]')) close();
  }, true);
  doc.addEventListener('keydown', event => { if (event.key === 'Escape' && state.open) { close(); button()?.focus(); } });
  win?.addEventListener('resize', position);

  // —— 各页角落「使用指南」——
  const byEntry = guides.entryGuides();
  const cornerTitle = guide => `使用指南：${guide.ep} ${guide.title}（稼先帖子，用浏览器打开）`;
  const makeLink = (guide, extraClass = '') => {
    const link = doc.createElement('button');
    link.type = 'button'; link.className = `hub-page-guide${extraClass}`; link.dataset.hgHref = guide.href; link.dataset.hgEp = guide.ep;
    link.title = link.dataset.hgTitle = cornerTitle(guide); link.setAttribute('aria-label', cornerTitle(guide));
    link.innerHTML = `<span aria-hidden="true">📖</span><span class="hub-page-guide-label">${CORNER_LABEL}</span>`;
    return link;
  };
  // 每个链接一个点击序号：换了页面（同一个标题栏节点改指向别的攻略）就作废上一次的进行中状态和延时恢复。
  const timers = new WeakMap();
  const resetLink = link => {
    const timer = timers.get(link);
    if (timer) { win?.clearTimeout(timer); timers.delete(link); }
    link.dataset.hgSeq = String(Number(link.dataset.hgSeq || 0) + 1);
    link.removeAttribute('aria-busy');
    const label = link.querySelector('.hub-page-guide-label');
    if (label) label.textContent = CORNER_LABEL;
    link.title = link.dataset.hgTitle || '';
  };
  const linkClick = event => {
    const link = event.target.closest?.('.hub-page-guide');
    if (!link || link.getAttribute('aria-busy') === 'true') return;
    event.preventDefault(); event.stopPropagation();
    resetLink(link);
    const seq = link.dataset.hgSeq;
    const label = link.querySelector('.hub-page-guide-label');
    link.setAttribute('aria-busy', 'true'); label.textContent = '打开中…';
    void openGuide(link.dataset.hgHref, shell).then(result => {
      if (link.dataset.hgSeq !== seq) return;
      link.removeAttribute('aria-busy');
      label.textContent = result.ok ? OPENED_HINT : '打不开，点此重试';
      link.title = result.ok ? link.dataset.hgTitle : `打不开：${result.error}`;
      timers.set(link, win?.setTimeout(() => { if (link.dataset.hgSeq === seq) resetLink(link); }, result.ok ? 2500 : 6000));
    });
  };
  doc.addEventListener('click', linkClick, true);

  // 当前页（左侧导航里带 aria-current 的按钮）：主页只在主页视图下算，进了会话不挂（会话卡片里不加）。
  function currentPageEntry() {
    const nav = doc.querySelector('#scene-rail [aria-current="page"][id]');
    if (!nav) return '';
    if (nav.id === 'btn-home') {
      const terminal = doc.getElementById('terminal-panel');
      return terminal && terminal.classList.contains('home-active') ? '#btn-home' : '';
    }
    return `#${nav.id}`;
  }
  let corner = null;
  function syncCorner() {
    const toolbar = doc.getElementById('app-toolbar');
    const entry = currentPageEntry();
    const guide = entry ? byEntry.get(entry) : null;
    if (!toolbar || !guide) { if (corner && !corner.hidden) { corner.hidden = true; resetLink(corner); } return; }
    if (!corner || !toolbar.contains(corner)) {
      corner?.remove();
      corner = makeLink(guide); corner.id = CORNER_ID;
      toolbar.appendChild(corner);
    }
    if (corner.dataset.hgHref !== guide.href) {
      corner.dataset.hgHref = guide.href; corner.dataset.hgEp = guide.ep;
      corner.dataset.hgTitle = cornerTitle(guide); corner.setAttribute('aria-label', cornerTitle(guide));
      resetLink(corner);
    }
    corner.hidden = false;
    placeCorner(toolbar);
  }
  // 放在标题栏右侧空白处：紧挨标题栏右半边最左一个可见控件（如 w3 登录胶囊 #w3-login-pill、窗口按钮）的左边，不占它们的位置。
  // 胶囊是异步插进来、文字会变宽的：标题栏子节点增减由下面的 MutationObserver 重算，子节点变宽由 ResizeObserver 重算。
  const sized = new WeakSet();
  const resizeObserver = win?.ResizeObserver ? new win.ResizeObserver(() => { if (corner && !corner.hidden) placeCorner(doc.getElementById('app-toolbar')); }) : null;
  // 左边界取「从左半边起头」的控件里最靠右的右沿：横跨中线的搜索框也要让开（2026-12-13 体检：1440 宽压住搜索框 11px、1280 宽 70px）。
  // 空当放不下整条链接就只留图标；图标也放不下就先收起（底栏「新手指引」仍能找到攻略），宽度变了会重算。
  function placeCorner(toolbar) {
    if (!toolbar || !corner) return;
    const bar = toolbar.getBoundingClientRect();
    let right = bar.right - 12;
    let left = bar.left;
    for (const child of toolbar.children) {
      if (child === corner) continue;
      if (resizeObserver && !sized.has(child)) { sized.add(child); resizeObserver.observe(child); }
      const rect = child.getBoundingClientRect();
      if (!rect.width) continue;
      if (rect.left < bar.left + bar.width / 2) { left = Math.max(left, rect.right); continue; }
      right = Math.min(right, rect.left - 12);
    }
    corner.style.right = `${Math.max(0, Math.round(bar.right - right))}px`;
    const room = right - (left + 12);
    corner.classList.remove('hg-compact', 'hg-no-room');
    if (corner.offsetWidth <= room) return;
    corner.classList.add('hg-compact');
    if (corner.offsetWidth <= room) return;
    corner.classList.remove('hg-compact');
    corner.classList.add('hg-no-room');
  }
  // 弹窗里的链接：插在关闭按钮左边；弹窗自己整段重绘（如版本与回退）会把它清掉，所以对每个弹窗根节点单独盯子树、被清掉就补回。
  const watchedRoots = new WeakSet();
  let rootObserver = null;
  function syncDialogs() {
    for (const [entry, spec] of Object.entries(DIALOG_HEADS)) {
      const guide = byEntry.get(entry);
      if (!guide) continue;
      for (const root of doc.querySelectorAll(spec.root)) {
        if (rootObserver && !watchedRoots.has(root)) { watchedRoots.add(root); rootObserver.observe(root, { childList: true, subtree: true }); }
        if (!spec.head) {
          if (root.querySelector(':scope > .hg-menu-row')) continue;
          const row = doc.createElement('div'); row.className = 'hg-menu-row';
          row.append(makeLink(guide));
          root.append(row);
          continue;
        }
        const head = root.querySelector(spec.head);
        if (!head || head.querySelector(':scope > .hub-page-guide')) continue;
        const link = makeLink(guide, ' hg-in-head');
        const closeButton = spec.before ? head.querySelector(`:scope > ${spec.before}`) : null;
        if (closeButton) head.insertBefore(link, closeButton); else head.append(link);
      }
    }
  }
  // 只在弹窗里缺了链接时补（重绘整段换掉了标题行），自己插入链接不会再触发。
  const missingLink = () => Object.entries(DIALOG_HEADS).some(([entry, spec]) => byEntry.has(entry)
    && [...doc.querySelectorAll(spec.root)].some(root => (spec.head ? !!root.querySelector(spec.head) && !root.querySelector(`${spec.head} > .hub-page-guide`) : !root.querySelector(':scope > .hg-menu-row'))));
  let scheduled = false;
  const schedule = () => { if (scheduled) return; scheduled = true; (win?.requestAnimationFrame || (fn => setTimeout(fn, 16)))(() => { scheduled = false; syncCorner(); syncDialogs(); }); };
  if (win?.MutationObserver) {
    const observer = new win.MutationObserver(schedule);
    observer.observe(doc.body, { childList: true, attributes: true, attributeFilter: ['aria-current', 'class'] });
    const rail = doc.getElementById('scene-rail');
    if (rail) observer.observe(rail, { subtree: true, attributes: true, attributeFilter: ['aria-current'] });
    const terminal = doc.getElementById('terminal-panel');
    if (terminal) observer.observe(terminal, { attributes: true, attributeFilter: ['class'] });
    const toolbar = doc.getElementById('app-toolbar');
    if (toolbar) observer.observe(toolbar, { childList: true });
    rootObserver = new win.MutationObserver(() => { if (missingLink()) schedule(); });
  }
  win?.addEventListener('resize', schedule);
  schedule();

  return { open, close, isOpen: () => state.open, panel, selectGroup, refresh: schedule };
}

module.exports = { PANEL_ID, CORNER_ID, BUTTON_TITLE, BUTTON_LABEL, CORNER_LABEL, OPENED_HINT, DIALOG_HEADS, guideButtonHtml, panelHtml, openGuide, attachGuideBlogs, _state: state };
