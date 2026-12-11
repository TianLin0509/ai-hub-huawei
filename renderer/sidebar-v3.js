'use strict';
// 会话侧栏 A 版（2026-11-28 界面简化 v3）：左图标栏右边那一栏的外框。
//   顶部「＋ 新建会话 ▾」+ 搜索图标；「会话 N | 助理 •」两段切换；会话页是原会话列表（renderer/session-list-renderer.js 的
//   layoutV3 排版：等你处理块、置顶、目录分组）；助理页（2026-12-06 改版）第一行是公司助理会话，下面列各功能走卡片或终端时开的会话，
//   行由会话列表画（.sidebar-bg-section），待办和最近提问只在左侧栏的助理页里看；底部固定「全部目录归档」。
//   原「网页」页签的 AI 网页会话列表原样搬进会话页底部一个可折叠分组「网页会话 N」，有网页会话才出现。
// 只换位置和外观：新建、搜索、在跑一览、归档、详细信息等按钮的节点和事件都是原来的。
// 助理数据只读现有的 company-assistant:status（底部「助理历史」的条数），切到助理页、助理数据变化时才取，不加定时器。

const TAB_KEY = 'hubSidebarTab.v3';
const WEB_COLLAPSED_KEY = 'hubSidebarWebCollapsed';


// ---------- 纯函数（单测直接测） ----------
function readTab(storage) { try { return storage?.getItem(TAB_KEY) === 'assistant' ? 'assistant' : 'session'; } catch { return 'session'; } }

const ICON = {
  search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4-4"/></svg>',
  box: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16v4H4zM5 10v9h14v-9M10 14h4"/></svg>',
  trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12M10 11v5M14 11v5"/></svg>',
  right: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
  chev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
  web: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4c2.5 2.5 2.5 13.5 0 16M12 4c-2.5 2.5-2.5 13.5 0 16"/></svg>',
};

function installSidebarV3({ document: doc = globalThis.document, window: win = doc?.defaultView, ipcRenderer = null, storage = win?.localStorage,
  assistantEnabled = false, getResidentAssistant = () => null, selectSession = () => {}, relativeTime = () => '' } = {}) {
  const sidebar = doc?.getElementById('session-sidebar');
  if (!sidebar || sidebar.dataset.sidebarV3) return null;
  sidebar.dataset.sidebarV3 = '1';
  doc.documentElement.dataset.sidebarV3 = '1';

  // 顶部：新建会话 + 搜索图标（原按钮，只改字和外观）
  const label = doc.querySelector('#btn-new .btn-label');
  if (label) label.textContent = '新建会话';
  doc.getElementById('btn-new')?.setAttribute('aria-label', '新建会话');
  const search = doc.getElementById('btn-global-search');
  if (search) {
    search.classList.add('sidebar-search-icon');
    search.setAttribute('aria-label', '搜索历史会话');
    search.title = '搜索历史会话 (Ctrl+Shift+F)';
    const header = doc.querySelector('#session-sidebar .sidebar-header');
    if (header && !header.querySelector('.sidebar-head-row')) {
      const row = doc.createElement('div'); row.className = 'sidebar-head-row';
      const wrap = doc.getElementById('new-session-wrapper');
      if (wrap) { header.insertBefore(row, wrap); row.append(wrap, search); }
    }
  }

  // 两段切换
  let tab = assistantEnabled ? readTab(storage) : 'session';
  const seg = doc.createElement('div');
  seg.className = 'sidebar-seg'; seg.setAttribute('role', 'tablist'); seg.setAttribute('aria-label', '会话与助理');
  seg.hidden = !assistantEnabled;
  seg.innerHTML = `<button type="button" role="tab" data-side-tab="session">会话<span class="sidebar-seg-n" data-slot="session-count"></span></button>`
    + `<button type="button" role="tab" data-side-tab="assistant" title="公司助理和各功能开的会话">助理<i class="sidebar-need-dot run sidebar-seg-run" data-slot="assistant-run" hidden></i></button>`;
  const panel = doc.createElement('div');
  panel.className = 'sidebar-assistant'; panel.id = 'sidebar-assistant'; panel.setAttribute('role', 'tabpanel');
  const headerEl = doc.querySelector('#session-sidebar .sidebar-header');
  headerEl?.after(seg);
  seg.after(panel);

  // 网页会话与圆桌群聊：树形展示在会话栏（圆桌父节点 + 下属 AI 网页成员子节点 + 独立网页），沿用用户折叠偏好
  const webList = doc.getElementById('web-session-list');
  const list = doc.getElementById('session-list');
  let webGroup = null;
  if (webList && list) {
    webGroup = doc.createElement('section');
    webGroup.className = 'sidebar-web-group'; webGroup.id = 'sidebar-web-group'; webGroup.hidden = true;
    webGroup.innerHTML = `<button type="button" class="sidebar-web-head" aria-expanded="true">${ICON.chev}<span>AI 网页与圆桌</span><span class="sidebar-web-n"></span></button>`;
    list.after(webGroup);
    webGroup.append(webList);
    let collapsed = true;
    try { collapsed = storage?.getItem(WEB_COLLAPSED_KEY) !== 'false'; } catch {}
    const head = webGroup.querySelector('.sidebar-web-head');
    const applyCollapsed = () => { webGroup.classList.toggle('collapsed', collapsed); head.setAttribute('aria-expanded', String(!collapsed)); };
    head.addEventListener('click', () => { collapsed = !collapsed; try { storage?.setItem(WEB_COLLAPSED_KEY, String(collapsed)); } catch {} applyCollapsed(); });
    const syncWeb = () => {
      const tables = webList.querySelectorAll('.wrt-sidebar-group').length;
      const standalone = webList.querySelectorAll('.ws-standalone-item').length;
      const legacy = !tables && !standalone ? webList.querySelectorAll('.ws-item').length : 0;
      const n = tables + standalone + legacy;
      webGroup.hidden = n === 0;
      // 数字节点从闭包里的标题按钮取：S2 页脚会把这个按钮挪出网页分组（session-list-renderer.js s2ArrangeFooter）。
      const el = head.querySelector('.sidebar-web-n');
      if (el && el.textContent !== String(n)) el.textContent = String(n);
    };
    new win.MutationObserver(syncWeb).observe(webList, { childList: true, subtree: true });
    applyCollapsed(); syncWeb();
  }

  // 底部固定：归档入口（会话列表把它画进这里），助理页时换成「助理历史」
  const foot = doc.createElement('div');
  foot.className = 'sidebar-v3-foot'; foot.id = 'sidebar-v3-foot';
  foot.innerHTML = '<div id="sidebar-archive-host"></div>'
    + `<button type="button" class="session-archive-entry sidebar-assistant-history" data-side-action="assistant-page" title="打开助理页：问答记录、今天的简报与设置">${ICON.box}<span>助理历史</span><span class="archive-count"></span>${ICON.right}</button>`;
  (webGroup || list)?.after(foot);
  // 「最近删除」入口（负责人 #1153 第 2 项）：原来在「详细信息」条里，A 版把那一条整条收起，入口跟着看不见了。
  // 挪到底部固定区、紧跟在归档下面，一直看得见（同一个按钮节点，点击处理不变）。
  const trashBtn = doc.getElementById('btn-meeting-trash');
  if (trashBtn) {
    trashBtn.classList.add('session-archive-entry', 'sidebar-meeting-trash');
    trashBtn.innerHTML = `${ICON.trash}<span>最近删除</span>`;
    const host = doc.getElementById('sidebar-archive-host');
    if (host) host.after(trashBtn); else foot.prepend(trashBtn);
  }

  let status = null, loading = null;
  function setTab(next) {
    tab = assistantEnabled && next === 'assistant' ? 'assistant' : 'session';
    sidebar.dataset.sideTab = tab;
    for (const b of seg.querySelectorAll('[data-side-tab]')) {
      const on = b.dataset.sideTab === tab;
      b.setAttribute('aria-selected', String(on)); b.classList.toggle('on', on);
    }
    try { storage?.setItem(TAB_KEY, tab); } catch {}
    // 告诉会话列表换页签了：多选跟着清空（复核 r2 P1-3，切到助理页不能带着会话页的多选去右键删除）。
    try { const Ev = doc.defaultView?.CustomEvent; if (Ev) doc.dispatchEvent?.(new Ev('sidebar-tab-change', { detail: { tab } })); } catch { /* 只影响多选清空 */ }
    if (tab === 'assistant') { renderAssistant(); void loadStatus(); }
  }
  seg.addEventListener('click', event => { const b = event.target.closest?.('[data-side-tab]'); if (b) setTab(b.dataset.sideTab); });

  const openAssistantPage = () => doc.getElementById('btn-company-assistant')?.click();
  // 助理页签的行都由会话列表画在 .sidebar-bg-section 里；这里只剩底部「助理历史」的条数。
  panel.hidden = true;
  function renderAssistant() {
    if (!assistantEnabled) return;
    const n = status && Array.isArray(status.chat) ? status.chat.length : 0;
    const count = foot.querySelector('.sidebar-assistant-history .archive-count');
    if (count) count.textContent = n ? String(n) : '';
  }
  async function loadStatus() {
    if (!assistantEnabled || !ipcRenderer) return;
    if (loading) return loading;
    loading = (async () => {
      try { status = await ipcRenderer.invoke('company-assistant:status'); } catch { status = null; }
      finally { loading = null; }
      if (tab === 'assistant') renderAssistant();
    })();
    return loading;
  }
  let changedTimer = null;
  ipcRenderer?.on?.('company-assistant:changed', () => {
    if (tab === 'assistant') { void loadStatus(); return; }
    if (changedTimer) return;
    changedTimer = win.setTimeout(() => { changedTimer = null; void loadStatus(); }, 10000);
  });
  sidebar.addEventListener('click', event => {
    const act = event.target.closest?.('[data-side-action]')?.dataset.sideAction;
    if (act === 'assistant-page') openAssistantPage();
  });

  setTab(tab);
  if (assistantEnabled) void loadStatus();
  return {
    archiveHost: doc.getElementById('sidebar-archive-host'),
    setSessionCount(n) { const el = seg.querySelector('[data-slot="session-count"]'); const t = n ? String(n) : ''; if (el && el.textContent !== t) el.textContent = t; },
    // 功能会话归到助理页：助理页没开时不归，会话列表照旧把后台任务画在会话页
    backgroundInAssistant: () => assistantEnabled,
    setBackgroundSummary({ running = 0, total = 0 } = {}) {
      sidebar.dataset.bgCount = String(total);
      const el = seg.querySelector('[data-slot="assistant-run"]');
      if (el) { el.hidden = !running; el.title = running ? `功能会话 ${running} 个运行中` : ''; }
    },
    setTab, tab: () => tab, refreshAssistant: () => { if (tab === 'assistant') renderAssistant(); },
  };
}

module.exports = { TAB_KEY, readTab, installSidebarV3 };
