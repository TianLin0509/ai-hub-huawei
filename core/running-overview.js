'use strict';
// 在跑一览（2026-11-20）：用户问「在跑什么 / 进展如何」时，程序生成一份只读快照，不经过模型。
// 侧栏「在跑一览」按钮和公司助理的 running_overview 工具用同一份数据。
// 分组（每个会话只进一组，按先后顺序判定）：
//   在等你回复：会话停在确认/选择或答完等你，或进展卡里有还没回复的「等你拍板」；
//   续跑：一键续跑候选清单里的会话（Hub 退出时没做完、或疑似停住；core/resume-candidates.js），休眠的也列，点了才续；
//   卡住嫌疑：运行异常、进展卡自报「卡住」、在跑但很久没输出，或命中下面两条矛盾提示；
//   运行中：这一刻在跑；
//   刚完成：没在跑，最近 3 小时内有输出；
//   其余：只计数（空闲更久、休眠、群聊成员和各类内部会话）。
// 矛盾提示规则故意只有两条，照带不解释：
//   ⚠A 进展卡写着在跑（状态「顺利」或「有风险」），但会话超过 1 小时没有任何输出；
//   ⚠B 会话正在跑，但进展卡超过 3 小时没更新。
// 文字版全文 ≤4 KB，超出时从优先级低的组开始折叠成「另有 N 个」。
// 状态只取 session-manager 已有字段和进展卡服务已有快照，不新增任何采集。

const CAP = 4 * 1024;
const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const SILENT_WARN_MS = HOUR;          // ⚠A
const CARD_STALE_WARN_MS = 3 * HOUR;  // ⚠B
const BUSY_SILENT_MS = 30 * MIN;      // 在跑但这么久没输出，算卡住嫌疑
const RECENT_DONE_MS = 3 * HOUR;      // 刚完成的窗口
const CARD_FRESH_MS = DAY;
const WAIT_KEEP_MS = DAY;             // 等你回复超过一天、会话也没动静的，归到「其余」，不占行            // ⚠A 只看一天内还更新过的卡，旧卡不翻旧账
const GROUPS = [
  ['waiting', '在等你回复'],
  ['resume', '续跑'],
  ['suspect', '卡住嫌疑'],
  ['running', '运行中'],
  ['done', '刚完成'],
];
const RUNNING_CARD = new Set(['顺利', '有风险']);

const bytes = s => Buffer.byteLength(String(s), 'utf8');
const one = (s, n) => { const t = String(s || '').replace(/[\r\n|｜]+/g, ' ').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
function ago(at, now) {
  if (!at) return '没有输出记录';
  const ms = Math.max(0, now - at);
  if (ms < MIN) return '刚刚';
  if (ms < HOUR) return Math.round(ms / MIN) + ' 分钟前';
  if (ms < DAY) return (Math.round(ms / HOUR * 10) / 10) + ' 小时前';
  return Math.round(ms / DAY) + ' 天前';
}
const span = (at, now) => ago(at, now).replace(/前$/, '');
// 输出时间：session-manager 在会话条目上实时记的输出时间（调用方经 facts.outputAt 传入）优先，再看信息里的输出/完成时间。
// 不用 lastMessageTime：新建会话时它就被设成当前时间，不代表有输出（Codex 审查 P1）。
function lastOutputAt(s, f = {}) {
  return Math.max(0, Number(f.outputAt) || 0, ...['lastOutputAt', 'lastCompletedAt'].map(k => Number(s && s[k]) || 0));
}
function teamTag(id, teams) {
  for (const t of teams || []) {
    if (t.leadSid === id) return { role: 'lead', text: '负责人' };
    const m = (t.members || []).find(x => x.sid === id && x.status !== 'dismissed');
    if (m) return { role: 'member', text: '成员 ' + (m.memberId || m.role || ''), leadSid: t.leadSid };
  }
  return null;
}
function pendingDecision(card) {
  return !!(card && card.plain && card.plain.decision && !card.decisionAnsweredAt);
}
function cardLine(card) {
  if (!card) return '';
  return (card.plain && card.plain.line) || (card.ghost && card.ghost.line) || card.cardTitle || '';
}
function warningsOf({ busy, card, outAt, now }) {
  const out = [];
  if (card && card.plain && RUNNING_CARD.has(card.plain.status) && card.mtimeMs && now - card.mtimeMs < CARD_FRESH_MS && now - (outAt || 0) > SILENT_WARN_MS)
    out.push(`卡写在跑，但 ${outAt ? span(outAt, now) : '一直'}没输出`);
  if (busy && card && card.mtimeMs && now - card.mtimeMs > CARD_STALE_WARN_MS)
    out.push(`在跑，但进展卡 ${span(card.mtimeMs, now)}没更新`);
  return out;
}

/**
 * 纯函数。sessions：session-manager 的会话信息（getAllSessions 的形状）；cards：进展卡服务 snapshot()；
 * teams：组队服务 listTeams()；facts(s) 返回 { busy, needsInput, needsLabel, failed, completed, completedAt, outputAt, listed, kind }，
 * 由调用方按 Hub 现有判断给出。「刚完成」必须有完成证据（completed），只有近期活动不算。
 */
function resumeOf(c) {
  return { key: c.key, source: c.source, action: c.action || '', claimedBy: c.claimedBy || null, claimedLabel: c.claimedLabel || '',
    ...(c.rateAttempt ? { rateAttempt: c.rateAttempt } : {}),
    reason: one(c.reason || '', 80), ...(c.autoAt && !c.claimedBy ? { autoAt: Number(c.autoAt) } : {}), ...(c.autoOffCode ? { autoOffCode: c.autoOffCode } : {}) };
}
function buildRunningOverview({ sessions = [], meetings = [], cards = [], teams = [], resume = [], now = Date.now(), facts = () => ({}), meetingFacts = null } = {}) {
  const cardOf = new Map((cards || []).map(c => [c.sessionId, c]));
  const sessionById = new Map((sessions || []).filter(s => s && s.id).map(s => [s.id, s]));
  const sessionFactsCache = new Map();
  const factsOf = s => {
    if (!s || !s.id) return {};
    if (!sessionFactsCache.has(s.id)) sessionFactsCache.set(s.id, facts(s) || {});
    return sessionFactsCache.get(s.id);
  };
  const resumeById = new Map();
  for (const c of resume || []) if (c && c.sessionId && !resumeById.has(c.sessionId)) resumeById.set(c.sessionId, c);
  const rows = [], rest = { total: 0 };
  for (const s of sessions || []) {
    if (!s || !s.id) continue;
    const f = factsOf(s);
    const rc = !f.internal ? resumeById.get(s.id) || null : null;
    // 续跑候选里的会话多半已休眠（Hub 重开后都是休眠态），休眠也照列；群聊成员、内部会话不列。
    if (f.listed === false && !rc) { rest.total++; continue; }
    const card = cardOf.get(s.id) || null;
    const outAt = lastOutputAt(s, f);
    const busy = !!f.busy;
    const warnings = warningsOf({ busy, card, outAt, now });
    const cardStuck = card && card.plain && card.plain.status === '卡住';
    let group = null, state;
    const fresh = busy || (outAt && now - outAt <= WAIT_KEEP_MS);
    if (f.needsInput && fresh && f.listed !== false) { group = 'waiting'; state = f.needsLabel || (busy ? '停在确认或选择上' : '答完了，在等你'); }
    // 续跑排在卡住嫌疑前面：同一会话只进一组，进了续跑就不再算卡住嫌疑。
    else if (rc) { group = 'resume'; state = rc.source === 'rate' ? (rc.autoAt ? '限流等待中' : '限流暂停') : rc.source === 'hub' ? 'Hub 退出时没做完' : '疑似停住'; }
    else if (pendingDecision(card) && (fresh || now - (card.mtimeMs || 0) <= WAIT_KEEP_MS)) { group = 'waiting'; state = '进展卡在等你拍板'; }
    else if (f.failed) { group = 'suspect'; state = '运行异常'; }
    else if (cardStuck) { group = 'suspect'; state = '进展卡自报卡住'; }
    else if (busy && outAt && now - outAt > BUSY_SILENT_MS) { group = 'suspect'; state = '在跑，但久没输出'; }
    else if (warnings.length) { group = 'suspect'; state = busy ? '在跑' : '空闲'; }
    else if (busy) { group = 'running'; state = '在跑'; }
    else if (f.completed && (Number(f.completedAt) || outAt) && now - (Number(f.completedAt) || outAt) <= RECENT_DONE_MS) { group = 'done'; state = '已答完'; }
    if (!group) { rest.total++; continue; }
    const decision = group === 'waiting' && pendingDecision(card) ? card.plain.decision : null;
    rows.push({
      id: s.id, title: one(s.title || s.name || '未命名会话', 40), kind: f.kind || String(s.kind || ''), group, state,
      outAt: outAt || (group === 'resume' ? Number(rc.since) || null : null),
      silent: ago(outAt || (group === 'resume' ? Number(rc.since) || 0 : 0), now),
      line: group === 'resume' ? one(`停在：${rc.step || rc.label || '一轮中间'}`, 60) : one(cardLine(card), 60),
      resume: group === 'resume' ? resumeOf(rc) : null,
      decision: decision ? { question: one(decision.question, 50), recommendation: one(decision.recommendation, 30) } : null,
      team: teamTag(s.id, teams), warnings,
    });
  }
  // 活跃 AI 群聊（#3605 / #3296）：群聊成员单独算内部不刷屏，群聊本身作为整体进入「在跑一览」和助理查询。
  for (const m of meetings || []) {
    if (!m || !m.id || m.groupChat === false || m.status === 'closed') continue;
    const subSet = new Set(Array.isArray(m.subSessions) ? m.subSessions.filter(Boolean) : []);
    for (const s of sessions || []) if (s && s.id && s.meetingId === m.id) subSet.add(s.id);
    const subSids = [...subSet];
    const memberSessions = subSids.map(sid => sessionById.get(sid)).filter(Boolean);
    const memberFacts = memberSessions.map(ms => ({ s: ms, f: factsOf(ms) }));
    const mf = typeof meetingFacts === 'function' ? (meetingFacts(m, memberFacts) || {}) : {};
    if (mf.listed === false) continue;
    const runningFromMembers = memberFacts.filter(({ f }) => f.busy).length;
    const waitingFromMembers = memberFacts.filter(({ f }) => f.needsInput).length;
    const runningCount = Number.isInteger(mf.runningCount) ? mf.runningCount : runningFromMembers;
    const waitingCount = Number.isInteger(mf.waitingCount) ? mf.waitingCount : waitingFromMembers;
    const busy = mf.busy != null ? !!mf.busy : (runningCount > 0 || m.status === 'running');
    const needsInput = mf.needsInput != null ? !!mf.needsInput : waitingCount > 0;
    const failed = mf.failed === true || memberFacts.some(({ f }) => !!f.failed);
    const memberOutAt = memberFacts.reduce((max, { s, f }) => Math.max(max, lastOutputAt(s, f)), 0);
    const completedAt = Number(mf.completedAt) || Number(m.lastCompletedAt) || 0;
    const outAt = Math.max(0, Number(mf.outputAt) || 0, completedAt, memberOutAt);
    const startedAt = busy ? Math.max(0, Number(mf.startedAt) || Number(m.lastMessageTime) || 0) : 0;
    const activeOutAt = Math.max(outAt, startedAt);
    const fresh = busy || (outAt && now - outAt <= WAIT_KEEP_MS);
    let group = null, state = '';
    if (needsInput && fresh) {
      group = 'waiting';
      state = mf.needsLabel || (waitingCount > 0 ? `群聊有 ${waitingCount} 位成员等你确认` : '群聊在等你确认');
    } else if (failed && !busy) {
      group = 'suspect';
      state = '群聊运行异常';
    } else if (busy && activeOutAt && now - activeOutAt > BUSY_SILENT_MS) {
      group = 'suspect';
      state = '群聊在跑，但久没输出';
    } else if (busy) {
      group = 'running';
      state = runningCount > 0 && subSids.length > 0 ? `群聊在跑（${runningCount}/${subSids.length} 位回答中）` : '群聊在跑';
    } else if ((mf.completed === true || completedAt > 0) && (completedAt || outAt) && now - (completedAt || outAt) <= RECENT_DONE_MS) {
      group = 'done';
      state = '群聊已答完';
    }
    if (!group) continue;
    const memberLabels = memberFacts.map(({ s, f }) => f.kind || s.title || s.kind).filter(Boolean);
    const defaultLine = memberLabels.length
      ? `成员：${memberLabels.slice(0, 4).join('、')}${memberLabels.length > 4 ? ` 等 ${subSids.length} 位` : ''}`
      : (subSids.length ? `共 ${subSids.length} 位成员` : '');
    const displayOutAt = busy ? activeOutAt : outAt;
    rows.push({
      id: m.id,
      meetingId: m.id,
      targetType: 'meeting',
      isGroupChat: true,
      title: one(m.title || 'AI 群聊', 40),
      kind: 'AI 群聊',
      group,
      state,
      outAt: displayOutAt || null,
      silent: ago(displayOutAt, now),
      line: one(mf.line || defaultLine, 60),
      resume: null,
      decision: null,
      team: null,
      warnings: Array.isArray(mf.warnings) ? mf.warnings : [],
      memberCount: subSids.length,
      runningMembers: runningCount,
    });
  }
  // 主进程会话表里只有开着终端的会话；Hub 重开后恢复的休眠会话只在界面那边。断了的候选卡里自带标题和种类，直接成行。
  const seen = new Set((sessions || []).map(s => s && s.id));
  for (const c of resumeById.values()) {
    if (seen.has(c.sessionId)) continue;
    let kind = String(c.kind || '');
    try { kind = require('./ai-kinds').getKindLabel(kind.replace(/-resume$/, '')) || kind; } catch {}
    const at = Number(c.since) || 0;
    rows.push({ id: c.sessionId, title: one(c.title || '未命名会话', 40), kind, group: 'resume',
      state: c.source === 'rate' ? (c.autoAt ? '限流等待中' : '限流暂停') : c.source === 'hub' ? 'Hub 退出时没做完' : '疑似停住', outAt: at || null, silent: ago(at, now),
      line: one(`停在：${c.step || c.label || '一轮中间'}`, 60), resume: resumeOf(c), decision: null, team: teamTag(c.sessionId, teams), warnings: [] });
  }
  const order = Object.fromEntries(GROUPS.map(([k], i) => [k, i]));
  rows.sort((a, b) => order[a.group] - order[b.group] || (b.outAt || 0) - (a.outAt || 0));
  const counts = Object.fromEntries(GROUPS.map(([k]) => [k, rows.filter(r => r.group === k).length]));
  counts.rest = rest.total;
  return { rows, counts, at: now, ...renderText({ rows, counts, now }) };
}

function rowText(r) {
  const parts = [r.title, r.kind, r.state, r.silent === '没有输出记录' ? r.silent : r.silent + '有输出'];
  if (r.decision) parts.push('拍板：' + r.decision.question + (r.decision.recommendation ? '（推荐 ' + r.decision.recommendation + '）' : ''));
  else if (r.line) parts.push((r.resume || r.targetType === 'meeting' || r.isGroupChat ? '' : '卡：') + r.line);
  if (r.team) parts.push(r.team.text);
  return '- ' + parts.filter(Boolean).join('｜') + (r.warnings.length ? ' ⚠ ' + r.warnings.join('；') : '');
}

function renderText({ rows, counts, now }) {
  const stamp = new Date(now + 8 * HOUR).toISOString().slice(5, 16).replace('T', ' ');
  const head = `【在跑一览 · ${stamp}】` + GROUPS.filter(([k]) => k !== 'resume' || counts[k]).map(([k, name]) => `${name} ${counts[k]}`).join(' · ') + ` · 其余 ${counts.rest}`;
  const tail = `其余 ${counts.rest} 个会话（空闲更久、休眠、群聊成员、内部会话）没列出。⚠ 是程序发现的矛盾，照带不解释。`;
  // 先按优先级尽量放行，放不下的从低优先级组折叠。
  const keep = new Map(GROUPS.map(([k]) => [k, []]));
  let budget = CAP - bytes(head) - bytes(tail) - GROUPS.length * 60;
  for (const r of rows) {
    const line = rowText(r);
    if (bytes(line) + 1 > budget) continue;
    budget -= bytes(line) + 1; keep.get(r.group).push(line);
  }
  const out = [head];
  for (const [k, name] of GROUPS) {
    if (!counts[k]) continue;
    const lines = keep.get(k), hidden = counts[k] - lines.length;
    out.push(`【${name}（${counts[k]}）】`, ...lines);
    if (hidden > 0) out.push(`- （另有 ${hidden} 个没列出）`);
  }
  if (!rows.length) out.push('现在没有在跑、在等你或刚完成的会话。');
  out.push(tail);
  const text = out.join('\n');
  return { text, bytes: bytes(text) };
}

// ---- 主进程侧取数：只读 Hub 已有的会话信息、群聊信息、进展卡快照和组队表 ----
function createRunningOverview({ getSessions, getMeetings = () => [], getMeetingRuntime = null, getCards = () => [], getTeams = () => [], getResume = () => [], isAgentTurnActive = () => false,
  isReportedRunning = null, getLastOutputAt = () => 0, exclude = () => false, now = () => Date.now() } = {}) {
  const truth = require('./session-runtime-truth');
  const attention = require('./session-attention-state');
  const { isGroupChatMemberRunning } = require('./groupchat-running-state');
  const { getKindLabel } = require('./ai-kinds');
  function facts(s, extraExclude) {
    // 带 purpose 的是助理、论坛摘要这类内部会话；meetingId 是群聊成员：都只计数。
    const internal = !!(s.purpose || s.meetingId || exclude(s) || (extraExclude && extraExclude(s)) || s.status === 'closed');
    const listed = !internal && !['dormant', 'suspending'].includes(s.status);
    let state = 'unknown';
    try { state = truth.getSessionRuntimeTruth(s).state; } catch {}
    const reported = typeof isReportedRunning === 'function' ? isReportedRunning(s) : null;
    // 在跑：回合在进行 > 界面的在跑报告 > 可信的运行时状态；旧字段 status=running 只在都没有时兜底（Codex 审查 P2）。
    const trusted = state && state !== 'unknown';
    const busy = !!isAgentTurnActive(s.id) || (reported != null ? reported === true
      : trusted ? ['starting', 'running'].includes(state) : s.status === 'running');
    let att = 'none';
    try { att = attention.attentionStateOf(s); } catch {}
    // 权威状态 waiting（等批准、等确认）也算在等你（Codex 审查 P1）。
    const approval = state === 'waiting';
    const needsInput = approval || s.needsUserInput === true || att === 'needs-input';
    const failed = state === 'failed' || s.status === 'error';
    // 完成证据：运行时状态「已完成」、答完待看，或记过完成时间且之后没被中断/出错。
    const completedAt = Number(s.lastCompletedAt) || 0;
    const completed = state === 'completed' || att === 'reply-ready' || (completedAt > 0 && !['interrupted', 'failed', 'starting', 'running', 'waiting'].includes(state));
    let outputAt = 0;
    try { outputAt = Number(getLastOutputAt(s.id)) || 0; } catch {}
    const kind = getKindLabel(String(s.kind || '').replace(/-resume$/, ''));
    return { listed, internal, busy, needsInput, needsLabel: approval ? '在等你批准或确认' : '', failed, completed, completedAt, outputAt, kind };
  }
  function meetingFacts(m, memberFacts) {
    const rt = typeof getMeetingRuntime === 'function' ? (getMeetingRuntime(m.id, m) || {}) : {};
    const curNow = now();
    let runningCount = 0;
    let waitingCount = 0;
    let outputAt = Number(rt.outputAt) || 0;
    for (const { s, f } of memberFacts) {
      if (f.busy || isGroupChatMemberRunning(s, curNow)) runningCount += 1;
      if (f.needsInput) waitingCount += 1;
      outputAt = Math.max(outputAt, Number(f.outputAt) || 0, Number(s.lastOutputAt) || 0);
    }
    const busy = !!rt.busy || runningCount > 0 || m.status === 'running';
    const completedAt = Math.max(Number(rt.completedAt) || 0, Number(m.lastCompletedAt) || 0);
    const modeNote = m.replyMode === 'relay' ? '按序接力' : '';
    const memberNames = memberFacts.map(({ s, f }) => f.kind || s.title || s.kind).filter(Boolean);
    const lineParts = [];
    if (modeNote) lineParts.push(modeNote);
    if (rt.line) lineParts.push(rt.line);
    else if (memberNames.length) lineParts.push(`成员：${memberNames.slice(0, 4).join('、')}${memberNames.length > 4 ? ` 等 ${memberFacts.length} 位` : ''}`);
    return {
      busy,
      runningCount,
      waitingCount,
      needsInput: !!rt.needsInput || waitingCount > 0,
      needsLabel: rt.needsLabel || '',
      failed: !!rt.failed,
      completed: !!rt.completed || completedAt > 0,
      completedAt,
      outputAt,
      line: lineParts.join(' · '),
    };
  }
  // exclude：调用方再排除一批（公司助理排除它自己那些问答会话）。
  function get({ exclude: extraExclude = null } = {}) {
    let cards = [], teams = [], resume = [], meetings = [];
    try { cards = getCards() || []; } catch {}
    try { teams = getTeams() || []; } catch {}
    try { resume = getResume() || []; } catch {}
    try { meetings = getMeetings() || []; } catch {}
    return buildRunningOverview({
      sessions: getSessions() || [],
      meetings,
      cards,
      teams,
      resume,
      now: now(),
      facts: s => facts(s, extraExclude),
      meetingFacts,
    });
  }
  return { get, facts, meetingFacts };
}

module.exports = { buildRunningOverview, createRunningOverview, renderText, CAP, SILENT_WARN_MS, CARD_STALE_WARN_MS, BUSY_SILENT_MS, RECENT_DONE_MS };
