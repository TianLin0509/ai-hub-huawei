'use strict';
// 一键续跑候选清单的主进程接线（2-2，core/resume-candidates.js）：
//   启动 20 秒后读一次上一个 Hub 留下的会话清单（断了的），之后每分钟写心跳、巡逻判停（低开销模式下不巡逻）；
//   退出前补写一次心跳。界面经 resume:list / resume:dismiss / resume:prepare / resume:settle 操作，清单变化推 resume:changed。
// 自动续跑（W5）另记三样运行事实（只在内存，每会话一条）：最近一次「本轮失败」事件、用户亲手发出的时刻、用户按停止 / 本轮中止的时刻。
const { ResumeCandidates, readState } = require('../core/resume-candidates');
const { classifyFailure, unclearRateFeature, patrolResumeText } = require('../core/auto-resume/decide');

const TICK_MS = 60_000;
const FIRST_SCAN_MS = 20_000;
const KEEP = 200;

function remember(map, key, value) {
  map.delete(key); map.set(key, value);
  if (map.size > KEEP) map.delete(map.keys().next().value);
}

// 终端 StopFailure 的 message 可能只有代号，详情和末条报错里才有上限与恢复时间。
// 不把普通的长回复、工具输出或整个错误对象当成错误文本。
function failureText(ev) {
  const detail = ev.errorInfo ?? ev.errorDetails;
  const fields = [ev.message, ev.reason, ev.rawReason, ev.error?.message || ev.error,
    detail?.message || detail, detail?.error?.message, detail?.code, ev.errorDetails?.message || ev.errorDetails];
  const reply = ev.lastAssistantMessage;
  if (typeof reply === 'string' && reply.length <= 400 && /^(?:API\s*Error|HTTP\b|429\b|token\s*消耗过快|已达到|额度|限流|请求过于频繁|并发超限)/i.test(reply.trim())) fields.push(reply);
  const retry = ev.retryAfter ?? detail?.retryAfter ?? detail?.headers?.['retry-after'];
  if (typeof retry === 'number' || typeof retry === 'string') fields.push('Retry-After: ' + retry);
  return [...new Set(fields.filter(v => typeof v === 'string' && v.trim()))].join('\n');
}

// 部分终端把报错当成完整回答。只认带错误标记的独立短句，普通回答提到 429 不算。
function terminalErrorReply(ev) {
  const text = typeof ev?.text === 'string' && ev.text.trim();
  if (!text || text.length > 400 || !/^API Error\b/i.test(text) || ev.toolCalls?.length || ev.toolCount) return false;
  return classifyFailure(text) !== 'unknown';
}

// 结构化 Claude 的 startedAt 是首段回答到达的时刻，可能晚于用户拒绝工具。以对应消息的提交时间区分新旧轮次。
function turnInputAt(info, startedAt) {
  return (info?.runtimeBackend === 'claude-stream-json' && Number(info.nativeRuntime?.submission?.submittedAt)) || startedAt;
}

// extraNeedsInput：main.js 里和桌宠「等你」灯同一口径的判据（sessionNeedsUserInput + 终端权限弹窗 + 运行真相 waiting，审查 r1 P1-2）。
// compacting：软压缩进行中（压完由软压缩自己发「继续」，审查 r1 P2-2）。draftOf：主进程草稿库里的草稿（审查 r1 P0-4）。
function createResumeCandidatesService({ ipcMain, dataDir, sessionManager, sendToRenderer = () => {}, lowOverhead = () => false,
  autoEnabled = () => false, teamRole = () => null, extraNeedsInput = () => false, compacting = () => false, draftOf = () => '',
  quotaWaiting = () => false, onForget = () => {}, onRateStop, onTakeover, hasQueuedPrompt = () => false,
  logger = console, setTimer = setTimeout, setRepeat = setInterval, now = Date.now }) {
  const failures = new Map();   // sessionId -> { at, message, word }
  const userInputs = new Map(); // sessionId -> 用户从输入框亲手发出的时刻（卡片 / 原生会话没有终端输入时刻）
  const stops = new Map();      // sessionId -> 用户按停止 / 本轮中止的时刻
  const logged = new Set();
  const resumeText = patrolResumeText('限流');
  let service = null;
  const noteTurnFailed = (sessionId, ev = {}) => {
    if (!sessionId) return;
    let message = failureText(ev);
    const failedAt = Number(ev.at) || now();
    if (ev.signalSource === 'stop_failure' && /^rate_limit(?:_error)?$/i.test(message.trim())) {
      // 这个代号既可能是额度墙也可能是短期限速。没有同回合正文时不能猜。
      const info = sessionManager.sessions.get(sessionId)?.info;
      let state;
      try { if (info?.transcriptPath) state = readState(info); } catch { /* 保守只提醒 */ }
      if (state?.lastKind === 'api-error' && Math.abs(state.lastAt - failedAt) < 10000 &&
          state.lastAt >= factsOf(sessionId).turnStartedAt && !/^(?:API Error:?\s*)?rate_limit(?:_error)?$/i.test(state.errorText)) {
        message = state.errorText;
      } else message = '待核对额度上限';
    }
    let word = null;
    try { word = require('../core/turn-outcome').categorize(message, { failed: true }); } catch { word = null; }
    if (failures.get(sessionId)?.at > failedAt) return;
    const kind = classifyFailure(message, word);
    const feature = kind === 'quota' && unclearRateFeature(message, word);
    if (feature && !logged.has(feature)) {
      logged.add(feature);
      logger.info?.('[resume] 未确认限速，仅提醒，特征=' + feature);
    }
    if (kind === 'quota') word = 'err-quota';
    if (kind === 'rate') word = 'err-rate';
    // 先按完整报错提取限速类型与重试时间，正文不写入心跳。
    const rate = kind === 'rate' ? require('../core/auto-resume/patrol-judge').faultFields(message, 'rate', failedAt) : null;
    remember(failures, sessionId, { at: failedAt, message: rate ? (rate.tokenRate ? 'token 消耗过快' : '限流') : message.slice(0, 300), word, ...(rate && { rate }) });
    if (kind !== 'rate') return service.noteOtherFailure(sessionId, failedAt, kind, message);
    const check = () => service.noteRateFailure(sessionManager.sessions.get(sessionId)?.info);
    // AcpSession.finish 在同步通知本轮失败之后才清 active。
    if (factsOf(sessionId).turnActive) queueMicrotask(() => safe(check));
    else check();
  };
  // 只有已经发出的新一轮才解除停止。上一轮的迟到回执、草稿和排队都不能解除。
  const noteTurnStarted = (sessionId, at) => {
    const stoppedAt = stops.get(sessionId);
    if (!stoppedAt || !(Number(at) > stoppedAt)) return;
    stops.delete(sessionId);
    service?.clearStopped(sessionId, Number(at));
  };
  const noteUserInput = (sessionId, { pending = false } = {}) => {
    if (!sessionId) return;
    const at = now();
    remember(userInputs, sessionId, at);
    failures.delete(sessionId);
    if (!pending) noteTurnStarted(sessionId, at);
    service?.cancelSessionAuto(sessionId, 'user-active', '倒计时期间你在这个会话里发了消息');
    onTakeover?.(sessionId);
  };
  const noteTurnAborted = (sessionId, requestedAt, { observed = false } = {}) => {
    if (!sessionId) return;
    // 停止确认可能比下一条消息晚回来，不能让旧回合的确认盖住新一轮。
    if (requestedAt && (userInputs.get(sessionId) > requestedAt || factsOf(sessionId).turnInputAt > requestedAt)) return;
    failures.delete(sessionId);
    // CLI 的收尾事件也可能由系统关机触发。它只能取消本轮倒计时，不是按过停止的证据。
    if (!observed) {
      remember(stops, sessionId, requestedAt || now());
      service?.markStopped(sessionId);
    }
    service?.cancelSessionAuto(sessionId, 'user-stop', observed ? '本轮已中止' : '你按了停止');
  };
  const factsOf = id => {
    const entry = sessionManager.sessions.get(id);
    const info = entry && entry.info || {};
    let cliExitedToShell = false;
    try { cliExitedToShell = !!(entry && entry.pty && sessionManager.isHostShellActive(id)); } catch { /* 读不到按没退出 */ }
    // 卡片 / 原生 / Lite 会话（DSH 卡片、Codex 原生、CodeAgent Lite）的回合状态不走 agentTurnActive（审查 r1 P0-3）：
    // 兜底看会话自己报的运行状态（turnInFlight、nativeRuntime.state）和开工时刻。
    const runtime = info.nativeRuntime || {};
    let inFlight = false;
    try { inFlight = typeof entry?.pty?.turnInFlight === 'function' && entry.pty.turnInFlight() === true; } catch { inFlight = false; }
    // 断线的原生会话不算在干活（审查 r2 P2-1：断线时 state 可能还停在 running）。
    const nativeBusy = runtime.connection !== 'disconnected' && (runtime.state === 'running' || runtime.state === 'waiting');
    const turnActive = !!(entry && entry.agentTurnActive) || inFlight || nativeBusy ||
      !!entry?.serveTurnBusy || ['submitting', 'unknown'].includes(runtime.submission?.status);
    // 原生运行状态在回合结束后仍保留最近一轮的开工时刻，照取（审查 r2 P1-1：失败后归零会让旧的「按过停止」永远压过新回合）。
    const startedAt = Math.max(Number(entry && entry.agentTurnStartedAt) || 0, Number(entry && entry.serveTurnStartedAt) || 0,
      Number(runtime.startedAt) || 0);
    // 用户操作时刻：输入框亲手发出 + 终端敲键（终端输入时刻里自动续跑自己写进去的那段排除掉）。
    const ptyAt = Number(entry && (entry.lastRealInputAt ?? entry.lastInputAt)) || 0;
    const ownPty = ptyAt && service ? service.isOwnInput(id, ptyAt) : false;
    const stopAt = Number(stops.get(id)) || 0;
    const userAt = Math.max(Number(userInputs.get(id)) || 0, ownPty ? 0 : ptyAt);
    let needsInput = info.needsUserInput === true || info.attentionState === 'needs-input' || info.modelConfirmationRequired === true;
    if (!needsInput) { try { needsInput = extraNeedsInput(id, entry) === true; } catch { needsInput = false; } }
    let compactingNow = false;
    try { compactingNow = compacting(id) === true; } catch { compactingNow = false; }
    return {
      processAlive: !!(entry && entry.pty && !entry.confirmedExit),
      turnActive,
      get queuedResume() {
        return hasQueuedPrompt(id, resumeText) ||
          entry?.pty?.promptQueue?.records?.some?.(item => item.text === resumeText) === true;
      },
      modelProgress: turnActive && service?.rate.sent.has(id) && entry?.pty?.items instanceof Map &&
        [...entry.pty.items.values()].some(item => item?.type === 'acpTool' || (item?.type === 'agentMessage' && item.text?.trim())),
      // 本回合已收到完成事件（Stop 回执 / 回合完成）；之后又开了新回合的不算。
      turnCompletedAt: entry && Number(entry.agentTurnCompletedAt) >= startedAt ? Number(entry.agentTurnCompletedAt) || 0 : 0,
      turnStartedAt: startedAt, turnInputAt: turnInputAt(info, startedAt),
      lastFailure: failures.get(id) || null,
      nativeQuota: !!sessionManager.getNativeClaude?.(id) || !!quotaWaiting(id),
      suspending: !!entry?.suspendRequestedAt || info.status === 'suspending',
      backgroundTasks: Number(info.nativeBackgroundTasks) || 0,
      cliExitedToShell,
      needsInput,
      userInputAt: userAt,
      // 用户按了停止 / 本轮中止，且之后没再开新回合、也没再发消息。
      // 敲键和输入草稿不代表开了新一轮；真正发送由 noteUserInput 清掉停止标记。
      intent: stopAt && stopAt >= turnInputAt(info, startedAt) ? 'stop' : null,
      compacting: compactingNow,
      role: teamRole(id),
      closed: /^(closed)$/.test(String(info.status || '')),
    };
  };
  service = new ResumeCandidates({
    dataDir,
    listSessions: () => sessionManager.getAllSessions(),
    factsOf,
    enabled: () => !lowOverhead(),
    autoEnabled,
    now, onRateStop,
    draftOf,
    onChange: list => sendToRenderer('resume:changed', { cards: list }),
  });
  const safe = (fn, fallback) => { try { return fn(); } catch (error) { logger.warn?.('[resume] failed:', error && error.message); return fallback; } };
  // 常驻卡片有时只更新运行状态，不另发终端失败事件。忽略仍在重连和结果未知的回合。
  sessionManager.on?.('codex-session-updated', s => safe(() => {
    const runtime = s?.nativeRuntime;
    if (!s?.id || !runtime || runtime.connection === 'disconnected' || ['submitting', 'unknown'].includes(runtime.submission?.status)) return;
    if (runtime.state === 'running') noteTurnStarted(s.id, turnInputAt(s, runtime.startedAt));
    // 成功必须等本轮完成事件核验正文，状态先于正文更新，不能抢先放行同组。
    if (!['failed', 'error'].includes(runtime.state)) return;
    const message = runtime.error?.message || runtime.error || runtime.reason;
    if (typeof message !== 'string' || (classifyFailure(message) !== 'rate' && !service.isRatePending(s.id))) return;
    const at = Number(runtime.completedAt || sessionManager.sessions.get(s.id)?.agentTurnFinishedAt);
    if (at && at > (failures.get(s.id)?.at || 0)) noteTurnFailed(s.id, { message, at, errorInfo: runtime.error });
  }));
  ipcMain.handle('resume:list', () => safe(() => ({ ok: true, cards: service.list() }), { ok: false, cards: [] }));
  ipcMain.handle('resume:dismiss', (_e, payload = {}) => safe(() => service.dismiss(String(payload.key || '')), { ok: false }));
  ipcMain.handle('resume:prepare', (_e, payload = {}) => safe(() => service.prepare(String(payload.key || ''),
    { auto: payload.auto === true, draftPending: payload.draftPending === true, immediate: payload.immediate === true }), { ok: false, message: '续跑准备失败' }));
  // 自动续跑（W5）：倒计时里取消这一次、单个会话的开关、查当前开关、倒计时中用户在这个会话里打字。
  ipcMain.handle('resume:cancel-auto', (_e, payload = {}) => safe(() => service.cancelAuto(String(payload.key || '')), { ok: false }));
  ipcMain.handle('resume:cancel-session-auto', (_e, payload = {}) => safe(() => service.cancelSessionAuto(String(payload.sessionId || '')), { ok: false }));
  ipcMain.handle('resume:set-session-auto', (_e, payload = {}) => safe(() => service.setSessionAuto(String(payload.sessionId || ''), payload.on !== false), { ok: false }));
  ipcMain.handle('resume:auto-settings', (_e, payload = {}) => safe(() => ({ ok: true, ...service.autoSettings(String(payload.sessionId || '')) }), { ok: false }));
  ipcMain.handle('resume:settle', (_e, payload = {}) => safe(() => service.settle(String(payload.key || ''), payload.token || null, payload.result || {}), { ok: false }));
  const forgetSession = (sessionId, opts) => safe(() => {
    failures.delete(sessionId); userInputs.delete(sessionId); stops.delete(sessionId);
    try { onForget(sessionId); } catch {}
    try { onTakeover?.(sessionId); } catch {}
    return service.forgetSession(sessionId, opts);
  });
  return {
    service,
    factsOf,
    noteTurnFailed: (sessionId, info) => safe(() => noteTurnFailed(sessionId, info)),
    noteCompleted: (sessionId, at) => safe(() => service.completeRate(sessionId, at)),
    noteUserInput: (sessionId, options) => safe(() => noteUserInput(sessionId, options)),
    noteTurnStarted: (sessionId, at) => safe(() => noteTurnStarted(sessionId, at)),
    noteTurnAborted: (sessionId, requestedAt, options) => safe(() => noteTurnAborted(sessionId, requestedAt, options)),
    // 会话关闭（休眠）/ 永久删除（审查 r1 P1-3）。
    forgetSession,
    noteSuspended: (id, reason) => safe(() => {
      if (['user-close','user-suspend','user-delete','user-bulk-idle','bulk-idle','memory-release'].includes(reason)) return forgetSession(id);
      if (['idle-timeout','memory-pressure','low-overhead-soft-cap'].includes(reason)) service.noteAutoSuspended(id);
    }),
    start() {
      const first = setTimer(() => { safe(() => service.scanPreviousHubs()); safe(() => service.tick()); }, FIRST_SCAN_MS);
      first?.unref?.();
      const timer = setRepeat(() => safe(() => service.tick()), TICK_MS);
      timer?.unref?.();
    },
    beforeQuit() { safe(() => service.markQuitting()); },
  };
}

module.exports = { createResumeCandidatesService, terminalErrorReply };
