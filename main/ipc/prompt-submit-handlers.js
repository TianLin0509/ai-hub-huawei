'use strict';
// main/ipc/prompt-submit-handlers.js
// 普通会话「下方输入框 → PTY」的闭环发送（2026-09-03）。
//
// 在此之前这条路是**开环**的：renderer 写完 bracketed paste 之后，在 700/900/1100ms
//   三个固定时刻盲发 \r，发完就不管了。长 prompt 时 node-pty 的 inSocket 队列还没排空，
//   三个 \r 全被并进 BP_END 那一块当粘贴尾巴吃掉 —— 内容躺在 CLI 输入框里折叠成
//   [Pasted text +N lines]，没人再按一次回车，也没有任何 UI 提示，用户干等。
//
// 项目里其他调用方早就不走裸 'terminal-input' 了（study-handlers.js 那条注释写得很清楚），
//   这里把最后一条裸路径也接进去，普通会话与群聊从此共用同一套：
//     分块投喂 → 体积自适应 settle（等折叠标记出现就提前收工）→ 单发 \r
//     → 等 Claude UserPromptSubmit / Codex task_started 语义确认 → 缺确认才补一次回车
//     → 仍无确认就如实返回 stuck，由前端亮「补发」按钮。
//
// 非 paste-sensitive 的会话（powershell 等宿主 shell）保持原来的 text + '\r' 直写：
//   它们没有 paste-detect，走 sendToPty 只会白白吃掉几秒等待。

const { isPasteSensitive, isClaudeFamily, isCodexCliKind } = require('../../core/ai-kinds.js');
const groupChatWatcher = require('../../core/group-chat-watcher.js');
const { PromptSubmissionReceipts } = require('../../core/prompt-submission-receipts.js');
const CODEAGENT_SEND_TIMEOUT_MS = 120000;

// 每个会话串行化。用户连按两下回车时两次 sendToPty 会并发写同一个 PTY，
//   分块投喂下两条 payload 会交错成一团乱码 —— 这是分块引入的新风险，入口挡掉。
const _queues = new Map();

function enqueue(sessionId, task, watchBinding) {
  const prev = _queues.get(sessionId) || Promise.resolve();
  // task 内部自己 catch，所以链上不会有 rejection；仍加 catch 兜底防队列断裂。
  // Once DSH has durably attached this exact input to an active turn, its
  // own queue can accept the next message. Keep the caller's real ACK intact.
  let release, unsubscribe;
  const bound = watchBinding && new Promise(resolve => { release = resolve; });
  const next = prev.then(() => {
    if (watchBinding) unsubscribe = watchBinding(release);
    return task();
  });
  const tail = (bound ? Promise.race([next,bound]) : next).catch(() => {});
  _queues.set(sessionId, tail);
  // 队尾还是自己时才摘链，否则会把排在后面的人一起丢掉。
  tail.then(() => {
    unsubscribe?.();
    if (_queues.get(sessionId) === tail) _queues.delete(sessionId);
  });
  return next;
}

function firstLine(text) {
  const line = String(text || '').split(/\r?\n/).find(x => String(x || '').trim());
  return line ? line.slice(0, 160) : '';
}

function supportsMessageReceipt(kind, text) {
  // Native slash commands need not create a user-message record (e.g. /goal
  // writes a goal update). Keep their existing CLI submission contract.
  return (isClaudeFamily(kind) || isCodexCliKind(kind) || require('../../core/acp-profiles').isAcpKind(kind)) && !String(text).trimStart().startsWith('/');
}

const LATE_LOCAL_ACK_MAX_MS = 10 * 60 * 1000;

// 结构化（原生）Claude 输入框里的 `/effort <档>`：以前原样交给引擎，引擎切了档，但 Hub 元数据（界面思考档按钮）
// 和重连用的 --effort 没跟上——界面显示旧档，重连后又回到旧档。现在命令照旧走原路径（交接、断线重连、待发箱、
// 运行中排队都不变），引擎回报「Set effort level to <档>」后再把元数据和重连参数跟上，与思考档按钮落到同一结果。
// 只同步 Hub 重启时能沿用的档位；auto、ultracode 照旧只交给引擎（session-manager 的 CLAUDE_EFFORT_LEVELS 不认，
// 记进元数据重启后会变成 max）。
function isEngineEffortUnsupportedText(text) {
  const msg = String(text || '');
  if (!msg.trim()) return false;
  if (/超时|timeout|未连接|disconnected|closed|退出|exited|中断|aborted/i.test(msg)) return false;
  return /not supported|unsupported|does not support|invalid effort|unrecognized|未知|不支持|未确认思考档/i.test(msg);
}

function proxyEffortSyncError(sync) {
  return sync?.reason === 'shared-host'
    ? '共享主机模式下暂不支持会话中途切换思考档，请新建会话选择档位'
    : '公司模型反代尚未就绪，思考档未切换，请稍后重试';
}

function syncNativeEffortFromCommand({ session, text, result, sessionManager, sendToRenderer, logger = console }) {
  if (!session || !/^claude(?:-resume)?$/.test(session.kind || '')) return null;
  const native = sessionManager.getNativeClaude?.(session.id);
  if (!native) return null;
  const m = /^\/effort\s+(low|medium|high|xhigh|max)\s*$/i.exec(String(text || '').trim());
  // 先认发送成功（ok===true），再认引擎确认句（剥 ANSI、行首锚定两种句式），拒绝文案里引用到这句话不算。
  if (!m || result?.ok !== true) return null;
  const level = m[1].toLowerCase();
  if (require('../../core/api-source-route').companyEffortError(session, level)) return null;
  if (!require('../../core/claude-effort-confirm').effortConfirmed(result?.commandOutput, level)) return null;
  try {
    native.noteEffort?.(level);
    const updated = sessionManager.updateSessionMeta(session.id, { effort: level });
    if (updated) sendToRenderer('session-updated', { session: updated });
    return level;
  } catch (error) { logger.warn('[prompt-submit] /effort meta sync failed:', error && error.message); return null; }
}

function registerPromptSubmitIpc(ipcMain, deps) {
  const {
    sessionManager,
    transcriptTap,
    sendToRenderer = () => {},
    logger = console,
  } = deps;

  //   prepareNative：发送前的原生恢复（断线重连 + 核对）交给控制器串行做，不和交接 / 兜底并发；
  //   handleGated：claude-native:* 的审批、配置、重连都校验写权，交接进行中或写权在终端时拒绝，不碰旧句柄。
  const channelManaged = sessionId => !!sessionManager.isChannelManaged?.(sessionId);
  const prepareNative = (sessionId, native) => {
    const prepare = () => native.prepareForNewPrompt?.();
    const controller = channelManaged(sessionId) ? sessionManager.getChannelController() : null;
    return typeof controller?.prepareStructuredSend === 'function' ? controller.prepareStructuredSend(sessionId, prepare) : prepare();
  };
  const channelGate = sessionId => {
    if (!channelManaged(sessionId)) return { ok: true };
    try { return sessionManager.getChannelController().inputGate(sessionId, 'structured') || { ok: true }; }
    catch { return { ok: true }; }
  };
  const handleGated = (name, handler) => ipcMain.handle(name, (event, request = {}) => {
    const gate = channelGate(request?.sessionId);
    if (!gate.ok) return { ok: false, error: gate.reason, channelBlocked: true };
    return handler(event, request);
  });

  const onInputCleared = payload => sendToRenderer('codeagent-input-cleared', payload);
  sessionManager.on?.('codeagent-input-cleared', onInputCleared);
  const drafts = require('../../core/native-draft-store');
  for (const operation of ['read', 'save']) {
    ipcMain.handle('native-draft:' + operation, (_event, request = {}) => {
      const session = sessionManager.getSession(request.sessionId);
      // 休眠 / 还没唤醒 / Hub 重启后主进程里暂时没有活会话，也照常读写（2026-12-04：原来按「活会话 + 后端」放行，
      // 点开休眠会话时读草稿被拒，输入框挂红字「当前会话不支持草稿持久化」且唤醒后也不消失）。
      // 只有纯终端（PowerShell 等，没有输入框）不走草稿库；放行范围是渲染端 draftPersistable 的超集，两边不再错位。
      if (!require('../../core/agent-runtime-mode').draftStoreAccepts(session)) {
        return { ok: false, error: '终端会话没有输入框草稿' };
      }
      // 已永久删除的会话：迟到的读写一律拒收，不让它复活一条草稿。
      if (drafts.isForgottenSession(request.sessionId)) return { ok: false, error: '会话已删除', code: 'session-deleted' };
      try {
        const nativeDraftStore = drafts.sharedDraftStore({ logger, prune: true });
        const record = operation === 'read' ? nativeDraftStore.read(request.sessionId)
          : nativeDraftStore.save(request.sessionId, request.text, request.revision);
        // 输入框已经持有原文，确认版本即可，其他调用方保留完整回包。
        if (operation === 'save' && request.revisionOnly === true) return { ok: true, record: { revision: record.revision } };
        return { ok: true, record };
      } catch (error) {
        return { ok: false, error: error.message, code: error.code || null };
      }
    });
  }

  handleGated('claude-native:set-model', async (_event, request = {}) => {
    const native = sessionManager.getNativeClaude?.(request.sessionId);
    if (!native) return { ok: false, error: '这个会话的 Claude 连接已断开，重开会话后再切换模型' };
    // 公司版线路（API 网关、公司模型、自有接口、本机 CLI 配置）认线路模型表，与终端切换同一口径（core/session-route-models.js）；
    // 原来只认 claude-* 名字，网关会话点 glm / qwen 一律被拒（2026-12-17）。
    if (!require('../../core/session-route-models').claudeSwitchAllowed(sessionManager.getSession?.(request.sessionId), request.modelId)) {
      return { ok: false, error: '无法为当前 Claude 会话选择该模型：它不在这个会话线路的模型表里' };
    }
    try {
      await native.setModel(request.modelId);
      const currentModel = { id: request.modelId, displayName: request.modelId };
      const updated = sessionManager.updateSessionMeta(request.sessionId, { currentModel, fixedModel: request.modelId, modelPinSource: 'user' });
      if (!updated) throw new Error('模型已切换，但 Hub 元数据保存失败');
      sendToRenderer('session-updated', { session: updated });
      return { ok: true, model: currentModel };
    } catch (error) { return { ok: false, error: error.message }; }
  });

  // The thinking chip: the engine confirms the level, then Hub metadata follows.
  // For company-proxy sessions, Claude Code does not emit output_config.effort for custom model slugs,
  // so Hub also pushes the confirmed effort directly to company-model-proxy (/admin/session-effort).
  handleGated('claude-native:set-effort', async (_event, request = {}) => {
    const native = sessionManager.getNativeClaude?.(request.sessionId);
    if (!native) return { ok: false, error: 'Claude 原生连接不存在' };
    try {
      const session = sessionManager.getSession?.(request.sessionId);
      const apiRoute = require('../../core/api-source-route');
      const error = apiRoute.companyEffortError(session, request.effort);
      if (error) return { ok: false, error };
      const isCompanyProxy = Boolean(apiRoute.companyEffortLevels(session));
      const normalized = String(request.effort || '').trim().toLowerCase();
      let result;
      try {
        result = await native.setEffort(request.effort);
      } catch (err) {
        if (!isCompanyProxy || !['low', 'medium', 'high'].includes(normalized) || !isEngineEffortUnsupportedText(err?.message)) throw err;
        result = { effort: normalized, output: '', proxyManaged: true };
      }
      if (isCompanyProxy) {
        const sync = await require('../../core/company-model-proxy').syncSessionEffort(require('../../core/data-dir').getHubDataDir(), request.sessionId, result.effort);
        if (!sync?.ok) return { ok: false, error: proxyEffortSyncError(sync) };
        if (result.proxyManaged) native.noteEffort?.(result.effort);
      }
      const updated = sessionManager.updateSessionMeta(request.sessionId, { effort: result.effort });
      if (!updated) throw new Error('思考档已切换，但 Hub 元数据保存失败');
      sendToRenderer('session-updated', { session: updated });
      return { ok: true, result };
    } catch (error) { return { ok: false, error: error.message }; }
  });

  // Plan-mode banner: the same "切回默认模式" Codex offers, over Claude's own
  // permission-mode control frame.
  // 与输入框「权限」选择框（session:set-permission-mode）同一套核对：受约束会话（组队成员、群聊、来访、专用会话等）不能改，
  // 只认这个工具白名单里的档；引擎确认后写回会话信息并广播，休眠恢复不退回启动档（/permissions <档位> 也走这里）。
  handleGated('claude-native:set-permission-mode', async (_event, rawRequest) => {
    const request = rawRequest && typeof rawRequest === 'object' ? rawRequest : {};
    const session = sessionManager.getSession?.(request.sessionId);
    const native = sessionManager.getNativeClaude?.(request.sessionId);
    if (!native || !session) return { ok: false, error: 'Claude 原生连接不存在' };
    const plan = require('../../core/session-permission-switch').checkRequest(session, request.mode, {
      isMember: s => require('../../core/workspace-guard').isMember(s, request.sessionId), nativeClaude: true });
    if (!plan.ok) return { ok: false, error: plan.message };
    if (plan.unchanged) return { ok: true, result: { permissionMode: plan.mode } };
    // 启动时没带完全放行的进程，引擎不认当场切到完全放行：要按新档重启，那条路在输入框「权限」选择框里。
    if (plan.route === 'restart') return { ok: false, error: '切到「完全放行」要按新档重启这个会话：请点输入框下方的「权限」选择框切换（几秒钟，聊天记录接着用）' };
    try {
      const result = await native.setPermissionMode(plan.mode);
      const updated = sessionManager.updateSessionMeta?.(request.sessionId, { permissionMode: result?.permissionMode || plan.mode });
      if (updated) sendToRenderer('session-updated', { session: updated });
      return { ok: true, result };
    } catch (error) { return { ok: false, error: error.message }; }
  });

  handleGated('claude-native:steer-action', async (_event, request = {}) => {
    if (!channelManaged(request.sessionId)) return { ok: false, error: '这个会话不支持' };
    const native = sessionManager.getNativeClaude?.(request.sessionId);
    if (!native || typeof native.withdrawSteer !== 'function') return { ok: false, error: 'Claude 原生连接不存在' };
    const id = String(request.clientSubmissionId || '');
    if (!id) return { ok: false, error: '缺少这句话的回执号' };
    try {
      if (request.action === 'withdraw') return await native.withdrawSteer(id);
      if (request.action === 'send-now') return await native.steerSendNow(id);
      return { ok: false, error: '未知操作：' + request.action };
    } catch (error) { return { ok: false, error: error.message }; }
  });

  for (const action of ['respond', 'interrupt']) {
    handleGated('claude-native:' + action, async (_event, request = {}) => {
      const native = sessionManager.getNativeClaude?.(request.sessionId);
      if (!native) return { ok: false, error: 'Claude 原生连接不存在' };
      try {
        // 拒绝授权后不代发“继续”。附有替代做法的反馈仍是用户给出的新指令。
        const decision = request.decision;
        const declined = action === 'respond' && (['decline', 'cancel'].includes(decision?.action) ||
          (decision?.behavior === 'deny' && (!decision.message || decision.message === '用户拒绝')));
        const requestedAt = action === 'interrupt' || declined ? Date.now() : 0;
        const result = action === 'respond' ? await native.respond(request.requestId, request.decision,
          { epoch: request.epoch, submissionId: request.submissionId })
          : await native.interrupt({ userStop: true }); // 用户点停止：排着的本人原话撤回并放回输入框
        if (requestedAt && result?.interrupted !== false && result?.ok !== false) {
          try { global.__resumeCandidates?.noteTurnAborted(request.sessionId, requestedAt); } catch { /* 只影响自动续跑 */ }
        }
        return { ok: true, result };
      } catch (error) { return { ok: false, error: error.message }; }
    });
  }

  for (const action of ['reconnect', 'inspect-recovery', 'reconcile', 'reconcile-history']) {
    handleGated('claude-native:' + action, async (_event, request = {}) => {
      const native = sessionManager.getNativeClaude?.(request.sessionId);
      if (!native) return { ok: false, error: 'Claude 原生连接不存在' };
      try {
        if (action === 'reconnect' && channelManaged(request.sessionId)) {
          const gate = sessionManager.beginChannelRestart(request.sessionId, 'reconnect') || { ok: true };
          if (!gate.ok) return { ok: false, error: gate.message, channelBusy: true };
          try { await native.reconnect(); } finally { sessionManager.endChannelRestart(request.sessionId, gate.token); }
        } else if (action === 'reconnect') await native.reconnect();
        if (action === 'reconcile') await native.reconcile(request.identity || {});
        // 输入框上那个「核对上次任务」按钮：和连上后的自动核对同一条路，
        // 只读原生历史、只登记不重发。群聊席位的人工关卡就靠这一条解开。
        if (action === 'reconcile-history') await native.reconcileFromHistory({ source: 'user' });
        return { ok: true, runtime: native.runtime, records: native.recoveryRecords() };
      } catch (error) { return { ok: false, error: error.message }; }
    });
  }

  // 「补发」按钮要重放原文，所以记住每个会话最后一次提交的 prompt。
  //   每会话只留最后一条，且只在内存里 —— 不做持久化，prompt 可能含敏感内容。
  const lastPromptBySid = new Map();
  const latestRequestBySid = new Map();
  // 忙时发出、交给 CLI 排队的消息：CLI 没执行就把原文交还界面（core/busy-queued-watch.js）。
  const { createBusyQueuedWatch, fileUserPromptCount } = require('../../core/busy-queued-watch');
  const busyQueued = deps.busyQueuedWatch || createBusyQueuedWatch({
    isSessionAlive: sid => !!sessionManager.getSession(sid),
    processToken: sid => sessionManager.getSessionProcessToken?.(sid) ?? null,
    isTurnActive: sid => sessionManager.isAgentTurnActive?.(sid) === true,
    cliExited: sid => require('../../core/host-shell-detector').detectHostShellTakeover(sessionManager.getSessionBuffer?.(sid) || ''),
    transcriptPromptCount: (sid, text, since) => {
      const kind = resolveKind(sid) || '';
      const file = isCodexCliKind(kind) ? transcriptTap?.getCodexRolloutPath?.(sid) : transcriptTap?.getClaudeTranscriptPath?.(sid);
      return fileUserPromptCount(file, text, since, { kind });
    },
    notify: payload => sendToRenderer('session:queued-prompt-unsent', payload),
    notifyExecuted: payload => sendToRenderer('session:queued-prompt-executed', payload),
    logger,
    ...(deps.busyQueuedOptions || {}),
  });
  // 每条提交（按 clientSubmissionId）的最新回执状态：给按稳定编号重试的内部投递（团队 tab v2 回送）核对「到底进没进去」。
  const receiptStatus = new Map();
  // 团队 tab v2：用户本人从输入框发的那一句，等它逐字确认开始（confirmed）才解除「队友回复触发的回合不能再问队友 / 转送」（审核第三轮②）。
  const pendingUnlock = new Map();
  // 值是提交那一刻会话上那把锁的代次：确认开始时只解开这一代，之后新上的锁不受影响（审核第四轮②）。
  const unlockIfMine = (key, sid) => {
    if (!pendingUnlock.has(key)) return;
    const gen = pendingUnlock.get(key);
    pendingUnlock.delete(key);
    try { global.__teammates?.userSpoke?.(sid, gen); } catch { /* 团队功能没启动 */ }
  };
  const receipts = new PromptSubmissionReceipts(payload => {
    if (payload?.sessionId && payload.clientSubmissionId) {
      const key = payload.sessionId + '|' + payload.clientSubmissionId;
      receiptStatus.delete(key); receiptStatus.set(key, payload.status);
      if (receiptStatus.size > 2000) receiptStatus.delete(receiptStatus.keys().next().value);
      if (payload.status === 'confirmed') unlockIfMine(key, payload.sessionId);
      else if (['failed', 'stopped', 'content-mismatch'].includes(payload.status)) pendingUnlock.delete(key);
    }
    if (['confirmed', 'content-mismatch'].includes(payload?.status)) busyQueued.resolve(payload.sessionId, payload.clientSubmissionId);
    try { sendToRenderer('session:prompt-receipt', payload); }
    catch (error) { logger.warn('[prompt-submit] receipt broadcast failed:', error && error.message); }
    try { deps.onPromptReceipt?.(payload); }
    catch (error) { logger.warn('[prompt-submit] receipt observer failed:', error && error.message); }
  });
  const normalizeAssistantReceipt = event => {
    const session=sessionManager.getSession(event.sessionId||event.hubSessionId);
    if(session?.kind!=='claude'||!['hub-assistant','hub-photo-assistant'].includes(session.purpose))return event;
    return {...event,text:require('../../core/assistant-context-display').assistantSubmissionText(event.text,session.purpose)};
  };
  const observePrompt = event => {
    // Literal user-authored tags must still match as submitted. Only after raw
    // matching fails, and only for a bound Claude session, try its native paste
    // envelope against the exact pending body. Whitespace loss stays a mismatch.
    if (receipts.observe(normalizeAssistantReceipt(event))) return true;
    const session = sessionManager.getSession(event.sessionId || event.hubSessionId);
    if (!/^(?:claude|deepseek-claude)(?:-resume)?$/.test(session?.transcriptKind || session?.kind || '')) return false;
    const { unwrapClaudePasteEnvelope } = require('../../core/prompt-submission-receipts');
    const text = unwrapClaudePasteEnvelope(event.text);
    return text !== event.text && receipts.observe({ ...event, text });
  };
  const onTranscriptPrompt = event => {
    busyQueued.observePrompt(event?.hubSessionId || event?.sessionId, event?.text);
    return observePrompt(event);
  };
  const onProviderPrompt = event => {
    // Native UserPromptSubmit carries the actual body. Codex can write its
    // matching rollout UserMessage much later than the bounded submit wait.
    if (!['claude-user-prompt-submit', 'codex-user-prompt-submit'].includes(event?.signalSource)) return;
    busyQueued.observePrompt(event.sessionId, event.prompt);
    observePrompt({ ...event, text: event.prompt });
  };
  transcriptTap?.on('prompt-submitted', onTranscriptPrompt);
  sessionManager.on?.('agent-turn-started', onProviderPrompt);

  // sessionManager 没有 close/exit 事件（只 emit output / session-updated /
  //   agent-turn-started / managed-launch），所以不挂监听，改成每次发送时顺手扫一遍：
  //   getSession 返回 null 的就是已经没了的会话。会话数是几十量级，代价可忽略。
  // 直接进待发箱，断线后的恢复只由控制器做。不受管的会话返回 null，走原路径。
  function channelHold(id, native) {
    if (!channelManaged(id)) return null;
    const controller = sessionManager.getChannelController();
    const state = controller.getState(id);
    if (!state) return null;
    const disconnected = ['disconnected', 'closed', 'failed'].includes(native?.runtime?.connection);
    if (controller.isBusy(id) || state.phase !== 'active' || (state.channel === 'structured' && disconnected)) return controller;
    if (state.channel === 'pty-attached' && controller.attachedTurnActive?.(id)) return controller;
    return null;
  }
  // 交接失败（phase=failed）时没有任何恢复会来发它：明确拒收，不假排队。排队保留附件。
  // 进待发箱的完整选项：附件、发送视图（卡片 / 真实终端）随条目保存，补发时原样带上。
  function queueOptions(request, clientSubmissionId) {
    return { clientSubmissionId,
      ...(Array.isArray(request.attachments) && request.attachments.length ? { attachments: request.attachments } : {}),
      ...(['card', 'terminal'].includes(request.viewOrigin) ? { viewOrigin: request.viewOrigin } : {}),
      ...(request.literal === true ? { literal: true } : {}) };
  }
  // 交接失败、写权代号落盘失败：没有任何恢复会来发它，明确拒收，不假排队。
  function holdRefusal(state) {
    if (state?.phase === 'failed') {
      return { ok: false, notSent: true, error: 'channel-failed', message: '这条还没发出：需要到后台继续，请点「后台」打开真实终端' };
    }
    if (state?.phase === 'fencePersistFailed' || state?.fencePersistFailed === true) {
      return { ok: false, notSent: true, error: 'fence-persist-failed', message: state?.reason || '写权记录保存失败，这条没有发出；请检查磁盘后重试' };
    }
    return null;
  }
  function holdSubmit(held, sessionId, text, request, clientSubmissionId) {
    const state = held.getState(sessionId);
    const refused = holdRefusal(state);
    if (refused) return refused;
    const source = request.channelSource || 'auto';
    const opts = queueOptions(request, clientSubmissionId);
    if (state?.channel === 'pty-attached' && state?.phase === 'active' && typeof held.queueWhileAttachedTurn === 'function') {
      return held.queueWhileAttachedTurn(sessionId, text, source, opts);
    }
    return held.queueForRecovery(sessionId, text, source, opts, '通道正在恢复');
  }
  function pruneClosedSessions() {
    for (const sid of lastPromptBySid.keys()) {
      if (!sessionManager.getSession(sid)) {
        lastPromptBySid.delete(sid);
        latestRequestBySid.delete(sid);
      }
    }
    receipts.prune(sid => !!sessionManager.getSession(sid));
  }

  function resolveKind(sessionId) {
    const session = sessionManager.getSession(sessionId);
    if (!session) return null;
    return session.transcriptKind || session.kind || null;
  }

  // 梦境索引只随用户亲手输入的消息附带（renderer 显式传 memoryIndex:true）；
  //   群聊派发、会议、扩展投研、定时任务等自动 prompt 一律原样发送。
  // CodeAgent-Lite 改回终端（SERVE_FALLBACK_HANDOVER）：带梦境索引的这层自己等改建完成，再用新提交编号整体重来一次，
  // 让梦境索引的回执按新终端会话登记（不重贴第二份）；不带索引的由 sendToPty 内部重试。
  async function sendWithMemory(request, sessionId, text, kind, options) {
    const memory = sessionManager.memoryService;
    // viewOrigin 告诉控制器这句是从卡片还是从真实终端视图发的（在哪发走哪）。不受管的会话不加任何字段。
    if (channelManaged(sessionId)) {
      const channelSource = ['user', 'group', 'auto'].includes(request.channelSource) ? request.channelSource : 'auto';
      const viewOrigin = ['card', 'terminal'].includes(request.viewOrigin) ? request.viewOrigin : null;
      options = { ...options, channelSource, ...(viewOrigin ? { viewOrigin } : {}), ...(request.literal === true ? { literal: true } : {}) };
    } else if (request.literal === true && sessionManager.getSession?.(sessionId)?.codeagentRunMode === 'serve') {
      // CodeAgent-Lite：用户对「没有这个命令」再按一次 Enter，按普通话原样发（不进斜杠命令分流）。
      options = { ...options, literal: true };
    }
    if (request.userInput === true && !channelManaged(sessionId) && sessionManager.getNativeClaude?.(sessionId)) options = { ...options, userInput: true };
    // 调用方自己处理「卡片改回终端」（会议带图的消息）：改建时不自动用原文重发，原样报 SERVE_FALLBACK_HANDOVER。
    if (request.noServeFallbackRetry === true && request.memoryIndex !== true) options = { ...options, serveFallbackOuterRetry: true, serveFallbackNoResend: true };
    if (request.memoryIndex !== true || !memory) return groupChatWatcher.sendToPty(sessionId, text, kind, options);
    const once = opts => memory.withIndex(sessionId, text, kind, opts, body => groupChatWatcher.sendToPty(sessionId, body, kind, opts));
    try { return await once({ ...options, serveFallbackOuterRetry: true }); }
    catch (error) {
      if (error?.code !== 'SERVE_FALLBACK_HANDOVER' || typeof sessionManager.waitServeFallback !== 'function') throw error;
      const ok = await sessionManager.waitServeFallback(sessionId).catch(() => false);
      if (!ok || !sessionManager.getSession(sessionId)) throw error;
      return once(groupChatWatcher.serveFallbackRetryOptions(options, sessionId));
    }
  }
  // 会话正从 CodeAgent-Lite 改回终端：先等改建完成，再按新会话做终端预检、建发送回执（等不到也照常往下走，由后面报错）。
  // 调用方自己处理「卡片改回终端」的（会议带图的消息，noServeFallbackRetry）：正在改建就不等、不往下发，直接报 SERVE_FALLBACK_HANDOVER 交回调用方，
  // 由它等改建完成后改发不带图的版本（复核 R1b P1-3：等完再往下走会把「附了图」的原文发进终端）。返回值非空即应原样返回。
  async function awaitServeFallback(sessionId, request = {}) {
    if (!sessionId || !sessionManager.serveFallbackPending?.(sessionId)) return null;
    if (request.noServeFallbackRetry === true) return { ok: false, notSent: true, sendStatus: 'rejected', code: 'SERVE_FALLBACK_HANDOVER', error: 'serve-fallback-handover', message: '这个会话正在改回终端方式，消息没有发出' };
    try { await sessionManager.waitServeFallback?.(sessionId); } catch { /* 照常往下走 */ }
    return null;
  }

  const sendPrompt = async (_event, request = {}) => {
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId : '';
    let text = typeof request.text === 'string' ? request.text : '';
    if (!sessionId || !text) return { ok: false, notSent: true, error: 'bad-request' };
    { const handover = await awaitServeFallback(sessionId, request); if (handover) return handover; }
    const refused = sessionManager.channelSendRefusal?.(sessionId);
    if (refused) return refused;
    const kind = resolveKind(sessionId);
    if (!kind) return { ok: false, notSent: true, error: 'no-session' };
    const originalPrompt = text;
    busyQueued.noteSubmitted(sessionId, text);
    // Host-provided context preparation happens before receipt fingerprints and
    // before the first PTY write, for both the UI and assistant tool callers.
    // Local commands retain their native meaning and do not receive context.
    if (typeof deps.preparePrompt === 'function' && !text.trimStart().startsWith('/')) {
      try {
        const prepared = await deps.preparePrompt(request, sessionManager.getSession(sessionId));
        if (prepared) request = { ...request, ...prepared, sessionId };
        text = request.text;
        if (typeof text !== 'string' || !text.trim()) throw new Error('准备后的消息为空');
      } catch (error) {
        return { ok: false, notSent: true, error: 'prompt-context-failed', message: error.message };
      }
    }

    if (sessionManager.getNativeClaude?.(sessionId)) {
      return enqueue(sessionId, async () => {
        const native = sessionManager.getNativeClaude(sessionId);
        const held = channelHold(sessionId, native);
        if (held) return holdSubmit(held, sessionId, text, request, request.clientSubmissionId);
        try {
          await prepareNative(sessionId, native);
          if (sessionManager.getNativeClaude(sessionId) !== native) throw new Error('会话已变化，未发送');
        }
        catch (error) {
          const controller = channelManaged(sessionId) ? sessionManager.getChannelController() : null;
          const refusedNow = controller ? holdRefusal(controller.getState(sessionId)) : null;
          if (refusedNow) return refusedNow;
          if (request.shouldSubmit && !request.shouldSubmit()) return { ok: false, stopped: true, notSent: true, sendStatus: 'stopped' }; // 等恢复时已停止：不进待发箱
          const queued = controller
            ? controller.queueForRecovery(sessionId, text, request.channelSource || 'auto',
              queueOptions(request, request.clientSubmissionId), error.message) : null;
          if (queued) return queued;
          return {ok:false,notSent:true,error:'native-recovery-failed',message:error.message};
        }
        try {
          return await sendWithMemory(request, sessionId, text, kind, {
            clientSubmissionId: request.clientSubmissionId, attachments: request.attachments,
            ...(typeof request.shouldSubmit === 'function' ? { shouldSubmit: request.shouldSubmit } : {}),
          });
        } catch (error) {
          // A write that reached the engine but lost its confirmation is not a
          // failed send: it may be running, and Main publishes the late receipt.
          const record = request.clientSubmissionId ? native.records?.get(request.clientSubmissionId) : null;
          const unconfirmed = record?.writeStarted === true && !['rejected', 'content-mismatch'].includes(record.status);
          return { ok: false, error: error.code || 'native-send-failed', message: error.message,
            // 明确没送出（CodeAgent-Lite 拼错 / 被拦的斜杠命令等）：渲染层据此把原文放回输入框。
            ...(error.notSent === true && !unconfirmed ? { notSent: true } : {}),
            ...(unconfirmed ? { unconfirmed: true } : {}) };
        }
      });
    }

    // 宿主 shell：没有 paste-detect，直写最快也最准。
    if (!isPasteSensitive(kind) && !sessionManager.getNativeSession?.(sessionId)) {
      sessionManager.writeToSession(sessionId, `${text}\r`);
      return { ok: true, sendStatus: 'ok', mode: 'plain-shell', kind };
    }

    pruneClosedSessions();
    // 终端方式的千问（#3085）：自己的 TUI、没有原生会话对象，也没有「已提交」回报（prompt-submitted）。
    // 不建消息回执（否则每条都等不到确认、报「可能没收到」），也不经 Hub 规则 / 工作区规则 / 梦境索引注入
    // （它们靠同一个回报认「已送达」，等不到就每条重发整份规则）——和 397 时千问终端走直写的口径一致。
    const qwenTerminal = /^qwen(?:-resume)?$/.test(String(kind)) && !sessionManager.getNativeSession?.(sessionId);
    if (qwenTerminal) request = { ...request, memoryIndex: false };
    const clientSubmissionId = typeof request.clientSubmissionId === 'string'
      ? request.clientSubmissionId.slice(0, 160) : '';
    latestRequestBySid.set(sessionId, clientSubmissionId);
    lastPromptBySid.set(sessionId, text);
    const watchBinding = clientSubmissionId && !text.trimStart().startsWith('/') ? release => {
      const card = sessionManager.getNativeSession?.(sessionId);
      if (typeof card?.steerQueued !== 'function') return;
      const bound = event => {
        if (event.type === 'submission-bound' && event.clientSubmissionId === clientSubmissionId &&
            card.active?.id === clientSubmissionId && card.active.turnId === event.turnId &&
            sessionManager.getNativeSession(sessionId) === card) release();
      };
      card.on('lifecycle',bound);
      return () => card.off('lifecycle',bound);
    } : null;
    return enqueue(sessionId, async () => {
      // ACP 试点会话没有常驻终端输入框，不做 PTY 输入检查。
      // 空格在 WeLink 连接页是连接 / 断开开关：命令末尾的空格不带进去。停在那一页时不送字，由 codeagent-input-guard 的 check 统一拦（群聊、组队、选完模型后补查都走它）。
      if (require('../../core/ai-kinds').isCodeAgentKind(kind) && /^\s*\/welink(?:-access)?\s*$/i.test(text)) text = text.trim();
      // 正在自动选模型时也不查：这时按 Esc 会和选模型抢键盘；选完后发送队列里会再检查一次。
      if (require('../../core/ai-kinds').isCodeAgentKind(kind) && sessionManager.getSession(sessionId)?.codeagentRunMode !== 'serve'
        && !require('../../core/codeagent-model-picker').isPicking(sessionId)) {
        const input = await groupChatWatcher.codeAgentInputAction(sessionId, 'check', { preserveInput: request.preserveInput === true, allowUnready: request.waitForCliReady === true });
        if (!input.ok) return input;
      }
      const native = sessionManager.getNativeCodex?.(sessionId);
      try {
        await native?.prepareForNewPrompt?.();
        if (native && sessionManager.getNativeCodex(sessionId) !== native) throw new Error('会话已变化，未发送');
      }
      catch (error) { return { ok:false, notSent:true, error:error.code || 'native-recovery-failed', message:error.message }; }
      const receipt = clientSubmissionId && !qwenTerminal && supportsMessageReceipt(kind, text)
        ? receipts.begin(sessionId, clientSubmissionId, text, Date.now(), {nativeOnly:!!(sessionManager.getNativeSession?.(sessionId) || sessionManager.getNativeCodex?.(sessionId))}) : null;
      // PTY Claude 的 /clear、/compact：以各自的确认事件收尾，而不是等一个永远不会来的开工信号。
      const identitySwitch = require('../../core/claude-identity-switch');
      const localCommand = /^claude/.test(String(kind)) ? identitySwitch.claudeLocalCommand(text) : null;
      const clearObserver = localCommand
        && require('../../core/agent-runtime-mode').isPtyAgentSession(sessionManager.getSession(sessionId))
        ? identitySwitch.observeClaudeLocalCommand(sessionManager, sessionId, localCommand,
          require('../../core/claude-local-command-acks').parseLocalCommand(text).args) : null;
      let awaitLateLocalAck = false;
      // 上一轮还在跑：这条会由 CLI 自己排队。记下来，CLI 没执行时提醒（busy-queued-watch）。
      const busyAtSend = !!receipt && !receipt.nativeOnly && !native && sessionManager.isAgentTurnActive?.(sessionId) === true;
      try {
        // requireReady:false —— 输入框就摆在用户面前，CLI 已经在跑；
        //   再走一次 60s 冷启动 ready 轮询会把「打完字立刻发」变成有时干等几十秒。
        const result = await sendWithMemory(request, sessionId, text, kind, {
          requireReady: request.waitForCliReady === true || sessionManager.getSession(sessionId)?.purpose === 'hub-assistant', submissionReceipt: receipt,
          ...(qwenTerminal ? { hubRulesPrepared: true, workspaceRulesPrepared: true } : {}),
          clientSubmissionId, attachments:request.attachments,
          originalPrompt, codeagentSkill: request.codeagentSkill,
          waitForModelConfirmation: request.waitForModelConfirmation,
          submissionSignal: request.submissionSignal,
          onSubmissionHandoff: request.onSubmissionHandoff,
          shouldSubmit: request.shouldSubmit,
          preserveInput: request.preserveInput === true,
          codeagentInteractiveCommand: request.codeagentInteractiveCommand === true && require('../../core/ai-kinds').isCodeAgentKind(kind) && /^\s*\/\S+/.test(text),
          ...(clearObserver ? { localCommandObserver: clearObserver } : {}),
        });
        if (receipt) receipts.finish(receipt, result || { ok: false });
        const queuedWhileBusy = busyAtSend && result && result.ok !== false && !result.notSent && !result.stopped
          && ['delivered', 'unconfirmed'].includes(receipt.status);
        if (queuedWhileBusy) busyQueued.track({ sessionId, clientSubmissionId, text: originalPrompt, dispatchedAt: receipt.dispatchedAt, kind });
        if (!result || result === false) {
          return { ok: false, error: 'send-failed', kind };
        }
        const sendStatus = (result && result.sendStatus) || 'ok';
        // /clear、/compact 的确认在期限内没来：回车已经写进去了，结果是「未知」而不是「失败」。
        // 观察者不销毁，转入迟到确认：/compact 期间提交的 /clear 要等压缩结束才执行。
        const localAckPending = !!clearObserver && result.acknowledgementSource === 'local-command' && result.ok === false;
        awaitLateLocalAck = localAckPending && !!clientSubmissionId;
        if (sendStatus === 'stuck') {
          logger.warn(`[prompt-submit] ${kind}(${sessionId.slice(0, 8)}) prompt not acknowledged; renderer will offer manual resend`);
        }
        return {
          ...(localAckPending ? { unconfirmed: true } : {}),
          ok: result.ok !== false && sendStatus !== 'content-mismatch',
          kind,
          sendStatus,
          mode: result.mode || 'closed-loop',
          enterAttempts: result.enterAttempts ?? null,
          acknowledgementSource: result.acknowledgementSource || null,
          ...(typeof result.commandOutput === 'string' ? { commandOutput: result.commandOutput } : {}),
          ...(result.message ? {message:result.message} : {}),
          ...(result.error ? {error:result.error} : {}),
          ...(result.code ? {code:result.code} : {}),
          // CLI 已退出时终端最后几行（已脱敏，≤5 行）：界面提示里给用户看退出原因（2026-11-20）。
          ...(Array.isArray(result.terminalTail) ? {terminalTail:result.terminalTail.slice(-5)} : {}),
          ...(result.input ? {input:result.input} : {}),
          // 明确没执行（例如 Codex 收尾中拒绝斜杠命令）：渲染层据此退回原文、不亮「补发」。
          ...(result.notSent ? {notSent:true} : {}),
          ...(result.stopped ? {stopped:true} : {}),
          // Lite 终端专用命令已在后台终端代输入：渲染层切到「后台」让用户看到结果。
          ...(result.openBackstage ? {openBackstage:true} : {}),
          // 千问 / GLM 超时报 {ok:false,unconfirmed:true}：结果未知，不能被渲染层当成失败。
          ...(result.unconfirmed ? {unconfirmed:true} : {}),
          ...(result.threadId ? {threadId:result.threadId,turnId:result.turnId} : {}),
          ...(receipt ? { receipt: receipts.snapshot(receipt) } : {}),
          ...(queuedWhileBusy ? { queuedWhileBusy: true } : {}),
        };
      } catch (error) {
        if (receipt) receipts.finish(receipt, { ok: false });
        logger.warn('[prompt-submit] send threw:', error && error.message);
        return { ok: false, error: 'send-threw', message: error && error.message, kind,
          ...(error?.code ? { code: error.code } : {}),
          ...(error?.notSent ? {notSent:true, ...(error.code === 'cli-exited' ? {code:'cli-exited', ...(Array.isArray(error.terminalTail) ? { terminalTail: error.terminalTail } : {}), ...(error.missingCli ? { missingCli: error.missingCli } : {})} : {})} : {}) };
      } finally {
        if (awaitLateLocalAck) armLateLocalCommandAck(clearObserver, sessionId, clientSubmissionId, localCommand);
        else clearObserver?.dispose();
      }
    }, watchBinding);
  };

  // 迟到确认只收敛这一条提交：renderer 按 clientSubmissionId 匹配回执，之后另一条真正
  // 失败的提交不受影响。从不自动重发。最长等 10 分钟。
  function armLateLocalCommandAck(observer, sessionId, clientSubmissionId, command) {
    const expire = setTimeout(() => observer.dispose(), LATE_LOCAL_ACK_MAX_MS);
    expire.unref?.();
    observer.onConfirm(() => setTimeout(() => {
      clearTimeout(expire);
      observer.dispose();
      logger.log?.(`[prompt-submit] late /${command} confirmation for ${sessionId.slice(0, 8)}; clearing its resend prompt`);
      try { sendToRenderer('session:prompt-receipt', { sessionId, clientSubmissionId, status: 'confirmed', source: 'late-local-command-ack' }); }
      catch (error) { logger.warn('[prompt-submit] late receipt broadcast failed:', error && error.message); }
      try {
        const store = deps.commandTranscriptStore || require('../../core/command-transcript-store').commandTranscriptStore();
        store.finish(sessionId, clientSubmissionId, { ok: true, sendStatus: 'ok', mode: 'closed-loop', acknowledgementSource: 'late-local-command' });
        sendToRenderer('session:command-updated', { sessionId });
      } catch (error) { logger.warn('[prompt-submit] late command history update failed:', error && error.message); }
    }, 0));
  }

  const assistantSubmissions = new Set();
  const submitPrompt = async (event, request = {}) => {
    // 用户在 Hub 输入框按发送的这一刻就起名（2026-11-06 用户定）：原文已在手，不等 CLI 启动、
    //   hook 那条路保留，只兜底用户直接在终端里打字的情况；已起过名的会话自动跳过。
    if (request.memoryIndex === true && typeof request.text === 'string' && request.text.trim() && !request.text.trimStart().startsWith('/')) {
      try { deps.onUserPrompt?.({ sessionId: request.sessionId, text: request.text }); }
      catch (error) { logger.warn?.('[prompt-submit] early title failed:', error && error.message); }
    }
    { const handover = await awaitServeFallback(request.sessionId, request); if (handover) return handover; }
    if (event && channelManaged(request.sessionId)) request = { ...request, channelSource: 'user' };
    // 不受管的原生 Claude：只标「本人亲手输入」（停止时排着的原话放回输入框用），不改 channelSource（那会改变插话等行为）。
    else if (event && sessionManager.getNativeClaude?.(request.sessionId)) request = { ...request, userInput: true };
    const session = sessionManager.getSession(request.sessionId);
    if (require('../../core/ai-kinds').isCodeAgentKind(session?.kind) && session.codeagentRunMode !== 'serve'
      // 正在自动选模型：这时按 Esc 会和选模型抢键盘；选完后发送队列里会再检查一次。
      && !require('../../core/codeagent-model-picker').isPicking(request.sessionId)) {
      const input = await groupChatWatcher.codeAgentInputAction(request.sessionId, 'check', { preserveInput: request.preserveInput === true, allowUnready: request.waitForCliReady === true });
      if (!input.ok) return input;
    }
    const native = session && (['codex-app-server', 'claude-stream-json', 'acp'].includes(session.runtimeBackend)
      || sessionManager.getNativeSession?.(request.sessionId) || sessionManager.getNativeCodex?.(request.sessionId)
      || sessionManager.getNativeClaude?.(request.sessionId));
    const aiSession = native || (session && isPasteSensitive(session.transcriptKind || session.kind));
    // literal:true（受管会话，用户确认按原文发送）：以 / 开头也按普通消息走，不进命令记录。
    const literalSend = request.literal === true && channelManaged(request.sessionId);
    if (!aiSession || typeof request.text !== 'string' || !request.text.trimStart().startsWith('/') || literalSend) {
      if (!['hub-assistant','hub-photo-assistant'].includes(session?.purpose)) return sendPrompt(event, request);
      // Reserve before any async context work. A second submit must not replace
      // the first request's tool authority while its PTY receipt is pending.
      if (assistantSubmissions.has(request.sessionId)) return { ok: false, notSent: true,
        error: 'assistant-submission-pending', message: '助理正在提交上一条消息，草稿已保留' };
      assistantSubmissions.add(request.sessionId);
      try { return await sendPrompt(event, request); }
      finally { assistantSubmissions.delete(request.sessionId); }
    }
    const id = typeof request.clientSubmissionId === 'string' && request.clientSubmissionId
      ? request.clientSubmissionId.slice(0,160) : require('crypto').randomUUID();
    let store;
    try {
      store = deps.commandTranscriptStore || require('../../core/command-transcript-store').commandTranscriptStore();
      const record = store.begin(request.sessionId, id, request.text);
      if (record.duplicate) return record.result || { ok: false, sendStatus: 'stuck', message: '命令提交结果待确认，未重复执行' };
    } catch (error) { return { ok: false, error: 'command-history-failed', message: '命令未发送：' + error.message }; }
    const notify = () => {
      try { sendToRenderer('session:command-updated', { sessionId: request.sessionId }); }
      catch (error) { logger.warn('[command-history] broadcast failed:', error.message); }
    };
    notify();
    let result;
    try {
      // 手输 /effort 也按当前会话的线路检查。无参选择器与原样发送不在这里改档。
      const cmd = /^claude(?:-resume)?$/.test(session.kind) && require('../../core/slash-command-route').parse(request.text);
      const denied = cmd?.name === 'effort' && cmd.args && sessionManager.getNativeClaude?.(session.id) &&
        require('../../core/api-source-route').companyEffortError(session, cmd.args.toLowerCase());
      if (denied) {
        result = { ok: false, notSent: true, error: 'unsupported-effort', message: denied };
      } else {
        result = await sendPrompt(event, { ...request, clientSubmissionId: id });
        // 引擎确认后才同步界面和重连参数；公司模型会话同时校验本机反代已收到新档位，未成功不改界面元数据。
        const isCompanyProxy = Boolean(require('../../core/api-source-route').companyEffortLevels(session));
        if (isCompanyProxy && cmd?.name === 'effort' && cmd.args && result?.ok === true) {
          const wanted = String(cmd.args).trim().toLowerCase();
          const confirmed = require('../../core/claude-effort-confirm').effortConfirmed(result?.commandOutput, wanted);
          const unsupported = !confirmed && isEngineEffortUnsupportedText(result?.commandOutput);
          if ((confirmed || unsupported) && ['low', 'medium', 'high'].includes(wanted)) {
            const sync = await require('../../core/company-model-proxy').syncSessionEffort(require('../../core/data-dir').getHubDataDir(), session.id, wanted);
            if (!sync?.ok) {
              result = { ok: false, error: 'proxy-effort-sync-failed', message: proxyEffortSyncError(sync) };
            } else {
              sessionManager.getNativeClaude?.(session.id)?.noteEffort?.(wanted);
              const updated = sessionManager.updateSessionMeta(session.id, { effort: wanted });
              if (updated) sendToRenderer('session-updated', { session: updated });
            }
          }
        } else {
          syncNativeEffortFromCommand({ session, text: request.text, result, sessionManager, sendToRenderer, logger });
        }
      }
    }
    catch (error) { result = { ok: false, error: 'command-failed', message: error.message }; }
    try {
      const storedResult = { ...result };
      if (require('../../core/ai-kinds').isCodeAgentKind(session.kind)) delete storedResult.input;
      // CodeAgent-Lite 的斜杠命令明确没执行（拼错、被拦、/undo 待确认）：原文已放回输入框，不在卡片上留「发过」的气泡。
      // 暂时状态拒收（正在停止、配置确认中）的斜杠命令会排队自动重发：同样不落「失败命令」气泡，免得每次重试都留一条（审查 r3 P1-2）。
      const transientRefusal = result && result.ok === false && result.notSent === true && [result.error, result.code].some(code => ['busy-transient', 'CLAUDE_CANCELLING'].includes(code));
      if (result && result.ok === false && result.notSent === true && (session.codeagentRunMode === 'serve' || transientRefusal) && typeof store.discard === 'function') store.discard(request.sessionId, id);
      else store.finish(request.sessionId, id, storedResult);
    }
    catch (error) { result = { ...result, ok: false, message: '命令已提交，但结果保存失败；请核对后再操作：' + error.message }; }
    notify();
    return result;
  };
  // 新同事首次引导第 3 步「发第一句话」（core/first-steps.js）：任何一句真正提交成功后记一次；之后整个进程不再碰文件。
  ipcMain.handle('session:send-prompt', async (event, request) => {
    const session = sessionManager.getSession(request?.sessionId);
    // 用户从输入框亲手发：自动续跑据此认「用户在操作」并撤掉这个会话的倒计时（W5 审查 r1 P0-4；卡片 / 原生会话没有终端输入时刻）。
    const manualAt = request?.fromComposer === true ? Date.now() : 0;
    if (manualAt) { try { global.__resumeCandidates?.noteUserInput(request.sessionId, { pending: true }); } catch { /* 只影响自动续跑 */ } }
    // 续跑类发送（错误提示「重启并重发」等，2-2 统一认领）：带 resumeLease 的先取会话短租约，
    const claims = request?.resumeLease ? require('../../core/auto-resume/claims') : null;
    const unlockKey = request?.fromComposer === true && !request.resumeLease && request.clientSubmissionId
      ? request.sessionId + '|' + String(request.clientSubmissionId).slice(0, 160) : '';
    if (unlockKey) {
      let gen = null;
      try { gen = global.__teammates?.lockGen?.(request.sessionId) ?? null; } catch { gen = null; }
      if (gen !== null) { pendingUnlock.set(unlockKey, gen); if (pendingUnlock.size > 200) pendingUnlock.delete(pendingUnlock.keys().next().value); }
    }
    let lease = null;
    if (claims) {
      lease = claims.claimSession(require('../../core/data-dir').getHubDataDir(), request.sessionId, String(request.resumeLease), { note: 'send-prompt' });
      if (!lease.ok) return { ok: false, notSent: true, code: 'RESUME_LEASE_HELD', message: `${claims.ownerLabel(lease.by)}正在给这个会话发消息，这条没发；稍后再试` };
    }
    const result = require('../../core/ai-kinds').isCodeAgentKind(session?.kind)
      ? await submitCodeAgentPrompt(event, request)
      : await submitPrompt(event, { ...request, waitForModelConfirmation: false });
    if (lease?.ok && result?.notSent) claims.releaseSession(require('../../core/data-dir').getHubDataDir(), request.sessionId, lease.token);
    if (result?.ok) {
      // 没有转写事件的终端也要在送达后解除上轮停止。排队和结果未知等真正开工的回执。
      if (manualAt && !result.queued && !result.queuedWhileBusy && !result.unconfirmed && !result.notSent &&
          !result.stopped && (!result.sendStatus || result.sendStatus === 'ok') && !/^\s*\//.test(request.text || '')) {
        try { global.__resumeCandidates?.noteTurnStarted(request.sessionId, manualAt); } catch { /* 只影响自动续跑 */ }
      }
      try { if (require('../../core/first-steps').notePromptSent(require('../../core/data-dir').getHubDataDir())) event?.sender?.send?.('first-steps:changed', {}); }
      catch { /* 只影响首页引导的打勾 */ }
      // 新用户引导②（renderer/newbie-hints.js）：默认的 CodeAgent 终端会话发送时不走转写事件，这里补一条「这一句真的发出去了」。
      // 只认用户本人从输入框发的（fromComposer）；助理、续跑、重发这类程序化发送不算。
      if (request?.fromComposer === true) { try { event?.sender?.send?.('newbie-hints:prompt-sent', { hubSessionId: request.sessionId, kind: session?.kind || '' }); } catch { /* 只影响新用户提示 */ } }
    }
    // 团队 tab v2：只有用户本人从输入框发出的这一句（fromComposer，且已提交）才解除「队友回复触发的那一回合不能再问队友」；
    // 改名同步、续跑重发、助理等程序化发送都不算（审核第二轮⑦）。
    if (unlockKey && result?.notSent) pendingUnlock.delete(unlockKey);
    return result;
  });
  function startScreenNote(sessionId) {
    const file = require('../../core/cli-start-timeout-dump').recentDumpFor({ sid: sessionId });
    return file ? `终端最后一屏已存：${file}` : '';
  }
  async function submitCodeAgentPrompt(event, request) {
    const controller = new AbortController();
    let handedOff = false, timer;
    // 真机上模型拦截曾让 IPC 永不结束。期限覆盖输入检查、队列、选型及提交；
    // 超时同时撤销原提交，迟到的检查/确认不能再把原文补发出去。
    const timeout = new Promise(resolve => {
      const expire = () => {
        // 共享卡片拿到空位后才会发请求，排队时不能提前向输入框返回「提交超时」。
        // 只延长已交给这一轮的确认期，选型、输入检查和终端仍受原期限约束。
        if (handedOff) {
          const native = sessionManager.getNativeSession?.(request.sessionId);
          const delay = Math.max(native?.sharedQueueDelay?.(request.clientSubmissionId, CODEAGENT_SEND_TIMEOUT_MS) || 0,
            native?.confirmationDelay?.(request.clientSubmissionId) || 0);
          if (delay > 0) { timer = setTimeout(expire, delay); return; }
        }
        // 已交给 CLI 的只报「结果未知」，不撤销：撤销会补写粘贴结束符、停掉 Enter 重试，确认慢的消息反而留在输入框里没提交（Claude 审）。
        if (!handedOff) controller.abort();
        resolve({ ok: false, code: 'CODEAGENT_SEND_TIMEOUT', error: 'CODEAGENT_SEND_TIMEOUT',
          ...(handedOff ? { unconfirmed: true } : { notSent: true }),
          message: handedOff ? 'CodeAgent 提交确认超时，消息可能已收到；请先核对会话，避免重复发送。'
            : 'CodeAgent 在 120 秒内未能接收消息，本条未发送；请检查终端状态后重新发送。' + startScreenNote(request?.sessionId) });
      };
      timer = setTimeout(expire, CODEAGENT_SEND_TIMEOUT_MS);
    });
    try {
      return await Promise.race([timeout, submitPrompt(event, { ...request, waitForModelConfirmation: false,
        submissionSignal: controller.signal, onSubmissionHandoff: () => { handedOff = true; },
        shouldSubmit: () => !controller.signal.aborted })]);
    } catch (error) {
      return { ok: false, code: error.code || 'codeagent-send-failed', message: error.message,
        ...(handedOff ? { unconfirmed: true } : { notSent: true }) };
    } finally { clearTimeout(timer); }
  }
  ipcMain.handle('codeagent:stop-diagnostic', (_event, request = {}) => {
    require('../../core/codeagent-stop-log').recordCodeAgentStop({
      at: new Date().toISOString(), stopId: require('node:crypto').randomUUID(), sessionId: request.sessionId,
      event: 'rejected', branch: request.branch, rendererState: request.rendererState,
      mainState: require('../../core/session-runtime-truth').getSessionRuntimeTruth(sessionManager.getSession(request.sessionId)).state,
    });
    return { ok: true };
  });
  for (const action of ['stop', 'inspect', 'clear']) {
    ipcMain.handle('codeagent:input-' + action, async (_event, request = {}) => {
      try {
        const requestedAt = action === 'stop' ? Date.now() : 0;
        const result = await groupChatWatcher.codeAgentInputAction(request.sessionId, action, {
          token: request.token, branch: request.branch, rendererState: request.rendererState,
        });
        if (requestedAt && result?.ok && !result.notSent) {
          try { global.__resumeCandidates?.noteTurnAborted(request.sessionId, requestedAt); } catch { /* 只影响自动续跑 */ }
        }
        return result;
      }
      catch { return { ok: false, message: '无法操作 CodeAgent 终端输入，请到终端确认' }; }
    });
  }
  // 「仍然发送」（2026-11-30 热修）：提示「终端输入框未能清空」时用户选择照发，这个会话 15 秒内的发送不再因残留拦下。
  ipcMain.handle('codeagent:input-force-once', (_event, request = {}) => {
    try { return require('../../core/codeagent-input-guard').codeAgentInputGuard(sessionManager).allowOnce(request.sessionId); }
    catch { return { ok: false, message: '当前会话不是可用的 CodeAgent 终端会话' }; }
  });

  // PTY Claude 的推理档：经同一提交闭环发 /effort，以 transcript 确认后才落到会话元数据。
  ipcMain.handle('claude-pty:set-effort', async (_event, request = {}) => {
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId : '';
    const session = sessionId ? sessionManager.getSession(sessionId) : null;
    if (!session || !/^claude(?:-resume)?$/.test(session.kind || '')
        || !require('../../core/agent-runtime-mode').isPtyAgentSession(session)) {
      return { ok: false, message: '只有终端运行的 Claude 会话走这条切换' };
    }
    const message = require('../../core/api-source-route').companyEffortError(session, request.effort);
    if (message) return { ok: false, message };
    if (session.status === 'running') return { ok: false, message: '当前回答仍在运行，请结束后再切换推理档' };
    const configDir = session.claudeConfigDir || require('path').join(require('os').homedir(), '.claude');
    // 还没发过消息时 hook 尚未上报路径：按 --session-id 与 cwd 推算 Claude 必写的那份记录。
    const transcriptPath = session.transcriptPath || (session.ccSessionId && session.cwd
      ? require('path').join(configDir, 'projects', require('../../core/claude-transcript-locator').projectSlug(session.cwd), session.ccSessionId + '.jsonl')
      : null);
    const result = await require('../../core/claude-pty-effort').setPtyClaudeEffort({
      session: { ...session, transcriptPath }, effort: request.effort, configDir,
      send: (text, observer) => require('../../core/group-chat-watcher').sendToPty(sessionId, text, session.kind,
        { requireReady: false, localCommandObserver: observer }),
    });
    if (!result.ok) return result;
    if (Boolean(require('../../core/api-source-route').companyEffortLevels(session))) {
      const sync = await require('../../core/company-model-proxy').syncSessionEffort(require('../../core/data-dir').getHubDataDir(), sessionId, result.effort);
      if (!sync?.ok) return { ok: false, message: proxyEffortSyncError(sync) };
    }
    const updated = sessionManager.updateSessionMeta(sessionId, { effort: result.effort });
    if (updated) sendToRenderer('session-updated', { session: updated });
    return { ok: true, result: { effort: result.effort } };
  });

  // 「⚠ 未提交 · 补发」按钮。复用群聊那条手动补发路径：它会先用 prompt 首行指纹
  //   判断原文是否还留在输入框里 —— 在 → 只补回车；不在 → 整条重写再提交。
  //   直接盲发回车会在「原文其实没进去」时提交一个空输入框。
  ipcMain.handle('session:resend-prompt', async (_event, request = {}) => {
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId : '';
    if (!sessionId) return { ok: false, error: 'bad-request' };
    if (sessionManager.getNativeClaude?.(sessionId)) {
      return { ok: false, error: 'native-reconciliation-required', message: '请先核对原生会话记录；不会通过补回车重发' };
    }
    const kind = resolveKind(sessionId);
    if (!kind) return { ok: false, error: 'no-session' };
    const prompt = lastPromptBySid.get(sessionId);
    if (!prompt) return { ok: false, error: 'no-prompt' };
    return enqueue(sessionId, async () => {
      try {
        if (request.clientSubmissionId && supportsMessageReceipt(kind, prompt)) {
          const receipt = receipts.get(sessionId);
          if (!receipt || receipt.clientSubmissionId !== request.clientSubmissionId
              || latestRequestBySid.get(sessionId) !== request.clientSubmissionId) {
            return { ok: false, error: 'superseded-submission' };
          }
          if (receipt.status === 'content-mismatch') return { ok: false, mode: 'none',
            reason: 'content-mismatch', receipt: receipts.snapshot(receipt) };
          if (receipt.started) return { ok: true, mode: 'already-submitted', receipt: receipts.snapshot(receipt) };
          const result = await groupChatWatcher.resendCurrentPrompt({
            sid: sessionId, prompt, kind, promptHeader: firstLine(prompt), submissionReceipt: receipt,
          });
          receipts.finish(receipt, result || { ok: false });
          return { ok: receipt.started, mode: result?.mode || 'closed-loop',
            reason: receipt.started ? null : (result?.reason || 'unconfirmed'),
            receipt: receipts.snapshot(receipt), kind };
        }
        const result = await groupChatWatcher.resendCurrentPrompt({
          sid: sessionId,
          kind,
          prompt,
          promptHeader: firstLine(prompt),
        });
        return { ...result, kind };
      } catch (error) {
        logger.warn('[prompt-submit] resend threw:', error && error.message);
        return { ok: false, error: 'resend-threw', message: error && error.message, kind };
      }
    });
  });

  // 模型在一轮已经提交后才被收回时，原有回执不会再走“未发送补发”路径。
  // 切换模型确认完成后，用新的提交编号重发内存里的最后一条正文，避免复用旧回执。
  async function resendAfterModelSwitch(sessionId, options = {}) {
    const kind = resolveKind(sessionId);
    const prompt = lastPromptBySid.get(sessionId);
    if (!kind || !prompt) return { ok: false, notSent: true, error: 'no-prompt' };
    const clientSubmissionId = typeof options.clientSubmissionId === 'string' && options.clientSubmissionId
      ? options.clientSubmissionId : `model-revoked-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return submitPrompt(null, { sessionId, text: prompt, clientSubmissionId, waitForCliReady: true,
      waitForModelConfirmation: false, preserveInput: true });
  }

  return {
    submitPrompt,
    resendAfterModelSwitch,
    submissionStatus: (sessionId, clientSubmissionId) => receiptStatus.get(sessionId + '|' + clientSubmissionId) || null,
    hasQueuedPrompt: (sessionId, text) => busyQueued.pending?.(sessionId)?.some(item => item.text === text) === true,
    isAssistantSubmissionPending:sessionId=>assistantSubmissions.has(sessionId),
    dispose() {
      drafts.closeSharedDraftStore();
      sessionManager.removeListener?.('codeagent-input-cleared', onInputCleared);
      transcriptTap?.removeListener('prompt-submitted', onTranscriptPrompt);
      sessionManager.removeListener?.('agent-turn-started', onProviderPrompt);
      receipts.prune(() => false);
      busyQueued.dispose();
      lastPromptBySid.clear();
      latestRequestBySid.clear();
      assistantSubmissions.clear();
    },
    _test: { lastPromptBySid, firstLine, enqueue, pruneClosedSessions, busyQueued },
  };
}

module.exports = { registerPromptSubmitIpc, syncNativeEffortFromCommand };
