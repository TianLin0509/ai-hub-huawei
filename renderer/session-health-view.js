'use strict';
// 会话「详细信息」小窗（2026-12-11）：「体检」页签（默认）+「概况」页签。
// 入口：会话右键菜单「详细信息 · 体检」、侧栏「详细信息」行里的「体检」。数据汇总、白话化与脱敏在 core/session-health.js。
// 一屏看完：左列「概况与出错」（每页 2 条）「速度」（最近 6 轮 + 最慢 1 条原因）「额度」，右列「步骤轨迹」按页翻；
//   极端情况下列内可滚，不静默裁掉。
// 绝不「没有响应」：打开立刻显示加载态；「问问 Agent」点下立刻变「发送中…」，成功 / 排队 / 待核实 / 失败都有终态和下一步。
// 数据新鲜（审查 12-11 返工）：每次打开都重新读；卡片视图正开着这个会话时优先用实时轮次；读不到记录显示原因和「重试」，不当成 0 轮。
const health = require('../core/session-health');

const FAIL_PAGE = 2;
const TRAIL_PAGE_LINES = 26; // 步骤轨迹每页的行预算（每轮 = 标题 1 行 + 步骤行），按右栏高度放满，约 5 轮
// 按行预算分页：从最新一轮起往下放，放不下就换页；每页至少 1 轮。
function trailPages(list) {
  const pages = [];
  let cur = [], used = 0;
  for (const r of list) {
    const cost = 1.6 + r.lines.length; // 标题行 + 轮间距约 0.6 行（按 1440×900 实测像素折算）
    if (cur.length && used + cost > TRAIL_PAGE_LINES) { pages.push(cur); cur = []; used = 0; }
    cur.push(r); used += cost;
  }
  if (cur.length) pages.push(cur);
  return pages.length ? pages : [[]];
}
const BAR_ROUNDS = 6;
const TURN_LIMIT = 120;
const FETCH_TIMEOUT_MS = 8000;
const ASK_TIMEOUT_MS = 45000;
const CACHE_MS = 15 * 1000; // 只作调用方显式要求复用时的短时节流；打开小窗与一键反馈指标都总是重读
const CACHE_MAX = 16;
const NO_DATA = '这个会话没有这项数据';

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sec = ms => health.secondsText(ms);
const randomId = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `sh-${Date.now()}-${Math.random().toString(16).slice(2)}`);

function withTimeout(promise, ms, message = '读取会话记录超时') {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(message), { timeout: true })), ms); })]).finally(() => clearTimeout(timer));
}

// 没有对话记录的会话（PowerShell 等终端）：按全仓统一口径（core/ai-kinds.js）判，不去读。
function hasTranscript(session) {
  if (!session) return false;
  const kind = String(session.kind || '').replace(/-resume$/, '');
  try { return require('../core/ai-kinds').isAiKind(kind); } catch { return !['powershell', 'shell', 'cmd', 'bash', 'terminal'].includes(kind); }
}

// 「问问 Agent」发送结果 → 界面状态。优先用主进程给的人话 message；内部错误码翻成人话。
const SEND_ERRORS = {
  'no-session': '会话已休眠或还没启动：先在侧栏点开它唤醒，再点「重试」',
  'send-failed': '会话没有接收这条消息',
  'send-threw': '发送时出错',
  'channel-failed': '需要到后台继续，请点「后台」',
};
function askOutcome(r) {
  if (!r) return { phase: 'failed', note: '没发出去：会话没有响应。可以先唤醒会话再点「重试」。' };
  if (r.unconfirmed) return { phase: 'unknown', note: `${r.message || '消息可能已经收到'}。请先到会话里核对，避免重复发送。` };
  if (r.ok !== false && r.sendStatus === 'stuck') return { phase: 'unknown', note: '已写进会话，但 Agent 还没确认收到；请到会话里看一眼，需要时手动按回车。' };
  if (r.ok !== false && (r.queued || r.queuedWhileBusy)) return { phase: 'queued', note: '会话正忙，这条已排队，等当前一轮结束后执行。' };
  if (r.ok !== false) return { phase: 'sent', note: '已作为新提问发给这个会话。' };
  const why = r.message || SEND_ERRORS[r.error] || (r.error && !/^[a-z-]+$/.test(r.error) ? r.error : '') || '会话没有响应';
  return { phase: 'failed', note: `没发出去：${why}。` };
}
const ASK_LABEL = { sending: '发送中…', sent: '已发给 Agent ✓', queued: '已排队 ✓', unknown: '待核实（勿重复点）', failed: '重试' };

// ---- 纯渲染：给定数据出 HTML（单测直接调）----
function overviewBlock(s, state) {
  if (!s) return `<section class="shd-block"><h4>本会话概况</h4><p class="shd-none">${NO_DATA}</p></section>`;
  const list = s.failedRounds.slice().reverse();
  const pages = Math.max(1, Math.ceil(list.length / FAIL_PAGE));
  const page = Math.min(state.failPage || 0, pages - 1);
  const shown = list.slice(page * FAIL_PAGE, page * FAIL_PAGE + FAIL_PAGE);
  const askState = state.ask || {};
  const rows = shown.map(f => {
    const st = askState[f.index] || {};
    const label = ASK_LABEL[st.phase] || '问问 Agent';
    const locked = ['sending', 'sent', 'queued', 'unknown'].includes(st.phase);
    return `<li class="shd-fail"><b>第 ${f.index} 轮</b><span class="shd-fail-reason" title="${esc(f.ask ? '这一轮问的是：' + f.ask : '')}">${esc(f.reason)}</span>`
      + `<button type="button" class="shd-ask" data-shd-ask="${f.index}"${locked ? ' disabled' : ''} title="把这一轮的报错摘要作为新提问发给这个会话，请它排查">${label}</button>`
      + (st.note ? `<small class="shd-ask-note${st.phase === 'failed' || st.phase === 'unknown' ? ' bad' : ''}" role="status">${esc(st.note)}${st.canGo ? '<button type="button" class="shd-go" data-shd="go">去这个会话看回答</button>' : ''}</small>` : '') + '</li>';
  }).join('');
  const pager = pages > 1 ? `<div class="shd-pager"><button type="button" data-shd-fail-page="${page - 1}"${page <= 0 ? ' disabled' : ''}>‹ 较新</button><span>${page + 1}/${pages}</span><button type="button" data-shd-fail-page="${page + 1}"${page >= pages - 1 ? ' disabled' : ''}>更早 ›</button></div>` : '';
  const last = s.lastError ? `<p class="shd-last">最近一次出错在<b>第 ${s.lastError.index} 轮</b>：${esc(s.lastError.reason)}</p>` : (s.roundCount ? '<p class="shd-ok">没有出错的轮次</p>' : '');
  return `<section class="shd-block shd-overview"><h4>本会话概况${s.limitReached ? `<small>只统计最近 ${s.roundCount} 轮</small>` : ''}</h4>`
    + `<div class="shd-kpis"><div><b>${s.roundCount}</b><small>轮对话</small></div><div class="${s.failedCount ? 'bad' : ''}"><b>${s.failedCount}</b><small>轮出错</small></div></div>`
    + last + (rows ? `<ul class="shd-fails">${rows}</ul>${pager}` : '') + '</section>';
}

function speedBlock(s) {
  if (!s || (!s.speed.hasTotals && !s.speed.hasFirst)) return `<section class="shd-block"><h4>速度</h4><p class="shd-none">${NO_DATA}</p></section>`;
  const sp = s.speed;
  const recent = sp.rows.filter(r => r.totalMs !== null).slice(-BAR_ROUNDS);
  const max = Math.max(1, ...recent.map(r => r.totalMs));
  const bars = recent.map(r => `<div class="shd-bar" title="第 ${r.index} 轮：总用时 ${sec(r.totalMs)}，首次响应 ${r.firstMs === null ? '无记录' : sec(r.firstMs)}"><span>${r.index}</span><i style="width:${Math.max(3, Math.round((r.totalMs / max) * 100))}%"></i><em>${sec(r.totalMs)}</em></div>`).join('');
  const slowest = sp.slowRounds.slice().sort((a, b) => b.totalMs - a.totalMs)[0];
  const slow = slowest ? `<ul class="shd-slow"><li><b>最慢第 ${slowest.index} 轮 ${sec(slowest.totalMs)}</b>${slowest.reasons.slice(0, 2).map(x => `<span>${esc(x)}</span>`).join('')}</li></ul>`
    + (sp.slowRounds.length > 1 ? `<p class="shd-more">另有 ${sp.slowRounds.length - 1} 轮偏慢</p>` : '') : '';
  return `<section class="shd-block shd-speed"><h4>速度</h4>`
    + `<div class="shd-kpis"><div><b>${sp.hasTotals ? sec(sp.p50TotalMs) : '—'}</b><small>每轮用时（中位）</small></div>`
    + `<div><b>${sp.hasFirst ? sec(sp.p50FirstMs) : '—'}</b><small>首次响应（中位）</small></div>`
    + `<div><b>${sp.slowestFirst ? sec(sp.slowestFirst.ms) : '—'}</b><small>${sp.slowestFirst ? `首次响应最慢 · 第 ${sp.slowestFirst.index} 轮` : '首次响应无记录'}</small></div></div>`
    + (bars ? `<div class="shd-bars" aria-label="最近几轮用时">${bars}</div>` : '')
    + (slow || (sp.hasTotals ? '<p class="shd-ok">没有明显偏慢的轮次</p>' : ''))
    + '</section>';
}

function trailBlock(s, state) {
  if (!s || !s.trail.length) return `<section class="shd-block shd-trail"><h4>步骤轨迹</h4><p class="shd-none">${NO_DATA}</p></section>`;
  const list = s.trail.slice().reverse();
  const all = trailPages(list);
  const pages = all.length;
  const page = Math.min(state.trailPage || 0, pages - 1);
  const shown = all[page];
  const body = shown.map(r => `<div class="shd-round"><div class="shd-round-head"><b>第 ${r.index} 轮</b><span title="${esc(r.ask)}">${esc(r.ask || '（无文字）')}</span></div><ol>${r.lines.map(l => `<li class="${/（失败）$/.test(l) ? 'bad' : ''}">${esc(l)}</li>`).join('')}</ol></div>`).join('');
  const pager = pages > 1 ? `<div class="shd-pager"><button type="button" data-shd-trail-page="${page - 1}"${page <= 0 ? ' disabled' : ''}>‹ 较新</button><span>${page + 1}/${pages}</span><button type="button" data-shd-trail-page="${page + 1}"${page >= pages - 1 ? ' disabled' : ''}>更早 ›</button></div>` : '';
  return `<section class="shd-block shd-trail"><h4>步骤轨迹<small>最近 ${s.trail.length} 轮，每轮做了什么</small></h4>${body}${pager}</section>`;
}

// 额度：本会话消耗、账号剩余，哪个有就显示哪个；都没有整块不显示。
function usageScope(u) {
  if (!u?.fromTurns) return '';
  return u.limitReached ? '按最近窗口内每轮记录合计；不代表订阅扣费' : '按每轮记录合计；不代表订阅扣费';
}
function quotaBlock(s, account) {
  const u = s?.usage;
  if (!u && !account) return '';
  const used = u ? `<div><b>${u.total.toLocaleString()}</b><small>本会话累计 token${u.output !== null ? `（输出 ${u.output.toLocaleString()}）` : ''}${u.stale || u.partial ? ' *' : ''}</small></div>` : '';
  const left = account ? `<div><b>${esc(account.value)}</b><small>${esc(account.label)}</small></div>` : '';
  const scope = usageScope(u);
  return `<section class="shd-block shd-quota"><h4>额度</h4><div class="shd-kpis">${used}${left}</div>${u && (u.stale || u.partial) ? '<p class="shd-note">* 部分记录读取失败，显示已确认部分</p>' : (scope ? `<p class="shd-note">${scope}</p>` : '')}</section>`;
}

function healthHtml(s, { account = null, state = {} } = {}) {
  return `<div class="shd-grid"><div class="shd-col">${overviewBlock(s, state)}${speedBlock(s)}${quotaBlock(s, account)}</div><div class="shd-col">${trailBlock(s, state)}</div></div>`;
}

// 概况：用量与体检同一兜底——会话累计用量还没取到时，用体检按每轮记录合计的数，并注明口径。
function basicHtml(session, { modelShort, summary = null } = {}) {
  const details = require('./session-details.js');
  const model = modelShort ? details.modelEffort(session, modelShort) : (session.currentModel?.displayName || session.currentModel?.id || '—');
  const ctx = Number.isFinite(session.contextPct) ? `${Math.round(session.contextPct)}%` : '未知';
  const u = summary?.usage;
  const usage = session.sessionUsage || !u ? details.usageText(session)
    : `累计 ${u.total.toLocaleString()}${u.output !== null ? ` / 输出 ${u.output.toLocaleString()}` : ''}（${usageScope(u)}）`;
  const rows = [
    ['会话', session.title || '（未命名）'],
    ['模型', model],
    ['上下文占用', ctx],
    ['工作目录', session.cwd || '—'],
    ['用量', usage],
  ];
  return `<dl class="shd-basic">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v).replace(/\n/g, '<br>')}</dd>`).join('')}</dl>`;
}

// ---- 界面 ----
function createSessionHealthView({ document: doc, ipcRenderer, getSession, getLiveTurns = () => null, getAccountRemaining = () => null,
  getActiveSessionId = () => null, openSession = null, modelShort = null, notify = () => {} }) {
  let dialog = null;
  let current = null; // { sessionId, tab, summary, loading, error, state }
  const cache = new Map(); // sessionId → { at, turns, limitReached }（只给开发者指标短时复用）
  const askStates = new Map(); // sessionId → { [轮次]: 状态 }，关掉重开小窗仍在，防重复发
  const inFlight = new Set(); // `${sessionId}:${轮次}`

  function remember(id, entry) {
    cache.delete(id);
    cache.set(id, entry);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }

  async function loadTurns(session, { reuse = false } = {}) {
    const hit = cache.get(session.id);
    if (reuse && hit && Date.now() - hit.at < CACHE_MS) return hit;
    // 卡片视图正开着这个会话：实时轮次最新，且带工具开始时间与首次响应，直接用。
    const live = getLiveTurns(session.id);
    if (Array.isArray(live) && live.length) {
      const entry = { at: Date.now(), turns: live, limitReached: false };
      remember(session.id, entry);
      return entry;
    }
    const r = await withTimeout(ipcRenderer.invoke('parse-session-transcript', {
      hubSessionId: session.id, ccSessionId: session.ccSessionId || null, transcriptPath: session.transcriptPath || null,
      kind: session.kind || null, opts: { limit: TURN_LIMIT, fromTail: true, compactToolOutputs: true },
    }), FETCH_TIMEOUT_MS);
    if (r?.error && !(Array.isArray(r.turns) && r.turns.length)) throw new Error(/not found/i.test(String(r.error)) ? '还没找到这个会话的记录文件' : String(r.error));
    if (!Array.isArray(r?.turns)) throw new Error('记录格式读不出来');
    const entry = { at: Date.now(), turns: r.turns, limitReached: r.turns.length >= TURN_LIMIT };
    remember(session.id, entry);
    return entry;
  }

  async function summaryFor(sessionId, opts) {
    const session = getSession(sessionId);
    if (!session) throw new Error('找不到这个会话');
    if (!hasTranscript(session)) return null;
    const { turns, limitReached } = await loadTurns(session, opts);
    return health.build(turns, { usage: session.sessionUsage || null, limitReached });
  }

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = doc.createElement('dialog');
    dialog.className = 'shd-dialog';
    dialog.setAttribute('aria-label', '会话详细信息');
    dialog.innerHTML = `<div class="shd-head"><div class="shd-title"><strong>会话详细信息</strong><span data-shd="sub"></span></div>
      <div class="shd-tabs" role="tablist" aria-label="详细信息页签"><button type="button" role="tab" data-shd-tab="health">体检</button><button type="button" role="tab" data-shd-tab="basic">概况</button></div>
      <button type="button" class="shd-refresh" data-shd="refresh" title="重新读取这个会话的记录">刷新</button>
      <button type="button" class="shd-close" data-shd="close" title="关闭" aria-label="关闭">✕</button></div>
      <div class="shd-body" data-shd="body" role="tabpanel"></div>`;
    doc.body.appendChild(dialog);
    dialog.addEventListener('click', onClick);
    dialog.addEventListener('close', () => { current = null; });
    return dialog;
  }

  function paint() {
    if (!dialog || !current) return;
    const session = getSession(current.sessionId);
    dialog.querySelector('[data-shd="sub"]').textContent = session ? (session.title || '（未命名会话）') : '';
    for (const b of dialog.querySelectorAll('[data-shd-tab]')) b.setAttribute('aria-selected', String(b.dataset.shdTab === current.tab));
    const refresh = dialog.querySelector('[data-shd="refresh"]');
    refresh.disabled = !!current.loading;
    refresh.textContent = current.loading ? '读取中…' : '刷新';
    const body = dialog.querySelector('[data-shd="body"]');
    if (current.tab === 'basic') { body.innerHTML = session ? basicHtml(session, { modelShort, summary: current.summary || null }) : '<p class="shd-none">找不到这个会话</p>'; return; }
    if (current.loading && !current.summary) { body.innerHTML = '<div class="shd-loading" role="status"><i></i>正在读取这个会话的记录…</div>'; return; }
    if (current.error) {
      body.innerHTML = `<div class="shd-error" role="alert"><b>没能读出这个会话的记录</b><span>${esc(current.error)}</span><span>可能是会话刚开、记录文件还没写出来，或会话已休眠。</span><button type="button" data-shd="refresh">重试</button></div>`;
      return;
    }
    if (current.summary === null) { body.innerHTML = `<div class="shd-error"><b>${NO_DATA}</b><span>终端会话不经过 Hub 的对话记录，体检读不到轮次、速度和步骤。</span></div>`; return; }
    let account = null;
    try { account = session ? getAccountRemaining(session) : null; } catch { account = null; }
    current.state.ask = askStates.get(current.sessionId) || {};
    body.innerHTML = healthHtml(current.summary, { account, state: current.state });
  }

  async function load() {
    if (!current) return;
    const ticket = current;
    ticket.loading = true; ticket.error = '';
    paint();
    try {
      const summary = await summaryFor(ticket.sessionId);
      if (current !== ticket) return;
      ticket.summary = summary;
    } catch (error) {
      if (current !== ticket) return;
      ticket.error = error?.message || String(error);
    } finally {
      if (current === ticket) { ticket.loading = false; paint(); }
    }
  }

  function open(sessionId, tab = 'health') {
    ensureDialog();
    current = { sessionId, tab, summary: undefined, loading: false, error: '', state: { failPage: 0, trailPage: 0, ask: {} } };
    if (!dialog.open) dialog.showModal();
    paint();
    void load();
  }

  async function ask(index) {
    if (!current?.summary) return;
    const ticket = current;
    const sid = ticket.sessionId;
    const key = `${sid}:${index}`;
    const failed = ticket.summary.failedRounds.find(f => f.index === index);
    if (!failed || inFlight.has(key)) return;
    const states = askStates.get(sid) || {};
    askStates.set(sid, states);
    if (['sending', 'sent', 'queued', 'unknown'].includes(states[index]?.phase)) return;
    inFlight.add(key);
    states[index] = { phase: 'sending', note: '' };
    paint();
    let r;
    try {
      r = await withTimeout(ipcRenderer.invoke('session:send-prompt', { sessionId: sid, text: health.askAgentPrompt(failed), clientSubmissionId: randomId(), waitForCliReady: true }), ASK_TIMEOUT_MS, 'ask-timeout');
    } catch (error) {
      r = error?.timeout ? { ok: false, unconfirmed: true, message: `等了 ${Math.round(ASK_TIMEOUT_MS / 1000)} 秒还没收到回执，消息可能已经发出` } : { ok: false, error: error?.message || String(error) };
    } finally { inFlight.delete(key); }
    const out = askOutcome(r);
    if (out.phase === 'sent' || out.phase === 'queued') {
      cache.delete(sid);
      const away = typeof openSession === 'function' && getActiveSessionId() !== sid;
      out.note += away ? '' : '关掉这个窗口就能看到它的排查回答。';
      out.canGo = away;
      notify(`已请 Agent 排查第 ${index} 轮`, 'info');
    }
    states[index] = out;
    if (current && current.sessionId === sid) paint();
  }

  function onClick(event) {
    const t = event.target;
    if (t === dialog) { dialog.close(); return; } // 点遮罩关闭
    const btn = t.closest?.('button');
    if (!btn || !current) return;
    if (btn.dataset.shd === 'close') { dialog.close(); return; }
    if (btn.dataset.shd === 'refresh') { cache.delete(current.sessionId); void load(); return; }
    if (btn.dataset.shd === 'go') { const sid = current.sessionId; dialog.close(); openSession?.(sid); return; }
    if (btn.dataset.shdTab) { current.tab = btn.dataset.shdTab; paint(); return; }
    if (btn.dataset.shdFailPage !== undefined) { current.state.failPage = Math.max(0, Number(btn.dataset.shdFailPage) || 0); paint(); return; }
    if (btn.dataset.shdTrailPage !== undefined) { current.state.trailPage = Math.max(0, Number(btn.dataset.shdTrailPage) || 0); paint(); return; }
    if (btn.dataset.shdAsk) { void ask(Number(btn.dataset.shdAsk)); }
  }

  // 一键反馈附给维护人的开发者指标（不在界面显示）。读不到就返回空串；调用方不等它（见 renderer/hub-feedback.js）。
  async function devMetrics(sessionId, { timeoutMs = 3000 } = {}) {
    const session = sessionId ? getSession(sessionId) : null;
    if (!session || !hasTranscript(session)) return '';
    try {
      const summary = await withTimeout(summaryFor(sessionId), timeoutMs);
      return summary ? health.devMetricsText(summary, { usage: session.sessionUsage || null, kind: session.kind }) : '';
    } catch { return ''; }
  }

  return { open, devMetrics, isOpen: () => !!dialog?.open, _paint: paint };
}

module.exports = { createSessionHealthView, healthHtml, basicHtml, overviewBlock, speedBlock, trailBlock, trailPages, quotaBlock, hasTranscript, askOutcome, NO_DATA };
