'use strict';

const { recordSearch, readRecent } = require('../core/search-recent.js');
const { isOtherSearchProvider, matchesSearchProvider } = require('../core/session-search-providers');
const { compareResults } = require('../core/session-search-ranking');
const { buildTitleIndex, searchTitles, sameSession } = require('../core/title-index.js');
const { isBlockingModalOpen } = require('./modal-layer-guard.js');
const { sinceTimestamp } = require('../core/session-search-index');
const { projectPathKey, projectFilterFor, projectForCwd, matchesProjectFilter } = require('../core/session-search-projects');
const { AGENT_SESSION_GROUPS, agentGroupOf, getSidebarSearchEntries } = require('./session-list-renderer.js');
const { isPaletteLayout, foldSessionHits } = require('./search-palette.js');

const FACET_STORAGE_KEY = 'hub.search.facets';
// 默认搜「全部内容 + 最近 7 天」，标题和 AI 回答也能找到；用户已选的范围和时间继续沿用。
const SCOPE_STORAGE_KEY = 'hub.search.scope';
const TIME_STORAGE_KEY = 'hub.search.timeRange';
const DEFAULT_SEARCH_SCOPE = 'all';
const DEFAULT_SEARCH_TIME = '7d';
const REMEMBERED_SCOPES = Object.freeze(['all', 'dialogue', 'title', 'user', 'assistant']);
// 这几档由内存直接回答，防抖缩短；其余档走全文库，保持原来的 160ms。
const FAST_TIME_RANGES = Object.freeze(['24h', '3d', '7d']);
function rememberedSearchScope(storage) {
  try { const value = storage.getItem(SCOPE_STORAGE_KEY); return REMEMBERED_SCOPES.includes(value) ? value : DEFAULT_SEARCH_SCOPE; } catch { return DEFAULT_SEARCH_SCOPE; }
}
function rememberedSearchTime(storage, select) {
  try {
    const value = storage.getItem(TIME_STORAGE_KEY);
    return value && [...select.options].some(option => option.value === value) ? value : DEFAULT_SEARCH_TIME;
  } catch { return DEFAULT_SEARCH_TIME; }
}
function loadSearchFacets(storage) {
  try {
    const value = JSON.parse(storage.getItem(FACET_STORAGE_KEY) || '{}');
    return { provider: Object.hasOwn(PROVIDER_META, value.provider) ? value.provider : 'all',
      agent: AGENT_SESSION_GROUPS.some(g => g.key === value.agent) ? value.agent : 'all' };
  } catch { return { provider: 'all', agent: 'all' }; }
}
function filterSearchEntries(entries, { scope = 'all', agent = 'all', providers = [], project = '', projectFilter = null, timeRange = 'all', now = Date.now() } = {}) {
  const since = sinceTimestamp(timeRange, now);
  return entries.filter(entry => (scope !== 'dormant' || entry.archived === true)
    && (scope !== 'pinned' || entry.pinned === true)
    && (agent === 'all' || (entry.agentGroup || agentGroupOf(entry)) === agent)
    && matchesSearchProvider(entry.provider, providers)
    && (!project || String(entry.projectLabel || '').toLowerCase().includes(project.toLowerCase()))
    && matchesProjectFilter(entry.cwd, projectFilter)
    && (since == null || (Number(entry.updatedAt) >= since && Number(entry.updatedAt) <= now)));
}

// 归档、置顶管理是按会话浏览，不是按时间搜：归档里本来就是今天以前的会话，沿用「最近 7 天」会把
// 一周前归档的会话全部筛掉（5.6.65 反馈：历史会话里看不到已归档会话）。侧栏入口一直这样做，页签切换也一样。
function timeRangeForScope(scope, current) {
  return scope === 'dormant' || scope === 'pinned' ? 'all' : current;
}

function filterSearchHits(hits, entries) {
  const hubIds = new Set(entries.filter(e => e.hubSessionId).map(e => e.hubSessionId));
  const meetingIds = new Set(entries.filter(e => e.meetingId).map(e => e.meetingId));
  return hits.filter(hit => hubIds.has(hit.hubSessionId) || meetingIds.has(hit.meetingId));
}

// 归档按原目录分组：先按侧栏目录顺序，再列「原目录已删除」的组，「未分类」放最后；没有会话的组不出现。
function groupArchiveHits(hits, { folderKeyOf, originOf, folderOrder = [] }) {
  const groups = new Map();
  hits.forEach(hit => {
    const key = folderKeyOf(hit), origin = key ? originOf(key) : { id: null, name: '未分类', deleted: false };
    const groupKey = origin.id || (origin.deleted ? 'removed:' + origin.name : 'unclassified');
    if (!groups.has(groupKey)) groups.set(groupKey, { key: groupKey, name: origin.name, deleted: origin.deleted, hits: [] });
    groups.get(groupKey).hits.push(hit);
  });
  const rank = group => group.key === 'unclassified' ? [2, 0] : group.deleted ? [1, 0] : [0, folderOrder.indexOf(group.key)];
  return [...groups.values()].sort((a, b) => { const ra = rank(a), rb = rank(b); return ra[0] - rb[0] || ra[1] - rb[1] || a.name.localeCompare(b.name, 'zh-CN'); });
}
const ARCHIVE_COLLAPSE_KEY = 'hubArchiveCollapsedFolders';

function catalogueHit(entry) {
  return { ...entry, sessionKey: entry.key, titleOnly: true, matchCount: 1,
    bestMatch: { eventId: null, scope: 'title', role: 'title', timestamp: entry.updatedAt, text: entry.title } };
}

// PowerShell 没有可供索引的对话。仅在归档清单中按标题找回，不把终端输出写入搜索库。
// entries 已按目录、来源和归档状态筛选。活动时间不能证明某条消息的发生时间。
function archivedTerminalTitles(entries, scope, request) {
  if (scope !== 'dormant' || request.timeRange !== 'all' || !request.scopes.includes('title')) return [];
  const rows = entries.filter(e => e.archived && e.provider === 'powershell' && e.hubSessionId);
  if (!rows.length) return [];
  if (request.query) return searchTitles(rows, request.query, { ...request, limit: rows.length });
  return rows.map(({ key, hubSessionId, title, provider, updatedAt, cwd }) =>
    catalogueHit({ key, hubSessionId, title, provider, updatedAt, cwd, lastConversationAt: updatedAt }));
}

// 保留原始索引页及游标。追加下一页或重新展开目录时从原页重算，避免标题重复和跨页漏项。
function mergeArchivePage(source, titles, request, visible) {
  if (!titles.length || source.pendingFullText || (source.indexing && !source.results?.length)) return source;
  const hits = source.results || [];
  const seen = new Set(hits.map(h => h.hubSessionId));
  const missing = titles.filter(h => !seen.has(h.hubSessionId));
  if (!missing.length) return source;
  const providers = source.facets?.providers || {};
  const sorted = hits.concat(missing).sort((a, b) => compareResults(a, b, request.sort, request.direction));
  return {
    ...source, results: sorted.slice(0, visible), moreArchiveTitles: sorted.length > visible,
    totalSessions: (source.totalSessions ?? hits.length) + missing.length,
    totalMatches: (source.totalMatches || 0) + missing.length,
    facets: { ...source.facets, providers: { ...providers, powershell: (providers.powershell || 0) + missing.length } },
  };
}

const PROVIDER_META = Object.freeze({
  claude: { label: 'Claude', className: 'provider-claude' },
  codex: { label: 'Codex', className: 'provider-codex' },
  codeagent: { label: 'CodeAgent', className: 'provider-codeagent' },
  meeting: { label: '群聊', className: 'provider-meeting' },
  deepseek: { label: 'DeepSeek', className: 'provider-deepseek' },
  kimi: { label: 'Kimi', className: 'provider-kimi' },
  gemini: { label: 'Antigravity', className: 'provider-gemini' },
  other: { label: '其他', className: 'provider-other' },
  qwen: { label: '千问', className: 'provider-other' },
  glm: { label: '智谱', className: 'provider-other' },
  all: { label: '全部', className: 'provider-all' },
});

// 这几个来源平时没几条，零命中时不占筛选栏的位置（deepseek 一直是这个待遇）。
// 前三个在「筛选」里的「其他模型」细分；CodeAgent 在主筛选栏（公司版由 edition-trim 设为常显）。
const ADVANCED_PROVIDERS = Object.freeze(['deepseek', 'kimi', 'gemini']);
const OPTIONAL_PROVIDERS = Object.freeze([...ADVANCED_PROVIDERS, 'codeagent']);

const SCOPE_LABELS = Object.freeze({
  title: '标题',
  user: '我的提问',
  assistant: 'AI 回答',
  tool: '工具 / 文件',
});

function normalizeTerms(query) {
  return String(query || '').normalize('NFKC').toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
}

function appendHighlightedText(document, root, text, query) {
  const raw = String(text || '');
  const terms = normalizeTerms(query).sort((a, b) => b.length - a.length);
  if (!terms.length) {
    root.appendChild(document.createTextNode(raw));
    return;
  }
  const lower = raw.normalize('NFKC').toLocaleLowerCase();
  let cursor = 0;
  while (cursor < raw.length) {
    let next = null;
    for (const term of terms) {
      const index = lower.indexOf(term, cursor);
      if (index < 0) continue;
      if (!next || index < next.index || (index === next.index && term.length > next.term.length)) {
        next = { index, term };
      }
    }
    if (!next) {
      root.appendChild(document.createTextNode(raw.slice(cursor)));
      break;
    }
    if (next.index > cursor) root.appendChild(document.createTextNode(raw.slice(cursor, next.index)));
    const mark = document.createElement('mark');
    mark.textContent = raw.slice(next.index, next.index + next.term.length);
    root.appendChild(mark);
    cursor = next.index + next.term.length;
  }
}

function formatSearchTime(timestamp, now = Date.now()) {
  const at = Number(timestamp) || 0;
  if (!at) return '';
  const diff = Math.max(0, now - at);
  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) return '刚刚';
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`;
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`;
  if (diff < 2 * day) return '昨天';
  const parts = value => {const d=new Date(value);return {year:d.getFullYear(),month:d.getMonth()+1,day:d.getDate()};};
  const date = parts(at);
  const current = parts(now);
  const year = date.year === current.year ? '' : `${date.year}-`;
  return `${year}${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`;
}

function formatAbsolute(timestamp) {
  if (!timestamp) return '';
  try { return new Date(timestamp).toLocaleString('zh-CN'); }
  catch { return ''; }
}

function providerMeta(provider) {
  return PROVIDER_META[provider] || { label: provider || 'AI', className: 'provider-all' };
}

function indexProgressModel(status = {}) {
  const visible = status.refreshing === true;
  const done = Math.max(0, Number(status.indexedSources) || 0);
  const total = Math.max(0, Number(status.totalSources) || 0);
  const determinate = visible && total > 0;
  const percent = determinate ? Math.max(0, Math.min(100, Math.round(done / total * 100))) : null;
  const phaseLabel = {
    discovering: '正在发现会话',
    migrating_legacy_cache: '正在迁移旧索引',
    indexing: '正在解析会话',
  }[status.phase] || '正在建立本地索引';
  return {
    visible,
    determinate,
    done,
    total,
    percent,
    percentText: determinate ? `${percent}%` : '准备中',
    detail: determinate
      ? `${phaseLabel} · ${done}/${total} 个来源 · 可继续使用 AI Hub`
      : `${phaseLabel} · 可继续使用 AI Hub`,
    valueText: determinate ? `${phaseLabel}，已完成 ${done}/${total}，${percent}%` : phaseLabel,
  };
}

function createStaticEmpty(document, { title, detail, className = '', busy = false } = {}) {
  const empty = document.createElement('div');
  empty.className = `session-search-empty ${className || ''}${busy ? ' busy' : ''}`.trim();
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('fill', 'none');
  icon.setAttribute('stroke', 'currentColor');
  icon.setAttribute('stroke-width', '1.5');
  icon.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', busy ? 'M12 3a9 9 0 1 0 9 9' : 'M5 5l14 14M8.5 8.5A6 6 0 0 0 17 17');
  icon.appendChild(path);
  const strong = document.createElement('strong');
  strong.textContent = title || '';
  const span = document.createElement('span');
  span.textContent = detail || '';
  empty.append(icon, strong, span);
  return empty;
}

function createGlobalSessionSearch(options) {
  const {
    document,
    window,
    ipcRenderer,
    clipboard,
    openHit = async () => {},
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    // 侧栏那 682 个标题（会话 + 群聊）。它们本来就在渲染进程的内存里，
    // 加起来只有 10KB —— 标题检索不该走 IPC，也不该等全文索引建好。
    getLocalTitles = null,
    cardRenderer = null,
    openPath = null,
  } = options;
  const overlay = document.getElementById('search-modal');
  const queryInput = document.getElementById('search-query');
  const closeButton = document.getElementById('search-modal-close');
  const resultsRoot = document.getElementById('search-results');
  const previewRoot = document.getElementById('session-search-preview');
  const summaryRoot = document.getElementById('session-search-result-summary');
  const providerRoot = document.getElementById('session-search-command');
  const home = document.getElementById('session-search-home');
  const reader = document.getElementById('session-search-reader');
  const readerClose = document.getElementById('session-search-reader-close');
  const advanced = document.getElementById('session-search-advanced');
  const filterToggle = document.getElementById('session-search-filter-toggle');
  const suggestions = document.getElementById('session-search-suggestions');
  const scopeRoot = document.getElementById('session-search-scope-tabs');
  const timeSelect = document.getElementById('session-search-time');
  const projectSelect = document.getElementById('session-search-project');
  const sortSelect = document.getElementById('session-search-sort');
  const timeField = document.getElementById('session-search-time-field');
  const conditions = document.getElementById('session-search-conditions');
  const projectRail = document.getElementById('session-search-project-rail');
  const indexDetails = document.getElementById('session-search-index-details');
  const statusButton = document.getElementById('session-search-index-status');
  const statusText = document.getElementById('session-search-status-text');
  const progressRoot = document.getElementById('session-search-progress');
  const progressTrack = document.getElementById('session-search-progress-track');
  const progressFill = document.getElementById('session-search-progress-fill');
  const progressPercent = document.getElementById('session-search-progress-percent');
  const progressDetail = document.getElementById('session-search-progress-detail');
  const liveRegion = document.getElementById('session-search-live');

  const savedFacets = loadSearchFacets(window.localStorage);
  let activeProvider = savedFacets.provider;
  let activeAgent = savedFacets.agent;
  let activeScope = rememberedSearchScope(window.localStorage);
  timeSelect.value = rememberedSearchTime(window.localStorage, timeSelect);
  let results = [];
  let activeIndex = -1;
  let activePreview = null;
  let searchTimer = null;
  let statusTimer = null;
  let searchSequence = 0;
  let previewSequence = 0;
  let lastResponse = null;
  let statusWasRefreshing = false;
  let returnFocusElement = null;
  let titleIndex = [];
  let lastTitleHits = [];
  let lastStatus = null;
  let lastRequest = null;
  let lastRecordedQueryId = null;
  let previewMode = 'overview';
  let previewPage = {};
  let projectLibrary = [];
  let projectLoadSequence = 0;
  let projectLoadError = '';
  const projectNote = document.getElementById('session-search-project-note');
  try { sortSelect.value = window.localStorage.getItem('hub.search.sort') || 'relevance'; } catch { /* Optional UI preference. */ }
  if (!sortSelect.value) sortSelect.value='relevance';
  const directionSelect=document.createElement('select');directionSelect.id='session-search-direction';directionSelect.setAttribute('aria-label','排序方向');
  for(const [value,text] of [['desc','降序'],['asc','升序']]) {const option=document.createElement('option');option.value=value;option.textContent=text;directionSelect.append(option);}
  sortSelect.after(directionSelect);
  directionSelect.disabled=sortSelect.value==='relevance';
  directionSelect.value=sortSelect.value==='title'?'asc':'desc';
  let lastQuerySort=sortSelect.value,lastQueryDirection=directionSelect.value,queryWasEmpty=false;
  function syncSortChoice(query) {
    const empty=!query;
    if(empty && !queryWasEmpty) {lastQuerySort=sortSelect.value;lastQueryDirection=directionSelect.value;if(sortSelect.value==='relevance') sortSelect.value='conversationTime';}
    else if(!empty && queryWasEmpty) {sortSelect.value=lastQuerySort;directionSelect.value=lastQueryDirection;}
    queryWasEmpty=empty;
    const relevance=sortSelect.querySelector('option[value="relevance"]');
    relevance.disabled=empty;relevance.textContent=empty?'相关度（需关键词）':'相关度';
    sortSelect.title=empty?'未输入关键词，按字段浏览；输入后恢复上次搜索排序。':'';
    directionSelect.disabled=sortSelect.value==='relevance';
  }
  // 在设置中选浮层时，保留底部「命中原话」预览。
  let paletteMode = isPaletteLayout(window.localStorage);
  let peekMatches = [], peekIndex = 0, peekSequence = 0, peekLoading = false, peekQuery = '', peekTruncated = false;
  const peekRoot = document.createElement('section');
  peekRoot.id = 'session-search-peek'; peekRoot.className = 'session-search-peek'; peekRoot.hidden = true;
  peekRoot.setAttribute('aria-label', '命中原话'); peekRoot.setAttribute('aria-live', 'polite');
  document.querySelector('#search-modal .session-search-workspace-panes')?.after(peekRoot);
  const footerRoot = document.querySelector('#search-modal .session-search-footer');
  const classicFooter = footerRoot ? footerRoot.innerHTML : '';
  function paintFooter() {
    if (!footerRoot) return;
    if (!paletteMode) {
      footerRoot.innerHTML = classicFooter;
      return;
    }
    footerRoot.innerHTML = '<span><kbd>Enter</kbd> / 双击 进入并定位　<kbd>↑</kbd><kbd>↓</kbd> 选择　<kbd>Tab</kbd> 切换命中处　<kbd>Esc</kbd> 关闭</span><span>本地索引 · 不上传</span>';
  }
  function applyLayout() {
    overlay.classList.toggle('palette', paletteMode);
    peekRoot.hidden = !paletteMode || !results.length || !peekRoot.childElementCount;
    paintFooter();
  }
  function peekLabel(item) {
    if (item.role === 'user') return '我';
    if (item.role === 'assistant') return item.speaker || 'AI';
    return resultScopeLabel(item.scope);
  }
  function renderPeek() {
    if (!paletteMode) return;
    const hit = results[activeIndex];
    peekRoot.hidden = !hit;
    if (!hit) { peekRoot.replaceChildren(); return; }
    const head = document.createElement('div'); head.className = 'session-search-peek-head';
    const left = document.createElement('span');
    const total = peekMatches.length;
    left.textContent = total ? `${peekTruncated ? `已读到这个会话的 ${total} 处命中（还有更多）` : `这个会话的 ${total} 处命中`} · 第 ${peekIndex + 1}/${total} 处`
      : (peekLoading ? '正在读取命中原话…' : queryInput.value.trim() ? '最相关的一句' : '最近的一句');
    const right = document.createElement('span');
    if (total > 1) right.innerHTML = '<kbd>Tab</kbd> 下一处';
    head.append(left, right);
    const body = document.createElement('div'); body.className = 'session-search-peek-body';
    const item = peekMatches[peekIndex];
    const text = item ? item.text : (hit.bestMatch?.text || hit.questionExcerpt || '');
    if (text) {
      const bubble = document.createElement('div');
      bubble.className = 'session-search-peek-bubble' + (item?.role === 'user' ? ' user' : '');
      if (item) { const who = document.createElement('span'); who.className = 'session-search-peek-who'; who.textContent = peekLabel(item); bubble.append(who); }
      const para = document.createElement('p');
      appendHighlightedText(document, para, peekExcerpt(String(text), queryInput.value), queryInput.value);
      bubble.append(para);
      bubble.title = '双击进入会话并定位到这里';
      bubble.addEventListener('dblclick', () => { void openSelectedHit({ focus: true }); });
      body.append(bubble);
    }
    peekRoot.replaceChildren(head, body);
  }
  // 读选中会话（含合并进来的同会话其他记录）的全部命中处；每处记下来自哪条记录，进会话时按那处定位。
  async function loadPeek(hit) {
    const seq = ++peekSequence;
    peekMatches = []; peekIndex = 0; peekTruncated = false;
    const searchable = hit && queryInput.value.trim() && !(hit.titleOnly && !hit.indexed);
    peekLoading = !!searchable; renderPeek();
    if (!searchable) return;
    // 全部合并进来的记录都读；每份按页（每页 20 处）接着读，最多 10 页 = 200 处，防止极端长会话拖慢（审查 P1-1）。
    // 同一个原生 id 的几份记录（Hub 记录和原生记录）内容相同，只读第一份；不按正文去重，免得吞掉开头相同的不同消息（复审 P1-1）。
    const seenNative = new Set();
    const sources = (Array.isArray(hit.foldedHits) && hit.foldedHits.length ? hit.foldedHits : [hit]).filter(source => {
      if (!source.nativeSessionId) return true;
      if (seenNative.has(source.nativeSessionId)) return false;
      seenNative.add(source.nativeSessionId);
      return true;
    });
    const query = queryInput.value.trim();
    const lists = await Promise.all(sources.map(async source => {
      if (!source.sessionKey || (source.titleOnly && !source.indexed)) return [];
      const items = [];
      let after = null;
      try {
        for (let page = 0; page < 10; page += 1) {
          const preview = await ipcRenderer.invoke('get-session-search-preview', { sessionKey: source.sessionKey, query,
            filters: { scopes: lastRequest?.scopes, time: lastRequest?.time }, mode: 'hits', ...(after ? { afterEventId: after } : {}) });
          if (seq !== peekSequence) return items;
          items.push(...(preview?.context || []).filter(item => item && item.scope !== 'title').map(item => ({ ...item, source })));
          after = preview?.afterCursor || null;
          if (!after) break;
        }
        if (after && seq === peekSequence) peekTruncated = true;
      } catch { if (seq === peekSequence) peekTruncated = true; /* 读到一半出错：已读的照常列出，标为不完整，不拿它改行上的总数（复审 P1-2）。 */ }
      return items;
    }));
    if (seq !== peekSequence || !isOpen() || !sameSession(results[activeIndex], hit)) return;
    peekLoading = false;
    peekQuery = query;
    const seenMessage = new Set();
    peekMatches = lists.flat().filter(item => {
      if (!item.eventId) return true;
      const id = `${item.source?.sessionKey || ''}|${item.eventId}`;
      if (seenMessage.has(id)) return false;
      seenMessage.add(id);
      return true;
    });
    // 先放最相关那一处（列表第二行显示的就是它），其余按记录顺序。
    const best = hit.bestMatch?.eventId;
    const at = best ? peekMatches.findIndex(item => item.eventId === best) : -1;
    if (at > 0) peekMatches.unshift(...peekMatches.splice(at, 1));
    // 最相关那一处不在已读的页里（超过 200 处）：仍放在第一处，回车照样去它。
    else if (at < 0 && best && best !== 'title' && hit.bestMatch?.text) peekMatches.unshift({ eventId: best, text: hit.bestMatch.text, scope: hit.bestMatch.scope, role: hit.bestMatch.scope === 'user' ? 'user' : 'assistant', source: hit });
    // 行上的「N 处」按索引统计，会把标题命中也算进去；选中后以底部实际列出的原话处数为准，两处数字对得上。
    const title = resultsRoot.querySelector(`[data-result-index="${activeIndex}"] .session-search-palette-title`);
    if (title && peekMatches.length && !peekTruncated) {
      let count = title.querySelector('.session-search-palette-count');
      if (peekMatches.length < 2) count?.remove();
      else { if (!count) { count = document.createElement('span'); count.className = 'session-search-palette-count'; title.append(count); } count.textContent = ` · ${peekMatches.length} 处`; }
    }
    renderPeek();
  }
  // 长回答里命中在中后部时，从命中词前 80 字开始显示，不让 4 行预览只剩开头（审查 P2-3）。
  function peekExcerpt(text, query) {
    const lower = text.normalize('NFKC').toLowerCase();
    const at = normalizeTerms(query).map(term => lower.indexOf(term)).filter(index => index >= 0).sort((a, b) => a - b)[0];
    const start = at > 120 ? at - 80 : 0;
    return (start ? '…' : '') + text.slice(start, start + 1200);
  }
  function cyclePeek(step) {
    if (peekMatches.length < 2) return false;
    peekIndex = (peekIndex + step + peekMatches.length) % peekMatches.length;
    renderPeek();
    return true;
  }
  // 进会话时按底部当前那一处定位：换成那处所在的原生记录与事件。
  function hitForOpen(hit) {
    const item = paletteMode ? peekMatches[peekIndex] : null;
    if (!item || !item.source) return hit;
    return { ...item.source, title: hit.title || item.source.title,
      bestMatch: { ...(item.source.bestMatch || {}), eventId: item.eventId, text: item.text, scope: item.scope } };
  }

  const newResults = document.createElement('button');
  newResults.type='button';newResults.className='session-search-new-results';newResults.hidden=true;
  newResults.textContent='内容已更新 · 刷新结果';
  newResults.addEventListener('click',()=>{newResults.hidden=true;void performSearch({immediate:true});});
  summaryRoot.after(newResults);

  const agentRoot = document.createElement('div');
  agentRoot.id = 'session-search-agent-filters';
  agentRoot.className = 'session-search-agent-filters';
  agentRoot.setAttribute('role', 'group');
  agentRoot.setAttribute('aria-label', '按 Agent 筛选');
  const agentLabel = document.createElement('span');
  agentLabel.textContent = 'Agent';
  agentRoot.appendChild(agentLabel);
  for (const group of [{ key: 'all', label: '全部' }, ...AGENT_SESSION_GROUPS]) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'session-search-chip';
    button.dataset.agent = group.key; button.textContent = group.label;
    agentRoot.appendChild(button);
  }
  document.getElementById('session-search-agent-slot').append(agentRoot);
  function persistFacets() {
    try { window.localStorage.setItem(FACET_STORAGE_KEY, JSON.stringify({ provider: activeProvider, agent: activeAgent })); }
    catch (error) { console.warn('[session-search] facet preferences were not saved:', error); }
  }
  function setAgent(agent) {
    activeAgent = AGENT_SESSION_GROUPS.some(g => g.key === agent) ? agent : 'all';
    for (const button of agentRoot.querySelectorAll('[data-agent]')) {
      const selected = button.dataset.agent === activeAgent;
      button.classList.toggle('active', selected); button.setAttribute('aria-pressed', String(selected));
    }
    persistFacets();
  }
  function catalogueFilter(request = searchRequest()) {
    return filterSearchEntries(titleIndex, { scope: activeScope, agent: activeAgent, ...request });
  }
  const browsingCatalogue = () => activeScope === 'dormant' || activeScope === 'pinned' || activeAgent !== 'all';

  /** 打开弹窗时重建一次即时标题索引。682 条 / 10KB，实测亚毫秒。 */
  function refreshTitleIndex() {
    try {
      const live = getSidebarSearchEntries(document);
      titleIndex = buildTitleIndex(live.length ? live : (typeof getLocalTitles === 'function' ? getLocalTitles() : []) || []);
    } catch {
      titleIndex = [];   // 即时层是加分项，坏掉也不能拖垮全文检索
    }
  }

  function localTitleHits(request) {
    if (!titleIndex.length) return [];
    // Live catalogue metadata cannot prove message timestamps. Timed title
    // hits and all final ordering therefore come from the same SQLite snapshot.
    if (request.timeRange !== 'all' || !request.scopes.includes('title')) return [];
    try {
      return searchTitles(catalogueFilter(request), request.query, {
        limit: request.limit || 50,
        providers: request.providers,
        since: request.since,
        sort: request.sort,
        direction: request.direction,
      });
    } catch {
      return [];
    }
  }

  const isOpen = () => overlay && overlay.style.display === 'flex';

  function announce(text) {
    if (liveRegion) liveRegion.textContent = String(text || '');
  }

  function statusDescription(status) {
    const stats = status && status.index || {};
    if (status && status.lastError && !status.ready) return status.lastError;
    if (status && status.refreshing) {
      const done = Number(status.indexedSources) || 0;
      const total = Number(status.totalSources) || 0;
      return status.ready ? `后台更新 · ${done}/${total} 个变化来源` : total ? `首次整理 · ${done}/${total}` : '正在发现历史记录…';
    }
    if (status && status.ready) {
      const suffix = status.phase === 'ready_with_errors' && status.staleSources
        ? ` · ${status.staleSources} 个来源仅保留旧索引或标题`
        : '';
      return `已同步 · ${Number(stats.sessions) || 0} 个会话${suffix}`;
    }
    return '正在读取本地索引…';
  }

  function renderStatus(status) {
    lastStatus = status || null;
    if (!statusButton || !statusText) return;
    const progress = indexProgressModel(status);
    statusButton.classList.remove('ready', 'busy', 'error');
    if (status && status.ready && !status.refreshing) statusButton.classList.add('ready');
    else if (status && status.lastError && !status.ready) statusButton.classList.add('error');
    else statusButton.classList.add('busy');
    statusText.textContent = statusDescription(status);
    statusButton.disabled = false;
    statusButton.title = '查看同步详情';
    if (progressRoot && progressTrack && progressFill && progressPercent && progressDetail) {
      progressRoot.hidden = !progress.visible || !!(status && status.ready);
      progressTrack.classList.toggle('indeterminate', progress.visible && !progress.determinate);
      progressFill.style.width = progress.determinate ? `${progress.percent}%` : '34%';
      progressPercent.textContent = progress.percentText;
      progressDetail.textContent = progress.detail;
      progressTrack.setAttribute('aria-valuetext', progress.valueText);
      if (progress.determinate) progressTrack.setAttribute('aria-valuenow', String(progress.percent));
      else progressTrack.removeAttribute('aria-valuenow');
    }
  }

  async function refreshStatus({ repeat = true } = {}) {
    try {
      const status = await ipcRenderer.invoke('get-session-search-status');
      const contentChanged=lastStatus && status?.contentUpdatedAt>(lastStatus.contentUpdatedAt||0);
      renderStatus(status);
      const refreshJustCompleted = (statusWasRefreshing || contentChanged) && status && status.ready && !status.refreshing;
      statusWasRefreshing = !!(status && status.refreshing);
      if (refreshJustCompleted && isOpen()) {
        if(!results.length) void performSearch({ immediate: true });
        else newResults.hidden=false;
      }
      if (repeat && isOpen()) {
        if (statusTimer) clearTimeoutFn(statusTimer);
        statusTimer = setTimeoutFn(() => refreshStatus({ repeat: true }), status?.refreshing?450:3000);
      }
      return status;
    } catch (error) {
      renderStatus({ ready: false, lastError: error.message });
      return null;
    }
  }

  function searchRequest() {
    const query = queryInput.value.trim();
    syncSortChoice(query);
    const now = Date.now();
    const since = sinceTimestamp(timeSelect.value, now);
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return {
      query,
      providers: activeProvider === 'all' ? [] : [activeProvider],
      scopes: activeScope === 'all' ? ['title','user','assistant']
        : ['dialogue','dormant','pinned'].includes(activeScope) ? ['title','user','assistant'] : [activeScope],
      timeRange: timeSelect.value || 'all',
      projectFilter: projectFilterFor(projectLibrary, projectSelect.value),
      projectName: projectLibrary.find(item => projectPathKey(item.path) === projectPathKey(projectSelect.value))?.name || '',
      time: {field:timeField?.value || 'eventTime',from:since,to:since == null ? null : now,timeZone},
      sort: !query && sortSelect.value === 'relevance' ? 'conversationTime' : sortSelect.value || 'relevance',
      direction: directionSelect.value,
      limit: 50,
    };
  }

  function setProvider(provider) {
    activeProvider = provider || 'all';
    // 记住的筛选在本发行版里没有按钮（例如公司版没有「其他」）时回到「全部」，免得结果被看不见的条件筛空。
    if (activeProvider !== 'all' && !providerRoot.querySelector(`[data-provider="${activeProvider}"]`)) activeProvider = 'all';
    for (const button of providerRoot.querySelectorAll('[data-provider]')) {
      const active = button.dataset.provider === activeProvider;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    persistFacets();
  }

  function setScope(scope) {
    activeScope = ['all', 'dialogue', 'title', 'user', 'assistant', 'dormant', 'pinned'].includes(scope) ? scope : 'dialogue';
    const catalogue = activeScope === 'dormant' || activeScope === 'pinned';
    scopeRoot.hidden = catalogue;
    document.getElementById('session-search-title').textContent =
      catalogue ? (activeScope === 'dormant' ? '归档' : '置顶管理') : '会话筛选';
    for (const button of scopeRoot.querySelectorAll('[data-scope]')) {
      const active = button.dataset.scope === activeScope;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
    }
  }

  function updateFacets(response) {
    const providerCounts = response && response.facets && response.facets.providers || {};
    const allCount = Object.values(providerCounts).reduce((sum, value) => sum + (Number(value) || 0), 0);
    for (const button of providerRoot.querySelectorAll('[data-provider]')) {
      const provider = button.dataset.provider;
      const count = provider === 'all' ? allCount : provider === 'other'
        ? Object.entries(providerCounts).reduce((sum, [key, value]) => sum + (isOtherSearchProvider(key) ? Number(value) || 0 : 0), 0)
        : (Number(providerCounts[provider]) || 0);
      const countNode = button.querySelector('b');
      if (countNode) countNode.textContent = String(count);
      // R2-3 方案 A（2026-12-25）：非激活且命中数为 0 的模型筛选胶囊自动隐藏（「全部」始终保留），第一眼不出全 0 计数噪声。
      if (provider !== 'all' && button.dataset.alwaysVisible !== '1') {
        button.hidden = count === 0 && activeProvider !== provider;
      }
    }

  }

  function renderProjectLibrary() {
    const currentProject = projectLibrary.find(item => projectPathKey(item.path) === projectPathKey(projectSelect.value));
    const selected = currentProject?.path || projectSelect.value;
    const stale = !!selected && !currentProject;
    const createOption = (label, value) => {
      const option = document.createElement('option'); option.value = value; option.textContent = label; return option;
    };
    const options = [createOption('全部会话', ''), ...projectLibrary.map(item => createOption(item.name, item.path))];
    if (stale) {
      const stale = createOption('项目已移出项目库，请重新选择', selected); stale.disabled = true; options.push(stale);
    }
    projectSelect.replaceChildren(...options); projectSelect.value = selected;
    const warning = projectLibrary.some(item => item.searchWarnings?.length);
    projectNote.textContent = projectLoadError || (stale ? '所选项目已移出项目库，请重新选择；当前不会扩大搜索范围。'
      : (warning ? '部分 worktree 的项目归属暂时无法读取，对应记录仍可在“全部会话”搜索。' : ''));
    projectNote.hidden = !projectNote.textContent;
    if (projectRail) {
      projectRail.replaceChildren();
      const caption=document.createElement('strong');caption.textContent='项目库';projectRail.append(caption);
      const subtitle=document.createElement('small');subtitle.textContent='与 AI 群聊保持一致';projectRail.append(subtitle);
      for (const [value,label] of [['','全部会话'], ...projectLibrary.map(item => [item.path, item.name])]) {
        const button=document.createElement('button');button.type='button';button.textContent=label;button.title=label;
        button.className=value===selected?'active':'';button.dataset.project=value;
        button.setAttribute('aria-pressed', String(value === selected));
        button.addEventListener('click',()=>{projectSelect.value=value;renderProjectLibrary();scheduleSearch();});
        projectRail.append(button);
      }
      if (!projectLibrary.length) {
        const empty=document.createElement('p');empty.textContent='项目库暂无项目，仍可搜索全部会话。';projectRail.append(empty);
      }
    }
  }

  async function loadProjectLibrary() {
    const sequence = ++projectLoadSequence;
    projectSelect.setAttribute('aria-busy', 'true');
    try {
      const response = await ipcRenderer.invoke('workspace:prepared-projects', { searchRoots: true });
      if (sequence !== projectLoadSequence || !isOpen()) return;
      if (!Array.isArray(response?.items)) throw new Error('项目库返回格式无效');
      projectLibrary = response.items.filter(item => item && projectPathKey(item.path) && typeof item.name === 'string');
      projectLoadError = '';
      renderProjectLibrary();
      // Membership may change when projects/worktrees were added between opens.
      if(reader.hidden) scheduleSearch();
      else newResults.hidden=false;
    } catch (error) {
      if (sequence !== projectLoadSequence || !isOpen()) return;
      projectLibrary = [];
      projectLoadError = `项目库读取失败：${error.message}。重新打开可重试。`;
      if(reader.hidden) scheduleSearch();
      else newResults.hidden=false;
      renderProjectLibrary();
      announce(projectNote.textContent);
    } finally {
      if (sequence === projectLoadSequence) projectSelect.removeAttribute('aria-busy');
    }
  }

  function resultScopeLabel(scope) {
    return SCOPE_LABELS[scope] || scope || '内容';
  }

  function createPaletteRow(hit, index) {
    const row = document.createElement('div');
    row.className = 'session-search-result session-search-palette-row';
    row.dataset.resultIndex = String(index);
    row.tabIndex = -1;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(index === activeIndex));
    const meta = providerMeta(hit.provider);
    const dot = document.createElement('span'); dot.className = `provider-dot ${meta.className}`; dot.setAttribute('aria-hidden', 'true');
    const title = document.createElement('div'); title.className = 'session-search-palette-title';
    appendHighlightedText(document, title, hit.title || '未命名会话', queryInput.value);
    const count = queryInput.value.trim() ? Number(hit.matchCount) || 0 : 0;
    if (count > 1) { const c = document.createElement('span'); c.className = 'session-search-palette-count'; c.textContent = ` · ${count} 处`; title.append(c); }
    const side = document.createElement('div'); side.className = 'session-search-palette-meta';
    const timestamp = lastRequest?.sort === 'conversationTime' ? hit.lastConversationAt : (hit.newestMatchedEventAt || hit.lastConversationAt);
    const project = projectForCwd(projectLibrary, hit.cwd)?.name;
    side.textContent = [meta.label, project, timestamp ? formatSearchTime(timestamp) : null].filter(Boolean).join(' · ');
    if (timestamp) side.title = new Date(timestamp).toLocaleString('zh-CN');
    const hiddenId = hit.hubSessionId || hit.meetingId;
    if (hiddenId && window.__homeSidebar?.isHidden?.(hiddenId)) {
      const hiddenTag = document.createElement('span');
      hiddenTag.className = 'session-search-result-hidden'; hiddenTag.dataset.hiddenSession = hiddenId; hiddenTag.textContent = ' · 已隐藏';
      side.append(hiddenTag);
    }
    const line = document.createElement('p'); line.className = 'session-search-palette-line';
    // 第二行要给标题之外的信息：最相关的是标题本身时，改用命中的提问或回答。
    const best = hit.bestMatch && hit.bestMatch.scope !== 'title' ? hit.bestMatch.text : '';
    const lineText = [best, hit.questionExcerpt, hit.answerExcerpt].find(text => text && String(text).trim() && String(text).trim() !== String(hit.title || '').trim()) || '';
    appendHighlightedText(document, line, lineText, queryInput.value);
    row.append(dot, title, side);
    if (lineText) row.append(line);
    row.title = '双击进入会话并定位到命中的那句';
    // 点行不抢输入框的焦点：点完照样能按回车、上下键、Tab（Antigravity 审查 P1-1）。
    row.addEventListener('mousedown', event => { if (event.button === 0) event.preventDefault(); });
    row.addEventListener('click', () => {
      // 先动过筛选下拉框再点结果：焦点回到输入框，回车、上下键、Tab 照常（复审第 9 条）。
      if (document.activeElement !== queryInput) queryInput.focus({ preventScroll: true });
      if (activeIndex !== index || (!peekMatches.length && !peekLoading)) void selectResult(index);
    });
    row.addEventListener('dblclick', () => { void openSelectedHit({ focus: true }); });
    return row;
  }

  function createResultRow(hit, index) {
    if (paletteMode) return createPaletteRow(hit, index);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'session-search-result';
    button.dataset.resultIndex = String(index);
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', String(index === activeIndex));
    const line = document.createElement('div');
    line.className = 'session-search-result-line';
    const provider = document.createElement('span');
    const meta = providerMeta(hit.provider);
    provider.className = `session-search-result-provider ${meta.className}`;
    const dot = document.createElement('span');
    dot.className = 'provider-dot';
    provider.append(dot, document.createTextNode(meta.label));
    const time = document.createElement('time');
    time.className = 'session-search-result-time';
    const timestamp=lastRequest?.sort==='conversationTime'?hit.lastConversationAt:hit.newestMatchedEventAt;
    time.textContent = timestamp ? formatSearchTime(timestamp) : '标题记录';
    time.title = timestamp ? new Date(timestamp).toLocaleString('zh-CN') : '标题没有命中消息时间';
    line.append(provider, time);

    const title = document.createElement('div');
    title.className = 'session-search-result-title';
    appendHighlightedText(document, title, hit.title || '未命名会话', queryInput.value);
    const snippet = document.createElement('div');
    snippet.className = 'session-search-result-snippet';
    appendHighlightedText(document, snippet, hit.bestMatch && hit.bestMatch.text || '', queryInput.value);
    const question=document.createElement('div');question.className='session-search-result-question';
    const project=projectForCwd(projectLibrary, hit.cwd)?.name || hit.cwd?.split(/[\\/]/).filter(Boolean).pop();
    if(project) {const tag=document.createElement('span');tag.className='session-search-result-project';tag.textContent=project+' · ';question.append(tag);}
    appendHighlightedText(document,question,hit.questionExcerpt || hit.bestMatch?.text || '打开阅读完整对话',queryInput.value);
    if(hit.answerExcerpt) {snippet.replaceChildren();appendHighlightedText(document,snippet,'答：'+hit.answerExcerpt,queryInput.value);}
    const metaRow = document.createElement('div');
    metaRow.className = 'session-search-result-meta';
    for (const text of [
      ...(hit.matchReasons || [resultScopeLabel(hit.bestMatch && hit.bestMatch.scope)]),
      projectForCwd(projectLibrary, hit.cwd)?.name || null,
      `${Number(hit.matchCount) || 1} 处命中`,
      hit.turnCount ? `${hit.turnCount} 条记录` : null,
    ].filter(Boolean)) {
      const chip = document.createElement('span');
      chip.className = 'session-search-meta-chip';
      chip.textContent = text;
      chip.title = text;
      metaRow.appendChild(chip);
    }
    const icon=document.createElement('span');icon.className='session-search-result-icon';icon.setAttribute('aria-hidden','true');
    icon.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M6 3h8l4 4v14H6zM14 3v5h4M9 12h6M9 16h4"/></svg>';
    const body=document.createElement('div');body.className='session-search-result-body';body.append(title,question);
    if(hit.answerExcerpt && queryInput.value.trim()) body.append(snippet);
    const enter=document.createElement('span');enter.className='session-search-result-enter';enter.textContent='↵';enter.setAttribute('aria-hidden','true');
    button.title=[hit.title, ...[...metaRow.children].map(el=>el.textContent)].filter(Boolean).join(' · ');
    button.append(icon,body,line,enter);
    button.addEventListener('click', () => {void selectResult(index, { read: true });});
    button.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const next = stepVisible(index, event.key === 'ArrowDown' ? 1 : -1);
        if (next >= 0) void selectResult(next, { focusRow: true });
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (event.ctrlKey || event.metaKey) {void selectResult(index);void openSelectedHit({ focus: true });}
        else void selectResult(index, { read: true });
      }
    });
    return button;
  }

  // 摘要行第二行写明当前范围，让「只搜了最近 7 天的提问」一眼可见；窄范围时给一个「扩大搜索」。
  function scopeSummary() {
    if (browsingCatalogue()) return '';
    const scopeLabel = activeScope === 'user' || activeScope === 'assistant' || activeScope === 'title' ? SCOPE_LABELS[activeScope]
      : activeScope === 'all' ? '全部内容' : '对话内容';
    const timeLabel = timeSelect.selectedOptions[0]?.textContent || '不限时间';
    return `范围：${scopeLabel} · ${timeLabel}`;
  }
  let widenButton = null;
  function updateWidenButton() {
    const narrow = !browsingCatalogue() && (activeScope === 'user' || activeScope === 'title' || activeScope === 'assistant' || timeSelect.value !== 'all');
    if (!narrow) { if (widenButton) widenButton.hidden = true; return; }
    if (!widenButton) {
      widenButton = document.createElement('button');
      widenButton.type = 'button'; widenButton.id = 'session-search-widen'; widenButton.className = 'session-search-widen';
      widenButton.textContent = '扩大到全部时间与 AI 回答';
      widenButton.title = '本次改搜全部时间的提问和 AI 回答（走全文库，稍慢）；默认范围不变';
      // 一次性扩大：不写进记住的范围，下次打开仍沿用用户设置或「全部内容 + 最近 7 天」。
      widenButton.addEventListener('click', () => { setScope('dialogue'); timeSelect.value = 'all'; scheduleSearch(); });
      summaryRoot.after(widenButton);
    }
    widenButton.hidden = false;
  }

  let archiveCollapsed=new Set();
  try { const saved=JSON.parse(window.localStorage.getItem(ARCHIVE_COLLAPSE_KEY)||'[]'); if(Array.isArray(saved)) archiveCollapsed=new Set(saved.filter(k=>typeof k==='string')); } catch { /* Display preference only. */ }
  // 只在「归档」页签、且侧栏开了目录功能时分组；其余页签保持原来的平铺排序。
  function archiveGroups(hits) {
    const folders=options.sidebarFolders || window.__hubSidebarFolders;
    if(activeScope!=='dormant' || !folders?.originOf || !hits.length) return null;
    const byHub=new Map(), byMeeting=new Map();
    for(const entry of titleIndex) {
      if(!entry.folderKey) continue;
      if(entry.hubSessionId) byHub.set(entry.hubSessionId,entry.folderKey);
      if(entry.meetingId) byMeeting.set(entry.meetingId,entry.folderKey);
    }
    return groupArchiveHits(hits,{
      folderKeyOf: hit => (hit.meetingId && byMeeting.get(hit.meetingId)) || (hit.hubSessionId && byHub.get(hit.hubSessionId)) || hit.folderKey || null,
      originOf: key => folders.originOf(key),
      folderOrder: (folders.getState?.().folders || []).map(folder => folder.id),
    });
  }
  // 归档分组折叠后，被折叠的会话仍占 results 的下标；键盘上下只在看得见的行之间走。
  function firstVisibleIndex() {
    const row=resultsRoot.querySelector('[data-result-index]');
    return row?Number(row.dataset.resultIndex):-1;
  }
  function stepVisible(index, direction) {
    let next=index;
    for(let step=0;step<results.length;step++) {
      next=(next+direction+results.length)%results.length;
      if(resultsRoot.querySelector(`[data-result-index="${next}"]`)) return next;
    }
    return -1;
  }

  function renderResults(source, titles = [], visible = lastRequest?.limit || 50) {
    const response = titles.length ? mergeArchivePage(source, titles, lastRequest, visible) : source;
    // 标题结果会被稍后到达的全文结果替换。记录实际收到按键的行，不能用高亮或旧行号猜测。
    const focusedRow = document.activeElement;
    const focusedHit = !paletteMode && focusedRow?.classList.contains('session-search-result')
      && resultsRoot.contains(focusedRow) ? results[Number(focusedRow.dataset.resultIndex)] : null;
    const selected=results[activeIndex], previousPreview=activePreview;
    lastResponse=response;
    updateFacets(response);
    // 正式结果沿用全文索引的筛选和排序，仅归档中无全文记录的终端补入本地标题。
    const indexedResults=Array.isArray(response.results)?response.results:[];
    const preliminary=response.pendingFullText || (response.indexing && !indexedResults.length);
    // 合并只在浮层做：旧版阅读层只读代表记录，合并了会让同会话其他记录的命中看不到（审查 P1-2）。
    results=paletteMode?foldSessionHits(preliminary?lastTitleHits.slice():indexedResults):(preliminary?lastTitleHits.slice():indexedResults);
    const total=Number(response.totalSessions)||results.length;
    const partial=response.state==='partial'||response.pendingFullText||response.indexing;
    summaryRoot.firstElementChild.textContent=`${queryInput.value.trim()?'搜索结果':'最近的对话'} · ${partial?'至少 ':''}${total}${partial?' · 继续检索中':''}`;
    summaryRoot.lastElementChild.textContent=preliminary?'标题预备结果':scopeSummary();
    updateWidenButton();
    summaryRoot.title=`${Number(response.queryMs)||0} ms · ${preliminary?'标题预备结果':'条件已生效'}`;
    if(conditions && lastRequest) {
      const r=lastRequest;
      const date=r.time.from==null?'不限时间':`${new Date(r.time.from).toLocaleString('zh-CN')} — ${new Date(r.time.to).toLocaleString('zh-CN')}`;
      conditions.textContent=`${r.time.field==='conversationTime'?'会话活动':'消息发生'}：${date} · ${r.time.timeZone} · ${r.scopes.map(x=>SCOPE_LABELS[x]).join(' / ')}${r.projectName?' · '+r.projectName:''}`;
      if(r.time.from!=null && response.coverage?.unknownTimeSources) conditions.textContent+=` · ${response.coverage.unknownTimeSources} 个来源时间未知`;
    }
    if(!partial && response.queryId && response.queryId!==lastRecordedQueryId) {
      lastRecordedQueryId=response.queryId;
      try { recordSearch(window.localStorage,{query:queryInput.value,sessions:total,matches:response.totalMatches||0}); } catch { /* Optional recent-search history. */ }
    }
    if(!results.length) {
      activeIndex=-1;activePreview=null;
      if(paletteMode) {peekSequence+=1;peekMatches=[];peekLoading=false;peekRoot.hidden=true;}
      resultsRoot.replaceChildren(createStaticEmpty(document,{title:partial?'正在检索其余记录':'当前条件下没有匹配',detail:partial?'已找到的结果会陆续出现。':'试试明确的关键词、项目名或标题；时间和内容范围已应用。',busy:partial}));
      previewRoot.replaceChildren(createStaticEmpty(document,{title:'选中会话，查看相关问答',detail:'问题、答复、命中位置和产物会在这里显示。'}));
      return;
    }
    const groups=archiveGroups(results);
    if(groups) results=groups.flatMap(group=>group.hits);
    activeIndex=selected?results.findIndex(hit=>sameSession(hit,selected)):-1;
    const fragment=document.createDocumentFragment();
    if(groups) {
      let index=0;
      for(const group of groups) {
        const collapsed=archiveCollapsed.has(group.key), section=document.createElement('section');
        section.className='session-search-archive-group';section.dataset.archiveGroup=group.key;
        const header=document.createElement('button');header.type='button';header.className='session-search-archive-group-header';
        header.setAttribute('aria-expanded',String(!collapsed));
        header.title=group.deleted?`原目录“${group.name}”已删除；恢复这些会话时会放回“未分类”`:collapsed?'展开这个目录':'收起这个目录';
        const arrow=document.createElement('span');arrow.setAttribute('aria-hidden','true');arrow.textContent=collapsed?'▸':'▾';
        const name=document.createElement('span');name.className='session-search-archive-group-name';name.textContent=group.name;
        const count=document.createElement('span');count.className='session-search-archive-group-count';count.textContent=String(group.hits.length);
        header.append(arrow,name);
        if(group.deleted) {const note=document.createElement('span');note.className='session-search-archive-group-note';note.textContent='原目录已删除';header.append(note);}
        header.append(count);
        header.addEventListener('click',()=>{
          if(archiveCollapsed.has(group.key)) archiveCollapsed.delete(group.key); else archiveCollapsed.add(group.key);
          try {window.localStorage.setItem(ARCHIVE_COLLAPSE_KEY,JSON.stringify([...archiveCollapsed]));} catch { /* Display preference only. */ }
          renderResults(source, titles, visible);
        });
        section.append(header);
        for(const hit of group.hits) { if(!collapsed) section.append(createResultRow(hit,index)); index++; }
        fragment.append(section);
      }
    } else results.forEach((hit,index)=>fragment.append(createResultRow(hit,index)));
    if(response.nextPageCursor || response.moreArchiveTitles) {
      const more=document.createElement('button');more.type='button';more.className='session-search-load-more';more.textContent='加载更多会话';
      let restart=false;
      more.addEventListener('click',async()=>{
        if(restart) {void performSearch({immediate:true});return;}
        const seq=searchSequence;more.disabled=true;
        const expanded = visible + (lastRequest?.limit || 50);
        if (!response.nextPageCursor) { renderResults(source, titles, expanded); return; }
        try {
          const next=await ipcRenderer.invoke('search-past-sessions',{...lastRequest,cursor:response.nextPageCursor});
          if(seq!==searchSequence || !isOpen()) return;
          if(next.error) throw new Error(next.error);
          const previous = titles.length ? source.results || [] : results;
          renderResults({...next,results:[...previous,...next.results]}, titles, expanded);
        } catch(error) { if(seq===searchSequence) {restart=true;more.disabled=false;more.textContent=error.message+' · 重新搜索';} }
      });
      fragment.append(more);
    }
    resultsRoot.replaceChildren(fragment);
    if(groups && activeIndex>=0 && !resultsRoot.querySelector(`[data-result-index="${activeIndex}"]`)) activeIndex=-1;
    if(activeIndex>=0 && (previousPreview || paletteMode)) {
      activePreview=previousPreview;
      resultsRoot.querySelector(`[data-result-index="${activeIndex}"]`)?.classList.add('active');
      const current=results[activeIndex];
      const changed=(!selected.indexed && current.indexed) || selected.bestMatch?.eventId!==current.bestMatch?.eventId || (current.foldedHits?.length||1)!==(selected.foldedHits?.length||1);
      // 浮层：底部预览是空的（刚重新打开、上次读取被新搜索作废）也要重读，否则会一直空着、Tab 无效。
      if(paletteMode) { if(changed || peekQuery!==queryInput.value.trim() || (!peekMatches.length && !peekLoading)) void loadPeek(current); }
      else if(changed) void loadPreview(current);
    } else {
      const target=activeIndex<0?firstVisibleIndex():activeIndex;
      if(target<0 && paletteMode) {peekSequence+=1;peekMatches=[];peekIndex=0;peekLoading=false;peekRoot.replaceChildren();peekRoot.hidden=true;}
      void selectResult(target);
    }
    // 只把按键交还给同一条可见结果。重名、已收起、切回输入框或另有控件接管时不移焦。
    if (focusedHit && isOpen() && document.activeElement === document.body) {
      const matches = results.filter(hit => sameSession(hit, focusedHit));
      const target = matches.length === 1 ? matches[0]
        : matches.find(hit => focusedHit.sessionKey && hit.sessionKey === focusedHit.sessionKey);
      if (target) resultsRoot.querySelector(`[data-result-index="${results.indexOf(target)}"]`)?.focus();
    }
    announce(`${partial?'至少':''}${total} 个会话，条件已生效`);
  }

  function renderSearchError(error) {
    // 出错时上一次的结果不能再被回车打开（Antigravity 审查 P1-6）。
    results = []; activeIndex = -1; peekSequence += 1; peekMatches = []; peekLoading = false;
    if (peekRoot) { peekRoot.replaceChildren(); peekRoot.hidden = true; }
    summaryRoot.firstElementChild.textContent = '搜索失败';
    summaryRoot.lastElementChild.textContent = '';
    resultsRoot.replaceChildren(createStaticEmpty(document, {
      title: '本地索引暂时不可用',
      detail: error && error.message ? error.message : String(error || '未知错误'),
      className: 'error',
    }));
    announce('搜索失败');
  }

  let autoWidened = false;
  async function performSearch({ immediate = false } = {}) {
    if(searchTimer) {clearTimeoutFn(searchTimer);searchTimer=null;}
    const request={...searchRequest()};
    const seq=++searchSequence;request.requestId=String(seq);
    if(browsingCatalogue()) refreshTitleIndex();
    // Catalogue facets select sessions only. Their metadata timestamps must not
    // pre-filter the backend's message-time query.
    const entries=browsingCatalogue()?catalogueFilter({...request,timeRange:'all'}):null;
    if(entries) request.sessionFilter={hubSessionIds:entries.map(e=>e.hubSessionId).filter(Boolean),meetingIds:entries.map(e=>e.meetingId).filter(Boolean)};
    lastRequest=request;
    lastTitleHits=request.query?localTitleHits(request):[];
    if(!request.query && browsingCatalogue() && !lastStatus?.ready) lastTitleHits=entries.map(catalogueHit);
    if(!immediate) {
      renderResults({results:[],totalSessions:0,pendingFullText:true});
      const fast=activeScope==='user' && FAST_TIME_RANGES.includes(timeSelect.value);
      searchTimer=setTimeoutFn(()=>performSearch({immediate:true}),fast?60:160);return;
    }
    try {
      const titles = archivedTerminalTitles(entries, activeScope, request);
      let cursor=null;
      do {
        const response=await ipcRenderer.invoke('search-past-sessions',{...request,...(cursor?{cursor}:{})});
        if(seq!==searchSequence || !isOpen()) return;
        if(response?.error) throw new Error(response.error);
        if (request.query && request.timeRange === '7d' && response?.state === 'complete'
            && !response.indexing && response.totalSessions === 0 && !response.results?.length) {
          // 只放宽这次查询，不改用户保存的时间偏好，也不重置来源、项目和作者筛选。
          timeSelect.value = 'all';
          autoWidened = true;
          return performSearch({ immediate: true });
        }
        renderResults(response||{}, titles);
        if (autoWidened) summaryRoot.lastElementChild.textContent = '近 7 天无结果，已查全部时间';
        if(response?.status) renderStatus(response.status);
        if(response?.refreshing) void refreshStatus({repeat:true});
        cursor=response?.continuationCursor;
        if(cursor) await new Promise(resolve=>setTimeoutFn(resolve,25));
      } while(cursor && seq===searchSequence && isOpen());
    } catch(error) {if(seq===searchSequence && isOpen()) renderSearchError(error);}
  }

  function previewLabel(item) {
    if (item.role === 'user') return '我的提问';
    if (item.role === 'assistant') return item.speaker || 'AI 回答';
    if (item.role === 'tool') return '工具 / 文件';
    return resultScopeLabel(item.scope);
  }

  async function openReaderPath(filePath, cwd) {
    if(typeof openPath!=='function') throw new Error('文件打开功能尚未就绪');
    const sequence=previewSequence;
    const result=await openPath(filePath,{cwd});
    if(result?.ok===false) throw new Error(result.error || '无法打开文件');
    // Hub previews and file manager live underneath this modal. Reveal them
    // only after a successful navigation; a failed open keeps the reader here.
    if(sequence===previewSequence && isOpen() && ['preview','file-manager'].includes(result?.type)) {
      // Search can now be entered from the full-width writing workspace.
      // Reveal the existing preview only after its navigation succeeds.
      window.__writingHide?.();
      window.__rulesHide?.();
      close({restoreFocus:false});
    }
  }

  function renderPreview(hit, preview) {
    if(!preview?.session || preview.error) {
      previewRoot.replaceChildren(createStaticEmpty(document,{title:'暂时无法读取原文',detail:preview?.error || '原始记录可能正在写入或已被移动。',className:'error'}));return;
    }
    activePreview=preview;
    const header=document.createElement('header');header.className='session-search-preview-header';
    const heading=document.createElement('div');heading.className='session-search-preview-heading';
    const title=document.createElement('h3');title.textContent=preview.session.title||hit.title;
    const meta=document.createElement('p');meta.textContent=[providerMeta(hit.provider).label,projectForCwd(projectLibrary, preview.session.cwd || hit.cwd)?.name || preview.session.cwd,`${preview.totalRecords||0} 条原始记录`].filter(Boolean).join(' · ');
    heading.append(title,meta);
    const actions=document.createElement('div');actions.className='session-search-preview-actions';
    const action=(text,fn,primary=false)=>{const b=document.createElement('button');b.type='button';b.className='session-search-action'+(primary?' primary':'');b.textContent=text;b.addEventListener('click',fn);return b;};
    const copy=action('复制引用',()=>copyReference(hit,preview,copy));
    const open=action(hit.provider==='meeting'?'打开群聊':'继续会话',()=>openSelectedHit({focus:true}),true);open.dataset.searchAction='open';
    actions.append(copy,open);header.append(heading,actions);
    const tabs=document.createElement('nav');tabs.className='session-search-preview-tabs';
    for(const [mode,label] of [['overview','会话概览'],['hits','命中位置'],['conversation','原始对话'],['artifacts','产物']]) {
      const button=action(label,()=>{previewMode=mode;previewPage={};void loadPreview(hit);});button.dataset.previewMode=mode;button.classList.toggle('active',previewMode===mode);tabs.append(button);
    }
    const context=document.createElement('div');context.className='session-search-preview-context';
    if(preview.sourceAvailability==='missing') {const note=document.createElement('p');note.className='session-search-notice';note.textContent='原始文件已移动或不存在，当前显示保存的历史索引。';context.append(note);}
    if(previewMode==='artifacts') {
      if(!preview.artifacts?.length) context.append(createStaticEmpty(document,{title:'这段问答未发现可打开的产物',detail:'原文中的历史路径仍可在“原始对话”里查看。'}));
      for(const artifact of preview.artifacts||[]) {
        const button=action(artifact.name||artifact.path,async()=>{try {await openReaderPath(artifact.path,preview.session.cwd);} catch(e) {announce(e.message);button.textContent='无法打开：'+e.message;}});
        button.classList.add('session-search-artifact');button.title=artifact.path;context.append(button);
      }
    } else {
      if(preview.beforeCursor) context.append(action('加载前面的原文',()=>loadPreview(hit,{beforeEventId:preview.beforeCursor})));
      for(const item of preview.context||[]) {
        const turn=document.createElement(item.scope==='tool'?'details':'article');
        turn.className=`session-search-preview-turn ${item.role==='user'?'user':''} ${item.isMatch?'match':''}`;
        if(item.isMatch) turn.dataset.searchMatch='1';
        const label=document.createElement(item.scope==='tool'?'summary':'div');label.className='session-search-preview-meta';
        label.textContent=`${previewLabel(item)} · ${item.isMatch?'命中原文':'相关原文'}${item.timestamp?' · '+new Date(item.timestamp).toLocaleString('zh-CN'):''}`;
        turn.append(label);
        if(cardRenderer && item.scope!=='tool' && item.scope!=='title') {
          const rendered=cardRenderer.renderReadOnlyCard({id:item.eventId,role:item.role,text:item.text,ts:item.timestamp,kind:hit.provider,model:item.speaker});
          rendered.classList.add('session-search-native-card');turn.append(rendered);
          rendered.addEventListener('click',async event=>{const link=event.target.closest('a');if(!link) return;event.preventDefault();event.stopPropagation();try {await openReaderPath(link.getAttribute('href'),preview.session.cwd);} catch(error) {announce(error.message);const note=document.createElement('p');note.className='session-search-notice';note.textContent='无法打开：'+error.message;rendered.append(note);}});
        } else {
          const text=document.createElement('div');text.className='session-search-preview-text';appendHighlightedText(document,text,item.text||'',queryInput.value);turn.append(text);
        }
        if(item.truncated && !item.expanded) turn.append(action(`展开这条原文（共 ${item.fullLength} 字符）`,()=>loadPreview(hit,{expandEventId:item.eventId,textOffset:0})));
        if(item.expanded && item.nextTextOffset) turn.append(action('读取下一段原文',()=>loadPreview(hit,{expandEventId:item.eventId,textOffset:item.nextTextOffset})));
        context.append(turn);
      }
      if(preview.omittedRecords) context.append(action(`本轮另有 ${preview.omittedRecords} 条记录 · 查看全部`,()=>{previewMode='conversation';void loadPreview(hit);}));
      if(preview.afterCursor) context.append(action('加载后面的原文',()=>loadPreview(hit,{afterEventId:preview.afterCursor})));
    }
    previewRoot.replaceChildren(header,tabs,context);
  }

  async function loadPreview(hit,extra={}) {
    const seq=++previewSequence;
    if(extra.afterEventId || extra.beforeEventId) previewPage={...(extra.afterEventId?{afterEventId:extra.afterEventId}:{beforeEventId:extra.beforeEventId})};
    try {
      const preview=hit.titleOnly && !hit.indexed?{session:hit,context:[{role:'title',scope:'title',text:hit.title,isMatch:true}],sourceAvailability:'metadata-only'}:
        await ipcRenderer.invoke('get-session-search-preview',{sessionKey:hit.sessionKey,eventId:hit.bestMatch?.eventId,query:queryInput.value.trim(),filters:{scopes:lastRequest?.scopes,time:lastRequest?.time},mode:previewMode==='artifacts'?'overview':previewMode,...previewPage,...extra});
      if(seq===previewSequence && isOpen() && sameSession(results[activeIndex],hit)) renderPreview(hit,preview);
    } catch(error) {if(seq===previewSequence && isOpen()) renderPreview(hit,{error:error.message});}
  }

  async function selectResult(index, { focusRow = false, read = false } = {}) {
    if(!Number.isInteger(index) || index<0 || index>=results.length) return;
    activeIndex=index;activePreview=null;previewMode='overview';previewPage={};
    for(const row of resultsRoot.querySelectorAll('.session-search-result')) {
      const active=Number(row.dataset.resultIndex)===index;
      row.classList.toggle('active',active);row.setAttribute('aria-selected',String(active));
      if(active) {row.scrollIntoView({block:'nearest'});if(focusRow) row.focus();}
    }
    if(paletteMode && !read) { await loadPeek(results[index]); return; }
    if(read) {
      reader.hidden=false;
      overlay.classList.add('reading');
      readerClose.focus();
      home.inert=true;
      previewRoot.replaceChildren(createStaticEmpty(document,{title:'正在读取对话',detail:'读取已保存的历史记录…',busy:true}));
      await loadPreview(results[index]);
    }
  }

  function closeReader({ restoreFocus = true } = {}) {
    previewSequence += 1;
    reader.hidden=true;
    home.inert=false;
    overlay.classList.remove('reading');
    activePreview=null;
    previewRoot.replaceChildren();
    if(restoreFocus) queryInput.focus();
  }

  function updateAdvancedFilters() {
    const count=Number(activeAgent!=='all')+Number(activeScope!==DEFAULT_SEARCH_SCOPE)+Number(timeField.value!=='eventTime')+
      Number(sortSelect.value!==(queryInput.value.trim()?'relevance':'conversationTime'))+
      Number(ADVANCED_PROVIDERS.includes(activeProvider));
    filterToggle.textContent=count?`筛选 · ${count}`:'筛选';
    filterToggle.classList.toggle('active',count>0);
  }

  function renderRecentSearches() {
    suggestions.replaceChildren();
    const recent=readRecent(window.localStorage).slice(0,4);
    suggestions.hidden=!recent.length;
    if(!recent.length) return;
    const label=document.createElement('span');label.textContent='最近找过';suggestions.append(label);
    for(const entry of recent) {
      const button=document.createElement('button');button.type='button';button.textContent=entry.query;
      button.title=entry.query;button.addEventListener('click',()=>{queryInput.value=entry.query;scheduleSearch();queryInput.focus();});
      suggestions.append(button);
    }
  }

  async function copyReference(hit, preview, button) {
    const match = (preview.context || []).find(item => item.isMatch) || preview.context[0] || {};
    const text = [
      `【搜索历史 · ${providerMeta(hit.provider).label}】${hit.title || '未命名会话'}`,
      match.timestamp ? formatAbsolute(match.timestamp) : '',
      match.text || hit.bestMatch && hit.bestMatch.text || '',
    ].filter(Boolean).join('\n');
    try {
      if (clipboard && typeof clipboard.writeText === 'function') clipboard.writeText(text);
      else if (window.navigator.clipboard) await window.navigator.clipboard.writeText(text);
      const original = button.textContent;
      button.textContent = '已复制';
      setTimeoutFn(() => { if (button.isConnected) button.textContent = original; }, 900);
    } catch (error) {
      announce(`复制失败：${error.message}`);
    }
  }

  async function openSelectedHit({ focus }) {
    const selected = results[activeIndex];
    if (!selected) return;
    const hit = hitForOpen(selected);
    const preview = paletteMode ? null : activePreview;
    close({ restoreFocus: false });
    try {
      await openHit(hit, { focus: !!focus, preview, query: queryInput.value });
    } catch (error) {
      console.warn('[session-search] open hit failed:', error);
      // 批 D（D53）：搜索面板此时已关，改右下角轻提示，不弹模态框。
      const text = `打开历史会话失败：${error && error.message ? error.message : String(error)}`;
      const toast = window.__hubErrorToast || window.__hubToast; if (typeof toast === 'function') toast(text); else require('./ui-feedback').showHubAlert(text);
    }
  }

  function scheduleSearch() {
    closeReader({restoreFocus:false});
    // A previous IPC response may already be in flight when the user changes
    // provider/scope/query. Invalidate it immediately, not 160 ms later when
    // the debounced replacement request starts, or stale Codex results can
    // briefly render under an already-active “群聊” filter.
    searchSequence += 1;
    previewSequence += 1;
    results = [];
    activeIndex = -1;
    activePreview = null;
    lastResponse = null;
    peekSequence += 1; peekMatches = []; peekIndex = 0; peekLoading = false;
    // 以前这里会先铺一屏「正在搜索」转圈，等 160ms 防抖 + IPC 回来才有内容。
    // 现在 performSearch 会**同步**先把标题层结果画出来，再去跑全文，
    // 所以不需要这个中间态 —— 转圈本身就是用户抱怨的「感觉很慢」。
    void performSearch({ immediate: false });
    updateAdvancedFilters();
  }

  function showIndexDetails() {
    if(!indexDetails) return;
    indexDetails.hidden=!indexDetails.hidden;
    statusButton.setAttribute('aria-expanded',String(!indexDetails.hidden));
    if(indexDetails.hidden) return;
    const status=lastStatus||{};indexDetails.replaceChildren();
    const p=document.createElement('p');p.textContent=`${status.index?.sessions||0} 个会话 · ${status.index?.documents||0} 条记录。上次同步：${status.lastRefreshAt?new Date(status.lastRefreshAt).toLocaleString('zh-CN'):'首次整理中'}。${status.lastError||''}`;indexDetails.append(p);
    const sync=document.createElement('button');sync.type='button';sync.textContent='同步变化内容';sync.addEventListener('click',()=>forceRefresh(false));indexDetails.append(sync);
    const advanced=document.createElement('details');const summary=document.createElement('summary');summary.textContent='高级诊断';advanced.append(summary);
    const note=document.createElement('p');note.textContent='仅在索引损坏或解析规则变化时重新构建；常规保存会自动同步。';advanced.append(note);
    const rebuild=document.createElement('button');rebuild.type='button';rebuild.textContent='重新构建全部索引';// 批 D（D68）：重建不影响现有索引，去掉确认框；点下后按钮就地显示「正在重建…」直到完成。
    rebuild.addEventListener('click',async()=>{if(rebuild.disabled)return;rebuild.disabled=true;rebuild.textContent='正在重建…';try{await forceRefresh(true);}finally{rebuild.disabled=false;rebuild.textContent='重新构建全部索引';}});advanced.append(rebuild);indexDetails.append(advanced);
  }
  async function forceRefresh(force=false) {
    try {
      const status=await ipcRenderer.invoke('refresh-session-search',{force,immediate:true});
      renderStatus(status);if(status?.lastError && !status.ready) throw new Error(status.lastError);
      await performSearch({immediate:true});
    } catch(error) {announce(`同步失败：${error.message}`);renderStatus({...lastStatus,lastError:error.message,refreshing:false});}
  }

  // 2026-08-27：允许带查询词打开——工作台的「常用搜索」点一下要直接搜，
  // 不能只把面板弹出来让人重敲一遍。
  function open({ query, scope, embedded = false } = {}) {
    autoWidened = false;
    paletteMode = isPaletteLayout(window.localStorage);
    if (!embedded && !paletteMode && window.hubWorkspaces) return window.hubWorkspaces.open('review', 'history', { query, scope });
    if (!overlay) return;
    // 浮层版从任何页面直接弹出；回顾页开着就先收起，避免两处同时出现。
    if (paletteMode && window.hubWorkspaces?.isOpen?.()) window.hubWorkspaces.close();
    // 审查 P0：上次的结果和选中行不留到这次。否则新结果回来前按回车，会打开上一次搜索的会话。
    results = []; activeIndex = -1; activePreview = null; lastResponse = null;
    peekSequence += 1; peekMatches = []; peekIndex = 0; peekLoading = false;
    resultsRoot.replaceChildren();
    applyLayout();
    searchSequence += 1;
    previewSequence += 1;
    if (searchTimer) { clearTimeoutFn(searchTimer); searchTimer = null; }
    setScope(scope || rememberedSearchScope(window.localStorage));
    if (scope === 'dormant' || scope === 'pinned') {
      queryInput.value = ''; setProvider('all'); setAgent('all');
      timeSelect.value = 'all'; projectSelect.value = '';
    } else timeSelect.value = rememberedSearchTime(window.localStorage, timeSelect);
    if (typeof query === 'string') queryInput.value = query.trim();
    returnFocusElement = document.activeElement && typeof document.activeElement.focus === 'function'
      ? document.activeElement
      : document.getElementById('unisearch-input');
    overlay.style.display = 'flex';
    closeReader({restoreFocus:false});newResults.hidden=true;
    advanced.hidden=!(scope==='dormant' || scope==='pinned'
      || (paletteMode && (activeAgent!=='all' || !['all','dialogue'].includes(activeScope) || !!projectSelect.value
        || (timeField && timeField.value!=='eventTime') || ['deepseek','kimi','gemini'].includes(activeProvider))));
    filterToggle.setAttribute('aria-expanded',String(!advanced.hidden));
    renderRecentSearches();
    // 每次打开重建一次即时标题索引：期间可能新建/改名/关闭过会话。
    // 682 条实测亚毫秒，放在同步路径上不影响弹窗打开。
    refreshTitleIndex();
    renderProjectLibrary();
    void loadProjectLibrary();
    void refreshStatus({ repeat: true });
    void performSearch({ immediate: true });
    updateAdvancedFilters();
    // 从顶栏切入浮层时立即移交键盘，避免首帧前的 Esc 仍由顶栏处理。
    if (paletteMode) queryInput.focus();
    window.requestAnimationFrame(() => {
      if (!isOpen()) return;
      queryInput.focus();
      queryInput.select();
    });
  }

  function close({ restoreFocus = true } = {}) {
    if (!overlay) return;
    closeReader({restoreFocus:false});
    overlay.style.display = 'none';
    peekSequence += 1; peekMatches = []; peekIndex = 0; peekLoading = false;
    peekRoot.replaceChildren(); peekRoot.hidden = true;
    projectLoadSequence += 1;
    searchSequence += 1;
    previewSequence += 1;
    if (searchTimer) { clearTimeoutFn(searchTimer); searchTimer = null; }
    if (statusTimer) { clearTimeoutFn(statusTimer); statusTimer = null; }
    if (restoreFocus && returnFocusElement && returnFocusElement.isConnected) {
      const focusTarget = returnFocusElement;
      window.requestAnimationFrame(() => focusTarget.focus());
    }
    returnFocusElement = null;
    window.hubWorkspaces?.panelClosed('search');
  }

  queryInput.addEventListener('input', () => {
    if (autoWidened) { timeSelect.value = '7d'; autoWidened = false; }
    scheduleSearch();
  });
  queryInput.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!results.length) return;
      event.preventDefault();
      const next = activeIndex < 0 ? firstVisibleIndex() : stepVisible(activeIndex, event.key === 'ArrowDown' ? 1 : -1);
      if (next >= 0) void selectResult(next, { focusRow: false });
      return;
    }
    if (event.key === 'Enter' && results.length) {
      event.preventDefault();
      if (paletteMode) {
        if (activeIndex >= 0) { void openSelectedHit({ focus: true }); return; }
        const seq = searchSequence;
        // 归档目录全部收起时没有可见行：回车不打开藏起来的会话（移植审查 P1-4）。
        const first = firstVisibleIndex();
        if (first < 0) return;
        void selectResult(first).then(() => { if (isOpen() && seq === searchSequence) void openSelectedHit({ focus: true }); });
        return;
      }
      if (event.ctrlKey || event.metaKey) { if (activeIndex >= 0) void openSelectedHit({ focus: true }); }
      else { const target = activeIndex < 0 ? firstVisibleIndex() : activeIndex; if (target >= 0) void selectResult(target, { read: true }); }
    }
  });
  providerRoot.addEventListener('click', (event) => {
    const button = event.target.closest('[data-provider]');
    if (!button) return;
    setProvider(button.dataset.provider);
    scheduleSearch();
  });
  agentRoot.addEventListener('click', event => {
    const button = event.target.closest('[data-agent]');
    if (!button) return;
    setAgent(button.dataset.agent); scheduleSearch();
  });
  document.addEventListener('sidebar:open-search', event => open(event.detail || {}));
  setProvider(activeProvider);
  setAgent(activeAgent);
  scopeRoot.addEventListener('click', (event) => {
    const button = event.target.closest('[data-scope]');
    if (!button) return;
    setScope(button.dataset.scope);
    timeSelect.value = timeRangeForScope(activeScope, timeSelect.value);
    if (REMEMBERED_SCOPES.includes(activeScope)) { try { window.localStorage.setItem(SCOPE_STORAGE_KEY, activeScope); } catch { /* Optional UI preference. */ } }
    scheduleSearch();
  });
  timeSelect.addEventListener('change', () => { autoWidened = false; try { window.localStorage.setItem(TIME_STORAGE_KEY, timeSelect.value); } catch { /* Optional UI preference. */ } });
  for (const select of [timeSelect, projectSelect, sortSelect, timeField].filter(Boolean)) select.addEventListener('change', () => { if(queryInput.value.trim()) {try { window.localStorage.setItem('hub.search.sort',sortSelect.value); } catch {}} scheduleSearch(); });
  projectSelect.addEventListener('change', renderProjectLibrary);
  sortSelect.addEventListener('change',()=>{directionSelect.value=sortSelect.value==='title'?'asc':'desc';directionSelect.disabled=sortSelect.value==='relevance';});
  directionSelect.addEventListener('change',()=>scheduleSearch());
  closeButton.addEventListener('click', close);
  statusButton.addEventListener('click', showIndexDetails);
  readerClose.addEventListener('click',()=>closeReader());
  document.getElementById('session-search-reader-scrim').addEventListener('click',()=>closeReader());
  filterToggle.addEventListener('click',()=>{
    advanced.hidden=!advanced.hidden;
    filterToggle.setAttribute('aria-expanded',String(!advanced.hidden));
  });
  overlay.addEventListener('mousedown', event => { if (event.target === overlay) close(); });
  // 浮层开着时，焦点被程序挪到浮层外（例如刚打开的会话随后自动聚焦它的输入框），拉回搜索框，免得回车、打字落进会话里
  // （2026-12-14 e2e 实测：刚打开会话就按 Ctrl+Shift+F，回车落进了会话输入框）。用户自己点浮层外会直接关掉浮层，
  // Tab 也锁在浮层里，所以不需要按时间放行；上面又叠了别的弹窗（确认框、设置页）时让给它（第 3 轮审查）。
  document.addEventListener('focusin', event => {
    if (!paletteMode || !isOpen() || overlay.contains(event.target)) return;
    if (isBlockingModalOpen(document, { exceptIds: ['search-modal'] })) return;
    queryInput.focus({ preventScroll: true });
  }, true);
  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && String(event.key).toLowerCase() === 'f') {
      if (isBlockingModalOpen(document, { exceptIds: ['search-modal'] })) return;
      event.preventDefault();
      event.stopImmediatePropagation?.();
      if (window.__unifiedSearch) {
        if (isOpen()) close({ restoreFocus: false });
        window.__unifiedSearch.open();
      } else open();
      return;
    }
    if (event.key === 'Escape' && isOpen()) {
      // 浮层上面叠着确认框等弹窗：Esc 交给它，不先关掉底下的浮层（第 4 轮审查）。
      if (event.isComposing || isBlockingModalOpen(document, { exceptIds: ['search-modal'] })) return;
      event.preventDefault();
      event.stopImmediatePropagation?.();
      if(!reader.hidden) closeReader();
      else close();
      return;
    }
    // 只有单按 Tab（焦点在输入框或结果行上）切换命中处；Shift+Tab、按钮和下拉框上的 Tab 照常移动焦点（审查 P1-5）。
    if (event.key === 'Tab' && isOpen() && paletteMode && !event.shiftKey && !event.ctrlKey && !event.altKey
      && (document.activeElement === queryInput || document.activeElement?.classList?.contains('session-search-palette-row')) && cyclePeek(1)) {
      event.preventDefault();
      return;
    }
    if (event.key === 'Tab' && isOpen() && (!overlay.classList.contains('hw-embedded') || !reader.hidden)) {
      const focusable = [...(reader.hidden?overlay:reader).querySelectorAll(
        'button:not([disabled]):not([hidden]), input:not([disabled]), select:not([disabled]), a[href], summary, [tabindex]:not([tabindex="-1"])',
      )].filter(element => element.offsetParent !== null && element.tabIndex >= 0);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  });

  if (process && process.env && process.env.CLAUDE_HUB_E2E === '1') {
    window.__hubE2E = window.__hubE2E || {};
    window.__hubE2E.globalSessionSearch = {
      open,
      close,
      search: () => performSearch({ immediate: true }),
      renderStatus,
      state: () => ({
        open: isOpen(),
        query: queryInput.value,
        activeProvider,
        activeAgent,
        activeScope,
        state:lastResponse?.state,
        appliedFilters:lastResponse?.appliedFilters,
        selectedSessionKey:results[activeIndex]?.sessionKey,
        resultCount: results.length,
        activeIndex,
        reading:!reader.hidden,
        totalSessions: lastResponse && lastResponse.totalSessions || 0,
        totalMatches: lastResponse && lastResponse.totalMatches || 0,
        previewTitle: previewRoot.querySelector('h3')?.textContent || '',
        palette: paletteMode,
        peek: { index: peekIndex, total: peekMatches.length, eventId: peekMatches[peekIndex]?.eventId || null },
      }),
    };
  }

  return { open, close, performSearch, selectResult, isOpen };
}

module.exports = {
  filterSearchEntries,
  groupArchiveHits,
  archivedTerminalTitles,
  mergeArchivePage,
  filterSearchHits,
  loadSearchFacets,
  FACET_STORAGE_KEY,
  PROVIDER_META,
  SCOPE_LABELS,
  appendHighlightedText,
  createGlobalSessionSearch,
  formatSearchTime,
  indexProgressModel,
  normalizeTerms,
  timeRangeForScope,
};
