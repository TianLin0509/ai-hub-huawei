'use strict';
// 圆桌群聊界面（2026-10-28 起，2026-12-07 升级为 AI圆桌lite 统一阅读页 + 下属成员网页架构）：
// - 每场圆桌在左侧栏对应 1 个圆桌父节点 + 多个下属 AI 网页成员子节点（成员与网页一一对应）。
// - 2026-12-21 重做（用户反馈底部操作区占掉近一半高度、按钮难看）：阅读区占满，操作收成底部一个输入框。
//   左侧轮次记录可收起（支持搜索回看，满 2 轮自动出现）；三种阅读方式：单篇 / 对读 / 并排；
//   成员状态并进成员页签，每位成员的操作（复制、引用、原网页、重新提取、重新发送、停止、跳过…）都在它的回答下面；
//   输入框下选下一轮方式：同题提问/独立迭代、观点讨论[互挑错/取长补短]、互相激发、队长总结；提示词和预览在弹层里。
// - 输入框是常驻节点，回答流式刷新时不重建：正在打的字、输入法候选、打开的菜单和弹层都不受影响。
// - 每轮标题行：「复制整轮」「交给 CodeAgent」（2026-12-13：打开新建会话窗口，本轮材料放进新会话输入框、不发送，见 core/web-roundtable/codeagent-handoff.js）。
//   成员报错属于登录、人机验证、额度、网页打不开时，报错下面指向 AI圆桌lite（core/web-roundtable/lite-hint.js）。
// - 同时支持主区打开与右分屏挂载（createSplitView）。
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ACTIVE = new Set(['queued', 'preparing', 'sending', 'sent', 'streaming', 'unconfirmed']);
const SITE_ORDER = ['deepseek', 'chatgpt', 'gemini', 'kimi', 'qwen', 'doubao'];
const SITE_NAMES = { deepseek: 'DeepSeek', chatgpt: 'ChatGPT', gemini: 'Gemini', kimi: 'Kimi', qwen: '千问', doubao: '豆包' };
const { TEMPLATES } = require('../core/web-roundtable/hub-prompts');
const liteHint = require('../core/web-roundtable/lite-hint');
const codeagentHandoff = require('../core/web-roundtable/codeagent-handoff');

let md = null;
function markdown(text) {
  if (!md) {
    const { marked } = require('marked');
    const purify = require('dompurify');
    md = t => purify.sanitize(marked.parse(t, { gfm: true, breaks: false }));
  }
  try { return md(String(text || '')); } catch { return '<pre>' + esc(text) + '</pre>'; }
}
function logoHtml(m) {
  if (m?.logo) return `<span class="ai-logo logo-${esc(m.logo)} ws-logo"></span>`;
  return `<span class="ws-logo ws-logo-text">${esc(String(m?.siteName || m?.name || '?').slice(0, 1))}</span>`;
}
function formatClock(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch { return ''; }
}
function charCount(text) {
  return Array.from(String(text || '').trim()).length;
}
// 失败互指（2026-12-13）：成员报错属于登录、人机验证、额度、网页打不开时，在报错下面指向 AI圆桌lite；其他报错不出这一行。
function liteHintRow(errorText) {
  if (!liteHint.liteHintKind(errorText) || !liteHint.litePageUrl()) return '';
  return `<p class="wrt-lite-hint">${esc(liteHint.HINT_TEXT)} <button type="button" class="wrt-link-btn" data-wrt-lite>${esc(liteHint.LINK_TEXT)}</button></p>`;
}
const ICONS = {
  history: '<path d="M3.5 5.5h13M3.5 10h13M3.5 14.5h8"/>',
  full: '<path d="M7.5 3.5h-4v4M12.5 3.5h4v4M7.5 16.5h-4v-4M12.5 16.5h4v-4"/>',
  exitFull: '<path d="M3.5 7.5h4v-4M16.5 7.5h-4v-4M3.5 12.5h4v4M16.5 12.5h-4v4"/>',
  more: '<path d="M4.5 10h.01M10 10h.01M15.5 10h.01" stroke-width="2.4"/>',
  close: '<path d="M5 5l10 10M15 5L5 15"/>',
};
const icon = name => `<svg class="wi" viewBox="0 0 20 20" aria-hidden="true">${ICONS[name]}</svg>`;
// 内容没变就不动节点：打开着的下拉框、正在编辑的提示词不会被后台刷新打断。
function setHtml(el, html) {
  if (el.__wrtHtml === html) {
    // 节点没换，但用户可能动过下拉框或勾选框而状态没跟着变（选了重复成员、切队长失败）：把显示拉回状态值。
    for (const s of el.querySelectorAll('select')) { const i = Math.max(0, [...s.options].findIndex(o => o.defaultSelected)); if (s.selectedIndex !== i) s.selectedIndex = i; }
    for (const c of el.querySelectorAll('input[type="checkbox"]')) if (c.checked !== c.defaultChecked) c.checked = c.defaultChecked;
    return false;
  }
  el.__wrtHtml = html;
  el.innerHTML = html;
  return true;
}
// 让「正在打开…」先画出来再干活：窗口可见时等两帧；后台或隐藏的窗口里帧回调不来，最多等 50 毫秒。
function afterPaint(win) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, 50);
    try { win.requestAnimationFrame(() => win.requestAnimationFrame(() => { clearTimeout(timer); resolve(); })); } catch { /* 没有帧回调就靠计时 */ }
  });
}

function createWebRoundtableUi({
  document, window, ipcRenderer,
  beforeShow = () => {}, afterShow = () => {}, afterLeave = () => {},
  openWebSession = () => {}, showToast = () => {}, copyText = null,
  onSessionClosed = null,
  // 「交给 CodeAgent」：打开新建会话窗口（参数同 openNewSessionModal：kind、handoffDraft、handoffLocalOnly）；没给就不出这个按钮。
  openNewSession = null,
}) {
  let data = { tables: [], candidates: [] };
  const subscribers = new Set();
  const notifySubscribers = () => { for (const fn of subscribers) { try { fn(data); } catch {} } };

  let style = 'debate', depth = '简要结论', layout = 'a', customTemplates = {};
  let historyOpen = null; // null = 自动：满 2 轮才显示轮次记录；用户点过开关后按用户的来
  let defaultSites = ['deepseek', 'chatgpt', 'kimi'];
  try {
    const saved = JSON.parse(window.localStorage.getItem('hubWebRoundtablePrefs') || '{}');
    if (saved.style === 'collab') style = 'collab';
    if (saved.depth === '深入分析') depth = '深入分析';
    if (['a', 'b', 'c'].includes(saved.layout)) layout = saved.layout;
    if (Array.isArray(saved.sites) && saved.sites.length >= 2) defaultSites = saved.sites.filter(s => SITE_ORDER.includes(s));
    if (typeof saved.historyOpen === 'boolean') historyOpen = saved.historyOpen;
    if (saved.customTemplates && typeof saved.customTemplates === 'object') customTemplates = { ...saved.customTemplates };
  } catch {}
  const savePrefs = () => {
    try {
      window.localStorage.setItem('hubWebRoundtablePrefs', JSON.stringify({
        style, depth, layout, historyOpen, sites: defaultSites, customTemplates,
      }));
    } catch {}
  };

  async function call(channel, payload) {
    const result = await ipcRenderer.invoke(channel, payload);
    if (!result || result.ok === false) throw Object.assign(new Error(result?.error || '没有收到结果，请重试'), { state: result });
    return result;
  }
  const report = e => showToast(e?.message || String(e));
  function openLitePage() {
    const url = liteHint.litePageUrl();
    if (!url) return;
    void Promise.resolve(ipcRenderer.invoke('open-external-url', url)).then(r => {
      if (r && r.success === false) throw new Error('系统浏览器没能打开 AI圆桌lite 下载页，请稍后重试');
      showToast('已在系统浏览器打开 AI圆桌lite 下载页');
    }).catch(report);
  }
  async function writeClipboard(text) {
    if (copyText) await copyText(text);
    else await window.navigator.clipboard.writeText(text);
  }

  function templateKeyFor(kind, st) {
    if (kind === 'discuss') return st === 'collab' ? 'discuss.collab' : 'discuss.debate';
    if (kind === 'inspire') return 'inspire';
    if (kind === 'summary') return 'summary';
    return '';
  }
  function activeTemplateFor(kind, st) {
    const key = templateKeyFor(kind, st);
    return key ? (customTemplates[key] || TEMPLATES[key] || '') : '';
  }

  // 挂载一套完整的圆桌群聊表面（主面板与右分屏共用同一套逻辑，状态各自独立）
  // 窗口只有一个：owner 是正占着全屏的那块圆桌；界面已还原而窗口没退成时 on 仍为 true、owner 为空，下一块圆桌显示时补退。
  const windowState = { on: false, owner: null };
  function mountSurface(host, { isSplit = false, initialTableId = null, onRequestClose = null } = {}) {
    let tableId = initialTableId;
    let setup = false, editingTableId = null;
    let pickedSites = new Set(defaultSites), captainSite = 'deepseek';
    let roundId = null, searchQuery = '';
    let activeMemberA = '', activeMemberB = '';
    let nextKind = 'ask';
    let editingPreset = false, previewList = null;
    let busyAction = false, pendingPaint = false;
    let menuOpen = false, freshAsk = null;       // freshAsk：null = 第一轮默认开新对话，追问默认接着原对话
    let fullscreen = false, fullscreenPending = false, leftWhilePending = false, disposed = false;
    const jobBusy = new Map();                   // jobId → { act, table }，点下去按钮立刻变「…中」；用对象身份区分先后两次请求
    const drafts = new Map();                    // 圆桌 id → 没发出去的草稿
    let shownTable = null;

    const root = document.createElement('div');
    root.className = 'wrt-surface' + (isSplit ? ' is-split-pane' : '');
    root.innerHTML = `<header class="wrt-bar"></header><div class="wrt-main">
      <div class="wrt-setup" hidden></div>
      <div class="wrt-desktop">
        <aside class="wrt-timeline" hidden>
          <input type="search" class="wrt-time-search" placeholder="搜索提问与回答" aria-label="搜索提问与回答">
          <nav class="wrt-time-list" aria-label="轮次历史"></nav><div class="wrt-time-foot" hidden></div>
        </aside>
        <div class="wrt-work">
          <div class="wrt-reading-scroll"><div class="wrt-reading"></div></div>
          <section class="wrt-composer" aria-label="下一轮">
            <div class="wrt-pop" hidden></div>
            <div class="wrt-box"><div class="wrt-sub-row" hidden></div>
              <textarea class="wrt-draft-input" rows="1" aria-label="提问内容"></textarea><div class="wrt-actions"></div></div>
          </section>
        </div>
      </div></div>`;
    host.append(root);
    const barEl = root.querySelector('.wrt-bar');
    const setupEl = root.querySelector('.wrt-setup'), desktopEl = root.querySelector('.wrt-desktop');
    const timelineEl = root.querySelector('.wrt-timeline'), timeListEl = root.querySelector('.wrt-time-list'), timeFootEl = root.querySelector('.wrt-time-foot');
    const scrollEl = root.querySelector('.wrt-reading-scroll'), readingEl = root.querySelector('.wrt-reading');
    const popEl = root.querySelector('.wrt-pop'), subEl = root.querySelector('.wrt-sub-row'), actionsEl = root.querySelector('.wrt-actions');
    const draftEl = root.querySelector('.wrt-draft-input');
    function sizeDraft() {
      draftEl.style.height = 'auto';
      if (draftEl.scrollHeight) draftEl.style.height = Math.min(180, Math.max(44, draftEl.scrollHeight)) + 'px';
    }

    const fullscreenTarget = isSplit ? root : host;
    function applyFullscreen(on) {
      if (fullscreen === on) return;
      fullscreen = on;
      if (on) windowState.owner = root; else if (windowState.owner === root) windowState.owner = null;
      fullscreenTarget.classList.toggle('wrt-fullscreen', on);
      document.body.classList.toggle('wrt-fullscreen-active', on);
      if (!disposed) paint();
    }
    const strayWindow = () => windowState.on && !windowState.owner;
    async function setFullscreen(on) {
      if (fullscreenPending || (on ? fullscreen : !fullscreen && !strayWindow())) return;
      fullscreenPending = true; leftWhilePending = false;
      try {
        const r = await ipcRenderer.invoke('preview:set-immersive', on);
        if (!r?.ok) throw new Error(r?.error || (on ? '窗口未能切换全屏' : '窗口未能退出全屏'));
        windowState.on = on && !leftWhilePending;
        applyFullscreen(windowState.on);
      } catch (e) {
        // 退不出去时保持全屏样子，「退出全屏」按钮还在、可以再点；圆桌已经收起的就必须把界面还回去。
        if (!on && (disposed || host.hidden)) applyFullscreen(false);
        report(new Error(`全屏切换失败：${e.message}`));
      } finally { fullscreenPending = false; }
      // 切换途中圆桌被关掉了：把窗口还原，不留一个空的全屏窗口。
      if (fullscreen && (disposed || host.hidden)) await setFullscreen(false);
    }
    const onImmersiveState = (_e, state) => { if (state?.active !== false) return; leftWhilePending = true; windowState.on = false; applyFullscreen(false); };
    ipcRenderer.on('preview:immersive-state', onImmersiveState);

    function currentTable() {
      return data.tables.find(t => t.id === tableId) || null;
    }
    function memberOf(table, id) {
      return table.memberInfo.find(m => m.id === id) || { id, name: '已关闭的网页', exists: false, site: '' };
    }
    // 「交给 CodeAgent」：材料拼好（太长写成文件）后打开新建会话窗口，预选 CodeAgent，建好后材料进输入框、不发送。
    const handoff = codeagentHandoff.createHandoffRunner({
      prepare: ({ table, round }) => codeagentHandoff.prepareHandoff({
        table, round, memberName: id => memberOf(table, id).name, dataDir: require('../core/data-dir').getHubDataDir(),
      }),
      // 材料写成了本机文件时只建本机会话（远程 CodeAgent 读不到本机路径），窗口里说明原因（newSessionOptions 带 handoffLocalOnly）。
      open: prepared => openNewSession(codeagentHandoff.newSessionOptions(prepared)),
      onChange: () => paint(),
      afterPaint: () => afterPaint(window),
    });
    function handoffButtonHtml(round, doneCount) {
      if (typeof openNewSession !== 'function' || !round || doneCount < 1) return '';
      const view = codeagentHandoff.buttonView(handoff.state(), round.id);
      return (view.error ? `<span class="wrt-handoff-err" role="alert">${esc(view.error)}</span>` : '')
        + `<button type="button" class="wrt-link-btn" data-wrt="handoff-codeagent"${view.disabled ? ' disabled aria-busy="true"' : ''}`
        + ` title="新建一个 CodeAgent 会话，把本轮的原问题和各成员的完整回答放进它的输入框（不会自动发送）">${esc(view.label)}</button>`;
    }

    function historyVisible(table) {
      if (setup || !table) return false;
      return historyOpen === null ? !isSplit && table.rounds.length > 1 : historyOpen;
    }
    function paintHeader(table) {
      const showing = historyVisible(table);
      const name = setup ? `<strong class="wrt-caption">${editingTableId ? '编辑成员' : '新建圆桌'}</strong>`
        : data.tables.length > 1
          ? `<select class="wrt-pick" aria-label="切换圆桌群聊">${data.tables.map(t => `<option value="${esc(t.id)}"${t.id === tableId ? ' selected' : ''}>${esc(t.title || '新的圆桌')}${t.busy ? ' · 进行中' : ''}</option>`).join('')}</select>`
          : '<strong class="wrt-caption">AI圆桌</strong>';
      const inTable = !!table && !setup;
      setHtml(barEl, (inTable ? `<button type="button" class="wrt-ghost wrt-icon" data-wrt="toggle-history" aria-expanded="${showing}" aria-label="轮次记录" title="${showing ? '收起轮次记录' : '轮次记录'}">${icon('history')}</button>` : '')
        + name + '<span class="wrt-spacer"></span>'
        + (!setup ? '<button type="button" class="wrt-ghost" data-wrt="new">新建圆桌</button>' : '')
        + `<button type="button" class="wrt-ghost" data-wrt="fullscreen" aria-pressed="${fullscreen}" title="${fullscreen ? '退出全屏（Esc）' : '圆桌铺满屏幕，Esc 退出'}">${icon(fullscreen ? 'exitFull' : 'full')}${fullscreen ? '退出全屏' : '全屏'}</button>`
        + (inTable ? `<button type="button" class="wrt-ghost wrt-icon" data-wrt="toggle-menu" aria-haspopup="menu" aria-expanded="${menuOpen}" aria-label="更多" title="更多">${icon('more')}</button>` : '')
        + (!isSplit && onRequestClose ? `<button type="button" class="wrt-ghost wrt-icon" data-wrt="close" aria-label="返回" title="返回">${icon('close')}</button>` : '')
        + (inTable && menuOpen ? '<div class="wrt-menu" role="menu">'
          + table.memberInfo.filter(m => m.exists).map(m => `<button type="button" role="menuitem" data-wrt-open-member="${esc(m.id)}">打开 ${esc(m.name)} 网页</button>`).join('')
          + '<hr><button type="button" role="menuitem" data-wrt="edit-members">编辑成员</button>'
          + '<button type="button" role="menuitem" data-wrt="export" title="整场记录复制到剪贴板">复制全部记录</button>'
          + '<button type="button" role="menuitem" class="wrt-danger" data-wrt="remove" title="关闭这场圆桌和下属网页">关闭圆桌</button></div>' : ''));
    }

    function paintSetupView() {
      const chosen = SITE_ORDER.filter(s => pickedSites.has(s));
      if (!chosen.includes(captainSite)) captainSite = chosen.includes('deepseek') ? 'deepseek' : (chosen[0] || 'deepseek');
      const cards = SITE_ORDER.map(s => {
        const on = pickedSites.has(s);
        const logo = s === 'doubao' ? '' : (s === 'chatgpt' ? 'codex' : s);
        return `<label class="wrt-cand${on ? ' on' : ''}">${logoHtml({ logo, siteName: SITE_NAMES[s] })}<strong>${esc(SITE_NAMES[s])}</strong>`
          + `<input type="checkbox" data-wrt-site="${esc(s)}"${on ? ' checked' : ''}></label>`;
      }).join('');
      setHtml(setupEl, `<h2>${editingTableId ? '编辑成员' : '选 2–6 家一起回答'}</h2>
        <p class="wrt-note">第一次用某一家，先在它的网页里登录一次；ChatGPT 和 Gemini 共用谷歌登录。</p>
        <div class="wrt-cands">${cards}</div>
        <div class="wrt-row"><label>队长 <select data-wrt-captain-site>${chosen.map(s => `<option value="${esc(s)}"${s === captainSite ? ' selected' : ''}>${esc(SITE_NAMES[s])}</option>`).join('') || '<option value="">先选成员</option>'}</select></label><span>负责最后的总结</span></div>
        <div class="wrt-row">
          <button type="button" class="wrt-primary wrt-mid" data-wrt="start"${chosen.length < 2 ? ' disabled' : ''}>${editingTableId ? '保存' : '创建圆桌'}（${chosen.length} 位）</button>
          ${(editingTableId || data.tables.length) ? '<button type="button" class="wrt-btn wrt-mid" data-wrt="cancel-setup">返回</button>' : ''}
        </div>`);
    }

    // 状态字色：在跑 = 蓝、要用户确认 = 琥珀、出错 = 红，其余灰字。
    function stateHtml(job) {
      const cls = ACTIVE.has(job.status) ? ' wrt-is-run' : job.status === 'attention' ? ' wrt-is-ask' : job.status === 'error' ? ' wrt-is-err' : '';
      const words = charCount(job.text);
      return `<span class="wrt-state${cls}">${esc(job.status === 'done' ? `${words} 字` : (job.reextracting ? '重读中' : job.statusText) + (words ? ` · ${words} 字` : ''))}</span>`;
    }
    const WEB_STATE = { running: '回答中', ready: '网页已打开', loading: '加载中', dormant: '提问时自动打开', error: '网页异常' };

    const REREADS = new Set(['reread', 'force', 'copy-answer']);
    function jobActionsHtml(table, job) {
      const m = memberOf(table, job.member), active = ACTIVE.has(job.status);
      const needLogin = /尚未登录|要求登录|人机验证/.test(job.error || '');
      // 后台已接手重读（可能要等网页加载几十秒）：放开其他按钮，用户随时能停止或跳过。
      const pending = jobBusy.get(job.id)?.act, doing = job.reextracting && REREADS.has(pending) ? '' : pending;
      const busyLabel = { reread: '提取中…', force: '读取中…', 'copy-answer': '复制中…', resend: '发送中…', stop: '停止中…' };
      const btn = (act, label, cls = 'wrt-ghost', title = '') => `<button type="button" class="${cls}" data-wrt-job="${act}"${doing ? ' disabled' : ''}${doing === act ? ' aria-busy="true"' : ''}${title ? ` title="${title}"` : ''}>${doing === act ? busyLabel[act] || label : label}</button>`;
      const blocked = ['error', 'attention'].includes(job.status);
      const loginFirst = blocked && needLogin && m.exists;
      const recover = !!job.recoveryRequired && job.status === 'attention' && m.exists && !loginFirst; // 自动提取不出来，要用户去原网页选中回答
      const leadTaken = loginFirst || recover;
      const out = [];
      // 先放这时最该点的那个，其余一律幽灵按钮。
      if (loginFirst) out.push(btn('view', '去登录', 'wrt-primary'));
      if (recover) out.push(btn('view', job.allowSelection ? '去原网页选回答' : '去原网页核对', 'wrt-primary'));
      if (recover && job.allowSelection) out.push(btn('copy-answer', '复制回答进圆桌', 'wrt-btn', '先在原网页选中这一轮的回答'));
      if (job.status === 'error') out.push(btn('resend', '重新发送', loginFirst ? 'wrt-btn' : 'wrt-primary'));
      if (job.status === 'attention') {
        if (job.text) out.push(btn('accept', '确认完成', leadTaken ? 'wrt-btn' : 'wrt-primary', '核对过网页，这就是完整回答'));
        out.push(btn('reread', '重新提取', job.text || leadTaken ? 'wrt-btn' : 'wrt-primary'));
      }
      if (active) out.push(btn('stop', '停止', 'wrt-btn'));
      if (job.text) out.push(btn('copy', '复制全文'), btn('quote-next', '引用到下一轮'));
      if (m.exists && !leadTaken) out.push(btn('view', '打开原网页'));
      if (['done', 'error', 'stopped'].includes(job.status)) out.push(btn('reread', '重新提取'));
      if (['attention', 'error', 'stopped'].includes(job.status)) out.push(btn('force', '读最新回答', 'wrt-ghost', '直接提取该网页上最新一条回答'));
      if (!['done', 'skipped'].includes(job.status)) out.push(btn('skip', '跳过', 'wrt-ghost', '本轮不等这位成员'));
      return out.join('');
    }

    function renderAnswerArticle(table, round, job, { showHeader = true } = {}) {
      const m = memberOf(table, job.member), active = ACTIVE.has(job.status);
      const captainMark = round.kind === 'summary' || m.id === table.captain ? '<em class="wrt-tag">队长</em>' : '';
      const waiting = job.error ? '' : job.reextracting ? '正在重读原网页，不会重新提问…' : active ? '正在等网页回答…' : job.status === 'skipped' ? '本轮已跳过' : '暂无正文';
      return `<article class="wrt-card s-${esc(job.status)}" data-wrt-job-id="${esc(job.id)}">
        ${showHeader ? `<header>${logoHtml(m)}<strong>${esc(m.name)}</strong>${captainMark}${stateHtml(job)}</header>` : ''}
        ${job.error ? `<p class="wrt-err">${esc(job.error)}</p>${liteHintRow(job.error)}` : ''}
        ${job.text || waiting ? `<div class="wrt-md">${job.text ? markdown(job.text) : `<p class="wrt-wait">${waiting}</p>`}</div>` : ''}
        <footer>${jobActionsHtml(table, job)}${job.mode ? `<span class="wrt-tag">${esc(job.mode)}</span>` : ''}</footer>
      </article>`;
    }

    function renderReadingBody(table, round) {
      if (!round) {
        return `<section class="wrt-empty-hero"><h2>一个问题，多种视角</h2>${table.memberInfo.map(m => `<div class="wrt-mrow">${logoHtml(m)}<strong>${esc(m.name)}</strong>${m.id === table.captain ? '<em class="wrt-tag">队长</em>' : ''}`
          + `<span class="wrt-state${m.status === 'error' ? ' wrt-is-err' : ''}">${esc(m.exists ? WEB_STATE[m.status] || '就绪' : '网页已关闭')}</span>${m.exists ? `<button type="button" class="wrt-btn" data-wrt-open-member="${esc(m.id)}">打开网页</button>` : ''}</div>`).join('')}</section>`;
      }
      const jobs = round.jobs || [];
      if (!jobs.length) return '';
      if (!jobs.some(j => j.member === activeMemberA)) activeMemberA = jobs[0]?.member || '';
      if (!jobs.some(j => j.member === activeMemberB) || activeMemberB === activeMemberA) {
        activeMemberB = (jobs.find(j => j.member !== activeMemberA) || jobs[0])?.member || '';
      }

      if (layout === 'a' || jobs.length === 1) {
        const currentJob = jobs.find(j => j.member === activeMemberA) || jobs[0];
        const pills = jobs.map(j => {
          const m = memberOf(table, j.member), on = j.member === currentJob.member;
          return `<button type="button" role="tab" aria-selected="${on}" class="wrt-member-pill${on ? ' on' : ''}" data-wrt-pick-a="${esc(j.member)}">`
            + `${logoHtml(m)}<strong>${esc(m.name)}</strong>${m.id === table.captain ? '<em class="wrt-tag">队长</em>' : ''}${stateHtml(j)}</button>`;
        }).join('');
        return `<div class="wrt-member-pills" role="tablist">${pills}</div>`
          + renderAnswerArticle(table, round, currentJob, { showHeader: false });
      }

      if (layout === 'b') {
        const jobA = jobs.find(j => j.member === activeMemberA) || jobs[0];
        const jobB = jobs.find(j => j.member === activeMemberB) || jobs[1] || jobs[0];
        const opts = sel => jobs.map(j => {
          const m = memberOf(table, j.member);
          return `<option value="${esc(j.member)}"${j.member === sel ? ' selected' : ''}>${esc(m.name)}（${charCount(j.text) ? charCount(j.text) + ' 字' : esc(j.statusText)}）</option>`;
        }).join('');
        return `<div class="wrt-compare">
          <div class="wrt-compare-col"><div class="wrt-compare-head"><select data-wrt-select-a aria-label="左侧对读成员">${opts(jobA.member)}</select></div>${renderAnswerArticle(table, round, jobA, { showHeader: false })}</div>
          <div class="wrt-compare-col"><div class="wrt-compare-head"><select data-wrt-select-b aria-label="右侧对读成员">${opts(jobB.member)}</select></div>${renderAnswerArticle(table, round, jobB, { showHeader: false })}</div>
        </div>`;
      }

      return `<div class="wrt-grid${jobs.length === 1 ? ' one' : ''}">${jobs.map(j => renderAnswerArticle(table, round, j, { showHeader: true })).join('')}</div>`;
    }

    function paintComposer(table) {
      const latestRound = table.rounds.at(-1) || null;
      const doneCount = (latestRound?.jobs || []).filter(j => j.status === 'done' && j.text).length;
      if (!table.rounds.length && nextKind !== 'ask') nextKind = 'ask';
      const hasHistory = table.rounds.length > 0;
      const tplKey = templateKeyFor(nextKind, style);
      const isCustomTpl = !!(tplKey && customTemplates[tplKey]);
      const tplText = activeTemplateFor(nextKind, style);
      const needed = nextKind === 'summary' ? 1 : nextKind === 'ask' ? 0 : 2;
      const submitDisabled = table.busy || doneCount < needed;
      const submitLabel = nextKind === 'ask' ? (hasHistory ? '发送' : '开始圆桌')
        : nextKind === 'discuss' ? '发起讨论' : nextKind === 'inspire' ? '发起激发' : '生成总结';

      // 第一行：只有讨论、激发、总结才出现的选项
      const seg = (attr, items, now) => `<div class="wrt-seg">${items.map(([v, label]) => `<button type="button" class="${v === now ? 'on' : ''}" ${attr}="${v}">${label}</button>`).join('')}</div>`;
      const options = nextKind === 'discuss' ? seg('data-wrt-set-style', [['debate', '互挑错'], ['collab', '取长补短']], style)
        : nextKind === 'summary' ? `<label>队长 <select data-wrt-lead aria-label="队长">${table.memberInfo.map(m => `<option value="${esc(m.id)}"${m.id === table.captain ? ' selected' : ''}>${esc(m.name)}</option>`).join('')}</select></label>`
          + seg('data-wrt-set-depth', [['简要结论', '简要结论'], ['深入分析', '深入分析']], depth) : '';
      subEl.hidden = !tplKey;
      setHtml(subEl, tplKey ? `${options}<span class="wrt-spacer"></span>
        <button type="button" class="wrt-link-btn" data-wrt="toggle-preset">提示词${isCustomTpl ? '（已自定义）' : ''}</button>
        <button type="button" class="wrt-link-btn" data-wrt="preview-prompts"${submitDisabled ? ' disabled' : ''}>预览各家收到的内容</button>` : '');

      const placeholder = nextKind === 'ask' ? '问全部成员，Ctrl+Enter 发送' : '补充要求，可留空';
      if (draftEl.placeholder !== placeholder) draftEl.placeholder = placeholder;
      const modes = [
        ['ask', hasHistory ? '独立迭代' : '同题提问', '各家独立作答'],
        ['discuss', '观点讨论', '看过其他人的回答后互相评判'],
        ['inspire', '互相激发', '把其他人的回答当灵感，各自升级'],
        ['summary', '队长总结', '由队长综合各家回答'],
      ];
      const freshChecked = freshAsk === null ? !hasHistory : freshAsk;
      setHtml(actionsEl, `<div class="wrt-seg" role="tablist" aria-label="下一轮方式">${modes.map(([k, label, tip]) => `<button type="button" role="tab" aria-selected="${nextKind === k}" class="${nextKind === k ? 'on' : ''}" data-wrt-mode="${k}"${k !== 'ask' && !hasHistory ? ' disabled title="先完成第 1 轮提问"' : ` title="${tip}"`}>${label}</button>`).join('')}</div>
        <span class="wrt-spacer"></span>
        ${nextKind === 'ask' ? `<label class="wrt-check" title="勾上后不带前面的对话"><input type="checkbox" data-wrt-fresh${freshChecked ? ' checked' : ''}>在新对话里问</label>` : ''}
        ${!table.busy && doneCount < needed ? `<span class="wrt-why">${needed} 家答完后可用</span>` : ''}
        ${table.busy ? '<button type="button" class="wrt-btn wrt-mid" data-wrt="stop-all">全部停止</button>'
          : `<button type="button" class="wrt-primary wrt-mid" data-wrt="submit-round"${submitDisabled ? ' disabled' : ''}>${submitLabel}</button>`}`);

      // 弹层：提示词查看与编辑、各家收到的完整内容
      const showPreset = editingPreset && !!tplKey, showPreview = !showPreset && Array.isArray(previewList);
      popEl.hidden = !showPreset && !showPreview;
      setHtml(popEl, showPreset ? `<div class="wrt-pop-head"><strong>${esc(modes.find(x => x[0] === nextKind)[1])}的提示词</strong>
          ${isCustomTpl ? '<button type="button" class="wrt-ghost" data-wrt="reset-preset">恢复默认</button>' : ''}<button type="button" class="wrt-ghost" data-wrt="cancel-preset">取消</button><button type="button" class="wrt-primary" data-wrt="save-preset">保存</button></div>
          <textarea class="wrt-preset-editor" data-wrt-preset-input aria-label="提示词">${esc(tplText)}</textarea>`
        : showPreview ? `<div class="wrt-pop-head"><strong>各家收到的内容</strong><button type="button" class="wrt-ghost" data-wrt="close-preview">收起</button></div>
          ${previewList.map(p => `<details class="wrt-preview-item"><summary>${esc(p.name)}（${charCount(p.prompt)} 字）</summary><pre>${esc(p.prompt)}</pre></details>`).join('')}` : '');
    }

    // 换了一场圆桌：草稿各归各的，提示词弹层、预览和这一轮的临时选项不带过去。
    function switchTable(id) {
      if (shownTable === id) return;
      if (shownTable) drafts.set(shownTable, draftEl.value);
      shownTable = id;
      draftEl.value = drafts.get(id) || '';
      sizeDraft();
      previewList = null; editingPreset = false; freshAsk = null; nextKind = 'ask';
    }

    function paintTimeline(table, activeRound) {
      const rounds = table.rounds || [];
      timelineEl.hidden = !historyVisible(table);
      if (timelineEl.hidden) return;
      const q = searchQuery.trim().toLowerCase();
      const items = rounds.filter((r, idx) => !q || [`第${idx + 1}轮`, r.kindName, r.prompt || '', ...r.jobs.map(j => j.text || '')].join(' ').toLowerCase().includes(q)).map(r => {
        const doneN = r.jobs.filter(j => j.status === 'done' && j.text).length;
        return `<button type="button" class="wrt-time-item${r.id === activeRound?.id ? ' on' : ''}" data-wrt-round-pick="${esc(r.id)}">
          <div class="wrt-time-top"><span>${esc(formatClock(r.createdAt))}</span>${r.prompt ? `<span>${esc(r.kindName)}</span>` : ''}<span class="wrt-time-cnt">${doneN < r.jobs.length ? `${doneN}/${r.jobs.length}` : ''}</span></div>
          <div class="wrt-time-q">${esc((r.prompt || r.kindName).slice(0, 60))}</div></button>`;
      }).join('');
      setHtml(timeListEl, items || `<p class="wrt-time-empty">${rounds.length ? '没有匹配的轮次' : '提问后记录在这里'}</p>`);
      timeFootEl.hidden = !(rounds.length > 1 && activeRound?.id !== rounds.at(-1)?.id);
      setHtml(timeFootEl, '<button type="button" class="wrt-link-btn" data-wrt="latest-round">回到最新一轮</button>');
    }

    function paint() {
      const table = currentTable();
      if (!setup && !table) {
        if (data.tables.length) tableId = data.tables[0].id;
        else setup = true;
      }
      const cur = currentTable();
      if (setup || !cur) menuOpen = false;
      paintHeader(cur);
      setupEl.hidden = !(setup || !cur);
      desktopEl.hidden = !setupEl.hidden;
      if (!setupEl.hidden) { paintSetupView(); return; }

      switchTable(cur.id);
      const rounds = cur.rounds || [];
      if (!roundId || !rounds.some(r => r.id === roundId)) roundId = rounds.at(-1)?.id || null;
      const activeRound = rounds.find(r => r.id === roundId) || rounds.at(-1) || null;
      paintTimeline(cur, activeRound);
      paintComposer(cur);

      // 正在回答里选字时先不重画阅读区，松开鼠标再补（见 onMouseUp）。
      const sel = window.getSelection?.();
      if (sel && !sel.isCollapsed && readingEl.contains(sel.anchorNode)) { pendingPaint = true; return; }
      const roundDoneCount = activeRound ? activeRound.jobs.filter(j => j.status === 'done' && j.text).length : 0;
      const roundQuestion = activeRound?.prompt || rounds.find(r => r.kind === 'ask')?.prompt || '一个问题，多种视角';
      const many = !!activeRound && activeRound.jobs.length > 1;
      const body = renderReadingBody(cur, activeRound);
      readingEl.classList.toggle('wrt-wide', many && layout !== 'a');
      const view = [cur.id, activeRound?.id || '', layout, layout === 'a' ? activeMemberA : ''].join('|');
      setHtml(readingEl, (activeRound ? `<header class="wrt-work-head">
          <h2 class="wrt-question">${esc(roundQuestion)}</h2>
          <div class="wrt-meta-row">
            <span>${esc(activeRound.kindName)}</span><span>${esc(formatClock(activeRound.createdAt))}</span>
            ${roundDoneCount > 1 ? '<button type="button" class="wrt-link-btn" data-wrt="copy-round">复制整轮</button>' : ''}
            ${handoffButtonHtml(activeRound, roundDoneCount)}
            <span class="wrt-spacer"></span>
            ${many ? `<div class="wrt-seg" role="group" aria-label="阅读方式">
              <button type="button" class="${layout === 'a' ? 'on' : ''}" data-wrt-layout="a">单篇</button>
              <button type="button" class="${layout === 'b' ? 'on' : ''}" data-wrt-layout="b">对读</button>
              <button type="button" class="${layout === 'c' ? 'on' : ''}" data-wrt-layout="c">并排</button>
            </div>` : ''}
          </div></header>` : '') + body);
      if (readingEl.dataset.view !== view) { readingEl.dataset.view = view; scrollEl.scrollTop = 0; }
    }

    async function submitRound() {
      if (busyAction) return;
      const table = currentTable();
      if (!table) return;
      if (table.busy) { showToast('上一轮还在回答，答完或停止后再发'); return; }
      const text = draftEl.value;
      if (nextKind === 'ask' && !text.trim()) { draftEl.focus(); showToast('先写下问题'); return; }
      const fresh = nextKind === 'ask' && (freshAsk === null ? !table.rounds.length : freshAsk);
      const tplKey = templateKeyFor(nextKind, style);
      const customTemplate = tplKey && customTemplates[tplKey] ? customTemplates[tplKey] : '';
      busyAction = true;
      try {
        draftEl.value = ''; sizeDraft();
        const r = await call('web-roundtable:ask', {
          tableId: table.id, kind: nextKind, text, style, depth, fresh, customTemplate,
        });
        if (shownTable === table.id) { roundId = r.roundId || null; freshAsk = null; previewList = null; editingPreset = false; }
        acceptData(r);
      } catch (e) {
        if (shownTable !== table.id) { if (!drafts.get(table.id)) drafts.set(table.id, text); }
        else if (!draftEl.value) { draftEl.value = text; sizeDraft(); }
        report(e);
      } finally {
        busyAction = false;
      }
    }

    root.addEventListener('click', async event => {
      const t = event.target;
      if (t.closest('[data-wrt-lite]')) { openLitePage(); return; }
      const layoutBtn = t.closest('[data-wrt-layout]');
      if (layoutBtn) {
        layout = layoutBtn.dataset.wrtLayout;
        savePrefs(); paint(); return;
      }
      const pickABtn = t.closest('[data-wrt-pick-a]');
      if (pickABtn) {
        activeMemberA = pickABtn.dataset.wrtPickA;
        paint(); return;
      }
      const roundPick = t.closest('[data-wrt-round-pick]');
      if (roundPick) {
        roundId = roundPick.dataset.wrtRoundPick;
        paint(); return;
      }
      const modeBtn = t.closest('[data-wrt-mode]');
      if (modeBtn && !modeBtn.disabled) {
        nextKind = modeBtn.dataset.wrtMode;
        editingPreset = false; previewList = null;
        paint(); return;
      }
      const styleBtn = t.closest('[data-wrt-set-style]');
      if (styleBtn) {
        style = styleBtn.dataset.wrtSetStyle === 'collab' ? 'collab' : 'debate';
        editingPreset = false; previewList = null;
        savePrefs(); paint(); return;
      }
      const depthBtn = t.closest('[data-wrt-set-depth]');
      if (depthBtn) {
        depth = depthBtn.dataset.wrtSetDepth === '深入分析' ? '深入分析' : '简要结论';
        previewList = null;
        savePrefs(); paint(); return;
      }
      const openMemberBtn = t.closest('[data-wrt-open-member]');
      if (openMemberBtn) {
        menuOpen = false;
        const webId = openMemberBtn.dataset.wrtOpenMember;
        await setFullscreen(false);
        if (fullscreen) return;
        if (!isSplit) onRequestClose?.({ keepOpen: false });
        openWebSession(webId);
        return;
      }
      const act = t.closest('[data-wrt]')?.dataset.wrt;
      if (menuOpen && act !== 'toggle-menu') { menuOpen = false; paintHeader(currentTable()); }
      if (act === 'close') { onRequestClose?.(); return; }
      if (act === 'fullscreen') { await setFullscreen(!fullscreen); return; }
      if (act === 'toggle-menu') { menuOpen = !menuOpen; paintHeader(currentTable()); return; }
      if (act === 'toggle-history') { historyOpen = !historyVisible(currentTable()); savePrefs(); paint(); return; }
      if (act === 'latest-round') {
        const table = currentTable();
        roundId = table?.rounds.at(-1)?.id || null;
        paint(); return;
      }
      if (act === 'new') {
        editingTableId = null;
        pickedSites = new Set(defaultSites);
        captainSite = defaultSites.includes('deepseek') ? 'deepseek' : (defaultSites[0] || 'deepseek');
        setup = true; paint(); return;
      }
      if (act === 'edit-members') {
        const table = currentTable();
        if (!table) return;
        editingTableId = table.id;
        const sites = table.memberInfo.map(m => m.site).filter(Boolean);
        pickedSites = new Set(sites.length >= 2 ? sites : defaultSites);
        captainSite = table.memberInfo.find(m => m.id === table.captain)?.site || 'deepseek';
        setup = true; paint(); return;
      }
      if (act === 'cancel-setup') {
        setup = false; editingTableId = null;
        tableId = tableId || data.tables[0]?.id || null;
        paint(); return;
      }
      if (act === 'start') {
        const sites = SITE_ORDER.filter(s => pickedSites.has(s));
        try {
          if (editingTableId) {
            acceptData(await call('web-roundtable:update', { tableId: editingTableId, sites, captainSite }));
            tableId = editingTableId;
          } else {
            const r = await call('web-roundtable:create', { sites, captainSite });
            tableId = r.tableId;
            acceptData(r);
          }
          defaultSites = sites;
          editingTableId = null; setup = false;
          savePrefs(); paint();
          root.querySelector('.wrt-draft-input')?.focus();
        } catch (e) { report(e); }
        return;
      }
      if (act === 'remove') {
        const table = currentTable();
        if (!table) return;
        if (!window.confirm(`关闭圆桌群聊「${table.title || '新的圆桌'}」并同时关闭它下属的成员网页？`)) return;
        try {
          acceptData(await call('web-roundtable:remove', { tableId: table.id, closeMembers: true }));
          tableId = data.tables[0]?.id || null;
          setup = !tableId;
          paint();
        } catch (e) { report(e); }
        return;
      }
      if (act === 'export') {
        const table = currentTable();
        if (!table) return;
        const mdLines = [`# AI圆桌 · ${table.title || '未命名圆桌'}`, ''];
        table.rounds.forEach((r, idx) => {
          mdLines.push(`## 第 ${idx + 1} 轮 · ${r.kindName}`);
          if (r.prompt) mdLines.push('', `> ${r.prompt.replace(/\n/g, '\n> ')}`);
          for (const j of r.jobs) {
            if (!j.text) continue;
            mdLines.push('', `### ${memberOf(table, j.member).name}`, '', j.text);
          }
          mdLines.push('');
        });
        try {
          await writeClipboard(mdLines.join('\n'));
          showToast('整场圆桌记录已复制为 Markdown');
        } catch (e) { report(e); }
        return;
      }
      if (act === 'copy-round') {
        const table = currentTable();
        const r = table?.rounds.find(x => x.id === roundId) || table?.rounds.at(-1);
        if (!table || !r) return;
        const out = r.jobs.filter(j => j.text).map(j => `【${memberOf(table, j.member).name}】\n${j.text}`).join('\n\n---\n\n');
        try { await writeClipboard(out); showToast('已复制本轮全部回答'); } catch (e) { report(e); }
        return;
      }
      if (act === 'handoff-codeagent') {
        const table = currentTable();
        const r = table?.rounds.find(x => x.id === roundId) || table?.rounds.at(-1);
        if (!table || !r || typeof openNewSession !== 'function') return;
        await setFullscreen(false);
        if (fullscreen) return; // 没退成（原因已提示）：新建会话窗口会被全屏圆桌盖住，先不开
        // 成功时打开的新建会话窗口本身就是反馈，不另弹提示（右下角的提示会盖住窗口的「创建会话」按钮）；失败在按钮旁给原因和「重试」。
        await handoff.run(r.id, { table, round: r });
        return;
      }
      if (act === 'toggle-preset') {
        editingPreset = !editingPreset; previewList = null; paint();
        if (editingPreset) popEl.querySelector('textarea')?.focus();
        return;
      }
      if (act === 'cancel-preset') { editingPreset = false; paint(); return; }
      if (act === 'save-preset') {
        const tplKey = templateKeyFor(nextKind, style);
        const val = root.querySelector('[data-wrt-preset-input]')?.value?.trim() || '';
        if (tplKey) {
          if (val && val !== TEMPLATES[tplKey]) customTemplates[tplKey] = val;
          else delete customTemplates[tplKey];
          savePrefs();
          showToast('提示词已保存，之后的圆桌都用这一版');
        }
        editingPreset = false;
        paint(); return;
      }
      if (act === 'reset-preset') {
        const tplKey = templateKeyFor(nextKind, style);
        if (tplKey) { delete customTemplates[tplKey]; savePrefs(); }
        editingPreset = false;
        paint(); return;
      }
      if (act === 'preview-prompts') {
        const table = currentTable();
        if (!table) return;
        const text = root.querySelector('.wrt-draft-input')?.value || '';
        const tplKey = templateKeyFor(nextKind, style);
        const customTemplate = tplKey && customTemplates[tplKey] ? customTemplates[tplKey] : '';
        try {
          const r = await call('web-roundtable:preview', { tableId: table.id, kind: nextKind, text, style, depth, customTemplate });
          if (shownTable !== table.id) return;
          previewList = r.prompts || []; editingPreset = false;
          paint();
        } catch (e) { report(e); }
        return;
      }
      if (act === 'close-preview') { previewList = null; paint(); return; }
      if (act === 'stop-all') {
        const stopping = tableId;
        try {
          const next = await call('web-roundtable:stop', { tableId: stopping });
          // 已经停下来的重读不再占着按钮：后台那次调用可能还要等网页加载几十秒才返回。
          for (const [id, b] of [...jobBusy]) if (b.table === stopping && REREADS.has(b.act)) jobBusy.delete(id);
          acceptData(next);
        } catch (e) { report(e); }
        return;
      }
      if (act === 'submit-round') {
        await submitRound();
        return;
      }

      const jobAct = t.closest('[data-wrt-job]')?.dataset.wrtJob;
      const card = t.closest('[data-wrt-job-id]');
      if (jobAct && card) {
        const table = currentTable(), jobId = card.dataset.wrtJobId;
        const job = table?.rounds.flatMap(r => r.jobs).find(j => j.id === jobId);
        if (!job) return;
        try {
          if (jobAct === 'view') {
            await setFullscreen(false);
            if (fullscreen) return;
            if (!isSplit) onRequestClose?.();
            openWebSession(job.member);
            return;
          }
          if (jobAct === 'copy') {
            await writeClipboard(job.text);
            showToast('已复制全文');
            return;
          }
          if (jobAct === 'quote-next') {
            const m = memberOf(table, job.member);
            const snippet = `> 引用【${m.name}】：\n> ${String(job.text || '').trim().split('\n').slice(0, 12).join('\n> ')}\n\n`;
            draftEl.value = (draftEl.value ? draftEl.value.trimEnd() + '\n\n' : '') + snippet;
            sizeDraft(); draftEl.focus();
            showToast('已引用到下一轮输入框');
            return;
          }
          const channel = {
            stop: 'web-roundtable:stop', accept: 'web-roundtable:accept',
            reread: 'web-roundtable:reread', force: 'web-roundtable:reread', 'copy-answer': 'web-roundtable:reread',
            resend: 'web-roundtable:resend', skip: 'web-roundtable:skip',
          }[jobAct];
          if (jobAct === 'force' && !window.confirm('不核对提问原文，直接读取这个网页上最新的一条回答作为本轮结果？请先确认网页里最新的提问就是这一轮的。')) return;
          const running = jobBusy.get(jobId)?.act;
          if (running && !(job.reextracting && REREADS.has(running) && !REREADS.has(jobAct))) return;
          const mine = { act: jobAct, table: table.id };
          jobBusy.set(jobId, mine); paint();
          let next = null;
          try {
            next = await call(channel, { tableId: table.id, jobId, force: jobAct === 'force', ...(jobAct === 'copy-answer' ? { copyAnswer: true } : {}) });
          } catch (e) {
            // 重读失败也带回最新状态，先收下再提示；要不要切到原网页由 web-sessions-ui.js 统一判断。
            if (e.state?.tables) acceptData(e.state);
            throw e;
          } finally { if (jobBusy.get(jobId) === mine) jobBusy.delete(jobId); if (!next) paint(); }
          acceptData(next);
          if (jobAct === 'copy-answer' && next.tables.some(x => x.rounds.some(r => r.jobs.some(y => y.id === jobId && y.status === 'done')))) showToast('已复制回答进圆桌');
        } catch (e) { report(e); }
      }
    });

    root.addEventListener('change', event => {
      const t = event.target;
      if (t.matches('[data-wrt-site]')) {
        if (t.checked) pickedSites.add(t.dataset.wrtSite); else pickedSites.delete(t.dataset.wrtSite);
        paint(); return;
      }
      if (t.matches('[data-wrt-captain-site]')) { captainSite = t.value; paint(); return; }
      if (t.matches('[data-wrt-fresh]')) { freshAsk = t.checked; paint(); return; }
      if (t.matches('.wrt-pick')) {
        if (t.value) { tableId = t.value; setup = false; roundId = null; paint(); }
        return;
      }
      // 选了对面那位：两边对调，不会出现左右同一个人。
      if (t.matches('[data-wrt-select-a]')) { if (t.value === activeMemberB) activeMemberB = activeMemberA; activeMemberA = t.value; paint(); return; }
      if (t.matches('[data-wrt-select-b]')) { if (t.value === activeMemberA) activeMemberA = activeMemberB; activeMemberB = t.value; paint(); return; }
      if (t.matches('[data-wrt-lead]')) {
        void call('web-roundtable:update', { tableId, captain: t.value }).then(acceptData).catch(e => { paint(); report(e); });
      }
    });

    root.addEventListener('input', event => {
      if (event.target.matches('.wrt-time-search')) {
        searchQuery = event.target.value;
        paint();
      }
      if (event.target === draftEl) sizeDraft();
    });

    root.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !event.isComposing && (menuOpen || !popEl.hidden)) {
        event.preventDefault(); event.stopPropagation();
        menuOpen = false; editingPreset = false; previewList = null; paint(); return;
      }
      if (event.target.matches('.wrt-draft-input') && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        void submitRound();
      }
    });

    const onMouseUp = () => {
      if (!pendingPaint) return;
      pendingPaint = false;
      setTimeout(() => {
        const s = window.getSelection?.();
        if (s && !s.isCollapsed && readingEl.contains(s.anchorNode)) pendingPaint = true;
        else paint();
      }, 0);
    };
    document.addEventListener('mouseup', onMouseUp);
    const onOutsideDown = event => { if (menuOpen && !barEl.contains(event.target)) { menuOpen = false; paintHeader(currentTable()); } };
    document.addEventListener('mousedown', onOutsideDown);

    return {
      paint,
      exitFullscreen: () => setFullscreen(false),
      // 收起时退出全屏；重新显示时，上次没退成的窗口再退一次。
      settleFullscreen: visible => { if (!visible ? fullscreen : strayWindow()) void setFullscreen(false); },
      setTarget({ tableId: nextId, sites, setup: wantSetup } = {}) {
        if (Array.isArray(sites) && sites.length) {
          pickedSites = new Set(sites.filter(s => SITE_ORDER.includes(s)));
          setup = true; editingTableId = null;
        } else if (wantSetup) {
          pickedSites = new Set(defaultSites);
          setup = true; editingTableId = null;
        } else if (nextId) {
          tableId = nextId; setup = false; roundId = null;
        } else if (!tableId) {
          tableId = data.tables[0]?.id || null;
          setup = !tableId;
        }
        paint();
      },
      getTableId: () => (!setup ? tableId : null),
      focus: () => { if (!desktopEl.hidden) draftEl.focus(); },
      fillDraft(text) {
        if (desktopEl.hidden) return false;
        draftEl.value = text; sizeDraft(); draftEl.focus();
        return true;
      },
      dispose() {
        disposed = true;
        void setFullscreen(false);
        ipcRenderer.removeListener?.('preview:immersive-state', onImmersiveState);
        document.removeEventListener('mouseup', onMouseUp);
        document.removeEventListener('mousedown', onOutsideDown);
        root.remove();
      },
    };
  }

  // ── 主区圆桌面板 ──
  const panel = document.createElement('section');
  panel.id = 'web-roundtable-panel';
  panel.className = 'web-roundtable-panel';
  panel.hidden = true;
  panel.setAttribute('aria-label', '圆桌群聊');
  document.body.append(panel);

  const splitSurfaces = new Set();
  const primarySurface = mountSurface(panel, {
    isSplit: false,
    onRequestClose: () => leave(),
  });

  function place() {
    if (panel.hidden) return;
    const host = document.getElementById('terminal-panel');
    const r = host && host.getBoundingClientRect();
    if (r && r.width > 0 && r.height > 0) Object.assign(panel.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    else {
      const bar = document.getElementById('app-toolbar'), side = document.getElementById('sidebar');
      const left = side ? side.getBoundingClientRect().right : 0, top = bar ? bar.getBoundingClientRect().bottom : 0;
      Object.assign(panel.style, { left: left + 'px', top: top + 'px', width: (window.innerWidth - left) + 'px', height: (window.innerHeight - top) + 'px' });
    }
  }
  const observer = window.ResizeObserver ? new window.ResizeObserver(() => place()) : null;

  async function open({ tableId: wanted, sites, setup: wantSetup } = {}) {
    try { beforeShow(); } catch (e) { console.warn('[web-roundtable] 收起其他视图失败：', e.message); }
    panel.hidden = false;
    document.body.classList.add('web-roundtable-open');
    place();
    const host = document.getElementById('terminal-panel');
    if (observer && host) { observer.disconnect(); observer.observe(host); }
    try { acceptData(await call('web-roundtable:list')); } catch (e) { report(e); }
    primarySurface.setTarget({ tableId: wanted, sites, setup: wantSetup });
    primarySurface.settleFullscreen(true);
    afterShow();
  }
  function close() {
    if (panel.hidden) return;
    void primarySurface.exitFullscreen();
    panel.hidden = true;
    document.body.classList.remove('web-roundtable-open');
    observer?.disconnect();
    notifySubscribers();
  }
  function leave() { close(); afterLeave(); }

  async function createAndOpen({ sites, captainSite, title } = {}) {
    const r = await call('web-roundtable:create', { sites, captainSite, title });
    acceptData(r);
    await open({ tableId: r.tableId });
    return r;
  }

  // ── 右分屏挂载（左 CodeAgent + 右 圆桌群聊 同屏双栏） ──
  function createSplitView(wantedTableId, hostEl) {
    hostEl.classList.add('wrt-split-host');
    const surface = mountSurface(hostEl, { isSplit: true, initialTableId: wantedTableId });
    surface.wantedTableId = wantedTableId;
    splitSurfaces.add(surface);
    void call('web-roundtable:list').then(acceptData).catch(() => {});
    surface.setTarget({ tableId: wantedTableId });
    return {
      sessionId: 'wrt:' + wantedTableId,
      setVisible(v) { hostEl.hidden = !v; if (v) surface.paint(); surface.settleFullscreen(v); },
      updateStatus() {},
      resize() {},
      focus: () => surface.focus(),
      fillDraft: text => surface.fillDraft(text),
      dispose() {
        splitSurfaces.delete(surface);
        surface.dispose();
        hostEl.classList.remove('wrt-split-host');
      },
    };
  }

  function acceptData(next) {
    if (!next || !Array.isArray(next.tables)) return;
    const hadAny = data.tables.length > 0;
    data = next;
    if (!panel.hidden) primarySurface.paint();
    for (const s of [...splitSurfaces]) {
      if (hadAny && s.wantedTableId && !data.tables.some(t => t.id === s.wantedTableId)) {
        onSessionClosed?.('wrt:' + s.wantedTableId);
      } else {
        s.paint();
      }
    }
    notifySubscribers();
  }

  ipcRenderer.on('web-roundtable:changed', (_e, next) => acceptData(next));
  ipcRenderer.on('web-sessions:changed', () => {
    void call('web-roundtable:list').then(acceptData).catch(() => {});
  });
  window.addEventListener('resize', place);
  void call('web-roundtable:list').then(acceptData).catch(() => {});

  return {
    open,
    close,
    createAndOpen,
    createSplitView,
    isOpen: () => !panel.hidden,
    activeTableId: () => (!panel.hidden ? primarySurface.getTableId() : null),
    state: () => data,
    subscribe: fn => { subscribers.add(fn); return () => subscribers.delete(fn); },
  };
}

module.exports = { createWebRoundtableUi };
