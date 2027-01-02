'use strict';

/**
 * 「从一个已有会话分支出一个新会话」需要准备的东西，抽成一处。
 *
 * 2026-09-17 之前这段逻辑只长在 `fork-session` 这个 IPC 里。现在有三个入口要用它：
 *   1. 单会话分支（原有的 Ctrl 快捷键）
 *   2. 把已有会话分支进某个群聊（新）
 *   3. 整个群聊一起分支（新，对每位成员各做一次）
 *
 * 复制三份必然走散——尤其是 effort / mcpProfile / fastMode / speedTier 这几个
 * 「不跟着分支走就会被悄悄打回默认值」的字段，历史上已经为它们补过好几次。
 *
 * 这里只负责算出 { kind, opts }，不创建任何会话、不碰 sessionManager。
 * ACP 家族需要先向原生侧要一个 fork 句柄，调用方拿到 needsAcpFork 自己去要。
 */

const {
  nativeSessionIdentity,
  sessionModelId,
  sessionProviderFamily,
  supportsForkSession,
} = require('./session-capabilities.js');
const { buildBranchSessionTitle, nextBranchIndex } = require('./branch-session-titles.js');

const NATIVE_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isSafeNativeSessionId(value) {
  return typeof value === 'string' && NATIVE_SESSION_ID_RE.test(value);
}

/**
 * @param {object} params.source          原会话（活跃或休眠的持久记录都行）
 * @param {object[]} params.siblingPool   现存 + 已持久化的会话，用来给分支编号
 * @param {object} [params.meeting]       原会话所属群聊（决定分支标题的措辞）
 * @param {string} [params.rendererTitle] 用户此刻看到的标题，优先于存档标题
 * @param {object} [params.overrides]     覆盖项：title / cwd / meetingId 等
 * @param {string} [params.runtimeKind]   deepseek 旧 Claude 运行时的判定结果
 */
function planSessionFork({ source, siblingPool = [], meeting = null, rendererTitle = null, overrides = {}, runtimeKind = '' } = {}) {
  if (!source) {
    return { ok: false, error: 'session-not-found', message: '当前会话不存在或尚未启动' };
  }
  if (!supportsForkSession(source)) {
    return {
      ok: false,
      error: 'unsupported-kind',
      message: '仅支持 Claude Code、DeepSeek、Codex、CodeAgent 和 Antigravity 会话创建分支（Kimi CLI 无 fork 能力；旧 Gemini CLI 历史也不能分支）',
    };
  }
  const identity = nativeSessionIdentity(source);
  const nativeSessionId = identity && identity.value;
  if (!isSafeNativeSessionId(nativeSessionId)) {
    return {
      ok: false,
      error: 'native-session-id-missing',
      message: '当前会话尚未绑定原生会话 ID，请等待本轮回答完成后重试',
    };
  }

  const isDeepSeek = source.kind === 'deepseek' || source.kind === 'deepseek-resume';
  const providerFamily = sessionProviderFamily(source);
  const branchIndex = nextBranchIndex(source.id, siblingPool);
  const resolvedTitle = buildBranchSessionTitle({ rendererTitle, source, meeting, branchIndex });

  const opts = {
    ...(source.runtimeBackend === 'claude-stream-json' ? source.nativeConfig : {}),
    title: resolvedTitle.title,
    cwd: source.cwd,
    branchSourceSessionId: source.id,
    branchIndex,
    branchAutoTitlePending: resolvedTitle.branchAutoTitlePending,
    // Prefer the exact title visible to the user. A generic group member name
    // (for example Codex 2) inherits the owning meeting title; a truly unnamed
    // standalone parent stays pending and is named from the branch's first prompt.
    autoTitleGenerated: resolvedTitle.autoTitleGenerated,
  };
  const sourceModel = sessionModelId(source);
  Object.assign(opts, require('./cli-api-profiles').metadata(source));
  Object.assign(opts, require('./codeagent-model-choice').routeFields(source));
  if (sourceModel) opts.model = sourceModel;
  // 分支必须继承 effort，否则从 low/medium 会话拉分支会被打回默认 max。
  if (source.effort) opts.effort = source.effort;
  // 任务档（精简 / 标准）也跟着分支走：不带的话分支里不再注入档位规则，输入框旁的档位按钮也会消失（三档补审）。
  if (!meeting && require('./task-mode').modeFor(source)) opts.taskMode = source.taskMode;
  if (source.codexApprovalPolicy) opts.approvalPolicy = source.codexApprovalPolicy;
  if (source.codexSandbox) opts.sandbox = source.codexSandbox;
  // 同理：MCP 档位和 fast 开关也要跟着分支走，否则从 Lean/关 fast 的会话
  // 拉出来的分支会被悄悄拉回 Full / 开 fast。
  const carriedMcp = require('./claude-mcp-profile.js').carriedMcpProfile(source.kind, source); // C16 r2：旧版误落盘的 CodeAgent none 不传给分支
  if (carriedMcp) opts.mcpProfile = carriedMcp;
  // 分支（含 CodeAgent 截断分支）沿用源会话的权限模式，不悄悄变回完全放开。
  // 分支到群聊的成员没人盯终端，不带（createSession 对群聊成员也会再去掉一次）。
  if (source.permissionMode && source.autonomous !== true && !meeting) opts.permissionMode = source.permissionMode;
  if (source.workspaceGuard === true && !meeting) opts.workspaceGuard = true;
  if (source.fastMode === false) opts.fastMode = false;
  if (source.codexSpeedTier) opts.codexSpeedTier = source.codexSpeedTier;
  if (typeof source.contextMax === 'number') opts.contextMax = source.contextMax;
  if (source.contextWindowOverride) opts.contextWindowOverride = source.contextWindowOverride;

  let kind;
  let needsAcpFork = false;
  if (providerFamily === 'acp') {
    kind = source.kind.replace(/-resume$/, '');
    needsAcpFork = true;
    if (kind==='deepseek-acp' && source.runtimeBackend==='acp' && source.acpCapabilities?.sessionCapabilities?.fork?.dshNative) {
      const scope=require('./dsh-scope').validScope(source.dshScope || source.cardScope);
      if (scope) Object.assign(opts,{dshScope:scope,cardScope:scope});
      opts.cardRunMode='card';
      if (source.channelPrimary==='structured') opts.channelPrimary='structured';
    }
    if (kind === 'deepseek-acp' && source.deepseekRoute) opts.deepseekRoute = source.deepseekRoute;
  } else if (providerFamily === 'gemini') {
    kind = 'gemini';
    opts.antigravityForkFrom = nativeSessionId;
    opts.antigravityProfile = source.antigravityProfile || 'default';
    opts.antigravityProfileLabel = source.antigravityProfileLabel || null;
    opts.antigravityProfileHome = source.antigravityProfileHome || null;
  } else if (providerFamily === 'claude') {
    // 公司 Code Agent 与 Claude 同属 Claude 家族，分支必须仍是 Code Agent，不能变成 Claude 会话。
    const sourceKind = String(source.kind || '');
    kind = isDeepSeek ? 'deepseek' : sourceKind.startsWith('deepseek-claude') ? 'deepseek-claude' : sourceKind.startsWith('codeagent') ? 'codeagent' : 'claude';
    // 模型元数据随分支展示，CLI 的当前模型由原生分支恢复，不再次自动操作 /model。
    if (kind === 'codeagent') opts.codeagentModelPick = false;
    // 外接工具选择（不加载 / 用到才加载）也跟着分支走：分支不算全新启动，不带就按加载处理（338 合车审查 P1-1）；老会话没有这个字段就不带，保持原行为。
    if (kind === 'codeagent' && (source.codeagentTools === 'none' || source.codeagentTools === 'all')) opts.codeagentTools = source.codeagentTools;
    // 号池会话的历史在那个号的目录里，分支也留在同一个号。
    if (kind === 'codeagent' && source.codeagentPoolAccount) opts.codeagentPoolAccount = source.codeagentPoolAccount;
    // DeepSeek on Claude Code 的分支沿用同一条接入方式。
    if (kind === 'deepseek-claude' && source.deepseekRoute) opts.deepseekRoute = source.deepseekRoute;
    opts.forkCCSessionId = nativeSessionId;
    if (kind === 'claude') {
      if (source.claudeProfile) opts.claudeProfile = source.claudeProfile;
      if (source.claudeConfigDir) opts.claudeConfigDir = source.claudeConfigDir;
      if (source.transcriptPath) opts.resumeTranscriptPath = source.transcriptPath;
    }
    if (String(runtimeKind || '').startsWith('deepseek-legacy')) opts.deepseekLegacyClaude = true;
  } else {
    kind = isDeepSeek ? 'deepseek' : 'codex';
    if (source.codexProfile) opts.codexProfile = source.codexProfile;
    if (source.codexSessionsRoot) opts.codexSessionsRoot = source.codexSessionsRoot;
    if (source.transcriptPath) opts.resumeTranscriptPath = source.transcriptPath;
    opts.codexForkSid = nativeSessionId;
  }
  // 公司模型会话固定用的号（启动中心选的）：分支也固定用它（和 CodeAgent 号池会话一致）。
  if (['claude', 'codex', 'deepseek-acp'].includes(kind) && source.companyProxyAccount) opts.companyProxyAccount = source.companyProxyAccount;
  // 点名了 API 源的会话：分支也走同一个源（R2）。
  if (['claude', 'codex', 'deepseek-acp'].includes(kind) && source.companyRoute === 'proxy' && source.companyUpstream === 'gateway') {
    Object.assign(opts, { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: source.companyGatewayId || 'default' });
  } else if (['claude', 'codex', 'deepseek-acp'].includes(kind) && source.companyRoute === 'proxy') {
    // 公司模型（CodeAgent 账号）会话：分支也固定在公司模型线路（core/api-source-route.js companyPinned，2026-12-09 审查 P1-4）。
    opts.companyRoute = 'proxy';
  }

  // overrides 里给 null 表示「这一项不要」——整群分支就靠它去掉分支标题那套：
  // 群聊标题已经写了「（分支N）」，成员再各自叫「分支1: <源群聊名>」会全部重名。
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value === undefined) continue;
    if (value === null) delete opts[key];
    else opts[key] = value;
  }

  return { ok: true, kind, opts, providerFamily, needsAcpFork, nativeSessionId, branchIndex };
}

module.exports = { isSafeNativeSessionId, planSessionFork };
