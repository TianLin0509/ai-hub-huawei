'use strict';

const path = require('node:path');
const groupChatWatcher = require('../../core/group-chat-watcher.js');
const { createTurnCompletionWatcher } = require('../../core/turn-completion-watcher.js');
const pasteTrappedDetector = require('../../core/paste-trapped-detector.js');
const { createAuthBannerMonitor } = require('../../core/host-shell-detector.js');
const DevDiscuss = require('../../core/dev-discuss.js');
const DevFile = require('../../core/dev-file-workflow');
const OrchestrationRules = require('../../core/orchestration/rules');
const GroupAnswers = require('../../core/group-answer-files');
const { isNativeSession, nativeTurnHasEnded } = require('../../core/codex-native-runtime');
const { isClaudeFamily, isCodeAgentKind } = require('../../core/ai-kinds.js');
const { nativeUnknownOutcome } = require('../../core/native-groupchat-outcome');
const { createGroupChatProviderAdapter } = require('../../core/groupchat-provider-adapter');
const { isAcpCard, isNativeClaude, isNativeMember, serialTerminalMember, usesRoomQueue, activeUnknownCardTurn, ANSWER_RULE } = require('../../core/groupchat-native-member');
const {
  ATTEMPT_AWAITING_BINDING,
  ATTEMPT_AWAITING_FINAL_TEXT,
  ATTEMPT_RUNNING,
  classifyProviderFailure,
  createRunId,
  isTerminalAttemptStatus,
  promptFingerprint,
} = require('../../core/groupchat-attempt-protocol.js');

const RT_TRANSITIONAL_HARD_TIMEOUT_MS = 5 * 60 * 1000;
const DSH_TERMINAL_SOFT_ALERT_MS = 30 * 1000;
const PTY_INPUT_WAITING_REASON = 'terminal_input_waiting';
const DSH_RESUME_REPLACED_TEXT = '原会话读不出来，已换新会话，之前的上下文不在了。';
const DORMANT_NOT_WOKEN_TEXT = '这名成员在休眠、没有被唤醒，这条没有发给它；点「恢复后重发」唤醒它再发这条。';
const PASTE_TRAPPED_TICK_MS = 3000;
const PASTE_TRAPPED_HARD_TIMEOUT_MS = 60_000;
const PASTE_TRAPPED_CODEX_ENTER_RETRIES = 3;
const HOST_SHELL_HEARTBEAT_MS = 10 * 1000;
const HOST_SHELL_CONSECUTIVE_HITS = 2;
const CODEX_AUTO_EXTRACT_DELAY_MS = 3 * 1000;
const CODEX_AUTO_EXTRACT_INTERVAL_MS = 2 * 1000;
const CODEX_PROMPT_SUBMIT_VERIFY_MS = 25 * 1000;
const CODEX_TRANSCRIPT_BIND_GRACE_MS = 90 * 1000;
const CODEX_PROMPT_SUBMIT_RETRY_MAX = 1;
const CODEX_PROMPT_SUBMIT_WAIT_MAX_MS = 16 * 60 * 1000;
const CODEX_PROMPT_SUBMIT_WAIT_EXTEND_MS = 60 * 1000;
const HARD_TIMEOUT_ACTIVE_GRACE_MS = 150 * 1000;
const HARD_TIMEOUT_ACTIVE_EXTEND_MS = 180 * 1000;
const HARD_TIMEOUT_ACTIVE_MAX_EXTRA_MS = 8 * 60 * 1000;
const ACP_STREAM_INTERVAL_MS = 120;
// 终端成员「提交没被接收」的结论时限（负责人 #1363 A，2026-12-10 定 3 分钟）：正文贴进终端、回车也补按过，
// 3 分钟仍没有任何开工证据（开工钩子、会话记录里的这条、转录里的本轮），就判这条「没送达」，卡片落终态。
// 不自动重发（没有证据不等于没收到，交给用户核对终端后点「重发」）。
const SUBMIT_NOT_RECEIVED_MS = 3 * 60 * 1000;
// 发送时已补过一次回车仍没回报开工（stuck）：第一次查提前到 60 秒（负责人 #1606：怎么快怎么来）。
const SUBMIT_NOT_RECEIVED_STUCK_MS = 60 * 1000;
// CodeAgent 卡片成员点了停止：等 serve 确认停下再结算（真机 SF1：没等确认就结算，旧轮还在续写，下一条和它并发、串轮）。
// 等待上限 = 会话的停止确认期限（AcpSession cancelTimeoutMs，默认 15 秒）再加这点余量；到期按「没收到确认」收尾。
const ACP_CARD_STOP_GRACE_MS = 3000;
// 这些停止不算「用户停止了这一轮」：不给这一轮的用户发言打「已停止」标注。
const USER_STOP_NO_MARK = new Set(['force_settle', 'hub_restart']);
const ACP_RECOVERY_LIMIT_MS = 210_000;
const MEMBER_RETRY_RECOVERED_TEXT = '原消息的回答已补回，已取消重发';
// 中断键：与用户在单 session 终端里按 ESC 完全同一条路径（xterm onData → 'terminal-input'
//   IPC → sessionManager.writeToSession）。claude / codex / gemini 三家 TUI 都用 ESC 取消
//   当前回答；不用 Ctrl+C（codex 连按两次会直接退出 CLI，属于误伤）。
const INTERRUPT_KEY = '\x1b';
const INTERRUPT_KEY_REPEAT = 2;      // 部分 TUI 首个 ESC 只是收起 UI 面板，补一次更稳
const INTERRUPT_KEY_GAP_MS = 120;
// AUTH_FAILURE_RE 已移到 core/host-shell-detector.js 的 createAuthBannerMonitor：
//   旧实现对整个 ring buffer 裸测，AI 回答里提到 "not logged in" 就误杀（2026-07-12）。
const AUTH_DETECT_WINDOW_MS = 120 * 1000;

const { parseGroupTargets } = require('../../core/group-mentions');
const {
  REPLY_MODE_RELAY,
  normalizeReplyMode,
  resolveRelayTargets,
  buildRelayPromptSection,
  resolveInterruptFollowUpSids,
} = require('../../core/groupchat-relay');
const { createTurnOverrun } = require('./turn-overrun');

function createGroupChatDispatcher(deps) {
  const {
    cliReadyDetector,
    getHubDataDir,
    groupchat,
    isCodexBaseKind,
    kindLabels = {},
    logger = console,
    maybeAutoTitleMeetingFromPrompt,
    meetingManager,
    onGroupChatComplete,
    sendToRenderer,
    sessionManager,
    transcriptTap,
    recoverLaunchAuth,
    confirmSessionModel,
    loadSessionMeta = null,
    nativeRecoveryIdleMs = ACP_RECOVERY_LIMIT_MS,
    // 派发前唤醒休眠的目标成员（main/groupchat/tier-member-wake.js prepareTurn）；不给 = 原来的行为。
    prepareTurnTargets = null,
    // 终端（PTY）会话「等你确认」的主进程记账（main.js hubPetPtyWait，钩子 PermissionRequest / 提问类工具开始写入）：
    // sid → { at, text, tool } | null。群聊这一轮据此落到「等你处理」（负责人 #1106/#1124 S15）。
    getPtyInputWaiting = null,
    clearPtyInputWaiting = null,
    submitNotReceivedMs = SUBMIT_NOT_RECEIVED_MS,
    submitNotReceivedStuckMs = SUBMIT_NOT_RECEIVED_STUCK_MS,
    // 看不清时的总时限（默认 16 分钟，按真实经过时间；单测缩短）。
    submitNotReceivedMaxMs = CODEX_PROMPT_SUBMIT_WAIT_MAX_MS,
    // 到点后「还在干活」最多再顺延多久（默认 8 分钟；单测缩短）。小队成员：到时限后静默超过这么久就交回部分结果。
    activeMaxExtraMs = HARD_TIMEOUT_ACTIVE_MAX_EXTRA_MS,
    squadBackgroundTiming = {},   // 只给测试缩短等待：{ graceMs, checkMs }
    // 多久内有输出算「最近还在干活」（默认 150 秒；单测缩短）。
    activeGraceMs = HARD_TIMEOUT_ACTIVE_GRACE_MS,
    onAnswerFileRegistered = null,
  } = deps;

  groupChatWatcher.init({
    sessionManager,
    confirmSessionModel,
    cliReadyDetector,
    transcriptTap,
    prepareGroupAnswer,
    onGroupMemberRetryHandoff,
    enableSendDiagnostics: process.env.HUB_GROUPCHAT_SEND_DIAGNOSTICS === '1',
  });

  const groupChatTurnQueue = new Map();
  const memberDispatchTails = new Map();
  const pendingMemberRetries = new Map();
  const detachedRuns = new Set();
  const patchListenersBySid = new Map();
  const activeWatchersByAttempt = new Map();
  const pasteTrappedMonitors = new Map();
  // 抢占式连发（2026-06-24 maintainer）：每个 meeting 的派发序号，单调递增。runGroupChatTurn
  //   完成时比对，若已有更新的轮号 → 自己是被抢占的旧轮，给前端的 turn-complete 带 superseded。
  const meetingDispatchSeq = new Map();
  const meetingHandoffSeq = new Map();
  // 只记交付流末阶段那次收尾交接（handoffMeetingTurn）推进的派发序号；新一轮派发会清掉它，
  // 所以真有新一轮顶上来时，旧轮照旧算被抢占（#1603 P1-C）。
  const meetingTerminalHandoffSeq = new Map();
  // 运行中中断（2026-07-29 maintainer）：每个 meeting 的中断代际，单调递增。
  //   用于关掉「用户在 sendToPty 还没跑完时就点了停止」的竞态窗口——此刻 activeWatchers
  //   里还没有 watcher 可以结算，如果不记代际，这一轮会在中断之后才开始等待，卡片
  //   永久停在"思考中"（正是 ae64983 修过的那类卡死）。
  const meetingInterruptSeq = new Map();
  // 运行中显式「打断未完成并改方向」代际、按序接力待发言成员表与局部取消 attempt 集合（#3608 / #3615）。
  const meetingRedirectSeq = new Map();
  const relayPendingSidsByMeeting = new Map();
  const cancelledAttemptIds = new Set();
  const rateRetry = require('./rate-retry').createRoomRateRetry({
    getService: deps.getResumeService, meetingManager, sessionManager, orchestratorFor, loadSessionMeta, stopping: deps.stopping,
    dispatch: dispatchGroupChatTurn, emit: emitGroupChat, busy: memberTurnActive, warn,
  });
  // 每个 meeting 当前在飞的真实用户轮数量。中断时用它区分「真的没人在跑」和
  //   「有轮正卡在 sendToPty、watcher 还没建」——后者不能提前把 orchestrator 收回
  //   idle（那一轮马上会自己以 interrupted 收敛），否则 UI 会先闪一下待命再跳回。
  const meetingInFlightTurns = new Map();
  const recoveryBySid = new Map();
  const sendingAttempts = new Map();
  transcriptTap.on?.('submission-bound', event => {
    const sending = sendingAttempts.get(event.clientSubmissionId);
    if (!sending || sending.sid !== event.hubSessionId || event.signalSource !== 'acp' || !event.turnId) return;
    try { sending.orch.bindAttemptTurn(event.clientSubmissionId, event.turnId, event.threadId); }
    catch (error) { warn('[groupchat] early ACP turn binding failed:', error.message); }
  });
  transcriptTap.on?.('prompt-submitted', event => {
    if (event.signalSource === 'acp') rateRetry.submitted(event.hubSessionId, event.clientSubmissionId);
    const sending = sendingAttempts.get(event.clientSubmissionId);
    if (!sending || sending.sid !== event.hubSessionId) return;
    try { sending.orch.markNativeAnswerRuleDelivered(event.clientSubmissionId); }
    catch (error) { warn('[groupchat] native answer rule receipt failed:', error.message); }
  });
  transcriptTap.on?.('turn-complete', event => {
    if (event.signalSource !== 'acp' || !event.clientSubmissionId || !event.turnId) return;
    const watcher = activeWatchersByAttempt.get(event.clientSubmissionId);
    if (watcher && !watcher.isSettled()) return;
    // Run after the watcher's result persistence if completion raced the recovery deadline.
    queueMicrotask(() => recoverLateCardAnswer(event));
  });

  function trackWatcher(watcher, sid, { meetingId, attemptId }) {
    const key = attemptId || Symbol(sid);
    Object.assign(watcher, { sid, meetingId, attemptId });
    activeWatchersByAttempt.set(key, watcher);
    return () => {
      if (activeWatchersByAttempt.get(key) === watcher) activeWatchersByAttempt.delete(key);
    };
  }

  function matchingActiveWatchers(matches) {
    return [...activeWatchersByAttempt.values()]
      .filter(watcher => !watcher.isSettled() && matches(watcher))
      .sort((a, b) => Number(!!b.isQueuedNative?.()) - Number(!!a.isQueuedNative?.()));
  }

  function getActiveWatchers() {
    return new Map([...activeWatchersByAttempt.values()]
      .filter(watcher => !watcher.isSettled()).map(watcher => [watcher.sid, watcher]));
  }

  function warn(...args) {
    if (logger && typeof logger.warn === 'function') logger.warn(...args);
  }

  function log(...args) {
    if (logger && typeof logger.log === 'function') logger.log(...args);
  }

  function orchestratorFor(meetingId) {
    return groupchat.getOrchestrator(getHubDataDir(), meetingId);
  }

  function memberRetryKey(meetingId, sid, turnNum) {
    return JSON.stringify([meetingId, sid, Number(turnNum)]);
  }

  function onGroupMemberRetryHandoff({ meetingId, turnNum, attemptId }, sid, session, native) {
    const retry = pendingMemberRetries.get(memberRetryKey(meetingId, sid, turnNum));
    if (retry?.attemptId !== attemptId) return;
    if (isAcpCard(session) && native && !native.isCliProvider) retry.driver = native;
    else retry.handedOff = true;
  }

  function getUnsentMemberRetry(meetingId, sid, turnNum) {
    const retry = pendingMemberRetries.get(memberRetryKey(meetingId, sid, turnNum));
    if (!retry?.originalAttemptId || retry.handedOff) return null;
    const id = retry.attemptId;
    if (id && (retry.driver?.active?.id === id || retry.driver?.submissionTurnId?.(id)
        || orchestratorFor(meetingId).getAttempt(id)?.providerTurnId)) return null;
    return retry;
  }

  function withdrawUnsentMemberRetry(meetingId, sid, turnNum, retry) {
    if (!retry || getUnsentMemberRetry(meetingId, sid, turnNum) !== retry) return false;
    const orch = orchestratorFor(meetingId);
    if (retry.attemptId) {
      retry.driver?.promptQueue?.removeUnsent(retry.attemptId);
      if (!orch.cancelUnsentMemberRetry(retry.attemptId, retry.originalAnswer)) return false;
    }
    retry.recovered = true;
    pendingMemberRetries.delete(memberRetryKey(meetingId, sid, turnNum));
    retry.abort.abort();
    activeWatchersByAttempt.get(retry.attemptId)?.supersede();
    orch.setMemberRetryQueued(sid, turnNum, false);
    return true;
  }

  function patchRecoveredCardAnswer(meeting, orch, attempt, result) {
    const pending = orch.state.pendingPrompts?.[String(attempt.turnNum)]?.[attempt.sid];
    const retry = pendingMemberRetries.get(memberRetryKey(meeting.id, attempt.sid, attempt.turnNum));
    const matchingRetry = retry?.originalAttemptId === attempt.attemptId;
    if (pending?.attemptId && pending.attemptId !== attempt.attemptId
        && (!matchingRetry || retry.attemptId !== pending.attemptId)) return null;
    if (matchingRetry && !withdrawUnsentMemberRetry(meeting.id, attempt.sid, attempt.turnNum, retry)) return null;
    const patched = orch.patchTurnResult(attempt.turnNum, attempt.sid, result);
    if (patched) emitGroupChat('groupchat:room-state', { meetingId: meeting.id, revision: orch.state.revision,
      ...(matchingRetry ? { notice: MEMBER_RETRY_RECOVERED_TEXT } : {}) });
    return patched;
  }

  function recoverLateCardAnswer(event) {
    try {
      for (const meeting of meetingManager.getAllMeetings?.() || []) {
        if (!meeting.groupChat || !meeting.subSessions?.includes(event.hubSessionId)) continue;
        const orch = orchestratorFor(meeting.id);
        const attempt = orch.getAttempt(event.clientSubmissionId);
        // 其他成员还在回答时本轮尚未建档，先收回本人的迟到正文，避免结算后再排重试。
        const lateRate = attempt?.failure?.code === 'rate_limited' && (rateRetry.waiting(meeting.id, attempt)
          || (attempt.turnNum === orch.state.currentTurn && !orch.state.turns.some(t => t.n === attempt.turnNum)));
        if (!(['submission_unknown', 'response_timeout'].includes(attempt?.failure?.code) || attempt?.failure?.restartInterrupted || lateRate)
            || attempt.nativeOnly !== true || !attempt.turnNum) continue;
        const retry = pendingMemberRetries.get(memberRetryKey(meeting.id, attempt.sid, attempt.turnNum));
        const entry = retry?.originalAttemptId === attempt.attemptId ? retry.originalAnswer : orch.answerFileFor(attempt.turnNum, attempt.sid);
        const directAnswer = entry?.writer === 'hub';
        if (directAnswer && typeof event.answerText !== 'string') continue;
        const adapter = createGroupChatProviderAdapter(attempt.kind, { nativeOnly: true, codeagentCard: true, directAnswer });
        const outcome = adapter.completion({ ...attempt, providerTurnId: attempt.providerTurnId || event.turnId }, event);
        if (!outcome.accepted || (lateRate && !outcome.text)) continue;
        patchRecoveredCardAnswer(meeting, orch, attempt, {
          status: outcome.status, text: outcome.text, failure: outcome.failure, attemptId: attempt.attemptId, runId: attempt.runId,
          memberId: attempt.memberId, speaker: attempt.label, signalSource: 'acp', finality: 'provider_final',
          providerTurnId: outcome.identity.providerTurnId, completedAt: event.completedAt,
        });
        if (lateRate) rateRetry.cancel(meeting.id, attempt.sid, attempt.turnNum);
        break;
      }
    } catch (error) { warn('[groupchat] late ACP answer could not be saved:', error.message); }
  }

  // 只取本次发送编号末尾的随机部分，不把成员名或文件路径带进规则。
  const terminalReceiptRef = id => 'groupchat-delivery-' + String(id).slice(-32);
  function prepareGroupAnswer({ meetingId, turnNum, runId, attemptId, memberId, speaker, workflowRun, squadReply }, sid, prompt, session, native, afterCardFallback = false) {
    const orch = orchestratorFor(meetingId);
    const meeting = meetingManager.getMeeting(meetingId);
    const pending = orch.state.pendingPrompts?.[String(turnNum)]?.[sid];
    if (!meeting || pending?.attemptId !== attemptId || orch.isRetiredRun(runId)) return null;
    const nativeOnly = !!native && !native.isCliProvider;
    const previous = orch.answerFileFor(turnNum, sid);
    const direct = nativeOnly && isNativeMember(session) && meeting.answerSource !== 'file' && workflowRun?.kind !== 'delivery';
    const dsh = /^deepseek-acp(?:-resume)?$/.test(session?.kind);
    const ownedAnswer = isAcpCard(session) || (!!native && isNativeClaude(session))
      || (dsh && session.cardTerminal)
      || ((dsh || isCodeAgentKind(session?.kind)) && previous?.attemptId && previous.attemptId === attemptId);
    const fresh = ownedAnswer && previous?.attemptId !== attemptId;
    const entry = !previous || fresh ? GroupAnswers.entryFor({
      dataDir: getHubDataDir(), meetingId, turnNum, memberId, speaker, workflowRun, answerId: runId,
    }) : previous;
    const includeRule = direct && (!orch.state.groupContextBySid?.[sid]?.nativeAnswerRule
      || orch.state.groupContextPendingBySid?.[sid]?.rules);
    // 普通讨论和小队的终端成员会为写回执停在权限确认。仅调整交答提示，由 fillFromChat 保存完成的正文。
    // 卡片确认没发出，原消息转交终端：同一尝试原本由 Hub 收答，不临时要求成员改写文件。
    const keepDirect = afterCardFallback && previous?.writer === 'hub'
      && previous.runId === runId && previous.attemptId === attemptId;
    // SessionManager.getSession 返回原 info，终端会话不写 codeagentRunMode:'pty'（只对 serve 写 'serve'），所以用 !== 'serve'。
    const terminalReply = !native && (!ownedAnswer || keepDirect) && isCodeAgentKind(session?.kind) && session.codeagentRunMode !== 'serve'
      && session.permissionMode === 'default'
      && !meeting.answerSource && (!workflowRun || squadReply) && entry.kind === 'plain' && usesRoomQueue(meeting);
    const note = terminalReply
      ? `${ANSWER_RULE}本轮群聊回执由 Hub 保存，无需为回执写文件。用户交办的文件任务照常处理。`
      : direct ? (includeRule ? ANSWER_RULE : '') : GroupAnswers.instruction(entry);
    require('node:fs').mkdirSync(entry.dir, { recursive: true });
    orch.registerAnswerFile(turnNum, sid, {
      ...entry, writer: direct ? 'hub' : 'member', nativeAnswerRule: includeRule, runId,
      attemptId: ownedAnswer ? attemptId : undefined,
      // 同轮重发仍展示原答。等这一次真有完整正文，再把卡片指向新的回答文件。
      retryReplyId: terminalReply && entry.answerId !== runId ? attemptId : undefined,
      squadReplyId: terminalReply && workflowRun?.kind === 'squad' ? attemptId : undefined,
      squadPartialHash: undefined,
    });
    try { onAnswerFileRegistered?.(meetingId); } catch {}
    const ref = terminalReply ? terminalReceiptRef(attemptId) : 'groupchat-delivery';
    const body = note ? `${prompt}\n\n<ai-hub-rules ref="${ref}">\n${note}\n</ai-hub-rules>` : prompt;
    if (!orch.setAttemptPrompt(turnNum, sid, attemptId, body)) return null;
    orch.updateAttempt(attemptId, { nativeOnly }, 'attempt_delivery_channel');
    return { prompt: body };
  }

  function projectNativeOutcome(result, target) {
    const acp = isAcpCard(sessionManager.getSession(target.sid)) ? sessionManager.getNativeSession?.(target.sid) : null;
    return nativeUnknownOutcome(result, { claude: sessionManager.getNativeClaude?.(target.sid),
      codex: sessionManager.getNativeCodex?.(target.sid), acp, submissionId: target.attemptId,
      providerTurnId: target.providerTurnId || target.attempt?.providerTurnId });
  }

  function emitGroupChat(channel, payload = {}, options = {}) {
    if (detachedRuns.has(payload.runId)) {
      if (channel === 'groupchat-partial-update') {
        channel = 'groupchat:detached-partial';
      } else if (channel === 'groupchat-send-stuck') {
        channel = 'groupchat:detached-partial';
        payload = { ...payload, status: 'thinking', sendStatus: 'stuck' };
      } else if (channel === 'groupchat-turn-complete' || channel === 'groupchat-attempt-changed') {
        channel = 'groupchat:room-state';
        payload = { meetingId: payload.meetingId, revision: payload.revision };
      } else return;
    }
    const meetingId = payload.meetingId;
    let revision = Number(payload.revision) || null;
    if (!revision && meetingId) {
      try {
        const orch = orchestratorFor(meetingId);
        revision = orch.reserveRevision(options.eventType || null, options.details || payload);
      } catch (error) {
        warn(`[groupchat] reserve revision failed for ${channel}:`, error && error.message);
      }
    }
    const event = revision ? { ...payload, revision } : payload;
    sendToRenderer(channel, event);
    return event;
  }

  function markRoomQueueWaking(meetingId, messageId, waking) {
    try {
      const orch = orchestratorFor(meetingId);
      if (orch.setRoomQueueWaking?.(messageId, waking)) emitGroupChat('groupchat:room-state', { meetingId, revision: orch.state.revision });
    } catch (error) { warn('[groupchat] room queue waking state failed:', error && error.message); }
  }

  function publishAttempt(meetingId, orch, attempt, extra = {}) {
    if (!meetingId || !attempt) return null;
    const revision = orch.reserveRevision('attempt_published', {
      attemptId: attempt.attemptId,
      runId: attempt.runId,
      turnNum: attempt.turnNum,
      sid: attempt.sid,
      memberId: attempt.memberId,
      status: attempt.status,
      reason: attempt.reason,
      providerTurnId: attempt.providerTurnId,
      failure: attempt.failure,
    });
    const event = {
      meetingId,
      turnNum: attempt.turnNum,
      runId: attempt.runId,
      attemptId: attempt.attemptId,
      memberId: attempt.memberId,
      sid: attempt.sid,
      kind: attempt.kind,
      status: attempt.status,
      providerTurnId: attempt.providerTurnId || null,
      acknowledgementSource: attempt.acknowledgementSource || null,
      userMessageId: attempt.userMessageId || null,
      signalSource: attempt.signalSource || null,
      reason: attempt.reason || null,
      failure: attempt.failure || null,
      approvalPending: attempt.approvalPending === true,
      // 终端冷启动开始等待的时刻：卡片按它算「已用 N 秒」，局部补丁、整面重画和切群回来读到的是同一个起点。
      waitingReadySince: Number(attempt.waitingReadySince) || null,
      updatedAt: attempt.updatedAt || Date.now(),
      revision,
      ...extra,
    };
    if (attempt.detached) emitGroupChat('groupchat:room-state', { meetingId, revision });
    else emitGroupChat('groupchat-attempt-changed', event);
    return event;
  }

  function notifyGroupChatComplete(event, meeting) {
    if (typeof onGroupChatComplete !== 'function') return;
    Promise.resolve(onGroupChatComplete(event, meeting)).catch(error => {
      warn('[group-chat] completion notification failed:', error && error.message);
    });
  }

  function registerPatchListener(sid, watcher) {
    if (!patchListenersBySid.has(sid)) patchListenersBySid.set(sid, new Set());
    patchListenersBySid.get(sid).add(watcher);
  }

  function cancelPatchListenersForSid(sid) {
    const set = patchListenersBySid.get(sid);
    if (!set) return;
    for (const w of set) {
      try { w.cancelPatch?.(); } catch (e) { warn('[patch] cancelPatch threw:', e && e.message); }
    }
    set.clear();
  }

  function unregisterPatchListener(sid, watcher) {
    const set = patchListenersBySid.get(sid);
    if (set) set.delete(watcher);
  }

  function stopPasteTrappedMonitor(sid) {
    const entry = pasteTrappedMonitors.get(sid);
    const intervalId = entry && typeof entry === 'object' ? entry.intervalId : entry;
    if (intervalId) {
      clearInterval(intervalId);
      pasteTrappedMonitors.delete(sid);
    }
    try { pasteTrappedDetector.stop(sid); }
    catch (error) { warn('[paste-trapped] stop failed:', error && error.message); }
  }

  function promptHeaderForRetry(prompt) {
    const lines = String(prompt || '').split(/\r?\n/).map(line => line.trim());
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (lines[index] !== '## 用户') continue;
      const userLine = lines.slice(index + 1).find(line => line && line !== '请发言。');
      if (userLine) return userLine.slice(0, 160);
    }
    const distinctive = lines.find(line => line.length >= 12 && !/^#{1,6}\s/.test(line) && line !== '请发言。');
    return distinctive ? distinctive.slice(0, 160) : '';
  }

  // 发送前记下终端缓冲末尾一小段，「没收到」判据只看它之后新增的输出（#1614 P0-1：不看上一轮残留）。
  function screenAnchorFor(sid) {
    try { return String(sessionManager.getSessionBuffer?.(sid) || '').slice(-200); } catch { return ''; }
  }
  // 只有「确实补过回车、补后屏幕也没有任何运行迹象」才算 sendStuck（#1614 P0-2）。
  function sendStuckFrom(sendResult) {
    return !!(sendResult && sendResult.sendStatus === 'stuck' && sendResult.enterRecoveryUnconfirmed === true);
  }

  function runtimeKindForSession(sid, fallbackKind) {
    const session = sessionManager.getSession(sid);
    return (session && session.transcriptKind) || fallbackKind;
  }

  function hasBoundCodexTranscript(session) {
    return !!(session && (session.transcriptPath || session.codexSid));
  }

  function startPasteTrappedMonitor(sid, kind, meetingId, context = {}) {
    if (sessionManager.getNativeSession?.(sid) || sessionManager.getNativeCodex?.(sid) || sessionManager.getNativeClaude?.(sid)) return;
    const existingMonitor = pasteTrappedMonitors.get(sid);
    if (existingMonitor && existingMonitor.attemptId === context.attemptId) return;
    if (existingMonitor) stopPasteTrappedMonitor(sid);
    pasteTrappedDetector.start(sid, Date.now());
    const runtimeKind = runtimeKindForSession(sid, kind);
    const startedAt = Date.now();
    const monitor = {
      intervalId: null,
      enterRetries: 0,
      attemptId: context.attemptId || null,
      runId: context.runId || null,
      turnNum: Number(context.turnNum) || null,
    };
    const intervalId = setInterval(() => {
      try {
        if (Date.now() - startedAt >= PASTE_TRAPPED_HARD_TIMEOUT_MS) {
          stopPasteTrappedMonitor(sid);
          return;
        }
        if (monitor.attemptId) {
          const current = orchestratorFor(meetingId).getAttempt(monitor.attemptId);
          if (!current || ['completed', 'failed', 'interrupted', 'superseded', 'absent'].includes(current.status)) {
            stopPasteTrappedMonitor(sid);
            return;
          }
        }
        const buf = sessionManager.getSessionBuffer(sid) || '';
        // The detector needs a monotonic byte counter.  Passing the legacy
        // last-output timestamp made every harmless Codex cursor repaint look
        // like a large streaming delta, so a visibly stable `[Pasted …]`
        // marker could remain "unknown" forever.
        const outputBytes = typeof sessionManager.getGroupChatOutputBytes === 'function'
          ? sessionManager.getGroupChatOutputBytes(sid)
          : sessionManager.getGroupChatLastActivity(sid);
        const r = pasteTrappedDetector.tick(sid, buf, outputBytes);
        if (r === 'stuck') {
          if (isCodexBaseKind(runtimeKind) && monitor.enterRetries < PASTE_TRAPPED_CODEX_ENTER_RETRIES) {
            monitor.enterRetries += 1;
            warn(`[paste-trapped] codex(${sid.slice(0,8)}) paste marker stable; sending retry Enter #${monitor.enterRetries}`);
            try {
              groupChatWatcher._private.writeSubmitSignal(sessionManager, sid, runtimeKind, monitor.enterRetries);
              const meeting = meetingManager.getMeeting(meetingId);
              if (meeting && meeting.groupChat) {
                const orch = groupchat.getOrchestrator(getHubDataDir(), meetingId);
                const turnNum = monitor.turnNum || (orch && orch.state && orch.state.currentTurn);
                if (turnNum) orch.setSendStatus(turnNum, sid, 'enter_retry', { attemptId: monitor.attemptId });
              }
            } catch (e) {
              warn('[paste-trapped] codex retry Enter threw:', e && e.message);
            }
            pasteTrappedDetector.start(sid, Date.now());
            return;
          }
          warn(`[paste-trapped] confirmed stuck for ${kind}(${sid.slice(0,8)}) - pushing groupchat-send-stuck IPC`);
          try {
            const meeting = meetingManager.getMeeting(meetingId);
            if (meeting && meeting.groupChat) {
              const orch = groupchat.getOrchestrator(getHubDataDir(), meetingId);
              const turnNum = monitor.turnNum || (orch && orch.state && orch.state.currentTurn);
              if (turnNum) orch.setSendStatus(turnNum, sid, 'stuck', { attemptId: monitor.attemptId });
            }
          } catch (e) { warn('[paste-trapped] setSendStatus threw:', e && e.message); }
          emitGroupChat('groupchat-send-stuck', {
            meetingId, turnNum: monitor.turnNum, runId: monitor.runId,
            attemptId: monitor.attemptId, sid, kind,
          });
          stopPasteTrappedMonitor(sid);
        } else if (r === 'ok') {
          stopPasteTrappedMonitor(sid);
        }
      } catch (e) {
        warn('[paste-trapped] tick threw:', e && e.message);
      }
    }, PASTE_TRAPPED_TICK_MS);
    intervalId.unref?.();
    monitor.intervalId = intervalId;
    pasteTrappedMonitors.set(sid, monitor);
  }

  // Claude 群成员后台在一轮中途退出（进程被杀、断线）：引擎把这条记成 unknown，群聊落成「结果待核对」后没有任何逻辑再给它下结论
  // （群聊成员不自动核对）。这里在落成待核对之后，旧进程确实不在了才按会话记录下结论（core/claude-group-interruption.js，
  // 两种都可一键重新发送。旧进程还活着（只是确认超时）、记录读不到：保持「待核对」不变。负责人 #739 / #761（真机 S8）。
  // 记下派发时的会话对象：控制器连续崩溃接管到终端后 getNativeClaude 拿不到它，下结论仍要读它的会话记录。
  const claudeNativeByAttempt = new Map();
  async function settleClaudeUnknownAttempt(meetingId, sid, attemptId, nativeAtDispatch = null, dispatchEpoch) {
    const saved = claudeNativeByAttempt.get(attemptId);
    const native = nativeAtDispatch || saved?.native || sessionManager.getNativeClaude?.(sid);
    if (!native || !meetingId || !attemptId) return null;
    const Interruption = require('../../core/claude-group-interruption');
    const recovered = await Interruption.settleFromRecord(native, attemptId, { dispatchEpoch: dispatchEpoch ?? saved?.epoch });
    // 下过「进程已退出」结论：控制器换代连上后顺手解锁会话（同重发前的解锁，合并成一次），用户点重发时不用再等。
    if (recovered.evidence && !native.closed) {
      Interruption.unblockForSend(native).catch(error => warn('[groupchat] Claude member unblock failed:', error.message));
    }
    const meeting = meetingManager.getMeeting(meetingId);
    if (!meeting) return null;
    const orch = orchestratorFor(meetingId);
    const attempt = orch.getAttempt(attemptId);
    if (attempt?.failure?.code !== 'submission_unknown' || !attempt.turnNum) return null;
    const code = recovered.evidence === 'received' ? 'claude_backend_interrupted'
      : recovered.evidence === 'not-found' ? 'serve_restart_not_delivered' : null;
    if (!code) {
      if (recovered.error) warn('[groupchat] Claude member record check failed:', recovered.error);
      return null;
    }
    const failure = classifyProviderFailure({ reason: code });
    const patched = patchRecoveredCardAnswer(meeting, orch, attempt, {
      status: 'interrupted', text: recovered.partialText || '', attemptId, runId: attempt.runId, memberId: attempt.memberId,
      speaker: attempt.label, signalSource: 'claude-stream-json', finality: 'unknown',
      promptDelivered: code === 'claude_backend_interrupted', failure: { ...failure, restartInterrupted: true },
      completedAt: Date.now(),
    });
    if (patched) { publishAttempt(meetingId, orch, orch.getAttempt(attemptId), { recovery: true }); claudeNativeByAttempt.delete(attemptId); }
    return patched ? code : null;
  }

  // Claude 结构化成员到时限被交回后，引擎这一轮答完：把回答补回这张卡片（#1155）。
  // 只认这一条提交、只补「等待回答超时」的卡片；引擎这一轮失败 / 被停 / 会话关了就不再等；最长守 2 小时。
  function recoverLateClaudeAnswer(native, { meetingId, attemptId }) {
    let timer = null;
    // 会话关闭只发 exit（不发 lifecycle / state）：一并监听，关了就撤掉（#1155 复审 P1-2）。
    const done = () => {
      clearTimeout(timer);
      native.off?.('lifecycle', check); native.off?.('state', check); native.off?.('exit', done);
    };
    function check() {
      try {
        const record = native.records?.get(attemptId);
        if (!record || native.closed || ['failed', 'interrupted', 'unknown', 'rejected', 'content-mismatch'].includes(record.status)) { done(); return; }
        if (record.status !== 'completed') return;
        done();
        const meeting = meetingManager.getMeeting(meetingId);
        if (!meeting) return;
        const orch = orchestratorFor(meetingId);
        const attempt = orch.getAttempt(attemptId);
        if (attempt?.failure?.code !== 'response_timeout' || !attempt.turnNum) return;
        const displayMessages = require('../../core/claude-native-transcript').claudeDisplayMessages(record);
        const patched = patchRecoveredCardAnswer(meeting, orch, attempt, {
          status: 'completed', text: record.finalText || '', attemptId, runId: attempt.runId, memberId: attempt.memberId,
          speaker: attempt.label, signalSource: 'claude-stream-json', finality: 'provider_final',
          completedAt: record.completedAt || Date.now(),
        });
        if (!patched) return;
        // 超时之后的工具调用、过程块：patchTurnResult 不收 displayMessages，要单独落盘（#1155 复审 P1-2）。
        if (displayMessages.length && orch.recordDisplayMessages(attemptId, displayMessages)) {
          emitGroupChat('groupchat:room-state', { meetingId, revision: orch.state.revision });
        }
        publishAttempt(meetingId, orch, orch.getAttempt(attemptId), { recovery: true });
      } catch (error) { done(); warn('[groupchat] late Claude answer could not be saved:', error.message); }
    }
    if (native.closed) return;
    native.on?.('lifecycle', check); native.on?.('state', check); native.on?.('exit', done);
    timer = setTimeout(done, 2 * 60 * 60 * 1000);
    timer.unref?.();
    queueMicrotask(check);
  }

  // 小队派给成员的这一棒：自己开的后台任务没回来就先不算交回（#3144）。其他场景返回 null，照旧。
  function squadBackgroundOf(opts, { sid, label }, startedAt) {
    if (opts.squadMember !== true || opts.silent) return null;
    const limitMs = opts.disableHardTimeout !== true && Number(opts.hardTimeoutMs) > 0 ? Number(opts.hardTimeoutMs) : RT_TRANSITIONAL_HARD_TIMEOUT_MS;
    // 在等的名单记进这一棒的记录：等到一半 Hub 关闭（突然断电或正常退出都算），再打开时据此在群里写明，不悄悄算完成。
    // 等待一停不马上清：答完了、用户停下时由 clearBackgroundMark 清；没等到的，等小队把「没等到哪几件」写进群里才清。
    let saved = '';
    const remember = tasks => {
      if (!tasks.length || !opts.meetingId || !opts.attemptId || saved === tasks.join('\n')) return;
      saved = tasks.join('\n');
      try { orchestratorFor(opts.meetingId).updateAttempt(opts.attemptId, { backgroundWaiting: tasks }, 'attempt_background_wait'); }
      catch (error) { warn('[group-chat] background wait save failed:', error && error.message); }
    };
    return { ...squadBackgroundTiming, runKey: opts.squadRunKey || '', commandLimitAt: startedAt + limitMs, onLate: tasks => {
      try { opts.onBackgroundLate?.({ sid, label, memberId: opts.memberId, tasks }); }
      catch (error) { warn('[group-chat] late background notify failed:', error && error.message); }
    }, onUpdate: info => {
      remember(info?.tasks || []);
      try { opts.onBackgroundWait?.({ sid, label, memberId: opts.memberId, wait: info }); }
      catch (error) { warn('[group-chat] background wait notify failed:', error && error.message); }
    } };
  }

  function clearBackgroundMark(opts, status, reason) {
    if (opts.squadMember !== true || !opts.meetingId || !opts.attemptId || status === 'errored' || reason === 'hub_restart') return;
    const orch = orchestratorFor(opts.meetingId);
    if (orch.getAttempt(opts.attemptId)?.backgroundWaiting) orch.updateAttempt(opts.attemptId, { backgroundWaiting: null }, 'attempt_background_wait');
  }

  const pickSquadNote = r => Object.fromEntries(['stillRunning', 'backgroundPending', 'residents'].filter(k => r?.[k]).map(k => [k, r[k]]));

  function waitNativeClaude(sid, label, opts) {
    const native = sessionManager.getNativeClaude(sid);
    const dispatchEpoch = Number(native?.runtime?.epoch);
    const watcher = require('../../core/claude-native-watcher').createClaudeNativeWatcher(native, {
      sid, label, submissionId: opts.attemptId, attemptId: opts.attemptId, runId: opts.runId, onPartial: opts.onPartial,
      squadBackground: squadBackgroundOf(opts, { sid, label }, Date.now()),
      onProgress: progress => {
        if (!opts.meetingId || !opts.attemptId) return;
        const orch = orchestratorFor(opts.meetingId);
        const attempt = orch.updateAttempt(opts.attemptId, progress, 'native_attempt_progress');
        if (!opts.silent) publishAttempt(opts.meetingId, orch, attempt);
      },
    });
    const untrack = trackWatcher(watcher, sid, opts);
    watcher.keepOnNewMessage = opts.keepCardTurn === true;
    const startedAt = Date.now();
    let waiting;
    try { waiting = watcher.wait(); }
    catch (error) { untrack(); return Promise.reject(error); }
    // 小队派成员时（squadMember）Claude 结构化成员也受每棒时限管（#1155）：与终端、卡片成员同一套自动续等。
    // 其他场景（普通群聊、负责人棒、工作流与内部编排）Claude 成员照旧不设硬超时。
    const governed = opts.squadMember === true && opts.disableHardTimeout !== true && Number(opts.hardTimeoutMs) > 0
      && opts.allowActiveExtend !== false;
    let legTimer = null;
    let partialHandback = '';
    const overrun = governed ? createTurnOverrun({ startTs: startedAt, hardTimeoutMs: Number(opts.hardTimeoutMs), squad: true,
      silentGraceMs: activeMaxExtraMs, graceMs: activeGraceMs, extendMs: HARD_TIMEOUT_ACTIVE_EXTEND_MS, warn,
      onAutoExtend: opts.onAutoExtend, onAutoExtendEnd: opts.onAutoExtendEnd, info: { sid, label, memberId: opts.memberId } }) : null;
    if (overrun) {
      const arm = delay => {
        legTimer = setTimeout(() => {
          if (watcher.isSettled()) return;
          const act = watcher.activity();
          // 用户点了停止、在等引擎确认：交给停止流程收尾（它自带 30 秒确认期限），这里不再判超时。
          if (act.stopping) { overrun.end(); return; }
          // 停在审批 / 提问上：在等人处理，继续等，等的这段不算「没输出」。
          if (act.waiting) { overrun.touch(); arm(HARD_TIMEOUT_ACTIVE_EXTEND_MS); return; }
          const d = overrun.decide({ lastAt: act.lastAt, running: act.running });
          if (d.wait) { arm(d.wait); return; }
          if (d.end === 'partial') partialHandback = d.kind;
          warn(`[group-chat] Claude member hand-back after ${Math.round((Date.now() - startedAt) / 60000)}min for ${label}(${sid.slice(0, 8)})${partialHandback ? ' (still running, partial)' : ''}`);
          watcher.markTimedOut();
        }, delay);
        legTimer.unref?.();
      };
      arm(Number(opts.hardTimeoutMs));
    }
    return waiting.then(result => {
      clearTimeout(legTimer);
      overrun?.end();
      // 到总上限 / 静默超宽限时仍在跑：交回的是部分结果，小队不把它记为失败（#1155）。
      if (partialHandback && !result?.stillRunning && result?.reason === 'response_timeout') result.stillRunning = partialHandback;
      // 到了时限先交回，引擎这一轮还在跑：它答完后把回答补回卡片（与卡片成员「迟到的回答补回」一致）。
      if (overrun && result?.reason === 'response_timeout' && !String(result.stillRunning || '').startsWith('background') && native && opts.meetingId && !opts.silent && opts.turnNum) recoverLateClaudeAnswer(native, opts);
      const squadNote = pickSquadNote(result);
      clearBackgroundMark(opts, result?.status, result?.reason);
      result = Object.assign(projectNativeOutcome(result, { ...opts, sid }), squadNote);
      if (partialHandback && !squadNote.stillRunning && result.reason === 'response_timeout') result.stillRunning = partialHandback;
      result.thinkSec = Math.round((Date.now() - startedAt) / 100) / 10;
      let published = false;
      if (!opts.silent && opts.meetingId && opts.turnNum) {
        const orch = orchestratorFor(opts.meetingId);
        if (result.displayMessages?.length) orch.recordDisplayMessages(opts.attemptId, result.displayMessages);
        orch.patchTurnResult(opts.turnNum, sid, { ...result, memberId: opts.memberId,
          speaker: opts.speaker || label, sourcePrompt: opts.prompt, statusReason: result.reason,
          beforePublish: typeof opts.onPartial === 'function' ? ({ text }) => {
            opts.onPartial({ ...result, text, directAnswer: true });
            published = true;
          } : undefined });
        publishAttempt(opts.meetingId, orch, orch.getAttempt(opts.attemptId));
        if (!published && typeof opts.onPartial === 'function') {
          opts.onPartial(answeredHandoffOutcome(orch, opts.turnNum, sid, result));
          published = true;
        }
        if (result.failure?.code === 'submission_unknown' && result.signalSource === 'claude-stream-json') {
          if (native) claudeNativeByAttempt.set(opts.attemptId, { native, epoch: dispatchEpoch });
          settleClaudeUnknownAttempt(opts.meetingId, sid, opts.attemptId, native, dispatchEpoch)
            .catch(error => warn('[groupchat] Claude member interruption settle failed:', error.message));
        }
      }
      if (!published && typeof opts.onPartial === 'function') opts.onPartial(result);
      return result;
    }).finally(() => { clearTimeout(legTimer); overrun?.end(); untrack(); });
  }

  function waitTurnComplete(sid, label, opts = {}) {
    // Another member's submission can delay waiter creation past a handoff.
    // Keep listening to the backend that actually sent this attempt.
    const { meetingId, mode, turnNum, onPartial } = opts;
    const orch = meetingId ? orchestratorFor(meetingId) : null;
    const readAttempt = () => (opts.attemptId ? orch?.getAttempt(opts.attemptId) : null);
    const attempt = readAttempt() || opts.attempt || null;
    const boundTurnId = () => readAttempt()?.providerTurnId || attempt?.providerTurnId || opts.providerTurnId;
    if (attempt?.nativeOnly !== false && sessionManager.getNativeClaude?.(sid)) {
      return waitNativeClaude(sid, label, { ...opts, attempt });
    }
    const silent = opts.silent === true;
    const disableHardTimeout = opts.disableHardTimeout === true;
    const hardTimeoutMs = Number(opts.hardTimeoutMs) > 0 ? Number(opts.hardTimeoutMs) : RT_TRANSITIONAL_HARD_TIMEOUT_MS;
    const allowActiveExtend = opts.allowActiveExtend !== false;
    const startTs = Date.now();
    const waitSession = sessionManager.getSession(sid);
    const driver = sessionManager.getNativeSession?.(sid) || sessionManager.getNativeCodex?.(sid);
    const wrongChannel = (attempt?.nativeOnly === false && !driver?.isCliProvider && waitSession?.runtimeBackend !== 'codex-app-server')
      || (opts.wasQueued && attempt?.nativeOnly === true && driver?.isCliProvider);
    const native = wrongChannel ? null : driver;
    // 到时限仍在干活（#1155）：小队派成员时自动续等到时限 × 3，再交回部分结果；其他场景计时与原来完全一致。
    const overrun = createTurnOverrun({ startTs, hardTimeoutMs, squad: opts.squadMember === true && allowActiveExtend && !disableHardTimeout,
      silentGraceMs: activeMaxExtraMs, graceMs: activeGraceMs, extendMs: HARD_TIMEOUT_ACTIVE_EXTEND_MS, warn,
      onAutoExtend: opts.onAutoExtend, onAutoExtendEnd: opts.onAutoExtendEnd, info: { sid, label, memberId: opts.memberId } });
    let partialHandback = '';
    const nativeAcp = !!native && !native.isCliProvider && waitSession?.runtimeBackend === 'acp';
    const acpCard = nativeAcp && isAcpCard(waitSession);
    const nativeSource = nativeAcp ? 'acp' : native?.isCliProvider ? 'provider-cli' : 'codex-app-server';
    const waitKind = waitSession?.transcriptKind || opts.kind || waitSession?.kind || 'unknown';
    const entry = turnNum && orch?.answerFileFor(turnNum, sid);
    const directAnswer = entry?.writer === 'hub' || (!entry && acpCard);
    const promptSubmitSinceTs = Math.max(0, Number(opts.promptSubmitSinceTs) || (startTs - 1000));
    const captureDisplayMessages = () => {
      if(silent || !orch || !opts.attemptId)return [];
      const activeSession=sessionManager.getSession(sid);
      const messages=require('../../core/conversation-capture').captureConversationMessages({
        native,kind:waitKind,sourcePath:activeSession?.transcriptPath,
        providerTurnId:boundTurnId(),clientSubmissionId:opts.attemptId,
        prompt:opts.prompt,since:opts.promptSubmittedAt || promptSubmitSinceTs,
      });
      orch.recordDisplayMessages(opts.attemptId,messages);
      return messages;
    };
    let codexPromptSubmitted = false;
    let codexPromptSubmittedAt = 0;
    // 终端承载的成员停在权限审批 / 提问上（钩子把会话标成需要你处理，waitingReason 如 claude-permission-request）：
    // 这一轮落到可恢复的「等你在终端里处理」，不再在思考中 / 软提醒之间来回跳、挂到超时（负责人 #1106 S15）。
    let ptyInputWaiting = false;
    try { transcriptTap.clearLastTokens(sid); }
    catch (error) { warn('[group-chat] clearLastTokens failed:', error && error.message); }

    // 小队成员说完了、后台任务没回来：等后台回来、它接着答完再交（#3144）。只管卡片成员；终端成员没有可靠的后台记录，照旧。
    const squadWait = acpCard ? squadBackgroundOf(opts, { sid, label }, startTs) : null;
    let squadHold = null, squadNote = {};
    const holdCompletion = (event, decision) => {
      if (squadHold) return squadHold.active;
      if (decision.status !== 'completed' || typeof event.answerText !== 'string') return false;
      const bg = require('../../core/squad-background-wait');
      const turnId = event.turnId || boundTurnId();
      const source = bg.serveSource(native, { turnId, legStartedAt: Number(opts.promptSubmittedAt) || promptSubmitSinceTs, runKey: squadWait.runKey });
      const said = (native.recordedTurn?.(turnId)?.items || []).filter(item => item.type === 'agentMessage' && item.text && !item.hubFailureNotice)
        .map(item => item.text).filter(text => !event.answerText.includes(text.trim()));
      const first = bg.withFullerAnswer(said, event.answerText);
      const settleWith = text => watcher.observeNativeOutcome({ ...event, status: 'completed', signalSource: 'acp', turnId, text, answerText: text });
      squadHold = bg.createBackgroundWait({ firstText: first, ...source, ...squadWait,
        onSettle: ({ text, pending, failed, late, residents }) => {
          squadNote = residents.length ? { residents } : {};
          if (pending.length || failed) {
            partialHandback = late ? 'background-late' : 'background'; squadNote.backgroundPending = pending;
            watcher.markErrored('response_timeout', { signalSource: 'hard_timeout', ...(text ? { text } : {}) });
          } else settleWith(text);
        } });
      if (squadHold.start()) {
        // 这一轮已经答完，之前断流时起的「核对」计时作废，免得等到一半被当成结果不明。
        clearTimeout(nativeRecoveryTimer); nativeRecoveryTimer = null;
        return true;
      }
      if (watcher.isSettled()) return true;
      squadHold.cancel();
      const residents = bg.residentLabels(source.readTasks());
      if (residents.length) squadNote = { residents };
      if (first === event.answerText) return false;
      settleWith(first);
      return true;
    };
    const watcher = createTurnCompletionWatcher({
      transcriptTap,
      hubSessionId: sid,
      label,
      kind: waitKind,
      nativeOnly: !!native,
      codeagentCard: nativeAcp,
      ...(squadWait ? { holdCompletion } : {}),
      directAnswer,
      attempt,
      // DSH 终端没有开工回报：贴进去 30 秒还没结束就先提示「等待中，可打开 CLI 看一眼」，不静等 90 秒（负责人 #799）。
      // 生产里走终端的 DSH 是 DshCliSession（isCliProvider），native 不为空（负责人 #843）。
      ...((!native || native.isCliProvider) && /^deepseek-acp(?:-resume)?$/.test(String(waitKind)) ? { softAlertT1Ms: DSH_TERMINAL_SOFT_ALERT_MS } : {}),
      onSoftAlert: (level) => {
        try {
          if (!silent && !ptyInputWaiting) {
            emitGroupChat('groupchat-soft-alert', {
              meetingId, turnNum, runId: opts.runId, attemptId: opts.attemptId,
              mode, sid, label, level,
            });
          }
        } catch (error) {
          warn('[group-chat] soft alert delivery failed:', error && error.message);
        }
      },
      onEventRejected: ({ type, reason, event }) => {
        if (!orch || !opts.attemptId) return;
        try {
          orch.updateAttempt(opts.attemptId, {
            lastRejectedEvent: type,
            lastRejectedReason: reason,
            lastRejectedAt: Date.now(),
            lastRejectedProviderTurnId: event && event.turnId || null,
          }, 'attempt_event_rejected');
        } catch (error) {
          warn('[group-chat] persist rejected lifecycle event failed:', error && error.message);
        }
      },
      onAwaitingFinalText: ({ reason }) => {
        // 停在权限确认 / 提问上时，转录末尾不是最终回答是正常的：保持「等你处理」，不改成「核对最终记录」（m15 P0-2）。
        if (!orch || !opts.attemptId || ptyInputWaiting) return;
        try {
          const next = orch.updateAttempt(opts.attemptId, {
            status: ATTEMPT_AWAITING_FINAL_TEXT,
            reason: reason || 'terminal_without_final_text',
          }, 'attempt_awaiting_final_text');
          if (!silent) publishAttempt(meetingId, orch, next);
        } catch (error) {
          warn('[group-chat] persist awaiting-final-text failed:', error && error.message);
        }
      },
      onTurnPatched: ({ sid: patchedSid, text, status, attemptId, runId, providerTurnId, userRecordId, failure, signalSource, finality }) => {
        try {
          if (silent) return;
          const turn = orch.state.turns.find(t => t.n === turnNum);
          const currentStatus = turn?.byStatus?.[patchedSid];
          const finalStatus = (currentStatus === 'manual_extracted') ? 'manual_extracted' : status;
          if(attemptId && userRecordId)orch.updateAttempt(attemptId,{userRecordId},'attempt_user_record_bound');
          orch.patchTurnResult(turnNum, patchedSid, {
            text, status: finalStatus, attemptId, runId, providerTurnId,
            failure, signalSource, finality,
            // 迟到的回答补回来，说明这一轮它确实收到了：推进已读游标，下一轮不再重灌这一轮（复审 a73433f11 P1-2）。
            ...(['completed', 'manual_extracted'].includes(finalStatus) ? { promptDelivered: true } : {}),
          });
          if (attemptId) publishAttempt(meetingId, orch, orch.getAttempt(attemptId), { patched: true });
          emitGroupChat('groupchat-turn-patched', {
            meetingId, turnNum, runId, attemptId, sid: patchedSid, charCount: (text || '').length,
          });
        } catch (e) {
          warn('[patch] onTurnPatched threw:', e && e.message);
        }
      },
    });
    const untrack = trackWatcher(watcher, sid, opts);
    registerPatchListener(sid, watcher);

    let streamTimer = null;
    if (!native && typeof onPartial === 'function') {
      streamTimer = setInterval(() => {
        if (watcher.isSettled()) { clearInterval(streamTimer); streamTimer = null; return; }
        const session = sessionManager.getSession(sid);
        const wait = ptyInputWait(sid, promptSubmitSinceTs);
        const needsInput = !!wait;
        const attemptStatus = orch && opts.attemptId ? orch.getAttempt(opts.attemptId)?.status : null;
        // 进出等待时改 attempt；等待期间若被别处改掉（如核对最终记录），补回 waiting。
        if (needsInput !== ptyInputWaiting || (needsInput && attemptStatus && attemptStatus !== 'waiting')) {
          ptyInputWaiting = needsInput;
          try {
            if (orch && opts.attemptId) {
              const progress = orch.updateAttempt(opts.attemptId, needsInput
                ? { status: 'waiting', reason: PTY_INPUT_WAITING_REASON, waitingText: wait.text || null }
                : { status: ATTEMPT_RUNNING, reason: null, waitingText: null }, needsInput ? 'pty_input_waiting' : 'pty_input_resumed');
              if (!silent) publishAttempt(meetingId, orch, progress);
            }
          } catch (error) { warn('[group-chat] pty input-waiting update failed:', error && error.message); }
        }
        const kind = session?.transcriptKind || session?.kind || 'unknown';
        const result = groupChatWatcher.extractStreamingText(sid, kind);
        if (needsInput) {
          // 权限框前已经流出的正文保留，不清空（m15 P2）。
          try {
            onPartial({ sid, label, status: 'waiting', reason: PTY_INPUT_WAITING_REASON, attemptId: opts.attemptId, runId: opts.runId,
              blocks: result.blocks, source: result.source || 'placeholder', text: result.text });
          } catch (error) { warn('[group-chat] pty input-waiting partial failed:', error && error.message); }
          return;
        }
        const hasContent = result.text.length > 10 || result.blocks.length > 0;
        const buf = sessionManager.getSessionBuffer(sid) || '';
        const cleanBufLen = groupChatWatcher.cleanBufLen(buf);
        if (hasContent) {
          let displayMessages;
          try { displayMessages=captureDisplayMessages(); }
          catch(error) { warn('[conversation] progress message capture failed:',error.message); }
          try {
            onPartial({
              sid, label, status: 'streaming',
              displayMessages,
              blocks: result.blocks, source: result.source, text: result.text,
              cleanBufLen,
            });
          } catch (error) {
            warn('[group-chat] streaming partial delivery failed:', error && error.message);
          }
        } else {
          try {
            onPartial({
              sid, label, status: 'streaming',
              blocks: [], source: 'placeholder', text: '',
              cleanBufLen,
            });
          } catch (error) {
            warn('[group-chat] placeholder partial delivery failed:', error && error.message);
          }
        }
      }, 1500);
    }

    let hardTimeout = null;
    if (!disableHardTimeout && !native) {
      // 静默或到总上限的交回可能与其他收尾同时进来：读记录是异步的，只让第一次走完（复审 P2-2）。
      let timingOut = false;
      const finishTimedOut = async () => {
        if (watcher.isSettled() || timingOut) return;
        timingOut = true;
        const elapsed = Date.now() - startTs;
        warn(`[group-chat] answer confirmation timed out after ${Math.round(elapsed / 60000)}min for ${label}(${sid.slice(0, 8)})`);
        let available = '';
        try {
          const r=await transcriptTap.extractLatestTurn(sid,Number(opts.promptSubmittedAt) || promptSubmitSinceTs, {
            providerTurnId:attempt?.providerTurnId, prompt:opts.prompt,
          });
          if(r?.aligned)available=r.text || '';
        } catch(error) { warn('[group-chat] timeout source read failed:',error.message); }
        watcher.markTimedOut('response_timeout',available);
      };
      const armHardTimeout = (delayMs) => {
        hardTimeout = setTimeout(async () => {
          if (watcher.isSettled()) return;
          if (isCodexBaseKind(waitKind) && opts.prompt) {
            const currentWaitSession = sessionManager.getSession(sid) || waitSession;
            if (hasBoundCodexTranscript(currentWaitSession)) {
              if (!codexPromptSubmitted && transcriptTap && typeof transcriptTap.hasCodexUserMessageSince === 'function') {
                try {
                  codexPromptSubmitted = await transcriptTap.hasCodexUserMessageSince(sid, promptSubmitSinceTs);
                  if (codexPromptSubmitted && !codexPromptSubmittedAt) codexPromptSubmittedAt = Date.now();
                } catch (e) {
                  warn('[group-chat] codex hard-timeout submit probe failed:', e && e.message);
                }
              }
              if (!codexPromptSubmitted) {
                const submitWaitMs = Date.now() - startTs;
                if (submitWaitMs < CODEX_PROMPT_SUBMIT_WAIT_MAX_MS) {
                  const nextDelay = Math.min(CODEX_PROMPT_SUBMIT_WAIT_EXTEND_MS, CODEX_PROMPT_SUBMIT_WAIT_MAX_MS - submitWaitMs);
                  warn(`[group-chat] hard timeout reached for ${label}(${sid.slice(0, 8)}) but Codex prompt submission is not observed yet; extending submit wait ${Math.round(nextDelay / 1000)}s`);
                  armHardTimeout(nextDelay);
                  return;
                }
              } else if (codexPromptSubmittedAt > startTs) {
                const elapsedAfterSubmit = Date.now() - codexPromptSubmittedAt;
                if (elapsedAfterSubmit < hardTimeoutMs) {
                  const nextDelay = Math.min(hardTimeoutMs - elapsedAfterSubmit, HARD_TIMEOUT_ACTIVE_EXTEND_MS);
                  warn(`[group-chat] hard timeout reached for ${label}(${sid.slice(0, 8)}) but Codex prompt was submitted only ${Math.round(elapsedAfterSubmit / 1000)}s ago; extending answer wait ${Math.round(nextDelay / 1000)}s`);
                  armHardTimeout(nextDelay);
                  return;
                }
              }
            } else {
              const submitWaitMs = Date.now() - startTs;
              if (submitWaitMs < CODEX_PROMPT_SUBMIT_WAIT_MAX_MS) {
                const nextDelay = Math.min(CODEX_PROMPT_SUBMIT_WAIT_EXTEND_MS, CODEX_PROMPT_SUBMIT_WAIT_MAX_MS - submitWaitMs);
                warn(`[group-chat] hard timeout reached for ${label}(${sid.slice(0, 8)}) but Codex transcript is not bound yet; extending unbound submit wait ${Math.round(nextDelay / 1000)}s`);
                armHardTimeout(nextDelay);
                return;
              }
            }
          }
          // 停在审批 / 提问上：在等人处理，允许顺延时继续等，不按超时强杀（复审 a73433f11 P1-1）；
          // 无人值守的步（allowActiveExtend:false，串行工作流、投委会内部幕）照旧按步超时（复审 2c68f850a 新 P1-1）。
          if (allowActiveExtend && (ptyInputWaiting || ptyInputWait(sid, promptSubmitSinceTs))) {
            warn(`[group-chat] hard timeout reached for ${label}(${sid.slice(0, 8)}) but it is waiting for the user; extending ${Math.round(HARD_TIMEOUT_ACTIVE_EXTEND_MS / 1000)}s`);
            overrun.touch();
            armHardTimeout(HARD_TIMEOUT_ACTIVE_EXTEND_MS);
            return;
          }
          const lastActivity = sessionManager.getGroupChatLastActivity(sid);
          // CLI 报告这一轮还在跑（长命令几分钟不刷屏）按「活跃」算，但和刷屏一样有总上限：漏掉 Stop 钩子时它会一直是 true。
          if (allowActiveExtend) {
            const d = overrun.decide({ lastAt: lastActivity, running: !!sessionManager.isAgentTurnActive?.(sid) });
            if (d.wait) {
              warn(`[group-chat] hard timeout reached for ${label}(${sid.slice(0, 8)}) but PTY was active ${Math.round((Date.now() - lastActivity) / 1000)}s ago; extending ${Math.round(d.wait / 1000)}s`);
              armHardTimeout(d.wait);
              return;
            }
            if (d.end === 'partial') partialHandback = d.kind;
          }
          await finishTimedOut();
        }, delayMs);
        hardTimeout.unref?.();
      };
      armHardTimeout(hardTimeoutMs);
    }

    let hostShellHits = 0;
    const authBannerMonitor = createAuthBannerMonitor();
    const hostShellHeartbeat = native ? null : setInterval(() => {
      if (watcher.isSettled()) { clearInterval(hostShellHeartbeat); return; }
      const buf = sessionManager.getSessionBuffer(sid) || '';
      // 登录失效判定收紧（2026-07-12）：tail + 连续 2 次命中 + 期间 PTY 静默才 confirmed，
      //   防 AI 回答/gh CLI 输出里提到 "not logged in" 等字样时误杀正常回答。
      // 二轮加固（多方审查）：真登录横幅必然出现在 prompt 提交后早期（CLI 拒答即静止）；
      //   轮次开跑 AUTH_DETECT_WINDOW_MS 之后出现的 auth 字样几乎必是回答内容/工具输出，
      //   不再检测——消灭"回答末尾提到 login 短语 + settle 信号迟到"竞态窗口的误杀。
      //   代价：>2min 后才真失效的会话不自动 errored，由 T1/T2 soft-alert 人工兜底。
      if (Date.now() - startTs < AUTH_DETECT_WINDOW_MS
        && authBannerMonitor.tick(buf, sessionManager.getGroupChatLastActivity(sid)) === 'confirmed') {
        warn(`[group-chat] auth failure banner confirmed for ${label}(${sid.slice(0, 8)}) - marking errored`);
        try { watcher.markErrored('auth_required'); }
        catch (e) { warn('[group-chat] markErrored auth_required threw:', e && e.message); }
        const session=sessionManager.getSession(sid);
        if (session && recoverLaunchAuth) void Promise.resolve(recoverLaunchAuth(session,{code:'auth_required'})).catch(()=>{});
        return;
      }
      if (groupChatWatcher.checkHostShellTakeover(sid)) {
        hostShellHits += 1;
        if (hostShellHits >= HOST_SHELL_CONSECUTIVE_HITS) {
          warn(`[group-chat] host shell prompt detected for ${label}(${sid.slice(0, 8)}) on hit #${hostShellHits} - CLI self-exited, marking errored`);
          try { watcher.markProcessExit({ code: -1, signal: 'cli_self_exit' }); }
          catch (e) { warn('[group-chat] markProcessExit (heartbeat) threw:', e.message); }
        }
      } else {
        hostShellHits = 0;
      }
    }, HOST_SHELL_HEARTBEAT_MS);
    hostShellHeartbeat?.unref?.();

    let codexAutoExtractTimer = null;
    let codexPromptSubmitTimer = null;
    let submitNotReceivedTimer = null;
    let codexPromptSubmitRetries = 0;
    let onCodexPromptSubmitted = null;
    let onAgentTurnStartedForExtract = null;
    if (!native && (isCodexBaseKind(waitKind) || isClaudeFamily(waitKind))) {
      const sincePromptTs = promptSubmitSinceTs;
      // promptSubmitSinceTs 故意比真实发送时刻早 1s，用来容忍 CLI 侧写 rollout 文件的
      //   时钟偏差——那个松弛只能用于「找本轮的用户消息」。判定「这条回答属于本轮」
      //   必须用真实提交时刻：上一轮若在这 1s 松弛内完成，transcript 末轮就会被认成
      //   本轮答案（串行工作流第 N 步刚结束就派发第 N+1 步，正好落在窗口里）。
      const promptSubmittedAt = Number(opts.promptSubmittedAt) || startTs;
      // 更强的下界：拿到本轮的语义开工信号后，只认此刻之后完成的 turn。
      //   hook 未部署时该值保持 0，自动退回 promptSubmittedAt 下界。
      let agentTurnStartedAt = 0;
      if (sessionManager && typeof sessionManager.on === 'function') {
        onAgentTurnStartedForExtract = (ev) => {
          if (!ev || ev.sessionId !== sid || agentTurnStartedAt) return;
          const at = Number(ev.observedAt) || Date.now();
          if (at >= sincePromptTs) {
            agentTurnStartedAt = at;
            if (attempt) {
              attempt.startedAt = at;
              if (ev.turnId) attempt.providerTurnId = String(ev.turnId);
            }
            if (orch && opts.attemptId) {
              try {
                const next = orch.updateAttempt(opts.attemptId, {
                  status: ATTEMPT_RUNNING,
                  startedAt: at,
                  providerTurnId: ev.turnId || null,
                  signalSource: ev.signalSource || 'provider_turn_started',
                }, 'attempt_started');
                if (!silent) publishAttempt(meetingId, orch, next);
              } catch (error) {
                warn('[group-chat] persist provider start failed:', error && error.message);
              }
            }
          }
        };
        try { sessionManager.on('agent-turn-started', onAgentTurnStartedForExtract); }
        catch (error) {
          warn('[group-chat] auto-extract turn-start listener registration failed:', error && error.message);
          onAgentTurnStartedForExtract = null;
        }
      }
      let autoExtractBusy = false;
      codexAutoExtractTimer = setInterval(async () => {
        if (watcher.isSettled()) {
          clearInterval(codexAutoExtractTimer);
          codexAutoExtractTimer = null;
          return;
        }
        if (Date.now() - startTs < CODEX_AUTO_EXTRACT_DELAY_MS) return;
        if (autoExtractBusy) return;
        autoExtractBusy = true;
        try {
          const extracted = await transcriptTap.extractLatestTurn(sid, promptSubmittedAt || sincePromptTs, {
            providerTurnId:attempt?.providerTurnId, prompt:opts.prompt,
          });
          const isCodexFinal = isCodexBaseKind(waitKind)
            && extracted?.extractMode === 'final_answer';
          const claudeAnswerFloor = Math.max(promptSubmittedAt, agentTurnStartedAt);
          // 2026-09-06：必须要求 extractMode === 'final_answer'（= transcript 里
          //   stop_reason 已是终态）。此前只校验「时间比本轮 prompt 新」，于是 Claude
          //   刚写完「我先读 X 再改 Y」这种开场白（stop_reason='tool_use'）就被结算成
          //   最终答案 —— 串行工作流因此在 Claude 还没干活时就放行了下一步。
          //   时间下界只能证明「这段文字属于本轮」，永远证明不了「本轮已经结束」。
          const isClaudeFinal = isClaudeFamily(waitKind)
            && extracted?.source === 'manual_claude_transcript'
            && extracted.extractMode === 'final_answer'
            && Number(extracted.completedAt) >= claudeAnswerFloor;
          if ((isCodexFinal || isClaudeFinal) && extracted.text) {
            const signalSource = isCodexFinal
              ? 'codex_auto_extract_final_answer'
              : 'claude_auto_extract_final_answer';
            log(`[group-chat] ${waitKind} auto-extract final answer for ${label}(${sid.slice(0, 8)}) ${extracted.text.length} chars`);
            watcher.completeFromTranscript(extracted.text, signalSource, {
              completedAt: extracted.completedAt || Date.now(),
              turnId: extracted.turnId || extracted.providerTurnId || null,
              attemptId: opts.attemptId || null,
              userRecordId: extracted.userRecordId,
              extractMode: extracted.extractMode,
            });
          }
        } catch (e) {
          warn('[group-chat] codex auto-extract failed:', e && e.message);
        } finally {
          autoExtractBusy = false;
        }
      }, CODEX_AUTO_EXTRACT_INTERVAL_MS);
      codexAutoExtractTimer.unref?.();

      if ((isCodexBaseKind(waitKind) || isClaudeFamily(waitKind)) && opts.prompt && transcriptTap && typeof transcriptTap.on === 'function') {
        onCodexPromptSubmitted = (ev) => {
          if (!ev || ev.hubSessionId !== sid) return;
          const submittedAt = Number(ev.submittedAt) || Date.now();
          const promptMatches = !opts.prompt || !ev.text
            || promptFingerprint(ev.text) === promptFingerprint(opts.prompt);
          if (submittedAt >= sincePromptTs && promptMatches) {
            codexPromptSubmitted = true;
            codexPromptSubmittedAt = submittedAt;
            if (attempt && ev.turnId) attempt.providerTurnId = String(ev.turnId);
            if (orch && opts.attemptId) {
              try {
                const next = orch.updateAttempt(opts.attemptId, {
                  status: ATTEMPT_RUNNING,
                  acceptedAt: submittedAt,
                  providerTurnId: ev.turnId || null,
                  userRecordId: ev.userRecordId || null,
                  signalSource: ev.signalSource || 'prompt_submitted',
                }, 'attempt_prompt_observed');
                if (!silent) publishAttempt(meetingId, orch, next);
              } catch (error) {
                warn('[group-chat] persist prompt observation failed:', error && error.message);
              }
            }
          }
        };
        try { transcriptTap.on('prompt-submitted', onCodexPromptSubmitted); }
        catch (error) { warn('[group-chat] prompt-submitted listener registration failed:', error && error.message); }
        const armCodexPromptSubmitCheck = (delayMs) => {
          if (codexPromptSubmitTimer) clearTimeout(codexPromptSubmitTimer);
          codexPromptSubmitTimer = setTimeout(verifyPromptSubmitted, delayMs);
          codexPromptSubmitTimer.unref?.();
        };
        const verifyPromptSubmitted = async () => {
          if (watcher.isSettled() || codexPromptSubmitted) return;
          // File workflows are continued by the user. Missing output never
          // authorizes another prompt submission or a timed recovery action.
          if (DevFile.enabled(meetingManager.getMeeting(meetingId)) || require('../../core/delivery-workflow').enabled(meetingManager.getMeeting(meetingId))) return;
          const currentWaitSession = sessionManager.getSession(sid) || waitSession;
          const boundNow = hasBoundCodexTranscript(currentWaitSession);
          if (!boundNow) {
            const elapsed = Date.now() - startTs;
            if (elapsed < CODEX_TRANSCRIPT_BIND_GRACE_MS) {
              armCodexPromptSubmitCheck(CODEX_TRANSCRIPT_BIND_GRACE_MS - elapsed);
              return;
            }
          }
          // Missing transcript evidence is not proof that the prompt was never
          // submitted. A semantic/strong-screen acknowledgement or a later
          // provider start forbids automatic full-prompt replay.
          if (opts.submissionAcknowledged || agentTurnStartedAt) {
            if (orch && opts.attemptId) {
              const next = orch.updateAttempt(opts.attemptId, {
                status: boundNow ? ATTEMPT_RUNNING : ATTEMPT_AWAITING_BINDING,
                reason: boundNow ? null : 'transcript_binding_pending',
              }, 'attempt_resend_suppressed');
              if (!silent) publishAttempt(meetingId, orch, next, { resendSuppressed: true });
            }
            return;
          }
          if (boundNow && transcriptTap && typeof transcriptTap.hasCodexUserMessageSince === 'function') {
            try {
              codexPromptSubmitted = await transcriptTap.hasCodexUserMessageSince(sid, sincePromptTs);
              if (codexPromptSubmitted && !codexPromptSubmittedAt) codexPromptSubmittedAt = Date.now();
              if (codexPromptSubmitted) return;
            } catch (e) {
              warn('[group-chat] codex prompt submit verification read failed:', e && e.message);
            }
          }
          if (codexPromptSubmitRetries >= CODEX_PROMPT_SUBMIT_RETRY_MAX) return;
          // 发送时已补过一次回车（stuck）：只补这一次（#1594），之后由「没收到」判据落终态，不再按回车。
          if (opts.sendStuck) return;
          const submissionState = typeof groupChatWatcher.inspectPromptSubmissionState === 'function'
            ? groupChatWatcher.inspectPromptSubmissionState({
                sid, kind: waitKind, promptHeader: promptHeaderForRetry(opts.prompt),
              })
            : { state: 'unknown' };
          if (submissionState.state !== 'input_pending') {
            if (orch && opts.attemptId) {
              const next = orch.updateAttempt(opts.attemptId, {
                status: boundNow ? ATTEMPT_RUNNING : ATTEMPT_AWAITING_BINDING,
                reason: `submission_unconfirmed_${submissionState.state}`,
              }, 'attempt_resend_suppressed');
              if (!silent) publishAttempt(meetingId, orch, next, { resendSuppressed: true });
            }
            warn(`[group-chat] codex submit remains unconfirmed for ${label}(${sid.slice(0, 8)}), but screen evidence is ${submissionState.state}; refusing automatic full-prompt replay`);
            return;
          }
          codexPromptSubmitRetries += 1;
          const reason = boundNow ? 'prompt submit not observed' : 'transcript not bound';
          const retryElapsedMs = Date.now() - startTs;
          warn(`[group-chat] codex ${reason} for ${label}(${sid.slice(0, 8)}) after ${Math.round(retryElapsedMs / 1000)}s (bindGrace=${Math.round(CODEX_TRANSCRIPT_BIND_GRACE_MS / 1000)}s); retrying prompt submit #${codexPromptSubmitRetries}`);
          try {
            const retry = await groupChatWatcher.resendCurrentPrompt({
              sid,
              kind: waitKind,
              prompt: opts.prompt,
              promptHeader: promptHeaderForRetry(opts.prompt),
              allowRewrite: false,
            });
            try {
              const meeting = meetingManager.getMeeting(meetingId);
              if (meeting && meeting.groupChat) {
                const orch = groupchat.getOrchestrator(getHubDataDir(), meetingId);
                orch.setSendStatus(turnNum, sid, retry?.ok ? 'submit_retry' : 'submit_retry_failed');
              }
            } catch (e) { warn('[group-chat] codex prompt submit retry status threw:', e && e.message); }
          } catch (e) {
            warn('[group-chat] codex prompt submit retry threw:', e && e.message);
          }
        };
        armCodexPromptSubmitCheck(CODEX_PROMPT_SUBMIT_VERIFY_MS);
        // 群聊回合不带 turnTimeoutMs 时硬超时不生效：没有这一条，提交没被接收的卡片会永远停在「思考中」（#69 实测）。
        const fileFlow = DevFile.enabled(meetingManager.getMeeting(meetingId)) || require('../../core/delivery-workflow').enabled(meetingManager.getMeeting(meetingId));
        // 判据必须保守（复审 a73433f11 P0-1）：只要有任何开工迹象就不判——回执、开工钩子、会话记录里有这条、
        // 在跑（isAgentTurnActive）、停在审批 / 提问上、卡片已有流式正文、回答文件已有内容、终端屏幕显示正在运行、
        // 转录里有本轮正文。会话记录读不到 / 没绑定不算「没收到」的证据。
        // 只有屏幕明确显示正文还在输入框里（input_pending / 折叠的粘贴块），才判「没收到」；看不清就继续等，不下结论。
        const startedEvidence = () => watcher.isSettled() || codexPromptSubmitted || agentTurnStartedAt || opts.submissionAcknowledged
          || !!sessionManager.isAgentTurnActive?.(sid) || ptyInputWaiting || !!ptyInputWait(sid, sincePromptTs);
        const outputEvidence = () => {
          try {
            const streamed = groupChatWatcher.extractStreamingText(sid, waitKind);
            if (String(streamed?.text || '').trim() || (streamed?.blocks || []).length) return true;
          } catch { /* 读不到不算证据 */ }
          try {
            const currentEntry = (turnNum && orch?.answerFileFor?.(turnNum, sid)) || entry;
            // 同轮终端重发保留原回答文件以防丢稿，旧稿正文不能当成本次重发已开工的证据。
            const priorRetryFile = !!(currentEntry?.retryReplyId && currentEntry.retryReplyId === opts.attemptId
              && currentEntry.answerId !== currentEntry.runId);
            if (currentEntry && !priorRetryFile && String(GroupAnswers.read(currentEntry)?.text || '').trim()) return true;
          } catch { /* 同上 */ }
          return false;
        };
        const checkNotReceived = async () => {
          if (startedEvidence() || outputEvidence()) return;
          try { if (await transcriptTap.hasCodexUserMessageSince?.(sid, sincePromptTs)) return; }
          catch (error) { warn('[group-chat] not-received transcript probe failed:', error && error.message); }
          try {
            const latest = await transcriptTap.extractLatestTurn?.(sid, sincePromptTs, { providerTurnId: attempt?.providerTurnId, prompt: opts.prompt });
            if (latest?.aligned || String(latest?.text || '').trim()) return;
          } catch (error) { warn('[group-chat] not-received turn probe failed:', error && error.message); }
          if (startedEvidence() || outputEvidence()) return;
          // 屏幕只看发送后新增的输出，运行迹象优先。只认本次发送的唯一标识或原来的回答路径。
          let screen = { state: 'unknown' };
          try {
            const prompt = String(opts.prompt || '');
            const ref = opts.attemptId && terminalReceiptRef(opts.attemptId);
            const currentEntry = (turnNum && orch?.answerFileFor?.(turnNum, sid)) || entry;
            const fingerprint = ref && prompt.includes(`<ai-hub-rules ref="${ref}">`) ? ref
              : currentEntry?.ready && prompt.includes(currentEntry.ready) ? currentEntry.ready : '';
            screen = groupChatWatcher.inspectNotReceivedScreen?.({ sid, kind: waitKind, anchor: opts.screenAnchor, fingerprint }) || screen;
          } catch (error) { warn('[group-chat] not-received screen probe failed:', error && error.message); }
          if (screen.state === 'running') return;
          if (!['input_pending', 'possible_input_pending'].includes(screen.state)) {
            // 看不清：不下结论，每分钟再看；按真实经过时间到总时限才落终态，不再无声放弃（#1594；#1614 P0-2、P1-2）。
            const elapsed = Date.now() - startTs;
            const maxMs = Number(submitNotReceivedMaxMs) || CODEX_PROMPT_SUBMIT_WAIT_MAX_MS;
            if (elapsed < maxMs) {
              submitNotReceivedTimer = setTimeout(checkNotReceived, Math.max(20, Math.min(Number(submitNotReceivedMs), 60 * 1000, maxMs - elapsed)));
              submitNotReceivedTimer.unref?.();
              return;
            }
            screen = { ...screen, evidence: `unconfirmed_timeout:${screen.evidence || screen.state}` };
          }
          warn(`[group-chat] ${label}(${sid.slice(0, 8)}) prompt not received after ${Math.round((Date.now() - startTs) / 1000)}s (${screen.evidence || screen.state}); marking not received`);
          watcher.markErrored('submission_not_received', { promptDelivered: false });
        };
        if (!fileFlow && Number(submitNotReceivedMs) > 0) {
          const firstCheckMs = opts.sendStuck
            ? Math.min(Number(submitNotReceivedMs), Number(submitNotReceivedStuckMs) || SUBMIT_NOT_RECEIVED_STUCK_MS)
            : Number(submitNotReceivedMs);
          submitNotReceivedTimer = setTimeout(checkNotReceived, firstCheckMs);
          submitNotReceivedTimer.unref?.();
        }
      }
    }

    const cleanupWaitResources = () => {
      if (native && nativeStateListener) native.off('state',nativeStateListener);
      if (native && nativeItemsListener) native.off('items',nativeItemsListener);
      if (native && nativeBindingListener) native.off('lifecycle', nativeBindingListener);
      if (native && nativeConnectionListener) {
        native.off('group-recovery', nativeConnectionListener);
        native.off('serve-fallback', nativeFallbackListener);
        native.off('remote-lost', nativeFallbackListener);
      }
      clearTimeout(nativeStreamTimer);
      clearTimeout(nativeRecoveryTimer);
      clearTimeout(nativeLegTimer);
      squadHold?.cancel();
      if (hardTimeout) clearTimeout(hardTimeout);
      overrun.end();
      clearInterval(hostShellHeartbeat);
      if (codexAutoExtractTimer) clearInterval(codexAutoExtractTimer);
      if (codexPromptSubmitTimer) clearTimeout(codexPromptSubmitTimer);
      if (submitNotReceivedTimer) clearTimeout(submitNotReceivedTimer);
      if (onCodexPromptSubmitted && transcriptTap && typeof transcriptTap.removeListener === 'function') {
        try { transcriptTap.removeListener('prompt-submitted', onCodexPromptSubmitted); }
        catch (error) { warn('[group-chat] prompt-submitted listener cleanup failed:', error && error.message); }
      }
      if (onAgentTurnStartedForExtract && sessionManager && typeof sessionManager.removeListener === 'function') {
        try { sessionManager.removeListener('agent-turn-started', onAgentTurnStartedForExtract); }
        catch (error) { warn('[group-chat] auto-extract turn-start listener cleanup failed:', error && error.message); }
      }
      if (streamTimer) clearInterval(streamTimer);
      untrack();
      const pasteMonitor = pasteTrappedMonitors.get(sid);
      if (!pasteMonitor || !opts.attemptId || pasteMonitor.attemptId === opts.attemptId) stopPasteTrappedMonitor(sid);
    };

    let nativeStateListener = null;
    let nativeItemsListener = null;
    let nativeBindingListener = null;
    let nativeConnectionListener = null, nativeFallbackListener = null;
    let nativeStreamTimer = null, nativeRecoveryTimer = null, nativeLegTimer = null;
    const waiting = watcher.wait();
    if (!native && opts.wasQueued && attempt?.nativeOnly) {
      const bound = boundTurnId();
      watcher.markErrored(bound ? 'submission_unknown' : 'queued_not_sent',
        bound ? { signalSource: 'acp', unconfirmed: true, providerTurnId: bound } : { promptDelivered: false });
    }
    if (native) {
      let reading = false;
      let readAgain = false;
      let lastProgress = '';
      let lastRecoveryReason;
      let lastNativeActivityAt = 0;
      const settleUnknown = (turnId = boundTurnId()) => watcher.markErrored('submission_unknown',
        nativeAcp ? { signalSource: 'acp', unconfirmed: true, providerTurnId: turnId } : {});
      const armNativeRecovery = delay => {
        nativeRecoveryTimer = setTimeout(() => {
          const ownsActive = native.active?.id === opts.attemptId;
          const lastEventAt = ownsActive ? native.client?.pending?.lastEventAt || 0 : 0;
          const left = nativeRecoveryIdleMs - (Date.now() - Math.max(lastEventAt, lastNativeActivityAt));
          if (native.groupRecoveryRecordTurnId && native.groupRecoveryRecordTurnId === boundTurnId()) armNativeRecovery(nativeRecoveryIdleMs);
          else if (acpCard && ownsActive && left > 0) armNativeRecovery(left);
          else settleUnknown();
        }, delay);
        nativeRecoveryTimer.unref?.();
      };
      const bind = ({ clientSubmissionId, turnId, threadId }) => {
        if (!nativeAcp || !attempt || clientSubmissionId !== opts.attemptId || !turnId
            || (boundTurnId() && boundTurnId() !== turnId)) return;
        if (attempt.providerTurnId && attempt.providerThreadId === threadId) return;
        Object.assign(attempt, { providerTurnId: turnId, providerThreadId: threadId });
        orch?.bindAttemptTurn(opts.attemptId, turnId, threadId);
      };
      if (nativeAcp) {
        nativeBindingListener = event => {
          if (event.clientSubmissionId !== opts.attemptId) return;
          if (event.type === 'submission-bound') {
            try { bind(event); } catch (error) { warn('[groupchat] ACP turn binding failed:', error.message); }
            void replay();
          } else if (['queue-held', 'queue-removed', 'queue-dispatch-failed'].includes(event.type) && !boundTurnId()) {
            try { native.promptQueue?.removeUnsent(opts.attemptId, { heldOnly: true }); }
            catch (error) { warn('[groupchat] ACP queue cleanup failed:', error.message); }
            watcher.markErrored(event.type === 'queue-removed' ? 'queued_removed' : 'queued_not_sent', { promptDelivered: false });
          }
        };
        native.on('lifecycle', nativeBindingListener);
      }
      const recoveringThisTurn = () => native.groupRecoveryRecordTurnId
        ? native.groupRecoveryRecordTurnId === boundTurnId()
        : native.groupRecoveryPending === true;
      const publishNativeProgress = (includeOutput = false) => {
        if (watcher.isSettled() || recoveringThisTurn()) return;
        const runtime = native.runtime;
        const expectedTurnId = boundTurnId();
        if (!expectedTurnId || runtime.turnId !== expectedTurnId || runtime.connection !== 'connected'
            || !['running', 'waiting'].includes(runtime.state)) return;
        try {
          const approvalPending = acpCard && runtime.state === 'waiting'
            && runtime.requests?.some(request => request.method === 'session/request_permission');
          const key = [runtime.epoch, expectedTurnId, runtime.state, approvalPending].join(':');
          if (key !== lastProgress && orch && opts.attemptId) {
            const progress = orch.updateAttempt(opts.attemptId, { status: runtime.state,
              providerTurnId: expectedTurnId, signalSource: nativeSource,
              nativeEpoch: runtime.epoch, nativeRevision: runtime.revision, approvalPending }, 'native_attempt_progress');
            if (!silent) publishAttempt(meetingId, orch, progress);
            lastProgress = key;
          }
          if (includeOutput && typeof onPartial === 'function') {
            // This accessor reads native items only; no terminal scan or timer.
            const output = groupChatWatcher.extractStreamingText(sid, 'codex', { lastSegment: acpCard });
            onPartial({ sid, label,
              status: runtime.state === 'waiting' ? 'waiting' : 'streaming',
              approvalPending,
              attemptId: opts.attemptId, runId: opts.runId, providerTurnId: expectedTurnId,
              source: nativeSource, text: output.text, blocks: output.blocks,
              cleanBufLen: output.text.length });
          }
        } catch (error) {
          watcher.markErrored('native_progress_delivery_failed: ' + error.message);
          native.emit('action-error', '群聊状态保存失败：' + error.message);
        }
      };
      const replay = async () => {
        publishNativeProgress();
        if (watcher.isSettled()) return;
        if (squadHold?.active) { squadHold.check(); return; }
        if (nativeAcp && !boundTurnId() && native.promptQueue?.records.some(record =>
          record.id === opts.attemptId && record.status === 'held')) {
          try {
            if (native.promptQueue.removeUnsent(opts.attemptId, { heldOnly: true })) {
              watcher.markErrored('queued_not_sent', { promptDelivered: false });
              return;
            }
          } catch (error) {
            warn('[groupchat] held ACP submission could not be removed:', error.message);
            watcher.markErrored('queued_not_sent', { promptDelivered: false });
            return;
          }
        }
        if (reading) { readAgain = true; return; }
        reading = true;
        readAgain = false;
        try {
          const outcome = await native.readOutcome(boundTurnId());
          if (outcome && watcher.observeNativeOutcome(outcome)) return;
          if (watcher.isSettled() || squadHold?.active) return;
          const unknown = projectNativeOutcome({ status: 'errored' }, { ...opts, sid, attempt });
          const liveUnknown = acpCard && activeUnknownCardTurn(native, opts.attemptId);
          if (recoveringThisTurn() || liveUnknown) {
            if (!nativeRecoveryTimer) {
              armNativeRecovery(nativeRecoveryIdleMs);
              lastProgress = '';
            }
            const reason = native.groupRecoveryRecordTurnId && native.groupRecoveryRecordTurnId === boundTurnId()
              ? 'native_record_checking' : 'native_connection_unknown';
            if (reason !== lastRecoveryReason && orch && opts.attemptId) {
              const pending = orch.updateAttempt(opts.attemptId, { status: 'recovering', reason }, 'native_disconnected');
              if (!silent) publishAttempt(meetingId, orch, pending);
              lastRecoveryReason = reason;
            }
          } else {
            clearTimeout(nativeRecoveryTimer);
            nativeRecoveryTimer = null;
            lastRecoveryReason = undefined;
            if (unknown.failure?.code === 'submission_unknown' && (native.runtime.connection !== 'connected' || acpCard)) {
              settleUnknown();
            } else if (native.runtime.connection !== 'connected' && orch && opts.attemptId) {
              const pending = orch.updateAttempt(opts.attemptId, { status: 'recovering', reason: 'native_connection_unknown' }, 'native_disconnected');
              if (!silent) publishAttempt(meetingId, orch, pending);
            }
          }
        } catch (error) { warn('[codex-native] group outcome read failed:',error.message); }
        finally {
          reading = false;
          // A terminal event can arrive before an older read response. Coalesce
          // that observed event into one further read; never lose the wake-up.
          if (readAgain && !watcher.isSettled()) void replay();
        }
      };
      nativeStateListener = () => { void replay(); };
      nativeItemsListener = () => {
        if (!acpCard) { lastNativeActivityAt = Date.now(); return publishNativeProgress(true); }
        if (native.active?.id === opts.attemptId) lastNativeActivityAt = Date.now();
        if (!nativeStreamTimer) nativeStreamTimer = setTimeout(() => {
          nativeStreamTimer = null;
          publishNativeProgress(true);
        }, ACP_STREAM_INTERVAL_MS);
      };
      nativeConnectionListener = () => { void replay(); };
      nativeFallbackListener = () => {
        const binding = boundTurnId() || native.submissionTurnId?.(opts.attemptId);
        if (binding) {
          settleUnknown(binding);
        } else if (nativeAcp && opts.wasQueued) {
          try { native.promptQueue?.removeUnsent(opts.attemptId); }
          catch (error) { warn('[groupchat] fallback queue cleanup failed:', error.message); }
          watcher.markErrored('queued_not_sent', { promptDelivered: false });
        } else {
          void replay();
        }
      };
      // 每一棒的上限也管原生成员（负责人 #1411：公司默认是 CodeAgent 卡片，#69 的用户很可能就在卡片上）。
      // 到点时：在等人处理（审批 / 提问）且允许顺延就继续等；最近还在出内容也顺延，但有总上限；否则落「等待回答超时」，
      // 小队据此交回负责人或停下。和终端成员一样不替用户打断它这一轮。
      if (!disableHardTimeout) {
        const finishNativeTimedOut = () => {
          if (watcher.isSettled()) return;
          warn(`[group-chat] native answer timed out after ${Math.round((Date.now() - startTs) / 60000)}min for ${label}(${sid.slice(0, 8)})`);
          // 交回部分结果（#1155）：带上已流出的正文（卡片优先读会话里这一轮的回答，Codex / 兜底读流式输出），不落空串。
          let text = '';
          if (partialHandback) {
            try {
              text = (native.active?.id === opts.attemptId ? native.answerText?.() || '' : '')
                || groupChatWatcher.extractStreamingText(sid, 'codex', { lastSegment: acpCard })?.text || '';
            } catch (error) { warn('[group-chat] partial answer read failed:', error.message); }
          }
          // 原生成员的硬超时在适配层会被改记成「要核对原生记录」；这里是每一棒的上限，按「等待回答超时」落终态，小队据此交回或停下。
          watcher.markErrored('response_timeout', { signalSource: 'hard_timeout', ...(text ? { text } : {}) });
        };
        const armNativeLeg = delay => {
          nativeLegTimer = setTimeout(() => {
            if (watcher.isSettled()) return;
            // 用户点了停止、在等 serve 确认：交给停止流程收尾，不抢写超时（与 Claude 成员一致）。
            if (watcher.awaitingStopConfirm) { overrun.end(); return; }
            // 还在排队、没发出去：先撤出队列再落「排队未发出」，免得前一轮结束后把已超时的这一棒偷偷发出去执行（三审 10399a2f0 P1-1）。
            if (watcher.isQueuedNative?.()) {
              watcher.withdrawUnsent?.();
              watcher.markErrored('queued_not_sent', { promptDelivered: false });
              return;
            }
            const ownsActive = native.active?.id === opts.attemptId;
            if (allowActiveExtend && (readAttempt()?.status === 'waiting' || ((ownsActive || squadHold?.active) && native.runtime?.state === 'waiting'))) { overrun.touch(); armNativeLeg(HARD_TIMEOUT_ACTIVE_EXTEND_MS); return; }
            // 出内容、走会话记录跟进（liteActivity）、连接正常且这一轮还在跑（静默的慢工具）：都算活跃，有界顺延（三审 10399a2f0 P1-2）。
            const lastEventAt = Math.max(ownsActive ? Number(native.client?.pending?.lastEventAt) || 0 : 0,
              ownsActive ? Number(native.liteActivity?.eventAt) || 0 : 0, lastNativeActivityAt);
            const waitingAgents = !!squadHold?.waitingOnAgents();
            const nativeRunning = ownsActive && native.runtime?.connection === 'connected' && native.runtime?.state === 'running'
              || waitingAgents;
            if (allowActiveExtend) {
              const d = overrun.decide({ lastAt: waitingAgents ? Date.now() : lastEventAt, running: nativeRunning });
              if (d.wait) { armNativeLeg(d.wait); return; }
              if (d.end === 'partial') partialHandback = d.kind;
            }
            if (squadHold?.active) { squadHold.expire(); return; }
            finishNativeTimedOut();
          }, delay);
          nativeLegTimer.unref?.();
        };
        armNativeLeg(hardTimeoutMs);
      }
      native.on('state',nativeStateListener);
      native.on('items',nativeItemsListener);
      native.on('group-recovery', nativeConnectionListener);
      native.on('serve-fallback', nativeFallbackListener);
      native.on('remote-lost', nativeFallbackListener);
      // The engine may have completed before turn/start responded. Read its
      // exact stored outcome after subscribing; never infer from final text.
      if (nativeAcp && !boundTurnId() && typeof native.submissionTurnId === 'function') {
        try { bind({ clientSubmissionId: opts.attemptId, turnId: native.submissionTurnId(opts.attemptId), threadId: native.threadId }); }
        catch (error) { warn('[groupchat] ACP turn recovery failed:', error.message); }
      }
      if (nativeAcp && opts.wasQueued && (native.closed || native.fellBack)) {
        nativeFallbackListener();
      } else if (nativeAcp && opts.wasQueued && !boundTurnId() && native.promptQueue
          && !native.promptQueue.records.some(record => record.id === opts.attemptId)) {
        watcher.markErrored('queued_removed', { promptDelivered: false });
      } else {
        void replay();
      }
      publishNativeProgress(true);
      if (nativeAcp) {
        const stop = watcher.interrupt;
        const supersede = watcher.supersede;
        let interruptRequested = false;
        watcher.isQueuedNative = () => !boundTurnId();
        watcher.withdrawUnsent = () => {
          try { return native.promptQueue?.removeUnsent(opts.attemptId); }
          catch (error) {
            warn('[groupchat] ACP queue withdrawal not saved:', error.message);
            return false;
          }
        };
        watcher.supersede = () => {
          const unsent = watcher.isQueuedNative();
          if (unsent) watcher.withdrawUnsent();
          supersede(unsent ? { promptDelivered: false } : {});
        };
        watcher.interrupt = (_text, reason, { signal = true } = {}) => {
          const turnId = boundTurnId();
          const ownsActive = () => !!opts.attemptId && native.active?.id === opts.attemptId && native.active.turnId === turnId;
          if (!turnId) {
            watcher.withdrawUnsent();
            stop('', reason, { promptDelivered: false });
            return false;
          }
          // 「强制结束」：不论之前有没有点过停止，都按已流出的半截立刻同步结算（复核 f70cdd5b0 P1-1、b3e000f83 P1-2：
          // 走异步分支时抢救那边看到 watcher 还没结算会改走 skip，半截正文就丢了）；没停过的顺手在后台发一次停止。
          if (reason === 'force_settle' && !watcher.isSettled?.()) {
            if (signal && squadHold?.active && native.active?.externalPrompt) void Promise.resolve().then(() => native.interrupt()).catch(error => warn('[groupchat] background follow-up interrupt failed:', error.message));
            const partialNow = squadHold?.active ? squadHold.text() : ownsActive() ? native.answerText?.() || '' : '';
            if (!interruptRequested && signal && ownsActive()) {
              interruptRequested = true;
              void Promise.resolve().then(() => native.interrupt()).catch(error => warn('[groupchat] ACP interrupt failed:', error.message));
            }
            watcher.awaitingStopConfirm = false;
            stop(partialNow, reason);
            return interruptRequested;
          }
          if (interruptRequested) return true;
          const partial = ownsActive() ? native.answerText?.() || '' : '';
          const settleFromOutcome = async error => {
            if (error) warn('[groupchat] ACP interrupt failed:', error.message);
            let available = partial;
            try {
              const outcome = await native.readOutcome(turnId);
              if (outcome?.clientSubmissionId === opts.attemptId) available = outcome.answerText ?? partial;
              else if (ownsActive()) available = native.answerText?.() || partial;
            } catch (readError) { warn('[groupchat] ACP interrupt outcome read failed:', readError.message); }
            // 在等后台：正文是第一次说的加上已经接着答的，不只是这一轮。
            stop(squadHold?.active ? squadHold.text() : available, reason);
          };
          // 在等后台：正在跑的是它自己接着答的那一轮，点停止时一并停下。
          if (signal && squadHold?.active && native.active?.externalPrompt) void Promise.resolve().then(() => native.interrupt()).catch(error => warn('[groupchat] background follow-up interrupt failed:', error.message));
          interruptRequested = signal && ownsActive();
          // 卡片成员：发出停止后先等 serve 确认停下（这一轮离开 active：确认、prompt 返回或停止期限到了断线收尾），
          // 期间卡片显示「正在停止…」（会话的 cancellation=pending），这一轮不结算，房间里新来的消息排在后面，不和没停住的旧轮并发。
          // 超过停止确认期限还没确认：按「没收到确认」收尾（卡片给重新发送），不一直停在「正在停止…」。
          // 停没停下按这一轮的终态认，不按时钟猜（复核 f70cdd5b0 P0-2）：离开 active 后读 outcome，interrupted / completed 才算确认停下；
          // 断线收尾（结果不明）、超过等待上限都按「没收到确认」。
          const awaitCardStopped = () => new Promise(resolve => {
            const startedAt = Date.now();
            const limitMs = Math.max(0, Number(native.options?.cancelTimeoutMs) || 15000) + ACP_CARD_STOP_GRACE_MS;
            const tick = () => {
              if (watcher.isSettled?.() || native.closed || !ownsActive()) {
                return Promise.resolve().then(() => native.readOutcome?.(turnId)).then(outcome =>
                  resolve(['interrupted', 'completed'].includes(outcome?.status)), () => resolve(false));
              }
              if (Date.now() - startedAt >= limitMs) return resolve(false);
              const timer = setTimeout(tick, 100);
              timer.unref?.();
            };
            tick();
          });
          if (interruptRequested && acpCard && reason !== 'force_settle' && reason !== 'hub_restart') {
            watcher.awaitingStopConfirm = true;
            void Promise.resolve().then(() => ownsActive() ? native.interrupt() : null)
              // 停止请求本身失败（连接正好断了，取消没发出去）：旧轮可能还在跑，不能说「你停止了这一轮」（复核 f70cdd5b0 P0-1）。
              .then(() => awaitCardStopped(), error => { warn('[groupchat] ACP interrupt failed:', error.message); return false; })
              .then(confirmed => {
                watcher.awaitingStopConfirm = false;
                if (watcher.isSettled?.()) return;
                if (!confirmed) reason = 'stop_unconfirmed';
                return settleFromOutcome();
              });
          } else if (interruptRequested) {
            void Promise.resolve().then(() => ownsActive() ? native.interrupt() : null).then(() => settleFromOutcome(), settleFromOutcome);
          } else void settleFromOutcome();
          return interruptRequested;
        };
        watcher.interruptsNativeTurn = true;
      } else {
        const settleNow = watcher.interrupt;
        watcher.interrupt = (text, reason, details = {}) => {
          const { signal = true } = details;
          // 终端里的 CLI 会话（千问、DSH 等）：「强制结束」、第二次点停止（不再发信号）、或 CLI 已不在跑这一轮（发停止也不会有回音）时，
          // 按已有内容当场结算，不留在「思考中」（审查 P0-3 同源：原来只发停止信号、等 CLI 自己报结束）。
          if (native.isCliProvider && (!signal || reason === 'force_settle' || !['running', 'waiting'].includes(native.runtime?.state))) {
            if (signal) native.interrupt()?.catch?.(error=>warn('[provider-cli] group interrupt failed:',error.message));
            settleNow(text, reason);
            return signal;
          }
          if (signal) native.interrupt().catch(error=>warn('[codex-native] group interrupt failed:',error.message));
          return signal;
        };
        watcher.interruptsNativeTurn = true;
      }
      watcher.keepOnNewMessage = acpCard && opts.keepCardTurn === true;
      watcher.isRecoveringNative = () => recoveringThisTurn() || !!nativeRecoveryTimer;
    }
    return waiting.then(result => {
      clearBackgroundMark(opts, result?.status, result?.reason);
      result = projectNativeOutcome(result, { ...opts, sid, attempt });
      // 到总上限 / 静默超宽限时仍在跑（#1155）：交回的是部分结果，已流出的正文保留，小队不记失败。
      Object.assign(result, squadNote);
      if (!native && opts.squadMember === true && !opts.silent && result.status === 'completed') {
        const since = Number(String(opts.squadRunKey || '').split(':').at(-1)) || startTs;
        const left = require('../../core/squad-background-wait').terminalBackground(sessionManager.getSession(sid), since);
        if (left.open.length) Object.assign(result, { stillRunning: 'background-terminal', backgroundPending: left.open });
        if (left.residents.length) result.residents = left.residents;
      }
      if (partialHandback && result.reason === 'response_timeout') result.stillRunning = partialHandback;
      else if (directAnswer && result.status === 'errored') result.text = '';
      cleanupWaitResources();
      try { result.displayMessages=captureDisplayMessages(); }
      catch(error) { warn('[conversation] final message capture failed:',error.message); }
      if (!native) setTimeout(() => {
        try { unregisterPatchListener(sid, watcher); }
        catch (e) { warn('[patch] unregisterPatchListener throw:', e && e.message); }
      }, watcher.getPatchWindowMs() + 5000).unref?.();

      const elapsedMs = Date.now() - startTs;
      result.thinkSec = Math.round(elapsedMs / 100) / 10;
      try { result.tokens = transcriptTap.getLastTokens(sid) || null; }
      catch { result.tokens = null; }

      // 不再等最慢成员才持久化整轮：单个 AI 一结算就先把可用结果写进 messages。
      // 这样后续成员卡住、Hub 崩溃/重启或用户立即点“同步”时，已得到的答案都不会丢。
      let publishedPartial = false;
      if (!silent && meetingId && turnNum) {
        try {
          if(opts.attemptId && result.userRecordId)orch.updateAttempt(opts.attemptId,{userRecordId:result.userRecordId},'attempt_user_record_bound');
          orch.patchTurnResult(turnNum, sid, {
            text: result.text,
            status: result.status,
            thinkSec: result.thinkSec,
            tokens: result.tokens,
            memberId: opts.memberId,
            speaker: opts.speaker || label,
            sourcePrompt: opts.prompt,
            statusReason: result.reason,
            attemptId: opts.attemptId,
            runId: opts.runId,
            stillRunning: result.stillRunning,
            providerTurnId: result.providerTurnId || boundTurnId() || null,
            failure: result.failure || null,
            signalSource: result.signalSource,
            finality: result.finality,
            completedAt: result.completedAt,
            promptDelivered: result.promptDelivered,
            beforePublish: typeof onPartial === 'function' ? ({ text }) => {
              onPartial({ ...result, text, directAnswer: true });
              publishedPartial = true;
            } : undefined,
          });
          const settledAttempt = opts.attemptId ? orch.getAttempt(opts.attemptId) : null;
          if (!silent && settledAttempt) publishAttempt(meetingId, orch, settledAttempt);
          if (!publishedPartial && typeof onPartial === 'function') {
            publishedPartial = true;
            try { onPartial(answeredHandoffOutcome(orch, turnNum, sid, result)); } catch (e) { warn('[group-chat] onPartial error:', e.message); }
          }
        } catch (e) {
          // 持久化失败不能反向卡死 watcher/整轮；最终 completeTurn 仍有一次落盘机会。
          warn('[group-chat] persist settled participant failed:', e && e.message);
        }
      }

      if (!publishedPartial && typeof onPartial === 'function') {
        try { onPartial(result); } catch (e) { warn('[group-chat] onPartial error:', e.message); }
      }
      return result;
    }, err => {
      cleanupWaitResources();
      throw err;
    });
  }

  // 与梦境索引/工作区规则的压缩检测同源：session 上由 statusline / rollout 维护的已用上下文。
  function memberContextUsed(sid) {
    const s = sessionManager.getSession(sid);
    return s && typeof s.contextUsed === 'number' ? s.contextUsed : null;
  }

  // 终端成员这一轮是否停在需要你处理的地方：Claude / CodeAgent 终端看主进程钩子记账（只认本轮开始之后记下的），
  // 终端 Codex 看会话的运行真值（与 main.js 桌宠同源）。不用「答完最后一句带问号」这类推测。
  function ptyInputWait(sid, sinceTs) {
    try {
      const w = typeof getPtyInputWaiting === 'function' ? getPtyInputWaiting(sid) : null;
      if (w && Number(w.at) >= sinceTs) return { text: String(w.text || '') };
    } catch (error) { warn('[group-chat] pty input-waiting read failed:', error && error.message); }
    const rt = sessionManager.getSession(sid)?.runtimeTruth;
    if (rt && rt.state === 'waiting' && /^codex-(permission-request|question)$/.test(String(rt.source || ''))
        && Number(rt.observedAt) >= sinceTs) return { text: String(rt.evidence || '') };
    return null;
  }
  function clearPtyWait(sid) {
    try { if (typeof clearPtyInputWaiting === 'function') clearPtyInputWaiting(sid); }
    catch (error) { warn('[group-chat] pty input-waiting clear failed:', error && error.message); }
  }

  function groupMembersForMeeting(meeting, { includeDormant = false } = {}) {
    const subSids = Array.isArray(meeting && meeting.subSessions) ? meeting.subSessions : [];
    const specs = Array.isArray(meeting && meeting.slotSpecs) ? meeting.slotSpecs : [];
    const kindCounts = {};
    for (const sid of subSids) {
      const s = sessionManager.getSession(sid);
      if (!s) continue;
      kindCounts[s.kind] = (kindCounts[s.kind] || 0) + 1;
    }
    const seenKind = {};
    const orch = meeting && meeting.id ? orchestratorFor(meeting.id) : null;
    return subSids.map((sid, idx) => {
      const s = sessionManager.getSession(sid);
      if (!s || (!includeDormant && s.status === 'dormant')) return null;
      const spec = specs[idx] || {};
      const kind = s.kind || spec.kind || 'ai';
      seenKind[kind] = (seenKind[kind] || 0) + 1;
      const kindLabel = kindLabels[kind] || kind || 'AI';
      const dupSuffix = kindCounts[kind] > 1 ? String(seenKind[kind]) : '';
      const displayName = s.title || `${kindLabel}${dupSuffix ? ' ' + dupSuffix : ''}`;
      const memberId = orch
        ? orch.ensureMemberIdentity(sid, spec.memberId || `m${idx + 1}`, { source: spec.memberId ? 'slot_spec' : 'legacy_slot', currentSids: subSids })
        : (spec.memberId || `m${idx + 1}`);
      const model = (s.currentModel && s.currentModel.id) || spec.model || null;
      const aliases = [
        memberId,
        displayName,
        kindLabel,
        kind,
        `${kindLabel}${seenKind[kind]}`,
        `${kind}${seenKind[kind]}`,
      ].filter(Boolean);
      return {
        sid,
        index: idx,
        memberId,
        kind,
        model,
        displayName,
        aliases: [...new Set(aliases.map(x => String(x)))],
      };
    }).filter(Boolean);
  }

  // 醒着的成员 + 休眠成员（#885 P0-1）：真实 SessionManager 的 getSession 对休眠会话返回 undefined（suspendSession 从内存删掉，
  // 只留磁盘记录），所以休眠成员按会话记录（loadSessionMeta，与 tier-member-wake dormantRoster 同源）补进来。
  // 正在打开 / 唤醒中的（openLeases）不算休眠；记录也没有的（已永久删除）不算目标，不给「恢复后重发」。
  function groupRosterWithDormant(meeting) {
    const listed = groupMembersForMeeting(meeting, { includeDormant: true });
    const have = new Set(listed.map(m => m.sid));
    const subs = Array.isArray(meeting && meeting.subSessions) ? meeting.subSessions : [];
    const specs = Array.isArray(meeting && meeting.slotSpecs) ? meeting.slotSpecs : [];
    const orch = meeting && meeting.id ? orchestratorFor(meeting.id) : null;
    const extra = [];
    subs.forEach((sid, idx) => {
      if (have.has(sid) || sessionManager.openLeases?.has?.(sid)) return;
      let meta = null;
      try { meta = typeof loadSessionMeta === 'function' ? loadSessionMeta(sid) : null; } catch { meta = null; }
      if (!meta) return;
      const spec = specs[idx] || {};
      const kind = meta.kind || spec.kind || 'ai';
      const kindLabel = kindLabels[kind] || kind || 'AI';
      const displayName = meta.title || meta.name || kindLabel;
      const memberId = orch
        ? orch.ensureMemberIdentity(sid, spec.memberId || `m${idx + 1}`, { source: spec.memberId ? 'slot_spec' : 'legacy_slot', currentSids: subs })
        : (spec.memberId || `m${idx + 1}`);
      extra.push({ sid, index: idx, memberId, kind, model: spec.model || null, displayName,
        aliases: [...new Set([memberId, displayName, kindLabel, kind].filter(Boolean).map(String))] });
    });
    return [...listed, ...extra].sort((a, b) => a.index - b.index);
  }

  async function dispatchInternalPrompt(meetingId, meeting, targetMembers, userInput, turnTimeoutMs, workflowRun = null, shouldSubmit = () => true) {
    for (const member of targetMembers) {
      try { transcriptTap.clearStreamingBuf(member.sid); }
      catch (error) { warn('[groupchat] internal clearStreamingBuf failed:', error && error.message); }
      cancelPatchListenersForSid(member.sid);
    }
    const _orch = groupchat.getOrchestrator(getHubDataDir(), meetingId);
    const runId = createRunId(meetingId, 0);
    // [全量注入] 记录本幕发言前的位置——markDeliveredSilent 用它把各委员「已读位置」停在本幕发言前，
    //   使下一幕 buildDelta 能带上本幕全部委员发言（群聊式全量注入，复用自由群聊 deliveredIdx 机制）。
    const deliveredIdx = _orch.state.messages.length - 1;
    const deliveredMessage = _orch.state.messages[deliveredIdx];
    const deliveredSeq = deliveredMessage && Number.isInteger(deliveredMessage.seq) ? deliveredMessage.seq : 0;
    const targets = targetMembers.map(member => {
      const systemPromptText = groupchat.buildSystemPromptText(member.displayName, meeting.scene, {
        kind: member.kind,
        sceneHint: meeting.sceneHint, dataDir: getHubDataDir(),
      });
      return {
        sid: member.sid,
        kind: member.kind,
        label: member.displayName,
        member,
        deliveredIdx,
        deliveredSeq,
        runId,
        // 点2：首次带 systemPrompt(整套规则)、之后只发增量。[全量注入] includeCommitteeMid:true —— 把
        //   上一幕委员发言全文注入本幕，每个 AI 看到队友调研全文（点评看建库、辩论看点评），不再瞎猜。
        prompt: _orch.buildFirstDelta(member.sid, userInput || '', systemPromptText, {
          currentUserMessageAppended: false,
          includeCommitteeMid: true,
          contextUsed: memberContextUsed(member.sid),
        }),
      };
    });
    for (const target of targets) {
      const receipt = _orch.recordTurnPrompt(0, target.sid, target.prompt, {
        runId,
        workflowRun,
        memberId: target.member && target.member.memberId,
        kind: target.kind,
        mode: 'internal',
      });
      target.attemptId = receipt && receipt.attemptId;
      target.attempt = target.attemptId ? _orch.getAttempt(target.attemptId) : null;
    }
    const sentTargets = [];
    const sendFailures = [];
    // 每位成员发出后立刻开始收回答（复审二 P1-1）：忙着的 Kimi / 千问自己排队，不推迟快成员的监听、不丢它的回答。
    const watches = [];
    const watchInternal = t => waitTurnComplete(t.sid, t.label, {
      meetingId,
      mode: 'internal',
      turnNum: 0,
      kind: t.kind,
      prompt: t.prompt,
      promptSubmitSinceTs: t.promptSubmitSinceTs,
      promptSubmittedAt: t.promptSubmittedAt,
      runId,
      attemptId: t.attemptId,
      attempt: t.attempt,
      providerTurnId: t.providerTurnId,
      submissionAcknowledged: t.submissionAcknowledged,
      sendStuck: t.sendStuck,
      screenAnchor: t.screenAnchor,
      disableHardTimeout: !(Number(turnTimeoutMs) > 0),
      hardTimeoutMs: Number(turnTimeoutMs) > 0 ? Number(turnTimeoutMs) : undefined,
      silent: true,
      allowActiveExtend: false,
    });
    await Promise.all(targets.map(async (t) => {
      let kimiMark = null;
      try {
        // Kimi、千问上一轮还没答完：只有这一位等它答完再发（复审 P1-1，开发群 / 小队 / 编排群同样受保护）。
        if (serialMemberBusy(t.sid, t.kind)) await waitSerialMemberIdle(t.sid, t.kind, () => !shouldSubmit(), turnTimeoutMs);
        const sendStartedAt = Date.now();
        t.screenAnchor = screenAnchorFor(t.sid);
        const staleKimiTurn = /^kimi(?:-resume)?$/.test(String(t.kind || '')) ? transcriptTap?.kimiCurrentTurnId?.(t.sid) : null;
        if (t.attemptId) _orch.updateAttempt(t.attemptId, { status: 'submitting', dispatchAt: sendStartedAt,
          ...(staleKimiTurn ? { staleProviderTurnIds: [String(staleKimiTurn)] } : {}) }, 'attempt_submitting');
        kimiMark = markKimiSending(t);
        const sendResult = await groupChatWatcher.sendToPty(t.sid, t.prompt, t.kind, {
          clientSubmissionId: t.attemptId, workflowMessageId: workflowRun?.kind === 'orchestration' ? workflowRun.runId : undefined, metadata: { attemptId: t.attemptId, runId, meetingId },
          shouldSubmit: () => shouldSubmit() && !!meetingManager.getMeeting(meetingId)?.subSessions?.includes(t.sid),
        });
        if (sendResult && sendResult.ok) {
          t.promptSubmitSinceTs = Math.max(0, sendStartedAt - 1000);
          t.promptSubmittedAt = sendStartedAt;
          t.submissionAcknowledged = !!sendResult.acknowledgementSource;
          t.sendStuck = sendStuckFrom(sendResult);
          t.providerTurnId = sendResult.acknowledgementTurnId || sendResult.turnId || null;
          _orch.setSendStatus(0, t.sid, sendResult.sendStatus || 'submitted', {
            acknowledgementSource: sendResult.acknowledgementSource,
            providerTurnId: sendResult.acknowledgementTurnId || sendResult.turnId || null,
            userMessageId: sendResult.userMessageId,
            nativePromptFingerprint: sendResult.promptFingerprint,
            attemptId: t.attemptId,
          });
          t.attempt = t.attemptId ? _orch.getAttempt(t.attemptId) : t.attempt;
          if (sendResult.sendStatus === 'stuck') unmarkKimiSending(t, kimiMark);
          sentTargets.push(t);
          watches.push(watchInternal(t));
        } else {
          unmarkKimiSending(t, kimiMark);
          const failure = classifyProviderFailure({ reason: sendResult && sendResult.reason || 'cli_not_ready', code: sendResult?.code, notSent: sendResult?.notSent === true, force: true });
          const result = projectNativeOutcome({
            sid: t.sid, label: t.label, status: 'errored', text: '',
            reason: failure.code, failure, runId, attemptId: t.attemptId,
            deliveredIdx: t.deliveredIdx, deliveredSeq: t.deliveredSeq,
            promptDelivered: false, unconfirmed: sendResult?.unconfirmed === true,
          }, t);
          if (t.attemptId) _orch.settleAttempt(t.attemptId, result);
          sendFailures.push(result);
        }
      } catch (e) {
        unmarkKimiSending(t, kimiMark);
        const failure = classifyProviderFailure({ code:e?.code, uncertain:e?.uncertain, reason: e && e.message || 'send_exception', force: true });
        const result = projectNativeOutcome({
          sid: t.sid, label: t.label, status: 'errored', text: '',
          reason: failure.code, failure, runId, attemptId: t.attemptId,
          deliveredIdx: t.deliveredIdx, deliveredSeq: t.deliveredSeq,
          promptDelivered: false,
        }, t);
        if (t.attemptId) _orch.settleAttempt(t.attemptId, result);
        sendFailures.push(result);
        warn(`[groupchat] internal sendToPty threw for ${t.kind}(${t.sid.slice(0,8)}):`, e && e.message);
      }
    }));
    if (sentTargets.length === 0) {
      _orch.completeInternalRun(runId, sendFailures);
      return { status: 'completed', turnNum: null, results: sendFailures, meta: { dispatchMode: 'internal' } };
    }
    const settled = await Promise.allSettled(watches);
    const results = settled.map((s, i) => {
      // [查看本轮 prompt] 把该委员本幕实际收到的 prompt 带进 result，供 conductor→appendSpeeches 落进消息。
      const _srcPrompt = (sentTargets[i] && sentTargets[i].prompt) || '';
      // [全量注入] 带出 deliveredIdx → markDeliveredSilent 把「已读位置」停在本幕发言前，下一幕看得到本幕发言。
      const _deliveredIdx = sentTargets[i] && sentTargets[i].deliveredIdx;
      return s.status === 'fulfilled'
        ? { ...s.value, sourcePrompt: _srcPrompt, deliveredIdx: _deliveredIdx, deliveredSeq: sentTargets[i] && sentTargets[i].deliveredSeq }
        : { sid: sentTargets[i].sid, label: sentTargets[i].label, status: 'errored', text: '', reason: s.reason?.message || 'Promise rejected', sourcePrompt: _srcPrompt, deliveredIdx: _deliveredIdx, deliveredSeq: sentTargets[i] && sentTargets[i].deliveredSeq, runId, attemptId: sentTargets[i] && sentTargets[i].attemptId };
    }).concat(sendFailures);
    // 点2：标记这些委员已收过 systemPrompt → 下一幕 buildFirstDelta 走增量、不再重发整套规则。
    try { _orch.markDeliveredSilent(results); } catch (e) { warn('[committee] markDeliveredSilent threw:', e && e.message); }
    try { _orch.completeInternalRun(runId, results); } catch (e) { warn('[committee] completeInternalRun threw:', e && e.message); }
    return { status: 'completed', turnNum: null, results, meta: { dispatchMode: 'internal' } };
  }

  // 抢占式结算（2026-06-24 maintainer）：用户点发送即放行的核心。新一轮进来时，把这个
  //   meeting 当前所有还在等待回答的 AI（上一轮没答完的）立即结算为 superseded，让它们的
  //   waitTurnComplete Promise 立刻 resolve → 上一轮 runGroupChatTurn 的 Promise.allSettled
  //   立即完成 → 串行队列放行新轮，不再被卡死的 AI 无限期挂起。
  //   逐条结算本 meeting 的派发，排队中的消息先撤下。
  function supersedeActiveWatchersForMeeting(meetingId, fileHandoff = false, retry = null) {
    const meeting = meetingManager.getMeeting(meetingId);
    const sids = meeting && Array.isArray(meeting.subSessions) ? meeting.subSessions : [];
    let count = 0;
    for (const watcher of matchingActiveWatchers(item => item.meetingId === meetingId && sids.includes(item.sid))) {
      const { sid } = watcher;
      const retryMatches = retry && retry.sids.has(sid) && Number(watcher?.getAttemptIdentity?.()?.turnNum) === retry.turnNum;
      if (watcher && !watcher.isSettled() && (retry ? retryMatches : fileHandoff || !watcher.keepOnNewMessage)) {
        try {
          if (fileHandoff && !watcher.isQueuedNative?.() && typeof watcher.handoff === 'function') {
            const orch = groupchat.getOrchestrator(getHubDataDir(), meetingId);
            const attemptId = watcher.getAttemptIdentity?.()?.attemptId;
            const receipt = Object.values(orch.state.devChatHistory?.receipts || {}).find(r =>
              attemptId && r.sid === sid && r.attemptId === attemptId);
            if (receipt) { receipt.handedOffAt=Date.now(); orch._saveState('dev_chat_handoff',{sid,attemptId:receipt.attemptId}); }
            watcher.handoff();
          } else watcher.supersede();
          count += 1;
        }
        catch (e) { warn('[groupchat] supersede watcher threw:', e && e.message); }
      }
    }
    if (count > 0) log(`[groupchat] preempted ${count} in-flight AI(s) for meeting ${meetingId} — user sent next turn`);
    return count;
  }

  // 按「文件交接」结算、回答文件已补上正文的成员，落盘记的是「已完成」：往界面发的也用这个状态和正文，
  // 免得实时卡片和整轮结果还停在「文件已交接」（#1593 P1-2）。返回给编排流程的原始结果不改。
  function answeredHandoffOutcome(orch, turnNum, sid, result) {
    if (!result || result.status !== 'handed_off') return result;
    const msg = orch.state.messages.find(m => m && m.role === 'assistant' && Number(m.turnNum) === Number(turnNum)
      && m.sid === sid && !m.supplementReply && m.completedByFile === true && m.status === 'completed');
    return msg ? { ...result, status: 'completed', text: msg.content } : result;
  }

  function handoffMeetingTurn(meetingId) {
    const key=String(meetingId || ''),seq=(meetingDispatchSeq.get(key) || 0)+1;
    meetingDispatchSeq.set(key,seq);
    meetingHandoffSeq.set(key,seq);
    meetingTerminalHandoffSeq.set(key,seq);
    // Files can arrive while sendToPty is still awaiting acceptance. Advancing
    // the generation also hands off watchers registered after this call.
    return supersedeActiveWatchersForMeeting(meetingId,true);
  }

  // 运行中中断（2026-07-29 maintainer）：把「用户在单 session 里按 ESC」这件事批量下发给
  //   本轮所有在跑的成员。顺序刻意是「先结算、再发 ESC」：
  //     ① 先 watcher.interrupt(partialText) —— 状态机立刻收敛到确定态（interrupted），
  //        不依赖 CLI 是否回吐 stop 信号。CLI 挂了 / 不认 ESC 也不会留下永久"思考中"。
  //     ② 再向 PTY 写 ESC —— 让 CLI 真的停下别继续烧 token。
  //   已经流出的半截文本一并落盘（extractStreamingText），中断不等于丢内容。
  function interruptMeetingTurn(meetingId, opts = {}) {
    const key = String(meetingId || '');
    const reason = opts.reason || 'user_interrupt';
    const meeting = meetingManager.getMeeting(meetingId);
    if (!meeting || !meeting.groupChat) {
      return { ok: false, reason: 'not_group_chat_meeting', stopped: [], signaled: [], turnNum: null };
    }
    const sids = Array.isArray(meeting.subSessions) ? meeting.subSessions : [];
    const onlySidSet = !opts.attemptIds && Array.isArray(opts.onlySids) && opts.onlySids.length
      ? new Set(opts.onlySids.filter(sid => sids.includes(sid)))
      : null;
    if (onlySidSet && !onlySidSet.size) {
      return { ok: true, partial: true, stopped: [], stoppedAttemptIds: [], signaled: [], turnNum: null };
    }
    let partialScope = null;
    const partialSendingIds = [];
    if (onlySidSet) {
      partialScope = new Set();
      for (const watcher of matchingActiveWatchers(item => item.meetingId === meetingId && onlySidSet.has(item.sid))) {
        const id = watcher.getAttemptIdentity?.()?.attemptId || watcher.attemptId;
        if (id) {
          partialScope.add(id);
          cancelledAttemptIds.add(id);
        }
      }
      for (const [id, sending] of sendingAttempts) {
        if (!onlySidSet.has(sending.sid)) continue;
        const attempt = sending.orch.getAttempt(id);
        if (attempt && !isTerminalAttemptStatus(attempt.status)) {
          partialScope.add(id);
          cancelledAttemptIds.add(id);
          partialSendingIds.push(id);
        }
      }
    } else if (opts.attemptIds) {
      for (const id of opts.attemptIds) {
        if (id) cancelledAttemptIds.add(id);
      }
    }
    // 代际先自增：即使此刻还没有 watcher（send 与 wait 之间），正在跑的
    //   runGroupChatTurn 也能在开等之前看到「我已经被中断了」。
    //   局部打断（onlySidSet / attemptIds）只动目标成员，不递增整房中断代际，以免误伤同轮其他成员。
    const scope = opts.attemptIds || (onlySidSet ? partialScope : null);
    if (!scope && !onlySidSet) rateRetry.cancel(meetingId);
    if (!scope && !onlySidSet) meetingInterruptSeq.set(key, (meetingInterruptSeq.get(key) || 0) + 1);
    if (onlySidSet && reason === 'user_interrupt_redirect') {
      meetingRedirectSeq.set(key, (meetingRedirectSeq.get(key) || 0) + 1);
    }
    // 停止本轮：终端里按 ESC 往往不发收尾钩子，等你确认的记账清掉，免得下一轮误进「等你处理」（m15 P1-2）。
    if (!scope && !onlySidSet) for (const sid of sids) clearPtyWait(sid);
    // Kimi 被停下时 wire 里不写回合结束：当场记成空闲，下一条不用等它（复审 P1-1 方案 A 的排队只等真在答的那一轮）。
    if (!scope && !onlySidSet) for (const sid of sids) transcriptTap?.kimiMarkIdle?.(sid);
    let queueError = null;
    try {
      const orch = orchestratorFor(meetingId);
      if (!scope && !onlySidSet && opts.cancelQueued !== false && orch.finishRoomQueue('cancelled', null, '已停止本轮，这条未发出')) {
        emitGroupChat('groupchat:room-state', { meetingId, revision: orch.state.revision });
      }
    } catch (error) {
      queueError = '排队消息已停止，取消状态保存失败：' + error.message;
      warn('[groupchat] room queue cancellation could not be persisted:', error.message);
    }

    const stopped = new Set();
    const stoppedAttemptIds = [];
    const nativeHandled = new Set();
    const nativeSignaled = new Set();
    const awaitingStopConfirm = new Set();
    const otherActiveSids = scope ? new Set(matchingActiveWatchers(item => !scope.has(item.attemptId)).map(item => item.sid)) : new Set();
    if (scope) {
      for (const [id, sending] of sendingAttempts) {
        const attempt = scope.has(id) ? null : sending.orch.getAttempt(id);
        if (attempt && !isTerminalAttemptStatus(attempt.status)) otherActiveSids.add(sending.sid);
      }
    }
    for (const watcher of matchingActiveWatchers(item => item.meetingId === meetingId && sids.includes(item.sid)
      && (!onlySidSet || onlySidSet.has(item.sid))
      && (!scope || (onlySidSet && !scope.size) || !item.attemptId || scope.has(item.attemptId)))) {
      const { sid } = watcher;
      const session = sessionManager.getSession(sid);
      const kind = (session && session.kind) || 'unknown';
      let partialText = '';
      try {
        const streamed = groupChatWatcher.extractStreamingText(sid, kind);
        if (streamed && streamed.text) partialText = String(streamed.text);
      } catch (e) {
        warn('[groupchat] interrupt extractStreamingText threw:', e && e.message);
      }
      try {
        const identity = watcher.getAttemptIdentity && watcher.getAttemptIdentity();
        if (watcher.interruptsNativeTurn) nativeHandled.add(sid);
        const signaled = watcher.interrupt(otherActiveSids.has(sid) ? '' : partialText, reason,
          { signal: !nativeSignaled.has(sid) && !otherActiveSids.has(sid) });
        if (watcher.interruptsNativeTurn && signaled) nativeSignaled.add(sid);
        if (watcher.awaitingStopConfirm) awaitingStopConfirm.add(sid);
        stopped.add(sid);
        if (identity && identity.attemptId) stoppedAttemptIds.push(identity.attemptId);
      } catch (e) {
        warn('[groupchat] interrupt watcher threw:', e && e.message);
      }
    }

    // File handoff can precede the old reply's final event. Interrupt the bound executor even
    // when that late event already settled its chat watcher; membership still limits the target.
    const explicit = (Array.isArray(opts.targetSids) ? opts.targetSids : []).filter(sid => sids.includes(sid));
    const signalTargets = onlySidSet
      ? [...new Set([...stopped, ...[...onlySidSet].filter(sid => memberTurnActive(sid))])]
      : explicit.length ? [...new Set([...stopped, ...explicit])]
        : (scope || stopped.size > 0) ? [...stopped] : sidsStillBusy(sids);
    const signaled = [...nativeSignaled, ...signalInterruptToPty(
      signalTargets.filter(sid => !nativeHandled.has(sid) && !otherActiveSids.has(sid)), { repeat: !scope && !onlySidSet })];
    // 按 attempt / onlySids 精确停止（工作流 / 小队 / 局部单成员打断）：停下的成员同样清掉等你确认的记账（m15 #1131 P2-2）。
    if (scope || onlySidSet) {
      for (const sid of new Set([...stopped, ...(onlySidSet || [])])) {
        clearPtyWait(sid);
        transcriptTap?.kimiMarkIdle?.(sid);
      }
    }
    if (onlySidSet) {
      const mergedStoppedAttemptIds = [...new Set([...stoppedAttemptIds, ...partialSendingIds])];
      let turnNum = null;
      try { turnNum = groupchat.getOrchestrator(getHubDataDir(), meetingId).state.currentTurn || null; } catch {}
      try {
        emitGroupChat('groupchat-turn-interrupted', {
          meetingId,
          turnNum,
          partial: true,
          stopped: [...stopped],
          stoppedAttemptIds: mergedStoppedAttemptIds,
          signaled,
          reason,
        });
      } catch (e) { warn('[groupchat] partial interrupt emit threw:', e && e.message); }
      return {
        ok: true,
        partial: true,
        stopped: [...stopped],
        stoppedAttemptIds: mergedStoppedAttemptIds,
        signaled,
        turnNum,
        ...(awaitingStopConfirm.size ? { awaitingStopConfirm: [...awaitingStopConfirm] } : {}),
      };
    }
    if (scope) return { ok: true, stopped: [...stopped], stoppedAttemptIds, signaled };

    // 有轮正卡在 sendToPty（watcher 还没建）时不要抢着收 idle：那一轮马上会在
    //   开等之前读到中断代际并自己以 interrupted 收敛，这里插一脚只会让 UI 闪。
    const pendingDispatch = (meetingInFlightTurns.get(key) || 0) > 0;
    let turnNum = null;
    try {
      const orch = groupchat.getOrchestrator(getHubDataDir(), meetingId);
      turnNum = orch.state.currentTurn || null;
      // 兜底收敛：既没有在跑 watcher、也没有在飞的派发（Hub 重启残留 / 状态悬空）时，
      //   仍把 orchestrator 的进行中轮收回 idle，绝不留"永久思考中"。
      // 这一轮确实在进行（有成员在答、或轮次还没收回待命）才算「停止了这一轮」：房间已空闲时晚点的停止、
      // 取消还在排队 / 等唤醒的下一条（currentTurn 仍是已完成的上一轮）都不给上一轮打标（复核 55b83ad37 P1-1）。
      const turnInProgress = !!turnNum && (stopped.size > 0 || orch.state.currentMode !== 'idle');
      if (stopped.size === 0 && !pendingDispatch && orch.state.currentMode !== 'idle' && turnNum) {
        orch.clearTurnInProgress(turnNum, orch.state.activeRun && orch.state.activeRun.runId);
      }
      // 用户停止（整房停止、工作流 / 小队停止）：这一轮的用户发言标「已停止」，没收到它的成员下一轮不去回应它（真机 S5）。
      // 强制结束、Hub 重启收尾不打标（负责人 #730）；守卫改道不经过这里。
      if (turnInProgress && !USER_STOP_NO_MARK.has(reason)) orch.markTurnUserStopped?.(turnNum);
    } catch (e) {
      warn('[groupchat] interrupt orchestrator sync threw:', e && e.message);
    }

    log(`[groupchat] user interrupted meeting ${meetingId}: settled ${stopped.size} in-flight AI(s), signaled ${signaled.length}, pendingDispatch=${pendingDispatch}`);
    try {
      const orch = orchestratorFor(meetingId);
      emitGroupChat('groupchat-turn-interrupted', {
        meetingId,
        turnNum,
        runId: orch.state.activeRun && orch.state.activeRun.runId || null,
        stopped: [...stopped],
        stoppedAttemptIds,
        signaled,
        reason,
        pendingDispatch,
      });
    } catch (e) {
      warn('[groupchat] interrupt sendToRenderer threw:', e && e.message);
    }
    const failedExplicit = explicit.filter(sid => !signaled.includes(sid));
    const stopError = queueError || (failedExplicit.length ? '执行席位的中断信号未送达；自动派工已暂停' : null);
    return { ok: !stopError, ...(stopError ? { reason: stopError } : {}), stopped: [...stopped], stoppedAttemptIds, signaled, turnNum, pendingDispatch,
      ...(awaitingStopConfirm.size ? { awaitingStopConfirm: [...awaitingStopConfirm] } : {}) };
  }

  // 没有 watcher 但 PTY 可能仍在跑（send 与 wait 之间被叫停）：对本 meeting 里
  //   groupChatReady 过的成员一律补一发 ESC，宁可多按一次也不留失控的 CLI。
  function sidsStillBusy(sids) {
    const out = [];
    for (const sid of sids) {
      try {
        if (sessionManager.getGroupChatReady && sessionManager.getGroupChatReady(sid)) out.push(sid);
      } catch { /* 会话已关闭 */ }
    }
    return out;
  }

  function signalInterruptToPty(sids, { repeat = true } = {}) {
    const signaled = [];
    for (const sid of sids || []) {
      try {
        const native = sessionManager.getNativeClaude?.(sid)
          || sessionManager.getNativeSession?.(sid) || sessionManager.getNativeCodex?.(sid);
        if (native) {
          // 卡片成员还在启动、没有回合：没有可停的，这一轮由投递前的 shouldSubmit 结算成「已停止（成员还没收到这条）」。
          // 不调 interrupt——main 的 AcpSession.interrupt 在启动中会取消启动（杀掉成员进程），整房停止不该连成员一起停掉（并入 main，负责人 #793）。
          const starting = typeof native.cancelStart === 'function' && !native.active && native.runtime?.connection === 'connecting';
          if (!starting) native.interrupt().catch(error => native.emit('action-error', error.message));
          signaled.push(sid);
          continue;
        }
        sessionManager.writeToSession(sid, INTERRUPT_KEY);
        signaled.push(sid);
        // 终端里按 Esc 打断后往往不发收尾钩子，回合标记会一直留在「在跑」：下一次发送前清残留时，
        // 两次 Esc 被当成会打断回合而跳过，停止后放回输入框的整段任务就清不掉（#1419，Issue #928）。这里记成中止；
        // 若 CLI 其实还没停稳，屏幕上的 Running 行仍会拦住清残留的 Esc。
        try { sessionManager.noteAgentTurnFinished?.(sid, { abortedAt: Date.now(), message: 'groupchat-interrupt' }); }
        catch (e) { warn('[groupchat] interrupt turn bookkeeping threw:', e && e.message); }
        for (let i = 1; repeat && i < INTERRUPT_KEY_REPEAT; i += 1) {
          const t = setTimeout(() => {
            try { sessionManager.writeToSession(sid, INTERRUPT_KEY); }
            catch (e) { warn('[groupchat] interrupt repeat write threw:', e && e.message); }
          }, INTERRUPT_KEY_GAP_MS * i);
          t.unref?.();
        }
      } catch (e) {
        warn(`[groupchat] interrupt write to ${String(sid).slice(0, 8)} threw:`, e && e.message);
      }
    }
    return signaled;
  }

  function roomHasCard(meeting) {
    return (meeting?.subSessions || []).some(sid => {
      const session = sessionManager.getSession(sid);
      if (session) return isNativeMember(session);
      try { return isNativeMember(loadSessionMeta?.(sid)); }
      catch (error) { warn('[groupchat] member channel lookup failed:', error.message); return false; }
    });
  }

  function reserveMemberDispatch(sid) {
    const previous = memberDispatchTails.get(sid);
    let done;
    const own = new Promise(resolve => { done = resolve; });
    const tail = previous ? previous.then(() => own) : own;
    memberDispatchTails.set(sid, tail);
    void tail.then(() => {
      if (memberDispatchTails.get(sid) === tail) memberDispatchTails.delete(sid);
    });
    return {
      ready: previous,
      release: done,
    };
  }

  async function dispatchGroupChatTurn(meetingId, args = {}) {
    const key = String(meetingId || '');
    const meeting = meetingManager.getMeeting(meetingId);
    const hasCard = meeting?.groupChat && roomHasCard(meeting);
    const retryTurn = args.dispatchMode === 'retry' && Number(args.reuseTurnNum);
    if (!args.silent && !retryTurn && !args.reuseTurnNum) rateRetry.cancel(meetingId);
    if (retryTurn && hasCard && args.targetMemberIds?.length === 1) {
      const index = (meeting.subSessions || []).findIndex((_sid, i) =>
        (meeting.slotSpecs?.[i]?.memberId || `m${i + 1}`) === args.targetMemberIds[0]);
      const sid = meeting.subSessions?.[index];
      if (!sid) return { status: 'error', reason: '该成员已离开群聊' };
      const retryKey = memberRetryKey(meetingId, sid, retryTurn);
      if (pendingMemberRetries.has(retryKey)) return { status: 'already_queued', reason: 'retry_already_queued' };
      if (!rateRetry.active(args._rateRetry)) rateRetry.cancel(meetingId, sid, retryTurn);
      const orch = orchestratorFor(meetingId);
      const original = orch.state.messages.find(m => m.role === 'assistant' && m.sid === sid
        && m.turnNum === retryTurn && !m.supplementReply && !m.sourceMessage && m.status !== 'progress_update');
      const retry = { originalAttemptId: original?.attemptId, originalAnswer: orch.answerFileFor(retryTurn, sid),
        abort: new AbortController() };
      pendingMemberRetries.set(retryKey, retry);
      const reservation = reserveMemberDispatch(sid);
      const stopSeq = meetingInterruptSeq.get(key) || 0;
      const shouldDispatch = () => !retry.recovered && (meetingInterruptSeq.get(key) || 0) === stopSeq
        && (!args.shouldDispatch || args.shouldDispatch());
      const setRetryQueued = queued => {
        if (pendingMemberRetries.get(retryKey) !== retry) return;
        if (orch.setMemberRetryQueued(sid, retryTurn, queued)) {
          emitGroupChat('groupchat:room-state', { meetingId });
        }
      };
      try {
        if (reservation.ready || memberTurnActive(sid)) setRetryQueued(true);
        if (reservation.ready) await reservation.ready;
        const result = retry.recovered ? null : await runGroupChatTurn(meetingId,
          { ...args, shouldDispatch, _detachedSid: sid, _setRetryQueued: setRetryQueued, _memberRetry: retry });
        return retry.recovered ? { status: 'recovered', reason: MEMBER_RETRY_RECOVERED_TEXT } : result;
      } finally {
        reservation.release();
        if (pendingMemberRetries.get(retryKey) === retry) {
          setRetryQueued(false);
          pendingMemberRetries.delete(retryKey);
        }
      }
    }
    const dispatchIntent = args.dispatchIntent === 'queue' || args.dispatchIntent === 'interrupt'
      ? args.dispatchIntent
      : null;
    const activeWatcherSids = [...new Set(matchingActiveWatchers(w => w.meetingId === meetingId).map(w => w.sid))];
    const activeSendingSids = [];
    if (meeting && Array.isArray(meeting.subSessions)) {
      for (const [id, sending] of sendingAttempts) {
        if (!meeting.subSessions.includes(sending.sid)) continue;
        const attempt = sending.orch.getAttempt(id);
        if (attempt && !isTerminalAttemptStatus(attempt.status)) activeSendingSids.push(sending.sid);
      }
    }
    const relayPendingSids = relayPendingSidsByMeeting.get(key) || [];
    const unfinishedSids = [...new Set([...activeWatcherSids, ...activeSendingSids, ...relayPendingSids])];
    const hasActiveRun = (meetingInFlightTurns.get(key) || 0) > 0 || unfinishedSids.length > 0;
    const interruptOrch = dispatchIntent === 'interrupt' && meeting?.groupChat && !args.silent && !retryTurn && !args.reuseTurnNum
      ? orchestratorFor(meetingId) : null;
    const hasQueuedRoomMsg = !!interruptOrch?.state?.messages?.some(m => m.roomQueueStatus === 'queued');
    let dispatchSeq = null;
    let interruptedBeforeFollowUp = [];
    if (dispatchIntent === 'interrupt' && interruptOrch && (hasActiveRun || hasQueuedRoomMsg)) {
      // 先取消旧排队消息，防止已排队消息抢在「打断立刻发」前面执行（P0-1）。
      try {
        if (interruptOrch.finishRoomQueue('cancelled', null, '已改由新指令打断发送')) {
          emitGroupChat('groupchat:room-state', { meetingId, revision: interruptOrch.state.revision });
        }
      } catch (e) {
        warn('[groupchat] cancel queued room messages before redirect threw:', e && e.message);
      }
      meetingRedirectSeq.set(key, (meetingRedirectSeq.get(key) || 0) + 1);
      // 单独推进 dispatchSeq（不走全员 supersedeActiveWatchersForMeeting），确保旧轮收尾带 superseded:true 不冲掉新轮思考态。
      dispatchSeq = (meetingDispatchSeq.get(key) || 0) + 1;
      meetingDispatchSeq.set(key, dispatchSeq);
      meetingTerminalHandoffSeq.delete(key);
      meetingHandoffSeq.delete(key);
      const runningToStop = [...new Set([...activeWatcherSids, ...activeSendingSids])];
      if (runningToStop.length) {
        try {
          interruptMeetingTurn(meetingId, {
            onlySids: runningToStop,
            reason: 'user_interrupt_redirect',
            cancelQueued: false,
          });
        } catch (e) {
          warn('[groupchat] partial interrupt before redirect threw:', e && e.message);
        }
      }
      interruptedBeforeFollowUp = unfinishedSids;
      // #3608：未显式 @ 成员时，默认只对刚被打断的未完成成员发送新指令，不重复打扰已答完好内容的成员。
      if (args.onlyInterruptedIfNoMention !== false && unfinishedSids.length > 0) {
        const routeRoster = groupRosterWithDormant(meeting);
        const mentioned = parseGroupTargets(args.userInput || '', routeRoster, meeting.participants, true);
        const hasExplicitMention = mentioned.mentions.length > 0;
        const followUpSids = resolveInterruptFollowUpSids({
          interruptedSids: unfinishedSids,
          selectedSids: args.recipientSids !== undefined ? args.recipientSids : require('../../core/groupchat-recipients').selectedSids(meeting),
          mentionedSids: (mentioned.targets || []).map(m => m.sid),
          hasExplicitMention,
          onlyInterruptedIfNoMention: true,
        });
        if (followUpSids.length) args = { ...args, recipientSids: followUpSids };
      }
    }

    const orch = meeting?.groupChat && (hasCard || args.retryRoomMessageId || groupChatTurnQueue.has(key) || (dispatchIntent === 'queue' && hasActiveRun))
      ? orchestratorFor(meetingId) : null;
    const forceRoomQueue = dispatchIntent === 'queue' && hasActiveRun;
    const serialRoom = !!orch && !args.silent && !args.reuseTurnNum && !args.workflowRun && !args.fileHandoff
      && dispatchIntent !== 'interrupt'
      && args.appendUserMessage !== false
      && (args.displayUserInput === undefined || args.displayUserInput === args.userInput)
      && (args.retryRoomMessageId || forceRoomQueue || (usesRoomQueue(meeting)
        && (hasCard || orch.state.messages.some(message => message.roomQueueStatus === 'queued'))));
    let queuedMessage = null;
    if (serialRoom) {
      queuedMessage = orch.queueRoomMessage(args);
      if (!queuedMessage) return { status: 'error', reason: '这条消息已安排发送或已取消' };
      if (args.retryRoomMessageId) args = {
        userInput: queuedMessage.roomQueueInput, displayUserInput: queuedMessage.content, clientMessageId: queuedMessage.clientMessageId,
        targetMemberIds: queuedMessage.roomQueueTargets, recipientSids: queuedMessage.roomQueueRecipients,
      };
      emitGroupChat('groupchat:room-state', { meetingId, revision: orch.state.revision });
    } else if (args.retryRoomMessageId) {
      return { status: 'error', reason: '此群聊已关闭' };
    }
    // 真实用户发送（非 silent 内部编排）进来时，先抢占结算上一轮没答完的 AI，再排队 ——
    //   这样上一轮立刻收尾、本轮几乎零延迟开跑。dispatchSeq 供 runGroupChatTurn 判断
    //   自己完成时是否已被更新的轮抢占（决定给前端的 superseded flag）。
    //   当 dispatchIntent === 'queue' 时明确要求安全排队不打断当前轮，跳过抢占结算；
    //   当 dispatchIntent === 'interrupt' 时上面已对未完成成员做过精准局部打断，不再全员 supersede。
    if (retryTurn) {
      const meeting = meetingManager.getMeeting(meetingId);
      if (meeting) {
        const memberIds = new Set(args.targetMemberIds || []);
        const sids = new Set(groupMembersForMeeting(meeting, { includeDormant: true })
          .filter(member => memberIds.has(member.memberId)).map(member => member.sid));
        if (sids.size) supersedeActiveWatchersForMeeting(meetingId, false, { sids, turnNum: retryTurn });
      }
    } else if (!args.silent && !serialRoom && dispatchIntent !== 'queue' && dispatchIntent !== 'interrupt') {
      dispatchSeq = (meetingDispatchSeq.get(key) || 0) + 1;
      meetingDispatchSeq.set(key, dispatchSeq);
      meetingTerminalHandoffSeq.delete(key);
      // 编排群总是按文件交接：任何一轮新派发都不把在干活的成员标成「被抢占」。
      const fileHandoff=(args.fileHandoff === true && (DevFile.enabled(meetingManager.getMeeting(meetingId)) || require('../../core/delivery-workflow').enabled(meetingManager.getMeeting(meetingId))))
        || OrchestrationRules.enabled(meetingManager.getMeeting(meetingId));
      if(fileHandoff)meetingHandoffSeq.set(key,dispatchSeq);else meetingHandoffSeq.delete(key);
      try { supersedeActiveWatchersForMeeting(meetingId, fileHandoff); }
      catch (e) { warn('[groupchat] preempt supersede threw:', e && e.message); }
    } else if (!args.silent && !serialRoom && dispatchIntent === 'interrupt' && dispatchSeq == null) {
      dispatchSeq = (meetingDispatchSeq.get(key) || 0) + 1;
      meetingDispatchSeq.set(key, dispatchSeq);
      meetingTerminalHandoffSeq.delete(key);
      meetingHandoffSeq.delete(key);
    }
    const previous = groupChatTurnQueue.get(key) || Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      if (!queuedMessage) {
        const res = await runGroupChatTurn(meetingId, { ...args, _dispatchSeq: dispatchSeq });
        return interruptedBeforeFollowUp.length ? { ...res, interruptedSids: interruptedBeforeFollowUp } : res;
      }
      const stillQueued = () => queuedMessage.roomQueueStatus === 'queued'
        && orch.roomQueueMessage(queuedMessage.id) === queuedMessage;
      if (!stillQueued()) return { status: 'cancelled', persisted: true };
      let result;
      try {
        result = await runGroupChatTurn(meetingId, { ...args, _roomQueueMessageId: queuedMessage.id });
      } catch (error) {
        result = { status: 'error', reason: error.message };
      }
      try {
        if (stillQueued() && orch.finishRoomQueue('not_sent', queuedMessage.id, result.reason)) {
          emitGroupChat('groupchat:room-state', { meetingId, revision: orch.state.revision });
        }
      } catch (error) {
        warn('[groupchat] room queue failure status could not be persisted:', error.message);
      }
      return { ...result, ...(queuedMessage.roomQueueStatus === 'cancelled' ? { status: 'cancelled' } : {}),
        persisted: true, roomQueueMessageId: queuedMessage.id };
    });
    groupChatTurnQueue.set(key, task);
    task.finally(() => {
      if (groupChatTurnQueue.get(key) === task) groupChatTurnQueue.delete(key);
    }).catch(() => {});
    return task;
  }

  function memberTurnActive(sid) {
    // 原生会话已关闭或连接已断时残留的 active 不算在跑（复核 f70cdd5b0 P0-3：停止超时断线后，单成员重发不再干等 30 分钟）。
    const native = sessionManager.getNativeSession?.(sid);
    const nativeActive = !!native?.active && !native.closed && native.runtime?.connection !== 'disconnected';
    return !!(sessionManager.isAgentTurnActive?.(sid) || nativeActive || serialMemberBusy(sid)
      || matchingActiveWatchers(watcher => watcher.sid === sid).length);
  }

  // Kimi、千问终端成员上一轮还没答完（复审 P1-1 方案 A）：新消息只对这一位排队，其他成员照常立刻收到。
  //   千问终端会话类：pending 或 runtime 在 running / waiting（它此时直接拒收新消息）；
  //   Kimi：wire 记录里当前回合还没出最终回答（此时再发，晚到的上一轮回答会被本轮收走）。
  // 会话还在（休眠时真实 SessionManager 的 getSession 取不到；退出、关闭、正在收起的也不算）。
  function memberSessionAlive(sid) {
    const session = sessionManager.getSession(sid);
    return !!session && !['dormant', 'closed', 'exited', 'suspending'].includes(session.status);
  }

  function serialMemberBusy(sid, kind) {
    const session = sessionManager.getSession(sid);
    // 休眠（getSession 取不到）、退出或关闭的会话不会再答：不算忙，排队的这条立刻往下走，不干等 2 分钟（复审二 P1-2）。
    if (!memberSessionAlive(sid)) return false;
    if (!serialTerminalMember(session.kind ? session : { ...session, kind })) return false;
    const native = sessionManager.getNativeSession?.(sid);
    if (native && !native.closed && (native.pending || ['running', 'waiting'].includes(native.runtime?.state))) return true;
    return !!transcriptTap?.kimiTurnBusy?.(sid, undefined, sessionManager.getGroupChatLastActivity?.(sid));
  }

  // Kimi：发出之前就记成「在答」，发不出去再撤销（复审二 P0-1：发出后到读到这一轮提问之间，连发也要排队）。
  function markKimiSending(t) {
    return /^kimi(?:-resume)?$/.test(String(t.kind || '')) ? (transcriptTap?.kimiMarkBusy?.(t.sid) ?? null) : null;
  }
  function unmarkKimiSending(t, mark) {
    if (mark != null) transcriptTap?.kimiMarkIdle?.(t.sid, mark);
  }

  async function waitSerialMemberIdle(sid, kind, stopped, timeoutMs) {
    const until = Date.now() + (Number(timeoutMs) > 0 ? Number(timeoutMs) : 30 * 60_000);
    while (serialMemberBusy(sid, kind) && !stopped() && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }

  async function runGroupChatTurn(meetingId, {
    userInput,
    turnTimeoutMs,
    targetMemberIds,
    recipientSids,
    silent,
    allowActiveExtend,
    appendUserMessage,
    reuseTurnNum,
    dispatchMode,
    displayUserInput,
    dispatchPresentation,
    workflowRun,
    clientMessageId,
    _dispatchSeq,
    _roomQueueMessageId,
    _detachedSid,
    _setRetryQueued,
    _memberRetry,
    _rateRetry,
    shouldDispatch,
    onSubmission,
    // 成员在等用户确认模型（core/group-chat-watcher.js ensureModelBeforeSubmission）：小队据此在进度条上点名（#1363 C）。
    onModelWait,
    // 小队模式：同一轮里每位成员各收各的任务（memberId → 文本）；没给的成员仍收 userInput。
    perMemberInput,
    // 小队派成员（#1155）：到时限仍在干活自动续等，进度条显示只读状态；这一棒结束时收起。
    squadMember,
    onAutoExtend,
    onAutoExtendEnd,
    onBackgroundWait,
    onBackgroundLate,
    squadRunKey,
    replyMode,
    relayOrder,
    dutyHatOrder,
  } = {}) {
    if (shouldDispatch && !shouldDispatch()) return { status: 'error', cancelledBeforeDispatch: true, reason: '文件进度已变化或用户已停止', turnNum: null };
    const turnStartedAt = Date.now();
    // 在飞派发计数（2026-07-29 maintainer）：给 interruptMeetingTurn 区分「真没人在跑」
    //   和「有轮正卡在 sendToPty」。silent 内部编排不计入（不属于用户可见轮）。
    const inFlightKey = String(meetingId || '');
    const bindingIds = [];
    const reservations = new Map();
    let detachedRunId = null;
    if (!silent) meetingInFlightTurns.set(inFlightKey, (meetingInFlightTurns.get(inFlightKey) || 0) + 1);
    try {
      const meeting = meetingManager.getMeeting(meetingId);
      if (!meeting || !meeting.groupChat) {
        return { status: 'error', reason: 'not group chat meeting', turnNum: null };
      }
      // 运行中中断的竞态门（2026-07-29 maintainer）：记下本轮开跑时的中断代际。
      //   sendToPty 可能要跑几秒，用户在这段窗口点「停止」时 activeWatchers 里还没有
      //   本轮 watcher，中断会落空 → 本轮随后开始等待、永远等不到 → 永久"思考中"。
      const interruptKey = String(meetingId || '');
      const interruptSeqAtStart = meetingInterruptSeq.get(interruptKey) || 0;
      const interruptedSinceStart = () => (meetingInterruptSeq.get(interruptKey) || 0) !== interruptSeqAtStart;
      const redirectSeqAtStart = meetingRedirectSeq.get(interruptKey) || 0;
      const redirectedSinceStart = () => (meetingRedirectSeq.get(interruptKey) || 0) !== redirectSeqAtStart;
      const isAttemptCancelled = (t) => !!(t && t.attemptId && cancelledAttemptIds.has(t.attemptId));
      const isTargetStopped = (t) => interruptedSinceStart() || redirectedSinceStart() || isAttemptCancelled(t);
      // 按电脑配置分档（2026-12-03）：这轮目标里有被休眠的成员时先唤醒；全都发不出去就如实返回原因；唤醒期间用户点了停止就不再派发。
      if (typeof prepareTurnTargets === 'function') {
        let woken = null;
        try {
          const awakeMembers = groupMembersForMeeting(meeting);
          const restartCardSids = [];
          if (!silent && awakeMembers.length < meeting.subSessions?.length && usesRoomQueue(meeting)) {
            const latestBySid = new Map(Object.values(orchestratorFor(meetingId).state.attempts || {})
              .filter(attempt => attempt?.sid).map(attempt => [attempt.sid, attempt]));
            for (const [sid, attempt] of latestBySid) {
              if (attempt.recoveryReason === 'hub_restart' && attempt.nativeOnly === true) restartCardSids.push(sid);
            }
          }
          // 排队的这条已轮到自己、有成员在休眠：等的是唤醒，不是上一条（气泡写「正在唤醒成员…」，负责人 #544）。
          const wakingQueued = !!_roomQueueMessageId && awakeMembers.length < (meeting.subSessions?.length || 0);
          if (wakingQueued) markRoomQueueWaking(meetingId, _roomQueueMessageId, true);
          try {
            // 正文点名能否盖过头像快照：与下方正式路由同一个判断（编排房、工作流等不盖），唤醒只叫醒真正的收件人。
            const mentionOverride = recipientSids !== undefined && !silent && !workflowRun && !meeting.orchestration?.enabled
              && !meeting.serialWorkflow?.enabled && !DevFile.enabled(meeting) && !DevDiscuss.isDiscussing(meeting);
            woken = await prepareTurnTargets(meeting, { targetMemberIds, recipientSids, userInput, silent, mentionOverride,
              restartCardSids, awakeMembers, isInterrupted: () => interruptedSinceStart() || redirectedSinceStart() });
          } finally { if (wakingQueued) markRoomQueueWaking(meetingId, _roomQueueMessageId, false); }
        } catch (error) { warn('[groupchat] wake dormant members failed:', error && error.message); }
        if (woken && woken.abort) return { status: 'error', reason: woken.reason, wakeFailed: true, turnNum: null };
        if ((woken && woken.interrupted) || interruptedSinceStart() || redirectedSinceStart()) return { status: 'error', cancelledBeforeDispatch: true, reason: '已停止本轮', turnNum: null };
      }
      const members = groupMembersForMeeting(meeting);
      if (members.length === 0) return { status: 'no_subs', reason: '当前没有在线成员，消息未发出。请唤醒成员后重发。', turnNum: null };
      if(recipientSids!==undefined)targetMemberIds=require('../../core/groupchat-recipients').memberIds(meeting,recipientSids);
      const explicitTargetIds = Array.isArray(targetMemberIds)
        ? targetMemberIds.map(x => String(x || '').toLowerCase()).filter(Boolean)
        : [];
      // 路由按「醒着 + 休眠」的全体成员解（负责人 #879/#885）：@休眠成员不再认不出、错发给醒着的；
      // 解出的目标再分流——醒着的派发，唤醒后仍在休眠的立刻结算「没唤醒、这条没发给它」（见下方 dormantTargets）。
      const routeRoster = groupRosterWithDormant(meeting);
      const awakeSids = new Set(members.map(m => m.sid));
      let routed = explicitTargetIds.length
        ? {
            targets: routeRoster.filter(m => explicitTargetIds.includes(String(m.memberId || '').toLowerCase())),
            mentions: explicitTargetIds,
          }
        : parseGroupTargets(userInput || '', routeRoster, meeting.participants);
      // 普通群聊的头像快照是默认收件人；本条消息的有效点名优先，不改头像。
      if (recipientSids !== undefined && !silent && !workflowRun && !meeting.orchestration?.enabled
          && !meeting.serialWorkflow?.enabled && !DevFile.enabled(meeting) && !DevDiscuss.isDiscussing(meeting)) {
        const mentioned = parseGroupTargets(userInput || '', routeRoster, meeting.participants, true);
        if (mentioned.mentions.length && !mentioned.mentions.includes('all')) routed = mentioned;
      }
      const targetMembers = (routed.targets || []).filter(m => awakeSids.has(m.sid));
      const dormantTargets = (routed.targets || []).filter(m => !awakeSids.has(m.sid));
      if (_rateRetry && (!shouldDispatch?.() || !isAcpCard(sessionManager.getSession(_detachedSid)))) {
        return { status: 'error', cancelledBeforeDispatch: true };
      }
      if (_detachedSid && !targetMembers.some(member => member.sid === _detachedSid)) {
        return { status: 'error', reason: '找不到原成员的会话，消息未发出' };
      }
      if (_roomQueueMessageId) {
        // Do not reserve an idle seat while this whole room turn waits for a
        // different seat. An independent retry can still use that idle seat.
        while (!interruptedSinceStart()) {
          const occupied = targetMembers.map(member => memberDispatchTails.get(member.sid)).filter(Boolean);
          if (!occupied.length) {
            for (const member of targetMembers) reservations.set(member.sid, reserveMemberDispatch(member.sid));
            break;
          }
          await Promise.all(occupied);
        }
      }
      if (_detachedSid && memberTurnActive(_detachedSid)) {
        _setRetryQueued?.(true);
        const until = Date.now() + (Number(turnTimeoutMs) || 30 * 60_000);
        while (!interruptedSinceStart() && (!shouldDispatch || shouldDispatch())
            && memberTurnActive(_detachedSid) && Date.now() < until) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        // 等的过程中用户点了停止：按已取消结算（中断可能还没在 100 毫秒内收尾，不能报「仍在处理」，审查 P2-2）。
        if (interruptedSinceStart() || (shouldDispatch && !shouldDispatch())) {
          return { status: 'cancelled', reason: '已停止，本条未发出' };
        }
        if (memberTurnActive(_detachedSid)) {
          return { status: 'error', reason: '该成员仍在处理上一条消息，本条重发未发出' };
        }
      }
      if ((_roomQueueMessageId || _detachedSid) && (interruptedSinceStart() || (shouldDispatch && !shouldDispatch()))) {
        return { status: 'cancelled', reason: '已停止，本条未发出' };
      }
      if (DevFile.enabled(meeting) || require('../../core/delivery-workflow').enabled(meeting)) {
        const historyOrch=groupchat.getOrchestrator(getHubDataDir(),meetingId);
        const waiting=()=>{
          const receipts=Object.values(historyOrch.state.devChatHistory?.receipts || {});
          const attempts=Object.values(historyOrch.state.attempts || {});
          return targetMembers.filter(member=>{
            const session=sessionManager.getSession(member.sid);
            // Only the latest dispatched attempt can occupy this seat. Older
            // receipts remain collectable without becoming extra send gates.
            const attempt=attempts.filter(a=>a.sid===member.sid).at(-1);
            if (!isNativeSession(session)) {
              const receipt=attempt ? receipts.find(r=>r.sid===member.sid && r.attemptId===attempt.attemptId)
                : receipts.filter(r=>r.sid===member.sid).at(-1);
              return !!(receipt?.handedOffAt && !receipt.sourceCompletedAt);
            }
            if (!attempt || !(attempt.status==='handed_off' || receipts.some(r=>r.attemptId===attempt.attemptId && r.handedOffAt))) return false;
            const native=(sessionManager.getNativeSession?.(member.sid) || sessionManager.getNativeCodex?.(member.sid));
            if (!native) return true;
            const r=native.runtime || {};
            let threadId=attempt.providerThreadId, turnId=attempt.providerTurnId;
            // Older receipts may predate the persisted thread binding. Recover
            // it only from this exact native submission, never the latest turn.
            if (!threadId || !turnId) {
              const submitted=native.receipts?.get(attempt.attemptId)?.result;
              if (submitted?.clientSubmissionId===attempt.attemptId && (!turnId || turnId===submitted.turnId)
                  && (!threadId || threadId===submitted.threadId)) {
                threadId=submitted.threadId; turnId=submitted.turnId;
              } else if (r.submission?.id===attempt.attemptId && r.submission.status==='accepted'
                  && (!turnId || turnId===r.submission.turnId) && (!threadId || threadId===r.threadId)) {
                threadId=r.threadId; turnId=r.submission.turnId;
              }
            }
            return !nativeTurnHasEnded({...session,nativeRuntime:r},{threadId,turnId});
          });
        };
        const waitStart=Date.now();
        if(waiting().length) {
          historyOrch.appendSystemNote(historyOrch.state.currentTurn,'文件已交付，正在等待该席位上一轮 CLI 收尾后接续；已有消息会保留。');
          emitGroupChat('dev-workbench:progress',{meetingId,revision:historyOrch.state.revision});
        }
        // The delivered file already proves the previous stage is done; this only
        // lets the CLI finish its closing words. If the transcript/hook signal
        // never arrives (binding hiccup), proceed after a bounded wait instead of
        // stalling the workflow — the TUI queues a prompt sent while it is busy.
        // Native sessions report their turn state authoritatively and allow one
        // writer only, so they keep the strict wait; the bounded bypass is for
        // PTY seats whose signal comes from transcript binding.
        const SEAT_WAIT_MS=Math.min(Number(turnTimeoutMs) || 90_000,90_000);
        while(waiting().length) {
          if(interruptedSinceStart() || (shouldDispatch && !shouldDispatch()))
            return {status:'error',cancelledBeforeDispatch:true,reason:'文件进度已变化或用户已停止',turnNum:null};
          const nativeWaiting=waiting().some(member=>isNativeSession(sessionManager.getSession(member.sid)));
          if(nativeWaiting) {
            if(Date.now()-waitStart > (Number(turnTimeoutMs) || 30*60_000))
              return {status:'error',reason:'等待上一轮 CLI 收尾超时；请查看原文，确认后继续',turnNum:null};
          } else if(Date.now()-waitStart > SEAT_WAIT_MS) {
            historyOrch.appendSystemNote(historyOrch.state.currentTurn,'未收到该席位上一轮 CLI 的收尾信号，已等待 90 秒，按已交付文件继续派发。');
            emitGroupChat('dev-workbench:progress',{meetingId,revision:historyOrch.state.revision});
            break;
          }
          await new Promise(resolve=>setTimeout(resolve,100));
        }
        // Stop can race the terminal event that made waiting() become false.
        if(interruptedSinceStart() || (shouldDispatch && !shouldDispatch()))
          return {status:'error',cancelledBeforeDispatch:true,reason:'文件进度已变化或用户已停止',turnNum:null};
      }
      // 2026-07-20 maintainer [修#3d]：被勾选但 dormant/不可达的成员以 absent 合入本轮，
      //   不再静默消失（此前卡片全程"思考中"、轮末查无此人）。仅整组发送时统计；
      //   @ 点名/显式 targetMemberIds 时，未被点到的不算缺席。
      const isRoutedSubset = explicitTargetIds.length > 0 || (routed.mentions && routed.mentions.length > 0);
      let absentMembers = [];
      if (!isRoutedSubset && !silent) {
        const targetSidSet = new Set(targetMembers.map(m => m.sid));
        const checkedIdx = new Set(Array.isArray(meeting.participants) ? meeting.participants : (meeting.subSessions || []).map((_s, i) => i));
        absentMembers = (meeting.subSessions || []).map((sid, idx) => ({ sid, idx }))
          .filter(({ sid, idx }) => checkedIdx.has(idx) && !targetSidSet.has(sid) && !dormantTargets.some(m => m.sid === sid))
          .map(({ sid, idx }) => {
            const s = sessionManager.getSession(sid);
            return { sid, label: (s && (s.title || s.kind)) || `AI ${idx + 1}`, status: 'absent', text: '', reason: 'session_not_ready', deliveredIdx: null, promptDelivered: false };
          });
      }
      // 负责人 #879（真机 S31M）：按头像 / 点名发出的一轮，目标里唤醒阶段过后仍在休眠的成员（Hub 重启后休眠的终端成员、
      // 唤醒失败的成员）以前被静默跳过，卡片干等 300 秒没有任何提示。现在立刻结算成「没唤醒，这条没发给它」，
      // 卡片给「恢复后重发」；醒着的成员照常派发。唤醒口径不变（main/groupchat/tier-member-wake.js）。
      // 整组发送和点名子集同一套结算（#885 P1-2）。
      if (!silent && !_detachedSid) {
        for (const member of dormantTargets) {
          if (absentMembers.some(a => a.sid === member.sid)) continue;
          absentMembers.push({ sid: member.sid, label: member.displayName || String(member.sid).slice(0, 8), status: 'errored', text: '',
            reason: DORMANT_NOT_WOKEN_TEXT, deliveredIdx: null, promptDelivered: false, dormantNotWoken: true,
            failure: { ...classifyProviderFailure({ reason: 'card-fallback-member-suspended', notSent: true, force: true }), detail: DORMANT_NOT_WOKEN_TEXT } });
        }
      }
      if (targetMembers.length === 0 && absentMembers.length === 0) {
        return { status: 'error', reason: '请先勾选至少一位 AI 成员，或用 @ 指定成员', turnNum: null };
      }
      if (silent) {
        return await dispatchInternalPrompt(meetingId, meeting, targetMembers, userInput || '', turnTimeoutMs, workflowRun, () => !interruptedSinceStart() && (!shouldDispatch || shouldDispatch()));
      }
      if (!silent) maybeAutoTitleMeetingFromPrompt(meetingId, (typeof displayUserInput === 'string' ? displayUserInput : userInput) || '');

      for (const member of (_detachedSid ? targetMembers : members)) {
        try { transcriptTap.clearStreamingBuf(member.sid); }
        catch (error) { warn('[groupchat] clearStreamingBuf failed:', error && error.message); }
      }

      const hubDataDir = getHubDataDir();
      const orch = groupchat.getOrchestrator(hubDataDir, meetingId);
      // md 存档的表头用群聊标题；改名后下一轮自动跟上。
      orch.setMeetingTitle(meeting.title);
      const requestedTurnNum = Number(reuseTurnNum);
      const isReusedTurn = Number.isInteger(requestedTurnNum) && requestedTurnNum > 0;
      // 每一次逻辑派发都要有一张可追溯的卡片，身份 = run + 步骤 + 尝试 + 收件人。
      // 工作位那一步走 beginTurn 追加 u{n}；评审那一步复用同一轮，必须单独补一张，
      // 否则它收到的指令根本不进消息流（群聊窗口里看不到，2026-09-06 维护者报的就是这个）。
      const dispatchMeta = workflowRun && Number.isInteger(Number(workflowRun.stepIndex))
        ? {
            kind: String(workflowRun.kind || 'workflow'),
            stepIndex: Number(workflowRun.stepIndex),
            attempt: Number(workflowRun.attempt) || 1,
            runId: workflowRun.runId || null,
            toMemberIds: targetMembers.map(m => m.memberId).filter(Boolean),
            toLabels: targetMembers.map(m => m.displayName).filter(Boolean),
            ...(workflowRun.kind==='delivery' && dispatchPresentation ? {
              goal:dispatchPresentation.goal,stageName:dispatchPresentation.stageName,
            } : {}),
          }
        : null;
      if (_memberRetry?.recovered) return;
      const begin = orch.beginTurn(displayUserInput === undefined ? userInput || '' : displayUserInput, {
        turnNum: isReusedTurn ? requestedTurnNum : undefined,
        appendUserMessage: appendUserMessage !== false,
        dispatchMode: dispatchMode || 'group',
        dispatch: dispatchMeta?.kind === 'conversation' ? null : dispatchMeta,
        // 渲染层本地气泡的身份，原样带进权威 user 消息；内部编排（循环/串行）不带。
        // 与上面的 dispatch 元数据互不相干：一个回答「这次派发是谁的第几步」，
        // 一个回答「服务端接手的是不是用户刚按下的那一条」，两者都要留在消息上。
        clientMessageId,
        roomQueueMessageId: _roomQueueMessageId,
        detached: !!_detachedSid,
      });
      if (!begin) return { status: 'cancelled', reason: '已取消（未发出）' };
      _setRetryQueued?.(false);
      const { turnNum, runId } = begin;
      if (_detachedSid) {
        detachedRunId = runId;
        detachedRuns.add(runId);
      }
      // Issue #124：发送失败、缺席在发生时就落成本轮消息，消息流里排在发生的位置；
      //   等 completeTurn 才追加会让它在轮末跳到最底下并就此固化。completeTurn 按 sid 找到这条原地更新。
      const persistImmediateOutcome = (outcome) => {
        if (silent || !outcome || !outcome.sid) return;
        try {
          const member = members.find(m => m && m.sid === outcome.sid);
          const settled = outcome.attemptId ? orch.getAttempt(outcome.attemptId) : null;
          orch.patchTurnResult(turnNum, outcome.sid, {
            text: outcome.text || '',
            status: outcome.status,
            memberId: (member && member.memberId) || undefined,
            speaker: outcome.label || (member && member.displayName) || undefined,
            sourcePrompt: outcome.sourcePrompt,
            statusReason: outcome.reason,
            attemptId: outcome.attemptId,
            runId,
            failure: outcome.failure || null,
            completedAt: settled && settled.completedAt,
          });
        } catch (e) {
          warn('[groupchat] persist immediate outcome failed:', e && e.message);
        }
      };
      if (dispatchMeta && dispatchMeta.kind !== 'conversation' && !begin.didAppendUserMessage) {
        try { orch.appendDispatchMessage(turnNum, userInput || '', dispatchMeta); }
        catch (e) { warn('[groupchat] dispatch card append failed:', e && e.message); }
      }
      // deliveredIdx 必须在补卡之后取：它是「这位成员已经看到这里」的游标，
      // 补卡是 role==='user'（buildDelta 会过滤掉），游标越过它不改变任何人看到的内容。
      const deliveredIdx = orch.state.messages.length - 1;
      // Max, not last: a message renumbered by a changed answer file may sit earlier in the list.
      const deliveredSeq = orch.state.messages.reduce((max, m) => Number.isInteger(m && m.seq) && m.seq > max ? m.seq : max, 0);
      // 缺席成员在游标之后落盘：与原先轮末追加时一样，不算进本轮成员「已经看到」的范围。
      for (const absent of absentMembers) persistImmediateOutcome(absent);
      // 没唤醒的目标成员：当场推给卡片，不等其余成员答完（负责人 #879）。
      for (const absent of absentMembers) if (absent.dormantNotWoken) emitGroupChat('groupchat-partial-update', { meetingId, turnNum, runId, mode: 'group', ...absent });
      const fileMembers = DevFile.enabled(meeting) ? groupMembersForMeeting(meeting, { includeDormant: true }) : [];
      const fileProtocolKey = DevFile.enabled(meeting) ? DevFile.protocolKey(meeting, fileMembers) : null;
      // 群成员名单按群聊成员身份算（含暂时 dormant 的），只给名字 + CLI/模型。
      // 用「本轮是否在线」算会让成员一休眠就被报成「已离开」。
      // 已休眠的成员不在内存里，要按会话记录补进来（#3079 审查：否则休眠成员被报「已离开」，和小队名单矛盾）。
      const roster = groupRosterWithDormant(meeting)
        .map(m => ({ sid: m.sid, name: m.displayName, kind: m.kind, model: m.model }));
      const effectiveReplyMode = normalizeReplyMode(replyMode || meeting.replyMode);
      const useRelay = effectiveReplyMode === REPLY_MODE_RELAY
        && !silent && !workflowRun && !_detachedSid && !isReusedTurn
        && targetMembers.length > 1;
      const buildTargetSpec = (member, relayInfo = null) => {
        const curDeliveredIdx = relayInfo ? Math.max(deliveredIdx, orch.state.messages.length - 1) : deliveredIdx;
        const curDeliveredSeq = relayInfo
          ? orch.state.messages.reduce((max, m) => Number.isInteger(m && m.seq) && m.seq > max ? m.seq : max, deliveredSeq)
          : deliveredSeq;
        const systemPromptText = groupchat.buildSystemPromptText(member.displayName, meeting.scene, {
          kind: member.kind,
          sceneHint: meeting.sceneHint, dataDir: getHubDataDir(),
          // 产物写进本群聊的 workspace，而不是 home 下的公共 artifacts 目录。
          workspace: meeting.workspace || null,
          extraRules: OrchestrationRules.rulesFor(getHubDataDir(), meeting, member.memberId),
        });
        // File protocol is sent once per actual session and role/name binding,
        // and only acknowledged after successful delivery. Ordinary messages
        // keep the existing conversation delta, including manual "continue".
        const needsFileProtocol = fileProtocolKey && orch.state.devFilePromptReceipts?.[member.sid]?.key !== fileProtocolKey;
        const basePrompt = DevDiscuss.appendDiscussBlock(
          orch.buildFirstDelta(member.sid, (perMemberInput && typeof perMemberInput[member.memberId] === 'string' ? perMemberInput[member.memberId] : userInput) || '', systemPromptText, {
            currentUserMessageAppended: begin.didAppendUserMessage,
            ensureRulesReceipt: OrchestrationRules.enabled(meeting),
            roster,
            contextUsed: memberContextUsed(member.sid),
          }),
          DevFile.enabled(meeting)
            ? (needsFileProtocol ? DevFile.common(meeting, DevFile.directory(getHubDataDir(), meeting.id), fileMembers) : '')
            : DevDiscuss.discussBlockFor(meeting, member.memberId),
        );
        // 这位成员还没确认收到的维护者插话，逐条补进本次 prompt。
        // 只有 sendToPty 真的成功之后才标已读（见下方 markUserSupplementsDelivered），
        // 失败就继续挂着待确认，不提前标、也不盲目重发。
        const pendingSupplements = orch.pendingUserSupplementsFor(member.sid);
        const supplementBlock = pendingSupplements.length ? orch.buildUserSupplementBlock(member.sid) : '';
        let relayBlock = '';
        if (relayInfo) {
          const allPriors = Array.isArray(relayInfo.priorReplies) ? relayInfo.priorReplies : [];
          const priorForBlock = allPriors.filter(item => !item.text || !basePrompt.includes(item.text.slice(0, 80)));
          if (priorForBlock.length > 0 || relayInfo.stepIndex === 0 || allPriors.length === 0) {
            relayBlock = buildRelayPromptSection({
              stepIndex: relayInfo.stepIndex,
              totalSteps: relayInfo.totalSteps,
              priorReplies: priorForBlock,
              remainingMembers: relayInfo.remainingMembers,
            });
          } else {
            const doneNames = allPriors.map(p => p.speaker || p.memberId).filter(Boolean);
            const nextNames = (relayInfo.remainingMembers || []).map(m => m.displayName || m.memberId).filter(Boolean);
            relayBlock = [
              `## 本轮按序接力（第 ${relayInfo.stepIndex + 1}/${relayInfo.totalSteps} 位发言）`,
              `前序成员（${doneNames.join(' → ')}）的本轮回答已包含在上方「新增发言」中；请在此基础上衔接、核验、补充或推进结论，避免重复前序已说透的内容。`,
              ...(nextNames.length ? [`你发言完成后，后续成员（${nextNames.join(' → ')}）将继续接力。`] : []),
            ].join('\n');
          }
        }
        const promptParts = [basePrompt, relayBlock, supplementBlock].filter(Boolean);
        return {
          sid: member.sid,
          kind: member.kind,
          label: member.displayName,
          member,
          deliveredIdx: curDeliveredIdx,
          deliveredSeq: curDeliveredSeq,
          supplementSeqs: pendingSupplements.map(item => item.seq),
          fileProtocolKey: needsFileProtocol ? fileProtocolKey : null,
          runId,
          ...(relayInfo ? { relayStep: relayInfo.stepIndex + 1, relayTotal: relayInfo.totalSteps } : {}),
          prompt: promptParts.join('\n\n'),
        };
      };
      const registerTargetAttempt = (t) => {
        cancelPatchListenersForSid(t.sid);
        try {
          const receipt = orch.recordTurnPrompt(turnNum, t.sid, t.prompt, {
            workflowRun,
            runId,
            memberId: t.member && t.member.memberId,
            kind: t.kind,
            mode: 'group',
            dispatchAt: turnStartedAt,
            detached: !!_detachedSid,
          });
          t.attemptId = receipt && receipt.attemptId;
          if (_memberRetry) _memberRetry.attemptId = t.attemptId;
          if (t.attemptId) {
            sendingAttempts.set(t.attemptId, { sid: t.sid, orch });
            bindingIds.push(t.attemptId);
          }
          if (DevFile.enabled(meeting) || require('../../core/delivery-workflow').enabled(meeting)) require('../../core/dev-chat-history').rememberPrompt(orch,t.sid,receipt);
          t.attempt = t.attemptId ? orch.getAttempt(t.attemptId) : null;
          if (t.attempt && !silent) publishAttempt(meetingId, orch, t.attempt);
        }
        catch (e) {
          if (_roomQueueMessageId || _detachedSid) t.recordError = e;
          warn('[groupchat] recordTurnPrompt threw:', e && e.message);
        }
      };

      const targets = useRelay ? [] : targetMembers.map(member => buildTargetSpec(member));
      const answerFiles = !silent && GroupAnswers.enabled(meeting);
      if (!useRelay) {
        for (const t of targets) registerTargetAttempt(t);
      }

      const sentTargets = [];
      // 每位成员一发送成功就地启动自己的监听，谁也不等谁。此前要等所有人都发完才开始收回答，
      //   一位成员终端冷启动（最长等 60 秒）时，早答完的成员也陪着等。
      //   成员和它的监听成对存放：结算时按对取，某位成员建监听出错也不会让后面的成员错位。
      const watched = [];
      // 本轮目标只推两次：发送前推一次全体（冷启动的成员也算在忙），发送阶段结束后若有人没发出再收窄一次。
      //   不在每位成员发出时都推：renderer 收到会把名单里的成员重新点亮，已答完的成员会被翻回「运行中」。
      const sendFailedTargets = new Set();
      const emitTurnTargets = (current) => {
        // 本轮已被回退撤掉、或已被停止：不再推目标，免得撤掉的旧轮把界面上的当前轮换回自己。
        if (silent || orch.isRetiredRun(runId) || interruptedSinceStart()) return;
        try {
          emitGroupChat('groupchat-turn-targets', {
            meetingId,
            turnNum,
            runId,
            sids: current.map(t => t.sid),
            attemptIdsBySid: Object.fromEntries(current.map(t => [t.sid, t.attemptId || null])),
          });
        } catch (error) {
          warn('[groupchat] turn target delivery failed:', error && error.message);
        }
      };
      // 内部编排式调用可传 turnTimeoutMs：卡住的成员到点强制 skip，
      // 不阻塞整轮（防 paste-trapped 无限等待）。普通群聊保持无硬超时。
      // waitTurnComplete 同步注册进 activeWatchers，发送阶段结束后的「send 期间被中断 / 被抢占」补结算对早启动的监听同样生效。
      const startWatch = (t) => {
        let watching;
        // waitTurnComplete 建监听这一段是同步的，出错时按这位成员的回答失败结算，不打断别人。
        try { watching = waitTurnComplete(t.sid, t.label, {
          meetingId, mode: 'group', turnNum, kind: t.kind, prompt: t.prompt, promptSubmitSinceTs: t.promptSubmitSinceTs,
          promptSubmittedAt: t.promptSubmittedAt,
          runId,
          attemptId: t.attemptId,
          attempt: t.attempt,
          providerTurnId: t.providerTurnId,
          submissionAcknowledged: t.submissionAcknowledged,
          sendStuck: t.sendStuck,
          screenAnchor: t.screenAnchor,
          wasQueued: t.wasQueued,
          keepCardTurn: !workflowRun && usesRoomQueue(meeting),
          memberId: t.member && t.member.memberId,
          speaker: t.label,
          disableHardTimeout: !(Number(turnTimeoutMs) > 0),
          hardTimeoutMs: Number(turnTimeoutMs) > 0 ? Number(turnTimeoutMs) : undefined,
          allowActiveExtend,
          squadMember: squadMember === true,
          onAutoExtend,
          onAutoExtendEnd,
          onBackgroundWait,
          onBackgroundLate,
          squadRunKey,
          silent,
          onPartial: silent ? null : (partial) => {
            // 抢占结算的 superseded 是内部信号，不推 partial-update：此刻新一轮已乐观清空
            //   partialBy，推过去会让被抢占的卡片闪一下「已被覆盖」再跳回思考中。旧轮的
            //   superseded 已随 turn-complete 持久化进 state.turns，历史回看可见。
            if (partial.status === 'superseded') return;
            emitGroupChat('groupchat-partial-update', {
              meetingId, turnNum, runId, attemptId: t.attemptId, mode: 'group',
              sid: partial.sid, label: partial.label,
              status: partial.status,
              text: partial.text,
              blocks: partial.blocks,
              displayMessages: partial.displayMessages,
              source: partial.source,
              thinkSec: partial.thinkSec, tokens: partial.tokens,
              cleanBufLen: partial.cleanBufLen,
              // errored settle 也走 onPartial：带上失败原因，让气泡占位文案能解释"为什么失败"
              reason: partial.reason,
              failure: partial.failure || null,
              approvalPending: partial.approvalPending === true,
              directAnswer: partial.directAnswer === true,
              providerTurnId: partial.providerTurnId || t.providerTurnId || null,
            });
          },
        }); } catch (error) { watching = Promise.reject(error); }
        const watch = Promise.resolve(watching).finally(() => reservations.get(t.sid)?.release());
        // 第 2 段才挂 allSettled；先挂空处理，免得别人还在发送时它先失败被当成未处理的拒绝。
        watch.catch(() => {});
        sentTargets.push(t);
        watched.push({ target: t, watch });
        // 发送阶段里被停止 / 局部打断 / 被下一问抢占时，这位成员的监听才刚建好：当场补结算，
        //   不等别的成员（可能还在等终端就绪）发完。
        if (silent) return true;
        if (isTargetStopped(t)) {
          try {
            interruptMeetingTurn(meetingId, {
              reason: redirectedSinceStart() ? 'user_interrupt_redirect' : 'user_interrupt_during_send',
              attemptIds: new Set(t.attemptId ? [t.attemptId] : bindingIds),
            });
          } catch (e) { warn('[groupchat] late interrupt settle threw:', e && e.message); }
          return false;
        }
        if (_dispatchSeq != null && meetingDispatchSeq.get(interruptKey) !== _dispatchSeq) {
          try { supersedeActiveWatchersForMeeting(meetingId, meetingHandoffSeq.get(interruptKey) === meetingDispatchSeq.get(interruptKey)); }
          catch (e) { warn('[groupchat] late preempt supersede threw:', e && e.message); }
          return false;
        }
        return true;
      };
      if (!useRelay) emitTurnTargets(targets);
      const sendFailures = [];
      const sendTarget = async (t) => {
        let kimiMark = null;
        try {
          if (t.recordError) throw t.recordError;
          const sendStartedAt = Date.now();
          t.screenAnchor = screenAnchorFor(t.sid);
          if (t.attemptId) {
            // Kimi：派发前它记录里最近的一轮（可能还在跑、或刚被停下）记成「旧轮」，那一轮晚到的结束事件不算本轮（审查 P0-1）。
            const staleKimiTurn = /^kimi(?:-resume)?$/.test(String(t.kind || '')) ? transcriptTap?.kimiCurrentTurnId?.(t.sid) : null;
            const submitting = orch.updateAttempt(t.attemptId, {
              status: 'submitting',
              dispatchAt: sendStartedAt,
              ...(staleKimiTurn ? { staleProviderTurnIds: [String(staleKimiTurn)] } : {}),
            }, 'attempt_submitting');
            t.attempt = submitting;
            if (!silent) publishAttempt(meetingId, orch, submitting);
          }
          clearPtyWait(t.sid);
          let sendSettled = false;
          kimiMark = markKimiSending(t);
          let sendResult = isTargetStopped(t)
            ? { ok: false, notSent: true, stopped: true, reason: 'stopped_before_send' }
            : await groupChatWatcher.sendToPty(t.sid, t.prompt, t.kind, {
            clientSubmissionId: t.attemptId, workflowMessageId: workflowRun?.kind === 'orchestration' ? workflowRun.runId : undefined, metadata: { attemptId: t.attemptId, runId, meetingId, turnNum },
            ...(answerFiles && t.attemptId ? { groupAnswer: { meetingId, turnNum, runId, attemptId: t.attemptId,
              memberId: t.member?.memberId || t.sid, speaker: t.label, workflowRun,
              squadReply: dispatchMode === 'squad' && appendUserMessage === false
                && (workflowRun?.kind === 'squad' || workflowRun?.kind === 'squad-notice') } } : {}),
            shouldSubmit: () => !isTargetStopped(t) && (!shouldDispatch || shouldDispatch()) && !!meetingManager.getMeeting(meetingId)?.subSessions?.includes(t.sid),
            submissionSignal: _memberRetry?.abort.signal,
            // Claude 成员上一轮后台退出、正在等控制器换代重连（core/group-chat-watcher.js）：卡片写「正在恢复 Claude 后台…」。
            onModelConfirmationWait: () => {
              if (t.attemptId) {
                const a = orch.updateAttempt(t.attemptId, { status: 'waiting', reason: 'model_confirmation_pending' }, 'model_confirmation_pending');
                if (!silent) publishAttempt(meetingId, orch, a);
              }
              try { onModelWait?.({ memberId: t.member?.memberId, sid: t.sid, label: t.label }); } catch { /* 只是展示 */ }
            },
            onClaudeRecovering: () => { if (!t.attemptId) return; const a = orch.updateAttempt(t.attemptId, { status: 'recovering', reason: 'claude_backend_recovering' }, 'native_disconnected'); if (!silent) publishAttempt(meetingId, orch, a); },
            // 终端还没出输入框（冷启动）：卡片写「正在等 <成员> 的终端就绪，出现输入框后自动发出（已用 N 秒）」；就绪发出后回到发送中。
            onWaitingReady: ({ startedAt } = {}) => {
              // 发送已经结束、本轮已停或已被回退撤掉：迟到的提示不再改卡片。
              if (sendSettled || !t.attemptId || isTargetStopped(t) || orch.isRetiredRun(runId)) return;
              t.waitingReady = true;
              const a = orch.updateAttempt(t.attemptId, { status: 'recovering', reason: 'cli_starting', waitingReadySince: Number(startedAt) || Date.now() }, 'attempt_waiting_cli_ready');
              if (!silent) publishAttempt(meetingId, orch, a);
            },
          }).finally(() => { sendSettled = true; });
          // DSH 终端原会话读不出来、已换新会话（core/dsh-cli-session.js replaceMissingResume，负责人 #904 F2）：在本轮写一条说明。
          const replacedNative = sessionManager.getNativeSession?.(t.sid);
          if (!silent && replacedNative?.resumeReplaced && !replacedNative.resumeReplaced.announced) {
            replacedNative.resumeReplaced.announced = true;
            try {
              orch.appendSystemNote(turnNum, `${t.label || '成员'}：${DSH_RESUME_REPLACED_TEXT}`);
              emitGroupChat('groupchat:room-state', { meetingId, revision: orch.state.revision });
            } catch (error) { warn('[groupchat] resume-replaced note failed:', error && error.message); }
          }
          if (_memberRetry?.recovered) { unmarkKimiSending(t, kimiMark); return; }
          t.prompt = orch.getActivePrompt(turnNum, t.sid)?.prompt || t.prompt;
          // 发送期间成员休眠 / 关闭了：终端空写只会得到 stuck，按「没发出、恢复后重发」结算，不挂一个永远等不到回答的监视器（复审三 P1-2）。
          if (sendResult?.ok && sendResult.sendStatus === 'stuck' && !memberSessionAlive(t.sid)) {
            sendResult = { ok: false, notSent: true, reason: 'card-fallback-member-suspended', memberSuspended: true };
          }
          const ok = sendResult && sendResult.ok;
          const sendStatus = sendResult && sendResult.sendStatus;
          if (!ok || sendStatus === 'stuck') unmarkKimiSending(t, kimiMark);
          const isAcp = isAcpCard(sessionManager.getSession(t.sid));
          const providerTurnId = (!isAcp || sendResult?.clientSubmissionId === t.attemptId)
            ? sendResult?.acknowledgementTurnId || sendResult?.turnId || null : null;
          if (onSubmission) onSubmission({memberId:t.member.memberId,sid:t.sid,attemptId:t.attemptId,ok:!!ok && sendStatus!=='stuck',sendStatus,reason:sendResult?.reason,at:Date.now()});
          try {
            orch.setSendStatus(turnNum, t.sid, sendStatus || (ok ? 'submitted' : 'send_failed'), {
              acknowledgementSource: sendResult && sendResult.acknowledgementSource,
              providerTurnId,
              userMessageId: sendResult && sendResult.userMessageId,
              nativePromptFingerprint: sendResult && sendResult.promptFingerprint,
              providerThreadId: sendResult?.clientSubmissionId===t.attemptId ? sendResult.threadId : null,
              attemptId: t.attemptId,
            });
            if (ok && sendStatus !== 'queued' && sendResult?.acknowledgementSource
                && sendResult.clientSubmissionId === t.attemptId) orch.markNativeAnswerRuleDelivered(t.attemptId);
          } catch (e) {
            if (sessionManager.getNativeClaude?.(t.sid) || sessionManager.getNativeCodex?.(t.sid)) throw e;
            warn('[groupchat] persist send receipt failed:', e && e.message);
          }
          if (!silent && ok) {
            try {
              emitGroupChat('groupchat-send-ack', {
                meetingId,
                turnNum,
                runId,
                attemptId: t.attemptId,
                sid: t.sid,
                kind: t.kind,
                sendStatus: sendStatus || 'ok',
                acknowledgementSource: sendResult && sendResult.acknowledgementSource || null,
                enterAttempts: Number(sendResult && sendResult.enterAttempts) || null,
                providerTurnId,
                userMessageId: sendResult && sendResult.userMessageId || null,
                ...(sendResult && sendResult.probeDiagnostics ? { probeDiagnostics: sendResult.probeDiagnostics } : {}),
              });
            } catch (e) { warn('[groupchat] send ack telemetry failed:', e && e.message); }
          }
          // The semantic submit watchdog has already sent bounded late Enter
          // recoveries. Surface the escape action immediately for every
          // provider (including Codex); the marker monitor may continue trying
          // in the background, and a later streaming heartbeat clears the UI.
          if (!silent && sendStatus === 'stuck') {
            emitGroupChat('groupchat-send-stuck', {
              meetingId, turnNum, runId, attemptId: t.attemptId, sid: t.sid, kind: t.kind,
            });
          }
          if (ok) {
            t.wasQueued = sendStatus === 'queued';
            if (t.fileProtocolKey) {
              orch.state.devFilePromptReceipts ||= {};
              orch.state.devFilePromptReceipts[t.sid] = { key: t.fileProtocolKey, memberId: t.member.memberId, attemptId: t.attemptId };
              orch._saveState('dev_file_protocol_delivered', { sid: t.sid, attemptId: t.attemptId });
            }
            // 送达确认了才记「这位收到过这几条插话」。发送失败走 else 分支，账本原样留着。
            if (t.supplementSeqs && t.supplementSeqs.length) {
              try { orch.markUserSupplementsDelivered(t.sid, t.supplementSeqs, {queued:sendStatus==='queued'}); }
              catch (e) { warn('[groupchat] mark user supplement delivered failed:', e && e.message); }
            }
            t.promptSubmitSinceTs = Math.max(0, sendStartedAt - 1000);
            t.promptSubmittedAt = sendStartedAt;
            t.submissionAcknowledged = !!(sendResult && sendResult.acknowledgementSource);
            t.sendStuck = sendStuckFrom(sendResult);
            t.providerTurnId = providerTurnId;
            t.attempt = t.attemptId ? orch.getAttempt(t.attemptId) : t.attempt;
            // 等过终端就绪：发出后清掉等待起点；送达回执没把状态改走（仍是「恢复中」）时回到发送中。
            if (t.waitingReady && t.attemptId) {
              const stillWaiting = t.attempt && t.attempt.status === 'recovering';
              t.attempt = orch.updateAttempt(t.attemptId, { waitingReadySince: null,
                ...(stillWaiting ? { status: 'submitting', reason: null } : {}) }, 'attempt_cli_ready') || t.attempt;
            }
            if (t.attempt && !silent) publishAttempt(meetingId, orch, t.attempt);
            const live = startWatch(t);
            const submitAcknowledged = !!(sendResult && sendResult.acknowledgementSource);
            // A semantic or strong-current-screen acknowledgement proves the
            // paste was submitted. Continuing to scan historical paste markers
            // after that produced false `send-stuck` banners during real work.
            // 发送阶段已补过一次回车仍没开工（sendStuck）：整个过程只补这一次，不再起折叠块巡检去补按回车（#1614 P1-1）。
            if (live && !silent && !isAcp && !t.sendStuck && (!submitAcknowledged || sendStatus === 'stuck')) {
              startPasteTrappedMonitor(t.sid, t.kind, meetingId, {
                turnNum, runId, attemptId: t.attemptId,
              });
            }
          } else {
            const sendReason = sendResult?.reason || sendResult?.message || sendResult?.error || 'cli_not_ready';
            // 终端成员在等 CLI 就绪时、任何成员在准备规则 / 发送前检查时被停（sendToPty 返回 stopped + notSent）：
            // 和抛错那条路一样按「已停止（成员还没收到）」结算（复核 55b83ad37 P1-2）。
            // 只认这一轮确实被停了（整房停止，或工作流 / 小队停止让 shouldDispatch 变假）：sendToPty 的 stopped 也会来自
            // 等模型确认被撤、会话执行身份变了，那是「没发出」不是用户停止，要按失败结算、给重新发送（负责人 #798，unit-session-model-continue）。
            const stoppedBeforeSend = sendResult?.notSent === true
              && (isTargetStopped(t) || (sendResult.stopped === true && !!shouldDispatch && !shouldDispatch()));
            const failed = projectNativeOutcome({
              sid: t.sid,
              label: t.label,
              status: stoppedBeforeSend ? 'interrupted' : 'errored',
              text: '',
              reason: stoppedBeforeSend ? 'stopped_before_send' : (sendResult?.memberSuspended ? DORMANT_NOT_WOKEN_TEXT : sendReason),
              deliveredIdx: t.deliveredIdx,
              deliveredSeq: t.deliveredSeq,
              // 明确未送达保留游标；未知提交交给核对关卡，不能自动补发。
              promptDelivered: false, unconfirmed: sendResult?.unconfirmed === true,
              runId,
              attemptId: t.attemptId,
              ...(stoppedBeforeSend ? {} : { failure: { ...classifyProviderFailure({
                reason: sendReason, code: sendResult?.code, notSent: sendResult?.notSent === true, force: true,
              }), ...(sendResult?.memberSuspended ? { detail: DORMANT_NOT_WOKEN_TEXT, action: 'resume_then_retry' } : {}) } }),
              sourcePrompt: t.prompt,
            }, t);
            sendFailedTargets.add(t);
            sendFailures.push(failed);
            if (t.attemptId) orch.settleAttempt(t.attemptId, failed);
            persistImmediateOutcome(failed);
            reservations.get(t.sid)?.release();
            if (t.attemptId && !silent) publishAttempt(meetingId, orch, orch.getAttempt(t.attemptId));
            if (!silent) emitGroupChat('groupchat-partial-update', { meetingId, turnNum, runId, attemptId: t.attemptId, mode: 'group', ...failed });
          }
        } catch (e) {
          unmarkKimiSending(t, kimiMark);
          if (_memberRetry?.recovered) return;
          // 用户点了停止、这一条在投出去之前被取消（真机 S5：成员冷启动时停止）：按「已停止（这条没发出）」结算，不当成出错。
          // 成员卡片上点停止取消了这次启动（startCancelled，main 的「启动中可停止」）：同样是用户停的、成员没收到，和整房停止一套结算。
          const stoppedBeforeSend = e?.notSent === true && (isTargetStopped(t) || e.startCancelled === true);
          try { orch.setSendStatus(turnNum, t.sid, 'send_exception', { reason: e && e.message, attemptId: t.attemptId }); }
          catch (receiptError) { warn('[groupchat] persist send exception receipt failed:', receiptError && receiptError.message); }
          const failed = projectNativeOutcome({
            sid: t.sid,
            label: t.label,
            status: stoppedBeforeSend ? 'interrupted' : 'errored',
            text: '',
            reason: stoppedBeforeSend ? 'stopped_before_send' : e && e.message || 'send_exception',
            deliveredIdx: t.deliveredIdx,
            deliveredSeq: t.deliveredSeq,
            promptDelivered: false,
            runId,
            attemptId: t.attemptId,
            ...(stoppedBeforeSend ? {} : { failure: { ...classifyProviderFailure({ code:e?.code, uncertain:e?.uncertain, notSent: e?.notSent === true, reason: e && e.message || 'send_exception', force: true }),
              // 群聊 DSH 终端启动失败、进程已收掉转休眠（core/dsh-cli-session.js notStartedError）：按钮是「恢复后重发」。
              ...(e?.memberSuspended === true ? { action: 'resume_then_retry' } : {}) } }),
            sourcePrompt: t.prompt,
          }, t);
          sendFailedTargets.add(t);
          sendFailures.push(failed);
          if (t.attemptId) orch.settleAttempt(t.attemptId, failed);
          persistImmediateOutcome(failed);
          reservations.get(t.sid)?.release();
          if (t.attemptId && !silent) publishAttempt(meetingId, orch, orch.getAttempt(t.attemptId));
          if (!silent) emitGroupChat('groupchat-partial-update', { meetingId, turnNum, runId, attemptId: t.attemptId, mode: 'group', ...failed });
          warn(`[groupchat] turn ${turnNum} sendToPty threw for ${t.kind}(${t.sid.slice(0,8)}):`, e && e.message);
        }
      };
      // Kimi、千问上一轮还没答完：只有这一位等它答完再发（方案 A）；其他成员不等它，发出即开始收回答（startWatch）。
      // 排队期间用户又发了新一条：旧的这条不再发给它，按「被新消息替换」结算，免得旧一轮把下一轮拖住。
      const replacedByNewer = () => !silent && _dispatchSeq != null && meetingDispatchSeq.get(interruptKey) !== _dispatchSeq;
      const sendWhenIdle = async (t) => {
        await waitSerialMemberIdle(t.sid, t.kind, () => isTargetStopped(t) || replacedByNewer() || (!!shouldDispatch && !shouldDispatch()), turnTimeoutMs);
        if (!isTargetStopped(t) && replacedByNewer()) {
          const replaced = projectNativeOutcome({ sid: t.sid, label: t.label, status: 'superseded', text: '', reason: 'superseded_before_send',
            deliveredIdx: t.deliveredIdx, deliveredSeq: t.deliveredSeq, promptDelivered: false, runId, attemptId: t.attemptId, sourcePrompt: t.prompt }, t);
          sendFailedTargets.add(t);
          sendFailures.push(replaced);
          if (t.attemptId) orch.settleAttempt(t.attemptId, replaced);
          persistImmediateOutcome(replaced);
          reservations.get(t.sid)?.release();
          if (t.attemptId && !silent) publishAttempt(meetingId, orch, orch.getAttempt(t.attemptId));
          return;
        }
        // 排队期间它休眠 / 关闭了：不往已经不在的终端里写（真机会空写成 stuck、整轮挂在思考中），当场按「没发出」结算（复审三 P1-2）。
        if (!memberSessionAlive(t.sid)) {
          const gone = projectNativeOutcome({ sid: t.sid, label: t.label, status: 'errored', text: '', reason: DORMANT_NOT_WOKEN_TEXT,
            deliveredIdx: t.deliveredIdx, deliveredSeq: t.deliveredSeq, promptDelivered: false, dormantNotWoken: true, runId, attemptId: t.attemptId, sourcePrompt: t.prompt,
            failure: { ...classifyProviderFailure({ reason: 'card-fallback-member-suspended', notSent: true, force: true }), detail: DORMANT_NOT_WOKEN_TEXT, action: 'resume_then_retry' } }, t);
          sendFailedTargets.add(t);
          sendFailures.push(gone);
          if (t.attemptId) orch.settleAttempt(t.attemptId, gone);
          persistImmediateOutcome(gone);
          reservations.get(t.sid)?.release();
          if (t.attemptId && !silent) publishAttempt(meetingId, orch, orch.getAttempt(t.attemptId));
          if (!silent) emitGroupChat('groupchat-partial-update', { meetingId, turnNum, runId, attemptId: t.attemptId, mode: 'group', ...gone });
          return;
        }
        await sendTarget(t);
      };
      if (!useRelay) {
        await Promise.all(targets.map(t => (serialMemberBusy(t.sid, t.kind) ? sendWhenIdle(t) : sendTarget(t))));
      } else {
        // 按序接力（#3615）：按顺序依次派发，每完成一位立即落盘并把前序结论传给下一位；
        // 中途用户点停止或「打断未完成立刻改方向」时，已答完的回复完整保留，尚未轮到的成员记为已停止。
        const explicitMentionOrder = !explicitTargetIds.length && Array.isArray(routed.mentions)
          && routed.mentions.length > 1 && !routed.mentions.includes('all');
        const orderedMembers = resolveRelayTargets({
          targetMembers,
          relayOrder: relayOrder || meeting.relayOrder,
          dutyHatOrder,
          explicitMentionOrder,
        });
        const priorReplies = [];
        try {
          for (let stepIdx = 0; stepIdx < orderedMembers.length; stepIdx += 1) {
            relayPendingSidsByMeeting.set(inFlightKey, orderedMembers.slice(stepIdx).map(m => m.sid));
            if (interruptedSinceStart() || replacedByNewer() || redirectedSinceStart() || (shouldDispatch && !shouldDispatch())) {
              for (let restIdx = stepIdx; restIdx < orderedMembers.length; restIdx += 1) {
                const skipped = orderedMembers[restIdx];
                const stoppedOutcome = {
                  sid: skipped.sid,
                  label: skipped.displayName,
                  status: 'interrupted',
                  text: '',
                  reason: 'stopped_before_send',
                  deliveredIdx,
                  deliveredSeq,
                  promptDelivered: false,
                  runId,
                };
                sendFailures.push(stoppedOutcome);
                persistImmediateOutcome(stoppedOutcome);
                emitGroupChat('groupchat-partial-update', {
                  meetingId, turnNum, runId, mode: 'group',
                  relayStep: restIdx + 1, relayTotal: orderedMembers.length,
                  ...stoppedOutcome,
                });
              }
              break;
            }
            const member = orderedMembers[stepIdx];
            const t = buildTargetSpec(member, {
              stepIndex: stepIdx,
              totalSteps: orderedMembers.length,
              priorReplies,
              remainingMembers: orderedMembers.slice(stepIdx + 1),
            });
            targets.push(t);
            registerTargetAttempt(t);
            emitTurnTargets([t]);
            const watchedBefore = watched.length;
            await (serialMemberBusy(t.sid, t.kind) ? sendWhenIdle(t) : sendTarget(t));
            if (watched.length > watchedBefore) {
              const stepWatch = watched[watched.length - 1];
              let stepOutcome;
              try {
                stepOutcome = await stepWatch.watch;
              } catch (err) {
                stepOutcome = {
                  sid: t.sid,
                  label: t.label,
                  status: 'errored',
                  text: '',
                  reason: err?.message || 'Promise rejected',
                };
              }
              const mergedOutcome = {
                ...stepOutcome,
                deliveredIdx: t.deliveredIdx,
                deliveredSeq: t.deliveredSeq,
                runId: stepOutcome?.runId || runId,
                attemptId: stepOutcome?.attemptId || t.attemptId,
                providerTurnId: stepOutcome?.providerTurnId || t.providerTurnId || null,
              };
              persistImmediateOutcome(mergedOutcome);
              if (mergedOutcome.status === 'completed' && typeof mergedOutcome.text === 'string' && mergedOutcome.text.trim()) {
                priorReplies.push({
                  step: stepIdx + 1,
                  memberId: member.memberId,
                  speaker: member.displayName,
                  sid: member.sid,
                  text: mergedOutcome.text.trim(),
                });
              }
            }
            if (interruptedSinceStart() || replacedByNewer() || redirectedSinceStart() || (shouldDispatch && !shouldDispatch())) {
              for (let restIdx = stepIdx + 1; restIdx < orderedMembers.length; restIdx += 1) {
                const skipped = orderedMembers[restIdx];
                const stoppedOutcome = {
                  sid: skipped.sid,
                  label: skipped.displayName,
                  status: 'interrupted',
                  text: '',
                  reason: 'stopped_before_send',
                  deliveredIdx,
                  deliveredSeq,
                  promptDelivered: false,
                  runId,
                };
                sendFailures.push(stoppedOutcome);
                persistImmediateOutcome(stoppedOutcome);
                emitGroupChat('groupchat-partial-update', {
                  meetingId, turnNum, runId, mode: 'group',
                  relayStep: restIdx + 1, relayTotal: orderedMembers.length,
                  ...stoppedOutcome,
                });
              }
              break;
            }
          }
        } finally {
          relayPendingSidsByMeeting.delete(inFlightKey);
        }
      }

      if (_memberRetry?.recovered) return;
      if (sentTargets.length === 0) {
        // 谁都没收到、而且全是用户停在投出去之前（含在成员卡片上取消启动）：这一轮的用户发言标「已停止」，
        // 成员下一轮不去回应它（真机 S5；复核 d97355388 P2-1）。整房停止那条路在 interruptMeetingTurn 里已标过，重复标无副作用。
        if (sendFailures.length > 0 && sendFailures.every(f => f && f.reason === 'stopped_before_send')) orch.markTurnUserStopped?.(turnNum);
        // 2026-07-20 maintainer [修#3d 边界]：全部被勾选成员都 dormant/不可达时，仍以 absent
        //   落轮——让用户看到"缺席"占位，而不是问题发出后整轮凭空回滚消失。
        const immediateFailures = absentMembers.concat(sendFailures);
        if (immediateFailures.length > 0 && !silent) {
          const memberBySid0 = {};
          for (const m of members) memberBySid0[m.sid] = m;
          const turnRecord0 = orch.completeTurn(turnNum, userInput || '', immediateFailures, memberBySid0, {}, {
            dispatchMode: dispatchMode || 'group',
            workflowRun,
            runId,
            detached: !!_detachedSid,
          });
          // 这一轮已被「回退上一轮」撤掉（强制结束后发送才失败回来）：不再广播完成，免得界面把它画回来。
          if (turnRecord0 && turnRecord0.discarded) return { status: 'discarded', turnNum, results: immediateFailures };
          const meta0 = (turnRecord0 && turnRecord0.meta) || { dispatchMode: 'group' };
          const wasSuperseded0 = redirectedSinceStart();
          const wasInterrupted0 = interruptedSinceStart() || immediateFailures.some(r => r && r.status === 'interrupted');
          emitGroupChat('groupchat-turn-complete', { meetingId, turnNum, runId, mode: 'group', results: immediateFailures, meta: meta0, superseded: wasSuperseded0, interrupted: wasInterrupted0, completedAt: Date.now() });
          notifyGroupChatComplete({
            meetingId,
            turnNum,
            runId,
            results: immediateFailures,
            meta: meta0,
            durationMs: Date.now() - turnStartedAt,
            superseded: wasSuperseded0,
            interrupted: wasInterrupted0,
          }, meeting);
          return { status: 'completed', turnNum, results: immediateFailures, meta: meta0, superseded: wasSuperseded0, interrupted: wasInterrupted0 };
        }
        if (isReusedTurn) orch.clearTurnInProgress(turnNum, runId);
        else orch.rollbackTurn(turnNum, runId);
        return { status: 'no_sent', turnNum };
      }

      // 2026-07-21 maintainer [修思考中口径]：把本轮真正发出 prompt 的 sid 列表告诉 renderer——
      //   此前 renderer 用"勾选成员"乐观猜测（triggerGroupChat 的 _gcActiveSids），
      //   @ 点名/部分勾选时没收到提问的 AI 也显示"思考中"。
      // 发送前已按全体推过一次；有人没发出时收窄到真正发出的成员。
      if (sendFailedTargets.size > 0) emitTurnTargets(sentTargets);

      const settledPromise = Promise.allSettled(watched.map(w => w.watch));

      // send 期间被中断 / 局部打断：watcher 刚同步注册完，立刻补一次结算，否则本轮会开始
      //   等一个已经被用户叫停的回答，卡片永久停在"思考中"。
      const cancelledIdsInTurn = bindingIds.filter(id => cancelledAttemptIds.has(id));
      if (!silent && (interruptedSinceStart() || redirectedSinceStart())) {
        const settleIds = redirectedSinceStart() && cancelledIdsInTurn.length ? new Set(cancelledIdsInTurn) : new Set(bindingIds);
        try {
          interruptMeetingTurn(meetingId, {
            reason: redirectedSinceStart() ? 'user_interrupt_redirect' : 'user_interrupt_during_send',
            attemptIds: settleIds,
          });
        } catch (e) { warn('[groupchat] late interrupt settle threw:', e && e.message); }
      } else if (!silent && cancelledIdsInTurn.length > 0) {
        try {
          interruptMeetingTurn(meetingId, {
            reason: 'user_interrupt_during_send',
            attemptIds: new Set(cancelledIdsInTurn),
          });
        } catch (e) { warn('[groupchat] late partial interrupt settle threw:', e && e.message); }
      } else if (!silent && _dispatchSeq != null && meetingDispatchSeq.get(interruptKey) !== _dispatchSeq) {
        // send 期间被下一问抢占（2026-07-29 maintainer）：dispatchGroupChatTurn 里的抢占发生在
        //   「本轮还在 sendToPty、activeWatchers 还是空」的窗口时会落空，新一问就要被串行
        //   队列扣到本轮成员自然结算为止（CLI 卡死时可能是几分钟——用户感知就是"追问石沉大海"）。
        //   watcher 刚同步注册完，这里补一次抢占，让追加的提问立刻开跑。
        try { supersedeActiveWatchersForMeeting(meetingId, meetingHandoffSeq.get(interruptKey) === meetingDispatchSeq.get(interruptKey)); }
        catch (e) { warn('[groupchat] late preempt supersede threw:', e && e.message); }
      }
      const settled = await settledPromise;
      if (_memberRetry?.recovered) return;

      const results = settled.map((s, i) => s.status === 'fulfilled' ? s.value : {
        sid: watched[i].target.sid,
        label: watched[i].target.label,
        status: 'errored',
        text: '',
        reason: s.reason?.message || 'Promise rejected',
      }).map((r, i) => {
        const target = watched[i].target;
        return {
          ...r,
          deliveredIdx: target.deliveredIdx,
          deliveredSeq: target.deliveredSeq,
          runId: r.runId || runId,
          attemptId: r.attemptId || target.attemptId,
          providerTurnId: r.providerTurnId || target.providerTurnId || null,
        };
      }).concat(absentMembers, sendFailures);
      const memberBySid = {};
      for (const m of members) memberBySid[m.sid] = m;
      if (silent) {
        orch.rollbackTurn(turnNum, runId);
        // 标记已投递：后续幕 buildFirstDelta 走增量，不再每幕重发完整 systemPrompt（含战法规则）。点2。
        try { orch.markDeliveredSilent(results); } catch (e) { warn('[group-chat] markDeliveredSilent threw:', e && e.message); }
        return { status: 'completed', turnNum: null, results, meta: { dispatchMode: 'silent' } };
      }
      const turnRecord = orch.completeTurn(turnNum, userInput || '', results, memberBySid, {}, {
        dispatchMode: dispatchMode || 'group',
        workflowRun,
        runId,
        detached: !!_detachedSid,
      });
      if (turnRecord && turnRecord.discarded) return { status: 'discarded', turnNum, results };
      const meta = turnRecord.meta || { dispatchMode: 'group' };
      // 被抢占判定：完成时若 meeting 的最新派发序号已超过自己 → 用户已发更新的轮，
      //   本轮是被 supersede 的旧轮。前端据此跳过「清 currentMode」避免抹掉新轮思考态。
      const preservedCardTurn = !workflowRun && usesRoomQueue(meeting)
        && sentTargets.some(target => isNativeMember(sessionManager.getSession(target.sid)));
      // 交付流末阶段交接（handoffMeetingTurn）也会推进派发序号，但那不是用户发了新一轮：不算被抢占，
      // 否则前端会丢掉这次收尾，卡片一直停在「思考中…」（#1593 P0-2）。
      const _latestSeq = meetingDispatchSeq.get(String(meetingId || ''));
      const wasSuperseded = redirectedSinceStart()
        || (!preservedCardTurn && _dispatchSeq != null && _latestSeq !== _dispatchSeq
          && meetingTerminalHandoffSeq.get(String(meetingId || '')) !== _latestSeq);
      // 用户中断判定：本轮任一成员被叫停即视为整轮被中断。串行工作流 / 循环引擎靠
      //   这个返回值决定「不要继续往下一步跑」——否则下一步会拿着空结果继续编排。
      const wasInterrupted = interruptedSinceStart()
        || results.some(r => r && r.status === 'interrupted');
      const shownResults = results.map(r => r && turnRecord.byStatus?.[r.sid] === 'completed' ? answeredHandoffOutcome(orch, turnNum, r.sid, r) : r);
      if (!wasInterrupted && !wasSuperseded && !workflowRun && !squadMember && !perMemberInput && !dispatchPresentation
          && (isReusedTurn ? _rateRetry && rateRetry.active(_rateRetry) : !dispatchMode || dispatchMode === 'group')) {
        rateRetry.settle(meetingId, turnNum, shownResults, userInput);
      }
      emitGroupChat('groupchat-turn-complete', { meetingId, turnNum, runId, mode: 'group', results: shownResults, meta, superseded: wasSuperseded, interrupted: wasInterrupted, completedAt: Date.now() });
      notifyGroupChatComplete({
        meetingId,
        turnNum,
        runId,
        results: shownResults,
        meta,
        durationMs: Date.now() - turnStartedAt,
        superseded: wasSuperseded,
        interrupted: wasInterrupted,
      }, meeting);
      return { status: 'completed', turnNum, runId, results, meta, superseded: wasSuperseded, interrupted: wasInterrupted };
    } finally {
      if (detachedRunId) detachedRuns.delete(detachedRunId);
      relayPendingSidsByMeeting.delete(inFlightKey);
      for (const reservation of reservations.values()) reservation.release();
      for (const id of bindingIds) {
        sendingAttempts.delete(id);
        cancelledAttemptIds.delete(id);
      }
      if (!silent) {
        const left = (meetingInFlightTurns.get(inFlightKey) || 1) - 1;
        if (left > 0) meetingInFlightTurns.set(inFlightKey, left);
        else meetingInFlightTurns.delete(inFlightKey);
      }
    }
  }

  function resultFromPersistedAttempt(orch, attempt) {
    const message = (orch.state.messages || []).find(item => item
      && item.role === 'assistant'
      && item.attemptId === attempt.attemptId);
    const status = attempt.status === 'completed' ? 'completed'
      : attempt.status === 'failed' ? 'errored'
        : attempt.status;
    return {
      sid: attempt.sid,
      status,
      text: message && message.content || '',
      reason: attempt.reason || null,
      failure: attempt.failure || null,
      attemptId: attempt.attemptId,
      runId: attempt.runId,
      providerTurnId: attempt.providerTurnId || null,
      completedAt: attempt.completedAt || Date.now(),
      finality: attempt.finality,
      promptDelivered: attempt.promptDelivered,
    };
  }

  function markRestartCardInterrupted(meeting, orch, receipt, providerTurnId = receipt.providerTurnId) {
    const current = orch.getAttempt(receipt.attemptId);
    if (!current || isTerminalAttemptStatus(current.status)) return false;
    const failure = classifyProviderFailure({ reason: 'hub_restart_interrupted' });
    const patched = orch.patchTurnResult(receipt.turnNum, receipt.sid, {
      status: 'interrupted', text: '', attemptId: receipt.attemptId, runId: receipt.runId, memberId: receipt.memberId,
      speaker: receipt.label, providerTurnId, signalSource: 'acp', finality: 'unknown', promptDelivered: null,
      failure: { ...failure, restartInterrupted: true },
    });
    if (patched) publishAttempt(meeting.id, orch, orch.getAttempt(receipt.attemptId), { recovery: true });
    return !!patched;
  }

  async function recoverRestartCard(meeting, orch, receipt, liveSession) {
    const current = orch.getAttempt(receipt.attemptId);
    const revisiting = current?.failure?.restartInterrupted === true;
    if (!current || (isTerminalAttemptStatus(current.status) && !revisiting)) return 'ignored';
    const live = liveSession && liveSession.status !== 'dormant';
    const driver = live && sessionManager.getNativeSession?.(receipt.sid);
    let turnId, outcome, held;
    const matches = result => result?.clientSubmissionId === receipt.attemptId
      && (!receipt.providerTurnId || result.turnId === receipt.providerTurnId);
    if (driver && !driver.isCliProvider) {
      turnId = driver.submissionTurnId?.(receipt.attemptId);
      if (turnId) outcome = await driver.readOutcome(turnId);
      if (!outcome && (driver.groupRecoveryPending || driver.active?.id === receipt.attemptId)) return 'pending';
      if (!turnId && !receipt.providerTurnId) {
        held = driver.promptQueue?.removeUnsent(receipt.attemptId, { heldOnly: true });
      }
    }
    if (!matches(outcome) || outcome.recoveryReason === 'hub_restart_interrupted') {
      const meta = loadSessionMeta?.(receipt.sid) || liveSession;
      const codeagent = isCodeAgentKind(meta?.kind || receipt.kind);
      const profileId = codeagent ? 'codeagent-serve' : meta?.acpProfileId;
      if (meta?.cwd && profileId) {
        const { readStoredAcpSubmission } = require('../../core/acp-session');
        const fromRecord = codeagent && meta.codeagentConfigDir
          ? info => require('../../core/codeagent-serve-session').readStoredCodeAgentOutcome({ ...info,
            configDir: meta.codeagentConfigDir, cwd: meta.cwd }) : null;
        const archive = await readStoredAcpSubmission({ id: receipt.sid, cwd: meta.cwd,
          kind: codeagent ? 'codeagent' : 'deepseek-acp', profileId, storeDir: path.join(getHubDataDir(), 'acp-history'),
          sessionId: meta.acpSid || (codeagent ? meta.ccSessionId : undefined),
          withdrawHeld: !driver && !receipt.providerTurnId }, receipt.attemptId, fromRecord);
        if (matches(archive?.outcome)) outcome = archive.outcome;
        held ||= archive?.held;
      }
    }
    if (matches(outcome) && outcome.status === 'completed') {
      const answer = orch.answerFileFor(receipt.turnNum, receipt.sid);
      const text = answer?.writer === 'member' ? outcome.text : outcome.answerText;
      if (typeof text === 'string') {
        orch.markNativeAnswerRuleDelivered(receipt.attemptId);
        const result = { ...outcome, text, status: 'completed', signalSource: 'acp',
          finality: 'provider_final', promptDelivered: true, providerTurnId: outcome.turnId,
          attemptId: receipt.attemptId, runId: receipt.runId, memberId: receipt.memberId, speaker: liveSession?.title || receipt.label };
        const patched = revisiting ? patchRecoveredCardAnswer(meeting, orch, receipt, result)
          : orch.patchTurnResult(receipt.turnNum, receipt.sid, result);
        if (patched) publishAttempt(meeting.id, orch, orch.getAttempt(receipt.attemptId), { recovery: true });
        return patched ? 'settled' : 'ignored';
      }
    }
    if (held || (!revisiting && matches(outcome) && outcome.status === 'failed')) {
      const failure = held ? classifyProviderFailure({ reason: 'restart_queued_not_sent' })
        : classifyProviderFailure({ message: outcome.error || '原生会话记录了本轮错误', force: true });
      const patched = orch.patchTurnResult(receipt.turnNum, receipt.sid, {
        attemptId: receipt.attemptId, runId: receipt.runId, memberId: receipt.memberId, speaker: liveSession?.title || receipt.label,
        providerTurnId: held ? undefined : outcome.turnId, status: 'errored', failure, text: '', signalSource: 'acp', promptDelivered: !held,
      });
      if (patched) publishAttempt(meeting.id, orch, orch.getAttempt(receipt.attemptId), { recovery: true });
      return patched ? 'settled' : 'ignored';
    }
    if (revisiting) return 'ignored';
    return markRestartCardInterrupted(meeting, orch, receipt, matches(outcome) ? outcome.turnId : receipt.providerTurnId)
      ? 'settled' : 'ignored';
  }

  // 小队成员说完了、还在等后台任务时 Hub 关闭：后台没人等了，会话记录里这一轮却是「已答完」。再打开时群里写明没等到哪几件（#3144）。
  function noteBackgroundLostByRestart(meeting, orch, attempt) {
    const tasks = attempt.backgroundWaiting;
    if (!Array.isArray(tasks) || !tasks.length) return;
    orch.appendSystemNote(attempt.turnNum, `@${attempt.label || attempt.memberId} 还在等后台任务时 Hub 关闭了，没等到这些任务的结果：${require('../../core/squad-protocol').nameTasks(tasks)}。群里只有它在那之前的回答，这件事可能还没做完；回话给负责人可以接着安排。`, { kind: 'squad', runId: attempt.runId });
    orch.updateAttempt(attempt.attemptId, { backgroundWaiting: null, backgroundLost: null }, 'attempt_background_wait');
    emitGroupChat('groupchat:room-state', { meetingId: meeting.id, revision: orch.state.revision });
  }

  async function recoverPendingAttempts(options = {}) {
    const meetings = options.meetingId
      ? [meetingManager.getMeeting(options.meetingId)].filter(Boolean)
      : ((meetingManager.getAllMeetings && meetingManager.getAllMeetings()) || []);
    const summary = { checked: 0, recovered: 0, pending: 0, finalizedRuns: 0, errors: [] };
    for (const meeting of meetings) {
      if (!meeting || !meeting.groupChat) continue;
      const orch = orchestratorFor(meeting.id);
      for (const attempt of Object.values(orch.state.attempts || {})) if (attempt?.backgroundLost) {
        try { noteBackgroundLostByRestart(meeting, orch, attempt); }
        catch (error) { warn('[groupchat] lost background note failed:', error && error.message); } // 这一条没写成不影响别的群恢复，名单留着下次再写
      }
      const recoverable = orch.listRecoverableAttempts({ sid: options.sid || null, recoveryOnly: true });
      const touchedRuns = new Set();
      const restartRunId = orch.state.activeRun && orch.state.activeRun.status === 'recovering'
        ? orch.state.activeRun.runId
        : null;
      for (const attempt of Object.values(orch.state.attempts || {})) {
        if (!attempt || !attempt.runId || !Number(attempt.turnNum)) continue;
        if (options.sid && attempt.sid !== options.sid) continue;
        if (attempt.recoveryReason !== 'hub_restart' && attempt.runId !== restartRunId) continue;
        if ((options.sid || attempt.failure?.code === 'submission_unknown')
            && isTerminalAttemptStatus(attempt.status) && attempt.failure?.restartInterrupted === true) recoverable.push(attempt);
        const alreadyFinalized = (orch.state.turns || []).some(turn => turn && turn.runId === attempt.runId);
        if (!alreadyFinalized) touchedRuns.add(attempt.runId);
      }
      for (const receipt of recoverable) {
        summary.checked += 1;
        touchedRuns.add(receipt.runId);
        const liveSession = sessionManager.getSession(receipt.sid);
        const restartCard = receipt.recoveryReason === 'hub_restart' && receipt.nativeOnly !== false
          && (isAcpCard(liveSession) || (receipt.nativeOnly === true
            && (isCodeAgentKind(receipt.kind) || /^deepseek-acp(?:-resume)?$/.test(receipt.kind))));
        if (restartCard) {
          try {
            const result = await recoverRestartCard(meeting, orch, receipt, liveSession);
            if (result === 'settled') summary.recovered += 1;
            if (result === 'pending') summary.pending += 1;
          } catch (error) {
            summary.errors.push({ meetingId: meeting.id, attemptId: receipt.attemptId, message: error?.message });
            if (markRestartCardInterrupted(meeting, orch, receipt)) summary.recovered += 1;
          }
          continue;
        }
        if (!liveSession) {
          const waiting = orch.updateAttempt(receipt.attemptId, {
            status: 'recovering',
            reason: 'awaiting_session_resume',
          }, 'attempt_recovery_waiting');
          publishAttempt(meeting.id, orch, waiting, { recovery: true });
          summary.pending += 1;
          continue;
        }
        try {
          const floor = Math.max(Number(receipt.startedAt) || 0, Number(receipt.acceptedAt) || 0, Number(receipt.dispatchAt) || 0);
          const nativeRuntime = require('../../core/codex-native-runtime').isNativeSession(liveSession);
          const nativeSession = nativeRuntime && (sessionManager.getNativeSession?.(receipt.sid) || sessionManager.getNativeCodex?.(receipt.sid));
          if (nativeRuntime && (receipt.nativeOnly !== false || nativeSession?.isCliProvider
              || liveSession.runtimeBackend === 'codex-app-server')) {
            if (nativeSession) await nativeSession.start();
            const acp = liveSession.runtimeBackend === 'acp' && !nativeSession?.isCliProvider;
            const card = acp && isAcpCard(liveSession);
            const answerFile = orch.answerFileFor(receipt.turnNum, receipt.sid);
            const turnId = acp ? nativeSession?.submissionTurnId?.(receipt.attemptId) : receipt.providerTurnId;
            const outcome = nativeSession && await nativeSession.readOutcome(turnId);
            if (outcome && (!acp || (outcome.clientSubmissionId === receipt.attemptId
                && (!receipt.providerTurnId || outcome.turnId === receipt.providerTurnId)))) {
              if (acp && outcome.status === 'completed') orch.markNativeAnswerRuleDelivered(receipt.attemptId);
              const status = outcome.status === 'failed' ? 'errored' : outcome.status;
              const failure = status === 'errored' ? classifyProviderFailure({ message: outcome.error, force: true }) : null;
              const result = {
                ...outcome, status, failure, statusReason: failure?.code,
                ...(status === 'completed' ? { finality: 'provider_final', promptDelivered: true } : {}),
                text: status === 'errored' && answerFile?.writer === 'hub' ? ''
                  : card && answerFile?.writer !== 'member' ? outcome.answerText : outcome.text,
                attemptId:receipt.attemptId,runId:receipt.runId,memberId:receipt.memberId,
                providerTurnId:outcome.turnId,speaker:liveSession.title || 'Codex',
                beforePublish: ({ text }) => emitGroupChat('groupchat-partial-update', { meetingId: meeting.id,
                  sid: receipt.sid, turnNum: receipt.turnNum, runId: receipt.runId, attemptId: receipt.attemptId,
                  status, text, directAnswer: true, providerTurnId: outcome.turnId }),
              };
              const patched = card && status === 'completed' && receipt.failure?.code === 'submission_unknown'
                ? patchRecoveredCardAnswer(meeting, orch, receipt, result)
                : orch.patchTurnResult(receipt.turnNum, receipt.sid, result);
              if (patched) {
                publishAttempt(meeting.id,orch,orch.getAttempt(receipt.attemptId),{recovery:true});
                summary.recovered += 1;
              }
            } else if (acp && !turnId && nativeSession?.promptQueue?.removeUnsent(receipt.attemptId, { heldOnly: true })) {
              const failure = classifyProviderFailure({ reason: 'restart_queued_not_sent', force: true });
              orch.patchTurnResult(receipt.turnNum, receipt.sid, {
                attemptId: receipt.attemptId, runId: receipt.runId, memberId: receipt.memberId, speaker: liveSession.title,
                status: 'errored', failure, statusReason: failure.code, promptDelivered: false,
              });
              publishAttempt(meeting.id, orch, orch.getAttempt(receipt.attemptId), { recovery: true });
              summary.recovered += 1;
            } else {
              const pending = orch.updateAttempt(receipt.attemptId,{
                status:ATTEMPT_AWAITING_BINDING,reason:'native_outcome_unconfirmed', ...(turnId ? { providerTurnId: turnId } : {}),
              },'native_recovery_pending');
              publishAttempt(meeting.id,orch,pending,{recovery:true});
              summary.pending += 1;
            }
            continue;
          }
          if (receipt.nativeOnly !== false && liveSession.runtimeBackend === 'claude-stream-json') {
            const nativeSession = sessionManager.getNativeClaude?.(receipt.sid);
            const record = nativeSession?.records.get(receipt.attemptId);
            const matches = record && receipt.userMessageId === record.userMessageId
              && receipt.nativePromptFingerprint === record.fingerprint;
            if (matches && ['completed', 'failed', 'interrupted'].includes(record.status)) {
              orch.patchTurnResult(receipt.turnNum, receipt.sid, {
                text: record.finalText || '', status: record.status === 'failed' ? 'errored' : record.status,
                attemptId: receipt.attemptId, runId: receipt.runId, memberId: receipt.memberId,
                userMessageId: record.userMessageId, providerTurnId: null,
                signalSource: 'claude-stream-json', completedAt: record.completedAt,
                speaker: liveSession.title || 'Claude', finality: record.status === 'completed' ? 'provider_final' : record.status,
              });
              publishAttempt(meeting.id, orch, orch.getAttempt(receipt.attemptId), { recovery: true });
              summary.recovered += 1;
            } else {
              const pending = orch.updateAttempt(receipt.attemptId, {
                status: ATTEMPT_AWAITING_BINDING, reason: 'native_outcome_unconfirmed',
              }, 'native_recovery_pending');
              publishAttempt(meeting.id, orch, pending, { recovery: true });
              summary.pending += 1;
            }
            continue;
          }
          const extracted = await transcriptTap.extractLatestTurn(receipt.sid, floor, {
            providerTurnId:receipt.providerTurnId, userRecordId:receipt.userRecordId, prompt:receipt.prompt,
          });
          const codexFinal = isCodexBaseKind(receipt.kind) && extracted && extracted.extractMode === 'final_answer';
          // 与上面 auto-extract 同一条判据：恢复路径同样不能把未完成的开场白
          //   写成本轮最终答案（重启后它还会顺带 completeTurn 整轮）。
          const claudeFinal = isClaudeFamily(receipt.kind) && extracted
            && extracted.source === 'manual_claude_transcript'
            && extracted.extractMode === 'final_answer'
            && (!floor || Number(extracted.completedAt) >= floor);
          const providerTurnMatches = !receipt.providerTurnId || !extracted || !extracted.turnId
            || String(receipt.providerTurnId) === String(extracted.turnId);
          if (extracted && extracted.text && (codexFinal || claudeFinal) && providerTurnMatches) {
            const member = groupMembersForMeeting(meeting).find(item => item.sid === receipt.sid) || {};
            orch.patchTurnResult(receipt.turnNum, receipt.sid, {
              text: extracted.text,
              status: 'completed',
              memberId: receipt.memberId || member.memberId,
              speaker: member.displayName || liveSession.title || liveSession.kind || 'AI',
              attemptId: receipt.attemptId,
              runId: receipt.runId,
              providerTurnId: extracted.turnId || receipt.providerTurnId || null,
              signalSource: isCodexBaseKind(receipt.kind)
                ? 'codex_auto_extract_final_answer'
                : 'claude_auto_extract_final_answer',
              finality: 'provider_final',
              completedAt: extracted.completedAt || Date.now(),
            });
            const recovered = orch.getAttempt(receipt.attemptId);
            publishAttempt(meeting.id, orch, recovered, { recovery: true });
            summary.recovered += 1;
          } else {
            const waiting = orch.updateAttempt(receipt.attemptId, {
              status: extracted && extracted.extractMode === 'partial_commentary'
                ? ATTEMPT_RUNNING
                : ATTEMPT_AWAITING_BINDING,
              reason: extracted && extracted.extractMode || 'final_not_persisted_yet',
            }, 'attempt_recovery_pending');
            publishAttempt(meeting.id, orch, waiting, { recovery: true });
            summary.pending += 1;
          }
        } catch (error) {
          summary.errors.push({ meetingId: meeting.id, attemptId: receipt.attemptId, message: error && error.message });
          const waiting = orch.updateAttempt(receipt.attemptId, {
            status: ATTEMPT_AWAITING_BINDING,
            reason: 'recovery_read_failed',
          }, 'attempt_recovery_failed');
          publishAttempt(meeting.id, orch, waiting, { recovery: true });
          summary.pending += 1;
        }
      }

      for (const runId of touchedRuns) {
        const attempts = Object.values(orch.state.attempts || {}).filter(item => item && item.runId === runId);
        if (!attempts.length || attempts.some(item => !isTerminalAttemptStatus(item.status))) continue;
        const turnNum = Number(attempts[0].turnNum) || 0;
        if (!turnNum || (orch.state.turns || []).some(turn => turn && turn.runId === runId)) continue;
        const userMessage = (orch.state.messages || []).find(item => item && item.role === 'user' && Number(item.turnNum) === turnNum);
        const members = groupMembersForMeeting(meeting);
        const memberBySid = Object.fromEntries(members.map(member => [member.sid, member]));
        const results = attempts.map(attempt => resultFromPersistedAttempt(orch, attempt));
        const recovered = orch.completeTurn(turnNum, userMessage && userMessage.content || '', results, memberBySid, {}, {
          dispatchMode: 'recovery', runId, detached: attempts[0].detached === true,
        });
        if (recovered && recovered.discarded) continue;
        if (attempts[0].detached) {
          emitGroupChat('groupchat:room-state', { meetingId: meeting.id, revision: orch.state.revision });
          summary.finalizedRuns += 1;
          continue;
        }
        emitGroupChat('groupchat-turn-complete', {
          meetingId: meeting.id,
          turnNum,
          runId,
          mode: 'group',
          results,
          meta: { dispatchMode: 'recovery' },
          superseded: false,
          interrupted: results.some(item => item.status === 'interrupted'),
          completedAt: Date.now(),
          recovered: true,
        });
        summary.finalizedRuns += 1;
      }
      if (!options.sid && deps.getResumeService) rateRetry.restore(meeting.id);
    }
    return summary;
  }

  async function runRecoveryForSession(sessionId) {
    const session = sessionManager.getSession(sessionId);
    if (!session || !session.meetingId) return { checked: 0, recovered: 0, pending: 0, finalizedRuns: 0, errors: [] };
    const delays = [0, 1000, 2000, 4000, 8000, 16000];
    let aggregate = { checked: 0, recovered: 0, pending: 0, finalizedRuns: 0, errors: [] };
    for (const delayMs of delays) {
      if (delayMs) {
        await new Promise(resolve => {
          const timer = setTimeout(resolve, delayMs);
          timer.unref?.();
        });
      }
      const current = await recoverPendingAttempts({ meetingId: session.meetingId, sid: sessionId });
      aggregate = {
        checked: aggregate.checked + current.checked,
        recovered: aggregate.recovered + current.recovered,
        pending: current.pending,
        finalizedRuns: aggregate.finalizedRuns + current.finalizedRuns,
        errors: aggregate.errors.concat(current.errors || []),
      };
      if (current.pending === 0) break;
    }
    return aggregate;
  }

  function recoverSession(sessionId) {
    const key = String(sessionId || '');
    if (!key) return Promise.resolve({ checked: 0, recovered: 0, pending: 0, finalizedRuns: 0, errors: [] });
    if (recoveryBySid.has(key)) return recoveryBySid.get(key);
    const task = runRecoveryForSession(key).finally(() => {
      if (recoveryBySid.get(key) === task) recoveryBySid.delete(key);
    });
    recoveryBySid.set(key, task);
    return task;
  }

  sessionManager.on?.('native-groupchat-bound', sid => {
    recoverSession(sid).catch(error => warn('[groupchat] ACP bound recovery failed:', error.message));
  });

  function markProcessExitForSession(sessionId, exitInfo) {
    clearPtyWait(sessionId);
    const watchers = matchingActiveWatchers(watcher => watcher.sid === sessionId);
    if (!watchers.length) return false;
    const adapted = exitInfo
      ? { code: typeof exitInfo.exitCode === 'number' ? exitInfo.exitCode : null, signal: exitInfo.signal }
      : { code: null };
    log(`[group-chat] PTY exit detected for sid=${sessionId.slice(0, 8)} (code=${adapted.code} signal=${adapted.signal || 'none'}), notifying watcher`);
    for (const watcher of watchers) {
      try {
        if (watcher.isQueuedNative?.()) {
          watcher.withdrawUnsent();
          watcher.markErrored('queued_not_sent', { promptDelivered: false });
        } else if (!watcher.isRecoveringNative?.()) {
          watcher.markProcessExit(adapted);
        }
      } catch (e) {
        warn('[group-chat] markProcessExit threw:', e.message);
      }
    }
    return true;
  }

  return {
    dispatchGroupChatTurn,
    roomHasCard,
    hasPendingMemberRetry: (meetingId, sid, turnNum) => pendingMemberRetries.has(memberRetryKey(meetingId, sid, turnNum)),
    getUnsentMemberRetry,
    withdrawUnsentMemberRetry,
    // 定时发送（core/scheduled-prompts.js）用：这个群聊有没有正在派发、还没答完的用户轮。
    isMeetingTurnInFlight: meetingId => (meetingInFlightTurns.get(String(meetingId || '')) || 0) > 0,
    handoffMeetingTurn,
    interruptMeetingTurn,
    groupMembersForMeeting,
    groupRosterWithDormant,
    getActiveWatchers,
    getActiveWatchersByAttempt: () => activeWatchersByAttempt,
    getGroupChatWatcher: () => groupChatWatcher,
    markProcessExitForSession,
    recoverPendingAttempts,
    tickRateRetries: rateRetry.tick,
    cancelMemberRateRetry: sid => rateRetry.cancel(null, sid),
    restoreRateRetries: () => {
      for (const m of meetingManager.getAllMeetings()) if (m.groupChat) rateRetry.restore(m.id);
    },
    recoverSession,
    settleClaudeUnknownAttempt,
  };
}

module.exports = {
  CODEX_AUTO_EXTRACT_DELAY_MS,
  INTERRUPT_KEY,
  createGroupChatDispatcher,
  _parseGroupTargets: parseGroupTargets,
};
