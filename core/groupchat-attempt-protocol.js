'use strict';

const crypto = require('node:crypto');
const { classifyFailure } = require('./auto-resume/decide');
const CARD_FALLBACK_FAILED_MESSAGE = '这个成员改回终端没有成功，消息没有发出；可从侧栏休眠后恢复再重试';

const ATTEMPT_PREPARED = 'prepared';
const ATTEMPT_SUBMITTING = 'submitting';
const ATTEMPT_ACCEPTED = 'accepted';
const ATTEMPT_RUNNING = 'running';
const ATTEMPT_AWAITING_BINDING = 'awaiting_binding';
const ATTEMPT_AWAITING_FINAL_TEXT = 'awaiting_final_text';
const ATTEMPT_RECOVERING = 'recovering';
const ATTEMPT_COMPLETED = 'completed';
const ATTEMPT_FAILED = 'failed';
const ATTEMPT_INTERRUPTED = 'interrupted';
const ATTEMPT_SUPERSEDED = 'superseded';
const ATTEMPT_ABSENT = 'absent';
const ATTEMPT_HANDED_OFF = 'handed_off';

const TERMINAL_ATTEMPT_STATES = new Set([
  ATTEMPT_COMPLETED,
  ATTEMPT_FAILED,
  ATTEMPT_INTERRUPTED,
  ATTEMPT_SUPERSEDED,
  ATTEMPT_ABSENT,
  ATTEMPT_HANDED_OFF,
]);

const CLAUDE_FINAL_SOURCES = new Set([
  'stop_hook',
  'stop_reason_terminal',
  'idle_timer_terminal',
  'claude_auto_extract_final_answer',
]);

const CODEX_FINAL_SOURCES = new Set([
  'codex-app-server',
  'task_complete',
  'item_completed_agent_message_final_answer',
  'codex_auto_extract_final_answer',
]);

// ACP 类 kind（deepseek-acp / qwen / glm / pi）的权威结束信号。原生 ACP 进程报 'acp'；
// 同一 kind 跑在终端里时由 CLI 自己的回合事件报 'provider-cli'（DSH、GLM、pi）或 'qwen-cli'（千问）。
// 三者都是 CLI 自己声明的回合结束，不是从屏幕猜的（R38：小队里 DSH 成员的回答因为只认 'acp' 被整条丢掉）。
const ACP_FINAL_SOURCES = new Set(['acp', 'provider-cli', 'qwen-cli']);

function cleanPart(value, fallback) {
  const text = String(value == null ? '' : value)
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return text || fallback;
}

function randomId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return crypto.randomBytes(16).toString('hex');
}

function createRunId(meetingId, turnNum) {
  return `gcr-${cleanPart(meetingId, 'meeting')}-${Math.max(0, Number(turnNum) || 0)}-${randomId()}`;
}

function createAttemptId(runId, memberId) {
  return `gca-${cleanPart(memberId, 'member')}-${cleanPart(runId, 'run').slice(-20)}-${randomId()}`;
}

function promptFingerprint(prompt) {
  return crypto.createHash('sha256').update(String(prompt || '').replace(/\r\n/g, '\n').trim()).digest('hex');
}

function normalizeProviderFamily(kind) {
  const value = String(kind || '').trim().toLowerCase();
  // Resume kinds are persisted verbatim on the session (kind='deepseek-resume'
  // etc.). Missing one here silently drops the whole attempt gate back to the
  // permissive legacy path for that member, so keep both variants listed.
  if (require('./acp-profiles').isAcpKind(value)) return value.replace(/-resume$/, '');
  if (value === 'claude' || value === 'claude-resume'
      || value === 'deepseek-legacy' || value === 'deepseek-legacy-resume'
      || value === 'deepseek-claude' || value === 'deepseek-claude-resume'
      || value === 'codeagent' || value === 'codeagent-resume') return 'claude';
  if (value === 'codex' || value === 'codex-resume'
      || value === 'deepseek' || value === 'deepseek-resume') return 'codex';
  if (value === 'kimi' || value === 'kimi-resume') return 'kimi';
  if (value === 'gemini' || value === 'gemini-resume') return 'gemini';
  return value || 'unknown';
}

function isTerminalAttemptStatus(status) {
  return TERMINAL_ATTEMPT_STATES.has(String(status || ''));
}

function normalizeEventTime(event = {}) {
  for (const key of ['completedAt', 'failedAt', 'abortedAt', 'startedAt', 'submittedAt', 'observedAt']) {
    const value = Number(event[key]);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return 0;
}

function isAuthoritativeFinalSignal(kind, signalSource) {
  const family = normalizeProviderFamily(kind);
  const source = String(signalSource || '').trim();
  if (require('./acp-profiles').isAcpKind(kind)) return ACP_FINAL_SOURCES.has(source);
  if (family === 'claude') return CLAUDE_FINAL_SOURCES.has(source);
  if (family === 'codex') return CODEX_FINAL_SOURCES.has(source);
  // Gemini/Kimi taps emit turn-complete only after their provider-specific
  // parser has declared a terminal row. Preserve that existing contract while
  // Claude/Codex use the stricter source allowlists above.
  return !!source;
}

function compactRaw(value, max = 240) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : '';
}

function classifyProviderFailure(input = {}) {
  const rawValues = [input.reason, input.message, input.errorInfo, input.text]
    .map(value => String(value == null ? '' : value).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const rawLength = rawValues.reduce((total, value) => total + value.length, 0);
  const raw = rawValues
    .map(value => compactRaw(value, 600))
    .filter(Boolean)
    .join(' · ');
  if (!raw && !input.code && !input.uncertain) return null;
  // CodeAgent 的报错常带前缀（「CodeAgent 拒绝了这条消息：429 …」「API Error: 503 …」）：去掉前缀再按行首规则认，
  // 免得限流、服务不可用、鉴权都落进笼统的「本轮异常结束」（审查 P2-1）。
  const unwrapped = raw.replace(/^(?:CodeAgent 拒绝了这条消息[:：]\s*|API Error[:：]?\s*)+/i, '');
  // A provider refusal is often delivered as a short assistant message rather
  // than an error event. Keep this detector deliberately narrow so a real
  // technical answer discussing rate limits is never reclassified as failure.
  if (input.fromAssistantText === true && rawLength > 600) return null;
  // 有些适配器会同时填 message 和 text，先去掉重复值再核整句。
  const line = [...new Set(rawValues)].join(' · ');
  const assistant = input.fromAssistantText === true;
  // 看完整句式，不让开头的 API Error 或额度关键词把正常说明、问句变成失败。
  const body = line.replace(/^(?:CodeAgent 拒绝了这条消息[:：]\s*|API Error(?:[:：]\s*|\s+)|(?:错误|error)[:：]\s*)+/i, '');
  const refusal = !assistant || /^(?:(?:HTTP\s+)?429(?:\s+Too many requests)?|too many requests|rate[ _-]?limit(?:[ _-](?:reached|exceeded))?)[.!。]?$/i.test(body)
    || /^(?:请求过于频繁|触发限流|限流|请求过密|并发超限|tokens?\s*消耗\s*过快)(?:[，,。！!]\s*(?:请稍后重试|已达到\s*[\d.万亿千百]+\s*上限)?)?$/i.test(body)
    || /^(?:429[ :：]+)?(?:今日|当日|每日|本周|本月)?(?:额度|配额|余额|token)(?:已)?(?:用尽|用完|耗尽|不足)[。！!]?$/i.test(body)
    || /^(?:you['’]?ve hit your (?:session|usage) limit|(?:usage|session) limit (?:reached|exceeded)|quota (?:exceeded|exhausted)|insufficient (?:quota|credit))(?:\. upgrade to continue\.?|[.！!。]?|\s*·\s*resets\s+\d{1,2}(?::\d\d)?(?:am|pm)?(?: \([\w/+-]+\))?)$/i.test(body);
  const cause = refusal ? classifyFailure(raw, undefined, { unclearAsQuota: false }) : null;

  const definitions = [
    {
      code: 'card-fallback-member-closed', category: 'runtime', retryable: true, autoRetry: false,
      action: 'resume_then_retry', summary: '成员已被关闭，消息没有发出。请恢复该成员后重发',
      patterns: [/^card-fallback-member-closed$/i],
    },
    {
      code: 'card-fallback-member-suspended', category: 'runtime', retryable: true, autoRetry: false,
      action: 'resume_then_retry', summary: '成员已休眠，消息没有发出。请恢复该成员后重发',
      patterns: [/^card-fallback-member-suspended$/i],
    },
    {
      code: 'card-fallback-failed', category: 'runtime', retryable: true, autoRetry: false,
      action: 'retry', summary: CARD_FALLBACK_FAILED_MESSAGE,
      patterns: [/^card-fallback-failed$/i],
    },
    {
      code: 'queued_removed', category: 'runtime', retryable: true, autoRetry: false,
      action: 'retry', summary: '消息已移出待发送队列',
      patterns: [/^queued_removed$/i],
    },
    {
      // 终端没接收提交（main/groupchat/dispatcher.js SUBMIT_NOT_RECEIVED_MS）：先打开 CLI 核对，再重发；不自动重发。
      code: 'submission_not_received', category: 'runtime', retryable: true, autoRetry: false,
      action: 'open_cli_then_retry', summary: '没收到这条（终端没接收提交）',
      patterns: [/^submission_not_received$/i],
    },
    {
      // 成员在等用户确认模型，超过时限这条就不发了（core/group-chat-watcher.js ensureModelBeforeSubmission）。
      code: 'model_confirmation_timeout', category: 'runtime', retryable: true, autoRetry: false,
      action: 'open_cli_then_retry', summary: '在等你确认模型，这条没有发出',
      patterns: [/^model_confirmation_timeout$/i],
    },
    {
      code: 'queued_not_sent', category: 'runtime', retryable: true, autoRetry: false,
      action: 'retry', summary: '排队中的消息没有发出去',
      patterns: [/^queued_not_sent$/i],
    },
    {
      code: 'restart_queued_not_sent', category: 'runtime', retryable: true, autoRetry: false,
      action: 'retry', summary: 'Hub 重启时这条还在排队，没有发出去',
      patterns: [/^restart_queued_not_sent$/i],
    },
    {
      code: 'hub_restart_interrupted', category: 'runtime', retryable: true, autoRetry: false,
      action: 'retry', summary: 'Hub 重启打断了这一轮，可以重试',
      patterns: [/^hub_restart_interrupted$/],
    },
    {
      code: 'serve_restart_interrupted', category: 'runtime', retryable: true, autoRetry: false,
      action: 'retry', summary: 'CodeAgent 后台服务退出，打断了这一轮，可以重试',
      patterns: [/^serve_restart_interrupted$/],
    },
    {
      code: 'claude_backend_interrupted', category: 'runtime', retryable: true, autoRetry: false,
      action: 'retry', summary: 'Claude 后台进程退出，打断了这一轮，可以重新发送',
      patterns: [/^claude_backend_interrupted$/],
    },
    {
      code: 'serve_restart_not_delivered', category: 'runtime', retryable: true, autoRetry: false,
      action: 'retry', summary: '消息没有送到成员（后台进程中断），可以重发',
      patterns: [/^serve_restart_not_delivered$/],
    },
    {
      code: 'trusted_repo_required', category: 'policy', retryable: false, autoRetry: false,
      action: 'choose_trusted_repo', summary: '当前目录不在公司可信仓，CodeAgent 被风控',
      patterns: [/^trusted_repo_required$/],
    },
    {
      code:'submission_unknown', category:'reconciliation', retryable:false, autoRetry:false,
      action:'reconcile_native_history', summary:'本条提交待核对',
      patterns:[/CLAUDE_SUBMISSION_(?:UNKNOWN|TIMEOUT)/, /Claude submission requires reconciliation/i,
        /Claude 未确认本条输入.*提交状态待核对/, /Codex 请求超时：turn\/(?:start|steer).*结果待核对/,
        /ACP 未在期限内返回执行证据.*消息结果待核对/, /还没收到回复，任务可能仍在处理.*系统不会自动重发/],
    },
    {
      // DeepSeek 旧 Harness 成员：Hub 已把它改道到 DeepSeek API（main/token-plan-fallback-controller.js），重试即可恢复。
      code: 'token_plan_quota_rerouted', category: 'quota', retryable: true, autoRetry: true,
      action: 'retry_on_deepseek_api', summary: 'Token Plan 额度已用完，已改走 DeepSeek API',
      assistantText: true,
      patterns: [/\btoken_plan_quota_rerouted\b/],
    },
    {
      // 千问 / GLM 成员：不改道，等额度重置，不自动重试。
      code: 'token_plan_quota', category: 'quota', retryable: true, autoRetry: false,
      action: 'wait_for_reset', summary: 'Token Plan 额度已用完，等重置',
      assistantText: true,
      // 只认 Token Plan 自己的原文与 Hub 标记；其他供应商的 insufficient_quota 仍按普通额度错误处理。
      patterns: [/token-plan[\s\S]{0,40}quota has been exhausted/i, /\btoken_plan_quota\b/],
    },
    {
      code: 'quota_exceeded', category: 'quota', retryable: true, autoRetry: false,
      action: 'wait_or_switch_account', summary: '额度已用尽',
      assistantText: true,
      patterns: [
        /^you'?ve hit your (?:session|usage) limit\b/i,
        /^(?:error[:：\s-]*)?(?:usage|session) limit (?:reached|exceeded)\b/i,
        /^(?:error[:：\s-]*)?quota (?:exceeded|exhausted)\b/i,
        /^(?:error[:：\s-]*)?insufficient (?:quota|credit)\b/i,
        /^(?:错误[:：\s-]*)?(?:额度|配额)(?:已)?(?:用尽|耗尽|不足)/,
      ],
    },
    {
      code: 'rate_limited', category: 'quota', retryable: true, autoRetry: false,
      action: 'wait_then_retry', summary: '请求触发限流',
      assistantText: true,
      patterns: [],
    },
    {
      code: 'auth_required', category: 'auth', retryable: true, autoRetry: false,
      action: 'login_then_retry', summary: '登录或授权已失效',
      assistantText: true,
      patterns: [/^auth_required$/i, /^authentication[_-](?:failed|required)$/i, /^(?:error[:：\s-]*)?(?:401|403).*(?:unauthorized|forbidden)/i, /^please (?:run )?\/login/i, /^(?:you are )?not (?:logged in|authenticated)/i, /^authentication (?:failed|required)/i, /^(?:错误[:：\s-]*)?(?:登录失效|需要登录|鉴权失败)/],
    },
    {
      code: 'network_interrupted', category: 'network', retryable: true, autoRetry: false,
      action: 'restore_network_then_retry', summary: '网络连接中断',
      patterns: [/ECONN(?:RESET|REFUSED|ABORTED)/i, /E(?:NET|HOST)UNREACH/i, /ETIMEDOUT/i, /fetch failed/i, /network (?:error|unreachable|disconnected)/i, /stream disconnected/i, /connection (?:reset|closed|lost|failed)/i, /网络(?:中断|断开|不可达|错误)/],
    },
    {
      code: 'provider_unavailable', category: 'provider', retryable: true, autoRetry: false,
      action: 'wait_then_retry', summary: '服务暂时不可用',
      assistantText: true,
      patterns: [/^(?:error[:：\s-]*)?(?:service unavailable|temporarily unavailable|provider overloaded|capacity exhausted)\b/i, /^(?:error[:：\s-]*)?50[234]\b/i, /^(?:错误[:：\s-]*)?(?:服务暂时不可用|服务过载)/],
    },
    {
      code: 'context_limit', category: 'input', retryable: true, autoRetry: false,
      action: 'shorten_context_then_retry', summary: '上下文长度超限',
      patterns: [/context (?:length|window).*(?:exceed|limit|too long)/i, /maximum context/i, /prompt (?:is )?too long/i, /上下文.*(?:超限|过长)/],
    },
    {
      code: 'runtime_exited', category: 'runtime', retryable: true, autoRetry: false,
      action: 'resume_or_relaunch_then_retry', summary: 'Agent 运行载体已退出',
      patterns: [/pty exit/i, /cli_self_exit/i, /process[_ ]exit/i, /runtime exited/i, /会话.*退出|CLI.*退出/i],
    },
    {
      code: 'response_timeout', category: 'runtime', retryable: true, autoRetry: false,
      action: 'inspect_then_retry', summary: '等待回答超时',
      patterns: [/response_timeout/i, /hard timeout/i, /等待回答超时/],
    },
  ];

  // 终端在等人选择（core/group-chat-watcher.js、codeagent-model-picker.js 抛 cli-choice-pending）：这条没发出，按代码认，不按文字猜。
  if (input.code === 'model_confirmation_timeout' && input.fromAssistantText !== true) {
    return { code: 'model_confirmation_timeout', category: 'runtime', retryable: true, autoRetry: false,
      action: 'open_cli_then_retry', summary: '在等你确认模型，这条没有发出', detail: compactRaw(raw, 300) };
  }
  if (input.code === 'kimi-trust-pending' && input.fromAssistantText !== true) {
    return { code: 'kimi_trust_pending', category: 'runtime', retryable: false, autoRetry: false,
      action: 'open_cli', summary: 'Kimi 在等你确认是否信任这个文件夹：点「打开 CLI」确认后，重新发这条消息', detail: compactRaw(raw, 300) };
  }
  if (input.code === 'codex-login-required' && input.fromAssistantText !== true) {
    return { code: 'codex_login_required', category: 'runtime', retryable: true, autoRetry: false,
      action: 'open_cli_then_retry', summary: '这位成员的 Codex 需要重新登录，这条没有发出', detail: compactRaw(raw, 300) };
  }
  if (input.code === 'welink-page' && input.fromAssistantText !== true) {
    return { code: 'welink_page', category: 'runtime', retryable: true, autoRetry: false,
      action: 'open_cli_then_retry', summary: '这位成员的终端停在 WeLink 连接页，这条没有发出', detail: compactRaw(raw, 300) };
  }
  if (input.code === 'cli-choice-pending' && input.fromAssistantText !== true) {
    return { code: 'cli_choice_pending', category: 'runtime', retryable: true, autoRetry: false,
      action: 'open_cli_then_retry', summary: '终端里有一个选择框在等人处理，这条没有发出', detail: compactRaw(raw, 300) };
  }
  for (const definition of definitions) {
    if (input.fromAssistantText === true && definition.assistantText !== true) continue;
    if (!refusal && definition.category === 'quota') continue;
    if (!(definition.code === 'quota_exceeded' && cause === 'quota')
        && !(definition.code === 'rate_limited' && cause === 'rate')
        && !(definition.code === 'submission_unknown' && (input.uncertain === true
        || /^CLAUDE_SUBMISSION_(UNKNOWN|TIMEOUT)$/.test(input.code || '')))
        && !definition.patterns.some(pattern => pattern.test(raw) || (unwrapped !== raw && pattern.test(unwrapped)))) continue;
    const { patterns: _patterns, assistantText: _assistantText, ...failure } = definition;
    return { ...failure, detail: compactRaw(raw, 300) };
  }
  // 发送时明确没发出去（notSent：成员没收到这条，例如停止期间被取消、成员正在停止、连接未就绪）：按「未发出」结算，
  // 写明原因、给重新发送，不归成笼统的「本轮异常结束」（真机 SF1：「消息已取消，未发送」被记成 provider_error）。
  if (input.notSent === true && input.fromAssistantText !== true) {
    return { code: 'send_not_sent', category: 'runtime', retryable: true, autoRetry: false,
      action: 'resend', summary: '这条没有发出', detail: compactRaw(raw, 300) };
  }
  if (input.force === true) {
    return {
      code: 'provider_error',
      category: 'provider',
      retryable: true,
      autoRetry: false,
      action: 'inspect_then_retry',
      summary: 'Agent 本轮异常结束',
      detail: compactRaw(raw, 300),
    };
  }
  return null;
}

function attemptEventMatches(attempt, event = {}, options = {}) {
  if (!attempt || typeof attempt !== 'object') return { ok: true, legacy: true };
  const expectedSid = String(attempt.sid || '');
  const actualSid = String(event.hubSessionId || event.sessionId || event.sid || '');
  if (expectedSid && actualSid && expectedSid !== actualSid) {
    return { ok: false, reason: 'session_mismatch' };
  }
  if (event.attemptId && attempt.attemptId && String(event.attemptId) !== String(attempt.attemptId)) {
    return { ok: false, reason: 'attempt_mismatch' };
  }

  const expectedTurn = String(attempt.providerTurnId || '').trim();
  const actualTurn = String(event.turnId || event.providerTurnId || '').trim();
  if (options.strictAcpTurn && event.signalSource === 'acp') {
    if (!attempt.attemptId || event.clientSubmissionId !== attempt.attemptId) {
      return { ok: false, reason: 'submission_mismatch' };
    }
    if (!expectedTurn || !actualTurn) return { ok: false, reason: 'missing_provider_turn_id' };
  }
  // 派发前就存在的那一轮（Kimi 上一轮还在跑或刚停下）：它的结束事件不管什么时候到，都不是本轮的回答（审查 P0-1）。
  if (actualTurn && Array.isArray(attempt.staleProviderTurnIds) && attempt.staleProviderTurnIds.map(String).includes(actualTurn)) {
    return { ok: false, reason: 'stale_provider_turn', actualTurn };
  }
  if (expectedTurn && actualTurn && expectedTurn !== actualTurn) {
    return { ok: false, reason: 'provider_turn_mismatch', expectedTurn, actualTurn };
  }

  const family = normalizeProviderFamily(attempt.kind || options.kind);
  const acp = require('./acp-profiles').isAcpKind(attempt.kind || options.kind);
  const eventAt = normalizeEventTime(event);
  const floor = Math.max(
    Number(attempt.startedAt) || 0,
    Number(attempt.acceptedAt) || 0,
    Number(attempt.dispatchAt) || 0,
  );
  const toleranceMs = Math.max(0, Number(options.clockToleranceMs) || 250);
  if ((family === 'claude' || family === 'codex' || family === 'kimi' || acp || options.enforceTimeBoundary === true)
      && eventAt && floor && eventAt + toleranceMs < floor) {
    return { ok: false, reason: 'before_attempt_boundary', eventAt, floor };
  }

  if ((family === 'codex' || family === 'claude' || acp) && expectedTurn && !actualTurn && options.requireProviderTurn !== false) {
    return { ok: false, reason: 'missing_provider_turn_id', expectedTurn };
  }

  return {
    ok: true,
    legacy: !expectedTurn && !actualTurn,
    providerTurnId: actualTurn || expectedTurn || null,
  };
}

// 有的 CLI 将拒绝写成普通最终回答。只改变群聊卡片的原因和手动重试入口，
// 不把文字当成“未执行、未作答”的证据。
function assistantLimitRefusal(text) {
  if (!text || text.length > 600) return null;
  const f = classifyProviderFailure({ text, fromAssistantText: true });
  return f?.code === 'rate_limited' || f?.code === 'quota_exceeded' ? f : null;
}

module.exports = {
  assistantLimitRefusal,
  ACP_FINAL_SOURCES,
  CARD_FALLBACK_FAILED_MESSAGE,
  ATTEMPT_HANDED_OFF,
  ATTEMPT_PREPARED,
  ATTEMPT_SUBMITTING,
  ATTEMPT_ACCEPTED,
  ATTEMPT_RUNNING,
  ATTEMPT_AWAITING_BINDING,
  ATTEMPT_AWAITING_FINAL_TEXT,
  ATTEMPT_RECOVERING,
  ATTEMPT_COMPLETED,
  ATTEMPT_FAILED,
  ATTEMPT_INTERRUPTED,
  ATTEMPT_SUPERSEDED,
  ATTEMPT_ABSENT,
  TERMINAL_ATTEMPT_STATES,
  attemptEventMatches,
  classifyProviderFailure,
  createAttemptId,
  createRunId,
  isAuthoritativeFinalSignal,
  isTerminalAttemptStatus,
  normalizeEventTime,
  normalizeProviderFamily,
  promptFingerprint,
};
