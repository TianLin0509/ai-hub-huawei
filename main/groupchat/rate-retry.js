'use strict';

const { isAcpCard, usesRoomQueue } = require('../../core/groupchat-native-member');
const { scope, WINDOW } = require('../../core/auto-resume/rate-plan');
const { faultFields } = require('../../core/auto-resume/patrol-judge');
const { RESTART_SUSPEND_REASONS, AUTO_SUSPEND_REASONS } = require('./tier-member-wake');

// 计划跟原卡落盘。只在发出前同步撤下并保存成功后才交给群聊派发。
// 重启只捡仍挂在已失败尝试上的计划，绝不从消息文字推测是否已发出。
function createRoomRateRetry({ getService, meetingManager, sessionManager, orchestratorFor, dispatch, loadSessionMeta, stopping,
  emit, busy, warn, timer = setTimeout, clear = clearTimeout }) {
  const cards = new Map(), sending = new Map();
  let plan, alarm;
  const key = (mid, sid, turn) => JSON.stringify([mid, sid, turn]);
  const ordinary = m => m?.groupChat && (!m.scene || m.scene === 'general') && !m.answerSource && usesRoomQueue(m);
  const enabled = sid => {
    const service = getService?.();
    if (!service?.rate) return false;
    const settings = service.autoSettings(sid);
    if (!settings.enabled || !settings.sessionOn) return false;
    plan ||= service.rate.fork(cards);
    return true;
  };
  function check(c, finalCheck = true) {
    const { mid, sid, turn, attemptId } = c;
    const m = meetingManager.getMeeting(mid);
    if (!ordinary(m) || !enabled(sid) || !m.subSessions.includes(sid)) return;
    // 普通重启后卡片先以磁盘记录存在。到期再交给原群聊唤醒，主动休眠不唤醒。
    const live = sessionManager.getSession(sid);
    const session = live || (finalCheck && loadSessionMeta?.(sid));
    if (finalCheck && getService().draftOf?.(sid)) return;
    if (finalCheck && !live && (session?.meetingId !== mid || !(RESTART_SUSPEND_REASONS.has(session.suspendReason || '')
        || AUTO_SUSPEND_REASONS.has(session.suspendReason)))) return;
    if ((finalCheck || live) && (!isAcpCard(session) || session.codeagentRunMode !== 'serve' || session.modelConfirmationRequired
        || session.status === 'waiting' || session.nativeRuntime?.pendingRequest || session.nativeRuntime?.cancellation?.status === 'pending'
        || scope(session) !== c.rateGroup)) return;
    const orch = orchestratorFor(mid), { messages, turns, currentTurn } = orch.state;
    const a = orch.getAttempt(attemptId), t = turns.find(t => t.n === turn);
    // 同组其他人可能还在回答，计划登记前用户已经从成员会话接手。
    const submission = sessionManager.getNativeSession?.(sid)?.runtime?.submission;
    if (submission?.id && submission.id !== attemptId && submission.submittedAt >= c.since) return;
    if (turn !== currentTurn || !a || a.status !== 'failed' || a.sid !== sid || a.turnNum !== turn
        || a.failure?.code !== 'rate_limited' || !a.providerTurnId || a.resultTextLength !== 0
        || a.signalSource !== 'acp' || t?.attemptIdBy?.[sid] !== attemptId || t.byStatus?.[sid] !== 'errored'
        || t.by?.[sid] || orch.state.pendingPrompts?.[turn]?.[sid]
        || messages.some(msg => msg.roomQueueStatus === 'queued' || (msg.turnNum === turn && msg.userStopped))) return;
    const user = messages.find(x => x.id === 'u' + turn && x.role === 'user');
    const msg = messages.find(x => x.role === 'assistant' && x.attemptId === attemptId && x.sid === sid && !x.supplementReply);
    const file = orch.answerFileFor(turn, sid);
    if (!user?.content?.trim() || user.origin === 'hub' || msg?.status !== 'errored' || msg.content?.trim()
        || msg.failure?.code !== 'rate_limited' || file?.state === 'delivered' || file?.state === 'draft'
        || (file?.attemptId && file.attemptId !== attemptId)) return;
    const i = m.subSessions.indexOf(sid);
    const memberId = m.slotSpecs?.[i]?.memberId || 'm' + (i + 1);
    if (memberId !== msg.memberId) return;
    return { user, msg, orch, memberId };
  }
  function save(c, value) {
    if (!meetingManager.getMeeting(c.mid)?.groupChat) return false;
    const orch = orchestratorFor(c.mid);
    const msg = orch.state.messages.find(x => x.role === 'assistant' && x.attemptId === c.attemptId && x.sid === c.sid && !x.supplementReply);
    if (!msg || (!value && msg.rateRetry?.attemptId !== c.attemptId)) return false;
    orch.setRateRetry(msg, value);
    emit('groupchat:room-state', { meetingId: c.mid, revision: orch.state.revision });
    return true;
  }
  function drop(c) {
    cards.delete(c.sessionId);
    return save(c, null);
  }
  function cancel(mid, sid, turn) {
    for (const map of [cards, sending]) for (const c of map.values()) {
      if ((mid != null && c.mid !== mid) || (sid && c.sid !== sid) || (turn && turn !== c.turn)) continue;
      try {
        if (map === cards) drop(c);
        else { sending.delete(c.sessionId); plan.sent.delete(c.sessionId); }
      } catch (e) { warn('[groupchat] rate cancel:', e.message); }
    }
    // 启动后恢复扫描可能尚未开始。用户点停或重发时，原卡上的计划也须同步撤销。
    if (mid && meetingManager.getMeeting(mid)?.groupChat) {
      try {
        for (const msg of orchestratorFor(mid).state.messages) {
          const c = msg.rateRetry;
          if (c?.mid === mid && (!sid || c.sid === sid) && (!turn || c.turn === turn)) save(c, null);
        }
      } catch (e) { warn('[groupchat] persisted rate cancel:', e.message); }
    }
    arm();
  }
  function arm() {
    if (alarm && cards.size) return;
    if (alarm) { clear(alarm); alarm = null; }
    if (cards.size) {
      alarm = timer(() => { alarm = null; tick(); }, 1000);
      alarm?.unref?.();
    }
  }
  function settle(mid, turn, results, userInput) {
    for (const r of results) {
      if (!r.emptyRejection || r.failure?.code !== 'rate_limited' || r.status !== 'errored' || r.text
          || !r.attemptId || !ordinary(meetingManager.getMeeting(mid))) continue;
      try {
        const sid = r.sid, sessionId = key(mid, sid, turn);
        if (!enabled(sid) || cards.has(sessionId)) continue;
        const session = sessionManager.getSession(sid);
        if (!session) continue;
        const c = { mid, sid, turn, attemptId: r.attemptId, sessionId, cause: 'rate',
          since: r.completedAt || plan.now(), rateGroup: scope(session) };
        const valid = check(c);
        if (!valid || valid.user.content !== userInput) continue;
        const fields = faultFields(r.failure.detail || '', 'rate', c.since);
        c.tokenRate = fields.tokenRate;
        plan.schedule(c, session, fields.retryAt);
        if (c.autoAt && save(c, c)) cards.set(sessionId, c);
      } catch (e) { warn('[groupchat] rate wait:', e.message); }
    }
    arm();
  }
  function restore(mid) {
    for (const msg of orchestratorFor(mid).state.messages) {
      const c = msg.rateRetry;
      if (!c || c.mid !== mid || c.sid !== msg.sid || c.attemptId !== msg.attemptId
          || c.sessionId !== key(mid, c.sid, c.turn) || cards.has(c.sessionId) || sending.has(c.sessionId)) continue;
      try {
        if (!c.autoAt || !c.rateStart || c.autoAt > c.rateStart + WINDOW || !check(c) || plan.expired({ ...c })) save(c, null);
        else cards.set(c.sessionId, { ...c });
      } catch (e) { warn('[groupchat] rate restore:', e.message); }
    }
    arm();
  }
  async function retry(c, valid) {
    const { mid, sid, turn, sessionId } = c;
    if (!drop(c)) return;
    sending.set(sessionId, c);
    plan.begin(c, c.attemptId, process.pid);
    const sameBackend = () => {
      const live = sessionManager.getSession(sid);
      return !live || (isAcpCard(live) && live.codeagentRunMode === 'serve' && scope(live) === c.rateGroup);
    };
    const current = () => sending.get(sessionId) === c && sameBackend() && !stopping?.() && enabled(sid)
      && ordinary(meetingManager.getMeeting(mid)) && valid.orch.state.currentTurn === turn
      && !valid.user.userStopped && !valid.msg.content?.trim() && valid.msg.status !== 'completed';
    try {
      const result = await dispatch(mid, { userInput: valid.user.content, targetMemberIds: [valid.memberId],
        reuseTurnNum: turn, appendUserMessage: false, dispatchMode: 'retry', turnTimeoutMs: 30 * 60 * 1000,
        shouldDispatch: current, _rateRetry: c });
      if (sending.get(sessionId) === c && result?.results?.some(r => r.sid === sid && r.status === 'completed')) {
        plan.complete(sessionId, plan.now());
      }
    } catch (e) { warn('[groupchat] rate dispatch:', e.message); }
    finally {
      if (sending.get(sessionId) === c) {
        sending.delete(sessionId);
        plan.sent.delete(sessionId);
      }
    }
  }
  function tick() {
    if (stopping?.()) { arm(); return; }
    for (const c of [...cards.values()]) {
      try {
        const valid = check(c, c.autoAt <= plan.now());
        if (!valid || valid.msg.rateRetry?.attemptId !== c.attemptId || plan.expired(c)) { drop(c); continue; }
        if (c.autoAt <= plan.now() && !busy(c.sid) && !plan.deferIfBusy(c)) {
          void retry(c, valid).catch(e => warn('[groupchat] rate claim:', e.message));
        } else if (valid.msg.rateRetry.autoAt !== c.autoAt || valid.msg.rateRetry.rateReleased !== c.rateReleased) save(c, c);
      } catch (e) { cards.delete(c.sessionId); warn('[groupchat] rate check:', e.message); }
    }
    arm();
  }
  meetingManager.onChanged?.(event => {
    if (event.type === 'closed') cancel(event.meetingId);
  });
  return { cancel, settle, restore, tick,
    submitted(sid, attemptId) {
      for (const c of cards.values()) {
        if (c.sid === sid && c.attemptId !== attemptId) cancel(c.mid, sid, c.turn);
      }
    },
    waiting: (mid, a) => {
      const id = key(mid, a.sid, a.turnNum);
      return (cards.get(id) || sending.get(id))?.attemptId === a.attemptId;
    },
    active: c => !!c && sending.get(c.sessionId) === c };
}

module.exports = { createRoomRateRetry };
