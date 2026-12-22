'use strict';
// 统一搜索（2026-12-11）：一个框搜会话、文件、备忘，回车后再并发查会议纪要、PPT 页、Outlook 邮件。
//   quick：只查本地（会话与文件在会话搜索子进程的同一个库里，备忘在内存里过滤），立即返回。
//   full ：再加三个慢源，各自超时、谁先好谁先推（unisearch:group），可取消；失败只在本组给一句人话。
// 不常驻任何东西：慢源都是按需调用现成的检索（meeting-search、PPT 素材库、Outlook 检索服务），
// PPT 只取文字结果、丢掉缩略图字段。渲染侧的「功能」组由渲染侧自己算，不走这里。
const { normalize, termsFor } = require('./session-search-ranking.js');

const SLOW_SOURCES = ['meetings', 'ppt', 'outlook'];
const DEFAULT_TIMEOUTS = { sessions: 4000, files: 4000, memos: 1000, meetings: 10000, ppt: 20000, outlook: 30000 };
const QUICK_LIMIT = 5;
const FULL_LIMIT = 20;
const SNIPPET_CHARS = 120;
const MAX_QUERY = 200;

const DEDICATED = {
  sessions: '在顶栏打开会话筛选',
  meetings: '去会议纪要里搜索',
  ppt: '去 PPT 页搜索',
  outlook: '去助理页「搜全量邮件」',
};

function clean(value, max = 400) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 片段里所有查询词的位置（UTF-16 下标，合并重叠），给界面高亮。 */
function highlightRanges(snippet, terms) {
  const text = String(snippet || '');
  const lower = text.toLowerCase();
  const ranges = [];
  for (const term of terms || []) {
    const needle = String(term || '').toLowerCase();
    if (!needle) continue;
    for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + needle.length)) ranges.push([at, at + needle.length]);
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  return merged;
}

/** 以第一个命中为中心截一段，不拆代理对。 */
function clipAround(text, terms, max = SNIPPET_CHARS) {
  const value = clean(text, 4000);
  if (value.length <= max) return value;
  const lower = value.toLowerCase();
  const first = (terms || []).map(term => lower.indexOf(String(term).toLowerCase())).filter(at => at >= 0).sort((a, b) => a - b)[0] ?? 0;
  let start = Math.max(0, first - Math.floor(max / 3));
  if (start > 0 && /[\uDC00-\uDFFF]/.test(value[start])) start -= 1;
  let end = Math.min(value.length, start + max);
  if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1])) end -= 1;
  return `${start > 0 ? '…' : ''}${value.slice(start, end)}${end < value.length ? '…' : ''}`;
}

function hit(terms, { id, title, text, ts, meta, action, snippet, highlights }) {
  const shown = snippet != null ? String(snippet) : clipAround(text, terms);
  return {
    id: String(id), title: clean(title, 200) || '（无标题）', snippet: shown,
    highlights: highlights || highlightRanges(shown, terms),
    ts: Number(ts) || 0, meta: clean(meta, 160), action,
  };
}

function group(source, status, extra = {}) {
  return { source, status, elapsedMs: 0, total: 0, items: [], ...extra };
}

function withTimeout(promise, ms, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = fn => value => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); fn(value); };
    const timer = setTimeout(() => finish(reject)(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), ms);
    timer.unref?.();
    const onAbort = () => finish(reject)(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }));
    if (signal) { if (signal.aborted) { onAbort(); return; } signal.addEventListener('abort', onAbort, { once: true }); }
    Promise.resolve(promise).then(finish(resolve), finish(reject));
  });
}

// ── 各来源：结果 → Hit ─────────────────────────────────────────────

function sessionHits(result, terms) {
  const rows = Array.isArray(result && result.results) ? result.results : [];
  return rows.map(row => {
    const best = row.bestMatch || {};
    const text = best.scope === 'title' ? (row.questionExcerpt || row.answerExcerpt || row.title) : (best.text || row.questionExcerpt || row.answerExcerpt || '');
    return hit(terms, {
      id: row.key || row.sessionKey, title: row.title, text,
      ts: row.lastConversationAt || row.newestMatchedEventAt || row.updatedAt,
      meta: [row.projectLabel, best.speaker].filter(Boolean).join(' · '),
      action: { type: 'open-session', payload: {
        key: row.key || row.sessionKey, hubSessionId: row.hubSessionId || null, meetingId: row.meetingId || null,
        provider: row.provider || null, nativeSessionId: row.nativeSessionId || null, eventId: best.eventId || null,
        nativeFamily: row.nativeFamily, title: row.title, cwd: row.cwd, transcriptPath: row.transcriptPath,
        codexSessionsRoot: row.codexSessionsRoot, codexProfile: row.codexProfile,
        bestMatch: { scope: best.scope, eventId: best.eventId, text: String(best.text || '').slice(0, 160) },
        // 跳进会话后按搜索词停在命中那一段（renderer/search-hit-spot.js）。
        query: (terms || []).join(' '),
      } },
    });
  });
}

function fileHits(result, terms) {
  return (Array.isArray(result && result.items) ? result.items : []).map(item => hit(terms, {
    // 查询里的路径分隔符已统一成 /，在同样换成 / 的路径上算高亮，下标与原路径一一对应。
    id: item.path, title: item.name, snippet: item.path, highlights: highlightRanges(String(item.path).replace(/\\/g, '/'), terms),
    ts: item.ts, meta: [item.agentLabel, item.sessionTitle].filter(Boolean).join(' · '),
    action: { type: 'open-file', payload: { path: item.path, sessionKey: item.sessionKey || null, hubSessionId: item.hubSessionId || null } },
  }));
}

function memoHits(memos, terms, limit) {
  const out = [];
  for (const memo of Array.isArray(memos) ? memos : []) {
    if (!memo || memo.status === 'dropped') continue;
    const haystack = normalize(`${memo.title || ''} ${memo.raw || ''}`);
    if (!terms.every(term => haystack.includes(term))) continue;
    const titleHit = terms.every(term => normalize(memo.title).includes(term));
    out.push({ memo, titleHit });
  }
  out.sort((a, b) => Number(b.titleHit) - Number(a.titleHit) || (b.memo.updatedAt || b.memo.createdAt || 0) - (a.memo.updatedAt || a.memo.createdAt || 0));
  return {
    total: out.length,
    items: out.slice(0, limit).map(({ memo }) => hit(terms, {
      id: memo.id, title: memo.title, text: memo.raw || memo.title, ts: memo.updatedAt || memo.createdAt,
      meta: [memo.kind === 'idea' ? '灵感' : '待办', memo.status === 'done' ? '已完成' : ''].filter(Boolean).join(' · '),
      action: { type: 'open-memo', payload: { id: memo.id } },
    })),
  };
}

function meetingHits(result, terms) {
  return (Array.isArray(result && result.items) ? result.items : []).map((item, index) => hit(terms, {
    id: `${item.meetingId}:${item.sourceType || ''}:${item.seq ?? item.at ?? index}`, title: item.title,
    snippet: item.snippet != null ? String(item.snippet) : undefined, text: item.text || '',
    highlights: Array.isArray(item.highlights) && item.highlights.length && item.highlights[0] && typeof item.highlights[0] === 'object' && !Array.isArray(item.highlights[0])
      ? item.highlights.map(r => [Number(r.start) || 0, Number(r.end) || 0]) : undefined,
    ts: Number(item.at) || Number(item.startedAt) || 0,
    meta: [item.sourceLabel, item.time].filter(Boolean).join(' · '),
    action: { type: 'open-meeting', payload: { meetingId: item.meetingId, at: item.at ?? null, sourceType: item.sourceType || null } },
  }));
}

function pptHits(result, terms) {
  return (Array.isArray(result && result.candidates) ? result.candidates : []).map(item => {
    const ref = item.ref || {};
    return hit(terms, {
      id: item.id, title: `${ref.name || '演示文稿'}${ref.page ? ` · 第 ${ref.page} 页` : ''}`, text: item.snippet || '',
      ts: 0, meta: [item.source, ref.path].filter(Boolean).join(' · '),
      // 不带缩略图：统一搜索只要文字结果。
      action: { type: 'open-ppt', payload: { id: item.id, path: ref.path || null, page: ref.page || null } },
    });
  });
}

function mailHits(result, terms) {
  return (Array.isArray(result && result.items) ? result.items : []).map(card => hit(terms, {
    id: card.id, title: card.subject, text: card.preview || card.subject,
    ts: Date.parse(card.at) || 0, meta: [card.sender, card.store, card.folder].filter(Boolean).join(' · '),
    action: { type: 'open-mail', payload: { entryId: card.entryId, storeId: card.storeId, subject: card.subject, at: card.at } },
  }));
}

function reasonFor(source, error) {
  const code = error && error.code;
  if (code === 'TIMEOUT') return `${{ meetings: '会议纪要', ppt: 'PPT', outlook: 'Outlook' }[source] || '这个来源'}这次查得太久，已先跳过`;
  if (code === 'CANCELLED') return '已取消';
  const text = clean(error && error.message, 160);
  return text || '这个来源暂时查不了';
}

/**
 * deps:
 *   searchService            会话搜索服务（search / filelib）
 *   getSnapshot              会话快照函数
 *   getMemos()               → 备忘数组（没有助理时返回 null）
 *   getMeetingStore()        → 会议纪要存储（没有时 null）
 *   searchMeetings(store, r) → 现成的会议纪要检索
 *   getPpt()                 → PPT 素材库（没有时 null）
 *   getOutlook()             → Outlook 门面（gate），没装经典版 Outlook 时 null
 *   timeouts                 各来源超时（毫秒）
 */
function createUnisearch(deps = {}) {
  const timeouts = { ...DEFAULT_TIMEOUTS, ...(deps.timeouts || {}) };
  const now = deps.now || (() => Date.now());
  const active = new Map();          // requestId → { controller, owner }
  const byOwner = new Map();         // owner → requestId（同一个窗口新的 full 查询到来，旧的自动取消）
  // PPT 检索会拉起 PPT Doctor / Python 子进程，且子进程不接中止信号：统一搜索同一时刻只跑一个，
  // 后到的排队；排队期间被取消或已超时的不再启动。
  let pptTail = Promise.resolve();
  const pptTurn = () => {
    let release = () => {};
    const done = new Promise(resolve => { release = resolve; });
    const ready = pptTail;
    pptTail = pptTail.then(() => done);
    return { ready, release };
  };
  const cancelledError = () => Object.assign(new Error('已取消'), { code: 'CANCELLED' });

  // 每个来源一个自己的中止信号（2026-12-12）：本组超时、出错或整次查询被取消时都触发，
  // 底层查询跟着停（Outlook 杀掉 PowerShell 并移出 COM 队列，PPT 结束检索子进程或撤回排队中的请求），
  // 不再只是界面上标成「超时」、底层继续跑满自己的上限。
  async function timed(source, fn, signal) {
    const started = now();
    const local = new AbortController();
    const relay = () => local.abort();
    if (signal) { if (signal.aborted) local.abort(); else signal.addEventListener('abort', relay, { once: true }); }
    try {
      const value = await withTimeout(fn(local.signal), timeouts[source], signal);
      return { ...value, status: value.status || 'done', elapsedMs: now() - started };
    } catch (error) {
      local.abort();
      const status = error && error.code === 'TIMEOUT' ? 'timeout' : 'error';
      return group(source, status, { reason: reasonFor(source, error), elapsedMs: now() - started, ...(DEDICATED[source] ? { dedicated: DEDICATED[source] } : {}) });
    } finally {
      if (signal) signal.removeEventListener('abort', relay);
    }
  }

  function sessionsGroup(q, terms, limit, full) {
    const service = deps.searchService;
    if (!service || typeof service.search !== 'function') return Promise.resolve(group('sessions', 'unavailable', { reason: '会话搜索没有启用' }));
    return timed('sessions', async signal => {
      // 下拉先查一周，查看全部始终查全时段。索引未就绪、检索未结束时不把空页当作零命中。
      const search = timeRange => service.search({ query: q, limit, sort: 'relevance', timeRange }, deps.getSnapshot || null);
      let result = await search(full ? 'all' : '7d');
      const widened = !full && !signal.aborted && Array.isArray(result?.results) && !result.results.length
        && !result.totalSessions && !result.error && !result.indexing && !result.continuationCursor
        && result.state === 'complete';
      if (widened) result = await search('all');
      if (result && result.state === 'error') throw new Error(result.error || '会话搜索出错');
      const items = sessionHits(result, terms).slice(0, limit);
      const total = Number(result && (result.totalSessions ?? (result.total && result.total.value))) || items.length;
      return { source: 'sessions', items, total, widened, ...(result && result.indexing ? { reason: '索引建立中，结果可能不全' } : {}) };
    });
  }

  function filesGroup(q, terms, limit) {
    const service = deps.searchService;
    if (!service || typeof service.filelib !== 'function') return Promise.resolve(group('files', 'unavailable', { reason: '文件库没有启用' }));
    return timed('files', async () => {
      const result = await service.filelib('list', { q, page: 1, pageSize: limit, includeFacets: false }, deps.getSnapshot || null);
      const index = result && result.index;
      return { source: 'files', items: fileHits(result, terms.map(term => term.replace(/[\\/]+/g, '/'))), total: Number(result && result.total) || 0,
        ...(index && index.state === 'building' ? { reason: `文件库建立中，已可搜 ${Number(index.searchable) || 0} 个` } : {}) };
    });
  }

  function memosGroup(terms, limit) {
    return timed('memos', async () => {
      const memos = typeof deps.getMemos === 'function' ? await deps.getMemos() : null;
      if (!memos) return group('memos', 'unavailable', { reason: '还没有开启助理备忘' });
      return { source: 'memos', ...memoHits(memos, terms, limit) };
    });
  }

  // 慢源：可用就返回 runner，不可用返回一句原因（立刻在首个响应里给出，不推送）。
  function slowSource(source, q, terms, signal) {
    if (source === 'meetings') {
      const store = typeof deps.getMeetingStore === 'function' ? deps.getMeetingStore() : null;
      if (!store || typeof deps.searchMeetings !== 'function') return { reason: '这个版本没有会议纪要' };
      return { run: () => timed('meetings', async () => {
        const result = await deps.searchMeetings(store, { query: q, limit: FULL_LIMIT });
        if (result && result.ok === false) throw new Error(result.error || '会议纪要暂时不可读');
        return { source: 'meetings', items: meetingHits(result, terms), total: Number(result && result.total) || 0 };
      }, signal) };
    }
    if (source === 'ppt') {
      const ppt = typeof deps.getPpt === 'function' ? deps.getPpt() : null;
      let ready = false;
      try { ready = !!ppt && typeof ppt.execute === 'function' && (typeof ppt.sources !== 'function' || ppt.sources().length > 0); } catch { ready = false; }
      if (!ready) return { reason: '还没有安装 PPT Doctor 或建立 PPT 文字索引', dedicated: DEDICATED.ppt };
      return { run: () => timed('ppt', async sourceSignal => {
        const turn = pptTurn();
        try {
          await turn.ready;
          // 排队期间已超时或被取消：这一单不再启动。
          if (sourceSignal.aborted) throw cancelledError();
          const result = await ppt.execute('search', { query: q, limit: FULL_LIMIT }, { signal: sourceSignal });
          return { source: 'ppt', items: pptHits(result, terms), total: Number(result && (result.unique_candidates ?? (result.candidates || []).length)) || 0 };
        } finally { turn.release(); }
      }, signal) };
    }
    if (source === 'outlook') {
      const gate = typeof deps.getOutlook === 'function' ? deps.getOutlook() : null;
      let available = false;
      try { available = !!gate && gate.available(); } catch { available = false; }
      if (!available) return { reason: '本机没有检测到经典版 Outlook' };
      const settings = (() => { try { return gate.settings() || {}; } catch { return {}; } })();
      if (settings.disabled === true || settings.consent !== true) return { reason: '还没有允许本机邮件检索', dedicated: DEDICATED.outlook };
      return { run: () => timed('outlook', async sourceSignal => {
        const service = gate.service();
        const result = await service.search({ keyword: q, limit: FULL_LIMIT, budgetMs: Math.max(3000, timeouts.outlook - 2000) }, { sessionKey: '', preview: true, limit: FULL_LIMIT, signal: sourceSignal });
        return { source: 'outlook', items: mailHits(result, terms), total: Number(result && result.total) || 0,
          ...(result && result.truncated ? { reason: '邮件很多，只查了一部分' } : {}) };
      }, signal) };
    }
    return { reason: '未知来源' };
  }

  function cancel(requestId) {
    const entry = active.get(String(requestId || ''));
    if (!entry) return { ok: true, cancelled: false };
    entry.controller.abort();
    active.delete(String(requestId));
    if (entry.owner != null && byOwner.get(entry.owner) === String(requestId)) byOwner.delete(entry.owner);
    return { ok: true, cancelled: true };
  }

  /**
   * request: { q, scope: 'quick'|'full', requestId }
   * push(group)：scope=full 时慢源逐组推送（调用方转成 unisearch:group）。
   * owner：发起的窗口（同一窗口的新 full 查询会取消旧的）。
   */
  async function query(request = {}, { push = () => {}, owner = null } = {}) {
    const requestId = String(request.requestId || '');
    const raw = String(request.q ?? '');
    if (raw.length > MAX_QUERY) return { ok: false, requestId, error: `搜索内容过长（最多 ${MAX_QUERY} 个字符）`, groups: [] };
    const q = clean(raw, MAX_QUERY);
    const terms = termsFor(q);
    const full = request.scope === 'full';
    if (!terms.length) return { ok: true, requestId, groups: [] };
    const limit = full ? FULL_LIMIT : QUICK_LIMIT;

    let controller = null;
    if (full) {
      if (owner != null && byOwner.has(owner)) cancel(byOwner.get(owner));
      controller = new AbortController();
      if (requestId) { active.set(requestId, { controller, owner }); if (owner != null) byOwner.set(owner, requestId); }
    }

    const local = await Promise.all([sessionsGroup(q, terms, limit, full), filesGroup(q, terms, limit), memosGroup(terms, limit)]);
    const groups = [...local];
    if (!full) return { ok: true, requestId, groups };
    const forget = () => {
      const entry = active.get(requestId);
      if (entry && entry.controller === controller) {
        active.delete(requestId);
        if (owner != null && byOwner.get(owner) === requestId) byOwner.delete(owner);
      }
    };
    // 等本地三组期间已被取消（或同窗口来了新查询）：慢源（会拉起 PPT / Outlook 子进程）一个都不启动。
    if (controller.signal.aborted) { forget(); return { ok: true, requestId, groups, cancelled: true }; }

    const runners = [];
    for (const source of SLOW_SOURCES) {
      const plan = slowSource(source, q, terms, controller.signal);
      if (plan.run) { groups.push(group(source, 'pending')); runners.push(plan.run().then(result => ({ source, result }))); }
      else groups.push(group(source, 'unavailable', { reason: plan.reason, ...(plan.dedicated ? { dedicated: plan.dedicated } : {}) }));
    }
    // 慢源在首个响应返回之后再推：界面先画本地组和「搜索中」。
    Promise.all(runners.map(runner => runner.then(({ result }) => {
      if (controller.signal.aborted) return;
      try { push({ requestId, group: result }); } catch { /* 窗口已关 */ }
    }))).finally(forget);
    return { ok: true, requestId, groups };
  }

  return { query, cancel, activeCount: () => active.size };
}

module.exports = { createUnisearch, highlightRanges, clipAround, sessionHits, fileHits, memoHits, meetingHits, pptHits, mailHits, DEFAULT_TIMEOUTS, SLOW_SOURCES };
