'use strict';
const { classifyProviderFailure, isTerminalAttemptStatus } = require('../core/groupchat-attempt-protocol');
// 回答文件模式下一张成员卡片的状态与按钮安排（纯函数，渲染层只负责把结果拼成 HTML）。
// 卡片头只露当下最该点的一两个按钮，其余进「更多」。

const UNKNOWN_FAILURE = '本轮异常结束，请打开成员会话查看原因';
const detailCodes = new Set(['quota_exceeded', 'rate_limited', 'provider_unavailable', 'context_limit', 'auth_required',
  'runtime_exited', 'response_timeout', 'trusted_repo_required', 'send_not_sent']);
const failureLabels = {
  quota_exceeded: '额度已用尽；其他成员回答已保留，额度恢复或切换账号后可只重试本家',
  rate_limited: '因限流中断，可手动重试',
  network_interrupted: '网络连接中断；已保留现有输出，网络恢复后可只重试本家',
  queued_not_sent: '前一条任务异常结束，本条还在排队，未发出去。可以重试',
  queued_removed: '消息已移出待发送队列，可以重新发送',
  restart_queued_not_sent: 'Hub 重启时这条还在排队，没有发出去。可以重试',
  provider_unavailable: '服务暂时不可用；稍后可只重试本家',
  context_limit: '上下文长度超限；精简上下文后可只重试本家',
  runtime_exited: '成员会话已退出；可恢复会话后只重试本家',
  response_timeout: '等待回答超时；请先查看运行证据，再只重试本家',
  provider_error: UNKNOWN_FAILURE,
  hub_restart: 'Hub 重启后正在核对本轮消息',
  awaiting_session_resume: '等待该成员会话唤醒后继续收取结果',
  transcript_binding_pending: '成员已开工，正在等待会话记录绑定',
  native_connection_unknown: '成员连接断开，正在尝试恢复本轮',
  native_record_checking: '正在核对后台记录',
  claude_backend_recovering: '正在恢复 Claude 后台…',
  cli_starting: '正在等终端就绪，出现输入框后自动发出',
  native_outcome_unconfirmed: '正在核对成员会话里的本轮结果',
  recovery_read_failed: '暂时读不到会话记录，请打开成员会话查看',
  answer_recovered_before_retry: '原回答已找回，已撤销未发出的重试',
  auth_required: '登录或授权已失效，请重新登录后重试',
  welink_page: '这位成员的终端停在 WeLink 连接页，这条没有发出；请点「打开 CLI」按 Esc 回到输入框，再点「重试」',
  cli_choice_pending: '终端里有一个选择框在等人处理，这条没有发出；请点「打开 CLI」在终端里处理完，再点「重试」',
  codex_login_required: '这位成员的 Codex 需要重新登录，这条没有发出；请点「打开 CLI」按提示登录，登录好后再点「重试」',
  kimi_trust_pending: 'Kimi 在等你确认是否信任这个文件夹：点「打开 CLI」确认后，重新发这条消息',
  send_not_sent: '这条没有发出，成员没有收到；可以点「重新发送」',
  submission_not_received: '没收到这条（终端没接收提交）：先点「打开 CLI」看一眼终端，确认没收到再点「重试」重发',
  model_confirmation_timeout: '在等你确认模型，这条没有发出：点「打开 CLI」选好模型，再点「重试」',
  model_confirmation_pending: '在等你确认模型：点「打开 CLI」选好模型（3 分钟没选这条就不发了）',
};
const devFailureLabels = {
  quota_exceeded: '额度已用尽', rate_limited: '请求触发限流', network_interrupted: '网络连接中断',
  provider_unavailable: '服务暂时不可用', context_limit: '上下文过长', runtime_exited: '成员会话已退出',
  response_timeout: '等待回答超时', provider_error: '本轮异常结束',
};

function failureReasonLabel(reason, dev = false) {
  const failure = reason && typeof reason === 'object' ? reason : null;
  const code = String(failure?.code || (failure ? '' : reason) || '').trim();
  if (!code) return failure ? UNKNOWN_FAILURE : '';
  if (code === 'submission_unknown') return (failure?.restartInterrupted && failure.summary)
    || '本条是否受理或完成尚未确认；请打开会话核对原生历史，Hub 不会自动重发';
  if (dev && Object.hasOwn(devFailureLabels, code)) {
    return `${devFailureLabels[code]}；已有发言保留，处理后发送“继续”接续当前阶段`;
  }
  if (Object.hasOwn(failureLabels, code)) return failureLabels[code];
  const classified = classifyProviderFailure({ reason: code });
  if (classified?.code === code) return classified.summary;
  if (!failure && /(?:cli_self_exit|pty exit)/i.test(code)) return '成员终端已退出';
  if (!failure && /promise rejected/i.test(code)) return '内部等待异常，请打开成员会话查看状态';
  return UNKNOWN_FAILURE;
}

function rateText(at, now = Date.now()) {
  const minutes = at > now ? Math.max(1, Math.round((at - now) / 60000)) : 0;
  return minutes > 0 ? `因限流中断，约 ${minutes} 分钟后自动重试该成员` : '因限流中断，等待自动重试该成员';
}

function answerFailureText({ failure, statusReason, status, rateRetry, attemptId }) {
  if (status === 'errored' && failure?.code === 'rate_limited' && rateRetry?.autoAt && rateRetry.attemptId === attemptId) return rateText(rateRetry.autoAt);
  if (!failure && status !== 'errored' && !(status === 'interrupted' && isRestartInterruption(statusReason))) return '';
  const label = failureReasonLabel(failure || statusReason) || UNKNOWN_FAILURE;
  const code = failure?.code || statusReason;
  // 「没唤醒、这条没发给它」（#885 P2）：显示具体原因，不只显示固定概要。
  if (code === 'card-fallback-member-suspended' && failure?.detail && !String(failure.detail).startsWith('card-fallback-')) return String(failure.detail);
  if (typeof code === 'string' && code.startsWith('card-fallback-')) return label;
  const detail = detailCodes.has(code) ? String(failure?.detail || '').replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  return `这一轮没完成：${label}${detail && detail !== code ? `。报错原文：${detail}` : ''}`;
}

// 停下的原因（非重启类）：卡片状态写「已停止：原因」，让人知道是谁、为什么停的（2026-12-08 负责人 #544）。
const stopReasonLabels = {
  user_interrupt: '你停止了这一轮',
  user_interrupt_during_send: '你停止了这一轮',
  // 停在投出去之前（成员冷启动、还在准备）：成员没看到这条（负责人 #734）。
  stopped_before_send: '你停止了这一轮（成员还没收到这条）',
  force_settle: '你强制结束了这一轮',
  workflow_stop: '工作流已停止',
  squad_stop: '小队已停止',
  stop_unconfirmed: '没收到确认，稍后可重新发送',
};
function stopReasonText(code) {
  const key = String(code || '').trim();
  if (!key) return '';
  if (Object.hasOwn(stopReasonLabels, key)) return stopReasonLabels[key];
  // 成员自己报的人话原因（如「这一轮被中途停止了。」）照原文写；内部原因码不露给用户。
  return /[\u4e00-\u9fff]/.test(key) ? key.replace(/[。.\s]+$/, '').slice(0, 60) : '';
}

function isRestartInterruption(code) {
  return ['hub_restart_interrupted', 'serve_restart_interrupted', 'serve_restart_not_delivered', 'claude_backend_interrupted'].includes(code);
}

function statusBucket(status) {
  if (status === 'completed' || status === 'manual_extracted') return 'done';
  if (status === 'thinking' || status === 'streaming' || status === 'soft_alert' || status === 'queued'
      || status === 'awaiting_binding' || status === 'awaiting_final_text' || status === 'recovering' || status === 'waiting') return 'running';
  if (status === 'errored' || status === 'timeout' || status === 'send_stuck' || status === 'transport_lost') return 'warn';
  if (status === 'off' || status === 'absent' || status === 'superseded' || status === 'interrupted') return 'muted';
  return 'idle';
}

// 这位成员本轮是否还在干活（还在干活时不给「提取」「重新发送」，免得拿到半截回答或让它同时做两份）。
// 整轮要等最慢的成员结束才结算；在那之前按这位成员自己的状态判断，先答完的人不必陪着等。
function memberRunning(state, message) {
  if (!state) return true;
  if (activeDetachedAttempt(state.attempts?.[message.attemptId])) return true;
  const n = Number(message.turnNum);
  const settled = (Array.isArray(state.turns) ? state.turns : []).find(t => t && Number(t.n) === n)?.byStatus?.[message.sid];
  if (settled) return statusBucket(settled) === 'running';
  const own = String(message.status || '');
  const persisted = !String(message.id || '').startsWith('pending-');
  // 真按「文件交接」结算了（尝试记录、实时结果或已落盘的消息说的），这名成员这一步已经交差，不再算在跑（#1593 P0-2）。
  // 回答文件先到时 Hub 临时补的占位消息不算交接，成员可能还在写。
  if (state.attempts?.[message.attemptId]?.status === 'handed_off') return false;
  if (persisted && own === 'handed_off' && !message.filePlaceholder) return false;
  if (persisted && own && own !== 'handed_off' && ['done', 'warn', 'muted'].includes(statusBucket(own))) return false;
  const live = Number(state.currentTurn) === n ? state._partialBy?.[message.sid]?.status : '';
  if (live === 'handed_off') return false;
  for (const s of [live, own]) {
    if (!s || s === 'handed_off') continue;
    if (s === 'accepted') return true;
    return statusBucket(s) === 'running';
  }
  return !!state.currentMode && state.currentMode !== 'idle' && Number(state.currentTurn) === n;
}

function answerFileKey(answer) {
  if (answer?.state === 'draft') return 'draft';
  return ['rework', 'blocked'].includes(answer?.outcome) ? answer.outcome : 'ready';
}

function activeDetachedAttempt(attempt) {
  return !!attempt?.detached && !isTerminalAttemptStatus(attempt.status);
}

function isMemberRetryQueued(state, message) {
  const turns = state?.queuedMemberRetries?.[message.sid];
  return Array.isArray(turns) && turns.includes(Number(message.turnNum));
}

function detachedCardAttempt(message, state) {
  if (message.role !== 'assistant' || message.sourceMessage || message.supplementReply || message.status === 'progress_update') return null;
  const id = state.pendingPrompts?.[message.turnNum]?.[message.sid]?.attemptId || message.attemptId;
  const attempt = state.attempts?.[id];
  return activeDetachedAttempt(attempt) ? attempt : null;
}

function detachedCardMessage(message, state, partials) {
  const attempt = detachedCardAttempt(message, state);
  if (!attempt) return message;
  const partial = partials?.get(attempt.attemptId);
  const status = attempt.status === 'running' ? 'streaming'
    : ['prepared', 'submitting'].includes(attempt.status) ? 'thinking' : attempt.status;
  return { ...message, status, attemptId: attempt.attemptId, failure: null, statusReason: status === 'recovering' ? attempt.reason : null,
    approvalPending: attempt.approvalPending === true,
    sendStatus: partial ? partial.sendStatus : state.pendingPrompts?.[message.turnNum]?.[message.sid]?.status,
    ...(partial ? {
      content: typeof partial.text === 'string' ? partial.text : message.content, blocks: partial.blocks,
      displayMessages: partial.displayMessages ?? message.displayMessages,
    } : {}) };
}

// 成员冷启动（成员进程正在起来、卡片成员首次做 deny 安全自检）：卡片上写正在做哪一步、最长多久（铁律「绝不没有响应」）。
// 信号只读会话上已有的字段，不改启动与自检逻辑：
//   自检 —— 会话提示是 native-action-notice 的 SELFCHECK_WAIT_NOTICE（codeagent-serve-session 发出前等自检超过 0.5 秒时挂上，有结论收起）；
//   启动 —— 原生会话正在连接（nativeRuntime.connection === 'connecting'）或会话状态是 starting。
// 主进程的自检总限时 180 秒，到点改回终端；这里多留一点余量，超过仍在启动就按超时落终态，给原因和下一步。
const COLD_START_LIMIT_MS = 200_000;
const SELFCHECK_NOTICE_PREFIX = '正在核对禁用规则';
function coldStart(session, { now = Date.now(), since = 0 } = {}) {
  if (!session) return null;
  const selfcheck = String(session.nativeActionError || '').startsWith(SELFCHECK_NOTICE_PREFIX);
  // 普通重连（epoch > 1）和改道终端的中转（serveFallbackPending）也会显示连接中 / starting，那不是冷启动：
  // 这两种只在自检提示明确挂出时才报。
  const rejoin = Number(session.nativeRuntime?.epoch) > 1 || session.serveFallbackPending === true;
  const connecting = !rejoin && (session.nativeRuntime?.connection === 'connecting' || session.status === 'starting');
  if (!selfcheck && !connecting) return null;
  const elapsedMs = since > 0 ? Math.max(0, now - since) : 0;
  const seconds = Math.floor(elapsedMs / 1000);
  const used = seconds >= 2 ? `（已用 ${seconds} 秒）` : '';
  if (elapsedMs > COLD_START_LIMIT_MS) {
    return { phase: 'timeout', statusText: '启动超时',
      text: `这名成员启动超过 3 分钟仍没完成${selfcheck ? '（卡在首次安全自检）' : ''}。可以点「打开 CLI」看看卡在哪，或点「重新发送」再试一次。` };
  }
  if (selfcheck) {
    return { phase: 'selfcheck', statusText: '正在启动',
      text: `正在启动成员：首次使用这版 CodeAgent 要先做安全自检，最长约 3 分钟，完成后就开始回答${used}。` };
  }
  return { phase: 'starting', statusText: '正在启动',
    text: session.codeagentMemberCard === true
      ? `正在启动成员（首次还要做安全自检，最长约 3 分钟）${used}…`
      : `正在启动成员${used}…` };
}

// 每名成员的冷启动阶段与开始时刻（群聊面板用）。observe 返回阶段是否变了：变了要重绘群聊面板——
// 真机上 serve 先连上，自检提示 0.5 秒后才经 session-updated 挂上，不重绘就永远看不到。退出冷启动即清掉计时。
function coldStartTracker(clock = () => Date.now()) {
  const since = new Map();
  const phases = new Map();
  return {
    observe(sid, session) {
      const phase = coldStart(session)?.phase || '';
      const before = phases.get(sid) || '';
      if (phase) { phases.set(sid, phase); if (!since.has(sid)) since.set(sid, clock()); }
      else { phases.delete(sid); since.delete(sid); }
      return phase !== before;
    },
    // 卡片上用的启动说明（带已用时间，超时为 timeout）；不在冷启动返回 null。
    state(sid, session) {
      this.observe(sid, session);
      return since.has(sid) ? coldStart(session, { now: clock(), since: since.get(sid) }) : null;
    },
    active: () => since.size > 0,
  };
}

// 发送前在等成员终端出输入框（冷启动，主进程最多等 60 秒，超时落「会话还没就绪」终态）：卡片写等谁、已用多久。
function cliStartingText(name, elapsedMs = 0) {
  const seconds = Math.floor(Math.max(0, Number(elapsedMs) || 0) / 1000);
  return `正在等 ${name || '成员'} 的终端就绪，出现输入框后自动发出${seconds >= 1 ? `（已用 ${seconds} 秒）` : ''}`;
}

// 还在跑、尚无正文时卡片上的一句状态（与逐字收录卡片同一套说法）。
function waitingText(status, reason) {
  return status === 'queued' ? '本条消息已排队，前一条任务结束后才会发送。'
    : status === 'accepted' ? '引擎已收到本条消息，正在等待执行。'
    : status === 'awaiting_binding' ? 'Agent 已开始工作，正在等待会话记录绑定；不会自动重复发送。'
    : status === 'awaiting_final_text' ? '本轮答案尚待确认，正在核对最终记录。'
    : status === 'recovering' ? (['native_record_checking', 'claude_backend_recovering', 'cli_starting'].includes(reason) ? failureLabels[reason] : 'Hub 正在按本轮凭证恢复，不会重复发送。')
    : status === 'soft_alert' ? '等待时间较长，仍在运行；可点「打开 CLI」看一眼。'
    : '思考中…';
}

/**
 * @returns {{ hasText, running, sendStuck, status, statusText, body, cursor, exposed: string[], more: string[], retry: string }}
 * body：text | stuck | failure | waiting | running | missing
 * 按钮键：submitAgain 再次发送 · recollect 重新提取 · extract 提取 · retryFailed 重试（报错时外露）
 *        resend 重新发送（收在「更多」）· openCli 打开 CLI · viewPrompt / copyPrompt
 *        modelChange 点此换模型（模型权限被收回时最先露出）
 *        trustedRepo 换到可信仓目录新建会话（目录受限时优先处理）
 */
function plan({ message, opts = {}, state, failureText = '', modelRevoked = false, trustedRepoRequired = false }) {
  const answer = message.answer || null;
  const hasText = !!String(message.content || '').trim();
  const status = String(opts.status || message.status || '');
  const recordChecking = status === 'recovering' && message.statusReason === 'native_record_checking';
  const claudeRecovering = status === 'recovering' && message.statusReason === 'claude_backend_recovering';
  // 发送前在等终端就绪：opts.cliStartingText 由渲染层带上成员名和已用秒数，没有就用通用说法。
  const cliStarting = status === 'recovering' && message.statusReason === 'cli_starting' && !hasText;
  const approval = status === 'waiting' && message.approvalPending === true;
  const modelWait = status === 'waiting' && message.statusReason === 'model_confirmation_pending';
  const retryQueued = isMemberRetryQueued(state, message);
  const emptyNative = status === 'completed' && (message.answer?.state === 'delivered' || message.directAnswer === true);
  const sendStuck = !trustedRepoRequired && (opts.sendStatus || message.sendStatus) === 'stuck';
  // 回答文件先到时补的占位消息（成员还没结算）：读到过文件不等于答完，照旧按成员自己的状态判断在不在跑（#1603 P1-B）。
  const running = !trustedRepoRequired && (!answer || message.filePlaceholder === true) && memberRunning(state, message);
  // 这一轮正在进行、已经发给这名成员但它还没开工：不写「还没交」（像是成员偷懒），写「已发出，等待成员开始」。
  // 轮次结束后仍没有回答的，照旧写「还没交」。
  const ownBucket = statusBucket(String(opts.status || message.status || ''));
  const dispatched = !running && !hasText && !answer && !trustedRepoRequired && !!state && !!state.currentMode && state.currentMode !== 'idle'
    && Number(state.currentTurn) === Number(message.turnNum) && ownBucket === 'idle' && status !== 'handed_off';
  // 冷启动（见 coldStart）：只在还没有正文、没有更具体的状态时接管说明；超时落终态。
  // 排队中、正在按凭证恢复的卡片保留原来更具体的说明，不让启动说明盖掉。
  const startup = !hasText && (running || dispatched) && !['recovering', 'queued'].includes(status)
    && opts.startup && typeof opts.startup === 'object' ? opts.startup : null;
  const startupTimedOut = startup?.phase === 'timeout';
  if (startupTimedOut && !failureText) failureText = startup.text;
  const hasSid = !!message.sid;
  const failureCode = String((message.failure && message.failure.code) || message.statusReason || '');
  const unknown = failureCode === 'submission_unknown';
  const fallbackUnsent = failureCode.startsWith('card-fallback-') || ['send_not_sent', 'cli_choice_pending', 'welink_page', 'model_confirmation_timeout', 'codex_login_required', 'kimi_trust_pending'].includes(failureCode);
  // Kimi 在等你确认信任：只给「打开 CLI」，确认后用户重新发一条（新一轮），这里不给「重试」「提取」（负责人 #1730）。
  const kimiTrustPending = failureCode === 'kimi_trust_pending';
  const notReceived = failureCode === 'submission_not_received';
  // 停下的（非重启类）：状态写原因；没有输出时正文写「停止前没有输出内容」；有半截正文时正文前标「未完成」。
  const stoppedHere = status === 'interrupted' && !isRestartInterruption(failureCode);
  const stopReason = stoppedHere ? stopReasonText(message.stopReason) : '';
  // Claude 后台中途退出（#761 P2）：已流出的半截正文同样标「未完成」，并直接露出「重试」。
  const claudeCut = status === 'interrupted' && failureCode === 'claude_backend_interrupted';
  const partial = (stoppedHere || claudeCut) && hasText;
  // 已请成员停下、还没确认（Claude 结构化成员要等引擎回执）：写「正在停止」，不再显示「思考中 / 正在发言」。
  const stopping = running && opts.stopping === true;
  const failed = !hasText && !!failureText && (!startup || startupTimedOut);
  // 按「文件交接」结算、正文却没取到（#1447）：落终态「阶段文件已交付」，给「打开回答文件」直接看文件。
  // 回答文件确实落过盘（读到过、读出错或已应用过）才算「阶段文件已交付」；只登记了路径、成员没写文件的，
  // 照旧是「还没交」并给「提取」（316 核心冒烟 group-enter-send 第 2 轮）。
  const answerEntry = state?.answerFiles?.[String(Number(message.turnNum))]?.[message.sid];
  const fileLanded = !!answer || !!(answerEntry && (answerEntry.hash || answerEntry.readError));
  const handedOffEmpty = status === 'handed_off' && fileLanded && !message.filePlaceholder && !hasText && !running && !sendStuck;
  // 交付流有已交付 / 需返工 / 受阻 / 草稿几份文件，按这次读到的那份给（#1593 P2-1）；按钮只认轮次与成员，路径由主进程查。
  const answerFilePath = handedOffEmpty && answerEntry ? String(answerEntry[answerFileKey(answer)] || answerEntry.ready || '') : '';
  // 按钮照旧（不因补了说明就露出「重试」）：只把正文说明换成「停止前没有输出内容」。
  if (stoppedHere && !hasText && !failureText) failureText = '停止前没有输出内容';
  // 卡片上的操作刚点下、还在等后台（重新发送、重试、提取等）：状态立刻写正在做什么，操作按钮禁用防连点（负责人 #576）。
  const busyText = String(opts.busyText || '');
  const statusText = busyText ? busyText : retryQueued ? '等该成员空闲后重发' : sendStuck ? '输入未提交'
    : approval ? '等你批准'
    : modelWait ? '在等你确认模型'
    : recordChecking ? failureLabels.native_record_checking
    : claudeRecovering ? failureLabels.claude_backend_recovering
    : cliStarting && !stopping ? '等终端就绪'
    : status === 'waiting' ? '等待你的回复'
    : status === 'interrupted' ? (failureCode === 'serve_restart_not_delivered' ? '未送达'
      : isRestartInterruption(failureCode) ? '已中断' : stopReason ? '已停止：' + stopReason : '已停止')
    : unknown ? '结果待核对'
    : fallbackUnsent ? '未发出'
    : notReceived ? '没收到'
    : stopping ? '正在停止…'
    : startup && status !== 'waiting' ? startup.statusText
    : running ? (hasText ? '正在发言' : '思考中')
    : dispatched ? '等待开始'
    : handedOffEmpty ? '阶段文件已交付' : '';
  const body = hasText ? 'text' : sendStuck ? 'stuck' : failed || (stoppedHere && failureText) ? 'failure'
    : handedOffEmpty ? 'handedOff'
    : status === 'waiting' ? 'waiting' : startup || cliStarting ? 'starting' : running ? 'running' : emptyNative ? 'emptyNative'
    : dispatched ? 'dispatched' : 'missing';
  // 重新发送：成员已停下才给。缺回答不等于没收到任务，所以默认收进「更多」；
  // 本轮明确报错（且不是「提交待核对」）时直接露出「重试」。
  const canResend = hasSid && !retryQueued && !trustedRepoRequired && !running && !sendStuck && !unknown && !kimiTrustPending;
  // 模型权限被收回时先换模型，原样重试只会再失败一次。
  const retryFailed = canResend && !modelRevoked && (failed || status === 'errored' || status === 'timeout' || claudeCut);
  const readError = !!answer?.readError;
  const exposed = [];
  if (hasSid) {
    if (trustedRepoRequired) exposed.push('trustedRepo');
    else if (modelRevoked) exposed.push('modelChange');
    if (sendStuck) exposed.push('submitAgain');
    if (readError) exposed.push('recollect');
    if (answerFilePath) exposed.push('openAnswerFile');
    // 没发出去（终端在等人选择、发送时就被拒）：没有可提取的回答，不给「提取」。
    if (!hasText && !readError && !running && !sendStuck && !dispatched && !['kimi_trust_pending', 'cli_choice_pending', 'welink_page', 'send_not_sent', 'card-fallback-member-suspended', 'card-fallback-member-closed', 'model_confirmation_timeout', 'codex_login_required'].includes(message.failure?.code) && message.stopReason !== 'stopped_before_send') exposed.push('extract');
    // 启动超时：给「重新发送」（主进程此时已按自检限时改回终端或放弃，重发不会和在途的这条撞车）。
    if (startupTimedOut && !retryQueued && !retryFailed && !modelRevoked && !trustedRepoRequired) exposed.push('resend');
    if (retryFailed) exposed.push(message.failure?.action === 'resume_then_retry' ? 'resumeAndRetry' : 'retryFailed');
    if (unknown) exposed.push('openReview');
    else if (approval) exposed.push('openApproval');
    // 停在终端里等你处理（权限确认 / 提问）：有前置正文也把「打开 CLI」放在外面，与原生的「等你批准」一致（m15 #1131）。
    else if (!hasText || status === 'waiting') exposed.push('openCli');
  }
  const more = [];
  if (message.sourcePrompt) more.push('viewPrompt', 'copyPrompt');
  if (hasSid && hasText && !exposed.includes('openCli')) more.push('openCli');
  if (hasSid && unknown && !retryQueued && !trustedRepoRequired && !running && message.failure?.confirmableRetry) more.push('resend');
  return { hasText, running, sendStuck, status, statusText, body, cursor: running && !sendStuck && !stopping && !startupTimedOut, failureText, partial, busy: !!busyText,
    startupText: cliStarting ? String(opts.cliStartingText || failureLabels.cli_starting) : startup && !startupTimedOut ? startup.text : '', answerFilePath,
    exposed, more, retry: canResend && !retryFailed && !exposed.includes('resend') ? 'resend' : '' };
}

module.exports = { failureReasonLabel, answerFailureText, isRestartInterruption, stopReasonText, statusBucket, memberRunning, activeDetachedAttempt, isMemberRetryQueued,
  detachedCardAttempt, detachedCardMessage, waitingText, cliStartingText, plan, coldStart, coldStartTracker, COLD_START_LIMIT_MS, rateText };
