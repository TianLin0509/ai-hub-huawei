'use strict';

const devProjectLocator = require('../../core/dev-project-locator.js');
const { normalizeCodexContextWindow } = require('../../core/codex-context-window.js');

const CLAUDE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const CODEX_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const CLAUDE_MCP_PROFILES = new Set(['full', 'lean', 'browser', 'wireless']);
const CODEX_MCP_PROFILES = new Set(['none', 'full', 'lean', 'browser', 'wireless']);
const CODEX_SPEED_TIERS = new Set(['standard', 'inherit', 'fast', 'flex']);

// 群聊成员「详细配置」（2026-12-06）：成员卡右下角弹窗里选的、启动中心才有的那部分选项，存在 slot.detail。
// 只认白名单字段和合法取值，不认的一律丢掉（等于没选，成员按原来的默认启动）；没有 detail 时成员创建参数与改版前完全一致。
// 远程（SSH）运行方式群聊不支持，这里不认。
const MEMBER_ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,79}$/;
const POOL_ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const COMPANY_PROXY_PICK = /^(?:[a-z0-9]{6,16}|personal)$/;
function sanitizeMemberDetail(kind, detail) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
  const base = String(kind || '').replace(/-resume$/, '');
  const safe = {};
  // Codex 群成员的权限档本期不开放（原生 Codex 群成员一律完全放开，审批界面要到 Codex 适配阶段）：不收，免得看着像已生效。
  const permission = base === 'codex' ? null : require('../../core/permission-modes').normalize(base, detail.permissionMode);
  if (permission) safe.permissionMode = permission;
  if (detail.workspaceGuard === true && require('../../core/workspace-guard').supports(base)) safe.workspaceGuard = true;
  if (base === 'codeagent' && (detail.codeagentRunMode === 'serve' || detail.codeagentRunMode === 'pty')) safe.codeagentRunMode = detail.codeagentRunMode;
  // memberWritable（旧讨论群「可写」开关）E7 起不再收：群聊成员一律可写。
  if (base === 'deepseek-acp' && (detail.cardRunMode === 'card' || detail.cardRunMode === 'pty')) safe.cardRunMode = detail.cardRunMode;
  if (base === 'codeagent' && typeof detail.codeagentAccount === 'string') {
    const match = /^pool(?::(.+))?$/.exec(detail.codeagentAccount);
    if (match && (!match[1] || POOL_ACCOUNT_ID.test(match[1]))) safe.codeagentAccount = detail.codeagentAccount;
  }
  if (['claude', 'codex', 'deepseek-acp'].includes(base) && typeof detail.companyProxyPick === 'string'
      && COMPANY_PROXY_PICK.test(detail.companyProxyPick)) safe.companyProxyPick = detail.companyProxyPick;
  if (['claude', 'codex'].includes(base) && typeof detail.cliApiProfileId === 'string'
      && MEMBER_ACCOUNT_ID.test(detail.cliApiProfileId)) safe.cliApiProfileId = detail.cliApiProfileId;
  const profileKey = { claude: 'claudeProfile', codex: 'codexProfile', gemini: 'antigravityProfile' }[base];
  if (profileKey && typeof detail[profileKey] === 'string' && MEMBER_ACCOUNT_ID.test(detail[profileKey])) safe[profileKey] = detail[profileKey];
  return Object.keys(safe).length ? safe : null;
}

// 详细配置 → 传给 createSession 的启动参数（与启动中心 tuningOpts 同样的写法）。
function memberDetailSessionOpts(detail) {
  if (!detail) return {};
  const opts = {};
  if (detail.permissionMode) { opts.permissionMode = detail.permissionMode; opts.memberPermissionMode = true; }
  if (detail.workspaceGuard === true) opts.workspaceGuard = true;
  if (detail.codeagentRunMode) opts.codeagentRunMode = detail.codeagentRunMode;
  if (detail.cardRunMode) opts.cardRunMode = detail.cardRunMode;
  if (detail.codeagentAccount) {
    opts.codeagentAccount = 'pool';
    const pick = detail.codeagentAccount.slice('pool:'.length);
    if (detail.codeagentAccount.startsWith('pool:') && pick) opts.codeagentPoolPick = pick;
  }
  if (detail.companyProxyPick) opts.companyProxyPick = detail.companyProxyPick;
  if (detail.cliApiProfileId) opts.cliApiProfileId = detail.cliApiProfileId;
  if (detail.claudeProfile) { opts.claudeProfile = detail.claudeProfile; opts.claudeAccountSwitchable = true; }
  if (detail.codexProfile) { opts.codexProfile = detail.codexProfile; opts.codexAccountPinned = true; opts.codexAutoSwitch = false; }
  if (detail.antigravityProfile) opts.antigravityProfile = detail.antigravityProfile;
  return opts;
}

// Renderer 传来的 slot 会进入 PTY 命令构造。这里只放行与新建 Session 相同的
// provider-specific 字段，既不丢用户选择，也不把整份 renderer 对象盲传给 main。
function sanitizeMeetingSlot(slot = {}, fallbackIndex = null) {
  const kind = typeof slot.kind === 'string' ? slot.kind.trim() : '';
  const safe = {
    index: typeof slot.index === 'number' ? slot.index : fallbackIndex,
    kind,
  };
  const memberId = typeof slot.memberId === 'string' ? slot.memberId.trim() : '';
  if (/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(memberId)) safe.memberId = memberId;
  else if (Number.isInteger(fallbackIndex) && fallbackIndex >= 0) safe.memberId = `m${fallbackIndex + 1}`;
  if (typeof slot.model === 'string' && slot.model.trim()) safe.model = slot.model.trim();
  if (kind === 'codeagent') safe.codeagentModelPick = typeof slot.codeagentModelPick === 'boolean'
    ? slot.codeagentModelPick : !!safe.model && slot.followDefault !== true;
  if (kind === 'codeagent') Object.assign(safe, require('../../core/codeagent-model-choice').routeFields(slot));

  const effort = typeof slot.effort === 'string' ? slot.effort.trim().toLowerCase() : '';
  // DeepSeek on Claude Code 与 Claude 同一套 --effort / MCP 档位。
  const claudeLike = kind === 'claude' || kind === 'deepseek-claude';
  if (claudeLike && CLAUDE_EFFORTS.has(effort)) safe.effort = effort;
  if ((kind === 'codex' || kind === 'deepseek') && CODEX_EFFORTS.has(effort)) safe.effort = effort;
  // CodeAgent 只有 low/medium/high/max（core/codeagent-config.js）；之前建群时被丢掉，成员按 CLI 默认档启动。
  if (kind === 'codeagent' && require('../../core/codeagent-config').EFFORTS.includes(effort)) safe.effort = effort;
  // 群聊成员手动选过思考强度的标记（#2990）：随档位一起存进成员规格，之后打开「详细配置」才显示成员实际在跑的档位（公司 CodeAgent 审查 P1）。
  if (safe.effort && slot.effortExplicit === true) safe.effortExplicit = true;

  const mcpProfile = typeof slot.mcpProfile === 'string' ? slot.mcpProfile.trim().toLowerCase() : '';
  // Claude 成员的「None · 不加载工具」只在用户显式选了时生效（mcpProfileExplicit）；没选时群聊成员按原来的默认 full 启动。
  const explicitNone = kind === 'claude' && mcpProfile === 'none' && slot.mcpProfileExplicit === true;
  if (claudeLike && (CLAUDE_MCP_PROFILES.has(mcpProfile) || (kind === 'deepseek-claude' && mcpProfile === 'none') || explicitNone)) {
    safe.mcpProfile = mcpProfile;
    if (explicitNone) safe.mcpProfileExplicit = true;
  }
  if ((kind === 'codex' || kind === 'deepseek') && CODEX_MCP_PROFILES.has(mcpProfile)) {
    safe.mcpProfile = mcpProfile;
  }
  // 与普通新建 Session 一样，仅显式关闭时传 false；省略表示沿用默认开启。
  if (kind === 'claude' && slot.fastMode === false) safe.fastMode = false;

  const codexSpeedTier = typeof slot.codexSpeedTier === 'string'
    ? slot.codexSpeedTier.trim().toLowerCase()
    : '';
  if ((kind === 'codex' || kind === 'deepseek') && CODEX_SPEED_TIERS.has(codexSpeedTier)) {
    safe.codexSpeedTier = codexSpeedTier;
  }
  if (kind === 'deepseek-claude' || kind === 'deepseek-acp') {
    const route = require('../../core/deepseek-claude-profile').normalizeRoute(slot.deepseekRoute);
    if (route) safe.deepseekRoute = route;
  }
  if (kind === 'codex') {
    const contextMax = normalizeCodexContextWindow(slot.contextMax);
    if (contextMax) safe.contextMax = contextMax;
  }
  // 成员点名了某个 API 源（R2）：这个成员会话走该源，群里不同成员可以混用不同的源。
  if (['claude', 'codex', 'deepseek-acp'].includes(kind) && /^[a-z0-9_]{1,24}$/.test(String(slot.companyGatewayId || ''))) {
    Object.assign(safe, { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: String(slot.companyGatewayId) });
  }
  // 卡片运行方式（Claude Code / DSH，B 线）：只认 card / pty，其他值等于没选。
  if (kind === 'deepseek-acp' && (slot.cardRunMode === 'card' || slot.cardRunMode === 'pty')) safe.cardRunMode = slot.cardRunMode;
  const detail = sanitizeMemberDetail(kind, slot.detail);
  if (detail) safe.detail = detail;
  return safe;
}

function sessionOptionsForMeetingSlot(slot, cwd) {
  const safe = sanitizeMeetingSlot(slot);
  // effortExplicit 只是成员规格里的标记，不进启动参数（#2990：启动参数逐字段不变）
  const { index: _index, kind: _kind, memberId: _memberId, detail, effortExplicit: _effortExplicit, ...sessionOpts } = safe;
  // memberDetail 不进 createSession：addMeetingSubInternal 取走它记进 slotSpecs。
  return { ...sessionOpts, ...memberDetailSessionOpts(detail), ...(detail ? { memberDetail: detail } : {}), cwd };
}

// 已有成员改了详细配置后「立即重启」用的覆盖参数：模型那一组 + 详细配置。
// 详细配置里清空的项要显式写回默认（权限回到完全放开、关掉目录限制），否则会沿用会话记录里的旧值。
function restartOverridesForSlot(slot) {
  const safe = sanitizeMeetingSlot(slot);
  const base = String(safe.kind || '').replace(/-resume$/, '');
  const overrides = {};
  for (const key of ['model', 'effort', 'mcpProfile', 'fastMode', 'codexSpeedTier', 'deepseekRoute', 'cardRunMode']) {
    if (safe[key] !== undefined) overrides[key] = safe[key];
  }
  if (base === 'claude') overrides.fastMode = safe.fastMode !== false;
  Object.assign(overrides, memberDetailSessionOpts(safe.detail));
  delete overrides.memberPermissionMode;
  if (require('../../core/permission-modes').supportsSwitch(base) && base !== 'codex' && !overrides.permissionMode) overrides.permissionMode = 'bypassPermissions';
  if (require('../../core/workspace-guard').supports(base) && overrides.workspaceGuard !== true) overrides.workspaceGuard = false;
  return overrides;
}

// 普通群聊（R7，2026-12-06）：B、C 线据 groupChatMember 决定 DSH 卡片、Claude 结构化能否进群。
// meetingId 被各种会议玩法共用；负责人编排、交付 / 循环等工作流、开发群、小队模式都不算普通群聊，不带这个标志。
// 小队模式开没开（配置在 <数据目录>/squad/<群 id>.json，main/groupchat/squad-engine.js）。
function squadEnabledIn(deps, meetingId) { return squadConfigIn(deps, meetingId)?.enabled === true; }
function squadConfigIn({ fs: fsMod = require('fs'), path: pathMod = require('path'), getHubDataDir } = {}, meetingId) {
  try {
    if (typeof getHubDataDir !== 'function') return null;
    const file = pathMod.join(getHubDataDir(), 'squad', `${String(meetingId).replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);
    return JSON.parse(fsMod.readFileSync(file, 'utf8'));
  } catch { return null; }
}

// 成员规格里「模型那一组」的字段：编辑已有成员时只写用户实际改动的这些（不拿建群时的旧值覆盖会话当前值）。
const MEMBER_SPEC_KEYS = Object.freeze(['model', 'effort', 'mcpProfile', 'fastMode', 'codexSpeedTier', 'deepseekRoute', 'cardRunMode']);
function changedSpecKeys(list) {
  return Array.isArray(list) ? MEMBER_SPEC_KEYS.filter(key => list.includes(key)) : [];
}
// 重启覆盖参数 = 这次改动的模型那一组 + 详细配置（权限、目录限制清空时显式回到默认）。
// 账号与运行方式：重启沿用原会话（换号、换运行方式要走各自的迁移流程），只对新加入的成员生效。
// memberWritable（旧讨论群里可写）E7 起不再使用；改规格时沿用旧值，不在这里新增（复核 d6be230b3 P2-5）。
const NON_RESTARTABLE_KEYS = Object.freeze(['cardRunMode', 'codeagentAccount', 'codeagentPoolPick', 'codeagentRunMode', 'companyProxyPick',
  'cliApiProfileId', 'claudeProfile', 'claudeAccountSwitchable', 'codexProfile', 'codexAccountPinned', 'codexAutoSwitch', 'antigravityProfile', 'memberWritable']);
function restartOverridesFor(slot, changed) {
  const all = restartOverridesForSlot(slot);
  const keep = new Set(changed);
  // 用户把思考强度改回「默认」（规格里不再有 effort）：写空串，会话记录里的旧档不残留，恢复时按默认。
  if (keep.has('effort') && all.effort === undefined) all.effort = '';
  return Object.fromEntries(Object.entries(all).filter(([key]) => !NON_RESTARTABLE_KEYS.includes(key)
    && (!MEMBER_SPEC_KEYS.includes(key) || keep.has(key))));
}
// 写进会话记录的部分：这次改动的、恢复时会读的字段（模型走重启覆盖参数，账号与运行方式只对新成员生效）。
function memberMetaPatch(slot, changed) {
  const patch = restartOverridesFor(slot, changed);
  delete patch.model;
  if (patch.fastMode === true) patch.fastMode = undefined;
  return patch;
}

// 成员会话的记录：运行中读内存，已休眠读会话文件，还没有单会话文件的老条目兜底读总表；都读不到返回 null。
function liveSessionRecord(deps, sid) {
  if (!sid) return null;
  try {
    return deps.sessionManager?.getSession?.(sid)
      || require('../../core/session-store').loadSessionFile(sid)
      || (deps.getLastPersistedSessions?.() || []).find(s => s && (s.hubId || s.id) === sid)
      || null;
  } catch { return null; }
}
// 已绑定原生会话的 CodeAgent 终端成员（不是卡片、不是远程）：续接时沿用开会话时的权限，换权限要移除后重新添加（main 30ea3674a）。
function codeagentTerminalBound(kind, session) {
  if (String(kind || '').replace(/-resume$/, '') !== 'codeagent' || !session || session.runtimeBackend || session.codeagentRemote) return false;
  if (session.codeagentRunMode === 'serve' || session.acpProfileId === 'codeagent-serve') return false;
  return !!(session.ccSessionId || session.acpSid);
}

// 终端类群聊成员：后台跑一次与发送时同一套就绪检测（core/group-chat-watcher.js waitCliReady），成功就置就绪。
// 原生后端（Codex app-server、Claude 结构化、ACP 卡片）建成员时已在后台起好，不需要；没就绪不置，发送时照旧现场等。
// 绑定启动时的这一个会话实例：同一会话号重启、重建、休眠后恢复（新实例）或已关闭、正在休眠时，这次检测作废，
// 不把旧实例的结论记到新实例上，也不再空转。启动选型（/model）进行中的成员由选型自己完成就绪，不并发再跑一份。
function prewarmGroupMember(sessionManager, sid, kind, { watcher = null, picker = null } = {}) {
  try {
    if (!sid || sessionManager?.getGroupChatReady?.(sid)) return null;
    if (sessionManager.getNativeSession?.(sid) || sessionManager.getNativeCodex?.(sid) || sessionManager.getNativeClaude?.(sid)) return null;
    if ((picker || require('../../core/codeagent-model-picker')).isPicking?.(sid)) return null;
    const entry = sessionManager.sessions?.get?.(sid);
    if (!entry) return null;
    const alive = () => sessionManager.sessions?.get?.(sid) === entry && !entry.closeRequestedAt && !entry.suspendRequestedAt;
    const w = watcher || require('../../core/group-chat-watcher');
    if (typeof w.waitCliReady !== 'function') return null;
    return Promise.resolve(w.waitCliReady(sid, kind, 60000, { isAlive: alive }))
      .then(ok => { if (ok && alive()) { sessionManager.setGroupChatReady?.(sid, true); return true; } return false; })
      .catch(() => false);
  } catch { return null; }
}

function isPlainGroupChat(meeting, { squadEnabled = () => false } = {}) {
  if (!meeting || meeting.groupChat !== true) return false;
  if (meeting.orchestration && meeting.orchestration.enabled === true) return false;
  const sw = meeting.serialWorkflow;
  // 与 core/squad-protocol.js 等权威判定一致：交付（deliveryVersion）、文件开发（fileFlowVersion）、按顺序发言（conversationVersion）不看 enabled。
  if (sw && (sw.enabled === true || sw.loop?.enabled === true || sw.fileFlowVersion === 2 || sw.deliveryVersion === 1 || sw.conversationVersion === 1)) return false;
  if (meeting.mode === 'dev' || meeting.scene === 'dev') return false;
  return !squadEnabled(meeting.id);
}

// 账号固定字段：群里「+ 成员」一直按启动中心当前账号传过来（buildSessionTuningOpts），统一核对后照旧放行，不改原行为。
const ADD_MEMBER_ACCOUNT_KEYS = Object.freeze({ claudeProfile: 'claude', codexProfile: 'codex', antigravityProfile: 'gemini' });
function addMemberPassthrough(kind, opts = {}) {
  const base = String(kind || '').replace(/-resume$/, '');
  const keep = {};
  for (const [key, owner] of Object.entries(ADD_MEMBER_ACCOUNT_KEYS)) {
    if (owner === base && typeof opts[key] === 'string' && MEMBER_ACCOUNT_ID.test(opts[key])) keep[key] = opts[key];
  }
  if (keep.claudeProfile && opts.claudeAccountSwitchable === true) keep.claudeAccountSwitchable = true;
  if (keep.codexProfile) {
    if (opts.codexAccountPinned === true) keep.codexAccountPinned = true;
    if (opts.codexAutoSwitch === false) keep.codexAutoSwitch = false;
  }
  if (base === 'codeagent' && opts.codeagentFollowCli === true) keep.codeagentFollowCli = true;
  if (typeof opts.title === 'string' && opts.title.trim()) keep.title = opts.title.trim().slice(0, 120);
  if (typeof opts.cwd === 'string' && opts.cwd) keep.cwd = opts.cwd;
  return keep;
}

// fillGap：小队里移除一位再加回来，沿用空出来的编号（#3182）——负责人记着的 @m2 仍然找得到人。其他群聊照旧往后排。
function nextMeetingMemberId(slotSpecs, { fillGap = false, reserved = '' } = {}) {
  const used = new Set((Array.isArray(slotSpecs) ? slotSpecs : [])
    .map(slot => slot && String(slot.memberId || ''))
    .filter(Boolean));
  if (reserved) used.add(reserved);   // 移除的是负责人：新成员不能因为补上这个号就悄悄当上负责人
  let next = fillGap ? 1 : Math.max(0, ...[...used].map(value => {
    const match = /^m(\d+)$/.exec(value);
    return match ? Number(match[1]) : 0;
  })) + 1;
  while (used.has(`m${next}`)) next += 1;
  return `m${next}`;
}

function createMeetingSubAdder(deps) {
  const {
    fs,
    getHookPort,
    getHubDataDir,
    getMeetingWorkspaceDir,
    getSlotPromptName,
    groupchat,
    hookToken,
    isClaudeFamily,
    isCodexBaseKind,
    isIsolatedHub,
    kindLabels,
    logger = console,
    meetingManager,
    path,
    registerSessionForTap,
    scenes,
    sendToRenderer,
    sessionManager,
    slotIds,
    workspaceService,
    ensureLaunchAuth,
    prepareLaunchRoute,
    requestModelConfirmation,
  } = deps;

  const squadEnabled = meetingId => squadEnabledIn({ fs, path, getHubDataDir }, meetingId);

  function addCodexMcpEntry(sessionOpts, entry) {
    if (!entry) return;
    sessionOpts.codexMcpEntries = [...(sessionOpts.codexMcpEntries || []), entry];
  }

  return async function addMeetingSubInternal(meetingId, kind, opts = {}) {
    require('../../core/company-ai-policy').assertGroupKind(kind);
    const meeting = meetingManager.getMeeting(meetingId);
    // 详细配置：建群时已由 sessionOptionsForMeetingSlot 展开成启动参数并放在 memberDetail；
    // 群里「+ 成员」直接传来的 opts.detail 在这里同样核对、展开。
    // effortExplicit 只记进成员规格，不进启动参数（#2990）。
    const { memberDetail: plannedDetail, detail: rawDetail, effortExplicit, ...restOpts } = opts || {};
    const memberDetail = plannedDetail ? sanitizeMemberDetail(kind, plannedDetail) : sanitizeMemberDetail(kind, rawDetail);
    opts = plannedDetail || !memberDetail ? restOpts : { ...restOpts, ...memberDetailSessionOpts(memberDetail) };
    let sessionOpts = { ...(opts || {}), meetingId };
    if (opts && opts.model) sessionOpts.model = opts.model;

    let slotId = null;
    if (meeting) {
      const currentSubCount = (meeting.subSessions || []).length;
      if (currentSubCount < slotIds.length) {
        slotId = slotIds[currentSubCount];
      }
      if (!sessionOpts.title) {
        if (meeting.groupChat) {
          sessionOpts.title = `成员 ${currentSubCount + 1}`;
        } else if (slotId) {
          sessionOpts.title = getSlotPromptName(slotId);
        }
      }
    }

    if (meeting && meeting.groupChat && sessionOpts.noInheritCursor === undefined) {
      // Headless/background group-chat members often have no renderer xterm
      // attached. With inherited cursor enabled, Windows ConPTY can stop
      // delivering Claude-family TUI output; Codex already forces this off in
      // session-manager. Apply the same safety to every group member.
      sessionOpts.noInheritCursor = true;
    }
    if (isPlainGroupChat(meeting, { squadEnabled })) sessionOpts.groupChatMember = true;
    else {
      delete sessionOpts.groupChatMember;
      // 编排、工作流、小队、开发群的成员由自动流程驱动，没人盯终端：详细配置里的权限档不生效，按完全放开。
      if (meeting) { delete sessionOpts.permissionMode; delete sessionOpts.memberPermissionMode; }
    }

    if (!sessionOpts.cwd && meeting && meeting.workspace) {
      // 2026-09-08：界面上配的工作目录可能已经不存在了（项目被搬走、worktree 被清掉）。
      // 原来直接拿它当 cwd —— CLI 在启动前就失败，报一个跟任务毫无关系的错。
      // 现在退到一个确实存在的目录（最近的存在祖先），让它至少能起来做只读定位；
      // prompt 里那段「先核实项目现场」会明说这只是落脚点、确认之前别在这写文件。
      const resolved = devProjectLocator.resolveLaunchDir(meeting.workspace, null);
      // 找不到更好的落脚点（连一个像样的存在祖先都没有）就保持原样 ——
      // 这时候换成盘符根或用户主目录只会更糟，行为也不该和以前不一样。
      sessionOpts.cwd = resolved.dir || meeting.workspace;
      if (resolved.dir && resolved.corrected) {
        logger.warn(`[meeting-sub] 工作目录 ${meeting.workspace} 不存在，本次退到 ${resolved.dir} 起会话（只读定位）`);
      }
    }
    // 「用户明确选的群目录」只认建群时带下来的标记，且成员真就起在这个目录：
    //   Hub 自己建的草稿目录、默认工作根、退到的上级目录、用户目录都不算（负责人 #1730；core/kimi-acp-profile.js groupMemberTrustEnv）。
    if (sessionOpts.groupWorkspaceExplicit === true) {
      const same = meeting && meeting.workspace && sessionOpts.cwd
        && path.resolve(String(sessionOpts.cwd)).toLowerCase() === path.resolve(String(meeting.workspace)).toLowerCase()
        && fs.existsSync(String(sessionOpts.cwd));
      if (!same) delete sessionOpts.groupWorkspaceExplicit;
    } else delete sessionOpts.groupWorkspaceExplicit;
    if (!sessionOpts.cwd) {
      let workspaceDir = null;
      if (isIsolatedHub()) {
        workspaceDir = getMeetingWorkspaceDir(meetingId);
      } else if (meeting) {
        // 群聊 cwd 统一到主工作台，让 AI 原生 auto-memory 写到主项目目录
        // 下次群聊启动时联邦索引脚本能自动捞起新记忆，形成闭环
        workspaceDir = process.env.USERPROFILE || process.env.HOME || '.';
      }
      if (workspaceDir) {
        try {
          fs.mkdirSync(workspaceDir, { recursive: true });
          sessionOpts.cwd = workspaceDir;
        } catch (err) {
          logger.warn(`[meeting-sub] workspace mkdir failed for ${meetingId}: ${err.message}; sub will use default cwd`);
        }
      }
    }

    // 2026-09-26：不再只给 DeepSeek 群成员额外注入 Claude 的 MEMORY.md 索引。
    // 全局规则 ~/.agents/USER_CONTEXT.md 已对所有 CLI 写明共享记忆库目录与分类索引，
    // 单独给一家多塞一份既冗余，又让群里各成员拿到的上下文不对等。

    const hookPort = getHookPort();
    const codexMcpEnabled = sessionOpts.mcpProfile !== 'none';
    if (meeting && meeting.groupChat && isCodexBaseKind(kind) && codexMcpEnabled && scenes.buildAiTeamMcpEntryForCodex) {
      addCodexMcpEntry(sessionOpts, scenes.buildAiTeamMcpEntryForCodex(meetingId, kind));
    }


    // Dev seats hold identity without an engine until they are given work. Both
    // native backends support it, so a Claude seat does not spawn a process the
    // room may never use.
    if (meeting?.groupChat && (meeting.mode === 'dev' || meeting.scene === 'dev')
        && ['codex', 'codex-resume', 'claude', 'claude-resume'].includes(kind)) sessionOpts.lazyStart = true;
    // 群聊的 CodeAgent 成员走卡片还是终端看 runtime.memberRunMode（core/codeagent-run-mode.js memberCardOpts）。
    if (meeting?.groupChat) {
      let config = {};
      try { config = require('../../core/hub-config').getConfig() || {}; } catch { /* 读不到按默认 */ }
      // 成员「详细配置」里显式选的运行方式（serve = 卡片、pty = 终端）按显式指定传入；没选按默认。全局关停（memberRunMode=pty）仍最优先。
      const chosenRun = memberDetail?.codeagentRunMode;
      const card = require('../../core/codeagent-run-mode').memberCardOpts(kind, config,
        { explicit: chosenRun === 'pty' ? 'pty' : chosenRun === 'serve' ? 'card' : '' });
      Object.assign(sessionOpts, card);
      // E7（2026-12-11）：群聊不再分讨论群 / 开发模式，卡片成员一律可写（不设 memberReadOnly）；红线、公司外发等守卫照旧。
    }
    if (ensureLaunchAuth) await ensureLaunchAuth(kind,sessionOpts);
    // 公司线路要的本机反代（公司版 ZCode 与 pi / Kimi / Qwen / opencode / Hermes，hub-route-proxy.prepareRouteLaunch）：没就绪报原因、不建成员（审查 P1-1）；非 Hub 线路工具这里不做事。
    if (prepareLaunchRoute) await prepareLaunchRoute(kind, sessionOpts);
    await require('../../core/codeagent-capabilities').prepareForKind(kind);
    const session = await require('../session-model-creation').createSessionWithModelPolicy({ kind, opts: sessionOpts,
      contextLabel: `群聊 ${meeting?.title || meetingId} / ${sessionOpts.title || kind}`,
      create: (runtimeKind, launchOpts) => require('../../core/session-open-ownership').retryWhenOwnershipBusy(() => sessionManager.createSession(runtimeKind, launchOpts)),
      requestConfirmation: requestModelConfirmation, sendToRenderer,
    });
    if (!session) return null;
    // 群聊怎么快怎么来（2026-12-09）：终端类成员（CodeAgent / Claude / Codex 终端）建好后就在后台等它就绪并记下，
    // 第一条消息不再现场轮询「终端起来了没有」（以前首条要多等 1.5–4.5 秒，最长 60 秒）。只读终端画面，不打字。
    const updated = meetingManager.addSubSession(meetingId, session.id);
    if (!updated) {
      sessionManager.closeSession(session.id);
      return null;
    }
    if (meeting?.groupChat) prewarmGroupMember(sessionManager, session.id, kind);

    if (meeting && meeting.groupChat) {
      const addedIndex = updated.subSessions.indexOf(session.id);
      // 小队开着时只点亮负责人（用户只和负责人说话）：新成员等负责人派活，不推进点亮名单（#97）。
      if (Array.isArray(updated.participants) && addedIndex >= 0 && !squadEnabled(meetingId)) {
        const validParticipants = updated.participants.filter(index =>
          Number.isInteger(index) && index >= 0 && index < updated.subSessions.length
        );
        if (!validParticipants.includes(addedIndex)) validParticipants.push(addedIndex);
        meetingManager.setParticipants(meetingId, [...new Set(validParticipants)].sort((a, b) => a - b));
      }
      if (addedIndex >= 0 && typeof meetingManager.setSlotSpecs === 'function') {
        const latest = meetingManager.getMeeting(meetingId) || updated;
        const slotSpecs = Array.isArray(latest.slotSpecs) ? latest.slotSpecs.slice() : [];
        while (slotSpecs.length < addedIndex) slotSpecs.push(null);
        const currentModel = session.currentModel && typeof session.currentModel === 'object'
          ? session.currentModel.id
          : session.currentModel;
        slotSpecs[addedIndex] = sanitizeMeetingSlot({
          ...opts,
          memberId: opts.memberId || nextMeetingMemberId(slotSpecs, { fillGap: squadEnabled(meetingId), reserved: squadConfigIn({ fs, path, getHubDataDir }, meetingId)?.leaderMemberId }),
          kind,
          model: session.fixedModel || currentModel || opts.model || null,
          deepseekRoute: session.deepseekRoute || opts.deepseekRoute,
          companyGatewayId: session.companyGatewayId || opts.companyGatewayId,
          detail: memberDetail,
          effortExplicit,
        });
        delete slotSpecs[addedIndex].index;
        meetingManager.setSlotSpecs(meetingId, slotSpecs);
      }
    }

    registerSessionForTap(session);
    sendToRenderer('session-created', { session });
    const freshMeeting = meetingManager.getMeeting(meetingId);
    sendToRenderer('meeting-updated', { meeting: freshMeeting || updated });
    return { session, meeting: freshMeeting || updated };
  };
}

function registerMeetingCreateIpc(ipcMain, deps) {
  const {
    ensureLaunchAuth,
    prepareLaunchRoute,
    getHubDataDir,
    groupchat,
    logger = console,
    meetingManager,
    sendToRenderer,
    workspaceService,
  } = deps;
  const addMeetingSubInternal = createMeetingSubAdder(deps);

  ipcMain.handle('create-meeting', async (_e, opts) => {
    const safe = { ...(opts || {}) };
    safe.groupChat = true;
    if(!require('../../core/distribution').featureEnabled('advancedGroupChat')
        && (safe.mode==='dev' || safe.scene==='dev' || safe.orchestration?.enabled || safe.serialWorkflow?.enabled)) {
      throw Error('公司版只提供普通群聊；需要负责人分工时，请在 CodeAgent 会话中使用组队。');
    }
    const devSlots = Array.isArray(safe.slots) ? safe.slots : safe.slotSpecs;
    for (const slot of (Array.isArray(devSlots) ? devSlots : [])) require('../../core/company-ai-policy').assertGroupKind(slot?.kind);
    if (ensureLaunchAuth) {
      // Members with different accounts are checked together; the same account is
      // checked once (LaunchAuth shares the flight and reuses a fresh answer).
      await Promise.all((Array.isArray(devSlots)?devSlots:[])
        .filter(slot => slot?.kind)
        .map(slot => ensureLaunchAuth(slot.kind,{model:slot.model})));
    }
    if (prepareLaunchRoute) {
      await Promise.all((Array.isArray(devSlots)?devSlots:[]).filter(slot => slot?.kind).map(slot => prepareLaunchRoute(slot.kind, { model: slot.model })));
    }
    for (const slot of (Array.isArray(devSlots) ? devSlots : [])) {
      require('../../core/community-provider').assertProviderAvailable(slot && slot.kind);
    }
    // AI 编排模式：首位成员是编排员，其余成员可以没有（编排员按计划自己组队）。
    const orchestration = safe.orchestration && safe.orchestration.enabled === true ? safe.orchestration : null;
    const orchestrationService = orchestration && typeof deps.getOrchestrationService === 'function' ? deps.getOrchestrationService() : null;
    if (orchestration && !orchestrationService) throw new Error('AI 编排服务尚未就绪，请稍后再建群');
    // 负责人（成员 1）只能是挂得上编排工具的种类，否则建出来的负责人没有任何编排工具（审查 P1-3）。
    const leadKind = String((Array.isArray(devSlots) && devSlots[0] && devSlots[0].kind) || '').replace(/-resume$/, '');
    if (orchestration && leadKind && !require('../orchestration/service').MEMBER_KINDS.includes(leadKind)) {
      throw new Error('负责人（成员 1）要选 Claude Code、Codex 或 CodeAgent：别的种类挂不上编排工具，当不了负责人');
    }
    if (orchestration) {
      safe.orchestration = { enabled: true, settings: orchestration.settings || {} };
      safe.serialWorkflow = null;
    } else delete safe.orchestration;
    if (!orchestration && (safe.serialWorkflow?.soloDevelopment || safe.serialWorkflow?.templateId === 'dev-task-solo'
      || (safe.mode === 'dev' && (!Array.isArray(devSlots) || devSlots.length < 2)))) {
      throw new Error('开发群聊至少需要两位成员；单人开发直接用普通会话。');
    }
    const hasCustomTitle = typeof safe.title === 'string' && safe.title.trim().length > 0;
    safe.autoTitlePending = !hasCustomTitle;
    safe.userRenamed = hasCustomTitle;
    // 用户建群时自己选了工作目录（没选就由 Hub 建草稿目录或用默认工作根）：群里的 Kimi 可以预先信任它。
    const workspaceChosen = typeof safe.workspace === 'string' && safe.workspace.trim() !== '';
    if (workspaceService) {
      const workspaceMeta = {
        label: hasCustomTitle ? safe.title.trim() : '未命名群聊',
        select: false,
      };
      if (typeof safe.workspaceDraft === 'boolean') workspaceMeta.draft = safe.workspaceDraft;
      const workspace = workspaceService.resolveForSession(safe.workspace, workspaceMeta);
      safe.workspace = workspace.path;
      safe.workspaceLabel = workspace.label;
    }
    if (Array.isArray(safe.slots) && safe.slots.length > 0) {
      safe.slots = safe.slots.map((slot, index) => sanitizeMeetingSlot(slot, index));
      safe.slotSpecs = safe.slots.map(slot => ({ ...slot }));
      if (safe.groupChat && safe.mode !== 'dev' && !Array.isArray(safe.participants)) {
        safe.participants = safe.slots.map((_, i) => i);
      }
    }
    // Initialization only: adding each session below otherwise selects every new member.
    // Existing rooms and later add-meeting-sub calls keep their own selection behavior.
    const devParticipants = orchestration ? [0]
      : safe.mode === 'dev'
      ? (Array.isArray(safe.participants) ? safe.participants.slice() : [safe.slotSpecs?.[0]?.index ?? 0])
      : null;
    if (devParticipants) safe.participants = devParticipants.slice();
    // 回答来源：只认 'file'（让成员写回答文件）；不选就不带，群聊按默认方式取回答。
    if (safe.answerSource !== 'file') delete safe.answerSource;
    // 群级成员权限模式：只认 'open' / 'safe'；不选就不带，跟随全局设置（默认开放全部权限）。
    if (safe.memberPermissionMode !== 'open' && safe.memberPermissionMode !== 'safe') delete safe.memberPermissionMode;
    const meeting = meetingManager.createMeeting({ ...safe, creationPending: !!safe.slots?.length });

    if (Array.isArray(safe.slots) && safe.slots.length > 0) {
      const errors = [], successfulSlots = [], successfulIndices = [];
      for (const [slotIndex, slot] of safe.slots.entries()) {
        try {
          const orchestratorOpts = orchestration && slotIndex === 0 ? orchestrationService.launchOptions(slot.kind) : null;
          const added = await addMeetingSubInternal(
            meeting.id,
            slot.kind,
            { ...sessionOptionsForMeetingSlot(slot, safe.workspace), memberId: slot.memberId, ...(orchestratorOpts || {}),
              ...(workspaceChosen ? { groupWorkspaceExplicit: true } : {}) },
          );
          if (added?.session) {
            successfulSlots.push({ ...slot, index: successfulSlots.length, model: added.session.fixedModel || slot.model });
            successfulIndices.push(slotIndex);
          }
        } catch (err) {
          errors.push({ slot, message: err && err.message || String(err) });
          logger.warn('[create-meeting] add-sub failed for slot', slot, err && err.message);
          if (orchestration && slotIndex === 0) break;
        }
      }
      if (devParticipants) meetingManager.setParticipants(meeting.id, devParticipants.map(index => successfulIndices.indexOf(index)).filter(index => index >= 0));
      const finalMeeting = meetingManager.getMeeting(meeting.id);
      const subCount = finalMeeting ? (finalMeeting.subSessions || []).length : 0;
      if (subCount === 0) {
        try { meetingManager.closeMeeting(meeting.id); } catch (err) { logger.warn('[create-meeting] close empty meeting failed:', err.message); }
        try { groupchat.cleanup?.(getHubDataDir(), meeting.id); } catch {}
        const detail = errors.map(er => `· ${er.slot.kind}（${er.slot.model || 'default'}）：${er.message}`).join('\n');
        throw new Error('所有子会话创建失败：\n' + (detail || '（未知原因）'));
      }
      meetingManager.updateMeeting(meeting.id, { creationPending: false });
      meetingManager.setSlotSpecs(meeting.id, successfulSlots);
      if (orchestration) {
        try { orchestrationService.onMeetingCreated(meeting.id); }
        catch (err) {
          for (const sid of (meetingManager.getMeeting(meeting.id)?.subSessions || [])) { try { deps.sessionManager.closeSession(sid); } catch {} }
          try { meetingManager.closeMeeting(meeting.id); } catch {}
          try { groupchat.cleanup?.(getHubDataDir(), meeting.id); } catch {}
          const detail = errors.map(er => `${er.slot.kind}：${er.message}`).join('；');
          throw new Error('编排员没有创建成功：' + (detail || err.message));
        }
      }
      if (errors.length > 0) {
        sendToRenderer('meeting-created-with-errors', { meeting: meetingManager.getMeeting(meeting.id) || finalMeeting, errors });
      }
      // 取最新：编排群在上面登记了编排员身份。
      sendToRenderer('meeting-created', { meeting: meetingManager.getMeeting(meeting.id) || finalMeeting });
    } else {
      sendToRenderer('meeting-created', { meeting });
    }

    return meetingManager.getMeeting(meeting.id) || meeting;
  });

  ipcMain.handle('add-meeting-sub', async (_e, args = {}) => {
    const { meetingId, kind, model } = args;
    const raw = { ...(args.opts || {}) };
    if (model && !raw.model) raw.model = model;
    // 与建群同一个白名单（sanitizeMeetingSlot），再放行启动中心本来就会带的账号固定字段，不把渲染层对象整份传进来。
    const { cwd: _cwd, ...launch } = sessionOptionsForMeetingSlot({ ...raw, kind }, raw.cwd);
    const opts = { ...addMemberPassthrough(kind, raw), ...launch };
    if (raw.effortExplicit === true) opts.effortExplicit = true; // 只记进成员规格，addMeetingSubInternal 取走
    if (!opts.cwd) delete opts.cwd;
    return addMeetingSubInternal(meetingId, kind, opts);
  });

  // 这位成员现在能不能「带新配置原地重启」（与 session-handlers restartAuthorizedSession 的判断一致）：
  //   overrides = 带新参数冷重启；relaunch = ACP 共享后端，按会话记录（已同步新配置，含待生效的模型）重拉；
  //   native = 原生后端（Codex app-server、Claude 结构化）原地重连不重读参数，只能等它休眠后恢复；dormant = 已休眠，恢复时即用新配置。
  function restartSupport(sid) {
    const sm = deps.sessionManager;
    const session = sm?.getSession?.(sid);
    if (!session) return { kind: 'dormant' };
    if (sm.isChannelManaged?.(sid)) return { kind: 'overrides' };
    // 命令行跑的 ACP 会话（DSH 终端、Qwen、GLM：isCliProvider）可以带覆盖参数重启；共享后端的卡片会话（CodeAgent / DSH 卡片）只能按记录重拉。
    if (session.runtimeBackend === 'acp') return sm.getNativeSession?.(sid)?.isCliProvider ? { kind: 'overrides' } : { kind: 'relaunch' };
    const nativeCodex = sm.getNativeSession?.(sid) || sm.getNativeCodex?.(sid);
    if (session.runtimeBackend === 'codex-app-server' || session.runtimeBackend === 'claude-stream-json'
        || (nativeCodex && !nativeCodex.isCliProvider) || sm.getNativeClaude?.(sid)) return { kind: 'native', backend: session.runtimeBackend || 'native' };
    return { kind: 'overrides' };
  }

  // 已有群改某位成员的详细配置。只写用户这次实际改动的模型那一组字段（changed），没改的不拿建群时的旧规格覆盖；
  // 详细配置（detail）整份按这次的选择。换 AI 种类不在这里做（那是换人）：kind 必须和原成员一致。
  ipcMain.handle('meeting-member:update-spec', async (_e, args = {}) => {
    const meeting = meetingManager.getMeeting(args.meetingId);
    const index = Number(args.index);
    if (!meeting || !meeting.groupChat) return { ok: false, message: '群聊不存在或已关闭' };
    if (!Number.isInteger(index) || index < 0 || index >= (meeting.subSessions || []).length) return { ok: false, message: '找不到这位成员' };
    const specs = Array.isArray(meeting.slotSpecs) ? meeting.slotSpecs.slice() : [];
    const old = specs[index] || {};
    const sid = meeting.subSessions[index];
    // 老群的成员规格没存种类，成员又常在休眠：从会话文件里取。
    const kind = String(old.kind || liveSessionRecord(deps, sid)?.kind || '').replace(/-resume$/, '');
    if (!kind || (args.spec?.kind && String(args.spec.kind).replace(/-resume$/, '') !== kind)) return { ok: false, message: '成员的 AI 种类不能在这里改，请移除后重新添加' };
    const changed = changedSpecKeys(args.changed);
    const picked = Object.fromEntries(changed.filter(key => args.spec && key in args.spec).map(key => [key, args.spec[key]]));
    // 改了 MCP：显式标记随之带上（Claude 的 None 只在显式时生效），否则改成 None 会被白名单当成「没选」丢掉。
    if (changed.includes('mcpProfile')) picked.mcpProfileExplicit = args.spec?.mcpProfileExplicit === true || picked.mcpProfile === 'none';
    // 改了思考强度：显式标记随之带上，否则存进规格时被白名单丢掉（#2990）。
    if (changed.includes('effort')) picked.effortExplicit = args.spec?.effortExplicit === true;
    const { detail: oldDetail, ...oldRest } = old;
    const detail = { ...(args.spec?.detail && typeof args.spec.detail === 'object' ? args.spec.detail : {}) };
    // 账号与运行方式：编辑已有成员时不改（要换请移除后重新添加），沿用原规格里的值。
    for (const key of NON_RESTARTABLE_KEYS) {
      if (oldDetail && key in oldDetail) detail[key] = oldDetail[key];
      else delete detail[key];
    }
    // 编排、工作流、小队、开发群的成员由自动流程驱动、没人盯终端：不收权限档（与新建成员同一口径）。
    const plain = isPlainGroupChat(meeting, { squadEnabled: id => squadEnabledIn(deps, id) });
    if (!plain) delete detail.permissionMode;
    // 已绑定会话的 CodeAgent 终端成员：CLI 续接旧会话沿用开会话时的权限（core/session-permission-switch.js），重启换不了，沿用原值。
    if (codeagentTerminalBound(kind, liveSessionRecord(deps, sid))) {
      if (oldDetail && 'permissionMode' in oldDetail) detail.permissionMode = oldDetail.permissionMode;
      else delete detail.permissionMode;
    }
    const next = sanitizeMeetingSlot({ ...oldRest, ...picked, detail, kind, memberId: old.memberId || `m${index + 1}` }, index);
    delete next.index;
    // 显示名等非启动字段原样保留。
    for (const key of ['displayName', 'title']) if (old[key] !== undefined) next[key] = old[key];
    // 会话重启、休眠恢复读的是会话自己的记录，不读 slotSpecs：把这次改动的、能在恢复时生效的字段写进会话记录。
    // 正在运行的改内存记录（随后落盘）；已休眠的直接改会话文件，恢复时读到。
    const metaPatch = memberMetaPatch(next, changed);
    // 会话记录里真的写进了会影响启动的改动（强度、MCP、快速模式、速度档、DeepSeek 接入、权限、目录限制）：
    // 标记「启动配置待生效」，「立即重启」据此按当前配置原地重建。账号、运行方式这类不随重启生效的字段先滤掉，
    // 免得直接调 IPC 时误带。只改模型不标记：另记「待生效的模型」（pendingModel），下一次启动用掉。
    const launchOnly = opts => JSON.stringify(Object.fromEntries(Object.entries(opts || {})
      .filter(([key]) => !NON_RESTARTABLE_KEYS.includes(key))));
    const specChanged = changed.some(key => key !== 'model' && !NON_RESTARTABLE_KEYS.includes(key) && key in metaPatch);
    const detailChanged = launchOnly(memberDetailSessionOpts(sanitizeMemberDetail(kind, oldDetail)))
      !== launchOnly(memberDetailSessionOpts(next.detail));
    if (specChanged || detailChanged) metaPatch.launchConfigPending = true;
    // 当场换的型号已下架：不保存，说明可选的，成员照旧用原来的。
    if (changed.includes('model') && next.model) {
      const problem = require('../../core/retired-launch-model').namedModelProblem(liveSessionRecord(deps, sid) || { kind }, next.model, require('../../core/hub-config').getConfig());
      if (problem) return { ok: false, error: 'model-unavailable', message: problem };
    }
    if (changed.includes('model')) metaPatch.pendingModel = require('../../core/pending-member-model').clean({ id: next.model, at: Date.now() }) || undefined;
    // 先写会话文件，写成了再改内存记录和成员规格：写不成就如实报错、什么都不改，不出现「提示已保存、恢复后却是旧配置」。
    // 整段排进这个会话的写入队列：已经在途的旧快照先写完，不会晚于这次保存把新配置盖回去。
    let undoFile = null;
    const store = require('../../core/session-store');
    try {
      if (sid && Object.keys(metaPatch).length) await store.withWriteLock(sid, () => { try {
        const saved = store.loadSessionFile(sid, { strict: true });
        if (saved) {
          store.saveSessionFile(sid, { ...saved, ...metaPatch }); store.cancelDirty?.(sid); // 写成了才撤掉排队的旧快照
          undoFile = () => store.saveSessionFile(sid, saved);
        } else if (!deps.sessionManager?.getSession?.(sid)) {
          const fallback = (deps.getLastPersistedSessions?.() || []).find(s => s && (s.hubId || s.id) === sid);
          if (fallback) {
            const priorCopy = { ...fallback };
            store.saveSessionFile(sid, { ...fallback, hubId: sid, ...metaPatch }); store.cancelDirty?.(sid);
            Object.assign(fallback, metaPatch);
            undoFile = () => { store.deleteSessionFile(sid); Object.keys(fallback).forEach(k => delete fallback[k]); Object.assign(fallback, priorCopy); };
          }
        }
        // 运行中的成员：改内存记录，同时把会话文件当场写好——重启、恢复先读会话文件（resume-session-handlers），
        // 目录限制又不随重启覆盖参数生效（PROTECTED_OVERRIDE_KEYS），只靠内存记录异步落盘会被旧文件盖回。
        if (deps.sessionManager?.getSession?.(sid)) {
          deps.sessionManager.updateSessionMeta?.(sid, metaPatch);
          // 有的会话类型改了记录主进程不转发给界面（main.js session-updated 监听），这里补发一次，界面快照随之更新。
          const updated = deps.sessionManager.getSession(sid);
          if (updated) sendToRenderer('session-updated', { session: updated });
        }
      } catch (error) {
        try { undoFile?.(); } catch (undoError) { logger.warn?.('[meeting-member] 会话文件没能改回：', undoError && undoError.message); }
        throw error;
      } });
    } catch (error) {
      logger.warn?.('[meeting-member] sync session meta failed:', error && error.message);
      return { ok: false, error: 'session-save-failed', message: `会话记录没有写成（${error?.code || error?.message || error}），成员配置没有改动` };
    }
    // 排队等写入期间群里可能加减过成员：按最新的成员表找回这位成员的位置，别人的规格用最新的。
    const latest = meetingManager.getMeeting(meeting.id);
    const at = !latest ? -1 : (latest.subSessions || [])[index] === sid ? index : (latest.subSessions || []).indexOf(sid);
    if (at < 0) return { ok: false, message: '这位成员已经不在群里，配置没有保存' };
    const latestSpecs = Array.isArray(latest.slotSpecs) ? latest.slotSpecs.slice() : [];
    while (latestSpecs.length < at) latestSpecs.push(null);
    latestSpecs[at] = next;
    meetingManager.setSlotSpecs(meeting.id, latestSpecs);
    const fresh = meetingManager.getMeeting(meeting.id);
    sendToRenderer('meeting-updated', { meeting: fresh });
    return { ok: true, meeting: fresh, spec: next, changed, restart: restartSupport(sid) };
  });

  // 打开编辑弹窗前问一次：这个群是不是普通群聊（小队模式只有主进程看得到），这位成员是不是已绑定会话的 CodeAgent 终端。
  ipcMain.handle('meeting-member:edit-info', async (_e, args = {}) => {
    const meeting = meetingManager.getMeeting(args.meetingId);
    const index = Number(args.index);
    if (!meeting || !meeting.groupChat || !Number.isInteger(index)) return { ok: false };
    const sid = (meeting.subSessions || [])[index];
    const kind = String((meeting.slotSpecs || [])[index]?.kind || liveSessionRecord(deps, sid)?.kind || '');
    return { ok: true, plain: isPlainGroupChat(meeting, { squadEnabled: id => squadEnabledIn(deps, id) }),
      codeagentTerminal: codeagentTerminalBound(kind, liveSessionRecord(deps, sid)) };
  });

  // 「立即重启」：只带这次改动的字段（changed）和详细配置，休眠后按原会话恢复，对话历史保留。
  ipcMain.handle('meeting-member:restart', async (_e, args = {}) => {
    const meeting = meetingManager.getMeeting(args.meetingId);
    const index = Number(args.index);
    const sid = meeting && Number.isInteger(index) ? (meeting.subSessions || [])[index] : null;
    if (!sid) return { ok: false, message: '找不到这位成员' };
    if (typeof deps.restartSession !== 'function') return { ok: false, message: '重启服务尚未就绪，请稍后再试' };
    const support = restartSupport(sid);
    if (support.kind === 'dormant') return { ok: true, note: '这位成员已休眠，下次恢复时直接用新配置。' };
    if (support.kind === 'native') return { ok: false, unsupported: true, message: '这位成员是原生后端会话，原地重启不会换配置；新配置已保存，等它下次休眠后恢复时生效。' };
    const spec = (meeting.slotSpecs || [])[index];
    const overrides = spec ? restartOverridesFor(spec, changedSpecKeys(args.changed)) : {};
    if (isPlainGroupChat(meeting, { squadEnabled: id => squadEnabledIn(deps, id) })) overrides.groupChatMember = true;
    else if ('permissionMode' in overrides) overrides.permissionMode = 'bypassPermissions';
    try {
      const result = support.kind === 'relaunch'
        ? await deps.restartSession(sid, null, { relaunch: true, reason: 'member-detail' })
        : await deps.restartSession(sid, Object.keys(overrides).length ? overrides : null, { relaunch: true, reason: 'member-detail' });
      if (result && result.error === 'restart-overrides-unsupported') {
        return { ok: false, unsupported: true, message: '这位成员的会话类型原地重启不会换配置；新配置已保存，等它下次休眠后恢复时生效。' };
      }
      if (result && result.ok === false) return { ok: false, message: result.message || '重启失败' };
      return { ok: true };
    } catch (error) { return { ok: false, message: error && error.message || String(error) }; }
  });

  // 「让这位成员可写」/「改回只读」（原讨论群入口，负责人 #1036）。E7（2026-12-11）起群聊不再有只读的讨论群：
  // 成员一律可写（旧讨论群成员的只读标记在启动时摘掉，core/session-manager.js），这里只回答现状，不再改标记、不重启。
  ipcMain.handle('meeting-member:set-writable', async (_e, args = {}) => {
    const meeting = meetingManager.getMeeting(args.meetingId);
    if (!meeting || !meeting.groupChat) return { ok: false, message: '群聊不存在或已关闭' };
    if (args.writable === false) return { ok: false, message: '群聊成员一律可写（已取消只读的讨论群），不能单独设为只读。' };
    return { ok: true, writable: true, restarted: false, note: '群聊成员本来就可写。' };
  });

  // 群级「回答来源」：'file' = 卡片成员也写回答文件（老方式）；其他值 = 默认（直接取卡片回答）。字段与行为由群聊后端定义。
  ipcMain.handle('meeting:set-answer-source', async (_e, args = {}) => {
    const meeting = meetingManager.getMeeting(args.meetingId);
    if (!meeting || !meeting.groupChat) return { ok: false, message: '群聊不存在或已关闭' };
    if (meeting.answerSource === 'transcript') return { ok: false, message: '这个群用的是记录直取（诊断用），不在这里切换' };
    const value = args.answerSource === 'file' ? 'file' : null;
    const updated = meetingManager.updateMeeting(meeting.id, { answerSource: value });
    const fresh = meetingManager.getMeeting(meeting.id) || updated;
    if ((fresh?.answerSource || null) !== value) return { ok: false, message: '当前版本还不支持切换回答来源' };
    sendToRenderer('meeting-updated', { meeting: fresh });
    return { ok: true, meeting: fresh };
  });

  return { addMeetingSubInternal };
}

module.exports = {
  prewarmGroupMember,
  isPlainGroupChat,
  squadEnabledIn,
  changedSpecKeys,
  restartOverridesFor,
  memberMetaPatch,
  addMemberPassthrough,
  sanitizeMemberDetail,
  memberDetailSessionOpts,
  restartOverridesForSlot,
  createMeetingSubAdder,
  registerMeetingCreateIpc,
  sanitizeMeetingSlot,
  sessionOptionsForMeetingSlot,
  nextMeetingMemberId,
};
