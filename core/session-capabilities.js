'use strict';

const {
  isClaudeFamily,
  isCodexCliKind,
  isKimiCliKind,
} = require('./ai-kinds.js');
const { isStableSessionTitle } = require('./session-title-guards.js');
const {
  normalizeCodexSessionModel,
  normalizeDeepSeekModel,
} = require('./model-options.js');

function baseKind(kind) {
  return String(kind || '').replace(/-resume$/, '');
}

// Public DeepSeek sessions keep kind="deepseek" across the 2026-08 Codex
// migration.  Persisted pre-migration sessions are distinguished by their
// native id so every caller reaches the correct provider runtime without
// inventing another UI kind.
function runtimeKindForSession(session) {
  if (!session || typeof session !== 'object') return '';
  if (session.transcriptKind) return String(session.transcriptKind);
  const kind = String(session.kind || '');
  if (baseKind(kind) === 'deepseek' && session.ccSessionId && !session.codexSid) {
    return kind.endsWith('-resume') ? 'deepseek-legacy-resume' : 'deepseek-legacy';
  }
  return kind;
}

function sessionProviderFamily(session) {
  if (session?.agentRuntime === 'pty' && require('./acp-profiles').isAcpKind(session.kind)) return 'acp';
  if (session?.runtimeBackend === 'acp') return 'acp';
  const runtimeKind = runtimeKindForSession(session);
  if (isClaudeFamily(runtimeKind)) return 'claude';
  if (isCodexCliKind(runtimeKind)) return 'codex';
  const kind = baseKind(session && session.kind);
  if (kind === 'gemini') return 'gemini';
  if (isKimiCliKind(session && session.kind) || kind === 'kimi') return 'kimi';
  if (kind === 'powershell') return 'shell';
  return 'unknown';
}

function nativeSessionIdentity(session) {
  if (!session || typeof session !== 'object') return null;
  if (sessionProviderFamily(session) === 'acp') return session.acpSid ? {family:'acp',field:'acpSid',value:session.acpSid} : null;
  const family = sessionProviderFamily(session);
  const field = family === 'claude'
    ? 'ccSessionId'
    : family === 'codex'
      ? 'codexSid'
      : family === 'gemini'
        ? 'geminiChatId'
        : family === 'kimi'
          ? 'kimiSid'
          : null;
  if (!field) return null;
  const value = typeof session[field] === 'string' ? session[field].trim() : '';
  return value ? { family, field, value } : null;
}

function supportsRecoverableSession(session) {
  if (!session) return false;
  if (session.agentRuntime === 'pty' && sessionProviderFamily(session) === 'acp') return true;
  if (session.runtimeBackend === 'acp') return !!(session.acpCapabilities?.loadSession || session.acpCapabilities?.sessionCapabilities?.resume);
  return ['claude', 'codex', 'gemini', 'kimi'].includes(sessionProviderFamily(session));
}

// 进程意外退出后，会话要不要留在左侧（休眠，可再点开）：正在唤醒的、能恢复的、已有原生会话号的都留。
// 卡片会话连上之前没有能力表（acpCapabilities），只看 supportsRecoverableSession 会把唤醒失败的会话当成没用的删掉。
function keepsRecordOnExit(session) {
  return !!session && (session.status === 'dormant' || supportsRecoverableSession(session) || !!nativeSessionIdentity(session));
}

function supportsForkSession(session) {
  if (!session || session.purpose === 'xresearch-research') return false;
  // 关开关或启动中心选终端直建的 Qwen 终端没有 channelPrimary，按 acpProfileId（qwen: 开头）认。
  if (session.agentRuntime === 'pty' && sessionProviderFamily(session) === 'acp') return ['qwen', 'deepseek-acp'].includes(session.kind.replace(/-resume$/, '')) && !((session.channelPrimary || String(session.acpProfileId || '').startsWith('qwen:')) && session.kind.replace(/-resume$/, '') === 'qwen');
  if (session.runtimeBackend === 'acp' && session.kind.replace(/-resume$/, '') === 'qwen' && session.channelPrimary) return false;
  // 公司版 ZCode（2026-12-12）：卡片、终端、群聊成员都在 Hub 的会话目录里，分叉要另建目录，还没接，不提供。
  if (session.kind.replace(/-resume$/, '') === 'glm' && String(session.acpProfileId || '').startsWith('zcode:')) return false;
  if (session.runtimeBackend === 'acp') return session.kind === 'qwen' || !!session.acpCapabilities?.sessionCapabilities?.fork;
  // Antigravity clones its native conversation (core/antigravity-fork.js); old
  // Gemini CLI history has no conversation store to clone.
  if (sessionProviderFamily(session) === 'gemini') return require('./antigravity-config').isAntigravity(session);
  return ['claude', 'codex'].includes(sessionProviderFamily(session));
}

// 这里只是读会话记着的模型。型号下架后照原名返回，能不能用由启动时校验并提示；
// 在这里抛错会中断历史会话的加载，在这里按目录替换则会在未唤醒时静默改写用户的历史记录。
// strict 只给启动时的备份核对用（core/state-store.js）：旧版真会抛错中断的那种型号才抛错。
function recordedCompanyModel(candidate, options, strict) {
  if (!strict) {
    const clean = require('./company-api-config').optionalText(candidate, '模型名称');
    if (!clean) return null;
    if (/^(?:default|auto|inherit)$/i.test(clean)) {
      try { return require('./company-model-proxy').launchModel(clean, options); } catch { return clean; }
    }
    return clean;
  }
  try { return require('./company-model-proxy').launchModel(candidate, { ...options, strict: true }); }
  catch (error) {
    // 备份核对只认旧版真会中断的那种：认得出家族的型号。别的名字旧版会落到默认，不算中断。
    if (strict && (error.code === 'SHARED_MODEL_UNAVAILABLE' || require('./company-proxy/model-catalog.cjs').familyOf(candidate))) throw error;
    return candidate;
  }
}
function sessionModelId(session, { strict = false } = {}) {
  if (!session) return null;
  let candidate = null;
  if (require('./codeagent-models').isSafeModelId(session.fixedModel)) candidate = session.fixedModel;
  else if (session.currentModel && typeof session.currentModel === 'object') {
    candidate = session.currentModel.id || null;
  } else if (typeof session.currentModel === 'string') {
    candidate = session.currentModel;
  } else if (session.model && typeof session.model === 'object') {
    candidate = session.model.id || null;
  } else if (typeof session.model === 'string') {
    candidate = session.model;
  }
  if (!candidate) return null;
  const kind = baseKind(session.kind);
  if (kind === 'codex') {
    if (session.companyRoute === 'local' || session.cliApiProfileId) return require('./local-cli-models').isLocalCliModelId(candidate) ? candidate : null;
    if (/[\\/]codex-api-profile[\\/]sessions[\\/]?$/.test(session.codexSessionsRoot || '')) {
      return require('./company-api-config').optionalText(candidate, '模型名称');
    }
    // 公司模型（经本机反代）的 Codex 会话用 GLM / DeepSeek：按 GPT 目录归一会被换成默认 GPT，分支就换了模型。
    // API 网关会话（2026-11-19）：模型名按网关模型表，不换成公司模型。
    if (session.companyUpstream === 'gateway' || /[\\/]codex-api-gateway(?:-[a-z0-9_]{1,24})?[\\/]sessions[\\/]?$/.test(session.codexSessionsRoot || '')) {
      return recordedCompanyModel(candidate, { gateway: true, dataDir: require('./data-dir').getHubDataDir(), gatewayId: session.companyGatewayId || '' }, strict);
    }
    if (session.companyRoute === 'proxy' || /[\\/]codex-company-proxy[\\/]sessions[\\/]?$/.test(session.codexSessionsRoot || '')) {
      return recordedCompanyModel(candidate, undefined, strict);
    }
    return normalizeCodexSessionModel(candidate);
  }
  if (kind === 'deepseek' && sessionProviderFamily(session) === 'codex') {
    return normalizeDeepSeekModel(candidate);
  }
  if (kind === 'deepseek-claude') return require('./deepseek-claude-profile').normalizeModel(candidate);
  return candidate;
}

// One authority for every operation that stops a PTY and recreates it against
// the same provider-native thread: dormant wake, user Restart and workspace
// archive/move.  Keeping this list shared is what prevents Codex-only metadata
// (profile, MCP policy, rollout root) from disappearing on one of those paths.
// Account identity and conversation storage are separate for hot-switched
// Claude sessions. Missing legacy fields stay missing; false and generation 0
// are meaningful values and must survive every persistence/resume boundary.
function claudeSessionAccountMeta(session = {}) {
  const meta = {};
  for (const key of ['claudeProfile', 'claudeProfileLabel', 'claudeConfigDir', 'claudeUsageScope',
    'claudeContextProfile', 'claudeRuntimeHome']) {
    if (typeof session[key] === 'string' && session[key]) meta[key] = session[key];
  }
  if (Number.isSafeInteger(session.claudeAuthGeneration) && session.claudeAuthGeneration >= 0) {
    meta.claudeAuthGeneration = session.claudeAuthGeneration;
  }
  if (typeof session.claudeAutoSwitch === 'boolean') meta.claudeAutoSwitch = session.claudeAutoSwitch;
  return meta;
}

function codexSessionAccountMeta(session = {}) {
  const meta = {};
  for (const key of ['codexHistoryStorageHome', 'codexContextProfile', 'codexRuntimeHome', 'codexHistorySqliteHome']) {
    if (typeof session[key] === 'string' && session[key]) meta[key] = session[key];
  }
  for (const key of ['codexAccountPinned', 'codexAutoSwitch']) {
    if (typeof session[key] === 'boolean') meta[key] = session[key];
  }
  if (Number.isSafeInteger(session.codexAuthGeneration) && session.codexAuthGeneration >= 0) {
    meta.codexAuthGeneration = session.codexAuthGeneration;
  }
  const status = session.codexSwitchStatus;
  const messages = {
    switching:'上次账号切换需要核对',refreshing:'上次登录更新需要核对',refreshed:'登录已更新',
    sending:'上次继续消息需要核对',attention:'请核对上次任务后手动继续',
    queued:'上次待切换请求已结束，请重新选择账号',switched:'已切换账号',continued:'已提交继续',
    completed:'当前回合已完成',waiting:'等待可用账号',cancelled:'已取消账号切换',
  };
  if (status && Object.hasOwn(messages,status.status)) {
    // Persist recovery/deduplication facts without upstream error text.
    meta.codexSwitchStatus = {status:status.status,message:messages[status.status]};
    if (Number.isFinite(status.at)) meta.codexSwitchStatus.at = status.at;
    if (typeof status.eventKey === 'string' && status.eventKey.length < 300) meta.codexSwitchStatus.eventKey = status.eventKey;
    if (Array.isArray(status.attempted)) meta.codexSwitchStatus.attempted = status.attempted.filter(id=>typeof id === 'string' && /^[\w.-]{1,128}$/.test(id));
    if (Number.isSafeInteger(status.generation) && status.generation >= 0) meta.codexSwitchStatus.generation = status.generation;
  }
  return meta;
}

function buildSessionResumeMeta(session, overrides = {}) {
  if (!session || typeof session !== 'object') return null;
  const hubId = session.hubId || session.id;
  const meta = {
    hubId,
    ...require('./session-model-pin').modelPinFields(session),
    ...require('./codeagent-model-choice').routeFields(session),
    kind: session.kind || 'claude',
    title: session.title || null,
    cwd: session.cwd || null,
    cwdFellBackFrom: session.cwdFellBackFrom || null,
    workspaceLabel: session.workspaceLabel || null,
    pinned: !!session.pinned,
    bottomed: !!session.bottomed && !session.pinned,
    ccSessionId: session.ccSessionId || null,
    // 任务档（精简 / 标准）：重启、恢复按会话当前的档（三档补审：以前只靠退出前落盘兜住）。
    ...(require('./task-mode').modeFor(session) ? { taskMode: session.taskMode } : {}),
    ...(session.codeagentRunMode ? { codeagentRunMode: session.codeagentRunMode } : {}),
    ...(session.codeagentRunMode !== 'serve' && session.codeagentServeFallbackReason ? { codeagentServeFallbackReason: String(session.codeagentServeFallbackReason).slice(0, 300) } : {}),
    ...(session.codeagentLiteFeature === true ? { codeagentLiteFeature: true } : {}),
    ...(session.codeagentMemberCard === true ? { codeagentMemberCard: true } : {}),
    // 会议伴侣卡片会话（附图层按它放开）：重启、恢复后仍是会议卡片；改回终端的不带。
    ...(session.meetingLane && session.codeagentRunMode === 'serve' ? { meetingLane: String(session.meetingLane) } : {}),
    ...(session.memberReadOnly === true ? { memberReadOnly: true } : {}),
    ...(session.memberMcpScope === 'full' ? { memberMcpScope: 'full' } : {}), ...(Array.isArray(session.memberMcpRoots) && session.memberMcpRoots.length ? { memberMcpRoots: session.memberMcpRoots.slice(0, 8).map(String) } : {}),
    // 远程会话（SSH 试点）重启 / 恢复：带上远程目标，仍走远程，不落本机。
    ...(session.codeagentRemote ? { codeagentRemote: session.codeagentRemote } : {}),
    ...(session.featureAgent ? { featureAgent: session.featureAgent, featureAgentChoice: session.featureAgentChoice || '' } : {}),
    // cardFallback：卡片多次断线后自动改回终端的会话，恢复、重启后仍留在终端（不被接力切回卡片）。
    ...(session.cardRunMode === 'card' ? { cardRunMode: 'card', cardTerminal: session.cardTerminal === true || session.cardFallback === true,
      ...(session.cardScope ? { cardScope: session.cardScope } : {}), ...(session.cardFallback === true ? { cardFallback: true } : {}) } : {}),
    ...(session.runtimeBackend === 'claude-stream-json' || session.channelPrimary === 'structured' ? {
      nativeConfig: session.nativeConfig || null,
    } : {}),
    ...require('./channel/persist-fields').persistChannelFields(session),
    ...(session.channelPrimary === 'structured' && session.cardScope ? { cardScope: session.cardScope } : {}),
    ...require('./dsh-scope').sanitizeDshStructuredFields(session),
    transcriptPath: session.transcriptPath || null,
    meetingId: session.meetingId || null,
    ...(session.meetingId && session.groupChatMember === true ? { groupChatMember: true } : {}),
    ...(session.launchConfigPending === true ? { launchConfigPending: true } : {}),
    completionNotificationEnabled: session.completionNotificationEnabled === true,
    lastMessageTime: session.lastMessageTime,
    lastOutputPreview: session.lastOutputPreview || '',
    model: sessionModelId(session),
    // 线路元数据（R2 / R3）：卡片 ⇄ 终端冷接走内存里的这份 meta，命名 API 源的网关 id 不能丢。
    ...(['proxy', 'api', 'local'].includes(session.companyRoute) ? { companyRoute: session.companyRoute } : {}),
    ...(session.companyRoute === 'proxy' && session.companyUpstream === 'gateway'
      ? { companyUpstream: 'gateway', ...(session.companyGatewayId ? { companyGatewayId: session.companyGatewayId } : {}) } : {}),
    ...require('./cli-api-profiles').metadata(session),
    ...(/^codeagent(?:-resume)?$/.test(session.kind) ? { codeagentModelPick: session.codeagentModelPick === true } : {}),
    ...(session.codeagentForkSourceSessionId ? { codeagentForkSourceSessionId: session.codeagentForkSourceSessionId } : {}),
    ...(session.codeagentPrefixFork ? { codeagentPrefixFork: session.codeagentPrefixFork } : {}),
    ...(session.codeagentPoolAccount ? { codeagentPoolAccount: session.codeagentPoolAccount, codeagentPoolLabel: session.codeagentPoolLabel || '' } : {}),
    ...(session.companyProxyAccount ? { companyProxyAccount: session.companyProxyAccount, companyProxyLabel: session.companyProxyLabel || '' } : {}),
    effort: session.effort || null,
    codexSid: session.codexSid || null,
    acpSid: session.acpSid || null,
    acpProfileId: session.acpProfileId || null,
    acpCapabilities: session.acpCapabilities || null,
    runtimeBackend: session.runtimeBackend || null,
    nativeRuntime: session.nativeRuntime || null,
    codexApprovalPolicy: session.codexApprovalPolicy || null,
    codexSandbox: session.codexSandbox || null,
    codexSessionsRoot: session.codexSessionsRoot || null,
    codexAllowMtimeFallback: !!session.codexAllowMtimeFallback,
    codexProfile: session.codexProfile || null,
    codexProfileLabel: session.codexProfileLabel || null,
    ...claudeSessionAccountMeta(session),
    ...codexSessionAccountMeta(session),
    deepseekRoute: session.deepseekRoute || null,
    mcpProfile: session.mcpProfile || null,
    // Hub 小工具勾选：恢复时照记下的挂，不退回老会话的全挂（包2 第二版）。
    ...(Array.isArray(session.hubTools) ? { hubTools: session.hubTools.slice() } : {}),
    permissionMode: session.permissionMode || null,
    workspaceGuard: session.workspaceGuard === true ? true : null,
    codexSpeedTier: session.codexSpeedTier || null,
    fastMode: session.fastMode === false ? false : null,
    antigravityProfile: session.antigravityProfile || null,
    antigravityProfileLabel: session.antigravityProfileLabel || null,
    antigravityProfileHome: session.antigravityProfileHome || null,
    geminiChatId: session.geminiChatId || null,
    geminiProjectHash: session.geminiProjectHash || null,
    geminiProjectRoot: session.geminiProjectRoot || null,
    kimiSid: session.kimiSid || null,
    kimiSessionDir: session.kimiSessionDir || null,
    userRenamed: !!session.userRenamed,
    // A meaningful persisted title must remain authoritative across every
    // stop/recreate path.  Pending fork placeholders are the one exception:
    // they still need the normal auto-title pass after resume.
    autoTitleGenerated: !session.branchAutoTitlePending
      && (!!session.autoTitleGenerated || isStableSessionTitle(session.title, session.kind)),
    branchSourceSessionId: session.branchSourceSessionId || null,
    branchIndex: Number.isInteger(Number(session.branchIndex)) && Number(session.branchIndex) > 0
      ? Number(session.branchIndex)
      : null,
    branchAutoTitlePending: !!session.branchAutoTitlePending,
    contextPct: typeof session.contextPct === 'number' ? session.contextPct : null,
    contextUsed: typeof session.contextUsed === 'number' ? session.contextUsed : null,
    sessionUsage: session.sessionUsage || null,
    contextMax: typeof session.contextMax === 'number' ? session.contextMax : null,
    ...(session.contextWindowOverride ? { contextWindowOverride: session.contextWindowOverride } : {}),
    contextEffectiveMax: typeof session.contextEffectiveMax === 'number' ? session.contextEffectiveMax : null,
    contextEffectiveObservedAt: typeof session.contextEffectiveObservedAt === 'number'
      ? session.contextEffectiveObservedAt
      : null,
    purpose: session.purpose || null,
    // Hub 招来的团队成员：重启、唤醒、工作区迁移后系统提示仍不带组队指路。
    ...(session.hubTeamMember ? { hubTeamMember: true } : {}),
    researchSessionId: session.researchSessionId || null,
    hiddenFromSidebar: !!session.hiddenFromSidebar,
  };
  return { ...meta, ...(overrides || {}) };
}

module.exports = {
  baseKind,
  runtimeKindForSession,
  sessionProviderFamily,
  nativeSessionIdentity,
  keepsRecordOnExit,
  supportsRecoverableSession,
  supportsForkSession,
  sessionModelId,
  buildSessionResumeMeta,
  claudeSessionAccountMeta,
  codexSessionAccountMeta,
};
