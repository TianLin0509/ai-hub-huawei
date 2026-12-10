'use strict';

// 群聊面板取全量状态后，把服务端快照和本地流式缓存（_partialBy）合起来（renderer/meeting-room.js _syncGroupChatCacheFromServer）。
// 抽成纯函数便于单测：合并规则错了，用户看到的就是卡片闪回占位，或者新一轮的卡片上留着上一轮的正文。
//
// 负责人 #1265/#1285（用户 12-10 实测流式「眼花缭乱」的主因）：成员流式时 groupchat-history-updated 约 10 次/秒，
// 每次都取一遍快照；快照按 attempt 补的进行中条目只有状态、没有正文，原来整条覆盖本地，把已收到的流式正文盖掉，
// 卡片就退回「已发出，等待成员开始」、列表跳回顶部，下一段字到了再变回全文。
// 现在：同一次作答里快照没带正文时保留本地正文；换了一次作答（新 attempt）或新一轮，一律以快照为准，不带旧正文。
const SETTLED_ATTEMPT = new Set(['completed', 'failed', 'interrupted', 'superseded', 'absent']);

// 本地这条正文能不能留给快照里的这条进行中条目（准确性红线：不能把上一轮 / 上一次作答的正文串进新卡片，m14 审查 P0-2）：
// 必须同一轮；快照带 attemptId 时，本地也必须有 attemptId 并且相同。
function sameAnswer(local, server, prevTurn, nextTurn) {
  if (prevTurn == null || nextTurn == null || Number(prevTurn) !== Number(nextTurn)) return false;
  if (server.attemptId) return !!local.attemptId && local.attemptId === server.attemptId;
  return true;
}

// 服务端 attempt 状态 → 卡片用的进行中状态（m14 审查 P0-1）：状态一律以服务端为准，只是把「已准备 / 提交中」
// 写成卡片认得的 thinking、「运行中」写成 streaming；等你批准、等待回复、恢复中、待确认等其余状态原样保留。
const CARD_STATUS = { prepared: 'thinking', submitting: 'thinking', running: 'streaming' };
const cardStatus = status => CARD_STATUS[status] || status;

/** 就地改写 state（服务端快照）：补进行中条目、合并本地流式缓存。prev 是合并前的本地缓存（可为空）。 */
function mergeSnapshotPartials(state, prev) {
  const recoverableAttempts = Object.values(state.attempts || {})
    .filter(attempt => attempt && !attempt.detached && Number(attempt.turnNum) === Number(state.currentTurn)
      && !SETTLED_ATTEMPT.has(attempt.status));
  if (recoverableAttempts.length) {
    if (!state.currentMode || state.currentMode === 'idle') state.currentMode = 'recovering';
    state._partialBy = state._partialBy || {};
    for (const attempt of recoverableAttempts) {
      const previousAttempt = state._partialBy[attempt.sid] || {};
      state._partialBy[attempt.sid] = {
        ...previousAttempt,
        status: cardStatus(attempt.status || 'recovering'),
        attemptId: attempt.attemptId,
        providerTurnId: attempt.providerTurnId || null,
        reason: attempt.reason || attempt.recoveryReason || null,
        waitingReadySince: Number(attempt.waitingReadySince) || null,
        failure: attempt.failure || null,
        approvalPending: attempt.approvalPending === true,
      };
    }
  }
  // partialBy 合并：本轮还在跑（server currentMode 非 idle）才保留 prev._partialBy 增量；
  //   server 已 idle（本轮已 settle 持久化）→ 丢 prev 残留，让 lastTurn 路径接管渲染。
  const serverIdle = !state.currentMode || state.currentMode === 'idle';
  //   换轮了（两边 currentTurn 有一边为空或不相等）一律不合：上一轮的正文不能漏进新一轮（m14 急修复核 P0）。
  //   同一轮里，快照显示已经结算（interrupted/failed/completed/absent）且没有未结算 attempt 的成员剔除，不把它复活成进行中。
  const sameTurn = !!prev && prev.currentTurn != null && state.currentTurn != null && Number(prev.currentTurn) === Number(state.currentTurn);
  if (prev && prev._partialBy && !serverIdle && sameTurn) {
    const settled = new Set(), open = new Set();
    for (const attempt of Object.values(state.attempts || {})) {
      if (!attempt || !attempt.sid || Number(attempt.turnNum) !== Number(state.currentTurn)) continue;
      (SETTLED_ATTEMPT.has(attempt.status) ? settled : open).add(attempt.sid);
    }
    const merged = {};
    for (const [sid, local] of Object.entries(prev._partialBy)) if (!(settled.has(sid) && !open.has(sid))) merged[sid] = local;
    for (const [sid, server] of Object.entries(state._partialBy || {})) {
      const local = prev._partialBy[sid];
      merged[sid] = local && local.text && !server.text && sameAnswer(local, server, prev.currentTurn, state.currentTurn)
        ? { ...server, status: cardStatus(server.status), text: local.text }  // 只保留正文，其余（状态、原因、审批）听服务端
        : server;
    }
    state._partialBy = merged;
  }
  return state;
}

module.exports = { mergeSnapshotPartials };
