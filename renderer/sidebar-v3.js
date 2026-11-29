'use strict';
// 会话侧栏 A 版（2026-11-28 界面简化 v3）：左图标栏右边那一栏的外框。
//   顶部「＋ 新建会话 ▾」+ 搜索图标；「会话 N | 助理 •」两段切换；会话页是原会话列表（renderer/session-list-renderer.js 的
//   layoutV3 排版：等你处理块、置顶、目录分组），助理页是公司助理入口卡 + 待办 + 最近提问；底部固定「全部目录归档」。
//   原「网页」页签的 AI 网页会话列表原样搬进会话页底部一个可折叠分组「网页会话 N」，有网页会话才出现。
// 只换位置和外观：新建、搜索、在跑一览、归档、详细信息等按钮的节点和事件都是原来的。
// 助理数据只读现有的 company-assistant:status，切到助理页、助理数据变化时才取，不加定时器。

const TAB_KEY = 'hubSidebarTab.v3';
const WEB_COLLAPSED_KEY = 'hubSidebarWebCollapsed';
const TODO_KEYS = ['awaiting', 'commitments'];

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- 纯函数（单测直接测） ----------
// 助理待办：今日简报里「等你回复」「答应别人的事」两栏，按原顺序取前 limit 条。
function assistantTodos(status, limit = 4) {
  const sections = (status && status.brief && Array.isArray(status.brief.sections)) ? status.brief.sections : [];
  const items = [];
  for (const key of TODO_KEYS) {
    const sec = sections.find(s => s && s.key === key);
    for (const i of (sec && Array.isArray(sec.items) ? sec.items : [])) {
      const text = String(i && (i.text || i.subject) || '').trim();
      if (text) items.push({ text, meta: String(i.due || i.waited || '').trim(), key });
    }
  }
  return { total: items.length, items: items.slice(0, limit) };
}
// 最近提问：助理问答记录里最新的 limit 条。
function recentQuestions(status, limit = 4) {
  const chat = status && Array.isArray(status.chat) ? status.chat : [];
  return chat.filter(c => c && String(c.q || '').trim())
    .sort((a, b) => (Number(b.askedAt) || 0) - (Number(a.askedAt) || 0))
    .slice(0, limit).map(c => ({ q: String(c.q).trim(), at: Number(c.askedAt) || 0 }));
}
function readTab(storage) { try { return storage?.getItem(TAB_KEY) === 'assistant' ? 'assistant' : 'session'; } catch { return 'session'; } }

const ICON = {
  search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4-4"/></svg>',
  star: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l1.9 5.2 5.6.3-4.4 3.5 1.5 5.4L12 14.8l-4.6 3.1 1.5-5.4L4.5 9l5.6-.3z"/></svg>',
  chat: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h14v10H9l-4 4z"/></svg>',
  box: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16v4H4zM5 10v9h14v-9M10 14h4"/></svg>',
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
    + `<button type="button" role="tab" data-side-tab="assistant" title="公司助理">助理<i class="sidebar-seg-dot" data-slot="assistant-dot" hidden></i><i class="sidebar-need-dot run sidebar-seg-run" data-slot="assistant-run" hidden></i></button>`;
  const panel = doc.createElement('div');
  panel.className = 'sidebar-assistant'; panel.id = 'sidebar-assistant'; panel.setAttribute('role', 'tabpanel');
  const headerEl = doc.querySelector('#session-sidebar .sidebar-header');
  headerEl?.after(seg);
  seg.after(panel);

  // 网页会话：原列表搬进一个可折叠分组，放在会话列表下面
  const webList = doc.getElementById('web-session-list');
  const list = doc.getElementById('session-list');
  let webGroup = null;
  if (webList && list) {
    webGroup = doc.createElement('section');
    webGroup.className = 'sidebar-web-group'; webGroup.id = 'sidebar-web-group'; webGroup.hidden = true;
    webGroup.innerHTML = `<button type="button" class="sidebar-web-head" aria-expanded="true">${ICON.chev}<span>网页会话</span><span class="sidebar-web-n"></span></button>`;
    list.after(webGroup);
    webGroup.append(webList);
    // 默认折叠（2026-11-29）：网页会话用得少，收在最下面；用户展开过就记住
    let collapsed = true;
    try { collapsed = storage?.getItem(WEB_COLLAPSED_KEY) !== 'false'; } catch {}
    const head = webGroup.querySelector('.sidebar-web-head');
    const applyCollapsed = () => { webGroup.classList.toggle('collapsed', collapsed); head.setAttribute('aria-expanded', String(!collapsed)); };
    head.addEventListener('click', () => { collapsed = !collapsed; try { storage?.setItem(WEB_COLLAPSED_KEY, String(collapsed)); } catch {} applyCollapsed(); });
    const syncWeb = () => {
      const n = webList.querySelectorAll('.ws-item').length;
      webGroup.hidden = n === 0;
      const el = webGroup.querySelector('.sidebar-web-n');
      if (el.textContent !== String(n)) el.textContent = String(n);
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

  let status = null, loading = null;
  function setTab(next) {
    tab = assistantEnabled && next === 'assistant' ? 'assistant' : 'session';
    sidebar.dataset.sideTab = tab;
    for (const b of seg.querySelectorAll('[data-side-tab]')) {
      const on = b.dataset.sideTab === tab;
      b.setAttribute('aria-selected', String(on)); b.classList.toggle('on', on);
    }
    try { storage?.setItem(TAB_KEY, tab); } catch {}
    if (tab === 'assistant') { renderAssistant(); void loadStatus(); }
  }
  seg.addEventListener('click', event => { const b = event.target.closest?.('[data-side-tab]'); if (b) setTab(b.dataset.sideTab); });

  function openAssistantSession() {
    const resident = getResidentAssistant();
    if (resident && resident.id) selectSession(resident.id);
    else void win.__companyAssistantOpenSession?.();
  }
  const openAssistantPage = () => doc.getElementById('btn-company-assistant')?.click();
  function renderAssistant() {
    if (!assistantEnabled) return;
    const resident = getResidentAssistant();
    const state = resident ? (resident.status || '') : '';
    const card = `<button type="button" class="sidebar-assistant-card" data-side-action="assistant-session" title="打开公司助理的 CodeAgent 会话（没开着就恢复或新开一个）">
      <span class="sidebar-assistant-ic">${ICON.star}</span><span class="sidebar-assistant-tx"><b>公司助理</b><small>制度、流程、IT 都能问</small></span>
      <span class="sidebar-assistant-go">${state === 'running' ? '<i class="sidebar-need-dot run"></i>' : ''}<span>打开 ›</span></span></button>`;
    let body;
    if (!status || status.ok === false || status.enabled === false) {
      body = `<p class="sidebar-assistant-note">${status && status.enabled === false ? '助理还没开启：打开后这里会列出它替你整理的待办和最近的提问。' : '待办和最近的提问在助理页里看。'}</p>`;
    } else {
      const todos = assistantTodos(status), qs = recentQuestions(status);
      const todoHtml = todos.items.length
        ? todos.items.map(t => `<button type="button" class="sidebar-assistant-row" data-side-action="assistant-page" title="${esc(t.text)}"><span class="sidebar-assistant-cb"></span><span class="t">${esc(t.text)}</span><span class="m">${esc(t.meta)}</span></button>`).join('')
        : '<p class="sidebar-assistant-note">今天没有等你处理的待办。</p>';
      const qHtml = qs.map(q => `<button type="button" class="sidebar-assistant-row" data-side-action="assistant-page" title="${esc(q.q)}"><span class="sidebar-assistant-q">${ICON.chat}</span><span class="t">${esc(q.q)}</span><span class="m">${esc(q.at ? relativeTime(q.at) : '')}</span></button>`).join('');
      body = `<div class="sidebar-assistant-cap">待办 ${todos.total}<i class="sidebar-tip" title="助理从 WeLink 和日程里替你整理的：等你回复的消息、答应别人的事">i</i></div>${todoHtml}`
        + (qs.length ? `<div class="sidebar-assistant-cap">最近提问</div>${qHtml}` : '');
    }
    panel.innerHTML = card + `<div class="sidebar-assistant-list">${body}</div>`;
    const n = status && Array.isArray(status.chat) ? status.chat.length : 0;
    const count = foot.querySelector('.sidebar-assistant-history .archive-count');
    if (count) count.textContent = n ? String(n) : '';
  }
  function paintDot() {
    const dot = seg.querySelector('[data-slot="assistant-dot"]');
    const n = status && status.enabled !== false ? assistantTodos(status).total : 0;
    dot.hidden = !n || tab === 'assistant';
    dot.title = n ? `助理有 ${n} 条待办` : '';
  }
  async function loadStatus() {
    if (!assistantEnabled || !ipcRenderer) return;
    if (loading) return loading;
    loading = (async () => {
      try { status = await ipcRenderer.invoke('company-assistant:status'); } catch { status = null; }
      finally { loading = null; }
      paintDot();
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
    if (act === 'assistant-session') openAssistantSession();
    else if (act === 'assistant-page') openAssistantPage();
  });

  setTab(tab);
  if (assistantEnabled) void loadStatus();
  return {
    archiveHost: doc.getElementById('sidebar-archive-host'),
    setSessionCount(n) { const el = seg.querySelector('[data-slot="session-count"]'); const t = n ? String(n) : ''; if (el && el.textContent !== t) el.textContent = t; },
    // 后台任务归到助理页：助理页没开时不归，会话列表照旧把它画在会话页
    backgroundInAssistant: () => assistantEnabled,
    setBackgroundSummary({ running = 0, total = 0 } = {}) {
      sidebar.dataset.bgCount = String(total);
      const el = seg.querySelector('[data-slot="assistant-run"]');
      if (el) { el.hidden = !running; el.title = running ? `后台任务 ${running} 个运行中` : ''; }
    },
    setTab, tab: () => tab, refreshAssistant: () => { if (tab === 'assistant') renderAssistant(); },
  };
}

module.exports = { TAB_KEY, assistantTodos, recentQuestions, readTab, installSidebarV3 };
