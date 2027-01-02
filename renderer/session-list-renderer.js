// 纯函数：按最新 AI 回答时间年龄分桶。pinned 永远进 recent（置顶不折叠）。
//   recent: <24h（保持现状 UI 置顶）· mid: 24-72h · old: ≥72h
const { isGroupChatMemberRunning } = require('../core/groupchat-running-state.js');
const { footerSessionCounts, sessionCapsuleHtml } = require('./footer-session-counts.js');
// 负责人组队的侧栏标签与批准弹窗（renderer/team-ui.js）随侧栏一起加载：只在真实界面里加载，单测的无 DOM 环境跳过。
if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.__teamUi) {
  try { require('./team-ui.js'); } catch (error) { console.warn('[team-ui] 未加载：', error && error.message); }
  // 多级负责人树的多选与右键三项（2026-12-10）。
  try { require('./sidebar-tree-ops.js'); } catch (error) { console.warn('[sidebar-tree] 未加载：', error && error.message); }
}
// 「问一下」抽屉（renderer/ask-aside-ui.js）：CodeAgent 会话顶栏一个按钮，发行版开了 btwAsk 才挂。
if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.__askAsideUi) {
  const mountAskAside = () => { try { require('./ask-aside-ui.js').mountAskAsideUi(window); } catch (error) { console.warn('[ask-aside-ui] 未加载：', error && error.message); } };
  if (document.readyState === 'loading' && typeof document.addEventListener === 'function') document.addEventListener('DOMContentLoaded', mountAskAside, { once: true });
  else mountAskAside();
}
// 2026-12-06 标题栏改版：「简洁」开关（renderer/concise-view.js）与工具栏「续跑 N ‹」概览条（renderer/overview-strip.js）不再挂载；
// 概览改由侧栏顶部「在跑 / 等你 / 待读 / 出错」计数胶囊承担（renderer/sidebar-radar-bar.js，见下方 paintRadarBar）。
// 交卷 / 请拍板简述条（renderer/brief-bar.js）：和「问一下」一样随侧栏挂载。
if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.__briefBar) {
  const mountBrief = () => { try { require('./brief-bar.js').mountBriefBar(window); } catch (error) { console.warn('[brief-bar] 未加载：', error && error.message); } };
  if (document.readyState === 'loading' && typeof document.addEventListener === 'function') document.addEventListener('DOMContentLoaded', mountBrief, { once: true });
  else mountBrief();
}
const { getMeetingUnreadMemberIds } = require('./meeting-unread');
const groupLostMembers = require('./group-lost-members');
const { compareLatestActivityDesc, latestActivityTime } = require('../core/session-recency.js');
const {
  sessionHasCompletedUnread,
} = require('../core/session-attention-state.js');
const { sessionRuntimeIssue, sessionRuntimeNotice, UNFINISHED_LABEL } = require('../core/session-runtime-issue.js');
const { KIND_LABELS, ALL_AI_KINDS } = require('../core/ai-kinds.js');
// 底栏「问问 Hub」答疑入口（2026-11-19，两版都有）：在「用户群」左边
const helpAskUi = require('./help-ask-ui.js');
// 底栏「用户群」入口（r46）：2026-11-28 起统一包（内源只在公司内网分发）也带上，宣传片片尾的一键进群靠它
const welinkUserGroups = require('./welink-user-groups.js');
// 底栏「新手指引」（2026-12-10）：在「问问 Hub」左边，弹窗列出稼先上的上手攻略（renderer/guide-blogs-ui.js）。
const guideBlogsUi = require('./guide-blogs-ui.js');
// 底栏「分享」（2026-12-09）：在「用户群」右边，一键复制下载链接和用户群二维码（renderer/hub-share.js）
const hubShareUi = require('./hub-share.js');
const { sessionDisplayTitle } = require('../core/session-title-guards.js');
const {createSessionProjectionCache,createSidebarClassifier,compareSidebarPlacement,sortBySidebarPlacement,sidebarItemClassification,isPinnedToBottom,sidebarItemHasUnread,isSidebarMemberWorking,partitionSidebarSessions,_meetingRuntimeAggregate,buildSidebarView}=require('../core/session-sidebar-state');
const {sidebarRelativeTime}=require('./sidebar-relative-time');
const sidebarRadar=require('./sidebar-radar-bar');
// 多级负责人树的五态（与组队后端同一份 core/team-tree-state.js）：侧栏只做映射与汇总，结构与卡住/决策判据来自主进程 team:tree。
const { rollup: rollupStates, LABELS: STATE5_LABELS } = require('../core/team-tree-state');
const sidebarTimeSlot=require('./sidebar-time-slot');
const { meetingMemberTag } = require('../core/meeting-member-titles');
const {createSessionViewPublisher}=require('../core/hub-assistant/session-state');
const {reconcileSidebarDom}=require('./sidebar-dom-reconciler');
const {
  RUNTIME_STARTING,
  RUNTIME_RUNNING,
  RUNTIME_WAITING,
  RUNTIME_DORMANT,
  RUNTIME_UNKNOWN,
  getSessionRuntimeTruth,
  runtimeTruthSummary,
  sessionRuntimeIsActive,
} = require('../core/session-runtime-truth.js');

function partitionSessionsByAge(items, now) {
  const DAY = 86400000;
  const recent = [], mid = [], old = [];
  for (const s of items || []) {
    const t = latestActivityTime(s, now);
    const age = now - t;
    if (s.pinned || age < DAY) recent.push(s);
    else if (age < 3 * DAY) mid.push(s);
    else old.push(s);
  }
  return { recent, mid, old };
}

// --- 侧栏 AI 家族筛选 ---
// 家族由 kind（哪个 CLI）决定，模型只是家族内部的选择：Opus / Fable / Sonnet 都是
// Claude CLI 起的会话，GPT 各版本都是 Codex CLI 起的。所以按 kind 分族，与用户
// 心里的「这是 Claude 还是 Codex」完全对得上，不需要再解析 currentModel。
// 各家模型独立筛选；同品牌的不同后端合并，选项随支持的 AI 注册表扩展。
const SESSION_FAMILY_TABS = [
  { key: 'all', label: '模型' },
  ...[...new Set(['claude','codex',...ALL_AI_KINDS].map(familyOfKind))]
    .filter(key=>ALL_AI_KINDS.some(kind=>familyOfKind(kind)===key && require('../core/distribution').kindAllowed(kind)))
    .map(key=>({key,label:KIND_LABELS[key] || key})),
  { key: 'other', label: '其他' },
];
const SESSION_FAMILY_KEYS = SESSION_FAMILY_TABS.map(tab => tab.key);

// --- Agent 自建会话的分组收纳 ---------------------------------------------
// 学习教练、投研联赛选手这类会话是**机器创建**的：数量随功能增加而膨胀，而且
// 用户平时不需要在列表里逐个看到它们（要用时点开一个就够）。混在人工会话里
// 会把「最近」那一段挤没，侧栏就失去了可读性。
//
// 按 purpose 分组，加新的 Agent 系统时只在这张表里加一行，不改渲染逻辑。
// 注意 xresearch-research 不在这里：它在下面的基础过滤里本来就被完全排除，
// 属于「永远不进侧栏」，而不是「可收可展」。
const AGENT_SESSION_GROUPS = [
  { key: 'study', label: '学习', purposes: ['study-companion'] },
  { key: 'league', label: '投研', purposes: ['agent-league', 'agent-league-virtual'] },
];
const AGENT_GROUP_KEYS = AGENT_SESSION_GROUPS.map(g => g.key);
const AGENT_PURPOSE_TO_GROUP = new Map();
for (const g of AGENT_SESSION_GROUPS) {
  for (const p of g.purposes) AGENT_PURPOSE_TO_GROUP.set(p, g.key);
}
function agentGroupOf(session) {
  return AGENT_PURPOSE_TO_GROUP.get(String(session && session.purpose || '')) || '';
}

function familyOfKind(kind) {
  const base = String(kind || '').replace(/-resume$/, '');
  if (/^deepseek(?:-(?:acp|claude|legacy))?$/.test(base)) return 'deepseek';
  return ALL_AI_KINDS.includes(base) ? base : 'other';
}

// 返回条目所属的家族集合。群聊按成员归属，可以同时属于多个家族——混合群聊只算
// 一个家族的话，切到另一个页签时它会凭空消失，而它确实有那边的成员在跑。
function sessionFamilies(item, sessionMap) {
  if (!item) return new Set();
  if (!item._isMeeting) {
    const families = new Set([familyOfKind(item.kind)]);
    const teamUi = typeof window !== 'undefined' ? window.__teamUi : null;
    // 多级树：中层负责人的成员也算进顶层负责人的家族，按模型筛选时整组不丢。
    const ids = teamUi ? (teamUi.descendantsOf ? teamUi.descendantsOf(item.id, sessionMap) : teamUi.membersOf(item.id, sessionMap) || []) : [];
    for (const id of ids) {
      const member = sessionMap?.get(id);
      if (member) families.add(familyOfKind(member.kind));
    }
    return families;
  }
  const ids = (item._meeting && item._meeting.subSessions) || [];
  const families = new Set();
  for (const id of ids) {
    const sub = sessionMap && typeof sessionMap.get === 'function' ? sessionMap.get(id) : null;
    if (sub) families.add(familyOfKind(sub.kind));
  }
  // 成员还没同步进 map 的新群聊不能凭空消失，落到「其他」保底可见。
  if (families.size === 0) families.add('other');
  return families;
}

// Search reads the sidebar's live catalogue, scoped to its document.
const sidebarSources = new WeakMap();
function getSidebarSearchEntries(doc) {
  return sidebarSources.get(doc)?.() || [];
}

function isWirelessSession(item) {
  // Stable purpose survives renaming. The title prefix also covers older
  // workbench records without purpose; unrelated wireless discussions stay.
  return item?.purpose === 'wireless-proposal' || /^无线\s*[·・]/.test(String(item?.title || '').trim());
}

// 「今天 / 3 天」旁边的「无线」在公司版换成「专项」：平时隐藏这些会话，点亮后只看它们。
function isSideSession(item) {
  return false;
}
// 公司版助理会话常驻侧栏顶部（2026-10-18 用户：「希望助理是以一个常驻会话形式出现在左侧栏」）。
// 公司侧栏有「专项」「置顶」「今天 / 3 天」「项目」「模型」五个筛选，任何一个都可能把助理会话筛掉（他在公司就看不到它）：
// 助理不进普通分组，单独放在最上面的「助理」一栏，不受筛选影响；有多个（换代留下的旧助理）时只放最新的。
const backgroundTasks = require('./session-background-tasks.js');
function companyAssistantOn() {
  try { return require('../core/company-assistant/gate').companyAssistantEnabled(); } catch { return false; }
}

function isCompanyEdition() {
  try { return require('../core/distribution').target === 'company'; } catch { return false; }
}

// 侧栏显示用的群聊名（2026-12-10 极简）：自动起名会写成「群聊 · xxx」，侧栏里叠放的成员 logo 已说明是群聊，
// 前缀只占宽度、不带信息，显示时去掉（存档标题不动，悬停仍给全名）。去掉后为空就照原样。
// 只认「群聊 + 分隔符」这种自动起名格式：「AI 群聊 #1」（新建默认名）、「群聊记录整理」（用户自起）不动；用户改过名的一律不动。
function sidebarGroupTitle(title, userRenamed = false) {
  const raw = String(title == null ? '' : title);
  if (userRenamed) return raw;
  const bare = raw.replace(/^\s*(?:AI\s*)?群聊\s*[·•:：\-—]\s*/, '');
  return bare.trim() ? bare : raw;
}

function createSessionListRenderer(options = {}) {
  const { detailsHtml } = require('./session-details.js');
  const doc = options.document || document;
  // 侧栏目录标题行「＋」的悬停说明（#1824）。
  const FOLDER_NEW_TIP = '在这个目录新建会话';
  const softNotice = message => {
    if (options.notify) return options.notify(message);
    const win = doc.defaultView || globalThis.window;
    const toast = win?.__hubErrorToast || win?.__hubToast;
    if (typeof toast === 'function') toast(message); else require('./ui-feedback').showHubAlert(message, { document: doc });
  };
  const storage = options.localStorage || localStorage;
  const sidebarFolders = options.sidebarFolders || null;
  // 手动归档（2026-11-28）：给了它就不再按 24 小时 / 3 天自动归档；没给（旧调用方、单测）沿用旧规则。
  const sidebarArchive = options.sidebarArchive || null;
  const bridgeBadge = typeof options.bridgeBadge === 'function' ? options.bridgeBadge
    : id => { try { return (typeof window !== 'undefined' && window._bridgeThreads?.badge(id)) || null; } catch { return null; } };
  doc.addEventListener?.('bridge-threads-updated', () => { try { renderSessionList(); } catch (error) { console.warn('[session-list] bridge refresh failed:', error && error.message); } });
  // CodeAgent 会话的账号字母（renderer/session-account-badge.js）：账号表取到或登录变化后重画会话栏。
  const subscriptionAccount = typeof options.subscriptionAccount === 'function' ? options.subscriptionAccount : () => null;
  // 低开销模式（2026-11-23 P1）：开着时内存数字旁显示浅蓝「省」徽章；没给或关闭时不出任何新元素。
  const getLowOverhead = typeof options.getLowOverhead === 'function' ? options.getLowOverhead : () => null;
  const accountBadge = typeof options.accountBadge === 'function' ? options.accountBadge : (() => {
    const ipc = options.ipcRenderer || (typeof process !== 'undefined' && process.type === 'renderer' ? require('electron').ipcRenderer : null);
    if (!ipc || typeof ipc.invoke !== 'function') return () => null;
    const badges = require('./session-account-badge').createAccountBadges({
      invoke: (channel, payload) => ipc.invoke(channel, payload),
      subscribe: typeof ipc.on === 'function' ? fn => ipc.on('codeagent-pool:changed', (_event, change) => fn(change)) : null,
      onChange: () => { try { renderSessionList(); } catch (error) { console.warn('[session-list] account refresh failed:', error && error.message); } },
    });
    return s => { try { return badges.badge(s); } catch { return null; } };
  })();
  const publishSessionViews=createSessionViewPublisher(packet=>{
    const ipc=options.ipcRenderer || (typeof process!=='undefined'&&process.type==='renderer'?require('electron').ipcRenderer:null);
    ipc?.send?.('assistant:session-view',packet);
  });
  const classifySession = createSidebarClassifier();
  const cacheMeetingItem = createSessionProjectionCache();
  const cachePresentation = createSessionProjectionCache();
  let previousSidebarView = null;
  let previousPresentation = null;
  const sectionKeys = ['sec-failed', 'sec-active', 'sec-today'];
  let backgroundOverride = null;
  const expandedFolders = new Set(); // 点过「展开更多」的目录（只记在本次运行里）
  let backgroundState = { anyRunning: false, open: false };
  let collapsedSections = new Set();
  let recentDays = 1;
  let pinnedOnly = false;
  // 「网页」分组（2026-10-25）：点亮后侧栏换成 AI 网页会话列表（renderer/web-sessions-ui.js），普通会话列表收起。
  let webOnly = false;
  let modelFilter = 'all';
  let showWireless = false;
  const sideMode = false;
  let sideOnly = false;
  try {
    const saved = JSON.parse(storage.getItem('hubSidebarCollapsedSections') || '[]');
    if (Array.isArray(saved)) collapsedSections = new Set(saved.filter(key => sectionKeys.includes(key)));
    const days = Number(storage.getItem('hubSidebarRecentDays'));
    if ([1, 3].includes(days)) recentDays = days;
    pinnedOnly = storage.getItem('hubSidebarRange') === 'pinned';
    webOnly = storage.getItem('hubSidebarRange') === 'web';
    const model = storage.getItem('hubSidebarModelFilter');
    if (SESSION_FAMILY_KEYS.includes(model)) modelFilter = model;
    showWireless = storage.getItem('hubSidebarShowWireless') === 'true';
  } catch (error) { console.warn('[sidebar] preferences could not be read:', error.message); }
  // 会话侧栏 A 版（2026-11-28，renderer/sidebar-v3.js）：去掉「置顶 / 今天 / 3 天 / 网页」页签，固定按原「3 天」窗口显示，
  // 置顶排最上、网页会话在列表下方单独分组；更早的照旧进「全部目录归档」。旧偏好不读也不改。
  const layoutV3 = options.layoutV3 === true;
  if (layoutV3) { recentDays = 3; pinnedOnly = false; webOnly = false; }
  // 会话栏 S2「单行极简 + 悬停展开」（2026-12-09 用户选定，renderer/sidebar-s2.js）：renderer.js 按本机偏好传入；
  // 没传（旧调用方、单测）就是原来的样子。s2Info 记每行的进展一句话，悬停浮层和选中行展开用。
  const s2 = options.sidebarS2 === true ? require('./sidebar-s2') : null;
  const s2Info = new Map();
  let s2Multi = [];
  let s2Ui = null;
  // 多选与当前视图对齐（审查 P0-1）：换排列（目录 / 时间）、换筛选（计数条、模型、范围）就清空；其余重画后只留看得见的行
  //（折叠目录、归档、删掉的自动拿走），再把结果告诉底部操作条（审查 P1-4：用「⋯」切排列后操作条也跟着刷新）。
  let multiViewKey = null;
  // 项目筛选也算换筛选（复核 r2 P2-1）。首次渲染时项目筛选可能还没建好，读不到按空算。
  function projectKey() { try { return projectFilter.value?.() ?? ''; } catch { return ''; } }
  function dropAllMulti() {
    if (!s2Ui || (!s2Multi.length && !s2Ui.isSelectMode?.())) return;
    if (s2Ui.isSelectMode?.()) {
      s2Multi = [];
      s2Ui.exitSelectMode?.();
      return;
    }
    s2Ui.dropMulti(s2Multi); s2Multi = [];
    s2Ui.paintMulti();
    options.onMultiSync?.(s2Multi);
  }
  function syncMultiAfterRender() {
    if (!s2Ui) return;
    const viewKey = JSON.stringify([groupMode, radarFilter, modelFilter, projectKey(), recentDays, pinnedOnly, webOnly, showWireless, sideOnly]);
    if (multiViewKey !== null && viewKey !== multiViewKey && s2Multi.length) { s2Ui.dropMulti(s2Multi); s2Multi = []; }
    multiViewKey = viewKey;
    if (s2Multi.length) {
      const shown = new Set(s2Ui.visibleIds());
      const gone = s2Multi.filter(id => !shown.has(id));
      if (gone.length) { s2Ui.dropMulti(gone); s2Multi = s2Multi.filter(id => shown.has(id)); }
    }
    s2Ui.paintMulti();
    options.onMultiSync?.(s2Multi);
  }
  // 负责人名下的全部成员 id（S2 起成员本身也可以是负责人，最多 3 级；原版只有 1 级）。
  // 渲染缓存、搜索目录、目录「展开更多」保活、时间排序都用它，免得第三级成员改了状态界面不刷新（S2 审查 P1-4）。
  const TEAM_DEPTH = 3; // 多级负责人树最多 3 级（原版与 S2 相同）
  function teamTreeIds(id, sessionMap, depth = 0, seen = new Set([id])) {
    const teamUi = typeof window !== 'undefined' ? window.__teamUi : null;
    if (!teamUi || depth >= TEAM_DEPTH) return [];
    const out = [];
    for (const mid of teamUi.membersOf(id, sessionMap, getMeetings()) || []) {
      if (seen.has(mid)) continue;
      seen.add(mid); out.push(mid);
      out.push(...teamTreeIds(mid, sessionMap, depth + 1, seen));
    }
    return out;
  }
  // 「专用」分组展开状态（默认折叠）：放在渲染签名里，点开 / 收起才会重画。
  const GROUPED_KEY = 'hubSidebarGroupedOpen';
  let groupedOpen = false;
  let featurePageIndex = 0; // 会话栏「助理」页签功能会话的当前页（只在本次运行里记）
  try { groupedOpen = storage.getItem(GROUPED_KEY) === 'true'; } catch {}
  const setGroupedOpen = value => { groupedOpen = !!value; savePreference(GROUPED_KEY, String(groupedOpen)); };
  // 会话按「目录」还是按「时间」排（2026-12-08）：二选一，记在本机；时间模式按「1 小时内 / 今天 / 3 天内 / 更早」分段。
  const GROUP_MODE_KEY = 'hubSidebarGroupMode';
  // 会话栏图标显示方式（12-21）：按模型（默认，原样）/ 按 Agent（每个会话显示它用的 CLI 本身的图标）。记在本机，即时生效。
  const ICON_MODE_KEY = 'hubSidebarIconMode';
  // 聊天区头像跟着换（CodeAgent 会话按 Agent 时用新图标）；聊天区不在时什么也不做。
  const refreshChatAvatars = () => { try { require('./chat-avatar').refreshChatAvatars(doc); } catch { /* 侧栏照常 */ } };
  let _iconByAgent = false;
  try { _iconByAgent = storage.getItem(ICON_MODE_KEY) === 'agent'; } catch {}
  let groupMode = 'folder';
  // 「目录」视图按工作目录自动归组（2026-12-18，12-17 定方案 A）：手建目录照旧在前，未分类的会话按工作目录自动成组；
  // 休眠的会话每组收成一行「休眠 N」，整组都休眠的合并到底部一行。两项都在「⋯」菜单里改，记在本机。
  const AUTO_GROUP_KEY = 'hubSidebarAutoGroup', DORMANT_MODE_KEY = 'hubSidebarDormantMode';
  const AUTO_COLLAPSED_KEY = 'hubSidebarCollapsedAutoGroups', AUTO_FOCUS_KEY = 'hubSidebarAutoGroupFocus';
  let autoGroupOn = true, dormantMode = 'collapse', autoFocus = '', dormantGroupsOpen = false;
  let collapsedAuto = new Set();
  const expandedDormant = new Set(); // 点开过「休眠 N」的组（只记在本次运行里）
  try {
    autoGroupOn = storage.getItem(AUTO_GROUP_KEY) !== 'off';
    const mode = storage.getItem(DORMANT_MODE_KEY); if (['collapse', 'show', 'hide'].includes(mode)) dormantMode = mode;
    autoFocus = storage.getItem(AUTO_FOCUS_KEY) || '';
    const saved = JSON.parse(storage.getItem(AUTO_COLLAPSED_KEY) || '[]');
    if (Array.isArray(saved)) collapsedAuto = new Set(saved.filter(key => typeof key === 'string'));
  } catch { /* 偏好读不出来按默认 */ }
  const AUTO_GROUP_SNAP_KEY = 'hubSidebarAutoGroupSnap.v1';
  const autoGrouper = require('./sidebar-auto-groups').createAutoGrouper();
  let autoSourcesLoaded = false, autoSourcesSettled = false, autoProjectsAt = 0, autoSourcesPromise = null;
  let hasRenderedOnce = false;
  // 工作根：本进程环境变量（与主进程同源）+ 设置里生效的目录；项目库：与「项目」筛选同一个接口。
  // 首帧先用上次落盘的轻量快照同步注水，消除异步 IPC 返回后插入分组头造成的 +28px 二次下跳（CLS）。
  function loadAutoGroupSources() {
    if (autoSourcesLoaded) return autoSourcesPromise || Promise.resolve();
    autoSourcesLoaded = true;
    const envRoots = () => {
      try { const roots = require('../core/storage-roots'); const current = roots.workspaceRoot(); return [current, ...roots.legacyWorkspaceRoots({ current })].filter(Boolean); }
      catch { return []; }
    };
    let configured = '', cachedProjects = [], configSeq = 0;
    try {
      const snap = JSON.parse(storage?.getItem?.(AUTO_GROUP_SNAP_KEY) || 'null');
      if (snap && typeof snap === 'object') {
        if (typeof snap.configured === 'string') configured = snap.configured;
        if (Array.isArray(snap.projects)) cachedProjects = snap.projects;
      }
    } catch { /* 快照损坏忽略，由异步真值覆盖 */ }
    const writeSnap = () => {
      try {
        storage?.setItem?.(AUTO_GROUP_SNAP_KEY, JSON.stringify({
          configured,
          projects: cachedProjects.slice(0, 120).map(p => ({
            name: p.name, path: p.path, ...(Array.isArray(p.searchRoots) ? { searchRoots: p.searchRoots } : {}),
          })),
        }));
      } catch { /* 存储配额满不挡主流程 */ }
    };
    const apply = () => { if (autoGrouper.setRoots([...envRoots(), configured].filter(Boolean)) && hasRenderedOnce) renderSessionList(); };
    autoGrouper.setRoots([...envRoots(), configured].filter(Boolean));
    if (cachedProjects.length) autoGrouper.setProjects(cachedProjects);
    let ipc = options.ipcRenderer || null;
    if (!ipc) { try { ipc = require('electron').ipcRenderer; } catch { ipc = null; } }
    if (!ipc?.invoke) { autoSourcesSettled = true; autoSourcesPromise = Promise.resolve(); return autoSourcesPromise; }
    const firstSeq = ++configSeq;
    const config = Promise.resolve(ipc.invoke('get-hub-config-raw')).then(value => {
      if (firstSeq !== configSeq) return; // 启动时的读取比用户改设置晚回来：不覆盖新的
      configured = String(value?.workspaceRootEffective || '');
      writeSnap();
      apply();
    }).catch(() => {});
    ipc.on?.('workspace-root-changed', (_event, form) => { configSeq++; configured = String(form?.workspaceRootEffective || ''); writeSnap(); apply(); });
    const loadProjects = () => {
      autoProjectsAt = Date.now();
      return Promise.resolve(ipc.invoke('workspace:prepared-projects', { searchRoots: true })).then(response => {
        if (Array.isArray(response?.items)) {
          cachedProjects = response.items;
          writeSnap();
          if (autoGrouper.setProjects(response.items) && hasRenderedOnce) renderSessionList();
        }
      }).catch(() => {});
    };
    autoSourcesPromise = Promise.all([config, loadProjects()]).finally(() => { autoSourcesSettled = true; if (autoFocus && hasRenderedOnce) renderSessionList(); });
    try {
      const win = typeof window !== 'undefined' ? window : null;
      win?.addEventListener?.('focus', () => { if (Date.now() - autoProjectsAt > 5 * 60000) void loadProjects(); });
    } catch { /* 没有窗口（单测）就不刷新 */ }
    return autoSourcesPromise;
  }
  const saveCollapsedAuto = () => savePreference(AUTO_COLLAPSED_KEY, JSON.stringify([...collapsedAuto]));
  // 设置入口只在 S2 的「⋯」菜单里：没开 S2 的用户照旧（不归组、休眠照常显示），免得改了默认却没处改回（审查 P1-5）。
  const autoGroupActive = () => !!s2 && autoGroupOn;
  const effectiveDormantMode = () => (s2 ? dormantMode : 'show');
  // 选「只看这组」时打开的是哪个会话：之后换到别组的会话才退回全部；看着 A 组会话主动选 B 组照样只看 B（第 2 轮核对 P1）。
  const activeRowKey = () => (getActiveMeetingId() || '') + '|' + (getActiveSessionId() || '');
  let autoFocusActive = null;
  function setAutoFocus(key) { autoFocus = key || ''; autoFocusActive = activeRowKey(); savePreference(AUTO_FOCUS_KEY, autoFocus); renderSessionList(); }
  // 搜索 / 跳转定位到一行（审查 P0-1）：它所在的自动组收起了就展开，「只看这组」看的不是它就回到全部，休眠收起的一并展开。
  function revealInAutoGroup(item) {
    expandedDormant.add(sidebarFolders?.folderOf?.(item) || 'unclassified');
    const groupKey = latestAuto?.groupKeyOf(item) || '';
    if (autoFocus && autoFocus !== groupKey) { autoFocus = ''; savePreference(AUTO_FOCUS_KEY, ''); }
    if (!groupKey) return;
    if (collapsedAuto.delete(groupKey)) saveCollapsedAuto();
    expandedDormant.add('auto:' + groupKey);
    dormantGroupsOpen = true;
  }
  // 最近一轮渲染的自动组与判断（组头等节点会被原地复用，监听里只记组键，动作时从这里取最新的）
  let latestAuto = null, convertingAutoGroup = false;
  // 「⋯」菜单点开时要看的是最新一次渲染的「有没有未读」：工具行节点会被侧栏对账原地复用，监听里的闭包可能是旧一轮的。
  let s2HasUnread = false;
  // Opus B（2026-12-10）：「目录｜时间」与「⋯」放在页签行（.sidebar-seg）右侧常驻。页签行节点不归列表管，
  // 点击只装一次，动作取最新一轮渲染登记的闭包。
  let s2ToolAction = null;
  const SEG_TIME_TIP = '按最近活动时间排列：今天 / 昨天 / 本周 / 更早';
  function paintS2SegTools(currentMode) {
    if (!s2) return null;
    const host = s2SegHost();
    if (!host) return null;
    const mb = (mode, label, tip) => '<button type="button" data-sidebar-group-mode="' + mode + '" data-sidebar-control="group-mode:' + mode + '" aria-pressed="' + (currentMode === mode) + '" title="' + tip + '">' + label + '</button>';
    const html = '<span class="s2-segctl" role="group" aria-label="会话排列方式">' + mb('folder', '目录', '按目录分组排列会话') + mb('time', '时间', SEG_TIME_TIP) + '</span>'
      + '<button type="button" class="sidebar-icon-btn s2-more" data-s2-tool="more" data-sidebar-control="s2-more" aria-haspopup="menu" aria-label="更多" title="新建目录、图标显示、详细信息、在跑一览、全部已读、置顶管理、一键归档、图例"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.5" cy="8" r="1.2"/></svg></button>';
    // 模式不变就不碰 DOM（innerHTML 序列化后与源串永不相等，每次渲染重建会吞点击、丢焦点）。
    if (host.dataset.s2Mode === currentMode && host.firstChild) return host;
    host.innerHTML = html;
    host.dataset.s2Mode = currentMode;
    return host;
  }
  // Opus B 页脚（2026-12-10）：一行「网页与圆桌 · N」｜「归档 · 最近删除」。把网页分组的标题按钮挪进页脚左侧，
  // 点它照旧展开 / 收起网页会话列表；网页分组没有会话时标题一起藏。只在 S2 下做一次，之后只靠一次性的属性监听同步显隐。
  let s2FootDone = false;
  function s2ArrangeFooter() {
    if (s2FootDone) return;
    const foot = doc.getElementById?.('sidebar-v3-foot');
    if (!foot) return;
    s2FootDone = true;
    foot.classList.add('s2-foot');
    const web = doc.getElementById?.('sidebar-web-group');
    const head = web?.querySelector?.('.sidebar-web-head');
    if (!head) return;
    const label = head.querySelector?.('span');
    if (label) label.textContent = '网页与圆桌';
    foot.prepend(head);
    const sync = () => { head.hidden = !!web.hidden; };
    sync();
    const MO = (doc.defaultView || globalThis).MutationObserver;
    if (typeof MO === 'function') new MO(sync).observe(web, { attributes: true, attributeFilter: ['hidden'] });
  }
  function s2SegHost() {
    const seg = doc.querySelector?.('#session-sidebar .sidebar-seg');
    if (!seg || seg.hidden) return null;
    let host = seg.querySelector?.('.s2-segtools');
    if (!host) {
      host = doc.createElement('span'); host.className = 's2-segtools';
      seg.appendChild(host);
      seg.addEventListener('click', event => {
        if (!radarFilter || event.target?.closest?.('[data-side-tab]')?.dataset.sideTab !== 'assistant') return;
        radarFilter = null;
        renderSessionList();
      });
      host.addEventListener('click', event => {
        const el = event.target?.closest?.('[data-sidebar-group-mode], [data-s2-tool]');
        if (!el) return;
        event.preventDefault(); event.stopPropagation();
        s2ToolAction?.(el.dataset.sidebarGroupMode ? 'mode:' + el.dataset.sidebarGroupMode : el.dataset.s2Tool, el.getBoundingClientRect?.() || { left: 0, right: 0, bottom: 0 });
      });
    }
    return host;
  }
  try { if (storage.getItem(GROUP_MODE_KEY) === 'time') groupMode = 'time'; } catch {}
  function savePreference(key, value) {
    try { storage.setItem(key, value); }
    catch (error) { console.warn('[sidebar] preference could not be saved:', error.message); }
  }
  const rangeControls = [...(doc.querySelectorAll?.('[data-session-days]') || [])];
  function syncRangeControls() {
    for (const button of rangeControls) button.setAttribute('aria-pressed', String(webOnly ? button.dataset.sessionDays === 'web' : pinnedOnly ? button.dataset.sessionDays === 'pinned'
      : button.dataset.sessionDays === 'all' || Number(button.dataset.sessionDays) === recentDays));
    doc.body?.classList?.toggle('sidebar-web-mode', webOnly);
  }
  syncRangeControls();
  const wirelessControl = doc.getElementById?.('btn-sidebar-wireless');
  let sideUnlocked = false;
  function syncSideVisibility() { if (isCompanyEdition() && wirelessControl) { wirelessControl.hidden = true; wirelessControl.style && (wirelessControl.style.display = 'none'); } }
  function syncWirelessControl() {
    if (sideMode) {
      wirelessControl?.setAttribute('aria-pressed', String(sideOnly));
      return;
    }
    wirelessControl?.setAttribute('aria-pressed', String(showWireless));
    wirelessControl?.setAttribute('title', showWireless ? '隐藏无线协作会话' : '显示无线协作会话');
  }
  syncSideVisibility();
  syncWirelessControl();
  wirelessControl?.addEventListener('click', () => {
    if (sideMode) {
      sideOnly = !sideOnly;
    } else {
      showWireless = !showWireless;
      savePreference('hubSidebarShowWireless', String(showWireless));
    }
    syncWirelessControl(); renderSessionList();
  });
  // 侧栏 A 版收起了页签行，「专项」开关跟着看不见：再按「只看普通 / 只看专项」二选一，专项会话就永远不在列表里
  // （2026-11-30 同事反馈「专项会话找不到了」，v5.6.155 起）。A 版不分开，专项会话和普通会话列在一起（名字带「专项 · / Q21 · 家「…」」）。
  const sideFilterPasses = item => sideMode ? (layoutV3 || isSideSession(item) === sideOnly) : (showWireless || !isWirelessSession(item));
  for (const button of rangeControls) button.addEventListener('click', () => {
    if (layoutV3) return;
    webOnly = button.dataset.sessionDays === 'web';
    pinnedOnly = button.dataset.sessionDays === 'pinned';
    if (!pinnedOnly && !webOnly) recentDays = Number(button.dataset.sessionDays) === 3 ? 3 : 1;
    savePreference('hubSidebarRange',webOnly ? 'web' : pinnedOnly ? 'pinned' : String(recentDays));
    savePreference('hubSidebarRecentDays', String(recentDays));
    syncRangeControls(); renderSessionList();
  });
  const archiveRevision = () => sidebarArchive ? sidebarArchive.signature() + ':' + (sidebarFolders?.signature?.() ?? '') : '';
  // 归档判断要的上下文：团队负责人把成员的运行/等待/出错/未读和最近活动并进来（成员不在顶层列表里，单看负责人会把在跑的成员一起藏掉）。
  function archiveContext(item, classification, now = Date.now()) {
    let state = classification?.state, unread = !!classification?.unread, activity = latestActivityTime(item), group = !!item._isMeeting;
    const teamUi = !item._isMeeting && typeof window !== 'undefined' ? window.__teamUi : null;
    if (teamUi?.isLead?.(item.id)) {
      group = true;
      const sessionMap = getSessions();
      for (const id of (teamUi.descendantsOf ? teamUi.descendantsOf(item.id, sessionMap, getMeetings()) : teamUi.membersOf(item.id, sessionMap, getMeetings())) || []) {
        const member = id !== item.id && sessionMap.get(id);
        if (!member) continue;
        const c = classifySession(member, { now, sessionMap });
        if (['run', 'bg', 'wait', 'error'].includes(c.state)) state = c.state;
        if (c.unread) unread = true;
        activity = Math.max(activity, latestActivityTime(member));
      }
    }
    return { state, unread, now, activity, group, folder: sidebarFolders?.folderOf ? sidebarFolders.folderOf(item) : null };
  }
  function archivedNow(item, classification, now = Date.now()) {
    return !!sidebarArchive && sidebarArchive.isArchived(item, archiveContext(item, classification, now));
  }
  function sidebarView(items, sessionMap = getSessions(), days = recentDays, { now = Date.now(), classify = null } = {}) {
    // Membership/order still comes from the live filters. Reuse only the pure
    // partition/sort projection; rows, badges, details and DOM reconciliation
    // continue to read live data on every render. Time buckets are explicit so
    // a quiet session still crosses the 24/72-hour boundary without an event.
    let inputs = null;
    if (classify) {
      inputs = items.map(item => {
        const at = latestActivityTime(item), age = at ? now - at : 0;
        return { item, id: item.id, pinned: item.pinned, bottomed: item.bottomed,
          at, createdAt: item.createdAt, classification: classify(item),
          fresh: age < 86400000, inRange: sidebarArchive ? archivedNow(item, classify(item), now) : age < (days === 3 ? 3 : 1) * 86400000 };
      });
      const previous = previousSidebarView;
      if (previous && previous.days === days && previous.pinnedOnly === pinnedOnly && previous.archiveRevision === archiveRevision() && inputs.length === previous.inputs.length
          && inputs.every((input, i) => {
            const old = previous.inputs[i], a = input.classification, b = old.classification;
            return input.item === old.item && input.id === old.id && input.pinned === old.pinned && input.bottomed === old.bottomed
              && input.at === old.at && input.createdAt === old.createdAt && input.fresh === old.fresh && input.inRange === old.inRange
              && (a === b || (a.state === b.state && a.dormant === b.dormant && a.waiting === b.waiting
                && a.error === b.error && a.working === b.working && a.unread === b.unread));
          })) return previous.result;
    }
    const parts = partitionSidebarSessions(items, { now, classify, sessionMap, activeSessionId: getActiveSessionId(), activeMeetingId: getActiveMeetingId() });
    const result = buildSidebarView(parts, { now, days, pinnedOnly, excludePinned: !pinnedOnly && !layoutV3, sessionMap,
      hasUnread: classify ? item => classify(item).unread : sidebarItemHasUnread,
      isArchived: sidebarArchive ? (item, state, unread) => archivedNow(item, { state, unread }, now) : null });
    if (inputs) previousSidebarView = { inputs, days, pinnedOnly, archiveRevision: archiveRevision(), result };
    return result;
  }
  const modelControl = doc.getElementById?.('session-model-filter');
  if (modelControl) {
    modelControl.innerHTML = SESSION_FAMILY_TABS.map(tab=>`<option value="${tab.key}">${tab.label}</option>`).join('');
    // 发行版裁掉了某个家族（公司版没有 Claude / Codex）而偏好里还存着它：退回「全部」，免得侧栏空着。
    const options = [...(modelControl.options || [])];
    if (options.length && !options.some(option => option.value === modelFilter && !option.hidden)) modelFilter = 'all';
    modelControl.value = modelFilter;
    modelControl.addEventListener('change', () => {
      modelFilter = SESSION_FAMILY_KEYS.includes(modelControl.value) ? modelControl.value : 'all';
      savePreference('hubSidebarModelFilter', modelFilter);
      renderSessionList();
    });
  }
  const { createSidebarProjectFilter } = require('./sidebar-project-filter');
  const projectFilter = createSidebarProjectFilter({
    document: doc, storage,
    ipcRenderer: options.ipcRenderer || (doc.getElementById?.('session-project-filter') ? require('electron').ipcRenderer : null),
    onChange: () => renderSessionList(),
  });
  let detailsEnabled = false;
  try { detailsEnabled = storage.getItem('hubSessionDetails') === 'true'; } catch {}
  // 「详细信息」里的 token 累计用量可单独关掉（Issue #51：目录太乱、想隐藏 token 统计）。默认照旧显示；
  // 开关在设置「外观与输入」，勾选即时生效，存本机（与「详细信息」开关同一处）。
  let detailsUsage = true;
  try { detailsUsage = storage.getItem('hubSessionDetailsUsage') !== 'false'; } catch {}
  const setDetailsUsage = visible => {
    if (detailsUsage === !!visible) return;
    detailsUsage = !!visible;
    try { storage.setItem('hubSessionDetailsUsage', String(detailsUsage)); }
    catch (error) { console.warn('[sidebar] usage preference could not be saved:', error.message); }
    renderSessionList();
  };
  const bindDetailsUsageBox = () => {
    const box = doc.getElementById?.('cfg-session-details-usage');
    if (!box || box.dataset.hubBound) return;
    box.dataset.hubBound = '1';
    box.checked = detailsUsage;
    box.addEventListener('change', () => setDetailsUsage(box.checked));
  };
  if (doc.readyState === 'loading' && typeof doc.addEventListener === 'function') doc.addEventListener('DOMContentLoaded', bindDetailsUsageBox, { once: true });
  else bindDetailsUsageBox();
  const collapsedDetailsMeetings = new Set();
  let hoveredMeetingId = null;
  let hoverPoint = null;
  const detailsButton = doc.getElementById?.('btn-session-details');
  const syncDetailsButton = () => detailsButton?.setAttribute?.('aria-pressed', String(detailsEnabled));
  syncDetailsButton();
  detailsButton?.addEventListener('click', () => {
    detailsEnabled = !detailsEnabled;
    try { storage.setItem('hubSessionDetails', String(detailsEnabled)); }
    catch (error) { console.warn('[sidebar] detail preference could not be saved:', error.message); }
    syncDetailsButton();
    renderSessionList();
  });
  const sessionListEl = options.sessionListEl;
  // Reading innerHTML serializes every visible row. Watch only the interval
  // between commits, not the renderer's own writes. On the first external edit
  // go back to the complete comparison (including the clock exception).
  const ListObserver = doc.defaultView?.MutationObserver;
  const listEdits = sessionListEl?.nodeType === 1 && typeof ListObserver === 'function'
    ? new ListObserver(stopWatchingList) : null;
  let watchingList = false;
  function stopWatchingList() {
    if (!watchingList) return;
    listEdits.disconnect();
    watchingList = false;
  }
  function watchList() {
    if (!listEdits?.takeRecords) return;
    listEdits.observe(sessionListEl, { childList: true, subtree: true, attributes: true, characterData: true });
    watchingList = true;
  }
  function matchesListHtml(html) {
    // A synchronous render can precede the observer callback in the same turn.
    if (watchingList && !listEdits.takeRecords().length) return true;
    stopWatchingList();
    if (html !== sidebarTimeSlot.stripSidebarClocks(sessionListEl.innerHTML)) return false;
    watchList();
    return true;
  }
  const getSessions = typeof options.getSessions === 'function' ? options.getSessions : () => new Map();
  const getMeetings = typeof options.getMeetings === 'function' ? options.getMeetings : () => ({});
  const getActiveSessionId = typeof options.getActiveSessionId === 'function' ? options.getActiveSessionId : () => null;
  const getActiveMeetingId = typeof options.getActiveMeetingId === 'function' ? options.getActiveMeetingId : () => null;
  const isAiKind = options.isAiKind;
  const modelShort = options.modelShort;
  const escapeHtml = options.escapeHtml;
  const formatTime = options.formatTime;
  // Opus B（2026-12-10）：行尾时间槽。kind 为空时写中文相对时间，未读蓝点、完结绿勾；支持等后台 / 定时 / 等额度 / 等你定。
  function slotBFor(session, { kind = '', since = 0, at = 0, resuming = false, tip = '', unread = false, done = false } = {}) {
    const ts = latestActivityTime(session);
    const full = [formatTime?.(ts), Number(ts) > 0 ? new Date(Number(ts)).toLocaleString('zh-CN') : ''].filter(Boolean).join(' · ');
    return s2.slotB({ kind, since, at, resuming, now: Date.now(), tip, timeTip: full, timeText: sidebarRelativeTime(ts), unread, done, escapeHtml });
  }
  function timeHtml(session, unreadCount = 0) {
    const ts = latestActivityTime(session);
    const full = [formatTime?.(ts), Number(ts) > 0 ? new Date(Number(ts)).toLocaleString('zh-CN') : '', unreadCount ? `${unreadCount} 条未读` : ''].filter(Boolean).join(' · ');
    return `<span class="sl-time${unreadCount ? ' has-unread' : ''}" title="${escapeHtml(full)}" aria-label="${escapeHtml(full)}">${sidebarRelativeTime(ts)}</span>`;
  }
  const pctClass = options.pctClass;
  const getResourceUsage = typeof options.getResourceUsage === 'function' ? options.getResourceUsage : () => null;
  const getProxyInfo = typeof options.getProxyInfo === 'function' ? options.getProxyInfo : () => null;
  const getNetPassView = typeof options.getNetPassView === 'function' ? options.getNetPassView : () => null;
  const selectSession = options.selectSession;
  const selectMeeting = options.selectMeeting;
  const openContextMenu = options.openContextMenu;
  function openRowMenu(id, x, y) {
    if (s2Ui) {
      s2Ui.hidePeek();
      const picked = s2Ui.multi();
      if (picked.length > 1 && picked.includes(id) && typeof options.openMultiMenu === 'function') return options.openMultiMenu(picked, x, y, () => s2Ui.clearMulti());
      if (picked.length && !picked.includes(id)) s2Ui.clearMulti();
    }
    return openContextMenu(id, x, y);
  }
  const markMeetingRead = options.markMeetingRead;
  // 「已完成未读」组头上的一键已读。渲染层只负责按钮，真正清状态由 renderer.js 注入。
  const markAllSessionsRead = typeof options.markAllSessionsRead === 'function'
    ? options.markAllSessionsRead
    : null;
  // 2026-07-19 方案C：列表渲染完成后的回调（renderer 用来刷新 ctx chip/中断钮/等你响应浮动条）
  const afterRender = typeof options.afterRender === 'function' ? options.afterRender : null;
  const renderStats = { renders: 0, slowRenders: 0, lastMs: 0, maxMs: 0 };
  let sidebarPhaseInitialized=false;
  // 侧栏顶部状态计数（renderer/sidebar-radar-bar.js）：每次重画都数一遍，点某一格时列表平铺只列这一类，再点回到全部。
  const radarBarEl = options.radarBarEl !== undefined ? options.radarBarEl : doc.getElementById?.('sidebar-radar') || null;
  let radarFilter = null;
  function radarPool(sessionMap) {
    const teamUi = typeof window !== 'undefined' ? window.__teamUi : null;
    return [...sessionMap.values()].filter(s => s && !s._isMeeting && !s.hiddenFromSidebar
      && !(s.title && String(s.title).startsWith('[Team] ')) && s.kind !== 'powershell' && s.kind !== 'shell'
      && (typeof isAiKind !== 'function' || isAiKind(String(s.kind || '').replace(/-resume$/, '')))
      && !backgroundTasks.isBackgroundPurpose(s.purpose)
      && (modelFilter === 'all' || familyOfKind(s.kind) === modelFilter))
      .map(s => ({ s, member: !!teamUi?.memberInfo?.(s.id) }));
  }
  const radarState = (entry, classify) => {
    const cls = classify(entry.s);
    const state = cls.state;
    // 回复三档里的「等你定」计入「等你 N」（即使同时带后台/等额度也优先等你定；组队成员不计个人未读）。
    if (state !== 'error' && state !== 'wait' && cls.unread && cls.replyLevel === 'decide' && !entry.member) return 'wait';
    // S2：行首 ◆ 也画进展卡「待拍板」、☒ 也画进展卡「卡住」（sidebar-s2.js stateOf），计数和筛选按同一口径数（S2 审查 P2-1）。
    //   优先级与 stateOf 相同：出错 > 等你 / 等你定 / 待拍板 > 唤醒 > 在跑 > 等后台 > 等额度 > 休眠 > 进展卡卡住。
    if (s2 && state !== 'error' && state !== 'wait') {
      // 树上的会话按后端五态数（与行尾、目录头同一口径，审查 P1-6）；等额度（quota）不因树五态 stuck 翻红。
      const t5 = typeof window !== 'undefined' ? window.__teamUi?.treeNode?.(entry.s.id)?.state5 : '';
      if (t5 === 'decision') return 'wait';
      if (t5 === 'stuck' && state !== 'quota') return 'error';
      const pg = typeof window !== 'undefined' && typeof window.__progressBadgeFor === 'function' ? window.__progressBadgeFor(entry.s.id)?.cls : '';
      if (pg === 'decide') return 'wait';
      if (pg === 'stuck' && !['run', 'start', 'bg', 'quota', 'dorm'].includes(state)) return 'error';
    }
    return state === 'unread' && entry.member ? 'idle' : state;
  };
  function paintRadarBar(counts) {
    if (!radarBarEl) return;
    const html = s2 ? sidebarRadar.radarChipsHtml(counts, radarFilter, { escapeHtml }) : sidebarRadar.radarBarHtml(counts, radarFilter, { escapeHtml, hideZero: !!s2,
      glyph: s2 ? key => (key === 'unread' ? '<i class="s2-dotu" aria-hidden="true"></i>' : s2.glyphHtml({ run: 'work', bg: 'bg', wait: 'decide', error: 'stuck' }[key], { escapeHtml, small: true })) : null });
    if (radarBarEl.innerHTML !== html) radarBarEl.innerHTML = html;
    // S2：全是 0 时整条不占高度（2026-12-10 极简）。
    radarBarEl.hidden = !html;
  }
  radarBarEl?.addEventListener?.('click', event => {
    const chip = event.target?.closest?.('[data-radar-filter]');
    if (!chip) return;
    const key = chip.dataset.radarFilter;
    radarFilter = radarFilter === key ? null : key;
    // 点下去立刻有反馈：先改按下态，再重画列表。
    for (const el of radarBarEl.querySelectorAll?.('[data-radar-filter]') || []) el.setAttribute('aria-pressed', String(el.dataset.radarFilter === radarFilter));
    renderSessionList();
  });
  sessionListEl?.addEventListener?.('click', event => {
    if (!event.target?.closest?.('[data-radar-clear]')) return;
    radarFilter = null;
    renderSessionList();
  });
  const nowMs = typeof options.nowMs === 'function'
    ? options.nowMs
    : () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now());

// --- Sidebar tree state: which meeting entries are expanded to show their sub-sessions ---
// Persists across reloads. Default = collapsed (白名单未命中即折叠)；用户点 ▶ 后才进
// _expandedMeetings 集合并落盘。2026-05-05 maintainer改：新 AI 群聊不再默认展开，折叠态本来
// 就有 3 个迷你头像跳转按钮可用。
const _expandedMeetings = (() => {
  try {
    const raw = storage.getItem('hubExpandedMeetings');
    return new Set(raw ? JSON.parse(raw) : []);
  } catch { return new Set(); }
})();
function _persistExpandedMeetings() {
  try {
    storage.setItem('hubExpandedMeetings', JSON.stringify([..._expandedMeetings]));
  } catch {}
}
// 2026-12-08 起群聊与负责人组队同一种折叠：行首折叠键，默认折叠，展开状态记在本机。
function toggleMeetingExpand(meetingId) {
  if (_expandedMeetings.has(meetingId)) _expandedMeetings.delete(meetingId);
  else _expandedMeetings.add(meetingId);
  _persistExpandedMeetings();
  renderSessionList();
}

function _logoKind(kind, modelId = '') {
  const k = String(kind || '').replace(/-resume$/, '');
  if (k.startsWith('deepseek')) return 'deepseek'; // deepseek-legacy 复用 DS 图标
  // 公司 CodeAgent 背后可能是 DeepSeek / MiniMax / GLM：按模型挑图标，GLM 和认不出的沿用原来的 GLM（Z.ai）图标。
  if (k === 'codeagent') {
    const family = require('../core/codeagent-models').modelFamily(modelId);
    return ['deepseek', 'minimax', 'qwen'].includes(family) ? family : 'codeagent-glm';
  }
  if (k === 'powershell' || isAiKind(k)) return k;
  return '';
}

// AI mini logo for sidebar sub-session items. Reuses the .ai-logo + .logo-<kind>
// classes already defined in styles.css for the toolbar dropdown.
// 侧栏用标题前的品牌小图标标识 AI，具体型号保留在悬停说明中。
//   扫列表时真正要一眼分辨的只是"哪家 CLI"，具体型号是二级信息 → 退到 tooltip
//   （会话行的无障碍标签也包含完整 displayName）。
//   拿不到图标的 kind 回落成原来的文字列，避免这一列直接消失。
// 按 Agent：只看是哪个 CLI（Claude Code、Codex、CodeAgent、Antigravity…），不看背后的模型和公司线路。
function _agentLogoKind(kind) {
  const k = String(kind || '').replace(/-resume$/, '');
  if (k.startsWith('deepseek')) return 'deepseek';
  return k === 'powershell' || isAiKind(k) ? k : '';
}
function _sessionKindHtml(kind, modelTxt, state = 'idle', stateTip = '', modelId = '', targetSessionId = '', account = null, logoOverride = '') {
  const k = _iconByAgent ? _agentLogoKind(kind) : logoOverride || _logoKind(kind, modelId);
  if (!k) return `<span class="sl-model">${escapeHtml(modelTxt || '')}</span>`;
  const baseKind = String(kind || '').replace(/-resume$/, '');
  const labelKind = baseKind === 'codeagent' ? 'codeagent' : logoOverride ? baseKind : k;
  const label = String(modelTxt || '').startsWith('ChatGPT') ? 'ChatGPT' : (KIND_LABELS[labelKind] || labelKind);
  const tip = label === 'ChatGPT' ? modelTxt : modelTxt ? `${label} · ${modelTxt}` : label;
  const status = stateTip || STATUS_LABELS[state] || STATUS_LABELS.idle;
  const action = targetSessionId ? ' · 点击查看该成员的卡片' : '';
  const navigation = targetSessionId
    ? `role="button" tabindex="0" data-sub-id="${escapeHtml(targetSessionId)}" data-sidebar-control="group-logo-${escapeHtml(targetSessionId)}"`
    : 'role="img"';
  // 角标：订阅账号序号 1/2、公司模型号池「号 N」的 N、CodeAgent 账号字母，都标在 logo 右下角（account.tip 是悬停全文）。
  const accountTip = account ? ` · ${account.tip || `账号 ${account.no}（${account.label}）`}` : '';
  const accountAttr = account && String(account.no ?? '').trim() ? ` data-account="${escapeHtml(String(account.no).trim().slice(0, 2))}"` : '';
  return `<span class="sl-kind ai-logo logo-${k}" data-state="${state}"${accountAttr} ${navigation} aria-label="${escapeHtml(label + accountTip + ' · ' + status + action)}" title="${escapeHtml(tip + accountTip + ' · ' + status + action)}"></span>`;
}

// 公司版会话栏（2026-11-08 用户）：不再在标题后挂「GLM · 号 2」文字标签，省出位置给会话名。
// - 走公司模型 / 自有接口的会话，logo 换成模型那家的（GLM / DeepSeek / MiniMax / Qwen），CLI 名留在悬停说明；
// - 用的是号池哪个号，标在 logo 右下角（号 2 → 2）；个人号不标；CodeAgent 会话的账号字母同样挪到角标。
const COMPANY_MODEL_LOGOS = new Set(['glm', 'deepseek', 'minimax', 'qwen']);
function companyRouteLogo(route) {
  if (!route || !['proxy', 'api'].includes(route.route)) return '';
  const family = require('../core/codeagent-models').modelFamily(route.model);
  return COMPANY_MODEL_LOGOS.has(family) ? family : '';
}
function companyRouteCorner(route) {
  if (!route) return null;
  const tip = [route.source, route.alias ? (route.alias === '个人' ? '个人号' : '号池 ' + route.alias) : ''].filter(Boolean).join(' · ');
  const no = /(\d+)/.exec(String(route.alias || ''))?.[1] || '';
  return { no, tip };
}

const STATUS_LABELS = { wait: '等你响应', error: '运行异常', run: '运行中', start: '唤醒中', unread: '未读', dorm: '休眠', idle: '就绪', unknown: '状态未知' };
function _warningHtml(message) {
  return message ? `<svg class="sl-warning" viewBox="0 0 24 24" role="img" aria-label="${escapeHtml(message)}"><title>${escapeHtml(message)}</title><path d="M12 3 2 21h20L12 3Zm0 6v5m0 3v1" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>` : '';
}

function _subIsRunning(sub) {
  return isGroupChatMemberRunning(sub);
}


function _sessionWarningText(session) {
  if (!session) return '';
  const warnings = [];
  if (session.cwdFellBackFrom) {
    warnings.push(`原目录失效：${session.cwdFellBackFrom}；当前回落到：${session.cwd || '(unknown)'}`);
  }
  if (session.memoryLinkWarning) {
    warnings.push(`记忆未接入规范库：${session.memoryLinkWarning}`);
  }
  const issue = sessionRuntimeIssue(session);
  if (issue) warnings.push(`${issue.label}：${issue.message}`);
  return warnings.join('；');
}

  function _meetingAnySubRunning(meeting, sessionMap) {
    const aggregate = _meetingRuntimeAggregate(meeting, sessionMap);
    return aggregate.running && !aggregate.disconnected;
  }

  // 代理配置只用于 tooltip；可见文案必须是 main 进程实测的公网 IP + 城市。
  // 只显示 host:port，隐去可能带凭据的 user:pass@ 部分。
  function _shortProxy(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    try {
      const u = new URL(s.includes('://') ? s : `http://${s}`);
      return u.port ? `${u.hostname}:${u.port}` : u.hostname;
    } catch {
      return s.replace(/^[a-z0-9+.-]+:\/\//i, '').replace(/^[^@/]*@/, '').split('/')[0] || null;
    }
  }

  // 底栏 B 版（2026-11-27）：左边 CPU / 内存 / 硬盘迷你环，中间会话胶囊，右边新版提示、网络状态点、问问 Hub、用户群。
  // 路由行、网速、IP、国内线路、GPU 不再显示；出口与节点详情收进网络状态点的悬停说明，点它打开 VPN 流量面板。
  const RING_C = 2 * Math.PI * 6;
  const ringDash = value => `${(RING_C * Math.max(0, Math.min(100, value == null ? 0 : value)) / 100).toFixed(2)} ${RING_C.toFixed(2)}`;
  const ringSvg = value => `<svg class="strip-ring" viewBox="0 0 15 15" aria-hidden="true"><circle class="strip-ring-track" cx="7.5" cy="7.5" r="6"/><circle class="strip-ring-value" cx="7.5" cy="7.5" r="6" stroke-dasharray="${ringDash(value)}" transform="rotate(-90 7.5 7.5)"/></svg>`;
  // 会话数：0.5 秒内只算一次（输出刷屏时会话列表渲染很密），并补算一次尾巴，不起常驻定时器。
  let sessionCounts = null, sessionCountsAt = 0, sessionCountsTrailing = null;
  function currentSessionCounts(sessionMap) {
    const now = Date.now();
    if (sessionCounts && now - sessionCountsAt < 500) {
      if (!sessionCountsTrailing) sessionCountsTrailing = setTimeout(() => { sessionCountsTrailing = null; sessionCountsAt = 0; renderSidebarStrip(); }, 600);
      return sessionCounts;
    }
    try {
      const teamMemberIds = typeof window !== 'undefined' && typeof window.__teamUi?.memberIdSet === 'function'
        ? window.__teamUi.memberIdSet(sessionMap, getMeetings()) : null;
      sessionCounts = footerSessionCounts({ sessions: sessionMap, meetings: getMeetings(), now, teamMemberIds });
    } catch { sessionCounts = sessionCounts || { total: 0, running: 0, waiting: 0, unread: 0 }; }
    sessionCountsAt = now;
    return sessionCounts;
  }

  function renderSidebarStrip(sessionMap = getSessions()) {
    const stripEl = doc.getElementById('sidebar-strip');
    if (!stripEl) return;

    const usage = getResourceUsage() || {};
    const cpuPct = Number.isFinite(usage.cpuPct) ? Math.round(usage.cpuPct) : null;
    const memoryPct = Number.isFinite(usage.memoryPct) ? Math.round(usage.memoryPct) : null;
    const diskPct = Number.isFinite(usage.disk?.usagePct) ? Math.round(usage.disk.usagePct) : null;
    const diskRoot = usage.disk?.root || '本机磁盘';
    const metricClass = value => value != null && value >= 90 ? ' strip-resource-high strip-resource-critical'
      : value != null && value >= 85 ? ' strip-resource-high' : '';
    const levelText = value => value == null ? '' : value >= 90 ? ' · 告急（≥90%）' : value >= 85 ? ' · 偏高（≥85%）' : '';

    // 悬停写明口径（2026-11-28 主干）：两项都是整机读数，CPU 与任务管理器同一计数器。
    const gb = bytes => Number.isFinite(bytes) ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : '';
    const scopeNote = kind => {
      if (kind === 'cpu') {
        const secs = Number.isFinite(usage.cpuWindowMs) ? `最近 ${Math.round(usage.cpuWindowMs / 1000)} 秒均值（任务管理器是每秒瞬时值）` : '';
        const basis = usage.cpuSource === 'processor-utility' ? '整机 CPU，与任务管理器同口径（处理器利用率，含睿频折算）'
          : usage.cpuSource === 'processor-time-taskmgr' ? '整机 CPU，与任务管理器同口径（忙碌时间占比）'
            : '整机 CPU，按忙碌时间计（读不到处理器利用率计数器，任务管理器按睿频折算时会比这里高）';
        return [basis, secs].filter(Boolean).join(' · ');
      }
      const used = Number.isFinite(usage.memoryTotalBytes) && Number.isFinite(usage.memoryAvailableBytes)
        ? `已用 ${gb(usage.memoryTotalBytes - usage.memoryAvailableBytes)} / 共 ${gb(usage.memoryTotalBytes)}` : '';
      return ['整机物理内存，与任务管理器同口径（已用 = 总量 − 可用，可用含缓存）', used].filter(Boolean).join(' · ');
    };
    const metric = (label, kind, value) => `<span class="strip-resource${metricClass(value)}" tabindex="0" data-resource-kind="${kind}" aria-label="${label} ${value == null ? '检测中' : value + '%'}，悬停查看占用 Top 3" title="${escapeHtml(`${label} ${value == null ? '检测中' : value + '%'}${levelText(value)}\n${scopeNote(kind)}`)}">${ringSvg(value)}<span class="strip-label">${label}</span><b>${value == null ? '—' : value + '%'}</b></span>`;
    // C、D 盘同时显示（2026-11-28 主干）：只有一个盘读得到时照旧显示「硬盘」，多个盘时按盘符显示「C盘」「D盘」。
    const diskVolumes = Array.isArray(usage.disk?.volumes) && usage.disk.volumes.length ? usage.disk.volumes
      : [{ root: diskRoot, usagePct: diskPct, totalBytes: usage.disk?.totalBytes }];
    // 本地固定盘超过 3 块时（Issue #122）底栏只放 3 块（C 盘、Hub 所在盘、其余最满的），其余写进最后一块的悬停提示。
    const { shown: stripVolumes, hidden: hiddenVolumes } = require('../core/disk-strip-pick').pickStripVolumes(diskVolumes, usage.disk?.root);
    const hiddenNote = hiddenVolumes.length
      ? `\n其他盘：${hiddenVolumes.map(volume => `${volume.root} ${Number.isFinite(volume.usagePct) ? Math.round(volume.usagePct) + '%' : '—'}`).join(' · ')}` : '';
    const diskMetric = stripVolumes.map((volume, index) => {
      const pct = Number.isFinite(volume.usagePct) ? Math.round(volume.usagePct) : null;
      const root = volume.root || '本机磁盘';
      const letter = /^[a-z]:/i.test(root) ? root[0].toUpperCase() : '';
      const label = diskVolumes.length > 1 && letter ? `${letter}盘` : '硬盘';
      const state = pct == null ? '检测中' : pct + '%';
      const title = `${root} 已用 ${state}${Number.isFinite(volume.totalBytes) ? ` · 总容量 ${(volume.totalBytes / 1024 ** 3).toFixed(0)} GB` : ''}${levelText(pct)} · 点击释放硬盘空间`
        + (index === stripVolumes.length - 1 ? hiddenNote : '');
      return `<span class="strip-resource strip-disk${metricClass(pct)}" data-resource-kind="disk" data-disk-root="${escapeHtml(root)}" role="button" tabindex="0" aria-haspopup="dialog" title="${escapeHtml(title)}" aria-label="${escapeHtml(`${root} 已用 ${state}，点击打开硬盘释放`)}">${ringSvg(pct)}<span class="strip-label">${label}</span><b>${pct == null ? '—' : pct + '%'}</b></span>`;
    }).join('');
    let lowBadge = '';
    try { lowBadge = require('./low-overhead-ui').stripBadgeHtml(getLowOverhead()); } catch { lowBadge = ''; }
    const resourcesHtml = '<div class="strip-resources" title="悬停 CPU / 内存看占用 Top 3，点击硬盘释放空间">' + metric('CPU', 'cpu', cpuPct) + metric('内存', 'memory', memoryPct) + lowBadge + diskMetric + '</div>';

    const sessionsHtml = sessionCapsuleHtml(currentSessionCounts(sessionMap), escapeHtml);

    // 网络状态点：平时绿点「网络正常」，出口异常（egress.alert）变红并写原因。出口、节点、延时这些细节只放悬停说明。
    const proxy = typeof getProxyInfo === 'function' ? getProxyInfo() : null;
    const egress = proxy && proxy.egress;
    const systemProxy = egress && egress.proxySource === 'system' ? egress.proxyEndpoint : '';
    const proxyShort = _shortProxy(proxy && proxy.proxy) || _shortProxy(systemProxy);
    const xgate = !!(egress && egress.tunnel && egress.tunnel.xgate);
    const vpnNic = egress && egress.tunnel && egress.tunnel.vpn;
    const foreign = egress && egress.foreign;
    const displayRoute = proxyShort || (xgate && foreign && foreign.ok) ? foreign : egress && egress.domestic;
    // 和原路由行同一判断：没配代理（公司里多数人只用 CodeAgent）时「VPN 未配置」这类提醒不算异常，只看实际出口通不通。
    const alert = proxyShort && egress && egress.alert ? egress.alert : null;
    const routeBad = !!(egress && displayRoute && displayRoute.ok === false);
    const clashDelay = proxy?.clashDelay?.status === 'ok' ? proxy.clashDelay : null;
    const netState = !egress ? 'pending' : alert ? (alert.severity === 'warning' ? 'warn' : 'alert') : routeBad ? 'alert' : 'ok';
    const netLabel = netState === 'pending' ? '网络检测中' : alert ? (alert.title || '出口异常') : routeBad ? '网络异常' : '网络正常';
    const routePlace = displayRoute && displayRoute.ok
      ? (displayRoute.locationLabel || [displayRoute.countryZh || displayRoute.country, displayRoute.cityZh || displayRoute.city].filter(Boolean).join(' ') || '未知')
      : '';
    const netTitle = [
      alert ? `${alert.title || '出口异常'}：${alert.message || ''}` : routeBad ? `网络异常：${displayRoute.error || '出口检测失败'}` : netState === 'ok' ? '网络正常' : '正在检测出口',
      vpnNic ? `VPN 已连上：${vpnNic.name}（${vpnNic.address}）` : xgate ? 'xGate（公司安全终端）正在运行' : systemProxy ? `经 Windows 系统代理：${proxyShort}` : proxyShort ? `经本地代理：${proxyShort}` : '未配置代理，直连',
      routePlace ? `出口地区：${routePlace}` : displayRoute && displayRoute.error ? `出口：${displayRoute.error}` : '',
      clashDelay ? `节点 ${clashDelay.nodeName} · 探测延时 ${clashDelay.delayMs} ms` : proxy?.clashDelay?.status === 'timeout' ? `节点 ${proxy.clashDelay.nodeName} 测速超时` : '',
      alert && alert.acknowledgeable ? '点击打开流量详情，在里面确认当前节点' : '点击查看 VPN 流量：哪个程序、哪个网站用得最多',
    ].filter(Boolean).join('\n');
    const ackAttr = alert && alert.acknowledgeable ? ' data-egress-ack="true"' : '';
    let netPass = null;
    try { netPass = getNetPassView(); } catch { netPass = null; }
    // 公司版（2026-11-29）：底栏不再常驻网络状态点（「网络正常」「VPN 出口仍在中国大陆」这类提示都不显示），只在需要一键放行时出现。
    const netButton = isCompanyEdition() && !netPass ? '' : netPass
      ? `<button type="button" class="strip-net-status" data-state="alert" data-net-pass="${netPass.state}" title="${escapeHtml(netPass.title)}" aria-label="${escapeHtml(netPass.text)}"${netPass.state === 'running' ? ' disabled' : ''}><span class="strip-net-dot" aria-hidden="true"></span><span class="strip-net-label">${escapeHtml(netPass.text)}</span></button>`
      : `<button type="button" class="strip-net-status" data-state="${netState}" aria-haspopup="dialog" aria-expanded="false" title="${escapeHtml(netTitle)}" aria-label="${escapeHtml(netLabel + '，点击查看 VPN 流量')}"${ackAttr}><span class="strip-net-dot" aria-hidden="true"></span><span class="strip-net-label">${escapeHtml(netLabel)}</span></button>`;

    // 新版提示：只在有新版可下载、正在下载或已就绪时出现（跟随 app-update.js 的提醒规则），点击打开更新窗口。
    let update = null;
    try { update = typeof window !== 'undefined' && window.__appUpdate?.notice ? window.__appUpdate.notice() : null; } catch { update = null; }
    const updateWord = update && update.phase === 'ready' ? '重启生效' : update && update.phase === 'downloading' ? '下载中' : '可更新';
    const updateButton = update && update.version
      ? `<button type="button" class="strip-update" data-phase="${escapeHtml(update.phase)}" title="${escapeHtml(`新版本 v${update.version} ${updateWord}，点击查看并更新`)}" aria-label="${escapeHtml(`新版本 v${update.version} ${updateWord}`)}"><span class="strip-update-dot" aria-hidden="true"></span><span class="strip-update-text">新版 ${escapeHtml(update.version)}</span><span class="strip-update-word">${updateWord}</span></button>`
      : '';
    // 底栏「☆ 关注内源」（renderer/footer-openx-follow.js）：只在公司版且没关注过时出现，关注后 2.5 秒收起。
    let followButton = '';
    try { followButton = typeof window !== 'undefined' && window.__hubFooterFollow ? require('./footer-openx-follow.js').buttonHtml(window.__hubFooterFollow.view(), escapeHtml) : ''; } catch { followButton = ''; }
    const networkInner = `${followButton}${updateButton}${netButton}<span class="strip-sep strip-sep-tools" aria-hidden="true"></span>${guideBlogsUi.guideButtonHtml()}${helpAskUi.helpAskButtonHtml()}${welinkUserGroups ? welinkUserGroups.userGroupsButtonHtml() : ''}${hubShareUi.shareButtonHtml()}`;
    const networkHtml = `<div class="strip-network">${networkInner}</div>`;

    const parts = { resources: resourcesHtml, sessions: sessionsHtml, network: networkInner };
    const prev = stripEl._stripParts;
    const plans = stripEl._stripPlans = stripEl._stripPlans || { skip: 0, patch: 0, all: 0 };
    if (prev && prev.resources === parts.resources && prev.sessions === parts.sessions && prev.network === parts.network) { plans.skip++; return; }
    // 已有的节点就地改：鼠标正停在 CPU / 内存上看 Top 3、或键盘焦点在胶囊上时，不被 5 秒心跳重建打断。
    const resourcesEl = stripEl.querySelector('.strip-resources');
    const sessionsEl = stripEl.querySelector('.strip-sessions');
    const networkEl = stripEl.querySelector('.strip-network');
    if (!prev || !resourcesEl || !sessionsEl || !networkEl) {
      stripEl.innerHTML = resourcesHtml + '<span class="strip-sep strip-sep-main" aria-hidden="true"></span>' + sessionsHtml + networkHtml;
      plans.all++;
    } else {
      const template = doc.createElement('template');
      if (prev.resources !== parts.resources) {
        template.innerHTML = resourcesHtml;
        // 盘的个数变了（比如 D 盘刚插上或读不到）就整段换；个数不变只改读数，不重建节点（焦点、悬停不丢）。
        const nextResources = template.content.querySelector('.strip-resources');
        const sameDisks = resourcesEl.querySelectorAll('[data-resource-kind="disk"]').length === template.content.querySelectorAll('[data-resource-kind="disk"]').length;
        if (!sameDisks && nextResources) resourcesEl.innerHTML = nextResources.innerHTML;
        const pairs = sameDisks ? ['cpu', 'memory'].map(kind => [resourcesEl.querySelector(`[data-resource-kind="${kind}"]`), template.content.querySelector(`[data-resource-kind="${kind}"]`)])
          .concat([...resourcesEl.querySelectorAll('[data-resource-kind="disk"]')].map((node, index) => [node, template.content.querySelectorAll('[data-resource-kind="disk"]')[index]])) : [];
        for (const [current, next] of pairs) {
          if (!current || !next) continue;
          if (next.dataset.diskRoot) current.dataset.diskRoot = next.dataset.diskRoot;
          const label = next.querySelector('.strip-label');
          if (label && current.querySelector('.strip-label')) current.querySelector('.strip-label').textContent = label.textContent;
          current.className = next.className;
          current.title = next.title;
          current.setAttribute('aria-label', next.getAttribute('aria-label'));
          current.querySelector('b').textContent = next.querySelector('b').textContent;
          current.querySelector('.strip-ring-value')?.setAttribute('stroke-dasharray', next.querySelector('.strip-ring-value').getAttribute('stroke-dasharray'));
        }
        // 「省」徽章随低开销模式开关出现或消失（只在状态变了时动 DOM）。
        const currentBadge = resourcesEl.querySelector('.strip-low-overhead');
        if (!!currentBadge !== !!lowBadge) {
          if (currentBadge) currentBadge.remove();
          else {
            const memoryEl = resourcesEl.querySelector('[data-resource-kind="memory"]');
            const badge = template.content.querySelector('.strip-low-overhead');
            if (memoryEl && badge) memoryEl.after(badge);
          }
        }
      }
      if (prev.sessions !== parts.sessions) {
        template.innerHTML = sessionsHtml;
        for (const next of template.content.querySelectorAll('[data-ses]')) {
          const current = sessionsEl.querySelector(`[data-ses="${next.dataset.ses}"]`);
          if (!current) continue;
          current.className = next.className;
          current.title = next.title;
          current.setAttribute('aria-label', next.getAttribute('aria-label'));
          current.querySelector('b').textContent = next.querySelector('b').textContent;
        }
      }
      if (prev.network !== parts.network) networkEl.innerHTML = networkInner;
      plans.patch++;
    }
    stripEl._stripParts = parts;
    stripEl.title = '';
    stripEl.style.display = 'flex';
  }

  // Session rows are rebuilt wholesale whenever status/recency changes. With
  // hundreds of rows, a rebuild can land between pointer-down and pointer-up;
  // a click listener attached to the removed row then never fires. Capture the
  // navigation intent on the stable list container and finish it on pointer-up.
  const POINTER_NAV_MAX_MOVE_PX = 8;
  const POINTER_CLICK_SUPPRESS_MS = 750;
  const POINTER_REPEAT_INTENT_MS = 500;
  let pendingPointerNavigation = null;
  let lastPointerNavigationAt = 0;
  let lastPointerActivation = null;
  // Editing another pane ends a physical double-click gesture. A later click
  // on a reordered row must use that row, not the prior sidebar target.
  doc.addEventListener?.('pointerdown', event => {
    if (!sessionListEl.contains?.(event.target)) lastPointerActivation = null;
  }, true);

  function navigationIntentFromTarget(target) {
    if (!target || typeof target.closest !== 'function') return null;
    const read = target.closest('[data-action="mark-meeting-read"]');
    if (read) return { type: 'read-meeting', id: read.closest('[data-meeting-id]')?.dataset.meetingId };
    const usage = target.closest('[data-usage-id]');
    if (usage) return { type: 'usage', id: usage.getAttribute('data-usage-id') };
    const jump = target.closest('[data-sub-id]');
    if (jump) return { type: 'session', id: jump.getAttribute('data-sub-id'), latest: true };
    const toggle = target.closest('[data-action="toggle-expand"]');
    if (toggle) {
      const meeting = toggle.closest('[data-meeting-id]');
      return meeting ? { type: 'toggle-meeting', id: meeting.getAttribute('data-meeting-id') } : null;
    }
    const meeting = target.closest('[data-meeting-id]');
    if (meeting) return { type: 'meeting', id: meeting.getAttribute('data-meeting-id') };
    const session = target.closest('[data-session-id]');
    if (session) return { type: 'session', id: session.getAttribute('data-session-id') };
    return null;
  }

  function activateNavigationIntent(intent) {
    if (!intent || !intent.id) return false;
    try {
      if (intent.type === 'read-meeting') {
        markMeetingRead?.(intent.id);
        return true;
      }
      if (intent.type === 'usage') {
        // Usage details live in the hover tooltip. Consume the click so it
        // does not activate or resume the surrounding session row.
        return true;
      }
      if (intent.type === 'toggle-meeting') {
        toggleMeetingExpand(intent.id);
        return true;
      }
      const forceScrollBottom = !!intent.latest || intent.id === getActiveSessionId()
        || sessionHasCompletedUnread(getSessions().get(intent.id))
        || Object.values(getMeetings()).some(m => getMeetingUnreadMemberIds(m, getSessions()).has(intent.id));
      const action = intent.type === 'meeting'
        ? selectMeeting(intent.id, { forceScrollBottom: true, wakeDormantMembers: true })
        : selectSession(intent.id, { forceScrollBottom });
      Promise.resolve(action).catch(error => console.warn('[sidebar] navigation failed:', error));
      return true;
    } catch (error) {
      console.warn('[sidebar] navigation failed:', error);
      return false;
    }
  }

  // 鼠标左键按住侧栏期间冻结外部后台触发的重排/重绘，松开并完成本次点击后再补刷，防止按下到松开之间列表跳位点空。
  let pointerPressActive = false;
  let deferredDuringPointer = false;
  let pointerPressSafetyTimer = null;
  let pointerReleaseFlushTimer = null;
  const hostWin = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  const setTimer = typeof hostWin?.setTimeout === 'function' ? hostWin.setTimeout.bind(hostWin) : setTimeout;
  const clearHostTimer = typeof hostWin?.clearTimeout === 'function' ? hostWin.clearTimeout.bind(hostWin) : clearTimeout;
  function flushDeferredPointerRender() {
    pointerReleaseFlushTimer = null;
    if (!pointerPressActive && deferredDuringPointer) {
      deferredDuringPointer = false;
      renderSessionListImmediate();
    }
  }
  function beginPointerPressFreeze(event) {
    if (event && typeof event.button === 'number' && event.button !== 0) return;
    pointerPressActive = true;
    if (pointerReleaseFlushTimer) { clearHostTimer(pointerReleaseFlushTimer); pointerReleaseFlushTimer = null; }
    if (pointerPressSafetyTimer) clearHostTimer(pointerPressSafetyTimer);
    pointerPressSafetyTimer = setTimer(() => {
      pointerPressSafetyTimer = null;
      pointerPressActive = false;
      flushDeferredPointerRender();
    }, 1500);
    pointerPressSafetyTimer?.unref?.();
  }
  function endPointerPressFreeze() {
    if (!pointerPressActive) return;
    pointerPressActive = false;
    if (pointerPressSafetyTimer) { clearHostTimer(pointerPressSafetyTimer); pointerPressSafetyTimer = null; }
    if (deferredDuringPointer && !pointerReleaseFlushTimer) {
      // 等紧随 pointerup/mouseup 的同轮 click 先执行完，避免在 pointerup 与 click 之间拆除目标按钮节点。
      pointerReleaseFlushTimer = setTimer(flushDeferredPointerRender, 32);
      pointerReleaseFlushTimer?.unref?.();
    }
  }
  sessionListEl.addEventListener('pointerdown', beginPointerPressFreeze, { capture: true });
  sessionListEl.addEventListener('mousedown', beginPointerPressFreeze, { capture: true });
  for (const relEv of ['pointerup', 'mouseup', 'pointercancel', 'dragend']) {
    sessionListEl.addEventListener(relEv, endPointerPressFreeze, { capture: true });
    doc.addEventListener?.(relEv, endPointerPressFreeze, { capture: true });
  }
  hostWin?.addEventListener?.('blur', endPointerPressFreeze);

  sessionListEl.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const rawIntent = navigationIntentFromTarget(event.target);
    const now = Date.now();
    const x = Number(event.clientX) || 0;
    const y = Number(event.clientY) || 0;
    // A first click can immediately reorder the selected/resuming row. The
    // second half of a physical double-click then lands on whatever row moved
    // into the old coordinates, even though the user's intent did not change.
    // Keep the first intent for a same-position repeat inside the native
    // double-click window; a deliberate click elsewhere still uses its row.
    const repeatedAtSamePoint = lastPointerActivation
      && now - lastPointerActivation.at <= POINTER_REPEAT_INTENT_MS
      && Math.hypot(x - lastPointerActivation.x, y - lastPointerActivation.y) <= POINTER_NAV_MAX_MOVE_PX;
    const intent = rawIntent && repeatedAtSamePoint ? lastPointerActivation.intent : rawIntent;
    if (!intent || !intent.id) return;
    pendingPointerNavigation = {
      intent,
      pointerId: event.pointerId,
      x,
      y,
    };
    try { sessionListEl.setPointerCapture?.(event.pointerId); } catch {}
  });

  sessionListEl.addEventListener('pointerup', (event) => {
    const pending = pendingPointerNavigation;
    if (!pending || pending.pointerId !== event.pointerId) return;
    pendingPointerNavigation = null;
    try { sessionListEl.releasePointerCapture?.(event.pointerId); } catch {}
    const moved = Math.hypot(
      (Number(event.clientX) || 0) - pending.x,
      (Number(event.clientY) || 0) - pending.y,
    );
    lastPointerNavigationAt = Date.now();
    if (moved > POINTER_NAV_MAX_MOVE_PX) return;
    lastPointerActivation = {
      intent: pending.intent,
      x: pending.x,
      y: pending.y,
      at: Date.now(),
    };
    event.preventDefault();
    event.stopPropagation();
    activateNavigationIntent(pending.intent);
  });

  sessionListEl.addEventListener('pointercancel', (event) => {
    if (pendingPointerNavigation && pendingPointerNavigation.pointerId === event.pointerId) {
      pendingPointerNavigation = null;
    }
  });

  // Keyboard activation and older PointerEvent fallbacks still arrive as
  // click. Suppress the synthetic click that follows a handled pointer-up.
  sessionListEl.addEventListener('click', (event) => {
    const intent = navigationIntentFromTarget(event.target);
    if (!intent || !intent.id) return;
    // A wholesale rebuild may put a *different* row under the pointer before
    // Chromium emits its compatibility click. The pointer-up already honored
    // the captured intent, so suppress any immediately following mouse click,
    // not only one whose new DOM target happens to have the same id. Keyboard
    // and programmatic activation use detail=0 and remain available.
    const duplicate = lastPointerNavigationAt > 0
      && event.detail !== 0
      && Date.now() - lastPointerNavigationAt <= POINTER_CLICK_SUPPRESS_MS;
    event.preventDefault();
    event.stopPropagation();
    if (!duplicate) activateNavigationIntent(intent);
  });

  // 组队成员行：双击名字就地改名（#1684，原来只有右键菜单一个入口）。负责人、普通会话的双击照旧不做事。
  sessionListEl.addEventListener('dblclick', event => {
    // 第一下单击会打开这个会话、侧栏随即重建这一行，双击事件就落到列表本身上；按鼠标位置找回现在那个名字（隔离 Hub 实测）。
    const hit = event.target?.closest?.('.sl-title') ? event.target : doc.elementFromPoint?.(event.clientX, event.clientY);
    const title = hit?.closest?.('.sl-title');
    const row = title?.closest?.('.session-item');
    const id = row?.dataset?.sessionId;
    const teamUi = typeof window !== 'undefined' ? window.__teamUi : null;
    const member = id && teamUi?.memberInfo?.(id);
    const session = id ? getSessions().get(id) : null;
    if (!member || member.status === 'dismissed' || !session || session.readOnly || typeof options.renameSession !== 'function') return;
    event.preventDefault(); event.stopPropagation();
    require('./sidebar-inline-rename').openSidebarInlineRename({ document: doc, anchor: title, value: session.title || '',
      save: next => options.renameSession(id, next), onError: message => softNotice(message) });
  });

sessionListEl.addEventListener('keydown', event => {
  if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
  const shortcut = event.target?.closest?.('[data-sub-id]');
  if (shortcut && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault(); event.stopPropagation();
    activateNavigationIntent(navigationIntentFromTarget(shortcut));
    return;
  }
  const row = event.target?.closest?.('.session-item');
  if (!row) return;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const rows = [...sessionListEl.querySelectorAll('.session-item')]
      .filter(el => !el.getClientRects || el.getClientRects().length > 0);
    const index = rows.indexOf(row);
    const next = rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))];
    event.preventDefault(); event.stopPropagation(); next?.focus();
  } else if (event.key === 'Enter' && event.target === row) {
    event.preventDefault(); event.stopPropagation();
    activateNavigationIntent(navigationIntentFromTarget(row));
  }
});

// --- Session list rendering ---
// Sort: pinned sessions first, ordinary/group sessions by latest activity, and
// explicit bottomed sessions last.  The final render also gives bottomed items
// their own literal last section so age/status buckets cannot move below them.
// Tree shape: meeting entries optionally expand to show their child sub-sessions.
// Top-level regular sessions (no meetingId) sit alongside meetings in the same sort order.
  function collectSidebarItems(sessionMap = getSessions(), sorted = true) {
    const memberIds = new Set(Object.values(getMeetings()).flatMap(m => m.subSessions || []));
    const teamMemberIds = (typeof window !== 'undefined' && window.__teamUi?.memberIdSet(sessionMap, getMeetings())) || new Set();
    const regularSessions = Array.from(sessionMap.values())
    .filter(s => !s.meetingId && !memberIds.has(s.id) && !teamMemberIds.has(s.id) && s.kind !== 'xresearch-run' && !s.hiddenFromSidebar && s.purpose !== 'xresearch-research'
      // 关掉助理的发行版（公司版）：旧版本留下的助理会话不再出现在侧栏（它跑不起来，只会显示运行异常）。
      && !(s.purpose === 'hub-assistant' && !require('../core/distribution').featureEnabled('assistant')));

  const meetingItems = Object.values(getMeetings()).map(m => {
    const unreadAnsweredSize = getMeetingUnreadMemberIds(m, sessionMap).size;
    const counts = groupLostMembers.memberCounts(m, sessionMap);
    return cacheMeetingItem(m, input => ({
    id: input.id,
    title: input.title,
    lastMessageTime: input.lastMessageTime,
    lastCompletedAt: input.lastCompletedAt,
    createdAt: input.createdAt,
    lastOutputPreview: input.groupChat
      ? `AI 群聊 · ${counts.selected}/${counts.total} 已选`
      : `${input.subSessions.length} 个子会话`,
    status: input.status || 'idle',
    unreadAnsweredSize,
    pinned: input.pinned,
    bottomed: input.bottomed,
    _isMeeting: true,
    _meeting: m,
  }), `${unreadAnsweredSize}:${counts.selected}/${counts.total}`);
  });

  const all = regularSessions.concat(meetingItems);

  const ordered = sorted ? sortBySidebarPlacement(all) : all;

    // Backend identity is metadata (hiddenFromSidebar above), never a user
    // title prefix. A legitimate manual name may also start with [Team].
    return ordered;
  }
  sidebarSources.set(doc, () => {
    const sessionMap = getSessions();
    const parents = collectSidebarItems(sessionMap);
    const parts = sidebarView(parents, sessionMap);
    const archived = new Set(parts.archive.map(s => s.id));
    const items = [...parents];
    const seen = new Set(items.map(s => s.id));
    const teamParents = new Map();
    // 折叠只影响展示；搜索目录始终包括团队成员，命中后由 revealSearchItem 展开父队。
    const teamUi = typeof window !== 'undefined' ? window.__teamUi : null;
    for (const parent of parents) {
      if (parent._isMeeting) continue;
      for (const id of teamTreeIds(parent.id, sessionMap)) {
        const member = sessionMap.get(id);
        if (!member || member.hiddenFromSidebar || seen.has(id)) continue;
        items.push(member); seen.add(id); teamParents.set(id, parent.id);
      }
    }
    return items.map(s => ({ ...s,
      key: (s._isMeeting ? 'live-meeting:' : 'live-session:') + s.id,
      hubSessionId: s._isMeeting ? null : s.id, meetingId: s._isMeeting ? s.id : null,
      provider: s._isMeeting ? 'meeting' : String(s.kind || '').replace(/-resume$/, '').replace(/^deepseek.*$/, 'deepseek'),
      archived: archived.has(teamParents.get(s.id) || s.id), agentGroup: agentGroupOf(s),
      folderKey: s._isMeeting ? 'meeting:' + s.id : 'session:' + (teamParents.get(s.id) || s.id),
      updatedAt: latestActivityTime(s),
      cwd: s._isMeeting ? s._meeting.workspace : s.cwd,
      projectLabel: s._isMeeting ? s._meeting.workspaceLabel : s.workspaceLabel,
    }));
  });
  const folderEntityKey = item => (item._isMeeting ? 'meeting:' : 'session:') + (item.id || item.hubId);
  // Keys of every archived parent with the archive's own rule (manual archive, pinned excluded), independent of
  // the sidebar's day range, pinned-only view and filters, so deleting a folder remembers where they came from.
  function archivedFolderKeys() {
    const sessionMap = getSessions(), items = collectSidebarItems(sessionMap);
    const parts = partitionSidebarSessions(items, { now: Date.now(), sessionMap, activeSessionId: getActiveSessionId(), activeMeetingId: getActiveMeetingId() });
    const now = Date.now();
    return buildSidebarView(parts, { now, days: 1, pinnedOnly: false, excludePinned: true, sessionMap, hasUnread: sidebarItemHasUnread,
      isArchived: sidebarArchive ? (item, state, unread) => archivedNow(item, { state, unread }, now) : null }).archive.map(folderEntityKey);
  }
  // A remembered deleted folder is consumed when the entry is used again after the deletion (real activity,
  // not a view change): say once that it went to unclassified. If it already has a live folder again
  // (for example assigned by an older client), drop the record silently.
  const forgetting = new Set();   // keys whose record is being dropped; re-renders before the save returns must not repeat the notice
  function noticeRestoredFromDeletedFolder() {
    const removed = sidebarFolders.getState?.().removed;
    if (!removed || !Object.keys(removed).length) return;
    const restored = [], silent = [];
    for (const item of collectSidebarItems(getSessions())) {
      const key = folderEntityKey(item), record = removed[key];
      if (!record || forgetting.has(key)) continue;
      if (sidebarFolders.folderOf(item)) silent.push(key);
      else if (latestActivityTime(item) > Number(record.at || 0)) restored.push({ key, name: record.name });
    }
    const forget = keys => { keys.forEach(key => forgetting.add(key));
      void Promise.resolve(sidebarFolders.forget?.(keys)).catch(() => {}).finally(() => keys.forEach(key => forgetting.delete(key))); };
    if (silent.length) forget(silent);
    if (!restored.length) return;
    const message = restored.length === 1
      ? `原目录“${restored[0].name}”已删除，已放回“未分类”`
      : `${restored.length} 个会话原来所在的目录已删除，已放回“未分类”`;
    if (typeof options.notifyInfo === 'function') options.notifyInfo(message);
    forget(restored.map(item => item.key));
  }
  function openSearch(detail) {
    if (typeof options.openSearch === 'function') return options.openSearch(detail);
    doc.dispatchEvent(new doc.defaultView.CustomEvent('sidebar:open-search', { detail }));
  }
  function filteredSidebarItems(sessionMap = getSessions(), sorted = true) {
    return collectSidebarItems(sessionMap, sorted).filter(item => !backgroundTasks.isBackgroundPurpose(item.purpose) && sideFilterPasses(item) && projectFilter.matches(item) && (modelFilter === 'all' || sessionFamilies(item, sessionMap).has(modelFilter)));
  }
  // 常驻的助理会话：同用途里最近活动的那个。
  // 5.5.11 起每个问题一个助理会话，还会预开一个空的：常驻位放最近真正答过问题的那个；简报、PPT 页、团队分析的会话不放。
  function residentAssistant(sessionMap = getSessions()) {
    const list = collectSidebarItems(sessionMap).filter(backgroundTasks.isResidentCandidate);
    const used = list.filter(item => item.lastCompletedAt || item.runStartedAt || item.lastRunStartedAt || item.lastMessageTime);
    return (used.length ? used : list).sort((a, b) => latestActivityTime(b) - latestActivityTime(a))[0] || null;
  }
  function revealSearchItem(id, memberId = null) {
    const teamUi = typeof window !== 'undefined' ? window.__teamUi : null;
    const directLead = teamUi?.leadOf?.(memberId || id, getSessions(), getMeetings());
    // 多级树：命中第 3 层时，顶层入口是根负责人，沿途的中层文件夹一并展开。
    const chain = directLead && teamUi?.ancestorsOf ? teamUi.ancestorsOf(memberId || id) : [];
    const tops = collectSidebarItems();
    // 顶层入口取链上第一个真在顶层列表里的负责人（祖先链断了时也不会静默失败）。
    const teamLead = directLead ? ([...chain, directLead].find(lead => tops.some(entry => entry.id === lead)) || chain[0] || directLead) : null;
    const item = tops.find(entry => entry.id === (teamLead || id));
    if (!item) return;
    if (backgroundTasks.isBackgroundPurpose(item.purpose)) {
      // A 版后台任务在「助理」页：先切过去，否则定位到的行是藏着的
      if (layoutV3) options.onRevealTab?.('assistant');
      // Refresh the running phase before opening a finished search result.
      renderSessionList();
      backgroundOverride = { anyRunning: backgroundState.anyRunning, expanded: true };
      renderSessionList();
      return;
    }
    sidebarFolders?.reveal(item);
    if (layoutV3) {
      options.onRevealTab?.('session');
      // 目录默认只列 6 个：搜到的会话排在后面时把这个目录展开
      try { expandedFolders.add(sidebarFolders?.folderOf(item) || 'unclassified'); } catch { /* 没有目录功能时不用展开 */ }
      // 收在「专用」分组里的会话：定位时把分组展开
      if (sideMode && isSideSession(item)) { setGroupedOpen(true); expandedFolders.add('grouped'); }
      // 自动组（2026-12-18 审查 P0-1）：定位到的会话所在自动组收起了就展开，「只看这组」看的不是它就回到全部，休眠收起的也展开
      revealInAutoGroup(item);
    }
    if (sideMode && isSideSession(item) !== sideOnly) {
      // 只为这次定位切过去，不存：否则刷新后自己的会话整片消失（2026-10-17 审核）。
      sideOnly = isSideSession(item); syncWirelessControl();
    } else if (!sideMode && isWirelessSession(item) && !showWireless) {
      showWireless = true;
      savePreference('hubSidebarShowWireless', 'true'); syncWirelessControl();
    }
    // 侧栏 A 版没有「置顶」页签，切进只看置顶就回不来了，所以 A 版不切
    if (!layoutV3 && pinnedOnly !== !!item.pinned) {
      pinnedOnly = !!item.pinned;
      savePreference('hubSidebarRange',pinnedOnly ? 'pinned' : String(recentDays)); syncRangeControls();
    }
    projectFilter.reveal(item);
    const member = teamLead ? getSessions().get(memberId || id)
      : memberId && item._meeting?.subSessions?.includes(memberId) ? getSessions().get(memberId) : null;
    if (modelFilter !== 'all' && !(member ? sessionFamilies(member, getSessions()) : sessionFamilies(item, getSessions())).has(modelFilter)) {
      modelFilter = 'all';
      if (modelControl) modelControl.value = modelFilter;
      savePreference('hubSidebarModelFilter', modelFilter);
    }
    if (teamLead) { for (const lead of new Set([...chain, teamLead, directLead])) if (lead && teamUi.isCollapsed?.(lead)) teamUi.setCollapsed(lead, false); }
    else if (member) {
      collapsedDetailsMeetings.delete(id);
      _expandedMeetings.add(id);
      _persistExpandedMeetings();
    }
    if (sidebarArchive) {
      // 从归档里点开 = 放回侧栏（删掉归档记录）。
      if (sidebarArchive.recordOf(item)) void sidebarArchive.restore([folderEntityKey(item)]).catch(error => console.warn('[sidebar] restore from archive failed:', error.message));
    } else if (!pinnedOnly && Date.now() - latestActivityTime(item) >= recentDays * 86400000) {
      recentDays = 3;
      savePreference('hubSidebarRecentDays', '3'); syncRangeControls();
    }
    const parts = sidebarView([item]);
    const key = parts.failed.length ? 'sec-failed' : parts.active.length ? 'sec-active' : 'sec-today';
    collapsedSections.delete(key);
    savePreference('hubSidebarCollapsedSections', JSON.stringify([...collapsedSections]));
    renderSessionList();
  }
  function revealCreatedItem(id) {
    revealSearchItem(id);
    const scroll = () => {
      if (getActiveSessionId() !== id && getActiveMeetingId() !== id) return;
      const row = [...(sessionListEl.querySelectorAll?.('.session-item') || [])]
        .find(node => node.dataset.sessionId === id || node.dataset.meetingId === id);
      row?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    };
    if (doc.defaultView?.requestAnimationFrame) doc.defaultView.requestAnimationFrame(scroll);
    else scroll();
  }
  doc.addEventListener?.('sidebar:manage-pin', event => {
    if (!collectSidebarItems().some(item => item.id === event.detail?.id && item.pinned)) return;
    openContextMenu(event.detail.id, event.detail.x, event.detail.y);
  });
  let archivingToday = false;
  // folderId：不传 = 全部；目录 id（null = 未分类）；或一个判断函数（自动组右键「休眠这组」）。
  async function archiveToday(folderId = undefined) {
    if (archivingToday) return;
    archivingToday = true;
    const failures = [];
    try {
      const ipc = options.ipcRenderer || require('electron').ipcRenderer;
      const current = sidebarView(filteredSidebarItems());
      for (const item of current.today.filter(item => !item.pinned && !sidebarItemHasUnread(item, getSessions())
          && (folderId === undefined || (typeof folderId === 'function' ? folderId(item) : sidebarFolders?.folderOf(item) === folderId)))) {
        try {
          // 自动组「休眠这组」：团队负责人连同空闲成员一起休眠，否则只睡负责人、那行收不起来还一直显示可休眠（审查 agy P0-2②）
          const members = item._isMeeting ? (item._meeting.subSessions || [])
            : typeof folderId === 'function' ? [item.id, ...teamTreeIds(item.id, getSessions())] : [item.id];
          // 动手前再核一次：群聊 / 团队里有会话正在跑、等你回复或置顶，整个跳过，不休眠一半（2026-12-18 审查 P1-3、第 2 轮核对）
          const sessionsNow = getSessions(), nowMs = Date.now();
          if (members.some(id => { const s = sessionsNow.get(id); if (!s) return false; if (s.pinned) return true; if (s.status === 'dormant') return false; const c = classifySession(s, { now: nowMs, sessionMap: sessionsNow }); return c.working || c.waiting || c.state === 'bg'; })) continue;
          for (const id of members) {
            if (getSessions().get(id)?.status === 'dormant') continue;
            const result = await ipc.invoke('suspend-session', { sessionId: id });
            if (!result?.ok) throw new Error(result?.message || result?.error || '休眠失败');
          }
          if (item._isMeeting) {
            const updated = await ipc.invoke('update-meeting-sync', { meetingId: item.id, fields: { status: 'dormant' } });
            if (!updated) throw new Error('群聊归档状态保存失败');
          }
        } catch (error) { failures.push((item.title || item.id) + '：' + error.message); }
      }
    } catch (error) { failures.push(error.message); }
    finally { archivingToday = false; renderSessionList(); }
    if (failures.length) {
      const message = '部分会话未归档，仍保留原入口：' + failures.join('；');
      console.warn('[sidebar] archive:', message);
      softNotice(message);
    }
  }

  // 一键归档弹窗的候选：当前模型/项目/专项筛选下的条目，不看「置顶」页签；排除置顶、运行中、等回复、出错、未读，
  // 以及已手动归档且之后没有来往的。只因「自动归档」而在归档里的仍算候选：关掉自动归档时按所选规则把它们记成手动归档，不会全部弹回侧栏。
  function archiveCandidates() {
    const now = Date.now(), sessionMap = getSessions();
    return filteredSidebarItems(sessionMap).filter(item => {
      if (item.pinned || sidebarArchive?.isNeverArchived?.(item)) return false;
      const ctx = archiveContext(item, classifySession(item, { now, sessionMap }), now);
      if (ctx.unread || ['run', 'bg', 'wait', 'error'].includes(ctx.state)) return false;
      const record = sidebarArchive.recordOf(item);
      return !(record && ctx.activity <= record);
    });
  }
  async function openArchiveDialog() {
    if (!sidebarArchive) return false;
    if (!sidebarArchive.loaded()) await sidebarArchive.refresh();
    if (sidebarArchive.error()) {
      const message = sidebarArchive.error();
      softNotice('归档读取失败：' + message);
      return false;
    }
    const done = await sidebarArchive.openDialog({
      candidates: archiveCandidates,
      context: item => archiveContext(item, classifySession(item, { now: Date.now(), sessionMap: getSessions() })),
      notify: message => (typeof options.notifyInfo === 'function' ? options.notifyInfo(message) : null),
    });
    renderSessionList();
    return done;
  }
  // 在跑计时每秒走字：只改计时文字节点，不重画整栏。
  // 2026-12-10：只在列表里真有计时时才每秒走字，没有在跑的会话时停掉（怠速零开销，审查 P2-6）。
  const clockWindow = doc.defaultView;
  // 两条都守：只在列表里真有计时（审查 P2-6）且窗口看得见（包5#1，最小化、收托盘时撤掉、回来先补走一次）时才每秒走字。
  // 有计时就挂一个 visibleInterval，计时全没了就整个撤掉（连可见性监听一起），怠速零定时器。
  let clockTimer = null;
  function syncClockTimer() {
    if (!clockWindow || typeof clockWindow.setInterval !== 'function') return;
    const has = !!sessionListEl?.querySelector?.('.sl-clock[data-since]');
    if (has && !clockTimer) {
      // 计时节点只会随重画消失，每次重画末尾都会再走到这里撤掉，所以每秒回调里不必再查。
      clockTimer = require('./visible-interval.js').visibleInterval(() => sidebarTimeSlot.tickSidebarClocks(sessionListEl, Date.now()), 1000, { doc, setTimer: (fn, ms) => clockWindow.setInterval(fn, ms), clearTimer: id => clockWindow.clearInterval(id), label: 'sidebar-clock' });
    } else if (!has && clockTimer) { clockTimer.dispose(); clockTimer = null; }
  }
  // 清爽 · 纸面视图（2026-12-11，renderer/clean-paper-view.js）：用户没手动选过排列方式时按「今天 / 昨天 / 本周 / 更早」排；
  // 经典视图与手动选过的照旧。
  function syncCleanGroupMode() {
    let picked = null;
    try { picked = storage.getItem(GROUP_MODE_KEY); } catch {}
    if (picked === 'time' || picked === 'folder') return;
    const view = doc.documentElement?.dataset;
    const originalDefault = view?.cardStyle === 'clean' ? 'time' : 'folder';
    groupMode = view?.paperPage ? 'time' : originalDefault;
  }
  function renderSessionListImmediate() {
    hasRenderedOnce = true;
    deferredDuringPointer = false;
    syncCleanGroupMode();
    try { return renderSessionListInner(); } finally {
      if (s2 && sidebarFolders && layoutV3) paintS2SegTools(groupMode);
      syncClockTimer();
    }
  }
  function renderSessionList() {
    if (pointerPressActive) {
      deferredDuringPointer = true;
      return;
    }
    return renderSessionListImmediate();
  }
  function renderSessionListInner() {
    // One clock and one classification per item for the whole render: the
    // assistant snapshot and the sidebar sections used to classify all
    // sessions separately, three times a second.
    const renderNow = Date.now();
    const renderSessions = getSessions();
    const classifications = new Map();
    const classify = item => {
      let result = classifications.get(item);
      if (!result) { result = classifySession(item, { now: renderNow, sessionMap: renderSessions }); classifications.set(item, result); }
      return result;
    };
  publishSessionViews([...renderSessions.values()], { now: renderNow, classify });
    const renderStartedAt = nowMs();
    // Rebuilt rows join the same clock instead of restarting their pulse on
    // every runtime delta (which can otherwise make a busy logo look static).
    if(!sidebarPhaseInitialized){
      sessionListEl.style?.setProperty('--sidebar-work-phase', `${-(Date.now() % 24000)}ms`);
      sidebarPhaseInitialized=true;
    }
    const sessionMap = renderSessions;
  // partitionSidebarSessions applies the same stable placement sort. Filtering
  // preserves input order, so sorting both before and after it is redundant.
  const visible = filteredSidebarItems(sessionMap, false);
  const sections = sidebarView(visible, sessionMap, recentDays, { now: renderNow, classify });
  if (sideMode && wirelessControl) {
    // 藏起来的专项会话里有出错或未读的：按钮上标个数，点亮就能看到（2026-10-17 审核）。
    const hidden = sideOnly ? [] : collectSidebarItems(sessionMap).filter(isSideSession);
    const failed = hidden.length ? new Set(partitionSidebarSessions(hidden, { now: renderNow, classify, sessionMap }).failed.map(x => x.id)) : new Set();
    const attention = hidden.filter(x => failed.has(x.id) || classify(x).unread).length;
    const label = String(attention || '');
    if (wirelessControl.textContent !== label) wirelessControl.textContent = label;
    wirelessControl.dataset.attention = attention ? (failed.size ? 'failed' : 'unread') : '';
  }
  const assistantOn = companyAssistantOn();
  const resident = assistantOn ? residentAssistant(sessionMap) : null;
  const background = backgroundTasks.selectBackgroundTasks(collectSidebarItems(sessionMap), {
    residentId: resident?.id, isRunning: item => { const c = classify(item); return c.working || c.waiting || c.state === 'bg'; }, activityTime: latestActivityTime });
  // 会话栏 A 版「助理」页签（2026-12-06）：第一行公司助理，下面是各功能走卡片或终端时开的会话（含组队成员）。
  const featureOn = layoutV3 && typeof options.backgroundInAssistant === 'function' && options.backgroundInAssistant();
  const featureTeamIds = featureOn && typeof window !== 'undefined' ? (window.__teamUi?.memberIdSet(sessionMap, getMeetings()) || new Set()) : new Set();
  const featureIsMember = item => featureTeamIds.has(item?.id);
  const feature = featureOn ? backgroundTasks.selectFeatureSessions([...collectSidebarItems(sessionMap), ...[...featureTeamIds].map(id => sessionMap.get(id)).filter(Boolean)], {
    residentId: resident?.id, isRunning: item => { const c = classify(item); return c.working || c.waiting || c.state === 'bg'; }, activityTime: latestActivityTime, isTeamMember: featureIsMember }) : null;
  if (backgroundOverride && backgroundOverride.anyRunning !== background.running.length > 0) backgroundOverride = null; // 手动折叠只管当前这一段，运行状态一变就回到自动
  const backgroundOpen = backgroundTasks.backgroundExpanded(background.running.length > 0, backgroundOverride);
  backgroundState = { anyRunning: background.running.length > 0, open: backgroundOpen }; // 列表刷新会沿用旧表头元素，点击时要读最新状态
  const unreadMemberIds = new Set(Object.values(getMeetings()).flatMap(m => [...getMeetingUnreadMemberIds(m, sessionMap, renderNow)]));
  const radarEntries = radarPool(sessionMap);
  paintRadarBar(sidebarRadar.radarCounts(radarEntries, e => radarState(e, classify)));
  const radarHits = radarFilter ? radarEntries.filter(e => sidebarRadar.bucketOfState(radarState(e, classify)) === radarFilter)
    .map(e => e.s).sort((x, y) => latestActivityTime(y) - latestActivityTime(x)) : null;
  // Grouping is unchanged only if every session's runtime/recency projection
  // still matches. For the actual visible rows also compare *all* source
  // metadata, external badges and exact time labels. Opaque/circular terminal
  // objects deliberately miss the cache. Check the live HTML too: another UI
  // owner (or hover styling) may have edited it since our last commit.
  let presentation = null;
  let presentationUnchanged = false;
  const previous = previousPresentation;
  try {
    const sources = new Set([...sections.failed, ...sections.active, ...sections.today, ...background.items, ...(feature ? feature.items : []), ...(resident ? [resident] : [])]);
    // 多级树：边遍历边加（Set 迭代会走到新加的项），中层负责人的成员也进签名。
    for (const item of sources) {
      const ids = item._isMeeting ? item._meeting.subSessions || [] : teamTreeIds(item.id, sessionMap);
      for (const id of ids) if (sessionMap.has(id)) sources.add(sessionMap.get(id));
    }
    let context = JSON.stringify([getActiveSessionId(), getActiveMeetingId(), detailsEnabled, detailsUsage, modelFilter,
      [...collapsedSections], [...collapsedDetailsMeetings], [..._expandedMeetings], assistantOn, backgroundOpen, sidebarFolders?.signature(), [...expandedFolders], featurePageIndex, groupMode, groupMode === 'time' ? new Date(renderNow).toDateString() : '', groupedOpen, radarFilter, radarHits ? radarHits.map(x => x.id) : null]);
    // S2 多选变了也要重画（多选的行带 s2-multi）。
    context += JSON.stringify(s2Multi);
    // 图标显示（按模型 / 按 Agent）换了，已画好的行也要换图标。
    context += _iconByAgent ? '|icon:agent' : '|icon:model';
    // 自动归组：开关、休眠显示方式、组的收起 / 只看 / 展开休眠，以及各会话的工作目录（换目录就换组）。
    context += JSON.stringify([autoGroupOn, dormantMode, autoFocus, dormantGroupsOpen, [...collapsedAuto], [...expandedDormant], autoGrouper.signature(),
      groupMode !== 'time' && autoGroupOn ? [...sections.failed, ...sections.active, ...sections.today].map(item => item._isMeeting ? item._meeting?.workspace : item.cwd) : null]);
    const rows = [...sources].map(item => {
      const at = latestActivityTime(item);
      const cls = item._isMeeting ? null : classify(item);
      const bgMin = cls?.activity?.kind === 'bg' && Number(cls.activity.since) > 0
        ? Math.floor(Math.max(0, renderNow - Number(cls.activity.since)) / 60000) : 0;
      const external = JSON.stringify([formatTime?.(at), sidebarRelativeTime(at),
        item._isMeeting ? null : accountBadge(item), item._isMeeting ? null : subscriptionAccount(item),
        item._isMeeting ? null : bridgeBadge(item.id),
        !item._isMeeting && typeof window !== 'undefined' ? window.__progressBadgeFor?.(item.id) : null,
        item.currentModel ? modelShort(item.currentModel) : null, unreadMemberIds.has(item.id),
        item._isMeeting ? null : Number(item.runtimeTruth?.startedAt || item.runStartedAt) || 0,
        item._isMeeting ? null : require('./company-route-view').routeInfo(item)?.title || null,
        item._isMeeting ? null : sessionDisplayTitle(item, KIND_LABELS, getMeetings()[item.meetingId]),
        item._isMeeting || typeof window === 'undefined' ? null : window.__teamUi?.signature(item.id, sessionMap, getMeetings()) || null,
        cls ? [cls.state, cls.unread ? 1 : 0, cls.replyLevel || '', cls.activity?.kind || '', cls.activity?.at || 0, cls.activity?.resuming ? 1 : 0, cls.activity?.label || '', bgMin] : null,
        item._isMeeting || typeof options.channelSidebar !== 'function' ? null : options.channelSidebar(item)]);
      return cachePresentation(item, input => { Object.assign({}, input); return {}; }, external);
    });
    presentation = { sections, context, rows };
    presentationUnchanged = previous && previous.sections === sections && previous.context === context && rows.length === previous.rows.length
        && rows.every((row, i) => row === previous.rows[i]) && matchesListHtml(previous.html)
        // A 版的归档入口画在列表外；还没画上（侧栏外框装得比第一次渲染晚）就走完整渲染。
        && (!layoutV3 || !!options.getArchiveHost?.()?.firstChild);
  } catch { /* Custom metadata/badges keep the full renderer path. */ }
  if (presentationUnchanged) {
    syncMultiAfterRender();
    renderSidebarStrip(sessionMap);
    if (afterRender) afterRender();
    if (detailsEnabled && options.requestSessionUsage) options.requestSessionUsage(previous.detailSessionIds);
    releaseHoveredMeeting();
    recordRenderCost();
    return;
  }
  stopWatchingList();
  // Preserve scroll position across rebuilds — without this, any re-render
  // (every status-event, silence-timer, or session-updated) snaps the list
  // back to the top, which feels like the sidebar is "fighting" the user.
  const savedScrollTop = sessionListEl.scrollTop;
  const focused = doc.activeElement;
  const focusId = focused?.dataset?.sessionId || focused?.dataset?.meetingId;
  const focusControl = focused?.dataset?.sidebarControl;
  const hadListFocus = focused && sessionListEl.contains?.(focused);
  // Build the entire status reclassification off-DOM, then commit once. A
  // running -> needs-input transition used to clear and repopulate the live
  // sidebar one node at a time, forcing repeated style/layout work and making
  // the window look frozen exactly when categories jumped.
  const fragment = typeof doc.createDocumentFragment === 'function'
    ? doc.createDocumentFragment()
    : null;
  const renderTarget = fragment || sessionListEl;
  const rowMarkup = s2 && fragment && typeof sessionListEl.replaceChildren === 'function' ? new Map() : null;
  if (!fragment) sessionListEl.innerHTML = '';

  // 多级负责人树的五态（2026-12-10）：只算 team:tree 里有的会话，每轮渲染每个会话只算一次。
  // own = 自己；all = 整棵子树（不含自己）各会话的 own；top = 含自己的最要紧一态。
  // 五态一律以后端 team:tree 的 state5 为准（与 hub tree show 同一口径，不会前后端各说各的）；
  // 本地运行状态一变就报给 team-ui，由它去抖重取一次树，颜色随之更新（事件驱动，不轮询）。
  const treeStates = new Map();
  function treeStateOf(id, guard = new Set()) {
    if (treeStates.has(id)) return treeStates.get(id);
    const teamUi = typeof window !== 'undefined' ? window.__teamUi : null;
    const remote = teamUi?.treeNode?.(id) || null;
    if (!remote || guard.has(id)) { treeStates.set(id, null); return null; }
    guard.add(id);
    const kids = (teamUi.treeChildren?.(id) || []).map(k => treeStateOf(k, guard)).filter(Boolean);
    const all = kids.flatMap(k => [k.own, ...k.all]);
    const s = sessionMap.get(id);
    const local = s && classify(s);
    const base = local?.state || 'idle';
    teamUi.noteLocalState?.(id, base);
    // 倒计时可能先于 team:tree 刷新到达，旧的「卡住」也不能计入折叠子树。
    const own = local?.activity?.kind === 'rate' && remote.state5 === 'stuck'
      ? 'wait' : STATE5_LABELS[remote.state5] ? remote.state5 : 'work';
    const roll = rollupStates(all);
    const node = { own, all, remote, roll, top: rollupStates([own, ...all]).top || own };
    treeStates.set(id, node);
    return node;
  }
  function rollupChipsHtml(roll) {
    if (!roll) return '';
    const chips = (roll.stuck ? `<span class="tree-chip bad" title="子树里 ${roll.stuck} 个会话卡住（额度、出错或长时间没有输出）">卡住 ${roll.stuck}</span>` : '')
      + (roll.decision ? `<span class="tree-chip decision" title="子树里 ${roll.decision} 个会话等用户拍板">决策 ${roll.decision}</span>` : '');
    return chips ? `<span class="tree-rollup">${chips}</span>` : '';
  }
  // 单条渲染（会话/会议），供「置顶 recent + 时间组」复用。
  const detailSessionIds = new Set();
  // S2：每行的五态（renderer/sidebar-s2.js stateOf），负责人 / 群聊折起来时行尾要报子树里最要紧的那个。
  s2Info.clear();
  const s2LeadAgg = new Map();
  const S2_MAX_DEPTH = 3;
  // 树上的会话（team:tree 有节点）一律用后端五态，S2 图形与非 S2 外圈同一口径。
  const S2_OF_5 = { stuck: 'stuck', decision: 'decide', work: 'work', wait: 'wait', done: 'done' };
  function s2StateFor(x, child) {
    const truth = getSessionRuntimeTruth(x, { now: renderNow });
    const channelNote = typeof options.channelSidebar === 'function' ? options.channelSidebar(x) : null;
    const issue = sessionRuntimeIssue(x, truth, { now: renderNow }) || (channelNote?.tone === 'error' ? { label: channelNote.label, message: channelNote.message } : null);
    const showWaiting = truth.state === RUNTIME_WAITING || channelNote?.tone === 'wait';
    const cls = child
      ? sidebarItemClassification(x, { now: renderNow, sessionMap, groupMemberIds: new Set([x.id]) })
      : classify(x);
    const isTeamMember = typeof window !== 'undefined' && !!window.__teamUi?.memberInfo?.(x.id);
    const isDecide = cls.unread && cls.replyLevel === 'decide' && !isTeamMember;
    const pg = typeof window !== 'undefined' && typeof window.__progressBadgeFor === 'function' ? window.__progressBadgeFor(x.id) : null;
    const t5 = treeStateOf(x.id);
    if (t5) {
      // 负责人树上：真故障仍卡住，负责人「等你定」/ 等输入 / 树决策 / 进展卡待定优先，等后台/等额度保持各自状态不误翻红。
      if (issue) return 'stuck';
      if (showWaiting || isDecide || t5.own === 'decision' || pg?.cls === 'decide') return 'decide';
      if (cls.state === 'bg' || cls.state === 'quota') return cls.state;
      return S2_OF_5[t5.own] || 'work';
    }
    const dot = issue ? 'error' : x._resumePending ? 'start' : (cls.state || sections.states.get(x.id) || 'idle');
    return s2.stateOf({ dot: showWaiting && dot !== 'error' ? 'wait' : dot, progress: pg?.cls || '', dormant: truth.state === RUNTIME_DORMANT && !x._resumePending && !issue, replyLevel: cls.unread && !isTeamMember ? cls.replyLevel : null });
  }
  // 负责人子树（最多 3 级）里的会话：折叠时行尾报「+N 人 + 最要紧状态」。
  function s2Subtree(id, _teamUi, depth = 0) {
    return teamTreeIds(id, sessionMap, depth).map(mid => sessionMap.get(mid)).filter(Boolean);
  }
  // level：多级树里这一行在第几层（顶层 1、中层 2、成员 3）；0 = 不参与多级树（群聊成员）。
  // folder：负责人文件夹标题行（{ collapsed }），由分组分支传进来。S2 与原版共用同一套层级（最多 3 级）。
  function appendItem(s, child = false, target = renderTarget, teamWrapped = false, level = child ? 0 : 1, folder = null) {
    const depth = level ? level - 1 : 0; // S2 代码沿用的 0 起层号
    // 负责人组队：负责人行和它招的成员放进同一个分组，成员用群聊成员同款缩进子行，点开就是普通会话。
    // 多级树（2026-12-10）：第 2 层的会话自己有成员时（中层负责人）同样是可展开的分组；第 3 层不再展开。
    const teamUi = (!child || level === 2) && !teamWrapped && !s._isMeeting && typeof window !== 'undefined' ? window.__teamUi : null;
    const teamMembers = teamUi ? teamUi.membersOf(s.id, sessionMap, getMeetings()) : [];
    if (teamMembers.length && s2) {
      const tree = s2Subtree(s.id, teamUi, depth);
      const states = tree.map(m => s2StateFor(m, true));
      const direct = teamMembers.map(id => sessionMap.get(id)).filter(Boolean).map(m => s2StateFor(m, true));
      s2LeadAgg.set(s.id, { count: tree.length, worst: s2.worst(states), busy: direct.some(st => st === 'work' || st === 'wake' || st === 'wait' || st === 'decide') });
    }
    if (teamMembers.length) {
      const collapsed = !!teamUi.isCollapsed?.(s.id);
      const group = doc.createElement('div');
      group.className = 'sidebar-group team-group' + (child ? ' tree-mid' : '') + (collapsed ? ' is-collapsed' : '') + (teamMembers.includes(getActiveSessionId()) ? ' has-active-member' : '');
      group.dataset.sidebarGroup = s.id;
      group.dataset.sidebarRenderKey = 'team:' + s.id;
      group.dataset.sidebarRenderTree = 'true';
      target.appendChild(group);
      appendItem(s, child, group, true, level, { collapsed });
      if (collapsed) return;
      const children = doc.createElement('div');
      children.className = 'sidebar-group-children';
      children.dataset.sidebarRenderKey = 'team-members:' + s.id;
      children.dataset.sidebarRenderTree = 'true';
      group.appendChild(children);
      for (const id of teamMembers) {
        const member = sessionMap.get(id);
        if (member && (modelFilter === 'all' || sessionFamilies(member, sessionMap).has(modelFilter))) appendItem(member, true, children, false, level + 1);
      }
      return;
    }
    if (s._isMeeting) {
      const meeting = s._meeting;
      const memberIds = groupLostMembers.present(meeting, sessionMap); // 会话已丢失的位置在群成员栏里处理，这里不计
      const isActive = getActiveMeetingId() === s.id;
      const isDormant = s.status === 'dormant';
      const unreadMembers = getMeetingUnreadMemberIds(meeting, sessionMap);
      const hasUnread = classify(s).unread;
      const runtime = _meetingRuntimeAggregate(meeting, sessionMap, renderNow);
      const dotCls = sections.states.get(s.id) || 'idle';
      const group = doc.createElement('div');
      // All rooms keep the same parent row and visible, indented member rows.
      // Unread/runtime/detail preferences change indicators, never the layout.
      group.className = 'sidebar-group'
        + (memberIds.includes(getActiveSessionId()) ? ' has-active-member' : '');
      group.dataset.sidebarGroup = s.id;
      group.dataset.sidebarRenderKey = 'group:' + s.id;
      group.dataset.sidebarRenderTree = 'true';
      target.appendChild(group);
      const div = doc.createElement('div');
      div.className = 'session-item slim meeting gc'
        + (runtime.failed ? ' runtime-error' : '')
        + (runtime.running ? ' running' : '')
        + (isActive ? ' selected' : '')
        + (isDormant ? ' dormant' : '')
        + (hasUnread ? ' need-unread' : '');
      div.dataset.meetingId = s.id;
      div.dataset.sidebarRenderKey = 'meeting:' + s.id;
      if (sidebarFolders && !(layoutV3 && groupMode === 'time')) div.setAttribute('draggable', 'true');
      div.dataset.state = dotCls;
      div.tabIndex = 0;
      const warning = memberIds.map(id => {
        const member = sessionMap.get(id);
        const text = _sessionWarningText(member);
        return text ? `${member?.title || member?.kind || '成员'}：${text}` : '';
      }).filter(Boolean).join('；');
      const { selected } = groupLostMembers.memberCounts(meeting, sessionMap);
      div.setAttribute('aria-label', [s.title, isDormant ? '休眠中' : '',
        `${selected}/${memberIds.length} 已选`, warning, `${unreadMembers.size} 位未读`].filter(Boolean).join(' · '));
      const logos = memberIds.slice(0, 2).map(id => {
        const member = sessionMap.get(id);
        if (!member) return '';
        let state = partitionSidebarSessions([member], { sessionMap, groupMemberIds: new Set([id]) }).states.get(id) || 'idle';
        if (getSessionRuntimeTruth(member).state === RUNTIME_DORMANT && !member._resumePending && state !== 'error') state = 'dorm';
        const memberRoute = require('./company-route-view').routeInfo(member), memberCorner = companyRouteCorner(memberRoute), memberLetter = accountBadge(member);
        return _sessionKindHtml(member.kind, member.currentModel ? modelShort(member.currentModel) : '', state, '', require('../core/codeagent-models').iconModelId(member), id,
          (memberRoute && ['proxy', 'api'].includes(memberRoute.route) ? (memberCorner && (memberCorner.no || memberCorner.tip) ? memberCorner : null)
            : subscriptionAccount(member) || (memberLetter ? { no: memberLetter.letter, tip: memberLetter.title } : null)), companyRouteLogo(memberRoute));
      }).join('');
      // 与负责人组队同款折叠键（2026-12-08）：默认折叠，点开才列成员；点折叠键不打开群聊。
      const expanded = _expandedMeetings.has(s.id);
      const toggleTip = expanded ? `折叠 ${memberIds.length} 个成员（不影响后台工作）` : `展开 ${memberIds.length} 个成员（不影响后台工作）`;
      const toggle = memberIds.length ? `<button type="button" class="team-collapse-toggle" data-action="toggle-expand" data-sidebar-control="meeting:${escapeHtml(s.id)}" aria-expanded="${expanded}" aria-label="${toggleTip}" title="${toggleTip}">${expanded ? '▾' : '▸'}</button>` : '';
      // 时间槽：任一成员出错标红「!」、等你写「等你」、在跑写蓝点 + 最早开工成员的计时；其余照旧相对时间。
      const runSince = runtime.running ? Math.min(Infinity, ...runtime.truths.filter(t => isSidebarMemberWorking(t.session, renderNow))
        .map(t => Number(t.truth.startedAt || t.session.runStartedAt) || Infinity)) : 0;
      const slotBase = runtime.failed ? warning || '有成员运行异常' : runtime.waiting ? '有成员在等你' : '群聊运行中';
      const slot = sidebarTimeSlot.slotHtml({ escapeHtml, now: renderNow,
        state: runtime.failed ? 'error' : runtime.waiting ? 'wait' : runtime.running ? 'run' : '',
        tip: hasUnread ? `${slotBase} · ${Math.max(1, unreadMembers.size)} 位成员有新回复` : slotBase, since: Number.isFinite(runSince) ? runSince : 0 });
      if (s2) {
        // Opus B 群聊行（2026-12-10）：[折叠键][两个成员 logo 叠放][群聊名][告警 / 负责人标签][行尾：例外或中文时间]
        const mState = runtime.failed ? 'stuck' : runtime.waiting ? 'decide' : runtime.running ? 'work' : isDormant ? 'dorm' : 'idle';
        const memberStates = memberIds.map(id => sessionMap.get(id)).filter(Boolean).map(m => s2StateFor(m, true));
        div.className += ' s2-row s2-lead' + (isActive ? ' s2-open' : '') + (s2Multi.includes(s.id) ? ' s2-multi' : '');
        div.dataset.s2State = mState;
        const mInfo = { state: mState, title: s.title, line: '', warn: warning || '', role: `${memberIds.length} 名成员`, who: `${memberIds.length} 位成员`, model: '' };
        s2Info.set(s.id, mInfo);
        const gKind = runtime.failed ? 'err' : runtime.waiting ? 'wait' : runtime.running ? 'run' : '';
        const pg = isActive ? s2.progressLineB(mInfo, { escapeHtml }) : '';
        if (pg) div.className += ' s2-has-pg';
        div.innerHTML = '<div class="sl-line1">' + s2.caretHtml(toggle)
          + '<span class="sl-group-logos" data-state="' + dotCls + '" aria-label="群聊 · ' + STATUS_LABELS[dotCls] + '">'
          + (logos || `<svg class="sl-kind sl-group-icon" data-state="${dotCls}" role="img" aria-label="群聊" viewBox="0 0 24 24"><path d="M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM3 20v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2M16 5a3 3 0 0 1 0 6m1 3a4 4 0 0 1 4 4v2"/></svg>`) + '</span>'
          + '<span class="sl-title"' + (isActive ? ' title="' + escapeHtml(s.title) + '"' : '') + '>' + escapeHtml(sidebarGroupTitle(s.title, meeting.userRenamed === true)) + '</span>'
          + (toggle && !expanded ? s2.moreHtml(memberIds.length - (memberIds.includes(getActiveSessionId()) ? 1 : 0), { escapeHtml }) : '')
          // 2026-12-10 极简：不再画「群聊」标签（叠放的成员 logo 已说明是群聊），只留告警和负责人模式标签。
          + (warning || meeting.orchestration?.enabled === true ? '<span class="s2-tags">' + _warningHtml(warning)
          + (meeting.orchestration?.enabled === true ? '<span class="sl-orch-tag" title="负责人模式：用户只和负责人对话">负责人</span>' : '') + '</span>' : '')
          + slotBFor(s, { kind: gKind, since: Number.isFinite(runSince) ? runSince : 0, tip: hasUnread ? `${slotBase} · ${Math.max(1, unreadMembers.size)} 位成员有新回复` : gKind ? slotBase : '',
            unread: hasUnread }) + '</div>'
          + pg;
        void memberStates; void slot;
      } else
      div.innerHTML = '<div class="sl-line1">'
        + '<span class="sl-group-logos" data-state="' + dotCls + '" aria-label="群聊 · ' + STATUS_LABELS[dotCls] + '">'
        + (logos || `<svg class="sl-kind sl-group-icon" data-state="${dotCls}" role="img" aria-label="群聊" viewBox="0 0 24 24"><path d="M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM3 20v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2M16 5a3 3 0 0 1 0 6m1 3a4 4 0 0 1 4 4v2"/></svg>`) + '</span>'
        + '<span class="sl-title" title="' + escapeHtml(s.title) + '">' + toggle + _warningHtml(warning) + escapeHtml(sidebarGroupTitle(s.title, meeting.userRenamed === true))
        + (meeting.orchestration?.enabled === true ? '<span class="sl-orch-tag" title="负责人模式：用户只和负责人对话">负责人</span>' : '') + '</span>'
        + (slot || timeHtml(s, hasUnread ? Math.max(1, unreadMembers.size) : 0)) + '</div>';
      div.addEventListener('contextmenu', event => {
        event.preventDefault();
        openRowMenu(s.id, event.clientX, event.clientY);
      });
      group.appendChild(div);
      const activeMember = memberIds.includes(getActiveSessionId()) ? getActiveSessionId() : null;
      if (!expanded && !activeMember) return;
      const children = doc.createElement('div');
      children.className = 'sidebar-group-children';
      children.dataset.sidebarRenderKey = 'members:' + s.id;
      children.dataset.sidebarRenderTree = 'true';
      group.appendChild(children);
      for (const id of expanded ? memberIds : [activeMember]) {
        const member = sessionMap.get(id);
        if (member && (modelFilter === 'all' || familyOfKind(member.kind) === modelFilter)) appendItem(member, true, children, false, 0); // 群聊成员不进负责人树（level 0）
      }
      return;
    }

    // Compact rows: stateful provider logo, title, and abbreviated activity time.
    // Runtime/context/unread details remain available through accessible labels.
    const isActive = s.id === getActiveSessionId();
    const runtimeTruth = getSessionRuntimeTruth(s, { now: renderNow });
    const div = doc.createElement('div');
    div.tabIndex = 0;
    div.dataset.sessionId = s.id;
    div.dataset.sidebarRenderKey='session:'+s.id;
    // 顶层的会话、群聊、团队可以整行拖到目录上；成员跟着所属群聊或团队走，不单独拖。
    if (sidebarFolders && !child && !(layoutV3 && groupMode === 'time')) div.setAttribute('draggable', 'true');
    div.dataset.runtimeState = runtimeTruth.state;
    div.dataset.runtimeSource = runtimeTruth.source || '';
    div.dataset.runtimeConfidence = runtimeTruth.confidence || '';
    const isDormant = runtimeTruth.state === RUNTIME_DORMANT;
    const isResumePending = s._resumePending === true;
    const channelNote = typeof options.channelSidebar === 'function' ? options.channelSidebar(s) : null;
    const issue = sessionRuntimeIssue(s, runtimeTruth, { now: renderNow }) || (channelNote?.tone === 'error' ? { label: channelNote.label, message: channelNote.message } : null);
    const runtimeNotice = !issue ? sessionRuntimeNotice(s, runtimeTruth, { now: renderNow }) : null;
    const cls = child
      ? sidebarItemClassification(s, { now: renderNow, sessionMap, groupMemberIds: new Set([s.id]) })
      : classify(s);
    const isDisconnected = issue?.label === '连接异常';
    const dormantCls = isDormant ? ' dormant' : '';
    const showWaiting = runtimeTruth.state === RUNTIME_WAITING || channelNote?.tone === 'wait';
    const unreadCount = Math.max(0, Number(s.unreadCount) || 0);
    const teamMember = typeof window !== 'undefined' ? window.__teamUi?.memberInfo?.(s.id) : null;
    const showUnread = cls.unread || unreadMemberIds.has(s.id);
    const isDecideReply = showUnread && cls.replyLevel === 'decide' && !teamMember;
    const activity = !issue && !showWaiting ? cls.activity : null;
    // 已确认异常和待核对断连优先，不能被未读或选中状态掩盖。
    const dotCls = issue ? 'error' : s._resumePending ? 'start' : (cls.state || sections.states.get(s.id) || 'idle');
    const showRunning = dotCls === 'run' || dotCls === 'start';
    div.className = 'session-item slim' + (isActive ? ' selected' : '')
      + (showWaiting ? ' need-wait' : '') + (showUnread ? ' need-unread' : '') + dormantCls
      + (showRunning ? ' running' : '')
      + (isResumePending ? ' resuming' : '')
      + (issue ? ' runtime-error' : '')
      + (isDisconnected ? ' disconnected' : '');
    const ctxPct = typeof s.contextPct === 'number' ? s.contextPct : null;
    const modelTxt = s.currentModel ? modelShort(s.currentModel) : '';
    const anyWarning = [_sessionWarningText(s), channelNote ? `${channelNote.label}：${channelNote.message}` : ''].filter(Boolean).join('；');
    const dormantStateTip = isResumePending
      ? '正在唤醒原生 CLI 与历史上下文'
      : isDormant
      ? `${s.suspendReason === 'idle-timeout' ? '自动休眠' : '休眠中'}${showUnread ? `，有 ${unreadCount} 条未读` : ''}，点击唤醒`
      : '';
    const displayTitle = sessionDisplayTitle(s, KIND_LABELS, getMeetings()[s.meetingId]);
    // 群聊成员（2026-12-08）：不写「成员 1 · 群聊」，只写与组队成员同款的「m1」标签；改过名的在标签后写名字，
    // 不在群聊下面（如状态筛选平铺）时写群聊名，免得认不出是哪个群的。完整名仍在悬停里。
    const memberMeeting = s.meetingId ? getMeetings()[s.meetingId] : null;
    const memberTag = memberMeeting ? meetingMemberTag(s, memberMeeting) : null;
    const rowTitle = memberTag ? (s.userRenamed ? displayTitle : child ? '' : sidebarGroupTitle(memberMeeting.title || '', memberMeeting.userRenamed === true)) : displayTitle;
    const memberTagHtml = memberTag ? '<span class="team-member-tag" data-meeting-member="' + escapeHtml(memberTag) + '">' + escapeHtml(memberTag) + '</span>' : '';
    const account = accountBadge(s);
    // 公司版：模型走哪条线路、用的哪个号（renderer/company-route-view.js），例如「GLM · 号 2」。
    const route = require('./company-route-view').routeInfo(s);
    // 2026-11-08 起不再画 .sl-route 文字标签：模型看 logo，号看 logo 角标，完整说明在悬停与无障碍标签里。
    const logoOverride = companyRouteLogo(route);
    const corner = companyRouteCorner(route);
    // 走公司模型 / 自有接口时，本机订阅账号（Claude 号 1/2）与这次用的号无关：角标只认号池的号。
    const companyBound = !!route && ['proxy', 'api'].includes(route.route);
    const logoAccount = companyBound ? (corner && (corner.no || corner.tip) ? corner : null)
      : subscriptionAccount(s) || (account ? { no: account.letter, tip: account.title } : null) || (corner && corner.tip ? corner : null);
    const accessibleSummary = [displayTitle,
      account ? account.title : '',
      route ? route.text : '',
      s.currentModel ? (s.currentModel.displayName || s.currentModel.id) : '',
      ctxPct != null ? `Ctx ${ctxPct}%` : '',
      anyWarning,
      isDisconnected ? '连接已断开，点击进入核对' : '',
      runtimeTruthSummary(runtimeTruth),
      dormantStateTip || (showWaiting
        ? (s.waitingText || '等你输入')
        : (showUnread ? (s.replyReadyText || s.lastOutputPreview || '有完成结果尚未查看') : '')),
    ].filter(Boolean).join(' · ');
    div.setAttribute('aria-label', accessibleSummary);
    // CodeAgent 会话：标题前一个账号字母（2026-10-20 用户：不再用「池」区分号池，个人号和号池号统一显示工号首字母），
    // 放在标题格里不占列，悬停看代称（个人账号 / 号池 · 号 N）。拿不到字母时不显示。
    // 2026-11-08 用户：字母挪到 logo 右下角（和订阅号 1/2、号池号 N 同一个位置），标题格只放会话名。
    const bridge = bridgeBadge(s.id);
    const timeSlot = sidebarTimeSlot.slotHtml({ escapeHtml, now: renderNow,
      state: issue ? 'error' : showWaiting ? 'wait' : isDecideReply ? 'decide-reply' : activity ? activity.kind : showRunning && !isResumePending ? 'run' : '',
      tip: issue ? [issue.label, issue.message].filter(Boolean).join('：')
        : showWaiting ? (channelNote?.tone === 'wait' ? channelNote.message : s.waitingText) || '等你回应'
        : isDecideReply ? (s.replyReadyText || s.lastOutputPreview || '有待拍板回复')
        : activity ? (activity.label || '')
        : runtimeTruthSummary(runtimeTruth),
      since: activity?.kind === 'bg' ? (Number(activity.since) || 0) : (Number(runtimeTruth.startedAt || s.runStartedAt) || 0),
      at: activity?.at || 0,
      resuming: !!activity?.resuming });
    // 进展卡状态点 / 待拍板标签（2026-10-27，renderer/progress-view.js）：没有进展卡的会话不显示。悬停标题能看到白话现状。
    const progress = typeof window !== 'undefined' && typeof window.__progressBadgeFor === 'function' ? window.__progressBadgeFor(s.id) : null;
    // 一键续跑（2-2）：活着却停在一轮中间的会话标「疑似停住」，点开在跑一览里点「续跑」才发（Hub 退出时断了的那类已有「上轮未完成」，不重复标）。
    // 自动续跑（W5）：倒计时中的卡（含 Hub 退出时断了的）标「将自动续跑」；刚自动续上的标 10 秒「已自动续跑」。
    const autoJustResumed = typeof window !== 'undefined' && window.__hubAutoResume?.recentlyResumed?.(s.id);
    const stallHtml = s.resumeCandidate && s.resumeCandidate.auto
      ? `<span class="rs-stall-badge rs-auto-badge" title="${escapeHtml(`${s.resumeCandidate.reason || s.resumeCandidate.label || '外壳或 Hub 中断'}。右下角倒计时结束会自动发「继续」，可以取消`)}">将自动续跑</span>`
      : autoJustResumed ? '<span class="rs-stall-badge rs-auto-badge" title="外壳或 Hub 中断后已自动发「继续」">已自动续跑</span>'
      : s.resumeCandidate && s.resumeCandidate.source === 'stall' && !isDormant
      ? `<span class="rs-stall-badge" title="${escapeHtml(`${s.resumeCandidate.reason || '疑似停住'}。打开「在跑一览」点「续跑」才会发「继续」`)}">疑似停住</span>` : '';
    const welinkHtml = s.welinkLinked === true && !isDormant ? '<span class="wl-linked-badge" title="已连上 WeLink 个人助手：手机可以直接找它，不会被闲置休眠">WeLink</span>' : '';
    const bridgeHtml = bridge && bridge.role === 'restart' ? `<span class="bt-badge" data-state="${escapeHtml(bridge.state)}" data-role="${escapeHtml(bridge.role || '')}" title="${escapeHtml(bridge.sub)}">${escapeHtml(bridge.chip)}</span>` : '';
    const baseTip = issue?.label === UNFINISHED_LABEL ? `${issue.label}：${issue.message}` : dormantStateTip || runtimeTruthSummary(runtimeTruth);
    // 五态（2026-12-10）：只给 team:tree 里的会话画；负责人折叠时显示整棵子树最要紧的一态，并冒出「卡住 N · 决策 N」。
    // 悬停：先写五态，再写后端细分原因、等你确认超时说明和一句话现状。不在树上的会话保持原样。
    const tree = s._isMeeting || memberMeeting ? null : treeStateOf(s.id);
    const folderCollapsed = !!tree && !!(folder?.collapsed ?? (typeof window !== 'undefined' && window.__teamUi?.isCollapsed?.(s.id) && (window.__teamUi?.membersOf?.(s.id, sessionMap, getMeetings()) || []).length));
    const shown5 = tree ? (folderCollapsed ? tree.top : tree.own) : '';
    const tip5 = tree ? [STATE5_LABELS[shown5] + (folderCollapsed && shown5 !== tree.own ? '（子树）' : ''),
      STATUS_LABELS[tree.remote.detail] || baseTip, tree.remote.waitNote, tree.remote.oneLine].filter(Boolean).join(' · ') : baseTip;
    const rollupHtml = tree && folderCollapsed ? rollupChipsHtml(tree.roll) : '';
    const kindHtml = _sessionKindHtml(s.kind, modelTxt, isDormant && !isResumePending && !issue ? 'dorm' : dotCls, tip5, require('../core/codeagent-models').iconModelId(s), '', logoAccount, logoOverride);
    const logoHtml = tree ? kindHtml.replace(' data-state="', ` data-state5="${shown5}" data-state="`) : kindHtml;
    const titleTip = displayTitle + (route ? '\n' + route.text : '') + (progress ? '\n' + progress.tip : '');
    if (tree) div.dataset.state5 = shown5;
    if (level) div.dataset.treeLevel = String(level);
    if (s2) {
      // Opus B 一行（2026-12-10 用户定稿「单行精致」）：[折叠键][后端 logo + 账号角标][m1 编号][标题][⚠ / 待批准等标签][置顶钉][行尾：例外或中文时间]。
      // 状态只在行尾说一次：计时 / 等你 / 待定 / 出错 / 卡住 / 已离队；没有例外写「12 分」「昨天」，新回复蓝点 + 蓝字，完结绿勾。
      const parts = typeof window !== 'undefined' && typeof window.__teamUi?.rowTagParts === 'function'
        ? window.__teamUi.rowTagParts(s.id, sessionMap, getMeetings()) : { toggle: '', tags: '' };
      const agg = s2LeadAgg.get(s.id) || null;
      // 树上的会话：叠加本地真故障 / 等你定 / 等后台 / 等额度（等额度不因树五态 stuck 翻红），其余照后端五态；非树会话照 S2 本地归类。
      const treeOwnQuotaOnly = !!tree && shown5 === 'stuck' && cls.state === 'quota' && !(folderCollapsed && tree.roll?.stuck > 0);
      const s2State = tree
        ? (issue ? 'stuck'
          : (showWaiting || isDecideReply || shown5 === 'decision' || progress?.cls === 'decide') ? 'decide'
          : treeOwnQuotaOnly ? 'quota'
          : (!folderCollapsed && (cls.state === 'bg' || cls.state === 'quota')) ? cls.state
          : (S2_OF_5[shown5] || 'work'))
        : s2.stateOf({ dot: showWaiting && dotCls !== 'error' ? 'wait' : dotCls, progress: progress?.cls || '', dormant: isDormant && !isResumePending && !issue, membersBusy: !!agg?.busy, replyLevel: isDecideReply ? 'decide' : null });
      // 本地问题可能先于树更新到达，右侧已经写「等你」时，提示不能仍解释为等下级。
      const awaitingTree = showWaiting && shown5 === 'wait' && !folderCollapsed;
      const stateTip = (tree && !treeOwnQuotaOnly && !isDecideReply && !awaitingTree && !(s2State === 'bg' || s2State === 'quota')) ? tip5 : issue ? [issue.label, issue.message].filter(Boolean).join('：')
        : showWaiting ? ((channelNote?.tone === 'wait' ? channelNote.message : s.waitingText) || '等你回应')
        : isDecideReply ? (s.replyReadyText || s.lastOutputPreview || '回复里有待你拍板的内容')
        : activity ? activity.label
        : runtimeNotice?.selfHeal ? runtimeNotice.selfHeal
        : dormantStateTip || (progress ? progress.label : '');
      const collapsed = !!agg && !!parts.toggle && !!window.__teamUi?.isCollapsed?.(s.id);
      const keepArchivedPin = !child && !s.pinned && !!sidebarArchive?.isNeverArchived?.(s);
      const pinHtml = layoutV3 && s.pinned && !child ? '<span class="sl-pin" title="已置顶" aria-label="已置顶"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2.5h4M7 2.5v4L4.5 9h7L9 6.5v-4M8 9v4.5"/></svg></span>'
        : keepArchivedPin ? '<span class="sl-keep-pin" title="已钉选：永不自动归档" aria-label="已钉选：永不自动归档"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2.5h4M7 2.5v4L4.5 9h7L9 6.5v-4M8 9v4.5"/></svg></span>' : '';
      const preTags = memberTagHtml + (parts.tags || '');
      // 行尾说哪件事：与 stateOf / radarState 统一优先级（真故障 > 审批等你 > 等你定 > 进展卡待定 > 等后台/等额度 > 在跑/唤醒/卡住 > 有结论未读 > 定时）；负责人收起时报整棵子树最要紧的一件。
      const B_OF = { stuck: 'stuck', decide: 'decide', work: 'run', wake: 'wake', bg: 'bg', quota: 'quota', timer: 'timer' };
      const subWorst = collapsed ? (tree ? S2_OF_5[tree.top] || agg.worst : agg.worst) : '';
      const kindB = issue ? 'err'
        : showWaiting ? 'wait'
        : isDecideReply ? 'decide-reply'
        : s2State === 'decide' ? 'decide'
        : (activity && (activity.kind === 'bg' || activity.kind === 'quota' || activity.kind === 'rate')) ? activity.kind
        : B_OF[s2State]
        || (activity && activity.kind === 'timer' && !showUnread ? 'timer' : '')
        || (teamMember?.status === 'dismissed' && !agg ? 'left' : '')
        || B_OF[subWorst]
        || '';
      // 负责人自己没在跑、是成员在跑：计时取最早开工的成员（审查 P1-6）。
      // 树上的负责人收起时 s2State 已折进子树最要紧的一态，要看负责人自己（tree.own）是否在跑。
      const ownRunning = tree ? tree.own === 'work' : s2State === 'work';
      let since = kindB === 'bg' ? (Number(activity?.since) || 0) : ownRunning ? (Number(runtimeTruth.startedAt || s.runStartedAt) || 0) : 0;
      if (kindB === 'run' && !ownRunning && agg) {
        const starts = s2Subtree(s.id, null).filter(m => isSidebarMemberWorking(m, renderNow))
          .map(m => Number(getSessionRuntimeTruth(m, { now: renderNow }).startedAt || m.runStartedAt) || Infinity);
        since = starts.length && Number.isFinite(Math.min(...starts)) ? Math.min(...starts) : 0;
      }
      const slotB = slotBFor(s, { kind: kindB, since, at: activity?.at || 0, resuming: !!activity?.resuming, tip: stateTip, unread: showUnread, done: s2State === 'done' });
      // 行尾已经写了「出错」就不再在名字后多画一颗 ⚠（审查 P2-4）；其余告警（目录失效等）照旧。
      const tags = _warningHtml(kindB === 'err' ? '' : anyWarning) + bridgeHtml + stallHtml + welinkHtml;
      void timeSlot;
      // 账号角标（订阅账号 1/2、号池号、CodeAgent 账号字母）：经典画在 logo 右下角；清爽不画 logo，改在行尾写一个小号（2026-12-14 总负责人：有信息量的角标不能跟着 logo 消失）。
      const acctNo = logoAccount && String(logoAccount.no ?? '').trim() ? String(logoAccount.no).trim().slice(0, 2) : '';
      const acctTip = logoAccount ? (logoAccount.tip || `账号 ${logoAccount.no}（${logoAccount.label}）`) : ''; // 与 logo 角标同一句式（已有英文词条）
      // 清爽只说例外：用订阅的第 1 个账号（默认号）不写，换了号（2、3…）或号池 / CodeAgent 账号才写；全文在悬停卡片里。
      const acctDefault = !companyBound && acctNo === '1' && !account;
      const acctHtml = acctNo ? `<span class="s2-acct"${acctDefault ? ' data-default="1"' : ''} title="${escapeHtml(acctTip)}" aria-label="${escapeHtml(acctTip)}">${escapeHtml(acctNo)}</span>` : '';
      const line1 = s2.caretHtml(parts.toggle) + logoHtml
        + (preTags ? '<span class="s2-pre">' + preTags + '</span>' : '')
        // 选中行不弹悬停浮层（原地已展开），保留 title 看被截断的全名；其余行由浮层给全文，不挂 title 免得两张卡叠在一起。
        + '<span class="sl-title"' + (isActive ? ' title="' + escapeHtml(displayTitle) + '"' : '') + '>' + escapeHtml(rowTitle || (memberTag ? KIND_LABELS[String(s.kind || '').replace(/-resume$/, '')] || '成员' : displayTitle)) + '</span>'
        + (tags ? '<span class="s2-tags">' + tags + '</span>' : '')
        + (parts.toggle && parts.hidden ? s2.moreHtml(parts.hidden, { escapeHtml }) : '')
        // 负责人树收起时保留「卡住 N · 决策 N」角标（三三制五态，只在有这两类时出现）。
        + (collapsed ? rollupHtml : '') + pinHtml + acctHtml + slotB;
      const fallback = !progress ? (showWaiting ? (s.waitingText || '') : showUnread ? (s.replyReadyText || s.lastOutputPreview || '') : '') : '';
      const waitReason = showWaiting ? ((channelNote?.tone === 'wait' ? channelNote.message : s.waitingText) || '') : '';
      const info = { state: s2State, title: displayTitle, warn: anyWarning, line: progress?.line || fallback || (tree ? tree.remote.oneLine || '' : ''), prefix: fallback ? (showWaiting ? '在等：' : '最近：') : '', ghost: !!progress?.ghost, ask: progress?.ask || waitReason,
        decideReply: isDecideReply,
        activityKind: activity?.kind || '',
        activityLabel: activity?.label || '',
        selfHealNote: !activity && runtimeNotice?.selfHeal ? runtimeNotice.selfHeal : '',
        role: agg ? (teamMember ? `成员 ${teamMember.memberId} · ` : '') + `负责人 · ${agg.count} 名成员` : teamMember ? `成员 ${teamMember.memberId}` : memberTag ? `群聊成员 ${memberTag}` : '',
        // 悬停浮层：树上的会话补一句五态 · 细分 · 一句话（同非 S2 的图标悬停）。
        ...(tree ? { tree: { state: STATE5_LABELS[shown5] + (folderCollapsed && shown5 !== tree.own ? '（子树）' : ''), detail: STATUS_LABELS[tree.remote.detail] || '', note: tree.remote.waitNote || '', line: tree.remote.oneLine || '' } } : {}),
        model: route ? route.text : modelTxt || KIND_LABELS[String(s.kind || '').replace(/-resume$/, '')] || '', account: acctTip };
      if (teamMember?.status === 'dismissed' && !agg) { info.roleNote = '（已离队）'; div.className += ' s2-gone'; }
      if (agg) info.who = `小队 ${agg.count} 人`;
      s2Info.set(s.id, info);
      const pgB = isActive ? s2.progressLineB(info, { escapeHtml }) : '';
      if (pgB) div.className += ' s2-has-pg';
      div.className += ' s2-row' + (agg ? ' s2-lead' : '') + (s2Multi.includes(s.id) ? ' s2-multi' : '') + (isActive ? ' s2-open' : '');
      if (tree) div.dataset.state5 = shown5;
      div.dataset.s2State = s2State;
      if (child) div.className += ' child';
      if (layoutV3 && s.pinned && !child) div.className += ' is-pinned';
      if (detailsEnabled) { div.className += ' has-details'; detailSessionIds.add(s.id); }
      const html = (pgB || detailsEnabled ? '<div class="sl-line1">' + line1 + '</div>' : line1)
        + pgB
        + (detailsEnabled ? detailsHtml(s, { escapeHtml, modelShort, showUsage: detailsUsage })
          + (bridge ? `<div class="bt-badge-sub" data-state="${escapeHtml(bridge.state)}">⇄ ${escapeHtml(bridge.sub)}${bridge.pin ? ' · ' + escapeHtml(bridge.pin) : ''}</div>` : '') : '');
      if (rowMarkup) rowMarkup.set(div, html);
      else div.innerHTML = html;
    } else {
    div.innerHTML = logoHtml
      // 悬停标题显示全名（2026-10-24 用户：会话栏宽度有限，长名字被省略号截断）。
      + '<span class="sl-title" title="' + escapeHtml(displayTitle + (route ? '\n' + route.text : '') + (progress ? '\n' + progress.tip : '')) + '">' + memberTagHtml + _warningHtml(anyWarning) + (progress ? progress.html : '') + bridgeHtml + stallHtml + welinkHtml + escapeHtml(rowTitle) + '</span>'
      // 行是「图标 | 标题 | 尾格」三列：有角标时角标占尾格（时间与运行计时在悬停里），不挤成第二行。
      + (rollupHtml || timeSlot || timeHtml(s, showUnread ? Math.max(1, unreadCount) : 0));
    // 折叠且挂着角标时去掉「负责人」字样（折叠键已表明下面有人），宽度留给标题。
    const teamTag = typeof window !== 'undefined' ? String(window.__teamUi?.rowTagHtml(s.id, sessionMap, getMeetings()) || '').replace(rollupHtml ? /<span class="sl-orch-tag"[^>]*>负责人<\/span>/ : /$^/, '') : '';
    if (teamTag) {
      const titleEl = div.querySelector?.('.sl-title');
      if (titleEl) titleEl.insertAdjacentHTML('afterbegin', teamTag); // 放标题前：长标题被省略号截断时标签仍看得见
    }
    if (child) div.className += ' child';
    if (typeof window !== 'undefined' && window.__sidebarTree?.isPicked?.(s.id)) div.className += ' tree-picked';
    // A 版运行中的计时（原「42m」）2026-12-08 起由右侧时间槽统一画（renderer/sidebar-time-slot.js）。
    if (layoutV3 && s.pinned && !child) {
      div.className += ' is-pinned';
      div.innerHTML = div.innerHTML.replace(/(<span class="sl-title"[^>]*>)/, '$1<span class="sl-pin" title="已置顶" aria-label="已置顶"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2.5h4M7 2.5v4L4.5 9h7L9 6.5v-4M8 9v4.5"/></svg></span>');
    } else if (!child && sidebarArchive?.isNeverArchived?.(s)) {
      div.className += ' is-keep-pinned';
      div.innerHTML = div.innerHTML.replace(/(<span class="sl-title"[^>]*>)/, '$1<span class="sl-keep-pin" title="已钉选：永不自动归档" aria-label="已钉选：永不自动归档"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2.5h4M7 2.5v4L4.5 9h7L9 6.5v-4M8 9v4.5"/></svg></span>');
    }
    if (detailsEnabled) {
      div.className += ' has-details';
      div.innerHTML = '<div class="sl-line1">' + div.innerHTML + '</div>'
        + detailsHtml(s, { escapeHtml, modelShort, showUsage: detailsUsage })
        + (bridge ? `<div class="bt-badge-sub" data-state="${escapeHtml(bridge.state)}">⇄ ${escapeHtml(bridge.sub)}${bridge.pin ? ' · ' + escapeHtml(bridge.pin) : ''}</div>` : '');
      detailSessionIds.add(s.id);
    }
    }
    // 原版布局（关掉 S2）也能 Ctrl+点击多选：选中的行带 s2-multi（样式见 styles/sidebar-batch.css）。
    if (!s2 && s2Multi.includes(s.id)) div.className += ' s2-multi';
    div.addEventListener('contextmenu', (e) => { e.preventDefault(); openRowMenu(s.id, e.clientX, e.clientY); });
    target.appendChild(div);
  }

  function appendSecHeader(label, items, cls, action, onAction, target = renderTarget, scope = '') {
    const isBackground = cls === 'sec-background';
    const collapsed = isBackground ? !backgroundOpen : collapsedSections.has(cls);
    const h = doc.createElement('div');
    h.className = 'session-sec-header ' + cls;
    h.dataset.sidebarRenderKey='section:'+scope+cls;
    h.innerHTML = '<button type="button" class="sec-collapse" data-sidebar-control="' + cls + '" aria-label="' + (collapsed ? '展开' : '折叠') + label + '" aria-expanded="' + !collapsed + '">' + (collapsed ? '▸' : '▾') + '</button><span>' + label + '</span><span class="sec-count">' + items.length + '</span><span class="sec-rule"></span>'
      + (action ? '<button type="button" class="sec-action ' + (cls === 'sec-unread' ? 'sec-mark-all-read' : '') + '">' + action + '</button>' : '');
    h.addEventListener('click', event => {
      if (event.target?.closest?.('.sec-collapse') || /sec-collapse/.test(event.target?.className || '')) {
        event.preventDefault(); event.stopPropagation();
        if (isBackground) { backgroundOverride = { anyRunning: backgroundState.anyRunning, expanded: !backgroundState.open }; renderSessionList(); return; }
        if (collapsedSections.has(cls)) collapsedSections.delete(cls); else collapsedSections.add(cls);
        savePreference('hubSidebarCollapsedSections', JSON.stringify([...collapsedSections]));
        renderSessionList();
        return;
      }
      if (!event.target?.closest?.('.sec-action') && !/sec-action|sec-mark-all-read/.test(event.target?.className || '')) return;
      event.preventDefault(); event.stopPropagation();
      return onAction?.();
    });
    if (scope) h.innerHTML = h.innerHTML.replace('data-sidebar-control="' + cls + '"', 'data-sidebar-control="' + scope + cls + '"');
    target.appendChild(h);
    if (!collapsed) for (const item of items) appendItem(item, false, target);
  }
  // 会话侧栏 A 版的列表：等你处理块 → 后台任务 → 置顶 → 目录分组（组内不再分「异常 / 活跃 / 今天」小节）→ 全部已读；
  // 「全部目录归档」画在侧栏底部固定位置（renderer/sidebar-v3.js 的 #sidebar-archive-host）。
  // 每个目录默认只列最近 FOLDER_ROWS 个会话，下面一行「展开更多」；当前打开的会话排在后面时也照样列出来。
  function appendFolderRows(key, items, body) {
    const FOLDER_ROWS = 6;
    const open = expandedFolders.has(key);
    const activeId = getActiveSessionId(), activeMeetingId = getActiveMeetingId();
    const teamUi = typeof window !== 'undefined' ? window.__teamUi : null;
    // 当前打开的会话、群聊，或当前会话所在的群聊 / 团队，排在 6 个之后也照样列出来
    const isCurrent = item => item.id === activeId || item.id === activeMeetingId
      || (item._isMeeting && (item._meeting?.subSessions || []).includes(activeId))
      || (!item._isMeeting && !!teamUi && teamTreeIds(item.id, sessionMap).includes(activeId));
    const shown = open || items.length <= FOLDER_ROWS ? items
      : items.filter((item, index) => index < FOLDER_ROWS || isCurrent(item));
    for (const item of shown) appendItem(item, false, body);
    if (items.length <= FOLDER_ROWS) return;
    const more = doc.createElement('button'); more.type = 'button'; more.className = 'sidebar-folder-more';
    more.dataset.sidebarRenderKey = 'folder-more:' + key; more.dataset.sidebarControl = 'folder-more:' + key;
    more.setAttribute('aria-expanded', String(open));
    more.textContent = open ? '收起' : `展开更多 · 还有 ${items.length - shown.length} 个`;
    more.addEventListener('click', event => {
      event.preventDefault(); event.stopPropagation();
      if (expandedFolders.has(key)) expandedFolders.delete(key); else expandedFolders.add(key);
      renderSessionList();
    });
    body.appendChild(more);
  }
  // ---------- 按工作目录自动归组（2026-12-18 方案 A） ----------
  // 组头、「休眠 N」等节点会被侧栏对账原地复用，监听只记组键；动作时从 latestAuto（每轮渲染更新）取最新成员与判断（审查 P0-2）。
  const autoEntityKey = item => (item._isMeeting ? 'meeting:' : 'session:') + item.id;
  // 当前打开的会话（或它所在的群聊 / 团队）：不收进「休眠 N」、不被收起的组挡住（审查 P0-1）。
  function isCurrentRow(item) {
    const activeId = getActiveSessionId(), activeMeetingId = getActiveMeetingId();
    const teamUi = typeof window !== 'undefined' ? window.__teamUi : null;
    return item.id === activeId || item.id === activeMeetingId
      || (item._isMeeting && (item._meeting?.subSessions || []).includes(activeId))
      || (!item._isMeeting && !!teamUi && teamTreeIds(item.id, sessionMap).includes(activeId));
  }
  // 一个会话算「静」：休眠，且没有未读、没在跑 / 等你 / 出错（看运行真值，不只看 status；审查 P1-1）。
  function quietDormant(session) {
    if (!session) return true;
    const c = classify(session);
    return !!c.dormant && !c.unread && !c.working && !c.waiting && !c.error && !session._resumePending;
  }
  // 一行算「休眠」：它和团队成员全都静；群聊有会话时只看这些会话，没有会话才看群聊自己的标记（审查 P0-3）。
  function isDormantRow(item) {
    if (item._isMeeting) {
      if (classify(item).unread) return false;
      const subs = (item._meeting?.subSessions || []).map(id => sessionMap.get(id)).filter(Boolean);
      return subs.length ? subs.every(quietDormant) : item._meeting?.status === 'dormant';
    }
    return quietDormant(item) && teamTreeIds(item.id, sessionMap).every(id => quietDormant(sessionMap.get(id)));
  }
  // 「休眠这组」的候选：菜单里的个数和真正去休眠的是同一份（审查 P1-3）——在「今天」里、没置顶、没休眠、没在跑 / 等你、没有未读。
  function sleepCandidates(group) {
    const today = new Set(sections.today);
    // 团队负责人：成员有在跑 / 等后台 / 等你 / 出错 / 未读的，整棵不动（负责人空着等成员干活时不能把它休眠；审查 agy P0-2）
    const busy = s => { const c = classify(s); return c.working || c.waiting || c.state === 'bg' || c.error || c.unread || !!s._resumePending; };
    return group.items.filter(item => today.has(item) && !item.pinned && !isDormantRow(item) && !busy(item)
      // 成员里有置顶的也整棵不动（置顶是用户要留着的；第 2 轮核对 P1）
      && (item._isMeeting ? (item._meeting?.subSessions || []) : teamTreeIds(item.id, sessionMap)).every(id => { const s = sessionMap.get(id); return !s || (!busy(s) && !s.pinned); }));
  }
  function dormantFold(key, count, open, titles) {
    const btn = doc.createElement('button'); btn.type = 'button'; btn.className = 'sidebar-dormant-fold';
    btn.dataset.sidebarRenderKey = 'dormant-fold:' + key; btn.dataset.sidebarControl = 'dormant-fold:' + key;
    btn.setAttribute('aria-expanded', String(open));
    btn.innerHTML = open ? '收起休眠的 ' + count + ' 个' : '休眠 ' + count + '<span class="sidebar-dormant-chev" aria-hidden="true">›</span>';
    btn.title = !open && titles.length ? titles.slice(0, 12).join('、') + (titles.length > 12 ? ' …' : '') : '';
    btn.addEventListener('click', event => {
      event.preventDefault(); event.stopPropagation();
      if (expandedDormant.has(key)) expandedDormant.delete(key); else expandedDormant.add(key);
      renderSessionList();
    });
    return btn;
  }
  // 目录 / 组里的行：没休眠的照旧（最多 6 行 + 展开更多），休眠的按「⋯」菜单设置收成一行、照常显示或隐藏。
  function appendRowsWithDormant(key, items, body) {
    if (effectiveDormantMode() === 'show') return appendFolderRows(key, items, body);
    const awake = [], dorm = [];
    for (const item of items) (isDormantRow(item) && !isCurrentRow(item) ? dorm : awake).push(item);
    appendFolderRows(key, awake, body);
    if (!dorm.length || effectiveDormantMode() === 'hide') return;
    const open = expandedDormant.has(key);
    if (open) for (const item of dorm) appendItem(item, false, body);
    body.appendChild(dormantFold(key, dorm.length, open, dorm.map(item => item.title || item.name || '')));
  }
  function autoGroupActivity(group) { return Math.max(0, ...group.items.map(groupActivityTime)); }
  // 自动组：样式同手建目录（可收起），组头没有改名 / 删除；右键「只看这组 / 转成目录 / 休眠这组」。
  // 组里会话分在 2 个以上子文件夹时（如 sim-proj 下 sched、mcs），按子文件夹列小标题。
  function appendAutoGroup(group, { inDormantBlock = false } = {}) {
    const key = 'auto:' + group.key, collapsed = collapsedAuto.has(group.key), groupKey = group.key;
    const wrapper = doc.createElement('div'); wrapper.className = 'sidebar-folder sidebar-auto-group';
    wrapper.dataset.sidebarFolder = 'auto'; wrapper.dataset.autoGroup = group.key;
    wrapper.dataset.sidebarRenderKey = 'folder:' + key; wrapper.dataset.sidebarRenderTree = 'true'; renderTarget.appendChild(wrapper);
    const header = doc.createElement('div'); header.className = 'sidebar-folder-header'; header.dataset.sidebarRenderKey = 'folder-header:' + key;
    header.innerHTML = '<button type="button" class="sidebar-folder-toggle" data-folder-action="toggle" data-sidebar-control="' + escapeHtml(key) + '" aria-expanded="' + !collapsed
      + '" title="' + escapeHtml(group.root + '\n按工作目录自动归拢；右键可在此目录新建会话、只看这组、转成目录或休眠这组') + '" data-no-hub-tip><svg class="sidebar-folder-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg><span class="sidebar-folder-name">'
      + escapeHtml(group.name) + '</span>' + (s2 ? '' : '<span class="sidebar-folder-count">' + group.items.length + '</span>') + '</button>';
    if (s2) {
      const teamUi = typeof window !== 'undefined' ? window.__teamUi : null;
      const members = group.items.flatMap(item => item._isMeeting ? (item._meeting?.subSessions || []).map(id => sessionMap.get(id)).filter(Boolean)
        : [item, ...(teamUi ? s2Subtree(item.id, teamUi) : [])]);
      const note = s2.folderNoteB(members.map(m => s2StateFor(m, true)), { collapsed, total: group.items.length, escapeHtml });
      if (note) header.querySelector('.sidebar-folder-toggle')?.insertAdjacentHTML('beforeend', note);
    }
    header.addEventListener('click', event => {
      if (!event.target?.closest?.('[data-folder-action="toggle"]')) return;
      event.preventDefault(); event.stopPropagation();
      if (collapsedAuto.has(groupKey)) collapsedAuto.delete(groupKey); else collapsedAuto.add(groupKey);
      saveCollapsedAuto(); renderSessionList();
    });
    header.addEventListener('contextmenu', event => {
      event.preventDefault(); event.stopPropagation();
      latestAuto?.showMenu(groupKey, event.clientX, event.clientY);
    });
    wrapper.appendChild(header);
    // 收起的组：当前打开的会话照样列出来（审查 P0-1）
    const rows = collapsed ? group.items.filter(isCurrentRow) : group.items;
    if (!rows.length) return;
    const body = doc.createElement('div'); body.className = 'sidebar-folder-body'; body.dataset.sidebarRenderKey = 'folder-body:' + key; body.dataset.sidebarRenderTree = 'true'; wrapper.appendChild(body);
    if (collapsed || inDormantBlock) { for (const item of rows) appendItem(item, false, body); return; }
    const subs = new Map();
    for (const item of rows) { const sub = group.subOf?.get(item) || ''; if (!subs.has(sub)) subs.set(sub, []); subs.get(sub).push(item); }
    // 只有 2 个以上子文件夹里有「露出来」的会话时才列小标题（全休眠的子文件夹不单占一个标题；审查 agy P2）
    const shownSubs = effectiveDormantMode() === 'show' ? subs.size : [...subs.values()].filter(list => list.some(item => !(isDormantRow(item) && !isCurrentRow(item)))).length;
    if (shownSubs < 2) return appendRowsWithDormant(key, rows, body);
    // 子文件夹：组根本身的会话在前，其余按最近活动；休眠的统一收在组末尾一行
    const mode = effectiveDormantMode();
    const ordered = [...subs].sort(([a, x], [b, y]) => (a === '' ? -1 : b === '' ? 1 : Math.max(...y.map(groupActivityTime)) - Math.max(...x.map(groupActivityTime))));
    const dormAll = [];
    for (const [sub, list] of ordered) {
      const awake = mode === 'show' ? list : list.filter(item => !(isDormantRow(item) && !isCurrentRow(item)));
      if (mode !== 'show') dormAll.push(...list.filter(item => !awake.includes(item)));
      if (!awake.length) continue;
      if (sub) {
        const label = doc.createElement('div'); label.className = 'sidebar-auto-sub'; label.dataset.sidebarRenderKey = 'auto-sub:' + group.key + '/' + sub;
        label.textContent = sub; body.appendChild(label);
      }
      for (const item of awake) appendItem(item, false, body);
    }
    if (!dormAll.length || mode === 'hide') return;
    const open = expandedDormant.has(key);
    if (open) for (const item of dormAll) appendItem(item, false, body);
    body.appendChild(dormantFold(key, dormAll.length, open, dormAll.map(item => item.title || item.name || '')));
  }
  // 整组都休眠的组：合并到列表底部一行「已休眠的 N 组 · 名字…」，点开再列出来。
  function appendDormantGroups(groups) {
    const line = doc.createElement('button'); line.type = 'button'; line.className = 'sidebar-dormant-groups';
    line.dataset.sidebarRenderKey = 'dormant-groups'; line.dataset.sidebarControl = 'dormant-groups';
    line.setAttribute('aria-expanded', String(dormantGroupsOpen));
    const names = groups.map(group => group.name);
    line.innerHTML = dormantGroupsOpen ? '收起已休眠的 ' + groups.length + ' 组'
      : '<span class="sidebar-dormant-text">已休眠的 ' + groups.length + ' 组 · ' + escapeHtml(names.slice(0, 3).join('、') + (names.length > 3 ? ' …' : '')) + '</span><span class="sidebar-dormant-chev" aria-hidden="true">›</span>';
    line.title = names.join('、');
    line.addEventListener('click', event => {
      event.preventDefault(); event.stopPropagation();
      dormantGroupsOpen = !dormantGroupsOpen; renderSessionList();
    });
    renderTarget.appendChild(line);
    if (dormantGroupsOpen) for (const group of groups) appendAutoGroup(group, { inDormantBlock: true });
  }
  function showAutoGroupMenu(groupKey, x, y) {
    const group = latestAuto?.groups.get(groupKey);
    if (!group) return;
    const menuApi = s2 || require('./sidebar-s2');
    const sleepable = sleepCandidates(group);
    const shortRoot = group.root && group.root.length > 32 ? '…' + group.root.slice(-31) : (group.root || '');
    menuApi.showMiniMenu(doc, x, y, [
      ...(group.root && typeof options.newSessionInPath === 'function'
        ? [{ label: '在此目录新建会话', note: shortRoot, control: 'auto-group-new-session', onClick: () => options.newSessionInPath(group.root, group.name) }]
        : []),
      autoFocus === groupKey
        ? { label: '看全部', control: 'auto-group-focus-clear', onClick: () => setAutoFocus('') }
        : { label: '只看这组', control: 'auto-group-focus', onClick: () => setAutoFocus(groupKey) },
      ...(sidebarFolders && !sidebarFolders.error() ? [{ label: '转成目录', note: '以后手动管', control: 'auto-group-convert', onClick: () => void convertAutoGroup(groupKey) }] : []),
      { label: '休眠这组', note: sleepable.length ? sleepable.length + ' 个没在跑' : '没有可休眠的', disabled: !sleepable.length, control: 'auto-group-sleep',
        onClick: () => {
          // 点的时候再按最新一轮取一次候选，只休眠这些会话（不按路径重新挑，免得带上「专用」里同目录的会话；审查 P1-2）
          const keys = new Set((latestAuto?.sleepCandidates(groupKey) || []).map(autoEntityKey));
          if (keys.size) void archiveToday(item => keys.has(autoEntityKey(item)));
        } },
    ]);
  }
  // 手建目录右键菜单（#3561）：支持「在此目录新建会话」（自动带入该目录下最近使用的项目路径），同时保留休眠/改名/删除。
  function inferFolderWorkspace(items = []) {
    let bestPath = '', bestAt = -1;
    for (const item of items) {
      const p = item && (item._isMeeting ? item._meeting?.workspace : item.cwd);
      if (typeof p !== 'string' || !p.trim()) continue;
      const at = groupActivityTime(item);
      if (at >= bestAt) { bestAt = at; bestPath = p.trim(); }
    }
    return bestPath;
  }
  function showCustomFolderMenu(folder, items, hasToday, x, y) {
    if (!folder?.id) return;
    const menuApi = s2 || require('./sidebar-s2');
    const inferredPath = inferFolderWorkspace(items);
    const shortPath = inferredPath && inferredPath.length > 32 ? '…' + inferredPath.slice(-31) : inferredPath;
    menuApi.showMiniMenu(doc, x, y, [
      ...(typeof options.newSessionInFolder === 'function'
        ? [{ label: '在此目录新建会话', note: shortPath || '自动归入该目录', control: 'folder-new-session',
            onClick: () => options.newSessionInFolder(folder.id, inferredPath ? { path: inferredPath, name: folder.name } : null) }]
        : []),
      ...(hasToday ? [{ label: '休眠这组', control: 'folder-sleep', onClick: () => void archiveToday(folder.id) }] : []),
      { label: '重命名目录', control: 'folder-rename', onClick: () => void sidebarFolders.showRename(folder.id) },
      { label: '删除目录', control: 'folder-remove', onClick: () => {
        sidebarFolders.showRemove(folder.id, archivedFolderKeys()).catch(error => softNotice('删除目录失败：' + error.message));
      } },
    ]);
  }
  // 「转成目录」：放进同名手建目录（没有就新建），只搬点的时候仍在这个自动组里的会话；中途失败报成功几个、没成几个（审查 P0-2 / P1-4）。
  async function convertAutoGroup(groupKey) {
    const group = latestAuto?.groups.get(groupKey);
    if (!group || convertingAutoGroup) return; // 慢的时候连点两下不建两个目录
    convertingAutoGroup = true;
    let moved = 0;
    const failed = [];
    try {
      let folder = sidebarFolders.getState().folders.find(f => f.name === group.name);
      if (!folder) {
        const before = new Set(sidebarFolders.getState().folders.map(f => f.id));
        const state = await sidebarFolders.create(group.name);
        folder = state?.folders?.find(f => !before.has(f.id));
        if (!folder) throw new Error('目录没建成');
      }
      for (const item of group.items) {
        // 每搬一个前再核一次：用户刚拖进别的目录的、已不在这一组的不动
        if (sidebarFolders.folderOf(item) || latestAuto?.groupKeyOf(item) !== groupKey) continue;
        try { await sidebarFolders.assign(autoEntityKey(item), folder.id); moved++; }
        catch (error) { failed.push((item.title || item.id) + '：' + error.message); }
      }
      if (autoFocus === groupKey) setAutoFocus('');
      softNotice(failed.length
        ? `已把 ${moved} 个会话放进目录「${folder.name}」，${failed.length} 个没放进去（${failed.join('；')}），可再点一次「转成目录」补上。`
        : `已转成目录「${folder.name}」，${moved} 个会话已放进去；以后在目录里手动管理。`);
    } catch (error) { softNotice('转成目录失败：' + error.message + (moved ? `（已放进 ${moved} 个）` : '')); }
    finally { convertingAutoGroup = false; }
  }
  // 「专用」分组：外观沿用目录分组（同一套样式），默认折叠，展开状态记在本机偏好里。
  function appendGroupedSection(items) {
    const open = groupedOpen;
    const key = 'grouped';
    const wrapper = doc.createElement('div'); wrapper.className = 'sidebar-folder sidebar-grouped'; wrapper.dataset.sidebarFolder = key;
    wrapper.dataset.sidebarRenderKey = 'folder:' + key; wrapper.dataset.sidebarRenderTree = 'true'; renderTarget.appendChild(wrapper);
    const header = doc.createElement('div'); header.className = 'sidebar-folder-header'; header.dataset.sidebarRenderKey = 'folder-header:' + key;
    header.innerHTML = '<button type="button" class="sidebar-folder-toggle" data-folder-action="toggle" data-sidebar-control="folder:' + key + '" aria-expanded="' + open + '"><svg class="sidebar-folder-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg><span class="sidebar-folder-name">专用</span>' + (s2 ? s2.folderNoteB(items.map(x => s2StateFor(x, true)), { collapsed: !open, total: items.length, escapeHtml }) : '<span class="sidebar-folder-count">' + items.length + '</span>') + '</button>';
    header.addEventListener('click', event => {
      if (!event.target?.closest?.('[data-folder-action="toggle"]')) return;
      event.preventDefault(); event.stopPropagation();
      setGroupedOpen(!groupedOpen); renderSessionList(); // 节点会被原地复用，按当前状态取反，不用首次渲染时的值
    });
    wrapper.appendChild(header);
    if (!open) return;
    const body = doc.createElement('div'); body.className = 'sidebar-folder-body'; body.dataset.sidebarRenderKey = 'folder-body:' + key; body.dataset.sidebarRenderTree = 'true'; wrapper.appendChild(body);
    appendFolderRows(key, items, body);
  }
  // 群聊和负责人按全组最近一次活动排（成员刚回话，整组就排到前面）。
  function groupActivityTime(item) {
    const ids = item._isMeeting ? item._meeting?.subSessions || [] : teamTreeIds(item.id, sessionMap);
    let at = latestActivityTime(item);
    for (const id of ids) { const member = sessionMap.get(id); if (member) at = Math.max(at, latestActivityTime(member)); }
    return at;
  }
  function appendTimeBuckets(items) {
    const midnight = new Date(renderNow); midnight.setHours(0, 0, 0, 0);
    // 2026-12-10 Opus B：按日历分「今天 / 昨天 / 本周 / 更早」（本周从周一算起）。
    const yesterday = midnight.getTime() - 86400000;
    const weekStart = midnight.getTime() - ((midnight.getDay() + 6) % 7) * 86400000;
    const bucketOf = at => at >= midnight.getTime() ? '今天' : at >= yesterday ? '昨天' : at >= weekStart ? '本周' : '更早';
    const timeline = items.map(item => ({ item, at: groupActivityTime(item) })).sort((x, y) => y.at - x.at);
    let last = null;
    for (const { item, at } of timeline) {
      const bucket = bucketOf(at);
      if (bucket !== last) {
        const h = doc.createElement('div');
        h.className = 'session-time-group-header sidebar-time-bucket';
        h.dataset.sidebarRenderKey = 'time-group:' + bucket;
        h.textContent = bucket;
        renderTarget.appendChild(h);
        last = bucket;
      }
      appendItem(item);
    }
  }
  function appendFeatureSection() {
    const bg = doc.createElement('div'); bg.className = 'sidebar-bg-section';
    bg.dataset.sidebarRenderKey = 'bg-section'; bg.dataset.sidebarRenderTree = 'true';
    renderTarget.appendChild(bg);
    if (resident) { const title = backgroundTasks.residentTitle(resident); appendItem(title === resident.title ? resident : { ...resident, title }, false, bg); }
    else {
      const row = doc.createElement('div');
      row.className = 'session-item slim resident-placeholder';
      row.dataset.sidebarRenderKey = 'resident-placeholder';
      row.tabIndex = 0;
      row.innerHTML = '<span class="sl-title">公司助理</span><span class="sl-time">点击打开</span>';
      row.title = '打开公司助理会话（没开着就恢复或新开一个）';
      row.addEventListener('click', () => {
        // 恢复或新开要几秒：先给可见变化，打开后列表重画会换成真正的会话行
        const time = row.querySelector?.('.sl-time'); if (time) time.textContent = '打开中…';
        void doc.defaultView?.__companyAssistantOpenSession?.();
      });
      bg.appendChild(row);
    }
    const cap = doc.createElement('div'); cap.className = 'sidebar-feature-cap'; cap.dataset.sidebarRenderKey = 'feature-cap';
    cap.innerHTML = '<span>功能会话</span><span class="sec-count">' + feature.items.length + '</span>'
      + (feature.running.length ? '<span class="sidebar-feature-run"><i class="sidebar-need-dot run"></i>' + feature.running.length + ' 个运行中</span>' : '');
    bg.appendChild(cap);
    if (!feature.items.length) {
      const note = doc.createElement('p'); note.className = 'sidebar-feature-note'; note.dataset.sidebarRenderKey = 'feature-empty';
      note.textContent = '其他功能走卡片或终端时，会话会出现在这里。';
      bg.appendChild(note);
      return;
    }
    const page = backgroundTasks.featurePage(feature.items, featurePageIndex);
    featurePageIndex = page.page;
    for (const item of page.rows) {
      const title = backgroundTasks.featureTitle(item, { isTeamMember: featureIsMember });
      // 这一页是平铺列表（成员也各占一行）：不再把负责人展开成分组，否则第 3 层会重复出现、挤破一屏。
      appendItem(title === item.title ? item : { ...item, title }, false, bg, true);
    }
    if (page.pages > 1) {
      const pager = doc.createElement('div'); pager.className = 'sidebar-feature-pager'; pager.dataset.sidebarRenderKey = 'feature-pager';
      pager.innerHTML = '<button type="button" data-feature-page="-1"' + (page.page ? '' : ' disabled') + ' aria-label="' + '上一页' + '">‹</button>'
        + '<span>' + (page.page + 1) + ' / ' + page.pages + '</span>'
        + '<button type="button" data-feature-page="1"' + (page.page < page.pages - 1 ? '' : ' disabled') + ' aria-label="' + '下一页' + '">›</button>';
      pager.addEventListener('click', event => {
        const b = event.target?.closest?.('[data-feature-page]');
        if (!b || b.disabled) return;
        event.preventDefault(); event.stopPropagation();
        featurePageIndex += Number(b.dataset.featurePage) || 0;
        renderSessionList();
      });
      bg.appendChild(pager);
    }
  }
  // 会话页签上的「会话 N」（现状 P12：只数顶层，写 10 实际 16）：S2 把负责人成员、群聊成员都算上，每个会话只算一次。
  function s2CountSessions(items) {
    const seen = new Set();
    const teamUi = typeof window !== 'undefined' ? window.__teamUi : null;
    const walk = (id, depth) => {
      if (!id || seen.has(id) || !sessionMap.has(id)) return;
      seen.add(id);
      if (teamUi && depth < 3) for (const mid of teamUi.membersOf(id, sessionMap, getMeetings())) walk(mid, depth + 1);
    };
    for (const item of items) {
      if (item._isMeeting) for (const id of item._meeting?.subSessions || []) walk(id, 1);
      else walk(item.id, 0);
    }
    return seen.size;
  }
  function appendV3Body() {
    const lanes = require('./home-workbench').buildHomeSnapshot({ sessions: sessionMap, meetings: getMeetings(), now: renderNow, lanesOnly: true }).lanes;
    const listed = [...sections.failed, ...sections.active, ...sections.today];
    // 它们照常列在下面的会话里。
    const sideIds = new Set(listed.filter(isSideSession).map(item => item.id));
    const laneWaitIds = new Set(lanes.waiting.map(item => item.id).filter(id => !sideIds.has(id)));
    const runningCount = lanes.running.length;
    const waiting = listed.filter(item => laneWaitIds.has(item.id));
    // S2：「等你处理」并进顶部计数条的「等你」格（点一下只看这一类，Ctrl+J 逐个跳），会话照常留在自己的目录里。
    const waitIds = s2 ? new Set() : laneWaitIds;
    const subTaskCount = lanes.running.filter(item => item.subTask).length;
    const runTitle = '在跑一览：在等你、卡住嫌疑、运行中、刚完成的会话' + (subTaskCount ? `\n运行中含 ${subTaskCount} 个子任务（组队成员等不在侧栏列出的会话）` : '');
    if (!s2) {
      const need = doc.createElement('div');
      need.className = 'sidebar-need' + (waiting.length ? '' : ' is-empty');
      need.dataset.sidebarRenderKey = 'need'; need.dataset.sidebarRenderTree = 'true';
      const run = '<button type="button" class="sidebar-need-run" data-need-action="running" title="' + runTitle + '">'
        + (runningCount ? '<i class="sidebar-need-dot run"></i>' : '') + '运行中 ' + runningCount + ' ›</button>';
      const cap = doc.createElement('div'); cap.className = 'sidebar-need-cap'; cap.dataset.sidebarRenderKey = 'need-cap';
      cap.innerHTML = waiting.length ? '<i class="sidebar-need-dot wait"></i><b>' + `等你处理 ${waiting.length}` + '</b>' + run : '<span>没有等你处理的事</span>' + run;
      need.appendChild(cap);
      const NEED_ROWS = 4;
      for (const item of waiting.slice(0, NEED_ROWS)) appendItem(item, false, need);
      if (waiting.length > NEED_ROWS) {
        const more = doc.createElement('button'); more.type = 'button'; more.className = 'sidebar-need-more'; more.dataset.needAction = 'running';
        more.dataset.sidebarRenderKey = 'need-more'; more.textContent = `还有 ${waiting.length - NEED_ROWS} 个 · Ctrl+J 逐个跳`; need.appendChild(more);
      }
      need.addEventListener('click', event => {
        if (!event.target?.closest?.('[data-need-action="running"]')) return;
        event.preventDefault(); event.stopPropagation();
        doc.getElementById?.('btn-running-overview')?.click();
      });
      renderTarget.appendChild(need);
    }
    // 「助理」页签（2026-12-06 改版）：第一行公司助理，下面列各功能走卡片或终端时开的会话，行样式同普通会话、点开就是那个会话。
    // 外面包一层 .sidebar-bg-section，由 sidebar-v3.css 只在助理页签显示；助理页签没开时，后台任务照旧显示在会话页。
    const bgLabel = background.running.length ? `后台任务 · ${background.running.length} 个运行中` : '后台任务';
    if (feature) appendFeatureSection();
    else if (background.items.length) appendSecHeader(bgLabel, background.items, 'sec-background');
    options.onBackgroundSummary?.(feature
      ? { total: feature.items.length, running: feature.running.length, inAssistant: true }
      : { total: background.items.length, running: background.running.length, inAssistant: false });
    // 等你处理的会话只在上面的块里出现一次；没在跑的置顶会话排在目录上方，带图钉。
    // S2：在跑、等你、出错的置顶会话也归进「置顶」组（原版只从 today 里挑，S2 审查 P2-2）。
    const pinnedRows = (s2 ? listed : sections.today).filter(item => item.pinned && !waitIds.has(item.id));
    // S2：置顶是列表里的第一组，画在工具行（目录 | 时间）下面；原版照旧在工具行上面。
    let pinnedDrawn = false;
    const drawPinned = () => {
      if (pinnedDrawn) return; pinnedDrawn = true;
      if (s2 && pinnedRows.length) {
        const head = doc.createElement('div'); head.className = 's2-sec-head'; head.dataset.sidebarRenderKey = 's2-pinned-head';
        head.innerHTML = '<span class="s2-sec-name">置顶</span><span class="s2-sec-count">' + pinnedRows.length + '</span>';
        renderTarget.appendChild(head);
      }
      for (const item of pinnedRows) appendItem(item);
    };
    if (!(s2 && sidebarFolders)) drawPinned();
    const pinnedIds = new Set(pinnedRows.map(item => item.id));
    const pinnedAndWaiting = listed.filter(item => !waitIds.has(item.id) && !pinnedIds.has(item.id));
    // 「专用」分组（2026-12-03）：这类会话默认收进最下面一个可折叠分组，不和日常会话混在一起；置顶的照旧在上面。
    // 用户自己拖进某个目录的照旧留在那个目录里。
    let s2DropZone = null; // Opus B：「拖到这里新建目录」落点，画在列表最后
    const grouped = sideMode ? pinnedAndWaiting.filter(item => isSideSession(item) && !sidebarFolders?.folderOf(item)) : [];
    const groupedIds = new Set(grouped.map(item => item.id));
    const rest = pinnedAndWaiting.filter(item => !groupedIds.has(item.id));
    if (!sidebarFolders) for (const item of rest) appendItem(item);
    else {
      noticeRestoredFromDeletedFolder();
      const DETAILS_LABEL = '详细信息', DETAILS_TIP = '详细信息：会话行下显示模型、上下文与用量（再点收起；用量可在「设置 → 会话与文件 → 输入与会话」里隐藏）';
      const NEW_FOLDER_LABEL = '新建目录', NEW_FOLDER_TIP = '新建目录；也可以把会话拖到这里，建好后直接放进去';
      const FOLDER_SLEEP = '休眠', FOLDER_SLEEP_TIP = '把这个目录里当前没在跑的会话休眠以释放内存（记录仍留在列表里）';
      const controls = doc.createElement('div'); controls.className = 'sidebar-folder-tools'; controls.dataset.sidebarRenderKey = 'folder-tools';
      const byTime = groupMode === 'time';
      const modeBtn = (mode, label, tip) => '<button type="button" data-sidebar-group-mode="' + mode + '" data-sidebar-control="group-mode:' + mode + '" aria-pressed="' + (groupMode === mode) + '" title="' + tip + '">' + label + '</button>';
      // S2（2026-12-10 极简）：排列方式、详细信息、全部已读、图例收进「⋯」菜单；「一览」只在有会话在跑时露出；
      // 新建目录图标留在外面（它也是拖放落点：把会话拖上去就建目录并放进去）。
      if (s2) { controls.className += ' s2-tools'; s2HasUnread = !!markAllSessionsRead && visible.some(item => classify(item).unread); }
      // Opus B：页签行在就把「目录｜时间」和「⋯」画到页签行右侧（每轮渲染开头已同步）；列表里只留拖动时才浮出的「新建目录」落点。
      const segHost = s2 ? paintS2SegTools(groupMode) : null;
      if (segHost) controls.className += ' s2-tools-moved';
      // 空未分类不占行；复用原拖放区，拖回时不挪动任何会话。
      const returnSlot = byTime ? '' : '<span data-folder-return>未分类</span>';
      controls.innerHTML = segHost ? '<span class="sidebar-folder-tools-r">' + returnSlot
        + (byTime ? '' : '<button type="button" class="sidebar-icon-btn" data-folder-create aria-label="' + NEW_FOLDER_LABEL + '" title="' + NEW_FOLDER_TIP + '"' + (sidebarFolders.error() ? ' disabled' : '') + '><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4.5h4l1.2 1.3H14V12.5H2zM8 7.5v3M6.5 9h3"/></svg><span>拖到这里新建目录</span></button>')
        + '</span>'
        : s2 ? returnSlot + '<span class="sidebar-folder-tools-r">'
        + (runningCount ? '<button type="button" class="s2-link" data-s2-tool="board" data-sidebar-control="s2-board" title="' + escapeHtml(runTitle) + '">' + '一览' + ' <b>' + runningCount + '</b></button>' : '')
        + (byTime ? '' : '<button type="button" class="sidebar-icon-btn" data-folder-create aria-label="' + NEW_FOLDER_LABEL + '" title="' + NEW_FOLDER_TIP + '"' + (sidebarFolders.error() ? ' disabled' : '') + '><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4.5h4l1.2 1.3H14V12.5H2zM8 7.5v3M6.5 9h3"/></svg></button>')
        + '<button type="button" class="sidebar-icon-btn s2-more" data-s2-tool="more" data-sidebar-control="s2-more" aria-haspopup="menu" aria-label="更多" title="排列方式、图标显示、详细信息、在跑一览、全部已读、置顶管理、一键归档、图例"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.5" cy="8" r="1.2"/></svg></button>'
        + '</span>'
        : '<span class="sidebar-group-mode" role="group" aria-label="会话排列方式">'
        + modeBtn('folder', '目录', '按目录分组排列会话') + modeBtn('time', '时间', SEG_TIME_TIP) + returnSlot + '</span>'
        + '<span class="sidebar-folder-tools-r">'
        + '<button type="button" class="sidebar-icon-btn" data-sidebar-control="details" aria-pressed="' + detailsEnabled + '" aria-label="' + DETAILS_LABEL + '" title="' + DETAILS_TIP + '"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4h10M3 8h10M3 12h6"/></svg></button>'
        + (byTime ? '' : '<button type="button" class="sidebar-icon-btn" data-folder-create aria-label="' + NEW_FOLDER_LABEL + '" title="' + NEW_FOLDER_TIP + '"' + (sidebarFolders.error() ? ' disabled' : '') + '><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4.5h4l1.2 1.3H14V12.5H2zM8 7.5v3M6.5 9h3"/></svg></button>')
        + '</span>';
      controls.addEventListener('click', event => {
        const mode = event.target?.closest?.('[data-sidebar-group-mode]')?.dataset.sidebarGroupMode;
        if (mode) {
          event.preventDefault(); event.stopPropagation();
          if (mode !== groupMode) { groupMode = mode; savePreference(GROUP_MODE_KEY, mode); renderSessionList(); }
        } else if (event.target?.closest?.('[data-folder-create]') && !sidebarFolders.error()) void sidebarFolders.showCreate();
        else if (event.target?.closest?.('[data-sidebar-control="details"]')) detailsButton?.click();
        else if (event.target?.closest?.('[data-s2-tool="board"]')) doc.getElementById?.('btn-running-overview')?.click();
        else if (event.target?.closest?.('[data-s2-tool="read"]')) markAllSessionsRead?.();
        else if (event.target?.closest?.('[data-s2-tool="legend"]')) { const r = event.target.closest('[data-s2-tool="legend"]').getBoundingClientRect(); s2.showLegend(doc, r.left - 160, r.bottom + 4); }
        else if (event.target?.closest?.('[data-s2-tool="more"]')) {
          event.preventDefault(); event.stopPropagation();
          s2ToolAction?.('more', event.target.closest('[data-s2-tool="more"]').getBoundingClientRect());
        }
      });
      if (s2) s2ToolAction = (action, r) => {
        // 胶囊筛选开着时点「目录｜时间」：先回到全部再切排列，免得按钮高亮了列表却还是筛选态（审查 P1-7）。
        const setMode = mode => { const filtered = !!radarFilter; radarFilter = null; if (mode !== groupMode) { groupMode = mode; savePreference(GROUP_MODE_KEY, mode); } void filtered; renderSessionList(); };
        if (String(action).startsWith('mode:')) return setMode(String(action).slice(5));
        if (action !== 'more') return;
        const inSeg = !!s2SegHost();
        const hasUnread = s2HasUnread;
        s2.showMiniMenu(doc, r.right - 210, r.bottom + 4, [
          ...(inSeg ? [] : [{ group: '排列方式' },
            { label: '按目录排列', checked: groupMode === 'folder', control: 'group-mode:folder', onClick: () => setMode('folder') },
            { label: '按时间排列', checked: groupMode === 'time', control: 'group-mode:time', onClick: () => setMode('time') }]),
          ...(inSeg && groupMode !== 'time' && !sidebarFolders.error() ? [{ label: '新建目录', control: 'folder-create', onClick: () => void sidebarFolders.showCreate() }] : []),
          // 自动归组（2026-12-18 方案 A）：只在「目录」排列下出现；休眠显示方式对手建目录和自动组都生效。
          ...(groupMode !== 'time' ? [
            { label: '按工作目录自动归拢', checked: autoGroupOn, control: 'auto-group', onClick: () => { autoGroupOn = !autoGroupOn; savePreference(AUTO_GROUP_KEY, autoGroupOn ? 'on' : 'off'); renderSessionList(); } },
            { group: '已休眠的会话' },
            ...[['collapse', '收起成一行'], ['show', '照常显示'], ['hide', '隐藏']].map(([mode, label]) => ({ label, checked: dormantMode === mode, control: 'dormant-mode:' + mode,
              onClick: () => { dormantMode = mode; savePreference(DORMANT_MODE_KEY, mode); renderSessionList(); } })),
          ] : []),
          { group: '图标显示' },
          ...[[false, '按模型'], [true, '按 Agent']].map(([agent, label]) => ({ label, checked: _iconByAgent === agent, control: 'icon-mode:' + (agent ? 'agent' : 'model'),
            onClick: () => { _iconByAgent = agent; savePreference(ICON_MODE_KEY, agent ? 'agent' : 'model'); renderSessionList(); refreshChatAvatars(); } })),
          { group: '查看' },
          { label: '详细信息', checked: !!detailsEnabled, control: 'details', onClick: () => detailsButton?.click() },
          { label: '在跑一览', control: 's2-board', onClick: () => doc.getElementById?.('btn-running-overview')?.click() },
          ...(hasUnread ? [{ label: '全部已读', control: 's2-read', onClick: () => markAllSessionsRead?.() }] : []),
          { label: '置顶管理', control: 's2-pinned', onClick: () => openSearch({ scope: 'pinned' }) },
          { label: '多选管理', control: 's2-batch-select', onClick: () => s2Ui?.enterSelectMode?.() },
          // 一键归档：页脚只留「归档 · 最近删除」，原「一键归档」按钮节点还在（隐藏），从这里点它，预览确认流程不变。
          ...(quickArchive() ? [{ label: '一键归档', control: 's2-quick-archive', onClick: () => quickArchive()?.click() }] : []),
          { label: '图例', control: 's2-legend', onClick: () => s2.showLegend(doc, r.right - 300, r.bottom + 4) },
        ]);
      };
      function quickArchive() { const h = typeof options.getArchiveHost === 'function' ? options.getArchiveHost() : null; return h?.querySelector?.('.session-archive-quick') || null; }
      if (segHost) { s2DropZone = controls; controls.dataset.sidebarRenderKey = 'folder-dropzone'; } else renderTarget.appendChild(controls);
      drawPinned();
      if (byTime) appendTimeBuckets(rest);
      else if (sidebarFolders.error()) {
        const warning = doc.createElement('div'); warning.className = 'sidebar-folder-error'; warning.dataset.sidebarRenderKey = 'folder-error';
        warning.innerHTML = '<span role="alert">' + escapeHtml(sidebarFolders.error()) + '</span><button type="button">重新读取</button>';
        warning.addEventListener('click', event => { if (event.target?.closest?.('button')) void sidebarFolders.refresh(); }); renderTarget.appendChild(warning);
      }
      // 自动归组（2026-12-18 方案 A）：未分类的会话按工作目录成组；直接开在工作根、没有工作目录的照旧列在最上面。
      const autoOn = !byTime && autoGroupActive() && !sidebarFolders.error();
      const autoGroups = new Map(), topUnclassified = [];
      const autoKeyOf = item => sidebarFolders.folderOf(item) ? '' : autoGrouper.groupOf(item._isMeeting ? item._meeting?.workspace : item.cwd)?.key || '';
      if (autoOn) {
        loadAutoGroupSources();
        for (const item of rest) {
          if (sidebarFolders.folderOf(item)) continue;
          const g = autoGrouper.groupOf(item._isMeeting ? item._meeting?.workspace : item.cwd);
          if (!g) { topUnclassified.push(item); continue; }
          let group = autoGroups.get(g.key);
          if (!group) autoGroups.set(g.key, group = { key: g.key, name: g.name, root: g.root, items: [], subOf: new Map() });
          group.items.push(item); group.subOf.set(item, g.sub || '');
        }
      }
      latestAuto = autoOn ? { groups: autoGroups, showMenu: showAutoGroupMenu, groupKeyOf: autoKeyOf,
        sleepCandidates: key => { const group = autoGroups.get(key); return group ? sleepCandidates(group) : []; } } : null;
      // 「只看这组」：组还在就只列这一组，顶上一行可回到全部。
      // 组暂时不在（启动时项目库还没读到）就照常列全部、设置保留；读完了还不在、或当前打开的会话不在这组（搜索 / 新建跳过去的），就回到全部（审查 P0-1、P2）。
      let focusGroup = autoOn && autoFocus ? autoGroups.get(autoFocus) : null;
      const activeNow = activeRowKey(), activeSwitched = activeNow !== autoFocusActive;
      if (autoOn && autoFocus && ((!focusGroup && autoSourcesSettled) || (focusGroup && activeSwitched && rest.some(item => isCurrentRow(item) && !focusGroup.items.includes(item))))) {
        focusGroup = null; autoFocus = ''; savePreference(AUTO_FOCUS_KEY, '');
      }
      // 只在真的按这组画时记下当前会话：在「时间」视图里换了会话，回到「目录」仍认得出是换过（第 3 轮核对）
      if (focusGroup) autoFocusActive = activeNow;
      if (focusGroup) {
        const bar = doc.createElement('div'); bar.className = 'sidebar-auto-focus'; bar.dataset.sidebarRenderKey = 'auto-focus';
        bar.innerHTML = '<span>只看 <b>' + escapeHtml(focusGroup.name) + '</b></span><button type="button" data-sidebar-control="auto-group-focus-clear">看全部</button>';
        bar.addEventListener('click', event => { if (!event.target?.closest?.('button')) return; event.preventDefault(); event.stopPropagation(); setAutoFocus(''); });
        renderTarget.appendChild(bar);
        appendAutoGroup(focusGroup);
      }
      if (!byTime && !focusGroup) for (const folder of sidebarFolders.folders()) {
        const key = folder.id || 'unclassified', collapsed = sidebarFolders.isCollapsed(folder.id);
        const items = !folder.id && autoOn ? topUnclassified : rest.filter(item => sidebarFolders.folderOf(item) === folder.id);
        // 未分类空着就不占一行；自己建的目录空着也留着，好往里拖会话。
        if (!folder.id && !items.length) continue;
        const hasToday = sections.today.some(item => sidebarFolders.folderOf(item) === folder.id && !item.pinned);
        const wrapper = doc.createElement('div'); wrapper.className = 'sidebar-folder' + (folder.id ? '' : ' is-unclassified'); wrapper.dataset.sidebarFolder = key;
        wrapper.dataset.sidebarRenderKey = 'folder:' + key; wrapper.dataset.sidebarRenderTree = 'true'; renderTarget.appendChild(wrapper);
        // 未分类不写名字、不占标题行（2026-11-29）：会话直接列在目录最上面，整块仍可作为拖放目标（拖回未分类）。
        if (!folder.id) {
          const body = doc.createElement('div'); body.className = 'sidebar-folder-body'; body.dataset.sidebarRenderKey = 'folder-body:' + key; body.dataset.sidebarRenderTree = 'true'; wrapper.appendChild(body);
          appendRowsWithDormant(key, items, body);
          continue;
        }
        // 目录名用系统原生提示（data-no-hub-tip）：Hub 悬停卡浮在名字右侧，会盖住同一行的「＋ / 改名 / 删除」（#1824 实测）。
        const header = doc.createElement('div'); header.className = 'sidebar-folder-header'; header.dataset.sidebarRenderKey = 'folder-header:' + key;
        header.innerHTML = '<button type="button" class="sidebar-folder-toggle" data-folder-action="toggle" data-sidebar-control="folder:' + escapeHtml(key) + '" aria-expanded="' + !collapsed + '" title="' + escapeHtml(folder.name) + '" data-no-hub-tip><svg class="sidebar-folder-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg><span class="sidebar-folder-name">' + escapeHtml(folder.name) + '</span>' + (s2 ? '' : '<span class="sidebar-folder-count">' + items.length + '</span>') + '</button>'
          + (hasToday ? '<button type="button" class="sidebar-folder-action" data-folder-action="archive" title="' + FOLDER_SLEEP_TIP + '" aria-label="' + escapeHtml(`休眠目录 ${folder.name} 里的会话`) + '">' + FOLDER_SLEEP + '</button>' : '')
          + (folder.id && options.newSessionInFolder ? '<button type="button" class="sidebar-folder-action sidebar-folder-new" data-folder-action="new-session" title="' + FOLDER_NEW_TIP + '" aria-label="' + escapeHtml(`在目录 ${folder.name} 新建会话`) + '">＋</button>' : '')
          + (folder.id ? '<button type="button" class="sidebar-folder-action" data-folder-action="rename" title="重命名目录" aria-label="重命名目录 ' + escapeHtml(folder.name) + '">改名</button><button type="button" class="sidebar-folder-action" data-folder-action="remove" title="删除目录，里面的条目回未分类" aria-label="删除目录 ' + escapeHtml(folder.name) + '">删除</button>' : '');
        header.addEventListener('click', event => {
          const action = event.target?.closest?.('[data-folder-action]')?.dataset.folderAction;
          if (!action) return; event.preventDefault(); event.stopPropagation();
          if (action === 'toggle') sidebarFolders.toggle(folder.id);
          else if (action === 'archive') void archiveToday(folder.id);
          else if (action === 'new-session') options.newSessionInFolder?.(folder.id);
          else if (action === 'rename') void sidebarFolders.showRename(folder.id);
          else if (action === 'remove') sidebarFolders.showRemove(folder.id, archivedFolderKeys()).catch(error => {
            softNotice('删除目录失败：' + error.message);
          });
        });
        header.addEventListener('contextmenu', event => {
          event.preventDefault(); event.stopPropagation();
          showCustomFolderMenu(folder, items, hasToday, event.clientX, event.clientY);
        });
        wrapper.appendChild(header);
        if (s2 && items.length) {
          const teamUi = typeof window !== 'undefined' ? window.__teamUi : null;
          const members = items.flatMap(item => item._isMeeting ? (item._meeting?.subSessions || []).map(id => sessionMap.get(id)).filter(Boolean)
            : [item, ...(teamUi ? s2Subtree(item.id, teamUi) : [])]);
          // Opus B：目录头不写裸条数，只在有例外时写「1 个出错」，收起后写「共 N 个」。
          const note = s2.folderNoteB(members.map(m => s2StateFor(m, true)), { collapsed, total: items.length, escapeHtml });
          if (note) header.querySelector('.sidebar-folder-toggle')?.insertAdjacentHTML('beforeend', note);
        }
        if (!collapsed && items.length) {
          const body = doc.createElement('div'); body.className = 'sidebar-folder-body'; body.dataset.sidebarRenderKey = 'folder-body:' + key; body.dataset.sidebarRenderTree = 'true'; wrapper.appendChild(body);
          appendRowsWithDormant(key, items, body);
        }
      }
      // 自动组排在手建目录后面，按组里最近一次活动排；整组都休眠的合并到底部一行（「照常显示」时照常排，「隐藏」时不列）。
      if (autoOn && !focusGroup && autoGroups.size) {
        const groups = [...autoGroups.values()].map(group => ({ group, at: autoGroupActivity(group) })).sort((a, b) => b.at - a.at).map(x => x.group);
        const allDormant = group => group.items.every(item => isDormantRow(item) && !isCurrentRow(item));
        const sleeping = effectiveDormantMode() === 'show' ? [] : groups.filter(allDormant);
        for (const group of groups) if (!sleeping.includes(group)) appendAutoGroup(group);
        if (sleeping.length && effectiveDormantMode() === 'collapse') appendDormantGroups(sleeping);
      }
    }
    if (grouped.length) appendGroupedSection(grouped);
    // Opus B：「拖到这里新建目录」落点挪到列表最后、吸在可视区底部，拖动时浮出来也不会盖住上面的目录。
    if (s2DropZone) renderTarget.appendChild(s2DropZone);
    if (!listed.length && !background.items.length) {
      const empty = doc.createElement('div'); empty.className = 'sidebar-v3-empty'; empty.dataset.sidebarRenderKey = 'v3-empty';
      empty.textContent = '还没有会话。点上面的「＋ 新建会话」开始，会话会按目录归在这里。'; renderTarget.appendChild(empty);
    }
    if (!(s2 && sidebarFolders) && markAllSessionsRead && visible.some(item => classify(item).unread)) {
      const read = doc.createElement('button'); read.type = 'button'; read.className = 'sidebar-mark-read';
      read.textContent = '全部已读'; read.addEventListener('click', markAllSessionsRead); renderTarget.appendChild(read);
      read.dataset.sidebarRenderKey = 'mark-all-read';
    }
    const host = typeof options.getArchiveHost === 'function' ? options.getArchiveHost() : null;
    if (s2 && host) s2ArrangeFooter();
    if (host) {
      let archive = host.querySelector?.('.session-archive-entry');
      if (!archive) {
        archive = doc.createElement('button'); archive.type = 'button'; archive.className = 'session-archive-entry';
        archive.addEventListener('click', () => openSearch({ scope: 'dormant' }));
        host.appendChild(archive);
      }
      const html = '<svg class="sidebar-archive-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16v4H4zM5 10v9h14v-9M10 14h4"/></svg><span>' + (sidebarArchive ? '查看归档' : '全部目录归档') + '</span><i class="sidebar-tip" title="' + (sidebarArchive ? '收进归档的会话不在上面的列表里，统一到这里查看' : '较早的会话不在上面的列表里，统一到这里查看') + '">i</i><span class="archive-count">' + sections.archiveCount + '</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';
      // Opus B：页脚里只写「归档」两个字，条数放悬停（一键归档挪进「⋯」菜单）。
      const s2Html = '<span>归档</span>';
      if (s2) archive.title = sidebarArchive ? `查看归档：${sections.archiveCount} 个` : `全部目录归档：${sections.archiveCount} 个`;
      if (archive.innerHTML !== (s2 ? s2Html : html)) archive.innerHTML = s2 ? s2Html : html;
      // 手动归档（主干 2026-11-28）：底部入口旁放「一键归档」，按时长和准则归，先预览再确认
      let quick = host.querySelector?.('.session-archive-quick');
      if (sidebarArchive && !quick) {
        quick = doc.createElement('button'); quick.type = 'button'; quick.className = 'session-archive-quick';
        quick.title = '按「多久没动」和准则把会话收进归档，先看预览再确认';
        quick.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16v3H4z"/><path d="M5.5 10v8.5h13V10"/><path d="M10 13.5h4"/></svg><span>一键归档</span>';
        quick.addEventListener('click', () => { void openArchiveDialog(); });
        host.appendChild(quick);
      } else if (!sidebarArchive && quick) quick.remove();
    }
    options.onSidebarSummary?.({ sessions: s2 ? s2CountSessions(listed) : listed.length, waiting: waiting.length, running: runningCount });
  }
  if (radarHits) {
    const h = doc.createElement('div');
    h.className = 'session-time-group-header sidebar-radar-filter-head';
    h.dataset.sidebarRenderKey = 'radar-filter:' + radarFilter;
    h.innerHTML = `<span>只看「${escapeHtml(sidebarRadar.radarLabel(radarFilter))}」· ${radarHits.length} 个</span><button type="button" class="sidebar-radar-clear" data-radar-clear="1" title="回到全部会话">看全部</button>`;
    renderTarget.appendChild(h);
    for (const item of radarHits) appendItem(item, false, renderTarget, true);
    if (!radarHits.length) {
      const empty = doc.createElement('div');
      empty.className = 'sidebar-empty-hint';
      empty.dataset.sidebarRenderKey = 'radar-empty';
      empty.textContent = '现在没有这类会话';
      renderTarget.appendChild(empty);
    }
  } else if (layoutV3) appendV3Body();
  else {
  // 「助理」一栏：常驻最上面，不受筛选影响；会话还没打开时放一行「点击打开」。
  if (assistantOn) {
    const h = doc.createElement('div');
    h.className = 'session-sec-header sec-resident';
    h.dataset.sidebarRenderKey = 'section:sec-resident';
    h.innerHTML = '<span>助理</span><span class="sec-rule"></span>';
    renderTarget.appendChild(h);
    if (resident) appendItem(resident);
    else {
      const row = doc.createElement('div');
      row.className = 'session-item slim resident-placeholder';
      row.dataset.sidebarRenderKey = 'resident-placeholder';
      row.tabIndex = 0;
      row.innerHTML = '<span class="sl-title">公司助理</span><span class="sl-time">点击打开</span>';
      row.title = '打开公司助理的 CodeAgent 会话（没开着就恢复或新开一个）';
      row.addEventListener('click', () => { void doc.defaultView?.__companyAssistantOpenSession?.(); });
      renderTarget.appendChild(row);
    }
  }
  if (background.items.length) appendSecHeader(background.running.length ? `后台任务 · ${background.running.length} 个运行中` : '后台任务', background.items, 'sec-background');
  function appendSections(parts, target = renderTarget, scope = '', folderId = undefined) {
    if (parts.failed.length) appendSecHeader('异常', parts.failed, 'sec-failed', '', null, target, scope);
    if (parts.active.length) appendSecHeader('活跃', parts.active, 'sec-active', '', null, target, scope);
    if (parts.today.length || !scope) appendSecHeader(pinnedOnly ? '置顶' : sidebarArchive ? '会话' : recentDays === 3 ? '3 天内' : '今天', parts.today, 'sec-today', !pinnedOnly && parts.today.length ? '休眠' : '', () => archiveToday(folderId), target, scope);
  }
  if (!sidebarFolders) appendSections(sections);
  else {
    noticeRestoredFromDeletedFolder();
    const controls = doc.createElement('div'); controls.className = 'sidebar-folder-tools'; controls.dataset.sidebarRenderKey = 'folder-tools';
    controls.innerHTML = '<span>目录</span><button type="button" data-folder-create aria-label="新建目录" title="新建目录；也可以把会话拖到这里，建好后直接放进去"' + (sidebarFolders.error() ? ' disabled' : '') + '>＋ 新建目录</button>';
    controls.addEventListener('click', event => {
      if (event.target?.closest?.('[data-folder-create]') && !sidebarFolders.error()) void sidebarFolders.showCreate();
    });
    renderTarget.appendChild(controls);
    if (sidebarFolders.error()) {
      const warning = doc.createElement('div'); warning.className = 'sidebar-folder-error'; warning.dataset.sidebarRenderKey = 'folder-error';
      warning.innerHTML = '<span role="alert">' + escapeHtml(sidebarFolders.error()) + '</span><button type="button">重新读取</button>';
      warning.addEventListener('click', event => { if (event.target?.closest?.('button')) void sidebarFolders.refresh(); }); renderTarget.appendChild(warning);
    }
    for (const folder of sidebarFolders.folders()) {
      const key = folder.id || 'unclassified', collapsed = sidebarFolders.isCollapsed(folder.id);
      const parts = Object.fromEntries(['failed', 'active', 'today', 'archive'].map(section => [section, sections[section].filter(item => sidebarFolders.folderOf(item) === folder.id)]));
      const count = parts.failed.length + parts.active.length + parts.today.length + parts.archive.length;
      const wrapper = doc.createElement('div'); wrapper.className = 'sidebar-folder'; wrapper.dataset.sidebarFolder = key;
      wrapper.dataset.sidebarRenderKey = 'folder:' + key; wrapper.dataset.sidebarRenderTree = 'true'; renderTarget.appendChild(wrapper);
      const header = doc.createElement('div'); header.className = 'sidebar-folder-header'; header.dataset.sidebarRenderKey = 'folder-header:' + key;
      header.innerHTML = '<button type="button" class="sidebar-folder-toggle" data-folder-action="toggle" data-sidebar-control="folder:' + escapeHtml(key) + '" aria-expanded="' + !collapsed + '" title="' + escapeHtml(folder.name) + '" data-no-hub-tip><span aria-hidden="true">' + (collapsed ? '▸' : '▾') + '</span><span class="sidebar-folder-name">' + escapeHtml(folder.name) + '</span><span class="sidebar-folder-count">' + count + '</span></button>'
        + (folder.id && options.newSessionInFolder ? '<button type="button" class="sidebar-folder-action sidebar-folder-new" data-folder-action="new-session" title="' + FOLDER_NEW_TIP + '" aria-label="' + escapeHtml(`在目录 ${folder.name} 新建会话`) + '">＋</button>' : '')
        + (folder.id ? '<button type="button" class="sidebar-folder-action" data-folder-action="rename" title="重命名目录" aria-label="重命名目录 ' + escapeHtml(folder.name) + '">改名</button><button type="button" class="sidebar-folder-action" data-folder-action="remove" title="删除目录，里面的条目回未分类" aria-label="删除目录 ' + escapeHtml(folder.name) + '">删除</button>' : '');
      header.addEventListener('click', event => {
        const action = event.target?.closest?.('[data-folder-action]')?.dataset.folderAction;
        if (!action) return; event.preventDefault(); event.stopPropagation();
        if (action === 'toggle') sidebarFolders.toggle(folder.id);
        else if (action === 'new-session') options.newSessionInFolder?.(folder.id);
        else if (action === 'rename') void sidebarFolders.showRename(folder.id);
        else if (action === 'remove') sidebarFolders.showRemove(folder.id, archivedFolderKeys()).catch(error => {
          softNotice('删除目录失败：' + error.message);
        });
      });
      if (folder.id) {
        header.addEventListener('contextmenu', event => {
          event.preventDefault(); event.stopPropagation();
          const folderItems = [...parts.failed, ...parts.active, ...parts.today, ...parts.archive];
          showCustomFolderMenu(folder, folderItems, parts.today.length > 0, event.clientX, event.clientY);
        });
      }
      wrapper.appendChild(header);
      if (!collapsed) {
        const body = doc.createElement('div'); body.className = 'sidebar-folder-body'; body.dataset.sidebarRenderKey = 'folder-body:' + key; body.dataset.sidebarRenderTree = 'true'; wrapper.appendChild(body);
        appendSections(parts, body, key + ':', folder.id);
        if (!parts.failed.length && !parts.active.length && !parts.today.length) {
          const empty = doc.createElement('div'); empty.className = 'sidebar-folder-empty'; empty.dataset.sidebarRenderKey = 'folder-empty:' + key;
          empty.textContent = parts.archive.length ? (sidebarArchive ? '已归档的会话请到下方“查看归档”找回' : '较早记录请到下方“全部目录归档”查看') : '当前筛选范围内没有会话'; body.appendChild(empty);
        }
      }
    }
  }
  if (markAllSessionsRead && visible.some(item => classify(item).unread)) {
    const read = doc.createElement('button'); read.type = 'button'; read.className = 'sidebar-mark-read';
    read.textContent = '全部已读'; read.addEventListener('click', markAllSessionsRead); renderTarget.appendChild(read);
    read.dataset.sidebarRenderKey='mark-all-read';
  }
  const archive = doc.createElement('button');
  archive.type = 'button';
  archive.className = 'session-archive-entry';
  archive.dataset.sidebarRenderKey='archive';
  archive.innerHTML = '<span>' + (sidebarArchive ? '查看归档' : sidebarFolders ? '全部目录归档' : '归档') + '</span><span class="archive-count">' + sections.archiveCount + '</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';
  archive.addEventListener('click', () => openSearch({ scope: 'dormant' }));
  if (sidebarArchive) {
    const row = doc.createElement('div');
    row.className = 'session-archive-row'; row.dataset.sidebarRenderKey = 'archive-row'; row.dataset.sidebarRenderTree = 'true';
    const quick = doc.createElement('button');
    quick.type = 'button'; quick.className = 'session-archive-quick'; quick.dataset.sidebarRenderKey = 'archive-quick';
    quick.title = '按「多久没动」和准则把会话收进归档，先看预览再确认';
    quick.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16v3H4z"/><path d="M5.5 10v8.5h13V10"/><path d="M10 13.5h4"/></svg><span>一键归档</span>';
    quick.addEventListener('click', () => { void openArchiveDialog(); });
    row.append(archive, quick);
    renderTarget.appendChild(row);
  } else renderTarget.appendChild(archive);
  }

  if (fragment) {
    if (typeof sessionListEl.replaceChildren === 'function') reconcileSidebarDom(sessionListEl, fragment, rowMarkup);
    else {
      sessionListEl.innerHTML = '';
      sessionListEl.appendChild(fragment);
    }
  }

  renderSidebarStrip(sessionMap);
  s2Ui?.afterRender();
  syncMultiAfterRender();

  if (afterRender) afterRender();
  if (detailsEnabled && options.requestSessionUsage) options.requestSessionUsage([...detailSessionIds]);

  previousPresentation = presentation ? { ...presentation, html: sidebarTimeSlot.stripSidebarClocks(sessionListEl.innerHTML), detailSessionIds: [...detailSessionIds] } : null;
  if (previousPresentation) watchList();

  sessionListEl.scrollTop = savedScrollTop;
  // Whole-list updates must preserve a stationary pointer's expanded group.
  // If sorting moved that group away, release it at its new geometry.
  releaseHoveredMeeting();
  function releaseHoveredMeeting() {
    if (hoverPoint && hoveredMeetingId && sessionListEl.querySelectorAll) {
      const group = [...sessionListEl.querySelectorAll('.sidebar-group')].find(el => el.dataset.sidebarGroup === hoveredMeetingId);
      const rect = group?.getBoundingClientRect();
      if (!rect || hoverPoint.x < rect.left || hoverPoint.x > rect.right || hoverPoint.y < rect.top || hoverPoint.y > rect.bottom) {
        hoveredMeetingId = null;
        group?.classList.remove('hover-open');
      }
    }
  }
  if (hadListFocus && focusId) {
    const replacement = [...sessionListEl.querySelectorAll('.session-item')].find(row => (row.dataset.sessionId || row.dataset.meetingId) === focusId);
    replacement?.focus({ preventScroll: true });
  }
  if (hadListFocus && focusControl) {
    [...sessionListEl.querySelectorAll('[data-sidebar-control]')].find(control => control.dataset.sidebarControl === focusControl)?.focus({ preventScroll: true });
  }
  recordRenderCost();
  function recordRenderCost() {
    const elapsed = Math.max(0, nowMs() - renderStartedAt);
    renderStats.renders += 1;
    renderStats.lastMs = elapsed;
    renderStats.maxMs = Math.max(renderStats.maxMs, elapsed);
    if (elapsed >= 50) renderStats.slowRenders += 1;
  }
}

// --- Session card hover light-tracking + click ripple (event delegation) ---
sessionListEl.addEventListener('mousemove', (e) => {
  const group = e.target.closest('.sidebar-group');
  hoveredMeetingId = group?.dataset.sidebarGroup || null;
  hoverPoint = { x: e.clientX, y: e.clientY };
  for (const wrapper of sessionListEl.querySelectorAll('.sidebar-group')) {
    wrapper.classList.toggle('hover-open', wrapper.dataset.sidebarGroup === hoveredMeetingId);
  }
  const item = e.target.closest('.session-item');
  if (!item) return;
  const rect = item.getBoundingClientRect();
  item.style.setProperty('--mx', ((e.clientX - rect.left) / rect.width * 100) + '%');
  item.style.setProperty('--my', ((e.clientY - rect.top) / rect.height * 100) + '%');
});
sessionListEl.addEventListener('mouseleave', () => {
  hoveredMeetingId = null;
  hoverPoint = null;
  for (const wrapper of sessionListEl.querySelectorAll('.sidebar-group')) wrapper.classList.remove('hover-open');
});
sessionListEl.addEventListener('mousedown', (e) => {
  const item = e.target.closest('.session-item');
  if (!item) return;
  const rect = item.getBoundingClientRect();
  const size = Math.max(rect.width, rect.height);
  const r = doc.createElement('span');
  r.className = 'ripple-fx';
  r.style.width = r.style.height = size + 'px';
  r.style.left = (e.clientX - rect.left - size / 2) + 'px';
  r.style.top = (e.clientY - rect.top - size / 2) + 'px';
  item.appendChild(r);
  setTimeout(() => r.remove(), 450);
});



  queueMicrotask(() => projectFilter.refresh());

  // 多选（Ctrl+点击）两种布局都装；悬停浮层、←→ 折叠只在 S2 下装（Issue #89 批量删除与归档）。
  {
    // 切到「助理」页签（或切回）时清空多选（复核 r2 P1-3）。
    doc.addEventListener?.('sidebar-tab-change', () => dropAllMulti());
    s2Ui = require('./sidebar-s2').installSidebarS2({ document: doc, listEl: sessionListEl, withPeek: !!s2, keys: !!s2,
      onReject: text => options.notifyInfo?.(text), isBusy: () => !!options.isMultiBusy?.(),
      getInfo: id => s2Info.get(id) || null,
      openMenu: (id, x, y) => openRowMenu(id, x, y),
      onMultiChange: ids => { s2Multi = ids; renderSessionListImmediate(); options.onMultiChange?.(ids); },
      // ←→ 收起 / 展开：负责人走 team-ui 的折叠记录，群聊走「展开的群」记录。
      onToggle: (id, expand) => {
        const teamUi = typeof window !== 'undefined' ? window.__teamUi : null;
        if (teamUi?.isLead?.(id) && teamUi.membersOf(id, getSessions(), getMeetings()).length) {
          if (teamUi.isCollapsed(id) === expand) teamUi.setCollapsed(id, !expand);
          return true;
        }
        if (getMeetings()[id] && (getMeetings()[id].subSessions || []).length) {
          if (_expandedMeetings.has(id) !== expand) toggleMeetingExpand(id);
          return true;
        }
        return false;
      } });
  }

  return {
    renderSessionList,
    whenAutoSourcesReady: () => {
      if (autoGroupActive() && sidebarFolders && layoutV3) return loadAutoGroupSources();
      return Promise.resolve();
    },
    isPointerPressActive: () => pointerPressActive,
    revealSearchItem,
    revealCreatedItem,
    // 删群时把它从「展开的群」记录里去掉（集合是本模块私有的，renderer.js 直接引用会抛 ReferenceError）。
    forgetMeeting: meetingId => { if (_expandedMeetings.delete(meetingId)) _persistExpandedMeetings(); },
    renderSidebarStrip,
    residentAssistant: () => residentAssistant(),
    openArchiveDialog,
    getRenderStats: () => ({ ...renderStats }),
    // S2 多选（Ctrl+点击 或 显式多选模式）：拖拽挂负责人、多选菜单与批量删除用。
    selectedIds: () => (s2Ui ? s2Ui.multi() : []),
    clearSelection: () => s2Ui?.clearMulti(),
    selectMany: ids => s2Ui?.selectMany(ids),
    dropSelection: ids => s2Ui?.dropMulti(ids),
    enterSelectMode: initialId => s2Ui?.enterSelectMode?.(initialId),
    exitSelectMode: () => s2Ui?.exitSelectMode?.(),
    isSelectMode: () => !!(s2Ui?.isSelectMode?.()),
    visibleSelectableIds: () => (s2Ui?.visibleIds?.() || []),
    // 「会话详情」打开时每行显示累计用量与上下文，触发端据此判断用量变化算不算可见（renderer/surface-change-gate.js）。
    isDetailsEnabled: () => detailsEnabled,
    isDetailsUsageVisible: () => detailsUsage,
    setDetailsUsageVisible: setDetailsUsage,
  };
}

module.exports = {
  isWirelessSession,
  isSideSession,
  createSessionListRenderer,
  compareLatestActivityDesc,
  compareSidebarPlacement,
  isPinnedToBottom,
  partitionSessionsByAge,
  latestActivityTime,
  familyOfKind,
  sessionFamilies,
  SESSION_FAMILY_TABS,
  AGENT_SESSION_GROUPS,
  agentGroupOf,
  partitionSidebarSessions,
  getSidebarSearchEntries,
  sidebarGroupTitle,
};
