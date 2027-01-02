'use strict';

// 恢复时启动覆盖不得改的身份 / 守卫字段（见下方 launchOverrides 合并处）。
const PROTECTED_OVERRIDE_KEYS = new Set(['purpose', 'visitorAccess', 'visitorFp', 'hubTeamMember', 'hubTeamLead', 'memberGuard', 'teamId', 'teamRole',
  'meetingId', 'workspaceGuard', 'autonomous', 'featureAgent', 'pptGuard', 'readOnly', 'nativeSharedControl', 'memberReadOnly']);

const { isStableSessionTitle } = require('../../core/session-title-guards.js');
const { isKimiCliKind } = require('../../core/ai-kinds.js');
const { lookupKimiSession: defaultLookupKimiSession } = require('../../core/kimi-session-migrator.js');
const { sessionModelId, claudeSessionAccountMeta } = require('../../core/session-capabilities.js');

// Hub 自动开的 CodeAgent 会话（2026-10-19 账号即模型）：启动、恢复都用账号自己的默认模型，不传模型、不驱动 /model 菜单。
// 2026-10-28：与 session-manager 的 codeAgentReadOnly 同一份名单（core/auto-dispatch-rules.js），以前漏了 AI 自己建的 company-ai 文字任务会话。
const AUTOMATIC_CODEAGENT_PURPOSES = new Set(require('../../core/auto-dispatch-rules.js').AUTO_PURPOSES);

// 功能会话的身份字段（2026-11-24 三审）：渲染层传来的 meta / 启动覆盖里的一概不认，只认磁盘会话记录；
// 网关标记更只由 assistant-gateway-route.resumeFields 按磁盘记录推出，不从任何传入值继承。
const FEATURE_IDENTITY_FIELDS = ['featureAgent', 'featureAgentChoice', 'apiGatewayRoute'];
function withoutFeatureIdentity(value) {
  if (!value || typeof value !== 'object') return value;
  const out = { ...value };
  for (const key of FEATURE_IDENTITY_FIELDS) delete out[key];
  return out;
}
// 磁盘记录是部门 API key 的功能会话时：给出恢复用的权威字段；部门 key 已删或本机用不了就直接拦下，不起一个注定失败的会话。
function gatewayResumeAuthority(saved, dataDir) {
  const route = require('../../core/assistant-gateway-route.js');
  const fields = route.resumeFields(saved);
  if (!fields) return null;
  const available = route.routeAvailability(typeof dataDir === 'function' ? dataDir() : dataDir, saved.featureAgentChoice);
  if (!available.available) {
    if (route.isGatewayChoice(saved.featureAgentChoice)) throw Object.assign(new Error(`${route.LABEL}用不了：${available.reason}。请先到 Token 页「部门 API」点「添加 API Key」保存部门 key，再重开这个功能。`), { code: 'API_GATEWAY_KEY_MISSING', notSent: true });
    throw Object.assign(new Error(`这个功能所选的模型来源用不了：${available.reason}`), { code: 'FEATURE_ROUTE_UNAVAILABLE', notSent: true });
  }
  return fields;
}

function createResumeSessionHandler(deps) {
  const {
    defaultCodexSessionsRoot,
    findCodexRolloutBySid,
    findTranscriptByCCSessionId,
    fs,
    getHookPort,
    getHubDataDir,
    hookToken,
    isClaudeFamily,
    isCodexBaseKind,
    isCodexSubagentRolloutPath = () => false,
    lookupKimiSession = defaultLookupKimiSession,
    logger = console,
    meetingManager,
    os,
    path,
    readCodexRolloutMeta = () => null,
    readTranscriptTail,
    registerSessionForTap,
    resolveCodexSessionsRoot = null,
    scenes,
    sendToRenderer,
    sessionManager,
    slotIds,
    ensureLaunchAuth,
    requestModelConfirmation,
  } = deps;

  // 会话文件内容坏了不能让会话打不开（2026-12-30）：坏文件另存，用总表里的那条写回再继续；总表里没有就按没有存档处理。
  const loadSavedSession = id => require('../../core/session-store').loadSessionFile(id, { strict: true,
    repairFrom: key => (deps.getLastPersistedSessions?.() || []).find(row => row?.hubId === key) || null });

  const hubDataDir = () => (typeof getHubDataDir === 'function' ? getHubDataDir() : require('../../core/data-dir').getHubDataDir());

  function addCodexMcpEntry(resumeOpts, entry) {
    if (!entry) return;
    resumeOpts.codexMcpEntries = [...(resumeOpts.codexMcpEntries || []), entry];
  }

  // 唤醒途中会话被永久删除（delete-session / 群聊删成员 / 关会议室）：每个异步步骤之后短路，不再做登录、预约和启动。
  const stopIfDeleted = id => {
    if (sessionManager.isSessionDeleted?.(id)) throw Object.assign(new Error('会话已删除，不再启动'), { code: 'session-deleted' });
  };

  // 新模型已经随这次启动生效：从会话文件里去掉「待生效」，并记成当前模型。写不成只记日志：下次启动会按同一个模型再来一遍，不影响对话。
  function clearPendingModel(id, used) {
    try {
      const store = require('../../core/session-store');
      const { pendingModel, ...rest } = store.loadSessionFile(id, { strict: true }) || {};
      // 启动途中用户又存了另一个模型：那是下一次的，留着。
      if (!pendingModel || !require('../../core/pending-member-model').same(pendingModel, used)) return;
      const live = sessionManager.getSession?.(id) || {};
      // 旧线路是跟旧模型配对的，换成新会话实际的线路。
      store.saveSessionFile(id, { ...rest, ...require('../../core/pending-member-model').clearedRoute(rest.kind), ...require('../../core/codeagent-model-choice').routeFields({ ...live, currentModel: live.currentModel }), ...require('../../core/session-model-pin').modelPinFields(live), ...(live.currentModel ? { currentModel: live.currentModel } : {}) });
    } catch (error) { logger.warn('[resume-session] 清除待生效的模型失败：', error && error.message); }
  }

  async function openSession(meta, runtimeOptions = {}) {
    if (!meta || !meta.hubId) return null;
    stopIfDeleted(meta.hubId);
    // 功能身份只认磁盘记录：先去掉渲染层传来的 featureAgent / 选型 / 网关标记（磁盘记录稍后合并时带回自己的）。
    meta = { ...withoutFeatureIdentity(meta), ...(meta.launchOverrides ? { launchOverrides: withoutFeatureIdentity(meta.launchOverrides) } : {}) };
    // 能力探测也属于本次唤醒；在途登记覆盖它，不能在探测期间误报可重试。
    if (require('../../core/cli-capabilities').providerForKind(meta.kind)) {
      await require('../../core/codeagent-capabilities').prepareForKind(meta.kind);
      stopIfDeleted(meta.hubId);
    }
    // 只消费本次调用提供的覆盖，磁盘里的历史选型标记不代表新的操作意图。
    let launchOverrides = meta.launchOverrides;
    let codeagentModelPick = false;
    const reservedId=meta.hubId;
    // Login may wait on an official CLI/browser. Do this before taking the
    // writer reservation, so the dormant card remains editable during login.
    const savedAtAuth = loadSavedSession(reservedId);
    const pendingMemberModel = require('../../core/pending-member-model');
    const usesPendingModel = runtimeOptions.channelSwap !== true && !!pendingMemberModel.clean(savedAtAuth?.pendingModel);
    const callerOverrides = launchOverrides;
    let usedPendingModel = usesPendingModel ? savedAtAuth.pendingModel : null;
    if (usesPendingModel) launchOverrides = pendingMemberModel.withPending(savedAtAuth, callerOverrides);
    // 部门 API key 的功能会话：恢复前就把权威网关字段交给登录检查，让它拉起本机反代（而不是去查全局 Claude / 公司上游）。
    const gatewayAtAuth = gatewayResumeAuthority(savedAtAuth, hubDataDir);
    if (ensureLaunchAuth && !runtimeOptions.skipLaunchAuth) {
      const authMeta={...(savedAtAuth ? { ...savedAtAuth, apiGatewayRoute: undefined } : meta), ...(launchOverrides || {}), ...(gatewayAtAuth || {})};
      if (!gatewayAtAuth) delete authMeta.apiGatewayRoute;
      await ensureLaunchAuth(authMeta.kind || 'claude',{...authMeta,model:sessionModelId(authMeta)});
      stopIfDeleted(reservedId);
    }
    // 打开、唤醒前先把占用登记里别的进程的启动时间异步查好（占用核对要用）：后面的同步核对只读缓存，
    // 主线程不再同步等 powershell（2026-12-04 低配实测：换页时一次同步查询拖满 5 秒超时）。
    try { await sessionManager._openOwners?.()?.prefetchBirths?.(); } catch { /* 查不到时同步核对按身份不明走安全分支 */ }
    stopIfDeleted(reservedId);
    // 会话登记库短暂被占（另一个 Hub 正在写）时隔一会儿再试，不直接报数据库错误。
    const reservation=await require('../../core/session-open-ownership').retryWhenOwnershipBusy(()=>sessionManager.reserveSessionOpen?.(reservedId));
    try {
    stopIfDeleted(reservedId);   // 预约期间被删：finally 里按原预约释放
    // This window may have been idle since before another Hub's last turn.
    // Resume the persisted authoritative identity, never its boot-time copy.
    const saved = loadSavedSession(meta.hubId);
    const identityAtOpen = Object.fromEntries(['kind', 'ccSessionId', 'codexSid', 'transcriptPath'].map(key => [key, (saved || meta)[key]]));
    if (saved) meta = {...meta, ...saved, hubId:meta.hubId};
    // 等登录、等预约期间用户又改了待生效的模型：按最新存下的那个起。
    if (usesPendingModel && pendingMemberModel.clean(saved?.pendingModel) && !pendingMemberModel.same(saved.pendingModel, usedPendingModel)) {
      usedPendingModel = saved.pendingModel;
      launchOverrides = pendingMemberModel.withPending(saved, callerOverrides);
    }
    // 显式的启动覆盖（助理切换模型/深度）在磁盘记录之后生效，否则会被旧记录里的型号盖回去。
    if (launchOverrides) {
      // 身份与守卫字段只认磁盘记录：启动覆盖（换模型、换号、换权限档）不能借恢复改掉来访、组队成员、群聊、PPT 等约束。
      const { model, ...rest } = Object.fromEntries(Object.entries(launchOverrides).filter(([key]) => !PROTECTED_OVERRIDE_KEYS.has(key)));
      // 和在线切换使用同一确认时刻屏障，创建时就带上，防止 tap 读到旧回答撤销本次选择。
      meta = { ...meta, ...rest, ...(model ? { model, fixedModel: model, modelPinSource: 'user', modelSwitchConfirmedAt: Date.now(), modelChange: null, modelConfirmationRequired: false, modelUnavailableReason: '', currentModel: { id: model, displayName: model } } : {}) };
      if (model && /^codeagent(?:-resume)?$/.test(meta.kind)) {
        meta.codeagentUserModel = model;
        if (!AUTOMATIC_CODEAGENT_PURPOSES.has(meta.purpose)) codeagentModelPick = rest.codeagentModelPick !== false;
      }
    }
    delete meta.launchOverrides;
    // 适配器明确说「没有原生历史、新开线程」（channelNewThread）时清掉旧的原生 id，免得把一次新开变成恢复或选择历史。
    const freshChannel = runtimeOptions.channelSwap === true && launchOverrides?.channelNewThread === true;
    if (freshChannel) meta = { ...meta, kind: String(meta.kind || 'claude').replace(/-resume$/, ''),
      codexSid: null, ccSessionId: null, acpSid: null, kimiSid: null, kimiSessionDir: null,
      transcriptPath: null, codexTranscriptPath: null, nativeRuntime: null,
      lastRunStartedAt: null, lastCompletedAt: null };
    else if (runtimeOptions.channelSwap === true && typeof launchOverrides?.channelResumeId === 'string' && launchOverrides.channelResumeId) {
      const base = String(meta.kind || '').replace(/-resume$/, '');
      // ACP 卡片一族（opencode 等，core/acp-cli-families.js）的会话 id 也记在 acpSid（审查 P2-2）。
      const key = base === 'claude' ? 'ccSessionId' : base === 'codex' ? 'codexSid'
        : base === 'deepseek-acp' || require('../../core/acp-cli-families').isAcpCliKind(base) ? 'acpSid' : null;
      if (key) meta[key] = launchOverrides.channelResumeId;
      // Kimi Code：终端（kimiSid）和卡片（acpSid，上面已写）是同一个原生会话，终端那份也跟着写；换了会话就丢掉旧的会话目录。
      if (base === 'kimi') {
        if (meta.kimiSid !== launchOverrides.channelResumeId) meta.kimiSessionDir = null;
        meta.kimiSid = launchOverrides.channelResumeId;
      }
    }
    // 网关标记不从磁盘或渲染层继承，只按磁盘记录重新推出（和登录检查用的是同一份记录规则）。
    delete meta.apiGatewayRoute;
    const gatewayResume = gatewayResumeAuthority(saved, hubDataDir);
    if (gatewayResume) Object.assign(meta, gatewayResume);
    meta = { ...meta, ...require('../../core/session-model-pin').migrateModelPin(meta) };
    // Account switch (2026-10-28): reopen the same conversation in a new Claude
    // process under a new native session id (--resume <old> --fork-session), so
    // the old id never appears under the new account.
    const forkClaudeConversation = launchOverrides?.claudeForkOnResume === true
      && isClaudeFamily(meta.kind) && !!meta.ccSessionId;
    delete meta.claudeForkOnResume;

    // A polluted fork may still store the source id beside its exact child file.
    // Reconcile that evidence before id-based discovery can overwrite the child path.
    const codeagentFork = require('../../core/codeagent-fork-identity').recoverCodeAgentFork(meta, {
      getSession: id => sessionManager.getSession(id),
      loadSessionFile: id => require('../../core/session-store').loadSessionFile(id, { strict: true }),
    });
    meta = codeagentFork.meta;

    require('../../core/session-meeting-membership.js').restoreMissingMeetingIds(
      [meta], meetingManager.getAllMeetings?.() || []);
    const isGemini = meta.kind === 'gemini' || meta.kind === 'gemini-resume';
    const isDeepSeek = meta.kind === 'deepseek' || meta.kind === 'deepseek-resume';
    const isLegacyDeepSeek = isDeepSeek && !!meta.ccSessionId && !meta.codexSid;
    const isClaudeCliResumable = isClaudeFamily(meta.kind) || isLegacyDeepSeek;
    const isCodexRuntime = isCodexBaseKind(meta.kind) && !isLegacyDeepSeek;
    const isKimi = isKimiCliKind(meta.kind);
    const isNativeResumeKind = (isGemini || isCodexRuntime || isKimi);
    let effectiveCodexSid = isCodexRuntime ? (meta.codexSid || null) : null;
    let effectiveCodexSessionsRoot = isCodexRuntime ? (meta.codexSessionsRoot || null) : null;
    if (isCodexRuntime && !effectiveCodexSessionsRoot && typeof resolveCodexSessionsRoot === 'function') {
      try {
        effectiveCodexSessionsRoot = resolveCodexSessionsRoot(meta) || null;
      } catch (error) {
        logger.warn('[resume-session] failed to resolve Codex profile sessions root:', error && error.message);
      }
    }
    if (isCodexRuntime && !effectiveCodexSessionsRoot) {
      effectiveCodexSessionsRoot = defaultCodexSessionsRoot;
    }
    const hookPort = getHookPort();
    // 剥离范围只能包住联赛自己的代码：社区版恢复逻辑后面还会读 isAgentLeague，
    // 也需要助理与编排员的恢复配置（2026-10-08 真机验收：剥掉后所有会话恢复都报 isAgentLeague is not defined）。
    const isAgentLeague = false;

    let resumeOpts = {};
    // 旧版 Hub 可先建侧栏会话，但未必保存 autonomous；专用拍图会话恢复时补齐后台档位。
    if(meta.purpose==='hub-photo-assistant')resumeOpts={noInheritCursor:true,autonomous:true};
    if (meta.purpose === 'hub-assistant') {
      if (!require('../../core/hub-assistant/backends').BACKENDS.includes(meta.kind) || typeof deps.prepareAssistantResume !== 'function') {
        throw new Error('助理恢复配置不可用，未启动替代会话');
      }
      resumeOpts = await deps.prepareAssistantResume(meta);
      stopIfDeleted(reservedId);
    }
    // AI 编排员：恢复时重新挂上编排工具（同一会话身份）。
    if (meta.purpose === 'hub-orchestrator' && typeof deps.prepareOrchestratorResume === 'function') {
      resumeOpts = { ...resumeOpts, ...(deps.prepareOrchestratorResume(meta) || {}) };
    }
    if (meta.meetingId) {
      const meeting = meetingManager.getMeeting(meta.meetingId);
      if (meeting && meeting.groupChat) resumeOpts.noInheritCursor = true;
      let promptFile = null;
      if (meeting && meeting.scene && !meeting.groupChat) {
        const hubDataDir = getHubDataDir();
        const covenantText = (typeof meeting.covenantText === 'string' && meeting.covenantText.length > 0)
          ? meeting.covenantText
          : scenes.readCovenantSnapshot(hubDataDir, meta.meetingId);
        let slotId = null;
        if (Array.isArray(meeting.subSessions)) {
          const idx = meeting.subSessions.indexOf(meta.hubId);
          if (idx >= 0 && idx < slotIds.length) slotId = slotIds[idx];
        }
        promptFile = scenes.writePromptFile(hubDataDir, meta.meetingId, meeting.scene, covenantText, slotId);
      }
      if (promptFile) {
        if (isClaudeCliResumable) {
          resumeOpts.appendSystemPromptFile = promptFile;
        } else if (isGemini) {
          resumeOpts.extraEnv = { GEMINI_SYSTEM_MD: promptFile };
        } else if (isCodexRuntime) {
          resumeOpts.codexInstructionFile = promptFile;
        }
      }
      const codexMcpEnabled = meta.mcpProfile !== 'none';
      if (meeting && meeting.groupChat && isCodexRuntime && codexMcpEnabled && scenes.buildAiTeamMcpEntryForCodex) {
        addCodexMcpEntry(resumeOpts, scenes.buildAiTeamMcpEntryForCodex(meta.meetingId, meta.kind || 'codex'));
      }
    }

    let resumeTranscriptPath = meta.transcriptPath || null;
    if (isCodexRuntime && resumeTranscriptPath && isCodexSubagentRolloutPath(resumeTranscriptPath)) {
      // Older Hub builds could persist the active Codex subagent rollout as if
      // it were the top-level PTY session. Recover the parent native SID when
      // the rollout records it; otherwise keep the old safe picker fallback.
      let parentCodexSid = null;
      let subagentCodexSid = null;
      try {
        const rolloutMeta = readCodexRolloutMeta(resumeTranscriptPath);
        subagentCodexSid = rolloutMeta && (rolloutMeta.id || rolloutMeta.session_id) || null;
        parentCodexSid = rolloutMeta && (
          rolloutMeta.parent_thread_id
          || rolloutMeta.source?.subagent?.thread_spawn?.parent_thread_id
          || rolloutMeta.source?.subagent?.parent_thread_id
        ) || null;
      } catch {}
      resumeTranscriptPath = null;
      if (parentCodexSid) {
        effectiveCodexSid = parentCodexSid;
        logger.warn(`[resume-session] repaired subagent binding to parent Codex session ${String(parentCodexSid).slice(0, 8)}`);
      } else if (!effectiveCodexSid || !subagentCodexSid || effectiveCodexSid === subagentCodexSid) {
        effectiveCodexSid = null;
        logger.warn(`[resume-session] rejected subagent rollout binding for Hub session ${String(meta.hubId).slice(0, 8)}`);
      }
    }
    // Resume metadata may point at a pre-archive path.  Provider-native ids are
    // the authority: when discovery succeeds, prefer it even if a persisted
    // transcriptPath is present instead of letting an old card source win.
    let discoverClaudeHistory = isClaudeCliResumable && meta.ccSessionId;
    if (meta.codeagentPrefixFork) discoverClaudeHistory = false;
    if (discoverClaudeHistory) {
      try {
        const projects = require('../../core/codeagent-transcript-dirs').accountProjectsRoot(meta, getHubDataDir());
        const discovered = projects ? findTranscriptByCCSessionId(meta.ccSessionId, undefined, [projects])
          : findTranscriptByCCSessionId(meta.ccSessionId);
        if (discovered) resumeTranscriptPath = discovered;
      } catch {}
    }
    if (isCodexRuntime && effectiveCodexSid) {
      try {
        const discovered = findCodexRolloutBySid(effectiveCodexSid, effectiveCodexSessionsRoot);
        if (discovered) resumeTranscriptPath = discovered;
      } catch {}
    }
    // 一轮都没跑过的 Codex 会话（原生时代建的，或 PTY 下开了没聊），改走 PTY 恢复时
    // 没有任何可恢复的历史：要么没有 thread id，要么 App Server 只建了 thread、rollout
    // 从未落盘。此时 `codex resume` 只会停在「Resume a previous session」选择框，还会
    // 吞掉第一条消息。同一个 Hub id 直接新开；跑出第一轮后 hook 会绑定原生身份。
    // 只认正面证据：原生快照没有任何轮次，且 Hub 从未记录过开始/完成/记录路径。
    // 跑过但没绑上 id 的老会话仍走选择框，那是绑定失败时唯一不丢历史的兜底。
    // 用户主动选的「Codex Resume」（kind=codex-resume）本来就要选择框，不受影响。
    const nativeSnapshot = meta.nativeRuntime;
    const codexNeverRan = isCodexRuntime && !isDeepSeek && (meta.kind || 'codex') === 'codex'
      && require('../../core/agent-runtime-mode').usesPtyAgentRuntime('codex')
      && (!nativeSnapshot || (!nativeSnapshot.turnId && !nativeSnapshot.submission && !nativeSnapshot.startedAt
        && !(nativeSnapshot.endedTurns || []).length))
      && !meta.lastRunStartedAt && !meta.lastCompletedAt && !meta.transcriptPath
      && (!effectiveCodexSid || !resumeTranscriptPath);
    if (codexNeverRan) {
      logger.log(`[resume-session] Codex session ${String(meta.hubId).slice(0, 8)} never ran a turn; starting fresh under PTY`);
      effectiveCodexSid = null;
    }
    const codexMissingSid = (isCodexRuntime && !effectiveCodexSid);
    // A persisted Agent League shell may not have completed its first provider
    // turn yet. In that state there is no native conversation to resume. Every
    // provider must start fresh under the same Hub id; otherwise Claude can
    // continue an unrelated conversation and Codex/Kimi can open a picker that
    // consumes the automation prompt.
    const managedMeeting = meta.meetingId && meetingManager.getMeeting(meta.meetingId);
    const unstartedCodex = isCodexRuntime && require('../../core/codex-native-runtime').isUnstartedRuntime(meta.nativeRuntime)
      && !effectiveCodexSid;
    const isDevSeat = !!managedMeeting?.groupChat
      && (managedMeeting.mode === 'dev' || managedMeeting.scene === 'dev');
    const lazyCodex = !isDeepSeek && isCodexRuntime && isDevSeat;
    // Same for a native Claude dev seat: it keeps its Hub-assigned session ID and
    // only spawns the engine when the room actually dispatches to it.
    const lazyClaude = meta.runtimeBackend === 'claude-stream-json'
      && (isDevSeat || meta.nativeRuntime?.connection === 'unstarted');
    const isFileFlowMember = require('../../core/dev-file-workflow').enabled(managedMeeting)
      && managedMeeting.subSessions?.includes(meta.hubId);
    const antigravityNeverRan = isGemini && meta.kind === 'gemini'
      && meta.geminiProjectHash === 'antigravity' && !meta.geminiChatId
      && !meta.transcriptPath && !meta.lastRunStartedAt && !meta.lastCompletedAt;
    const channelFreshThread = launchOverrides?.channelFreshThread === true;
    const freshUnboundAgentLeague = freshChannel || channelFreshThread || unstartedCodex || codexNeverRan || antigravityNeverRan || (isAgentLeague || isFileFlowMember) && (
      codexMissingSid
      || (isClaudeCliResumable && !meta.ccSessionId)
      || (isGemini && !meta.geminiChatId)
      || (isKimi && !meta.kimiSid)
    );

    // Kimi 会话绑死 cwd 且 CLI 会校验。归档搬目录后，renderer 持久化的 cwd /
    // kimiSessionDir 可能还是旧路径（休眠会话不在归档时的运行列表里），直接用会在
    // CLI 侧 "created under a different directory" 退出、Hub 只看到一个死终端。
    // 以 kimi 自己的 session_index.jsonl 为准对账：索引里的 workDir 存在就用它。
    if (isKimi && meta.kimiSid) {
      try {
        const indexed = lookupKimiSession(meta.kimiSid);
        if (indexed && indexed.workDir && fs.existsSync(indexed.workDir)) {
          const staleCwd = !meta.cwd
            || !fs.existsSync(meta.cwd)
            || path.resolve(meta.cwd) !== path.resolve(indexed.workDir);
          if (staleCwd) {
            logger.log(`[resume-session] kimi cwd reconciled via session_index: ${meta.cwd || '(empty)'} -> ${indexed.workDir}`);
            meta.cwd = indexed.workDir;
          }
          // cwd can already be correct while the persisted sessionDir/wire path
          // is stale or absent.  Reconcile the binding independently; otherwise
          // a resumed card view keeps reading the old file forever.
          if (indexed.sessionDir) {
            const indexedWire = path.join(indexed.sessionDir, 'agents', 'main', 'wire.jsonl');
            const staleBinding = !meta.kimiSessionDir
              || path.resolve(meta.kimiSessionDir) !== path.resolve(indexed.sessionDir)
              || !meta.transcriptPath
              || path.resolve(meta.transcriptPath) !== path.resolve(indexedWire);
            if (staleBinding) {
              logger.log(`[resume-session] kimi transcript reconciled via session_index: ${meta.transcriptPath || '(empty)'} -> ${indexedWire}`);
            }
            meta.kimiSessionDir = indexed.sessionDir;
            meta.transcriptPath = indexedWire;
            resumeTranscriptPath = indexedWire;
          }
        }
      } catch (error) {
        logger.warn('[resume-session] kimi index reconcile failed:', error && error.message);
      }
    }

    // 自动目的会话也沿用已保存或迁移出的固定模型；确实没有型号时再让账号解析默认值。
    const automaticCodeAgent = /^codeagent(?:-resume)?$/.test(meta.kind) && AUTOMATIC_CODEAGENT_PURPOSES.has(meta.purpose);
    const safeResumeModel = automaticCodeAgent && !meta.fixedModel ? '' : sessionModelId(meta);
    const bridgeResumeTerminal = false;
    const createdSession = await require('../session-model-creation').createSessionWithModelPolicy({
      kind: meta.kind || 'claude', operation: 'resume',
      contextLabel: `恢复会话 ${meta.title || meta.kind || 'AI'}`,
      requestConfirmation: requestModelConfirmation, sendToRenderer,
      canCreate: () => {
        const current = require('../../core/session-store').loadSessionFile(meta.hubId, { strict: true });
        return (!saved || !!current) && (!current || Object.keys(identityAtOpen).every(key => current[key] === identityAtOpen[key]));
      },
      create: (kind, opts) => sessionManager.createSession(kind, opts), opts: {
      ...(reservation ? {_openLeaseNonce:reservation} : {}),
      id: meta.hubId,
      keepRecordOnLaunchError: true,
      ...require('../../core/session-model-pin').modelPinFields(meta),
      title: meta.title,
      titleRevision: Number(meta.titleRevision) || 0,
      cwd: (isGemini && meta.geminiProjectRoot) ? meta.geminiProjectRoot : meta.cwd,
      ...(meta.cwdFellBackFrom ? { cwdFellBackFrom: meta.cwdFellBackFrom } : {}),
      ...(meta.workspaceLabel ? { workspaceLabel: meta.workspaceLabel } : {}),
      ...(meta.hubTeamMember ? { hubTeamMember: true } : {}),
      ...(meta.hubTeamLead ? { hubTeamLead: true } : {}),
      meetingId: meta.meetingId || null,
      ...(meta.meetingId && meta.groupChatMember === true ? { groupChatMember: true } : {}),
      ...(meta.launchConfigPending === true ? { launchConfigPending: true } : {}),
      ...(usesPendingModel ? {} : pendingMemberModel.field(saved)),
      completionNotificationEnabled: meta.completionNotificationEnabled === true,
      model: safeResumeModel || undefined,
      ...require('../../core/codeagent-model-choice').routeFields(meta),
      // 普通恢复只沿用原生模型，只有本次明确更换模型的覆盖才需要操作菜单。
      ...(/^codeagent(?:-resume)?$/.test(meta.kind) ? { codeagentModelPick } : {}),
      ...(meta.effort ? { effort: meta.effort } : {}),
      ...(isLegacyDeepSeek ? { deepseekLegacyClaude: true } : {}),
      // DeepSeek on Claude Code：沿用会话自己的接入方式（Token Plan / 官方 API），缺 Key 时报错而不是换线。
      ...(meta.deepseekRoute ? { deepseekRoute: meta.deepseekRoute } : {}),
      resumeCCSessionId: isClaudeCliResumable && !forkClaudeConversation ? (meta.ccSessionId || undefined) : undefined,
      ...(codeagentFork.forkCCSessionId ? { forkCCSessionId: codeagentFork.forkCCSessionId } : {}),
      ...(forkClaudeConversation ? { forkCCSessionId: meta.ccSessionId } : {}),
      ...(meta.codeagentForkSourceSessionId ? { codeagentForkSourceSessionId: meta.codeagentForkSourceSessionId } : {}),
      ...(meta.codeagentPrefixFork ? { codeagentPrefixFork: meta.codeagentPrefixFork } : {}),
      ...(meta.codeagentPoolAccount && /^codeagent(?:-resume)?$/.test(meta.kind) ? { codeagentPoolAccount: meta.codeagentPoolAccount } : {}),
      // 聊过却没绑定上对话号的 CodeAgent 会话（R57 P4）：只能新开，session-manager 据此给出「这次是新对话」提示并记诊断。
      ...(/^codeagent(?:-resume)?$/.test(meta.kind) && !meta.ccSessionId && !codeagentFork.forkCCSessionId && !meta.codeagentPrefixFork
        && require('../../core/codeagent-prefix-branch').hadConversation(meta) ? { codeagentResumeNoIdentity: true } : {}),
      ...(meta.codeagentConfigDir && /^codeagent(?:-resume)?$/.test(meta.kind) ? { codeagentConfigDir: meta.codeagentConfigDir } : {}),
      // 远程 CodeAgent（SSH 试点）：恢复时照原服务器与目录重新连接（没聊过、没有对话号的也回远程，不落到本机）。
      ...(/^codeagent(?:-resume)?$/.test(meta.kind) ? require('../../core/codeagent-run-mode').remoteRelaunchOpts(meta) : {}),
      // 群聊只读标记照原样带上（有意为之，偏安全）：曾以卡片方式建出的普通群聊成员，开关关掉后改走终端恢复，
      // 仍按只读成员守卫（hook 问到 Hub 时按同一白名单判），不因换了运行方式悄悄变成可写。新建的终端群聊成员不带这个标记。
      ...(meta.memberReadOnly === true ? { memberReadOnly: true } : {}),
      ...(meta.memberMcpScope === 'full' ? { memberMcpScope: 'full' } : {}), ...(Array.isArray(meta.memberMcpRoots) && meta.memberMcpRoots.length ? { memberMcpRoots: meta.memberMcpRoots.slice(0, 8).map(String) } : {}),
      // 成员运行方式开关（runtime.memberRunMode）关成 pty 时，已保存的卡片成员恢复时也走终端：开关一关，新建与恢复都走终端。
      // 卡片改回终端的原因（C30）：恢复成终端时带上，新会话记录照旧有原因，下次休眠恢复仍留在终端（审查 r1 P1-2a）。
      ...(meta.codeagentRunMode !== 'serve' && meta.codeagentServeFallbackReason && /^codeagent(?:-resume)?$/.test(meta.kind)
        ? { codeagentServeFallbackReason: String(meta.codeagentServeFallbackReason).slice(0, 300) } : {}),
      ...(meta.codeagentRunMode === 'serve' && meta.ccSessionId && /^codeagent(?:-resume)?$/.test(meta.kind) && !bridgeResumeTerminal
        && !(meta.codeagentMemberCard === true && require('../../core/codeagent-run-mode').normalizeMemberRunMode(require('../../core/hub-config').getConfig()?.memberRunMode) === 'pty') ? { codeagentRunMode: 'serve',
        // 功能选了 CodeAgent-Lite 的后台会话：恢复时仍走共享 serve。
        ...(meta.codeagentLiteFeature === true ? { codeagentLiteFeature: true } : {}),
        // 会议伴侣卡片会话：恢复后附图层仍按会议会话放开（不按主模型名单丢图、拒收去图重发）。
        ...(meta.meetingLane ? { meetingLane: String(meta.meetingLane) } : {}),
        // 组队、群聊的卡片成员：恢复时仍回卡片（codeagent-run-mode.js memberCardOpts）。
        ...(meta.codeagentMemberCard === true ? { codeagentMemberCard: true } : {}) } : {}),
      ...(meta.cardRunMode === 'card' && /^(?:claude|deepseek-acp)(?:-resume)?$/.test(meta.kind) ? { cardRunMode: 'card',
        ...(meta.cardTerminal === true || meta.cardFallback === true ? { cardTerminal: true } : {}), ...(meta.cardScope ? { cardScope: meta.cardScope } : {}),
        ...(meta.cardFallback === true ? { cardFallback: true } : {}),
        ...(/^deepseek-acp/.test(meta.kind) && meta.transcriptPath ? { dshTerminalLog: meta.transcriptPath } : {}) } : {}),
      // 公司模型会话固定用的号：恢复后还是这个号（session-manager 不再核对，号后来不能用时由反代说明）。
      ...(meta.companyProxyAccount && /^(?:claude|codex|deepseek-acp)(?:-resume)?$/.test(meta.kind) ? { companyProxyAccount: meta.companyProxyAccount } : {}),
      // 点名了 API 源的会话（R2）：恢复后仍走同一个源，不看当时的全局接入方式。
      // 没有源 id 的老网关会话 = 默认源，同样固定在网关线路上恢复，不随当时的全局接入方式漂走。
      ...(meta.companyRoute === 'proxy' && meta.companyUpstream === 'gateway' && /^(?:claude|codex|deepseek-acp)(?:-resume)?$/.test(meta.kind)
        ? { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: meta.companyGatewayId || 'default' } : {}),
      // 公司模型（CodeAgent 账号）会话：同样固定在公司模型线路上恢复（core/api-source-route.js companyPinned），
      // 不因为后来配了网关 key、全局接入方式切到网关，恢复后就变成网关会话。
      ...(meta.companyRoute === 'proxy' && meta.companyUpstream !== 'gateway' && /^(?:claude|codex|deepseek-acp)(?:-resume)?$/.test(meta.kind)
        ? { companyRoute: 'proxy' } : {}),
      ...(meta.codeagentRouteModel && /^codeagent(?:-resume)?$/.test(meta.kind) ? { codeagentRouteModel: meta.codeagentRouteModel } : {}),
      // 上一轮回答里的实际模型：恢复后第一轮回答前就按它显示（session-manager codeAgentExpectedModel），不显示占位。
      ...(meta.codeagentActualModel && /^codeagent(?:-resume)?$/.test(meta.kind) ? { codeagentActualModel: meta.codeagentActualModel } : {}),
      ...(meta.runtimeBackend === 'claude-stream-json' ? { ...meta.nativeConfig, nativeRuntime: meta.nativeRuntime,
        // 本次明确覆盖的模型、思考强度（群聊成员「详细配置」立即重启等）在旧的原生配置之后生效，不被盖回。
        ...(launchOverrides?.model && safeResumeModel ? { model: safeResumeModel } : {}),
        // 思考强度改回默认（覆盖值为空串）也要盖掉旧原生配置里的档。
        ...(launchOverrides && typeof launchOverrides.effort === 'string' ? { effort: meta.effort || undefined } : {}) } : {}),
      // A fork writes its own new record; binding the old file would tie the card to the source.
      resumeTranscriptPath: (!forkClaudeConversation && resumeTranscriptPath) || undefined,
      // Code Agent 没有身份时从头开：--continue 会接上这个目录里最近的别的对话（它不认 --session-id，身份只能等 hook）。
      useContinue: isClaudeCliResumable && !meta.ccSessionId && !freshUnboundAgentLeague
        && !String(meta.kind || '').startsWith('codeagent'),
      // Agent 联赛的空壳 Session 从未产生过原生 turn，没有历史可选。
      // 进入通用 picker 会让自动 Prompt 落到“Resume a previous session”界面。
      // 保留 Hub ID fresh start；一旦首次 turn 生成 codexSid，后续仍精确 resume。
      useResume: isNativeResumeKind && !freshUnboundAgentLeague,
      codexResumePicker: codexMissingSid && !freshUnboundAgentLeague,
        codexSid: effectiveCodexSid,
        ...(meta.acpSid ? { acpSid: meta.acpSid } : {}),
        // pi（r39）：恢复用它自己的会话文件（--session <文件>），文件不在了再按 acpSid 让 pi 自己找。
        ...(/^pi(?:-resume)?$/.test(String(meta.kind || '')) && meta.transcriptPath ? { piSessionFile: meta.transcriptPath } : {}),
        // pi 凭据来源（r39 二次返工）：首次是 pi:native 的会话恢复时仍用 pi 自己的配置，不当成 Hub 线路缺钥匙。
        ...(/^pi(?:-resume)?$/.test(String(meta.kind || '')) && meta.acpProfileId ? { piProfileId: meta.acpProfileId } : {}),
        // 千问：新 Qwen Code（编号 qwen: 开头）和旧版千问会话按记录分路（core/session-manager.js legacyQwen）。
        ...(/^qwen(?:-resume)?$/.test(String(meta.kind || '')) && meta.acpProfileId ? { qwenProfileId: meta.acpProfileId } : {}),
      ...(meta.nativeRuntime ? {nativeRuntime:meta.nativeRuntime} : {}),
      ...((lazyCodex || unstartedCodex || lazyClaude) ? {lazyStart:true} : {}),
      ...(meta.codexApprovalPolicy ? {approvalPolicy:meta.codexApprovalPolicy} : {}),
      ...(meta.codexSandbox ? {sandbox:meta.codexSandbox} : {}),
      codexProfile: isCodexRuntime ? (meta.codexProfile || null) : null,
      ...claudeSessionAccountMeta(meta),
      ...require('../../core/session-capabilities').codexSessionAccountMeta(meta),
      // 本机配置线路与命名 API 账号：结构化 ↔ 终端交接、休眠恢复后线路与账号身份不丢。
      ...(meta.companyRoute === 'local' ? { companyRoute: 'local' } : {}),
      ...require('../../core/cli-api-profiles').metadata(meta),
      // DSH 结构化会话：共享宿主与交接终端用同一个家目录范围（core/dsh-scope.js）；交接时带上适配器给的会话参数。
      ...(meta.channelPrimary === 'structured' && /^deepseek-acp(?:-resume)?$/.test(String(meta.kind || ''))
        // 固定在公司模型线路的 DSH：家目录范围按公司模型线路算（没落盘范围时不按全局错算，2026-12-09 审查 P2-1）。
        ? require('../../core/dsh-scope').dshLaunchOpts(meta, require('../../core/api-source-route').companyPinned(meta.kind, meta, !!require('../../core/hub-config').getConfig().companyCli)
          ? require('../../core/api-source-route').companyDshConfig(require('../../core/hub-config').getConfig()) : require('../../core/hub-config').getConfig()) : {}),
      ...(runtimeOptions.channelSwap === true && meta.channelDsh && typeof meta.channelDsh === 'object' ? { channelDsh: meta.channelDsh } : {}),
      ...(launchOverrides?.codexAccountAttempt ? {codexAccountAttempt:launchOverrides.codexAccountAttempt,
        codexAccountExpectedTranscript:launchOverrides.codexAccountExpectedTranscript,
        codexSwitchStatus:launchOverrides.codexSwitchStatus} : {}),
      ...(isCodexRuntime ? {codexSessionsRoot:effectiveCodexSessionsRoot} : {}),
      // MCP 档位现在 Claude 家族也有（core/claude-mcp-profile.js），不能再只给
      // codex runtime 继承 —— 否则 resume 出来的 Claude 会话会从用户选的 Lean
      // 悄悄变回 Full，一次多起七个 MCP 进程。
      ...(require('../../core/claude-mcp-profile').carriedMcpProfile(meta.kind, meta) ? { mcpProfile: require('../../core/claude-mcp-profile').carriedMcpProfile(meta.kind, meta) } : {}), // C16 r2：旧版误落盘的 CodeAgent none 不再带回
      // Hub 小工具勾选（包2 第二版）：记了就原样带回（含 []），老会话没记照旧按 legacy。
      ...(Array.isArray(meta.hubTools) ? { hubTools: meta.hubTools.slice() } : {}),
      ...(meta.fastMode === false ? { fastMode: false } : {}),
      // autonomous 会话恢复后仍然没有人在终端前：权限旁路、plugin 隔离和 strict
      // MCP 必须一起带回来，缺一项下一次自动 Prompt 就会停在弹窗上等到超时。
      ...(meta.autonomous === true ? { autonomous: true } : {}),
      // 启动中心选的权限模式：休眠恢复、重启、切号重启都带回，不悄悄变回完全放开（主进程按 kind 白名单再核一次）。
      ...(meta.permissionMode && meta.autonomous !== true ? { permissionMode: meta.permissionMode } : {}),
      ...(meta.workspaceGuard === true && meta.autonomous !== true ? { workspaceGuard: true } : {}),
      // 队友来访会话的权限档：休眠恢复带回（取不到时按只读，见 core/teammates/visitor-guard.js）。
      ...(meta.visitorAccess ? { visitorAccess: meta.visitorAccess } : {}),
      ...(meta.visitorFp ? { visitorFp: meta.visitorFp } : {}),
      ...(meta.codexSpeedTier ? { codexSpeedTier: meta.codexSpeedTier } : {}),
      ...(saved?.nativeCodeAgent === true && meta.kind === 'powershell'
        ? require('../../core/codeagent-native-terminal').reopenTerminal({ ...saved, cwd: meta.cwd }) : {}),
      ...(require('../../core/task-mode').modeFor(meta) ? { taskMode: meta.taskMode } : {}),
      ...(/^codeagent(?:-resume)?$/.test(String(meta.kind || '')) ? { codeagentTools: meta.codeagentTools === 'none' ? 'none' : 'all' } : {}),
      geminiChatId: isGemini ? (meta.geminiChatId || null) : null,
      ...(isGemini ? {antigravityProfile:meta.antigravityProfile || null,
        antigravityProfileLabel:meta.antigravityProfileLabel || null,
        antigravityProfileHome:meta.antigravityProfileHome || null} : {}),
      ...(isGemini && meta.geminiProjectHash ? { geminiProjectHash: meta.geminiProjectHash } : {}),
      geminiProjectRoot: isGemini ? (meta.geminiProjectRoot || null) : null,
      ...(isKimi ? {
        kimiSid: meta.kimiSid || null,
        kimiSessionDir: meta.kimiSessionDir || null,
        kimiResumePicker: !meta.kimiSid && !freshUnboundAgentLeague && !(meta.channelPrimary === 'structured'),
      } : {}),
      userRenamed: !!meta.userRenamed,
      autoTitleGenerated: !meta.branchAutoTitlePending
        && (!!meta.autoTitleGenerated || isStableSessionTitle(meta.title, meta.kind)),
      ...(meta.branchSourceSessionId ? { branchSourceSessionId: meta.branchSourceSessionId } : {}),
      ...(Number.isInteger(Number(meta.branchIndex)) && Number(meta.branchIndex) > 0
        ? { branchIndex: Number(meta.branchIndex) }
        : {}),
      ...(typeof meta.branchAutoTitlePending === 'boolean'
        ? { branchAutoTitlePending: meta.branchAutoTitlePending }
        : {}),
      ...(meta.pinned ? { pinned: true } : {}),
      ...(meta.bottomed ? { bottomed: true } : {}),
      lastMessageTime: meta.lastMessageTime,
      lastOutputPreview: meta.lastOutputPreview,
      ...(typeof meta.contextPct === 'number' ? { contextPct: meta.contextPct } : {}),
      ...(typeof meta.contextUsed === 'number' ? { contextUsed: meta.contextUsed } : {}),
      ...(meta.sessionUsage ? { sessionUsage: meta.sessionUsage } : {}),
      ...(typeof meta.contextMax === 'number' ? { contextMax: meta.contextMax } : {}),
      ...(meta.contextWindowOverride ? { contextWindowOverride: meta.contextWindowOverride } : {}),
      ...(typeof meta.contextEffectiveMax === 'number'
        ? { contextEffectiveMax: meta.contextEffectiveMax }
        : {}),
      ...(typeof meta.contextEffectiveObservedAt === 'number'
        ? { contextEffectiveObservedAt: meta.contextEffectiveObservedAt }
        : {}),
      ...(meta.purpose ? { purpose: meta.purpose } : {}),
      // 功能会话恢复后仍记得自己的功能选型（stale 判定不误触发换会话）。
      ...(meta.featureAgent ? { featureAgent: meta.featureAgent, featureAgentChoice: meta.featureAgentChoice || '' } : {}),
      ...(meta.researchSessionId ? { researchSessionId: meta.researchSessionId } : {}),
      ...(meta.hiddenFromSidebar ? { hiddenFromSidebar: true } : {}),
      ...(meta.channelPrimary === 'structured' ? { channelPrimary: 'structured', channel: meta.channel || null, channelManual: meta.channelManual === true,
        ...(Number.isSafeInteger(meta.channelFence) ? { channelFence: meta.channelFence } : {}),
        ...(Number.isSafeInteger(meta.channelEpoch) ? { channelEpoch: meta.channelEpoch } : {}),
        ...(meta.channelHandoff ? { channelHandoff: meta.channelHandoff } : {}),
        ...(meta.nativeConfig ? { nativeConfig: meta.nativeConfig } : {}) } : {}),
      ...(runtimeOptions.channelSwap === true && ['structured', 'pty'].includes(meta.channelRuntime) ? { channelRuntime: meta.channelRuntime } : {}),
      ...(runtimeOptions.channelSwap === true && meta.sameIdFallback !== undefined ? { sameIdFallback: meta.sameIdFallback } : {}),
      ...(runtimeOptions.channelSwap === true && meta.channelHandoffId ? { channelHandoffId: meta.channelHandoffId } : {}),
      // 交接专用（只随本次启动传入，不落盘）：Codex 热附着的终端命令 / 参数 / 环境、历史库目录、新开线程。
      ...(runtimeOptions.channelSwap === true ? {
        ...(launchOverrides?.channelLaunchEnv ? { channelLaunchEnv: launchOverrides.channelLaunchEnv } : {}),
        ...(Array.isArray(launchOverrides?.channelPtyArgs) ? { channelPtyArgs: launchOverrides.channelPtyArgs } : {}),
        ...(launchOverrides?.channelPtyCommand ? { channelPtyCommand: launchOverrides.channelPtyCommand } : {}),
        ...(launchOverrides?.channelSqliteHome ? { channelSqliteHome: launchOverrides.channelSqliteHome } : {}),
        ...(freshChannel ? { channelNewThread: true } : {}),
      } : {}),
      ...resumeOpts,
      // 部门 API key 的功能会话：权威字段最后写，none 档 MCP 与网关标记不被任何恢复配置盖掉。
      ...(gatewayResume || {}),
    } });
    if (usesPendingModel) clearPendingModel(reservedId, usedPendingModel);
    registerSessionForTap(createdSession);
    // CodexTap can synchronously discover and publish a persisted rollout
    // while registerSessionForTap is still on the stack. Always send/return the
    // authoritative SessionManager copy so that freshly repaired SID/path/root
    // metadata is not overwritten by the stale createSession return value.
    const session = sessionManager.getSession(createdSession.id) || createdSession;
    // 改发 session-updated 合并字段，另发 channel-session-swapped 供界面刷新运行方式。
    if (runtimeOptions.channelSwap === true) {
      sendToRenderer('session-updated', { session });
      sendToRenderer('channel-session-swapped', { session });
    } else sendToRenderer('session-created', { session });

    const needsLevel3 = runtimeOptions.channelSwap !== true && !freshUnboundAgentLeague && (
      (isCodexRuntime && !effectiveCodexSid) ||
      (isGemini && !meta.geminiChatId)
    );

    if (needsLevel3) {
      let sourcePath = null;
      if (isGemini && meta.geminiProjectHash && meta.geminiChatId) {
        try {
          const dir = path.join(os.homedir(), '.gemini', 'tmp', meta.geminiProjectHash, 'chats');
          const f = fs.readdirSync(dir).find(n => n.includes(meta.geminiChatId));
          if (f) sourcePath = path.join(dir, f);
        } catch {}
      }

      if (sourcePath) {
        readTranscriptTail(meta.kind, sourcePath, 10).then(tail => {
          if (!tail) return;
          const msg = `[CONTEXT FROM PREVIOUS SESSION]\n${tail}\n\n[END CONTEXT]\n`;
          setTimeout(() => {
            try {
              const sess = sessionManager.getSession(session.id);
              if (!sess || sess.status === 'dormant') {
                logger.warn(`[群聊] Level 3 inject skipped: session ${session.id.slice(0, 8)} no longer active`);
                return;
              }
              sessionManager.writeToSession(session.id, msg);
              logger.log(`[群聊] Level 3 fallback: injected ${tail.length}-char transcript tail to ${meta.kind} session ${session.id.slice(0, 8)}`);
            } catch (err) {
              logger.warn(`[群聊] Level 3 inject failed:`, err.message);
            }
          }, 5000);
        }).catch(err => logger.warn('[群聊] Level 3 fallback error:', err.message));
      }
    }

    return session;
    } finally { sessionManager.cancelReservedOpen?.(reservedId,reservation); }
  }

  const pendingResumes = new Map();
  // 判活只看真实的会话对象：CodeAgent-Lite 改回终端的过渡期里 getSession 仍返回过渡元数据（给后台消费者不断档），
  // 但那时旧进程已收尾、新进程还没建，唤醒必须真正建出新会话（core/session-manager.js hasLiveSession）。
  const liveSession = id => (typeof sessionManager.hasLiveSession === 'function'
    ? (sessionManager.hasLiveSession(id) ? sessionManager.getSession(id) : null) : sessionManager.getSession(id));
  // 占用状态要同步核对进程身份（只读缓存）：问之前先异步查好。
  async function getStatusFresh(id) {
    try { await sessionManager._openOwners?.()?.prefetchBirths?.(); } catch { /* 按缓存判断 */ }
    return getStatus(id);
  }
  function getStatus(id) {
    if (!id) return { state: 'unknown', canRetry: false };
    if (pendingResumes.has(id)) return { state: 'pending', canRetry: false };
    if (liveSession(id)) return { state: 'live', canRetry: false };
    // 包括本 Hub 其他入口的启动预约：只有没有写入者和预约时才允许重发。
    // 进程身份还没查好（同步核对只读缓存）时不报错，按「暂时核对不了」回，不允许重发。
    try { if (sessionManager._openOwners?.()?.owner(id, true)) return { state: 'occupied', canRetry: false }; }
    catch (error) { return { state: 'unknown', canRetry: false, message: error.message }; }
    return { state: 'ready', canRetry: true };
  }
  function resumeSession(meta, runtimeOptions = {}) {
    const id = meta?.hubId;
    if (!id) return Promise.resolve(null);
    // 查询与点击之间可能有其他入口启动；在同一主进程栈内再次核对并登记，禁止重复写入。
    if (runtimeOptions.retry === true && !getStatus(id).canRetry) {
      return Promise.reject(new Error('原唤醒尚未结束或会话已打开，请查看已有历史。'));
    }
    // 普通重复唤醒仍复用原任务；显式重试只能创建新的唤醒请求。
    if (pendingResumes.has(id)) return pendingResumes.get(id);
    const live = runtimeOptions.channelSwap === true ? null : liveSession(id);
    if (live) {
      sendToRenderer('session-created', { session: live });
      return Promise.resolve(live);
    }
    // 先登记再做认证/预约，避免这些异步步骤尚未结束时重入。
    const pending = Promise.resolve().then(() => openSession(meta, runtimeOptions)).finally(() => {
      if (pendingResumes.get(id) === pending) pendingResumes.delete(id);
    });
    pendingResumes.set(id, pending);
    return pending;
  }
  resumeSession.getStatus = getStatus;
  resumeSession.getStatusFresh = getStatusFresh;
  return resumeSession;
}

function registerResumeSessionIpc(ipcMain, deps) {
  const resumeSession = typeof deps.resumeSession === 'function'
    ? deps.resumeSession
    : createResumeSessionHandler(deps);
  ipcMain.handle('resume-session:status', async (_event, id) => (await (resumeSession.getStatusFresh || resumeSession.getStatus)?.(id))
    || { state: 'unknown', canRetry: false });
  ipcMain.handle('resume-session', (_event, meta, options = {}) => resumeSession(meta, { retry: options.retry === true }));
  return { resumeSession };
}

module.exports = {
  createResumeSessionHandler,
  registerResumeSessionIpc,
};
