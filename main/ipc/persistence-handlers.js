'use strict';

const { isDeepStrictEqual } = require('node:util');

// 注意：memoryLinkWarning **故意不在这个名单里**。这里的语义是「新会话缺该字段就继承旧值」，
// 而 memory link 每次 spawn 都会重新检测——放进来会让警告一旦出现就永久粘住，修好了也删不掉
// （cwdFellBackFrom 能放是因为 healPersistedCwds 里有显式 delete 清除路径，它没有）。
const RESUME_META_FIELDS = [
  'nativeConfig',
  'cwdFellBackFrom',
  'transcriptPath',
  'codexSid',
  'acpSid',
  'codeagentRunMode',
  // 卡片改回终端的原因（C30）：渲染层漏带时继承上一次；回到卡片时由主进程权威覆盖与 session-store 清掉。
  'codeagentServeFallbackReason',
  'codeagentLiteFeature',
  'codeagentMemberCard',
  'meetingLane',
  'memberReadOnly',
  'memberMcpScope',
  'memberMcpRoots',
  'codeagentRemote',
  'featureAgent',
  'featureAgentChoice',
  'cardRunMode',
  'cardScope',
  // DSH 结构化会话（core/dsh-scope.js）：家目录范围与终端事件日志。
  'dshScope',
  'dshTerminalLog',
  'groupChatMember',
  'cardFallback',
  ...require('../../core/channel/persist-fields').CHANNEL_FIELDS,
  'acpProfileId',
  'acpCapabilities',
  'runtimeBackend',
  'nativeRuntime',
  'codexApprovalPolicy',
  'codexSandbox',
  'codexSessionsRoot',
  'codexAllowMtimeFallback',
  'codexProfile',
  'claudeProfile',
  'claudeProfileLabel',
  'claudeConfigDir',
  'codexProfileLabel',
  'mcpProfile',
  'fastMode',
  'autonomous',
  'permissionMode',
  'workspaceGuard',
  'visitorAccess',
  'visitorFp',
  'codexSpeedTier',
  'taskMode', 'nativeCodeAgent',
  // 精简「不加载外接工具」（2026-12-13）：休眠恢复、重启都带回，不悄悄变回带工具的后台。
  'codeagentTools',
  'geminiChatId',
  'antigravityProfile',
  'antigravityProfileLabel',
  'antigravityProfileHome',
  'geminiProjectHash',
  'geminiProjectRoot',
  'kimiSid',
  'kimiSessionDir',
  'currentModel',
  'fixedModel',
  'modelPinSource',
  'modelChange',
  'codeagentUserModel',
  'codeagentModelPick',
  'codeagentModelProvider',
  'codeagentModelProviderLabel',
  'codeagentModelMenuLabel',
  'codeagentRouteModel',
  // 否则休眠 / 重启后显示名和侧栏图标退回占位或清单第一项（2026-10-18 用户反馈 v2.1.11）。
  'codeagentActualModel',
  // 后台 /model 换代但对不回清单时的记录（core/codeagent-models.js observeModel）：恢复会话据此改用 CodeAgent 默认模型。
  'codeagentBackendSwitch',
  'codeagentRequestedModel',
  'codeagentLaunchModel',
  'codeagentForkSourceSessionId',
  'codeagentPrefixFork',
  'codeagentPoolAccount',
  'codeagentPoolLabel',
  'companyProxyAccount',
  'companyProxyLabel',
  'companyUpstream',
  'companyGatewayId',
  // 线路与命名 API 账号（R3）：界面存档缺字段时继承旧值，交接、恢复不退回默认线路。
  'companyRoute',
  'cliApiProfileId',
  'cliApiProfileLabel',
  'cliApiRevision',
  'effort',
  'contextPct',
  'contextUsed',
  'sessionUsage',
  'contextMax',
  'contextWindowOverride',
  'contextEffectiveMax',
  'contextEffectiveObservedAt',
  'lastCompletedAt',
  'lastRunStartedAt',
  'lastRunDurationMs',
  'recentArtifacts',
  'userRenamed',
  'autoTitleGenerated',
  'branchSourceSessionId',
  'branchIndex',
  'branchAutoTitlePending',
  'purpose',
  // Hub 招来的团队成员：恢复后系统提示仍不带组队指路（core/team-guide.js）。
  'hubTeamMember',
  'hubTeamLead',
  'researchSessionId',
  'hiddenFromSidebar',
  'completionNotificationEnabled',
  'bottomed',
  // 已读异常与通知已读同义：renderer reload / Hub restart 后也不能重新播报
  // 同一条历史断连；真正的新失败由 transcript occurrenceId 重新升起。
  '_connectionIssueAck',
];
const { CHANNEL_FIELDS } = require('../../core/channel/persist-fields');
const PTY_CLEARED_FIELDS = new Set(['runtimeBackend', 'nativeRuntime', 'nativeConfig']);

function withoutVolatileTimestamps(entity) {
  if (!entity || typeof entity !== 'object') return entity;
  const { updatedAt: _updatedAt, savedAt: _savedAt, ...stable } = entity;
  return stable;
}

// Every persist round compares all 1400+ kept sessions. Most of them are
// shallow copies of the previous record (closed sessions without UI edits), so
// first check whether every field still holds the very same value; only fall
// back to the deep comparison when something was actually replaced.
function sameFieldValues(left, right) {
  if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;
  if (Object.getOwnPropertySymbols(left).length || Object.getOwnPropertySymbols(right).length) return false;
  let count = 0;
  for (const key of Object.keys(left)) {
    if (key === 'updatedAt' || key === 'savedAt') continue;
    if (!Object.prototype.hasOwnProperty.call(right, key) || !Object.is(left[key], right[key])) return false;
    count += 1;
  }
  for (const key of Object.keys(right)) {
    if (key !== 'updatedAt' && key !== 'savedAt') count -= 1;
  }
  return count === 0;
}

function persistentEntityEquals(left, right) {
  if (!left || !right) return left === right;
  if (typeof left === 'object' && typeof right === 'object' && sameFieldValues(left, right)) return true;
  return isDeepStrictEqual(
    withoutVolatileTimestamps(left),
    withoutVolatileTimestamps(right),
  );
}

function mergeResumeMetaFields(list, previousSessions) {
  const oldByHubId = new Map((previousSessions || []).map(s => [s.hubId, s]));
  for (const newSession of list || []) {
    if (!newSession || !newSession.hubId) continue;
    const oldSession = oldByHubId.get(newSession.hubId);
    if (!oldSession) continue;
    // PTY 会话故意把原生后端与快照置空（isCodexSession 靠它们区分）。原生时代的
    // 会话在 PTY 里恢复后若继承旧值，落盘记录会仍是原生后端，重启后被当成原生会话。
    const ptyOwned = newSession.agentRuntime === 'pty';
    // 界面自动保存带来的 false / 空值不覆盖（主进程另有权威覆盖）。
    const structured = newSession.channelPrimary === 'structured' || oldSession.channelPrimary === 'structured';
    if (structured) {
      for (const field of CHANNEL_FIELDS) {
        if ((newSession[field] == null || newSession[field] === false) && oldSession[field] != null) newSession[field] = oldSession[field];
      }
    }
    for (const field of RESUME_META_FIELDS) {
      if (ptyOwned && PTY_CLEARED_FIELDS.has(field) && !(structured && field === 'nativeConfig')) continue;
      if (field === 'userRenamed' && oldSession.userRenamed === true) {
        newSession.userRenamed = true;
        continue;
      }
      if (newSession[field] == null && oldSession[field] != null) {
        newSession[field] = oldSession[field];
      }
    }
  }
  return list;
}

function buildMeetingsForState(meetingList, meetingManager) {
  if (!Array.isArray(meetingList)) {
    const all = meetingManager.getAllMeetingsForPersist ? meetingManager.getAllMeetingsForPersist() : meetingManager.getAllMeetings();
    return all.filter(m => !(m.creationPending && !m.subSessions?.length));
  }
  return meetingList.filter(item => {
    const authoritative = item?.id && meetingManager.getMeeting(item.id);
    const meeting = authoritative || item;
    return !(meeting?.creationPending && !meeting.subSessions?.length);
  }).map(rendererMeeting => {
    if (!rendererMeeting || !rendererMeeting.id) return rendererMeeting;
    const authoritative = meetingManager.getMeeting(rendererMeeting.id);
    if (!authoritative) return rendererMeeting;
    const rawCorrupt = meetingManager.getPersistedRawFields?.(rendererMeeting.id) || null;
    const { sceneHint: _rendererSceneHint, ...rendererFields } = rendererMeeting;
    return {
      ...rendererFields,
      // Renames are acknowledged by MeetingRoomManager. An older queued
      // renderer snapshot must not roll the name/protection back afterwards.
      title: rawCorrupt && 'title' in rawCorrupt
        ? rawCorrupt.title
        : (typeof authoritative.title === 'string' ? authoritative.title : rendererMeeting.title),
      ...(rawCorrupt && 'subSessions' in rawCorrupt ? { subSessions: rawCorrupt.subSessions } : {}),
      titleRevision: Number(authoritative.titleRevision) || 0,
      scene: rendererMeeting.scene || authoritative.scene,
      ...require('../../core/group-scene-hint').sceneHintFields(authoritative.sceneHint),
      mode: rendererMeeting.mode || authoritative.mode,
      groupChat: typeof rendererMeeting.groupChat === 'boolean'
        ? rendererMeeting.groupChat
        : !!authoritative.groupChat,
      groupMode: rendererMeeting.groupMode || authoritative.groupMode || 'deliberation',
      groupRecentRawN: Number.isInteger(rendererMeeting.groupRecentRawN)
        ? rendererMeeting.groupRecentRawN
        : (Number.isInteger(authoritative.groupRecentRawN) ? authoritative.groupRecentRawN : 5),
      userRenamed: typeof authoritative.userRenamed === 'boolean' ? authoritative.userRenamed : !!rendererMeeting.userRenamed,
      autoTitlePending: typeof authoritative.autoTitlePending === 'boolean' ? authoritative.autoTitlePending : !!rendererMeeting.autoTitlePending,
      autoTitleGenerated: typeof authoritative.autoTitleGenerated === 'boolean' ? authoritative.autoTitleGenerated : !!rendererMeeting.autoTitleGenerated,
      completionNotificationEnabled: typeof rendererMeeting.completionNotificationEnabled === 'boolean'
        ? rendererMeeting.completionNotificationEnabled
        : !!authoritative.completionNotificationEnabled,
      bottomed: typeof rendererMeeting.bottomed === 'boolean'
        ? rendererMeeting.bottomed
        : !!authoritative.bottomed,
      lastCompletedAt: typeof rendererMeeting.lastCompletedAt === 'number'
        ? rendererMeeting.lastCompletedAt
        : (typeof authoritative.lastCompletedAt === 'number' ? authoritative.lastCompletedAt : null),
      participants: Array.isArray(rendererMeeting.participants)
        ? rendererMeeting.participants
        : (Array.isArray(authoritative.participants) ? authoritative.participants : null),
      // 成员规格以主进程为准（改规格、放开可写、删人都在主进程改）：渲染层旧快照抢在 meeting-updated 之前存盘时不能盖回去（复核 d6be230b3 P0-3③）。
      slotSpecs: Array.isArray(authoritative.slotSpecs)
        ? authoritative.slotSpecs
        : (Array.isArray(rendererMeeting.slotSpecs) ? rendererMeeting.slotSpecs : null),
      covenantText: (typeof rendererMeeting.covenantText === 'string' && rendererMeeting.covenantText)
        ? rendererMeeting.covenantText
        : (authoritative.covenantText || ''),
      // 串行工作流配置（2026-06-17 maintainer）：state.json 是 boot 恢复源，必须带上；
      //   优先 renderer 值，兜底后端权威（update-meeting 已写入 authoritative）
      serialWorkflow: (rendererMeeting.serialWorkflow && typeof rendererMeeting.serialWorkflow === 'object')
        ? rendererMeeting.serialWorkflow
        : (authoritative.serialWorkflow || null),
      // 编排身份由主进程权威维护（成员由编排员动态加入），先取主进程值。
      orchestration: authoritative.orchestration || rendererMeeting.orchestration || null,
      // 群级「回答来源」由主进程权威维护（meeting:set-answer-source 写入）；渲染层快照不带或较旧时不能把它冲成空。
      answerSource: 'answerSource' in authoritative ? (authoritative.answerSource ?? null) : (rendererMeeting.answerSource ?? null),
      memberPermissionMode: 'memberPermissionMode' in authoritative
        ? (authoritative.memberPermissionMode ?? null)
        : (rendererMeeting.memberPermissionMode ?? null),
      // 群级「回答模式」与「接力顺序」（2027-01-02）：优先取主进程值，渲染层旧快照不覆盖。
      replyMode: 'replyMode' in authoritative ? authoritative.replyMode : (rendererMeeting.replyMode || 'parallel'),
      relayOrder: 'relayOrder' in authoritative ? (authoritative.relayOrder ?? null) : (rendererMeeting.relayOrder ?? null),
    };
  });
}

// 线路、命名 API 账号、DSH 家目录范围由主进程决定：界面存档里的旧值或缺值不覆盖主进程的权威值。
function routeMetadata(authoritative) {
  return {
    ...require('../../core/dsh-scope').sanitizeDshStructuredFields(authoritative),
    ...require('../../core/cli-api-profiles').metadata(authoritative),
    ...(['proxy', 'api', 'local'].includes(authoritative.companyRoute) ? { companyRoute: authoritative.companyRoute } : {}),
    ...(authoritative.companyUpstream === 'gateway' ? { companyUpstream: 'gateway' } : {}),
    ...(authoritative.companyGatewayId ? { companyGatewayId: authoritative.companyGatewayId } : {}),
  };
}

// 群聊成员的启动配置（权限、目录限制、思考强度、MCP、快速模式、速度档、DeepSeek 接入）：界面快照里的旧值、
// 从上次落盘继承来的旧值都不覆盖主进程。目录限制没开时显式写 false（落盘为空），旧的 true 不会被继承回来。
const MEMBER_LAUNCH_FIELDS = Object.freeze(['permissionMode', 'effort', 'mcpProfile', 'fastMode', 'codexSpeedTier', 'deepseekRoute']);
function memberLaunchMetadata(authoritative) {
  const out = { workspaceGuard: authoritative.workspaceGuard === true };
  for (const key of MEMBER_LAUNCH_FIELDS) if (Object.prototype.hasOwnProperty.call(authoritative, key)) out[key] = authoritative[key] ?? null;
  return out;
}

function handlePersistSessions(list, meetingList, deps, { deferStateSave = false } = {}) {
  if (!Array.isArray(list)) return false;

  const {
    getImmersiveByMeeting,
    getLastPersistedMeetingIds,
    getLastPersistedMeetings = () => [],
    getLastPersistedSessionIds,
    getLastPersistedSessions,
    meetingManager,
    meetingStore,
    sessionStore,
    setLastPersistedMeetingIds,
    setLastPersistedMeetings = () => {},
    setLastPersistedSessionIds,
    setLastPersistedSessions,
    stateStore,
  } = deps;

  // Guard (#3560): refuse empty or incomplete renderer snapshots that suddenly drop
  // multiple previously persisted sessions without explicit main-process deletion records
  // (e.g. renderer hydration incomplete). Normal single-session deletes and explicit
  // single/batch deletes (marked via delete-session / close-meeting) continue normally.
  const lastIds = getLastPersistedSessionIds();
  if (lastIds && lastIds.size >= 2) {
    const incomingIds = new Set(list.map(session => session && session.hubId).filter(Boolean));
    const restoredGuardEarly = require('../../core/meeting-trash.js').isRestored;
    const isExplicitlyDeleted = id => !!(deps.sessionManager?.isSessionDeleted?.(id) || deps.sessionManager?.isSessionClosed?.(id));
    const unexpectedMissing = [];
    for (const oldId of lastIds) {
      if (!incomingIds.has(oldId) && !restoredGuardEarly(oldId) && !isExplicitlyDeleted(oldId)) {
        unexpectedMissing.push(oldId);
      }
    }
    if ((list.length === 0 && unexpectedMissing.length >= 1) || unexpectedMissing.length >= 2) {
      console.warn(
        `[persist-sessions] refused incomplete session snapshot (incoming ${list.length}, last persisted ${lastIds.size}, unexpected missing ${unexpectedMissing.length}), no records removed`,
      );
      return false;
    }
  }

  const previousSessions = getLastPersistedSessions();
  const sharedViewerIds = new Set();
  const previousSessionsById = new Map(
    (previousSessions || []).filter(Boolean).map(session => [session.hubId, session]),
  );
  // User names are main-owned. Renderer autosave only supplies navigation,
  // runtime and draft metadata; a delayed window snapshot cannot rename.
  const { titleMetadata } = require('../../core/title-metadata');
  list = list.map(row => {
    const authoritative = deps.sessionManager?.getSession(row?.hubId) || previousSessionsById.get(row?.hubId);
    return authoritative ? { ...row, ...titleMetadata(authoritative), ...routeMetadata(authoritative) } : row;
  });
  // Closed copies in another Hub are navigation entries, not writers.
  // Keep unchanged entries without disk polling. Explicit edits and resume read
  // the current file under ownership protection instead of rewriting snapshots.
  const owners = deps.sessionManager?._openOwners?.();
  const uiFields = ['title','userRenamed','pinned','bottomed','completionNotificationEnabled','_connectionIssueAck'];
  const uiSnapshots = deps.sessionManager ? (deps.sessionManager._persistedUiInputs ||= new Map()) : new Map();
  let closedMetadataChanges = 0;
  // 单个会话文件读不出来不能拖垮整次保存（2026-12-30）：内容坏了，另存后用上次存的那条写回；
  // 读到更高版本写的记录，跳过这一条、不改它的文件；自动保存时文件暂时被占用，也只跳过这一条，下次再试。
  // 显式保存（重启前）遇到占用照旧报错，由界面提示。返回 null 表示这一条先跳过。
  const readSaved = id => {
    try { return { row: sessionStore.loadSessionFile(id, { strict: true, repairFrom: key => previousSessionsById.get(key) }) }; }
    catch (error) {
      if (error.code !== 'RECORD_VERSION' && deferStateSave) throw error;
      console.warn(`[persist-sessions] 会话 ${id} 的文件这次读不出，先跳过这一条：`, error.message);
      return null;
    }
  };

  if (owners) list = list.map(session => {
    if (!session?.hubId || deps.sessionManager.getSession(session.hubId)) return session;
    const lastInput = uiSnapshots.get(session.hubId) || previousSessionsById.get(session.hubId) || {};
    const edits = {};
    for (const field of uiFields) if (Object.hasOwn(session,field) && !isDeepStrictEqual(session[field],lastInput[field])) edits[field]=session[field];
    const accept = value => {uiSnapshots.set(session.hubId, Object.fromEntries(uiFields.map(field=>[field,session[field]])));return value;};
    const previous = previousSessionsById.get(session.hubId);
    if (previous && !Object.keys(edits).length) {
      sharedViewerIds.add(session.hubId);
      return accept({ ...previous });
    }
    const owner = owners.owner(session.hubId);
    const read = readSaved(session.hubId);
    if (!read) {
      sharedViewerIds.add(session.hubId);
      return previous ? { ...previous } : session; // 不记进 uiSnapshots：这次的界面改动下次保存再试
    }
    const saved = read.row;
    if (owner && owner.pid !== process.pid) {
      sharedViewerIds.add(session.hubId);
      return accept(saved || session);
    }
    if (!saved) return accept(session);
    sharedViewerIds.add(session.hubId);
    if (!Object.keys(edits).length) return accept(saved);
    return owners.editClosed(session.hubId, () => {
      const latest=sessionStore.loadSessionFile(session.hubId,{strict:true}) || saved;
      const next={...latest,...edits,updatedAt:Date.now()};
      sessionStore.saveSessionFile(session.hubId,next);
      closedMetadataChanges++;
      return accept(next);
    });
  });
  mergeResumeMetaFields(list, previousSessions);
  // E7（2026-12-11）：群聊不再有只读的讨论群，旧讨论群成员残留的只读标记不再写回 state.json（复审 P1-2）。
  for (const session of list) if (session && 'memberReadOnly' in session) delete session.memberReadOnly;
  // Only ids and member lists are needed; avoid cloning every meeting (timelines,
  // workflows) on each persist round.
  require('../../core/session-meeting-membership.js').restoreMissingMeetingIds(
    list, meetingManager.getMeetingMemberships?.() || meetingManager.getAllMeetings?.() || []);
  for (const session of list) {
    const live = deps.getLiveSession?.(session.hubId);
    // Renderer persistence can race the latest usage event. The main-process
    // snapshot owns accounting; never replace it with an older renderer copy.
    const authoritativeUsage = live?.sessionUsage || previousSessionsById.get(session.hubId)?.sessionUsage;
    if (authoritativeUsage) session.sessionUsage = authoritativeUsage;
    // During account restart the chip deliberately keeps the previous label.
    // A renderer autosave must not move the actual writer back to that account.
    if (live?.antigravityProfile) {
      Object.assign(session, {antigravityProfile:live.antigravityProfile,
        antigravityProfileLabel:live.antigravityProfileLabel,antigravityProfileHome:live.antigravityProfileHome});
    }
    if (live?.codexProfile) {
      Object.assign(session, require('../../core/session-capabilities').codexSessionAccountMeta(live), {
        codexProfile:live.codexProfile,codexProfileLabel:live.codexProfileLabel,
        codexSid:live.codexSid,codexSessionsRoot:live.codexSessionsRoot,
        transcriptPath:live.transcriptPath,
      });
    }
    if (live && ['codex-app-server','acp'].includes(live.runtimeBackend)) {
      session.runtimeBackend = live.runtimeBackend;
      session.nativeRuntime = require('../../core/codex-native-runtime.js').persistNativeRuntime(live);
      session.codexSid = live.codexSid;
      session.codexApprovalPolicy = live.codexApprovalPolicy;
      session.codexSandbox = live.codexSandbox;
      if(live.runtimeBackend==='acp') {
        session.acpSid=live.acpSid;session.acpProfileId=live.acpProfileId;session.acpCapabilities=live.acpCapabilities;
      }
      if (live.codexSharedControl?.role === 'viewer') sharedViewerIds.add(session.hubId);
    }
  }

  const nowTs = Date.now();
  let changedSessions = closedMetadataChanges;
  let changedMeetings = 0;
  let removedEntities = 0;

  const newSessionIds = new Set(list.map(session => session && session.hubId).filter(Boolean));
  const restoredGuard = require('../../core/meeting-trash.js').isRestored;
  for (const oldId of getLastPersistedSessionIds()) {
    if (!newSessionIds.has(oldId)) {
      // 刚从「最近删除」恢复、等重启出现的成员：界面迟到的快照里没有它，不是要删（负责人 #1099 P0-2）。
      if (restoredGuard(oldId)) continue;
      const remove = () => {
        stateStore.markRemovedSession(oldId);
        sessionStore.deleteSessionFile(oldId);
        sessionStore.cancelDirty(oldId);
        removedEntities += 1;
      };
      try {
        if (owners) owners.editSessions([oldId], remove, { allowOwn: true });
        else remove();
      } catch (error) {
        if (error.code !== 'SESSION_OCCUPIED') throw error;
        const saved = readSaved(oldId)?.row || previousSessionsById.get(oldId);
        sharedViewerIds.add(oldId);
        if (saved) { list.push(saved); newSessionIds.add(oldId); }
      }
    }
  }
  setLastPersistedSessionIds(newSessionIds);

  for (const session of list) {
    if (!session || !session.hubId) continue;
    const authoritative = deps.sessionManager?.getSession(session.hubId);
    Object.assign(session, require('../../core/session-model-pin').modelPinFields(authoritative || {}));
    // A queued renderer snapshot can predate a completed mode switch.
    const source = authoritative || previousSessionsById.get(session.hubId);
    if (source?.kind === 'powershell' && source.nativeCodeAgent === true) session.nativeCodeAgent = true;
    else delete session.nativeCodeAgent;
    if (authoritative?.taskMode && require('../../core/task-mode').modeFor(authoritative)) session.taskMode = authoritative.taskMode;
    if (['none', 'all'].includes(authoritative?.codeagentTools)) session.codeagentTools = authoritative.codeagentTools;
    if (authoritative?.runtimeBackend === 'claude-stream-json') {
      session.runtimeBackend = authoritative.runtimeBackend;
      session.nativeRuntime = authoritative.nativeRuntime;
      session.nativeConfig = authoritative.nativeConfig;
      session.ccSessionId = authoritative.ccSessionId;
    }
    // 接入方式只在主进程确定（缺 Key 不换线），渲染层漏带时以主进程为准。
    if (authoritative?.deepseekRoute && !session.deepseekRoute) session.deepseekRoute = authoritative.deepseekRoute;
    if (typeof authoritative?.codeagentModelPick === 'boolean') session.codeagentModelPick = authoritative.codeagentModelPick;
    const route = require('../../core/codeagent-model-choice').routeFields(authoritative);
    // CodeAgent 线路以主进程为准：主进程已清空（模型被换掉、线路随旧模型作废，#2998）时，
    // 界面存档或上次落盘带来的旧线路一并去掉，不让「新模型 + 旧线路」在存档合并里复活（审查 P1）。
    if (authoritative && require('../../core/ai-kinds').isCodeAgentKind(authoritative.kind) && !Object.keys(route).length) {
      delete session.codeagentModelProvider; delete session.codeagentModelProviderLabel; delete session.codeagentModelMenuLabel;
    } else Object.assign(session, route);
    if (authoritative?.codeagentForkSourceSessionId) session.codeagentForkSourceSessionId = authoritative.codeagentForkSourceSessionId;
    if (authoritative?.codeagentPrefixFork) session.codeagentPrefixFork = authoritative.codeagentPrefixFork;
    if (authoritative?.codeagentRouteModel) session.codeagentRouteModel = authoritative.codeagentRouteModel;
    // 终端接管中（runtimeBackend 为空）也保留 nativeConfig 与 DSH 会话目录。普通会话不走这里。
    if (authoritative?.channelPrimary === 'structured') {
      for (const key of require('../../core/channel/persist-fields').CHANNEL_FIELDS) session[key] = authoritative[key] ?? null;
      if (authoritative.nativeConfig) session.nativeConfig = authoritative.nativeConfig;
      if (authoritative.cardScope) session.cardScope = authoritative.cardScope;
    }
    // 运行方式、Lite 标记与功能选型以主进程为准（渲染层漏带时 Hub 重启后会被当成 PTY 会话或选型已变）。
    if (authoritative?.codeagentRunMode === 'serve') session.codeagentRunMode = 'serve';
    // 主进程已改回终端：渲染层带来的旧 serve（收到 session-created 之前的快照、或从上一次落盘继承）不落盘（复审 r2 P1-3）。
    else if (authoritative?.codeagentRunMode === 'pty') { session.codeagentRunMode = 'pty'; delete session.codeagentLiteFeature; }
    // 卡片改回终端的原因（C30）：以主进程为准；主进程那边已是卡片或没有原因时不落盘渲染层残留（审查 r1 P1-2a）。
    if (authoritative?.codeagentServeFallbackReason && authoritative.codeagentRunMode !== 'serve') session.codeagentServeFallbackReason = String(authoritative.codeagentServeFallbackReason).slice(0, 300);
    else if (authoritative) delete session.codeagentServeFallbackReason;
    if (authoritative?.codeagentLiteFeature === true) session.codeagentLiteFeature = true;
    // 会议伴侣卡片标记只在主进程定：渲染层漏带时以主进程为准；主进程已没有（改回终端）时不落渲染层残留的。
    if (authoritative?.meetingLane) session.meetingLane = authoritative.meetingLane;
    else if (authoritative) delete session.meetingLane;
    if (authoritative?.codeagentMemberCard === true) session.codeagentMemberCard = true;
    else if (authoritative) delete session.codeagentMemberCard; // 主进程那边已不是卡片成员（改回终端等）：渲染层残留的标记不落盘（AG P1-7）
    // 旧讨论群的只读标记 E7 起不再落盘（群聊成员一律可写）。
    delete session.memberReadOnly;
    if (authoritative?.memberMcpScope === 'full') session.memberMcpScope = 'full';
    if (Array.isArray(authoritative?.memberMcpRoots) && authoritative.memberMcpRoots.length) session.memberMcpRoots = authoritative.memberMcpRoots.slice(0, 8).map(String);
    // 远程 CodeAgent（SSH 试点）的目标与目录以主进程为准：漏带时 Hub 重启后会被当成本机会话。
    if (authoritative?.codeagentRemote) session.codeagentRemote = authoritative.codeagentRemote;
    // 团队成员/负责人标记只在主进程定，渲染层自动保存漏带时以主进程为准。
    if (authoritative?.hubTeamMember === true) session.hubTeamMember = true;
    if (authoritative?.hubTeamLead === true) session.hubTeamLead = true;
    // 普通群聊成员标志与 Claude / DSH 卡片运行方式、卡片家目录：只在主进程定，渲染层自动保存漏带时以主进程为准
    // （否则第一次自动保存就把它们从会话文件里擦掉，重启后退成终端、换到空目录丢历史）。
    if (authoritative?.meetingId && authoritative.groupChatMember === true) session.groupChatMember = true;
    // 「启动配置待生效」标记只在主进程定：成员详细配置保存时置上，按新配置重启后清掉。
    if (authoritative) {
      if (authoritative.launchConfigPending === true) session.launchConfigPending = true;
      else delete session.launchConfigPending;
      delete session.pendingModel;
      Object.assign(session, require('../../core/pending-member-model').field(authoritative));
    }
    if (authoritative?.cardRunMode === 'card' && authoritative.channelPrimary !== 'structured') {
      session.cardRunMode = 'card';
      if (authoritative.cardScope) session.cardScope = authoritative.cardScope;
      if (authoritative.cardFallback === true) session.cardFallback = true;
      else delete session.cardFallback;
    } else if (authoritative?.cardRunMode === 'pty') {
      // 用户把卡片会话改回了终端方式：以主进程为准，别从上次落盘的记录里继承回「卡片」。
      session.cardRunMode = 'pty';
      delete session.cardFallback;
    }
    if (authoritative?.featureAgent) { session.featureAgent = authoritative.featureAgent; session.featureAgentChoice = authoritative.featureAgentChoice || ''; }
    for (const field of ['codeagentActualModel', 'codeagentRequestedModel', 'codeagentLaunchModel']) {
      if (authoritative?.[field]) session[field] = authoritative[field];
    }
    if (authoritative?.codeagentPoolAccount) { session.codeagentPoolAccount = authoritative.codeagentPoolAccount; session.codeagentPoolLabel = authoritative.codeagentPoolLabel || ''; }
    if (authoritative?.companyProxyAccount) { session.companyProxyAccount = authoritative.companyProxyAccount; session.companyProxyLabel = authoritative.companyProxyLabel || ''; }
    // 运行中的群聊成员：启动配置以主进程为准（成员「详细配置」保存时写进内存与会话文件）。
    if (authoritative?.meetingId) Object.assign(session, memberLaunchMetadata(authoritative));
    const previous = previousSessionsById.get(session.hubId);
    const changed = !previous
      || typeof previous.updatedAt !== 'number'
      || !persistentEntityEquals(session, previous);
    if (changed) {
      if (sharedViewerIds.has(session.hubId)) {
        session.updatedAt = typeof previous?.updatedAt === 'number' ? previous.updatedAt : nowTs;
        continue;
      }
      session.updatedAt = nowTs;
      sessionStore.markDirty(session.hubId, session);
      changedSessions += 1;
    } else {
      session.updatedAt = previous.updatedAt;
    }
  }

  setLastPersistedSessions(list);

  const meetingsForState = buildMeetingsForState(meetingList, meetingManager);
  const previousMeetings = getLastPersistedMeetings();
  const previousMeetingsById = new Map(
    (previousMeetings || []).filter(Boolean).map(meeting => [meeting.id, meeting]),
  );

  const newMeetingIds = new Set(meetingsForState.map(meeting => meeting && meeting.id).filter(Boolean));
  for (const oldId of getLastPersistedMeetingIds()) {
    if (!newMeetingIds.has(oldId)) {
      // 群聊只能经确认删除（close-meeting，会先从群聊管理器里删掉）。管理器里还在、只是界面快照漏了它：
      // 不删群聊文件、不从总表去掉（沿用上次存的那份），免得界面一次漏带就把群聊静默删掉（复核 0f43577fe P1-3①）。
      if (meetingManager?.getMeeting?.(oldId)) {
        const kept = previousMeetingsById.get(oldId);
        if (kept) meetingsForState.push(kept);
        newMeetingIds.add(oldId);
        console.warn('[persist] 界面快照里少了群聊 ' + oldId + '，但它还在，没有删除');
        continue;
      }
      if (restoredGuard(oldId)) continue;   // 刚恢复、等重启出现的群聊（负责人 #1099 P0-2）
      stateStore.markRemovedMeeting(oldId);
      meetingStore.deleteMeetingFile(oldId);
      meetingStore.cancelDirty(oldId);
      removedEntities += 1;
    }
  }
  setLastPersistedMeetingIds(newMeetingIds);

  const immersiveByMeeting = getImmersiveByMeeting();
  for (const meeting of meetingsForState) {
    if (meeting && meeting.id) {
      const immersive = immersiveByMeeting[meeting.id];
      if (typeof immersive === 'boolean') meeting.immersive = immersive;
      const previous = previousMeetingsById.get(meeting.id);
      const changed = !previous
        || typeof previous.updatedAt !== 'number'
        || !persistentEntityEquals(meeting, previous);
      if (changed) {
        meeting.updatedAt = nowTs;
        // 对话记录（_timeline / _cursors / _nextIdx）只由群聊管理器自己写；界面带回来的群聊对象可能是重启后还没加载的空记录，
        // 这里一律不写记录字段（2026-12-03 数据丢失修复，见 core/meeting-store.js withoutUnloadedTimeline）。
        meetingStore.markDirty(meeting.id, { ...meeting, _timelineLoaded: false });
        changedMeetings += 1;
      } else {
        meeting.updatedAt = previous.updatedAt;
      }
    }
  }

  setLastPersistedMeetings(meetingsForState);

  if (!deferStateSave && (changedSessions > 0 || changedMeetings > 0 || removedEntities > 0)) {
    stateStore.save({
      version: 1,
      cleanShutdown: false,
      sessions: list,
      meetings: meetingsForState,
      immersiveByMeeting,
    });
  }

  return true;
}

function registerPersistenceIpc(ipcMain, deps) {
  // 增量保存的底稿（见下方 persist-sessions:delta）：按发送窗口记上一份已保存的工作现场。
  const baselines = new Map();
  const senderKey = event => event?.sender?.id ?? 'default';
  ipcMain.handle('persist-sessions:flush', async (_e, list, meetingList) => {
    // 显式保存（重启前）不登记底稿，界面随后一律发整份；这里也删掉旧底稿，免得过期底稿被拿来拼增量（审查建议 2）。
    baselines.delete(senderKey(_e));
    if (!handlePersistSessions(list, meetingList, deps, { deferStateSave: true })) throw new Error('工作现场无效，未保存');
    await Promise.all([deps.sessionStore.flushPending(), deps.meetingStore.flushPending()]);
    // Background saving logs errors, whereas an explicit user save must fail
    // closed. Force the latest snapshot even when metadata compares unchanged
    // after an earlier failed attempt updated the in-memory persistence cache.
    await deps.stateStore.saveForRestart({
      version: 1, cleanShutdown: false,
      sessions: deps.getLastPersistedSessions(),
      meetings: deps.getLastPersistedMeetings(),
      immersiveByMeeting: deps.getImmersiveByMeeting(),
    });
    return { ok: true };
  });
  ipcMain.handle('get-dormant-sessions', () => ({
    sessions: deps.getLastPersistedSessions(),
    wasCleanShutdown: deps.bootWasClean,
  }));

  // 现在首次与每 30 次发整份并带序号；其余只发变了的条目和顺序，这里在上一份上拼回完整列表，
  // 浅复制后走原来的 handlePersistSessions（它会改写收到的条目，复制保证记着的那份不被改）。
  // 序号对不上、条目缺失或重复，一律让界面下次发整份，宁可多传不少存。
  const watchedSenders = new WeakSet();
  // saved 为假（空列表护栏拒绝、保存抛错）时不推进底稿、直接删掉：下一次增量对不上序号，界面会重发整份（审查建议 1）。
  const remember = (event, seq, list, meetingList, saved = true) => {
    const key = senderKey(event);
    if (!saved || !Number.isSafeInteger(seq)) { baselines.delete(key); return; }
    // 窗口销毁后底稿随之丢掉，不留旧窗口的整份会话表（审查建议 4）。
    const sender = event?.sender;
    if (sender && typeof sender === 'object' && typeof sender.once === 'function' && !watchedSenders.has(sender)) {
      watchedSenders.add(sender);
      try { sender.once('destroyed', () => baselines.delete(key)); } catch { /* 拿不到事件时底稿留到下次整份覆盖 */ }
    }
    baselines.set(key, { seq,
      sessions: new Map(list.filter(Boolean).map(row => [row.hubId, row])),
      meetings: new Map((Array.isArray(meetingList) ? meetingList : []).filter(Boolean).map(row => [row.id, row])) });
  };
  const save = (event, list, meetingList) => {
    try { return handlePersistSessions(list, meetingList, deps); }
    catch(error) {
      console.error('[session-persistence] save rejected:',error);
      event.sender?.send('session-persistence-error', {message:error.message});
      return false;
    }
  };
  ipcMain.on('persist-sessions', (_e, list, meetingList, meta) => {
    if (!Array.isArray(list)) { save(_e, list, meetingList); return; }
    const rows = list.map(row => (row && typeof row === 'object' ? { ...row } : row));
    const meetings = Array.isArray(meetingList) ? meetingList.map(row => (row && typeof row === 'object' ? { ...row } : row)) : meetingList;
    const saved = save(_e, rows, meetings) === true;
    remember(_e, meta?.seq, list, meetingList, saved);
  });
  ipcMain.on('persist-sessions:delta', (_e, delta) => {
    const key = senderKey(_e), base = baselines.get(key);
    const resync = () => { baselines.delete(key); _e.sender?.send('persist-sessions:resync'); };
    if (!base || !delta || base.seq !== delta.base || !Array.isArray(delta.order) || !Array.isArray(delta.meetingOrder)) return resync();
    const sessions = new Map(base.sessions), meetings = new Map(base.meetings);
    for (const row of delta.changed || []) if (row?.hubId) sessions.set(row.hubId, row);
    for (const row of delta.changedMeetings || []) if (row?.id) meetings.set(row.id, row);
    const list = delta.order.map(id => sessions.get(id));
    const meetingList = delta.meetingOrder.map(id => meetings.get(id));
    if (list.some(row => !row) || meetingList.some(row => !row)
        || new Set(delta.order).size !== delta.order.length || new Set(delta.meetingOrder).size !== delta.meetingOrder.length) return resync();
    const saved = save(_e, list.map(row => ({ ...row })), meetingList.map(row => ({ ...row }))) === true;
    remember(_e, delta.seq, list, meetingList, saved);
  });
}

module.exports = {
  RESUME_META_FIELDS,
  buildMeetingsForState,
  handlePersistSessions,
  mergeResumeMetaFields,
  persistentEntityEquals,
  registerPersistenceIpc,
};
