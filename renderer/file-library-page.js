'use strict';
// 「文件库」页（2026-12-11，方案 A 鸿蒙三栏）：找回 Agent 在各会话里生成或改过的文件，以及自己固定的常用文件。
//   左栏：全部 / 已固定，按类型、按来源会话筛选，底部是索引状态；
//   中栏：过滤框（边打字边筛）、常用条（已固定的排最上面）、按今天 / 昨天 / 本周 / 更早分组的列表，每页 10 条；
//   右栏：预览（图片、文本开头、CSV 小表格；其余给大图标和「在 Hub 里预览」）、打开、所在文件夹、拖进新会话、固定、复制路径、版本记录。
// 写法照考勤页（renderer/company-attendance-page.js）：左栏按钮 + 盖在主区域上的一层，点左栏其他入口自动关闭。
// 数据全部来自主进程 filelib:*（IPC 契约 v1，renderer/filelib-client.js）；服务没就绪时显示原因和「重试」，不崩、不造假数据。
const F = require('./filelib-format');
const P = require('./filelib-preview');
const { hideOtherFullPages } = require('./fullpage-hide');

const PAGE_SIZE = 10; // 量不到高度时用；平时按列表高度算
const ROW_HEIGHT = 50, GROUPS_HEIGHT = 4 * 32, MIN_ROWS = 5, MAX_ROWS = 50; // 行高、最多四个日期小标题的高度（styles/file-library.css）；50 是后端单页上限
// 列表区不滚动，放得下几行就取几行：窗口高时下半截不空，窗口矮时末尾几行不被裁掉。
function rowsFor(height) { return Number(height) > 0 ? Math.max(MIN_ROWS, Math.min(MAX_ROWS, Math.floor((height - GROUPS_HEIGHT) / ROW_HEIGHT))) : PAGE_SIZE; }
const SESSIONS_PER_PAGE = 6;
const ICON = {
  nav: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M3.5 10.5h17"/></svg>',
  search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>',
  pin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4h6l-1 5 3 3v2H7v-2l3-3zM12 14v6"/></svg>',
  open: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/></svg>',
  folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>',
  chat: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-8l-4 3v-3H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/><path d="M12 8v5M9.5 10.5h5"/></svg>',
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="11" height="12" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/></svg>',
  eye: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/></svg>',
  plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  alert: '<svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="22"/><path d="M32 21v14M32 42v1"/></svg>',
  empty: '<svg viewBox="0 0 64 64" aria-hidden="true"><rect x="10" y="16" width="44" height="34" rx="6"/><path d="M10 24h44M22 16l4-6h12l4 6"/><path d="M26 36h12M32 30v12"/></svg>',
};

function createFileLibraryPage({
  document, window, ipcRenderer, client = require('./filelib-client').createFilelibClient({ ipcRenderer }),
  closeOtherPanels = () => {}, showMessage = () => {}, openSessionKey = null, openInHubPreview = null, sendToNewSession = null,
  copyText = null, openNewSession = null, openUnifiedSearch = null, now = () => Date.now(),
} = {}) {
  let page = null, slots = {}, filterInput = null;
  const st = {
    q: '', kind: 'all', sessionKey: '', pinnedOnly: false, page: 1, sessionsPage: 0,
    data: null, pins: [], error: '', missing: false, loading: false, loadingSince: 0,
    selected: '', history: null, peek: null, index: null, busy: {}, facetKey: '',
  };
  let loadSeq = 0, filterTimer = null, skeletonTimer = null, reloadTimer = null, lastIndexReload = 0, unsubIndex = null;
  const esc = F.esc;
  const items = () => (st.data && Array.isArray(st.data.items) ? st.data.items : []);
  const selectedItem = () => items().find(x => x.path === st.selected) || st.pins.find(x => x.path === st.selected) || null;
  const ticker = require('./elapsed-ticker').createElapsedTicker({
    active: () => page && !page.hidden && st.loading,
    tick: () => page.querySelectorAll('[data-fl-elapsed]').forEach(x => { x.textContent = `已用 ${Math.max(0, Math.round((now() - st.loadingSince) / 1000))} 秒`; }),
  });

  // ---------- 左栏按钮 ----------
  function nav() {
    let btn = document.getElementById('btn-file-library');
    if (btn) return btn;
    const anchor = document.getElementById('btn-home');
    if (!anchor) return null;
    btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'btn-shell-nav'; btn.id = 'btn-file-library';
    btn.title = '文件库 · 找回 Agent 生成或改过的文件'; btn.setAttribute('aria-label', '文件库');
    btn.innerHTML = `<span class="btn-icon" aria-hidden="true">${ICON.nav}</span><span class="btn-label">文件库</span>`;
    anchor.after(btn);
    btn.addEventListener('click', () => { void open(); });
    return btn;
  }

  function build() {
    if (page) return;
    page = document.createElement('section');
    page.className = 'filelib-page fl-shell'; page.id = 'filelib-page'; page.hidden = true; page.setAttribute('aria-label', '文件库');
    page.innerHTML = `<div class="fl-cols">
      <aside class="fl-col fl-left" aria-label="筛选">
        <div class="fl-head"><h1>文件库</h1><p class="fl-sub" data-slot="sub">Agent 生成或改过的文件</p></div>
        <div class="fl-seg" role="tablist" aria-label="范围" data-slot="seg"></div>
        <div class="fl-sec">类型</div>
        <div class="fl-facets" data-slot="kinds" role="listbox" aria-label="按类型"></div>
        <div class="fl-sec"><span>来源会话</span><span class="fl-sec-r" data-slot="sesspager"></span></div>
        <div class="fl-facets fl-sessions" data-slot="sessions" role="listbox" aria-label="按来源会话"></div>
        <div class="fl-left-foot" data-slot="foot"></div>
      </aside>
      <main class="fl-col fl-mid" aria-label="文件列表">
        <div class="fl-toolbar">
          <label class="fl-filter">${ICON.search}<input type="text" data-fl-filter placeholder="过滤文件名、会话、Agent…" spellcheck="false" autocomplete="off" aria-label="过滤文件"><button type="button" class="fl-clear" data-fl="clear" hidden aria-label="清空过滤" title="清空（Esc）">×</button></label>
          <button type="button" class="fl-iconbtn" data-fl="add" title="添加常用文件：选择文件后固定到文件库（也可以直接把文件拖进来）" aria-label="添加文件">${ICON.plus}</button>
        </div>
        <div data-slot="banner"></div>
        <div class="fl-pins" data-slot="pins"></div>
        <div class="fl-list" data-slot="list" role="listbox" aria-label="文件"></div>
        <footer class="fl-pager" data-slot="pager"></footer>
      </main>
      <aside class="fl-col fl-right" data-slot="detail" aria-label="预览与操作"></aside>
    </div>
    <div class="fl-drop" data-slot="drop" hidden><div>${ICON.pin}<b>松开即固定到文件库</b><span>只记文件位置，不复制文件</span></div></div>
    <input type="file" multiple hidden data-fl-file>`;
    document.body.append(page);
    for (const el of page.querySelectorAll('[data-slot]')) slots[el.dataset.slot] = el;
    filterInput = page.querySelector('[data-fl-filter]');
    // 看列表自己的高度：窗口拉高、固定栏出现都会变
    if (window.ResizeObserver) new window.ResizeObserver(onListResize).observe(slots.list);
    page.addEventListener('click', event => {
      const b = event.target.closest('[data-fl]');
      if (!b || b.disabled || !page.contains(b)) return;
      event.preventDefault();
      void action(b.dataset.fl, b).catch(error => showMessage(error && error.message ? error.message : String(error)));
    });
    page.addEventListener('dblclick', event => { const row = event.target.closest('.fl-row[data-path]'); if (row) void action('open', row); });
    filterInput.addEventListener('input', () => {
      page.querySelector('[data-fl="clear"]').hidden = !filterInput.value;
      clearTimeout(filterTimer);
      filterTimer = setTimeout(() => { st.q = filterInput.value.trim(); st.page = 1; void load(); }, 120);
    });
    filterInput.addEventListener('keydown', onFilterKey);
    page.addEventListener('dragstart', onDragStart);
    page.addEventListener('dragover', onDragOver);
    page.addEventListener('dragleave', e => { if (!page.contains(e.relatedTarget)) slots.drop.hidden = true; });
    page.addEventListener('drop', onDrop);
    page.querySelector('[data-fl-file]').addEventListener('change', e => { const paths = filePaths(e.target.files); e.target.value = ''; if (paths.length) void addPins(paths); });
    page.addEventListener('keydown', e => {
      if (e.target === filterInput) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); move(e.key === 'ArrowDown' ? 1 : -1); }
      else if (e.key === 'Enter' && e.target.closest?.('.fl-row')) { e.preventDefault(); void action('open', e.target.closest('.fl-row')); }
    });
  }

  function place() {
    if (!page || page.hidden) return;
    const rail = document.getElementById('scene-rail'), bar = document.getElementById('app-toolbar'), footer = document.getElementById('hub-system-footer');
    const left = rail && rail.offsetParent !== null ? rail.getBoundingClientRect().right : 0;
    const top = bar ? bar.getBoundingClientRect().bottom : 0;
    const bottom = footer && footer.offsetParent !== null ? footer.getBoundingClientRect().height : 0;
    Object.assign(page.style, { left: left + 'px', top: top + 'px', bottom: Math.max(0, bottom) + 'px' });
  }

  // ---------- 数据 ----------
  // 分面（类型计数、会话列表）只在筛选条件变了时向后端要；只翻页时沿用上一次的。
  const facetKey = () => JSON.stringify([st.q, st.kind, st.sessionKey, st.pinnedOnly]);
  let pageSize = PAGE_SIZE, fitTimer = null;
  // 列表高度变了：停下来 200 毫秒后按新高度重取，停在正在预览的那条所在的一页（没选中就按原来第一行），不换走预览。
  // 位置按上次真正取回来的那一页算：连着拖动时，上一次可能还没取完。
  let loaded = { page: 1, size: PAGE_SIZE };
  function onListResize() {
    clearTimeout(fitTimer);
    fitTimer = setTimeout(() => {
      const next = rowsFor(slots.list?.clientHeight);
      if (!page || page.hidden || !slots.list?.clientHeight || next === pageSize) return;
      const at = (loaded.page - 1) * loaded.size + Math.max(0, items().findIndex(x => x.path === st.selected));
      st.page = Math.floor(at / next) + 1; pageSize = next;
      void load({ reuseFacets: true, resized: true });
    }, 200);
  }
  async function load({ keepSelection = true, reuseFacets = false, resized = false } = {}) {
    const seq = ++loadSeq;
    const key = facetKey();
    const prevFacets = reuseFacets && st.data && st.data.facets && st.facetKey === key ? st.data.facets : null;
    st.loading = true; st.loadingSince = now();
    clearTimeout(skeletonTimer);
    // 250 ms 内回来就不闪骨架；慢了才换成骨架和「已用 X 秒」。
    skeletonTimer = setTimeout(() => {
      if (seq !== loadSeq || !st.loading) return;
      if (st.data && slots.pager) slots.pager.innerHTML = '<span class="fl-busy"><span class="fl-spin"></span>读取中 · <span data-fl-elapsed>已用 0 秒</span></span>';
      else renderList();
      ticker.sync();
    }, 250);
    const asked = { page: st.page, size: pageSize }, before = st.selected;
    const r = await client.list({ q: st.q, kind: st.kind, sessionKey: st.sessionKey, pinnedOnly: st.pinnedOnly, page: st.page, pageSize, ...(prevFacets ? { includeFacets: false } : {}) });
    if (seq !== loadSeq) return;
    st.loading = false; clearTimeout(skeletonTimer); ticker.stop();
    if (!r.ok) { st.error = r.error || '没读到文件库'; st.missing = !!r.missing; st.data = null; st.index = null; }
    else {
      if (prevFacets && !r.facets) r.facets = prevFacets;
      if (r.facets) st.facetKey = key;
      st.error = ''; st.missing = false; st.data = r;
      if (r.index) st.index = r.index;
      const list = items();
      loaded = asked;
      // 预览的是顶上常用条里的文件：它不在这一页，改高度时也不换走
      const pinnedOpen = resized && st.pins.some(x => x.path === st.selected);
      if (!keepSelection || (!pinnedOpen && !list.some(x => x.path === st.selected))) st.selected = list[0]?.path || '';
      // 页码超出（删掉条目后）退回最后一页。
      const pi = F.pageInfo(st.page, pageSize, r.total);
      if (pi.page !== st.page && r.total > 0) { st.page = pi.page; return load({ keepSelection, reuseFacets, resized }); }
    }
    render();
    if (!resized || st.selected !== before) void loadDetail(); // 只改高度、还是同一个文件：预览不重读
  }
  async function loadPins() {
    const r = await client.list({ pinnedOnly: true, page: 1, pageSize: 4, includeFacets: false });
    st.pins = r.ok && Array.isArray(r.items) ? r.items : [];
    renderPins();
  }
  let detailSeq = 0;
  async function loadDetail() {
    const it = selectedItem();
    const seq = ++detailSeq;
    st.history = null; st.peek = null;
    renderDetail();
    if (!it) return;
    const [h, peek] = await Promise.all([client.history(it.path), P.peekFile(it)]);
    if (seq !== detailSeq) return;
    st.history = h.ok ? (h.entries || []) : { error: h.error };
    st.peek = peek;
    renderDetail();
  }

  // ---------- 画 ----------
  function render() {
    if (!page) return;
    renderLeft(); renderBanner(); renderPins(); renderList(); renderPager(); renderDetail();
  }

  function renderLeft() {
    const d = st.data, facets = d?.facets || {}, kinds = facets.kinds || {};
    const total = Number(kinds.all ?? d?.total ?? 0);
    slots.sub.textContent = d ? `Agent 生成或改过的文件，共 ${F.countText(total)} 个` : 'Agent 生成或改过的文件';
    slots.seg.innerHTML = [['0', '全部'], ['1', '已固定']].map(([v, t]) => `<button type="button" role="tab" data-fl="pinned" data-v="${v}" aria-selected="${String(st.pinnedOnly) === (v === '1' ? 'true' : 'false')}">${t}</button>`).join('');
    slots.kinds.innerHTML = F.KINDS.map(k => {
      const n = Number(kinds[k.key] ?? (k.key === 'all' ? total : 0)) || 0;
      const on = st.kind === k.key;
      return `<button type="button" class="fl-facet${on ? ' is-on' : ''}${!n && k.key !== 'all' ? ' is-zero' : ''}" role="option" aria-selected="${on}" data-fl="kind" data-k="${k.key}"><i class="fl-badge sm k-${k.key}">${k.key === 'all' ? '全' : esc(F.badgeOf({ ext: { sheet: 'xlsx', doc: 'docx', slide: 'pptx', code: 'py', web: 'html', image: 'png', other: '' }[k.key] }))}</i><span>${k.label}</span><em>${d ? F.countText(n) : ''}</em></button>`;
    }).join('');
    const sessions = Array.isArray(facets.sessions) ? facets.sessions : [];
    const pages = Math.max(1, Math.ceil(sessions.length / SESSIONS_PER_PAGE));
    st.sessionsPage = Math.min(st.sessionsPage, pages - 1);
    const shown = sessions.slice(st.sessionsPage * SESSIONS_PER_PAGE, (st.sessionsPage + 1) * SESSIONS_PER_PAGE);
    slots.sesspager.innerHTML = pages > 1
      ? `<button type="button" data-fl="sesspage" data-d="-1" ${st.sessionsPage ? '' : 'disabled'} aria-label="上一组">‹</button><span>${st.sessionsPage + 1}/${pages}</span><button type="button" data-fl="sesspage" data-d="1" ${st.sessionsPage < pages - 1 ? '' : 'disabled'} aria-label="下一组">›</button>`
      : '<span>按最近</span>';
    slots.sessions.innerHTML = `<button type="button" class="fl-facet${!st.sessionKey ? ' is-on' : ''}" role="option" aria-selected="${!st.sessionKey}" data-fl="session-filter" data-key=""><i class="fl-dot" style="background:var(--hw-line-strong)"></i><span>全部会话</span><em>${d ? F.countText(total) : ''}</em></button>`
      + shown.map(s => `<button type="button" class="fl-facet${st.sessionKey === s.key ? ' is-on' : ''}" role="option" aria-selected="${st.sessionKey === s.key}" data-fl="session-filter" data-key="${esc(s.key)}" title="${esc(s.title)}"><i class="fl-dot" style="background:${F.dotColor(s.key)}"></i><span data-i18n-skip>${esc(s.title || '未命名会话')}</span><em>${F.countText(s.count)}</em></button>`).join('')
      + (d && !sessions.length ? '<p class="fl-facet-empty">还没有来源会话</p>' : '');
    const info = F.indexInfo(st.index || d?.index);
    slots.foot.innerHTML = `<div class="fl-index is-${info.state}">${info.state === 'building' ? `<span class="fl-bar"><i style="width:${info.pct}%"></i></span>` : ''}<span class="fl-index-t"><i class="fl-led"></i>${esc(info.text || (st.missing ? '文件库服务未就绪' : '正在读取索引…'))}</span></div><p>只记文件位置，不复制文件；固定的文件也只存路径。</p>`;
  }

  function renderBanner() {
    const info = F.indexInfo(st.index || st.data?.index);
    if (info.state === 'building' || info.state === 'waiting-idle') {
      slots.banner.innerHTML = `<div class="fl-banner"><span class="fl-bar"><i style="width:${info.pct}%"></i></span><b>${esc(info.text)}</b><span>边建边可搜，新文件会陆续出现</span></div>`;
    } else if (info.state === 'error' && st.data) {
      slots.banner.innerHTML = `<div class="fl-banner is-bad"><b>${esc(info.text)}</b><button type="button" class="fl-link" data-fl="retry">重试</button></div>`;
    } else slots.banner.innerHTML = '';
  }

  function badge(item, cls = '') { const k = F.kindOf(item); return `<i class="fl-badge ${cls} k-${k}">${esc(F.badgeOf(item))}</i>`; }

  function renderPins() {
    if (!slots.pins) return;
    const pins = st.pins.slice(0, 4);
    if (!pins.length || st.pinnedOnly) { slots.pins.innerHTML = ''; slots.pins.hidden = true; return; }
    slots.pins.hidden = false;
    slots.pins.innerHTML = `<span class="fl-pins-cap">${ICON.pin}常用</span>` + pins.map(p => `<button type="button" class="fl-pin${p.path === st.selected ? ' is-sel' : ''}${p.exists === false ? ' is-gone' : ''}" data-fl="select" data-path="${esc(p.path)}" title="${esc(p.path)}" draggable="true">${badge(p, 'sm')}<span data-i18n-skip>${esc(p.name || F.nameOf(p.path))}</span></button>`).join('');
  }

  function rowHtml(item) {
    const sel = item.path === st.selected, gone = item.exists === false;
    const name = item.name || F.nameOf(item.path);
    const meta = [item.sessionTitle ? `<span data-i18n-skip>${esc(item.sessionTitle)}</span>` : '', item.agentLabel ? `<span data-i18n-skip>${esc(item.agentLabel)}</span>` : '', `${esc(F.timeText(item.ts, now()))} ${F.opText(item.op)}`].filter(Boolean).join('<b>·</b>');
    return `<div class="fl-row${sel ? ' is-sel' : ''}${gone ? ' is-gone' : ''}" role="option" tabindex="${sel ? 0 : -1}" aria-selected="${sel}" data-fl="select" data-path="${esc(item.path)}" draggable="${gone ? 'false' : 'true'}" title="${esc(item.path)}">
      ${badge(item)}
      <div class="fl-row-main"><div class="fl-name"><span data-i18n-skip>${F.markHtml(name, F.localRanges(name, st.q))}</span>${item.pinned ? `<i class="fl-pinned" title="已固定">${ICON.pin}</i>` : ''}</div>
      <div class="fl-meta"><i class="fl-dot" style="background:${F.dotColor(item.sessionKey)}"></i>${meta}</div></div>
      <span class="fl-size">${gone ? '<em class="fl-gone-tag">已不在原位置</em>' : esc(F.sizeText(item.sizeBytes))}</span>
    </div>`;
  }

  function stateHtml({ icon = ICON.empty, title, text, actions = '' }) {
    return `<div class="fl-state"><div class="fl-state-ico">${icon}</div><h3>${title}</h3><p>${text}</p>${actions ? `<div class="fl-state-act">${actions}</div>` : ''}</div>`;
  }

  function renderList() {
    if (!slots.list) return;
    // 第一次读还没回来：骨架 +「已用 X 秒」；之后翻页、筛选时保留旧列表，页脚显示忙碌，回来再换。
    if (st.loading && !st.data && !st.error) {
      slots.list.innerHTML = `<div class="fl-skel-head"><span class="fl-spin"></span>正在读取文件库… <span data-fl-elapsed>已用 ${Math.max(0, Math.round((now() - st.loadingSince) / 1000))} 秒</span></div>` + Array.from({ length: 6 }, () => '<div class="fl-skel"></div>').join('');
      return;
    }
    if (st.error) {
      slots.list.innerHTML = stateHtml({ icon: ICON.alert,
        title: st.missing ? '文件库服务还没就绪' : '文件库没读出来',
        text: st.missing ? '这个版本的文件库服务还没启动。重试一次；仍不行就先用「会话搜索」找回文件所在的会话。' : `原因：${esc(st.error)}。可以重试，或先用会话搜索。`,
        actions: '<button type="button" class="fl-btn primary" data-fl="retry">重试</button><button type="button" class="fl-btn" data-fl="dedicated" data-src="sessions">去会话搜索</button>',
      });
      return;
    }
    const list = items();
    if (!list.length) {
      const info = F.indexInfo(st.index || st.data?.index);
      if (st.q || st.kind !== 'all' || st.sessionKey || st.pinnedOnly) {
        const what = st.q ? `没找到“${esc(st.q)}”` : st.pinnedOnly ? '还没有固定的文件' : '这个筛选下没有文件';
        const tip = st.pinnedOnly ? '选中任意文件后点右侧「固定」，或点过滤框旁的「+」添加文件；固定的文件排在最上面。'
          : info.state === 'building' ? `索引还在建立中（已可搜 ${F.countText(info.searchable)} 个），稍等会出现更多结果。` : '换个关键词，或放宽筛选；也可以用统一搜索查会话、邮件和 PPT。';
        slots.list.innerHTML = stateHtml({ icon: ICON.search.replace('aria-hidden="true"', 'aria-hidden="true" class="fl-state-svg"'), title: what, text: tip,
          actions: `${st.q || st.kind !== 'all' || st.sessionKey || st.pinnedOnly ? '<button type="button" class="fl-btn" data-fl="reset">清除筛选</button>' : ''}${st.q ? '<button type="button" class="fl-btn primary" data-fl="unified">在统一搜索里找</button>' : ''}` });
        return;
      }
      if (info.state === 'building' || info.state === 'waiting-idle') {
        slots.list.innerHTML = stateHtml({ title: '正在建立文件索引', text: `正在从你的会话记录里找出 Agent 生成和改过的文件，已可搜 ${F.countText(info.searchable)} 个。不用等，建好的会陆续出现在这里。`,
          actions: `<span class="fl-bar wide"><i style="width:${info.pct}%"></i></span>` });
        return;
      }
      // 全新用户：一个文件都还没有。
      slots.list.innerHTML = stateHtml({ title: '这里会自动收好你的文件',
        text: '让 Agent 在会话里生成或修改文件（报告、表格、代码、PPT…），它们会自动出现在这里，按今天、昨天、本周归好。<br>常用的文件也可以直接拖进来固定。',
        actions: `${openNewSession ? '<button type="button" class="fl-btn primary" data-fl="new-session">新建会话试试</button>' : ''}<button type="button" class="fl-btn" data-fl="add">添加常用文件</button>` });
      return;
    }
    slots.list.innerHTML = F.groupByDay(list, now()).map(g => `<div class="fl-group" role="presentation"><div class="fl-group-h"><b>${g.label}</b>${g.sub ? `<span>${esc(g.sub)}</span>` : ''}</div>${g.items.map(rowHtml).join('')}</div>`).join('');
  }

  function renderPager() {
    if (!slots.pager) return;
    if (!st.data || !items().length) { slots.pager.innerHTML = ''; return; }
    const pi = F.pageInfo(st.page, pageSize, st.data.total);
    slots.pager.innerHTML = `<span>${pi.text}</span><div class="fl-pages">${pi.pages > 1 ? `<button type="button" data-fl="page" data-p="${pi.page - 1}" ${pi.page > 1 ? '' : 'disabled'} aria-label="上一页">‹</button>${F.pageButtons(pi.page, pi.pages).map(n => `<button type="button" data-fl="page" data-p="${n}" class="${n === pi.page ? 'is-on' : ''}" aria-current="${n === pi.page ? 'page' : 'false'}">${n}</button>`).join('')}<button type="button" data-fl="page" data-p="${pi.page + 1}" ${pi.page < pi.pages ? '' : 'disabled'} aria-label="下一页">›</button>` : ''}</div>`;
  }

  function historyHtml(it) {
    const h = st.history;
    const n = Math.max(Number(it.versions) || 0, Array.isArray(h) ? h.length : 0);
    if (h == null) return `<div class="fl-hist"><div class="fl-hist-h">版本记录</div><p class="fl-muted">读取中…</p></div>`;
    if (!Array.isArray(h)) return `<div class="fl-hist"><div class="fl-hist-h">版本记录</div><p class="fl-muted">没读到：${esc(h.error || '')}</p></div>`;
    const rows = h.slice(0, 3).map(e => `<button type="button" class="fl-hist-row" data-fl="session" data-key="${esc(e.sessionKey)}" data-title="${esc(e.sessionTitle || '')}" title="打开这次改动所在的会话"><i></i><span>${esc(F.whenText(e.ts, now()))}</span><span data-i18n-skip>${esc(e.agentLabel || '')}</span><span>${F.opText(e.op)}</span></button>`).join('');
    return `<div class="fl-hist"><div class="fl-hist-h">版本记录<span>共 ${F.countText(n || h.length)} 个版本 · 点一条回到当时的会话</span></div>${rows || '<p class="fl-muted">还没有改动记录</p>'}</div>`;
  }

  function renderDetail() {
    if (!slots.detail) return;
    const it = selectedItem();
    if (!it) {
      slots.detail.innerHTML = `<div class="fl-detail-empty">${ICON.eye}<p>${st.error || !items().length ? '有文件后，选中一个在这里预览' : '选中左侧文件，在这里预览'}</p></div>`;
      return;
    }
    const gone = it.exists === false;
    const kindLabel = F.KINDS.find(k => k.key === F.kindOf(it))?.label || '其他';
    const busy = st.busy;
    slots.detail.innerHTML = `<div class="fl-peek-wrap">${P.peekHtml(st.peek, it)}${!gone && openInHubPreview ? `<button type="button" class="fl-peek-open" data-fl="hub-preview" title="用 Hub 的预览面板打开">${ICON.eye}在 Hub 里预览</button>` : ''}</div>
      <h2 class="fl-d-title" data-i18n-skip title="${esc(it.name || F.nameOf(it.path))}">${esc(it.name || F.nameOf(it.path))}</h2>
      <div class="fl-tags"><span class="fl-tag is-brand">${kindLabel}</span><span class="fl-tag">${F.opText(it.op)}</span>${it.sizeBytes != null ? `<span class="fl-tag">${esc(F.sizeText(it.sizeBytes))}</span>` : ''}${it.pinned ? '<span class="fl-tag">已固定</span>' : ''}${gone ? '<span class="fl-tag is-warn">已不在原位置</span>' : ''}</div>
      <dl class="fl-kv">
        <dt>来源会话</dt><dd>${it.sessionKey ? `<button type="button" class="fl-link" data-fl="session" data-key="${esc(it.sessionKey)}" data-title="${esc(it.sessionTitle || '')}" data-i18n-skip><i class="fl-dot" style="background:${F.dotColor(it.sessionKey)}"></i>${esc(it.sessionTitle || '未命名会话')}</button>` : '<span class="fl-muted">手动固定</span>'}</dd>
        <dt>Agent</dt><dd data-i18n-skip>${esc(it.agentLabel || '—')}</dd>
        <dt>时间</dt><dd>${esc(F.whenText(it.ts, now()))} ${F.opText(it.op)}</dd>
        <dt>位置</dt><dd class="fl-path" title="${esc(it.path)}" data-i18n-skip>${esc(F.dirOf(it.path))}</dd>
      </dl>
      <button type="button" class="fl-btn primary block" data-fl="open" ${gone || busy.open ? 'disabled' : ''}>${ICON.open}${busy.open ? '打开中…' : '打开'}</button>
      <div class="fl-grid">
        <button type="button" class="fl-btn" data-fl="reveal" ${gone || busy.reveal ? 'disabled' : ''}>${ICON.folder}${busy.reveal ? '打开中…' : '所在文件夹'}</button>
        <button type="button" class="fl-btn" data-fl="tosession" draggable="${gone ? 'false' : 'true'}" data-path="${esc(it.path)}" ${gone ? 'disabled' : ''} title="点一下新建会话并带上这个文件；也可以直接拖到任意会话的输入框">${ICON.chat}拖进新会话</button>
        <button type="button" class="fl-btn" data-fl="pin" ${busy.pin ? 'disabled' : ''}>${ICON.pin}${busy.pin ? '保存中…' : it.pinned ? '取消固定' : '固定'}</button>
        <button type="button" class="fl-btn" data-fl="copy">${ICON.copy}复制路径</button>
      </div>
      ${historyHtml(it)}`;
  }

  // 只换选中态，不重画整列（保持焦点与滚动）。
  function paintSelection() {
    page.querySelectorAll('.fl-row, .fl-pin').forEach(el => {
      const on = el.dataset.path === st.selected;
      el.classList.toggle('is-sel', on);
      if (el.classList.contains('fl-row')) { el.setAttribute('aria-selected', String(on)); el.tabIndex = on ? 0 : -1; }
    });
  }
  function select(path) {
    if (!path || path === st.selected) return;
    st.selected = path; paintSelection(); void loadDetail();
  }
  function move(delta) {
    const list = items();
    if (!list.length) return;
    const i = Math.max(0, list.findIndex(x => x.path === st.selected));
    const next = list[Math.min(list.length - 1, Math.max(0, i + delta))];
    if (next) { select(next.path); page.querySelector(`.fl-row[data-path="${cssEscape(next.path)}"]`)?.scrollIntoView({ block: 'nearest' }); }
  }
  const cssEscape = s => (window.CSS && window.CSS.escape ? window.CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&'));

  function onFilterKey(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); move(e.key === 'ArrowDown' ? 1 : -1); }
    else if (e.key === 'Enter') { e.preventDefault(); clearTimeout(filterTimer); if (st.q !== filterInput.value.trim()) { st.q = filterInput.value.trim(); st.page = 1; void load(); } else if (st.selected) void action('open', null); }
    else if (e.key === 'Escape' && filterInput.value) { e.preventDefault(); e.stopPropagation(); filterInput.value = ''; page.querySelector('[data-fl="clear"]').hidden = true; st.q = ''; st.page = 1; void load(); }
  }

  // ---------- 拖拽 ----------
  function onDragStart(e) {
    const src = e.target.closest?.('[draggable="true"][data-path]');
    if (!src || !e.dataTransfer) return;
    const paths = [src.dataset.path];
    e.dataTransfer.setData('application/x-hub-files', JSON.stringify(paths));
    e.dataTransfer.setData('text/plain', paths.join('\n'));
    e.dataTransfer.effectAllowed = 'copy';
  }
  const externalDrag = e => !!e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files') && ![...(e.dataTransfer.types || [])].includes('application/x-hub-files');
  function onDragOver(e) { if (!externalDrag(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; slots.drop.hidden = false; }
  function filePaths(files) {
    const out = [];
    let webUtils = null; try { webUtils = require('electron').webUtils; } catch { webUtils = null; }
    for (const f of files || []) { let p = ''; try { p = webUtils?.getPathForFile ? webUtils.getPathForFile(f) : f.path; } catch { p = f && f.path; } if (p) out.push(p); }
    return out;
  }
  function onDrop(e) {
    if (!externalDrag(e)) return;
    e.preventDefault(); slots.drop.hidden = true;
    const paths = filePaths(e.dataTransfer.files);
    if (paths.length) void addPins(paths);
  }
  async function addPins(paths) {
    showMessage(`正在固定 ${paths.length} 个文件…`);
    const r = await client.addPins(paths);
    if (!r.ok) { showMessage(`没固定上：${r.error}`); return; }
    showMessage(`已固定 ${paths.length} 个文件，排在文件库最上面`);
    await Promise.all([loadPins(), load()]);
  }

  // ---------- 操作 ----------
  async function withBusy(key, fn) {
    st.busy[key] = true; renderDetail();
    try { return await fn(); } finally { st.busy[key] = false; renderDetail(); }
  }
  async function action(name, el) {
    const it = selectedItem();
    if (name === 'select') { select(el.dataset.path); return; }
    if (name === 'kind') { st.kind = el.dataset.k || 'all'; st.page = 1; renderLeft(); return load(); }
    if (name === 'session-filter') { st.sessionKey = el.dataset.key || ''; st.page = 1; renderLeft(); return load(); }
    if (name === 'pinned') { st.pinnedOnly = el.dataset.v === '1'; st.page = 1; renderLeft(); return load(); }
    if (name === 'sesspage') { st.sessionsPage = Math.max(0, st.sessionsPage + Number(el.dataset.d || 0)); renderLeft(); return; }
    if (name === 'page') { st.page = Math.max(1, Number(el.dataset.p) || 1); el.classList.add('is-on'); return load({ reuseFacets: true }); }
    if (name === 'clear') { filterInput.value = ''; el.hidden = true; st.q = ''; st.page = 1; filterInput.focus(); return load(); }
    if (name === 'reset') { filterInput.value = ''; page.querySelector('[data-fl="clear"]').hidden = true; Object.assign(st, { q: '', kind: 'all', sessionKey: '', pinnedOnly: false, page: 1 }); renderLeft(); return load(); }
    if (name === 'retry') { el.disabled = true; el.textContent = '重试中…'; return Promise.all([load(), loadPins()]); }
    if (name === 'add') { page.querySelector('[data-fl-file]').click(); return; }
    if (name === 'new-session') { close(); openNewSession?.(); return; }
    if (name === 'unified') { openUnifiedSearch?.(st.q, { full: true }); return; }
    if (name === 'dedicated') { close(); window.__unifiedSearch?.openDedicated?.(el.dataset.src, st.q); return; }
    if (name === 'session') { if (!el.dataset.key) return; close(); await openSessionKey?.(el.dataset.key, el.dataset.title || ''); return; }
    if (!it) return;
    if (name === 'open') {
      await withBusy('open', async () => {
        const r = await client.open(it.path);
        if (r.ok) return;
        // 脚本类文件主进程不交给系统执行：能预览的改在 Hub 里预览，其余提示去「所在文件夹」。
        if (r.blocked && r.preview && openInHubPreview) { close(); openInHubPreview(it.path); showMessage(r.error); return; }
        showMessage(`没打开：${r.error}`);
      });
      return;
    }
    if (name === 'reveal') {
      await withBusy('reveal', async () => {
        const r = await client.reveal(it.path);
        if (r.ok) return;
        showMessage(`没打开所在文件夹：${r.error}`);
      });
      return;
    }
    if (name === 'pin') {
      const want = !it.pinned;
      await withBusy('pin', async () => {
        const r = await client.pin(it.path, want);
        if (!r.ok) { showMessage(`没${want ? '固定' : '取消固定'}：${r.error}`); return; }
        it.pinned = want;
        showMessage(want ? '已固定，常用条里随时能找到' : '已取消固定');
        renderList(); void loadPins();
      });
      return;
    }
    if (name === 'copy') { if (copyText) { await copyText(it.path); showMessage('已复制路径'); } return; }
    if (name === 'tosession') { if (sendToNewSession) { close(); await sendToNewSession([it.path]); } return; }
    if (name === 'hub-preview') { if (openInHubPreview) { close(); openInHubPreview(it.path); } }
  }

  // ---------- 开关 ----------
  const onResize = () => place();
  async function open({ q } = {}) {
    build(); closeOtherPanels();
    hideOtherFullPages(window, '__fileLibraryHide');
    window.setShellNavActive?.('file-library');
    page.hidden = false; document.body.classList.add('filelib-page-open'); place();
    nav()?.classList.add('active');
    window.addEventListener('resize', onResize);
    if (typeof q === 'string') { filterInput.value = q; st.q = q.trim(); st.page = 1; page.querySelector('[data-fl="clear"]').hidden = !q; }
    if (!unsubIndex) unsubIndex = client.onIndexState(onIndexState);
    render();
    if (st.page === 1) pageSize = rowsFor(slots.list?.clientHeight);
    await Promise.all([load(), loadPins()]);
    setTimeout(() => { try { if (!page.hidden && !document.activeElement?.closest?.('#unisearch-bar')) filterInput.focus({ preventScroll: true }); } catch { /* 焦点被别处拿走 */ } }, 0);
  }
  function onIndexState(state) {
    if (!state || typeof state !== 'object') return;
    st.index = state;
    if (!page || page.hidden) return;
    renderLeft(); renderBanner();
    // 建立中：可搜数量变了就重查一次（最多 2 秒一次），列表里的文件陆续出现；建完再查一次。
    const due = state.state === 'ready' ? 0 : Math.max(0, 2000 - (Date.now() - lastIndexReload));
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => { lastIndexReload = Date.now(); if (!page.hidden && !st.loading) void load(); }, due);
    if (!items().length && !st.loading) renderList();
  }
  function close() {
    if (!page || page.hidden) return;
    page.hidden = true; document.body.classList.remove('filelib-page-open');
    document.getElementById('btn-file-library')?.classList.remove('active');
    window.removeEventListener('resize', onResize);
    clearTimeout(reloadTimer); clearTimeout(fitTimer); ticker.stop();
    if (unsubIndex) { unsubIndex(); unsubIndex = null; }
  }
  nav();
  document.addEventListener('click', e => { if (page && !page.hidden && e.target.closest('#scene-rail button:not(#btn-file-library)')) close(); });
  return { open, close, isOpen: () => !!page && !page.hidden, reload: () => load(), state: () => ({ ...st, data: st.data ? { ...st.data } : null }) };
}

module.exports = { createFileLibraryPage, PAGE_SIZE, rowsFor };
