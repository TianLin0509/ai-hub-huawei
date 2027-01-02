// core/session-store.js
//
// 2026-05-07 maintainer — per-session JSON 备份。镜像 meeting-store 的设计：
//   每个 session 独立写一份 sessions/<hubId>.json，作为 state.json 的双备份。
//   重点保护 codexSid / geminiChatId / Kimi kimiSid 等原生会话关联字段
//   这类 transcript 关联字段——历史上反复因 state.json 全量覆盖被吞回 null，
//   导致 Codex/Gemini 的 dormant resume 退化为 Level 2/3 fallback。
//
// 写时机：
//   markDirty(hubId, data)      — 200ms debounce 普通字段变更
//   markDirtySync(hubId, data)  — 即时落盘（codex/gemini sid 出现时立即固化）
//   flushAll()                  — before-quit 同步 flush

const fs = require('fs');
const path = require('path');
const { getHubDataDir } = require('./data-dir');
const { migrateLegacyBranchSessionMeta } = require('./session-title-guards');
const { positiveTimestamp, preserveLatestInteraction } = require('./session-recency');
const { preserveTitleMetadata } = require('./title-metadata');
const { withTitleBackupWrite, withTitleBackupWriteAsync } = require('./title-backup-write');
const { isBusy, parseRecord, setAsideCorrupt, sleepSync } = require('./safe-read');
const _activityHighWater = new Map();

function preserveActivity(hubId, data) {
  // One read per ownership period, not a disk read on every renderer update.
  if (!_activityHighWater.has(hubId)) {
    _activityHighWater.set(hubId, positiveTimestamp(preserveLatestInteraction(loadSessionFile(hubId))?.lastMessageTime));
  }
  const merged = preserveLatestInteraction(data, { lastMessageTime: _activityHighWater.get(hubId) });
  _activityHighWater.set(hubId, positiveTimestamp(merged.lastMessageTime));
  return merged;
}
// 2026-05-07 多方审查 fix：markDirty 检查 stateStore.isMarkedRemovedSession 跳过
//   已被 close-meeting / persist-sessions diff 标记 removed 的 sid，避免 renderer
//   端因 400ms 防抖窗口"列表还含旧 sid"导致刚删的文件被复活。
//   单向 require：state-store 不 require session-store（boot 时 main.js 注入），
//   不产生循环依赖。
let _stateStore = null;
function _getStateStore() {
  if (_stateStore !== null) return _stateStore;
  try { _stateStore = require('./state-store'); }
  catch { _stateStore = null; }
  return _stateStore;
}

const SCHEMA_VERSION = 1;
const DEBOUNCE_MS = 200;  // 比 meeting 短：sid 类字段一旦变化要尽快落盘

function sessionsDir() {
  return path.join(getHubDataDir(), 'sessions');
}

function ensureDir() {
  fs.mkdirSync(sessionsDir(), { recursive: true });
}

function sessionFilePath(hubId) {
  return path.join(sessionsDir(), `${hubId}.json`);
}

function _sanitizeConnectionIssue(value) {
  if (!value || typeof value !== 'object' || value.type !== 'stream-disconnected') return null;
  const message = typeof value.message === 'string' ? value.message.trim().slice(0, 500) : '';
  if (!message) return null;
  return {
    type: 'stream-disconnected',
    message,
    signature: typeof value.signature === 'string' ? value.signature.slice(0, 500) : message.toLowerCase(),
    observedAt: typeof value.observedAt === 'number' ? value.observedAt : null,
    occurrenceId: typeof value.occurrenceId === 'string' ? value.occurrenceId.slice(0, 500) : null,
    turnId: typeof value.turnId === 'string' ? value.turnId.slice(0, 200) : null,
  };
}

function _sanitizeConnectionIssueAck(value) {
  if (!value || typeof value !== 'object') return null;
  const signature = typeof value.signature === 'string' ? value.signature.trim().slice(0, 500) : '';
  const at = Number(value.at);
  if (!signature || !Number.isFinite(at) || at <= 0) return null;
  return {
    signature,
    at,
    occurrenceId: typeof value.occurrenceId === 'string' ? value.occurrenceId.slice(0, 500) : null,
  };
}

// existing：磁盘上的旧记录。同步保存时当场读；异步保存由调用方先用异步读取拿到再传进来，
// 不在主进程里同步读刚被改名替换过的文件（2026-11-23：12 个会话同时干活时，这一处同步读单次卡主进程 0.9–1.7 秒）。
function visitorFields(data, existing) {
  const visitor = (data.purpose || (existing && existing.purpose)) === 'teammate-visitor';
  const pick = (k, ok) => (visitor && ok(data[k]) ? data[k] : visitor && existing && ok(existing[k]) ? existing[k] : null);
  return {
    visitorAccess: pick('visitorAccess', v => v === 'readonly' || v === 'full'),
    visitorFp: pick('visitorFp', v => typeof v === 'string' && !!v),
  };
}
function _hubToolsFields(data, existing) {
  const selection = require('./hub-tools-mcp/selection');
  const out = {};
  for (const key of ['hubTools', 'hubToolsOnDemand']) {
    const src = Array.isArray(data?.[key]) ? data[key] : (data && Object.prototype.hasOwnProperty.call(data, key) ? null : existing?.[key]);
    const list = selection.normalize(src);
    if (list) out[key] = list;
  }
  return out;
}

function _replyTierFields(data, existing) {
  const validTier = v => (['decide', 'result', 'progress'].includes(v) ? v : null);
  // 缺字段或值为 undefined 一律视为未提供，沿用盘上已存值；仅显式传 null 或合法档位才覆盖；
  // replyEverPinned 单向累积，防止多来源写盘把历史 📌 标记冲成 false。
  const hasExplicit = key => !!data && Object.prototype.hasOwnProperty.call(data, key) && data[key] !== undefined;
  const replyTier = hasExplicit('replyTier')
    ? validTier(data.replyTier)
    : validTier(existing && existing.replyTier);
  const replyTierAt = hasExplicit('replyTierAt')
    ? (typeof data.replyTierAt === 'number' ? data.replyTierAt : null)
    : (replyTier && existing && typeof existing.replyTierAt === 'number' ? existing.replyTierAt : null);
  const replyEverPinned = !!(data && data.replyEverPinned) || !!(existing && existing.replyEverPinned);
  return { replyTier, replyTierAt, replyEverPinned };
}

function _buildSessionPayload(hubId, data, existing = loadSessionFile(hubId)) {
  data = preserveTitleMetadata(data, existing);
  data = preserveActivity(hubId, data);
  data = migrateLegacyBranchSessionMeta(data);
  const now = Date.now();
  return {
    schemaVersion: SCHEMA_VERSION,
    ...require('./session-model-pin').modelPinFields(data),
    hubId,
    kind: typeof data.kind === 'string' ? data.kind : 'claude',
    title: typeof data.title === 'string' ? data.title : null,
    titleRevision: Number(data.titleRevision) || 0,
    cwd: typeof data.cwd === 'string' ? data.cwd : null,
    workspaceLabel: typeof data.workspaceLabel === 'string' ? data.workspaceLabel : null,
    pinned: !!data.pinned,
    bottomed: !!data.bottomed && !data.pinned,
    ccSessionId: data.ccSessionId || null,
    ...(data.runtimeBackend === 'claude-stream-json' || data.channelPrimary === 'structured' ? {
      nativeConfig: data.nativeConfig || null,
    } : {}),
    transcriptPath: data.transcriptPath || null,
    codexSid: data.codexSid || null,
    acpSid: data.acpSid || null,
    acpProfileId: data.acpProfileId || null,
    acpCapabilities: data.acpCapabilities || null,
    runtimeBackend: data.runtimeBackend || null,
    nativeRuntime: require('./native-agent-runtime.js').persistNativeRuntime(data),
    // 重启后仍要知道这是 PTY 会话：isCodexSession 只看后端与快照，缺了这个标记，
    // 残留的原生字段就会让休眠记录被当成原生会话。
    agentRuntime: data.agentRuntime === 'pty' ? 'pty' : null,
    ...require('./channel/persist-fields').persistChannelFields(data),
    codexApprovalPolicy: data.codexApprovalPolicy || null,
    codexSandbox: data.codexSandbox || null,
    codexSessionsRoot: data.codexSessionsRoot || null,
    codexAllowMtimeFallback: !!data.codexAllowMtimeFallback,
    codexProfile: data.codexProfile || null,
    codexProfileLabel: data.codexProfileLabel || null,
    ...require('./session-capabilities').claudeSessionAccountMeta(data),
    ...require('./session-capabilities').codexSessionAccountMeta(data),
    mcpProfile: data.mcpProfile || null,
    // Hub 小工具勾选（包2 第二版）：数组原样落盘（含 []），休眠恢复、重启才不会退回「老会话全挂」。
    // 这次没带这一项时沿用盘上已记的；老会话从没记过就不写，读回仍按 'legacy' 处理。
    ..._hubToolsFields(data, existing),
    // 只有显式关掉 fast 才落 false；老会话没有这个字段 → null → 走"默认开"。
    // 用 `=== false` 而不是 !!data.fastMode，否则每条老记录都会变成"关"。
    fastMode: data.fastMode === false ? false : null,
    // Agent 联赛这类无人值守会话。Hub 重启后必须知道它仍是 autonomous，否则
    // resume 出来的 Agent 会丢掉权限旁路与 strict MCP，下一次自动 Prompt 静默卡住。
    autonomous: data.autonomous === true ? true : null,
    // 启动中心选的权限模式（core/permission-modes.js）：漏了它，从会话文件恢复时会悄悄变回完全放开。
    permissionMode: typeof data.permissionMode === 'string' ? data.permissionMode : null,
    // 「只允许改工作目录内的文件」（core/workspace-guard.js）：漏了它，重启恢复后拦截会悄悄消失。
    workspaceGuard: data.workspaceGuard === true ? true : null,
    // 队友来访会话的权限档与分身配置指纹：漏了它们，重启后执行器认不出原会话（重复作答），全开分身恢复后还会被降成只读。
    // 来访会话的这两项建会话时定下、之后不变（配置一变就新起会话）：别的写盘路径（重启恢复、界面列表）不带它们时沿用文件里已有的值。
    ...visitorFields(data, existing),
    // Codex service_tier 档：'inherit' 等于没选，不落盘（null）。
    // inherit is an explicit choice. Dropping it would make a resumed Codex
    // session fall back to Hub's Standard default and silently change speed.
    codexSpeedTier: data.codexSpeedTier || null,
    ...(data.kind === 'powershell' && data.nativeCodeAgent === true ? { nativeCodeAgent: true } : {}),
    ...(data.taskMode && require('./task-mode').modeFor(data) ? { taskMode: data.taskMode } : {}),
    // 精简「不加载外接工具」随会话记下，重启、唤醒照旧用不带工具的后台（2026-12-13）。
    ...(['none', 'all'].includes(data.codeagentTools) ? { codeagentTools: data.codeagentTools } : {}),
    antigravityProfile: data.antigravityProfile || null,
    antigravityProfileLabel: data.antigravityProfileLabel || null,
    antigravityProfileHome: data.antigravityProfileHome || null,
    geminiChatId: data.geminiChatId || null,
    geminiProjectHash: data.geminiProjectHash || null,
    geminiProjectRoot: data.geminiProjectRoot || null,
    kimiSid: data.kimiSid || null,
    kimiSessionDir: data.kimiSessionDir || null,
    currentModel: (data.currentModel && typeof data.currentModel === 'object') ? data.currentModel : null,
    // CodeAgent：回答里的真实模型与当初请求的模型（core/codeagent-models.js observeModel）。
    codeagentActualModel: typeof data.codeagentActualModel === 'string' ? data.codeagentActualModel : null,
    codeagentRequestedModel: typeof data.codeagentRequestedModel === 'string' ? data.codeagentRequestedModel : null,
    ...require('./codeagent-model-choice').routeFields(data),
    codeagentLaunchModel: typeof data.codeagentLaunchModel === 'string' ? data.codeagentLaunchModel : null,
    codeagentModelPick: typeof data.codeagentModelPick === 'boolean' ? data.codeagentModelPick : null,
    codeagentRouteModel: typeof data.codeagentRouteModel === 'string' ? data.codeagentRouteModel : null,
    codeagentForkSourceSessionId: typeof data.codeagentForkSourceSessionId === 'string' ? data.codeagentForkSourceSessionId : null,
    ...(data.codeagentPrefixFork?.version === 1 ? { codeagentPrefixFork: data.codeagentPrefixFork } : {}),
    // 号池会话用的是号池里哪个号（core/codeagent-pool.js）；恢复时回到同一个号的配置目录。
    codeagentPoolAccount: typeof data.codeagentPoolAccount === 'string' ? data.codeagentPoolAccount : null,
    codeagentConfigDir: typeof data.codeagentConfigDir === 'string' ? data.codeagentConfigDir : null,
    // memberReadOnly（旧讨论群只读标记）E7 起不再读回（群聊成员一律可写，复审 P1-2）。
    ...(data.memberMcpScope === 'full' ? { memberMcpScope: 'full' } : {}), ...(Array.isArray(data.memberMcpRoots) && data.memberMcpRoots.length ? { memberMcpRoots: data.memberMcpRoots.slice(0, 8).map(String) } : {}),
    // 卡片改回终端的原因（C30）：终端会话才记；恢复时 assistant-card resumeAsTerminal 据此留在终端（审查 r1 P1-2a）。
    ...(data.codeagentRunMode !== 'serve' && typeof data.codeagentServeFallbackReason === 'string' && data.codeagentServeFallbackReason ? { codeagentServeFallbackReason: require('./card-fallback-log').sanitizeFallbackReason(data.codeagentServeFallbackReason) } : {}),
    ...(data.codeagentRunMode === 'serve' && data.channelPrimary !== 'structured' ? { codeagentRunMode: 'serve', ...(data.codeagentLiteFeature === true ? { codeagentLiteFeature: true } : {}), ...(data.codeagentMemberCard === true ? { codeagentMemberCard: true } : {}),
      // 会议伴侣卡片会话（理解 job / 问答 questionJob）：附图层据此放开主模型名单、拒收去图重发；只随卡片方式落盘，改回终端即不再带。
      ...(typeof data.meetingLane === 'string' && /^[A-Za-z]{1,16}$/.test(data.meetingLane) ? { meetingLane: data.meetingLane } : {}) } : {}),
    // 远程 CodeAgent（SSH 试点）：服务器地址与远端目录（不含密码），恢复时重新拨 ssh 接回原对话。
    ...(data.codeagentRunMode === 'serve' && data.codeagentRemote && require('./codeagent-remote-host').normalizeRemote(data.codeagentRemote).ok
      ? { codeagentRemote: require('./codeagent-remote-host').normalizeRemote(data.codeagentRemote).remote } : {}),
    // 卡片试点：Hub 重启后回到卡片方式，不记「当时开着终端」。
    ...(data.cardRunMode === 'card' && data.channelPrimary !== 'structured' ? { cardRunMode: 'card', ...(typeof data.cardScope === 'string' && /^[a-f0-9]{24}$/.test(data.cardScope) ? { cardScope: data.cardScope } : {}),
      ...(data.cardFallback === true ? { cardFallback: true } : {}) } : {}),
    ...(data.channelPrimary === 'structured' && typeof data.cardScope === 'string' && /^[a-f0-9]{24}$/.test(data.cardScope) ? { cardScope: data.cardScope } : {}),
    // DSH 结构化会话的家目录范围与终端事件日志（core/dsh-scope.js）：交接、休眠恢复都按它接回同一份会话记录。
    ...require('./dsh-scope').sanitizeDshStructuredFields(data),
    // 命名 API 账号（core/cli-api-profiles.js）：结构化 ↔ 终端交接、休眠恢复后仍用同一个账号与版本。
    ...require('./cli-api-profiles').metadata(data),
    codeagentPoolLabel: typeof data.codeagentPoolLabel === 'string' ? data.codeagentPoolLabel : null,
    // 公司版：这个会话的模型走哪条线路（proxy 公司模型 / api 自有接口 / local CLI 默认），卡片和标题栏显示。
    companyRoute: ['proxy', 'api', 'local'].includes(data.companyRoute) ? data.companyRoute : null,
    // 经反代的会话走的是 API 网关（部门 API key，2026-11-19）；卡片和标题栏显示「API 网关」。
    ...(data.companyRoute === 'proxy' && data.companyUpstream === 'gateway' ? { companyUpstream: 'gateway' } : {}),
    // 点名的 API 源（R2，core/api-sources.js）：没有这一项的老网关会话 = 默认源，照旧恢复。
    ...(data.companyRoute === 'proxy' && data.companyUpstream === 'gateway' && typeof data.companyGatewayId === 'string' && /^[a-z0-9_]{1,24}$/.test(data.companyGatewayId)
      ? { companyGatewayId: data.companyGatewayId } : {}),
    // 公司模型会话固定用的号（core/company-proxy-account.js）；恢复、分支沿用。
    ...(typeof data.companyProxyAccount === 'string' && /^(?:[a-z0-9]{6,16}|personal)$/.test(data.companyProxyAccount)
      ? { companyProxyAccount: data.companyProxyAccount, companyProxyLabel: typeof data.companyProxyLabel === 'string' ? data.companyProxyLabel : '' } : {}),
    effort: typeof data.effort === 'string' ? data.effort : null,
    contextPct: typeof data.contextPct === 'number' ? data.contextPct : null,
    contextUsed: typeof data.contextUsed === 'number' ? data.contextUsed : null,
    sessionUsage: data.sessionUsage || null,
    contextMax: typeof data.contextMax === 'number' ? data.contextMax : null,
    ...(require('./agent-context-windows').valid(data.contextWindowOverride) ? { contextWindowOverride: data.contextWindowOverride } : {}),
    contextEffectiveMax: typeof data.contextEffectiveMax === 'number' ? data.contextEffectiveMax : null,
    contextEffectiveObservedAt: typeof data.contextEffectiveObservedAt === 'number'
      ? data.contextEffectiveObservedAt
      : null,
    userRenamed: !!data.userRenamed,
    autoTitleGenerated: !!data.autoTitleGenerated,
    branchSourceSessionId: data.branchSourceSessionId || null,
    branchIndex: Number.isInteger(Number(data.branchIndex)) && Number(data.branchIndex) > 0
      ? Number(data.branchIndex)
      : null,
    branchAutoTitlePending: !!data.branchAutoTitlePending,
    purpose: data.purpose || null,
    // Hub 招来的团队成员，恢复后系统提示仍不带组队指路（core/team-guide.js）。Team member flag survives restart.
    ...(data.hubTeamMember ? { hubTeamMember: true } : {}),
    ...(data.hubTeamLead ? { hubTeamLead: true } : {}),
    // 后台功能会话的功能选型（core/feature-agent-choice.js）：恢复后据此判断选型是否变了、要不要换会话。
    ...(typeof data.featureAgent === 'string' && /^[A-Za-z]{1,32}$/.test(data.featureAgent)
      ? { featureAgent: data.featureAgent, featureAgentChoice: typeof data.featureAgentChoice === 'string' ? data.featureAgentChoice.slice(0, 2000) : '' } : {}),
    researchSessionId: data.researchSessionId || null,
    hiddenFromSidebar: !!data.hiddenFromSidebar,
    meetingId: data.meetingId || null,
    ...(data.meetingId && data.groupChatMember === true ? { groupChatMember: true } : {}),
    // 成员详细配置保存过、还没重启生效的启动配置（「立即重启」按当前配置原地重建后清掉）。
    ...(data.launchConfigPending === true ? { launchConfigPending: true } : {}),
    ...require('./pending-member-model').field(data),
    lastMessageTime: typeof data.lastMessageTime === 'number' ? data.lastMessageTime : null,
    lastOutputPreview: typeof data.lastOutputPreview === 'string' ? data.lastOutputPreview : '',
    unreadCount: typeof data.unreadCount === 'number' ? data.unreadCount : 0,
    attentionState: typeof data.attentionState === 'string' ? data.attentionState : null,
    needsUserInput: !!data.needsUserInput,
    replyReady: !!data.replyReady,
    ..._replyTierFields(data, existing),
    waitingReason: typeof data.waitingReason === 'string' ? data.waitingReason : null,
    waitingText: typeof data.waitingText === 'string' ? data.waitingText : null,
    replyReadyText: typeof data.replyReadyText === 'string' ? data.replyReadyText : null,
    runStartedAt: typeof data.runStartedAt === 'number' ? data.runStartedAt : null,
    lastCompletedAt: typeof data.lastCompletedAt === 'number' ? data.lastCompletedAt : null,
    lastRunStartedAt: typeof data.lastRunStartedAt === 'number' ? data.lastRunStartedAt : null,
    lastRunDurationMs: typeof data.lastRunDurationMs === 'number' ? data.lastRunDurationMs : null,
    recentArtifacts: Array.isArray(data.recentArtifacts) ? data.recentArtifacts.slice(-8) : null,
    suspendedAt: typeof data.suspendedAt === 'number' ? data.suspendedAt : null,
    suspendReason: typeof data.suspendReason === 'string' ? data.suspendReason : null,
    connectionIssue: _sanitizeConnectionIssue(data.connectionIssue),
    _connectionIssueAck: _sanitizeConnectionIssueAck(data._connectionIssueAck),
    updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : now,
    savedAt: now,
  };
}

function _tempPath(hubId) {
  return `${sessionFilePath(hubId)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
}

function saveSessionFile(hubId, data, { ownAsyncOk = false } = {}) {
  ensureDir();
  const payload = _buildSessionPayload(hubId, data);
  const tmp = _tempPath(hubId);
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload));
    const res = withTitleBackupWrite(sessionFilePath(hubId), Object.hasOwn(data, 'titleRevision') ? data.titleRevision : payload.titleRevision, () => fs.renameSync(tmp, sessionFilePath(hubId)), { ownAsyncOk, schemaVersion: SCHEMA_VERSION });
    if (!_isRemoved(hubId)) _getStateStore()?.clearDeletedSession?.(hubId);
    return res;
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

// 退出落盘的代次（2026-11-23 复审）：flushAll 开始时加一。代次变了的异步写不再改名发布（返回 SUPERSEDED，调用方不把它当作已保存）；
// 若改名已经发出、晚于退出写才落地，就用退出时写下的内容再同步补写一次。这样即使等满超时，旧快照也盖不掉退出快照。
const SUPERSEDED = Symbol('session-write-superseded');
let _flushGeneration = 0;
// hubId → { text, generation }：最近一次退出落盘写下的内容和那次落盘的代次。不在下一次落盘开始时清空——
// before-quit 与 will-quit 可能连着落盘两次，第二次没写到的会话仍要拿第一次的快照补写（2026-11-23 第三轮复审）。
const _finalTexts = new Map();
async function saveSessionFileAsync(hubId, data) {
  const generation = _flushGeneration;
  await fs.promises.mkdir(sessionsDir(), { recursive: true });
  const payload = _buildSessionPayload(hubId, data, await loadSessionFileAsync(hubId));
  const tmp = _tempPath(hubId);
  let superseded = false;
  try {
    await fs.promises.writeFile(tmp, JSON.stringify(payload));
    const result = await withTitleBackupWriteAsync(sessionFilePath(hubId), Object.hasOwn(data, 'titleRevision') ? data.titleRevision : payload.titleRevision, async () => {
      if (generation !== _flushGeneration) { superseded = true; return SUPERSEDED; }
      // 写的途中会话被删了（删群聊等）：不再改名发布，免得把刚删掉的 sessions/<sid>.json 写回来（负责人 #1109 P1-1）。
      if (_isRemoved(hubId) || _releasedWrites.has(hubId)) { superseded = true; return SUPERSEDED; }
      await fs.promises.rename(tmp, sessionFilePath(hubId));
      _getStateStore()?.clearDeletedSession?.(hubId);
      // 只用比这个写晚开始的那次落盘留下的快照（代次更大），更早的快照可能比这个写还旧。
      const final = _finalTexts.get(hubId);
      if (generation !== _flushGeneration && final && final.generation > generation) {
        try { fs.writeFileSync(sessionFilePath(hubId), final.text); } catch (e) { console.warn(`[session-store] restore final ${hubId} failed:`, e.message); }
      }
    }, { schemaVersion: SCHEMA_VERSION });
    return superseded ? SUPERSEDED : result;
  } finally {
    try { await fs.promises.unlink(tmp); } catch {}
  }
}

// repairFrom（配合 strict）：文件内容坏了时，取一份好的记录（总表或内存里的）来修，见 repairCorruptSessionFile。
function loadSessionFile(hubId, {strict = false, raw = false, repairFrom = null} = {}) {
  try {
    const contents = fs.readFileSync(sessionFilePath(hubId), 'utf-8');
    const obj = parseRecord(contents);
    if (obj.schemaVersion !== SCHEMA_VERSION) {
      if(strict)throw Object.assign(Error('不支持的会话记录版本：' + obj.schemaVersion), { code: 'RECORD_VERSION' });
      console.warn(`[session-store] schema mismatch for ${hubId}: ${obj.schemaVersion}`);
      return null;
    }
    if (typeof obj.updatedAt !== 'number') obj.updatedAt = obj.savedAt || 0;
    // 旧讨论群成员的只读标记（memberReadOnly）E7 起不再读回：群聊成员一律可写（复审 P1-2）。
    if (!raw && 'memberReadOnly' in obj) delete obj.memberReadOnly;
    return raw ? obj : migrateLegacyBranchSessionMeta(obj);
  } catch (e) {
    if (strict && repairFrom && e instanceof SyntaxError) {
      repairCorruptSessionFile(hubId, repairFrom(hubId));
      return loadSessionFile(hubId, { strict, raw });
    }
    if(strict && e.code!=='ENOENT')throw e;
    if (e.code !== 'ENOENT') console.warn(`[session-store] load ${hubId} failed:`, e.message);
    return null;
  }
}

// 单个会话文件内容坏了（断电、蓝屏留下的空文件或半截 JSON）：坏文件改名另存，再把好的那份写回原处（2026-12-30）。
// 没有好的可写时只另存，按「没有这份文件」处理。只影响这一条会话。
function repairCorruptSessionFile(hubId, good) {
  const kept = setAsideCorrupt(sessionFilePath(hubId));
  if (kept && good) saveSessionFile(hubId, good);
  return kept;
}

// loadSessionFile 的异步版本：读盘交给后台线程，解析与校验规则相同（非严格模式）。
async function loadSessionFileAsync(hubId) {
  try {
    const obj = parseRecord(await fs.promises.readFile(sessionFilePath(hubId), 'utf-8'));
    if (obj.schemaVersion !== SCHEMA_VERSION) {
      console.warn(`[session-store] schema mismatch for ${hubId}: ${obj.schemaVersion}`);
      return null;
    }
    if (typeof obj.updatedAt !== 'number') obj.updatedAt = obj.savedAt || 0;
    return migrateLegacyBranchSessionMeta(obj);
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`[session-store] load ${hubId} failed:`, e.message);
    return null;
  }
}

function listSessionFiles() {
  try {
    return fs.readdirSync(sessionsDir())
      .filter(f => f.endsWith('.json') && !f.endsWith('.tmp'))
      .map(f => f.slice(0, -5));
  } catch { return []; }
}

// onCorrupt(id)：内容坏了的文件逐个告诉调用方（启动自愈用总表里的那条修）。
function listSessionFilesWithData({ onCorrupt } = {}) {
  const out = [];
  for (const id of listSessionFiles()) {
    try {
      const data = loadSessionFile(id, { strict: true });
      if (data) out.push(data);
    } catch (e) {
      console.warn(`[session-store] load ${id} failed:`, e.message);
      if (e instanceof SyntaxError) onCorrupt?.(id);
    }
  }
  return out;
}

function deleteSessionFile(hubId) {
  _activityHighWater.delete(hubId);
  const file = sessionFilePath(hubId);
  for (let left = 60; ; left -= 15) {
    try { fs.unlinkSync(file); return; }
    catch (e) {
      if (e.code === 'ENOENT') return;
      if (isBusy(e) && left > 0) { sleepSync(Math.min(15, left)); continue; }
      _getStateStore()?.recordDeletedSession?.(hubId);
      console.warn(`[session-store] delete ${hubId} failed:`, e.message);
      return;
    }
  }
}

const _dirty = new Map();
const _timers = new Map();
const _writeChains = new Map();
const _releasedWrites = new Set();

function _isRemoved(hubId) {
  const ss = _getStateStore();
  return !!(ss && typeof ss.isMarkedRemovedSession === 'function' && ss.isMarkedRemovedSession(hubId));
}

function withWriteLock(hubId, write) {
  const previous = _writeChains.get(hubId) || Promise.resolve();
  const task = previous.then(write);
  const tracked = task
    .catch(error => console.warn(`[session-store] async flush ${hubId} failed:`, error.message))
    .finally(() => {
      if (_writeChains.get(hubId) === tracked) _writeChains.delete(hubId);
    });
  _writeChains.set(hubId, tracked);
  return task;
}
function _enqueueWrite(hubId, snap, { strict = false } = {}) {
  const task = withWriteLock(hubId, async () => {
    if (_isRemoved(hubId) || _releasedWrites.has(hubId)) return;
    // 被退出落盘取代的写不算保存成功，待写保留给退出写。
    if (await saveSessionFileAsync(hubId, snap) === SUPERSEDED) return;
    if (_dirty.get(hubId) === snap) _dirty.delete(hubId);
  });
  return strict ? task : task.catch(() => {});
}

function markDirty(hubId, data) {
  if (!hubId) return;
  if (_releasedWrites.has(hubId)) return;
  // 2026-05-07 多方审查 fix：被标记 removed 的 sid 不再 markDirty——renderer 防抖
  //   窗口里的 stale list 不应复活已删条目。
  if (_isRemoved(hubId)) return;
  data = preserveActivity(hubId, data);
  _dirty.set(hubId, data);
  if (_timers.has(hubId)) clearTimeout(_timers.get(hubId));
  const t = setTimeout(() => {
    // 再检查一次 — timer 触发时 removed 状态可能已经变更
    if (_isRemoved(hubId)) {
      _dirty.delete(hubId);
      _timers.delete(hubId);
      return;
    }
    const snap = _dirty.get(hubId);
    if (snap) void _enqueueWrite(hubId, snap);
    _timers.delete(hubId);
  }, DEBOUNCE_MS);
  t.unref?.();
  _timers.set(hubId, t);
}

// Sync write — for codex/gemini sid 这类一旦确定不能丢的关键字段。
// 仍然保留 markDirty 的 pending 数据：本调用立即落盘，未触发的 debounce 取消。
function markDirtySync(hubId, data) {
  if (!hubId) return;
  if (_releasedWrites.has(hubId)) return;
  if (_isRemoved(hubId)) return;
  if (_timers.has(hubId)) { clearTimeout(_timers.get(hubId)); _timers.delete(hubId); }
  _dirty.delete(hubId);
  try { saveSessionFile(hubId, data); }
  catch (e) { console.warn(`[session-store] sync flush ${hubId} failed:`, e.message); }
}

function markDirtyImmediate(hubId, data) {
  if (!hubId || _isRemoved(hubId) || _releasedWrites.has(hubId)) return Promise.resolve();
  data = preserveActivity(hubId, data);
  if (_timers.has(hubId)) { clearTimeout(_timers.get(hubId)); _timers.delete(hubId); }
  _dirty.set(hubId, data);
  return _enqueueWrite(hubId, data);
}

// 退出时落盘：先等在途的异步写结束（最多 FLUSH_WAIT_MS），再同步写最新快照，避免较旧的异步写在退出写之后改名、
// 把文件改回旧内容（2026-11-23 审查）。写失败的条目留在 _dirty 里，不当作已保存。
// 没有在途写时整个过程同步完成，老调用方不 await 也照旧。
const FLUSH_WAIT_MS = 3000;
function _flushDirtySync() {
  const failed = [];
  for (const [id, snap] of [..._dirty]) {
    if (_isRemoved(id)) { _dirty.delete(id); continue; }  // 退出时也别复活已删条目
    try {
      // 代次已加一，本进程在途的异步写都已作废：它们拿着的标题锁不必等。
      saveSessionFile(id, snap, { ownAsyncOk: true });
      try { _finalTexts.set(id, { text: fs.readFileSync(sessionFilePath(id), 'utf-8'), generation: _flushGeneration }); } catch { /* 读不到就不做补写 */ }
      if (_dirty.get(id) === snap) _dirty.delete(id);
    }
    catch (e) { failed.push(e); console.warn(`[session-store] flushAll ${id} failed:`, e.message); }
  }
  return failed;
}
// strict：有没写成的就在全部试完后报错（退出收尾要如实知道）。
function flushAll({ strict = false } = {}) {
  const settle = failed => {
    if (strict && failed.length) throw new Error(`${failed.length} 个会话没能保存：${failed[0].message}`);
  };
  for (const [, t] of _timers) clearTimeout(t);
  _timers.clear();
  _flushGeneration += 1;
  if (!_writeChains.size) {
    const failed = _flushDirtySync();
    return strict ? Promise.resolve(failed).then(settle) : Promise.resolve();
  }
  let timer;
  const waited = Promise.race([
    Promise.allSettled([..._writeChains.values()]),
    new Promise(resolve => { timer = setTimeout(resolve, FLUSH_WAIT_MS); }),
  ]).finally(() => clearTimeout(timer));
  return waited.then(() => settle(_flushDirtySync()));
}

// Confirmation boundary: wait behind older writes and propagate actual I/O
// failures. Failed snapshots remain dirty so an unchanged retry writes again.
async function flushPending() {
  for (const timer of _timers.values()) clearTimeout(timer);
  _timers.clear();
  await Promise.all([..._dirty].map(([id, snap]) => _enqueueWrite(id, snap, { strict: true })));
}

function cancelDirty(hubId) {
  if (_timers.has(hubId)) {
    clearTimeout(_timers.get(hubId));
    _timers.delete(hubId);
  }
  _dirty.delete(hubId);
}

// 删群聊收进「最近删除」前，把这一条的写入落定（负责人 #1099 P1-4、#1109 P1-1）：
// 先等在途的异步写（它拿着标题备份锁，同步写去抢会把主线程自己锁住），再把还在防抖里的最新内容写盘。
async function flushDirty(hubId) {
  if (!hubId) return false;
  while (_writeChains.has(hubId)) await _writeChains.get(hubId);
  if (!_dirty.has(hubId) || _isRemoved(hubId) || _releasedWrites.has(hubId)) return false;
  if (_timers.has(hubId)) { clearTimeout(_timers.get(hubId)); _timers.delete(hubId); }
  await _enqueueWrite(hubId, _dirty.get(hubId), { strict: true });
  return true;
}
// 同步兜底：有在途异步写时不抢锁（交给上面的异步版），写成了才清掉待写。没写的返回 false。
function flushDirtySync(hubId) {
  if (!hubId || !_dirty.has(hubId) || _isRemoved(hubId) || _releasedWrites.has(hubId) || _writeChains.has(hubId)) return false;
  if (_timers.has(hubId)) { clearTimeout(_timers.get(hubId)); _timers.delete(hubId); }
  const data = _dirty.get(hubId);
  saveSessionFile(hubId, data);
  if (_dirty.get(hubId) === data) _dirty.delete(hubId);
  return true;
}

async function flushSessionForRelease(hubId, data) {
  _releasedWrites.add(hubId);
  cancelDirty(hubId);
  // An older asynchronous rename must finish before the final authoritative
  // snapshot is written and another Hub is allowed to resume.
  while (_writeChains.has(hubId)) await _writeChains.get(hubId);
  cancelDirty(hubId);
  if (!_isRemoved(hubId)) {
    const snap = { ...data, updatedAt: Date.now() };
    try { saveSessionFile(hubId, snap); }
    catch (error) { _dirty.set(hubId, snap); throw error; }
  }
}

module.exports = {
  resumeSessionWrites: hubId => {
    _releasedWrites.delete(hubId);
    _activityHighWater.delete(hubId);
  },
  flushSessionForRelease,
  flushDirty,
  // 这条会话有没有在途的异步写（它拿着标题备份锁；同步写去抢会把主线程自己锁住）。
  hasPendingWrite: hubId => _writeChains.has(hubId),
  flushDirtySync,
  saveSessionFile,
  loadSessionFile,
  repairCorruptSessionFile,
  listSessionFiles,
  listSessionFilesWithData,
  deleteSessionFile,
  markDirty,
  markDirtyImmediate,
  markDirtySync,
  cancelDirty,
  flushAll,
  flushPending,
  withWriteLock,
  SCHEMA_VERSION,
  DEBOUNCE_MS,
};
