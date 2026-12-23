'use strict';
// 「待你看」：多开几个会话时，不用挨个点开看谁答完了、谁在等你。侧栏顶上写明有几个，点一下（或 Ctrl+J）跳到下一个；
// 要你回复的排在前面，同类里等得最久的先看。只读现有状态，不改会话。
const { attentionStateOf, sessionHasCompletedUnread, ATTENTION_NEEDS_INPUT } = require('../core/session-attention-state.js');
const { getSessionRuntimeTruth, RUNTIME_WAITING } = require('../core/session-runtime-truth.js');
const { latestActivityTime } = require('../core/session-recency.js');

const { sessionRuntimeIssue } = require('../core/session-runtime-issue.js');
const { replyAttention } = require('../core/reply-attention.js');

// 每个会话自己的状态：等你回复看运行状态与回复三档「等你定」，有新结果看非静音未读（和侧栏同一套判断）。
function ownState(s, now = Date.now()) {
  const truth = getSessionRuntimeTruth(s, { now });
  // 和侧栏同口径：限流倒计时中的输出不算新结果，真实确认仍进队列。
  const rawUnread = !(s.resumeCandidate?.source === 'rate' && s.resumeCandidate.auto) && sessionHasCompletedUnread(s);
  const level = rawUnread ? replyAttention(s, { now, truth }) : null;
  const realNeedsInput = attentionStateOf(s) === ATTENTION_NEEDS_INPUT || truth.state === RUNTIME_WAITING;
  const decideReply = rawUnread && level === 'decide';
  return { needsInput: realNeedsInput || decideReply, realNeedsInput, decideReply, ready: rawUnread && level !== 'quiet' };
}

// 负责人的子会话（组队成员、「创建子会话」建的子会话）不单独进「待你看」（2026-11-22：用户更关心负责人自己的进度）。
// 成员的新回复不计；成员等你拍板或出错卡住，汇总到负责人那一条（每位负责人只占一条），点它跳到负责人，成员行在它下面。
// leadOf(id) 返回该会话所属负责人的 id，不是成员返回 null。
function attentionQueue(list, { leadOf = null } = {}) {
  const visible = s => !!s && !s.hiddenFromSidebar && !s.purpose;
  const sessions = list || [];
  const byId = new Map(sessions.map(s => [s && s.id, s]));
  const rows = [];
  const rowOf = new Map();
  const escalations = new Map();
  for (const s of sessions) {
    if (!visible(s)) continue;
    let st;
    try { st = ownState(s); } catch { continue; }
    const at = latestActivityTime(s) || 0;
    const lead = typeof leadOf === 'function' ? leadOf(s.id) : null;
    if (lead && lead !== s.id) {
      if (s.status === 'dormant') continue;
      let issue = null;
      try { issue = sessionRuntimeIssue(s); } catch {}
      // 组队成员的回复对象是负责人，其「等你定」不作为用户待拍板上报；真正的审批/输入等待照旧汇总到负责人。
      const reason = st.realNeedsInput ? '等你拍板' : issue ? (issue.label || '出错卡住') : '';
      if (reason) {
        if (!escalations.has(lead)) escalations.set(lead, []);
        escalations.get(lead).push({ session: s, reason, at });
      }
      continue;
    }
    if (!st.needsInput && !st.ready) continue;
    const row = { session: s, needsInput: st.needsInput, at, memberAlerts: [] };
    rows.push(row); rowOf.set(s.id, row);
  }
  for (const [leadId, alerts] of escalations) {
    let row = rowOf.get(leadId);
    const leadSession = byId.get(leadId);
    if (!row && visible(leadSession)) {
      row = { session: leadSession, needsInput: true, at: Math.min(...alerts.map(a => a.at)), memberAlerts: [] };
      rows.push(row); rowOf.set(leadId, row);
    }
    if (row) { row.needsInput = true; row.memberAlerts.push(...alerts); continue; }
    // 负责人本身不在侧栏（被隐藏或已关闭）：成员的拍板/出错不能因此丢，退回成员自己那一条。
    for (const a of alerts) rows.push({ session: a.session, needsInput: true, at: a.at, memberAlerts: [] });
  }
  rows.sort((a, b) => (Number(b.needsInput) - Number(a.needsInput)) || (a.at - b.at));
  return rows;
}

// 由组队界面（renderer/team-ui.js）算出「成员 → 负责人」对照，每次刷新算一次。
function leadMapFrom(teamUi, sessionMap, meetings) {
  const map = new Map();
  if (!teamUi || typeof teamUi.isLead !== 'function' || typeof teamUi.membersOf !== 'function') return map;
  for (const id of sessionMap.keys()) {
    if (!teamUi.isLead(id)) continue;
    for (const member of teamUi.membersOf(id, sessionMap, meetings) || []) if (member !== id) map.set(member, id);
  }
  return map;
}

// 下一个要看的：当前打开的这个不算（已经在看了）。
// full 是含当前会话的完整队列：从当前会话的下一位开始循环找，连续跳能依次走遍所有待看项（2026-11-29：
// 原来每次从头找，看过的会话仍在等输入时，6 个里只会在头两个之间来回跳）。
function nextTarget(queue, activeId, full = null, accept = () => true) {
  const list = full && full.length ? full : queue;
  const at = list.findIndex(item => item.session.id === activeId);
  for (let step = 1; step <= list.length; step += 1) {
    const item = list[(Math.max(at, -1) + step) % list.length];
    if (item.session.id !== activeId && accept(item)) return item.session;
  }
  return null;
}

// 底栏「未读」点击的目标（#112）：和底栏数字同一套名单（home-workbench.js buildHomeLanes().unread，含群聊、
// 带 purpose 的会话、侧栏里的组队成员），等得最久的先看，从当前打开的那个往后循环。没有可跳的返回人话原因。
function pickUnreadTarget({ sessions, meetings, activeId = null, activeMeetingId = null, now = Date.now() } = {}) {
  const { buildHomeLanes } = require('./home-workbench.js');
  const list = buildHomeLanes({ sessions: sessions instanceof Map ? sessions : new Map(), meetings: meetings || {}, now }).unread
    .slice().sort((a, b) => (a.lastMessageTime || 0) - (b.lastMessageTime || 0) || String(a.id).localeCompare(String(b.id)));
  // 复审遗留：在群聊里时，页面可能还留着切走前的会话 id，那个会话并没打开，不能当「当前」跳过
  const isActive = item => (item.type === 'meeting' ? item.id === activeMeetingId : (!activeMeetingId && item.id === activeId));
  const at = list.findIndex(isActive);
  for (let step = 1; step <= list.length; step += 1) {
    const item = list[(Math.max(at, -1) + step) % list.length];
    if (!isActive(item)) return { target: { id: item.id, type: item.type, title: item.title }, total: list.length, reason: '' };
  }
  if (!list.length) return { target: null, total: 0, reason: '没有待阅读的会话了' };
  return { target: null, total: list.length, reason: `未读的就是当前打开的「${list[0].title}」，往下翻就能看到新回复` };
}

function summary(queue) {
  const input = queue.filter(row => row.needsInput).length, ready = queue.length - input;
  const parts = [];
  if (input) parts.push(`${input} 个要你回复`);
  if (ready) parts.push(`${ready} 个有新结果`);
  const alerts = queue.filter(row => row.memberAlerts && row.memberAlerts.length).map(row =>
    `${row.session.title || '负责人'}：${row.memberAlerts.map(a => `${a.session.title || '成员'}${a.reason}`).join('、')}`);
  return parts.join('，') + (alerts.length ? `（${alerts.join('；')}）` : '');
}

// 刷新时机（包5#1，2026-12-10）：侧栏每次重画（会话状态有变化）时由 renderer.js 顺手调 refresh()，即事件驱动；
// 另留 15 秒一次的低频兜底（等待态有按时间推移的判断），且窗口最小化、收托盘时兜底定时器整个撤掉，回来先补刷一次。
function mount({ document: doc, getSessions, getActiveSessionId, selectSession, getLeadMap = null, intervalMs = 15000, timers = undefined,
  getMeetings = null, getActiveMeetingId = null, selectMeeting = null, notify = null }) {
  const bar = doc.querySelector('.session-detail-bar');
  if (!bar) return null;
  const button = doc.createElement('button');
  button.type = 'button';
  button.id = 'attention-jump';
  button.className = 'attention-jump';
  button.hidden = true;
  bar.append(button);
  let queue = [], full = [];
  function refresh() {
    const activeId = getActiveSessionId();
    let leads = null;
    try { leads = typeof getLeadMap === 'function' ? getLeadMap() : null; } catch { leads = null; }
    full = attentionQueue([...getSessions().values()], { leadOf: leads ? id => leads.get(id) || null : null });
    queue = full.filter(row => row.session.id !== activeId);
    const text = queue.length ? `待你看 ${queue.length}` : '';
    if (button.textContent !== text) button.textContent = text;
    button.hidden = !queue.length;
    const title = queue.length ? `${summary(queue)}。点一下跳到下一个（Ctrl+J）` : '';
    if (button.title !== title) button.title = title;
  }
  function jump() {
    refresh();
    const target = nextTarget(queue, getActiveSessionId(), full);
    if (target) selectSession(target.id);
    return !!target;
  }
  const say = message => { try { if (typeof notify === 'function') notify(message); } catch {} };
  // 底栏会话胶囊：「等你」只跳要你回复的，那一类没有了就按原顺序跳下一个；
  // 「未读」按底栏数字的同一套名单跳（#112：原来跳转名单排除了群聊、带 purpose 的会话和组队成员，数字是 1 点了没反应）。
  function jumpTo(kind) {
    refresh();
    const activeId = getActiveSessionId();
    if (kind === 'unread') {
      let picked;
      try {
        picked = pickUnreadTarget({ sessions: getSessions(), meetings: typeof getMeetings === 'function' ? getMeetings() : {},
          activeId, activeMeetingId: typeof getActiveMeetingId === 'function' ? getActiveMeetingId() : null });
      } catch (error) { picked = { target: null, reason: `没能跳过去：${error && error.message || '未知原因'}` }; }
      const t = picked.target;
      if (t && t.type === 'meeting' && typeof selectMeeting === 'function') { selectMeeting(t.id); return true; }
      if (t && t.type !== 'meeting') { selectSession(t.id); return true; }
      say(t ? `未读在群聊「${t.title}」，请在左侧打开它` : picked.reason);
      return false;
    }
    const wantInput = kind === 'waiting';
    const target = nextTarget(queue, activeId, full, item => !!item.needsInput === wantInput) || nextTarget(queue, activeId, full);
    if (target) selectSession(target.id);
    else say('没有等你回复的会话了');
    return !!target;
  }
  button.addEventListener('click', jump);
  doc.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && (event.key === 'j' || event.key === 'J')) { event.preventDefault(); event.stopPropagation(); jump(); }
  }, true);
  const fallback = require('./visible-interval.js').visibleInterval(refresh, intervalMs, { doc, label: 'attention-jump', ...(timers || {}) });
  refresh();
  return { refresh, jump, jumpTo, fallbackRunning: () => fallback.running(), dispose: () => fallback.dispose() };
}

module.exports = { attentionQueue, leadMapFrom, nextTarget, summary, pickUnreadTarget, mount };
