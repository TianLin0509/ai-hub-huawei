'use strict';
// 圆桌群聊界面（2026-10-28 起，2026-12-07 升级为 AI圆桌lite 统一阅读页 + 下属成员网页架构）：
// - 每场圆桌在左侧栏对应 1 个圆桌父节点 + 多个下属 AI 网页成员子节点（成员与网页一一对应）。
// - 2026-12-21 重做（用户反馈底部操作区占掉近一半高度、按钮难看）：阅读区占满，操作收成底部一个输入框。
//   2026-12-22 四种界面：清透阅读 / 并排对照（默认）/ 群聊 / 左名册右正文，右上角切换并记住；原「对读」= 并排里收起不看的列。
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
const { createNativePages } = require('./web-roundtable-native');
const liteHint = require('../core/web-roundtable/lite-hint');
const codeagentHandoff = require('../core/web-roundtable/codeagent-handoff');

// 并排、清透和名册直接看成员网页，只有群聊拼接提取文字。切换界面不发问、不重读。
const ZOOMS = [100, 90, 80, 67], MAX_COLS = 3;
const VIEWS = [['side', '并排对照', '原网页，几家同屏'], ['read', '清透阅读', '原网页，一次一家'], ['list', '左名册右正文', '左概要，右原网页'], ['chat', '群聊', '文字，依次发言']];
const MODES = [['ask', '各自回答', '互不参考'], ['debate', '互相挑错', '看过别人的再评'], ['collab', '取长补短', '吸收别人的长处'], ['inspire', '互相激发', '借别人升级自己'], ['summary', '队长总结', '队长汇总']];

const ANSWER_HTML = {
  ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
  FORBID_ATTR: ['style', 'class', 'id', 'name', 'role', 'tabindex'],
  FORBID_TAGS: ['style', 'form', 'button', 'input', 'select', 'option', 'textarea', 'label', 'dialog', 'svg', 'math'],
};
let md = null;
const mdCache = new Map();   // 群聊会把多轮一起重画：没变的回答不重复解析
function markdown(text) {
  if (!md) {
    const { marked } = require('marked');
    const purify = require('dompurify');
    // 中文旁的 **加粗：** 用全 Hub 共用的修法。别自己插 <strong>：主界面会把正文里的 HTML 转成文字，标签会原样露出来。
    require('./markdown-cjk-emphasis.js').installCjkEmphasis(marked);
    // 回答来自外部网页：不留能冒充圆桌按钮的控件、属性和样式；任务列表的勾选框换成字符。
    md = t => purify.sanitize(marked.parse(t, { gfm: true, breaks: false }).replace(/<input [^>]*type="checkbox"[^>]*>/g, box => (/\bchecked/.test(box) ? '☑' : '☐')), ANSWER_HTML);
  }
  const key = String(text || '');
  if (mdCache.has(key)) return mdCache.get(key);
  let html;
  try { html = md(key); } catch { return '<pre>' + esc(key) + '</pre>'; }
  if (mdCache.size >= 200) mdCache.delete(mdCache.keys().next().value);
  mdCache.set(key, html);
  return html;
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
  add: '<path d="M10 4.5v11M4.5 10h11"/>',
  up: '<path d="M10 15.500V4.500M5.500 9 10 4.500 14.500 9"/>',
  down: '<path d="m6 8 4 4 4-4"/>',
  left: '<path d="m12 6-4 4 4 4"/>',
  right: '<path d="m8 6 4 4-4 4"/>',
  tune: '<path d="M4 6.500h6.500M14.500 6.500H16M4 13.500h1.500M9.500 13.500H16"/><circle cx="12.500" cy="6.500" r="2"/><circle cx="7.500" cy="13.500" r="2"/>',
  cols: '<rect x="3.500" y="4.500" width="13" height="11" rx="2"/><path d="M7.800 4.500v11M12.200 4.500v11"/>',
  'view-read': '<rect x="3.500" y="4.500" width="13" height="11" rx="2"/><path d="M7 8.500h6M7 11.500h4"/>',
  'view-side': '<rect x="3.500" y="4.500" width="13" height="11" rx="2"/><path d="M7.800 4.500v11M12.200 4.500v11"/>',
  'view-chat': '<path d="M5.500 4.500h9a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H9l-3.500 2.500v-2.500a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2z"/>',
  'view-list': '<rect x="3.500" y="4.500" width="13" height="11" rx="2"/><path d="M8.500 4.500v11"/>',
  full: '<path d="M7.5 3.5h-4v4M12.5 3.5h4v4M7.5 16.5h-4v-4M12.5 16.5h4v-4"/>',
  exitFull: '<path d="M3.5 7.5h4v-4M16.5 7.5h-4v-4M3.5 12.5h4v4M16.5 12.5h-4v4"/>',
  more: '<path d="M4.5 10h.01M10 10h.01M15.5 10h.01" stroke-width="2.4"/>',
  close: '<path d="M5 5l10 10M15 5L5 15"/>',
  copy: '<rect x="7" y="7" width="9.5" height="9.5" rx="2"/><path d="M4 13V5.500A1.500 1.500 0 0 1 5.500 4H13"/>',
  quote: '<path d="M7.500 5.500 3.500 9.500l4 4"/><path d="M3.500 9.500h8.500a4 4 0 0 1 4 4v1.500"/>',
  open: '<path d="M11.500 4H16v4.500M16 4l-6.500 6.500"/><path d="M14.500 11.500V14.500A1.500 1.500 0 0 1 13 16H5.500A1.500 1.500 0 0 1 4 14.500V7a1.500 1.500 0 0 1 1.500-1.500H8.500"/>',
  stop: '<rect x="6" y="6" width="8" height="8" rx="1.500" fill="currentColor"/>',
};
const icon = name => `<svg class="wi" viewBox="0 0 20 20" aria-hidden="true">${ICONS[name]}</svg>`;
// 同一个按钮、同一条回答才沿用原节点：带操作标记的看标记是否一致，免得按下的是「复制」、松开时已变成别的按钮。
function nodeKey(n) {
  if (n.nodeType !== 1) return n.nodeName;
  let key = n.nodeName;
  for (const a of n.attributes) if (a.name.startsWith('data-wrt')) key += `|${a.name}=${a.value}`;
  return key;
}
const isMarked = key => key.includes('|');
// 只改变了的地方：一家在输出时，其他家的按钮、选中的字和滚动位置都不动。
function morphChildren(from, to) {
  let old = from.firstChild;
  for (const next of [...to.childNodes]) {
    const key = nodeKey(next);
    let hit = old && nodeKey(old) === key ? old : null;
    if (!hit && isMarked(key)) { hit = old; while (hit && nodeKey(hit) !== key) hit = hit.nextSibling; }
    if (!hit) { from.insertBefore(next, old); continue; }
    while (old !== hit) { const gone = old; old = old.nextSibling; gone.remove(); }
    old = hit.nextSibling;
    if (hit.isEqualNode(next)) continue;
    if (hit.nodeType !== 1) { hit.nodeValue = next.nodeValue; continue; }
    for (const a of [...hit.attributes]) if (!next.hasAttribute(a.name)) hit.removeAttribute(a.name);
    for (const a of [...next.attributes]) if (hit.getAttribute(a.name) !== a.value) hit.setAttribute(a.name, a.value);
    morphChildren(hit, next);
  }
  while (old) { const gone = old; old = old.nextSibling; gone.remove(); }
}
// 节点没换，但用户可能动过下拉框或勾选框而状态没跟着变（选了重复成员、切队长失败）：把显示拉回状态值。
function syncFields(el) {
  for (const s of el.querySelectorAll('select')) { const i = Math.max(0, [...s.options].findIndex(o => o.defaultSelected)); if (s.selectedIndex !== i) s.selectedIndex = i; }
  for (const c of el.querySelectorAll('input[type="checkbox"]')) if (c.checked !== c.defaultChecked) c.checked = c.defaultChecked;
}
// 内容没变就不动节点：打开着的下拉框、正在编辑的提示词不会被后台刷新打断。keep：会随回答不断刷新的区域，只改变了的节点。
function setHtml(el, html, keep = false) {
  if (el.__wrtHtml === html) { syncFields(el); return false; }
  el.__wrtHtml = html;
  if (keep && el.firstChild) {
    const box = el.ownerDocument.createElement('template');
    box.innerHTML = html;
    morphChildren(el, box.content);
    syncFields(el);
  } else el.innerHTML = html;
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

  let style = 'debate', depth = '简要结论', view = 'side', zoom = 80, singleZoom = 100, customTemplates = {};
  let defaultSites = ['deepseek', 'chatgpt', 'kimi'];
  try {
    const saved = JSON.parse(window.localStorage.getItem('hubWebRoundtablePrefs') || '{}');
    if (saved.style === 'collab') style = 'collab';
    if (saved.depth === '深入分析') depth = '深入分析';
    if (VIEWS.some(v => v[0] === saved.view)) view = saved.view;
    if (ZOOMS.includes(saved.zoom)) zoom = saved.zoom;
    if (ZOOMS.includes(saved.singleZoom)) singleZoom = saved.singleZoom;
    if (Array.isArray(saved.sites) && saved.sites.length >= 2) defaultSites = saved.sites.filter(s => SITE_ORDER.includes(s));
    if (saved.customTemplates && typeof saved.customTemplates === 'object') customTemplates = { ...saved.customTemplates };
  } catch {}
  const savePrefs = () => {
    try {
      window.localStorage.setItem('hubWebRoundtablePrefs', JSON.stringify({
        style, depth, view, zoom, singleZoom, sites: defaultSites, customTemplates,
      }));
      return true;
    } catch { return false; }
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
  function mountSurface(host, { isSplit = false, initialTableId = null, onRequestClose = null, onNavigate = () => {}, onExitFullscreen = null } = {}) {
    let tableId = initialTableId;
    let setup = false, editingTableId = null;
    let pickedSites = new Set(defaultSites), captainSite = 'deepseek';
    let roundId = null, searchQuery = '';
    let activeMember = '', foldedMembers = new Set(), leftCols = [];   // 并排里收起的列、移到左边的列
    const openedJobs = new Set(), scrolls = new Map();  // 群聊里展开的长回答；各处滚到哪
    let paintedView = '', chatAt = '', historyOpen = false, modeMenu = false, quotes = [];
    let nextKind = 'ask';
    let editingPreset = false, previewList = null, previewSeq = 0;
    // 问题、引用、队长、方式一变，已打开的预览就不是将要发出的内容了：收起，在路上的也作废。
    const dropPreview = () => { previewSeq += 1; previewList = null; };
    let previewStamp = '';
    const pendingActs = new Set();   // 点过还没返回的面板操作：按钮重画出来仍是停用的，不会发第二次。按圆桌分开记，一场停得慢不挡另一场
    const actKey = act => (act === 'start' ? act : `${act}|${tableId}`), isPending = act => pendingActs.has(actKey(act));
    let busyAction = false, pendingPaint = false, paintedWhat = '', navSeq = 0;   // navSeq：用户每换一次圆桌或页面加一，迟到的结果据此不再抢画面
    let menuOpen = '', jobMenu = '', freshAsk = null, hadOverlay = false;       // freshAsk：null = 第一轮默认开新对话，追问默认接着原对话
    let fullscreen = false, fullscreenPending = false, leftWhilePending = false, fullscreenNext = null, disposed = false;
    const jobBusy = new Map();                   // jobId → { act, table }，点下去按钮立刻变「…中」；用对象身份区分先后两次请求
    const drafts = new Map();                    // 圆桌 id → 没发出去的草稿
    let shownTable = null;

    const root = document.createElement('div');
    const repair = require('./roundtable-repair');
    const hideTip = repair.installTips(root);
    let closeEditor = null;
    root.className = 'wrt-surface' + (isSplit ? ' is-split-pane' : '');
    root.innerHTML = `<header class="wrt-bar"></header><div class="wrt-main">
      <div class="wrt-setup" hidden></div>
      <div class="wrt-desktop"><div class="wrt-work">
          <div class="wrt-reading-scroll"><div class="wrt-reading"></div></div>
          <section class="wrt-composer" aria-label="下一轮">
            <div class="wrt-pop" hidden></div>
            <div class="wrt-mode-tabs" hidden></div>
            <div class="wrt-box"><div class="wrt-quotes" hidden></div>
              <div class="wrt-line"><textarea class="wrt-draft-input" rows="1" aria-label="提问内容"></textarea><div class="wrt-actions"></div></div></div>
          </section>
        </div>
      </div></div><aside class="wrt-roster" aria-label="成员" hidden></aside><aside class="wrt-timeline" aria-label="轮次记录" hidden>
        <div class="wrt-time-head"><strong>轮次记录</strong><button type="button" class="wrt-ghost wrt-icon" data-wrt="toggle-history" aria-label="收起" title="收起">${icon('close')}</button></div>
        <input type="search" class="wrt-time-search" placeholder="搜索提问与回答" aria-label="搜索提问与回答">
        <nav class="wrt-time-list"></nav></aside>`;
    host.append(root);
    const barEl = root.querySelector('.wrt-bar');
    const setupEl = root.querySelector('.wrt-setup'), desktopEl = root.querySelector('.wrt-desktop');
    const timelineEl = root.querySelector('.wrt-timeline'), timeListEl = root.querySelector('.wrt-time-list'), rosterEl = root.querySelector('.wrt-roster');
    const scrollEl = root.querySelector('.wrt-reading-scroll'), readingEl = root.querySelector('.wrt-reading');
    const popEl = root.querySelector('.wrt-pop'), quoteEl = root.querySelector('.wrt-quotes'), modeTabsEl = root.querySelector('.wrt-mode-tabs'), actionsEl = root.querySelector('.wrt-actions');
    const draftEl = root.querySelector('.wrt-draft-input');
    function sizeDraft() {
      draftEl.style.height = 'auto';
      if (draftEl.scrollHeight) draftEl.style.height = Math.min(180, Math.max(36, draftEl.scrollHeight)) + 'px';
    }

    const native = createNativePages({ window, document, root, slot: isSplit ? 'secondary' : 'primary', call, report, currentTable });
    const sizeWatch = window.ResizeObserver ? new window.ResizeObserver(() => { const w = root.clientWidth; root.classList.toggle('wrt-narrow', w > 0 && w < 860); root.classList.toggle('wrt-tight', w > 0 && w < 1240); positionBarMenu(); }) : null;
    sizeWatch?.observe(root);

    const fullscreenTarget = isSplit ? root : host;
    let immersiveSeq = 0;
    const isStaleImmersiveSeq = seq => Number.isFinite(seq) && seq <= immersiveSeq;
    const noteImmersiveSeq = seq => { if (Number.isFinite(seq) && seq > immersiveSeq) immersiveSeq = seq; };
    function applyFullscreen(on) {
      if (fullscreen === on) return;
      fullscreen = on;
      if (on) windowState.owner = root; else if (windowState.owner === root) windowState.owner = null;
      fullscreenTarget.classList.toggle('wrt-fullscreen', on);
      document.body.classList.toggle('wrt-fullscreen-active', on);
      if (!on && !disposed && !host.hidden && typeof onExitFullscreen === 'function') onExitFullscreen();
      if (!disposed) {
        paint();
        if (!host.hidden && typeof native !== 'undefined' && (typeof setup === 'undefined' || !setup) && (typeof view === 'undefined' || view !== 'chat')) native.syncNow();
      }
    }
    const strayWindow = () => windowState.on && !windowState.owner;
    async function setFullscreen(on) {
      if (fullscreenPending) { fullscreenNext = on; return; }   // 上一次还没切完：记下，切完接着做，不丢这次点击
      if ((on ? fullscreen : !fullscreen && !strayWindow())) return;
      fullscreenPending = true; leftWhilePending = false; fullscreenNext = null;
      try {
        const r = await ipcRenderer.invoke('preview:set-immersive', on);
        if (!r?.ok) throw new Error(r?.error || (on ? '窗口未能切换全屏' : '窗口未能退出全屏'));
        const hasSeq = Number.isFinite(r.seq);
        const stale = hasSeq && r.seq < immersiveSeq;
        noteImmersiveSeq(r.seq);
        if (!stale) {
          windowState.on = on && !(hasSeq ? false : leftWhilePending);
          applyFullscreen(windowState.on);
        }
      } catch (e) {
        // 退不出去时保持全屏样子，「退出全屏」按钮还在、可以再点；圆桌已经收起的就必须把界面还回去。
        if (!on && (disposed || host.hidden)) applyFullscreen(false);
        report(new Error(`全屏切换失败：${e.message}`));
      } finally { fullscreenPending = false; }
      // 切换途中圆桌被关掉了：把窗口还原，不留一个空的全屏窗口。
      if (fullscreen && (disposed || host.hidden)) { await setFullscreen(false); return; }
      const next = fullscreenNext; fullscreenNext = null;
      if (next !== null && next !== fullscreen && !disposed && !host.hidden) await setFullscreen(next);
    }
    const onImmersiveState = (_e, state) => {
      if (isStaleImmersiveSeq(state?.seq)) return;
      noteImmersiveSeq(state?.seq);
      if (state?.active !== false) return;
      leftWhilePending = true; windowState.on = false; applyFullscreen(false);
    };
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
    function handoffItemHtml(round, doneCount, inline) {
      if (typeof openNewSession !== 'function' || !round || doneCount < 1) return '';
      const view = codeagentHandoff.buttonView(handoff.state(), round.id);
      if (inline && !view.error && !view.disabled) return '';       // 平时收在「更多」里；正在打开或失败时露在顶栏
      return (inline && view.error ? `<span class="wrt-handoff-err" role="alert">${esc(view.error)}</span>` : '')
        + `<button type="button"${inline ? ' class="wrt-link-btn"' : ' role="menuitem"'} data-wrt="handoff-codeagent"${view.disabled ? ' disabled aria-busy="true"' : ''}`
        + ` title="新建一个 CodeAgent 会话，把本轮的原问题和各成员的完整回答放进它的输入框（不会自动发送）">${esc(view.label)}</button>`;
    }

    const iconAct = (act, name, label, extra = '') => {
      const text = act === 'toggle-view' ? '版式' : act === 'fullscreen' ? (fullscreen ? '退出全屏' : '全屏') : '';
      const tip = act === 'toggle-view' ? '切换并排、清透、名册或群聊' : fullscreen ? '按 Esc 也可以退出全屏' : '放大圆桌，专注看回答';
      return `<button type="button" class="wrt-ghost wrt-icon${text ? ' wrt-tool' : ''}" data-wrt="${act}" aria-label="${text || label}" ${text ? 'data-wrt-tip="' + tip + '"' : 'title="' + label + '"'}${extra}>${icon(name)}${text ? '<span>' + text + '</span>' : ''}</button>`;
    };
    const questionOf = (table, round) => round?.prompt || table.rounds.find(r => r.kind === 'ask')?.prompt || table.title || '新的圆桌';
    const finished = round => (round?.jobs || []).filter(j => j.status === 'done' && j.text).length;
    // 状态只在有事时出现：在跑 = 转圈，要用户处理 = 琥珀点，出错 = 红点；答完不标。
    function markHtml(state, label) {
      return state ? `<span class="wrt-mark ${state}" role="img" aria-label="${esc(label)}" title="${esc(label)}"></span>` : '';
    }
    function jobMark(job) {
      if (job.gateBlocked) return markHtml('wrt-is-ask', '需要放行');
      const state = ACTIVE.has(job.status) ? 'wrt-is-run' : job.status === 'attention' ? 'wrt-is-ask' : job.status === 'error' ? 'wrt-is-err' : '';
      return markHtml(state, job.reextracting ? '重读中' : job.statusText);
    }
    // 创建后网页在后台先打开：每家只说一个状态，要用户做的事直接给按钮。
    const WEB_STATE = { running: '回答中', ready: '网页已打开', loading: '正在打开', dormant: '提问时自动打开', error: '网页异常' };
    const WARM_STATE = { queued: ['等待打开', 'wrt-is-run'], loading: ['正在打开', 'wrt-is-run'], ready: ['可以提问', ''], login: ['需要登录', 'wrt-is-ask'], gate: ['正在自动放行', 'wrt-is-run'], blocked: ['需要放行', 'wrt-is-ask'], error: ['没打开', 'wrt-is-err'] };
    const warmView = m => (!m.exists ? ['网页已关闭', 'wrt-is-err'] : WARM_STATE[m.warm] || [WEB_STATE[m.status] || '就绪', m.status === 'error' ? 'wrt-is-err' : '']);
    const warmMark = m => { const [label, state] = warmView(m); return markHtml(state, label); };
    function warmHtml(m) {
      const [label, state] = warmView(m);
      const act = m.exists && ({ login: '去登录', blocked: '去放行', error: '打开网页' })[m.warm];
      // 还没问过要不要自动放行：创建后就遇到确认页时也在这里问，点一次对所有在等的成员生效。
      if (m.warm === 'blocked' && data.autoPassGate === null && !m.gateManualOnly) return `<span class="wrt-warm-ask"><small>公司网络要确认一次</small><button type="button" class="wrt-primary" data-wrt="gate-allow-all">以后自动放行</button><button type="button" class="wrt-btn" data-wrt-open-member="${esc(m.id)}">自己去点</button></span>`;
      return act ? `<button type="button" class="wrt-primary wrt-mid" data-wrt-open-member="${esc(m.id)}">${act}</button>`
        : `<span class="wrt-warm">${state === 'wrt-is-run' ? markHtml(state, label) : ''}${esc(label)}</span>`;
    }
    const countText = n => (['', '一', '两', '三', '四', '五', '六'][n] || n) + '家';
    const heroHtml = table => `<section class="wrt-hero"><h2>${countText(table.memberInfo.length)}一起想</h2>
      <div class="wrt-hero-row">${table.memberInfo.map(m => `<div class="wrt-mrow">${logoHtml(m)}<strong>${esc(m.name)}</strong>${warmHtml(m)}</div>`).join('')}</div></section>`;

    const REREADS = new Set(['reread', 'force', 'copy-answer']);
    // lead：此刻要用户做的事，文字按钮，跟在正文后面；icons：常用的三个图标加「更多」，位置随界面走。
    function jobParts(table, job, extraMenu = '') {
      const m = memberOf(table, job.member), active = ACTIVE.has(job.status);
      const needLogin = /尚未登录|要求登录|人机验证/.test(job.error || '');
      // 后台已接手重读（可能要等网页加载几十秒）：放开其他按钮，用户随时能停止或跳过。
      const pending = jobBusy.get(job.id)?.act, doing = job.reextracting && REREADS.has(pending) ? '' : pending;
      const busyLabel = { reread: '提取中…', force: '读取中…', 'copy-answer': '复制中…', resend: '发送中…', 'gate-retry': '正在放行…', 'gate-allow': '正在放行…' };
      const attrs = act => `data-wrt-job="${act}"${doing ? ' disabled' : ''}${doing === act ? ' aria-busy="true"' : ''}`;
      const btn = (act, label, cls = 'wrt-ghost', title = '') => `<button type="button" class="${cls}" ${attrs(act)}${title ? ` data-wrt-tip="${title}"` : ''}>${doing === act ? busyLabel[act] || label : label}</button>`;
      const iconBtn = (act, label, name) => `<button type="button" class="wrt-ghost wrt-icon" ${attrs(act)} aria-label="${label}" title="${label}">${icon(name)}</button>`;
      const blocked = ['error', 'attention'].includes(job.status);
      const gate = !!job.gateBlocked && m.exists && (active || blocked); // 自动放行没成功，要用户去网页点一下
      const loginFirst = blocked && needLogin && m.exists && !gate;
      const recover = !!job.recoveryRequired && job.status === 'attention' && m.exists && !loginFirst && !gate; // 自动提取不出来，要用户去原网页选中回答
      const leadTaken = gate || loginFirst;
      const latest = !table.rounds || table.rounds.at(-1)?.jobs.some(j => j.id === job.id);
      const lead = [], icons = [], more = [];
      if (gate) lead.push(...(job.gateConsent ? [btn('gate-allow', '以后自动放行', 'wrt-primary'), btn('view', '自己去点', 'wrt-btn')] : [btn('view', '打开网页放行', 'wrt-primary'), ...(job.gateManualOnly || job.gateReading || data.autoPassGate !== true || m.gateTries >= 3 ? [] : [btn('gate-retry', '再自动试一次', 'wrt-btn')])]));
      if (loginFirst) lead.push(btn('view', '去登录', 'wrt-primary'));
      if (job.status === 'error') (gate ? more : lead).push(btn('resend', '重新发送', gate ? 'wrt-ghost' : leadTaken ? 'wrt-btn' : 'wrt-primary'));
      if (job.status === 'attention') {
        if (job.text) lead.push(btn('accept', '确认完成', leadTaken ? 'wrt-btn' : 'wrt-primary', '核对过网页，这就是完整回答'));
        if (m.exists) lead.push(btn('reread', '重新提取', job.text || leadTaken ? 'wrt-btn' : 'wrt-primary', '重新核对提问并读回答，不会再问一次'));
      }
      if (latest && (recover || (job.status === 'attention' && !leadTaken) || ['stopped','skipped'].includes(job.status)))
        lead.push(btn('manual', '补录回答', 'wrt-btn', '预览原网页回答，或把复制的文字粘贴进来'));
      if (recover && job.allowSelection) lead.push(btn('copy-answer', '复制回答进圆桌', 'wrt-btn', '先在原网页选中这一轮的回答'));
      const skip = () => btn('skip', '跳过本轮', 'wrt-ghost wrt-skip', '本轮不等这位成员，下一轮仍会参与');
      if (active) icons.push(skip());
      else if (['error','attention','stopped'].includes(job.status)) lead.push(skip());
      if (active) icons.push(iconBtn('stop', '停止这一家', 'stop'));
      if (job.text) icons.push(iconBtn('copy', active ? '复制全文' : `复制全文（${charCount(job.text)} 字）`, 'copy'), iconBtn('quote-next', '引用到下一轮', 'quote'));
      if (m.exists && !leadTaken) icons.push(iconBtn('view', '打开原网页', 'open'));
      if (['done', 'error', 'stopped'].includes(job.status)) (doing === 'reread' ? lead : more).push(btn('reread', '重新提取'));
      if (['attention', 'error', 'stopped'].includes(job.status)) (doing === 'force' ? lead : more).push(btn('force', '读最新回答', 'wrt-ghost', '直接提取该网页上最新一条回答'));
      if (extraMenu) more.push(extraMenu);
      const open = jobMenu === job.id;
      if (more.length) icons.push(`<span class="wrt-more"><button type="button" class="wrt-ghost wrt-icon" data-wrt-job-menu aria-haspopup="menu" aria-expanded="${open}" aria-label="更多" title="更多">${icon('more')}</button><span class="wrt-menu" role="menu"${open ? '' : ' hidden'}>${more.join('')}</span></span>`);
      return { lead: lead.join(''), icons: icons.join('') };
    }
    function jobActionsHtml(table, job) { const p = jobParts(table, job); return p.lead + p.icons; }
    const iconsHtml = (table, job, extraMenu) => `<span class="wrt-acts" data-wrt-acts>${jobParts(table, job, extraMenu).icons}</span>`;

    function noticeHtml(job) {
      if (job.status === 'skipped') return '';
      if (job.status === 'attention' && /最新提问不属于本轮|找到可核对的本轮提问|本轮提问的位置/.test(job.error || ''))
        return '<p class="wrt-err">未能核对本轮提问，可直接看网页，或补录回答。</p>';
      return job.gateBlocked && job.gateManualOnly && !job.gateReading ? '<p class="wrt-err wrt-gate"><strong>要你手动放行</strong>这个浏览器不能自动点。打开网页，点「接受风险并访问」，这一轮请直接在网页里提问。</p>'
        : job.gateBlocked ? `<p class="wrt-err wrt-gate"><strong>${job.gateConsent ? '公司网络要确认一次' : '还差你点一下'}</strong>${job.gateConsent ? '可以让圆桌以后替你点「接受风险并访问」，也可以自己打开网页点。' : data.autoPassGate !== true ? '公司网络要确认。打开网页，点「接受风险并访问」。' : '自动放行没成功。打开网页，点「接受风险并访问」。'}${job.gateReading ? '问题已经发出，放行后接着读回答，不会重发。' : '3 分钟内放行会接着提问，超时点「重新发送」。'}</p>`
        : job.error ? `<p class="wrt-err">${esc(job.error)}</p>${liteHintRow(job.error)}` : '';
    }

    // 直接复用这一家的 WebContents。文字缺失只影响需要这段文字的操作，不能挤掉网页。
    function nativeHtml(table, m, job, scale = 100, wheel = false) {
      const lead = job ? jobParts(table, job).lead : '';
      const failed = job && !job.gateBlocked && job.status === 'attention' && (job.recoveryRequired || !job.text);
      const hint = failed && !/最新提问不属于本轮|找到可核对的本轮提问|本轮提问的位置/.test(job.error || '') ? '<span>可直接看网页，或补录回答。</span>' : '';
      const notice = job ? noticeHtml(job) : '';
      const fix = !job && ['blocked', 'login', 'error'].includes(m.warm) ? warmHtml(m) : '';
      const strip = hint || notice || lead || fix ? `<div class="wrt-strip">${hint}${notice}${lead}${fix}</div>` : '';
      const dormant = m.exists && m.status === 'dormant' && !['queued','loading'].includes(m.warm);
      const under = !m.exists ? '网页已关闭' : m.error || (dormant ? '网页未打开' : '正在显示网页');
      const open = dormant || m.status === 'error' ? `<button type="button" class="wrt-primary" data-wrt-open-member="${esc(m.id)}">打开网页</button>` : '';
      const attr = m.exists ? ` data-wrt-native="${esc(m.id)}" data-wrt-scale="${scale}"${wheel ? ' data-wrt-wheel' : ''}` : '';
      return `<div class="wrt-page">${strip}<div class="wrt-native"${attr}>${logoHtml(m)}<span class="wrt-warm">${esc(under)}</span>${open}</div></div>`;
    }

    function answerBodyHtml(table, job) {
      const active = ACTIVE.has(job.status), lead = jobParts(table, job).lead;
      const notice = noticeHtml(job);
      const waiting = notice || job.text ? '' : job.reextracting ? '正在重读原网页，不会重新提问' : active ? (/放行|拦截/.test(job.statusText) ? '公司网络要确认，正在等放行' : job.status === 'queued' || job.status === 'preparing' ? '正在打开网页' : '等它开始回答') : job.status === 'skipped' ? '本轮已跳过' : job.status === 'stopped' ? '已停止' : '没有正文';
      return `${job.text ? `<div class="wrt-md${job.status === 'streaming' ? ' wrt-typing' : ''}">${markdown(job.text)}</div>` : ''}`
        + (waiting ? `<p class="wrt-wait">${active ? markHtml('wrt-is-run', job.statusText) : ''}${waiting}</p>` : '')
        + notice + (lead ? `<div class="wrt-lead">${lead}</div>` : '');
    }
    function firstLine(job) {
      if (job.gateBlocked) return '需要放行';
      if (ACTIVE.has(job.status) || !job.text) return job.reextracting ? '重读中' : job.statusText;
      const line = String(job.text).split('\n').map(s => s.replace(/^[\s#>*\-|]+|[*`_|]+/g, '').trim()).find(Boolean) || '';
      return Array.from(line).slice(0, 70).join('');
    }
    const scrollKey = (round, member) => `m|${round.id}|${member}`;
    const nameHtml = (table, m) => `${logoHtml(m)}<strong>${esc(m.name)}</strong>${m.id === table.captain ? '<em class="wrt-tag">队长</em>' : ''}`;

    // ── 四种界面：只决定摆法，内容和操作都来自上面的共用函数 ──
    const VIEW_BODY = {
      read(table, round) {
        const job = round.jobs.find(j => j.member === activeMember) || round.jobs[0];
        return `<article class="wrt-card" data-wrt-job-id="${esc(job.id)}">${nativeHtml(table, memberOf(table, job.member), job, singleZoom, true)}</article>`;
      },
      side(table, round) {
        const all = round ? round.jobs.map(j => j.member) : table.memberInfo.map(m => m.id);
        const ids = [...leftCols.filter(id => all.includes(id)), ...all.filter(id => !leftCols.includes(id))];
        const shown = ids.filter(id => !foldedMembers.has(id)), few = shown.length < ids.length;
        return `<div class="wrt-cols" data-wrt-scroll="cols|${esc(table.id)}">${ids.map(id => {
          const m = memberOf(table, id), job = round?.jobs.find(j => j.member === id);
          if (few && !shown.includes(id)) return `<button type="button" class="wrt-rail" data-wrt-rail="${esc(id)}" title="看 ${esc(m.name)}">${logoHtml(m)}${job ? jobMark(job) : warmMark(m)}<span>${esc(m.name)}</span></button>`;
          if (!job) return `<section class="wrt-col"><header><span class="wrt-name">${nameHtml(table, m)}</span>${warmMark(m)}</header><div class="wrt-col-body">${nativeHtml(table, m, null, shown.length > 1 ? zoom : 100, shown.length > 1)}</div></section>`;
          const alone = shown.length === 1, only = ids.length === 1;   // only：这一轮本来就只有一位（队长总结），名字不当按钮
          return `<section class="wrt-col${alone ? ' wrt-alone' : ''}" data-wrt-job-id="${esc(job.id)}"><header>
            ${only ? `<span class="wrt-name"${job.mode ? ` title="${esc(job.mode)}"` : ''}>${nameHtml(table, m)}</span>` : `<button type="button" class="wrt-name" data-wrt-focus="${esc(id)}" title="${alone ? '回到并排' : '只看这一家'}${job.mode ? `（${esc(job.mode)}）` : ''}">${nameHtml(table, m)}</button>`}${jobMark(job)}
            ${few && (alone || ids.length <= MAX_COLS) ? iconAct('unfold-all', 'cols', '回到并排') : ''}<span class="wrt-spacer"></span>${iconsHtml(table, job, alone ? '' : (id === shown[0] ? '' : `<button type="button" class="wrt-ghost" data-wrt-left-col="${esc(id)}">移到最左边</button>`) + (ids.length > 2 ? `<button type="button" class="wrt-ghost" data-wrt-fold-col="${esc(id)}">收起这一列</button>` : ''))}</header>
            <div class="wrt-col-body">${nativeHtml(table, m, job, shown.length > 1 ? zoom : 100, shown.length > 1)}</div></section>`;
        }).join('')}</div>`;
      },
      chat(table) {
        return table.rounds.map(round => `<section class="wrt-round" data-wrt-round="${esc(round.id)}"><div class="wrt-me">${esc(round.prompt || round.kindName)}</div>${round.jobs.map(job => {
          const m = memberOf(table, job.member), long = job.status === 'done' && charCount(job.text) > 220, fold = long && !openedJobs.has(job.id);
          return `<article class="wrt-msg" data-wrt-job-id="${esc(job.id)}"><span class="wrt-avatar">${logoHtml(m)}</span><header>${nameHtml(table, m)}<span class="wrt-spacer"></span>${iconsHtml(table, job)}</header>
            <div class="${fold ? 'wrt-clip' : ''}">${answerBodyHtml(table, job)}</div>${long ? `<button type="button" class="wrt-link-btn" data-wrt-expand>${fold ? '展开全文' : '收起'}</button>` : ''}</article>`;
        }).join('')}</section>`).join('');
      },
      list(table, round) {
        const job = round.jobs.find(j => j.member === activeMember) || round.jobs[0];
        return `<article class="wrt-card" data-wrt-job-id="${esc(job.id)}">${nativeHtml(table, memberOf(table, job.member), job, singleZoom, true)}</article>`;
      },
    };

    function paintRoster(table, round) {
      rosterEl.hidden = view !== 'list';
      if (rosterEl.hidden) return;
      const at = table.rounds.indexOf(round), n = table.rounds.length;
      const rows = (round ? round.jobs.map(j => [memberOf(table, j.member), j]) : table.memberInfo.map(m => [m, null])).map(([m, job]) => {
        const [label, state] = job ? ['', ''] : warmView(m);
        return `<button type="button" class="wrt-row-item${m.id === activeMember ? ' on' : ''}" data-wrt-pick-a="${esc(m.id)}">${logoHtml(m)}<span class="wrt-row-top"><strong>${esc(m.name)}</strong>${m.id === table.captain ? '<em class="wrt-tag">队长</em>' : ''}<span class="wrt-spacer"></span>${job ? jobMark(job) : markHtml(state, label)}</span><small>${esc(job ? firstLine(job) : label)}</small></button>`;
      }).join('');
      setHtml(rosterEl, `<h2 class="wrt-question">${esc(round ? questionOf(table, round) : table.title || '新的圆桌')}</h2><div class="wrt-row-list">${rows}</div>`
        + (n > 1 ? `<footer><span>第 ${at + 1} 轮，共 ${n} 轮</span>${iconAct('prev-round', 'left', '上一轮', at <= 0 ? ' disabled' : '')}${iconAct('next-round', 'right', '下一轮', at >= n - 1 ? ' disabled' : '')}</footer>` : ''), true);
    }

    // 并排（默认 80%）与单页原网页（清透阅读、左名册右正文，默认 100%）共用缩放胶囊与 Ctrl+滚轮，但比例分开记忆、互不影响。
    const sideBySide = (table, round) => view === 'side' && (round ? round.jobs.map(j => j.member) : table.members).filter(id => !foldedMembers.has(id)).length > 1;
    const zoomKind = (table, round) => (!table || setup ? '' : (view === 'read' || view === 'list') ? 'single' : sideBySide(table, round) ? 'side' : '');
    const activeZoom = kind => (kind === 'single' ? singleZoom : zoom);
    let zoomedAt = 0;
    function stepZoom(step) {
      const table = currentTable(), round = table?.rounds?.find(r => r.id === roundId);
      const kind = zoomKind(table, round);
      if (!kind) return;
      const cur = activeZoom(kind);
      const next = ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, ZOOMS.indexOf(cur) - step))];
      if (next === cur) return;
      if (kind === 'single') singleZoom = next; else zoom = next;
      savePrefs(); paint();
    }
    // 滚轮一格来一串事件，触控板更密：隔一小会儿才走下一档。
    function wheelZoom(step) {
      const table = currentTable();
      if (root.closest('[hidden]') || setup || !table || !root.querySelector('.wrt-zoom') || Date.now() - zoomedAt < 180) return;
      zoomedAt = Date.now(); stepZoom(step);
    }
    function paintHeader(table, round = null) {
      if (setup || !table) {
        setHtml(barEl, `<span class="wrt-spacer"></span>${fullscreen ? iconAct('fullscreen', 'exitFull', '退出全屏（Esc）', ' aria-pressed="true"') : ''}${editingTableId || data.tables.length ? iconAct('cancel-setup', 'close', '返回') : !isSplit && onRequestClose ? iconAct('close', 'close', '返回') : ''}`);
        return;
      }
      const job = round?.jobs.find(j => j.member === activeMember), m = memberOf(table, activeMember);
      const title = `<strong class="wrt-caption${view === 'side' ? ' wrt-question' : ''}"${round ? ` title="${esc(round.kindName)}，${esc(formatClock(round.createdAt))}"` : ''}>${esc(view === 'side' && round ? questionOf(table, round) : table.title || '新的圆桌')}</strong>`;
      const left = view === 'read' ? `<nav class="wrt-tabs" role="tablist">${(round ? round.jobs : table.members.map(member => ({ member }))).map(j => {
        const x = memberOf(table, j.member), on = j.member === activeMember;
        return `<span class="wrt-pill-wrap"><button type="button" role="tab" aria-selected="${on}" class="wrt-member-pill${on ? ' on' : ''}"${j.mode ? ` title="${esc(j.mode)}"` : ''} data-wrt-pick-a="${esc(j.member)}">${nameHtml(table, x)}${j.id ? jobMark(j) : warmMark(x)}</button>${on && j.id ? `<span data-wrt-acts-for="${esc(j.id)}">${iconsHtml(table, j)}</span>` : ''}</span>`;
      }).join('')}</nav>`
        : view === 'list' && (m.exists || job) ? `<span class="wrt-name">${nameHtml(table, m)}</span>${job ? `<span data-wrt-acts-for="${esc(job.id)}">${iconsHtml(table, job)}</span>` : warmMark(m)}` : title;
      const done = finished(round), zKind = zoomKind(table, round), zVal = activeZoom(zKind);
      const others = table.memberInfo.filter(x => x.exists && !round?.jobs.some(j => j.member === x.id));
      const item = (act, label, extra = '') => `<button type="button" role="menuitem" data-wrt="${act}"${extra}>${label}</button>`;
      const menu = menuOpen === 'view' ? `<div class="wrt-menu wrt-view-menu" data-wrt-menu="view" role="menu" aria-label="界面">${VIEWS.map(([id, label, tip]) => `<button type="button" role="menuitemradio" aria-checked="${view === id}" class="${view === id ? 'on' : ''}" data-wrt-view="${id}">${icon('view-' + id)}<span>${label}</span><small>${tip}</small></button>`).join('')}</div>`
        : menuOpen === 'more' ? '<div class="wrt-menu" data-wrt-menu="more" role="menu">'
          + (data.tables.length > 1 ? `<label class="wrt-menu-row">圆桌<select class="wrt-pick" aria-label="切换圆桌群聊">${data.tables.map(t => `<option value="${esc(t.id)}"${t.id === tableId ? ' selected' : ''}>${esc(t.title || '新的圆桌')}${t.busy ? ' · 进行中' : ''}</option>`).join('')}</select></label><hr>` : '')
          + others.map(x => `<button type="button" role="menuitem" data-wrt-open-member="${esc(x.id)}">打开 ${esc(x.name)} 网页</button>`).join('')
          + item('edit-members', '编辑成员')
          + (done > 1 ? item('copy-round', '复制整轮') : '')
          + (table.rounds.length ? item('export', '复制整场记录') : '')
          + handoffItemHtml(round, done, false)
          + '<hr>' + item('remove', '关闭圆桌', ' class="wrt-danger" title="关闭这场圆桌和下属网页"') + '</div>' : '';
      setHtml(barEl, iconAct('toggle-history', 'history', '轮次记录', ` aria-expanded="${historyOpen}"`) + left + '<span class="wrt-spacer"></span>'
        + handoffItemHtml(round, done, true)
        + (zKind ? `<span class="wrt-zoom" title="网页缩放，也可以按住 Ctrl 滚动滚轮"><button type="button" class="wrt-ghost" data-wrt="zoom-out" aria-label="网页缩小"${zVal <= ZOOMS.at(-1) ? ' disabled' : ''}>−</button><b aria-live="polite">${zVal}%</b><button type="button" class="wrt-ghost" data-wrt="zoom-in" aria-label="网页放大"${zVal >= ZOOMS[0] ? ' disabled' : ''}>＋</button></span>` : '')
        + iconAct('new', 'add', '新建圆桌')
        + iconAct('toggle-view', 'view-' + view, '换界面', ` aria-haspopup="menu" aria-expanded="${menuOpen === 'view'}"`)
        + iconAct('fullscreen', fullscreen ? 'exitFull' : 'full', fullscreen ? '退出全屏（Esc）' : '全屏', ` aria-pressed="${fullscreen}"`)
        + iconAct('toggle-menu', 'more', '更多', ` aria-haspopup="menu" aria-expanded="${menuOpen === 'more'}"`)
        + (!isSplit && onRequestClose ? iconAct('close', 'close', '返回') : '') + menu, true);
    }

    function paintSetupView() {
      const chosen = SITE_ORDER.filter(s => pickedSites.has(s));
      if (!chosen.includes(captainSite)) captainSite = chosen.includes('deepseek') ? 'deepseek' : (chosen[0] || 'deepseek');
      const cards = SITE_ORDER.map(s => {
        const on = pickedSites.has(s), logo = s === 'doubao' ? '' : (s === 'chatgpt' ? 'codex' : s);
        return `<label class="wrt-cand${on ? ' on' : ''}"><input type="checkbox" data-wrt-site="${esc(s)}"${on ? ' checked' : ''}${isPending('start') ? ' disabled' : ''}>${logoHtml({ logo, siteName: SITE_NAMES[s] })}<strong>${esc(SITE_NAMES[s])}</strong></label>`;
      }).join('');
      const few = chosen.length < 2, saving = isPending('start');
      setHtml(setupEl, `<h2>${editingTableId ? '换谁来答' : '请谁来答'}</h2><div class="wrt-cands">${cards}</div>
        <button type="button" class="wrt-primary wrt-start" data-wrt="start"${few || saving ? ' disabled' : ''}>${saving ? (editingTableId ? '正在保存…' : '正在创建…') : few ? '至少选两家' : `${editingTableId ? '保存' : '开始'}，${chosen.length} 家`}</button>
        ${few ? '' : `<label class="wrt-captain">队长 <select data-wrt-captain-site${saving ? ' disabled' : ''} title="负责最后的总结">${chosen.map(s => `<option value="${esc(s)}"${s === captainSite ? ' selected' : ''}>${esc(SITE_NAMES[s])}</option>`).join('')}</select></label>`}`);
    }

    const modeNow = () => (nextKind === 'discuss' ? style : nextKind);
    function paintComposer(table) {
      const hasHistory = table.rounds.length > 0, doneCount = finished(table.rounds.at(-1));
      if (!hasHistory && nextKind !== 'ask') nextKind = 'ask';
      const need = mode => (mode === 'ask' ? 0 : mode === 'summary' ? 1 : 2);
      const mode = modeNow(), short = doneCount < need(mode), n = table.memberInfo.length;
      const tplKey = templateKeyFor(nextKind, style), tplText = activeTemplateFor(nextKind, style);
      const isCustomTpl = !!(tplKey && customTemplates[tplKey]);
      const freshChecked = freshAsk === null ? !hasHistory : freshAsk;
      const captain = memberOf(table, table.captain).name;

      setHtml(quoteEl, quotes.map((q, i) => `<span class="wrt-quote">${icon('quote')}已引用 ${esc(q.name)} 的回答<button type="button" class="wrt-ghost wrt-icon" data-wrt-unquote="${i}" aria-label="取消引用" title="取消引用">${icon('close')}</button></span>`).join(''));
      quoteEl.hidden = !quotes.length;
      const placeholder = table.busy ? '可以先写好下一个问题' : short ? `${need(mode)} 家答完后可用` : mode !== 'ask' ? '补充要求，可以不写' : !hasHistory ? `问${countText(n)}同一个问题` : freshChecked ? '开新对话问，不带前面的内容' : `继续问${countText(n)}`;
      if (draftEl.placeholder !== placeholder) draftEl.placeholder = placeholder;

      const modeBtn = ([id, label, tip], cls = '') => `<button type="button" role="menuitemradio" aria-checked="${mode === id}" class="${mode === id ? 'on' : ''}${cls}" data-wrt-mode="${id}"${id !== 'ask' && !hasHistory ? ' disabled title="先问一轮再用"' : ''}>${label}${tip ? `<small>${esc(id === 'summary' ? `${captain} 汇总` : tip)}</small>` : ''}</button>`;
      const tabs = view === 'chat' && hasHistory;
      modeTabsEl.hidden = !tabs;
      setHtml(modeTabsEl, tabs ? MODES.map(([id, label]) => modeBtn([id, label])).join('') : '');
      const options = nextKind === 'ask' ? `<label class="wrt-menu-row"><input type="checkbox" data-wrt-fresh${freshChecked ? ' checked' : ''}>在新对话里问</label>`
        : (nextKind === 'summary' ? `<label class="wrt-menu-row">队长<select data-wrt-lead aria-label="队长">${table.memberInfo.map(m => `<option value="${esc(m.id)}"${m.id === table.captain ? ' selected' : ''}>${esc(m.name)}</option>`).join('')}</select></label>
            <div class="wrt-menu-row">篇幅<span class="wrt-seg">${['简要结论', '深入分析'].map(v => `<button type="button" class="${v === depth ? 'on' : ''}" data-wrt-set-depth="${v}">${v}</button>`).join('')}</span></div>` : '')
          + `<button type="button" role="menuitem" data-wrt="toggle-preset">提示词${isCustomTpl ? '<small>已自定义</small>' : ''}</button><button type="button" role="menuitem" data-wrt="preview-prompts"${short || table.busy || isPending('preview-prompts') ? ' disabled' : ''}>${isPending('preview-prompts') ? '正在生成预览…' : '预览各家收到的内容'}</button>`;
      const label = MODES.find(x => x[0] === mode)[1];
      setHtml(actionsEl, `<button type="button" class="wrt-ghost wrt-mode-btn" data-wrt="toggle-mode" aria-haspopup="menu" aria-expanded="${modeMenu}" aria-label="这一轮怎么问" title="这一轮怎么问">${tabs ? icon('tune') : label + icon('down')}</button>
        ${table.busy ? `<button type="button" class="wrt-send wrt-send-stop" data-wrt="stop-all" aria-label="全部停止" title="${isPending('stop-all') ? '正在停止…' : '全部停止'}"${isPending('stop-all') ? ' disabled' : ''}>${icon('stop')}</button>`
          : `<button type="button" class="wrt-send" data-wrt="submit-round" aria-label="发送" title="发送（Ctrl+Enter）"${short ? ' disabled' : ''}>${icon('up')}</button>`}
        ${modeMenu ? `<div class="wrt-menu wrt-mode-menu" data-wrt-menu="mode" role="menu">${tabs ? '' : MODES.map(x => modeBtn(x)).join('') + '<hr>'}${options}</div>` : ''}`);

      // 弹层：提示词查看与编辑、各家收到的完整内容
      // 正在改的提示词不因别的面板改了设置而重画，否则没保存的字就没了；保存也认打开时的那一条。
      const editing = editingPreset && popEl.querySelector('[data-wrt-preset-input]');
      if (editing) { popEl.hidden = false; return; }
      const showPreset = editingPreset && !!tplKey, showPreview = !showPreset && Array.isArray(previewList);
      popEl.hidden = !showPreset && !showPreview;
      setHtml(popEl, showPreset ? `<div class="wrt-pop-head"><strong>${label}的提示词</strong>
          ${isCustomTpl ? '<button type="button" class="wrt-ghost" data-wrt="reset-preset">恢复默认</button>' : ''}<button type="button" class="wrt-ghost" data-wrt="cancel-preset">取消</button><button type="button" class="wrt-primary" data-wrt="save-preset">保存</button></div>
          <textarea class="wrt-preset-editor" data-wrt-preset-input="${esc(tplKey)}" aria-label="提示词">${esc(tplText)}</textarea>`
        : showPreview ? `<div class="wrt-pop-head"><strong>各家收到的内容</strong><button type="button" class="wrt-ghost" data-wrt="close-preview">收起</button></div>
          ${previewList.map(p => `<details class="wrt-preview-item"><summary>${esc(p.name)}（${charCount(p.prompt)} 字）</summary><pre>${esc(p.prompt)}</pre></details>`).join('')}` : '');
    }
    const composedText = () => quotes.map(q => q.text).join('') + draftEl.value;

    // 换了一场圆桌：草稿和引用各归各的，弹层、收起的列和这一轮的临时选项不带过去。
    function switchTable(id) {
      if (shownTable === id) return;
      if (shownTable) drafts.set(shownTable, { text: draftEl.value, quotes });
      shownTable = id;
      const saved = drafts.get(id);
      draftEl.value = saved?.text || ''; quotes = saved?.quotes || [];
      sizeDraft();
      dropPreview(); editingPreset = false; freshAsk = null; nextKind = 'ask';
      foldedMembers = new Set(); leftCols = []; modeMenu = false; jobMenu = '';
    }

    const spare = ids => new Set(ids.slice(MAX_COLS));
    function paintTimeline(table, activeRound) {
      timelineEl.hidden = !historyOpen;
      if (!historyOpen) return;
      const rounds = table.rounds || [], q = searchQuery.trim().toLowerCase();
      const items = rounds.filter((r, idx) => !q || [`第${idx + 1}轮`, r.kindName, r.prompt || '', ...r.jobs.map(j => j.text || '')].join(' ').toLowerCase().includes(q)).map(r => {
        const doneN = finished(r);
        return `<button type="button" class="wrt-time-item${r.id === activeRound?.id ? ' on' : ''}" data-wrt-round-pick="${esc(r.id)}"><span class="wrt-time-q">${esc((r.prompt || r.kindName).slice(0, 60))}</span>
          <small>${esc(formatClock(r.createdAt))}${r.prompt ? `　${esc(r.kindName)}` : ''}${doneN < r.jobs.length ? `　${doneN}/${r.jobs.length}` : ''}</small></button>`;
      }).reverse().join('');
      const latest = rounds.length > 1 && activeRound?.id !== rounds.at(-1).id ? '<button type="button" class="wrt-link-btn wrt-latest" data-wrt="latest-round">回到最新一轮</button>' : '';
      setHtml(timeListEl, latest + (items || `<p class="wrt-time-empty">${rounds.length ? '没有匹配的轮次' : '提问后记录在这里'}</p>`));
    }

    // 回答每刷新一次阅读区就重画：先记住各处滚到哪，画完放回。同一处按像素，换了界面按比例。
    const scrollBoxes = () => [scrollEl, ...readingEl.querySelectorAll('[data-wrt-scroll]')].filter(e => e.dataset.wrtScroll);
    let wasHidden = false;   // 收起过或去过选成员页：浏览器会把滚动清零，再显示时要放回，不能拿 0 覆盖记录
    function keepScroll() {
      if (wasHidden) return;
      for (const e of scrollBoxes()) {
        if (!e.clientHeight) continue;
        const room = e.scrollHeight - e.clientHeight;
        // 换到更宽的界面一屏就放得下：没有滚动余地，别把原来读到的位置冲成 0。
        if (room <= 0 && e.scrollWidth <= e.clientWidth && scrolls.has(e.dataset.wrtScroll)) continue;
        scrolls.set(e.dataset.wrtScroll, { view: paintedView, top: e.scrollTop, left: e.scrollLeft, part: room > 0 ? e.scrollTop / room : 0 });
      }
    }
    function restoreScroll() {
      for (const e of scrollBoxes()) {
        const s = scrolls.get(e.dataset.wrtScroll);
        e.scrollTop = !s ? 0 : s.view === view ? s.top : Math.round(s.part * (e.scrollHeight - e.clientHeight));
        e.scrollLeft = s?.left || 0;
      }
    }

    function positionBarMenu() {
      if (menuOpen !== 'view' && menuOpen !== 'more') return;
      const menu = barEl.querySelector('.wrt-menu');
      if (!menu) return;
      const trigger = barEl.querySelector(menuOpen === 'view' ? '[data-wrt="toggle-view"]' : '[data-wrt="toggle-menu"]');
      const barRect = barEl.getBoundingClientRect?.();
      const surfRect = root.getBoundingClientRect?.();
      const btnRect = trigger?.getBoundingClientRect?.();
      if (!barRect || !barRect.width || !barRect.height || !btnRect || !btnRect.width) return;
      // 非全屏窄窗顶栏折成两行时，菜单落到整条顶栏下方，不压第二行控件，且右缘对齐触发按钮并夹紧在面板内。
      const menuTop = Math.max(btnRect.bottom - barRect.top + 4, barRect.height + 4);
      menu.style.top = Math.round(menuTop) + 'px';
      const menuW = menu.offsetWidth || 0;
      const maxRight = surfRect && surfRect.width && menuW ? Math.max(4, barRect.width - menuW - 4) : Math.max(4, barRect.width - 12);
      const wantRight = Math.max(8, Math.min(maxRight, barRect.right - btnRect.right));
      menu.style.right = Math.round(wantRight) + 'px';
      menu.style.left = 'auto';
      if (surfRect && surfRect.height) {
        const avail = Math.max(120, Math.floor(surfRect.bottom - (barRect.top + menuTop) - 8));
        menu.style.maxHeight = Math.min(430, avail) + 'px';
      }
    }

    function paint() {
      if (disposed) return;
      if (!host.hidden) {
        if (setup || view === 'chat') native.stop();
        else native.start();
      }
      const table = currentTable();
      if (!setup && !table) {
        if (data.tables.length) tableId = data.tables[0].id;
        else setup = true;
      }
      const cur = currentTable(), choosing = setup || !cur;
      if (choosing) { menuOpen = ''; modeMenu = false; hadOverlay = false; }
      keepScroll();   // 必须在换界面标记之前：样式一变，旧的滚动位置就没了
      root.dataset.view = choosing ? 'setup' : view;
      setupEl.hidden = !choosing;
      desktopEl.hidden = choosing;
      if (choosing) { native.stop(); wasHidden = true; rosterEl.hidden = true; paintHeader(null); paintSetupView(); return; }

      switchTable(cur.id);
      // 换队长、换成员、多了一轮（也可能是在另一块面板里改的）：旧预览作废。
      const last = cur.rounds?.at(-1);
      const stamp = JSON.stringify([cur.id, cur.captain, cur.members, last?.id, last?.jobs.map(x => x.text), style, depth, activeTemplateFor(nextKind, style)]);
      if (stamp !== previewStamp) { previewStamp = stamp; dropPreview(); }
      const rounds = cur.rounds || [];
      if (!roundId || !rounds.some(r => r.id === roundId)) roundId = rounds.at(-1)?.id || null;
      const activeRound = rounds.find(r => r.id === roundId && r.jobs.length) || null;
      const ids = activeRound ? activeRound.jobs.map(j => j.member) : cur.members;
      if (!ids.includes(activeMember)) activeMember = ids[0] || '';
      if (ids.every(id => foldedMembers.has(id)) || ids.filter(id => !foldedMembers.has(id)).length > MAX_COLS) foldedMembers = spare(ids);
      root.classList.toggle('wrt-first', !activeRound);
      paintHeader(cur, activeRound);
      positionBarMenu();
      paintRoster(cur, activeRound);
      paintTimeline(cur, activeRound);
      paintComposer(cur);
      const hasMenuOverlay = !!(menuOpen || modeMenu || jobMenu || historyOpen || editingPreset || Array.isArray(previewList));
      const syncOverlayNow = () => {
        if (!host.hidden && view !== 'chat' && (hasMenuOverlay || hadOverlay)) native.syncNow();
        hadOverlay = hasMenuOverlay;
      };

      // 正在回答里选字时先不重画阅读区，松开鼠标再补（见 onMouseUp）。只拦后台刷新：用户换了一家、换了一轮，照常重画。
      const what = JSON.stringify([view, cur.id, roundId, activeMember, [...foldedMembers], leftCols, [...openedJobs], jobMenu, zoom, singleZoom]);
      const sel = window.getSelection?.();
      if (paintedWhat === what && sel && !sel.isCollapsed && readingEl.contains(sel.anchorNode)) { pendingPaint = true; syncOverlayNow(); return; }
      paintedWhat = what;
      const m = memberOf(cur, activeMember);
      const html = activeRound || view === 'side' ? VIEW_BODY[view](cur, activeRound)
        : view !== 'chat' ? `<article class="wrt-card">${nativeHtml(cur, m, null, singleZoom, true)}</article>` : heroHtml(cur);
      const key = !activeRound || view === 'side' ? '' : view === 'chat' ? `chat|${cur.id}` : scrollKey(activeRound, activeMember);
      const moved = paintedView !== view || scrollEl.dataset.wrtScroll !== key;
      const changed = setHtml(readingEl, html, true);
      scrollEl.dataset.wrtScroll = key;
      paintedView = view;
      if (changed || moved || wasHidden) restoreScroll();
      wasHidden = !scrollEl.clientHeight;
      // 群聊是连着的一条：换到哪一轮就滚到哪一轮，之后不再替用户滚。
      // 列、页签和滚动区都会裁掉内部下拉框，菜单跟随按钮放到窗口坐标系。
      if (jobMenu) {
        const menu = root.querySelector('.wrt-more > .wrt-menu:not([hidden])');
        if (menu) {
          const b = menu.previousElementSibling.getBoundingClientRect();
          menu.style.position = 'fixed';
          menu.style.right = 'auto';
          menu.style.left = Math.max(4, Math.min(window.innerWidth - menu.offsetWidth - 4, b.right - menu.offsetWidth)) + 'px';
          menu.style.top = Math.max(4, Math.min(window.innerHeight - menu.offsetHeight - 4, b.bottom + 5)) + 'px';
        }
      }
      const mark = `${cur.id}|${roundId}`;
      if (view === 'chat' && activeRound && chatAt !== mark && scrollEl.clientHeight) {
        chatAt = mark;
        const section = [...readingEl.querySelectorAll('[data-wrt-round]')].find(e => e.dataset.wrtRound === roundId);
        if (section) scrollEl.scrollTop += section.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top;
      }
      syncOverlayNow();
    }

    async function submitRound() {
      if (busyAction) return;
      const table = currentTable();
      if (!table) return;
      if (table.busy) { showToast('上一轮还在回答，答完或停止后再发'); return; }
      const draft = draftEl.value, text = composedText(), sentQuotes = quotes;
      if (nextKind === 'ask' && !text.trim()) { draftEl.focus(); showToast('先写下问题'); return; }
      const fresh = nextKind === 'ask' && (freshAsk === null ? !table.rounds.length : freshAsk);
      const tplKey = templateKeyFor(nextKind, style);
      const customTemplate = tplKey && customTemplates[tplKey] ? customTemplates[tplKey] : '';
      busyAction = true;
      try {
        draftEl.value = ''; quotes = []; sizeDraft();
        const r = await call('web-roundtable:ask', {
          tableId: table.id, kind: nextKind, text, style, depth, fresh, customTemplate,
        });
        if (shownTable === table.id) { roundId = r.roundId || null; freshAsk = null; dropPreview(); editingPreset = false; }
        acceptData(r);
      } catch (e) {
        if (shownTable !== table.id) { if (!drafts.get(table.id)?.text) drafts.set(table.id, { text: draft, quotes: sentQuotes }); }
        else { draftEl.value = draftEl.value ? `${draft}\n\n${draftEl.value}` : draft; sizeDraft(); if (!quotes.length) quotes = sentQuotes; paint(); }
        report(e);
      } finally {
        busyAction = false;
      }
    }

    const cardJobId = e => { const c = e.closest('[data-wrt-job-id],[data-wrt-acts-for]'); return c.dataset.wrtJobId || c.dataset.wrtActsFor; };
    root.addEventListener('click', async event => {
      const t = event.target;
      if (t.closest('.wrt-md')) return;   // 回答正文里的东西一律不算圆桌按钮
      if (t.closest('[data-wrt-lite]')) { openLitePage(); return; }
      const viewBtn = t.closest('[data-wrt-view]');
      if (viewBtn) {
        view = viewBtn.dataset.wrtView; menuOpen = ''; jobMenu = '';
        savePrefs(); paintAll(); return;
      }
      const pickBtn = t.closest('[data-wrt-pick-a]');
      if (pickBtn) { activeMember = pickBtn.dataset.wrtPickA; jobMenu = ''; paint(); return; }
      const colBtn = t.closest('[data-wrt-focus],[data-wrt-rail],[data-wrt-fold-col]');
      if (colBtn) {
        const { wrtFocus: focus, wrtRail: rail, wrtFoldCol: fold } = colBtn.dataset;
        const table = currentTable(), round = table?.rounds.find(x => x.id === roundId);
        const ids = round ? round.jobs.map(j => j.member) : table?.members || [], shown = ids.filter(id => !foldedMembers.has(id));
        if (fold) foldedMembers.add(fold);
        else if (rail && shown.length > 1) { foldedMembers.delete(rail); if (shown.length >= MAX_COLS) foldedMembers.add(shown.at(-1)); }
        else foldedMembers = focus && shown.length === 1 ? spare(ids) : new Set(ids.filter(id => id !== (focus || rail)));
        const now = ids.filter(id => !foldedMembers.has(id));
        if (now.length && !now.includes(activeMember)) activeMember = now[0];
        if (focus || rail) activeMember = focus || rail;
        jobMenu = ''; paint(); return;
      }
      const leftBtn = t.closest('[data-wrt-left-col]');
      if (leftBtn) {
        const id = leftBtn.dataset.wrtLeftCol;
        leftCols = [id, ...leftCols.filter(x => x !== id)]; jobMenu = '';
        paint(); return;
      }
      const expandBtn = t.closest('[data-wrt-expand]');
      if (expandBtn) {
        const id = expandBtn.closest('[data-wrt-job-id]').dataset.wrtJobId;
        if (!openedJobs.delete(id)) openedJobs.add(id);
        paint(); return;
      }
      const unquote = t.closest('[data-wrt-unquote]');
      if (unquote) { quotes = quotes.filter((_q, k) => k !== Number(unquote.dataset.wrtUnquote)); dropPreview(); paint(); draftEl.focus(); return; }
      const roundPick = t.closest('[data-wrt-round-pick]');
      if (roundPick) {
        roundId = roundPick.dataset.wrtRoundPick; chatAt = ''; historyOpen = false;
        paint(); return;
      }
      const modeBtn = t.closest('[data-wrt-mode]');
      if (modeBtn && !modeBtn.disabled) {
        const mode = modeBtn.dataset.wrtMode, talk = mode === 'debate' || mode === 'collab';
        nextKind = talk ? 'discuss' : mode;
        if (talk) { style = mode; savePrefs(); }
        editingPreset = false; dropPreview(); modeMenu = false;
        paintAll(); return;
      }
      const depthBtn = t.closest('[data-wrt-set-depth]');
      if (depthBtn) {
        depth = depthBtn.dataset.wrtSetDepth === '深入分析' ? '深入分析' : '简要结论';
        dropPreview();
        savePrefs(); paintAll(); return;
      }
      const moreBtn = t.closest('[data-wrt-job-menu]');
      if (moreBtn) {
        const id = cardJobId(moreBtn);
        jobMenu = jobMenu === id ? '' : id;
        paint(); return;
      }
      const openMemberBtn = t.closest('[data-wrt-open-member]');
      if (openMemberBtn) {
        menuOpen = '';
        const webId = openMemberBtn.dataset.wrtOpenMember;
        await setFullscreen(false);
        if (fullscreen) return;
        if (!isSplit) onRequestClose?.({ keepOpen: false });
        openWebSession(webId);
        return;
      }
      const act = t.closest('[data-wrt]')?.dataset.wrt;
      const hadMenu = menuOpen;
      if (act === 'toggle-menu') { menuOpen = hadMenu === 'more' ? '' : 'more'; modeMenu = false; paint(); return; }
      if (act === 'toggle-view') { menuOpen = hadMenu === 'view' ? '' : 'view'; modeMenu = false; paint(); return; }
      if (act && (menuOpen || modeMenu)) { menuOpen = ''; modeMenu = act === 'toggle-mode' ? modeMenu : false; paint(); }
      if (isPending(act)) return;
      const pendingKey = actKey(act);
      if (act === 'close') { onRequestClose?.(); return; }
      if (act === 'fullscreen') { await setFullscreen(!fullscreen); return; }
      if (act === 'toggle-mode') { modeMenu = !modeMenu; paint(); return; }
      if (act === 'gate-allow-all') {
        const b = t.closest('button'); b.disabled = true; b.textContent = '正在放行…';
        try { acceptData(await call('web-roundtable:set-gate', { autoPassGate: true })); } catch (e) { report(e); readingEl.__wrtHtml = null; paint(); }
        return;
      }
      if (act === 'zoom-in' || act === 'zoom-out') { stepZoom(act === 'zoom-in' ? 1 : -1); return; }
      if (act === 'unfold-all') { foldedMembers = new Set(); paint(); return; }
      if (act === 'toggle-history') { historyOpen = !historyOpen; paint(); return; }
      if (act === 'latest-round') {
        roundId = null; chatAt = ''; historyOpen = false;
        searchQuery = ''; root.querySelector('.wrt-time-search').value = '';
        paint(); return;
      }
      if (act === 'prev-round' || act === 'next-round') {
        const rounds = currentTable()?.rounds || [], to = rounds[rounds.findIndex(x => x.id === roundId) + (act === 'next-round' ? 1 : -1)];
        if (to) { roundId = to.id; paint(); }
        return;
      }
      if (act === 'new') {
        navSeq += 1; onNavigate();
        editingTableId = null;
        pickedSites = new Set(defaultSites);
        captainSite = defaultSites.includes('deepseek') ? 'deepseek' : (defaultSites[0] || 'deepseek');
        setup = true; paint(); return;
      }
      if (act === 'edit-members') {
        const table = currentTable();
        if (!table) return;
        navSeq += 1; onNavigate();
        editingTableId = table.id;
        const sites = table.memberInfo.map(m => m.site).filter(Boolean);
        pickedSites = new Set(sites.length >= 2 ? sites : defaultSites);
        captainSite = table.memberInfo.find(m => m.id === table.captain)?.site || 'deepseek';
        setup = true; paint(); return;
      }
      if (act === 'cancel-setup') {
        navSeq += 1; onNavigate();
        setup = false; editingTableId = null;
        tableId = tableId || data.tables[0]?.id || null;
        paint(); return;
      }
      if (act === 'start') {
        const sites = SITE_ORDER.filter(s => pickedSites.has(s)), at = navSeq, editing = editingTableId;
        pendingActs.add(pendingKey); paint();
        try {
          const r = await call(editing ? 'web-roundtable:update' : 'web-roundtable:create', editing ? { tableId: editing, sites, captainSite } : { sites, captainSite });
          defaultSites = sites; savePrefs();
          pendingActs.delete(pendingKey);
          if (navSeq === at) { tableId = editing || r.tableId; editingTableId = null; setup = false; }
          acceptData(r); paint();
          if (navSeq === at) draftEl.focus();
        } catch (e) { pendingActs.delete(pendingKey); paint(); report(e); }
        return;
      }
      if (act === 'remove') {
        const table = currentTable();
        if (!table) return;
        const at = navSeq;
        pendingActs.add(pendingKey);
        try {
          const current = () => !disposed && navSeq === at && !setup ? currentTable() : null;
          if (!await require('./roundtable-confirm').confirmClose(table, current)) return;
          acceptData(await call('web-roundtable:remove', { tableId: table.id, closeMembers: true }));
          if (navSeq !== at) return;
          tableId = data.tables[0]?.id || null;
          setup = !tableId;
          paint();
        } catch (e) { report(e); } finally { pendingActs.delete(pendingKey); }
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
        editingPreset = !editingPreset; dropPreview(); paint();
        if (editingPreset) popEl.querySelector('textarea')?.focus();
        return;
      }
      if (act === 'cancel-preset') { editingPreset = false; paint(); return; }
      if (act === 'save-preset') {
        const tplKey = popEl.querySelector('[data-wrt-preset-input]')?.dataset.wrtPresetInput || '';
        const val = popEl.querySelector('[data-wrt-preset-input]')?.value?.trim() || '';
        if (tplKey) {
          if (val && val !== TEMPLATES[tplKey]) customTemplates[tplKey] = val;
          else delete customTemplates[tplKey];
          if (!savePrefs()) { showToast('提示词没能存到本机：这次能用，重启后会丢。请再点一次保存'); return; }
          showToast('提示词已保存，之后的圆桌都用这一版');
        }
        editingPreset = false;
        paintAll(); return;
      }
      if (act === 'reset-preset') {
        const tplKey = popEl.querySelector('[data-wrt-preset-input]')?.dataset.wrtPresetInput || '';
        if (tplKey) { delete customTemplates[tplKey]; savePrefs(); }
        editingPreset = false;
        paintAll(); return;
      }
      if (act === 'preview-prompts') {
        const table = currentTable();
        if (!table) return;
        const text = composedText();
        const tplKey = templateKeyFor(nextKind, style);
        const customTemplate = tplKey && customTemplates[tplKey] ? customTemplates[tplKey] : '';
        const seq = ++previewSeq;
        pendingActs.add(pendingKey);
        try {
          const r = await call('web-roundtable:preview', { tableId: table.id, kind: nextKind, text, style, depth, customTemplate });
          if (shownTable !== table.id || seq !== previewSeq) return;
          previewList = r.prompts || []; editingPreset = false;
        } catch (e) { report(e); } finally { pendingActs.delete(pendingKey); paint(); }
        return;
      }
      if (act === 'close-preview') { dropPreview(); paint(); return; }
      if (act === 'stop-all') {
        const stopping = tableId;
        pendingActs.add(pendingKey); paint();
        try {
          const next = await call('web-roundtable:stop', { tableId: stopping });
          // 已经停下来的重读不再占着按钮：后台那次调用可能还要等网页加载几十秒才返回。
          for (const [id, b] of [...jobBusy]) if (b.table === stopping && REREADS.has(b.act)) jobBusy.delete(id);
          acceptData(next);
        } catch (e) { report(e); }
        pendingActs.delete(pendingKey); paint();
        return;
      }
      if (act === 'submit-round') {
        await submitRound();
        return;
      }

      const jobAct = t.closest('[data-wrt-job]')?.dataset.wrtJob;
      const card = t.closest('[data-wrt-job-id],[data-wrt-acts-for]');
      if (jobAct && card) {
        if (jobMenu) { jobMenu = ''; paint(); }
        const table = currentTable(), jobId = cardJobId(card);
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
            const text = `> 引用【${m.name}】：\n> ${String(job.text || '').trim().split('\n').slice(0, 12).join('\n> ')}\n\n`;
            if (!quotes.some(q => q.text === text)) quotes = [...quotes, { name: m.name, text }];
            dropPreview(); paint(); draftEl.focus();
            return;
          }
          if (jobAct === 'manual') {
            if (!closeEditor) editAnswer(table,job);
            return;
          }
          const channel = {
            stop: 'web-roundtable:stop', accept: 'web-roundtable:accept',
            reread: 'web-roundtable:reread', force: 'web-roundtable:reread', 'copy-answer': 'web-roundtable:reread',
            resend: 'web-roundtable:resend', 'gate-retry': 'web-roundtable:gate-retry', 'gate-allow': 'web-roundtable:set-gate', skip: 'web-roundtable:skip',
          }[jobAct];
          const running = jobBusy.get(jobId)?.act;
          if (running && !(job.reextracting && REREADS.has(running) && !REREADS.has(jobAct))) return;
          const mine = { act: jobAct, table: table.id, at: navSeq };
          jobBusy.set(jobId, mine);
          let next = null;
          try {
            if (jobAct === 'force') {
              const at = navSeq;
              const identity = j => j && JSON.stringify([j.member, j.status, j.text, j.reextracting, j.error]);
              const before = identity(job);
              if (!await require('./ui-feedback').confirmHubAction('不核对提问原文，直接读取这个网页上最新的一条回答作为本轮结果？请先确认网页里最新的提问就是这一轮的。', { title: '采用网页最新回答？', acceptLabel: '采用最新回答', danger: true })) return;
              const t = currentTable();
              if (disposed || at !== navSeq || setup || t?.id !== table.id || jobBusy.get(jobId) !== mine ||
                  identity(t.rounds.flatMap(r => r.jobs).find(j => j.id === jobId)) !== before) return;
            }
            paint();
            next = await call(channel, { tableId: table.id, jobId, force: jobAct === 'force', ...(jobAct === 'gate-allow' ? { autoPassGate: true } : {}), ...(jobAct === 'copy-answer' ? { copyAnswer: true } : {}) });
          } catch (e) {
            // 重读失败也带回最新状态，先收下再提示；要不要切到原网页由 web-sessions-ui.js 统一判断。
            if (e.state?.tables) acceptData(e.state);
            const actual = currentTable();
            const missed = actual?.id === table.id && actual.rounds.at(-1)?.jobs.find(j=>j.id===jobId);
            if (jobAct === 'reread' && mine.at === navSeq && !closeEditor && !disposed && !setup && !root.closest('[hidden]') &&
                missed?.status === 'attention' && missed.recoveryRequired && !missed.gateBlocked &&
                !/登录|放行|验证|生成中|正在回答/.test(missed.error)) {
              editAnswer(actual,missed);
              return;
            }
            throw e;
          } finally { if (jobBusy.get(jobId) === mine) jobBusy.delete(jobId); if (!next) paint(); }
          acceptData(next);
          if (jobAct === 'copy-answer' && next.tables.some(x => x.rounds.some(r => r.jobs.some(y => y.id === jobId && y.status === 'done')))) showToast('已复制回答进圆桌');
        } catch (e) { report(e); }
      }
    });

    function editAnswer(table,job) {
      const at = navSeq, request = {tableId:table.id, jobId:job.id};
      const original = {revision:job.revision, updatedAt:job.updatedAt, status:job.status};
      closeEditor = repair.openAnswerEditor(document, {
        name: memberOf(table,job.member).name, prompt:job.prompt,
        load: () => call('web-roundtable:reread',{...request,preview:true}),
        onClose: async text => {
          closeEditor = null;
          if (!text || disposed || at !== navSeq || setup || currentTable()?.id !== table.id) return;
          try {
            const next = await call('web-roundtable:accept',{...request,...original,manualText:text});
            if (disposed) return;
            acceptData(next);
            showToast('回答已补入本轮，可继续讨论');
          } catch (error) { report(error); }
        },
      });
    }

    root.addEventListener('wheel', event => {
      if (!event.ctrlKey || !event.deltaY || !event.target.closest?.('.wrt-cols,.wrt-card,.wrt-zoom') || !root.querySelector('.wrt-zoom')) return;
      event.preventDefault(); event.stopPropagation(); wheelZoom(event.deltaY < 0 ? 1 : -1);
    }, { passive: false });
    root.addEventListener('change', event => {
      const t = event.target;
      if (t.closest('.wrt-md')) return;
      if (t.matches('[data-wrt-site]')) {
        if (t.checked) pickedSites.add(t.dataset.wrtSite); else pickedSites.delete(t.dataset.wrtSite);
        paint(); return;
      }
      if (t.matches('[data-wrt-captain-site]')) { captainSite = t.value; paint(); return; }
      if (t.matches('[data-wrt-fresh]')) { freshAsk = t.checked; paint(); return; }
      if (t.matches('.wrt-pick')) {
        if (t.value) { navSeq += 1; onNavigate(); tableId = t.value; setup = false; roundId = null; menuOpen = ''; paint(); }
        return;
      }
      if (t.matches('[data-wrt-lead]')) {
        dropPreview();
        void call('web-roundtable:update', { tableId, captain: t.value }).then(acceptData).catch(e => { paint(); report(e); });
      }
    });

    root.addEventListener('input', event => {
      if (event.target.matches('.wrt-time-search')) {
        searchQuery = event.target.value;
        paint();
      }
      if (event.target === draftEl) { sizeDraft(); const open = previewList; dropPreview(); if (open) paint(); }
    });

    root.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !event.isComposing && (menuOpen || modeMenu || jobMenu || historyOpen || !popEl.hidden)) {
        event.preventDefault(); event.stopPropagation();
        menuOpen = ''; modeMenu = false; jobMenu = ''; historyOpen = false; editingPreset = false; dropPreview(); paint(); return;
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
    // 点别处收菜单。等 click 走完再收：按下时就重画会换掉正要点的按钮；重画后节点已脱离，所以看事件路径。
    const onOutsideClick = event => {
      const path = event.composedPath(), inside = sel => path.some(n => n.matches?.(sel));
      const next = [inside('.wrt-bar > .wrt-menu, [data-wrt="toggle-menu"], [data-wrt="toggle-view"]') ? menuOpen : '', modeMenu && inside('.wrt-actions'),
        inside('.wrt-more') ? jobMenu : '', historyOpen && inside('.wrt-timeline, [data-wrt="toggle-history"]')];
      if (next[0] === menuOpen && next[1] === modeMenu && next[2] === jobMenu && next[3] === historyOpen) return;
      [menuOpen, modeMenu, jobMenu, historyOpen] = next;
      paint();
    };
    document.addEventListener('click', onOutsideClick);

    return {
      paint,
      wheelZoom(step, id) {
        if ([...root.querySelectorAll('[data-wrt-native]')].some(e => e.dataset.wrtNative === id)) wheelZoom(step);
      },
      beforeHide() { closeEditor?.(); hideTip(); hadOverlay = false; native.stop(); keepScroll(); wasHidden = true; },
      exitFullscreen: () => setFullscreen(false),
      // 收起时退出全屏；重新显示时，上次没退成的窗口再退一次。
      settleFullscreen: visible => { if (!visible ? fullscreen : strayWindow()) void setFullscreen(false); },
      setTarget({ tableId: nextId, sites, setup: wantSetup } = {}) {
        navSeq += 1;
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
        draftEl.value = text; sizeDraft(); dropPreview(); paint(); draftEl.focus();
        return true;
      },
      dispose() {
        closeEditor?.(); hideTip();
        native.stop();
        disposed = true;
        sizeWatch?.disconnect();
        void setFullscreen(false);
        ipcRenderer.removeListener?.('preview:immersive-state', onImmersiveState);
        document.removeEventListener('mouseup', onMouseUp);
        document.removeEventListener('click', onOutsideClick);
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

  // 设置里的开关：勾选立即保存；没问过（null）时显示未勾。主进程没有这项设置时整行不出现。
  // 本脚本在 index.html 里排在设置窗口前面，执行时开关还不在页面上：每次同步时再找，找到才挂事件。
  let gateBox = null;
  function syncGateBox() {
    const field = document.getElementById('cfg-roundtable-gate-field'), box = document.getElementById('cfg-roundtable-gate');
    if (!box || !field) return;
    if (gateBox !== box) { gateBox = box; box.addEventListener('change', onGateChange); }
    if (box.disabled) return;
    field.hidden = data.autoPassGate === undefined;
    box.checked = data.autoPassGate === true;
  }
  document.addEventListener('DOMContentLoaded', syncGateBox, { once: true });
  async function onGateChange() {
    const on = gateBox.checked;
    gateBox.disabled = true;
    try { acceptData(await call('web-roundtable:set-gate', { autoPassGate: on })); } catch (e) { report(e); }
    gateBox.disabled = false;
    syncGateBox();
  }

  let openSeq = 0;   // 连着点开两场时，先点的那次迟到了不再抢画面
  const splitSurfaces = new Set();
  function paintAll() { primarySurface.paint(); for (const x of splitSurfaces) x.paint(); }
  const primarySurface = mountSurface(panel, {
    isSplit: false,
    onNavigate: () => { openSeq += 1; },   // 在面板里换了圆桌：别处还没建完的那场不再自动打开
    onRequestClose: () => leave(),
    onExitFullscreen: () => place(),
  });

  function place() {
    if (panel.hidden) return;
    const host = document.getElementById('terminal-panel');
    const r = host && host.getBoundingClientRect();
    if (r && r.width > 0 && r.height > 0) Object.assign(panel.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    else {
      const bar = document.getElementById('app-toolbar'), side = document.getElementById('session-sidebar') || document.getElementById('sidebar');
      const rail = document.getElementById('scene-rail');
      const left = Math.max(side?.getBoundingClientRect().right || 0, rail?.getBoundingClientRect().right || 0), top = bar ? bar.getBoundingClientRect().bottom : 0;
      Object.assign(panel.style, { left: left + 'px', top: top + 'px', width: (window.innerWidth - left) + 'px', height: (window.innerHeight - top) + 'px' });
    }
  }
  const observer = window.ResizeObserver ? new window.ResizeObserver(() => place()) : null;

  async function open({ tableId: wanted, sites, setup: wantSetup } = {}) {
    try { beforeShow(); } catch (e) { console.warn('[web-roundtable] 收起其他视图失败：', e.message); }
    const seq = ++openSeq;   // 必须在收起其他视图之后取号：那一步会调到本面板的 close()，先取号会把这次打开自己作废
    panel.hidden = false;
    document.body.classList.add('web-roundtable-open');
    place();
    const host = document.getElementById('terminal-panel');
    if (observer && host) { observer.disconnect(); observer.observe(host); }
    try { acceptData(await call('web-roundtable:list')); } catch (e) { report(e); }
    if (seq !== openSeq) return;
    primarySurface.setTarget({ tableId: wanted, sites, setup: wantSetup });
    primarySurface.settleFullscreen(true);
    afterShow();
  }
  function close() {
    openSeq += 1;
    if (panel.hidden) return;
    void primarySurface.exitFullscreen();
    primarySurface.beforeHide();
    panel.hidden = true;
    document.body.classList.remove('web-roundtable-open');
    observer?.disconnect();
    notifySubscribers();
  }
  function leave() { close(); afterLeave(); }

  async function createAndOpen({ sites, captainSite, title } = {}) {
    const seq = openSeq, r = await call('web-roundtable:create', { sites, captainSite, title });
    acceptData(r);
    if (seq !== openSeq) return r;   // 等的时候用户已经去了别处：建好就行，不抢画面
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
      setVisible(v) { if (!v && !hostEl.hidden) surface.beforeHide(); hostEl.hidden = !v; if (v) surface.paint(); surface.settleFullscreen(v); },
      updateStatus() {},
      resize() { if (!hostEl.hidden) surface.paint(); },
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
    syncGateBox();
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
  ipcRenderer.on('web-sessions:changed', (_event, next) => {
    if (next?.zoomStep) {
      primarySurface.wheelZoom(next.zoomStep, next.zoomMember);
      for (const surface of splitSurfaces) surface.wheelZoom(next.zoomStep, next.zoomMember);
      return;
    }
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
