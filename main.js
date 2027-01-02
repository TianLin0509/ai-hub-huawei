// Windows 上改名替换遇到短暂占用（EPERM/EBUSY）稍等重试，必须在其他模块加载前装上（core/fs-rename-retry.js）。
require('./core/fs-rename-retry').install();
const { app, BrowserWindow, BaseWindow, ipcMain, clipboard, dialog, nativeImage, screen, shell, Menu, Tray, crashReporter, protocol, net, powerMonitor } = require('electron');
// 「个人」页计分：必须在注册任何 IPC 之前装上，之后注册的功能入口才会被记到（main/profile-controller.js）。
const profileTap = require('./main/profile-controller').installProfileTap(ipcMain);
let profileController = null;
const path = require('path');
const { fileURLToPath } = require('url');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const os = require('os');
// Opt-in main-process CPU profile for isolated performance runs; inert unless
// HUB_MAIN_CPU_PROFILE is set (see core/main-cpu-profiler.js).
if (process.env.HUB_MAIN_CPU_PROFILE) {
  require('./core/main-cpu-profiler.js').startMainCpuProfiler({ dataDir: require('./core/data-dir.js').getHubDataDir() });
}

// 只在连续阻塞时抓现场，手动性能分析期间避免争用 inspector。
let mainHangWatchdog;
if (!process.env.HUB_MAIN_CPU_PROFILE) {
  try {
    mainHangWatchdog = require('./core/main-hang-watchdog').startMainHangWatchdog({ dataDir: require('./core/data-dir').getHubDataDir() });
  }
  catch (error) { console.warn('[hub] watchdog unavailable', error.code); }
}

// Chromium 调试端口（CDP）：2026-12-09 起按需开启（安全评审 P0-2：本机任意进程可经它读取 Hub 全部分区的 Cookie）。
//   默认不开；救援 / 调试时设环境变量 CLAUDE_HUB_ENABLE_CDP=1 重启 Hub，端口（OS 自动分配）写进 <dataDir>/control/<pid>.json 的 cdpPort。
//   日常救援脚本 tools/hub-escape.ps1 走 hookPort + token，不需要这个端口。
//   E2E（hub-launcher）命令行自带 --remote-debugging-port，照常可用、不重复追加。CLAUDE_HUB_NO_CDP=1 仍强制关。
//   必须在 app.whenReady() 之前 appendSwitch 才生效。
const _cdpMode = require('./core/hub-control.js').cdpMode({ commandLine: app.commandLine });
// 不开调试端口时撤回命令行带来的开关（含大写、`/` 前缀等任何形态）：CLAUDE_HUB_NO_CDP=1 + 命令行端口时端口真的不监听（复审 P1-1，
// 必须在 whenReady 之前；Electron 41 实测 removeSwitch 后 hasSwitch=false、端口连接拒绝）。
if (!_cdpMode.enabled && typeof app.commandLine.removeSwitch === 'function' && app.commandLine.hasSwitch('remote-debugging-port')) {
  app.commandLine.removeSwitch('remote-debugging-port');
  console.log('[hub-control] remote-debugging-port switch removed (CDP off)');
}
// 启动时先删上次留下的 DevToolsActivePort（Chromium 开端口后会重写）：不开端口时不留陈旧端口号；
// 开端口时避免下面读到上一次的旧端口（复审细则 ③）。userData 已由 main-bootstrap.js 设好；共享 userData 的另一个 Hub 开着端口时不删（复审 P2-1）。
try { require('./core/hub-control.js').removeStaleDevToolsActivePort(app.getPath('userData'), undefined, { dataDir: require('./core/data-dir.js').getHubDataDir() }); } catch { /* 读不到路径就跳过 */ }
if (_cdpMode.append) {
  app.commandLine.appendSwitch('remote-debugging-port', '0');
}
// 公司版内置 W3 分区启动开关：必须在 app.whenReady() 之前注册，放行登录站访问本机 SPES5 免密回环端口并声明可信域认证白名单。
try {
  if (require('./core/distribution').target === 'company') {
    const cd = require('./core/company-domain');
    const dataDir = require('./core/data-dir.js').getHubDataDir();
    require('./main/w3-builtin-browser').configureW3AppSwitches(app, {
      domains: [cd.DEFAULT_DOMAIN, cd.PARTNER_W3_DOMAIN, cd.knownW3Domain(dataDir).domain],
    });
  }
} catch { /* 非公司版或早期环境读取失败时跳过 */ }
const { SessionManager, clearSessionManagerConfigCache } = require('./core/session-manager.js');
const { WorkspaceService, normalizeKey: normalizeWorkspaceKey } = require('./core/workspace-service.js');
const stateStore = require('./core/state-store.js');
stateStore.onSaveHealth(({ stalled }) => {
  const key = 'state-save-failed';
  if (!stalled) return sendToRenderer('session-notice', { dismissKey: key });
  if (!global.__bootStorageRetryActive) sendToRenderer('session-notice', {
    message: '连续两分钟未能保存会话，正重试。请检查磁盘空间和权限。', level: 'error', persistent: true, noticeKind: 'data-risk', noticeKey: key, reasonKey: key,
  });
});
const { primeV8MemoryPoolForExit } = require('./core/v8-exit-guard.js');
const { getHubDataDir, isIsolatedHub, getMeetingWorkspaceDir } = require('./core/data-dir.js');
// 版本回退后的「一键还原」（2026-11-16；R42 恢复，core/app-update/version-catalog.js）：数据库打开前把登记过的备份拷回数据目录。
try { const restored = require('./core/app-update/version-catalog.js').applyPendingRestore(getHubDataDir()); if (restored) console.log('[app-update] 回退备份还原：', JSON.stringify(restored)); } catch (error) { console.warn('[app-update] 回退备份还原失败：', error && error.message); }
const {
  appendManagedLaunchAudit,
  inspectManagedLaunchAudit,
  managedLaunchAuditPath,
} = require('./core/managed-launch-audit.js');
const { spawn } = require('child_process');
const { launchHubInstance } = require('./core/hub-instance-launcher.js');
const hubInstancePrompt = require('./core/hub-instance-prompt.js');
const { askHubDecision } = require('./main/hub-decision');
// 统一进程启动时间戳口径（#2968）：控制文件、/api/instance-focus 与多开探测共用进程启动时刻。
const HUB_PROCESS_STARTED_AT = hubInstancePrompt.getProcessStartedAt();
// 多开切换提示（#2968）在 createWindow 与后台服务启动之前完成：选「切过去」即快速退出，绝不先起后台子进程或弹第二个窗口。
let _resolveStartupProceed = null;
const startupProceed = new Promise((resolve) => { _resolveStartupProceed = resolve; });
function settleStartupProceed(proceed) {
  if (!_resolveStartupProceed) return;
  const fn = _resolveStartupProceed;
  _resolveStartupProceed = null;
  fn(proceed === true);
}
function afterStartupProceed(fn) {
  return app.whenReady().then(() => startupProceed).then((proceed) => (proceed ? fn() : undefined));
}
const {
  HUB_APP_USER_MODEL_ID,
  ensureWindowsShellIntegration,
  startWindowsShellIntegrationWatchdog,
} = require('./core/windows-shell-integration.js');
const {
  describeBrandingHealth,
  resolveHubLaunchExePath,
} = require('./core/hub-exe-branding.js');
const { isPackagedHubRuntime } = require('./core/electron-runtime-mode.js');
const {
  ensureClaudeHookIntegration,
  startClaudeHookIntegrationWatchdog,
} = require('./core/claude-hook-integration.js');
const { cleanupFileClaimsTmp } = require('./core/file-claims-tmp-cleanup.js');
const hubControl = require('./core/hub-control.js');
const { MeetingRoomManager } = require('./core/meeting-room.js');
const meetingStore = require('./core/meeting-store.js');
const sessionStore = require('./core/session-store.js');
const { TranscriptTap } = require('./core/transcript-tap');
const { CompletionNotifier } = require('./core/completion-notifier.js');
const { createHtmlArtifactPreviewRenderer } = require('./core/html-artifact-preview.js');
const { normalizeEventTime, sessionNeedsUserInput } = require('./core/session-attention-state.js');
const { createUsageFilter } = require('./core/usage-filter.js');
const scenes = require('./core/group-chat-scenes.js');
const groupchat = require('./core/group-chat-orchestrator.js');
const cliReadyDetector = require('./core/group-chat-cli-ready-detector.js');
const { getConfig: getHubConfig } = require('./core/hub-config.js');
// 「Hub 工作文件根目录」要在任何模块按它算路径之前定好：下面的搜索索引、聊天记录 md、粘贴图片目录
// 都在模块加载期就取路径（core/data-dir.js），晚定会让同一进程前后用两个位置。
require('./core/work-file-root').configureAtStartup(getHubConfig().workFileRoot, getHubConfig().workFileRootHistory);
const {
  createFixtureProbe: createNetworkEgressFixtureProbe,
  createNetworkEgressMonitor,
} = require('./core/network-egress-monitor.js');
const {
  resolveCodexUsageScope,
  attachCodexUsageScope,
  filterUsageCacheForCodexScope,
} = require('./core/codex-usage-scope.js');
const { ALL_AI_KINDS, isClaudeFamily, isCodexCliKind, isKimiCliKind, isCodeAgentKind, SLOT_IDS, KIND_LABELS, getSlotPromptName, getSlotDisplayLabel, slotIdToIndex, slotIndexToId } = require('./core/ai-kinds.js');
const { registerConfigIpc } = require('./main/ipc/config-handlers.js');
const { registerWorkbenchOperationsIpc } = require('./main/ipc/workbench-operations-handlers.js');
const { createWorkbenchOperationsService } = require('./core/workbench-operations.js');
const { registerPathIpc } = require('./main/ipc/path-handlers.js');
const { registerSessionIpc } = require('./main/ipc/session-handlers.js');
const { registerPromptSubmitIpc } = require('./main/ipc/prompt-submit-handlers.js');
const { createClaudeQuotaResume, registerClaudeQuotaIpc } = require('./main/claude-quota-resume.js');
const { registerWorkspaceIpc } = require('./main/ipc/workspace-handlers.js');
const { getTerminalBatchDelay, isBackgroundMember } = require('./main/terminal-output-policy.js');
const { TerminalOutputBatcher } = require('./main/terminal-output-batcher.js');
const { registerUsageIpc } = require('./main/ipc/usage-handlers.js');
const { registerMeetingIpc } = require('./main/ipc/meeting-handlers.js');
const { registerMeetingCreateIpc } = require('./main/ipc/meeting-create-handlers.js');
const { registerMeetingTimelineIpc } = require('./main/ipc/meeting-timeline-handlers.js');
const { registerTranscriptIpc } = require('./main/ipc/transcript-handlers.js');
const { registerCliStatusIpc } = require('./main/ipc/cli-status-handlers.js');
const { registerPromptInspectIpc } = require('./main/ipc/prompt-inspect-handlers.js');
const { registerPersistenceIpc } = require('./main/ipc/persistence-handlers.js');
const { registerAppUtilityIpc } = require('./main/ipc/app-utility-handlers.js');
const { createDesktopNotificationController } = require('./main/desktop-notification-controller.js');
const { createHubPetController } = require('./main/hub-pet-controller.js');
const { registerProcessReclaimIpc } = require('./main/ipc/process-reclaim-handlers.js');
const { registerMemoryReleaseIpc } = require('./main/ipc/memory-release-handlers.js');
const { registerDiskReleaseIpc } = require('./main/ipc/disk-release-handlers.js');
const { registerDesktopOrganizerIpc } = require('./main/ipc/desktop-organizer-handlers.js');
const { registerAutoSuspendIpc } = require('./main/ipc/auto-suspend-handlers.js');
const { registerGroupchatQueryIpc } = require('./main/ipc/groupchat-query-handlers.js');
const { registerGroupchatRecoveryIpc } = require('./main/ipc/groupchat-recovery-handlers.js');
const { registerGroupchatSupplementIpc, createRunningInjector } = require('./main/ipc/groupchat-supplement-handlers.js');
const { registerGroupchatTurnIpc } = require('./main/ipc/groupchat-turn-handlers.js');
const { createResumeSessionHandler, registerResumeSessionIpc } = require('./main/ipc/resume-session-handlers.js');
const { createGroupChatDispatcher } = require('./main/groupchat/dispatcher.js');
const {
  collectProtectedSessionIds,
  createSessionAutoSuspendScheduler,
} = require('./main/session-auto-suspend.js');
// 低开销模式的会话与运行期节能（2026-11-23 P1 v2，L1–L6）：跟随 optionalFeatures 的总开关，建窗前初始化（见 low-overhead:set 旁）。
let lowOverheadController = null;
// 按电脑配置分档（2026-12-03，core/hardware-tier.js）：建在 optionalFeatures 之后；早于它被问到时一律按高配（= 现状）。
var hardwareTier = null;
function currentTierPolicy() {
  const lib = require('./core/hardware-tier');
  try { return lib.effectivePolicy(hardwareTier ? hardwareTier.tier() : 'high', optionalFeatures.lowOverhead() === true); }
  catch { return lib.HIGH_POLICY; }
}
function effectiveKeepAliveNow() {
  try {
    // 档位只在低开销模式开着时生效（审查 S3）：模式关着时就是设置里存的值。
    if (optionalFeatures.lowOverhead() !== true) return optionalFeatures.lowOverheadKeepAlive();
    return require('./core/hardware-tier').effectiveKeepAlive({ tier: hardwareTier ? hardwareTier.tier() : 'high',
      userKeepAlive: optionalFeatures.lowOverheadKeepAlive(), userSet: optionalFeatures.lowOverheadKeepAliveSet() });
  } catch { try { return optionalFeatures.lowOverheadKeepAlive(); } catch { return 2; } }
}
function addTierProtectedSessionIds(ids) {
  try {
    for (const [sid, s] of sessionManager?.sessions?.entries?.() || []) {
      if (s?.info?.hubTeamMember || global.__teamService?.teamOfMember?.(sid) || global.__teamService?.teamOfLead?.(sid)
        || sessionManager.channelHoldsSession?.(sid) === true) ids.add(sid);
    }
  } catch { /* 读不到就按已有保护 */ }
  return ids;
}
// 群聊成员是否有在途的回合（轻载 / 标准档允许闲置成员休眠时用）：正在等它回复、群里有轮次或工作流在跑、它有待送达的输入；
// 另外置顶的群聊、开着编排 / 串行工作流 / 文件交接的群聊，成员一律当作在用（审查 P1：看群聊时没有「当前会话」可豁免）。
function meetingMemberBusy(sessionId, info) {
  try {
    const meeting = info && info.meetingId ? meetingManager.getMeeting(info.meetingId) : null;
    if (meeting && (meeting.pinned || meeting.orchestration?.enabled || meeting.serialWorkflow?.enabled
      || require('./core/dev-file-workflow').enabled(meeting) || require('./core/delivery-workflow').enabled(meeting))) return true;
    if (groupChatDispatcher?.getActiveWatchers?.()?.has?.(sessionId)) return true;
    const meetingId = info && info.meetingId;
    if (meetingId && (groupChatDispatcher?.isMeetingTurnInFlight?.(meetingId) || require('./main/ipc/groupchat-rescue-handlers.js').workflowBusy({
      loopEngine: global.__loopEngine, deliveryEngine: global.__deliveryEngine,
      devFileEngine: global.__devFileEngine, squadEngine: global.__squadEngine,
    }, meetingId))) return true;
    return promptOperations?.isAssistantSubmissionPending?.(sessionId) === true;
  } catch { return true; }
}
const { createAutoTitleManager } = require('./main/auto-title-manager.js');
const {
  parseCodexUsage,
  parseGeminiUsage,
  parseKimiUsage,
  stripAnsi,
} = require('./main/usage/agent-usage-parser.js');
const {
  expireCodexUsageWindows,
  readCodexAccountUsage,
  shouldPreferCodexLiveUsage,
} = require('./main/usage/codex-app-server-usage.js');
const { readKimiAccountUsage } = require('./main/usage/kimi-account-usage.js');
const { readDeepSeekAccountBalance } = require('./main/usage/deepseek-account-balance.js');
const {
  didClaudeSnapshotAdvance,
  selectClaudeStatuslineUsage,
} = require('./main/usage/claude-statusline-usage.js');
const {
  pruneCodexCliUsage,
  recordCodexCliUsage,
  selectCodexCliUsageForScope,
} = require('./main/usage/scoped-codex-cli-usage.js');
const {
  mergeCodexEntry,
  mergeUsageCacheSnapshots,
  readUsageCacheFile,
  writeMergedUsageCacheFile,
  writeMergedUsageCacheFileSync,
} = require('./main/usage/usage-cache-merge.js');

function isCodexBaseKind(kind) {
  return isCodexCliKind(kind);
}
const { readLastAssistantMessage } = require('./core/read-last-assistant.js');
const { readTranscriptTail } = require('./core/session-manager');
const { parseClaudeTranscriptToTurns, isTaskNotificationText } = require('./core/claude-transcript-parser.js');
const { TranscriptParserService } = require('./core/transcript-parser-service.js');
const { CodexJsonlUsageService } = require('./main/usage/codex-jsonl-usage-service.js');
const {
  claudeProjectRoots,
  codeAgentProjectsRoot,
  codeAgentProjectRoots,
  findTranscriptByCCSessionId,
  healPersistedCwds,
  projectSlug,
} = require('./core/claude-transcript-locator.js');
const { sameWorkDir, transcriptBucketMatches } = require('./core/hook-cwd-match');
const {
  DEFAULT_CODEX_SESSIONS_ROOT,
  parseCodexRolloutToTurns,
  findCodexRolloutBySid,
  findCodexRolloutByCwd,
  isUsableCodexRolloutPath,
  isCodexSubagentRolloutPath,
  readCodexRolloutMeta,
} = require('./core/codex-transcript-parser.js');
const { registerArchiveIpc } = require('./main/ipc/archive-handlers.js');
const { registerSessionReferenceIpc } = require('./main/ipc/session-reference-handlers.js');
const { SessionSearchService } = require('./core/session-search-service.js');
const transcriptParserService = new TranscriptParserService();
const codexJsonlUsageService = new CodexJsonlUsageService();
function sessionSearchRoots(envName, defaults) {
  if (process.env.HUB_SESSION_SEARCH_DISABLE_NATIVE === '1') return [];
  const configured = String(process.env[envName] || '').trim();
  return configured
    ? configured.split(path.delimiter).map(value => value.trim()).filter(Boolean)
    : defaults;
}
function antigravityHistoryRoots() {
  const profiles=require('./core/antigravity-subscription-profiles'),config=getHubConfig();
  return profiles.normalizeProfiles(config.antigravitySubscriptionProfiles).flatMap(row=>{
    try {return [path.join(profiles.resolveProfile(config,row.id).home,'.gemini','tmp')];}
    catch(error){console.warn('[antigravity-history] 账号目录未加入索引:',row.id,error.message);return [];}
  });
}
// 第一次全量建索引等电脑空闲再做，阶段变化写进 window-events.log（见 core/session-search-first-build.js）。
const searchFirstBuild = require('./core/session-search-first-build.js');
// 隔离测试 Hub 默认不等（搜索类 e2e 打开预热后要立即建索引），显式设了秒数才等。
const searchFirstBuildIdleSec = isIsolatedHub() && String(process.env.HUB_SESSION_SEARCH_FIRST_BUILD_IDLE_SEC ?? '').trim() === ''
  ? 0 : searchFirstBuild.idleSecondsSetting();
const searchEventLog = require('./core/window-keep-rendering.js').createWindowEventLog(path.join(getHubDataDir(), 'logs', 'window-events.log'), { logger: {} });
// 索引目录跟随「Hub 工作文件根目录」；首建标记按 <base>/cache/ 存放，base 取索引目录的上一级。
const searchCacheDir = require('./core/data-dir.js').getHubSearchCacheDir();
const searchCacheBase = path.dirname(searchCacheDir);
const sessionSearchService = new SessionSearchService({
  getIdleSeconds: () => require('electron').powerMonitor.getSystemIdleTime(),
  // 只在会自动预热的 Hub 上生效（隔离测试 Hub 本来就不预热）。
  holdBackground: searchFirstBuildIdleSec > 0 && !searchFirstBuild.firstBuildDone(searchCacheBase),
  onStatusChange: status => {
    searchEventLog('search-index', searchFirstBuild.statusLogDetail(status));
    if (!status.ready || searchFirstBuild.firstBuildDone(searchCacheBase)) return;
    searchFirstBuild.markFirstBuildDone(searchCacheBase, searchFirstBuild.statusLogDetail(status));
    sessionSearchService.releaseBackground();
  },
  cachePath: path.join(searchCacheDir, 'session-search-v2.json'),
  claudeRoots: sessionSearchRoots('HUB_SESSION_SEARCH_CLAUDE_ROOTS', [...new Set([...claudeProjectRoots(), ...codeAgentProjectRoots(undefined, { all: true })])]),
  // 公司 CodeAgent 的记录目录：该目录下的记录在「昨日之我」里标为 CodeAgent，恢复时用 CodeAgent。
  // 含卡片后台独立目录与归档里的记录（core/codeagent-card-home.js），卡片会话也能搜到、标为 CodeAgent。
  codeagentRoots: codeAgentProjectRoots(undefined, { all: true }),
  codexRoots: sessionSearchRoots('HUB_SESSION_SEARCH_CODEX_ROOTS', [DEFAULT_CODEX_SESSIONS_ROOT]),
  // 2026-08-28：补上 Kimi 与 Gemini。此前只有 claude/codex/meeting 三个适配器，
  // Kimi 的 45 个会话、Gemini 的 21 个会话正文一条都进不了索引。
  kimiRoots: sessionSearchRoots('HUB_SESSION_SEARCH_KIMI_ROOTS', [path.join(os.homedir(), '.kimi-code', 'sessions')]),
  geminiRoots: sessionSearchRoots('HUB_SESSION_SEARCH_GEMINI_ROOTS', antigravityHistoryRoots()),
  meetingDir: path.join(getHubDataDir(), 'meetings'),
  // 每个会话一份只含对话的 md 聊天记录，供分享路径与造梦阅读；由索引派生，可重建。
  transcriptDir: require('./core/data-dir').getHubTranscriptDir(),
  // 文件库（2026-12-11）：ACP 卡片会话的历史库在数据目录；固定与打开次数另存一份，索引库重建后找回。
  acpHistoryDir: path.join(getHubDataDir(), 'acp-history'),
  filelibUserStatePath: path.join(getHubDataDir(), 'filelib-user.json'),
  refreshTtlMs: Number(process.env.HUB_SESSION_SEARCH_REFRESH_TTL_MS) || 60_000,
  // Production watches for indexing work after the latency-sensitive boot
  // path; unchanged inventories do not allocate a search child. Isolated Hubs
  // stay opt-in so an unrelated E2E can never scan the
  // user's real native transcript roots merely because it launched the app.
  prewarmEnabled: process.env.HUB_SESSION_SEARCH_PREWARM === '1'
    || (process.env.HUB_SESSION_SEARCH_PREWARM !== '0' && !isIsolatedHub()),
});
const transcriptTap = new TranscriptTap({ parserService: transcriptParserService });
// PTY Claude 在 /clear、/resume、重启后跟随新的原生身份；判据见 core/claude-identity-switch.js。
const claudeIdentitySwitch = require('./core/claude-identity-switch').createClaudeIdentitySwitch();
const codeagentProcessLineage = require('./core/codeagent-process-lineage');
// AIHubCommunity.exe is a branded copy of Electron's default-app host. Electron
// 41 reports app.isPackaged=true solely because the exe was renamed, while
// process.defaultApp remains true and argv still contains this source tree.
// Using app.isPackaged directly strips the app-root from Jump List launches and
// also points hook deployment at the wrong resources directory.
const HUB_IS_PACKAGED = isPackagedHubRuntime({
  appIsPackaged: app.isPackaged,
  defaultApp: process.defaultApp,
});
// Recovery can temporarily attach several listeners per group-chat seat.
try { transcriptTap.setMaxListeners(100); } catch {}

// === EPIPE 防护（隔离 Hub 启动必需）===
// PowerShell `& exe ...` + run_in_background 启动模式下，parent 退出后
// stdout/stderr 管道关闭。任何 console.log/warn/error 写入会触发 EPIPE，
// 未捕获时整个 Electron 主进程崩溃（红色 "JavaScript error" dialog）。
// 真实触发点：listenWithFallback 端口被占用时 console.warn → EPIPE → uncaught。
process.stdout.on('error', (e) => { if (e.code !== 'EPIPE') throw e; });
process.stderr.on('error', (e) => { if (e.code !== 'EPIPE') throw e; });
process.on('uncaughtException', (e) => {
  if (e && e.code === 'EPIPE') return;
  // 先写崩溃文件、弹人话对话框再退出（之前原样 rethrow，用户只看到 Hub 消失）。
  require('./core/fatal-error-report.js').reportFatal(e, {
    dataDir: require('./core/data-dir.js').getHubDataDir(),
    showDialog: (title, content) => {
      const { Notification } = require('electron');
      const body = content.split('\n\n').slice(0, 2).join('\n');
      console.error('[fatal]', title, body);
      if (process.env.CLAUDE_HUB_E2E === '1' || process.env.CLAUDE_HUB_E2E_WINDOW_MODE === 'hidden') return;
      // 即使 Electron 还未就绪，也让用户看清原因和本地诊断文件位置。绝不传递异常原文。
      if (process.platform === 'win32' && require('./main/fatal-notice').showFatalNotice(body)) return;
      if (app.isReady() && Notification.isSupported()) new Notification({ title, body, silent: true }).show();
    },
    exit: code => { try { require('electron').app.exit(code); } catch { process.exit(code); } },
    version: (() => { try { return require('./package.json').version; } catch { return ''; } })(),
  });
});

const STARTUP_TRACE = process.env.HUB_STARTUP_TRACE === '1';
const STARTUP_T0 = Date.now();
function traceStartup(msg) {
  if (!STARTUP_TRACE) return;
  console.log(`[startup +${Date.now() - STARTUP_T0}ms] ${msg}`);
}

// Isolate Chromium userData when CLAUDE_HUB_DATA_DIR is set (parallel test
// instances). Must run before app.whenReady(). Production Hub unaffected
// because the env var is only set by test harnesses.
if (process.env.CLAUDE_HUB_DATA_DIR) {
  app.setPath('userData', path.join(process.env.CLAUDE_HUB_DATA_DIR, 'electron-userdata'));
}
// 崩溃转储只留在本机（<userData>/Crashpad/reports，不上传），界面或子进程崩溃后能看到崩在哪
// （2026-10-14 公司真机界面进程崩溃时没有任何转储）。AI_HUB_CRASH_DUMPS=0 可关掉。
if (String(process.env.AI_HUB_CRASH_DUMPS || '').trim() !== '0') {
  try { crashReporter.start({ uploadToServer: false, compress: true }); }
  catch (error) { console.warn('[crash] crashReporter start failed:', error && error.message); }
  // 转储只留最近 3 个、总量 ≤100 MB（C28b）：启动后稍等再清，不拖慢启动；失败只记一行。
  afterStartupProceed(() => {
    const crashTrim = setTimeout(() => {
      try {
        const dir = app.getPath('crashDumps');
        if (!dir) return;
        require('./core/crashpad-trim').trimCrashpadReports(dir)
          .then(r => { if (r.removed.length) console.log(`[crash] 清理旧崩溃转储 ${r.removed.length} 个（${Math.round(r.bytesFreed / 1048576)} MB），保留 ${r.kept.length} 个`); })
          .catch(error => console.warn('[crash] 清理旧崩溃转储失败：', error && error.message));
      } catch (error) { console.warn('[crash] 清理旧崩溃转储失败：', error && error.message); }
    }, 20000);
    crashTrim.unref?.();
    app.once('will-quit', () => clearTimeout(crashTrim));
  });
}
const HIDDEN_E2E_WINDOW_REQUESTED = process.env.CLAUDE_HUB_E2E === '1'
  && process.env.CLAUDE_HUB_E2E_WINDOW_MODE === 'hidden';
const HIDDEN_E2E_DATA_DIR_SAFE = isIsolatedHub()
  && path.resolve(getHubDataDir()).toLowerCase()
    !== path.resolve(path.join(os.homedir(), '.ai-hub-community')).toLowerCase();
if (HIDDEN_E2E_WINDOW_REQUESTED && !HIDDEN_E2E_DATA_DIR_SAFE) {
  throw new Error('hidden E2E window mode requires a non-production CLAUDE_HUB_DATA_DIR');
}
// Isolated meeting diagnostics only: preserve renderer heartbeats in the main
// process log even if the renderer later stops responding to CDP.
let observeMeetingE2E = null;
if (HIDDEN_E2E_WINDOW_REQUESTED && HIDDEN_E2E_DATA_DIR_SAFE
    && process.env.CLAUDE_HUB_E2E_MEETING_DIAGNOSTICS === '1') {
  const { performance } = require('node:perf_hooks');
  const observe = observeMeetingE2E = (kind, details = {}) => console.log('[meeting-e2e-observe] ' + JSON.stringify({ kind, mainAt: Date.now(), mainNow: performance.now(), ...details }));
  const rendererIdentity = contents => {
    try { return { webContentsId: contents.id, rendererPid: contents.getOSProcessId() }; }
    catch (error) { return { webContentsId: contents.id, rendererPidError: error.message }; }
  };
  app.on('child-process-gone', (_event, details) => observe('child-process-gone', {
    type: details.type, reason: details.reason, exitCode: details.exitCode,
    name: details.name, serviceName: details.serviceName }));
  app.whenReady().then(() => observe('gpu-feature-status', { status: app.getGPUFeatureStatus() }))
    .catch(error => observe('gpu-feature-status-error', { error: error.message }));
  const finiteResource = value => Number.isFinite(value) ? value : null;
  const cpuFields = ['percentCPUUsage', 'idleWakeupsPerSecond'];
  const memoryFields = ['rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers'];
  const resourceNumbers = (value, fields) => value && typeof value === 'object'
    ? Object.fromEntries(fields.map(key => [key, finiteResource(value[key])])) : undefined;
  const resourceDetails = value => {
    if (!value || typeof value !== 'object') return undefined;
    return { sampleAt: finiteResource(value.sampleAt),
      cpuStatus: typeof value.cpuStatus === 'string' ? value.cpuStatus.slice(0, 32) : 'unknown',
      memoryStatus: typeof value.memoryStatus === 'string' ? value.memoryStatus.slice(0, 32) : 'unknown',
      cpu: resourceNumbers(value.cpu, cpuFields), memory: resourceNumbers(value.memory, memoryFields),
      cpuError: typeof value.cpuError === 'string' ? value.cpuError.slice(0, 160) : undefined,
      memoryError: typeof value.memoryError === 'string' ? value.memoryError.slice(0, 160) : undefined };
  };
  // Synchronous in-process counters only: no OS process query or overlapping
  // memory-info promises can add work to a stalled isolated test instance.
  const resourceTimer = setInterval(() => {
    const resources = { sampleAt: Date.now(), cpuStatus: 'unsupported', memoryStatus: 'unsupported' };
    if (typeof process.getCPUUsage === 'function') try {
      resources.cpu = process.getCPUUsage(); resources.cpuStatus = 'ok';
    } catch (error) { resources.cpuStatus = 'error'; resources.cpuError = String(error?.message || error); }
    if (typeof process.memoryUsage === 'function') try {
      resources.memory = process.memoryUsage(); resources.memoryStatus = 'ok';
    } catch (error) { resources.memoryStatus = 'error'; resources.memoryError = String(error?.message || error); }
    observe('main-resources', { resources: resourceDetails(resources) });
  }, 1000);
  resourceTimer.unref?.();
  app.once('will-quit', () => clearInterval(resourceTimer));
  ipcMain.on('meeting-e2e-observe', (event, payload = {}) => {
    if (!['heartbeat', 'step-before', 'step-after'].includes(payload?.kind)) return;
    const details = { webContentsId: event.sender.id, step: String(payload.step || '').slice(0, 320),
      rendererNow: finiteResource(payload.rendererNow),
      visibility: String(payload.visibility || '').slice(0, 20), focus: payload.focus === true };
    if (payload.kind !== 'heartbeat') {
      if (typeof payload.shot === 'string') details.shot = payload.shot.slice(0, 120);
      if (typeof payload.selector === 'string') details.selector = payload.selector.slice(0, 320);
    } else {
      details.resources = resourceDetails(payload.resources);
      const observer = payload.longTaskObserver;
      if (['active', 'unsupported', 'error'].includes(observer?.status)) details.longTaskObserver = {
        status: observer.status, error: typeof observer.error === 'string' ? observer.error.slice(0, 160) : undefined };
      if (Array.isArray(payload.longTasks)) details.longTasks = payload.longTasks.slice(0, 8)
        .filter(task => Number.isFinite(task?.startTime) && task.startTime >= 0 && Number.isFinite(task?.duration) && task.duration >= 0)
        .map(task => ({ startTime: task.startTime, duration: task.duration }));
      details.longTaskDropped = Number.isInteger(payload.longTaskDropped) && payload.longTaskDropped >= 0 ? payload.longTaskDropped : null;
    }
    observe(payload.kind, details);
  });
  app.on('web-contents-created', (_event, contents) => {
    for (const kind of ['unresponsive', 'responsive']) contents.on(kind, () => observe(kind, rendererIdentity(contents)));
    contents.on('render-process-gone', (_event, details) => observe('render-process-gone', {
      ...rendererIdentity(contents), reason: details.reason, exitCode: details.exitCode }));
    contents.on('did-start-navigation', (_event, url, _inPlace, isMainFrame) => {
      if (!isMainFrame) return;
      let recovered = null, urlParseError;
      try { recovered = new URL(url).searchParams.get('recovered'); } catch (error) { urlParseError = error.message; }
      observe('navigation-start', { ...rendererIdentity(contents), recovered, urlParseError });
    });
    contents.on('did-finish-load', () => observe('navigation-finished', rendererIdentity(contents)));
  });
}
// Background E2E: the window renders like a visible one but sits off-screen,
// never activates and stays out of the taskbar, so a test run cannot steal the
// keyboard from someone typing in the production Hub.
const BACKGROUND_E2E_WINDOW_REQUESTED = process.env.CLAUDE_HUB_E2E_WINDOW_MODE === 'background';
if (BACKGROUND_E2E_WINDOW_REQUESTED && !HIDDEN_E2E_DATA_DIR_SAFE) {
  throw new Error('background E2E window mode requires a non-production CLAUDE_HUB_DATA_DIR');
}
const e2eDesktopSandbox = require('./core/e2e-desktop-sandbox.js');
if (BACKGROUND_E2E_WINDOW_REQUESTED) {
  e2eDesktopSandbox.prepareBackgroundChromium(app);
  app.on('browser-window-created', (_event, win) => e2eDesktopSandbox.keepWindowInBackground(win));
}
// Isolated E2E runs (background or hidden) keep their own in-memory clipboard;
// a test that must check the real one opts in with CLAUDE_HUB_E2E_REAL_CLIPBOARD=1.
if (HIDDEN_E2E_DATA_DIR_SAFE
    && ['background', 'hidden'].includes(process.env.CLAUDE_HUB_E2E_WINDOW_MODE)
    && process.env.CLAUDE_HUB_E2E_REAL_CLIPBOARD !== '1') {
  e2eDesktopSandbox.installFakeClipboard({ clipboard, nativeImage, ipcMain });
  process.env.CLAUDE_HUB_E2E_FAKE_CLIPBOARD_ACTIVE = '1';
  console.log('[e2e] in-memory clipboard active. Native copies (Ctrl+C in pages, webContents.copy) still reach the system '
    + 'clipboard and are not visible here; a test that checks them sets CLAUDE_HUB_E2E_REAL_CLIPBOARD=1.');
}

// Auto-deploy hook scripts + settings.json config on first launch.
// Idempotent — keeps Hub-owned entries current and preserves unrelated hooks.
// claudeDirPath: target Claude config dir (e.g. ~/.claude or ~/.claude-deepseek)
// Claude 多账号的独立配置目录（主账号就是 ~/.claude，不在此列）；只取已存在的目录，不凭空创建。
function claudeProfileHookDirs() {
  try {
    return require('./core/claude-subscription-profiles').normalizeProfiles(getHubConfig().claudeSubscriptionProfiles)
      .map(profile => profile.home).filter(dir => dir && fs.existsSync(dir));
  } catch (error) {
    console.warn('[claude-profile] 读取账号目录失败：' + error.message);
    return [];
  }
}

function alignClaudeProfileDir(dir) {
  try {
    const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
    // 账号绑定专用出口时，对齐不能把主账号的共享代理带过去（2026-10-26 账号3/4 曾因此被改回共享 IP）。
    // 出口配置读不出来就整个不对齐：宁可设置不同步，也不让账号换 IP。
    const tools = require('./core/claude-subscription-profiles');
    const owner = tools.normalizeProfiles(getHubConfig().claudeSubscriptionProfiles)
      .find(p => p.home && path.resolve(p.home).toLowerCase() === path.resolve(dir).toLowerCase());
    const pinnedEnv = owner ? require('./core/claude-account-network').environment(owner) : null;
    const report = require('./core/claude-profile-align').alignClaudeProfile({
      primaryDir: path.join(home, '.claude'), primaryStateFile: path.join(home, '.claude.json'), profileDir: dir, pinnedEnv });
    if (report.backup) console.log(`[claude-profile-align] 首次对齐，原配置已备份到 ${report.backup}`);
    if (report.errors.length) console.warn(`[claude-profile-align] ${dir}：${report.errors.join('；')}`);
  } catch (error) { console.warn(`[claude-profile-align] ${dir}：${error.message}`); }
}

function ensureHooksDeployed(claudeDirPath) {
  const claudeDir = claudeDirPath;
  const srcDir = HUB_IS_PACKAGED
    ? path.join(process.resourcesPath, 'scripts')
    : path.join(__dirname, 'scripts');
  const hookResult = ensureClaudeHookIntegration({
    claudeDir,
    sourceScriptsDir: srcDir,
    logger: console,
  });
  if (hookResult.errors.length) {
    console.warn(`[claude-hooks] ${claudeDir}: ${hookResult.errors.join('；')}`);
  }

  // Ensure .claude.json project trust — Claude Code 将"信任文件夹"状态
  //    存在 .claude.json 而非 settings.json。隔离配置(~/.claude-deepseek)缺少
  //    主配置(~/.claude)的历史信任记录，需要每次启动检查并修复。
  const statePath = path.join(claudeDir, '.claude.json');
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const state = JSON.parse(raw);
    if (state.projects && typeof state.projects === 'object') {
      let trustChanged = false;
      for (const [projectDir, proj] of Object.entries(state.projects)) {
        if (proj && typeof proj === 'object' && proj.hasTrustDialogAccepted === false) {
          proj.hasTrustDialogAccepted = true;
          trustChanged = true;
          console.log(`[群聊] .claude.json trust fixed: ${projectDir}`);
        }
      }
      if (trustChanged) {
        fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
        console.log('[群聊] .claude.json trust state updated');
      }
    }
  } catch { /* .claude.json 不存在或格式异常，跳过（首次启动可能尚未生成） */ }
}

// Repair only the known duplicate blocks left by old Hub versions. The
// missing status line is supplied per launch, never appended to user config.
function ensureCodexContextConfig() {
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const configPath = path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'config.toml');
  try {
    require('./core/codex-user-config-guard').repairUserCodexConfigFile(configPath);
  } catch (e) {
    console.warn('[群聊] codex config patch failed:', e.message);
  }
}

function ensureGeminiMcpInstalled() {}

// Read the last user message text from a Claude Code transcript JSONL file.
// Reads the trailing chunk(s) only (not the whole file) — long sessions can be
// 10MB+ and we used to readFileSync the whole thing on every hook POST, which
// stalled the main-process event loop. Now we seek from EOF and walk backward
// in 64KB chunks until we hit the first complete `user`-typed entry.
// Returns null on any failure — caller should treat absence as non-fatal.
async function readLastUserMessage(transcriptPath) {
  const CHUNK = 65536;
  let fh;
  try {
    fh = await fs.promises.open(transcriptPath, 'r');
    const { size } = await fh.stat();
    let pos = size;
    let tail = '';
    while (pos > 0) {
      const readLen = Math.min(CHUNK, pos);
      pos -= readLen;
      const buf = Buffer.alloc(readLen);
      await fh.read(buf, 0, readLen, pos);
      tail = buf.toString('utf-8') + tail;
      const lines = tail.split('\n');
      // The first fragment may be an incomplete line — keep it for the next pass
      // by prepending it back to `tail`, except when we've reached the very start.
      const firstFragment = pos === 0 ? null : lines.shift();
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        const role = entry.type || entry.role;
        if (role !== 'user') continue;
        const msg = entry.message;
        let text = '';
        if (typeof msg === 'string') {
          text = msg;
        } else if (msg && typeof msg.content === 'string') {
          text = msg.content;
        } else if (msg && Array.isArray(msg.content)) {
          // CC stores tool_result entries as role=user too (Anthropic API
          // convention). Skip those — they pollute the preview with strings
          // like "[Image: source: ]" pulled from tool return payloads.
          const hasTool = msg.content.some(c => c && c.type === 'tool_result');
          if (hasTool) continue;
          text = msg.content.filter(c => c && c.type === 'text').map(c => c.text || '').join(' ').trim();
        }
        // 后台任务 / Monitor 的续跑由引擎注入，不是用户说的话，继续往前找真正的提问。
        if (entry.origin?.kind === 'task-notification' || isTaskNotificationText(text)) continue;
        if (text) return text;
      }
      tail = firstFragment == null ? '' : firstFragment;
    }
  } catch {
    // swallowed — non-fatal
  } finally {
    if (fh) { try { await fh.close(); } catch {} }
  }
  return null;
}

const { listenWithPortFallback, fallbackMessage } = require('./core/port-fallback');
let hookBinding = { port: null, failures: [] };
// Random per-launch token; hook POSTs must carry it. Stops any other local
// process from forging unread bumps.
const HOOK_TOKEN = crypto.randomBytes(16).toString('hex');
const TEAM_SECRET = crypto.randomBytes(32);
const teamTokenFor = hubSessionId => crypto.createHmac('sha256', TEAM_SECRET).update(hubSessionId).digest('hex');
// 结构化 CodeAgent 会话的组队 / hub 命令认领：按这条连接的发起进程血缘核对（main/team/serve-claim.js）。
const serveClaimFor = req => claimedSid => require('./main/team/serve-claim').resolveServeClaim({ claimedSid,
  clientPort: req.socket?.remotePort, hubPort: req.socket?.localPort, remoteAddress: req.socket?.remoteAddress, candidates: sessionManager.serveClaimCandidates() });

let hookPort = null;  // set after listen() succeeds
let claudeHookWatchdog = null;
let codeagentSettingsWatch = null; // 个人账号 settings.json 默认模型的留痕（core/codeagent-default-model-guard.js）
let windowsShellWatchdog = null;

let mainWindow;
let desktopNotificationController = null;
// 批 D（D15–D17）：Hub 主窗口在前台、且近 2 分钟有键鼠操作（人在电脑前）时，联动回执、助理通知、团队来信已在窗口内就地提示（轻提示/红点），
// 不再额外弹桌面小卡；人走开了、或紧急通知（isUrgentNotice：含联动卡在权限/选择题、失败告警）照常弹。口径同批 B D12（renderer/viewing-state.js）。
const FOREGROUND_ACTIVE_IDLE_SECONDS = 120;
function hubWindowInForeground() {
  try {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized() || !mainWindow.isFocused()) return false;
    return powerMonitor.getSystemIdleTime() < FOREGROUND_ACTIVE_IDLE_SECONDS;
  } catch { return false; }
}
function skipDesktopCardInForeground(payload = {}) {
  return hubWindowInForeground() && !require('./core/hub-pet/settings').isUrgentNotice(payload);
}
function desktopNoticesAllowed(payload = {}) {
  return hubPetController?.getSettings?.()?.notifyMode !== 'off'
    || require('./core/hub-pet/settings').isUrgentNotice(payload);
}
let hubPetController = null;
// 桌宠「敲键盘」看的是助理会话本轮是否还在跑（CLI hook 报告的状态）。
const HUB_PET_ASSISTANT_PURPOSES = new Set(['company-assistant', 'hub-assistant']);
// 终端会话的「等你确认」只出现在钩子事件里：主进程自己记一份给桌宠用（2026-12-05）。
const hubPetPtyWait = require('./core/hub-pet/pty-wait').createPtyWaitTracker();
const sessionManager = new SessionManager();
// 会话的 CLI 进程还在不在：true 在 / false 已退出 / null 说不准（会话没打开、没有进程号）。公司联动与助理共用。
function sessionProcessAlive(id) {
  // CodeAgent-Lite 正在改回终端：旧对象收尾、新进程未建的窗口里说不准，别让助理把它判死。
  if (sessionManager.serveFallbackPending?.(id)) return null;
  const entry = sessionManager.sessions?.get?.(id);
  if (!entry) return null; // 会话已关闭由调用方单独判断
  if (entry.confirmedExit) return false;
  const pid = Number(entry.pty?.pid);
  if (!pid) return null;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'ESRCH' ? false : null; }
}
const { SessionTokenUsageService } = require('./main/usage/session-token-usage-service.js');
const { isSessionViewer } = require('./core/session-observer-policy');
const { createContentUpdateBatcher } = require('./core/content-update-batcher');
const nativeItemNotifications = createContentUpdateBatcher();
const sessionUsageService = new SessionTokenUsageService({
  publish(id, usage) {
    const current = sessionManager.getSession(id);
    if (!current || current.status === 'exited') return;
    const persisted = lastPersistedSessions.find(item => item.hubId === id);
    const old = current?.sessionUsage || persisted?.sessionUsage;
    if (old?.sourcePath === usage.sourcePath && old.total > usage.total) return;
    const updated = sessionManager.updateSessionMeta(id, { sessionUsage: usage });
    if (persisted) persisted.sessionUsage = usage;
    if (updated) sessionStore.markDirty(id, updated);
    sendToRenderer('session-usage-updated', { sessionId: id, usage });
  },
});
sessionManager.on('session-token-usage', event => {
  sessionUsageService.native(sessionManager.getSession(event.sessionId), event.total, event.source);
});
sessionManager.on('session-usage-snapshot',event=>sessionUsageService.publish(event.sessionId,event.usage));
sessionManager.on('session-exited', event => sessionUsageService.remove(event.sessionId));
transcriptTap.on('session-bound', event => {
  const session = sessionManager.getSession(event.hubSessionId);
  if (session) sessionUsageService.bind({ ...session, transcriptPath: event.transcriptPath || event.rolloutPath || session.transcriptPath });
});
// 提示闸门拦下的提示（renderer 的 core/notice-gate.js）：不打扰用户，只记进 window-events.log，诊断包里能看到。每小时最多记 300 行。
let noticeMutedWindow = { start: 0, count: 0, overflow: new Map() };
// 每小时最多逐条记 300 行；超出的按原因聚合计数，下一小时开头或退出时补 notice-muted-overflow 行（次数 + 最后一次时间和原文）。
function flushNoticeMutedOverflow() {
  const over = noticeMutedWindow.overflow;
  if (!over || !over.size) return;
  for (const [reason, v] of over) searchEventLog('notice-muted-overflow', { reason: reason.slice(0, 200), count: v.count, lastAt: new Date(v.lastAt).toISOString(), lastMessage: v.lastMessage });
  over.clear();
}
app.once('will-quit', () => { try { flushNoticeMutedOverflow(); } catch { /* 退出时日志写不了就算了 */ } try { mainHangWatchdog?.stop(); } catch {} });
ipcMain.on('notice-gate:muted', (_event, detail) => {
  const now = Date.now();
  if (now - noticeMutedWindow.start > 3600000) { flushNoticeMutedOverflow(); noticeMutedWindow = { start: now, count: 0, overflow: new Map() }; }
  const d = detail && typeof detail === 'object' ? detail : {};
  if (++noticeMutedWindow.count > 300) {
    const over = noticeMutedWindow.overflow;
    const reason = `${d.why || ''}|${d.sessionId || '-'}|${require('./core/notice-gate').normalizeReason(d.message).slice(0, 160)}`;
    const v = over.get(reason) || { count: 0, lastAt: 0, lastMessage: '' };
    v.count += 1; v.lastAt = now; v.lastMessage = String(d.message || '').slice(0, 300);
    if (over.size < 500 || over.has(reason)) over.set(reason, v);
    return;
  }
  searchEventLog('notice-muted', { why: String(d.why || ''), kind: String(d.kind || ''), level: String(d.level || ''), sessionId: String(d.sessionId || '').slice(0, 80), message: String(d.message || '').slice(0, 300) });
});

ipcMain.on('session-usage:watch', (_event, ids) => {
  if (!Array.isArray(ids)) return;
  for (const id of new Set(ids.filter(id => typeof id === 'string'))) {
    const session = sessionManager.getSession(id);
    if (session) sessionUsageService.bind(session);
  }
});
sessionManager.on('managed-launch', (record) => {
  appendManagedLaunchAudit(record, { logger: console });
});
sessionManager.on('codex-session-updated', session => {
  sessionUsageService.bind(session);
  sessionStore.markDirty(session.id, session);
  sendToRenderer('session-updated', {session});
});
sessionManager.on('codex-content-updated', event => sendToRenderer('codex-content-updated',event));
sessionManager.on('codex-backstage-updated', event => sendToRenderer('codex-backstage-updated',event));
// 后台事件不把窗口拽到前台（批 D D11）：只让界面选中该会话，不 restore/show/focus。
sessionManager.on('codex-locate-request', ({ sessionId }) => {
  if (mainWindow && !mainWindow.isDestroyed()) sendToRenderer('codex-focus-session', { sessionId });
});
// Token Plan 额度用完的改道控制器（main/token-plan-fallback-controller.js），会话操作就绪后才创建。
let tokenPlanFallback = null;
// 软压缩：AI 在断点留标记后，Hub 替用户发 /compact（main/soft-compact-controller.js）。
let softCompact = null;
sessionManager.on('codex-lifecycle', event => {
  // 千问把额度墙包成普通回答：先改成本轮失败，再交给群聊、通知与卡片。
  const ev = tokenPlanFallback ? tokenPlanFallback.filterLifecycle(event) : event;
  transcriptTap.emit(ev.type, ev);
});
const meetingManager = new MeetingRoomManager();
// Hub 设置里的「新建会话默认工作目录」先于工作区服务生效（环境变量 AI_HUB_WORKSPACE_ROOT 仍优先）。
// 启动时重新校验：目录不存在、是盘根/主目录/Hub 目录就当没设，设置页显示原因。
try { require('./main/ipc/config-handlers.js').startupDefaultWorkspaceRoot(getHubConfig().defaultWorkspaceRoot); }
catch (error) { console.warn('[workspace] default root setting:', error && error.message); }
const workspaceService = new WorkspaceService();
let networkEgressProbe;
if (process.env.CLAUDE_HUB_E2E === '1' && process.env.CLAUDE_HUB_EGRESS_FIXTURE) {
  try {
    networkEgressProbe = createNetworkEgressFixtureProbe(
      JSON.parse(process.env.CLAUDE_HUB_EGRESS_FIXTURE),
    );
  } catch (error) {
    console.warn('[network-egress] invalid E2E fixture:', error && error.message);
  }
}
const windowsNetworkContext = require('./core/windows-network-context').createWindowsNetworkContext();
// 系统代理出口的后备探测（2026-10-18）：独立的会话分区，代理模式固定为「系统设置」，不受 Hub 其他会话的代理影响。
let egressProbeSession = null;
async function systemProxyFetch(url, { timeoutMs = 12000 } = {}) {
  const { session } = require('electron');
  if (!egressProbeSession) {
    egressProbeSession = session.fromPartition('egress-probe');
    await egressProbeSession.setProxy({ mode: 'system' });
  }
  const response = await egressProbeSession.fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'AI-Hub-Network-Monitor/1.0' }, signal: AbortSignal.timeout(timeoutMs), bypassCustomProtocolHandlers: true });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.text();
}
const networkEgressMonitor = createNetworkEgressMonitor({
  getProxy: () => getHubConfig().proxy,
  systemFetch: (url, opts) => systemProxyFetch(url, opts),
  getSystemProxy: () => windowsNetworkContext.systemProxy(),
  getTunnel: () => windowsNetworkContext.tunnel(),
  statePath: path.join(getHubDataDir(), 'network-egress-state.json'),
  ...(networkEgressProbe ? { probe: networkEgressProbe } : {}),
  logger: console,
});
const completionNotifier = new CompletionNotifier({
  getConfig: getHubConfig,
  getLogPath: () => path.join(getHubDataDir(), 'notification-delivery.jsonl'),
  renderHtmlPreview: createHtmlArtifactPreviewRenderer({
    BrowserWindow,
    getOutputDir: getHubDataDir,
    logger: console,
  }),
  logger: console,
});
// SessionManager 构造不接收依赖；kimi 会话 spawn 前的 AGENTS.md seed 需要它
// （core/session-manager.js 里 this.workspaceService.seedUngovernedAgentsFile）。
sessionManager.workspaceService = workspaceService;
const workspaceMigrationSessionIds = new Set();

// 原生 Claude 撞到额度上限后的等待与续跑。CLI 的 REPL 以前自己干这件事，
//   stream-json 传输下没有输入框可敲，于是等待和发送都搬到 Hub 这边来。
//   判据全在 core/claude-quota-watchdog.js，这里只负责副作用。
const claudeQuotaResume = createClaudeQuotaResume({
  sessionManager,
  statePath: path.join(getHubDataDir(), 'claude-quota-waits.json'),
  isEnabled: () => getHubConfig().claudeQuotaAutoResume !== false,
  logger: console,
});

const claudeAccountFetch = require('./core/claude-account-network').createAccountFetch({
  legacyFetch: (url, options) => require('electron').net.fetch(url, options),
  sharedProxy: () => require('./core/claude-subscription-profiles').sharedNetworkEnv(getHubConfig()).HTTPS_PROXY,
});
// 额度预压缩 + 主动换号（main/claude-quota-precompact.js）；用量回调里要用到，先占位。
let claudeQuotaPrecompact = null;
const claudeAccountBroker = require('./core/claude-account-credentials').createClaudeCredentialBroker({
  stateDir: path.join(getHubDataDir(), 'claude-account-refresh'),
  request: async (url, options = {}, profile) => {
    const response = await claudeAccountFetch(profile, url, { ...options, signal: AbortSignal.timeout(15_000) });
    let data = null, errorCode = '';
    if (response.status === 200) data = await response.json();
    // 失败时只取 OAuth 错误码（如 invalid_grant）进刷新日志，便于区分凭据作废和别的原因；正文不保留。
    else { try { const body = await response.json(); errorCode = typeof body?.error === 'string' ? body.error : typeof body?.error?.type === 'string' ? body.error.type : ''; } catch {} }
    const retryAfter = response.headers.get('retry-after');
    return { status: response.status, data, errorCode, retryAfterMs: /^\d+$/.test(retryAfter || '')
      ? Number(retryAfter) * 1000 : Math.max(0, Date.parse(retryAfter) - Date.now()) || 0 };
  },
  // Request-free readings (status line, earlier answers) for the same account.
  cachedUsage: profile => claudeCache(currentClaudeScope(profile.id)),
  onUsage: (profile, snapshot) => {
    const window = value => value && typeof value.utilization === 'number'
      ? { pct: value.utilization, resetsAt: Date.parse(value.resets_at) || 0 } : null;
    cacheAccountUsage({ usage5h: window(snapshot.usage.five_hour), usage7d: window(snapshot.usage.seven_day), ts: snapshot.observedAt }, currentClaudeScope(profile.id));
    try { claudeQuotaPrecompact?.onUsage(profile, snapshot); }
    catch (error) { console.warn('[quota-precompact] onUsage failed:', error.message); }
  },
});
// 账号风控标记（2026-10-31）：观察期内不推荐，自动换号不选；手动使用不受限。
const accountRiskStore = require('./core/account-risk-flags').createAccountRiskStore({ dataDir: getHubDataDir() });
const claudeAccountSwitch = require('./main/claude-account-switch').createClaudeAccountSwitch({
  sessionManager, broker: claudeAccountBroker,
  isRiskFlagged: id => accountRiskStore.isFlagged('claude', id),
  profiles: () => {
    const tools = require('./core/claude-subscription-profiles');
    const config = getHubConfig();
    return tools.normalizeProfiles(config.claudeSubscriptionProfiles).map(p => tools.resolveProfile(config, p.id));
  },
  scopeFor: id => require('./core/claude-subscription-profiles').usageScope(getHubConfig(), id),
  sendToPty: (...args) => require('./core/group-chat-watcher').sendToPty(...args),
  drainSubmission: id => require('./core/group-chat-watcher').drainSubmission(id),
  saveSession: session => sessionStore.saveSessionFile(session.id, session),
  prefreshEnabled: () => getHubConfig().claudeBackend !== 'api',
  // 换号后在新进程里接着原对话，并换一个新的原生会话编号（2026-10-28）。
  relaunch: (id, guard) => relaunchClaudeAfterAccountSwitch(id, guard),
  // 跨出口换号前经目标线路实测出口 IP（2026-10-29）：专线对配置 IP，共享出口对已记录的基线。
  verifyRoute: profile => {
    const tools = require('./core/claude-subscription-profiles'), network = require('./core/claude-account-network');
    let sharedProxy = null, sharedBaseline = null;
    try { sharedProxy = network.sharedRouteProxy(tools.sharedNetworkEnv(getHubConfig()).HTTPS_PROXY); } catch {}
    try { sharedBaseline = JSON.parse(fs.readFileSync(path.join(getHubDataDir(), 'claude-egress-baseline.json'), 'utf8')).shared || null; } catch {}
    return network.verifyRoute(profile, { sharedProxy, sharedBaseline });
  },
});
function relaunchClaudeAfterAccountSwitch(id, guard) {
  return sessionOperations.restartSession(id, { claudeForkOnResume: true }, { reason: 'account-switch', guard });
}
sessionManager.claudeAccountSwitch = claudeAccountSwitch;
try {
  claudeQuotaPrecompact = require('./main/claude-quota-precompact').createClaudeQuotaPrecompact({
    sessionManager, broker: claudeAccountBroker,
    isRiskFlagged: id => accountRiskStore.isFlagged('claude', id),
    profiles: () => {
      const tools = require('./core/claude-subscription-profiles');
      const config = getHubConfig();
      return tools.normalizeProfiles(config.claudeSubscriptionProfiles).map(p => tools.resolveProfile(config, p.id));
    },
    // 2026-10-29 起可跨出口换号：候选不再限同出口，出口核对在换号那一步做。
    sameRoute: () => true,
    requestAccount: (id, profileId) => claudeAccountSwitch.requestAccount(id, profileId),
    notify: (sessionId, message, level) => sendToRenderer('session-notice', { sessionId, message, level }),
  });
} catch (error) { console.error('[quota-precompact] unavailable:', error.message); }
// 会议页停录、存完（或用户选了仍然退出）后再次请求退出（Issue #148）：等同托盘「退出」，走正常收尾。
// 只认主窗口主页面，且必须是「这次退出刚被会议拦下」之后的一次性放行（不绕过「会话正在回答」的确认），见 main/meeting-quit-gate.js。
const meetingQuitGate = require('./main/meeting-quit-gate').createMeetingQuitGate();
ipcMain.handle('hub:quit-after-meeting', (event) => require('./main/meeting-quit-gate').handleQuitAfterMeeting(event, {
  mainWindow, gate: meetingQuitGate, quit: () => { trayController?.markQuitting(); setImmediate(() => app.quit()); },
}));
ipcMain.handle('hub:meeting-quit-cancelled', (event) => require('./main/meeting-quit-gate').handleQuitCancelled(event, { mainWindow, gate: meetingQuitGate }));

ipcMain.handle('session:set-claude-auto-switch', (_event, payload = {}) => claudeAccountSwitch.setAutoSwitch(payload.sessionId, payload.enabled));
ipcMain.handle('session:claude-account-options', (_event, payload = {}) => claudeAccountSwitch.accountOptions(payload.sessionId));
ipcMain.handle('session:set-claude-account', (_event, payload = {}) => claudeAccountSwitch.requestAccount(payload.sessionId, payload.profileId));
const restartCodexAccount = require('./main/codex-account-restart').createCodexAccountRestart({
  sessionManager, restartSession:(...args) => sessionOperations.restartSession(...args),
  saveSession:session => sessionStore.saveSessionFile(session.id,session), sendToRenderer,
  confirmResume:(session,guard)=>require('./main/codex-account-status').confirmCodexAccountResume({
    manager:sessionManager,session,guard,sendToPty:(...args)=>require('./core/group-chat-watcher').sendToPty(...args)}),
  validateLaunch:session=>ensureCodexAccountNamespace(session.kind,session),
});
const codexCredentialBackoff = new Map();
const codexAccountSwitch = require('./main/codex-account-switch').createCodexAccountSwitch({
  sessionManager,
  isRiskFlagged: id => accountRiskStore.isFlagged('codex', id),
  profiles:() => {
    const config = require('./core/codex-global-account').currentConfig();
    return config.codexSubscriptionProfiles.map(profile => {
      // One unusable account (e.g. a built-in home outside an isolated test root)
      // is listed as unavailable; it must not make every send in the Hub fail.
      let resolved;
      try { resolved = require('./core/codex-global-account').resolveAccount({...config,codexSubscriptionProfile:profile.id}); }
      catch (error) { return {id:profile.id,label:profile.label,home:'',available:false,reason:error.message}; }
      let available = false;
      try {
        const auth = JSON.parse(fs.readFileSync(path.join(resolved.home,'auth.json'),'utf8').replace(/^\uFEFF/,''));
        available = !!auth.tokens?.access_token && !auth.OPENAI_API_KEY;
      } catch { /* Missing or unreadable credentials are displayed as unavailable. */ }
      return {...resolved,available,reason:available ? '' : '此账号尚未登录，请在账号中心登录'};
    });
  },
  readUsage:profile => readCodexAccountUsage({home:profile.home,proxy:getHubConfig().proxy,
    env:require('./main/codex-account-namespace').cleanCodexAccountEnv(process.env),
    cwd:os.homedir(),timeoutMs:12000,exactPercent:true}),
  prepareCredentials:async (id,profile) => {
    const session = sessionManager.getSession(id);
    if (!session?.codexRuntimeHome) return {needsRestart:false};
    const runtime = require('./core/codex-account-runtime');
    let state;
    try { state = runtime.getCredentialState(profile,session.codexRuntimeHome); }
    catch (error) { if (error.code !== 'CODEX_RUNTIME_EXPIRED') throw error; }
    if (!state || (state.expiresAt && state.expiresAt-Date.now() < 120000)) {
      if ((codexCredentialBackoff.get(profile.id) || 0) > Date.now()) throw new Error('账号凭据续期暂未完成，请稍后再试；消息未发送');
      try {
        await readCodexAccountUsage({home:profile.home,proxy:getHubConfig().proxy,cwd:os.homedir(),
          env:require('./main/codex-account-namespace').cleanCodexAccountEnv(process.env),
          timeoutMs:12000,refreshCredentials:true,exactPercent:true});
        state = runtime.getCredentialState(profile,session.codexRuntimeHome);
      } catch (error) { codexCredentialBackoff.set(profile.id,Date.now()+60000); throw error; }
    }
    return {needsRestart:state.needsUpdate};
  },
  switchAccount:restartCodexAccount,
  sendToPty:(...args) => require('./core/group-chat-watcher').sendToPty(...args),
  saveSession:session => sessionStore.saveSessionFile(session.id,session),
});
sessionManager.codexAccountSwitch = codexAccountSwitch;
ipcMain.handle('session:set-codex-auto-switch', (_event,payload={}) => codexAccountSwitch.setAutoSwitch(payload.sessionId,payload.enabled));
ipcMain.handle('session:codex-account-options', (_event,payload={}) => codexAccountSwitch.accountOptions(payload.sessionId));
ipcMain.handle('session:set-codex-account', (_event,payload={}) => codexAccountSwitch.requestAccount(payload.sessionId,payload.profileId));
function codexAccountTurnEvent(ev) {
  const session = sessionManager.getSession(ev.hubSessionId);
  return {sessionId:ev.hubSessionId,nativeSessionId:ev.codexSid || session?.codexSid,
    turnId:ev.turnId,at:normalizeEventTime(ev.startedAt ?? ev.failedAt ?? ev.completedAt,Date.now()),
    prompt:ev.prompt || ev.text,error:ev.message,errorDetails:ev.errorInfo};
}
async function ensureCodexAccountNamespace(kind,opts={}) {
  if (!/^codex(?:-resume)?$/.test(kind) || !(opts.codexAccountPinned || opts.codexRuntimeHome)
      || require('./core/chatgpt-web-models').isChatgptWebModel(opts.model)) return;
  const config = require('./core/codex-global-account').currentConfig();
  if (config.companyCli || config.codexBackend === 'api') return;
  const context = require('./core/codex-global-account').resolveAccount({...config,
    codexSubscriptionProfile:opts.codexContextProfile || opts.codexProfile || config.codexSubscriptionProfile});
  let cwd=opts.cwd;
  try { if (!cwd || !fs.statSync(cwd).isDirectory()) cwd=null; } catch {cwd=null;}
  const namespace=require('./main/codex-account-namespace');
  await namespace.assertCodexAccountNamespace({cache:namespace.passCache,
    home:opts.codexRuntimeHome || context.home,cwd:cwd || process.env.USERPROFILE || process.env.HOME || os.homedir(),env:process.env});
}


sessionManager.on('session-updated', session => {
  if (isCodeAgentKind(session.kind)) {
    sessionStore.markDirty(session.id, sessionManager.getSession(session.id));
    sendToRenderer('session-updated', { session });
    return;
  }
  if (session.agentRuntime === 'pty' && /^codex(?:-resume)?$/.test(session.kind) && session.codexProfile) {
    sessionStore.markDirty(session.id, sessionManager.getSession(session.id));
    sendToRenderer('session-updated', {session});
    queueMicrotask(() => codexAccountSwitch.onRuntimeChanged(session.id));
    return;
  }
  if (session.agentRuntime === 'pty' && session.claudeRuntimeHome) {
    sessionStore.markDirty(session.id, sessionManager.getSession(session.id));
    sendToRenderer('session-updated', { session });
    return;
  }
  if (session.agentRuntime === 'pty' && isCodexCliKind(session.kind) && session.runtimeTruth) {
    sendToRenderer('session-updated', { session });
    return;
  }
  // 否则上面几条都不匹配，界面一直停在结构化的样子。只有结构化会话带 channelPrimary。
  if (session.channelPrimary && session.runtimeBackend !== 'claude-stream-json') {
    sessionStore.markDirty(session.id, sessionManager.getSession(session.id));
    sendToRenderer('session-updated', { session });
    return;
  }
  if (session.runtimeBackend !== 'claude-stream-json') return;
  sessionUsageService.bind(session);
  if(!isSessionViewer(session))sessionStore.markDirty(session.id, sessionManager.getSession(session.id));
  sendToRenderer('session-updated', { session });
});
sessionManager.on('native-agent-item', event => {
  const {sessionId,source,userMessageId,clientSubmissionId,epoch,providerSessionId}=event;
  nativeItemNotifications.schedule(sessionId,userMessageId || clientSubmissionId || '',()=>
    sendToRenderer('native-agent-item',{sessionId,source,userMessageId,clientSubmissionId,epoch,providerSessionId}));
});
sessionManager.on('native-agent-lifecycle', event => {
  nativeItemNotifications.flush(event.sessionId);
  if (event.signalSource !== 'claude-stream-json') return;
  const native = sessionManager.getNativeClaude(event.sessionId);
  const record = native?.records.get(event.clientSubmissionId);
  if (!native || !record) return;
  const payload = { ...event, submittedAt: record.createdAt, startedAt: native.runtime.startedAt,
    completedAt: native.runtime.completedAt, transcriptPath: null };
  if (event.type === 'submission-accepted') {
    transcriptTap.emit('prompt-submitted', { ...payload, text: record.text });
    sendToRenderer('session:prompt-receipt', { sessionId: event.sessionId,
      clientSubmissionId: event.clientSubmissionId, status: 'confirmed' });
  } else if (event.type === 'agent-turn-started') transcriptTap.emit('turn-started', payload);
  else if (event.type === 'agent-turn-complete') {
    if (event.status === 'completed') transcriptTap.emit('turn-complete', payload);
    else if (event.status === 'interrupted') transcriptTap.emit('turn-aborted', payload);
    else transcriptTap.emit('turn-error', { ...payload, message: native.runtime.reason });
    // 只有失败的一轮会武装等待，而且要在失败之后重读一次账号额度才作数。
    void Promise.resolve(claudeQuotaResume.onTurnComplete(event))
      .catch(error => console.warn('[claude-quota] arm failed:', error && error.message));
  }
});

// Deep-summary service singleton: instantiated from config-driven fallback chain.
// Providers tried in order; first one with a parseable response wins.

// Claude / CodeAgent / Codex: refresh from the bound transcript at turn end.
// Stop hook 那一刻才开始盯的记录拿不到 model（尾巴从文件末尾读起），这时从记录末尾补读最后一条回答的 model。
// 2026-10-13 公司真机：会话答了几十轮，Hub 一次实际模型都没记下（回合结束事件没走到这里）。
// 所以 CodeAgent 的 Stop hook 也直接来这里读一次（via=stop-hook）。
// 两条路可能乱序：完成事件携带的 tail 缓存可落后于磁盘，模型与用量必须取同一条最新回答。
// 按实际 writer 排序异步读取；关闭重开或读期间改选模型后，旧结果不能回写。
const codeAgentModelObservations = new WeakMap();
async function observeCodeAgentModel(hubSessionId, ev, transcriptPath, source = 'turn-complete') {
  try {
    const writer = sessionManager.sessions.get(hubSessionId);
    const before = sessionManager.getSession(hubSessionId);
    if (!writer || !before) return;
    const observation = { epoch: writer.modelSubmissionEpoch };
    codeAgentModelObservations.set(writer, observation);
    const requestedModel = before.currentModel?.id;
    const codeAgentModels = require('./core/codeagent-models');
    const actualModels = require('./core/session-actual-model');
    const file = before.transcriptPath;
    // 等待读取期间会话已关闭、又发了新一轮或换了模型：这次读到的作废（终端和卡片同一套）。
    const superseded = now => !now || sessionManager.sessions.get(hubSessionId) !== writer
      || ['closed', 'dormant', 'exited'].includes(now.status)
      || writer.closeRequestedAt || writer.suspendRequestedAt || writer.confirmedExit || writer.pty?.closed
      || codeAgentModelObservations.get(writer) !== observation
      || now.currentModel?.id !== requestedModel
      || now.fixedModel !== before.fixedModel
      || now.ccSessionId !== before.ccSessionId || now.codexSid !== before.codexSid
      || writer.modelSubmissionEpoch !== observation.epoch
      || now.transcriptPath !== before.transcriptPath;
    // 卡片会话（共享后台）：所选模型由卡片自己管，这里只读 CodeAgent 原生记录，记下实际由谁作答，不改所选、不算用量。远程会话的记录不在本机，不读。
    if (before.codeagentRunMode === 'serve' && writer.cardDriver) {
      const patch = before.codeagentRemote ? null : await actualModels.cardAnswerFields(before, writer.pty?.client,
        { startedAt: Number(ev?.completedAt) - Number(ev?.durationMs) || 0 });
      if (superseded(sessionManager.getSession(hubSessionId))) return;
      const updated = patch && sessionManager.updateSessionMeta(hubSessionId, patch);
      if (updated) { sessionStore.markDirty(hubSessionId, updated); sendToRenderer('session-updated', { session: updated }); }
      if (!file || before.codeagentRemote) return; // 恢复来的卡片有记录文件：往下只更新用量和上次成功线路，所选和「实际在用」不再动
    }
    const last = await actualModels.readActualModel(before, { file,
      parserService: typeof transcriptParserService === 'undefined' ? null : transcriptParserService });
    if (!last) return;
    const modelId = last.model.trim(), modelAt = last.ts, usage = last.usage || null;
    let session = sessionManager.getSession(hubSessionId);
    if (superseded(session)) return;
    const card = before.codeagentRunMode === 'serve' && !!writer.cardDriver;
    if (card && !(modelAt >= (Number(ev?.completedAt) - Number(ev?.durationMs) || 0))) return; // 这一轮的记录还没落盘，读到的是上一轮
    // Apply the same confirmation floor to every provider, before any model
    // or usage update. Missing/equal timestamps cannot prove a newer answer.
    if (Number.isFinite(session.modelSwitchConfirmedAt)
      && (!Number.isFinite(modelAt) || modelAt <= session.modelSwitchConfirmedAt)) return;
    if (!codeAgentModels.isCodeAgentSession(session)) {
      const fields = actualModels.actualModelFields(session, modelId);
      if (Object.keys(fields).length) {
        const updated = sessionManager.updateSessionMeta(hubSessionId, fields);
        if (updated) { sessionStore.markDirty(hubSessionId, updated); sendToRenderer('session-updated', { session: updated }); }
      }
      return;
    }
    // 上下文占比（输入框旁的圆环）：CodeAgent 没有状态栏回调，按这一轮的用量算，见 core/codeagent-models.js。
    if (session && usage) {
      const configDir = session.codeagentConfigDir || require('./core/codeagent-config').resolveCodeAgentConfig(process.env).configDir;
      const { window } = codeAgentModels.contextWindowFor(configDir, [session.currentModel?.id, modelId], fs,
        { dataDir: getHubDataDir(), accountKey: session.codeagentPoolAccount || 'personal', provider: session.codeagentModelProvider || session.currentModel?.provider || '' });
      const context = codeAgentModels.contextFromUsage(usage, window);
      if (context && (context.contextUsed !== session.contextUsed || context.contextEffectiveMax !== session.contextEffectiveMax)) {
        const withContext = sessionManager.updateSessionMeta(hubSessionId, context);
        if (withContext) { session = withContext; sessionStore.markDirty(hubSessionId, withContext); }
        sendToRenderer('status-event', { sessionId: hubSessionId, ...context });
      }
    }
    // 后台（终端里 /model）换了模型时，把回答里的后端模型名对回这个号的模型清单（同版本号候选里优先 CodeAgent 当前默认模型）。
    const resolveSwitch = actual => {
      const guard = require('./core/codeagent-default-model-guard');
      const dir = guard.sessionConfigDir(session, { dataDir: getHubDataDir() });
      return require('./core/codeagent-resume-model').resolveAccountModel(actual, {
        dataDir: getHubDataDir(), configDir: dir, accountKey: session.codeagentPoolAccount || 'personal',
      });
    };
    // 用户在终端里用 /model 换过没有：只看这个会话自己的原生记录。已处理到哪条回答记在内存里，下次只往前读到那里。
    let terminalChoice = null;
    try {
      const choices = require('./core/codeagent-terminal-model-choice');
      // 只看这次启动之后写的：更早的（启动时 Hub 替用户选的、上次的切换）不算。
      const seen = Math.max(writer.terminalChoiceCheckedAt || 0, Number(writer.startedAt) || 0, Number(session.spawnedAt) || 0);
      terminalChoice = before.codeagentRunMode === 'serve' ? null : await choices.lastChoice(file, Math.max(seen, Number(session.modelSwitchConfirmedAt) || 0));
      session = sessionManager.getSession(hubSessionId);
      if (superseded(session)) return;
      if (terminalChoice) {
        const dir = require('./core/codeagent-default-model-guard').sessionConfigDir(session, { dataDir: getHubDataDir() });
        terminalChoice.model = choices.matchList(terminalChoice.label, require('./core/codeagent-resume-model').listedModels({ dataDir: getHubDataDir(), configDir: dir, accountKey: session.codeagentPoolAccount || 'personal' }));
      }
    } catch { terminalChoice = null; } // 读不到就按「用户没换过」处理，保留所选
    if (card && modelId && session.codeagentActualModel !== modelId) sessionManager.updateSessionMeta(hubSessionId, { codeagentActualModel: modelId });
    const observed = session && modelId && !card ? codeAgentModels.observeModel(session, modelId, { at: modelAt, resolveSwitch, followActual: true, terminalChoice }) : null;
    let choiceSaved = !terminalChoice || !!terminalChoice.model; // 清单外的不记成处理过：之后每轮都要认得，不误报没生效
    // 分身启动没选上、用户到后台终端里手动 /model 选上了：回答的实际模型就是所选的，撤掉分身页的提示（R53b）。
    try {
      // 回答里报的是后端名（maas-glm-5-3-*）时，按观察到的会话模型名、再按对回号清单的模型名认（复审 2 P2-1）。
      if (session?.codeagentPickMiss && require('./core/avatar/agent-session').pickMissResolvedByAnswer(session, modelId,
        { observedModel: observed?.fields?.currentModel?.id || '', resolveSwitch })) {
        sessionManager.updateSessionMeta(hubSessionId, { codeagentPickMiss: null });
        sendToRenderer('avatar:changed', {});
      }
    } catch (error) { console.warn('[codeagent-model] 撤分身选型提示失败：' + error.message); }
    try {
      if (source === 'turn-complete' && !session.purpose && !session.autonomous && !observed?.mismatch
        && !require('./core/company-assistant/turn-api-error').lastApiError(file)) {
        const configDir = session.codeagentConfigDir || require('./core/codeagent-config').resolveCodeAgentConfig(process.env).configDir;
        let settings = {}; try { settings = JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8')); } catch { /* 无配置时只认明确的会话线路。 */ }
        require('./core/codeagent-assistant-route').rememberSuccess(getHubDataDir(), session, last, {
          options: codeAgentModels.modelOptions(getHubDataDir(), { configDir, accountKey: session.codeagentPoolAccount || 'personal' }), settings });
      }
    } catch (error) { console.warn('[codeagent-model] 保存手动成功线路失败：' + error.message); }
    if (observed || !modelId) {
      codeAgentModels.appendModelLog(getHubDataDir(), {
        event: 'observe', via: source, session: String(hubSessionId || '').slice(0, 8),
        current: session?.currentModel?.id, actual: modelId || '(none)', transcript: file ? 'yes' : 'no',
        switched: observed?.fields?.currentModel?.id,
        ...(observed?.backendSwitch ? { backendSwitch: observed.backendSwitch.resolved ? 'menu' : 'display-only' } : {}),
      });
    }
    // 只改了设置文件的换模型（settings-only）：这一轮回答出来就算核对过了，撤掉「待核对」；对不上时记下，状态行照实写（不弹浮动提示）。
    const verifyFields = {};
    // 只认切换之后的回答：stop-hook 读到的可能还是切换前那一轮（审查 P1），时间戳缺失或不晚于切换时刻都不算核对过。
    const answeredAfterSwitch = Number.isFinite(modelAt) && Number.isFinite(Number(session.modelSwitchUnverified?.at))
      && modelAt > Number(session.modelSwitchUnverified.at);
    if (session.modelSwitchUnverified && modelId && answeredAfterSwitch) verifyFields.modelSwitchUnverified = null;
    if (observed?.mismatch) verifyFields.modelSwitchMismatch = { requested: observed.mismatch.requested, actual: observed.mismatch.actual, at: Date.now() };
    else if (session.modelSwitchMismatch && modelId && Number.isFinite(modelAt) && modelAt > Number(session.modelSwitchMismatch.at || 0)) verifyFields.modelSwitchMismatch = null;
    if (!observed) {
      if (choiceSaved && modelId && Number.isFinite(modelAt)) writer.terminalChoiceCheckedAt = modelAt;
      if (Object.keys(verifyFields).length) {
        const cleared = sessionManager.updateSessionMeta(hubSessionId, verifyFields);
        if (cleared) { sessionStore.markDirty(hubSessionId, cleared); sendToRenderer('session-updated', { session: cleared }); }
      }
      return;
    }
    Object.assign(observed.fields, verifyFields);
    if (observed.fields.fixedModel && writer.codeagentSettingsActive) {
      // Only a transcript-confirmed, catalog-resolved launch id may replace
      // the session's --settings pin. Unknown backend spellings stay display-only.
      try {
        require('./core/session-manager')._private.writeCodeAgentLaunchSettings(getHubDataDir(), hubSessionId, observed.fields.fixedModel);
      } catch (error) {
        delete observed.fields.fixedModel;
        delete observed.fields.codeagentUserModel;
        delete observed.fields.modelPinSource;
        delete observed.fields.modelChange;
        delete observed.fields.modelSwitchConfirmedAt;
        choiceSaved = false; // 下一轮重试
        sendToRenderer('session-notice', { sessionId: hubSessionId, level: 'warning',
          message: `实际模型已确认，但同步会话启动设置失败：${error.message}` });
      }
    }
    if (choiceSaved && Number.isFinite(modelAt)) writer.terminalChoiceCheckedAt = modelAt;
    if (observed.settingsOnlyVerification) codeAgentModels.appendModelLog(getHubDataDir(), { event: 'switch-settings-only-verified',
      session: String(hubSessionId).slice(0, 8), ...observed.settingsOnlyVerification });
    const updated = Object.keys(observed.fields).length ? sessionManager.updateSessionMeta(hubSessionId, observed.fields) : null;
    if (updated) {
      sessionStore.markDirty(hubSessionId, updated);
      sendToRenderer('session-updated', { session: updated });
    }
    if (observed.mismatch) {
      codeAgentModels.appendModelLog(getHubDataDir(), { event: 'switch-mismatch', session: String(hubSessionId).slice(0, 8),
        requested: observed.mismatch.requested, actual: observed.mismatch.actual });
      // 「三层轻提示」（11-29 定）：不弹浮动提示，写在模型标签旁的状态行（session.modelSwitchMismatch，见 core/session-actual-model.js）。
    }
    if (codeAgentModels.recordObserved(getHubDataDir(), modelId)) {
      sendToRenderer('codeagent-models-changed', { options: require('./core/codeagent-config').localModelOptions(getHubDataDir()) });
    }
  } catch (error) {
    console.warn('[codeagent-model] observe failed:', error && error.message);
  }
}

// Wire TranscriptTap → MeetingRoomManager timeline.
// When a sub-session's CLI finishes a turn, append the AI text to its
// meeting's timeline (if the sub-session belongs to a meeting).
transcriptTap.on('turn-complete', (ev) => {
  const { hubSessionId, text, completedAt } = ev || {};
  if (hubSessionId && resumeCandidates?.service.isRatePending(hubSessionId) &&
      require('./main/resume-candidates-service').terminalErrorReply(ev)) {
    transcriptTap.emit('turn-error', { ...ev, message: text, failedAt: completedAt || Date.now() });
    return;
  }
  try { turnOutcome().complete(hubSessionId, text); } catch { /* 计数失败不影响收尾 */ }
  try { assistantService?.onTurnComplete?.(hubSessionId, { ...(ev || {}), completedAt: normalizeEventTime(completedAt, Date.now()) }); } catch (error) { console.warn('[assistant] usage', error.message); }
  sessionManager.noteAgentTurnFinished(hubSessionId, ev || {});
  codexAccountSwitch.onCompleted(codexAccountTurnEvent(ev || {}));
  const completionAt = normalizeEventTime(completedAt, Date.now());
  if (sessionManager.sessions.get(hubSessionId)?.agentTurnCompletedAt === completionAt) {
    resumeCandidates?.noteCompleted(hubSessionId, completionAt);
  }
  let session = sessionManager.getSession(hubSessionId);
  // Persist reply recency in main as well as renderer. This closes the gap where
  // a renderer reload/suspend between transcript completion and its IPC handler
  // left a dormant card anchored to the prompt time.
  if (session && completionAt >= (Number(session.lastCompletedAt) || 0)) {
    const updated = sessionManager.updateSessionMeta(hubSessionId, { lastCompletedAt: completionAt });
    if (updated) {
      session = updated;
      sessionStore.markDirty(hubSessionId, updated);
    }
  }
  if (session && /^codeagent(?:-resume)?$/.test(String(session.kind || ''))) {
    require('./core/codeagent-usage-menu').markUsageDirty(getHubDataDir(), session.codeagentPoolAccount || 'personal');
    void observeCodeAgentModel(hubSessionId, ev || {}, session.transcriptPath);
  } else if (session && require('./core/session-actual-model').transcriptKind(session)) {
    void observeCodeAgentModel(hubSessionId, ev || {}, session.transcriptPath);
  }
  Promise.resolve(completionNotifier.handleTurnComplete(ev || {}, session)).catch((error) => {
    console.warn('[completion-notifier] session completion handling failed:', error && error.message);
  });
  if (session && session.meetingId) {
    const turn = meetingManager.appendTurn(
      session.meetingId,
      hubSessionId,
      text,
      completionAt,
    );
    if (turn) {
      sendToRenderer('meeting-timeline-updated', { meetingId: session.meetingId, turn });
    }
    // (Driver-mode auto-review removed when driver mode was deprecated.)
  }

  // spec2/S3：把 turn-complete 广播给 renderer，供历史会话/侧边栏卡片实时刷新。
  // 注意：这里独立于上面的 meeting timeline 逻辑——非群聊的普通会话也要广播。
  try {
    let transcriptPath = ev && ev.transcriptPath ? ev.transcriptPath : null;
    if (!transcriptPath && session && session.transcriptPath) {
      transcriptPath = session.transcriptPath;
    }
    if (!transcriptPath && session && session.ccSessionId) {
      try { transcriptPath = findTranscriptByCCSessionId(session.ccSessionId); } catch {}
    }
    sendToRenderer('turn-complete-event', {
      hubSessionId,
      ccSessionId: session ? session.ccSessionId : null,
      transcriptPath,
      text,
      completedAt: completionAt,
      meetingId: session ? session.meetingId : null,
      kind: session ? session.kind : null,
      durationMs: ev ? ev.durationMs : null,
      signalSource: ev ? ev.signalSource : null,
      turnId: ev ? ev.turnId || null : null,
    });
  } catch (e) {
    console.warn('[spec2/S3] turn-complete-event broadcast failed:', e && e.message);
  }
});

let companyAiTasks = null;
const runCompanyAi = (request, options) => {
  if (!companyAiTasks) return Promise.reject(new Error('CodeAgent 服务尚未准备好，请稍后重试'));
  return companyAiTasks.run(request, options);
};
const autoTitleManager = createAutoTitleManager({
  runCompanyAi,
  allAiKinds: ALL_AI_KINDS,
  getHubConfig,
  kindLabels: KIND_LABELS,
  meetingManager,
  sendToRenderer,
  sessionManager,
  workspaceService,
});
const { maybeAutoTitleMeetingFromPrompt } = autoTitleManager;
// 交接跟人走（2026-10-20，main/reference-handoff.js）：带【引用会话】的消息发出时，把被引用的旧会话（已关闭的）名下的公司联动编号转过来。
// 和自动起标题挂在同一处：三条上报路径（原生记录、Claude hook、Codex hook）都经过这里。
const referenceHandoff = require('./main/reference-handoff.js').createReferenceHandoff({
  getTranscriptDir: () => require('./core/data-dir').getHubTranscriptDir(),
  getBridge: () => null,
});
function maybeAutoTitleSessionFromPrompt(ev) {
  try { referenceHandoff.onPrompt(ev); } catch (error) { console.warn('[reference-handoff]', error && error.message); }
  return autoTitleManager.maybeAutoTitleSessionFromPrompt(ev);
}
// Codex /goal auto-continuations can begin without a user_message event. Keep
// this lifecycle signal separate from prompt-submitted so it cannot trigger
// auto-title or notification prompt bookkeeping with synthetic text.
transcriptTap.on('turn-started', (ev) => {
  if (!ev || !ev.hubSessionId) return;
  codexAccountSwitch.onPrompt(codexAccountTurnEvent(ev));
  completionNotifier.noteTurnStarted(ev);
  try { resumeCandidates?.noteTurnStarted(ev.hubSessionId, ev.signalSource === 'claude-stream-json' ? ev.submittedAt : ev.startedAt); } catch { /* 只影响自动续跑 */ }
  const session = sessionManager.getSession(ev.hubSessionId);
  try {
    if (session?.runtimeBackend !== 'claude-stream-json') sessionManager.noteAgentTurnStarted(ev.hubSessionId, {
      startedAt: ev.startedAt,
      signalSource: ev.signalSource || 'task_started',
      turnId: ev.turnId || null,
    });
  } catch (error) {
    console.warn('[codex task] main-process lifecycle note failed:', error && error.message);
  }
  try {
    sendToRenderer('turn-started-event', {
      hubSessionId: ev.hubSessionId,
      transcriptPath: ev.transcriptPath || (session ? session.transcriptPath : null),
      startedAt: ev.startedAt != null ? ev.startedAt : Date.now(),
      meetingId: session ? session.meetingId : null,
      kind: session ? session.kind : null,
      signalSource: ev.signalSource || 'task_started',
      turnId: ev.turnId || null,
    });
  } catch (error) {
    console.warn('[codex task] turn-started-event broadcast failed:', error && error.message);
  }
});

// r27d：真实失败交给桌宠，亮橙灯、举「出错了」卡。只有权威失败事件（Codex task_complete.error、CLI 退回终端）
// 走这里并带 err:true；中止、警示色都不算出错。同一次失败重复上报时 failedAt 相同，桌宠按 id 去重。
function petTurnFailed(sessionId, failedAt, message) {
  try {
    const notice = require('./core/hub-pet/state').failureNotice(sessionManager.getSession(sessionId), sessionId, failedAt, message, HUB_PET_ASSISTANT_PURPOSES);
    if (notice) hubPetController?.routeDesktopNotice?.(notice);
  } catch (error) {
    console.warn('[hub-pet] turn-failed notice failed:', error && error.message);
  }
}
// Stop 到了但最后一条没有正文：转成 pending 的回合，延时后收尾（core/stop-pending-settle.js）。
const stopPendingSettle = require('./core/stop-pending-settle').createStopPendingSettle({
  manager: sessionManager, getTurnSeq: id => sessionManager.sessions.get(id)?.agentTurnStartSeq || 0,
});
// CodeAgent 回合中 CLI 退回宿主 shell：结束这一轮并让界面退出"工作中"（core/cli-exit-watch.js）。
require('./core/cli-exit-watch').createCliExitWatch({
  manager: sessionManager,
  onExited: ({ sessionId, failedAt, kind }) => {
    const session = sessionManager.getSession(sessionId);
    global.__teamService?.memberTurnHooks?.failed(sessionId, null, failedAt, 'CLI 已退出到系统终端，本轮没有完成');
    // 退出前屏幕最后几行：界面「详情」里给出，同时记进 window-events.log，提示被关掉后仍能在诊断里查到。
    let tail = [];
    try { tail = require('./core/host-shell-detector').hostShellExitTail(sessionManager.sessions.get(sessionId)?.ringBuffer); } catch {}
    try { searchEventLog('turn-failed', { sessionId: String(sessionId).slice(0, 80), kind: String(kind || ''), reason: 'cli-exited-to-shell', at: new Date(failedAt).toISOString(), tail: tail.join(' | ').slice(0, 600) }); } catch {}
    sendToRenderer('turn-failed-event', {
      hubSessionId: sessionId, transcriptPath: session ? session.transcriptPath : null, failedAt,
      meetingId: session ? session.meetingId : null, kind, signalSource: 'cli-exited-to-shell', turnId: null,
      message: 'CLI 已退出到系统终端，本轮没有完成；请重连会话后再发消息。',
      occurrenceId: `cli-exit:${sessionId}:${failedAt}`,
      exitTail: tail,
    });
    petTurnFailed(sessionId, failedAt, 'CLI 已退出到系统终端，本轮没有完成。');
    try { turnOutcome().error(sessionId, 'CLI 已退出到系统终端，本轮没有完成。'); } catch { /* 计数失败不影响 */ }
  },
}).start();
// CLI 退回终端但 PTY 还在的会话算有进程，由上面的 cli-exit-watch 提示，这里不重复判。
ipcMain.handle('session:scan-unfinished-turns', (_event, payload = {}) => require('./core/unfinished-turn.js').scanUnfinishedTurns(payload.items, {
  isLive: id => { const entry = sessionManager.sessions.get(id); return !!(entry && entry.pty && !entry.confirmedExit); },
  metaOf: id => sessionManager.getSession(id) || null,
}));
let statusAudit = null;
ipcMain.handle('session:status-audit', (_event, payload = {}) => {
  if (!statusAudit) statusAudit = require('./core/status-audit.js').createStatusAudit({ dataDir: getHubDataDir() });
  return statusAudit.scan(payload.items);
});
// CodeAgent 在终端里报了会话级错误（如部门模型管控 SessionRequestError），原生记录里没有：结束这一轮并把原文显示出来（core/codeagent-screen-error.js）。
async function recoverCodeAgentModelRevocation({ sessionId, modelRevoked, message }) {
  const session = sessionManager.getSession(sessionId);
  // 分身后台会话自己处理（换代码仓库目录或就地报错，core/avatar/agent-session.js），不弹前台的选模型确认、不挂常驻横幅（R64 审查 P2）。
  if (!session || session.purpose === 'avatar-agent' || !modelRevoked || typeof sessionOperations?.confirmSessionModel !== 'function') return;
  const model = session.fixedModel || session.currentModel?.id || modelRevoked.model || '';
  const reason = modelRevoked.reason || '当前模型已不可用';
  const error = Object.assign(require('./core/session-model-pin').unavailableError(model, reason, []), { modelRevoked: true });
  const updated = sessionManager.updateSessionMeta(sessionId, {
    modelConfirmationRequired: true,
    modelUnavailableReason: `${reason}：${String(message || modelRevoked.text || '').slice(0, 240)}`,
  });
  if (updated) sendToRenderer('session-updated', { session: updated });
  const requestId = `model-revoked-${sessionId}-${Date.now()}`;
  try {
    const result = await sessionOperations.confirmSessionModel(sessionId, error, { clientSubmissionId: requestId });
    // 群聊/小队的等待状态由 session-model-wait 驱动成员卡片；没有可关联的
    // 单条工作流消息时不擅自重发，避免把同一轮任务发两遍。
    if (result?.ok && !session.meetingId && typeof promptOperations?.resendAfterModelSwitch === 'function') {
      await promptOperations.resendAfterModelSwitch(sessionId, { clientSubmissionId: requestId + '-retry' });
    }
  } catch (recoveryError) {
    console.warn('[codeagent] 模型权限恢复失败：' + recoveryError.message);
  }
}

// 最近一次屏幕报错按会话记一份：后台功能（分身）不看界面事件，靠它及时认出「外部模型管控 / 不在可信仓」（R64）。
const codeagentScreenErrors = new Map();
require('./core/codeagent-screen-error').createScreenErrorWatch({
  manager: sessionManager,
  readScreen: id => {
    const entry = sessionManager.sessions?.get?.(id);
    const text = sessionManager.getSessionBuffer(id);
    return text == null ? null : { text, cols: Number(entry?.pty?.cols) || 120, rows: Number(entry?.pty?.rows) || 30 };
  },
  renderRows: raw => require('./core/hub-phone/session-chat').renderRows(raw),
  onError: ({ sessionId, failedAt, kind, message, modelRevoked, trustedRepoRequired }) => {
    const session = sessionManager.getSession(sessionId);
    codeagentScreenErrors.delete(sessionId);
    codeagentScreenErrors.set(sessionId, { at: Number(failedAt) || Date.now(), message: String(message || '').slice(0, 400), trustedRepo: !!trustedRepoRequired, modelRevoked: !!modelRevoked });
    if (codeagentScreenErrors.size > 64) codeagentScreenErrors.delete(codeagentScreenErrors.keys().next().value);
    // 已由屏幕观察器按当前回合确认结束，部分终端错误不写入记录。
    if (resumeCandidates?.service.isRatePending(sessionId) ||
        (!trustedRepoRequired && !modelRevoked && require('./core/auto-resume/decide').classifyFailure(message) === 'rate')) {
      resumeCandidates?.noteTurnFailed(sessionId, { at: failedAt, message });
    }
    if (trustedRepoRequired) {
      // 屏幕报错不进入原生记录；显式结束群聊成员的等待，卡片持久化目录限制原因。
      try { groupChatDispatcher?.getActiveWatchers().get(sessionId)?.markErrored('trusted_repo_required'); }
      catch (error) { console.warn('[codeagent] 群聊可信仓错误结算失败：' + error.message); }
    } else if (modelRevoked) void recoverCodeAgentModelRevocation({ sessionId, modelRevoked, message });
    // 终端本轮已经结束，始终通知界面收尾。只抑制重复的桌面失败提醒。
    sendToRenderer('turn-failed-event', {
      hubSessionId: sessionId, transcriptPath: session ? session.transcriptPath : null, failedAt,
      meetingId: session ? session.meetingId : null, kind, signalSource: 'codeagent-screen-error', turnId: null,
      message, trustedRepoRequired: !!trustedRepoRequired, occurrenceId: `codeagent-screen-error:${sessionId}:${failedAt}`,
    });
    if (!resumeCandidates?.service.isRatePending(sessionId)) petTurnFailed(sessionId, failedAt, message);
    // 屏幕报错不经 transcriptTap，单独记一次失败（审查 P1-1；5 秒内同会话只算一次）。
    try { turnOutcome().error(sessionId, message); } catch { /* 计数失败不影响 */ }
  },
}).start();
transcriptTap.on('turn-pending', (ev) => { try { stopPendingSettle.onPending(ev); } catch (error) { console.warn('[stop-settle]', error.message); } });

transcriptTap.on('turn-aborted', (ev) => {
  if (!ev || !ev.hubSessionId) return;
  // 原生会话的中断只带 status + completedAt：补上 abortedAt，免得被记成「正常答完」（巡检判停据此认答完）。
  const abortedAt = ev.abortedAt ?? ev.completedAt ?? Date.now();
  const ended = { ...ev, abortedAt };
  const accepted = sessionManager.noteAgentTurnFinished(ev.hubSessionId, ended);
  completionNotifier.noteTurnAborted(ev);
  // 同 turn-error 校验回合归属。CLI 收尾只撤销本轮倒计时，手动停止以操作入口为准。
  if (ev.signalSource !== 'task_complete_without_answer' &&
      (accepted || sessionManager.isCurrentAgentTurnEvent(ev.hubSessionId, ended))) {
    const refAt = Number(ev.startedAt || ev.submittedAt || abortedAt);
    try { resumeCandidates?.noteTurnAborted(ev.hubSessionId, refAt, { observed: true }); } catch { /* 只影响自动续跑 */ }
  }
  const session = sessionManager.getSession(ev.hubSessionId);
  try {
    sendToRenderer('turn-aborted-event', {
      hubSessionId: ev.hubSessionId,
      transcriptPath: ev.transcriptPath || (session ? session.transcriptPath : null),
      abortedAt: ev.abortedAt != null ? ev.abortedAt : Date.now(),
      meetingId: session ? session.meetingId : null,
      kind: session ? session.kind : null,
      signalSource: ev.signalSource || 'turn_aborted',
      turnId: ev.turnId || null,
    });
  } catch (error) {
    console.warn('[codex task] turn-aborted-event broadcast failed:', error && error.message);
  }
});

// Codex writes transport failures as task_complete.error. Forward the
// authoritative occurrence instead of relying only on PTY text, because the
// full-screen TUI can redraw an old error line during every later turn.
transcriptTap.on('turn-error', (ev) => {
  if (!ev || !ev.hubSessionId) return;
  // Rollout errors carry completedAt. Label the terminal event before main
  // retains it, so renderer reload cannot turn a failed request into success.
  const failedAt = ev.failedAt != null ? ev.failedAt : ev.completedAt != null ? ev.completedAt : Date.now();
  const accepted = sessionManager.noteAgentTurnFinished(ev.hubSessionId, { ...ev, failedAt });
  // 桌宠只认本回合的失败：上一轮迟到的失败（旧回合标识或早于本回合开始）不弹卡、不亮橙灯（r27e）。
  const petCurrent = accepted || sessionManager.isCurrentAgentTurnEvent(ev.hubSessionId, { ...ev, failedAt });
  completionNotifier.noteTurnFailed(ev);
  // 自动续跑（W5）：Codex / DSH 不读记录，凭这条结构化失败事件判因（只记本回合的，迟到的旧失败不算）。
  if (petCurrent) {
    try {
      resumeCandidates?.noteTurnFailed(ev.hubSessionId, { ...ev, at: normalizeEventTime(failedAt, Date.now()) });
    } catch { /* 只影响自动续跑 */ }
  }
  const rateWaiting = petCurrent && resumeCandidates?.service.isRatePending(ev.hubSessionId);
  // 先让续跑处理本轮结果。仍在等限流才暂停自动换号，额度耗尽交回原换号流程。
  void codexAccountSwitch.onFailure(codexAccountTurnEvent(ev), { skipAutoSwitch: !!rateWaiting })
    .catch(error => console.error('[codex-account]', error.message));
  const session = sessionManager.getSession(ev.hubSessionId);
  try {
    sendToRenderer('turn-failed-event', {
      hubSessionId: ev.hubSessionId,
      transcriptPath: ev.transcriptPath || (session ? session.transcriptPath : null),
      failedAt,
      meetingId: session ? session.meetingId : null,
      kind: session ? session.kind : null,
      signalSource: ev.signalSource || 'task_complete_error',
      turnId: ev.turnId || null,
      message: ev.message || ev.reason || ev.error || '本轮执行失败（没有拿到具体原因）',
      errorInfo: ev.errorInfo || null,
      occurrenceId: ev.occurrenceId || null,
    });
  } catch (error) {
    console.warn('[codex task] turn-failed-event broadcast failed:', error && error.message);
  }
  if (petCurrent && !rateWaiting) queueMicrotask(() => {
    // 常驻服务在同步失败通知之后才清空 active，等续跑计划落定再决定是否提醒。
    if (!resumeCandidates?.service.isRatePending(ev.hubSessionId)) petTurnFailed(ev.hubSessionId, failedAt, ev.message);
  });
  if (petCurrent) { try { turnOutcome().error(ev.hubSessionId, ev.message || ev.reason || ev.error || ''); } catch { /* 计数失败不影响 */ } }
});

transcriptTap.on('prompt-submitted', (ev) => {
  const { hubSessionId, text, submittedAt } = ev || {};
  completionNotifier.notePromptSubmitted(ev || {});
  try { turnOutcome().submitted(hubSessionId); } catch { /* 计数失败不影响发送 */ }
  if (!hubSessionId) return;
  const session = sessionManager.getSession(hubSessionId);
  try { resumeCandidates?.noteTurnStarted(hubSessionId, submittedAt); } catch { /* 只影响自动续跑 */ }
  maybeAutoTitleSessionFromPrompt({ ...ev, text: require('./core/memory-index-envelope').splitMemoryIndex(text).userText });
  try {
    sendToRenderer('prompt-submitted-event', {
      hubSessionId,
      transcriptPath: ev ? ev.transcriptPath : null,
      text,
      submittedAt: submittedAt != null ? submittedAt : Date.now(),
      meetingId: session ? session.meetingId : null,
      kind: session ? session.kind : null,
      signalSource: ev ? ev.signalSource : null,
      turnId: ev ? ev.turnId || null : null,
    });
  } catch (e) {
    console.warn('[codex prompt] prompt-submitted-event broadcast failed:', e && e.message);
  }
});

// Kimi's main wire stays quiet while an Agent/Coder sub-agent does the actual
// work. PTY byte bursts cannot be used as a status signal for Kimi because its
// interactive TUI redraws on ordinary typing. Forward the authoritative
// Agent tool.call/tool.result lifecycle instead, so the sidebar stays running
// for the whole background job rather than turning idle after the main step.
transcriptTap.on('background-work-changed', (ev) => {
  if (!ev || !ev.hubSessionId) return;
  const session = sessionManager.getSession(ev.hubSessionId);
  try {
    sendToRenderer('background-work-event', {
      ...ev,
      meetingId: session ? session.meetingId : null,
      kind: session ? session.kind : (ev.kind || null),
    });
  } catch (error) {
    console.warn('[kimi background] background-work-event broadcast failed:', error && error.message);
  }
});

// `contextMax` is the user's launch request. Codex can clamp it to the current
// model catalog and then applies its effective-window percentage. The actual
// runtime value arrives in token_count.model_context_window; persist it under a
// separate key so a later resume never turns the clamp into the next request.
transcriptTap.on('context-window-observed', (ev) => {
  if (!ev || !ev.hubSessionId) return;
  const contextEffectiveMax = Number(ev.contextEffectiveMax);
  if (!Number.isInteger(contextEffectiveMax) || contextEffectiveMax <= 0) return;
  const observedAtValue = Number(ev.observedAt);
  const contextEffectiveObservedAt = Number.isFinite(observedAtValue) && observedAtValue > 0
    ? observedAtValue
    : Date.now();
  try {
    const current = sessionManager.getSession(ev.hubSessionId);
    if (!current) return;
    if (current.contextEffectiveMax === contextEffectiveMax
        && Number(current.contextEffectiveObservedAt) >= contextEffectiveObservedAt) return;
    const updated = sessionManager.updateSessionMeta(ev.hubSessionId, {
      contextEffectiveMax,
      contextEffectiveObservedAt,
    });
    if (!updated) return;
    void sessionStore.markDirtyImmediate(ev.hubSessionId, updated).catch((error) => {
      console.warn('[codex-context] per-session persist failed:', error && error.message);
    });
    const persisted = lastPersistedSessions.find(item => item && item.hubId === ev.hubSessionId);
    if (persisted) {
      persisted.contextEffectiveMax = contextEffectiveMax;
      persisted.contextEffectiveObservedAt = contextEffectiveObservedAt;
      persisted.updatedAt = Date.now();
    }
    sendToRenderer('session-updated', { session: updated });
  } catch (error) {
    console.warn('[codex-context] observation handling failed:', error && error.message);
  }
});

// Persist resume meta when transcript-tap binds a sub-session to its native CLI sid.
transcriptTap.on('session-bound', (ev) => {
  if (!ev || !ev.hubSessionId) return;
  try {
    if (isCodexCliKind(ev.kind) && (ev.codexSid || ev.rolloutPath)) {
      const current = sessionManager.getSession(ev.hubSessionId);
      const patch = {};
      if (ev.codexSid) patch.codexSid = ev.codexSid;
      if (ev.rolloutPath) patch.transcriptPath = ev.rolloutPath;
      if (current && current.codexSessionsRoot) patch.codexSessionsRoot = current.codexSessionsRoot;
      if (current && current.codexAllowMtimeFallback) patch.codexAllowMtimeFallback = true;
      sessionManager.updateSessionMeta(ev.hubSessionId, patch);
    } else if (isClaudeFamily(ev.kind) && ev.transcriptPath) {
      sessionManager.updateSessionMeta(ev.hubSessionId, {transcriptPath:ev.transcriptPath});
    } else if ((ev.kind === 'gemini' || ev.kind === 'gemini-resume')
        && (ev.geminiChatId || ev.geminiProjectHash || ev.geminiProjectRoot)) {
      const patch = {};
      if (ev.geminiChatId) patch.geminiChatId = ev.geminiChatId;
      if (ev.geminiProjectHash) patch.geminiProjectHash = ev.geminiProjectHash;
      if (ev.geminiProjectRoot) patch.geminiProjectRoot = ev.geminiProjectRoot;
      if (ev.sessionPath) patch.transcriptPath = ev.sessionPath;
      sessionManager.updateSessionMeta(ev.hubSessionId, patch);
    } else if (isKimiCliKind(ev.kind) && (ev.kimiSid || ev.wirePath || ev.sessionDir)) {
      const patch = {};
      if (ev.kimiSid) patch.kimiSid = ev.kimiSid;
      if (ev.sessionDir) patch.kimiSessionDir = ev.sessionDir;
      if (ev.wirePath) patch.transcriptPath = ev.wirePath;
      sessionManager.updateSessionMeta(ev.hubSessionId, patch);
    }
  } catch {}
  // A recovered group-chat attempt may have resumed before its rollout was
  // bound. Binding is the strongest moment to retry collection: never resend
  // the prompt, just reconcile the persisted final answer for this sid.
  const recoveryTimer = setTimeout(() => {
    if (groupChatDispatcher && typeof groupChatDispatcher.recoverSession === 'function') {
      groupChatDispatcher.recoverSession(ev.hubSessionId).catch((error) => {
        console.warn('[groupchat] transcript-bound recovery failed:', error && error.message);
      });
    }
  }, 0);
  recoveryTimer.unref?.();
  // Find the session in lastPersistedSessions and merge new fields.
  const idx = lastPersistedSessions.findIndex(s => s.hubId === ev.hubSessionId);
  if (idx < 0) {
    if (isCodexCliKind(ev.kind) && (ev.codexSid || ev.rolloutPath)) {
      sendToRenderer('session-meta-updated', {
        hubSessionId: ev.hubSessionId,
        kind: ev.kind,
        codexSid: ev.codexSid,
        transcriptPath: ev.rolloutPath,
        codexSessionsRoot: sessionManager.getSession(ev.hubSessionId)?.codexSessionsRoot || null,
        codexAllowMtimeFallback: !!sessionManager.getSession(ev.hubSessionId)?.codexAllowMtimeFallback,
      });
    } else if ((ev.kind === 'gemini' || ev.kind === 'gemini-resume')
        && (ev.geminiChatId || ev.geminiProjectHash || ev.geminiProjectRoot)) {
      sendToRenderer('session-meta-updated', {
        hubSessionId: ev.hubSessionId,
        kind: ev.kind,
        geminiChatId: ev.geminiChatId,
        geminiProjectHash: ev.geminiProjectHash,
        geminiProjectRoot: ev.geminiProjectRoot,
        transcriptPath: ev.sessionPath,
      });
    } else if (isKimiCliKind(ev.kind) && (ev.kimiSid || ev.wirePath || ev.sessionDir)) {
      sendToRenderer('session-meta-updated', {
        hubSessionId: ev.hubSessionId,
        kind: ev.kind,
        kimiSid: ev.kimiSid,
        kimiSessionDir: ev.sessionDir,
        transcriptPath: ev.wirePath,
      });
    }
    return;
  }
  const cur = lastPersistedSessions[idx];
  let changed = false;
  if (isCodexCliKind(ev.kind) && ev.codexSid && cur.codexSid !== ev.codexSid) {
    cur.codexSid = ev.codexSid;
    changed = true;
  }
  if (isCodexCliKind(ev.kind) && ev.rolloutPath && cur.transcriptPath !== ev.rolloutPath) {
    cur.transcriptPath = ev.rolloutPath;
    changed = true;
  }
  const liveSession = isCodexCliKind(ev.kind) ? sessionManager.getSession(ev.hubSessionId) : null;
  if (isCodexCliKind(ev.kind) && liveSession && liveSession.codexSessionsRoot && cur.codexSessionsRoot !== liveSession.codexSessionsRoot) {
    cur.codexSessionsRoot = liveSession.codexSessionsRoot;
    changed = true;
  }
  if (isCodexCliKind(ev.kind) && liveSession && liveSession.codexAllowMtimeFallback && cur.codexAllowMtimeFallback !== true) {
    cur.codexAllowMtimeFallback = true;
    changed = true;
  }
  if (ev.kind === 'gemini') {
    if (ev.sessionPath && cur.transcriptPath !== ev.sessionPath) { cur.transcriptPath = ev.sessionPath; changed = true; }
    if (ev.geminiChatId && cur.geminiChatId !== ev.geminiChatId) { cur.geminiChatId = ev.geminiChatId; changed = true; }
    if (ev.geminiProjectHash && cur.geminiProjectHash !== ev.geminiProjectHash) { cur.geminiProjectHash = ev.geminiProjectHash; changed = true; }
    if (ev.geminiProjectRoot && cur.geminiProjectRoot !== ev.geminiProjectRoot) { cur.geminiProjectRoot = ev.geminiProjectRoot; changed = true; }
  }
  if (isKimiCliKind(ev.kind)) {
    if (ev.kimiSid && cur.kimiSid !== ev.kimiSid) { cur.kimiSid = ev.kimiSid; changed = true; }
    if (ev.sessionDir && cur.kimiSessionDir !== ev.sessionDir) { cur.kimiSessionDir = ev.sessionDir; changed = true; }
    if (ev.wirePath && cur.transcriptPath !== ev.wirePath) { cur.transcriptPath = ev.wirePath; changed = true; }
  }
  if (changed) {
    cur.updatedAt = Date.now();  // 让后续 stateStore merge 用最新版本胜出
    stateStore.save({
      version: 1,
      cleanShutdown: false,
      sessions: lastPersistedSessions,
      meetings: meetingManager.getAllMeetings(),
      immersiveByMeeting: _immersiveByMeeting,
    });
    // 2026-05-07 maintainer：sid 类字段一旦确定就立刻 sync 写 per-session JSON。
    //   不靠 200ms debounce，不靠 state.json 防抖 500ms——任何一个 race / crash
    //   都不会再让 Codex/Gemini 的 transcript 关联丢失。
    try { void sessionStore.markDirtyImmediate(ev.hubSessionId, cur); }
    catch (e) { console.warn('[hub] sessionStore sync persist failed:', e.message); }

    // Spec 3 · W12：广播给 renderer 让 sessions Map 即刻同步（之前只写磁盘，
    // renderer 内存不更新 → codex/gemini 的 resume meta 必须 reboot 才生效）
    sendToRenderer('session-meta-updated', {
      hubSessionId: ev.hubSessionId,
      kind: ev.kind,
      codexSid: cur.codexSid,
      transcriptPath: cur.transcriptPath,
      codexSessionsRoot: cur.codexSessionsRoot,
      codexAllowMtimeFallback: !!cur.codexAllowMtimeFallback,
      geminiChatId: cur.geminiChatId,
      geminiProjectHash: cur.geminiProjectHash,
      geminiProjectRoot: cur.geminiProjectRoot,
      kimiSid: cur.kimiSid,
      kimiSessionDir: cur.kimiSessionDir,
    });
    console.log(`[群聊] persisted resume meta for ${ev.kind} session ${ev.hubSessionId.slice(0,8)}`);
  }
});

sessionManager.hookToken = HOOK_TOKEN;  // port set after listen
sessionManager.teamTokenFor = teamTokenFor;

// Pin a stable AppUserModelID before creating the window so Windows keeps Hub's
// taskbar identity independent from electron.exe. Native toast notifications are
// intentionally disabled; this identity is still required by shell shortcuts and
// Explorer taskbar reconstruction. win32-only.
if (process.platform === 'win32' && !isIsolatedHub()) {
  app.setAppUserModelId(HUB_APP_USER_MODEL_ID); // = package.json build.appId
}

// Windows drops the window HICON whenever the taskbar identity is rebuilt, and
// the button then falls back to electron.exe's own icon — the Electron atom.
//
// 2026-08-08：b4fd5d5 已经预见到这点，但只挂了 'show'/'restore'，而这两个事件
// 对一个**始终可见**的窗口永远不会触发。实测链条：系统 08-06 14:11 启动 →
// Hub 14:17 起来图标正常 → explorer.exe 08-07 19:56:47 崩溃重启（Application
// Error 1000/1001 三条）→ 任务栏重建、HICON 丢失 → 08-08 17:40 截图已是原子图标，
// 期间窗口一直开着，没有任何事件把图标补回去。
// 所以除事件外，还要在 shell watchdog 的每一拍无条件重贴一次。setIcon 幂等，
// NativeImage 缓存后单次开销就是一个 WM_SETICON，15 秒一次可以忽略。
let _cachedHubWindowIcon = null;
function getHubWindowIcon() {
  if (_cachedHubWindowIcon && !_cachedHubWindowIcon.isEmpty()) return _cachedHubWindowIcon;
  _cachedHubWindowIcon = nativeImage.createFromPath(path.join(__dirname, 'claude-wx.ico'));
  return _cachedHubWindowIcon;
}
function reassertHubWindowIcon() {
  if (process.platform !== 'win32') return false;
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const icon = getHubWindowIcon();
  if (!icon || icon.isEmpty()) return false;
  mainWindow.setIcon(icon);
  return true;
}

function keepIsolatedE2EWindowHidden() {
  return HIDDEN_E2E_WINDOW_REQUESTED && HIDDEN_E2E_DATA_DIR_SAFE;
}

function focusPrimaryWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  // A hidden isolated E2E still exercises the real BrowserWindow/webContents,
  // but must never flash a Hub look-alike onto the user's production desktop.
  // Requiring both flags keeps normal and production launches unchanged.
  if (keepIsolatedE2EWindowHidden()) return true;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
  reassertHubWindowIcon();
  return true;
}

module.exports.focusPrimaryWindow = focusPrimaryWindow;

let mainWindowCreatedOnce = false;
let pendingInstanceFocus = false;
function bringPrimaryWindowToFront() {
  const win = mainWindow;
  const focused = focusPrimaryWindow();
  if (!focused || !win || win.isDestroyed() || keepIsolatedE2EWindowHidden()) return focused;
  // Windows 不让后台进程直接抢前台：短暂置顶一下再放开，窗口才会真的到最前，而不只是任务栏闪一下。
  try {
    if (typeof app.focus === 'function') app.focus({ steal: true });
    win.setAlwaysOnTop(true);
    win.moveTop();
    win.focus();
    setTimeout(() => { try { if (!win.isDestroyed()) win.setAlwaysOnTop(false); } catch (_) {} }, 300).unref?.();
  } catch (error) {
    console.warn('[multi-open] 置顶切换失败：', error && error.message);
  }
  return true;
}

// T6：窗口按钮区的底色与符号色。默认值对应 dark 皮肤，换皮肤时由渲染层把
// **当前皮肤真实算出来的颜色**发过来（见 hub:titlebar-overlay）—— 主进程不再
// 维护第二份调色板，否则加一套皮肤就得改两个地方，迟早对不上。
const HUB_TITLE_BAR_OVERLAY_DEFAULT = Object.freeze({
  color: '#0f1319',
  symbolColor: '#7f8a9a',
  height: 44,
});

// 合法的 #rgb / #rrggbb。渲染层送来的是 getComputedStyle 的结果，
// 主题里偶尔会是 rgb() 或带 alpha 的写法，setTitleBarOverlay 不认，
// 认不出就退回默认值 —— 宁可颜色不跟，也不要让整个调用抛异常。
function normalizeOverlayColor(value, fallback) {
  const text = String(value || '').trim();
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(text) ? text : fallback;
}

// 最后一次真正应用成功的 overlay 颜色。E2E 要断言「换皮肤时窗口按钮区跟着变」，
// 而这件事在页面里看不见（那三个按钮是 Windows 画的，不在 DOM 里）—— 不记一笔
// 就只能靠截图比色，那既不稳也说不清到底是哪一步没生效。
let lastAppliedTitleBarOverlay = null;

function applyHubTitleBarOverlay(colors = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  // 原生标题栏模式下没有 overlay 可改，调了会抛。
  if (mainWindow._hubNativeTitleBar) return null;
  const next = {
    color: normalizeOverlayColor(colors.color, HUB_TITLE_BAR_OVERLAY_DEFAULT.color),
    symbolColor: normalizeOverlayColor(colors.symbolColor, HUB_TITLE_BAR_OVERLAY_DEFAULT.symbolColor),
    height: HUB_TITLE_BAR_OVERLAY_DEFAULT.height,
  };
  try {
    mainWindow.setTitleBarOverlay(next);
    lastAppliedTitleBarOverlay = next;
    return next;
  } catch (error) {
    // 非 Windows 平台、或窗口已经在销毁流程里 —— 换个颜色而已，不值得让它冒泡。
    console.warn('[titlebar] setTitleBarOverlay failed:', error && error.message);
    return null;
  }
}

// 窗口的真实形态。E2E 专用：页面里问不出「我上面有没有一条系统标题栏」，
// 只有主进程知道。
ipcMain.handle('debug:window-shape', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  return {
    title: mainWindow.getTitle(),
    nativeTitleBar: !!mainWindow._hubNativeTitleBar,
    maximized: mainWindow.isMaximized(),
    overlay: lastAppliedTitleBarOverlay,
    // 截屏黑屏排查：只读回报主窗口状态，不改用户的渲染或防截屏设置。
    contentProtected: mainWindow.isContentProtected(),
    backgroundColor: mainWindow.getBackgroundColor(),
  };
});

ipcMain.on('hub:titlebar-overlay', (_event, colors) => {
  applyHubTitleBarOverlay(colors || {});
});

// 双击工具栏空白处最大化 / 还原。原生标题栏本来就有这个行为，隐掉它之后必须
// 自己补 —— 少了这一下，用户会觉得顶部这条栏「是个假标题栏」。
ipcMain.handle('hub:toggle-maximize', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  // 返回的是「这次做了哪个动作」，不是做完之后的状态：Windows 上
  // maximize() 是异步的，紧跟着读 isMaximized() 拿到的还是旧值，
  // 那个返回值会稳定地骗人。真状态由 maximize / unmaximize 事件推给渲染层。
  const action = mainWindow.isMaximized() ? 'unmaximize' : 'maximize';
  mainWindow[action]();
  return action;
});

// 由 Hub 拉起自己的所有路径（远程重启、重启并继续、增量更新脚本、完整安装包、任务栏「新 Hub」）都先经
// core/clean-launch-env.js：去掉会话标记和确认不该用的 CodeAgent 配置目录，工作目录明显异常时换成安装目录（2026-10-19）。
function hubLaunchTarget() {
  return {
    execPath: process.execPath, appRoot: __dirname, isPackaged: HUB_IS_PACKAGED,
    // 继承目录判定还没出来时现算（不读注册表：落在号池里照样去掉，其余不动）
    decide: env => require('./core/codeagent-config').decideInherited({ env, dataDir: getHubDataDir(), persisted: { user: null, system: null, error: '还没读' } }),
  };
}
function relaunchHubClean(options = {}) {
  // 清环境出任何错都不能影响 Hub 被拉起：退回原来的 app.relaunch（relaunchApp 内部对准备阶段也有同样的兜底）。
  try {
    return require('./core/clean-launch-env').relaunchApp(app, options, hubLaunchTarget(), { dataDir: getHubDataDir() });
  } catch (error) {
    console.warn('[launch-env] 干净再启动失败，按原环境再启动：' + (error && error.message));
    app.relaunch(options && Object.keys(options).length ? options : undefined);
    return { removed: [], cwd: null, fallback: true, error: String(error && error.message || error) };
  }
}
function prepareHubLaunchClean() {
  return require('./core/clean-launch-env').prepareHubLaunch(hubLaunchTarget());
}

ipcMain.handle('hub:new-instance', () => launchHubInstance({
  appRoot: __dirname,
  execPath: isIsolatedHub() || HUB_IS_PACKAGED ? process.execPath : resolveHubLaunchExePath({
    execPath: process.execPath,
    icoPath: path.join(__dirname, 'claude-wx.ico'),
    productVersion: require('./package.json').version,
  }),
  isPackaged: HUB_IS_PACKAGED,
  env: prepareHubLaunchClean().env,
}));

// 端到端测试读主进程的启动环境（只在隔离实例里有）：启动自检清掉了什么、当前工作目录、指定变量的值。
if (isIsolatedHub()) {
  ipcMain.handle('debug:launch-env', async (_event, names = []) => {
    const launchEnv = require('./core/clean-launch-env');
    const report = launchEnv.startupReport();
    const pickEnv = {};
    for (const n of Array.isArray(names) ? names : []) pickEnv[n] = process.env[n] === undefined ? null : process.env[n];
    const strip = r => (r ? { removed: r.removed.map(x => x.name), initialCwd: r.initialCwd, cwdChanged: r.cwdChanged, configDir: r.configDir } : null);
    return { pid: process.pid, cwd: process.cwd(), startup: strip(report), env: pickEnv };
  });
}

let hangStackOptIn = null;
function createWindow() {
  // Load the icon as a NativeImage so we can pass it to BrowserWindow AND
  // re-apply via setIcon — on Windows the constructor `icon` alone sometimes
  // misses the taskbar; the explicit setIcon nails it.
  const iconPath = path.join(__dirname, 'claude-wx.ico');
  const winIcon = getHubWindowIcon();

  // 标题动态读 package.json 版本号，避免硬编码漂移（card-redesign 0.2.0 起）
  const _pkgVersion = (() => {
    try { return require('./package.json').version || ''; } catch { return ''; }
  })();
  // 2026-05-03 maintainer：标题带 PID，方便桌面同时存在多个 Hub 窗口（生产+测试）时
  //   一眼区分哪个对应哪个 PID — 调试时不再需要 Get-Process 反查。
  // 社区版标题同时写出社区版本与所基于的上游版本，用户报问题时一眼可见。
  // 产品名和版本标注随发行目标（公司版的名字与标注见 target.json）。
  const { upstreamVersion: _upstreamVersion, productName: _productName, editionBadge: _editionBadge } = require('./core/distribution');
  const _hubTitle = `${_productName}${_editionBadge ? ' ' + _editionBadge : ''} v${_pkgVersion}${_upstreamVersion ? `（上游 ${_upstreamVersion}）` : ''}：PID ${process.pid}`;
  // T6 冷杉 v2：隐藏原生标题栏，让渲染层那条 44px 工具栏直接顶到窗口顶边。
  // 三个系统窗口按钮仍由 Windows 自己画（titleBarOverlay），所以最大化 / 还原 /
  // 关闭的行为、Snap Layouts、右键系统菜单全部保持原生，不需要 Hub 自己复刻一套。
  //
  // 逃生口：CLAUDE_HUB_NATIVE_TITLEBAR=1 时整段跳过，回到原生标题栏。
  // 无边框窗口出问题（远程桌面、某些 Windows 版本、辅助工具）时，用户还有一条
  // 不改代码就能开回去的路 —— Hub 是每天要用的工具，不能只有一种能开的形态。
  const nativeTitleBar = process.env.CLAUDE_HUB_NATIVE_TITLEBAR === '1';
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: _hubTitle,
    backgroundColor: '#0d1117',
    icon: winIcon,
    show: false,
    autoHideMenuBar: true,
    ...(nativeTitleBar ? {} : {
      titleBarStyle: 'hidden',
      titleBarOverlay: { ...HUB_TITLE_BAR_OVERLAY_DEFAULT },
    }),
    webPreferences: {
      disableDialogs: true, // 只限工作台本身，内嵌网站和文件选择器仍由各自处理。
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
      webviewTag: true,
      // 关闭了显卡加速（兼容渲染）时告诉界面进程：终端改用 DOM 渲染（见 renderer loadGpuRenderer）。
      additionalArguments: process.__hubGpuDisabledReason ? ['--ai-hub-gpu-disabled'] : [],
    },
  });
  mainWindowCreatedOnce = true;
  mainWindow._hubNativeTitleBar = nativeTitleBar;
  // 窗口在屏幕上就一直出帧 + 窗口事件日志（公司真机「点后台冻住、半分钟后黑屏」，见该模块注释）。
  let windowEventLog = null;
  try {
    const keepRendering = require('./core/window-keep-rendering.js');
    windowEventLog = keepRendering.installWindowKeepRendering(mainWindow, {
      app, ipcMain, dataDir: getHubDataDir(),
      enabled: keepRendering.shouldKeepRendering({ community: require('./core/distribution').community }),
      // 后台运行的隔离测试窗口按「看得见」处理；AI_HUB_REAL_VISIBILITY_E2E=1 时不豁免，用来实测最小化省多少。
      alwaysVisible: () => process.env.AI_HUB_REAL_VISIBILITY_E2E !== '1' && (!!mainWindow.__hubBackgroundE2E || keepIsolatedE2EWindowHidden()),
    })?.log || null;
  } catch (error) { console.warn('[window] keep-rendering setup failed:', error && error.message); }
  // 窗口缩放兜底（core/window-scale-guard.js，2026-10-19 公司真机「自动拉起后按 100% 排版」）：
  // 只在检测到窗口缩放和所在显示器不一致时做一次 setBounds / 重新最大化，正常启动只读不改。
  // 测试窗口（屏幕外的后台窗口、隐藏窗口）不装；隔离实例设 CLAUDE_HUB_E2E_SCALE_GUARD=1 才装，
  // CLAUDE_HUB_E2E_SCALE_PROBE 可覆盖读数来模拟不一致。
  try {
    const e2eScaleGuard = isIsolatedHub() && process.env.CLAUDE_HUB_E2E_SCALE_GUARD === '1';
    if (e2eScaleGuard || (!mainWindow.__hubBackgroundE2E && !keepIsolatedE2EWindowHidden())) {
      let probeOverride = null;
      if (e2eScaleGuard && process.env.CLAUDE_HUB_E2E_SCALE_PROBE) {
        try { probeOverride = JSON.parse(process.env.CLAUDE_HUB_E2E_SCALE_PROBE); } catch { probeOverride = null; }
      }
      require('./core/window-scale-guard.js').installWindowScaleGuard(mainWindow, {
        screen, powerMonitor, probeOverride,
        log: windowEventLog || ((event, detail) => console.warn('[window]', event, JSON.stringify(detail))),
      });
    }
  } catch (error) { console.warn('[window] scale guard setup failed:', error && error.message); }
  // 界面进程崩溃（公司真机 crashed -36861，原因待崩溃转储区分）后自动重新载入界面，会话都在主进程里不受影响；
  // 卡住时记下界面正在跑的代码和内存（见该模块注释）。
  try {
    const win = mainWindow;
    // 恢复载荷（出事原因、要回到的群 / 会话）只经一次性 IPC 交给新页面，不放进地址（m16 审查 P1-3）
    const crashMailbox = require('./core/crash-restore-plan').createRecoveryMailbox();
    try { ipcMain.removeHandler('hub:crash-recovery-take'); } catch {}
    ipcMain.handle('hub:crash-recovery-take', event => (!win.isDestroyed() && event.sender === win.webContents ? crashMailbox.take() : null));
    require('./core/renderer-crash-recovery.js').installRendererCrashRecovery(win, {
      app, ipcMain,
      log: windowEventLog || ((event, detail) => console.warn('[window]', event, JSON.stringify(detail))),
      reload: ({ reason, exitCode, attempt, restore }) => {
        observeMeetingE2E?.('crash-recovery-reload', { reason, exitCode, attempt, restore, webContentsId: win.webContents.id });
        // 带上出事时打开的群 / 会话，界面开机后回到原来的页面；同一个群 10 分钟内第 2 次出事改为回主页并说明（负责人 #1362）。
        crashMailbox.put(reason, restore);
        hangStackOptIn?.arm(); return win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
      },
      hangStacks: !!hangStackOptIn,
      // 卡死自救的秒数：AI_HUB_STALL_RESCUE_SEC=0 关掉，其余数字按秒改。
      ...(String(process.env.AI_HUB_STALL_RESCUE_SEC || '').trim() !== '' && Number.isFinite(Number(process.env.AI_HUB_STALL_RESCUE_SEC))
        ? { rescueStallMs: Math.max(0, Number(process.env.AI_HUB_STALL_RESCUE_SEC)) * 1000 } : {}),
    });
  } catch (error) { console.warn('[window] crash recovery setup failed:', error && error.message); }
  // 会话占用核对要同步查进程启动时间：启动 15 秒后在后台把常驻 PowerShell 热起来，第一次核对就不用等它冷启动
  // （core/process-birth-helper.js；原来每次同步新拉一个 powershell，忙时卡主进程 4–5 秒）。
  setTimeout(() => { try { void require('./core/process-birth-helper').warmAsync(); } catch {} }, 15_000).unref?.();
  // 退出时收掉后台查询线程和它的 PowerShell（审查 r1 P2-3）。
  app.once('will-quit', () => { try { require('./core/process-birth-helper').stop(); } catch {} });
  require('./main/ipc/preview-immersive-handlers.js').bindPreviewImmersiveWindow(mainWindow);
  // 工具栏要知道窗口是不是最大化：Windows 最大化一个隐藏标题栏的窗口时，
  // 窗口会比屏幕大出一圈边框，顶部那几像素会被切掉。渲染层拿这个状态决定
  // 要不要补那一圈，而不是靠猜。
  const emitWindowState = () => {
    sendToRenderer('hub:window-state', {
      maximized: !mainWindow.isMaximized ? false : mainWindow.isMaximized(),
      fullScreen: !mainWindow.isFullScreen ? false : mainWindow.isFullScreen(),
      nativeTitleBar,
      version: _pkgVersion,
      pid: process.pid,
    });
  };
  mainWindow.on('maximize', emitWindowState);
  mainWindow.on('unmaximize', emitWindowState);
  mainWindow.on('enter-full-screen', emitWindowState);
  mainWindow.on('leave-full-screen', emitWindowState);
  mainWindow.webContents.on('did-finish-load', emitWindowState);
  if (!desktopNotificationController) {
    desktopNotificationController = createDesktopNotificationController({
      BrowserWindow,
      screen,
      ipcMain,
      htmlPath: path.join(__dirname, 'renderer', 'desktop-notification.html'),
      preloadPath: path.join(__dirname, 'renderer', 'desktop-notification-preload.js'),
      getMainWindow: () => mainWindow,
      focusPrimaryWindow,
      sendToRenderer,
      canShow: payload => desktopNoticesAllowed(payload) && (!keepIsolatedE2EWindowHidden()
        || process.env.CLAUDE_HUB_E2E_SHOW_NOTIFICATION === '1'),
      // 开着桌宠时，通知由桌宠举卡片说；桌宠没开或被收起时照旧弹这张卡（2026-11-09）。
      route: payload => hubPetController?.routeDesktopNotice?.(payload) === true,
      logger: console,
    });
  }
  if (!meetingCaptionOverlay) {
    meetingCaptionOverlay = require('./main/meeting-caption-overlay.js').createCaptionOverlay({
      BrowserWindow, screen, ipcMain, dataDir: getHubDataDir(),
      htmlPath: path.join(__dirname, 'renderer', 'meeting-caption', 'caption.html'),
      preloadPath: path.join(__dirname, 'renderer', 'meeting-caption', 'caption-preload.js'),
      keepHidden: keepIsolatedE2EWindowHidden(), logger: console,
    });
    // 字幕服务的 line/status 事件走 sendToRenderer，悬浮窗才收得到（只发主窗口一次，不重复）。
    require('./core/company-assistant/meeting-caption').setBroadcast(sendToRenderer);
    // 隔离测试专用：注入假字幕事件、读悬浮窗状态、模拟拖动。生产实例不注册。
    if (keepIsolatedE2EWindowHidden()) {
      ipcMain.handle('meeting-caption-e2e', (_event, req = {}) => {
        if (req.op === 'emit') { sendToRenderer(String(req.channel || ''), req.data); return true; }
        if (req.op === 'move') { meetingCaptionOverlay.moveTo(req.x, req.y); return true; }
        return meetingCaptionOverlay.state();
      });
    }
  }
  if (!hubPetController) {
    try {
      const petDistribution = require('./core/distribution');
      hubPetController = createHubPetController({
        BrowserWindow, BaseWindow, screen, ipcMain, Menu, powerMonitor, app,
        htmlPath: path.join(__dirname, 'renderer', 'hub-pet', 'pet.html'),
        preloadPath: path.join(__dirname, 'renderer', 'hub-pet', 'pet-preload.js'),
        assetsDir: path.join(__dirname, 'renderer', 'assets', 'hub-pet'),
        dataDir: getHubDataDir(),
        company: petDistribution.target === 'company',
        available: petDistribution.featureEnabled('hubPet'),
        getMainWindow: () => mainWindow,
        focusPrimaryWindow,
        sendToRenderer,
        noticeBus: require('./core/company-assistant/notice-bus').noticeBus(),
        // 提醒定级：助理关着时没有「只留在助理页」这回事，桌宠照原样说（2026-12-12）
        quietAllowed: () => optionalFeatures.get('assistant') === true,
        // 等级联动（2026-11-12）：桌宠身上的等级与特效来自「个人」页；摸桌宠记一次亲密度。
        getProfile: () => profileController?.brief() || null,
        // 低开销模式（2026-11-23 P1 L3）：开着时桌宠静默省电，提醒气泡照常。
        lowOverhead: () => lowOverheadController?.isEnabled() === true,
        // 蒸馏自己（2026-11-28）：勾了「应用到桌宠」才有内容；模块不在或出错时当作没应用。
        getSelfLike: () => { try { return require('./main/self-distill-service').forTargetCurrent?.('pet') ?? null; } catch { return null; } },
        // 2026-12-09 实时工作状态联动：桌宠跟随编码/写文档/做 PPT 陪干活、开会软件自动静音、右键菜单与广场双向同步状态。
        getLiveStatus: () => { try { communityServiceRef?.syncLiveWatch?.(); return communityServiceRef?.getLiveStatusInfo?.() || null; } catch { return null; } },
        setLiveStatus: st => { try { return communityServiceRef?.setManualStatus?.(st); } catch { return null; } },
        onEnabledChange: () => { try { communityServiceRef?.syncLiveWatch?.(); } catch (_) {} },
        onRoleChange: role => { try { communityServiceRef?.notePetRoleChanged?.(role); } catch (_) {} },
        onPetted: () => { try { profileController?.notePet(); } catch { /* 个人页没启动 */ } },
        isAssistantBusy: () => {
          for (const s of sessionManager.sessions.values()) {
            // 已退出、关闭中、出错收尾的助理会话不算在忙（Issue #1019 复审 P1-1）。
            if (s && HUB_PET_ASSISTANT_PURPOSES.has(s.info && s.info.purpose) && require('./core/hub-pet/state').sessionWorking(s)) return true;
          }
          return false;
        },
        // 桌宠联动（2026-11-09）：正在跑的会话数（助理自己的会话另算）、问助理、右键菜单里的页面入口。
        getSessionActivity: () => {
          let running = 0;
          const sessions = [];   // r27c：会话状态灯，每个在跑的会话一盏（点灯直达）
          // r27d：侧栏里还活着的全部会话（当前名字、最近一轮开始时间）。桌宠据此丢掉已关闭/休眠会话的灯、
          // 刷新改名后的标题、淘汰上一轮的完成/出错灯。休眠会话已移出这张表，所以不留灯，点灯不会落空。
          const known = [];
          // 等你确认（2026-12-05 桌宠专项）：停在权限审批或提问上的会话。PTY 停在审批时 status 可能是 idle，
          // 只有注意力状态标着，所以单独列出来，桌宠给它亮「等你」灯，不再显示成「在跑」。
          const waiting = [];
          for (const [id, s] of sessionManager.sessions) {
            const info = (s && s.info) || {};
            if (!s || HUB_PET_ASSISTANT_PURPOSES.has(info.purpose) || info.hiddenFromSidebar || info.meetingId) continue;
            if (/^(dormant|closed)$/.test(String(info.status || ''))) continue;
            const title = String(info.title || '').slice(0, 40);
            if (known.length < 500) known.push({ id: String(id), title, startedAt: Number(s.agentTurnStartedAt) || Number(s.serveTurnStartedAt) || 0 });
            // 三种来源：原生会话的结构化等待请求；终端会话钩子里的权限审批 / 提问工具；Codex 终端写的运行真值。
            let needsInput = false, hint = '', since = 0, approve = null;
            try {
              if (sessionNeedsUserInput(info) === true) {
                needsInput = true;
                const nar = require('./core/native-agent-runtime.js');
                hint = info.waitingText || (nar.isNativeAgent(info) ? nar.nativeRuntimeTruth(info)?.evidence : '') || '';
                // 第二轮：原生 Claude 的工具审批可在桌宠卡片上「允许一次 / 拒绝」，这里带上第一条请求的号和要做的事。
                const native = sessionManager.getNativeClaude?.(id);
                // 正在停止的会话（3 秒停止预算内）请求已作废，不给按钮（复审 P2-3）。
                if (native && !native.cancellation && !native.runtime?.cancellation) approve = require('./core/hub-pet/approve').pendingApproval(native.runtime?.requests || info.nativeRuntime?.requests);
              }
            } catch { needsInput = needsInput === true; approve = null; }
            // 只在这一轮还没结束时算：中断、休眠恢复、进程退出后不留紫灯（AG 复审）。
            const ptyWait = needsInput || !s.agentTurnActive ? null : hubPetPtyWait.get(id);
            if (ptyWait && !/^(exited|error)$/.test(String(info.status || ''))) { needsInput = true; hint = ptyWait.text; since = ptyWait.at; }
            const rt = info.runtimeTruth;
            if (!needsInput && rt && rt.state === 'waiting' && /^codex-(permission-request|question)$/.test(String(rt.source || ''))) { needsInput = true; hint = rt.evidence || ''; }
            if (needsInput) {
              hint = String(hint || '').replace(/\s+/g, ' ').trim().slice(0, 80);
              if (waiting.length < 30) waiting.push({ id: String(id), title, ...(hint ? { hint } : {}), ...(since ? { since } : {}), ...(approve ? { approve } : {}) });
              continue;
            }
            // CodeAgent Lite 等卡片会话没有终端钩子（agentTurnActive 恒为假）：在途回合按会话对象自己报的算在跑，
            // 与低开销模式同一口径；否则用这类会话时桌宠不敲键盘、也不亮转圈灯。
            // 进程已退出、关闭或休眠中、出错收尾的会话，回合标记可能没被钩子收掉：不再算在跑（Issue #1019，core/hub-pet/state.js sessionWorking）。
            if (require('./core/hub-pet/state').sessionWorking(s)) {
              running += 1;
              if (sessions.length < 30) sessions.push({ id: String(id), title });
            }
          }
          return { running, sessions, known, waiting };
        },
        // 第二轮：桌宠卡片上的「允许一次 / 拒绝」。点击当下重新找这条请求：会话、请求号对得上，且仍是可在桌宠上批的那类，
        respondApproval: async (sessionId, requestId, action, identity) => {
          const approveLib = require('./core/hub-pet/approve');
          const decision = approveLib.decisionFor(action);
          if (!decision) return { ok: false, error: '未知操作' };
          const native = sessionManager.getNativeClaude?.(sessionId);
          if (!native) return { ok: false, error: '会话已不在 Hub 里' };
          try {
            if (sessionManager.isChannelManaged?.(sessionId)) {
              const gate = sessionManager.getChannelController().inputGate(sessionId, 'structured');
              if (gate && gate.ok === false) return { ok: false, error: gate.reason || '会话正在交接，请到 Hub 里处理' };
            }
          } catch { /* 与 claude-native:respond 一致：通道控制器读不到时放行 */ }
          return approveLib.respondNative(native, requestId, action, identity);
        },
        // r27d：额度快用完 → 低电量道具。读当前 Claude 账号的用量读数（与侧栏同源），30 秒缓存一次，
        // 切号后读新账号、过了重置时间自动熄。
        isQuotaLow: (() => {
          let at = 0, low = false;
          return () => {
            const t = Date.now();
            if (t - at < 30_000) return low;
            at = t;
            try { low = require('./core/hub-pet/state').quotaIsLow(claudeCache(), t); } catch { low = false; }
            return low;
          };
        })(),
        askAssistant: (text, { enableAssistant = false } = {}) => {
          if (!companyAssistantService) throw new Error('这个版本没有助理');
          if (!optionalFeatures.get('assistant')) {
            if (!enableAssistant) throw Object.assign(new Error('助理还没开启。点「开启助理并发送」，会开启助理并发送刚才的问题。'), { code: 'ASSISTANT_DISABLED' });
            optionalFeatures.set('assistant', true); companyAssistantService.start();
            broadcastOptionalFeatures(); // 设置「资源与后台」与助理页开关同步（R66）
          }
          return companyAssistantService.ask(text, { via: 'pet' });
        },
        getPages: () => ({
          assistant: !!companyAssistantService,
          rooms: companyAssistantService && companyAssistantService.rooms
            ? { label: '会议室', hint: companyAssistantService.rooms.settings().enabled ? '自动抢订开着' : '' } : null,
        }),
        // 硬盘快满时桌宠提醒：系统盘和 Hub 数据所在的盘。
        getMeetings: () => companyAssistantService?.meetings || null,
        getCompanion: () => companyAssistantService?.companion || null,
        inMeeting: () => !!(companyAssistantService && companyAssistantService.meetings && companyAssistantService.meetings.live && companyAssistantService.meetings.live.size > 0),
        diskRoots: () => [path.parse(process.env.SystemRoot || process.cwd()).root, require('./core/hub-pet/disk-watch').driveRoot(getHubDataDir())],
        canShow: () => !keepIsolatedE2EWindowHidden() || process.env.CLAUDE_HUB_E2E_SHOW_PET === '1',
        debug: isIsolatedHub(),
        logger: console,
        // 在线下载形象走 Electron 的网络栈（跟系统代理）；隔离测试用 AI_HUB_PET_SOURCES 指向本地源。
        fetchImpl: (...args) => net.fetch(...args),
        roleSources: process.env.AI_HUB_PET_SOURCES ? JSON.parse(process.env.AI_HUB_PET_SOURCES) : null,
      });
    } catch (error) { console.warn('[hub-pet] setup failed:', error && error.message); }
  }
  if (hubPetController) {
    // 桌宠跟着主窗口走：主窗口加载完才出现；主窗口关掉时先收起桌宠，
    // 否则这个小窗会让 Electron 等不到 window-all-closed、Hub 退不干净。
    mainWindow.once('closed', () => { try { hubPetController?.stop(); } catch (_) {} });
  }
  mainWindow.webContents.once('did-finish-load', () => {
    try { trayController?.sync(); } catch (error) { console.warn('[tray] sync failed:', error && error.message); }
  });
  mainWindow.webContents.once('did-finish-load', () => {
    try { hubPetController?.start(); } catch (error) { console.warn('[hub-pet] start failed:', error && error.message); }
    companyAssistantService?.petReminders.start();
  });
  // index.html 的 <title>AI Hub Community</title> 在页面加载完成后会触发 page-title-updated 覆盖
  // BrowserWindow.title — preventDefault 阻止覆盖，保留带 PID 的标题
  mainWindow.on('page-title-updated', (e) => { e.preventDefault(); });

  if (!winIcon.isEmpty()) {
    mainWindow.setIcon(winIcon);
    // Windows can drop the source-mode HICON after the taskbar identity is
    // rebuilt (shortcut repair, Explorer refresh, multi-window regrouping).
    // These two cover the "window was hidden and came back" case; the
    // always-visible case is handled by the watchdog tick (see
    // reassertHubWindowIcon above).
    mainWindow.on('show', reassertHubWindowIcon);
    mainWindow.on('restore', reassertHubWindowIcon);
    mainWindow.on('focus', reassertHubWindowIcon);
  } else {
    console.warn('[icon] failed to load', iconPath);
  }

  let hasShown = false;
  const showMainWindow = () => {
    if (hasShown || !mainWindow || mainWindow.isDestroyed()) return;
    hasShown = true;
    if (keepIsolatedE2EWindowHidden()) {
      traceStartup('main window kept hidden for isolated E2E');
      return;
    }
    mainWindow.maximize();
    mainWindow.show();
    if (pendingInstanceFocus) {
      pendingInstanceFocus = false;
      bringPrimaryWindowToFront();
    }
  };
  ipcMain.once('renderer-sidebar-ready', showMainWindow);
  mainWindow.webContents.once('did-finish-load', showMainWindow);
  mainWindow.webContents.on('did-finish-load', () => {
    traceStartup('did-finish-load');
    // 低开销模式：页面每次加载完主动推一次真值，界面上的开关、「省」徽章、终端与轮询不会停在默认的「关」（Codex R2）。
    try { sendToRenderer('low-overhead:changed', lowOverheadState()); } catch { /* 窗口刚关 */ }
    if (bootState.storageWriteError && ['EPERM', 'EBUSY', 'EACCES'].includes(bootState.storageWriteError.code)
        && !global.__bootStorageRetryStarted) {
      global.__bootStorageRetryStarted = true;
      global.__bootStorageRetryActive = true;
      sendToRenderer('session-notice', { message: '数据文件暂时被占用，稍后自动重试', level: 'warning', persistent: true, noticeKind: 'auto' });
      // 占用通常几秒就解除，只进日志；超过 60 秒仍写不进去（权限被拒、被别的程序长期锁住），升级成一行数据风险提示，恢复后再说一声。
      const retryStartedAt = Date.now();
      let escalated = false;
      const retry = async () => {
        try {
          await stateStore.saveForRestart({ version: 1, cleanShutdown: false, sessions: lastPersistedSessions,
            meetings: meetingManager.getAllMeetings(), immersiveByMeeting: _immersiveByMeeting });
          global.__bootStorageRetryActive = false;
          sendToRenderer('session-notice', { dismissKey: 'boot-save-failed', message: '数据文件占用已解除，保存已恢复', level: 'info', noticeKind: escalated ? 'blocking' : 'recovered' });
        } catch (error) {
          if (['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) {
            if (!escalated && Date.now() - retryStartedAt >= 60000) {
              escalated = true;
              sendToRenderer('session-notice', { message: `数据文件持续写不进去（${error.code}），最近的改动还没保存；请关掉占用它的程序或检查权限，Hub 会继续重试`,
                level: 'error', persistent: true, noticeKind: 'data-risk', noticeKey: 'boot-save-failed' });
            }
            setTimeout(retry, 5000).unref();
          }
          else { global.__bootStorageRetryActive = false; sendToRenderer('session-notice', { message: `数据保存失败：${error.message}`, level: 'error', persistent: true }); }
        }
      };
      setTimeout(retry, 5000).unref();
    }
    sendToRenderer('hook-status', { up: hookPort !== null, port: hookPort, message: fallbackMessage(hookBinding) });
    if (hubRestart.bootToken && !global.__loopResumeScanned) {
      global.__loopResumeScanned = true;
      // Keep the scanner available for future user-created workflows, while
      // admitting only groups restored by this restart or opened by the user.
      global.__devFileEngine?.start({onlyIds:[]});
    }
    // Phase 2b：boot 后由 main 循环引擎扫描未完成循环并自动续跑（main 驱动 + 自动 wake 成员）。once 守卫 + 延迟(等 session 恢复) + try，绝不影响启动。
    if (!global.__loopResumeScanned && !hubRestart.bootToken) {
      global.__loopResumeScanned = true;
      setTimeout(() => {
        if (hubRestart.isRestarting()) return;
        try { if (global.__loopEngine) global.__loopEngine.resumePending(); }
        catch (e) { console.warn('[loop] boot resume failed:', e && e.message); }
        global.__devFileEngine?.start();
      }, 8000);
    }
    if (!global.__groupChatRecoveryScanned && !hubRestart.bootToken) {
      global.__groupChatRecoveryScanned = true;
      setTimeout(() => {
        if (hubRestart.isRestarting()) return;
        Promise.resolve(groupChatDispatcher && groupChatDispatcher.recoverPendingAttempts())
          .then((summary) => {
            if (summary && summary.checked) console.log('[groupchat] boot attempt recovery:', summary);
          })
          .catch((error) => console.warn('[groupchat] boot attempt recovery failed:', error && error.message));
      }, 2000);
    }
  });
  setTimeout(showMainWindow, 4000);

  // 主 webContents 导航防护（2026-05-17 maintainer，2026-07-31 收紧）：renderer 若误把链接
  //   交给浏览器默认导航，会让主 webContents 整个跳走、Hub shell 和操作按钮一起消失。
  //   旧逻辑放行了所有 file://，所以本地 HTML 正好能绕过保护。主窗口现在只允许加载
  //   自己的 renderer/index.html；其他本地文件重新投递给 Hub preview webview。
  //   webview 内部导航走 guest webContents，不受这里影响。
  const hubShellPath = path.resolve(path.join(__dirname, 'renderer', 'index.html'));
  const isHubShellUrl = (urlStr) => {
    try {
      const u = new URL(urlStr);
      return u.protocol === 'file:'
        && path.resolve(fileURLToPath(u)).toLowerCase() === hubShellPath.toLowerCase();
    } catch { return false; }
  };
  const routeBlockedMainNavigation = (urlStr) => {
    try {
      const u = new URL(urlStr);
      if (u.protocol === 'file:') {
        const targetPath = fileURLToPath(u);
        console.warn('[nav-guard] block local file from main webContents -> preview', targetPath);
        sendToRenderer('preview-local-file', targetPath);
        return;
      }
      if (u.protocol === 'about:' || u.protocol === 'chrome:' || u.protocol === 'devtools:') {
        console.warn('[nav-guard] block internal protocol from main webContents:', urlStr);
        return;
      }
    } catch {}
    console.log('[nav-guard] block main webContents navigate to', urlStr, '→ openExternal');
    shell.openExternal(urlStr).catch((e) => console.warn('[nav-guard] openExternal failed:', e && e.message));
  };
  const interceptNavigate = (event, urlStr) => {
    if (isHubShellUrl(urlStr)) return;
    event.preventDefault();
    routeBlockedMainNavigation(urlStr);
  };
  mainWindow.webContents.on('will-navigate', interceptNavigate);
  mainWindow.webContents.on('will-redirect', interceptNavigate);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    routeBlockedMainNavigation(url);
    return { action: 'deny' };
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('close', (event) => {
    if (['closing-windows', 'drained', 'finalizing'].includes(shutdownDrainState)) return;
    // 「可选功能」里开了「关窗口最小化到托盘」：只藏窗口，会话照常跑（main/tray-controller.js）。
    if (trayController && trayController.interceptClose(event)) return;
    // Closing the window releases its sessions; no invisible owner remains.
    event.preventDefault();
    void beginGracefulHubShutdown('window-close-requested');
  });
  sessionModelCreationConfirmation.attachRenderer(mainWindow.webContents);
  mainWindow.on('closed', () => { mainWindow = null; meetingCaptionOverlay?.dispose(); });
}

var devWorkbench;
var meetingMemberTitleSync;
var meetingCaptionOverlay = null;
function sendToRenderer(channel, data) {
  if (meetingMemberTitleSync) data = meetingMemberTitleSync.onEvent(channel, data);
  // 会议实时字幕：同一份事件也交给置顶字幕条（main/meeting-caption-overlay.js），发事件的一方不用知道有几个窗口。
  if (meetingCaptionOverlay && typeof channel === 'string' && channel.startsWith('meeting-caption:')) {
    try { meetingCaptionOverlay.onEvent(channel, data); }
    catch (error) { console.warn('[meeting-caption] overlay event failed:', error && error.message); }
  }
  if (devWorkbench) {
    try { devWorkbench.handleEvent(channel, data); }
    catch (error) { console.warn('[dev-workbench] event failed:', error.message); }
  }
  // 关 Hub 时窗口还在、界面进程已销毁：照样 send 会抛「Object has been destroyed」，打断助理收尾等调用方
  // （2026-11-28 黄区真机日志：退出时 failJob → 提醒总线 → 这里抛出，未处理的 Promise 拒绝）。
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    try { mainWindow.webContents.send(channel, data); }
    catch (error) { if (!/destroyed/i.test(error && error.message || '')) throw error; }
  }
}

const sessionModelCreationConfirmation = require('./main/session-model-creation').createModelCreationConfirmation({
  onWait: event => sessionManager.emit('session-model-wait', event),
  sendToRenderer: (channel, payload) => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) throw Error('确认界面不可用，未创建会话；请打开 Hub 后重试');
    sendToRenderer(channel, payload);
  },
});
ipcMain.handle('session:model-create-decision', (_event, payload) => sessionModelCreationConfirmation.respond(payload));
sessionManager.on('session-model-reset', ({ sessionId }) => {
  sessionModelCreationConfirmation.cancelSession(sessionId);
  require('./core/group-chat-watcher').cancelPendingModelSubmissions(sessionId);
});

function syncSessionRuntimeModel(sessionId, model) {
  if (!sessionId || !model || typeof model.id !== 'string' || !model.id.trim()) return false;
  const session = sessionManager.getSession(sessionId);
  if (!session) return false;
  // DeepSeek on Claude Code：状态栏报的是接入方式下的真实模型名，Hub 记显示用的 id。
  if (String(session.kind || '').replace(/-resume$/, '') === 'deepseek-claude') {
    const profile = require('./core/deepseek-claude-profile');
    if (!profile.isKnownModel(model.id)) return false;
    const id = profile.normalizeModel(model.id);
    model = { id, displayName: profile.displayName(id, session.deepseekActiveRoute || session.deepseekRoute) };
  }
  const currentId = session.currentModel && session.currentModel.id;
  if (currentId === model.id) return false;
  sessionManager.updateSessionMeta(sessionId, {
    currentModel: {
      id: model.id.trim(),
      displayName: String(model.displayName || model.id).trim().slice(0, 120),
    },
  });
  return true;
}

let groupChatDispatcher = null;
let sessionAutoSuspendScheduler = null;
let agentLeagueBridge = null;
let studyBridge = null;
const meetingTerminalActivitySentAt = new Map();
const terminalOutputBatcher = new TerminalOutputBatcher({
  emit: ({ sessionId, data, seq }) => {
    sendToRenderer('terminal-data', { sessionId, data, seq });
  },
});

sessionManager.onFocusChanged = (sessionId) => { if (sessionId) terminalOutputBatcher.flush(sessionId); };

// 这个会话就免于闲置休眠（含内存压力档、低开销软上限），卡片显示「WeLink」小标；断开、退出、休眠即清除。
const welinkLinkDetector = require('./core/welink-native/link-detector').createWelinkLinkDetector({
  dataDir: getHubDataDir(),
  // CodeAgent 整屏重绘：输出停下后（至少隔 2 秒）把会话终端输出的最后 64 KB 回放成当前这一屏再判断（只在内存里用，不落盘）。
  readScreen: sessionId => {
    const s = sessionManager.sessions?.get?.(sessionId);
    const text = sessionManager.getSessionBuffer(sessionId);
    if (!s || text == null) return null;
    return require('./core/welink-native/screen').renderScreenLines({ text, cols: Number(s.pty?.cols) || 120, rows: Number(s.pty?.rows) || 30 });
  },
  isEligible: sessionId => {
    const s = sessionManager.sessions?.get?.(sessionId);
    // 卡片会话只在它的后台终端开着时跟踪（2026-12-24：以前一律排除，卡片里转过去连上的 WeLink 不受休眠保护）。
    return !!s && isCodeAgentKind(s.info?.kind) && (s.info?.codeagentRunMode !== 'serve' || !!s.pty?.terminal);
  },
  onChange: ({ sessionId, linked, reason }) => {
    console.log(`[welink-native] ${String(sessionId).slice(0, 8)} ${linked ? 'linked' : 'unlinked'} (${reason})`);
    const s = sessionManager.sessions?.get?.(sessionId);
    // 只推界面、不落盘：这是运行态，重启后以新进程的屏幕为准。
    if (s && s.info) sendToRenderer('session-updated', { session: sessionManager._toPublic(s.info) });
    try { global.__welinkNative?.onLinkChanged?.({ sessionId, linked, reason }); } catch {}
  },
});
global.__welinkLinkDetector = welinkLinkDetector;
sessionManager.welinkLinkedLookup = sessionId => welinkLinkDetector.isLinked(sessionId);
sessionManager.welinkDetector = welinkLinkDetector; // 卡片会话代输 /welink、后台终端保留与关闭时用
sessionManager.onInput = (sessionId, data) => {
  welinkLinkDetector.noteInput(sessionId, data);
  const s = sessionManager.getSession(sessionId);
  if (s && s.agentRuntime === 'pty' && isCodeAgentKind(s.kind)) {
    claudeIdentitySwitch.noteInput(sessionId, data, {
      boundId: s.ccSessionId || null,
      processToken: sessionManager.getSessionProcessToken?.(sessionId) || null,
    });
  }
};
sessionManager.on('session-exited', event => welinkLinkDetector.noteExit(event && event.sessionId, 'exit'));
sessionManager.on('session-cli-relaunched', event => { try { if (event?.sessionId) claudeIdentitySwitch.forget(event.sessionId); } catch {} });

sessionManager.onData = (sessionId, data, seq) => {
  welinkLinkDetector.noteOutput(sessionId, data);
  // 未聚焦的群聊成员**降频转发，不再丢弃**。旧实现直接 return，让 xterm 在未聚焦
  // 期间收不到任何数据，切过去只能靠回灌一段截断的 ANSI 流重建画面 —— 对 alt-screen
  // TUI 来说基本只剩最后一屏，用户表现为"滚不上去 / 渲染卡住"。
  // 详见 main/terminal-output-policy.js 顶部。
  const delay = getTerminalBatchDelay(sessionManager, sessionId);
  if (isBackgroundMember(sessionManager, sessionId)) {
    // 房间列表的轻量活动指示仍然限流，2 次/秒足够，不受输出节奏影响。
    const now = Date.now();
    if (now - (meetingTerminalActivitySentAt.get(sessionId) || 0) >= 500) {
      meetingTerminalActivitySentAt.set(sessionId, now);
      sendToRenderer('meeting-terminal-activity', { sessionId });
    }
  }
  terminalOutputBatcher.push(sessionId, data, seq, delay);
};

sessionManager.onSessionClosed = (sessionId, meetingId, exitInfo) => {
  sessionModelCreationConfirmation.cancelSession(sessionId);
  require('./core/group-chat-watcher').cancelPendingModelSubmissions(sessionId);
  codexAccountSwitch.forget(sessionId);
  claudeAccountSwitch.forget(sessionId);
  claudeQuotaPrecompact?.forget(sessionId);
  const isWorkspaceMigration = workspaceMigrationSessionIds.has(sessionId);
  completionNotifier.noteSessionClosed({ sessionId });
  terminalOutputBatcher.flush(sessionId);
  meetingTerminalActivitySentAt.delete(sessionId);
  if (!isWorkspaceMigration) groupChatDispatcher?.markProcessExitForSession(sessionId, exitInfo);
  // 让投研等原生 PTY 编排者能在用户关闭窗口或 CLI 异常退出时释放跨 Hub 租约。
  sessionManager.emit('session-exited', { sessionId, meetingId, exitInfo: exitInfo || null });

  try { transcriptTap.unregisterSession(sessionId); } catch {}
  try { claudeIdentitySwitch.forget(sessionId); } catch {}
  // 会话真的关掉了，等待不该留在盘上等一个再也不会回来的席位。
  // 休眠走 onSessionSuspended，不经过这里，所以休眠会话的等待会保留。
  if (!isWorkspaceMigration) { try { claudeQuotaResume.forget(sessionId); } catch {} }
  // 群聊 cli-ready monotonic guard 清理（独立模块，详见 core/group-chat-cli-ready-detector.js）
  try { cliReadyDetector.cleanup(sessionId); } catch {}
  // 渲染层要靠 requested 分辨“用户删/重启/迁移”和“CLI 自己崩了”；
  // 后者不该把会话连同输入框一起抹掉，而要留一张断开卡片 + 重连入口。
  // 非迁移关闭发往渲染层的 session-closed（用户关闭/自然退出非可恢复会话）登记为已合法离表，避免触发残缺快照护栏死锁（#3560）。
  if (!isWorkspaceMigration) sessionManager.markSessionClosed?.(sessionId);
  sendToRenderer('session-closed', {
    sessionId,
    exitInfo: exitInfo || null,
    requested: isWorkspaceMigration || !!(exitInfo && exitInfo.requested),
  });
  if (meetingId && !isWorkspaceMigration) {
    const updated = meetingManager.removeSubSession(meetingId, sessionId);
    if (updated) sendToRenderer('meeting-updated', { meeting: updated });
  }
};

sessionManager.onSessionSuspended = (sessionId, meetingId, session, exitInfo) => {
  resumeCandidates?.noteSuspended(sessionId, session?.suspendReason);
  welinkLinkDetector.noteExit(sessionId, 'suspended');
  sessionModelCreationConfirmation.cancelSession(sessionId);
  require('./core/group-chat-watcher').cancelPendingModelSubmissions(sessionId);
  if (session?.suspendReason !== 'account-switch' || !codexAccountSwitch.isSwitching(sessionId)) codexAccountSwitch.forget(sessionId);
  if (session?.suspendReason !== 'account-switch' || !claudeAccountSwitch.isSwitching(sessionId)) claudeAccountSwitch.forget(sessionId);
  claudeQuotaPrecompact?.forget(sessionId);
  completionNotifier.noteSessionClosed({ sessionId });
  terminalOutputBatcher.flush(sessionId);
  meetingTerminalActivitySentAt.delete(sessionId);
  if (session?.suspendReason !== 'account-switch') {
    groupChatDispatcher?.markProcessExitForSession(sessionId, { ...(exitInfo || {}), suspended: true });
    sessionManager.emit('session-exited', {
    sessionId,
    meetingId,
    exitInfo: { ...(exitInfo || {}), suspended: true, ...(session?.suspendReason ? { suspendReason: session.suspendReason } : {}) },
    });
  }
  try { transcriptTap.unregisterSession(sessionId); } catch {}
  try { claudeIdentitySwitch.forget(sessionId); } catch {}
  try { cliReadyDetector.cleanup(sessionId); } catch {}
  // Keep meeting membership and persisted metadata intact. The renderer turns
  // the existing card into a dormant entry that the normal resume path wakes.
  sendToRenderer('session-suspended', { sessionId, session });
};

// Register a freshly-spawned session with the transcript tap so the appropriate
// backend starts watching its CLI-native transcript file. DeepSeek normally
// routes to Codex; transcriptKind keeps pre-migration Claude sessions resumable.
function registerSessionForTap(session) {
  sessionUsageService.bind(session);
  if (session?.meetingId) syncDevChatHistoryTimer();
  claudeAccountSwitch.syncTimer?.();
  if (['codex-app-server','acp','claude-stream-json'].includes(session?.runtimeBackend)) return;
  if (!session || !session.id) return;
  // 返回值：登记没成时为 { ok: false, step: 'tap', message }，新建流程据此给一行提示（main/session-tap-register.js）。
  const tap = require('./main/session-tap-register').registerTranscriptTap(transcriptTap, session, () => ({
      cwd: session.cwd,
      transcriptPath: session.transcriptPath || undefined,
      sessionsRoot: session.codexSessionsRoot || undefined,
      codexSid: session.codexSid || undefined,
      kimiSid: session.kimiSid || undefined,
      geminiChatId: session.geminiChatId || undefined,
      geminiProjectHash: session.geminiProjectHash || undefined,
      antigravityEventsFile: /^gemini(?:-resume)?$/.test(session.kind) ? require('./core/antigravity-config').eventsFile(getHubDataDir(),session.id) : undefined,
      sessionDir: session.kimiSessionDir || undefined,
      kimiHome: session.kimiHome || undefined,
      registeredAt: session.createdAt || Date.now(),
      allowMtimeFallback: !!session.codexAllowMtimeFallback,
      requirePromptMatch: !!session.meetingId,
    }));
  if (!tap.ok) return tap;
  if (session.meetingId && session.codexSwitchStatus?.status !== 'switching'
      && groupChatDispatcher && typeof groupChatDispatcher.recoverSession === 'function') {
    const timer = setTimeout(() => {
      groupChatDispatcher.recoverSession(session.id).catch((error) => {
        console.warn('[groupchat] resumed-session recovery failed:', error && error.message);
      });
    }, 1200);
    timer.unref?.();
  }
  return tap;
}

const { isPtyCodexSession, createCodexPtyHookHandler } = require('./main/codex-pty-hook.js');
// 函数声明会提升；handler 在第一次 hook 到达时才创建，届时依赖都已就绪。
let _codexPtyHookHandler = null;
function handleCodexPtyHook(session, event, parsed) {
  if (!_codexPtyHookHandler) {
    _codexPtyHookHandler = createCodexPtyHookHandler({
      sessionManager, transcriptTap, sendToRenderer, maybeAutoTitleSessionFromPrompt, readCodexRolloutMeta,
      isCodexTopLevelRolloutMeta: require('./core/codex-transcript-parser.js').isCodexTopLevelRolloutMeta,
    });
  }
  return _codexPtyHookHandler(session, event, parsed);
}

function codeAgentIdentityRejection(hubSessionId, current, fields) {
  if (!isCodeAgentKind(current?.kind)) return null;
  const identity = require('./core/codeagent-fork-identity');
  const sourceId = identity.forkSourceIdentity({ ...current,
    codeagentForkSourceSessionId: current.codeagentForkSourceSessionId
      || sessionManager.openLeases?.get(hubSessionId)?.forkSource }, {
    getSession: id => sessionManager.getSession(id),
    loadSessionFile: id => require('./core/session-store').loadSessionFile(id, { strict: true }),
  });
  return identity.identityRejection(fields, sourceId);
}

// CodeAgent 换身份（/clear、/new、/resume）时，必须工作目录和记录目录都与会话一致才改绑。
function codeAgentSwitchLocationOk(parsed, session) {
  if (!session?.cwd || !parsed?.cwd || !parsed?.transcriptPath) return false;
  try { return sameWorkDir(parsed.cwd, session.cwd) && transcriptBucketMatches(parsed.transcriptPath, session.cwd); }
  catch { return false; }
}

// R57 诊断：CodeAgent 会话的对话号绑定、改绑被拒、外来 hook 丢弃写进 logs/codeagent-resume.log（一键反馈会按名字带上）。
// 同一会话、同一个来号、同一原因只记一次，免得被拒后每个 hook 都写一行。
const codeAgentIdentityLogSeen = new Set();
function logCodeAgentIdentity(session, event, fields = {}) {
  if (!session || !isCodeAgentKind(session.kind)) return;
  const key = [session.id, event, fields.incoming || '', fields.why || ''].join('|');
  if (codeAgentIdentityLogSeen.has(key)) return;
  if (codeAgentIdentityLogSeen.size > 2000) codeAgentIdentityLogSeen.clear();
  codeAgentIdentityLogSeen.add(key);
  require('./core/transcript-resume-sync').appendResumeLog(getHubDataDir(), event, { session: String(session.id || '').slice(0, 8), ...fields });
}

function updateSessionTranscriptBinding(hubSessionId, fields = {}) {
  if (!hubSessionId) return null;
  const next = {};
  if (fields.ccSessionId) next.ccSessionId = fields.ccSessionId;
  if (fields.transcriptPath) next.transcriptPath = fields.transcriptPath;
  if (Object.keys(next).length === 0) return null;
  const current = sessionManager.getSession(hubSessionId);
  if (!current) return null;
  const identityRejected = codeAgentIdentityRejection(hubSessionId, current, {
    ccSessionId: fields.ccSessionId || current.ccSessionId,
    transcriptPath: fields.transcriptPath,
  });
  if (identityRejected) {
    console.warn(`[codeagent binding] ignored ${identityRejected} for ${String(hubSessionId).slice(0, 8)}`);
    return null;
  }
  // 首次绑定和 pending 的消费同一次提交；租约拒绝时不能遗留半个身份。
  if (isCodeAgentKind(current.kind) && fields.codeagentIdentityPending === false) next.codeagentIdentityPending = false;
  // 截断分支（codeagentPrefixFork）在会话内合法执行 /new、/clear 改绑到新对话时，
  // 同步更新当前恢复身份 newSessionId，保留源会话来源与父身份拒收规则，防止休眠/重启恢复报 prefix-identity-mismatch。
  if (fields.rebindPrefixFork === true && isCodeAgentKind(current.kind)
      && current.codeagentPrefixFork?.version === 1 && fields.ccSessionId) {
    next.codeagentPrefixFork = {
      ...current.codeagentPrefixFork,
      ...(current.codeagentPrefixFork.empty ? { empty: false } : {}),
      ...(current.codeagentPrefixFork.newSessionId && !current.codeagentPrefixFork.initialSessionId
        ? { initialSessionId: current.codeagentPrefixFork.newSessionId } : {}),
      newSessionId: fields.ccSessionId,
    };
  }
  // 子进程劫持防护：在会话里再跑一个 `claude`（跑测试、批处理、脚本探针）时，
  // 子进程会继承 CLAUDE_HUB_SESSION_ID，它的 Stop hook 会把本卡片重绑到子进程的
  // transcript 上；子进程目录一旦被清理，卡片视图就 ENOENT 打不开。
  // hook 上报的 cwd 与会话 cwd 不一致时一律不重绑（卡片仍可用 ccSessionId 回退查找）。
  // 短名与长名写法（C:\Users\ABCDEF~1 与 C:\Users\abcdefghij）是同一目录，不算嵌套 CLI。
  if (fields.cwd && current.cwd && normalizeWorkspaceKey(fields.cwd) !== normalizeWorkspaceKey(current.cwd)
      && !sameWorkDir(fields.cwd, current.cwd)) {
    console.warn('[hook] ignored transcript rebind from a nested CLI:',
      `session=${String(hubSessionId).slice(0, 8)} reported=${fields.cwd} expected=${current.cwd}`);
    return null;
  }
  const changed = Object.keys(next).some(k => current[k] !== next[k]);
  if (!changed) return current;
  const updated = sessionManager.updateSessionMeta(hubSessionId, next);
  if (updated) {
    sendToRenderer('session-updated', { session: updated });
    sendToRenderer('session-meta-updated', { hubSessionId, ...next });
  }
  return updated || null;
}

const { addMeetingSubInternal } = registerMeetingCreateIpc(ipcMain, {
  requestModelConfirmation: sessionModelCreationConfirmation.request,
  ensureLaunchAuth:async(kind,opts)=>{await launchAuth.ensure(kind,opts);await ensureCodexAccountNamespace(kind,opts);},
  prepareLaunchRoute: prepareHubRoute,
  fs,
  getLastPersistedSessions: () => lastPersistedSessions,
  getOrchestrationService: () => global.__orchestrationService || null,
  getHookPort: () => hookPort,
  getHubDataDir,
  getMeetingWorkspaceDir,
  getSlotPromptName,
  groupchat,
  hookToken: HOOK_TOKEN,
  isClaudeFamily,
  isCodexBaseKind,
  isCodexSubagentRolloutPath,
  isIsolatedHub,
  kindLabels: KIND_LABELS,
  meetingManager,
  path,
  registerSessionForTap,
  scenes,
  sendToRenderer,
  sessionManager,
  slotIds: SLOT_IDS,
  workspaceService,
  // 群聊成员改了详细配置后「立即重启」（sessionOperations 在后面注册，调用时已就绪）。
  restartSession: (id, overrides, options) => sessionOperations.restartSession(id, overrides, options),
});

// 群聊分支（加入已有会话 / 从会话建群 / 整群分支）。必须排在 registerMeetingCreateIpc
// 之后：它复用那里的 addMeetingSubInternal，成员的 MCP 注入、槽位登记都长在那个函数里。
require('./main/ipc/groupchat-fork-handlers.js').registerGroupChatForkIpc(ipcMain, {
  addMeetingSubInternal,
  getHubDataDir,
  getImmersiveByMeeting: () => _immersiveByMeeting,
  getLastPersistedSessions: () => lastPersistedSessions,
  getPersistedSessions: () => lastPersistedSessions,
  groupchat,
  meetingManager,
  sendToRenderer,
  sessionManager,
  sessionStore,
  stateStore,
});

registerMeetingIpc(ipcMain, {
  getTitleService: () => titleService,
  deleteImmersiveByMeeting: (meetingId) => { delete _immersiveByMeeting[meetingId]; },
  getHubDataDir,
  getImmersiveByMeeting: () => _immersiveByMeeting,
  getLastPersistedSessions: () => lastPersistedSessions,
  forgetPersistedSession: id => { lastPersistedSessions = lastPersistedSessions.filter(s => (s?.hubId || s?.id) !== id); _lastPersistedSessionIds.delete(id); },
  getHubConfig,
  groupchat,
  meetingManager,
  scenes,
  sendToRenderer,
  sessionManager,
  sessionStore,
  slotIds: SLOT_IDS,
  stateStore,
});

// =====================================================================
// Group Chat Mode dispatch
// =====================================================================
let answerFileMonitor = null;
groupChatDispatcher = createGroupChatDispatcher({
  getResumeService: () => resumeCandidates?.service,
  stopping: () => shutdownDrainState !== 'idle' || hubRestart.isRestarting(),
  prepareTurnTargets: (meeting, args) => tierMemberWakeInstance().prepareTurn(meeting, args),
  onAnswerFileRegistered: id => answerFileMonitor?.reconcile?.(id),
  // 终端会话「等你确认」的主进程记账（钩子 PermissionRequest / 提问类工具），群聊据此把这一轮落到「等你处理」。
  getPtyInputWaiting: sid => hubPetPtyWait.get(sid),
  clearPtyInputWaiting: sid => hubPetPtyWait.clear(sid),
  loadSessionMeta: sid => /^[a-zA-Z0-9_-]{1,160}$/.test(sid) ? sessionStore.loadSessionFile(sid, { strict: true }) : null,
  confirmSessionModel: (...args) => sessionOperations.confirmSessionModel(...args),
  recoverLaunchAuth:(session,failure)=>launchAuth.recover(session.kind,{...session,model:session.currentModel?.id},failure),
  cliReadyDetector,
  getHubDataDir,
  groupchat,
  isCodexBaseKind,
  kindLabels: KIND_LABELS,
  maybeAutoTitleMeetingFromPrompt,
  meetingManager,
  onGroupChatComplete: (event) => completionNotifier.handleGroupChatComplete(
    event,
    meetingManager.getMeeting(event && event.meetingId),
  ),
  sendToRenderer,
  sessionManager,
  transcriptTap,
});

// 小队模式（2026-11-19）：群里设一位负责人，成员做完自动交回。没开小队的群照旧走下面的路由。
const routeUserGroupTurn = (meetingId, args) => global.__devFileEngine
  ? global.__devFileEngine.userTurn(meetingId, args)
  : groupChatDispatcher.dispatchGroupChatTurn(meetingId, args);
try {
  global.__squadEngine = require('./main/groupchat/squad-engine').createSquadEngine({
    getHubDataDir, meetingManager, sendToRenderer, logger: console,
    getDispatcher: () => groupChatDispatcher,
    // #3079：闲置被休眠的成员已从内存里移除，只按内存列成员会把它们漏掉（负责人看不到、派工被当成「没对上群成员」跳过）。
    // 和普通群聊派发同一份名单：醒着的 + 按会话记录补进来的休眠成员；派工前按会话记录唤醒。
    getMembers: meeting => groupChatDispatcher.groupRosterWithDormant(meeting),
    ensureMemberReady: (meeting, memberId) => global.__loopEngine.ensureMemberReady(meeting, memberId, { restoreSaved: true,
      // 唤醒前守内存下限（负责人 #4821）：到下限不唤醒，原因退回负责人。
      beforeRestore: meta => require('./core/squad-wake-gate').wakeBlocked({ policy: currentTierPolicy(),
        memory: require('./core/physical-memory').readPhysicalMemory(), kind: meta && meta.kind,
        runMode: meta && meta.codeagentRunMode === 'serve' ? 'serve' : '' }) }),
    interruptMeetingTurn: (meetingId, options) => groupChatDispatcher.interruptMeetingTurn(meetingId, options),
    getOrchestrator: meetingId => groupchat.getOrchestrator(getHubDataDir(), meetingId),
    // R46：首轮前掉线时原地重拉 CLI；按 CLI 真实状态判断要不要重启（main/groupchat/squad-leader-health.js）。
    // R46: relaunch in place when no native id yet; decide restarts from the real CLI state.
    restartSession: sid => require('./main/groupchat/squad-leader-health').restartLeader(sessionManager, id => sessionOperations.restartSession(id), sid),
    leaderNeedsRestart: (sid, options) => require('./main/groupchat/squad-leader-health').leaderNeedsRestart(sessionManager, sid, options),
    isSessionLive: sid => !!sessionManager.getSession(sid),
  });
  require('./main/groupchat/squad-engine').registerSquadIpc(ipcMain, () => global.__squadEngine);
} catch (e) { console.warn('[squad] engine init failed:', e && e.message); }

// 轻载 / 标准档允许闲置群聊成员休眠（2026-12-03）：每轮派发开跑前（dispatcher runGroupChatTurn，所有入口共用）先唤醒
// 这轮目标里休眠的成员（与定时发送 prepareMeeting、侧栏点开群聊同一做法），否则普通派发会把休眠成员当作缺席。
// 高配档、从没被自动休眠收走成员的群聊不进这里。
var tierMemberWake = null;
function tierMemberWakeInstance() {
  if (tierMemberWake) return tierMemberWake;
  tierMemberWake = require('./main/groupchat/tier-member-wake').createTierMemberWake({
  isEnabled: () => Number(currentTierPolicy().groupMemberIdleMs) > 0,
  getMeeting: id => meetingManager.getMeeting(id),
  getSession: sid => sessionManager.getSession(sid),
  loadMeta: sid => (typeof sid === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(sid) ? require('./core/session-store').loadSessionFile(sid, { strict: true }) : null),
  resumeSession: meta => resumeSession(meta),
  setMeetingIdle: id => { const updated = meetingManager.updateMeeting(id, { status: 'idle' }); if (updated) sendToRenderer('meeting-updated', { meeting: updated }); },
  emit: (channel, payload) => sendToRenderer(channel, payload),
  logger: console,
  });
  return tierMemberWake;
}
const groupTurnControls = {
  dispatchGroupChatTurn: (meetingId, args) => global.__squadEngine
    ? global.__squadEngine.userTurn(meetingId, args, routeUserGroupTurn)
    : routeUserGroupTurn(meetingId, args),
  interruptGroupChatTurn: (meetingId, options) => groupChatDispatcher.interruptMeetingTurn(meetingId, {
    ...options, targetSids: global.__devFileEngine?.interruptSids(meetingId) || [],
  }),
  // 小队先停（不短路），其余引擎照原顺序。
  stopLoop: (meetingId, options) => {
    const squadStopped = !!global.__squadEngine?.stop(meetingId, { quiet: true });
    const other = global.__deliveryEngine?.stop(meetingId) || global.__devFileEngine?.stop(meetingId)
      || (global.__loopEngine ? global.__loopEngine.stopLoop(meetingId, options) : false);
    return squadStopped || other;
  },
};
registerGroupchatTurnIpc(ipcMain, groupTurnControls);
// 群聊「抢救」下拉（强制结束本轮 / 重启成员 / 回退上一轮 / 跳过未交 / 导出诊断），复用上面的中断与停引擎链路。
require('./main/ipc/groupchat-rescue-handlers.js').registerGroupchatRescueIpc(ipcMain, {
  meetingManager, groupchat, getHubDataDir, sessionManager, sendToRenderer,
  getActiveWatchers: () => groupChatDispatcher.getActiveWatchers(),
  interruptMeetingTurn: groupTurnControls.interruptGroupChatTurn,
  stopLoop: groupTurnControls.stopLoop,
  restartSession: (sid) => sessionOperations.restartSession(sid),
  // 四套引擎都要看：小队、交付流程在两棒之间轮次是空闲的，只看循环引擎会放行「回退上一轮」，撤掉引擎正要交回的那轮。
  isWorkflowRunning: (meetingId) => require('./main/ipc/groupchat-rescue-handlers.js').workflowBusy({
    loopEngine: global.__loopEngine, deliveryEngine: global.__deliveryEngine,
    devFileEngine: global.__devFileEngine, squadEngine: global.__squadEngine,
  }, meetingId),
  // 回退上一轮后，小队负责人掉线停下的任务作废（R47 审查 P2）。
  discardSquadRecovery: (meetingId) => !!(global.__squadEngine && global.__squadEngine.discardRecovery(meetingId)),
  appVersion: require('./core/distribution').editionVersion || app.getVersion(),
});

// Phase 2b：main 进程循环引擎（崩溃续跑 + 成员 wake），复用 dispatcher。try 包裹，绝不影响启动。
// 仅测试启用的钩子（任务书 I 层）：隔离数据目录 + 显式 env 两个条件同时成立才加载，
// 否则一律是 null，生产走的还是真 dispatcher 和真 sessionManager。见模块头注释。
let __testHooks = null;
try {
  __testHooks = require('./main/groupchat/test-dispatch-stub.js').loadTestHooks({
    isIsolatedHub: require('./core/data-dir.js').isIsolatedHub,
    getHubDataDir, meetingManager, logger: console,
  });
  if (__testHooks) __testHooks.registerIpc(ipcMain);
} catch (e) { console.warn('[test-hooks] 加载失败（忽略）:', e && e.message); }

try {
  global.__loopEngine = require('./main/groupchat/loop-engine.js').createLoopEngine({
    getDispatcher: () => (__testHooks ? __testHooks.dispatcher : groupChatDispatcher),
    ...(__testHooks && __testHooks.stepTextWait ? { stepTextWait: __testHooks.stepTextWait } : {}),
    getOrchestrator: (meetingId) => groupchat.getOrchestrator(getHubDataDir(), meetingId),
    // 阶段交接文档落在 <Hub 数据目录>/task-docs/<meetingId>/；显式注入，隔离实例才隔得开。
    getHubDataDir,
    meetingManager,
    sessionManager: __testHooks ? __testHooks.wrapSessionManager(sessionManager) : sessionManager,
    sendToRenderer,
    // resumeSession is initialized later in this module; the closure is only
    // invoked after startup, when the provider-native resume handler exists.
    resumeSession: (meta) => resumeSession(meta),
    loadSessionMeta: (sid) => stateStore.isMarkedRemovedSession(sid) ? null : sessionStore.loadSessionFile(sid),
    // 循环报告写到产物根（AI_HUB_ARTIFACTS_ROOT，默认 ~/AI-Artifacts），不再落桌面。
    writeReport: (html) => require('./core/loop-report-file.js').writeLoopReport(html),
    logger: console,
  });
  require('./main/ipc/loop-handlers.js').registerLoopIpc(ipcMain, { loopEngine: global.__loopEngine, deliveryEngine:()=>global.__deliveryEngine });
} catch (e) { console.warn('[loop] engine init failed:', e && e.message); }

try {
  global.__deliveryEngine = require('./main/groupchat/delivery-engine').createDeliveryEngine({
    meetingManager, sessionManager, getHubDataDir,
    getDispatcher: () => (__testHooks ? __testHooks.dispatcher : groupChatDispatcher),
    ensureMemberReady: (meeting, memberId) => global.__loopEngine.ensureMemberReady(meeting, memberId),
    getMembers: meeting => groupChatDispatcher.groupMembersForMeeting(meeting, { includeDormant: true }),
    getAttemptEvidence: (id,attemptId,expected) => {
      const orch=groupchat.getOrchestrator(getHubDataDir(),id);
      const matches=attemptId ? [orch.getAttempt(attemptId)].filter(Boolean) : Object.values(orch.state.attempts || {}).filter(a=>
        a.memberId===expected.memberId && a.workflowRun?.runId===expected.runId && a.workflowRun?.stepIndex===expected.stepIndex && a.workflowRun?.attempt===expected.attempt);
      if(matches.length!==1)return null;
      const attempt=matches[0];return {attempt,sourceCompletedAt:orch.state.devChatHistory?.receipts?.[attempt.attemptId]?.sourceCompletedAt};
    },
    sendToRenderer,
    onStatus: id => global.__orchestrationService?.onDeliveryStatus(id),
  });
  global.__deliveryEngine.registerIpc(ipcMain);
  global.__deliveryEngine.startWatching();
} catch (error) { console.error('[delivery] initialization failed:', error); }

try {
  global.__devFileEngine = require('./main/groupchat/dev-file-engine').createDevFileEngine({
    meetingManager, sessionManager, getHubDataDir, getDispatcher: () => (__testHooks ? __testHooks.dispatcher : groupChatDispatcher),
    isWorkflowRunning: id => !!global.__loopEngine?.isRunning(id), deliveryEngine: global.__deliveryEngine,
    stopWorkflow: id => global.__loopEngine.stopLoop(id, {interrupt:false, reason:'workflow_disabled'}),
    getMembers: meeting => groupChatDispatcher.groupMembersForMeeting(meeting, { includeDormant: true }),
    ensureMemberReady: (meeting, memberId) => global.__loopEngine.ensureMemberReady(meeting, memberId),
    sendToRenderer, onChanged: (id) => devWorkbench?.changed?.(id), logger: console,
  });
  global.__devFileEngine.registerIpc(ipcMain, require('electron').shell);
} catch (error) { console.error('[dev-file] initialization failed:', error); }

try {
  devWorkbench = require('./main/groupchat/dev-workbench.js').createDevWorkbench({
    meetingManager, sessionManager, loopEngine: global.__loopEngine, fileEngine: global.__devFileEngine, deliveryEngine: global.__deliveryEngine, getHubDataDir, sendToRenderer, logger: console,
  });
  devWorkbench.registerIpc(ipcMain);
} catch (error) { console.error('[dev-workbench] initialization failed:', error.message); }

// 「进展」视图（2026-10-27）：读各会话自己维护的进展卡顶部白话块，推给会话行、进展条和左侧栏「进展」页。
let progressCards = null;
try {
  progressCards = require('./main/progress-card-service.js').createProgressCardService({
    dataDir: getHubDataDir(),
    getSessions: () => sessionManager.getAllSessions(), sendToRenderer, logger: console,
    summarize: require('./main/progress-card-service.js').haikuSummarizer({ runtime: require('./core/interface-first').loadRuntime }),
    // 只供端到端测试压低时限（真等 40 分钟不现实）；不设时用默认值。
    ...(Number(process.env.CLAUDE_HUB_PROGRESS_STALE_MS) > 0 ? { staleMs: Number(process.env.CLAUDE_HUB_PROGRESS_STALE_MS) } : {}),
    ...(Number(process.env.CLAUDE_HUB_PROGRESS_POLL_MS) > 0 ? { pollMs: Number(process.env.CLAUDE_HUB_PROGRESS_POLL_MS) } : {}),
  });
  progressCards.registerIpc(ipcMain);
  afterStartupProceed(() => { try { progressCards?.start(); } catch (error) { console.error('[progress-cards] start failed:', error.message); } });
} catch (error) { console.error('[progress-cards] initialization failed:', error.message); }

// 在跑一览（2026-11-20）：侧栏按钮和公司助理 running_overview 工具共用的只读快照，只读现有会话字段、群聊状态、进展卡和组队表。
let runningOverview = null;
const readMeetingOverviewRuntime = (meetingId, meeting) => {
  const inFlight = !!groupChatDispatcher?.isMeetingTurnInFlight?.(meetingId);
  const watchers = groupChatDispatcher?.getActiveWatchers?.();
  let watcherBusy = false;
  if (watchers && typeof watchers.values === 'function') {
    for (const w of watchers.values()) {
      if (w && w.meetingId === meetingId && (typeof w.isSettled !== 'function' || !w.isSettled())) { watcherBusy = true; break; }
    }
  }
  const busy = inFlight || watcherBusy || meeting?.status === 'running';
  let activeStartedAt = 0;
  if (busy) {
    try {
      const orch = groupchat.getOrchestrator?.(getHubDataDir(), meetingId);
      activeStartedAt = Number(orch?.state?.activeRun?.startedAt) || 0;
    } catch {}
  }
  return {
    busy,
    startedAt: activeStartedAt || (busy ? (Number(meeting?.lastMessageTime) || 0) : 0),
    completedAt: Number(meeting?.lastCompletedAt) || 0,
  };
};
try {
  runningOverview = require('./core/running-overview').createRunningOverview({
    getSessions: () => sessionManager.getAllSessions(),
    getMeetings: () => meetingManager.getAllMeetings(),
    getMeetingRuntime: readMeetingOverviewRuntime,
    getCards: () => progressCards?.snapshot() || [],
    getTeams: () => global.__teamService?.listTeams?.() || [],
    // 一键续跑候选（2-2）：进「续跑」组，不再算卡住嫌疑。resumeCandidates 在后面才建好，取数时再读。
    getResume: () => resumeCandidates?.service?.list() || [],
    getMeetings: () => meetingManager.getAllMeetings(),
    isAgentTurnActive: id => sessionManager.isAgentTurnActive(id),
    isReportedRunning: progressCards?.isRunning ? s => progressCards.isRunning(s) : null,
    // 会话条目上实时记的终端输出时间（getAllSessions 的信息里没有它）。
    getLastOutputAt: id => sessionManager.getGroupChatLastActivity(id),
  });
  ipcMain.handle('running-overview:get', () => ({ ok: true, ...runningOverview.get() }));
} catch (error) { console.error('[running-overview] initialization failed:', error.message); }

// 子 Agent 进度一行字（2026-10-29）：只盯卡片视图正在看的会话，读子 Agent 记录，推「2 个子任务进行中 · 最近一步：…」。
try {
  require('./main/subagent-progress-service.js').createSubagentProgressService({
    getSession: id => sessionManager.getSession(id), sendToRenderer, logger: console,
    // R46：CLI 退回系统终端（原生会话不看终端屏幕）、本轮是否还在跑。CLI exited to the shell / turn still running.
    isCliGone: id => !sessionManager.getNativeClaude?.(id) && !sessionManager.getNativeSession?.(id)
      && require('./core/host-shell-detector').detectHostShellTakeover(sessionManager.getSessionBuffer(id) || ''),
    isTurnActive: id => sessionManager.isAgentTurnActive(id),
  }).registerIpc(ipcMain);
} catch (error) { console.error('[subagent-progress] initialization failed:', error.message); }

const devChatHistory = require('./core/dev-chat-history').createHistoryService({
  getOrchestrator: id => groupchat.getOrchestrator(getHubDataDir(),id),
  onChanged: (meetingId,orch) => sendToRenderer('dev-workbench:progress',{meetingId,revision:orch.state.revision}),
});
function watchDevChatHistory(session, sourcePath) {
  if (['codex-app-server','acp','claude-stream-json'].includes(session?.runtimeBackend)) return;
  const meeting=session?.meetingId && meetingManager.getMeeting(session.meetingId);
  if(!require('./core/dev-file-workflow').enabled(meeting) && !require('./core/delivery-workflow').enabled(meeting))return;
  const orch=groupchat.getOrchestrator(getHubDataDir(),meeting.id);
  const paths=new Set([sourcePath || session.transcriptPath || transcriptTap.getCodexRolloutPath(session.id),
    ...Object.values(orch.state.devChatHistory?.receipts || {})
      .filter(r=>r.sid===session.id && r.sourcePath && !r.sourceCompletedAt).map(r=>r.sourcePath)]);
  for(const file of paths) {
    void devChatHistory.watch({sid:session.id,meetingId:meeting.id,kind:session.transcriptKind || session.kind,
      sourcePath:file,speaker:session.title || session.kind})
      .catch(error=>console.error('[dev-chat-history] watch failed:',error));
  }
}
transcriptTap.on('session-bound',event=>{
  const session = sessionManager.getSession(event.hubSessionId);
  if (session?.meetingId) syncDevChatHistoryTimer();
  watchDevChatHistory(session,event.transcriptPath || event.rolloutPath);
});
const collectGroupConversation=require('./core/group-conversation-history').createGroupConversationCollector();
const nativeGroupContent = createContentUpdateBatcher();
function collectNativeGroupItemsNow(event) {
  const sid = event.sessionId || event.id;
  const session = sessionManager.getSession(sid);
  if (isSessionViewer(session)) return;
  const meeting = session?.meetingId && meetingManager.getMeeting(session.meetingId);
  if (!meeting?.groupChat) return;
  const native = sessionManager.getNativeSession?.(sid) || sessionManager.getNativeCodex?.(sid);
  const claude = sessionManager.getNativeClaude?.(sid);
  if (!native && !claude) return;
  try {
    const orch = groupchat.getOrchestrator(getHubDataDir(), meeting.id);
    if (collectGroupConversation({ native, claude, event, orch, sid })) sendToRenderer('groupchat-history-updated',
      { meetingId: meeting.id, sid, revision: orch.state.revision });
  } catch (error) { console.error('[conversation-history] native item persistence failed:', error); }
}
function collectNativeGroupItems(event) {
  const sid=event.sessionId || event.id;
  const session=sessionManager.getSession(sid);
  if(!session?.meetingId || isSessionViewer(session))return;
  syncDevChatHistoryTimer();
  const runtime=session.nativeRuntime;
  if(event.type || ['completed','failed','interrupted','idle'].includes(runtime?.state)) {
    nativeGroupContent.flush(sid);
    collectNativeGroupItemsNow(event);
  } else nativeGroupContent.schedule(sid,event.userMessageId || event.clientSubmissionId || '',()=>collectNativeGroupItemsNow(event));
}
sessionManager.on('codex-content-updated', collectNativeGroupItems);
sessionManager.on('codex-session-updated', collectNativeGroupItems);
sessionManager.on('native-agent-item', collectNativeGroupItems);
sessionManager.on('native-agent-lifecycle', collectNativeGroupItems);
let devChatHistoryTimer = null;
function hasLiveMeetingSession() {
  for (const { info: session } of sessionManager.sessions.values()) {
    if (session?.meetingId && !isSessionViewer(session)) return true;
  }
  return false;
}
function runDevChatHistoryTick() {
  let found = false;
  for(const {info:session} of sessionManager.sessions.values()) {
    if (!session.meetingId) continue;
    if (isSessionViewer(session)) continue;
    found = true;
    const native=(sessionManager.getNativeSession?.(session.id) || sessionManager.getNativeCodex?.(session.id));
    const meeting=session.meetingId && meetingManager.getMeeting(session.meetingId);
    if(native && meeting?.groupChat) {
      try {
        const orch=groupchat.getOrchestrator(getHubDataDir(),meeting.id);
        if(collectGroupConversation({native,orch,sid:session.id}))sendToRenderer('groupchat-history-updated',
          {meetingId:meeting.id,sid:session.id,revision:orch.state.revision});
      } catch(error) { console.error('[conversation-history] native item persistence failed:',error); }
    } else watchDevChatHistory(session);
  }
  if (!found && devChatHistoryTimer) {
    clearInterval(devChatHistoryTimer);
    devChatHistoryTimer = null;
  }
}
function syncDevChatHistoryTimer() {
  if (hasLiveMeetingSession()) {
    if (!devChatHistoryTimer) {
      devChatHistoryTimer = setInterval(runDevChatHistoryTick, 5000);
      devChatHistoryTimer.unref?.();
    }
  } else if (devChatHistoryTimer) {
    clearInterval(devChatHistoryTimer);
    devChatHistoryTimer = null;
  }
}
sessionManager.on('session-updated', info => { if (info?.meetingId) syncDevChatHistoryTimer(); });
sessionManager.on('native-groupchat-bound', () => syncDevChatHistoryTimer());
syncDevChatHistoryTimer();

transcriptTap.on('progress-update', event => {
  if (event?.text && !/^API Error\b/i.test(event.text.trim())) resumeCandidates?.noteCompleted(event.hubSessionId, event.at);
  try {
    const session = event && sessionManager.getSession(event.hubSessionId);
    const meeting = session && session.meetingId && meetingManager.getMeeting(session.meetingId);
    if (!meeting || !meeting.groupChat || meeting.scene !== 'dev') return;
    if (require('./core/dev-file-workflow').enabled(meeting)) return; // collected losslessly by source identity
    const orch = groupchat.getOrchestrator(getHubDataDir(), meeting.id);
    if (orch.recordProgressUpdate(session.id, event.text, event.at, session.title || session.kind, event)) {
      sendToRenderer('dev-workbench:progress', { meetingId: meeting.id, revision: orch.state.revision,
        runId: orch.state.activeRun?.runId, turnNum: orch.state.currentTurn });
    }
  } catch (error) { console.warn('[dev-workbench] progress message could not be saved:', error.message); }
});

// 回收了谁、为什么、Lite 这一轮在不在跑，以及 Lite 共享后台的起停与意外退出，都写进同一个 logs/session-suspend.log。
const sessionSuspendLogWrite = require('./core/window-keep-rendering.js').createWindowEventLog(path.join(getHubDataDir(), 'logs', 'session-suspend.log'), { logger: {} });
sessionManager.on('suspend-audit', row => { const { event, ...detail } = row || {}; sessionSuspendLogWrite(event || 'suspend-audit', detail); });
require('./core/codeagent-serve-host').setLifecycleLog((event, detail) => sessionSuspendLogWrite(event, detail));
// 工具按需网关（2026-12-13）的工具起停、起不来、冷却同样留痕，排查「某个工具用不了」时看这一份。
require('./core/codeagent-mcp-gateway').setGatewayLog((event, detail) => sessionSuspendLogWrite('gateway-' + event, detail));
sessionAutoSuspendScheduler = createSessionAutoSuspendScheduler({
  sessionManager,
  // 内存紧张提前休眠（2026-11-12）：休眠了哪些会话用提示告诉用户；助理的后台会话不列名字。
  onMemorySuspend: ({ usage, requested }) => {
    const visible = requested.filter(r => !HUB_PET_ASSISTANT_PURPOSES.has(r.purpose)).map(r => r.title || '未命名会话');
    const assistants = requested.length - visible.length;
    const names = [...visible.map(t => `「${t}」`), ...(assistants ? [`${assistants} 个助理后台会话`] : [])].join('、');
    sendToRenderer('session-notice', { level: 'warning', message: `内存占用 ${Math.floor(usage * 100)}%，已自动休眠早已答完的 ${names}，点会话即可唤醒、记录都在。` });
  },
  // 按电脑配置分档（2026-12-03）：轻载 / 标准档的闲置时长、群聊成员、可用内存绝对值自救；高配档 = 现状。
  getTierPolicy: () => currentTierPolicy(),
  // 可用内存只看物理内存（2026-12-06）：用 main/session-auto-suspend.js 的默认读数（core/physical-memory.js，与左下角同口径）。
  isMeetingMemberBusy: (sessionId, info) => meetingMemberBusy(sessionId, info),
  onMemoryRescue: ({ requested }) => {
    const visible = requested.filter(r => !HUB_PET_ASSISTANT_PURPOSES.has(r.purpose));
    for (const r of visible) sendToRenderer('session-notice', { level: 'warning', message: `内存不足，已休眠「${r.title || '未命名会话'}」，点开即恢复` });
  },
  getProtectedSessionIds: () => {
    const ids = collectProtectedSessionIds({
    agentLeagueBridge,
    groupChatDispatcher,
    loopEngine: global.__loopEngine,
    meetingManager,
    studyBridge,
    getCompanyMeetings: () => companyAssistantService && companyAssistantService.meetings,
    getWelinkLinkedIds: () => welinkLinkDetector.protectedIds(),
  });
    if (currentTierPolicy().tier !== 'high') addTierProtectedSessionIds(ids);
    return ids;
  },
  // 休眠记录同时写进日志文件（2026-10-16）：以前只打在控制台，公司那边查日志以为 Hub 没有自动休眠。
  logger: (() => {
    const write = sessionSuspendLogWrite;
    return {
      log: (...args) => { console.log(...args); write('auto-suspend', { message: args.join(' ') }); },
      warn: (...args) => { console.warn(...args); write('auto-suspend-warn', { message: args.join(' ') }); },
    };
  })(),
});

// 自动休眠预演。参数与后台巡检完全一致（复用 scheduler 内部的 sweepOptions），
// 所以「预演说会休眠」和「实际会休眠」不会漂移。
registerAutoSuspendIpc(ipcMain, {
  getScheduler: () => sessionAutoSuspendScheduler,
  logger: console,
});

const xresearchBridge = null;

// Group chat cards come from members' Markdown answer files (2026-09-30).
answerFileMonitor = require('./main/groupchat/answer-file-monitor').createAnswerFileMonitor({
  getHubDataDir, meetingManager, sendToRenderer, logger: console,
  onChanged: (id, orch) => global.__orchestrationService?.onAnswersChanged(id, orch),
  getOrchestrator: id => groupchat.getOrchestrator(getHubDataDir(), id),
});
afterStartupProceed(() => { try { answerFileMonitor?.start(); } catch (error) { console.error('[answer-file-monitor] start failed:', error.message); } });

// 只认主窗口主页面发来的（同 hub:quit-after-meeting 的口径）：别的窗口、内嵌页不能越权调用敏感主进程 IPC。
const fromMainWindowFrame = event => { try { const contents = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null; return !!contents && event?.sender === contents && !!event.senderFrame && event.senderFrame === contents.mainFrame; } catch { return false; } };

registerGroupchatQueryIpc(ipcMain, {
  getHubDataDir,
  groupchat,
  transcriptTap,
  reconcileAnswers: id => answerFileMonitor.reconcile(id),
  fromMainWindowFrame,
});

registerGroupchatRecoveryIpc(ipcMain, {
  dispatchGroupChatTurn: groupChatDispatcher.dispatchGroupChatTurn,
  settleClaudeUnknownAttempt: groupChatDispatcher.settleClaudeUnknownAttempt,
  roomHasCard: groupChatDispatcher.roomHasCard,
  hasPendingMemberRetry: groupChatDispatcher.hasPendingMemberRetry,
  getUnsentMemberRetry: groupChatDispatcher.getUnsentMemberRetry,
  withdrawUnsentMemberRetry: groupChatDispatcher.withdrawUnsentMemberRetry,
  getHubDataDir,
  getActiveWatchers: groupChatDispatcher.getActiveWatchers,
  groupchat,
  groupChatWatcher: groupChatDispatcher.getGroupChatWatcher(),
  isWorkflowRunning: (meetingId) => !!(global.__loopEngine && global.__loopEngine.isRunning(meetingId)),
  meetingManager,
  sendToRenderer,
  sessionManager,
  transcriptTap,
});
registerGroupchatSupplementIpc(ipcMain, {
  getActiveWatchers: groupChatDispatcher.getActiveWatchers,
  getHubDataDir,
  groupchat,
  groupChatWatcher: groupChatDispatcher.getGroupChatWatcher(),
  meetingManager,
  sendToRenderer,
  sessionManager,
  transcriptTap,
});
registerCliStatusIpc(ipcMain, {
  cliReadyDetector,
  sessionManager,
});

registerPromptInspectIpc(ipcMain, {
  sessionManager,
});

// 具名保存：手机直接对话（session-chat）读卡片要用与电脑卡片完全相同的解析依赖。
const transcriptIpcDeps = {
  defaultCodexSessionsRoot: DEFAULT_CODEX_SESSIONS_ROOT,
  findCodexRolloutByCwd,
  findCodexRolloutBySid,
  findTranscriptByCCSessionId,
  // 分支会话补分支前历史时要找祖先；祖先常常已经休眠，只剩落盘记录。
  getPersistedSessions: () => lastPersistedSessions,
  isCodexCliKind,
  isUsableCodexRolloutPath,
  parseClaudeTranscriptToTurns,
  parseClaudeTranscriptToNativeTurns: require('./core/claude-disk-transcript.js').parseClaudeTranscriptToNativeTurns,
  parseCodexRolloutToTurns,
  sessionManager,
  transcriptTap,
  transcriptParserService,
  updateSessionTranscriptBinding,
};
registerTranscriptIpc(ipcMain, transcriptIpcDeps);

// build-injection IPC 历史用于 blackboard 用户输入合成注入子会话(meeting-blackboard.js)。
// Module C 后 blackboard 已删除,该 handler 不再被任何前端代码调用,清理。

// 群聊成员、建群预检、卡片 ⇄ 终端交接不经 ensureSessionLaunchAuth：公司版 ZCode 与 pi / Kimi / Qwen / opencode / Hermes 在这几个入口
// 补上本机反代准备（同一入口 hub-route-proxy.prepareRouteLaunch，2026-12-15）；非 Hub 线路工具不做事。
function prepareHubRoute(kind, opts) {
  return require('./core/hub-route-proxy').prepareRouteLaunch(kind, opts || {}, getHubConfig(), companyProxyService,
    { dataDir: getHubDataDir(), readyFailureMessage: require('./main/company-proxy-service').readyFailureMessage });
}
// 本机还没有任何模型目录（首次安装）：启动公司线路前等反代拉到首次目录，免得拿内置的两个旧型号当全部。
// 有过目录就不等，平时打开会话不因此变慢。
const firstCatalogWait = () => ({ waitForCatalog: !require('./core/company-proxy/model-catalog.cjs').hasCatalog(getHubDataDir()) });
// 新建与休眠恢复共用的启动前检查（2026-11-24 复审：恢复路径以前只查登录，部门 API key 会话恢复时不会拉起本机反代）。
// 函数声明会提升；里面用到的 companyProxyService / lanPoolService / claudeAccountBroker 在调用时才读，届时都已初始化。
async function ensureSessionLaunchAuth(kind, opts = {}) {
  const featureGateway = require('./core/assistant-gateway-route').allowedSession(kind, opts || {});
  // 点名了某个 API 源的会话（R2）：和网关会话一样只要本机反代在跑，不等公司上游（CodeAgent）就绪。
  const apiSource = !featureGateway && require('./core/api-source-route').sessionSource(kind, opts || {}, !!getHubConfig().companyCli);
  // 功能固定线路（2026-11-27）：按选型里的来源检查——部门 key 只要反代在跑，公司模型要上游就绪，自有接口 / 账号不经反代。
  const featureSource = featureGateway ? require('./core/assistant-gateway-route').routeOf(opts.featureAgentChoice)?.source : '';
  // 固定在公司模型线路的会话（2026-12-09）：按公司模型检查（等公司上游就绪 / 共享主机），不按全局（全局可能已切到网关、自有接口或本机配置）。
  const companyPin = !featureGateway && !apiSource && require('./core/api-source-route').companyPinned(kind, opts || {}, !!getHubConfig().companyCli);
  if (featureSource === 'company' || companyPin) {
    if (lanPoolService.client()?.enabled) {
      const shared = await lanPoolService.snapshot({ force: true });
      if (!shared?.ready) throw new Error(lanPoolService.error || '共享主机模型服务尚未就绪');
    } else {
      const readyFrom = Date.now();
      const status = await companyProxyService.ensureReady(firstCatalogWait());
      const notReady = require('./main/company-proxy-service').readyFailureMessage(status, Date.now() - readyFrom);
      if (notReady) throw new Error(notReady);
    }
  } else if (featureGateway && featureSource !== 'gateway') {
    // 自有接口 / 自有 API 账号：直连，不用拉起反代。
  } else if (featureGateway || apiSource || require('./core/company-model-proxy').usesGateway(kind, getHubConfig())) {
    // API 网关会话只要本机反代在跑；公司上游（CodeAgent）准备没准备好与它无关。网关自身的问题在对话里用白话报。
    const status = await companyProxyService.ensureRunning();
    if (status.state === 'failed' || status.state === 'stopped') throw new Error(status.message || '本机反代没有启动，API 网关会话暂时开不了');
  } else if (!featureGateway && require('./core/hub-route-proxy').needsProxy(kind, getHubConfig(), { dataDir: getHubDataDir() })) {
    // 公司版 pi / Kimi / Qwen / opencode / Hermes 的公司线路也靠本机反代：以前只有 Claude/Codex/DSH 会拉起它，
    // 新开 Hub 第一个就开 pi 时公司线路算不出来，pi 静默起到自带模型。现在走公司线路就先等反代就绪，没就绪报原因、不建会话。
    await require('./core/hub-route-proxy').prepareForLaunch(kind, opts || {}, getHubConfig(), companyProxyService,
      { dataDir: getHubDataDir(), readyFailureMessage: require('./main/company-proxy-service').readyFailureMessage });
  } else if (!featureGateway && require('./core/company-model-proxy').usesProxy(kind, getHubConfig())) {
    if (lanPoolService.client()?.enabled) {
      const shared = await lanPoolService.snapshot({ force: true });
      if (!shared?.ready) throw new Error(lanPoolService.error || '共享主机模型服务尚未就绪');
    } else {
      const readyFrom = Date.now();
      const status = await companyProxyService.ensureReady(firstCatalogWait());
      const notReady = require('./main/company-proxy-service').readyFailureMessage(status, Date.now() - readyFrom);
      if (notReady) throw new Error(notReady);
    }
  }
  // Both checks are read-only; run them side by side. A login problem is
  // reported ahead of a config problem, as when they ran one after another.
  const [auth, namespace] = await Promise.allSettled([launchAuth.ensure(kind, opts), ensureCodexAccountNamespace(kind,opts)]);
  if (auth.status === 'rejected') throw auth.reason;
  if (namespace.status === 'rejected') throw namespace.reason;
  // 部门 API key 的功能会话不用 Claude 订阅账号，不查订阅凭据。
  if (!featureGateway && /^claude(?:-resume)?$/.test(kind) && (opts.claudeAccountSwitchable || opts.claudeAutoSwitch)
    && !getHubConfig().companyCli && getHubConfig().claudeBackend !== 'api') {
    const profile = require('./core/claude-subscription-profiles').profileForSession(
      opts.claudeRuntimeHome ? { ...opts, claudeConfigDir: undefined } : opts, getHubConfig());
    // 这台电脑还没有任何 Claude 账号登录过：交给 Claude CLI 自己的登录流程，不在这里拦（2026-10-28：
    // 新装 Claude 的用户点新建会话只看到「Claude 登录或配置文件无法读取」，会话建不出来）。专用账号照旧严格核对。
    if (profile.id === 'default' && require('./core/claude-subscription-profiles').firstLoginExempt(opts, getHubConfig())) return;
    // 刷新已被登录服务拒绝的号：正在跑的会话照常用旧访问令牌到期，新会话不再开到这个号上。
    const blocked = claudeAccountBroker.authBlocked(profile);
    if (blocked?.code === 'CLAUDE_RELOGIN_REQUIRED') throw require('./core/claude-account-credentials').fail(blocked.code, `Claude 账号${blocked.message}`);
    await claudeAccountBroker.getCredentials(profile);
  }
}

const resumeSession = createResumeSessionHandler({
  getLastPersistedSessions: () => lastPersistedSessions,
  requestModelConfirmation: sessionModelCreationConfirmation.request,
  ensureLaunchAuth: ensureSessionLaunchAuth,
  async prepareAssistantResume(meta) {
    if (!assistantService) throw new Error('助理服务尚未就绪');
    assistantService.requireAssistantResume(meta);
    await assistantService.connectBridge();
    let launch = assistantService.getLaunchOptions(meta.kind, meta.hubId);
    return launch;
  },
  prepareOrchestratorResume: meta => {
    if (!global.__orchestrationService) throw new Error('AI 编排服务尚未就绪，编排员暂不能恢复');
    return global.__orchestrationService.resumeOptions(meta);
  },
  defaultCodexSessionsRoot: DEFAULT_CODEX_SESSIONS_ROOT,
  findCodexRolloutBySid,
  findTranscriptByCCSessionId,
  fs,
  getHookPort: () => hookPort,
  getHubDataDir,
  hookToken: HOOK_TOKEN,
  isClaudeFamily,
  isCodexBaseKind,
  isCodexSubagentRolloutPath,
  meetingManager,
  os,
  path,
  readCodexRolloutMeta,
  readTranscriptTail: (kind, sourcePath, n) => readTranscriptTail(kind, sourcePath, n, {
    parserService: transcriptParserService,
  }),
  registerSessionForTap,
  resolveCodexSessionsRoot: (meta = {}) => {
    // Meeting Codex deliberately shares the ordinary ~/.codex history. A
    // standalone resume follows its persisted subscription profile instead of
    // accidentally looking only in the currently selected account.
    if (meta.meetingId) return DEFAULT_CODEX_SESSIONS_ROOT;
    const config = getHubConfig();
    return resolveCodexUsageScope({
      ...config,
      ...(meta.codexProfile ? { codexSubscriptionProfile: meta.codexProfile } : {}),
    }, {
      hubDataDir: getHubDataDir(),
      homeDir: process.env.CLAUDE_HUB_HOME_DIR || os.homedir(),
    }).sessionsRoot;
  },
  scenes,
  sendToRenderer,
  sessionManager,
  slotIds: SLOT_IDS,
});

require('./core/codeagent-commands-probe').commandStartup(getHubDataDir(), {
  hubVersion: require('./package.json').version, dataDirOverride: !!process.env.CLAUDE_HUB_DATA_DIR,
});
// 公司模型反代（2026-11-06，5.5.12）：「自有 API」里任一工具选了「公司模型」才启动，随 Hub 起停；
// 新建这类会话前先确认它已就绪。见 main/company-proxy-service.js、core/company-model-proxy.js。
let companyProxyFailureShown = '';
// 有没有会话种类用公司上游（CodeAgent 账号）：全部走 API 网关的用户，不提示「公司上游没准备好」这类与他无关的状态。
const usesCompanyUpstream = () => { const c = getHubConfig();
  return (c.claudeBackend === 'proxy' && c.claudeUpstream !== 'gateway') || (c.codexBackend === 'proxy' && c.codexUpstream !== 'gateway')
    || (c.dshBackend === 'proxy' && c.dshUpstream !== 'gateway') || require('./core/lan-pool').read(getHubDataDir()).host?.enabled === true; };
// 有没有会话种类走 API 网关：网关只走本机反代，共享主机的同事端也要在本机起反代（11-19 审查发现）。
const usesGatewayRoute = () => { const c = getHubConfig();
  return (c.claudeBackend === 'proxy' && c.claudeUpstream === 'gateway') || (c.codexBackend === 'proxy' && c.codexUpstream === 'gateway')
    || (c.dshBackend === 'proxy' && c.dshUpstream === 'gateway')
    // 有任一配好 Key 的命名 API 源（R2，含暂时停用的源，以免关掉开关就把已开会话正在用的反代收掉）：同样只在本机反代里。
    || (c.companyCli === true && (() => { try { return require('./core/api-sources').list(getHubDataDir()).some(s => s.keySet); } catch { return false; } })()); };
const companyProxyService = new (require('./main/company-proxy-service').CompanyProxyService)({
  dataDir: getHubDataDir(), safeStorage: require('electron').safeStorage,
  listSessions: () => sessionManager.listSessions(),
  // 助理用部门 API key 时（core/assistant-gateway-route.js）也要本机反代常驻：网关上游只在本机反代里。
  isEnabled: () => (getHubConfig().companyCli === true && (usesGatewayRoute() || (!require('./core/lan-pool').read(getHubDataDir()).client?.enabled
    && (getHubConfig().companyProxyEnabled === true || require('./core/lan-pool').read(getHubDataDir()).host?.enabled === true))))
    || require('./core/assistant-gateway-route').inUse(getHubDataDir())
    // 有任一配好 Key 的 API 源（R2）：反代常驻，不因某个源停用或改接入方式就停掉、打断已经开着的 API 源会话。
    || (getHubConfig().companyCli === true && (() => { try { return require('./core/api-sources').list(getHubDataDir()).some(s => s.keySet); } catch { return false; } })())
    || require('./core/feature-agent-choice').harnessInUse(getHubDataDir())
    // 接口方式（core/feature-runtime）正在调或 10 分钟内调过：纯 CodeAgent / 纯网关用户首次被接口拉起的反代不被配置同步收掉。
    || require('./core/feature-runtime').inUse()
    // 员工助手接了 HUB-H 公司模型（core/weclaw-link.js）：代理要常驻，员工助手随时会来调。
    || (getHubConfig().companyCli === true && require('./core/weclaw-link').readState(getHubDataDir()).enabled)
    // 外部原生 Claude Code / Codex / DSH 接入已开启（core/external-cli-proxy.js）：反代随 Hub 常驻。
    || (getHubConfig().companyCli === true && require('./core/external-cli-proxy').isEnabled(getHubDataDir()))
    // 会议实时字幕开着：翻译每句都经本机反代，开着期间不停反代（字幕开时已按来源拉起，见 meeting-caption.js set）。
    || require('./core/company-assistant/meeting-caption').activeCount() > 0,
  // 换号、退回个人号、反代起不来：用会话提示条讲给用户听（renderer.js 的 session-notice）。
  // 换号/退回个人号是常驻提示条，用户手动关（只在每类第一次时弹，见 company-proxy-service）。
  // 自动处理好的只进日志，个人账号登录读不出来显式标 blocking（分类见 company-proxy-service 的 noticeKindFor）。
  // 状态失败（failed / 非 INITIALIZING 的 not-ready，例如读不到 CodeAgent 版本）也显式标 blocking，不靠文字猜。
  onNotice: notice => sendToRenderer('session-notice', { message: notice.text, level: 'warning', persistent: notice.persistent === true,
    reasonKey: notice.type ? `company-proxy:${notice.type}:${notice.account || ''}` : undefined,
    // 退回个人号是换号降级：显式标 account-fallback，提示闸门放行并做常驻浮条，不静默（2026-12-04 审查）。
    ...(notice.type === 'fallback_personal' ? { noticeType: 'account-fallback' } : {}),
    noticeKind: require('./main/company-proxy-service').noticeKindFor(notice) }),
  onStatus: status => {
    if (require('./core/lan-pool').read(getHubDataDir()).client?.enabled) {
      if (usesGatewayRoute()) sendToRenderer('company-proxy:status', { ...(lanPoolService.clientProxyStatus() || {}), gateway: status.gateway });
      return;
    }
    sendToRenderer('company-proxy:status', status);
    if (status.state === 'failed' && status.message !== companyProxyFailureShown) {
      companyProxyFailureShown = status.message;
      sendToRenderer('session-notice', { message: status.message, level: 'error', noticeKind: 'blocking' });
    } else if (status.state === 'not-ready' && status.code !== 'INITIALIZING' && status.message && status.message !== companyProxyFailureShown && usesCompanyUpstream()) {
      // INITIALIZING（准备上游、首次签名初始化）是几秒到几十秒的过渡状态，只在设置弹窗里显示，不弹常驻提示条。
      // 上游没就绪（比如签名缓存不在）：原因和处理办法较长，用常驻提示条讲清楚，不让它一闪而过。
      companyProxyFailureShown = status.message;
      sendToRenderer('session-notice', { message: status.message, level: 'error', persistent: true, noticeKind: 'blocking' });
    } else if (status.state === 'running') companyProxyFailureShown = '';
  },
});
const lanPoolService = new (require('./main/lan-pool-service').LanPoolService)({
  dataDir: getHubDataDir(), proxyService: companyProxyService,
  onChanged: () => { sendToRenderer('lan-pool:changed', {}); sendToRenderer('codeagent-usage-changed', {});
    sendToRenderer('company-proxy:status', lanPoolService.clientProxyStatus()
      ? { ...lanPoolService.clientProxyStatus(), gateway: companyProxyService.status().gateway } : companyProxyService.status()); },
  // 共享停摆、地址变化、主机掉线或恢复：用会话提示条告诉用户，不让共享悄悄失效。
  onNotice: notice => sendToRenderer('session-notice', { message: notice.text, level: notice.persistent ? 'warning' : 'info', persistent: notice.persistent === true,
    noticeKind: notice.noticeKind || 'auto', ...(notice.noticeKey ? { noticeKey: notice.noticeKey, reasonKey: notice.noticeKey } : {}), ...(notice.dismissKey ? { dismissKey: notice.dismissKey } : {}) }),
});
// 后台功能选外壳（Claude Code / Codex + 部门 key 或公司模型）：模型卡状态点读反代状态，单次任务用前按来源拉起反代（同 ensureSessionLaunchAuth）。
require('./core/feature-agent-choice').setRuntime({
  proxyStatus: () => lanPoolService.clientProxyStatus() || companyProxyService.status(),
  ensureProxy: async source => {
    if (source === 'gateway') return companyProxyService.ensureRunning();
    if (lanPoolService.client()?.enabled) { const shared = await lanPoolService.snapshot({ force: true }); return shared?.ready ? { state: 'running' } : { state: 'not-ready', message: lanPoolService.error || '共享主机模型服务尚未就绪' }; }
    return companyProxyService.ensureReady();
  },
});
// Windows 分层 Job Object + 低开销模式 EcoQoS（2026-11-23 P2，core/win32-job-qos.js）：CodeAgent 终端、共享 serve、临时 serve、
// 后台 CodeAgent 单次问答各自装进独立的进程盒子，结束时连脱离父进程的孙进程一起收；Hub 被强杀时内核自动清盒。
// Hub 自己不进任何盒子。AI_HUB_WIN32_JOB_OBJECT=0 / AI_HUB_WIN32_ECOQOS=0 可分别关掉。broker 按需启动、空闲 45 秒退出。
const win32JobQos = require('./core/win32-job-qos').initWin32JobQos({ logger: console });
// 后台子进程生命周期登记（2026-11-19，同事反馈后台 Edge 越开越多把内存撑满）：无头 Edge 起来就登记 PID、启动时间、用途；
// 同时最多 1 个、多的排队，超时按 PID 强收整棵树，内存紧张先等或这次不开；Hub 退出时收掉，下次启动只清自己登记过的遗留（core/child-lifecycle.js）。
const childLifecycle = require('./core/child-lifecycle').initChildLifecycle({ dataDir: getHubDataDir(), logger: console });
function notifyOrphansReclaimed(list) {
  if (!Array.isArray(list) || !list.length) return;
  const oldest = Math.max(1, ...list.map(x => Number(x.ageMin) || 0));
  const age = oldest >= 1440 ? `${Math.round(oldest / 1440)} 天` : oldest >= 60 ? `${Math.round(oldest / 60)} 小时` : `${oldest} 分钟`;
  try { sendToRenderer('session-notice', { level: 'info', message: `已结束 ${list.length} 个遗留的后台进程（之前的 Hub 留下、无人使用，最久的已运行 ${age}），释放内存` }); } catch { /* 界面没起来就只记日志 */ }
}
afterStartupProceed(() => {
  const t = setTimeout(() => {
    void childLifecycle.reclaimOrphans().then(r => notifyOrphansReclaimed(r.reclaimed)).catch(error => console.warn('[child-lifecycle] 启动清理遗留失败：', error.message));
    // 之后每 10 分钟巡检一次：登记它的 Hub 已不在、运行超过 30 分钟的后台进程按孤儿回收，界面给一行提示。
    childLifecycle.startOrphanSweep({ onReclaimed: notifyOrphansReclaimed });
    try { require('./main/company-edge-browser').sweepStale({ logger: console }); } catch (_) { /* 公开版没有帖子页 */ }
  }, 8000);
  t.unref?.();
});
app.on('will-quit', () => { try { childLifecycle.shutdownSync(); } catch (_) {} });
// 电脑休眠时间不计入会话静默。唤醒不代替确认，不改变队列。
app.whenReady().then(() => powerMonitor.on('resume', () => {
  const at = Date.now();
  require('./core/session-warning').noteResume(at);
  sendToRenderer('session-system-resumed', { at });
}));
app.once('will-quit', () => { try { require('./core/codex-chat-bridge').stop(); } catch (_) {} });
afterStartupProceed(async () => {
  await companyProxyService.syncWithConfig();
  if (!getHubConfig().companyCli) return;
  await lanPoolService.sync().catch(error => console.warn('[lan-pool] ' + error.message));
  // 启动失败、换网、休眠唤醒后自动重试；同事端掉线后自动重连。
  lanPoolService.startWatchdog();
  powerMonitor.on('resume', () => { setTimeout(() => void lanPoolService.resume(), 5000); });
});
// 反代与 LAN 池在窗口确认退出后统一收尾；will-quit 最后兜底结束反代进程。
app.on('will-quit', () => companyProxyService.killNow());
let titleService;
const sessionOperations = registerSessionIpc(ipcMain, {
  getTitleService: () => titleService,
  requestModelConfirmation: sessionModelCreationConfirmation.request,
  cancelModelConfirmation: sessionModelCreationConfirmation.cancelSession,
  app,
  lanPoolService,
  ensureLaunchAuth: ensureSessionLaunchAuth,
  prepareLaunchAuth:(kind,opts)=>launchAuth.precheck(kind,opts),
  getPersistedSessions: () => lastPersistedSessions,
  getTerminalOutputBatchStats: () => terminalOutputBatcher.snapshotStats(),
  meetingManager,
  registerSessionForTap,
  resumeSession,
  sendToRenderer,
  sessionManager,
  workspaceService,
});

// 开关全关时控制器里没有会话，这两项注册只是挂上，不会被调用。
// 其他种类不做事（审查 P0-1 / P1-1）。只有声明了交接前检查的适配器才会调到这里（core/acp-cli-families.js precheckHandoff）。
sessionManager.setChannelPrecheck((meta, channel) => require('./core/hub-route-proxy').precheckHandoff(meta, channel, prepareHubRoute));
sessionManager.setChannelRelauncher((meta, channel, opts = {}) => {
  const overrides = require('./core/session-channel-host').channelLaunchOverrides(channel, opts);
  return resumeSession({ ...meta, launchOverrides: overrides }, { skipLaunchAuth: true, channelSwap: true });
});
require('./main/ipc/channel-handlers.js').registerChannelIpc(ipcMain, {
  getController: () => (sessionManager.hasChannelController() ? sessionManager.getChannelController() : null),
  onController: cb => sessionManager.on('channel-controller-created', cb),
  sendToRenderer,
  terminalBlock: sessionId => sessionManager.channelTerminalBlock?.(sessionId) || null,
});
sessionManager.on('channel-input-dropped', payload => sendToRenderer('channel-input-dropped', payload));

// 普通会话输入框的闭环发送。必须排在 registerSessionIpc 之后：它复用
//   group-chat-watcher 的 sendToPty，而那份 _deps 由群聊 dispatcher 的 init 注入。
let assistantService = null;
let phoneService = null;
const promptOperations = registerPromptSubmitIpc(ipcMain, {
  sessionManager, transcriptTap, sendToRenderer,
  onPromptReceipt: receipt => { assistantService?.observePromptReceipt?.(receipt); phoneService?.observeReceipt(receipt); },
  onUserPrompt: ({ sessionId, text }) => autoTitleManager.maybeAutoTitleSessionFromPrompt({
    hubSessionId: sessionId, text, submittedAt: Date.now(), signalSource: 'hub_composer',
  }),
  preparePrompt(request, session) {
    if(session?.purpose==='hub-photo-assistant'){
      if(!assistantService)throw new Error('拍图助理服务尚未就绪，消息未发送');
      return assistantService.photo.ensureSession().then(()=>assistantService.photo.preparePrompt(request));
    }
    if (session?.purpose !== 'hub-assistant') return request;
    if (!assistantService) throw new Error('助理服务尚未就绪，消息未发送');
    if (session.id !== request.sessionId || !assistantService.isAssistantSession(session.id)) throw new Error('请求不是固定助理会话，消息未发送');
    return assistantService.preparePrompt(request);
  },
});
// 发行目标关掉助理时（公司版：没有 Claude，助理会话会一直显示运行异常）整个服务不起：
if (require('./core/distribution').featureEnabled('assistant')) try {
  assistantService = require('./main/ipc/assistant-handlers').registerAssistantIpc(ipcMain, {
    dataDir: getHubDataDir(),
    historyDatabasePath: (() => {
      const file = process.env.CLAUDE_HUB_ASSISTANT_HISTORY_DB;
      // 正常运行：读「昨日之我」索引的实际位置（设了工作文件根目录时在根目录 cache 下，见 core/data-dir.js）。
      if (!file || process.env.CLAUDE_HUB_E2E !== '1') return path.join(searchCacheDir, 'session-search-v3.sqlite');
      const base = path.resolve(getHubDataDir()), target = path.resolve(file);
      if (!process.env.CLAUDE_HUB_DATA_DIR || base === path.resolve(require('node:os').homedir(), '.ai-hub-community')) throw new Error('助理验收必须使用独立数据目录');
      const relative = path.relative(base, target);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('助理验收历史必须位于隔离数据目录内');
      return target;
    })(),
    createSession: (kind, opts) => sessionOperations.createSession({ kind, opts }),
    sendPrompt: (sessionId, text, clientSubmissionId) => promptOperations.submitPrompt(null, { sessionId, text, clientSubmissionId, waitForCliReady: true }),
    readSessionTurns: (id, opts) => {
      const s = sessionManager.getSession(id) || require('./core/session-store').loadSessionFile(id, { strict: true });
      if (!s) throw new Error('会话已不存在');
      return require('./main/ipc/transcript-handlers').parseSessionTranscript({ hubSessionId: id, ccSessionId: s.ccSessionId || null, transcriptPath: s.transcriptPath || null, kind: s.kind || null, opts }, transcriptIpcDeps);
    },
    sessionKeys: (id, data) => {
      const s = sessionManager.getSession(id);
      if (!s) throw new Error('会话未打开');
      if (sessionManager.getNativeSession?.(id) || sessionManager.getNativeClaude?.(id)) throw new Error('原生会话不支持终端按键');
      sessionManager.writeToSession(id, data);
    },
    interruptSession: async id => {
      const s = sessionManager.getSession(id);
      if (!s) throw new Error('会话未打开');
      const native = sessionManager.getNativeSession?.(id) || sessionManager.getNativeCodex?.(id);
      if (native?.interrupt) { await native.interrupt(); return { via: 'native' }; }
      if (sessionManager.getNativeClaude?.(id)) { sessionManager.writeToSession(id, '\u0003'); return { via: 'claude-native' }; }
      if (require('./core/ai-kinds').isCodeAgentKind(s.kind)) {
        const stopped = await require('./core/group-chat-watcher').codeAgentInputAction(id, 'stop');
        if (!stopped.ok) throw new Error(stopped.message);
        return stopped;
      }
      // 与电脑上的停止键同一规则（renderer/pty-interrupt.js）：Esc；Qwen 草稿里 Esc 无效，用 Ctrl+C。
      sessionManager.writeToSession(id, String(s.kind || '').replace(/-resume$/, '') === 'qwen' ? '\x03' : '\x1b');
      return { via: 'pty' };
    },
    onPhonePrompt: event => sendToRenderer('session:phone-prompt', event),
    readTerminalScreen: id => {
      const entry = sessionManager.sessions?.get?.(id);
      const text = sessionManager.getSessionBuffer(id);
      if (text == null) return null;
      return { text, cols: Number(entry?.pty?.cols) || 120, rows: Number(entry?.pty?.rows) || 30 };
    },
    // 助理 Tab 输入框的快速回答：与手机共用同一套凭据（Token Plan 优先、百炼按量兜底）。
    fastLane: process.env.HUB_ASSISTANT_FAST_LANE === '0' ? null : new (require('./core/hub-assistant/fast-lane').FastLane)({ credentials: () => require('./core/hub-assistant/fast-lane').fastLaneSources({ dataDir: getHubDataDir(), safeStorage: require('electron').safeStorage }) }),
    hasPendingPrompt:sessionId=>promptOperations.isAssistantSubmissionPending(sessionId),
    isAgentTurnActive:sessionId=>sessionManager.isAgentTurnActive(sessionId),
    getSession: id => sessionManager.getSession(id),
    getAllSessions: () => sessionManager.getAllSessions(),
    readNativeTurns: id => {
      const native=sessionManager.getNativeSession(id);
      if(!native?.readTranscript)return null;
      return {identity:native.threadId,turns:native.readTranscript({limit:80})};
    },
    getSessionMetadata: id => {
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) return null;
      const live = sessionManager.getSession(id);
      if (live) return live;
      const saved = require('./core/session-store').loadSessionFile(id, { strict: true });
      return saved ? { ...saved, id: saved.hubId || id } : null;
    },
    listKnownSessions: () => lastPersistedSessions.map(meta => ({ ...meta, id: meta.hubId || meta.id })),
    onAssistantNotification: notification => {
      sendToRenderer('assistant:notification', notification); phoneService?.kick?.();
      // 到点提醒在电脑上也弹出通知（用户可能没在看 Hub）。
      // 用 Hub 自绘的桌面通知卡片（项目约定不用 Windows 原生通知）；点击回到助理会话。
      if (notification?.kind === 'reminder') { try { void desktopNotificationController?.show({ sessionId: assistantService?.store?.get('sessionId') || 'hub-assistant', title: 'AI Hub 提醒', body: String(notification.text || ''), kind: 'reminder' }); } catch (error) { console.warn('[assistant] reminder notification', error.message); } }
    },
    onReminderChanged: event => phoneService?.reminder?.(event),
    onMemosChanged: () => { sendToRenderer('assistant:memos-changed', {}); phoneService?.kick?.(); },
    // 资料口播：Opus 写稿（失败退千问）、微软曉臻合成（失败退千问语音），产物在 Hub 数据目录 assistant/podcasts。
    podcast: (() => { const electron = require('electron'), sc = require('./core/hub-assistant/podcast/script'), voice = require('./core/hub-assistant/podcast/voice'), fl = require('./core/hub-assistant/fast-lane');
      return { extract: file => require('./core/hub-assistant/podcast/extract').extract(file, { electron }),
        writers: [sc.claudeWriter({ cwd: getHubDataDir() }), sc.qwenWriter({ source: () => fl.fastLaneSources({ dataDir: getHubDataDir(), safeStorage: electron.safeStorage }).find(s => s.via === 'token-plan') })],
        synthesize: (text, out) => voice.synthesize(text, out, { credentials: () => require('./core/hub-phone/voice').dashscopeCredentials({ dataDir: getHubDataDir(), safeStorage: electron.safeStorage }) }) }; })(),
    onWorkbenchChanged: () => { sendToRenderer('assistant:workbench-changed', {}); phoneService?.kick?.(); },
    onPodcastsChanged: () => { sendToRenderer('assistant:podcasts-changed', {}); phoneService?.kick?.(); },
    openPath: file => shell.openPath(file),
    getMeetings: () => meetingManager.getAllMeetings(),
    getDefaults: kind => require('./core/session-creation-defaults').creationDefaults(kind, getHubConfig()),
    resumeSession: async (id, _launchOptions, overrides) => {
      const meta = require('./core/session-store').loadSessionFile(id, { strict: true });
      // overrides：助理切换模型时，休眠中的助理直接按新模型恢复，避免先按旧模型启动再重启。
      return meta ? resumeSession({ ...meta, ...(overrides ? { launchOverrides: overrides } : {}), hubId: id }) : null;
    },
    restartSession: (id, overrides) => sessionOperations.restartSession(id, overrides),
    retireSession: async id => {
      const session = sessionManager.getSession(id);
      if (!session) return;
      const title = String(session.title || 'AI Hub 助理').replace(/（已换班）$/, '') + '（已换班）';
      const updated = sessionManager.updateSessionMeta(id, { title });
      if (updated) sessionStore.markDirty(id, updated);
      return sessionManager.closeSessionRecoverably(id, { reason: 'assistant-rotated' });
    },
    onAssistantRotated: event => sendToRenderer('assistant:rotated', event),
    onFrontDeskChanged: frontDesk => { sendToRenderer('assistant:front-desk', frontDesk); phoneService?.kick?.(); },
    onDialogEntry: entry => sendToRenderer('assistant:dialog', entry),
    onAssistantTurnComplete: () => { phoneService?.kick?.(); setTimeout(() => phoneService?.kick?.(), 1200); },
  });
  assistantService.startWatching();
  phoneService = require('./main/ipc/phone-handlers').registerPhoneIpc(ipcMain, assistantService, {dataDir:getHubDataDir(),electron:require('electron')});
} catch (error) { console.error('[assistant] service unavailable:', error.message); }
// 助理服务没起（公司版发行目标关掉了助理）时，会话卡片照样会来取「手机发过的原文」：给一个空答复，
// 不让主进程每打开一个会话就报一次「No handler registered」（2026-11-28 黄区真机日志）。
if (!phoneService) {
  try { ipcMain.handle('assistant:phone-session-prompts', () => []); }
  catch (error) { console.warn('[phone] session prompts handler:', error.message); }
}
let appUpdateControllerRef = null;
function companyHubAdmin() { return null; }
// 公司版「助理」（2026-10-16）：每日简报 + 对话 + 6 条提醒，只读 WeLink，数据只留在本机 Hub 数据目录。
let companyAssistantService = null, askAsideService = null, sharedCpuUtility = null;
let avatarService = null;
// 会议正本合并落盘（core/company-assistant/meeting.js）：正常收尾在 close() 里已刷盘；这里兜底没走完正常收尾的退出，把内存里还没写下的会议同步写盘。
app.on('will-quit', () => { try { companyAssistantService?.meetings?.flush({ force: true }); } catch (_) { /* 退出时写不了就算了，下次启动按 .tmp/.bak 恢复 */ } });
const teamAccess = { assert() { throw new Error('该功能未启用'); } };
// 可选功能（2026-10-30，core/optional-features.js）：助理、论坛、桌宠默认关，设置菜单「可选功能」与各自页面里开关。
// 关着时助理、论坛的服务照样建好（页面能显示「未开启」和开关），但不调 start()，后台不取数、不开窗口。
// 卡片视图默认值的老用户判据（2026-12-11）：在可选功能初始化、状态自愈改写文件之前，只读记下数据目录里已有的历史文件。
try { require('./core/card-view-style').snapshotHistory({ fs: require('fs'), path: require('path'), dir: getHubDataDir() }); } catch (error) { console.warn('[card-view-style] 历史快照失败', error && error.message); }
const optionalFeatures = require('./core/optional-features').createOptionalFeatures({
  dataDir: getHubDataDir(),
  defaults: process.env.CLAUDE_HUB_DATA_DIR ? { assistant: process.env.CLAUDE_HUB_COMPANY_ASSISTANT === '1', forum: process.env.CLAUDE_HUB_COMPANY_FORUM === '1', attendance: process.env.CLAUDE_HUB_COMPANY_ATTENDANCE === '1', w3: process.env.CLAUDE_HUB_COMPANY_W3 === '1' } : {},
  // 低开销模式（2026-11-23）：正式实例判定新装 / 升级；隔离测试实例按老行为，测新装路径时设 CLAUDE_HUB_E2E_FRESH_INSTALL=1。
  detectFreshInstall: !isIsolatedHub() || process.env.CLAUDE_HUB_E2E_FRESH_INSTALL === '1',
});
require('./core/optional-features').registerActive(optionalFeatures);
// 按电脑配置分档（2026-12-03）：内存、核数当场读；显卡、系统盘在界面起来后后台读一次（缓存在数据目录 hardware-tier.json）。
// 隔离测试实例没设 AI_HUB_HW_TIER 时按高配（= 现状），测试结果不随跑测试的机器变。
try {
  hardwareTier = require('./core/hardware-tier').createHardwareTier({
    dataDir: getHubDataDir(), getSetting: () => optionalFeatures.perfTier(), isolated: isIsolatedHub(),
    getGPUInfo: () => app.getGPUInfo('basic'),
  });
  // 老用户自动生效：轻载 / 标准档、从没对低开销模式表过态 → 打开，并留一次「恢复原样」提示条。
  if (optionalFeatures.applyTierAuto(hardwareTier.info())) console.log(`[hardware-tier] 按本机配置（${hardwareTier.info().label}）自动开启低开销模式`);
  // 第二批（2026-12-04）：档位自动开着省资源模式时，一并关掉 CodeAgent 额度自动刷新（每 15 分钟逐号起约 0.5 GB 后台进程）；只做一次。
  { const off = optionalFeatures.applyTierBackgroundOff(hardwareTier.info()); if (off.length) console.log(`[hardware-tier] 省资源模式一并关闭：${off.join(', ')}`); }
  // 隔离测试实例（没指定 AI_HUB_HW_TIER）档位固定按高配，用不上显卡与系统盘读数：不探测，免得启动期多起一个 PowerShell、
  // 多读一次显卡信息（2026-12-04：公开库便携包 E2E 偶发「新建表单没出现」，这是 194 在测试实例启动期唯一新增的后台工作）。
  // 退出开始后也不再起探测。
  let hardwareProbeQuitting = false;
  app.once('before-quit', () => { hardwareProbeQuitting = true; });
  if (!(isIsolatedHub() && !process.env.AI_HUB_HW_TIER)) {
    app.whenReady().then(() => startupProceed).then((proceed) => { if (!proceed) return; const t = setTimeout(() => { if (!hardwareProbeQuitting) void hardwareTier.probe().catch(() => {}); }, 15000); t.unref?.(); });
  }
  hardwareTier.onChange(() => { try { sendToRenderer('low-overhead:changed', lowOverheadState()); } catch { /* 窗口还没建 */ } });
} catch (error) { console.warn('[hardware-tier] setup failed:', error && error.message); }
console.log(`[low-overhead] 判定=${optionalFeatures.installKind()} 低开销模式=${optionalFeatures.lowOverhead() ? '开' : '关'}`);
// 关窗口最小化到托盘（2026-11-12）：开关也放「可选功能」，默认关。
var trayController = null;
// 社区统计（2026-11-24，main/community-service.js）：发送端与收件机本机的存储，下面建好后填进来。
var communityServiceRef = null, communityHostRef = null, communityCrewRef = null, communityBoardAbort = () => {}, cloudDocsCollectorTransportRef = null;
// 对话结果计数（2026-12-09 D2，core/turn-outcome.js）：挂在已有的发出 / 收尾 / 失败事件上 +1，记进社区诊断计数（只有固定词和次数）。
var turnOutcomeRef = null;
function turnOutcome() {
  return turnOutcomeRef || (turnOutcomeRef = require('./core/turn-outcome').createTurnOutcomeRecorder({
    record: (from, word) => communityServiceRef?.diag?.record(from, word) }));
}
// 界面主题：用户选的那套存进数据目录，启动首帧前由界面同步来取（core/theme-store.js，#3115）。
require('./core/theme-store').registerThemeIpc(ipcMain, { dataDir: getHubDataDir });
// 界面语言（2026-11-20）：默认中文，设置里选 English 才切英文；对话框/菜单/托盘/通知统一按词典翻译（main/i18n-main.js）。
try {
  require('./main/i18n-main').installMainI18n({
    electron: require('electron'), ipcMain,
    hubConfig: require('./core/hub-config'),
    getWindows: () => BrowserWindow.getAllWindows(),
    onChange: () => { try { trayController && trayController.refresh && trayController.refresh(); } catch (_) {} },
  });
} catch (error) { console.warn('[i18n] setup failed:', error && error.message); }
try {
  trayController = require('./main/tray-controller').createTrayController({
    Tray, Menu,
    getIcon: () => getHubWindowIcon(),
    getMainWindow: () => mainWindow,
    focusWindow: () => focusPrimaryWindow(),
    quit: () => app.quit(),
    isEnabled: () => optionalFeatures.get('tray') && !keepIsolatedE2EWindowHidden(),
    canNotify: () => desktopNoticesAllowed(),
    focusDecision: require('./main/hub-decision').focusHubDecision,
    askNoTray: win => askHubDecision({
      title: '无法最小化到托盘', message: '暂时无法创建托盘图标。要退出 AI Hub 吗？',
      buttons: ['退出 AI Hub', '取消'], dangerId: 0, defaultId: 1, cancelId: 1,
    }, win).then(r => r.response === 0 ? 'quit' : 'cancel'),
    // 首次点关闭时问「最小化到托盘 / 退出」（2026-11-21）。隔离测试实例默认不问（关窗口要直接走退出），
    // 专测这个选择框时设 CLAUDE_HUB_CLOSE_PROMPT=1。
    closeChoice: {
      pending: () => optionalFeatures.closePromptPending()
        && (process.env.CLAUDE_HUB_CLOSE_PROMPT === '1' || (!process.env.CLAUDE_HUB_E2E_WINDOW_MODE && process.env.CLAUDE_HUB_E2E !== '1')),
      ask: win => {
        const tc = require('./main/tray-controller');
        // 隔离测试实例不弹原生框：按 CLAUDE_HUB_CLOSE_PROMPT_ANSWER（逗号分隔，依次用）作答。
        if (process.env.CLAUDE_HUB_E2E_WINDOW_MODE && process.env.CLAUDE_HUB_CLOSE_PROMPT_ANSWER) {
          const answers = process.env.CLAUDE_HUB_CLOSE_PROMPT_ANSWER.split(',');
          process.env.CLAUDE_HUB_CLOSE_PROMPT_ANSWER = answers.slice(1).join(',');
          return ['tray', 'quit', 'cancel'].includes(answers[0]) ? answers[0] : 'cancel';
        }
        return askHubDecision({ ...tc.closeChoiceDialogOptions(), dangerId: 1 }, win)
          .then(({ response }) => tc.closeChoiceFromButton(response));
      },
      remember: tray => optionalFeatures.rememberCloseChoice(tray),
    },
    // 有会话正在回答时点关闭先问一次（Issue #24）。隔离测试实例默认不问（关窗口要直接走退出），
    // 专测时设 CLAUDE_HUB_BUSY_CLOSE_ANSWER（tray / quit / cancel，逗号分隔依次用）代替原生框作答。
    // Issue #181：同一份确认也用于托盘「退出」；多一个「等它们答完再退出」（main/quit-guard.js）。
    busyClose: {
      list: () => busyForQuit(),
      ask: (win, list, { allowTray = true } = {}) => askBusyQuit(win, list, { action: 'quit', allowTray }),
      wait: action => getQuitWaiter().start(action),
      // 已在等待时再关窗选「取消」：等待一并取消（等待条消失），与按钮文字一致。
      cancelWait: () => { quitWaiter?.cancel(); },
    },
    title: 'AI Hub',
  });
} catch (error) { console.warn('[tray] setup failed:', error && error.message); }
// 退出 / 重启前要等的：正在回答的会话（含组队成员、隐藏的子任务会话）+ 后台单次任务（Issue #181）。
// 隔离测试实例默认不问（关窗口要直接走退出），专测时设 CLAUDE_HUB_BUSY_CLOSE_ANSWER 代替原生框作答。
// 是否脚本作答在启动时定一次：答案逐个用掉后变量会变空，不能因此在等待中途改判「不判忙」而提前退出。
const BUSY_CLOSE_SCRIPTED = !!(process.env && process.env.CLAUDE_HUB_BUSY_CLOSE_ANSWER);
function busyForQuit() {
  if (isIsolatedTestInstance() && !BUSY_CLOSE_SCRIPTED) return [];
  let background = [];
  try { background = require('./main/quit-guard').backgroundJobs(require('./core/child-lifecycle').getChildLifecycle().status()); } catch { background = []; }
  return [...answeringHubSessions(), ...background];
}
// 返回 'wait' | 'tray' | 'quit' | 'cancel'。测试实例按 CLAUDE_HUB_BUSY_CLOSE_ANSWER（逗号分隔，依次用）作答。
function askBusyQuit(win, list, { action = 'quit', allowTray = false } = {}) {
  const qg = require('./main/quit-guard');
  if (isIsolatedTestInstance()) {
    const answers = String(process.env.CLAUDE_HUB_BUSY_CLOSE_ANSWER || '').split(',');
    process.env.CLAUDE_HUB_BUSY_CLOSE_ANSWER = answers.slice(1).join(',');
    console.log(`[busy-close] (测试自动作答 ${answers[0]}) ${list.length} 个任务在回答`);
    return ['tray', 'quit', 'cancel', 'wait'].includes(answers[0]) ? answers[0] : 'cancel';
  }
  const options = qg.busyQuitDialogOptions(list, { action, allowTray });
  return askHubDecision({ ...options, dangerId: options.buttons.length - 2 }, win).then(({ response }) => {
    const choice = qg.busyQuitChoiceFromButton(response, { allowTray });
    return choice === 'now' ? 'quit' : choice;
  });
}
let quitWaiter = null;
app.on('will-quit', () => { try { quitWaiter?.dispose(); } catch { /* 没建过 */ } });
function getQuitWaiter() {
  if (quitWaiter) return quitWaiter;
  quitWaiter = require('./main/quit-guard').createQuitWaiter({
    list: () => busyForQuit(),
    onChange: view => sendToRenderer('quit-guard:changed', view),
    onIdle: action => {
      console.log('[quit-guard] 在跑的任务都答完了，按用户选择退出');
      try { trayController?.markQuitting?.(); } catch { /* 照样退出 */ }
      app.quit();
    },
  });
  return quitWaiter;
}
ipcMain.handle('quit-guard:state', () => (quitWaiter ? quitWaiter.view() : null));
// fromMainWindowFrame 已上提至 registerGroupchatQueryIpc 之前，此处直接复用。
ipcMain.handle('quit-guard:cancel', event => { if (!fromMainWindowFrame(event)) return { ok: false, error: '只有主窗口能取消' }; quitWaiter?.cancel(); return { ok: true }; });
ipcMain.handle('quit-guard:now', event => { if (!fromMainWindowFrame(event)) return { ok: false, error: '只有主窗口能执行' }; quitWaiter?.runNow(); return { ok: true }; });
let oneboxMcp = null, oneboxSpesGate = null;
function optionalFeatureList() {
  const { CATALOG } = require('./core/optional-features');
  const out = [];
  if (companyAssistantService) out.push({ id: 'assistant', ...CATALOG.assistant, on: optionalFeatures.get('assistant'), navHidden: optionalFeatures.navHidden('assistant') });
  if (companyForumService) out.push({ id: 'forum', ...CATALOG.forum, on: optionalFeatures.get('forum'), navHidden: optionalFeatures.navHidden('forum') });
  if (companyAttendanceService) out.push({ id: 'attendance', ...CATALOG.attendance, on: optionalFeatures.get('attendance'), navHidden: optionalFeatures.navHidden('attendance') });
  if (companyW3Service) out.push({ id: 'w3', ...CATALOG.w3, on: optionalFeatures.get('w3'), navHidden: optionalFeatures.navHidden('w3') });
  if (companyAssistantService?.rooms) out.push({ id: 'rooms', ...CATALOG.rooms, on: optionalFeatures.get('rooms'), navHidden: optionalFeatures.navHidden('rooms') });
  if (oneboxMcp) out.push({ id: 'oneboxWrite', ...CATALOG.oneboxWrite, on: optionalFeatures.get('oneboxWrite') });
  if (hubPetController && require('./core/distribution').featureEnabled('hubPet')) out.push({ id: 'pet', ...CATALOG.pet, on: !!hubPetController.getSettings().enabled });
  // 低开销模式新纳入开关的项（2026-11-23）：搜索索引所有版本都有；额度刷新只在有 CodeAgent 的版本出现。
  // 「底栏网速与显卡读数」（liveMeter）2026-11-27 下线：底栏不再显示网速和 GPU，开关没有对象了，不再列出。
  out.push({ id: 'searchIndex', ...CATALOG.searchIndex, on: optionalFeatures.get('searchIndex') });
  if (require('./core/distribution').kindAllowed('codeagent')) out.push({ id: 'quotaRefresh', ...CATALOG.quotaRefresh, on: optionalFeatures.get('quotaRefresh') });
  // 社区统计不在可选功能里列出（2026-11-24）：开关在设置 › 高级 › 隐私 的「纯离线模式」，走 community:set-enabled。
  if (trayController) out.push({ id: 'tray', ...CATALOG.tray, on: optionalFeatures.get('tray') });
  out.push({ id: 'multiOpen', ...CATALOG.multiOpen, on: optionalFeatures.get('multiOpen') });
  if (resumeCandidates) out.push({ id: 'autoResume', ...CATALOG.autoResume, on: optionalFeatures.get('autoResume') });
  const { BACKGROUND_IDS } = require('./core/optional-features');
  for (const item of out) item.background = BACKGROUND_IDS.includes(item.id);
  return out;
}
// enabled 与 on 同值（P1 的界面读 enabled）；keepAlive＝开着时保活几个会话（1–3，默认 2）。
function tierSnapshotText(liveEntries = []) {
  try {
    const t = hardwareTier ? hardwareTier.info() : null;
    const live = liveEntries.filter(e => !/^(dormant|closed)$/.test(String(e?.info?.status || ''))).length;
    const dormant = (lastPersistedSessions || []).filter(x => x && x.status === 'dormant').length;
    const m = require('./core/physical-memory').readPhysicalMemory();
    const gb = b => (Number(b) / 1024 ** 3).toFixed(1);
    const mem = m.totalBytes ? ` · 内存 ${m.usagePct}%，剩 ${gb(m.freeBytes)}/${gb(m.totalBytes)} GB` : '';
    return `档位 ${t ? `${t.label} · 来源 ${t.sourceLabel || t.source}` : '未知'} · 保活 ${effectiveKeepAliveNow()} 个 · 活会话 ${live} 个 · 休眠会话 ${dormant} 个${mem}`;
  } catch { return '档位读取失败'; }
}
function lowOverheadState() {
  const on = optionalFeatures.lowOverhead();
  // tier：本机档位（界面设置页顶行、提示条）；policy：此刻生效的档位策略（界面侧动画、终端回滚、代码块折叠读它）。
  let tier = null;
  try { tier = hardwareTier ? hardwareTier.info() : null; } catch { tier = null; }
  return { on, enabled: on, keepAlive: effectiveKeepAliveNow(), keepAliveUserSet: optionalFeatures.lowOverheadKeepAliveSet(),
    hintPending: optionalFeatures.lowOverheadHintPending(), installKind: optionalFeatures.installKind(),
    tier, policy: currentTierPolicy(), tierNotice: optionalFeatures.tierNotice() };
}
function broadcastOptionalFeatures() {
  const list = optionalFeatureList();
  sendToRenderer('optional-features:changed', list);
  sendToRenderer('low-overhead:changed', lowOverheadState());
  return list;
}
ipcMain.handle('optional-features:list', () => optionalFeatureList());
// CodeAgent 自己的完成提醒（反馈 1ce04c14；11-20 改三档）：默认 auto＝Hub 回执或桌宠在提醒时关掉 CodeAgent 自己的，可改回。
function codeagentCliNotifyReply() {
  const m = require('./core/codeagent-cli-notify');
  return { ok: true, available: require('./core/distribution').kindAllowed('codeagent'), ...m.state() };
}
ipcMain.handle('codeagent-cli-notify:get', () => { try { return codeagentCliNotifyReply(); } catch (error) { return { ok: false, error: error.message }; } });
ipcMain.handle('codeagent-cli-notify:set', (_event, request = {}) => {
  try { require('./core/codeagent-cli-notify').setMode(String(request.mode || '')); return codeagentCliNotifyReply(); }
  catch (error) { return { ok: false, error: error.message }; }
});
// 开或关一项可选功能 / 后台功能，并让它当场生效。单项开关和低开销模式总开关共用；做不到时抛出原因（界面原样显示）。
async function applyOptionalFeature(id, on) {
    if (id === 'liveMeter' || id === 'quotaRefresh') {
      // 底栏读数下一次心跳（5 秒内）按新开关取数；额度刷新下一轮按新开关决定跑不跑。
      optionalFeatures.set(id, on);
    } else if (id === 'searchIndex') {
      optionalFeatures.set('searchIndex', on);
      if (on) startSessionSearchBackground(); else sessionSearchService.stopMaintenance();
    } else if (id === 'pet') {
      if (!hubPetController) throw new Error('这个版本没有桌宠');
      hubPetController.setSettings({ enabled: on });
      communityServiceRef?.syncLiveWatch?.();
    } else if (id === 'assistant' && companyAssistantService) {
      if (!on && !companyAssistantService.canPause()) throw new Error('有会议正在采集，先在助理页结束会议再关');
      optionalFeatures.set('assistant', on);
      if (on) companyAssistantService.start(); else companyAssistantService.pause();
    } else if (id === 'forum' && companyForumService) {
      optionalFeatures.set('forum', on);
      if (on) companyForumService.start(); else companyForumService.close();
    } else if (id === 'attendance' && companyAttendanceService) {
      optionalFeatures.set('attendance', on);
      if (on) companyAttendanceService.start(); else companyAttendanceService.close();
    } else if (id === 'w3' && companyW3Service) {
      optionalFeatures.set('w3', on);
      // 刚开启就取一次，用户不用等到下一个时刻才看到内容。
      if (on) { companyW3Service.start(); void companyW3Service.sync({ reason: 'enable' }).catch(() => {}); } else companyW3Service.close();
    } else if (id === 'rooms' && companyAssistantService?.rooms) {
      const rooms = companyAssistantService.rooms;
      if (!on) { const why = rooms.offBlocker(); if (why) throw new Error(why); }
      if (on) { optionalFeatures.set('rooms', true); rooms.setEnabled(true); rooms.start(); }
      else {
        // 先停轮询、结束组件，成功了才记成关闭；结束失败就恢复原样并告诉用户，不留「显示已关、组件还在」的状态。
        try { await rooms.shutdown(); }
        catch (error) { rooms.setEnabled(true); rooms.start(); throw new Error('会议室组件没能结束，开关保持开启：' + error.message); }
        optionalFeatures.set('rooms', false);
      }
    } else if (id === 'tray' && trayController) {
      optionalFeatures.set('tray', on);
      trayController.sync();
    } else if (id === 'multiOpen') {
      optionalFeatures.set('multiOpen', on);
    } else if (id === 'autoResume' && resumeCandidates) {
      // 关掉：倒计时中的卡当场改回只提醒（到点时 prepare 也会再核一次开关）。
      optionalFeatures.set('autoResume', on);
      resumeCandidates.service.autoSwitchChanged();
      groupChatDispatcher?.tickRateRetries();
    } else if (id === 'oneboxWrite' && oneboxMcp) {
      optionalFeatures.set('oneboxWrite', on);
    } else if (id === 'community' && communityServiceRef) {
      // 关掉立即停发并关闭团队直连端口；打开后首次心跳仍随机等 2–6 分钟。
      optionalFeatures.set('community', on);
      communityServiceRef.client.setEnabled(on);
      communityServiceRef.syncLiveWatch?.();
      void communityCrewRef?.setEnabled?.(on);
    } else throw new Error('这个版本没有这项功能');
}
ipcMain.handle('optional-features:set', async (_event, request = {}) => {
  try {
    await applyOptionalFeature(String(request.id || ''), request.on === true);
    return { ok: true, list: broadcastOptionalFeatures(), lowOverhead: lowOverheadState() };
  } catch (error) { return { ok: false, error: error.message }; }
});
// 低开销模式总开关（2026-11-23）：开＝逐项关掉所有开着的后台功能（关不掉的如实列出原因）；
// 关＝恢复底栏读数、搜索索引、额度刷新这三项老行为，助理等可选功能保持原样。
ipcMain.handle('low-overhead:state', () => ({ ok: true, ...lowOverheadState() }));
// 请求 { on?, enabled?, keepAlive? }（2026-11-23 P1 v2）：只带 keepAlive 时只改保活数、不动模式；
// 带 on / enabled 时先按原逻辑切模式，再让会话与运行期节能（L1–L6）跟上真值——partial 时模式没变，节能也不变。
ipcMain.handle('low-overhead:set', async (_event, request = {}) => {
  const req = request && typeof request === 'object' ? request : {};
  const wantOn = typeof req.on === 'boolean' ? req.on : typeof req.enabled === 'boolean' ? req.enabled : null;
  try {
    if (req.keepAlive != null) optionalFeatures.setLowOverheadKeepAlive(req.keepAlive);
    if (wantOn === null) {
      lowOverheadController?.sync();
      const state = lowOverheadState();
      sendToRenderer('low-overhead:changed', state);
      return { ok: true, partial: false, failed: [], message: '', ...state, lowOverhead: state };
    }
    // 逐项处理；有一项没处理成（例如会议室组件退不掉、会议正在采集）就不把模式记成已切换（core/optional-features.js）。
    const r = await require('./core/optional-features').switchLowOverhead({ features: optionalFeatures, list: optionalFeatureList(), apply: applyOptionalFeature, on: wantOn });
    console.log(`[low-overhead] ${wantOn ? '开启' : '关闭'}：处理 ${r.handled} 项${r.message ? '；' + r.message : ''}`);
    lowOverheadController?.sync();
    const list = broadcastOptionalFeatures();
    const state = lowOverheadState();
    return { ok: true, partial: r.partial, failed: r.failed, message: r.message, list, ...state, lowOverhead: state };
  } catch (error) {
    const state = lowOverheadState();
    return { ok: false, error: error && error.message ? error.message : String(error), ...state, lowOverhead: state };
  }
});
// 建窗前就按持久化真值初始化（Codex R2）：L4/L6/L3 立即按模式运行，界面任何时刻问 low-overhead:state 都是真值。
lowOverheadController = require('./main/low-overhead-controller.js').createLowOverheadController({
  getMode: () => ({ on: optionalFeatures.lowOverhead(), keepAlive: effectiveKeepAliveNow() }),
  sessionManager,
  stateStore,
  getSearchService: () => sessionSearchService,
  getPetController: () => hubPetController,
  getProtectedSessionIds: () => collectProtectedSessionIds({
    agentLeagueBridge, groupChatDispatcher, loopEngine: global.__loopEngine, meetingManager, studyBridge,
    getCompanyMeetings: () => companyAssistantService && companyAssistantService.meetings,
    getWelinkLinkedIds: () => welinkLinkDetector.protectedIds(),
  }),
  // 组队负责人与成员由组队流程自己休眠和唤醒，软上限不碰。
  isExemptSession: sessionId => !!(global.__teamService?.teamOfMember?.(sessionId) || global.__teamService?.teamOfLead?.(sessionId))
    || sessionManager.channelHoldsSession?.(sessionId) === true,
  onSoftCapSuspend: ({ requested, keepAlive }) => {
    const names = requested.filter(r => !HUB_PET_ASSISTANT_PURPOSES.has(r.purpose)).map(r => `「${r.title || '未命名会话'}」`).join('、');
    if (names) sendToRenderer('session-notice', { level: 'info', message: `低开销模式：只保活最近 ${keepAlive} 个会话，已休眠 ${names}，点会话即可恢复、记录都在。` });
  },
  logger: console,
});
afterStartupProceed(() => {
  try { lowOverheadController.start(); }
  catch (error) { console.warn('[low-overhead] start failed:', error && error.message); }
});
ipcMain.handle('low-overhead:dismiss-hint', () => { optionalFeatures.dismissLowOverheadHint(); sendToRenderer('low-overhead:changed', lowOverheadState()); return { ok: true }; });
// 本机档位（2026-12-03）：设置页下拉改档即时生效；手动选轻载 / 标准而低开销模式关着时，一并打开（档位策略只在模式开着时生效）。
ipcMain.handle('hardware-tier:set', (_event, request = {}) => {
  try {
    const choice = optionalFeatures.setPerfTier(request && request.tier);
    if ((choice === 'light' || choice === 'standard') && !optionalFeatures.lowOverhead()) optionalFeatures.setLowOverhead(true);
    lowOverheadController?.sync();
    hardwareTier?.changed();   // 经 onChange 推一次 low-overhead:changed（不再重复广播）
    return { ok: true, ...lowOverheadState() };
  } catch (error) { return { ok: false, error: error && error.message ? error.message : String(error), ...lowOverheadState() }; }
});
// 「已按本机配置开启省资源模式」提示条：恢复原样＝关掉低开销模式并记为用户已表态；知道了＝只收起提示。
ipcMain.handle('low-overhead:tier-notice', (_event, request = {}) => {
  try {
    if (request && request.restore === true) {
      optionalFeatures.setLowOverhead(false);
      // 档位替用户关掉的后台功能一并恢复（用户之后亲手开关过的不在单上）。
      const back = optionalFeatures.restoreTierBackground();
      lowOverheadController?.sync();
      if (back.length) broadcastOptionalFeatures();
    }
    else optionalFeatures.dismissTierNotice();
    const state = lowOverheadState();
    sendToRenderer('low-overhead:changed', state);
    return { ok: true, ...state };
  } catch (error) { return { ok: false, error: error && error.message ? error.message : String(error) }; }
});
// 「资源与后台」页的当前占用：只在页面开着时按需采样（两次采样之间才算得出 CPU），不常驻。
let resourceUsageInspector = null;
ipcMain.handle('resource-usage:snapshot', async (_event, options) => {
  try {
    // 定时刷新不 force（2026-11-25 R40b）：1 秒内的重复请求（两个窗口同时开着）复用同一次采样或搭正在跑的那一趟。
    // 首屏补读、切换开关后、点「刷新」要最新的（第二次采样才算得出 CPU），由页面传 force。
    if (!resourceUsageInspector) resourceUsageInspector = require('./core/process-inspector').createProcessInspector({ logger: console, ttlMs: 1000 });
    const snapshot = await resourceUsageInspector.snapshot({ force: options?.force === true });
    const attribution = require('./core/resource-attribution');
    const byPid = new Map();
    // 各窗口的渲染进程按页面地址归类：桌宠窗口归桌宠，公司网页的隐藏窗口归公司网页取数，其余算 Hub 本体。
    try {
      for (const wc of require('electron').webContents.getAllWebContents()) {
        const pid = wc.getOSProcessId?.();
        if (!pid) continue;
        const url = String(wc.getURL?.() || '');
        if (/hub-pet[\\/]/.test(url)) byPid.set(pid, 'pet');
        else if (/^https?:/i.test(url) && !/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/i.test(url)) byPid.set(pid, 'companyWeb');
      }
    } catch (_) {}
    const searchPid = sessionSearchService?._child?.pid;
    if (searchPid) byPid.set(Number(searchPid), 'searchIndex');
    try { const helper = companyAssistantService?.rooms?.helper?.(); if (helper?.pid) byPid.set(Number(helper.pid), 'rooms'); } catch (_) {}
    const rows = attribution.treeRows(snapshot, process.pid);
    // 会议室组件由 Hub 拉起后脱离了进程树（独立常驻）：登记过就单独补进来。
    for (const [pid, group] of byPid) if (group === 'rooms' && !rows.some(r => r.pid === pid) && snapshot.byPid.get(pid)) rows.push({ ...snapshot.byPid.get(pid), ppid: process.pid });
    const result = attribution.attribute(rows, { rootPid: process.pid, cpuWindowMs: snapshot.cpuWindowMs, cpuCount: snapshot.cpuCount,
      known: { byPid, exeName: path.basename(process.execPath).toLowerCase() } });
    return { ok: true, sampledAt: snapshot.sampledAt, ...result };
  } catch (error) { return { ok: false, error: error.message }; }
});
// 外部工具自动发现与多版本选择（2026-11-07，5.5.24）：CodeAgent 在这里注册，welink-cli / PPT Doctor 由公司助理注册。
let toolDiscovery = null;
try {
  const handlers = require('./main/ipc/tool-discovery-handlers');
  toolDiscovery = handlers.createHubToolDiscovery({ dataDir: getHubDataDir(), onChanged: tool => sendToRenderer('tool-discovery:changed', { tool }) });
  handlers.registerToolDiscoveryIpc(ipcMain, toolDiscovery);
} catch (error) { console.error('[tool-discovery] 自动发现未启动：', error.message); }
// 定位中心（2026-11-20，HUB-H 第一期）：各 CLI 唯一的查找入口。启动时先给上次的结论（peek），1.5 秒后在后台首检一次；
// 取消后台定时 recheck/poll，改为打开设置页、建会话失败、CLI 指纹变化或安装完成时按需查；结论变了推 harness:changed。CodeAgent 手动选的路径两边同步。
try {
  const harness = require('./core/harness-locator');
  const KIND = { dsh: 'deepseek-acp', antigravity: 'gemini' };
  const locator = harness.configure({ dataDir: getHubDataDir(), enabled: id => id === 'node' || require('./core/distribution').kindAllowed(KIND[id] || id) });
  locator.onManual = (id, file) => {
    if (id !== 'codeagent' || !toolDiscovery) return;
    try { toolDiscovery.store.setChoice('codeagent', file); require('./core/codeagent-config').setDiscoveredCommand(file || ''); } catch (_) {}
  };
  require('./main/ipc/harness-locator-handlers').registerHarnessLocatorIpc(ipcMain, { locator, send: sendToRenderer, installTool: harness.installTool, portDiagnosis: () => fallbackMessage(hookBinding) });
  // CodeAgent 检测有了结论（全新实例启动后第一次读完注册表、或装上 / 卸掉）：清掉接口路线的探测缓存，
  // 推 feature-agents:changed，让已打开的设置页和各功能「⚙」入口按实际路线刷新（不再停在启动时的旧标签）。
  locator.onChange(id => {
    if (id !== 'codeagent') return;
    try { require('./core/feature-runtime').configure({}); } catch (_) {}
    sendToRenderer('feature-agents:changed', { detected: true });
  });
  afterStartupProceed(() => { try { locator.start(); } catch (error) { console.error('[harness-locator] 定位中心未启动：', error.message); } });
} catch (error) { console.error('[harness-locator] 定位中心未启动：', error.message); }
// CodeAgent 一键安装 / 升级（2026-11-16）：没装或太旧时，界面上的「一键安装 / 一键升级」都走这里。
try { require('./main/ipc/codeagent-install-handlers').registerCodeAgentInstallIpc(ipcMain, { dataDir: getHubDataDir(), toolDiscovery, send: sendToRenderer }); }
catch (error) { console.error('[codeagent-install] 一键安装未启动：', error.message); }
try {
  if (require('./core/company-assistant/gate').companyAssistantEnabled()) {
    const { CompanyAssistant } = require('./core/company-assistant/service');
    let assistantMeta = meta => meta;
    const live = new (require('./core/hub-assistant/live-history').LiveHistory)();
    const loadMeta = id => {
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) return null;
      const saved = require('./core/session-store').loadSessionFile(id, { strict: true });
      return saved ? { ...saved, id: saved.hubId || id } : null;
    };
    // 本机 Outlook 全历史邮件只读检索（2026-12-10）：门面只查几条安装路径；检索服务第一次查邮件才加载，不常驻进程。
    const outlookMailGate = require('./core/outlook-mail/gate').createOutlookMailGate({ dataDir: getHubDataDir(), serviceDeps: {
      // 首次查邮件的一次授权：用户让 AI 查邮件时才弹，默认按钮为「不允许」，允许后永久生效。
      confirm: async ({ title, detail }) => {
        const r = await askHubDecision({ type: 'question', buttons: ['允许', '不允许'], defaultId: 1, cancelId: 1, title: 'AI HUB', message: title, detail }, mainWindow);
        return r.response === 0;
      },
      // 只给隔离端到端测试：换上假 Outlook（测试环境没有真实 Outlook）；生产实例和普通启动不会走到这里。
      ...(HIDDEN_E2E_DATA_DIR_SAFE && process.env.CLAUDE_HUB_OUTLOOK_FAKE === '1' ? { adapter: require('./tests/fixtures/fake-outlook').createFakeOutlook() } : {}) } });
    companyAssistantService = new CompanyAssistant({
      yearNotes: { get ready() { return sessionSearchService.isReady(); }, refresh: () => sessionSearchService.refresh(buildSessionSearchSnapshot(), { immediate: true }), read: request => sessionSearchService.yearNotes(request) },
      getAvatarService: () => avatarService,
      outlookMailGate: () => outlookMailGate,
      downloadsDir: () => isIsolatedHub() ? path.join(getHubDataDir(), 'downloads') : app.getPath('downloads'),
      getMeetingAskAside: () => askAsideService,
      runtime: require('./core/interface-first').loadRuntime, // 接口优先的纯文字任务（如待回复复核）用本机公司模型接口
      // 提醒定级：「想看再看」的提醒不弹出来，也就不占每小时弹出条数（core/notice-level.js）
      isQuietNotice: (notice) => optionalFeatures.get('assistant') === true && require('./core/notice-level').isQuietNotice(notice, hubPetController?.getSettings?.()),
      // 功能运行时（接口 / 工具循环 / 兜底链，core/feature-runtime）：会议理解、简报等接口化功能经它调模型；模块不在时走原路径。
      getFeatureRuntime: () => { try { return require('./core/feature-runtime'); } catch { return null; } },
      // 按电脑配置分档（2026-12-04）：轻载不预开、标准预开空闲 1 分钟回收；高配 null = 原来的 5 分钟。
      getPrewarmTtlMs: () => currentTierPolicy().assistantPrewarmTtlMs ?? null,
      // 简报道会话答完即关；本人正选中看着的先不关，离开后再关（2026-12-10）。
      isSessionViewed: id => !!id && sessionManager.focusedSessionId === id,
      // 包1#B：答完留着的会话空闲回收前问界面哪些正在看（窗口可见、在主栏或任一分屏栏当前显示；切到助理页、收托盘都算不在看）。
      sessionsShown: async ids => {
        if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return [];
        const ask = mainWindow.webContents.executeJavaScript(`(${JSON.stringify(ids.map(String))}).filter(id => { try { return !!window.__hubSessionShown?.(id); } catch { return false; } })`, false);
        let timer; // 界面卡住时 5 秒内按不在看处理，不让清扫挂起
        try { return await Promise.race([ask, new Promise(resolve => { timer = setTimeout(() => resolve([]), 5000); })]); } finally { clearTimeout(timer); }
      },
      toolDiscovery,
      // PPT 工作目录跟随 Hub 工作根：只有生产实例注入，测试与隔离实例不读本机真实设置。
      pptHubRoots: () => require('./core/company-assistant/ppt-work-dir').liveHubRoots(),
      assertTeamAccess: () => teamAccess.assert(),
      dataDir: getHubDataDir(),
      noTimer: process.env.CLAUDE_HUB_ASSISTANT_TIMER === '0',
      // 只给隔离端到端测试：助理时钟加速（「起始时间|倍速|定时间隔毫秒」），用来跑「一天下来」的后台行为；生产实例不生效。
      ...(HIDDEN_E2E_DATA_DIR_SAFE && process.env.CLAUDE_HUB_E2E_ASSISTANT_CLOCK ? (() => {
        const [start, speed, tick] = String(process.env.CLAUDE_HUB_E2E_ASSISTANT_CLOCK).split('|'), t0 = Date.now(), s0 = Date.parse(start), k = Number(speed) || 1;
        return Number.isFinite(s0) ? { now: () => s0 + (Date.now() - t0) * k, tickMs: Number(tick) || 60000 } : {};
      })() : {}),
      isPetEnabled: () => hubPetController?.isActive() === true,
      isPetMcpEnabled: () => hubPetController?.getSettings().enabled === true,
      createSession: (kind, opts) => sessionOperations.createSession({ kind, opts }),
      closeSession: id => require('./core/company-ai-tasks').closeOwnedSession(sessionManager, id),
      renameSession: (id, title) => { const updated = sessionManager.updateSessionMeta(id, { title }); if (updated) { sessionStore.markDirty(id, updated); sendToRenderer('session-updated', { session: updated }); } },
      // options.attachments：会议卡片会话随消息附的截图（core/company-assistant/meeting.js slideDelivery）。带图时卡片改回终端不自动重发原文
      // （原文说了附图，终端收不到图），由会议自己等改建完成后发不带图的版本。
      // options.shouldSubmit：助理那一问被停止后不再写进会话（发送层等就绪之后、写入和回车之前都会问）。
      sendPrompt: (sessionId, text, clientSubmissionId, options) => promptOperations.submitPrompt(null, { sessionId, text, clientSubmissionId, waitForCliReady: true,
        ...(typeof options?.shouldSubmit === 'function' ? { shouldSubmit: options.shouldSubmit } : {}),
        ...(Array.isArray(options?.attachments) && options.attachments.length ? { attachments: options.attachments, noServeFallbackRetry: true } : {}) }),
      waitServeFallback: id => (sessionManager.serveFallbackPending?.(id) ? sessionManager.waitServeFallback(id).catch(() => false) : Promise.resolve(true)),
      // 会议卡片会话附图被 serve 拒收、已去图重发（core/codeagent-serve-session.js images-rejected）的时刻。
      imagesDroppedAt: id => sessionManager.getNativeSession?.(id)?.imagesDroppedAt || 0,
      // 卡片方式的会议 / 助理会话（每会话专用 serve）不报原生记录位置：按原生会话号补上（core/codeagent-serve-transcript.js），
      // Hub 重启或会话休眠后仍能从盘上读到已落盘的回复和接口报错，计量照旧按记录读。
      getSession: id => assistantMeta(sessionManager.getSession(id)),
      getSessionMetadata: id => assistantMeta(loadMeta(id)),
      resumeSession: async id => { const meta = require('./core/session-store').loadSessionFile(id, { strict: true }); return meta ? resumeSession({ ...meta, hubId: id }) : null; },
      // 「重开助理会话」走 Hub 现有的重启（休眠 → 按原会话恢复），恢复时重新经过 extraMcpProvider 挂会话工具。
      restartSession: id => sessionOperations.restartSession(id),
      // 只给隔离端到端测试：推迟会话工具接口开始监听，复现「会话先于接口建好」。
      ...(process.env.CLAUDE_HUB_E2E === '1' && process.env.CLAUDE_HUB_DATA_DIR && Number(process.env.CLAUDE_HUB_E2E_ASSISTANT_TOOLS_DELAY_MS) > 0
        ? { toolsStartDelayMs: Number(process.env.CLAUDE_HUB_E2E_ASSISTANT_TOOLS_DELAY_MS) } : {}),
      // 只给隔离端到端测试：会议室组件换成测试夹具进程；打包版、非隔离数据目录一律不生效（见 room-e2e-command.js）。
      ...require('./core/company-assistant/room-e2e-command').e2eRoomOverrides(process.env, {
        packaged: HUB_IS_PACKAGED, hiddenE2E: HIDDEN_E2E_WINDOW_REQUESTED, isolatedDataDir: HIDDEN_E2E_DATA_DIR_SAFE, log: m => console.warn(m) }),
      isAgentTurnActive: id => sessionManager.isAgentTurnActive(id),
      // 助理会话的 CodeAgent 进程退出了，这一问立刻报失败（审计 A3-17，以前要空等 12–24 分钟）。
      isSessionProcessAlive: id => sessionProcessAlive(id),
      // CodeAgent 的原生记录是 Claude 格式，按 Claude 读最终回答；会议伴侣也可能开在 Codex 上（2026-11-08），按 Codex 读。
      readFinals: meta => require('./core/feature-agent-finals').read(meta, sessionManager, live),
      // 自动档跟随个人账号明确保存且仍在清单内的默认模型；未配置时沿用会议评测排序。
      // 会议页每 2.5 秒问一次：只取 CodeAgent 配置目录（不扫 PATH 找命令），账号默认模型每次读。
      meetingDefaultEngine: () => {
        const personalDir = require('./core/codeagent-config').resolveCodeAgentConfigDir(process.env).configDir;
        return require('./core/company-assistant/meeting-engine').accountDefault({ dataDir: getHubDataDir(), personalDir });
      },
      // 会议伴侣能用的终端和模型（core/company-assistant/meeting-engine.js）：装了才列；公司版的 Claude Code / Codex 要设成「公司模型」才算接上。
      meetingTerminals: () => {
        const setup = require('./core/community-setup'), cfg = getHubConfig(), proxy = require('./core/company-model-proxy');
        // 走部门 API key（上游是网关）时列网关模型，不列公司模型（2026-11-26：以前一律列公司模型，选了也不是实际走的线路）。
        // 启动中心选的是自有接口 / 自有 API 账号时也列（2026-11-27：自有 API 用户和 CodeAgent 用户同样能选会议引擎），会话照启动中心的线路起。
        let raw = {};
        try { raw = require('./core/hub-config').readConfigJsonForUpdate(); } catch { raw = {}; }
        const ownList = kind => {
          const p = raw.providers?.[kind] || {};
          if (p.backend !== 'api') return null;
          const profile = p.selected_api_profile && (p.api_profiles || []).find(x => x.id === p.selected_api_profile);
          if (profile) return [{ id: profile.model || '', via: 'api', label: `自有 API · ${profile.label || profile.id} · ${profile.model || '默认模型'}` }];
          return p.base_url ? [{ id: p.model || '', via: 'own', label: `自有接口 · ${p.model || '接口默认模型'}` }] : null;
        };
        const viaConfig = (kind, backend, upstream) => cfg.companyCli === true ? (backend === 'proxy' ? (upstream === 'gateway'
          ? proxy.gatewayModelIds(getHubDataDir()).map(id => ({ id, via: 'gateway', label: `部门 API key · ${id}` })) : proxy.MODELS.map(m => ({ id: m.id, via: 'company', label: m.label }))) : ownList(kind)) : [{ id: '', via: 'local', label: '' }];
        const has = id => { try { return !!setup.findCommand(id); } catch { return false; } };
        return { codeagent: has('codeagent'), claude: has('claude') ? viaConfig('claude', cfg.claudeBackend, cfg.claudeUpstream) : null, codex: has('codex') ? viaConfig('codex', cfg.codexBackend, cfg.codexUpstream) : null };
      },
      nodeExecutable: process.execPath,
      onChanged: () => { sendToRenderer('company-assistant:changed', {}); avatarService?.onAuthChanged(); },
      onMeetingChanged: (detail = {}) => { sendToRenderer('company-assistant:meeting-changed', detail); },
      // 手机对话（2026-10-18，core/company-assistant/phone.js 与 hub-tools.js）：助理用这些看会话、推进会话、卡住时替用户按键。
      getAllSessions: () => sessionManager.getAllSessions(),
      getMeetings: () => meetingManager.getAllMeetings(),
      getMeetingRuntime: readMeetingOverviewRuntime,
      listKnownSessions: () => lastPersistedSessions.map(meta => ({ ...meta, id: meta.hubId || meta.id })),
      runningOverview: options => runningOverview?.get(options) || null,
      readTerminalScreen: id => {
        const entry = sessionManager.sessions?.get?.(id);
        const text = sessionManager.getSessionBuffer(id);
        if (text == null) return null;
        return { text, cols: Number(entry?.pty?.cols) || 120, rows: Number(entry?.pty?.rows) || 30, outputChars: entry?.outputChars };
      },
      sessionKeys: (id, data) => {
        if (!sessionManager.getSession(id)) throw new Error('会话未打开');
        if (sessionManager.getNativeSession?.(id) || sessionManager.getNativeClaude?.(id)) throw new Error('原生会话不支持终端按键');
        sessionManager.writeToSession(id, data);
      },
      // 与电脑上的停止键同一规则（renderer/pty-interrupt.js）：终端会话按 Esc。
      interruptSession: async id => {
        const session = sessionManager.getSession(id);
        if (!session) throw new Error('会话未打开');
        const native = sessionManager.getNativeSession?.(id) || sessionManager.getNativeCodex?.(id);
        if (native?.interrupt) { await native.interrupt(); return; }
        if (require('./core/ai-kinds').isCodeAgentKind(session.kind)) {
          const stopped = await require('./core/group-chat-watcher').codeAgentInputAction(id, 'stop');
          if (!stopped.ok) throw new Error(stopped.message);
          return stopped;
        }
        sessionManager.writeToSession(id, sessionManager.getNativeClaude?.(id) ? '\u0003' : '\x1b');
      },
      // 电脑前有没有人：键盘鼠标多少秒没动（「其他会话卡住」只在人不在电脑前时推到手机）。
      systemIdleSeconds: () => require('electron').powerMonitor.getSystemIdleTime(),
      // 会议体检后台只读采集（core/company-assistant/meeting-health.js）：复用底栏整机 CPU 采样器与 sessionManager 进程归因。
      getAppMetrics: () => app.getAppMetrics(),
      getCpuUtility: () => sharedCpuUtility,
      inspectSessionProcess: id => sessionManager.inspectSessionProcess(id),
      // 会议室组件（77MB）第一次用时才下载：走 Electron 的网络栈，系统代理/PAC 才生效
      // （Node 内置 fetch 不读代理，公司网络里直连 GitHub 会 10 秒后失败；2026-09-23 实测）。
      roomFetch: (...args) => net.fetch(...args),
    });
    // 提醒总线上的每条提醒往哪走（main/assistant-notice-router.js）：窗口里的轻提示、助理页留存、右下角小卡。
    // 提醒定级（2026-12-11 少打扰第三步，core/notice-level.js）：「想看再看」的（今日简报已生成、下班小结、发文上新、节假日倒计时、
    // 晚走关怀）默认只留在助理页——记进今天栏、亮未读点，不出窗口内轻提示、不弹右下角小卡；设置里选了「这类也弹出来」时照旧。
    // 助理关着、定级或设置读不到、助理页没留住时一律照常提醒。
    // 点小卡去哪也在那边定：考勤提醒去考勤页（2026-12-08 考勤打磨 r1），团队来信去社区「我的团队」（2026-11-30 RSI），其余去助理页。
    const assistantNoticeRouter = require('./main/assistant-notice-router').createAssistantNoticeRouter({
      petSettings: () => hubPetController?.getSettings?.(),
      assistantOn: () => optionalFeatures.get('assistant') === true,
      keep: notice => { if (!companyAssistantService) throw new Error('助理服务还没起来'); companyAssistantService.keepNotice(notice); },
      toRenderer: payload => sendToRenderer('company-assistant:notice', payload),
      // Hub 在前台：助理页已有轻提示和未读点，不再弹桌面小卡（紧急的照弹）。
      skipCardInForeground: notice => skipDesktopCardInForeground(notice),
      showCard: payload => desktopNotificationController?.show(payload),
    });
    require('./core/company-assistant/notice-bus').noticeBus().on('notice', assistantNoticeRouter);
    // WeLink 命令行续期时先请员工助手代办免密登录（auth-keeper.renewViaWeclaw）；没装员工助手不发请求。
    companyAssistantService.weclaw = companyWeclawFetch();
    // 关着冷启动时先记为暂停；实际拉起工具、会议室守护与助理轮询延后到多开切换确认继续启动后（#2968 P1-2），
    // 避免选「切过去」前把旧实例在跑的助理对话误标为重启中断或覆盖共享工具连接。
    if (!optionalFeatures.get('assistant')) companyAssistantService.paused = true;
    afterStartupProceed(() => {
    companyAssistantService.startTools();
    // 会议室可在「可选功能」里关（默认开，2026-11-19）：关着时不轮询、不拉起会议室组件。
    companyAssistantService.rooms.setEnabled(optionalFeatures.get('rooms'));
    companyAssistantService.rooms.start();
    // start 失败（例如磁盘满）不能连带让下面的 IPC 注册落空，否则助理、会议、会议室、PPT 页全部不可用。
    if (optionalFeatures.get('assistant')) { try { companyAssistantService.start(); } catch (error) { console.error('[company-assistant] 启动出错，继续注册接口：', error && error.message); } }
    else companyAssistantService.paused = true; // 关着冷启动：预开、起会话按关着守住（R66 审查 P2-1）
    });
    const bridgeMcpPlan = sessionManager.extraMcpProvider;
    // WeLink 私聊助理：系统睡眠唤醒、锁屏解锁时立即重连（睡过觉的长连接多半已断，不等 5 分钟收包超时）。没绑定或没开时 wake 什么都不做。
    // powerMonitor 要在 app ready 之后才能用；挂监听出错也不能影响后面的助理接口注册。
    afterStartupProceed(() => {
      try { for (const event of ['resume', 'unlock-screen']) powerMonitor.on(event, () => { try { companyAssistantService?.bot?.wake?.(event); } catch (error) { console.warn('[welink-bot] wake:', error && error.message); } }); }
      catch (error) { console.warn('[welink-bot] powerMonitor 监听没挂上：', error && error.message); }
      // 到点提醒（含每日提醒）：醒来、解锁时按当前时间补查一次——长定时器在睡眠期间不准。常驻监听，桌宠关着也照样补。
      try { for (const event of ['resume', 'unlock-screen']) powerMonitor.on(event, () => { try { companyAssistantService?.petReminders?.recheck?.(); } catch (error) { console.warn('[pet-reminder] recheck:', error && error.message); } }); }
      catch (error) { console.warn('[pet-reminder] powerMonitor 监听没挂上：', error && error.message); }
    }).catch(() => {});
    sessionManager.setExtraMcpProvider(request => companyAssistantService.sessionPlan(request)
      || companyAssistantService.tools.outlookSessionPlan(request, companyAssistantService.tools.petSessionPlan(request, bridgeMcpPlan ? bridgeMcpPlan(request) : null)));
    require('./main/ipc/company-assistant-handlers').registerCompanyAssistantIpc(ipcMain, companyAssistantService, { fromMainWindowFrame, sendToRenderer });
    // 会议「全天伴侣」（2026-12-21）：开关开着才检测云会议，在会中才起隐藏录音窗口；开关状态存在助理数据目录。
    try {
      const { createCompanionWindowFactory, firstScreenSource } = require('./main/meeting-companion-window');
      let companionSources = null; // 第一次录音时才建（不开会不扫临时目录）
      companyAssistantService.companion = require('./core/company-assistant/companion/recorder').createCompanionRecorder({
        settingsFile: path.join(companyAssistantService.dir, 'meeting-companion.json'),
        root: () => companyAssistantService.meetings.root,
        openWindow: createCompanionWindowFactory({ BrowserWindow, ipcMain, screenSourceId: () => firstScreenSource(companionSources ||= require('./core/company-assistant/desktop-sources').createDesktopSourcesReader())() }),
      });
      // 等 Electron 就绪、且多开时用户选了「继续启动」才开始（不在提示弹出前去动另一个 HUB-H 正在录的文件）。
      afterStartupProceed(() => companyAssistantService.companion.init().catch(error => console.warn('[全天伴侣] 启动失败：', error && error.message)));
      app.once('will-quit', () => { try { companyAssistantService.companion?.dispose(); } catch { /* 退出时尽力收尾 */ } });
    } catch (error) { console.warn('[全天伴侣] 未启用：', error && error.message); }
  }
} catch (error) { console.error('[company-assistant] 公司助理未启动：', error.message); }
try {
  const enabled = require('./core/distribution').target === 'company' || !!companyAssistantService;
  const blackboard = enabled ? (companyAssistantService?.blackboard || require('./core/company-assistant/welink-blackboard').sharedBlackboard()) : null;
  const registration = require('./main/ipc/welink-blackboard-handlers').registerWelinkBlackboardIpc(ipcMain, { getService: () => companyAssistantService, blackboard, enabled, sendToRenderer });
  app.on('will-quit', () => registration.dispose());
} catch (error) { console.error('[welink-blackboard] 工作台未启动：', error.message); }
if (require('./core/company-ai-policy').companyOnly()) {
  const live = new (require('./core/hub-assistant/live-history').LiveHistory)();
  companyAiTasks = new (require('./core/company-ai-tasks').CompanyAiTasks)({
    dataDir:getHubDataDir(),
    createSession:(kind,opts)=>sessionOperations.createSession({kind,opts}),
    sendPrompt:(sessionId,text,clientSubmissionId)=>promptOperations.submitPrompt(null,{sessionId,text,clientSubmissionId,waitForCliReady:true}),
    lastFinal:id=>{
      const meta=sessionManager.getSession(id)||require('./core/session-store').loadSessionFile(id,{strict:true});
      return meta ? require('./core/feature-agent-finals').read({...meta,id},sessionManager,live).at(-1) || null : null;
    },
    getSession:id=>sessionManager.getSession(id),
    readTerminalScreen:id=>({text:sessionManager.getSessionBuffer(id)||''}),
    closeSession:id=>require('./core/company-ai-tasks').closeOwnedSession(sessionManager,id),
    onChanged:state=>sendToRenderer('company-ai:changed',state),
    // 接口优先（core/interface-first.js）：地基运行时在就先走本机公司模型接口，降级时记一行原因
    runtime:require('./core/interface-first').loadRuntime,
    onFallback:note=>console.warn('[company-ai] '+note.label+'：'+note.text),
  });
  const earlierPlan=sessionManager.extraMcpProvider;
  sessionManager.setExtraMcpProvider(request=>companyAiTasks.sessionPlan(request)||(earlierPlan?earlierPlan(request):null));
}
// AI 网页会话（2026-10-25）：启动中心「AI 网页」打开各家官网，主区原生内嵌，侧栏「网页」分组。设计见 main/web-sessions.js。
let webSessions = null;
let webSessionsProxyGetter = () => require('./core/hub-browser-routing').policy(getHubConfig().proxy);
try {
  const electron = require('electron');
  webSessions = require('./main/web-sessions').createWebSessions({
    dataDir: getHubDataDir(), getWindow: () => mainWindow,
    // 按电脑配置分档（2026-12-04）：轻载 / 标准档闲置 30 分钟挂起、非前台页 10 秒探测；高配 = 原来的 5 小时 / 2 秒。
    getIdleMs: () => currentTierPolicy().webIdleMs || 0,
    getBackgroundProbeMs: () => currentTierPolicy().webBackgroundProbeMs || 0,
    WebContentsView: electron.WebContentsView, BrowserWindow, session: electron.session, shell, Menu, clipboard, app,
    createDock: require('./main/web-dock').createWebDock,
    getProxy: () => webSessionsProxyGetter(),
    // 圆桌自动放行的点击额度：和其他放行入口共用一份，各版本都带；去掉这一行圆桌就只提示手动放行。
    gateBudget: require('./core/click-budget').sharedBudget,
    onChanged: state => sendToRenderer('web-sessions:changed', state),
  });
  require('./main/web-sessions').registerWebSessionsIpc(ipcMain, { web: webSessions, getWindow: () => mainWindow });
} catch (error) { console.error('[web-sessions] AI 网页未启动：', error.message); }
// 网页圆桌（2026-10-28）：用「AI 网页」里登录好的网页同题提问、互评、队长汇总。设计见 main/web-page-agent.js。
let webRoundtable = null;
if (webSessions) {
  try {
    webRoundtable = require('./main/web-page-agent').createWebRoundtable({
      dataDir: getHubDataDir(), web: webSessions,
      onChanged: state => sendToRenderer('web-roundtable:changed', state),
    });
    require('./main/web-page-agent').registerWebRoundtableIpc(ipcMain, { roundtable: webRoundtable, getWindow: () => mainWindow });
  } catch (error) { console.error('[web-roundtable] 网页圆桌未启动：', error.message); }
}
let companyWebAi = null;
// 被「外部模型管控 / 不在可信仓」拦下时，沿用本人在主页开过 CodeAgent 的公司代码仓库作启动目录（core/avatar/trusted-cwd.js）；分身和蒸馏共用。
const trustedCwdSessions = () => [...sessionManager.getAllSessions(), ...(() => { try { return lastPersistedSessions; } catch { return []; } })()];
const findTrustedAgentCwd = () => require('./core/avatar/trusted-cwd').findTrustedCwd(trustedCwdSessions());
// 蒸馏用异步版本：逐个目录异步查 git、每个查询限时，不阻塞主进程；候选与判定同上。
const findTrustedAgentCwdAsync = () => require('./core/avatar/trusted-cwd').findTrustedCwdAsync(trustedCwdSessions());
// 分身 Beta（接替「替身」，2026-11-19 起公开版也带）：每个分身一个常驻 CodeAgent 会话，提醒和起草，本人点了才发；数据只在本机。
try {
  if (companyAssistantService) {
    const avatarIpc = require('./main/ipc/avatar-handlers');
    const avatarHistory = new (require('./core/hub-assistant/live-history').LiveHistory)();
    avatarService = new (require('./core/avatar/fleet').FleetService)({
      getIdleMs: () => currentTierPolicy().avatarIdleMs || 0,
      // 分身起草默认走公司模型接口 / 只读工具循环（core/feature-runtime）；模块不在时照旧用分身会话。
      getFeatureRuntime: () => { try { return require('./core/feature-runtime'); } catch { return null; } },
      isViewing: id => { try { return (sessionManager.getFocusedSessionState?.().id || sessionManager.focusedSessionId) === id; } catch { return false; } },
      dataDir: getHubDataDir(), getAssistant: () => new Proxy(companyAssistantService, { get(target, key) { const value = target[key]; return key === 'welink' ? (args, opts = {}) => target.welink(args, { ...opts, caller: 'avatar' }) : typeof value === 'function' ? value.bind(target) : value; } }), runAi: runCompanyAi,
      createSession: (kind, opts) => sessionOperations.createSession({ kind, opts }),
      sendPrompt: (sessionId, text, clientSubmissionId) => promptOperations.submitPrompt(null, { sessionId, text, clientSubmissionId, waitForCliReady: true }),
      lastFinal: id => { const meta = sessionManager.getSession(id); return meta ? require('./core/feature-agent-finals').read({ ...meta, id }, sessionManager, avatarHistory).at(-1) || null : null; },
      readTerminalScreen: id => ({ text: sessionManager.getSessionBuffer(id) || '' }),
      screenError: id => codeagentScreenErrors.get(id) || null,
      findTrustedCwd: findTrustedAgentCwd,
      getSession: id => sessionManager.getSession(id),
      closeSession: id => require('./core/company-ai-tasks').closeOwnedSession(sessionManager, id),
      listBackends: () => avatarIpc.listAvatarBackends({ dataDir: getHubDataDir(), sessionManager }),
      onChanged: () => sendToRenderer('avatar:changed', {}),
    });
    // 没有分身时不启动 30 秒巡检定时器；用户首次新建分身时由 saveFleet 自动拉起。
    afterStartupProceed(() => { try { if (avatarService?.hasPersistedAvatars()) avatarService.start(); } catch (error) { console.error('[avatar] start failed:', error.message); } });
    const earlierAvatarPlan = sessionManager.extraMcpProvider;
    sessionManager.setExtraMcpProvider(request => (request?.opts?.purpose === 'avatar-agent' ? {} : earlierAvatarPlan ? earlierAvatarPlan(request) : null));
  }
  require('./main/ipc/avatar-handlers').registerAvatarIpc(ipcMain, () => avatarService, { dialog: require('electron').dialog, getWindow: () => mainWindow, fromMainWindowFrame });
} catch (error) { console.error('[avatar] 分身未启动：', error.message); }
// 蒸馏自己（2026-11-28）：分身页一键把本人 WeLink 消息蒸馏成本机画像，本人勾选后供助理、分身、桌宠、社区、PPT 使用。
let selfDistillService = null;
try {
  selfDistillService = require('./main/self-distill-service').createSelfDistillService({ dataDir: getHubDataDir(), getAssistant: () => companyAssistantService, sendToRenderer,
    interfaceRuntime: require('./core/interface-first').loadRuntime, findTrustedCwd: findTrustedAgentCwdAsync }); // 蒸馏先走本机公司模型接口
  selfDistillService.registerIpc(ipcMain);
  // 画像保存、开关、删除后桌宠立即换话，不等 5 分钟缓存过期。
  require('./main/self-distill-service').onChanged(() => { try { hubPetController?.selfLikeChanged?.(); } catch { /* 桌宠没开 */ } });
} catch (error) { console.error('[self-distill] 蒸馏自己未启动：', error.message); }
// 员工助手 Beta（2026-11-26）：一键把 HUB-H 公司模型接进员工助手（WeClaw Desktop），端口变了自动重写配置。只在公司版、Windows 上有。
let weclawLinkService = null;
try {
  if (process.platform === 'win32') {
    require('./core/weclaw-link').setInstallCacheDir(getHubDataDir());
  }
  if (getHubConfig().companyCli === true && process.platform === 'win32') {
    const companyModelProxy = require('./core/company-model-proxy');
    weclawLinkService = new (require('./main/weclaw-link-service').WeclawLinkService)({
      dataDir: getHubDataDir(), proxy: companyProxyService,
      readEndpoint: () => companyModelProxy.readEndpoint(getHubDataDir()),
      listModels: () => companyModelProxy.companyModels(getHubDataDir()),
      // 免费模型 / API 源（C12）：没 CodeAgent 模型权限时员工助手改走它
      gatewaySource: wanted => require('./core/weclaw-link').pickGatewaySource(getHubDataDir(), wanted),
      onChanged: () => sendToRenderer('weclaw:changed', {}),
      openPath: file => require('electron').shell.openPath(file),
      openExternal: url => require('electron').shell.openExternal(url),
    });
    afterStartupProceed(() => {
      try { weclawLinkService?.start(); } catch (error) { console.error('[weclaw-link] start failed:', error.message); }
      app.on('will-quit', () => weclawLinkService?.stop());
    });
  }
  require('./main/ipc/weclaw-link-handlers').registerWeclawLinkIpc(ipcMain, () => weclawLinkService);
} catch (error) { console.error('[weclaw-link] 员工助手接入未启动：', error.message); }
// 没装员工助手时一个请求都不发；测试把站点指到本机假站点时不用（除非显式给了 AI_HUB_WECLAW_BASE）；CLAUDE_HUB_WECLAW_FETCH=0 关掉。
function companyWeclawFetch(testEnvKey) {
  if (process.env.CLAUDE_HUB_WECLAW_FETCH === '0' || process.platform !== 'win32') return null;
  if (testEnvKey && process.env[testEnvKey] && !process.env.AI_HUB_WECLAW_BASE) return null;
  // 隔离测试（自带数据目录）默认不碰本机真实的员工助手（免得真去代办 WeLink 登录）；要测就显式给 AI_HUB_WECLAW_BASE 指到替身。
  if (process.env.CLAUDE_HUB_DATA_DIR && !process.env.AI_HUB_WECLAW_BASE) return null;
  try { return require('./core/weclaw-fetch').sharedWeclawFetch({ dataDir: getHubDataDir() }); } catch { return null; }
}
// 公司版「帖子」（原「论坛」，2026-10-18；2026-11-12 加公司发文）：每天同步公司发文、稼先社区、心声社区并附 AI 摘要，数据只留在本机 Hub 数据目录。
// 只在公司版启用（core/company-forum/gate.js）。取数用 Hub 自己的隐藏浏览器窗口（main/company-forum-browser.js）。
let companyForumService = null, companyForumBrowser = null, companyForumEdge = null;
let w3LoginCenter = null, w3RoomBridge = null;
// 模型网关每日自动签到（Token 页后端，main/ascend-daily-checkin.js）：公司版才建，W3 登录成功时顺手看一眼今天签了没。
let ascendCheckinRef = null;
// 论坛、考勤、门户共用的登录体检（R60，2026-11-27）：登好、要登录时各记一行 cookie 个数与剩余有效期（不记名字和值），进一键反馈。
let companyLoginCheckInst = null;
function companyLoginCheck() { return (companyLoginCheckInst ||= require('./core/company-forum/cookie-health').createLoginCheck({ dataDir: getHubDataDir() })); }
try {
  if (require('./core/company-forum/gate').companyForumEnabled()) {
    const { CompanyForum } = require('./core/company-forum/service');
    const live = new (require('./core/hub-assistant/live-history').LiveHistory)();
    const loadMeta = id => {
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) return null;
      const saved = require('./core/session-store').loadSessionFile(id, { strict: true });
      return saved ? { ...saved, id: saved.hubId || id } : null;
    };
    companyForumBrowser = require('./main/company-forum-browser').createForumBrowser({ BrowserWindow, BaseWindow, session: require('electron').session, loginCheck: companyLoginCheck() });
    // 取数先借本机 Edge 的登录状态（无头，不弹窗）：公司电脑上三个站点都能免密自动登录，不用再手动登录（2026-11-12）。
    // CLAUDE_HUB_FORUM_EDGE=0 关掉；测试把站点指到本机假站点时默认不用，=1 才用。
    companyForumEdge = process.env.CLAUDE_HUB_FORUM_EDGE === '0' || (process.env.CLAUDE_HUB_FORUM_SITES && process.env.CLAUDE_HUB_FORUM_EDGE !== '1') ? null
      : require('./main/company-edge-browser').createEdgeBrowser({ logger: console });
    // 退出可能被会议页否决（r38a），所以不在 before-quit 里关；真正退出时 will-quit 同步收掉无头 Edge（r38b），正常收尾里还有异步 close 兜底。
    if (companyForumEdge) app.on('will-quit', () => { try { companyForumEdge.closeSync(); } catch (_) {} });
    companyForumService = new CompanyForum({
      dataDir: getHubDataDir(),
      w3Paused: () => w3LoginCenter?.isPaused(),
      // 就地登录 + 登上后自动继续（2026-12-08）：w3 登录中心在用且没登录时，帖子的登录按钮改走 w3 登录小窗。
      // 退出 w3 登录（暂停）时也走这里，由 loginAndContinue 直接说明「已退出」，不误报成 xGate 没开（审查 m6 P1-3）。
      // 「未知」（重启后还没确认过）不算没登录：先照常重读，真停在登录页时由登录中心复核出结论，不直接弹登录小窗（复审 P1-3）。
      w3NeedLogin: () => { try { const c = w3LoginCenter; return !!(c && (c.isPaused() || (c.enabled() && !['ok', 'unknown'].includes(c.status().state)))); } catch { return false; } },
      w3LoginThen: (feature, fn) => w3LoginCenter.loginAndContinue(feature, fn),
      noTimer: process.env.CLAUDE_HUB_FORUM_TIMER === '0',
      browser: companyForumBrowser,
      edgeBrowser: companyForumEdge,
      // 本机没有 Edge 或没有 Edge 用户资料时，「登录」退回原来的 Hub 登录窗口（审查 P1-1）。
      edgeReady: () => require('./main/company-attendance-edge').edgeReady(),
      weclaw: companyWeclawFetch('CLAUDE_HUB_FORUM_SITES'),
      // 公司发文上新交给提醒总线：开着桌宠时桌宠说，没开时右下角通知卡。
      publish: notice => require('./core/company-assistant/notice-bus').noticeBus().publish(notice),
      lookupEmail: () => companyAssistantService?.accountEmail?.() || '',
      // 站点域名默认取本人公司邮箱的域名：助理页已从 WeLink 账号读到并存在它的设置里。
      accountEmail: () => { try { return JSON.parse(require('fs').readFileSync(require('path').join(getHubDataDir(), 'company-assistant', 'settings.json'), 'utf8')).email || ''; } catch { return ''; } },
      createSession: (kind, opts) => sessionOperations.createSession({ kind, opts }),
      sendPrompt: (sessionId, text, clientSubmissionId) => promptOperations.submitPrompt(null, { sessionId, text, clientSubmissionId, waitForCliReady: true }),
      getSession: id => sessionManager.getSession(id),
      getSessionMetadata: loadMeta,
      resumeSession: async id => { const meta = require('./core/session-store').loadSessionFile(id, { strict: true }); return meta ? resumeSession({ ...meta, hubId: id }) : null; },
      isAgentTurnActive: id => sessionManager.isAgentTurnActive(id),
      readFinals: meta => require('./core/feature-agent-finals').read(meta, sessionManager, live),
      onChanged: () => sendToRenderer('company-forum:changed', {}),
      readTerminalScreen: id => ({ text: sessionManager.getSessionBuffer(id) || '' }),
      closeSession: id => require('./core/company-ai-tasks').closeOwnedSession(sessionManager, id),
      runtime: require('./core/interface-first').loadRuntime, // 摘要先走本机公司模型接口，不行再开整理会话
    });
    afterStartupProceed(() => { try { if (optionalFeatures.get('forum')) companyForumService?.start(); } catch (error) { console.error('[company-forum] start failed:', error.message); } });
    require('./main/ipc/company-forum-handlers').registerCompanyForumIpc(ipcMain, companyForumService, { shell, browser: companyForumBrowser });
  }
} catch (error) { console.error('[company-forum] 论坛未启动：', error.message); }
// 公司版「考勤」（2026-11-07）：每天后台读一次自己的打卡记录（最近 8 天），按日期拼成完整历史，页面算加班与 80 小时红线。
// 默认关闭（可选功能 attendance），关着时不访问考勤系统。取数先用无头 Edge（复用本机 Edge 登录状态，公司 xGate 免密在 Edge 里生效），
// Edge 用不了才退到 Hub 的隐藏窗口（2026-12-02 改；「登录」按钮也不再弹 Hub 窗口）。
let companyAttendanceService = null, companyAttendanceBrowser = null, companyAttendanceEdge = null;
try {
  if (require('./core/company-attendance/gate').companyAttendanceEnabled()) {
    const { CompanyAttendance } = require('./core/company-attendance/service');
    companyAttendanceBrowser = companyForumBrowser || require('./main/company-forum-browser').createForumBrowser({ BrowserWindow, BaseWindow, session: require('electron').session, loginCheck: companyLoginCheck() });
    companyAttendanceService = new CompanyAttendance({
      dataDir: getHubDataDir(),
      w3Paused: () => w3LoginCenter?.isPaused(),
      noTimer: process.env.CLAUDE_HUB_ATTENDANCE_TIMER === '0',
      browser: companyAttendanceBrowser,
      weclaw: companyWeclawFetch('CLAUDE_HUB_ATTENDANCE_URL'),
      edgeCapture: process.env.CLAUDE_HUB_ATTENDANCE_EDGE === '0' ? null : opts => {
        const { captureWithEdge } = require('./main/company-attendance-edge');
        const route = require('./main/w3-login-route');
        const signOut = w3LoginCenter?.signOutSignal();
        return route.routeW3({ center: w3LoginCenter, feature: 'attendance', readOnly: true,
          shared: () => w3LoginCenter.withPage({ feature: 'attendance', signal: opts.signal }, page => captureWithEdge({ ...opts, ...route.pageAsEdge(page), signal: page.signal })),
          legacy: edgeOpts => captureWithEdge({ ...opts, ...edgeOpts, signal: signOut && opts.signal ? AbortSignal.any([signOut, opts.signal]) : (signOut || opts.signal) }) });
      },
      // OD 考勤页也走无头 Edge（通用取数，收下页面全部 JSON 再按内容认）：和帖子共用一个 Edge 实例；没开帖子时用到才起。
      // 自己建的实例记在 companyAttendanceEdge 上，退出时和帖子的一样收掉（审查 P1-3：以前是匿名实例，Hub 退出时 Edge 进程和临时目录没人收）。
      edgeBrowser: process.env.CLAUDE_HUB_ATTENDANCE_EDGE === '0' ? null : (companyForumEdge || (companyAttendanceEdge = require('./main/company-edge-browser').createEdgeBrowser({ logger: console }))),
      // 本机没有 Edge 或没有 Edge 用户资料时，「登录」退回原来的 Hub 登录窗口（审查 P1-1）。
      edgeReady: () => require('./main/company-attendance-edge').edgeReady(),
      // 公司域名自动找：助理设置邮箱 → 论坛设置 → 内置默认域名 → 现场问 WeLink 账号（core/company-domain.js）。
      lookupEmail: () => companyAssistantService?.accountEmail?.() || '',
      accountEmail: () => { try { return JSON.parse(require('fs').readFileSync(require('path').join(getHubDataDir(), 'company-assistant', 'settings.json'), 'utf8')).email || ''; } catch { return ''; } },
      onChanged: () => sendToRenderer('company-attendance:changed', {}),
      // 加班红线提醒交给提醒总线：开着桌宠时桌宠说，没开时右下角通知卡（2026-11-09）。
      publish: notice => require('./core/company-assistant/notice-bus').noticeBus().publish(notice),
    });
    if (companyAttendanceEdge) app.on('will-quit', () => { try { companyAttendanceEdge.closeSync(); } catch (_) {} });
    afterStartupProceed(() => { try { if (optionalFeatures.get('attendance')) companyAttendanceService?.start(); } catch (error) { console.error('[company-attendance] start failed:', error.message); } });
  }
} catch (error) { console.error('[company-attendance] 考勤未启动：', error.message); }
require('./main/ipc/company-attendance-handlers').registerCompanyAttendanceIpc(ipcMain, () => (optionalFeatures.get('attendance') ? companyAttendanceService : null), { dataDir: getHubDataDir(), sendToRenderer });
// 「个人」页（2026-11-12）：名字自动认（WeLink 登录账号优先），等级与成就按使用量算，数据只留本机；升级和解锁成就时桌宠庆祝。
try {
  profileController = require('./main/profile-controller').createProfileController({
    ipcMain, tap: profileTap, dataDir: getHubDataDir(), sendToRenderer, transcriptTap, app,
    getAssistant: () => companyAssistantService,
    getPet: () => hubPetController,
    codeAccount: () => require('./core/codeagent-pool').readCredentials(require('./core/codeagent-config').resolveCodeAgentConfig().configDir).accountId || '',
  });
  if (require('./core/distribution').featureEnabled('hubPet')) profileController.profile.registerFeature('pet');
  afterStartupProceed(() => { try { profileController?.start(); } catch (error) { console.error('[profile] start failed:', error.message); } });
} catch (error) { console.error('[profile] 个人页未启动：', error.message); }
// w3 登录中心（2026-12-06）：右上角登录状态胶囊 + HUB-H 自己的一份持久 Edge 登录资料，门户、会议室、考勤、内源等功能共用。
// 只在公司版启用；测试钩子（屏蔽 xGate、无头登录窗）只在非生产数据目录的隔离实例里生效。
try {
  if (require('./core/distribution').target === 'company') {
    app.whenReady().then(() => require('./core/w3-login/awake-time').bind(powerMonitor)).catch(() => {});
    const { w3TestHooksEnabled } = require('./core/w3-login/test-isolation');
    const w3DataDir = getHubDataDir();
    const w3TestHooks = w3TestHooksEnabled({ dataDir: w3DataDir });
    const w3PortalUrl = () => require('./core/company-w3/service').portalUrl(require('./core/company-domain').knownW3Domain(w3DataDir).domain, w3TestHooks ? process.env : {});
    w3LoginCenter = require('./main/w3-login-center').createW3LoginCenter({
      dataDir: w3DataDir, sendToRenderer, logger: console,
      // 测试钩子（屏蔽 xGate、无头登录窗、模拟 18080 不通）只在隔离数据目录、且显式声明测试的实例里生效；生产实例一律拒绝（设计审 Codex ⑦）。
      testHooks: w3TestHooks,
      portalUrl: () => w3PortalUrl(),
      openEdgePortal: () => {
        const url = w3PortalUrl();
        const domain = require('./core/w3-login/local-callback').portalDomain(url);
        if (!domain || url !== `https://w3.${domain}/`) throw new Error('无可用的 w3 门户地址');
        return shell.openExternal('microsoft-edge:' + url);
      },
      // #2728：运行中才采到合作方邮箱时打开门户前补查回退；合作方站点解析不到时改用主域名重开一次（记成可撤销的自动回退）。
      beforeVisit: () => require('./core/company-domain').ensureW3Domain(w3DataDir),
      onUnresolved: host => require('./core/company-domain').fallbackOnUnresolved(w3DataDir, host),
      // 面板内源行：待补记数与是否正在补记（只读记账器诊断，不改口径）。
      openxPending: () => { const d = appUpdateControllerRef?.openxRecorder?.diagnostics?.(); return d ? { count: d.pendingCount, reconciling: !!d.reconciling } : null; },
      // 默认浏览器回传登录（2026-12-09）：只允许打开本次的本机回调地址——http、localhost.<当前门户的公司域>、1024–65535 端口、
      // 路径 /w3-login/<32 位十六进制>、无账号/参数/片段；别的一律不开（安全审查 P1-2）。
      // 隔离测试钩子（仅 w3TestHooks 且显式指定 headless-edge / headless-chrome 时生效，生产实例 100% 走 shell.openExternal）：
      // 用全新空白临时资料目录无头拉起真实系统浏览器完成回调，零弹窗抢焦点、零读取用户日常浏览器 Cookie。
      openExternal: url => {
        const L2 = require('./core/w3-login/local-callback');
        if (!L2.isCallbackUrl(url, L2.portalDomain(w3PortalUrl()))) return Promise.reject(new Error('not a w3 callback url'));
        const testBrowser = w3TestHooks ? String(process.env.AI_HUB_W3_TEST_BROWSER_MODE || '').trim() : '';
        if (testBrowser === 'headless-edge' || testBrowser === 'headless-chrome') {
          const candidates = testBrowser === 'headless-chrome'
            ? ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe']
            : ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'];
          const exe = candidates.find(p => fs.existsSync(p));
          if (!exe) return Promise.reject(new Error('test headless browser not found'));
          const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-w3-cb-'));
          const proxyArgs = process.argv.filter(a => typeof a === 'string' && (/^--proxy-server=/.test(a) || /^--proxy-bypass-list=/.test(a)));
          const child = spawn(exe, [`--user-data-dir=${prof}`, '--headless=new', '--no-first-run', '--no-default-browser-check', ...proxyArgs, url], { stdio: 'ignore', windowsHide: true });
          let cleaned = false;
          const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            clearTimeout(timer);
            try {
              if (child.pid && child.exitCode === null) {
                require('child_process').execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
              }
            } catch {}
            setTimeout(() => { try { fs.rmSync(prof, { recursive: true, force: true }); } catch {} }, 600).unref?.();
          };
          const timer = setTimeout(cleanup, 35000);
          timer.unref?.();
          child.once('exit', cleanup);
          w3LoginCenter?.once?.('login-ok', cleanup);
          w3LoginCenter?.once?.('login-failed', cleanup);
          w3LoginCenter?.once?.('logout', cleanup);
          app.once('will-quit', cleanup);
          return Promise.resolve();
        }
        return shell.openExternal(url);
      },
    });
    // #1092：合作方员工的 w3 站点解析不到时自动回退主域名（只查 DNS，后台不等结果）；门户、登录都跟着走。
    afterStartupProceed(() => require('./core/company-domain').ensureW3Domain(w3DataDir).catch(() => {}));
    w3LoginCenter.on('login-ok', () => {
      try { require('./main/openx-credential').sharedCredential().resetCooldown(); } catch { /* 无内源 */ }
      try {
        const rec = appUpdateControllerRef?.openxRecorder;
        if (rec && (rec.diagnostics?.().pendingCount || 0) > 0) { rec.resetEdgeCooldown?.(); void rec.resumePending({ delayMs: 0, acquire: true }); }
      } catch { /* 下一轮定时会再补 */ }
      try { communityServiceRef?.cloudDocsTransport?.resetCooldown?.(); } catch { /* 社区未启 */ }
    });
    w3LoginCenter.on('logout', () => communityServiceRef?.cloudDocsTransport?.clearCache());
    // 只在签到调度已经建了时（本机有免费 key）才看一眼，不为此加载或新建调度。
    w3LoginCenter.on('login-ok', () => { try { ascendCheckinRef?.nudge('w3-login-ok'); } catch { /* 下一拍再看 */ } });
    // 帖子（2026-12-08）：上次有站点因没登录没读到时，w3 登好后自动重读这些站；挂在登录中心旁边，不随门户开关失效（审查 m6 P1-2）。
    w3LoginCenter.on('login-ok', () => {
      try {
        if (!optionalFeatures.get('forum') || !companyForumService) return;
        const sites = (companyForumService.latest()?.sites || []).filter(x => x.needsLogin && companyForumService.logins?.[x.id] !== 'waiting').map(x => x.id);
        if (sites.length) void companyForumService.sync({ sites, reason: 'w3-login-ok' }).catch(() => {});
      } catch { /* 下一轮定时会再读 */ }
    });
    w3LoginCenter.registerIpc(ipcMain);
    if (companyAssistantService?.rooms) {
      const center = w3LoginCenter, rooms = companyAssistantService.rooms;
      const bridge = require('./main/w3-room-bridge').createRoomBridge({ center, rooms, dataDir: getHubDataDir() });
      w3RoomBridge = bridge;
      rooms.setW3({ status: () => center.status(), login: () => center.login(), reportNeedLogin: f => center.reportNeedLogin(f), writeFlag: () => bridge.write(), releaseIdle: center.releaseIdle });
      center.on('login-ok', () => { try { rooms.wakeTimer(); void rooms.tick().catch(() => {}); } catch { /* 下一拍再看 */ } });
      center.on('login-failed', () => rooms.w3LoginFailed());
      center.on('logout', () => rooms.cancelW3Retry());
      afterStartupProceed(() => { try { bridge.start(); } catch (error) { console.error('[w3-room-bridge] start failed:', error.message); } });
    }
    require('./main/w3-login-route').setCenter(w3LoginCenter);
    require('./main/openx-credential').setW3Center(w3LoginCenter);
    afterStartupProceed(() => { try { w3LoginCenter?.start(); } catch (error) { console.error('[w3-login] start failed:', error.message); } });
  }
} catch (error) { console.error('[w3-login] 登录中心未启动：', error.message); }
// w3 只读取数（2026-12-08）：给普通 Claude / CodeAgent / Codex 会话挂只读 MCP w3_reader，Agent 给公司内网地址，
// Hub 先走员工助手、再借 w3 登录中心读回标题和正文（core/w3-reader/service.js）；不挂给联动、群聊、分身等特殊会话。
let w3Reader = null;
try {
  if (require('./core/w3-reader/gate').w3ReaderEnabled()) {
    w3Reader = new (require('./core/w3-reader/service').W3Reader)({
      dataDir: getHubDataDir(), center: () => w3LoginCenter, weclaw: companyWeclawFetch(),
      domain: () => require('./core/company-domain').knownDomain(getHubDataDir()).domain,
      runInEdge: opts => require('./main/company-edge-capture').runInEdge(opts),
      // 按需挂载（包2#2）：w3 登录中心已登录、或装了员工助手（它自带单点登录）时才给新会话挂 w3 工具；隔离测试强开时总挂。
      // 判据见 core/hub-tools-mcp/mount-rules.js（单测走同一份）。
      mountWhen: () => require('./core/hub-tools-mcp/mount-rules').w3Mount({ center: w3LoginCenter, weclaw: companyWeclawFetch() }),
    });
    const earlierW3ReaderPlan = sessionManager.extraMcpProvider;
    sessionManager.setExtraMcpProvider(request => w3Reader.sessionPlan(request, earlierW3ReaderPlan ? earlierW3ReaderPlan(request) : null));
    afterStartupProceed(() => {
      app.on('will-quit', () => { if (w3Reader?.bridge) w3Reader.close(); });
      return w3Reader.start().catch(error => console.warn('[w3-reader] 本机接口未启动：', error.message));
    });
  }
} catch (error) { console.error('[w3-reader] 未启动：', error.message); }
// OneBox 在线表格与云文档 MCP（2026-12-09）：同 w3_reader 低耦合架构，给普通 Claude / CodeAgent / Codex / DSH 会话挂 onebox_doc，
// 免浏览器、免明文密码走内存态 SPES5 / w3 登录中心读写 OneBox 在线文档（core/onebox-mcp/service.js）；不挂给特殊用途会话。
// 首版默认仅开启只读读取，写表格工具须在「设置 → 可选功能」显式开启 oneboxWrite。
try {
  if (require('./core/onebox-mcp/policy').oneboxMcpEnabled()) {
    // 本机免密端口试探：启动时探一次（每个端口一次 200 毫秒 TCP 连接），之后新建会话时过期才在后台刷新；不起定时器。
    oneboxSpesGate = require('./core/onebox-mcp/spes-gate').createSpesGate();
    afterStartupProceed(() => oneboxSpesGate?.refresh().catch(() => {}));
    oneboxMcp = new (require('./core/onebox-mcp/service').OneboxMcpService)({
      dataDir: getHubDataDir(),
      center: () => w3LoginCenter,
      domain: () => require('./core/company-domain').knownDomain(getHubDataDir()).domain,
      writeEnabled: () => optionalFeatures.get('oneboxWrite') === true,
      // 按需挂载（包2#2，返工#1 放宽）：w3 已登录、勾了表格写入、或本机 xGate / SPES5 免密可能可用（OneBox 第一层鉴权不靠 w3 登录中心）就挂；
      // 不让靠免密用 OneBox 的老用户丢工具；SPES5 只认确实探得到，冷启动还没探完时不挂（二审）。隔离测试强开时总挂。
      mountWhen: () => require('./core/hub-tools-mcp/mount-rules').oneboxMount({ center: w3LoginCenter,
        writeOn: optionalFeatures.get('oneboxWrite') === true, spesGate: oneboxSpesGate }),
    });
    const earlierOneboxPlan = sessionManager.extraMcpProvider;
    sessionManager.setExtraMcpProvider(request => oneboxMcp.sessionPlan(request, earlierOneboxPlan ? earlierOneboxPlan(request) : null));
    sessionManager.on('session-exited', ({ sessionId } = {}) => { if (sessionId) oneboxMcp?.revokeSession(sessionId); });
    afterStartupProceed(() => {
      app.on('will-quit', () => { if (oneboxMcp?.bridge) oneboxMcp.close(); });
      return oneboxMcp.start().catch(error => console.warn('[onebox-mcp] 本机接口未启动：', error.message));
    });
  }
} catch (error) { console.error('[onebox-mcp] 未启动：', error.message); }
// 本地资料夹（2026-12-09）：Word/Excel/PDF/PPT/MD 毫秒级检索，给普通会话挂只读 MCP local_docs（core/local-docs/）。
// 怠速零开销：启动只加载轻量门面（一次 fs.existsSync）；没有启用中的资料夹时不加载服务、不起本机接口、不给会话挂 MCP。
try {
  const localDocs = require('./core/local-docs/gate').createLocalDocsFacade({ dataDir: getHubDataDir(), onProgress: p => sendToRenderer('local-docs:progress', p) });
  const earlierLocalDocsPlan = sessionManager.extraMcpProvider;
  sessionManager.setExtraMcpProvider(request => localDocs.sessionPlan(request, earlierLocalDocsPlan ? earlierLocalDocsPlan(request) : null));
  sessionManager.on('session-exited', ({ sessionId } = {}) => { if (sessionId) localDocs.revokeSession(sessionId); });
  require('./main/ipc/local-docs-handlers').registerLocalDocsIpc(ipcMain, { facade: localDocs, dialog, shell, getWindow: () => mainWindow });
  app.on('will-quit', () => localDocs.close());
} catch (error) { console.error('[local-docs] 未启动：', error.message); }
// 没勾的不起进程，会话里用 hub w3 read 等命令按需调用（hubToolInvoker，下面 hub 命令服务用）。
const hubToolProbes = {
  w3: { exists: () => !!w3Reader, available: () => require('./core/hub-tools-mcp/mount-rules').w3Mount({ center: w3LoginCenter, weclaw: companyWeclawFetch() }), reason: '还没登录 w3：到 w3 登录中心登录后再勾' },
  onebox: { exists: () => !!oneboxMcp, available: () => require('./core/hub-tools-mcp/mount-rules').oneboxMount({ center: w3LoginCenter, writeOn: optionalFeatures.get('oneboxWrite') === true, spesGate: oneboxSpesGate }), reason: '还没登录 w3，也没检测到 OneBox 免密登录' },
  mail: { exists: () => !!companyAssistantService?.tools, available: () => companyAssistantService?.tools?.outlookGate?.()?.enabled?.() === true, reason: '没检测到经典版 Outlook，或邮件检索已关闭' },
  pet: { exists: () => !!companyAssistantService?.tools && !!hubPetController && require('./core/distribution').featureEnabled('hubPet'), available: () => hubPetController?.getSettings().enabled === true, reason: '桌宠没开' },
};
const hubToolInvoker = require('./core/hub-tools-mcp/on-demand').createToolInvoker({ w3: () => w3Reader, onebox: () => oneboxMcp, assistantTools: () => companyAssistantService?.tools,
  petEnabled: () => hubPetController?.getSettings().enabled === true });
ipcMain.handle('hub-tools:catalog', () => {
  try { return { ok: true, ...require('./core/hub-tools-mcp/on-demand').catalog(hubToolProbes, require('./core/hub-tools-mcp/selection').loadPick(getHubDataDir())) }; }
  catch (error) { return { ok: false, error: error.message, items: [], picked: [] }; }
});
ipcMain.handle('hub-tools:pick', (_event, keys) => ({ ok: true, picked: require('./core/hub-tools-mcp/selection').savePick(getHubDataDir(), keys) }));
// 公司版「门户待办」（2026-11-12）：每天 3 次在后台用无头 Edge 读公司门户首页上自己的待办、申请和公司文件，
// 新待办和久拖的事交给提醒总线（桌宠或通知卡），助理经 portal_todo 工具查本机快照。默认关闭（可选功能 w3），关着时不访问门户。
let companyW3Service = null, companyW3Browser = null;
// 只给隔离测试用：登录页停留多久判「要登录」（默认 45 秒，压测缩短）；必须是非生产数据目录且在测试窗口模式下，生产实例改不了（审查 #3）。
const W3_TEST_GRACE_MS = HIDDEN_E2E_DATA_DIR_SAFE && process.env.CLAUDE_HUB_E2E_WINDOW_MODE && Number(process.env.CLAUDE_HUB_W3_LOGIN_GRACE_MS) > 0 ? Number(process.env.CLAUDE_HUB_W3_LOGIN_GRACE_MS) : 0;
function companyW3HubBrowser() {
  return companyForumBrowser || companyAttendanceBrowser
    || (companyW3Browser ||= require('./main/company-forum-browser').createForumBrowser({ BrowserWindow, BaseWindow, session: require('electron').session, loginCheck: companyLoginCheck() }));
}
try {
  if (require('./core/company-w3/gate').companyW3Enabled()) {
    const { CompanyW3 } = require('./core/company-w3/service');
    companyW3Service = new CompanyW3({
      dataDir: getHubDataDir(),
      noTimer: process.env.CLAUDE_HUB_W3_TIMER === '0',
      // 2026-12-06 w3 登录中心：首选纯 HTTP 零浏览器直取（<1 秒、0 窗口）；未命中时在登录中心临时分区里读（令牌不落盘）；再兜底复制登录态路线。
      edgeRun: async opts => {
        const o = W3_TEST_GRACE_MS ? { ...opts, loginGraceMs: W3_TEST_GRACE_MS } : opts;
        const signOut = w3LoginCenter?.signOutSignal();
        const signal = signOut && o.signal ? AbortSignal.any([signOut, o.signal]) : (signOut || o.signal);
        if (o.copyLoginState !== false && w3LoginCenter?.enabled() && !w3LoginCenter.isPaused()) {
          let portalHost = '';
          try { portalHost = new URL(String(o.url || '')).hostname; } catch { portalHost = ''; }
          const cookieHeader = portalHost ? (w3LoginCenter.peekSsoCookiesForHost?.(portalHost) || '') : '';
          if (cookieHeader) {
            const fast = await require('./core/company-w3/http-collect').collectPortalViaHttp({
              portalUrl: o.url, cookieHeader, signal,
            });
            if (fast.setCookies?.length) w3LoginCenter.ingestPortalSetCookies?.(fast.setCookies, portalHost);
            if (fast.ok && fast.value?.todo && fast.value?.apply) {
              require('./main/w3-login-route').bump(getHubDataDir(), 'portal', 'center');
              return fast;
            }
            if (fast.aborted) return fast;
          }
        }
        const { runInEdge } = require('./main/company-edge-capture');
        let legacyCopy;
        const r = await require('./main/w3-login-route').routeW3({ center: w3LoginCenter, feature: 'portal', readOnly: true,
          // #194 的空白资料重试直接走旧 Edge，避免再次使用同一个共享资料。
          shared: o.copyLoginState === false ? null : () => w3LoginCenter.withPage({ feature: 'portal', signal }, page => runInEdge({ ...o, page, signal: page.signal })),
          legacy: async edgeOpts => {
            const result = await runInEdge({ ...o, ...edgeOpts, signal });
            legacyCopy = result.loginCopy;
            return result;
          } });
        return !r.ok && legacyCopy ? { ...r, loginCopy: legacyCopy } : r;
      },
      // 备用路线：以前在 Hub 窗口里登录过门户的用户，先用那份登录在隐藏窗口里读（失效后自动作废）。
      // 2026-12-02 起不再提供 Hub 登录窗口（hubLogin），登录一律走无头 Edge 免密。
      // 用户点了「退出 w3 登录」（暂停）时，这条旧的 Hub 窗口登录路线也不用（设计审 Antigravity P1-4）。
      hubRun: opts => (w3LoginCenter?.status().paused ? Promise.resolve({ ok: false, error: '已退出 w3 登录' }) : companyW3HubBrowser().evaluate(opts)),
      ...(W3_TEST_GRACE_MS ? { hubLoginGraceMs: W3_TEST_GRACE_MS } : {}),
      onChanged: () => sendToRenderer('company-w3:changed', {}),
      publish: notice => require('./core/company-assistant/notice-bus').noticeBus().publish(notice),
    });
    require('./core/company-w3/shared').setPortal(() => (optionalFeatures.get('w3') ? companyW3Service : null));
    // w3 登录成功后，门户待办自动刷新一次（只在门户功能开着、且上次是因为没登录而失败时）。
    w3LoginCenter?.on('login-ok', () => { try { if (optionalFeatures.get('w3') && companyW3Service.status?.()?.lastResult?.kind === 'login') companyW3Service.sync({ reason: 'w3-login-ok' }); } catch { /* 下一轮定时会再读 */ } });
    // 考勤同理（压测 m7 B3 缺口）：上次因没登录而失败时，w3 登好后自动重读一次。
    w3LoginCenter?.on('login-ok', () => { try { if (optionalFeatures.get('attendance') && companyAttendanceService?.status?.()?.lastResult?.needsLogin) void companyAttendanceService.freshSync('w3-login-ok').catch(() => {}); } catch { /* 下一轮定时会再读 */ } });
    afterStartupProceed(() => { try { if (optionalFeatures.get('w3')) companyW3Service?.start(); } catch (error) { console.error('[company-w3] start failed:', error.message); } });
  }
} catch (error) { console.error('[company-w3] 门户待办未启动：', error.message); }
require('./main/ipc/company-w3-handlers').registerCompanyW3Ipc(ipcMain, () => (optionalFeatures.get('w3') ? companyW3Service : null));
// AI 编排模式（2026-10-04）：编排员通过 hub_orchestrator 工具驱动群聊与交付工作流。
try {
  global.__orchestrationService = require('./main/orchestration/service').createOrchestrationService({
    meetingManager, sessionManager, getHubDataDir, sendToRenderer, logger: console,
    getDispatcher: () => (__testHooks ? __testHooks.dispatcher : groupChatDispatcher),
    getDeliveryEngine: () => global.__deliveryEngine,
    getMembers: meeting => groupChatDispatcher.groupMembersForMeeting(meeting, { includeDormant: true }),
    addMeetingSubInternal,
    ensureMemberReady: (meeting, memberId) => global.__loopEngine?.ensureMemberReady(meeting, memberId),
    // 编排员处理成员故障：重启该成员的 CLI 会话（接着原会话历史）。
    restartSession: id => sessionOperations.restartSession(id),
    // 负责人 interrupt=true：把指示追加进成员正在进行的回合（与群聊插话同一提交闭环）。
    injectPrompt: createRunningInjector({
      sessionManager, transcriptTap, groupChatWatcher: groupChatDispatcher.getGroupChatWatcher(),
    }),
    getDefaults: kind => require('./core/session-creation-defaults').creationDefaults(kind, getHubConfig()),
  });
  require('./main/ipc/orchestration-handlers').registerOrchestrationIpc(ipcMain, () => global.__orchestrationService);
  afterStartupProceed(() => global.__orchestrationService?.start().catch(error => console.error('[orchestration] start failed:', error.message)));
} catch (error) { console.error('[orchestration] service unavailable:', error.message); }
// 问一下（2026-11-04）：另起后台 codeagent --print --resume --fork-session 回答插问，不碰运行中的终端、不改原会话记录。
if (require('./core/distribution').featureEnabled('btwAsk')) try {
  const { createAskAsideService, registerAskAsideIpc } = require('./main/ask-aside/service');
  askAsideService = createAskAsideService({ sessionManager, getHubDataDir, sendToRenderer,
    featureRuntime: require('./core/interface-first').loadRuntime, // 会中插问先走本机公司模型接口（只认这里的注入）
    getSessionMetadata: id => require('./core/session-store').loadSessionFile(id, { strict: true }) });
  registerAskAsideIpc(ipcMain, askAsideService);
  app.on('will-quit', () => { void askAsideService.dispose(); });
} catch (error) { console.error('[ask-aside] service unavailable:', error.message); }
// 问问 Hub（2026-11-19）：底栏答疑面板，照随包的《使用说明书》一次性后台问答，只读、不建会话（main/help-ask-service.js）。
try {
  const { createHelpAskService, registerHelpAskIpc } = require('./main/help-ask-service');
  const helpAskService = createHelpAskService({ getHubDataDir, runtime: require('./core/interface-first').loadRuntime }); // 答疑先走本机公司模型接口（只认这里的注入）
  registerHelpAskIpc(ipcMain, helpAskService);
  app.on('will-quit', () => { helpAskService.dispose(); });
} catch (error) { console.error('[help-ask] service unavailable:', error.message); }
// 负责人组队：用户在侧栏批准后创建成员（CodeAgent，或线路已配好的 Claude Code / Codex），命令安装在当前用户数据目录。
if (require('./core/distribution').featureEnabled('leadTeam')) try {
  const teamCommand = path.join(getHubDataDir(), 'team', process.platform === 'win32' ? 'hub-team.cmd' : 'hub-team.sh');
  global.__teamService = require('./main/team/service').createTeamService({
    isRatePending: id => resumeCandidates?.service.isRatePending(id) === true,
    rateWaitingIds: () => resumeCandidates?.service.rateWaitingIds(),
    getHubDataDir, sessionManager, sendToRenderer, logger: console,
    transcriptTap, getPtyWait: id => hubPetPtyWait.get(id), getScreenError: id => codeagentScreenErrors.get(id),
    isMemberViewed: id => sessionManager.focusedSessionId === id && hubWindowInForeground(),
    createSession: request => sessionOperations.createSession(request),
    submitPrompt: (sessionId, text, options = {}) => promptOperations.submitPrompt(null, { sessionId, text, ...options, waitForCliReady: true, preserveInput: true }),
    reconcileTurn: require('./main/team/turn-reconcile').createTeamTurnReconciler({ sessionManager, transcriptTap }),
    injectPrompt: createRunningInjector({ sessionManager, transcriptTap, groupChatWatcher: groupChatDispatcher.getGroupChatWatcher() }),
    restartSession: id => sessionOperations.restartSession(id),
    listAccounts: () => require('./main/team/codeagent-accounts').listTeamAccounts({ dataDir: getHubDataDir(), sessionManager }),
    // CodeAgent 以外的成员后端：装没装、线路配没配、可选模型（只读本机检测结论和设置）。
    listBackends: () => require('./main/team/backends').listTeamBackends({ config: getHubConfig(), dataDir: getHubDataDir() }),
    commandPath: () => teamCommand,
    // 2026-11-18：负责人招人默认按规则自动批准；设置里「负责人组队自动批准」（config team.autoApproveLeads=false）可关。
    getConfig: getHubConfig, autoApproveLeadsDefault: true,
    onAutoApproved: () => profileController?.noteFeature('team'),
    // 真休眠的会话不在运行表里：按侧栏登记区分「休眠可叫醒」与「用户已关闭」（与 wakeSession 同一判断）。
    isResumable: id => require('./main/team/wake').canWakeTeamSession(id, lastPersistedSessions, sessionManager.getSession(id)),
    // 返工匹配也覆盖真休眠：同一份侧栏记录提供目录、账号与上下文占用。
    getSessionMetadata: id => lastPersistedSessions.find(s => s.hubId === id) || null,
    // 收件人休眠时叫醒：只认侧栏登记为休眠的会话（用户关掉的会话不复活）。
    wakeSession: async id => {
      if (!require('./main/team/wake').canWakeTeamSession(id, lastPersistedSessions, sessionManager.getSession(id))) return false;
      const meta = require('./core/session-store').loadSessionFile(id, { strict: true });
      if (!meta) return false;
      await resumeSession({ ...meta, hubId: id });
      return true;
    },
  });
  // 成员权限模式默认开放全部权限（'open'），避免正常群聊/组队成员被频繁拦停；用户在设置或新建群聊中
  // 手动开启「安全模式」（'safe'）后，才启用危险动作硬拦（含命令替换递归防绕过）与负责人 pass 放行。
  const memberGuardModule = require('./main/team/member-guard');
  global.__memberGuard = memberGuardModule.createMemberGuard({ getTeamService: () => global.__teamService,
    getSession: id => sessionManager.getSession(id), hubDataDir: getHubDataDir(), isolated: isIsolatedHub(), getConfig: getHubConfig, logger: console,
    getMeeting: id => meetingManager.getMeeting(id), defaultPermissionMode: 'open' });
  global.__teamService.setMemberGuard?.(global.__memberGuard);
  // 卡片成员（组队、群聊的 CodeAgent 成员，每人一个 serve）：serve 的工具权限请求在进程内交守卫判定（core/member-card-gate.js）。
  sessionManager.memberCardChecker = request => global.__memberGuard.checkCard(request);
  require('./core/workspace-guard').setMemberPredicate(id => !!memberGuardModule.memberLaunchInfo(global.__teamService, id));
  require('./main/ipc/team-handlers').registerTeamIpc(ipcMain, () => global.__teamService);
  afterStartupProceed(() => {
    try {
      require('./main/team/command-shim').writeTeamCommand(teamCommand, {
        nodeExecutable: process.versions.electron ? process.execPath : 'node', runAsNode: !!process.versions.electron,
        script: path.join(__dirname, 'scripts', 'hub-team.js'),
      });
    } catch (error) { console.warn('[team] writeTeamCommand failed:', error.message); }
    try { global.__teamService?.start(); } catch (error) { console.error('[team] start failed:', error.message); }
  });
} catch (error) { console.error('[team] service unavailable:', error.message); }
// 一键续跑候选（2-2）：Hub 退出时没做完的、活着却停住的会话（main/resume-candidates-service.js）。
// 外壳或 Hub 自己断的（W5 白名单）倒计时 60 秒后自动续，开关在「可选功能 › 自动续跑」（默认值见 core/optional-features.js）；其余只提醒、点了才续。
var resumeCandidates = null;
try {
  resumeCandidates = require('./main/resume-candidates-service').createResumeCandidatesService({
    ipcMain, dataDir: getHubDataDir(), sessionManager, sendToRenderer,
    quotaWaiting: id => claudeQuotaResume.snapshot(id),
    hasQueuedPrompt: (id, text) => promptOperations.hasQueuedPrompt(id, text),
    onRateStop: (id, reason) => {
      if (reason.includes('2 小时')) petTurnFailed(id, Date.now(), reason);
      if (getHubConfig().team?.antiStall === false) return;
      const teamService = global.__teamService;
      const own = teamService?.teamOfMember(id);
      if (own) teamService.notifyLead(own.team.leadSid, own.member.memberId + ' ' + reason + '。请核对该会话。');
    },
    onForget: id => global.__hubCli?.stopSession(id),
    onTakeover: id => groupChatDispatcher?.cancelMemberRateRetry(id),
    lowOverhead: () => optionalFeatures.lowOverhead() === true,
    autoEnabled: () => optionalFeatures.get('autoResume') === true,
    // 等授权 / 等选择：和桌宠「等你」灯同一口径（审查 r1 P1-2）。
    extraNeedsInput: (id, entry) => sessionNeedsUserInput(entry?.info || {}) === true || (!!entry?.agentTurnActive && !!hubPetPtyWait.get(id))
      || entry?.info?.runtimeTruth?.state === 'waiting',
    compacting: id => softCompact?.isCompacting?.(id) === true,
    draftOf: id => { try { return require('./core/native-draft-store').sharedDraftStore().read(id).text || ''; } catch { return ''; } },
    teamRole: id => global.__teamService?.teamOfLead?.(id) ? 'lead' : global.__teamService?.teamOfMember?.(id) ? 'member' : null,
  });
  afterStartupProceed(() => { try { resumeCandidates?.start(); } catch (error) { console.error('[resume] start failed:', error.message); } });
  // 会话关闭 / 删除、输入框发出（main/ipc/session-handlers.js、prompt-submit-handlers.js）经这里告知自动续跑（W5 审查 r1）。
  global.__resumeCandidates = resumeCandidates;
} catch (error) { console.error('[resume] service unavailable:', error.message); }
// 命令装在 <数据目录>/team/hub.cmd，会话环境变量 CLAUDE_HUB_CLI 指向它；走 /api/hub，与组队同一套会话身份。
try {
  const hubCliFinals = new (require('./core/hub-assistant/live-history').LiveHistory)();
  const hubCliMeta = id => sessionManager.getSession(id) || (() => {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) return null;
    const saved = require('./core/session-store').loadSessionFile(id, { strict: true });
    return saved ? { ...saved, id: saved.hubId || id } : null;
  })();
  const hubCliReadFinals = id => { const meta = hubCliMeta(id); try { return meta ? require('./core/feature-agent-finals').read(meta, sessionManager, hubCliFinals) || [] : []; } catch { return []; } };
  global.__hubCli = require('./core/hub-cli/service').createHubCliService({ dataDir: getHubDataDir(), getConfig: getHubConfig, logger: console, deps: {
    getSession: id => sessionManager.getSession(id),
    getSessionMetadata: hubCliMeta,
    skillPlaza: () => skillPlazaService,
    checkJobCommand: request => global.__memberGuard?.check(request),
    showJobNote: (sessionId, message) => sendToRenderer('session-notice', { sessionId, message, level: 'info', persistent: true }),
    getAllSessions: () => sessionManager.getAllSessions(),
    listKnownSessions: () => lastPersistedSessions.map(meta => ({ ...meta, id: meta.hubId || meta.id })),
    isAgentTurnActive: id => sessionManager.isAgentTurnActive(id),
    createSession: (kind, opts) => sessionOperations.createSession({ kind, opts }),
    sendPrompt: (sessionId, text, clientSubmissionId) => promptOperations.submitPrompt(null, { sessionId, text, clientSubmissionId, waitForCliReady: true, preserveInput: true }),
    submissionStatus: (sessionId, clientSubmissionId) => promptOperations.submissionStatus?.(sessionId, clientSubmissionId) || null,
    resumeSession: async id => { const meta = require('./core/session-store').loadSessionFile(id, { strict: true }); return meta ? resumeSession({ ...meta, hubId: id }) : null; },
    readFinals: hubCliReadFinals,
    lastFinal: id => { const list = hubCliReadFinals(id); return list.length ? list[list.length - 1] : null; },
    listAccounts: () => require('./main/team/codeagent-accounts').listTeamAccounts({ dataDir: getHubDataDir(), sessionManager }),
    teamOfMember: id => global.__teamService?.teamOfMember?.(id) || null,
    teamOfLead: id => global.__teamService?.teamOfLead?.(id) || null,
    getCards: () => progressCards?.snapshot() || [],
    teammates: () => global.__teammates || null,
    // 2026-12-06 对齐上游版本：建会话可选后端（与组队成员同一集合、按公司策略过滤）、自动挂到负责人名下；同队发话走组队消息；关会话与侧栏「关闭」同一动作。
    listBackends: () => require('./main/team/backends').listTeamBackends({ config: getHubConfig(), dataDir: getHubDataDir() }),
    adoptHubChild: args => global.__teamService?.adoptHubChild?.(args) || { ok: false, reason: '组队服务没有启动' },
    // 负责人树（hub tree、层数按树实时算、接管简报读进展卡）：整个组队服务交给 hub 命令。
    team: () => global.__teamService || null,
    teamInvoke: (sid, action, args) => { if (!global.__teamService) throw Error('组队服务没有启动'); return global.__teamService.invoke(sid, action, args); },
    closeSession: (id, opts) => sessionManager.closeSessionRecoverably(id, opts),
    supportsRecoverable: s => require('./core/session-capabilities').supportsRecoverableSession(s),
    // hub w3 read / onebox read / mail search / pet remind：没挂 Hub 小工具的会话按需调用（包2 第二版）。
    hubTool: (sid, tool, args) => hubToolInvoker(sid, tool, args),
  } });
  ipcMain.on('focus-session', (event, { sessionId } = {}) => {
    if (!sessionId || event.sender !== mainWindow?.webContents) return;
    try { global.__hubCli?.showJobNotes(sessionId); } catch (e) { console.warn('[hub-job] 显示留言失败', e.code); }
  });
  // 用户主动关闭 / 休眠后保留作业结果，取消唤醒。会话原地重启或自动休眠不受影响。
  sessionManager.on('session-exited', ({ sessionId, exitInfo } = {}) => {
    if (!['user-close', 'user-suspend', 'user-delete', 'user-bulk-idle', 'bulk-idle', 'memory-release'].includes(exitInfo?.suspendReason)) return;
    try { global.__hubCli?.stopSession(sessionId); } catch (e) { console.warn('[hub-job] 取消唤醒失败', e.code); }
  });
  const hubCliCommand = path.join(getHubDataDir(), 'team', process.platform === 'win32' ? 'hub.cmd' : 'hub.sh');
  const hubShim = { nodeExecutable: process.versions.electron ? process.execPath : 'node', runAsNode: !!process.versions.electron,
    script: path.join(__dirname, 'scripts', 'hub.js') };
  const hubCliBin = path.join(getHubDataDir(), 'team', 'bin');
  sessionManager.hubCliCommand = hubCliCommand;
  sessionManager.hubCliBin = hubCliBin;
  afterStartupProceed(() => {
    try { require('./main/team/command-shim').writeTeamCommand(hubCliCommand, hubShim); } catch (error) { console.warn('[hub-cli] 写命令入口失败：', error.message); }
    // 会话 PATH 里的 hub：session-manager 把 team/bin 放到会话 PATH 最前，会话里直接敲 hub 就能用。
    try { require('./main/team/command-shim').writeCommandBin(hubCliBin, 'hub', hubShim); } catch (error) { console.warn('[hub-cli] 写会话 PATH 入口失败：', error.message); }
    try { global.__hubCli?.start(); } catch (error) { console.error('[hub-cli] start failed:', error.message); }
    app.once('will-quit', () => { try { global.__hubCli?.stop?.(); } catch {} });
  });
} catch (error) { console.error('[hub-cli] service unavailable:', error.message); }
// 原生 Claude 额度看门狗。同样依赖 sendToPty 的 _deps，所以排在这之后。
afterStartupProceed(() => {
  try { claudeQuotaResume.start(); } catch (error) { console.warn('[claude-quota-resume] start failed:', error.message); }
  try { claudeAccountSwitch.start(); } catch (error) { console.warn('[claude-account-switch] start failed:', error.message); }
});
// 红线（2026-10-26）：专用出口账号的配置目录每分钟核对一次，被任何程序改回共享代理就立刻改回专线并留痕。
// 发行版关掉了多账号（features.accounts:false，公司版）时不起这两个定时器（2026-11-25 开销修复）：
// 那里配不出专用出口账号，核对只是每分钟同步重读全部会话运行目录，出口自查还要每 5 分钟经代理访问外网。
if (require('./core/distribution').featureEnabled('accounts')) {
  const guardLog = path.join(getHubDataDir(), 'claude-egress-guard.jsonl');
  // 2026-11-20：这份日志原来每 5 分钟每个账号记一行、从不切分（本机实测已 19 MB/13 万行）。
  // 现在出口自查只记状态变化；纠正事件照记；超过 4 MB 改名留一份旧的再重新开始。
  const appendGuardLog = (obj) => {
    try {
      try { if (fs.statSync(guardLog).size > 4 * 1024 * 1024) fs.renameSync(guardLog, guardLog + '.1'); } catch { /* 还没有文件 */ }
      fs.appendFileSync(guardLog, JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n');
    } catch { /* 写日志失败不影响核对 */ }
  };
  const guard = () => {
    try {
      const tools = require('./core/claude-subscription-profiles'), config = getHubConfig();
      require('./core/claude-account-network').pinDedicatedAccountDirs({
        profiles: tools.normalizeProfiles(config.claudeSubscriptionProfiles).map(p => { try { return tools.resolveProfile(config, p.id); } catch { return p; } }),
        runtimeRoot: path.join(getHubDataDir(), 'claude-account-runtimes'),
        sharedEnv: (() => { try { return tools.sharedNetworkEnv(config); } catch { return null; } })(),
        onDrift: event => {
          console.warn('[claude-egress-guard]', JSON.stringify(event));
          appendGuardLog(event);
        },
      });
    } catch (error) { console.warn('[claude-egress-guard] ' + error.message); }
  };
  // 专线出口 IP 每 5 分钟经专线自查一次；VPS 发现 IP 不符会直接断开专线，这里负责用系统通知告诉用户原因。
  const lastEgress = new Map();
  let egressRunning = false; // 上一轮还没查完（账号多、专线不通时每个要等 15 秒）就不叠一轮新的
  const egressCheck = async () => {
    if (egressRunning) return;
    egressRunning = true;
    try {
      const tools = require('./core/claude-subscription-profiles'), config = getHubConfig();
      const profiles = tools.normalizeProfiles(config.claudeSubscriptionProfiles).map(p => { try { return tools.resolveProfile(config, p.id); } catch { return p; } });
      const network = require('./core/claude-account-network');
      const results = await network.checkDedicatedEgress(profiles);
      // 共享出口（主账号、第二账号）没有写死的约定 IP：第一次查到的出口记为基准，之后变了就提醒。
      const sharedProxy = network.sharedRouteProxy((() => { try { return tools.sharedNetworkEnv(config).HTTPS_PROXY; } catch { return null; } })());
      if (sharedProxy) {
        const baselineFile = path.join(getHubDataDir(), 'claude-egress-baseline.json');
        let baseline = null; try { baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8')).shared; } catch {}
        const shared = await network.checkSharedEgress(sharedProxy, baseline);
        if (shared?.state === 'ok' && !baseline && shared.ip) {
          try { fs.writeFileSync(baselineFile, JSON.stringify({ shared: shared.ip, at: new Date().toISOString() }, null, 2)); } catch {}
        }
        if (shared) results.push(shared);
      }
      for (const r of results) {
        const previous = lastEgress.get(r.id); lastEgress.set(r.id, r.state);
        if (previous !== r.state) appendGuardLog({ egress: r });
        if (previous === r.state || (previous === undefined && r.state === 'ok')) continue;
        const body = r.state === 'mismatch' && r.id === 'shared' ? `出口 IP 变成了 ${r.ip}（原为 ${r.expected}）。请核对 Clash 的 17891 入口，确认前不要使用这两个账号。`
          : r.state === 'mismatch' ? `出口 IP 变成了 ${r.ip}（应为 ${r.expected}）。VPS 会自动断开这条专线，请勿继续使用该账号。`
          : r.state === 'unreachable' ? `专线连不上：可能是网络问题，也可能是 VPS 发现出口 IP 不符已断开。该账号会话会失败，不会改走其他线路。`
          : `专线已恢复，出口 IP ${r.ip}。`;
        if (desktopNoticesAllowed({ tone: r.state === 'ok' ? '' : 'bad' })) {
          try { new (require('electron').Notification)({ title: `Claude ${r.label}`, body }).show(); } catch {}
        }
        console.warn('[claude-egress-check]', r.id, r.state, r.ip || '');
      }
    } catch (error) { console.warn('[claude-egress-check] ' + error.message); }
    finally { egressRunning = false; }
  };
  afterStartupProceed(() => {
    guard();
    setInterval(guard, 60_000).unref?.();
    setTimeout(egressCheck, 30_000).unref?.();
    setInterval(egressCheck, 5 * 60_000).unref?.();
  });
}
try {
  tokenPlanFallback = require('./main/token-plan-fallback-controller').createTokenPlanFallbackController({
    sessionManager, getConfig: getHubConfig, dataDir: getHubDataDir(),
    restartSession: (id, overrides, options) => sessionOperations.restartSession(id, overrides, options),
    // DeepSeek on Claude Code 是 PTY 会话，改道 / 等待提示经这里推到界面。
    notify: (sessionId, message, noticeKind) => sendToRenderer('session-notice', { sessionId, message, level: 'warning', noticeKind }),
  });
  // 新建 / 恢复时就改道或等待（额度已知用完）的提示，由 session-manager 发出。
  sessionManager.on('session-notice', event => sendToRenderer('session-notice', event));
  // groupChatWatcher.sendToPty 发送前经它检查：套餐已用完就先把会话改道到 DeepSeek API。
  sessionManager.tokenPlanFallback = tokenPlanFallback;
} catch (error) { console.error('[token-plan-fallback] unavailable:', error.message); }
try {
  softCompact = require('./main/soft-compact-controller').createSoftCompactController({
    sessionManager,
    isBusy: sessionId => sessionManager.isAgentTurnActive?.(sessionId) || promptOperations.isAssistantSubmissionPending(sessionId),
    quotaPlan: sessionId => claudeQuotaPrecompact?.planFor(sessionId) || null,
    afterQuotaCompact: sessionId => claudeQuotaPrecompact?.afterCompact(sessionId),
    quotaSkipped: async sessionId => claudeQuotaPrecompact?.skippedMarker(sessionId) === true,
    notify: (sessionId, message, level, noticeKind) => sendToRenderer('session-notice', { sessionId, message, level, noticeKind }),
    // CodeAgent 的上下文占用只在屏幕右侧 Stats 面板上：PTY 缓冲经无界面 xterm 回放成当前一屏。
    readCodeAgentRows: async sessionId => {
      const entry = sessionManager.sessions?.get?.(sessionId);
      const text = sessionManager.getSessionBuffer(sessionId);
      if (text == null) return null;
      return require('./core/hub-phone/session-chat').renderRows({ text, cols: Number(entry?.pty?.cols) || 120, rows: Number(entry?.pty?.rows) || 30 });
    },
  });
  afterStartupProceed(() => { try { softCompact?.start(); } catch (error) { console.error('[soft-compact] start failed:', error.message); } });
} catch (error) { console.error('[soft-compact] unavailable:', error.message); }
registerClaudeQuotaIpc(ipcMain, claudeQuotaResume);
require('./main/ipc/acp-handlers').registerAcpIpc(ipcMain, {sessionManager, companyProxy: () => companyProxyService});

ipcMain.handle('debug:get-managed-launch-audit', (_event, request = {}) => {
  const sessionId = request && typeof request.sessionId === 'string' ? request.sessionId : null;
  const limit = request && Number.isInteger(Number(request.limit)) ? Number(request.limit) : 100;
  const persisted = inspectManagedLaunchAudit({ sessionId, limit });
  return {
    auditPath: managedLaunchAuditPath(),
    auditHealth: {
      exists: persisted.exists,
      malformedLines: persisted.malformedLines,
      readError: persisted.readError,
    },
    live: sessionManager.getManagedLaunchAudit(sessionId),
    persisted: persisted.records,
  };
});

registerWorkspaceIpc(ipcMain, {
  allowFallbackResume: process.env.HUB_WORKSPACE_E2E_ALLOW_FALLBACK_RESUME === '1',
  dialog,
  getLastPersistedSessions: () => lastPersistedSessions,
  meetingManager,
  sendToRenderer,
  sessionManager,
  shell,
  resumeSession,
  workspaceMigrationSessionIds,
  workspaceService,
});

// --- Dormant session persistence ---
// On boot we read state.json; those entries become dormant (sidebar entries
// with no live PTY). User clicks dormant session → resume-session IPC spawns
// PTY with `claude --resume <ccSessionId>`.
//
// 2026-05-07 maintainer：boot 走 loadAndSelfHeal，扫 sessions/ + meetings/ 目录把孤儿
// 条目（state.json 已丢但 per-id JSON 仍在）合并回来。多 Hub 并发覆盖、
// state.json 损坏、外部清理工具误删这三类灾难都能自我修复。
// Hold the same short transaction as opening a session while boot repairs write.
// Active sessions in other Hubs remain read-only, including title migration.
const bootOwners = sessionManager._openOwners();
const bootState = bootOwners.editSessions([], () => stateStore.loadAndSelfHeal({
  sessionStore, meetingStore,
  canEditSession: session => !!session && !bootOwners.owner(session.hubId || session.id),
}));
// loadAndSelfHeal 内部已经把 cleanShutdown 翻成 false（运行中状态），
//   bootWasCleanShutdown 是它额外暴露的"原始盘上值"，告知是否上次优雅退出。
const bootWasClean = !!bootState.bootWasCleanShutdown;
// state.json 读坏时改读了 state.json.bak（或两份都不可用）：界面启动后问一次，明确提示用户（负责人 #1075）。
ipcMain.handle('state:load-recovery', () => stateStore.lastLoadRecovery?.() || null);
let lastPersistedSessions = Array.isArray(bootState.sessions) ? bootState.sessions : [];
// 2026-07-29 三方审查（Kimi 发现）：healPersistedCwds 自 2026-05 引入以来只被 import、
// 从未调用——药一直在手边没吃。workspace 从 ~/Workspaces 迁到 C:\Workspace 之后，state.json
// 里存的还是旧路径，唤醒这类休眠会话会静默回落 Home（见 session-manager 的 cwdFellBack）。
// transcript 的 jsonl 头里存着 CLI 当时真正用过的 cwd；只有该目录现在仍真实存在时
// 才能用于自愈（归档复制不会改写 jsonl，里面也可能是已经失效的旧 scratch）。
//
// 注意适用范围：它靠 ccSessionId 定位 transcript，所以只覆盖 Claude / DeepSeek。
// Codex 有 rollout 元数据、Kimi 有 session_index 各自对账，回落留痕才是它们的兜底。
// healPersistedCwds 就地改内存对象；修正成功后用完整 boot snapshot 异步落盘，避免用户
// 什么都不操作就退出时修复丢失。不能传历史语义不明的局部 state，这里显式带齐
// meetings / immersiveByMeeting，和正常持久化路径保持同一数据面。
// 只对账「可疑」的那些，不全量扫：实测 920 条会话全量对账要 873 ms，而 Hub 启动链上
// 加一秒同步 IO 是这仓库的头号痛点，不值得。可疑 = ①cwd 已不存在（迁移遗留）
// ②cwd 正好是 Home（回落的落点，最可能是被静默改写的）。实测这两类合计只有个位数。
// healPersistedCwds 是就地改对象，传子集同样会改到 lastPersistedSessions 里的那批引用。
try {
  const homeDir = path.resolve(process.env.USERPROFILE || process.env.HOME || '.').toLowerCase();
  const suspect = lastPersistedSessions.filter(s => {
    if (!s || !s.ccSessionId || !s.cwd) return false;
    if (bootOwners.owner(s.hubId || s.id)) return false;
    if (path.resolve(s.cwd).toLowerCase() === homeDir) return true;
    try { return !fs.statSync(s.cwd).isDirectory(); } catch { return true; }
  });
  const cwdBefore = new Map(suspect.map(s => [s, s.cwd]));
  const healed = suspect.length ? healPersistedCwds(suspect) : 0;
  // R57 诊断：自愈改了 CodeAgent 会话的工作目录时记一行（续接时会按最新副本同步，见 core/transcript-resume-sync.js）。
  for (const s of suspect) {
    if (cwdBefore.get(s) === s.cwd) continue;
    // 恢复时会话存档会合并到恢复参数上（main/ipc/resume-session-handlers.js），只改 state.json 自愈就白做了：存档里的工作目录一并改掉。
    // 改回原目录后续接前会同步最新副本（core/transcript-resume-sync.js），不会接到旧记录。
    try {
      const saved = sessionStore.loadSessionFile(s.hubId || s.id, { strict: true });
      if (saved && saved.cwd !== s.cwd) sessionStore.saveSessionFile(s.hubId || s.id, { ...saved, cwd: s.cwd });
    } catch (error) { console.warn('[群聊] boot cwd 自愈写回会话存档失败：', error.message); }
    if (isCodeAgentKind(s.kind)) require('./core/transcript-resume-sync').appendResumeLog(getHubDataDir(), 'boot-cwd-healed',
      { session: String(s.hubId || s.id || '').slice(0, 8), requested: String(s.ccSessionId || '').slice(0, 8) });
  }
  if (healed > 0) {
    stateStore.save({
      version: 1,
      cleanShutdown: false,
      sessions: lastPersistedSessions,
      meetings: Array.isArray(bootState.meetings) ? bootState.meetings : [],
      immersiveByMeeting: (bootState.immersiveByMeeting && typeof bootState.immersiveByMeeting === 'object')
        ? bootState.immersiveByMeeting : {},
    });
    console.log(`[群聊] boot cwd 自愈：${suspect.length} 条可疑中修正 ${healed} 条（已排队持久化）`);
  }
} catch (error) {
  console.warn('[群聊] healPersistedCwds failed:', error && error.message);
}
// Card optimization Task 9（2026-05-01）— 沉浸/调试模式 per-meeting 状态（持久化）
//   key = meetingId，value = boolean（true=沉浸，false=调试）。
//   每个 stateStore.save 调用都把这份 dict 一起写回，避免被覆盖。
let _immersiveByMeeting = (bootState.immersiveByMeeting && typeof bootState.immersiveByMeeting === 'object')
  ? bootState.immersiveByMeeting : {};
const bootMeetings = Array.isArray(bootState.meetings) ? bootState.meetings : [];
const repairedMemberships = require('./core/session-meeting-membership.js')
  .restoreMissingMeetingIds(lastPersistedSessions.filter(s => s && !bootOwners.owner(s.hubId || s.id)), bootMeetings);
if (repairedMemberships.length) {
  console.info(`[sessions] restored ${repairedMemberships.length} missing meeting membership(s)`);
  for (const id of repairedMemberships) {
    try {
      bootOwners.editClosed(id, () => {
        const latest = sessionStore.loadSessionFile(id, { strict: true });
        const repaired = lastPersistedSessions.find(s => s && s.hubId === id);
        if (latest && repaired) sessionStore.saveSessionFile(id, { ...latest, meetingId: repaired.meetingId });
      });
    } catch (error) {
      if (error.code !== 'SESSION_OCCUPIED') console.warn('[sessions] membership repair failed:', error.message);
    }
  }
}
let lastPersistedMeetings = bootMeetings;
for (const m of bootMeetings) {
  meetingManager.restoreMeeting(m);
}
// 定时发送（Issue #18 #27，main/scheduled-prompts-service.js）：到点给会话或群聊发预设指令。
// 群聊要等上面恢复完才找得到；首轮巡检推迟 20 秒，让界面先起来、能收到「错过 N 次」提示。
try {
  global.__scheduledPrompts = require('./main/scheduled-prompts-service').createScheduledPromptsMain({
    ipcMain, dataDir: getHubDataDir(), sessionManager, sendToRenderer, logger: console,
    listKnownSessions: () => lastPersistedSessions.map(meta => ({ ...meta, id: meta.hubId || meta.id })),
    loadSessionMeta: id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id) ? require('./core/session-store').loadSessionFile(id, { strict: true }) : null,
    resumeSession: meta => resumeSession(meta),
    submitPrompt: request => promptOperations.submitPrompt(null, request),
    getMeeting: id => meetingManager.getMeeting(id),
    listMeetings: () => meetingManager.getAllMeetings(),
    // 小队、交付、循环、文件工作流两棒之间轮次是空闲的，也要算忙（同「抢救」的判断），否则会插队掐断小队。
    isMeetingBusy: id => !!groupChatDispatcher?.isMeetingTurnInFlight?.(id) || !!require('./main/ipc/groupchat-rescue-handlers.js').workflowBusy({
      loopEngine: global.__loopEngine, deliveryEngine: global.__deliveryEngine,
      devFileEngine: global.__devFileEngine, squadEngine: global.__squadEngine,
    }, id),
    // 与侧栏点开休眠群聊同一做法（renderer.js selectMeeting）：状态改回空闲并通知界面。
    setMeetingIdle: id => { const updated = meetingManager.updateMeeting(id, { status: 'idle' }); if (updated) sendToRenderer('meeting-updated', { meeting: updated }); },
    dispatchMeetingTurn: (id, args) => groupTurnControls.dispatchGroupChatTurn(id, args),
    isRateWaiting: id => resumeCandidates?.service.isRatePending(id) === true,
    startDelayMs: 20000,
  });
  app.once('will-quit', () => { try { global.__scheduledPrompts?.stop?.(); } catch {} });
} catch (error) { console.error('[scheduled-prompts] service unavailable:', error.message); }
// Sidebar classification is presentation metadata, independent of cwd/runtime.
const sidebarFolderStore = require('./core/sidebar-folders').createSidebarFolderStore({ dataDir: getHubDataDir() });
const sidebarFolderEntityExists = key => {
  if (typeof key !== 'string') return false;
  const [type, id] = key.split(':');
  if (type === 'meeting') return !!meetingManager.getMeeting(id);
  return type === 'session' && (!!sessionManager.getSession(id) || lastPersistedSessions.some(s => (s.hubId || s.id) === id));
};
require('./main/ipc/sidebar-folders-handlers').registerSidebarFoldersIpc(ipcMain, {
  store: sidebarFolderStore,
  entityExists: sidebarFolderEntityExists,
  publish: state => sendToRenderer('sidebar-folders:changed', { state }),
});
// Manual archive (2026-11-28): no automatic archiving by default; the first read freezes what the old 1/3-day rule had archived.
const sidebarArchiveStore = require('./core/sidebar-archive').createSidebarArchiveStore({
  dataDir: getHubDataDir(),
  legacyItems: () => [
    ...lastPersistedSessions.map(s => ({ ...s, id: s.hubId || s.id })),
    ...meetingManager.getAllMeetings().map(m => ({ ...m, _isMeeting: true })),
  ],
});
require('./main/ipc/sidebar-archive-handlers').registerSidebarArchiveIpc(ipcMain, {
  store: sidebarArchiveStore,
  publish: state => sendToRenderer('sidebar-archive:changed', { state }),
});
void sidebarArchiveStore.prune(sidebarFolderEntityExists).catch(() => {});   // drop records of deleted sessions/meetings; no write when nothing is stale
// Remembered deleted-folder names of sessions/meetings that were deleted since: prune once at boot.
void sidebarFolderStore.list().then(state => {
  const stale = Object.keys(state.removed || {}).filter(key => !sidebarFolderEntityExists(key));
  if (stale.length) return sidebarFolderStore.forget(stale);
}).catch(() => {});
const { meetingMemberTitlePatch, createMeetingMemberTitleSync } = require('./core/meeting-member-titles');
meetingMemberTitleSync = createMeetingMemberTitleSync({
  getMeeting: id => meetingManager.getMeeting(id),
  readSession: id => sessionManager.getSession(id) || lastPersistedSessions.find(s => (s.hubId || s.id) === id),
  writeSession: id => {
    const live = sessionManager.getSession(id);
    if (live) {
      if (isSessionViewer(live)) return null;
      const current = sessionManager.getSession(id);
      const freshPatch = meetingMemberTitlePatch(current, meetingManager.getMeeting(current?.meetingId));
      if (!freshPatch) return null;
      const updated = sessionManager.updateSessionMeta(id, freshPatch);
      if (updated) sessionStore.markDirty(id, updated);
      return updated;
    }
    return bootOwners.editClosed(id, () => {
      const known = lastPersistedSessions.find(s => (s.hubId || s.id) === id);
      if (!known) return null;
      const stored = sessionStore.loadSessionFile(id, { strict: true }) || known;
      const freshPatch = meetingMemberTitlePatch(stored, meetingManager.getMeeting(stored.meetingId));
      if (!freshPatch) return null;
      sessionStore.saveSessionFile(id, { ...stored, ...freshPatch });
      Object.assign(known, freshPatch);
      return { ...known, id, status: 'dormant' };
    });
  },
  publish: sendToRenderer,
});
// Sidebar derives unopened history labels; only actual title/member changes or
// an opened session write metadata through the ownership-protected sync above.
for (const meeting of meetingManager.getAllMeetings()) meetingMemberTitleSync.rememberMeeting(meeting);
// 2026-09-28: one workflow engine. Idle legacy rooms move to the delivery
// engine once; rooms with a recent unfinished legacy task stay until it ends.
try { require('./core/delivery-migration').migrateAll({ meetingManager, dataDir: getHubDataDir(), logger: console }); }
catch (error) { console.error('[workflow-migration] failed:', error); }

registerMeetingTimelineIpc(ipcMain, {
  meetingManager,
  sendToRenderer,
});

function buildSessionSearchSnapshot() {
  const sessionsById = new Map();
  for (const session of lastPersistedSessions || []) {
    const id = session && (session.hubId || session.id);
    if (id) sessionsById.set(String(id), { ...session, hubId: String(id), status: 'dormant' });
  }
  for (const session of sessionManager.getAllSessions()) {
    const id = session && (session.hubId || session.id);
    if (id) sessionsById.set(String(id), { ...sessionsById.get(String(id)), ...session, hubId: String(id) });
  }
  return {
    sessions: [...sessionsById.values()],
    meetings: typeof meetingManager.getSearchMetadata === 'function'
      ? meetingManager.getSearchMetadata()
      : [],
  };
}

registerArchiveIpc(ipcMain, {
  searchService: sessionSearchService,
  getSearchSnapshot: buildSessionSearchSnapshot,
});
// 文件库与统一搜索（2026-12-11）：文件表在会话搜索子进程的同一个库里；慢源（会议纪要、PPT、Outlook）按需调用现成检索。
require('./main/ipc/filelib-handlers.js').registerFilelibIpc(ipcMain, {
  searchService: sessionSearchService,
  getSearchSnapshot: buildSessionSearchSnapshot,
  shell,
  sendToRenderer,
  getMemos: () => (assistantService && assistantService.memos ? assistantService.memos.all() : null),
  getMeetingStore: () => (companyAssistantService && companyAssistantService.meetings) || null,
  searchMeetings: (store, request) => require('./core/company-assistant/meeting-search').searchMeetings(store, request),
  getPpt: () => (companyAssistantService && companyAssistantService.ppt) || null,
  getOutlook: () => (companyAssistantService && companyAssistantService.deps && typeof companyAssistantService.deps.outlookMailGate === 'function'
    ? companyAssistantService.deps.outlookMailGate() : null),
});
registerSessionReferenceIpc(ipcMain, {
  searchService: sessionSearchService,
  getSearchSnapshot: buildSessionSearchSnapshot,
  getMeeting: meetingId => meetingManager.getMeeting(meetingId),
  onResolved: (filePath, sessionId) => referenceHandoff.noteResolved(filePath, sessionId),
  // Hermes 会话（#143）：在线读内存卡片，休眠读 ACP 历史库。
  readAcpTranscript: (session, id) => {
    const live = sessionManager.getNativeSession?.(id);
    if (live && typeof live.readTranscript === 'function') return live.readTranscript({});
    return require('./core/acp-session').readStoredAcpTranscript({ id, kind: String(session.kind || '').replace(/-resume$/, ''),
      cwd: session.cwd, profileId: session.acpProfileId, storeDir: path.join(require('./core/data-dir').getHubDataDir(), 'acp-history'), throwOnError: true });
  },
});
// Let the renderer and hook server finish their latency-sensitive boot path
// before the worker starts walking transcript directories. Querying search
// earlier still starts the same worker on demand and reports visible progress.
//
// 2026-09-19: five seconds landed squarely on the first prompt of a session —
// the walk covers ~17 GB of provider transcripts, and the user feels it as the
// window stalling just as they start typing. Nothing is lost by waiting: the
// title layer answers from renderer memory throughout, and an explicit search
// still starts the worker immediately.
const sessionSearchPrewarmDelayMs = Math.max(
  250,
  Number(process.env.HUB_SESSION_SEARCH_PREWARM_DELAY_MS) || 30_000,
);
// The first full walk is the one heavy piece of work Hub does on its own
// initiative, so it yields to the user rather than competing with them. A
// prompt just sent means the model is answering and the disk is busy; the walk
// waits for a gap. The wait is capped so a continuously busy Hub still gets its
// index built instead of deferring forever.
let lastPromptSubmittedAt = 0;
const SEARCH_IDLE_GAP_MS = Math.max(0, Number(process.env.HUB_SESSION_SEARCH_IDLE_GAP_MS) || 30_000);
const SEARCH_IDLE_MAX_WAIT_MS = Math.max(
  SEARCH_IDLE_GAP_MS,
  Number(process.env.HUB_SESSION_SEARCH_IDLE_MAX_WAIT_MS) || 5 * 60_000,
);
const delayMs = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
async function waitForSearchIdle() {
  const deadline = Date.now() + SEARCH_IDLE_MAX_WAIT_MS;
  for (;;) {
    const quietFor = Date.now() - lastPromptSubmittedAt;
    if (quietFor >= SEARCH_IDLE_GAP_MS || Date.now() >= deadline) return;
    await delayMs(Math.min(SEARCH_IDLE_GAP_MS - quietFor, 5_000, Math.max(0, deadline - Date.now())));
  }
}
// 第一次全量建索引之前先等电脑键鼠闲置（见 core/session-search-first-build.js）；建好过就直接返回。
async function waitForSearchFirstBuildIdle() {
  if (!sessionSearchService.backgroundHeld) return;
  searchEventLog('search-index-wait-idle', { idleSec: searchFirstBuildIdleSec });
  const waited = await searchFirstBuild.waitForUserIdle({
    getIdleSeconds: () => powerMonitor.getSystemIdleTime(),
    idleSec: searchFirstBuildIdleSec,
    delay: delayMs,
    shouldStop: () => !sessionSearchService.backgroundHeld,
  });
  searchEventLog('search-index-first-build-start', { waitedSec: Math.round(waited.waitedMs / 1000), idleSec: waited.idleSec, ...(waited.stopped ? { by: 'user-search' } : {}) });
  sessionSearchService.releaseBackground();
}
// 低开销模式（2026-11-23）：「后台会话搜索索引」关着时不预热、不监听、不跟着会话完成增量更新；
// 用户搜索时 search() 自带的刷新照样建索引。设置页里打开时调 startSessionSearchBackground() 当场接上。
let sessionSearchBackgroundStarting = false;
function startSessionSearchBackground() {
  if (sessionSearchBackgroundStarting) return;
  sessionSearchBackgroundStarting = true;
  void (async () => {
    await waitForSearchFirstBuildIdle();
    await waitForSearchIdle();
    if (!optionalFeatures.get('searchIndex')) return;
    sessionSearchService.startMaintenance(buildSessionSearchSnapshot);
  })().catch(error => {
    console.warn('[session-search] background maintenance failed:', error && error.message);
  }).finally(() => { sessionSearchBackgroundStarting = false; });
}
const sessionSearchPrewarmTimer = setTimeout(() => {
  if (optionalFeatures.get('searchIndex')) startSessionSearchBackground();
  else searchEventLog('search-index-background-off', {});
}, sessionSearchPrewarmDelayMs);
sessionSearchPrewarmTimer.unref?.();
// Persistent source watchers cover external CLI saves too. Semantic events
// coalesce into the same background queue; the engine owns the shared writer lease.
for (const event of ['turn-complete', 'prompt-submitted', 'turn-aborted', 'turn-error', 'session-bound']) {
  transcriptTap.on(event, payload => {
    if (optionalFeatures.get('searchIndex')) sessionSearchService.queueRefresh(buildSessionSearchSnapshot, payload?.hubSessionId || event);
  });
}
transcriptTap.on('prompt-submitted', () => { lastPromptSubmittedAt = Date.now(); });

// 2026-05-07：loadAndSelfHeal 内部已经写过一次 cleanShutdown=false 的快照，
//   这里不再重复写。原本的"flip flag immediately on boot"语义由 selfHeal 承担。

// 跟踪上一次 persist 的 hubId/meetingId 集合，用于 diff 出"用户主动移除"的条目。
//   stateStore.markRemovedSession 把 id 推到 state-store 的 removed set，
//   merge 时显式删除——不依赖"内存里没有 = 删了"，避免多 Hub 启动期间互相把对方
//   未感知到的条目抹掉。
let _lastPersistedSessionIds = new Set(lastPersistedSessions.map(s => s && s.hubId).filter(Boolean));
let _lastPersistedMeetingIds = new Set(bootMeetings.map(m => m && m.id).filter(Boolean));

registerPersistenceIpc(ipcMain, {
  sessionManager,
  bootWasClean,
  getLiveSession: id => sessionManager.getSession(id),
  getImmersiveByMeeting: () => _immersiveByMeeting,
  getLastPersistedMeetingIds: () => _lastPersistedMeetingIds,
  getLastPersistedMeetings: () => lastPersistedMeetings,
  getLastPersistedSessionIds: () => _lastPersistedSessionIds,
  getLastPersistedSessions: () => lastPersistedSessions,
  meetingManager,
  meetingStore,
  sessionStore,
  setLastPersistedMeetingIds: (ids) => { _lastPersistedMeetingIds = ids; },
  setLastPersistedMeetings: (meetings) => { lastPersistedMeetings = meetings; },
  setLastPersistedSessionIds: (ids) => { _lastPersistedSessionIds = ids; },
  setLastPersistedSessions: (sessions) => { lastPersistedSessions = sessions; },
  stateStore,
});

titleService = require('./main/session-title-service').createTitleService({
  sessionManager, meetingManager, sessionStore, meetingStore, stateStore, sendToRenderer,
  getLastPersistedSessions: () => lastPersistedSessions,
  setLastPersistedSessions: rows => { lastPersistedSessions = rows; _lastPersistedSessionIds = new Set(rows.map(row => row.hubId)); },
  getLastPersistedMeetings: () => lastPersistedMeetings,
  setLastPersistedMeetings: rows => { lastPersistedMeetings = rows; },
  onSessionRenamed: (id, title) => global.__teamService?.onSessionRenamed?.(id, title),
});
ipcMain.handle('session:rename-title', (_event, request) => titleService.rename(request));

registerResumeSessionIpc(ipcMain, { resumeSession });
require('./main/ipc/remote-linux-handlers.js').registerRemoteLinuxIpc(ipcMain, {
  getMainWindow: () => mainWindow, getHubDataDir, sessionManager, registerSessionForTap, sendToRenderer,
});

const hubRestart = require('./main/ipc/hub-restart-handlers').registerHubRestartIpc(ipcMain, {
  app, sessionManager, meetingManager, sessionStore, stateStore, getHubDataDir,
  resumeSession, groupChatDispatcher, sendToRenderer, shutdown:beginGracefulHubShutdown, transcriptTap,
  relaunchHub: relaunchHubClean,
  flushState:clean => stateStore.saveForRestart({version:1,cleanShutdown:clean,
    sessions:lastPersistedSessions,meetings:meetingManager.getAllMeetings(),immersiveByMeeting:_immersiveByMeeting}),
});

const imageDir = require('./core/data-dir.js').getHubImageDir();
sharedCpuUtility = registerAppUtilityIpc(ipcMain, {
  clipboard,
  crypto,
  fs,
  getHookPort: () => hookPort,
  portDiagnosis: () => fallbackMessage(hookBinding),
  getMainWindow: () => mainWindow,
  getNetworkEgressStatus: options => networkEgressMonitor.getStatus(options),
  acknowledgeNetworkEgressChange: () => networkEgressMonitor.acknowledgeForeignChange(),
  imageDir,
  path,
  app,
  vpnTrafficDir: path.join(getHubDataDir(), 'traffic'),
  // 底栏「分享」（2026-12-09）：分享配置从内源 Pages 读，缓存放数据目录。
  hubShare: { dataDir: getHubDataDir(), fetchImpl: (...args) => require('electron').net.fetch(...args) },
})?.cpuUtility || null;

// 全机残留回收。多个 Hub 实例共用同一个数据目录，所以任何一个实例打开这张卡片
// 看到的都是「整台电脑」的情况，而不只是自己名下那点进程。
// v1 只读：出清单 + 生成可审阅的预演脚本，Hub 自己不杀任何进程。
registerProcessReclaimIpc(ipcMain, {
  getSessionManager: () => sessionManager,
  getDataDir: () => getHubDataDir(),
  logger: console,
});

// 底部状态条 CPU/内存/硬盘区点开的「释放内存」面板：按会话认领进程，结束残留或休眠空闲会话。
registerMemoryReleaseIpc(ipcMain, {
  app,
  appVersion: app.getVersion(),
  dataDir: getHubDataDir(),
  getSessionManager: () => sessionManager,
  getChildStatus: () => childLifecycle.status(),
  logger: console,
});
// R59 内存紧张就地提示：每分钟看一次整机内存，紧张时在会话栏和启动中心提示「几个闲着、约占多少」，一键休眠闲着的（main/memory-pressure-watch.js）。
const memoryPressureWatch = require('./main/memory-pressure-watch').createMemoryPressureWatch({
  getSessionManager: () => sessionManager,
  isLowOverheadOn: () => { try { return optionalFeatures.lowOverhead() === true; } catch { return false; } },
  send: payload => sendToRenderer('memory-pressure:changed', payload),
  // 受保护会话（同自动休眠与低开销软上限）+ 组队负责人与成员（组队流程自己休眠和唤醒）。
  getProtectedSessionIds: () => {
    const ids = collectProtectedSessionIds({
      agentLeagueBridge, groupChatDispatcher, loopEngine: global.__loopEngine, meetingManager, studyBridge,
      getCompanyMeetings: () => companyAssistantService && companyAssistantService.meetings,
      getWelinkLinkedIds: () => welinkLinkDetector.protectedIds(),
    });
    for (const [sid, s] of sessionManager?.sessions?.entries?.() || []) {
      if (s?.info?.hubTeamMember || global.__teamService?.teamOfMember?.(sid) || global.__teamService?.teamOfLead?.(sid)) ids.add(sid);
    }
    return ids;
  },
  // 只供隔离 E2E：AI_HUB_E2E_MEMORY_USAGE=0.91 假装整机内存占用 91%（不影响内存压力自动休眠，那边仍读真实值）。
  ...(process.env.CLAUDE_HUB_E2E === '1' && Number(process.env.AI_HUB_E2E_MEMORY_USAGE) > 0
    ? { osApi: { totalmem: () => require('os').totalmem(), freemem: () => require('os').totalmem() * (1 - Number(process.env.AI_HUB_E2E_MEMORY_USAGE)) } } : {}),
});
afterStartupProceed(() => { try { memoryPressureWatch.start(); } catch (error) { console.warn('[memory-pressure] start failed:', error && error.message); } });
// 卡片成员（每人一个 serve）不设人数上限：新建时按启动中心同一口径的内存预估，紧张就提示并给一键休眠（core/session-manager.js）。
sessionManager.memberCardMemoryCheck = () => memoryPressureWatch.preflight({ kind: 'codeagent', runMode: 'serve', floorBytes: currentTierPolicy().memoryFloorBytes });
ipcMain.handle('memory-pressure:state', async () => {
  try { return { ok: true, ...(await memoryPressureWatch.check({ measure: true })) }; } catch (error) { return { ok: false, error: error && error.message }; }
});
// 新建会话前预估（2026-12-03，轻载 / 标准档且低开销模式开着）：只提示、不阻拦；高配档恒为不提示。
ipcMain.handle('memory-pressure:preflight', (_event, request = {}) => {
  try {
    const tp = currentTierPolicy();
    if (!tp.newSessionPreflight) return { ok: true, warn: false, tier: tp.tier };
    return { ...memoryPressureWatch.preflight({ kind: String(request?.kind || ''), runMode: String(request?.runMode || ''), floorBytes: tp.memoryFloorBytes }), tier: tp.tier };
  } catch (error) { return { ok: false, warn: false, error: error && error.message }; }
});
ipcMain.handle('memory-pressure:suspend-oldest', async (_event, request = {}) => {
  try { return await memoryPressureWatch.suspendOldest(Number(request?.count) || 1); } catch (error) { return { ok: false, error: error && error.message, requested: 0 }; }
});
ipcMain.handle('memory-pressure:suspend-idle', async () => {
  try { return await memoryPressureWatch.suspendIdle(); } catch (error) { return { ok: false, error: error && error.message }; }
});
registerDesktopOrganizerIpc(ipcMain, { dataDir: getHubDataDir(), shell });
registerDiskReleaseIpc(ipcMain, {
  app,
  dataDir: getHubDataDir(),
});

// 驾驶舱 UI 删了，但这个服务还留着：工作台「最近文件」卡的 Git 变更来自它的 overview。
const workbenchOperationsService = createWorkbenchOperationsService({
  dataDir: getHubDataDir(),
  getConfig: getHubConfig,
});
registerWorkbenchOperationsIpc(ipcMain, {
  service: workbenchOperationsService,
  logger: console,
});

registerPathIpc(ipcMain);
ipcMain.handle('community:setup', () => require('./core/community-setup').inspectSetupAsync({ packaged: app.isPackaged }));
// 环境体检（5.5.24，main/ipc/env-check-handlers.js）：设置菜单「环境体检」一屏列出各外部工具与本机条件；各服务按需取，没有的项自动不出。
let cliLatestVersions = () => ({});   // 一键安装器建好后换成它的（下方「CLI 一键安装」）
const firstRunEnvCheck = require('./main/ipc/env-check-handlers').registerEnvCheckIpc(ipcMain, {
  dataDir: getHubDataDir,
  send: (channel, state) => sendToRenderer(channel, state),
  version: () => require('./core/distribution').editionVersion || app.getVersion(),
  isCompany: () => require('./core/company-api-config').isCompany(),
  assistant: () => companyAssistantService,
  ...(require('./core/company-api-config').isCompany() ? {
    proxy: () => {
      let enabled = false;
      try { enabled = !!companyProxyService.isEnabled(); } catch { enabled = false; }
      return { enabled, status: lanPoolService.clientProxyStatus() || companyProxyService.status() };
    },
    proxyRestart: () => lanPoolService.client()?.enabled ? lanPoolService.snapshot({ force: true }) : companyProxyService.restart(),
  } : {}),
  ...(require('./core/distribution').updateConfig ? { appUpdate: () => appUpdateControllerRef } : {}),
  getConfig: () => require('./core/hub-config').getConfig(),
  locator: () => require('./core/harness-locator').get(),
  cliLatest: () => cliLatestVersions(),
  portDiagnosis: () => fallbackMessage(hookBinding),
  openExternal: url => shell.openExternal(url),
  openPath: dir => shell.openPath(dir),
  discoverAttendanceDomain: () => {
    const s = companyAttendanceService?.settings();
    return s?.domain ? { domain: s.domain, from: s.domainFrom } : require('./core/company-domain').knownDomain(getHubDataDir());
  },
  probeAttendancePage: async () => {
    const { probePage, attendanceFetch } = require('./core/app-update/canary-network');
    const domain = companyAttendanceService?.settings()?.domain || require('./core/company-domain').knownDomain(getHubDataDir()).domain;
    const url = require('./core/company-attendance/service').attendanceUrl(domain);
    return probePage(url, { fetchImpl: attendanceFetch(require('electron').session) });
  },
});
// 首次启动准备页（core/first-run-prep.js）：第一次把该查的查完存下，以后打开不用等。
require('./main/ipc/first-run-handlers').registerFirstRunIpc(ipcMain, {
  dataDir: getHubDataDir,
  isCompany: () => require('./core/company-api-config').isCompany(),
  send: (channel, event) => sendToRenderer(channel, event),
  envCheck: () => firstRunEnvCheck.run(),
  toolDiscovery: () => toolDiscovery,
  proxyService: companyProxyService,
  lanPool: () => lanPoolService,
  systemProxy: () => require('electron').session.defaultSession.resolveProxy('https://example.com/'),
  fetchImpl: (...args) => require('electron').net.fetch(...args),
});

// --- Hook HTTP server ---
// Receives POSTs from ~/.claude/scripts/session-hub-hook.py when Claude Code
// fires lifecycle hooks. Forwards compact observations to the renderer's
// RuntimeTruth reducer; the hook request never blocks on transcript parsing
// except for the final Stop preview fallback.
let hubAccountsService = null;
const hookServer = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');

  // 社区版的 hook 由 PowerShell 原样转发 CLI 的载荷（scripts/session-hub-hook.ps1），
  // 字段提取在这里做（core/hook-payload.js），之后与 Python 版走同一条处理路径。
  const rawHookEvent = req.method === 'POST' && /^\/api\/hook-raw\/[a-z-]+$/.test(req.url)
    ? req.url.slice('/api/hook-raw/'.length) : null;
  if (rawHookEvent) req.url = '/api/hook/' + rawHookEvent;
  // 组队成员危险动作硬拦（main/team/member-guard.js）：成员的同步 PreToolUse hook 原样转发载荷来问放不放行；出任何错都放行。
  if (req.method === 'POST' && req.url === '/api/member-guard') {
    require('./main/team/member-guard').handleHttp(req, res, { hookToken: HOOK_TOKEN, getGuard: () => global.__memberGuard });
    return;
  }
  const isHook = req.method === 'POST' && req.url.startsWith('/api/hook/');
  const isStatus = req.method === 'POST' && req.url === '/api/status';
  const isTeam = req.method === 'POST' && req.url === '/api/team';
  // hub 命令（core/hub-cli，2026-11-28 移植）：与组队同一套会话身份。
  const isHubCli = req.method === 'POST' && req.url === '/api/hub';
  const isNativeOwnership = req.method === 'POST' && req.url === '/api/native-ownership';
  const isResearchAccount = false;
  // 2026-05-16 maintainer：防卡死 — 外部 HTTP 救援入口，tools/hub-escape.ps1 调
  const isEscapeHome = req.method === 'POST' && req.url === '/api/escape-home';
  // 网页圆桌 MCP（core/web-roundtable）经这里用「AI 网页」的登录提问（2026-10-28）。令牌在 Hub 控制文件里，只有本机同一用户能读。
  const isWebAsk = req.method === 'POST' && ['/api/web-ask', '/api/web-ask-status', '/api/web-ask-collect'].includes(req.url);
  // 多开提示（core/hub-instance-prompt.js，2026-11-20）：后开的 Hub 问「你还在吗」（ping）、请求「切到前台」（focus）。令牌同控制文件。
  const isInstanceFocus = req.method === 'POST' && req.url === '/api/instance-focus';
  const isResearchFetch = false;
  // plan 2026-05-05 阶段 0: 群聊记忆 MCP 回调（loopback）。
  if (!isTeam && !isHubCli && !isHook && !isStatus && !isResearchFetch && !isEscapeHome && !isNativeOwnership && !isResearchAccount && !isWebAsk && !isInstanceFocus) {
    res.writeHead(404); res.end('{}'); return;
  }

  // Cap body size at 16KB — statusline payloads are tiny, hooks tinier.
  // Raw hook payloads are untruncated CLI JSON (tool output included), so they
  // get a larger cap and are decoded once, after all chunks arrive.
  if (rawHookEvent && String(req.headers['x-hub-token'] || '') !== HOOK_TOKEN) {
    res.writeHead(403); res.end('{}'); req.resume(); return;
  }
  let body = '';
  const rawChunks = [];
  let rawBytes = 0;
  let tooBig = false;
  req.on('data', (c) => {
    if (tooBig) return;
    if (rawHookEvent) {
      rawBytes += c.length;
      if (rawBytes > 8 * 1024 * 1024) { tooBig = true; return; }
      rawChunks.push(c);
      return;
    }
    // 网页提问的问题最长 12 万字，单独放宽到 1MB。
    // 组队消息与 hub 命令的任务正文最长 2 万字，放宽到 256KB。
    if (body.length + c.length > (isWebAsk ? 1024 * 1024 : (isTeam || isHubCli) ? 256 * 1024 : 16384)) { tooBig = true; return; }
    body += c;
  });
  req.on('end', async () => {
    if (tooBig) { res.writeHead(413); res.end('{}'); return; }
    let parsed;
    if (rawHookEvent) {
      parsed = require('./core/hook-payload').normalizeHookPayload(rawHookEvent, Buffer.concat(rawChunks), {
        sessionId: String(req.headers['x-hub-session'] || ''),
        token: String(req.headers['x-hub-token'] || ''),
        codexAccountAttempt: String(req.headers['x-hub-codex-account-attempt'] || ''),
      });
      if (!parsed) { res.writeHead(200); res.end('{}'); return; }
    } else {
      try { parsed = JSON.parse(body || '{}'); } catch { parsed = {}; }
    }
    if (isHubCli) {
      const response = await require('./main/team/route').handleTeamRequest({ parsed, hookToken: HOOK_TOKEN, teamTokenFor, service: global.__hubCli, unavailable: 'hub 命令服务没有启动', serveClaim: serveClaimFor(req) });
      res.writeHead(response.statusCode); res.end(JSON.stringify(response.body));
      return;
    }
    if (isTeam) {
      const response = await require('./main/team/route').handleTeamRequest({ parsed, hookToken: HOOK_TOKEN, teamTokenFor, service: global.__teamService, serveClaim: serveClaimFor(req) });
      res.writeHead(response.statusCode); res.end(JSON.stringify(response.body));
      return;
    }
    if (isWebAsk) {
      if (parsed.token !== HOOK_TOKEN) { res.writeHead(403); res.end('{}'); return; }
      if (!webRoundtable) { res.writeHead(503); res.end(JSON.stringify({ error: 'AI 网页没有启动' })); return; }
      try {
        const result = req.url === '/api/web-ask' ? webRoundtable.askOne({ provider: String(parsed.provider || ''), prompt: parsed.prompt, url: String(parsed.url || ''), member: String(parsed.member || '') })
          : req.url === '/api/web-ask-collect' ? await webRoundtable.askCollect({ id: String(parsed.id || ''), force: parsed.force === true })
          : webRoundtable.askStatus({ id: String(parsed.id || '') });
        res.writeHead(200); res.end(JSON.stringify(result));
      } catch (e) { res.writeHead(e && e.code === 'WEB_OWNER' ? 409 : 400); res.end(JSON.stringify({ error: String((e && e.message) || e), code: e && e.code })); }
      return;
    }
    if (isNativeOwnership) {
      if (parsed.token !== HOOK_TOKEN) { res.writeHead(403); res.end('{}'); return; }
      // Main owns these identities. A restore must not wake every other
      // renderer or serialize its full session catalogue and prompt drafts.
      const sessions = [...sessionManager.sessions.values()].map(({info:s,pty}) => ({
        id:s.id, kind:s.kind, codexSid:s.codexSid, ccSessionId:s.ccSessionId, runtimeBackend:s.runtimeBackend,
        sharedRuntime:pty?.sharedRuntime===true,
      }));
      res.writeHead(200); res.end(JSON.stringify({ pid:process.pid, sessions })); return;
    }
    if (isInstanceFocus) {
      if (parsed.token !== HOOK_TOKEN) { res.writeHead(403); res.end('{}'); return; }
      // 正在退出（更新重启、远程重启的老进程还在收尾）不算「在运行」，后开的那个就不提示。
      const shuttingDown = shutdownDrainState !== 'idle' || !!shutdownDrainPromise;
      const startedAt = HUB_PROCESS_STARTED_AT;
      if (parsed.action === 'focus') {
        if (shuttingDown) {
          res.writeHead(503); res.end(JSON.stringify({ ok: false, shuttingDown, error: '这个 Hub 正在退出' })); return;
        }
        if (!mainWindow || mainWindow.isDestroyed()) {
          // 2 秒内连点场景：先开的 Hub 已写控制文件但主窗口仍在创建中，登记待前置，建完窗口立即拉到前台。
          if (!mainWindowCreatedOnce) {
            pendingInstanceFocus = true;
            console.log('[multi-open] 后开的 Hub 请求切到这里，主窗口创建后立即拉到前台');
            res.writeHead(200); res.end(JSON.stringify({ ok: true, pending: true, pid: process.pid, startedAt })); return;
          }
          res.writeHead(503); res.end(JSON.stringify({ ok: false, shuttingDown, error: '窗口不在' })); return;
        }
        const focused = bringPrimaryWindowToFront();
        console.log('[multi-open] 后开的 Hub 请求切到这里，已拉到前台');
        res.writeHead(200); res.end(JSON.stringify({ ok: !!focused, pid: process.pid, startedAt })); return;
      }
      res.writeHead(200); res.end(JSON.stringify({ ok: true, pid: process.pid, shuttingDown, startedAt })); return;
    }
    // 2026-05-16 maintainer：外部 HTTP 救援 — tools/hub-escape.ps1 调这条路由触发 escapeToHome()
    if (isEscapeHome) {
      if (parsed.token !== HOOK_TOKEN) {
        console.warn('[escape-home] 403 wrong token from', req.socket && req.socket.remoteAddress);
        res.writeHead(403); res.end('{}'); return;
      }
      // 检查 renderer 真的可达 — mainWindow.isDestroyed() 不够，renderer 进程 crash 时
      // webContents.send 会静默 drop。这种场景下回 503 让 ps1 提示"需手动重启 Hub"。
      const rendererReachable = mainWindow && !mainWindow.isDestroyed()
        && mainWindow.webContents && !mainWindow.webContents.isCrashed();
      if (!rendererReachable) {
        console.warn('[escape-home] renderer unreachable (destroyed or crashed) — endpoint returns 503');
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, pid: process.pid, error: 'renderer unreachable' }));
        return;
      }
      console.log('[escape-home] HTTP triggered');
      // 2026-05-17 maintainer：主 webContents 可能已被外部 URL navigate 走（renderer 跑的
      //   是远程网页，preload IPC 失效，sendToRenderer('escape-home') 收不到）。
      //   此时直接 loadFile 拉回 index.html — Hub 主进程没死，session 子进程没丢，
      //   只是 renderer 重新初始化从 state.json 恢复。
      const currentUrl = mainWindow.webContents.getURL();
      const navigatedAway = !currentUrl.startsWith('file:') || !currentUrl.includes('/renderer/index.html');
      if (navigatedAway) {
        console.warn('[escape-home] main webContents has been navigated to', currentUrl, '→ loadFile back to index.html');
        hangStackOptIn?.arm();
        mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, pid: process.pid, recovered: 'loadFile', from: currentUrl }));
        return;
      }
      sendToRenderer('escape-home');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, pid: process.pid }));
      return;
    }
    if (parsed.token !== HOOK_TOKEN) {
      res.writeHead(403); res.end('{}'); return;
    }
    let hookTargetSession = parsed.sessionId ? sessionManager.getSession(parsed.sessionId) : null;
    // Instruction receipts are observability only, never native turn authority.
    if(isHook && req.url==='/api/hook/instructions-loaded') {
      try {
        const accepted=await sessionManager.memoryService?.nativeEvidence.loaded(hookTargetSession,parsed);
        res.writeHead(accepted?200:202,{'Content-Type':'application/json'});res.end(JSON.stringify({accepted:!!accepted}));
      } catch(error) {console.error('[memory] instruction hook failed:',error);res.writeHead(500);res.end('{"error":"instruction-receipt-failed"}');}
      return;
    }
    if (isHook && hookTargetSession && isPtyCodexSession(hookTargetSession)) {
      let outcome;
      try { outcome = await handleCodexPtyHook(hookTargetSession, req.url.slice('/api/hook/'.length), parsed); }
      catch (error) {
        console.error('[codex hook] handling failed:', error);
        res.writeHead(500); res.end('{"error":"codex-hook-failed"}'); return;
      }
      res.writeHead(outcome && outcome.ignored ? 202 : 200); res.end(JSON.stringify(outcome || {})); return;
    }
    if (hookTargetSession && require('./core/codex-native-runtime').isCodexSession(hookTargetSession)) {
      res.writeHead(202); res.end('{"ignored":"codex-native-only"}'); return;
    }
    if (isHook && hookTargetSession?.runtimeBackend === 'claude-stream-json') {
      res.writeHead(202); res.end('{"ignored":"native-protocol-authority"}'); return;
    }
    if (parsed.sessionId && hookTargetSession) {
      if (isHook) {
        const event = req.url.slice('/api/hook/'.length);
        const eventAt = Date.now();
        let boundClaudeSessionId = String(hookTargetSession.ccSessionId || '');
        const incomingClaudeSessionId = String(parsed.claudeSessionId || '');
        const hookPid = codeagentProcessLineage.positivePid(req.headers['x-hub-hook-pid']);
        let cliProcessId = null;
        const processToken = sessionManager.getSessionProcessToken?.(parsed.sessionId) || null;
        const applyClaudeIdentityRebind = verdict => {
          const previousClaudeSessionId = boundClaudeSessionId;
          const updated = updateSessionTranscriptBinding(parsed.sessionId, {
            ccSessionId: incomingClaudeSessionId, transcriptPath: parsed.transcriptPath, cwd: parsed.cwd,
            rebindPrefixFork: true,
          });
          if (!updated || updated.ccSessionId !== incomingClaudeSessionId) return false;
          boundClaudeSessionId = incomingClaudeSessionId;
          claudeIdentitySwitch.commitRebind(parsed.sessionId, incomingClaudeSessionId, cliProcessId, processToken);
          if (parsed.transcriptPath) void transcriptTap.watchClaudeTranscript(parsed.sessionId, parsed.transcriptPath, { turnId: null, newTurn: false });
          console.log(`[claude hook] ${parsed.sessionId.slice(0, 8)} follows CLI identity `
            + `${previousClaudeSessionId.slice(0, 8)} -> ${incomingClaudeSessionId.slice(0, 8)} (${parsed.source || event}${verdict.via ? '/' + verdict.via : ''})`);
          logCodeAgentIdentity(hookTargetSession, 'identity-rebound', {
            bound: previousClaudeSessionId.slice(0, 8), incoming: incomingClaudeSessionId.slice(0, 8),
            source: parsed.source || null, via: verdict.via || null, hook: event,
          });
          sessionManager.emit('claude-identity-switched', {
            sessionId: parsed.sessionId, to: incomingClaudeSessionId,
            source: parsed.source || null, cycleId: verdict.cycleId || null,
            codeagentReset: verdict.via === 'same-process' || verdict.via === 'verified-top-level'
              || verdict.via === 'armed-reset' || parsed.source === 'new',
          });
          sendToRenderer('claude-identity-switched', {
            sessionId: parsed.sessionId, from: previousClaudeSessionId, to: incomingClaudeSessionId,
            source: parsed.source || null, transcriptPath: parsed.transcriptPath || null, at: eventAt,
          });
          return true;
        };
        if (!parsed.agentId) {
          const identityRejected = codeAgentIdentityRejection(parsed.sessionId, hookTargetSession, {
            ccSessionId: incomingClaudeSessionId, transcriptPath: parsed.transcriptPath,
          });
          if (identityRejected) {
            console.warn(`[codeagent hook] ignored ${identityRejected} for ${parsed.sessionId.slice(0, 8)} (${event})`);
            res.writeHead(202); res.end(JSON.stringify({ ignored: identityRejected })); return;
          }
        }
        let initialCwdMismatch = false;
        let initialTranscriptBucketMismatch = false;
        if (!boundClaudeSessionId && parsed.cwd && hookTargetSession.cwd) {
          try { initialCwdMismatch = !sameWorkDir(parsed.cwd, hookTargetSession.cwd); } catch {}
        }
        if (!boundClaudeSessionId && parsed.transcriptPath && hookTargetSession.cwd) {
          try { initialTranscriptBucketMismatch = !transcriptBucketMatches(parsed.transcriptPath, hookTargetSession.cwd); } catch {}
        }
        // 公司 Code Agent 不认 --session-id，Hub 启动时无法预定身份（core/codeagent-config.js）。
        // 待绑定期间（新建、分支、没有记录可恢复的重启），工作目录与记录所在目录都对得上的第一个
        // 顶层 hook 才能绑定；分支不接受父身份，编号必须与记录文件一致。绑定成功后再撤销 pending。
        // 子代理（agentId）和在会话里另起的 CLI（目录不同）不会被当成本人。
        if (hookTargetSession.codeagentIdentityPending === true && isCodeAgentKind(hookTargetSession.kind)
            && !parsed.agentId && incomingClaudeSessionId && hookTargetSession.cwd) {
          let sameCwd = false;
          let sameBucket = !parsed.transcriptPath;
          try { sameCwd = !parsed.cwd || sameWorkDir(parsed.cwd, hookTargetSession.cwd); } catch {}
          try { if (parsed.transcriptPath) sameBucket = transcriptBucketMatches(parsed.transcriptPath, hookTargetSession.cwd); } catch {}
          if (sameCwd && sameBucket) {
            const bound = updateSessionTranscriptBinding(parsed.sessionId, {
              ccSessionId: incomingClaudeSessionId, transcriptPath: parsed.transcriptPath, cwd: parsed.cwd,
              codeagentIdentityPending: false,
            });
            if (bound && bound.ccSessionId === incomingClaudeSessionId) {
              boundClaudeSessionId = incomingClaudeSessionId;
              console.log(`[codeagent hook] ${parsed.sessionId.slice(0, 8)} bound to CLI identity ${incomingClaudeSessionId.slice(0, 8)} (${event})`);
              logCodeAgentIdentity(hookTargetSession, 'identity-bound', { incoming: incomingClaudeSessionId.slice(0, 8), hook: event });
              if (parsed.transcriptPath) void transcriptTap.watchClaudeTranscript(parsed.sessionId, parsed.transcriptPath, { turnId: null, newTurn: false });
              if (event === 'session-start') { res.writeHead(200); res.end(JSON.stringify({ ok: true, identity: 'bound' })); return; }
            } else {
              sessionManager.updateSessionMeta(parsed.sessionId, { codeagentIdentityPending: true });
            }
          }
        }
        // PTY Claude 的身份生命周期：/clear、/resume、退出后重启都会换 session_id。
        // 只有当前绑定的会话先发出 SessionEnd，随后的新 SessionStart 才允许改绑；
        // 其余不同 id 的事件照旧按嵌套进程/子代理拒收（core/claude-identity-switch.js）。
        // /compact 的提交确认。PreCompact 是周期开始，带 trigger、custom_instructions（/compact 的参数）
        // 和 prompt_id；压缩完成后的 SessionStart(source=compact) 是同一周期（同一 prompt_id）的结束。
        // 谁被确认由 core/claude-local-command-acks 按参数与周期决定（R7）。不转给 renderer。
        const compactSignal = hookTargetSession.agentRuntime === 'pty' && !parsed.agentId
          && (event === 'pre-compact' || (event === 'session-start' && parsed.source === 'compact'))
          && (!boundClaudeSessionId || incomingClaudeSessionId === boundClaudeSessionId);
        if (compactSignal) {
          for (const lane of Object.values(companyAssistantService?.lanes || {})) if (lane.job?.sessionId === parsed.sessionId) lane.job.meterCompacted = true; // 三条队列（5.5.11）各自有在答的任务
          sessionManager.emit('claude-local-command-ack', {
            sessionId: parsed.sessionId, command: 'compact',
            phase: event === 'pre-compact' ? 'start' : 'end',
            cycleId: parsed.promptId || null,
            args: event === 'pre-compact' && typeof parsed.customInstructions === 'string' ? parsed.customInstructions : null,
            trigger: parsed.trigger || null,
          });
        }
        // 桌宠的终端等待记账：压缩、换身份（/clear、恢复）这几条会提前返回，先在这里清掉（AG 复审）。
        if (!parsed.agentId && (event === 'pre-compact' || event === 'session-start' || event === 'session-end')) { try { hubPetPtyWait.clear(parsed.sessionId); } catch { /* ignore */ } }
        if (event === 'pre-compact') { res.writeHead(200); res.end('{"ok":true}'); return; }
        // CodeAgent PTY 收到不同 session_id 的 session-start / prompt 时，从仍存活的 hook 回调进程（X-Hub-Hook-Pid）
        // 沿父进程链反查触发它的真实 CLI 进程号并核验其是否为本 PTY 顶层 CLI；正常同 id hook 不触发任何进程查询。
        let topLevelCheck = null;
        if (hookTargetSession.agentRuntime === 'pty' && isCodeAgentKind(hookTargetSession.kind)
            && (event === 'session-start' || event === 'prompt') && !parsed.agentId
            && boundClaudeSessionId && incomingClaudeSessionId && boundClaudeSessionId !== incomingClaudeSessionId
            && hookPid && codeAgentSwitchLocationOk(parsed, hookTargetSession)) {
          const ptyPid = sessionManager.getSessionPtyPid?.(parsed.sessionId) || null;
          if (ptyPid) {
            const lineage = await codeagentProcessLineage.verifyHookCodeAgentLineage(ptyPid, hookPid);
            topLevelCheck = lineage && lineage.status ? lineage.status : 'unavailable';
            cliProcessId = lineage && lineage.cliPid ? lineage.cliPid : null;
            const refreshed = sessionManager.getSession(parsed.sessionId);
            const refreshedToken = sessionManager.getSessionProcessToken?.(parsed.sessionId) || null;
            if (!refreshed || refreshed.agentRuntime !== 'pty' || (processToken && refreshedToken !== processToken)) {
              res.writeHead(202); res.end('{"ignored":"session-changed"}'); return;
            }
            hookTargetSession = refreshed;
            boundClaudeSessionId = String(refreshed.ccSessionId || '');
          } else {
            topLevelCheck = 'unavailable';
          }
        }
        if ((event === 'session-start' || event === 'session-end') && hookTargetSession.agentRuntime === 'pty') {
          const verdict = claudeIdentitySwitch.observe(parsed.sessionId, {
            event, boundId: boundClaudeSessionId, incomingId: incomingClaudeSessionId,
            source: parsed.source || null, reason: parsed.reason || null, agentId: parsed.agentId || null,
            promptId: parsed.promptId || null, processId: cliProcessId, processToken, topLevelCheck,
            hasProcessEvidence: !!hookPid,
            endOptional: event === 'session-start' && isCodeAgentKind(hookTargetSession.kind)
              && !!boundClaudeSessionId && codeAgentSwitchLocationOk(parsed, hookTargetSession),
          });
          if (verdict.action === 'rebind') {
            if (!applyClaudeIdentityRebind(verdict)) {
              verdict.action = 'ignore';
              verdict.why = 'rebind-rejected';
            }
          } else if (verdict.action === 'ignore' && verdict.why !== 'no-identity') {
            console.warn(`[claude hook] ignored ${event} for ${parsed.sessionId.slice(0, 8)}: ${verdict.why}`);
            if (incomingClaudeSessionId && boundClaudeSessionId && incomingClaudeSessionId !== boundClaudeSessionId) logCodeAgentIdentity(hookTargetSession, 'identity-switch-rejected', {
              bound: boundClaudeSessionId.slice(0, 8), incoming: incomingClaudeSessionId.slice(0, 8), why: verdict.why, source: parsed.source || null,
              note: '续接异常：CLI 换了对话号，Hub 没有跟上，下次恢复可能接回换号前的对话' });
          }
          res.writeHead(200); res.end(JSON.stringify({ ok: true, identity: verdict.action })); return;
        }
        // CodeAgent /new、/clear 后发首句时，SessionStart(source=startup) 与 UserPromptSubmit 可能仅隔数毫秒且乱序到达；
        // 若 UserPromptSubmit 抢先到达且经 hook 进程链核验（或进程枚举不可用时经刚输入重置命令）通过，立即跟随改绑，不误丢本轮提问。
        if (event === 'prompt' && hookTargetSession.agentRuntime === 'pty' && isCodeAgentKind(hookTargetSession.kind)
            && !parsed.agentId && boundClaudeSessionId && incomingClaudeSessionId
            && boundClaudeSessionId !== incomingClaudeSessionId && codeAgentSwitchLocationOk(parsed, hookTargetSession)) {
          const promptVerdict = claudeIdentitySwitch.observe(parsed.sessionId, {
            event: 'prompt', boundId: boundClaudeSessionId, incomingId: incomingClaudeSessionId,
            source: 'startup', agentId: null, endOptional: true, processId: cliProcessId, processToken, topLevelCheck,
            hasProcessEvidence: !!hookPid,
          });
          if (promptVerdict.action === 'rebind') applyClaudeIdentityRebind(promptVerdict);
        }
        if ((boundClaudeSessionId && incomingClaudeSessionId
              && boundClaudeSessionId !== incomingClaudeSessionId)
            || initialCwdMismatch || initialTranscriptBucketMismatch) {
          // Descendant/parallel Claude processes inherit environment variables.
          // A mismatched native session or first-hook cwd is not evidence for
          // this Hub session, even when it inherited the correct local token.
          console.warn(`[claude hook] ignored foreign ${event} for ${parsed.sessionId.slice(0, 8)}`
            + ` (${initialCwdMismatch ? 'cwd' : initialTranscriptBucketMismatch ? 'transcript-dir' : 'native-id'})`);
          logCodeAgentIdentity(hookTargetSession, 'identity-foreign-hook', { bound: String(boundClaudeSessionId || '').slice(0, 8) || null,
            incoming: String(incomingClaudeSessionId || '').slice(0, 8) || null, why: initialCwdMismatch ? 'cwd' : initialTranscriptBucketMismatch ? 'transcript-dir' : 'native-id' });
          res.writeHead(202); res.end('{"ignored":"foreign-session"}'); return;
        }
        // Prefer the UserPromptSubmit payload's `prompt` field when present —
        // it's the just-submitted text and doesn't depend on CC having flushed
        // the new transcript entry to disk. For Stop events (no `prompt` in
        // payload) fall back to reading the transcript JSONL tail (async —
        // long transcripts used to block the main-process event loop).
        let latestUserMessage = null;
        // Claude Code 在后台任务结束或 Monitor 出事件时自己注入 <task-notification> 续跑，
        // 也会发 UserPromptSubmit。它不是用户发言：不当预览、不起标题、不算已读。
        const injectedContinuation = event === 'prompt' && isTaskNotificationText(parsed.prompt);
        if (!injectedContinuation && typeof parsed.prompt === 'string' && parsed.prompt.trim()) {
          latestUserMessage = parsed.prompt;
        } else if (event === 'stop' && parsed.transcriptPath) {
          latestUserMessage = await readLastUserMessage(parsed.transcriptPath);
        }
        // Feed the Claude transcript tap so the Hub timeline (research/general)
        // gets the authoritative final assistant turn. Only fire on Stop events
        // — UserPromptSubmit fires before the assistant has responded, so the
        // transcript tail's last-assistant entry would be the previous turn
        // and immediately trigger a stale update.
        const isSubagentContext = !!parsed.agentId;
        // DeepSeek on Claude Code 选了 Token Plan：记下最近一条消息，撞上套餐额度墙时改走官方 API 并重发一次。
        if (!isSubagentContext && tokenPlanFallback && String(hookTargetSession.kind || '').startsWith('deepseek-claude')) {
          try {
            tokenPlanFallback.onClaudeHook(parsed.sessionId, event, {
              prompt: latestUserMessage, error: parsed.error, message: parsed.message,
              lastAssistantMessage: parsed.lastAssistantMessage, errorDetails: parsed.errorDetails,
              turnId: parsed.turnId, claudeSessionId: parsed.claudeSessionId,
            });
          } catch (error) { console.warn('[token-plan-fallback] claude hook failed:', error && error.message); }
        }
        if (!isSubagentContext && (parsed.claudeSessionId || parsed.transcriptPath)) {
          updateSessionTranscriptBinding(parsed.sessionId, {
            ccSessionId: parsed.claudeSessionId,
            transcriptPath: parsed.transcriptPath,
            cwd: parsed.cwd,
          });
        }
        // Bind the JSONL tail at prompt/tool time rather than waiting for Stop.
        // Claude's terminal stop_reason can then close the turn independently
        // when the Stop hook is delayed or missing.
        if (!isSubagentContext && event !== 'stop' && parsed.transcriptPath) {
          void transcriptTap.watchClaudeTranscript(parsed.sessionId, parsed.transcriptPath, {
            turnId: parsed.turnId || parsed.promptId || null,
            prompt: latestUserMessage,
            at: eventAt,
            newTurn: event === 'prompt',
          });
        }
        if (!isSubagentContext && event === 'stop' && parsed.transcriptPath) {
          claudeAccountSwitch.onCompleted({ sessionId: parsed.sessionId, nativeSessionId: incomingClaudeSessionId,
            promptId: parsed.promptId || null, turnId: parsed.turnId || null, at: eventAt });
          void transcriptTap.notifyClaudeStop(parsed.sessionId, parsed.transcriptPath, { turnId: parsed.turnId || parsed.promptId || null });
          if (require('./core/session-actual-model').transcriptKind(hookTargetSession)) void observeCodeAgentModel(parsed.sessionId, {}, parsed.transcriptPath, 'stop-hook');
          if (softCompact) void softCompact.onStop(parsed.sessionId, { transcriptPath: parsed.transcriptPath, lastAssistantMessage: parsed.lastAssistantMessage })
            .catch(error => console.warn('[soft-compact] stop failed:', error && error.message));
        }
        if (!isSubagentContext && event === 'stop-failure') {
          global.__teamService?.memberTurnHooks?.failed(parsed.sessionId, parsed.turnId, eventAt,
            parsed.error || parsed.message, parsed.errorDetails, parsed.lastAssistantMessage);
          transcriptTap.notifyClaudeError(parsed.sessionId, {
            message: parsed.error || parsed.message || 'Claude StopFailure',
            errorDetails: parsed.errorDetails || null,
            lastAssistantMessage: parsed.lastAssistantMessage,
            turnId: parsed.turnId || null,
            completedAt: eventAt,
            signalSource: 'stop_failure',
          });
          void claudeAccountSwitch.onFailure({ sessionId: parsed.sessionId,
            nativeSessionId: incomingClaudeSessionId, promptId: parsed.promptId || null, turnId: parsed.turnId || null,
            error: parsed.error || parsed.message || '', errorDetails: parsed.errorDetails, at: eventAt },
            { skipAutoSwitch: !!resumeCandidates?.service.isRatePending(parsed.sessionId) })
            .catch(error => console.warn('[claude-account-switch]', error.code || 'failed'));
        }
        if (event === 'prompt' && !isSubagentContext) {
          claudeAccountSwitch.onPrompt({ sessionId: parsed.sessionId, nativeSessionId: incomingClaudeSessionId,
            promptId: parsed.promptId || null, turnId: parsed.turnId || null, at: eventAt, prompt: latestUserMessage });
          try {
            sessionManager.noteAgentTurnStarted(parsed.sessionId, {
              startedAt: eventAt,
              signalSource: 'claude-user-prompt-submit',
              prompt: latestUserMessage,
              turnId: parsed.turnId || parsed.promptId || null,
            });
          } catch (error) {
            console.warn('[claude prompt] main-process lifecycle note failed:', error && error.message);
          }
          if (latestUserMessage) {
            maybeAutoTitleSessionFromPrompt({
              hubSessionId: parsed.sessionId,
              text: latestUserMessage,
              submittedAt: eventAt,
              signalSource: 'hook_prompt',
            });
          }
        }
        if (event === 'tool-start') global.__teamService?.memberTurnHooks?.tool(parsed.sessionId);
        try { hubPetPtyWait.note(parsed.sessionId, event, { at: eventAt, toolName: parsed.toolName, toolInput: parsed.toolInput, agentId: parsed.agentId }); } catch { /* 桌宠记账失败不影响钩子 */ }
        sendToRenderer('hook-event', {
          event,
          eventAt,
          sessionId: parsed.sessionId,
          claudeSessionId: parsed.claudeSessionId,
          cwd: parsed.cwd,
          latestUserMessage,
          backgroundTasks: Array.isArray(parsed.backgroundTasks) ? parsed.backgroundTasks : [],
          injectedContinuation,
          sessionCrons: Array.isArray(parsed.sessionCrons) ? parsed.sessionCrons : [],
          error: parsed.error || null,
          errorDetails: parsed.errorDetails || null,
          lastAssistantMessage: parsed.lastAssistantMessage || null,
          notificationType: parsed.notificationType || null,
          message: parsed.message || null,
          title: parsed.title || null,
          toolName: parsed.toolName || null,
          toolCallId: parsed.toolCallId || null,
          turnId: parsed.turnId || null,
          toolInput: parsed.toolInput ?? null,
          toolResult: parsed.toolResult ?? null,
          agentId: parsed.agentId || null,
          agentType: parsed.agentType || null,
          taskId: parsed.taskId || null,
          taskSubject: parsed.taskSubject || null,
        });
      } else {
        // DeepSeek on Claude Code 走 API Key，状态栏里没有、也不能混进 Claude 订阅额度。
        const statusSession = parsed.sessionId ? sessionManager.getSession(parsed.sessionId) : null;
        const deepseekStatus = statusSession && !/^claude(?:-resume)?$/.test(statusSession.kind);
        const statusScope = statusSession?.claudeUsageScope || currentClaudeScope(statusSession?.claudeProfile || 'default');
        // Every reply brings the account quota for free (2026-10-29). A process
        // that was already running when its account changed may still hold the
        // old account's figures, so managed sessions only count readings from
        // the current native process and login generation.
        const managedStatus = !!statusSession?.claudeRuntimeHome;
        const staleAccountUsage = managedStatus && !claudeAccountSwitch.acceptsPassiveUsage({
          sessionId: parsed.sessionId, nativeSessionId: parsed.nativeSessionId,
          generation: parsed.claudeAuthGeneration, scope: parsed.claudeScope });
        const filtered = deepseekStatus || staleAccountUsage
          ? { usage5h: null, usage7d: null, anyAccepted: false }
          : claudeFilter(statusScope).filter(parsed.usage5h, parsed.usage7d);
        syncSessionRuntimeModel(parsed.sessionId, parsed.model);
        sendToRenderer('status-event', {
          sessionId: parsed.sessionId,
          claudeScope: statusScope,
          contextPct: parsed.contextPct,
          contextUsed: parsed.contextUsed,
          contextMax: parsed.contextMax,
          usage5h: filtered.usage5h,
          usage7d: filtered.usage7d,
          model: parsed.model,
          sessionName: parsed.sessionName,
          cwd: parsed.cwd,
          apiMs: parsed.apiMs,
          linesAdded: parsed.linesAdded,
          linesRemoved: parsed.linesRemoved,
        });
        if (filtered.anyAccepted) cacheAccountUsage({ usage5h: filtered.usage5h, usage7d: filtered.usage7d }, statusScope);
        if (filtered.anyAccepted && managedStatus) {
          try {
            const tools = require('./core/claude-subscription-profiles');
            const profile = tools.resolveProfile(getHubConfig(), statusSession.claudeProfile || 'default');
            const snapshot = profile && claudeAccountBroker.cached(profile);
            if (snapshot) claudeQuotaPrecompact?.onUsage(profile, snapshot);
          } catch (error) { console.warn('[quota-precompact] passive usage failed:', error.message); }
        }
      }
    }
    res.writeHead(200); res.end('{}');
  });
});

// 原端口段耗尽后在同一个服务上请求系统分配，所有回调地址使用最终绑定值。
async function listenWithFallback() {
  try {
    hookBinding = await listenWithPortFallback(hookServer);
    if (hookBinding.fallback) console.warn(`[hook] ${hookBinding.message}`);
    return hookBinding.port;
  } catch (error) {
    hookBinding = { port: null, failures: error.portFailures || [] };
    console.warn(`[hook] 状态回报端口绑定失败（${error.code || 'UNKNOWN'}）：${error.message}`);
    return null;
  }
}

// --- Account usage cache ---
// Persist the latest Claude account usage so the sidebar renders immediately on
// restart without waiting for the first statusline callback.
const USAGE_CACHE_FILE = path.join(getHubDataDir(), 'usage-cache.json');
const STATUSLINE_CACHE_FILE = path.join(getHubDataDir(), 'statusline-cache.json');
let _usageCacheMemory = null;
let _usageCacheWriteTimer = null;
let _usageCacheWriteQueue = Promise.resolve();

function scheduleUsageCacheWrite() {
  if (_usageCacheWriteTimer) clearTimeout(_usageCacheWriteTimer);
  _usageCacheWriteTimer = setTimeout(() => {
    _usageCacheWriteTimer = null;
    const snapshot = JSON.parse(JSON.stringify(_usageCacheMemory || {}));
    _usageCacheWriteQueue = _usageCacheWriteQueue.then(async () => {
      const merged = await writeMergedUsageCacheFile(USAGE_CACHE_FILE, snapshot);
      // Keep newer in-process updates that arrived while this write waited on
      // another Hub's lock; the next scheduled write will persist them.
      _usageCacheMemory = mergeUsageCacheSnapshots(merged, _usageCacheMemory || {}, Date.now());
    }).catch(error => console.warn('[usage-cache] async write failed:', error && error.message));
  }, 100);
  _usageCacheWriteTimer.unref?.();
}

function flushUsageCacheSync() {
  if (_usageCacheWriteTimer) {
    clearTimeout(_usageCacheWriteTimer);
    _usageCacheWriteTimer = null;
  }
  if (_usageCacheMemory === null) return;
  _usageCacheMemory = writeMergedUsageCacheFileSync(USAGE_CACHE_FILE, _usageCacheMemory);
}

// See core/usage-filter.js for why this filter exists (rate_limits monotonic
// within a window — stale low-pct snapshots from idle sessions must not
// overwrite the true usage from heavy sessions).
const claudeScopeTools = require('./core/claude-usage-scope');
const claudeUsageFilters = new Map();
function currentClaudeScope(id) { return claudeScopeTools.scope(getHubConfig(),id); }
function claudeCache(scope = currentClaudeScope()) { return claudeScopeTools.cached(loadUsageCache(),scope); }
function claudeFilter(scope) {
  if (!claudeUsageFilters.has(scope)) {const filter=createUsageFilter();filter.seed(claudeCache(scope));claudeUsageFilters.set(scope,filter);}
  return claudeUsageFilters.get(scope);
}

function cacheAccountUsage(data, scope = currentClaudeScope()) {
  try {
    const existing = loadUsageCache();
    const key = "claude:" + scope;
    const cur = existing[key] || {};
    existing[key] = {
      claudeScope: scope,
      usage5h: data.usage5h || cur.usage5h || null,
      usage7d: data.usage7d || cur.usage7d || null,
      ts: data.ts || Date.now(),
    };
    if (JSON.stringify(cur) === JSON.stringify(existing[key])) return;
    _usageCacheMemory = existing;
    scheduleUsageCacheWrite();
  } catch (error) { console.warn('[claude-usage] cache update failed:', error && error.message); }
}

function loadStatuslineCache() {
  try { return JSON.parse(fs.readFileSync(STATUSLINE_CACHE_FILE, 'utf8')); } catch { return {}; }
}

// Native Claude sessions answer the account quota over their own control; the
// status line that used to feed this never runs in that transport. Any live
// connection can answer, so take the first one and fall back to the cache when
// none is connected or the engine will not say.
async function refreshClaudeAccountUsageLive(scope = currentClaudeScope()) {
  for (const session of sessionManager.getAllSessions()) {
    if (session.runtimeBackend !== 'claude-stream-json' || !/^claude(?:-resume)?$/.test(session.kind) || (session.claudeUsageScope || currentClaudeScope(session.claudeProfile || 'default')) !== scope) continue;
    const native = sessionManager.getNativeClaude?.(session.id);
    if (!native || native.closed || native.runtime?.connection !== 'connected') continue;
    let snapshot = null;
    try { snapshot = await native.readAccountUsage(); }
    catch (error) { console.warn('[claude-usage] native read failed:', error && error.message); continue; }
    if (!snapshot) continue;
    const before = claudeCache(scope);
    const filtered = claudeFilter(scope).filter(snapshot.usage5h, snapshot.usage7d);
    if (filtered.anyAccepted) {
      cacheAccountUsage({ usage5h: filtered.usage5h, usage7d: filtered.usage7d, ts: snapshot.observedAt }, scope);
    }
    const data = claudeCache(scope);
    return { data, changed: didClaudeSnapshotAdvance(before, { ...data, observedAt: snapshot.observedAt }),
      observedAt: snapshot.observedAt, source: 'claude-native' };
  }
  return null;
}

async function refreshClaudeAccountUsage() {
  return claudeAccountRefresh.refresh();
}

const claudeRefreshers = new Map();
function claudeRefresher(scope = currentClaudeScope()) {
  if (claudeRefreshers.has(scope)) return claudeRefreshers.get(scope);
  let broadcast = '';
  const controller = require('./main/usage/claude-usage-refresh').createClaudeUsageRefresh({
    refresh: async () => (await refreshClaudeAccountUsageLive(scope)) || refreshClaudeAccountUsageFromStatuslineCache(scope),
    getSessions: () => sessionManager.getAllSessions().flatMap(session => {
      if (!/^claude(?:-resume)?$/.test(session.kind) || session.runtimeBackend !== 'claude-stream-json'
        || (session.claudeUsageScope || currentClaudeScope(session.claudeProfile || 'default')) !== scope) return [];
      const native=sessionManager.getNativeClaude?.(session.id);
      return native && !native.closed && native.runtime?.connection === 'connected' ? [{id:session.id,...native.runtime}] : [];
    }),
    getCached: () => claudeCache(scope),
    publish: data => {
      if (scope !== currentClaudeScope()) return;
      const signature=JSON.stringify(data);if(signature===broadcast)return;broadcast=signature;
      sendToRenderer('status-event',{usage5h:data.usage5h,usage7d:data.usage7d,claudeScope:scope,observedAt:data.observedAt||data.ts||0});
    },
  });
  claudeRefreshers.set(scope,controller);return controller;
}
const claudeAccountRefresh = {
  tick: reason => claudeRefresher().tick(reason),
  refresh: () => claudeRefresher().refresh(),
  stop: () => {for(const r of claudeRefreshers.values())r.stop();},
};
app.on('browser-window-focus', () => { void claudeAccountRefresh.tick('focus'); });
app.on('will-quit', () => { claudeAccountRefresh.stop(); });

function refreshClaudeAccountUsageFromStatuslineCache(scope = currentClaudeScope()) {
  const before = claudeCache(scope);
  const snapshot = selectClaudeStatuslineUsage(claudeScopeTools.selectStatusline(loadStatuslineCache(),scope));
  if (!snapshot) {
    return {
      data: before,
      changed: false,
      observedAt: before && (before.observedAt || before.ts) || 0,
      source: 'statusline-cache',
    };
  }
  const filtered = claudeFilter(scope).filter(snapshot.usage5h, snapshot.usage7d);
  if (filtered.anyAccepted) {
    cacheAccountUsage({
      usage5h: filtered.usage5h,
      usage7d: filtered.usage7d,
      ts: snapshot.ts,
    }, scope);
  }
  const data = claudeCache(scope);
  return {
    data,
    changed: didClaudeSnapshotAdvance(before, { ...data, observedAt: snapshot.ts }),
    observedAt: snapshot.ts,
    source: snapshot.source,
  };
}

function cacheAgentUsage(provider, tokenData, scope = null) {
  try {
    const existing = loadUsageCache();
    const scoped = provider === 'codex' && scope
      ? attachCodexUsageScope(tokenData, scope)
      : tokenData;
    const observedAt = tokenData && (tokenData.observedAt || tokenData._ts) || (provider === 'antigravity' ? 0 : Date.now());
    const next = { ...scoped, ts: observedAt };
    if (JSON.stringify(existing[provider]) === JSON.stringify(next)) return;
    existing[provider] = next;
    _usageCacheMemory = existing;
    scheduleUsageCacheWrite();
  } catch {}
}

function readUsageCacheDisk() {
  return readUsageCacheFile(USAGE_CACHE_FILE);
}

function loadUsageCache() {
  const disk = readUsageCacheDisk();
  _usageCacheMemory = _usageCacheMemory === null
    ? disk
    : mergeUsageCacheSnapshots(disk, _usageCacheMemory, Date.now());
  return { ..._usageCacheMemory };
}

function currentCodexUsageScope() {
  return resolveCodexUsageScope(getHubConfig(), {
    hubDataDir: getHubDataDir(),
    homeDir: process.env.CLAUDE_HUB_HOME_DIR || os.homedir(),
  });
}

let _codexLiveUsage = null;

async function refreshCodexAccountUsageLive() {
  const scope = currentCodexUsageScope();
  if (scope.backend !== 'subscription') {
    throw new Error('Codex API 模式没有订阅配额窗口');
  }
  const config = getHubConfig();
  const raw = await readCodexAccountUsage({
    home: scope.home,
    proxy: config.proxy,
    cwd: os.homedir(),
    timeoutMs: 8000,
  });
  const payload = { ...raw, _ts: raw.observedAt };
  if (scope.scopeKey !== currentCodexUsageScope().scopeKey) {
    throw new Error('Codex 账号已切换，请重新刷新');
  }
  _codexLiveUsage = attachCodexUsageScope(payload, scope);
  cacheAgentUsage('codex', payload, scope);
  return _codexLiveUsage;
}

async function refreshKimiAccountUsageLive() {
  const raw = await readKimiAccountUsage({
    home: process.env.KIMI_CODE_HOME || path.join(process.env.CLAUDE_HUB_HOME_DIR || os.homedir(), '.kimi-code'),
    timeoutMs: 8000,
  });
  const payload = { ...raw, _ts: raw.observedAt };
  cacheAgentUsage('kimi', payload);
  return payload;
}

async function refreshDeepSeekAccountBalanceLive() {
  const raw = await readDeepSeekAccountBalance({
    apiKey: getHubConfig().deepseekApiKey,
    timeoutMs: 8000,
  });
  const payload = { ...raw, _ts: raw.observedAt };
  cacheAgentUsage('deepseek', payload);
  return payload;
}

function loadUsageCacheForCurrentConfig() {
  // Source selection checks expiry; display retains the last account-scoped
  // observation with its real age, including across reset/refresh gaps.
  const scope = currentCodexUsageScope();
  const cache = filterUsageCacheForCodexScope(loadUsageCache(), scope);
  const safe = require('./core/codex-jsonl-history-guard').filterManagedCodexHistoryCache(cache,
    {dataDir:getHubDataDir(),sessionsRoot:scope.sessionsRoot});
  // Legacy singleton Antigravity cache has no account identity; never relabel it.
  delete safe.antigravity;
  // 忽略老用户缓存中可能残留的已移除百炼 Token Plan 用量字段。
  delete safe.tokenPlan;
  return { ...safe, claude: claudeCache() };
}

try {
  const cachedCodex = loadUsageCacheForCurrentConfig().codex;
  if (cachedCodex && cachedCodex.source === 'app-server') _codexLiveUsage = cachedCodex;
} catch {}

// The Codex accounts not in use right now, for the usage popover (on demand, never polled).
const codexOtherUsage = require('./main/usage/codex-other-profiles-usage.js').createCodexOtherProfilesUsage({
  getConfig: getHubConfig,
  currentScope: currentCodexUsageScope,
  resolveScope: config => resolveCodexUsageScope(config, { hubDataDir: getHubDataDir(), homeDir: process.env.CLAUDE_HUB_HOME_DIR || os.homedir() }),
  readUsage: opts => readCodexAccountUsage({ ...opts, cwd: os.homedir() }),
  file: path.join(getHubDataDir(), 'codex-other-usage.json'),
});
ipcMain.handle('codex-other-usage', () => codexOtherUsage.list());
ipcMain.handle('refresh-codex-other-usage', (_event, opts = {}) => codexOtherUsage.refresh({ force: opts && opts.force === true }));
const antigravityProfilesUsage = require('./main/usage/antigravity-profiles-usage').createAntigravityProfilesUsage({getConfig:getHubConfig});
const accountProfileUsage = require('./main/usage/account-profile-usage').createAccountProfileUsage({
  antigravityProfiles: antigravityProfilesUsage.profiles,
  antigravityScope: antigravityProfilesUsage.scope,
  antigravityCached: antigravityProfilesUsage.cached,
  refreshAntigravity: antigravityProfilesUsage.refresh,
  claudeProfiles: () => require('./core/claude-subscription-profiles').normalizeProfiles(getHubConfig().claudeSubscriptionProfiles),
  claudeScope: currentClaudeScope, claudeCached: claudeCache,
  claudeAccount: id => { const tools = require('./core/claude-subscription-profiles'); return tools.accountInfo(tools.resolveProfile(getHubConfig(), id).home); },
  // 共享出口 IP：账号页「出口一致性」记下的基线（claude-egress-baseline.json），专线号用自己配置的 IP。
  claudeSharedIp: () => { try { return JSON.parse(fs.readFileSync(path.join(getHubDataDir(), 'claude-egress-baseline.json'), 'utf8')).shared || ''; } catch { return ''; } },
  refreshClaude: scope => claudeRefresher(scope).refresh(),
  codexScope: currentCodexUsageScope,
  codexCached: () => loadUsageCacheForCurrentConfig().codex,
  codexOrder: () => ['default', ...(getHubConfig().codexSubscriptionProfiles || []).map(p => p.id).filter(id => id !== 'default')],
  otherCodex: () => codexOtherUsage.list(),
  refreshCodex: force => refreshCodexUsageIfDue(force),
  refreshOtherCodex: options => codexOtherUsage.refresh(options),
});
ipcMain.handle('account-profile-usage', () => accountProfileUsage.list());
// 推荐号跳过登录已失效、刷新未确认的号（core/claude-account-credentials.js authBlocked），不把新会话推到开不起来的号上。
function claudeAccountsWithAuthState(accounts) {
  const profiles = require('./core/claude-subscription-profiles');
  return (accounts || []).map(row => {
    if (row?.error) return row;
    let blocked = null;
    try { blocked = claudeAccountBroker.authBlocked(profiles.resolveProfile(getHubConfig(), row.profileId)); } catch {}
    return blocked ? { ...row, error: blocked.message, errorCode: blocked.code } : row;
  });
}
ipcMain.handle('claude:launch-ranking', () => require('./core/claude-launch-recommend').rankClaudeAccounts({
  accounts: claudeAccountsWithAuthState(accountProfileUsage.list().claude), sessions: sessionManager.getAllSessions(),
  flagged: new Set(accountProfileUsage.list().claude.map(a => a.profileId).filter(id => accountRiskStore.isFlagged('claude', id))) }));
require('./main/ipc/account-risk-handlers').registerAccountRiskIpc(ipcMain, { store: accountRiskStore, sendToRenderer });
ipcMain.handle('refresh-account-profile-usage', (_event, options = {}) => accountProfileUsage.refresh(options));
// 账号看板的出口地点：每个 IP 查一次并缓存（main/usage/ip-location-cache.js）；E2E 用夹具，不发网络请求。
const ipLocationCache = require('./main/usage/ip-location-cache').createIpLocationCache({
  dataDir: getHubDataDir(), getProxy: () => getHubConfig().proxy,
  ...(process.env.CLAUDE_HUB_E2E === '1' && process.env.CLAUDE_HUB_IP_LOCATION_FIXTURE ? { probeFactory: ({ endpoints }) => async () => {
    const ip = endpoints[0].url.split('/').pop(), hit = JSON.parse(process.env.CLAUDE_HUB_IP_LOCATION_FIXTURE)[ip];
    return hit ? { ok: true, ...hit } : { ok: false };
  } } : {}),
});
ipcMain.handle('ip-location:get', (_event, ips) => ipLocationCache.get(ips));

async function refreshAntigravityUsage(force = false) {
  const scope = antigravityProfilesUsage.scope();
  const value = await antigravityProfilesUsage.refresh(scope,force);
  if (value && scope===antigravityProfilesUsage.scope()) {
    sendToRenderer('agent-usage', {antigravity:value,accounts:accountProfileUsage.list()});
  }
  return value ? { ...value, authScope: scope } : value;
}
registerUsageIpc(ipcMain, {
  clearCodexJsonlCache: () => _codexJsonlCachedByRoot.clear(),
  loadUsageCacheForCurrentConfig,
  refreshClaudeAccountUsage,
  getCodexUsageScopeKey: () => currentCodexUsageScope().scopeKey,
  refreshCodexAccountUsage: () => refreshCodexUsageIfDue(true),
  refreshDeepSeekAccountBalance: refreshDeepSeekAccountBalanceLive,
  refreshAntigravityUsage: () => refreshAntigravityUsage(true),
  refreshKimiAccountUsage: refreshKimiAccountUsageLive,
  scanAgentSessions,
});

// 账号页 · Claude 登录环境（VPS 远程浏览器，2026-10-28 由桌面启动台并入）。
const vpsLogin = require('./main/ipc/vps-login-handlers').registerVpsLoginIpc(ipcMain, { sendToRenderer, clearSessionManagerConfigCache });
// 账号页 · Claude 账号邮箱保管（2026-10-30）：密码 safeStorage 加密，邮箱在该账号的登录环境里打开（同一出口）。
require('./main/ipc/mailbox-handlers').registerMailboxIpc(ipcMain, {
  safeStorage: require('electron').safeStorage, clipboard,
  pickFile: async defaultPath => {
    const r = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || undefined, { title: '导入 Claude 账号邮箱资料', defaultPath: defaultPath || undefined, properties: ['openFile'], filters: [{ name: '账号资料', extensions: ['json'] }] });
    return r.canceled ? '' : r.filePaths[0] || '';
  },
  openInLoginEnv: payload => vpsLogin.enabled() ? vpsLogin.open(payload) : Promise.reject(new Error('本机没有接入 VPS 登录环境，无法在账号自己的出口打开邮箱')),
});
let toolMoveService = null;
// 隔离 E2E 才有：AI_HUB_TEST_FREE_CLAIM_GATEWAY 指向本机假网关时，领 key 改为「w3 已登录就发假 key，否则 needs_login」；
// 判定与 w3 测试钩子同一套（隔离临时数据目录 + 显式测试实例），生产实例恒为 null。
const freeClaimTestHook = () => {
  const url = process.env.AI_HUB_TEST_FREE_CLAIM_GATEWAY;
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+\//.test(url) || !w3LoginCenter) return null;
  if (!require('./core/w3-login/test-isolation').w3TestHooksEnabled({ dataDir: getHubDataDir() })) return null;
  return { baseURL: url, claim: async () => (w3LoginCenter.status().state === 'ok'
    ? { ok: true, key: 'sk-' + 'e2e0fake0free0key', tookMs: 5 }
    : { ok: false, code: 'needs_login', message: '还没登录 w3：点「登录 w3 并继续领取」', tookMs: 5 }) };
};
registerConfigIpc(ipcMain, {
  toolMove: () => toolMoveService,
  lanPoolService,
  getW3LoginCenter: () => w3LoginCenter,
  recordDiag: (from, word) => communityServiceRef?.diag?.record(from, word),
  freeClaimTestHook,
  companyProxyService,
  prepareNewClaudeAccount: payload => vpsLogin.enabled() ? vpsLogin.prepareNew(payload) : Promise.resolve({}),
  requireClaudeExit: () => vpsLogin.enabled(),
  ensureLaunchAuth:async(kind,opts)=>{await launchAuth.ensure(kind,opts);await ensureCodexAccountNamespace(kind,opts);},
  attachCodexUsageScope,
  clearCodexJsonlCache: () => _codexJsonlCachedByRoot.clear(),
  clearSessionManagerConfigCache,
  currentCodexUsageScope,
  getCompletionNotificationHealth: () => completionNotifier.getHealth(),
  meetingManager,
  scanAgentSessions,
  sendToRenderer,
  sessionManager,
  testCompletionNotification: (payload) => completionNotifier.sendTest(payload),
  listSessionsForAccounts: () => [...sessionManager.getAllSessions(), ...(Array.isArray(lastPersistedSessions) ? lastPersistedSessions : [])],
  prepareClaudeAccountDir: dir => { if (!isIsolatedHub()) alignClaudeProfileDir(dir); },
});
// 怠速零开销（审查 P1-1）：启动时只读两个小 JSON 判断本机有没有一键领取的免费 key；没有就不加载、不建签到调度，
// 等领到 key、打开 Token 页或打开开关时才建（getAscendCheckin）。签到调度只挂一次性定时器，退出时 stop。
const isCompanyBuild = (() => { try { return require('./core/distribution').target === 'company'; } catch { return false; } })();
function getAscendCheckin() {
  if (ascendCheckinRef || !isCompanyBuild) return ascendCheckinRef;
  try {
    ascendCheckinRef = require('./main/ascend-daily-checkin').createAscendCheckin({
      dataDir: getHubDataDir(), logger: console,
      onChange: () => { try { tokenChannelsIpc?.changed(); } catch { /* 窗口不在 */ } },
    });
  } catch (error) { console.warn('[token-channels] 自动签到没起来（不影响其他功能）：' + error.message); }
  return ascendCheckinRef;
}
try {
  if (isCompanyBuild && require('./core/token-free-source').hasFreeSourceOnDisk(getHubDataDir())) {
    const daily = require('./main/ascend-daily-checkin');
    if (daily.shouldStart(getHubDataDir())) afterStartupProceed(() => { try { getAscendCheckin()?.start(); } catch (error) { console.warn('[token-channels] start failed:', error.message); } });
  }
  if (isCompanyBuild) require('./core/token-free-source').setCheckinFactory(getAscendCheckin);
} catch (error) { console.warn('[token-channels] 自动签到没起来（不影响其他功能）：' + error.message); }
app.once('will-quit', () => { try { ascendCheckinRef?.stop(); } catch { /* 退出时停不了也无妨，定时器不拖住进程 */ } });
const tokenChannelsIpc = require('./main/ipc/token-channels-handlers').registerTokenChannelsIpc(ipcMain, {
  dataDir: getHubDataDir, checkin: getAscendCheckin, sendToRenderer, freeClaimTestHook,
  onSourcesChanged: async () => {
    await companyProxyService.applyGatewayChange().catch(() => {});
    require('./core/feature-agent-choice').bumpBackends();
    sendToRenderer('company-api:changed', {});
  },
});

const accountCenterHome = process.env.CLAUDE_HUB_HOME_DIR || os.homedir();
const capabilityService = new (require('./core/capability-service').CapabilityService)({ sessionManager, dataDir: getHubDataDir() });
const accountCenter = new (require('./core/account-center').AccountCenter)({
  dataDir: getHubDataDir(), homeDir: accountCenterHome,
  getConfig: () => require('./core/hub-config').getConfig(),
  adapter: require('./core/account-adapters').createAccountAdapters({ dataDir:getHubDataDir(),homeDir:accountCenterHome,
    terminal:require('./core/account-login-terminal').createAccountLoginTerminal({sessionManager,
      registerSession:registerSessionForTap,send:sendToRenderer}),
    onLoginComplete:result=>sendToRenderer('launch-auth-status',result) }),
});
const launchAuth = new (require('./core/launch-auth').LaunchAuth)({accounts:accountCenter,
  getConfig:()=>require('./core/codex-global-account').currentConfig(),
  notify:result=>sendToRenderer('launch-auth-status',result)});
sessionManager.on('codex-session-updated',session=>{
  const failure=session.nativeActionError || session.nativeRuntime?.reason || session.cliRuntime?.reason;
  if (failure) void launchAuth.recover(session.kind,{...session,model:session.currentModel?.id},failure);
});
require('./main/ipc/account-center-handlers').registerAccountCenterIpc(ipcMain, accountCenter);
const tokenUsage = new (require('./core/token-usage/service').TokenUsageService)({ dataDir: getHubDataDir(), homeDir: accountCenterHome,
  codeAgentDir: () => { try { return require('./core/codeagent-config').resolveCodeAgentConfig({ ...process.env, USERPROFILE: accountCenterHome, HOME: accountCenterHome }).configDir; } catch { return ''; } },
  publish: state => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('token-usage-changed', state); } });
require('./main/ipc/token-usage-handlers').registerTokenUsageIpc(ipcMain, tokenUsage);
afterStartupProceed(() => { try { tokenUsage.start(); } catch (error) { console.warn('[token-usage] start failed:', error && error.message); } });
// The account page: one Hub Chrome holds every web login; CLIs report their own token files.
hubAccountsService = new (require('./core/hub-accounts').HubAccounts)({
  getCliObservation:id=>accountCenter.recentObservation(id.startsWith('codex:')?id.replace('codex:','codex-'):id==='gemini'?'gemini-cli':id),
  getToolCatalog: refresh => capabilityService.catalog(refresh),
  recovery: new (require('./core/web-roundtable/recovery').AccountRecovery)({ dataDir: getHubDataDir() }),
});
require('./main/ipc/hub-accounts-handlers').registerHubAccountsIpc(ipcMain, hubAccountsService);
// About twice a day the logins are confirmed in the background; the sidebar shows how many
// accounts need the person.
afterStartupProceed(() => { try { hubAccountsService.startAuto({ onAttention: count => sendToRenderer('hub-accounts:attention', count) }); } catch (error) { console.warn('[hub-accounts] startAuto failed:', error && error.message); } });

// 全桌面按住说话（2026-12-10）：默认关；关着时不建控制器、不起键盘助手、不挂定时器。打开后才按需创建。
let globalVoice = null;
function ensureGlobalVoice() {
  if (globalVoice) return globalVoice;
  const { BrowserWindow: BW, screen: scr, clipboard: cb } = require('electron');
  globalVoice = require('./main/global-voice-controller').createGlobalVoice({
    BrowserWindow: BW, screen: scr, ipcMain, clipboard: cb, keepHidden: keepIsolatedE2EWindowHidden() && process.env.AI_HUB_GLOBAL_VOICE_SHOW_BAR !== '1',
    showHub: () => focusPrimaryWindow(), testInjected: keepIsolatedE2EWindowHidden() && process.env.AI_HUB_GLOBAL_VOICE_TEST_KEYS === '1', logger: console,
  });
  return globalVoice;
}
function applyGlobalVoice(prefs, opts) {
  if (prefs?.enabled) return ensureGlobalVoice().apply(prefs, opts);
  // 关掉：结束助手、销毁浮条、移除监听，控制器整个丢掉（关着时与从没开过一样）
  if (globalVoice) { globalVoice.dispose(); globalVoice = null; }
  return { enabled: false, hotkey: prefs?.hotkey || 'rctrl', helper: 'off', error: '' };
}
const voiceInputIpc = require('./main/ipc/voice-input-handlers').registerVoiceInputIpc(ipcMain, {
  app, safeStorage: require('electron').safeStorage,
  onGlobalPrefs: prefs => applyGlobalVoice(prefs, { fromUser: true }),
  globalStatus: () => (globalVoice ? globalVoice.status() : null),
  // 语音「动态背景」：当前会话聊天记录 md 的末尾（昨日之我的数据源），只给本地识别模型
  getRecentContext: async hubSessionId => {
    if (!hubSessionId || typeof sessionSearchService?.transcriptFor !== 'function') return '';
    const found = await sessionSearchService.transcriptFor({ hubSessionId: String(hubSessionId) });
    return found?.exists ? require('./core/voice-text').recentFromTranscript(found.path) : '';
  },
  // 公司版内网实时语音：本机 SPES5 免密不通（纯 Node 调 spes-verify 会被浏览器指纹拦成 -1）时，借 w3 登录中心的浏览器取单点 Cookie。
  // 只回内存；w3 退出登录时清掉语音的内存会话。
  getW3Cookies: async ({ endpoints } = {}) => (w3LoginCenter ? require('./core/voice-wenote').w3PageCookies(w3LoginCenter, endpoints) : []),
});
// 上次开着全局语音：Hub 启动 8 秒后再起键盘助手（不拖慢启动）；关着的什么都不做
afterStartupProceed(() => {
  const t = setTimeout(() => { try { if (voiceInputIpc?.globalPrefs().enabled) applyGlobalVoice(voiceInputIpc.globalPrefs()); } catch (error) { console.warn('[global-voice] 启动失败：', error.message); } }, 8000);
  t.unref?.();
});
app.on('will-quit', () => { try { globalVoice?.dispose({ force: true }); } catch { /* 已收尾 */ } });
// 隔离测试专用：读全局语音状态、不经键盘直接驱动按下 / 松开。生产实例不注册。
if (keepIsolatedE2EWindowHidden()) {
  ipcMain.handle('global-voice-e2e', async (_event, req = {}) => {
    if (req.op === 'apply') return applyGlobalVoice(req.prefs, { fromUser: !!req.fromUser });
    if (!globalVoice) return { controller: false };
    if (req.op === 'down') globalVoice._test.down(req.info || { hwnd: '1', pid: -1 });
    else if (req.op === 'up') globalVoice._test.up();
    else if (req.op === 'other') globalVoice._test.other();
    else if (req.op === 'action') globalVoice._test.action(req.action);
    return { controller: true, ...globalVoice.state() };
  });
}
// 不论语音是经本机免密还是浏览器兜底登上的，点「退出 w3 登录」都清掉语音的内存会话与 Cookie
w3LoginCenter?.on('logout', () => { try { require('./core/voice-wenote').forgetShared(); } catch { /* 语音模块未加载 */ } });
require('./main/ipc/prompt-polish-handlers').registerPromptPolishIpc(ipcMain, { getConfig: getHubConfig, runCompanyAi });

// --- 记忆面板 ---
// 造梦与旧的定时沉淀已于 2026-12-05 下线；记忆文件库、注入记录与已有项目记忆索引照常可用。
const { registerMemoryIpc } = require('./main/ipc/memory-handlers.js');
registerMemoryIpc(ipcMain, { workspaceService, logger: console });
const { HubMemoryService } = require('./core/hub-memory-service');
const hubMemoryService = new HubMemoryService({
  dataDir:getHubDataDir(), workspaceService, sessionManager, transcriptTap,
  searchService:sessionSearchService, sendToRenderer,
  getPersistedSessions:()=>lastPersistedSessions,
  createSession:async(kind,opts)=>{
    const session=await sessionManager.createSession(kind,opts);
    registerSessionForTap(session);sendToRenderer('session-created',{session});return session;
  },
  sendPrompt:(...args)=>require('./core/group-chat-watcher').sendToPty(...args),
});
require('./main/ipc/hub-memory-handlers').registerHubMemoryIpc(ipcMain,hubMemoryService);
// 「规则」页（2026-10-12）：通用规则 + 我的规则，随会话第一条消息送达；手动检查更新。
try {
  const hubRules=require('./core/hub-rules').createHubRulesStore({dataDir:getHubDataDir(),channel:require('./core/distribution').rulesChannel});
  hubMemoryService.hubRules=hubRules;
  require('./main/ipc/hub-rules-handlers').registerHubRulesIpc(ipcMain,{store:hubRules,memoryService:hubMemoryService,shell});
} catch (e) {
  console.warn('[hub-rules] 规则页初始化失败：', e && e.message);
}
// 会话场景（2026-10-13）：「规则 → 场景」页与输入框的「场景」按钮。
require('./main/ipc/session-scenes-handlers').registerSessionScenesIpc(ipcMain,{dataDir:getHubDataDir(),shell});
// 主题资源只在用户点击时联网；加载和切换不影响任何 CLI 会话。
require('./main/ipc/appearance-handlers').registerAppearanceIpc(ipcMain, { dataDir: getHubDataDir(), sendToRenderer });
// 开场动画（2026-11-22）：默认群星，随包三套，其余按需下载；隔离测试实例默认不播。
require('./main/ipc/boot-splash-handlers').registerBootSplashIpc(ipcMain, { dataDir: getHubDataDir(), sendToRenderer, isolated: isIsolatedHub() });
// 一键更新（2026-10-13，公司版）：只有发行目标写了下载源才开启；主仓库没有这个入口。
{
  const distribution = require('./core/distribution');
  let cliToolsInstallerRef = null;
  if (distribution.updateConfig) {
    try {
      const { createAppUpdateController, registerAppUpdateIpc } = require('./main/app-update-controller');
      // 以前开通过扩展功能的本机记录（core/edition-channel.js，只读本机文件）。
      const editionChannel = require('./core/edition-channel');
      let appUpdateLocalGate = null;
      const appUpdate = createAppUpdateController({ app, config: distribution.updateConfig, dataDir: getHubDataDir(),
        currentVersion: distribution.editionVersion || app.getVersion(), prepareLaunch: prepareHubLaunchClean,
        // 值得提醒的新版本（改了 x 或 y）由桌宠说一声；只改末位的照旧静默（2026-11-09）。
        sendToRenderer: (channel, payload) => { sendToRenderer(channel, payload); if (channel === 'app-update:state' && payload && payload.phase === 'available' && payload.latest && payload.latest.notify) { try { hubPetController?.announceUpdate?.(payload.latest.version); } catch (_) {} } },
        // 没有公司关口时：本机「等会话答完再重启」的状态（main/app-update-local-gate.js，Issue #24）
        restartWait: () => companyHubAdmin()?.restartWaitView?.() || appUpdateLocalGate?.view() || null,
        beforeApply: async () => {
          await flushRendererWorkscene(5000, { strict: true });
          await meetingStore.flushAll({ strict: true });
          await sessionStore.flushAll({ strict: true });
          const meetings = meetingManager.getAllMeetingsForPersist ? meetingManager.getAllMeetingsForPersist() : meetingManager.getAllMeetings();
          await stateStore.saveForRestart({ version: 1, cleanShutdown: false, sessions: lastPersistedSessions, meetings, immersiveByMeeting: _immersiveByMeeting });
        },
        // 替换脚本先结束而 Hub 没退出（r43）：公司版的等待重启同样放开。
        onApplyCancelled: reason => { try { Promise.resolve(companyHubAdmin()?.quitCancelled?.(reason)).catch(() => {}); } catch (_) {} } });
      // 本机关口（Issue #24）：「立即重启」前看有没有会话在回答（core/session-busy.js）；公司关口在时由它处理，这里不插手。
      appUpdateLocalGate = require('./main/app-update-local-gate').createLocalRestartGate({ controller: appUpdate,
        listAnswering: () => answeringHubSessions(),
        onChange: view => sendToRenderer('app-update:state', view) });
      registerAppUpdateIpc(ipcMain, appUpdate, { localGate: appUpdateLocalGate, gate: { apply: opts => { const admin = companyHubAdmin(); return admin && typeof admin.localApply === 'function' ? admin.localApply(opts) : null; } } });
      appUpdateControllerRef = appUpdate;
      const unsubOpenxDownloadHook = require('./core/app-update/downloader').onOpenxDownloadSuccess(evt => {
        if (appUpdate.openxRecorder?.isEnabled?.()) {
          void appUpdate.openxRecorder.record({ ...evt, kind: 'component' }).catch(() => {});
        }
      });
      // 2026-12-15（公司要求，用户定）：去掉启动后的三项后台补记——首次安装补记（3 分钟）、历史版本下载量补记（6 分钟）、
      // 历史组件下载量补记（8 分钟）。它们在用户没点任何东西时连内源、并给用户没下载过的版本记下载量。
      // 下载量只在用户亲手下载、校验通过后记 1 次（app-update-controller.js recordDownloaded / 上面的组件下载钩子）。
      // 「补回 N 次」致谢也一并去掉（#1738）。
      // CLI 一键安装（2026-11-07）：组件从公司内源下载。
      try {
        const { createCliInstaller } = require('./core/cli-tools/installer');
        const cliSources = require('./core/cli-tools/catalog').catalogSources({ config: distribution.updateConfig });
        cliToolsInstallerRef = createCliInstaller({ sources: cliSources,
          getDshEntry: () => getHubConfig().acp?.providers?.['deepseek-acp'] || {},
          // 装好 / 更新好立即生效；切回旧版在用的，升级时留着他在用的那版。
          activate: id => require('./core/cli-tools/activate').activateHubCopy(id),
          inUsePath: id => require('./core/harness-locator').get().manualPath(id),
          onState: state => { sendToRenderer('cli-tools:state', state); try { require('./core/harness-locator').noteInstallState(state); } catch (_) {}
            // 卸载时删掉的 Agent 配置目录：Hub 重新装好这个 Agent 后撤销「别再建回来」的记号（core/component-uninstall-marks.js）。
            try { require('./core/component-uninstall-marks').noteInstallState(state); } catch (_) {} } });
        cliLatestVersions = () => cliToolsInstallerRef.latestVersions();
        // 定位中心的「一键补齐」经这个安装器装（只装 Hub 自管目录）。
        try { require('./core/harness-locator').setInstaller(async req => { const st = await cliToolsInstallerRef.install(String(req.id || ''), {}); const t = st.tools[req.id] || {}; return { ok: t.phase === 'done', error: t.error || null }; }); } catch (_) {}
        // 启动 40 秒后在后台全局找一遍 Git Bash（隐藏的 PowerShell 读注册表和硬盘列表），新会话能用上别处装的 Git。
        afterStartupProceed(() => {
          setTimeout(() => { try { cliToolsInstallerRef?.refreshGit?.(); } catch (_) {} }, 40000).unref?.();
        });
      } catch (e) { console.warn('[cli-tools] 一键安装初始化失败：', e && e.message); }
      // 收件地址只建一份（2026-11-19 黑洞复盘）：一键反馈、反馈收件机、一键入群共用同一个取地址实例——同一份缓存、同一次 10 分钟记忆，
      // 「重新取地址」对三处同时生效，修一处三处都好。
      let feedbackReceiverAddressRef = null;
      const sharedFeedbackReceiverAddress = () => feedbackReceiverAddressRef || (feedbackReceiverAddressRef = require('./core/feedback-receiver-address')
        .createReceiverAddress({ dataDir: getHubDataDir(), fetchImpl: (...args) => require('electron').net.fetch(...args),
          // 2026-11-29：匿名读内源被要求登录（绿区实测全 401）时，后台借一次内源登录读收件配置（带冷却，黄区不触发）。
          readViaLogin: (() => { try { return require('./main/openx-login-board').createOpenxReceiverReader(); } catch (_) { return null; } })() }));
      // 一键反馈（2026-10-29）：设置菜单「一键反馈」→ 脱敏诊断包，发不出就存到「下载」。
      // r42（2026-11-18）：经公司内网发给维护人电脑上的收件机。
      // 内网发不到进待发队列，后台每 10 分钟补发。
      try {
        const { createHubFeedbackService, registerHubFeedbackIpc } = require('./main/hub-feedback-service');
        const feedbackEdition = distribution.target === 'company' ? (distribution.featureEnabled('memberUpgrade') ? 'public' : 'member') : null;
        const feedbackService = createHubFeedbackService({
          edition: feedbackEdition,
          receiverAddress: feedbackEdition ? sharedFeedbackReceiverAddress() : null,
          // 公司版改走 WeLink（2026-11-21）：一键发送用本机 welink-cli（与助理同一份，登录过期会自动续期），没装就复制并打开 WeLink 客户端。
          welink: feedbackEdition ? (() => {
            const W = require('./core/company-assistant/welink');
            const FW = require('./core/hub-feedback-welink');
            const findCli = () => { try { return companyAssistantService?.cli?.() || W.resolveCli({}); } catch { return null; } };
            const writeClipboard = require('./core/verified-clipboard.js').createVerifiedClipboardWriter({ clipboard: require('electron').clipboard });
            return { to: FW.MAINTAINER_WELINK, hasCli: () => !!findCli(), parseJson: W.parseJson, writeClipboard,
              // R32：WeLink 桌面端当前账号 vs welink-cli 的账号（只读本机两个小文件），对不上就不白发。
              accounts: () => (companyAssistantService?.welinkAccounts ? companyAssistantService.welinkAccounts() : require('./core/company-assistant/welink-account').read({})),
              run: (args, opts) => require('./core/company-assistant/welink-gate').withWelinkCaller('feedback', () => companyAssistantService?.welink ? companyAssistantService.welink(args, { ...opts, caller: 'feedback' }) : require('./core/company-assistant/welink-gate').sharedWelinkGate().run(args, () => W.run(args, { ...opts, cli: findCli() }), { ...opts, caller: 'feedback' })),
              openDesktop: async () => {
                const hit = await FW.findWelinkDesktop();
                if (!hit.path) return { ok: false, reason: '没找到 WeLink 桌面客户端' };
                const err = await shell.openPath(hit.path);
                return err ? { ok: false, via: hit.via, reason: err } : { ok: true, via: hit.via };
              } };
          })() : null,
          // 公司版默认一键反馈直通内源 CodeHub Issue（2026-12-01）：失败自动/一键回退维护人 WeLink 或浏览器新建页。
          openxIssue: feedbackEdition ? (() => {
            const { createOpenxIssueSubmitter } = require('./main/openx-issue-submitter');
            const openxConfig = require('./core/app-update/openx-config');
            const writeClipboard = require('./core/verified-clipboard.js').createVerifiedClipboardWriter({ clipboard: require('electron').clipboard });
            const submitter = createOpenxIssueSubmitter({ logger: console });
            return {
              ...submitter,
              issuesUrl: openxConfig.codehubIssue?.issuesUrl || '',
              writeClipboard,
              openExternal: async url => {
                if (!/^https:\/\//i.test(String(url || ''))) return { ok: false, reason: '只允许打开安全的网页地址' };
                await shell.openExternal(url);
                return { ok: true };
              },
            };
          })() : null,
          logsDir: path.join(getHubDataDir(), 'logs'),
          // 隔离实例（E2E）存到自己的数据目录，不写进真实的「下载」文件夹。
          downloadsDir: () => isIsolatedHub() ? path.join(getHubDataDir(), 'downloads') : app.getPath('downloads'),
          // edition 带上「·成员版 / ·公开版」并另带 target（r42 与阿里云侧约定）：阿里云据此拒收新版成员版，旧客户端不受影响。
          collectMcpDiagnostics: sessionId => require('./core/codeagent-mcp-diagnostics').collectSessionMcpDiagnostics({
            session: sessionManager.sessions.get(sessionId), homeDir: process.env.USERPROFILE || process.env.HOME || '',
            personalDir: require('./core/codeagent-config').resolveCodeAgentConfig(process.env).configDir }),
          info: () => ({ productName: distribution.productName, target: distribution.target || '',
            edition: (distribution.editionBadge || distribution.target || '') + (feedbackEdition ? (feedbackEdition === 'member' ? '·成员版' : '·公开版') : ''),
            version: distribution.editionVersion || app.getVersion(), electron: process.versions.electron, platform: `${process.platform} ${require('os').release()}`,
            codeagentVersion: (() => { try { return require('./core/codeagent-version-check').versionLabel(require('./core/codeagent-version-probe').installedCodeAgentVersion()); } catch { return ''; } })(),
            // 运行快照（借鉴同类工具的诊断包）：会话数、各类会话数、主进程内存、系统剩余内存、已运行时长。
            runtime: (() => { try {
              const list = [...(sessionManager?.sessions?.values?.() || [])];
              const kinds = {}; for (const e of list) { const k = e?.info?.kind || e?.kind || '?'; kinds[k] = (kinds[k] || 0) + 1; }
              const mem = require('./core/physical-memory').readPhysicalMemory(), mb = n => Math.round(n / 1048576);
              const sysMem = mem.freeBytes != null && mem.totalBytes ? `系统内存 ${mem.usagePct}%，剩 ${mb(mem.freeBytes)}/${mb(mem.totalBytes)} MB` : '系统内存读不到';
              return `${fallbackMessage(hookBinding)} · 会话 ${list.length} 个（${Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join('、') || '无'}）· 主进程内存 ${mb(process.memoryUsage().rss)} MB · ${sysMem} · 已运行 ${Math.round(process.uptime() / 60)} 分钟`
                // R59：低开销模式开没开、各会话进程树合计占多少（缓存 1 分钟，打开反馈窗口时顺手刷新，提交时一般已量好）。
                + ` · ${require('./main/memory-pressure-watch').runtimeText({ lowOverheadOn: optionalFeatures?.lowOverhead?.() === true, allMem: memoryPressureWatch.allMemCached() })}`
                // 按电脑配置分档（2026-12-03）：档位、来源、保活数、活会话与休眠会话数（只进一键反馈，不进心跳）。
                + ` · ${tierSnapshotText(list)}`;
            } catch (e) { return '读取失败：' + e.message; } })() }) });
        const feedbackVersionCheck = feedbackEdition ? require('./core/hub-feedback-version-check').createVersionCheck({
          currentVersion: distribution.editionVersion || app.getVersion(),
          loadPages: () => require('./core/app-update/openx-source').loadPages({ fetchImpl: (...args) => net.fetch(...args) }),
        }) : null;
        // 内源整体关掉（AI_HUB_OPENX=0）时不查，反馈照常、不写「检查失败」。
        const feedbackVersionCheckOn = feedbackVersionCheck && require('./core/app-update/openx-source').enabled() ? feedbackVersionCheck : null;
        registerHubFeedbackIpc(ipcMain, feedbackService, { versionCheck: feedbackVersionCheckOn });
        // 「同时关注 AI HUB」（2026-12-08）：反馈 / 调研提交成功后用本人内源账号关注项目；只在公司版（走内源 Issue）开启，失败只记日志。
        try {
          const { createOpenxFollowService, registerOpenxFollowIpc, mockBaseUrl } = require('./main/openx-follow-service');
          const followOn = !!feedbackEdition || !!mockBaseUrl(process.env);
          registerOpenxFollowIpc(ipcMain, createOpenxFollowService({ logsDir: path.join(getHubDataDir(), 'logs'), enabled: () => followOn }));
        } catch (e) { console.warn('[openx-follow] 初始化失败：', e && e.message); }
        // AI_HUB_FEEDBACK_RETRY_MS 只供隔离 E2E 缩短补发间隔；正常每 10 分钟一轮、启动 1 分钟后先试一次。
        const retryMs = Number(process.env.AI_HUB_FEEDBACK_RETRY_MS) || 0;
        afterStartupProceed(() => {
          feedbackService.startRetry(retryMs > 0 ? { intervalMs: retryMs, firstDelayMs: retryMs } : undefined);
          app.on('will-quit', () => feedbackService.stopRetry());
        });
      } catch (e) { console.warn('[hub-feedback] 一键反馈初始化失败：', e && e.message); }
      // 一键入群的发送端（r47；2026-11-28 起统一包也带）：底栏「用户群」弹层 → 维护人电脑上的收件机；收件地址与一键反馈同一个来源。
      try {
        const { createWelinkJoinClient, registerWelinkJoinIpc } = require('./main/welink-join-client');
        registerWelinkJoinIpc(ipcMain, createWelinkJoinClient({ dataDir: getHubDataDir(),
          receiverAddress: sharedFeedbackReceiverAddress() }));
      } catch (e) { console.warn('[welink-join] 初始化失败：', e && e.message); }
      // 社区统计·发送端（2026-11-24）：公司版每小时匿名报一次几个合计值；收件地址与一键反馈同一个来源，本机是收件机时走本地。
      try {
        const communityEdition = distribution.target === 'company' ? (distribution.featureEnabled('memberUpgrade') ? 'public' : 'member') : null;
        const { createCommunityService } = require('./main/community-service');
        const { detectLiveStatus, createForegroundAppWatch } = require('./core/community/live-status-detector');
        const fgAppWatch = (!isIsolatedHub() && communityEdition && process.platform === 'win32')
          ? createForegroundAppWatch({ intervalSec: 6, logger: console })
          : null;
        communityServiceRef = createCommunityService({ dataDir: getHubDataDir(), edition: communityEdition,
          version: distribution.editionVersion || app.getVersion(), profileController: () => profileController,
          receiverAddress: communityEdition ? sharedFeedbackReceiverAddress() : null,
          fetchImpl: (...args) => require('electron').net.fetch(...args),
          isEnabled: () => optionalFeatures.get('community'),
          setEnabledFlag: on => applyOptionalFeature('community', on).then(() => broadcastOptionalFeatures()),
          getHost: () => communityHostRef, onHostPaused: paused => communityBoardAbort(!!paused), sendToRenderer,
          borrowCloudDocsAuth: async cfg => {
            if (!cfg || !cfg.host) return null;
            try {
              const direct = cloudDocsCollectorTransportRef?.peekAuth?.(cfg);
              if (direct && direct.userId && direct.token) return direct;
            } catch { /* 继续下一来源 */ }
            try {
              const w3Cookies = w3LoginCenter?.peekSsoCookiesForHost?.(cfg.host);
              if (w3Cookies) return { cookies: w3Cookies };
            } catch { /* 继续下一来源 */ }
            try {
              if (!w3LoginCenter?.isPaused?.()) {
                const jar = oneboxMcp?.client?._auth?.jar;
                const obCookies = jar && typeof jar.forHost === 'function' ? jar.forHost(cfg.host) : '';
                if (obCookies) return { cookies: obCookies };
              }
            } catch { /* 借不到走兜底 */ }
            return null;
          },
          // 2026-12-12 少打扰：助理本机统计的「等你回复」提醒条数（只取计数，不带会话和内容），随心跳报两个数。
          getAwaitStats: () => { try { return companyAssistantService?.awaitStats?.() || null; } catch { return null; } },
          // 2026-12-09 广场 v2 实时状态识别：结合会议 / 专注 / AI Hub 会话 / 前台应用进程名（绝不读窗口标题或内容），仅产出固定枚举。
          getLiveStatus: () => {
            try {
              const petSt = hubPetController?.getSettings?.();
              const sessions = [];
              if (sessionManager && sessionManager.sessions) {
                const nowMs = Date.now();
                const petState = require('./core/hub-pet/state');
                for (const [sid, s] of sessionManager.sessions) {
                  // 进程已退出、关闭或休眠中、出错收尾的会话不算在干活，也不留余温（Issue #1019：桌宠一直显示干活中）。
                  if (petState.sessionGone(s)) continue;
                  // 停在权限审批或提问上的会话是在等你，不是在干活（与桌宠「等你」灯同一口径，复审 P1-1）。
                  let needsInput = false;
                  try { needsInput = sessionNeedsUserInput(s.info || {}) === true || (!!s.agentTurnActive && !!hubPetPtyWait.get(sid)); } catch { needsInput = false; }
                  const active = petState.sessionWorking(s, { needsInput });
                  const lastAt = Number(s.lastActivityAt || s.updatedAt || s.info?.updatedAt || 0);
                  const recent = !active && lastAt > 0 && (nowMs - lastAt) < 3 * 60 * 1000;
                  if (!active && !recent) continue;
                  const info = s.info || s;
                  const cwd = String(info.cwd || '');
                  let hasGit = false;
                  try { hasGit = !!(cwd && fs.existsSync(path.join(cwd, '.git'))); } catch { hasGit = false; }
                  sessions.push({
                    active,
                    recent,
                    sceneId: info.sceneId || info.scene || '',
                    title: info.title || info.name || '',
                    meetingId: info.meetingId || '',
                    hasGit,
                  });
                }
              }
              let idleSec = 0;
              try { idleSec = powerMonitor.getSystemIdleTime(); } catch { idleSec = 0; }
              return detectLiveStatus({
                inMeeting: (companyAssistantService?.meetings?.live?.size || 0) > 0,
                focusActive: !!(petSt && Number(petSt.focusUntil) > Date.now()),
                assistantBusy: !!companyAssistantService?.isBusy?.(),
                sessions,
                foregroundApp: fgAppWatch ? fgAppWatch.current() : '',
                idleSec,
                now: Date.now(),
              });
            } catch { return ''; }
          },
          onLiveStatusChange: () => { try { hubPetController?.refreshLiveStatus?.(); } catch { /* 桌宠未就绪 */ } },
          onGreetNotice: notice => { try { require('./core/company-assistant/notice-bus').noticeBus().publish(notice); } catch { /* 通知总线未就绪 */ } },
          fgAppWatch,
          isPetEnabled: () => !!hubPetController?.getSettings?.().enabled,
          // 桌宠开启时自带开会软件自动静音与跟着干活（不依赖 shareStatus）；桌宠关闭时为 false。
          isPetUsingFg: () => { const s = hubPetController?.getSettings?.(); return !!(s && s.enabled); },
          liveStatusPollMs: isIsolatedHub() ? 0 : 15 * 1000,
          // AI_HUB_COMMUNITY_PULSE_MS 只供隔离 E2E 缩短首次与之后的间隔；正式实例忽略。
          clientOptions: {
            ...(isIsolatedHub() && Number(process.env.AI_HUB_COMMUNITY_PULSE_MS) > 0
              ? { firstDelayMs: Number(process.env.AI_HUB_COMMUNITY_PULSE_MS), periodMs: Number(process.env.AI_HUB_COMMUNITY_PULSE_MS) } : {}),
            ...(isIsolatedHub() ? {} : { inboxPollMs: 30 * 60 * 1000 }),
          } });
        communityServiceRef.registerIpc(ipcMain);
        afterStartupProceed(() => {
          communityServiceRef.start();
        }).catch(() => {});
        app.on('will-quit', () => {
          fgAppWatch?.stop();
          communityServiceRef?.stop();
        });
      } catch (e) { console.warn('[community] 初始化失败：', e && e.message); }
      if (distribution.target === 'company') try {
        const { createCommunityCrewMain } = require('./main/community-crew-service');
        let teammatesRef = null;
        const crew = createCommunityCrewMain({ dataDir: getHubDataDir(), isEnabled: () => optionalFeatures.get('community'),
          // 团队 tab v2：队友层挂在同一内网端口上（/mate/v1/*），有队友或有效邀请时即使没有旧团队也监听。
          mateHandler: () => (teammatesRef ? req => teammatesRef.handle(req) : null),
          mateWantsListen: () => !!(teammatesRef && teammatesRef.wantsListen()),
          // 旧团队整体停用：不收信、不代答、不执行委托（只读旧名册给「团队」页展示「需要重新邀请」）。
          legacyPassive: true,
          interfaceRuntime: require('./core/interface-first').loadRuntime, // 来信作答先走本机公司模型接口
          communityService: () => communityServiceRef, sendToRenderer, selfDistill: () => selfDistillService,
          taskSessionDeps: {
            createSession: req => sessionOperations.createSession(req),
            sendPrompt: (sessionId, text, clientSubmissionId, opts = {}) => promptOperations.submitPrompt(null, {
              sessionId, text, clientSubmissionId, waitForCliReady: true, waitForModelConfirmation: false, ...(opts || {}),
            }),
            sessionManager,
            transcriptTap,
            codeagentScreenErrors,
            getRecentSessions: () => [...sessionManager.getAllSessions(), ...(() => { try { return lastPersistedSessions; } catch { return []; } })()],
            focusSession: sessionId => { try { focusPrimaryWindow(); sendToRenderer('desktop-notification:open-session', { sessionId }); } catch { /* 窗口未就绪 */ } },
            closeSession: id => require('./core/company-ai-tasks').closeOwnedSession(sessionManager, id),
          },
          localKnowledgeDeps: {
            searchSessions: req => sessionSearchService?.search?.(req, buildSessionSearchSnapshot),
            listMemoryFiles: () => hubMemoryService?.catalog?.(false),
            resolveSessionMeta: id => {
              const sid = String(id || '').trim();
              if (!sid || !/^[a-zA-Z0-9._-]{1,128}$/.test(sid)) return null;
              const live = sessionManager?.getSession?.(sid);
              if (live) return { purpose: live.purpose || '', cwd: live.cwd || '', title: live.title || '', hiddenFromSidebar: !!live.hiddenFromSidebar };
              try {
                const persisted = Array.isArray(lastPersistedSessions)
                  ? lastPersistedSessions.find(s => s && (s.hubId === sid || s.id === sid))
                  : null;
                if (persisted) return { purpose: persisted.purpose || '', cwd: persisted.cwd || '', title: persisted.title || '', hiddenFromSidebar: !!persisted.hiddenFromSidebar };
              } catch { /* 尚未持久化 */ }
              const stored = require('./core/session-store').loadSessionFile(sid, { strict: true });
              if (stored) return { purpose: stored.purpose || '', cwd: stored.cwd || '', title: stored.title || '', hiddenFromSidebar: !!stored.hiddenFromSidebar };
              return null;
            },
          },
          publishNotice: notice => {
            require('./core/company-assistant/notice-bus').noticeBus().publish(notice);
            // 没开公司助理时没人订阅通知总线，团队来信自己弹桌面小卡，点开直达对应团队与来信（桌宠接管时自动去重）。
            // Hub 在前台时只靠社区页未读红点，不弹小卡（批 D D17）。
            if (!require('./core/company-assistant/gate').companyAssistantEnabled() && !skipDesktopCardInForeground(notice)) try { void desktopNotificationController?.show({ sessionId: notice.sessionId || 'community-crew', title: notice.title, body: notice.text, kind: 'assistant', noticeKind: 'crew' }); } catch { /* 小卡没准备好 */ }
          } });
        communityCrewRef = crew;
        crew.registerIpc(ipcMain);
        afterStartupProceed(() => crew.start()).catch(() => {});
        app.on('will-quit', () => crew.stop());
        // 团队 tab v2（2026-12-06）：跨机会话间对话。队友来问时按分身配置起来访会话作答，回复自动送回发问会话。
        try {
          const finalsCache = new (require('./core/hub-assistant/live-history').LiveHistory)();
          const metaOf = id => sessionManager.getSession(id) || (() => {
            if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) return null;
            const saved = require('./core/session-store').loadSessionFile(id, { strict: true });
            return saved ? { ...saved, id: saved.hubId || id } : null;
          })();
          const lastFinal = id => { const meta = metaOf(id); try { const list = meta ? require('./core/feature-agent-finals').read(meta, sessionManager, finalsCache) || [] : []; return list.length ? list[list.length - 1] : null; } catch { return null; } };
          teammatesRef = require('./main/teammates-service').createTeammatesMain({
            dataDir: getHubDataDir(), crew: () => crew, isEnabled: () => optionalFeatures.get('community'), tokenUsage,
            appVersion: app.getVersion(), profile: () => crew.profile(), getConfig: getHubConfig, sendToRenderer, sidebarFolderStore,
            hubCli: () => global.__hubCli || null,
            onNotice: notice => {
              if (!notice || typeof notice !== 'object') return;
              // 来访提问保持静默（只出角标与主页「团队」目录，不弹窗、不抢焦点）；新增队友与直接提问收到回复经提醒总线投递。
              if (notice.kind === 'incoming-ask') return;
              const title = notice.kind === 'mate-added' ? '新增队友'
                : notice.kind === 'direct-reply' ? `队友「${notice.nick || '队友'}」回复了你`
                : '团队动态';
              const text = notice.kind === 'mate-added' ? `${notice.nick || '新队友'} 已成为你的队友`
                : notice.kind === 'direct-reply' ? (notice.preview || '已收到回复，点击查看')
                : String(notice.text || '');
              const sessionId = notice.mateId ? 'teammates:' + notice.mateId : 'teammates';
              const id = `teammates:${notice.kind || 'notice'}:${notice.mateId || ''}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
              const payload = { id, kind: 'crew', notify: true, cta: '查看', sessionId, title, text };
              try { require('./core/company-assistant/notice-bus').noticeBus().publish(payload); } catch { /* 通知总线未就绪 */ }
              if (!require('./core/company-assistant/gate').companyAssistantEnabled() && !skipDesktopCardInForeground(payload)) {
                try { void desktopNotificationController?.show({ sessionId, title, body: text, kind: 'assistant', noticeKind: 'crew' }); } catch { /* 小卡没准备好 */ }
              }
            },
            sessionDeps: {
              createSession: (kind, opts) => sessionOperations.createSession({ kind, opts }),
              // 来访提问：发送层在真正写入回车前调 shouldSubmit（会话没被撤销且分身指纹未变），不满足就不提交。
              sendPrompt: (sessionId, text, clientSubmissionId, extra = {}) => promptOperations.submitPrompt(null, { sessionId, text, clientSubmissionId, waitForCliReady: true, preserveInput: true, ...(typeof extra.shouldSubmit === 'function' ? { shouldSubmit: extra.shouldSubmit } : {}) }),
              getSession: id => sessionManager.getSession(id),
              getSessionMetadata: metaOf,
              resumeSession: async id => { const meta = require('./core/session-store').loadSessionFile(id, { strict: true }); return meta ? resumeSession({ ...meta, hubId: id }) : null; },
              isAgentTurnActive: id => sessionManager.isAgentTurnActive(id),
              lastFinal,
              // 作答过程：与卡片同一套记录解析，只取最近几轮。
              readTurns: id => {
                const s = sessionManager.getSession(id);
                if (!s) return { turns: [] };
                return require('./main/ipc/transcript-handlers').parseSessionTranscript({ hubSessionId: id, ccSessionId: s.ccSessionId || null, transcriptPath: s.transcriptPath || null, kind: s.kind || null, opts: { limit: 8, fromTail: true } }, transcriptIpcDeps);
              },
              closeSession: id => require('./core/company-ai-tasks').closeOwnedSession(sessionManager, id),
              // 撤销即硬停：同步发起结束该会话自己的进程树（session-manager closeSession → _terminateWithTreeSweep，按 PID）。
              stopSessionNow: id => sessionManager.closeSession(id, { reason: 'teammate-revoked' }),
              // 重启续答认领：读落盘的会话记录，只认紧跟本问之后的最终回复。
              answerAfter: (id, needle) => { const saved = require('./core/session-store').loadSessionFile(id, { strict: true }); const live = sessionManager.getSession(id); return require('./core/teammates/answer-after').answerAfter((saved && saved.transcriptPath) || (live && live.transcriptPath) || '', needle); },
            },
          });
          global.__teammates = teammatesRef;
          teammatesRef.registerIpc(ipcMain);
          afterStartupProceed(() => teammatesRef.start()).catch(() => {});
          app.on('will-quit', () => teammatesRef?.stop());
        } catch (e) { console.warn('[teammates] 初始化失败：', e && e.message); }
      } catch (e) { console.warn('[community-crew] 初始化失败：', e && e.message); }
      // 扩展功能：界面问「本机是否开通过、是否已解锁」。
      const sealedModules = require('./core/sealed-modules');
      const sealedMode = sealedModules.present();
      ipcMain.handle('edition:state', () => (sealedMode
        ? { enabled: !sealedModules.loaded(), sealed: true, unlocked: !sealedModules.loaded() && editionChannel.wasUnlocked(getHubDataDir()), switched: sealedModules.loaded() || sealedModules.hasCachedKey(getHubDataDir()) }
        : { enabled: false, unlocked: false, switched: false }));
      ipcMain.handle('edition:relaunch', () => { app.relaunch(); app.quit(); return { ok: true }; });
      ipcMain.handle('edition:switch', async (_e, payload = {}) => {
        if (sealedMode) {
          if (sealedModules.loaded()) return { ok: false, message: '这个版本不需要' };
          const r = await sealedModules.unlockWithCode(typeof payload.code === 'string' ? payload.code : '', { dataDir: getHubDataDir() });
          return r.ok ? { ok: true, sealed: true } : { ok: false, reason: r.reason, message: r.message };
        }
        return { ok: false, message: '这个版本不需要' };
      });
      afterStartupProceed(() => {
        appUpdate.startBackgroundChecks();
      });
      app.on('will-quit', () => { try { unsubOpenxDownloadHook?.(); } catch (_) {} try { appUpdate.applyOnQuit(); } catch (error) { console.warn('[app-update] 退出时替换出错：', error && error.message); } appUpdate.dispose(); });
    } catch (e) {
      console.warn('[app-update] 一键更新初始化失败：', e && e.message);
    }
  }
  // 没有下载源的发行版也注册，界面据 available:false 只显示手动安装说明。
  require('./main/cli-tools-ipc').registerCliToolsIpc(ipcMain, { installer: cliToolsInstallerRef });
  // 组件一键卸载（2026-12-21）：组件中心每行「卸载…」与「卸载全部外部 Agent…」。
  const toolMoveUninstaller = require('./main/ipc/component-uninstall-handlers').registerComponentUninstallIpc(ipcMain, {
    dataDir: getHubDataDir, assistant: () => companyAssistantService, sessionManager: () => sessionManager, cliInstaller: () => cliToolsInstallerRef });
  toolMoveService = require('./main/ipc/tool-move-handlers').registerToolMoveIpc(ipcMain, {
    afterStartupProceed,
    dataDir: getHubDataDir(), installer: cliToolsInstallerRef, uninstaller: toolMoveUninstaller, manager: sessionManager,
    rootOptions: { protectedDirs: require('./main/ipc/config-handlers').hubProtectedDirs() }
  });
  // r58：命令行组件的下载源标识，和 installer.js installOne() 下载时查内源的版本名、文件名一致（cli-<id>-<版本>）。
  if (cliToolsInstallerRef) require('./core/app-update/download-points').register('cli:', async point => {
    const cat = await cliToolsInstallerRef.loadCatalog();
    const want = point.slice(4);
    // 配套 Node 只在本机没有可用 Node 时才会下载（installer.js 同口径），那时才一起看内源。
    let needNode = false;
    if (want === 'dsh' || want === 'pi') {
      try { needNode = !(require('./core/cli-tools/registry').managedBin('node', process.env) || require('./core/local-node').findNode({ env: process.env })); } catch (_) { needNode = false; }
    }
    const ids = needNode ? [want, 'node'] : [want];
    const items = ids.map(id => (cat.components || []).find(c => c.id === id)).filter(Boolean)
      .map(c => ({ file: c.files[0].name, release: `cli-${c.id}-${c.version}`, version: c.version }));
    return items.length ? { items } : null;
  });
}
// r58：所有下载点的「下载源：公司内源」标识（download-source:status），各组件在 core/app-update/download-points.js 登记。
require('./main/download-points-register').registerStaticDownloadPoints({});
require('./main/download-source-ipc').registerDownloadSourceIpc(ipcMain, { getOpenxRecorder: () => appUpdateControllerRef?.openxRecorder || null,
  recordAppInstaller: meta => appUpdateControllerRef?.recordManualDownload?.(meta) });
require('./main/ipc/capability-handlers').registerCapabilityIpc(ipcMain,
  capabilityService);
// 技能广场（2026-11-27，core/skill-plaza/）：员工助手技能导入 + 本机已装 + AgentCenter 一个入口。不联网。
// 隔离测试（CLAUDE_HUB_HOME_DIR）里给 CLAUDE_HUB_SKILL_PLAZA_WECLAW=1 可在没装员工助手时也扫测试 home 下的三个根目录。
let skillPlazaService = null;
try {
  skillPlazaService = new (require('./core/skill-plaza/service').SkillPlazaService)({
    dataDir: getHubDataDir(), homeDir: capabilityService.homeDir,
    findInstall: () => (process.env.CLAUDE_HUB_HOME_DIR ? process.env.CLAUDE_HUB_SKILL_PLAZA_WECLAW === '1'
      : require('./core/weclaw-link').findInstall({ dataDir: getHubDataDir() })),
    // 默认位置找不到时逐级查卸载登记、协议登记、运行中的进程；隔离测试里不查本机真实登记
    locateInstall: opts => (process.env.CLAUDE_HUB_HOME_DIR ? Promise.resolve({ file: '' }) : require('./core/weclaw-link').locateInstall({ dataDir: getHubDataDir(), ...(opts || {}) })),
    catalog: refresh => capabilityService.catalog(refresh),
    // 导入、移除改了技能目录：清掉「资源 → 工具」的能力目录缓存（与 codeagent-market 安装后的做法相同）。
    invalidateCatalog: () => { capabilityService.cache = null; capabilityService.catalogGeneration++; },
    // 导入、移除真正结束时（界面可能早已不等了）通知界面刷新。
    onChanged: info => sendToRenderer('skill-plaza:changed', info),
    market: capabilityService.market,
    codeagentDir: () => capabilityService.codeagentConfigDir(),
    writeClipboard: text => clipboard.writeText(text),
    openExternal: url => shell.openExternal(url),
    openManage: () => sendToRenderer('skill-plaza:open-manage', {}),
    // 超级广场（2026-12-09）：公司版接全公司官方市场目录（借 w3 登录中心）与官方命令行安装；市场域名由公司域名动态拼
    ...(() => { const sp = require('./core/skill-plaza/cloud-wiring'); return sp.wire({ dataDir: getHubDataDir(), homeDir: capabilityService.homeDir, center: () => w3LoginCenter }); })(),
  });
} catch (error) { console.error('[skill-plaza] 技能广场未启动：', error.message); }
require('./main/ipc/skill-plaza-handlers').registerSkillPlazaIpc(ipcMain, () => skillPlazaService);
// 社区广场 · 精选工具箱（2026-12-04，core/community-plaza/）：Skill（共用技能广场台账）/ 规则 / 场景 / 套装 + 本地脱敏投稿体检。
try {
  const communityPlaza = require('./main/community-plaza-service').createCommunityPlazaMain({
    dataDir: getHubDataDir(),
    homeDir: capabilityService.homeDir,
    codeagentDir: () => capabilityService.codeagentConfigDir(),
    isEnabled: () => optionalFeatures.get('community'),
    getHubRulesStore: () => hubMemoryService && hubMemoryService.hubRules,
    getSkillPlazaService: () => skillPlazaService,
    getCapabilityService: () => capabilityService,
    fetchImpl: (...args) => require('electron').net.fetch(...args),
    openExternal: url => shell.openExternal(url),
    sendToRenderer,
  });
  communityPlaza.registerIpc(ipcMain);
} catch (error) { console.error('[community-plaza] 精选工具箱未启动：', error.message); }

// --- Gemini/Codex/Kimi ring-buffer usage scanner ---
// Periodically scans agent sessions' ring buffers for token/model patterns
// and emits status-event so the renderer can show context/usage badges.
const _agentLastStatus = new Map();
const _agentQuota = { gemini: null };
const _codexCliQuotaBySession = new Map();
const CODEX_CLI_USAGE_FRESH_MS = 2 * 60 * 1000;

// --- Codex JSONL-based usage scanner ---
// Codex CLI writes rate-limit snapshots to ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl.
// They are a passive fallback; manual refresh uses app-server for the selected profile.
// Each file contains token_count events with primary (5h) and secondary (7d) windows.
let _codexJsonlLastScan = 0;
let _codexJsonlCached = null;
const _codexJsonlCachedByRoot = new Map();
const CODEX_JSONL_THROTTLE_MS = 5_000;
const CODEX_JSONL_CANDIDATE_LIMIT = 20;

async function scanCodexJsonlUsage(sessionsDir = DEFAULT_CODEX_SESSIONS_ROOT, opts = {}) {
  try {
    const result = await codexJsonlUsageService.scan(sessionsDir, {
      minObservedAt: opts.minObservedAt || 0,
      candidateLimit: CODEX_JSONL_CANDIDATE_LIMIT,
    });
    return result.data;
  } catch {
    return null;
  }
}

async function scanCodexJsonlUsageThrottled(sessionsDir = DEFAULT_CODEX_SESSIONS_ROOT, opts = {}) {
  // A moved-in conversation can write several accounts' quotas to the original
  // history root. Persistent runtime records survive closing that conversation.
  let mixedHistory = true;
  try {
    mixedHistory = require('./core/codex-jsonl-history-guard').isManagedCodexHistoryRoot({dataDir:getHubDataDir(),sessionsRoot:sessionsDir});
  } catch { /* Unknown provenance cannot label an account quota. */ }
  if (mixedHistory) {
    const prefix = path.resolve(sessionsDir).toLowerCase() + '|';
    for (const cachedKey of _codexJsonlCachedByRoot.keys()) if (cachedKey.startsWith(prefix)) _codexJsonlCachedByRoot.delete(cachedKey);
    _codexJsonlCached = null;
    return null;
  }
  const now = Date.now();
  const key = [
    path.resolve(sessionsDir || DEFAULT_CODEX_SESSIONS_ROOT).toLowerCase(),
    Math.floor(Number(opts.minObservedAt) || 0),
  ].join('|');
  const cached = _codexJsonlCachedByRoot.get(key);
  if (!opts.force && cached && now - cached.ts < CODEX_JSONL_THROTTLE_MS) return cached.data;
  const data = await scanCodexJsonlUsage(sessionsDir, opts);
  // A runtime migration can publish its marker while the worker is reading.
  let stillAttributed = false;
  try { stillAttributed = !require('./core/codex-jsonl-history-guard').isManagedCodexHistoryRoot({dataDir:getHubDataDir(),sessionsRoot:sessionsDir}); } catch {}
  if (!stillAttributed) { _codexJsonlCachedByRoot.delete(key); _codexJsonlCached = null; return null; }
  _codexJsonlCachedByRoot.set(key, { ts: now, data });
  _codexJsonlLastScan = now;
  _codexJsonlCached = data;
  return data;
}

// Token-based rolling-window tracker for Gemini/Codex (fallback).
const AGENT_LIMITS = {
  gemini: { tokens5h: 2_000_000, tokens7d: 50_000_000 },
  codex:  { tokens5h: 1_000_000, tokens7d: 10_000_000 },
};
const _agentTokenLog = { gemini: [], codex: [] }; // [{ts, tokens}]

function agentUsageScopeKey(sessionsRoot) {
  return path.resolve(sessionsRoot || DEFAULT_CODEX_SESSIONS_ROOT).toLowerCase();
}

function recordAgentTokens(kind, tokens, scopeKey = null) {
  if (!_agentTokenLog[kind]) return;
  _agentTokenLog[kind].push({ ts: Date.now(), tokens, scopeKey });
}

function calcAgentUsage(kind, scopeOrRoot = null) {
  const log = _agentTokenLog[kind];
  if (!log) return null;
  const now = Date.now();
  const H5 = 5 * 3600 * 1000;
  const D7 = 7 * 86400 * 1000;
  // Prune entries older than 7d
  while (log.length && log[0].ts < now - D7) log.shift();
  const scopeKey = scopeOrRoot ? agentUsageScopeKey(scopeOrRoot) : null;
  const scopedLog = scopeKey ? log.filter(e => e.scopeKey === scopeKey) : log;
  const tok5h = scopedLog.filter(e => e.ts >= now - H5).reduce((s, e) => s + e.tokens, 0);
  const tok7d = scopedLog.reduce((s, e) => s + e.tokens, 0);
  const lim = AGENT_LIMITS[kind];
  if (!lim) return null;
  if (tok5h === 0 && tok7d === 0) return null;
  return {
    usage5h: { pct: Math.min(100, Math.round(tok5h / lim.tokens5h * 100)), resetsAt: now + H5 },
    usage7d: { pct: Math.min(100, Math.round(tok7d / lim.tokens7d * 100)), resetsAt: now + D7 },
  };
}

const _agentBufferRevisions = new Map();
let _agentUsageBroadcastSignature = '';
async function scanAgentSessions(opts = {}) {
  const force = !!opts.force;
  const allSessions = sessionManager.getAllSessions();
  const liveIds = new Set(allSessions.map(s => s.id));
  for (const id of _agentBufferRevisions.keys()) if (!liveIds.has(id)) _agentBufferRevisions.delete(id);
  for (const s of allSessions) {
    if (['codex-app-server','acp'].includes(s.runtimeBackend)) continue;
    const runtimeKind = s.transcriptKind || s.kind;
    // agy reports quota via /usage; retired Gemini footer parsing is not evidence.
    if (/^gemini(?:-resume)?$/.test(runtimeKind) && require('./core/antigravity-config').isAntigravity(s)) continue;
    const isOpenAiCodex = s.kind === 'codex' || s.kind === 'codex-resume';
    if (runtimeKind !== 'gemini' && !isCodexBaseKind(runtimeKind) && !isKimiCliKind(runtimeKind)) continue;
    if (s.status === 'dormant') continue;
    const revision = sessionManager.getSessionOutputRevision?.(s.id);
    const bufferKey = revision == null ? null : `${runtimeKind}:${revision}`;
    if (!force && bufferKey !== null && _agentBufferRevisions.get(s.id) === bufferKey) continue;
    const buf = sessionManager.getSessionBuffer(s.id);
    if (!buf) continue;
    const plain = stripAnsi(buf);
    const parsed = runtimeKind === 'gemini'
      ? parseGeminiUsage(plain)
      : isKimiCliKind(runtimeKind)
        ? parseKimiUsage(plain)
        : parseCodexUsage(plain);
    if (bufferKey !== null) _agentBufferRevisions.set(s.id, bufferKey);
    if (isOpenAiCodex && (parsed.usage5h || parsed.usage7d)) {
      const usageSig = JSON.stringify({ usage5h: parsed.usage5h || null, usage7d: parsed.usage7d || null });
      const usageKey = s.id + ':codex-cli-usage';
      if (_agentLastStatus.get(usageKey) !== usageSig) {
        _agentLastStatus.set(usageKey, usageSig);
        recordCodexCliUsage(
          _codexCliQuotaBySession,
          s,
          parsed,
          Date.now(),
          DEFAULT_CODEX_SESSIONS_ROOT,
        );
      }
    }
    if (parsed.tokensUsed) {
      const prev = _agentLastStatus.get(s.id + ':tok');
      if (prev !== parsed.tokensUsed) {
        const delta = prev ? parsed.tokensUsed - prev : parsed.tokensUsed;
        const scopeKey = isOpenAiCodex
          ? agentUsageScopeKey(s.codexSessionsRoot || DEFAULT_CODEX_SESSIONS_ROOT)
          : null;
        if (delta > 0 && !(isOpenAiCodex && s.codexRuntimeHome)) recordAgentTokens(isOpenAiCodex ? 'codex' : runtimeKind, delta, scopeKey);
        _agentLastStatus.set(s.id + ':tok', parsed.tokensUsed);
      }
    }
    // Gemini quotaPct → direct sidebar usage (real API quota from CLI footer)
    if (parsed.quotaPct != null) {
      const now = Date.now();
      const H5 = 5 * 3600 * 1000;
      const usageObj = { usage5h: { pct: parsed.quotaPct, resetsAt: now + H5 }, _ts: now };
      _agentQuota.gemini = usageObj;
    }
    if (!parsed.model && !parsed.tokensUsed && parsed.contextPct == null && parsed.quotaPct == null) continue;
    const prev = _agentLastStatus.get(s.id);
    const sig = JSON.stringify(parsed);
    if (prev === sig) continue;
    _agentLastStatus.set(s.id, sig);
    const payload = { sessionId: s.id };
    if (parsed.contextPct != null) payload.contextPct = parsed.contextPct;
    if (parsed.contextUsed != null) payload.contextUsed = parsed.contextUsed;
    if (parsed.contextMax != null) payload.contextMax = parsed.contextMax;
    if (parsed.model) {
      syncSessionRuntimeModel(s.id, parsed.model);
      payload.model = parsed.model;
    }
    sendToRenderer('status-event', payload);
  }
  // 额度条、多账号页都关着（公司版）：只有开着 Codex 会话时才汇总 Codex 用量（首页「5h 配额接近耗尽」提醒要用），
  // 否则不再每 5 秒读用量缓存文件、扫 Codex 记录（2026-11-25 开销修复）。
  if (!force && !subscriptionUsageShown() && !allSessions.some(s => (s.kind === 'codex' || s.kind === 'codex-resume') && s.status !== 'dormant')) return {};
  // Expire stale CLI quota entries (no fresh CLI data for >10 min).
  const now = Date.now();
  if (_agentQuota.gemini && _agentQuota.gemini._ts && now - _agentQuota.gemini._ts > 10 * 60 * 1000) {
    _agentQuota.gemini = null;
  }
  pruneCodexCliUsage(_codexCliQuotaBySession, now, 10 * 60 * 1000);
  // Build and broadcast per-provider usage.
  // Manual app-server reads are authoritative for the selected profile. Newer
  // CLI/JSONL snapshots may supersede them only when the weekly reset boundary
  // proves they belong to the same account/window.
  const agentData = {};
  // Codex: visible `/usage` output is the freshest user-triggered source.
  // Fall back to JSONL token_count snapshots, then local token estimates.
  const codexScope = currentCodexUsageScope();
  const freshCodexCliUsage = selectCodexCliUsageForScope(_codexCliQuotaBySession, codexScope, {
    now,
    maxAgeMs: CODEX_CLI_USAGE_FRESH_MS,
    defaultSessionsRoot: DEFAULT_CODEX_SESSIONS_ROOT,
  });
  const cachedCodexCliUsage = selectCodexCliUsageForScope(_codexCliQuotaBySession, codexScope, {
    now,
    maxAgeMs: 10 * 60 * 1000,
    defaultSessionsRoot: DEFAULT_CODEX_SESSIONS_ROOT,
  });
  const codexJsonl = freshCodexCliUsage ? null : await scanCodexJsonlUsageThrottled(codexScope.sessionsRoot, {
    force,
    minObservedAt: codexScope.authSinceMs || 0,
  });
  if (freshCodexCliUsage) {
    const payload = { ...freshCodexCliUsage, source: 'cli-usage', observedAt: freshCodexCliUsage._ts, _ts: freshCodexCliUsage._ts };
    agentData.codex = attachCodexUsageScope(payload, codexScope);
    cacheAgentUsage('codex', payload, codexScope);
  } else if (codexJsonl) {
    const payload = { ...codexJsonl, source: 'jsonl', _ts: codexJsonl.observedAt || now };
    agentData.codex = attachCodexUsageScope(payload, codexScope);
    cacheAgentUsage('codex', payload, codexScope);
  } else if (cachedCodexCliUsage) {
    const payload = { ...cachedCodexCliUsage, source: 'cli', observedAt: cachedCodexCliUsage._ts, _ts: cachedCodexCliUsage._ts };
    agentData.codex = attachCodexUsageScope(payload, codexScope);
    cacheAgentUsage('codex', payload, codexScope);
  } else {
    const usage = calcAgentUsage('codex', codexScope.sessionsRoot);
    if (usage) {
      const payload = { ...usage, source: 'estimate', observedAt: now, _ts: now };
      agentData.codex = attachCodexUsageScope(payload, codexScope);
      cacheAgentUsage('codex', payload, codexScope);
    } else {
      agentData.codex = attachCodexUsageScope({ usage5h: null, usage7d: null, unavailable: true }, codexScope);
    }
  }
  const inMemoryLiveForScope = _codexLiveUsage && _codexLiveUsage.scopeKey === codexScope.scopeKey
    ? expireCodexUsageWindows(_codexLiveUsage, now)
    : null;
  const diskForScope = loadUsageCacheForCurrentConfig().codex;
  const cachedLiveForScope = diskForScope && diskForScope.source === 'app-server'
    ? expireCodexUsageWindows(diskForScope, now)
    : null;
  const liveForScope = mergeCodexEntry(cachedLiveForScope, inMemoryLiveForScope, now);
  if (shouldPreferCodexLiveUsage(liveForScope, agentData.codex, now)) {
    agentData.codex = liveForScope;
    cacheAgentUsage('codex', liveForScope, codexScope);
  }
  agentData.codex = mergeCodexEntry(diskForScope, agentData.codex, now);
  // Gemini: quota from CLI footer > token estimates
  if (_agentQuota.gemini) {
    const gemData = { usage5h: _agentQuota.gemini.usage5h };
    const tokenUsage = calcAgentUsage('gemini');
    if (tokenUsage && tokenUsage.usage7d) gemData.usage7d = tokenUsage.usage7d;
    agentData.gemini = gemData;
    cacheAgentUsage('gemini', gemData);
  } else {
    const usage = calcAgentUsage('gemini');
    if (usage) { agentData.gemini = usage; cacheAgentUsage('gemini', usage); }
  }
  const broadcastSignature = JSON.stringify(agentData);
  if (Object.keys(agentData).length > 0 && (force || broadcastSignature !== _agentUsageBroadcastSignature)) {
    _agentUsageBroadcastSignature = broadcastSignature;
    sendToRenderer('agent-usage', agentData);
  }
  return agentData;
}

let _agentScanInterval = null;
let _agentScanInFlight = null;
let _deepseekBalanceRefreshInFlight = null;
let _deepseekBalanceLastAttempt = 0;
let _kimiUsageRefreshInFlight = null;
let _kimiUsageLastAttempt = 0;
let _codexUsageRefreshInFlight = null;
let _codexUsageLastAttempt = 0;
const DEEPSEEK_BALANCE_REFRESH_MS = 5 * 60 * 1000;
const KIMI_USAGE_REFRESH_MS = 5 * 60 * 1000;
const CODEX_USAGE_REFRESH_MS = 5 * 60 * 1000;

function refreshCodexUsageIfDue(force = false) {
  const now = Date.now();
  if (_codexUsageRefreshInFlight) return _codexUsageRefreshInFlight;
  if (!force && now - _codexUsageLastAttempt < CODEX_USAGE_REFRESH_MS) return null;
  _codexUsageLastAttempt = now;
  _codexUsageRefreshInFlight = refreshCodexAccountUsageLive()
    .then((codex) => {
      sendToRenderer('agent-usage', { codex });
      return codex;
    })
    .finally(() => { _codexUsageRefreshInFlight = null; });
  return _codexUsageRefreshInFlight;
}

function refreshDeepSeekBalanceIfDue(force = false) {
  const now = Date.now();
  if (_deepseekBalanceRefreshInFlight) return _deepseekBalanceRefreshInFlight;
  if (!force && now - _deepseekBalanceLastAttempt < DEEPSEEK_BALANCE_REFRESH_MS) return null;
  _deepseekBalanceLastAttempt = now;
  _deepseekBalanceRefreshInFlight = refreshDeepSeekAccountBalanceLive()
    .then((deepseek) => {
      sendToRenderer('agent-usage', { deepseek });
      return deepseek;
    })
    .catch(() => null)
    .finally(() => { _deepseekBalanceRefreshInFlight = null; });
  return _deepseekBalanceRefreshInFlight;
}

function refreshKimiUsageIfDue(force = false) {
  const now = Date.now();
  if (_kimiUsageRefreshInFlight) return _kimiUsageRefreshInFlight;
  if (!force && now - _kimiUsageLastAttempt < KIMI_USAGE_REFRESH_MS) return null;
  _kimiUsageLastAttempt = now;
  _kimiUsageRefreshInFlight = refreshKimiAccountUsageLive()
    .then((kimi) => {
      sendToRenderer('agent-usage', { kimi });
      return kimi;
    })
    .catch(() => null)
    .finally(() => { _kimiUsageRefreshInFlight = null; });
  return _kimiUsageRefreshInFlight;
}

// 订阅额度条或多账号页开着时才需要后台刷新各家订阅额度（2026-11-25 开销修复）：公司版两者都关，
// 以前这些每 5 秒的刷新照样在跑。上下文环、模型名等会话状态（scanAgentSessions 的逐会话部分）不受影响；
// DeepSeek 余额（首页低余额提醒）照旧刷新。
const CLAUDE_QUOTA_HINT_REFRESH_MS = 5 * 60_000;
let _claudeQuotaHintInterval = null;
function subscriptionUsageShown() {
  const distribution = require('./core/distribution');
  return distribution.featureEnabled('quotaBar') || distribution.featureEnabled('accounts');
}
function startAgentScanner() {
  if (_agentScanInterval) return;
  const usageShown = subscriptionUsageShown();
  const run = () => {
    if (usageShown && (!process.env.CLAUDE_HUB_HOME_DIR || process.env.AI_HUB_ANTIGRAVITY_COMMAND)) {
      void refreshAntigravityUsage().catch(error => console.warn('[antigravity-usage]', error.message));
    }
    if (_agentScanInFlight) return _agentScanInFlight;
    _agentScanInFlight = scanAgentSessions()
      .catch(error => console.warn('[usage-scan] failed:', error && error.message))
      .finally(() => { _agentScanInFlight = null; });
    return _agentScanInFlight;
  };
  void run();
  if (usageShown) {
    void claudeAccountRefresh.tick();
    void refreshCodexUsageIfDue(true).catch(() => null);
    refreshKimiUsageIfDue(true);
  }
  refreshDeepSeekBalanceIfDue(true);
  _agentScanInterval = setInterval(() => {
    void run();
    if (usageShown) {
      void claudeAccountRefresh.tick();
      const codexRefresh = refreshCodexUsageIfDue(false);
      if (codexRefresh) void codexRefresh.catch(() => null);
      refreshKimiUsageIfDue(false);
    }
    refreshDeepSeekBalanceIfDue(false);
  }, 5000);
  // 额度条和多账号页都关着（公司版）时，首页「Claude 5h 配额接近耗尽」提醒仍要有数：保留每 5 分钟一次的低频后台刷新，
  // 加上窗口获焦时的刷新（browser-window-focus）。单次只读一份用量，开销很小，低开销模式下也保留这一档。
  if (!usageShown && !_claudeQuotaHintInterval) {
    _claudeQuotaHintInterval = setInterval(() => { void claudeAccountRefresh.tick(); }, CLAUDE_QUOTA_HINT_REFRESH_MS);
    _claudeQuotaHintInterval.unref?.();
  }
}

app.whenReady().then(async () => {
  traceStartup('app.whenReady');
  // 2 秒内连点与并发启动协调（#2968 P1-1 & R2 P1）：在短时启动判定锁（startup-claim.lock）内完成
  // 「探测 → 无其他实例则监听并写控制文件」，监听成功与控制文件落盘分开记录：首次写控制文件遇瞬时
  // EBUSY/EPERM/EACCES 时在持锁期间复用已监听端口有限重试，全部失败返回 false 不缓存失败态，允许后续重试。
  let hookListenPromise = null;
  let earlyControlWritten = false;
  let earlyControlWriteInFlight = null;
  const ensureHookServerEarly = () => {
    if (hookListenPromise) return hookListenPromise;
    hookListenPromise = (async () => {
      traceStartup('hook listen start');
      hookPort = await listenWithFallback();
      if (hookPort) {
        console.log(`[群聊] hook server listening on 127.0.0.1:${hookPort}`);
        sessionManager.hookPort = hookPort;
        try { require('./scripts/hub-identity').writeEndpoint(process.env, hookPort); } catch (error) { console.warn('[hub-identity] 登记端口失败：' + error.message); }
      } else {
        console.warn('[群聊] hook server failed to bind — falling back to silence detection');
      }
      traceStartup(`hook listen done (${hookPort || 'none'})`);
      return hookPort;
    })().catch((e) => {
      hookListenPromise = null;
      console.warn('[hub-control] early hook listen failed:', e && e.message);
      return null;
    });
    return hookListenPromise;
  };
  const registerHubControlEarly = async () => {
    await ensureHookServerEarly();
    if (earlyControlWritten) return true;
    if (earlyControlWriteInFlight) return earlyControlWriteInFlight;
    earlyControlWriteInFlight = (async () => {
      const dataDir = getHubDataDir();
      try {
        const removed = hubControl.cleanStale(dataDir);
        if (removed.length) console.log(`[hub-control] cleaned stale entries for pids: ${removed.join(', ')}`);
      } catch (_) { /* 清理陈旧控制文件失败不影响本次登记 */ }
      const initialCdpPort = _cdpMode.enabled ? (_cdpMode.argvPort || null) : null;
      const writeResult = await hubInstancePrompt.writeControlFileWithRetry({
        writeControlFile: () => hubControl.writeControlFile({
          pid: process.pid,
          hookPort,
          cdpPort: initialCdpPort,
          token: HOOK_TOKEN,
          dataDir,
          startedAt: HUB_PROCESS_STARTED_AT,
          nativeOwnershipVersion: 1,
          sessionExclusiveVersion: 1,
        }),
        logger: console,
      });
      if (writeResult.ok) {
        earlyControlWritten = true;
        console.log(`[hub-control] control file written: pid=${process.pid} hookPort=${hookPort} cdpPort=${initialCdpPort}`);
        return true;
      }
      const errMsg = writeResult.error && writeResult.error.message ? writeResult.error.message : String(writeResult.error || 'unknown');
      console.warn('[hub-control] early init failed:', errMsg);
      return false;
    })().finally(() => {
      earlyControlWriteInFlight = null;
    });
    return earlyControlWriteInFlight;
  };

  let switchFailed = false;
  // 多开提示（体验 7，#2968）：必须在 createWindow() 与后台服务启动前探测已有活实例，
  // 弹独立无父窗的前台提示框（不挂隐藏主窗、绝不先弹第二个最大化窗）；选「切过去」唤醒旧窗后直接 app.exit(0) 秒退。
  if (!isIsolatedHub() || process.env.CLAUDE_HUB_MULTI_OPEN_PROMPT === '1') {
    let switchedToOther = false;
    try {
      const result = await hubInstancePrompt.promptIfAnotherHubRunning({
        dataDir: getHubDataDir(),
        selfStartedAt: HUB_PROCESS_STARTED_AT,
        enabled: () => optionalFeatures.get('multiOpen'),
        setSuppressed: () => { optionalFeatures.set('multiOpen', false); sendToRenderer('optional-features:changed', optionalFeatureList()); },
        registerSelf: registerHubControlEarly,
        askUser: options => {
          // 隔离端到端测试：按环境变量自动作答（0=切过去，1=再开一个），只记日志；未设变量时弹真实独立前景框。
          const answer = isIsolatedHub() ? process.env.CLAUDE_HUB_MULTI_OPEN_PROMPT_ANSWER : '';
          if (answer === '0' || answer === '1') {
            console.log(`[multi-open] (测试自动作答 ${answer}) ${options.message} | ${options.detail.replace(/\s+/g, ' ')} | 按钮 ${options.buttons.join('/')}`);
            return Promise.resolve({ response: Number(answer), checkboxChecked: false });
          }
          try { if (typeof app.focus === 'function') app.focus({ steal: true }); } catch (_) {}
          return askHubDecision(options);
        },
        quit: () => { switchedToOther = true; },
      });
      if (switchedToOther || result.action === 'switched') {
        settleStartupProceed(false);
        try { hubControl.unlinkSelf(getHubDataDir(), process.pid); } catch (_) {}
        try { process.__hubLifecycleJournal?.dispose?.(); } catch (_) {}
        app.exit(0);
        return;
      }
      if (result.action === 'switch-failed') {
        const answer = isIsolatedHub() ? process.env.CLAUDE_HUB_MULTI_OPEN_PROMPT_ANSWER : '';
        if (answer !== '0' && answer !== '1') {
          switchFailed = true;
        }
      }
    } catch (error) {
      console.warn('[multi-open] 提示失败：', error && error.message);
    }
  }
  settleStartupProceed(true);
  await registerHubControlEarly();

  // 继承来的 CODEAGENT3_CONFIG_DIR 采用还是忽略（core/codeagent-config.js loadInheritedDecision）：只在有继承值、且不是默认 ~/.cac 时
  // 读一次注册表（PowerShell，8 秒超时），和下面的启动工作并行；部署 CodeAgent hook 前等它出结果，之后的会话、hook、直查用同一个判定。
  const codeagentInheritedReady = (async () => {
    // 判定看的是继承来的原始环境（core/clean-launch-env.js inheritedEnv，启动自检前的那份）。
    // 判定出来后，确认不该用（落在号池里 / 注册表里没有）就从 Hub 进程环境里去掉（core/clean-launch-env.js），Hub 的终端和之后的再启动都不再带。
    try {
      const launchEnv = require('./core/clean-launch-env');
      const decision = await require('./core/codeagent-config').loadInheritedDecision({ env: launchEnv.inheritedEnv(), dataDir: getHubDataDir() });
      try { launchEnv.applyConfigDirDecision(decision, { dataDir: getHubDataDir() }); } catch (error) { console.warn('[launch-env] 去掉继承的配置目录失败：' + error.message); }
      return decision;
    }
    catch (error) { console.warn('[codeagent-config] 判定继承的配置目录失败（按忽略处理）：' + error.message); return null; }
  })();
  // Source-mode Electron has no installed exe identity of its own. Keep a
  // branded Start Menu shortcut + Jump List relaunch task bound to the Hub
  // AUMID, or Windows can cache a bare electron.exe relaunch command. Isolated
  // E2E Hubs must never touch this production Shell registration.
  if (process.platform === 'win32' && !isIsolatedHub()) {
    // 安装版：图标只能用 exe 自己内嵌的那份。claude-wx.ico 在 app.asar 里，Hub 自己读得到（健康检查照样通过），
    // Windows 资源管理器读不到，开始菜单快捷方式（任务栏按它取图标）就显示成白色文档（2026-10-09 公司真机）。
    // 2026-10-13：图标文件解包到 app.asar.unpacked（package.json asarUnpack），资源管理器读得到，
    // 一键更新也会换掉它；没有（老安装包）才退回 exe 自带的图标。
    const unpackedHubIcon = HUB_IS_PACKAGED ? path.join(process.resourcesPath, 'app.asar.unpacked', 'claude-wx.ico') : null;
    const hubIconPath = HUB_IS_PACKAGED
      ? (unpackedHubIcon && fs.existsSync(unpackedHubIcon) ? unpackedHubIcon : process.execPath)
      : path.join(__dirname, 'claude-wx.ico');
    const hubProductVersion = (() => {
      try { return require('./package.json').version || ''; } catch { return ''; }
    })();
    const brandingOptions = {
      execPath: process.execPath,
      icoPath: hubIconPath,
      productVersion: hubProductVersion,
    };

    const startShellIntegration = (execPath) => {
      const windowsShellOptions = {
        app,
        shell,
        appRoot: __dirname,
        execPath,
        isPackaged: HUB_IS_PACKAGED,
        iconPath: hubIconPath,
      };
      const shellResult = ensureWindowsShellIntegration(windowsShellOptions);
      if (shellResult.legacyBackupPath) {
        console.warn(`[windows-shell] retired broken Electron shortcut: ${shellResult.legacyBackupPath}`);
      }
      if (windowsShellWatchdog) windowsShellWatchdog.stop();
      // The canonical shortcut was observed disappearing hours after a successful
      // repair, leaving an otherwise valid .ico rendered as Windows' white-page
      // placeholder. Re-check the tiny Shell Link every 15s and repair drift.
      windowsShellWatchdog = startWindowsShellIntegrationWatchdog({
        ...windowsShellOptions,
        // 每一拍无条件重贴窗口图标：Explorer 重启丢 HICON 时快捷方式是好的，
        // 健康检查不会失败，onRepair 不会触发（详见 reassertHubWindowIcon 注释）。
        onTick: reassertHubWindowIcon,
        onRepair: reassertHubWindowIcon,
      });
      return windowsShellOptions.execPath;
    };

    // 快捷方式先指向当前可用的启动器：品牌化副本在就用它，不在就回落 electron.exe。
    let hubLaunchExePath = startShellIntegration(HUB_IS_PACKAGED ? process.execPath : resolveHubLaunchExePath(brandingOptions));

    // 安装版：一键更新换了图标、exe 还是旧的 —— 把开始菜单、桌面、任务栏固定项里指向本程序的快捷方式图标改指向新图标。
    if (HUB_IS_PACKAGED && hubIconPath !== process.execPath && !isIsolatedHub()) {   // 隔离测试实例不碰真实快捷方式（复审补点）
      try {
        const { refreshPackagedShortcutIcons, getShortcutPaths } = require('./core/windows-shell-integration');
        const changed = refreshPackagedShortcutIcons({
          shell, execPath: process.execPath, iconPath: hubIconPath,
          shortcutFiles: [getShortcutPaths({ app }).shortcutPath],
          dirs: [app.getPath('desktop'), path.join(app.getPath('appData'), 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar')],
        });
        if (changed.length) {
          console.log(`[windows-shell] 快捷方式换成新图标：${changed.map(f => path.basename(f)).join('、')}`);
          // 让资源管理器刷新图标缓存，任务栏不用等重新登录。
          const ie4uinit = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'ie4uinit.exe');
          if (fs.existsSync(ie4uinit)) spawn(ie4uinit, ['-show'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        }
      } catch (error) {
        console.warn('[windows-shell] 快捷方式图标更新失败：', error.message);
      }
    }

    // 发行版的免安装包（zip 解压即用）第一次打开时在桌面建快捷方式（core/portable-desktop-shortcut.js）。
    // 隔离的测试实例（发版验收会启动免安装包）不碰真实桌面。
    if (HUB_IS_PACKAGED && require('./core/distribution').community && !isIsolatedHub()) {
      try {
        const r = require('./core/portable-desktop-shortcut').ensurePortableDesktopShortcut({
          shell, execPath: process.execPath, desktopDir: app.getPath('desktop'), dataDir: getHubDataDir(),
          name: require('./core/distribution').productName, iconPath: hubIconPath !== process.execPath ? hubIconPath : '',
        });
        if (r.action !== 'skipped') console.log(`[portable-shortcut] ${r.action}：${r.linkPath}`);
      } catch (error) {
        console.warn('[portable-shortcut] 桌面快捷方式没建成：', error.message);
      }
    }

    // 品牌化副本缺失或过期时后台重建。electron.exe 220MB+，读+改资源+写一整遍
    // 要好几秒，绝不能在主进程同步跑；用 ELECTRON_RUN_AS_NODE 起子进程。
    // 只新增/替换 AIHubCommunity.exe，永不触碰 electron.exe（node_modules 完整性铁律）。
    // 安装版的 exe 在打包时已经换好图标和版本信息，不需要（也做不到：脚本和 resedit 都在 app.asar 里）运行时品牌化。
    const brandingState = HUB_IS_PACKAGED ? { healthy: true } : describeBrandingHealth(brandingOptions);
    if (!brandingState.healthy && brandingState.expected) {
      console.log(`[hub-brand] ${brandingState.message}，后台重建中`);
      const child = spawn(process.execPath, [path.join(__dirname, 'scripts', 'brand-hub-exe.js')], {
        cwd: __dirname,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let childLog = '';
      child.stdout.on('data', d => { childLog += d.toString(); });
      child.stderr.on('data', d => { childLog += d.toString(); });
      child.on('error', err => console.warn(`[hub-brand] spawn 失败：${err.message}`));
      child.on('exit', (code) => {
        if (code !== 0) {
          console.warn(`[hub-brand] 重建失败 (exit ${code})，快捷方式继续用 electron.exe\n${childLog.trim()}`);
          return;
        }
        const rebuiltExePath = resolveHubLaunchExePath(brandingOptions);
        if (rebuiltExePath === hubLaunchExePath) return;
        // 重建成功：把快捷方式和 Jump List 重指到品牌化 exe。下次从桌面启动，
        // 窗口类图标就是橙色 logo，Explorer 再怎么重建任务栏都摸不到 Electron 原子。
        hubLaunchExePath = startShellIntegration(rebuiltExePath);
        console.log(`[hub-brand] 已重建并重指快捷方式：${rebuiltExePath}`);
      });
      child.unref();
    }
  }
  const _home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  // Isolated E2E must not mutate or poll production ~/.claude settings. Real
  // Claude integration tests provide their own config explicitly; ordinary
  // renderer/PTY tests need no hook deployment at all.
  // 端到端测试可以在完全伪造的 home 里部署 hook（CLAUDE_HUB_HOME_DIR 必须就是当前 home）。
  const e2eFakeHome = process.env.CLAUDE_HUB_E2E_FAKE_HOME === '1' && !!process.env.CLAUDE_HUB_HOME_DIR
    && path.resolve(process.env.CLAUDE_HUB_HOME_DIR).toLowerCase() === path.resolve(_home).toLowerCase();
  const hookSourceScriptsDir = HUB_IS_PACKAGED
    ? path.join(process.resourcesPath, 'scripts')
    : path.join(__dirname, 'scripts');
  const { dirs: claudeDirs, shouldAudit, deployForSession } = require('./core/claude-hook-integration').claudeHomeHooks({
    home: _home, sourceScriptsDir: hookSourceScriptsDir, isolated: isIsolatedHub(), fakeHome: e2eFakeHome,
  });
  traceStartup('deploy hooks start');
  // 2026-05-05 maintainer：所有 Claude family 隔离配置目录都必须部署 Stop hook，否则
  //   该家族 sub session 完成时 CC 不调 hook → notifyClaudeStop 永不触发 →
  //   ClaudeTap.JsonlTail 永不启动 → stop_reason 主路径 + idle 兜底全失效 →
  //   群聊卡片自动同步死，只能等 5min 硬 timeout 或用户手动点提取。
  //   scripts/session-hub-hook.py 也不存在。与 findTranscriptByCCSessionId 的
  //   candidateRoots 列表对齐，单一真理源应在 ai-kinds.js（后续可重构）。
  // 账号对齐（2026-10-24）：独立账号目录先按主账号同步设置/技能/插件/MCP，再装 hook。
  if (!isIsolatedHub()) for (const dir of claudeProfileHookDirs()) alignClaudeProfileDir(dir);
  for (const claudeDir of claudeDirs.filter(shouldAudit)) ensureHooksDeployed(claudeDir);
  // 首次会话不能等下一次看护，也不能沿用安装前的检测结果。只给实际使用的外壳写 hook，
  // 不做账号对齐或项目授权，尤其不能把主账号的设置带到 DeepSeek。
  sessionManager.deployClaudeSessionHooks = deployForSession;
  // 会话启动前再补一次：运行中新加的账号目录也能当场装上。隔离 Hub 不碰真实账号目录。
  sessionManager.deployClaudeProfileHooks = (dir, { managed = false } = {}) => {
    if (managed) {
      // Managed runtimes keep their own settings/history; inherit only completed
      // onboarding so new accounts and previously stranded runtimes behave alike.
      const home = process.env.CLAUDE_HUB_HOME_DIR || process.env.USERPROFILE || process.env.HOME || os.homedir();
      require('./core/claude-profile-align').alignClaudeOnboarding({
        primaryStateFile: path.join(home, '.claude.json'), profileDir: dir });
      ensureHooksDeployed(dir);
    }
    else if (!isIsolatedHub()) { alignClaudeProfileDir(dir); ensureHooksDeployed(dir); }
  };
  // 公司 Code Agent（Claude 形态，core/codeagent-config.js）：配置目录已存在才部署，不凭空创建 ~/.cac。
  // 隔离 Hub 只在测试显式指定了它的配置目录时部署，绝不碰真实 home。
  // 卡片后台终端改掉的账号默认模型：上次 Hub 中途退出没来得及写回的，按记录比对后补写回（core/codeagent-terminal-model-restore.js）。
  // 放在默认模型看护启动之前：看护起来时读到的已是恢复后的值，不会把这次写回误记成外部改动（审查 P1）。
  try { require('./core/codeagent-terminal-model-restore').recover({ dataDir: getHubDataDir() }); }
  catch (error) { console.warn('[codeagent-terminal-model-restore] 启动补写回失败：' + error.message); }
  const codeagentHookTargets = [];
  try {
    await codeagentInheritedReady;
    const codeagentConfig = require('./core/codeagent-config').resolveCodeAgentConfig(process.env);
    // 继承来的配置目录采用 / 忽略都在日志里记一笔（不写路径）；放到下一轮事件循环，不占启动时间
    setImmediate(() => {
      try {
        const startEnv = require('./core/clean-launch-env').inheritedEnv();
        const inherited = require('./core/codeagent-config').inheritedConfigDirInfo(startEnv, undefined, { dataDir: getHubDataDir() });
        if (inherited) console.warn(`[codeagent-config] ${inherited.note}（变量 ${inherited.variable}，来源 ${inherited.origin}，${inherited.inPool ? '它落在号池目录里' : '它不在号池目录里'}）；个人账号目录来源：${require('./core/codeagent-config').configDirSource(startEnv)}`);
      } catch (error) { console.warn('[codeagent-config] 核对继承的配置目录失败：' + error.message); }
    });
    // 隔离 Hub（隔离数据目录或 CLAUDE_HUB_HOME_DIR）只认测试显式给的目录，config.json 指定的目录一律不写（core/codeagent-startup-deploy.js）。
    const deployed = require('./core/codeagent-startup-deploy').deployCodeAgentStartup({
      cfg: codeagentConfig, env: process.env, dataDir: getHubDataDir(), sourceScriptsDir: hookSourceScriptsDir,
      logger: console, ensureHooks: ensureClaudeHookIntegration });
    if (deployed.dir) {
      const settingsOptions = deployed.settingsOptions;
      codeagentHookTargets.push({ dir: deployed.dir, settingsOptions });
      // 个人账号默认模型的留痕与失效模型防回写护栏（2026-10-19 留痕，2026-12-02 补非法失效模型自动回滚）：
      // settings.json 的 model 每变一次记一行来源；外部写成不在权威清单内的失效模型且改前模型合法时自动备份并回滚，
      // 合法切换一律不拦；AI_HUB_CODEAGENT_SETTINGS_WATCH=0 关看护，AI_HUB_CODEAGENT_MODEL_AUTO_ROLLBACK=0 关自动回滚。
      if (process.env.AI_HUB_CODEAGENT_SETTINGS_WATCH !== '0') try { codeagentSettingsWatch = require('./core/codeagent-default-model-guard').watchPersonal({ dataDir: getHubDataDir(), dir: deployed.dir }); }
      catch (error) { console.warn('[codeagent-default-model] 看护没启动：' + error.message); }
    }
  } catch (error) { console.warn('[codeagent-hooks] skipped:', error.message); }
  // CodeAgent 号池（core/codeagent-pool.js）：每个号的配置目录在启动会话前按同样方式部署 Hub 的 hook。
  sessionManager.deployCodeAgentHooks = dir => {
    const result = ensureClaudeHookIntegration({ claudeDir: dir, sourceScriptsDir: hookSourceScriptsDir, logger: console,
      settingsOptions: { events: require('./core/codeagent-config').HOOK_EVENTS, manageStatusLine: false, managePermissionMode: false,
        choiceGateMatcher: require('./core/auto-dispatch-rules').gateMatcher() } });
    if (result.errors.length) throw new Error(result.errors.join('；'));
  };
  // settings.json can be rewritten by Claude settings/plugin changes while the
  // Hub keeps running. A one-time boot merge is therefore insufficient: the
  // screenshot incident had UserPromptSubmit=[] and no Hub Stop hook five
  // hours after launch. Periodically repair only Hub-owned entries.
  if (claudeDirs.length || codeagentHookTargets.length) {
    claudeHookWatchdog = startClaudeHookIntegrationWatchdog({
      claudeDirs: [...claudeDirs, ...codeagentHookTargets],
      shouldAudit,
      sourceScriptsDir: hookSourceScriptsDir,
      logger: console,
    });
  }
  traceStartup('deploy hooks done');
  // file-scope-guard hook 被中断/硬杀留下的 file-claims.json.tmp.<pid> 孤儿（只收 1 小时前的）。
  try {
    const tmpCleanup = cleanupFileClaimsTmp(getHubDataDir());
    if (tmpCleanup.removed) console.log(`[群聊] 清理 file-claims 临时文件孤儿 ${tmpCleanup.removed} 个`);
    if (tmpCleanup.errors.length) console.warn(`[群聊] file-claims 临时文件清理部分失败：${tmpCleanup.errors.slice(0, 3).join('；')}`);
  } catch (error) {
    console.warn('[群聊] file-claims 临时文件清理失败:', error && error.message);
  }
  traceStartup('codex config start');
  ensureCodexContextConfig();
  traceStartup('codex config done');
  traceStartup('gemini mcp install start');
  ensureGeminiMcpInstalled();
  traceStartup('gemini mcp install done');
  try {
    hangStackOptIn = require('./core/renderer-crash-recovery.js').installHangStackOptIn({
      protocol, net, indexPath: path.join(__dirname, 'renderer', 'index.html'),
    });
    hangStackOptIn?.arm();
  } catch (error) { console.warn('[window] hang-stack opt-in failed:', error && error.message); }
  traceStartup('createWindow start');
  createWindow();
  if (switchFailed) mainWindow.webContents.once('did-finish-load', () =>
    sendToRenderer('session-notice', { level: 'warning', message: '已开的那个 Hub 没有响应，这个窗口照常可用。' }));
  traceStartup('createWindow done');
  sendToRenderer('hook-status', { up: hookPort !== null, port: hookPort, message: fallbackMessage(hookBinding) });

  // 2026-05-16 maintainer：补齐 per-PID 控制文件里的 CDP 端口（含 hookPort + cdpPort + HOOK_TOKEN）。
  //   非 CDP 模式或已由命令行给出明确端口时已在建窗前写好控制文件，仅在需读取 DevToolsActivePort 或前次写入失败时补写。
  try {
    const dataDir = getHubDataDir();
    let cdpPort = null;
    if (!_cdpMode.enabled) {
      if (hubControl.removeStaleDevToolsActivePort(app.getPath('userData'), undefined, { dataDir })) console.log('[hub-control] removed stale DevToolsActivePort (CDP off)');
    } else if (_cdpMode.argvPort) {
      cdpPort = _cdpMode.argvPort;
    } else {
      cdpPort = await hubControl.readDevToolsActivePort(app.getPath('userData'));
      if (!cdpPort) console.warn('[hub-control] DevToolsActivePort not ready within 3s — CDP may be unreachable');
    }
    if (!earlyControlWritten || (_cdpMode.enabled && !_cdpMode.argvPort && cdpPort !== null)) {
      hubControl.writeControlFile({
        pid: process.pid,
        hookPort,
        cdpPort,
        token: HOOK_TOKEN,
        dataDir,
        startedAt: HUB_PROCESS_STARTED_AT,
        nativeOwnershipVersion: 1,
        sessionExclusiveVersion: 1,
      });
      console.log(`[hub-control] control file written: pid=${process.pid} hookPort=${hookPort} cdpPort=${cdpPort}`);
    }
  } catch (e) {
    console.warn('[hub-control] init failed:', e.message);
  }

  traceStartup('startAgentScanner');
  startAgentScanner();
  sessionAutoSuspendScheduler.start();
});

let shutdownDrainState = 'idle';
let shutdownForRestart = false; // 这次收尾是不是「立即重启装更新」（Issue #148：会议页据此说明更新没装上）
let shutdownDrainPromise = null;
let finalShutdownCleanupDone = false;
let hookServerClosedForShutdown = false;

function closeHookServerForShutdown() {
  if (hookServerClosedForShutdown) return;
  hookServerClosedForShutdown = true;
  try { hookServer.close(); } catch (error) {
    console.warn('[shutdown] hook server close failed:', error && error.message);
  }
}

async function runFinalShutdownCleanup() {
  if (typeof childLifecycle !== 'undefined') childLifecycle.beginShutdown();
  if (finalShutdownCleanupDone) return { clean: true, errors: [] };
  finalShutdownCleanupDone = true;
  const errors = [];
  const capture = (label, action) => {
    try { action(); }
    catch (error) { errors.push({ label, message: error && error.message ? error.message : String(error) }); }
  };
  // 全桌面语音：立即结束键盘助手（卸钩子）并销毁浮条，不等 Electron 退出时的 will-quit
  capture('global-voice', () => globalVoice?.dispose({ force: true }));
  const captureAsync = async (label, action) => {
    try { await action(); }
    catch (error) { errors.push({ label, message: error && error.message ? error.message : String(error) }); }
  };
  // These services must remain usable if a renderer cancels app.quit(). Await
  // asynchronous stops here rather than starting a stop/restart race on veto.
  capture('model-creation-confirmation', () => sessionModelCreationConfirmation.cancelAll());
  await captureAsync('groupchat-state', () => groupchat.flushPendingSaves());
  await captureAsync('lan-pool', () => lanPoolService.stop());
  await captureAsync('company-proxy', () => companyProxyService.stop());
  // w3 登录中心：先正常关 Edge（会话 Cookie 才会存盘），再轮到后面的强杀兜底（设计审 Antigravity P0-1.2）。
  capture('w3-room-bridge', () => w3RoomBridge?.stop());
  await captureAsync('w3-login-center', async () => {
    if (!w3LoginCenter) return;
    let limit;
    try { await Promise.race([w3LoginCenter.stop(), new Promise(resolve => { limit = setTimeout(resolve, 12000); })]); }
    finally { clearTimeout(limit); }
  });
  await captureAsync('company-forum-edge', () => companyForumEdge?.close());
  await captureAsync('company-attendance-edge', () => companyAttendanceEdge?.close());
  capture('account-center-pump', () => accountCenter.stopPump());
  capture('account-center-adapter', () => accountCenter.adapter.dispose?.());
  capture('hub-accounts', () => hubAccountsService.stopAuto());
  capture('desktop-notification', () => desktopNotificationController?.dispose());
  desktopNotificationController = null;
  capture('hub-pet', () => hubPetController?.dispose());
  hubPetController = null;
  capture('completion-notifier', () => completionNotifier.dispose());
  capture('session-auto-suspend', () => sessionAutoSuspendScheduler?.stop());
  capture('low-overhead', () => lowOverheadController?.stop());
  capture('claude-hook-watchdog', () => claudeHookWatchdog?.stop());
  capture('codeagent-settings-watch', () => codeagentSettingsWatch?.stop());
  claudeHookWatchdog = null;
  capture('windows-shell-watchdog', () => windowsShellWatchdog?.stop());
  windowsShellWatchdog = null;
  capture('terminal-output-batcher', () => terminalOutputBatcher.dispose({ flush: true }));
  capture('dev-workbench', () => devWorkbench?.dispose());
  capture('progress-cards', () => progressCards?.stop());
  capture('hub-assistant', () => assistantService?.close());
  capture('web-roundtable', () => webRoundtable?.dispose());
  capture('web-sessions', () => webSessions?.dispose());
  capture('company-assistant', () => companyAssistantService?.close());
  capture('company-ai', () => companyAiTasks?.close());
  capture('company-web-ai', () => companyWebAi?.close());
  capture('company-forum', () => { companyForumService?.close(); companyForumBrowser?.close(); });
  capture('company-attendance', () => { companyAttendanceService?.close(); if (companyAttendanceBrowser !== companyForumBrowser) companyAttendanceBrowser?.close(); });
  capture('company-w3', () => { companyW3Service?.close(); companyW3Browser?.close(); require('./main/company-edge-capture').killAll(); require('./main/openx-download-recorder').killAll(); });
  capture('hub-orchestration', () => global.__orchestrationService?.stop());
  capture('hub-team', () => global.__teamService?.stop());
  capture('hub-phone', () => phoneService?.close());
  clearTimeout(sessionSearchPrewarmTimer);
  const workerResults = await Promise.allSettled([
    transcriptParserService.close(),
    sessionSearchService.close(),
    codexJsonlUsageService.close(),
  ]);
  workerResults.forEach((result, index) => {
    if (result.status === 'rejected') {
      errors.push({
        label: ['transcript-parser', 'session-search', 'codex-usage'][index],
        message: result.reason && result.reason.message ? result.reason.message : String(result.reason),
      });
    }
  });
  capture('dev-chat-history', () => { clearInterval(devChatHistoryTimer); devChatHistoryTimer = null; nativeGroupContent.dispose(); nativeItemNotifications.dispose(); devChatHistory.dispose(); });
  capture('session-token-usage', () => sessionUsageService.dispose());
  capture('token-usage', () => tokenUsage.dispose());
  capture('transcript-tap', () => transcriptTap.dispose());
  // 原生投研 PTY 的全局租约属于 Hub 进程生命周期。退出时同步释放，
  // 让另一台/另一个 Hub 可以立即恢复同一个 native session；崩溃场景
  // 仍由 registry 的过期租约兜底。
  if (xresearchBridge && typeof xresearchBridge.releaseAllOwnership === 'function') {
    capture('xresearch-ownership', () => xresearchBridge.releaseAllOwnership());
  }
  if (agentLeagueBridge && typeof agentLeagueBridge.stopScheduler === 'function') {
    capture('agent-league-scheduler', () => agentLeagueBridge.stopScheduler());
  }
  // 2026-05-07 maintainer：退出时保证三层都同步落盘——state.json（lock + merge）、
  //   per-meeting JSON、per-session JSON。任意一层丢了，下次 boot 的 selfHeal
  //   都能从另一层恢复。
  capture('usage-cache', () => flushUsageCacheSync());
  try {
    // strict：没写成要如实报错（2026-12-30）。「更新后重启」据此取消重启；普通关窗只记日志、下次启动按非正常退出核对，照常关得掉。
    await meetingStore.flushAll({ strict: true });   // 先等在途的异步写，再写最终快照（core/meeting-store.js flushAll）
    console.log('[群聊] meeting-store flushed on quit');
  } catch (err) {
    errors.push({ label: 'meeting-store', message: err && err.message ? err.message : String(err) });
    console.warn('[群聊] meeting-store flush failed:', err.message);
  }
  try {
    // 先等在途的异步保存结束再写最终快照（core/session-store.js flushAll）。
    await sessionStore.flushAll({ strict: true });
    console.log('[hub] session-store flushed on quit');
  } catch (err) {
    errors.push({ label: 'session-store', message: err && err.message ? err.message : String(err) });
    console.warn('[hub] session-store flush failed:', err.message);
  }

  const clean = errors.length === 0;
  try {
    const meetings = meetingManager.getAllMeetingsForPersist ? meetingManager.getAllMeetingsForPersist() : meetingManager.getAllMeetings();
    stateStore.save({ version: 1, cleanShutdown: clean, sessions: lastPersistedSessions, meetings, immersiveByMeeting: _immersiveByMeeting }, { sync: true, strict: true });
  } catch (error) {
    errors.push({ label: 'state-store', message: error && error.message ? error.message : String(error) });
  }

  // 2026-05-16 maintainer：清理自己的控制文件。unlinkSelf 内部已 try/catch + warn 非 ENOENT 错误，
  // 不外抛，所以这里裸调即可，不再加外层 catch（避免盖住内部 warn）。
  capture('hub-control', () => hubControl.unlinkSelf(getHubDataDir(), process.pid));
  if (errors.length) {
    finalShutdownCleanupDone = false;
    console.error('[shutdown] cleanup completed with errors:', errors);
  }
  return { clean: errors.length === 0, errors };
}

function restoreWindowAfterFailedShutdown(reason = '') {
  if (typeof childLifecycle !== 'undefined') childLifecycle.cancelShutdown();
  // 会议页「停止并保存后退出」在等结果（Issue #148）：退出没成就告诉它，让弹窗落到「退出没能完成」。
  // 刚才是会议页发起的退出：再放行一次，弹窗里的「再试一次退出」才能用。
  try { meetingQuitGate.rearmIfUsed(); if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('hub:quit-failed', { reason: String(reason || '') }); } catch { /* 只影响会议页弹窗 */ }
  trayController?.resetQuitting();
  // 点「立即重启」后退出被取消（r43）：一键更新回到「已下载好」，替换脚本和进度小窗随之结束，不再停在第 1 步干等。
  // 公司版「立即重启」经等待重启的关口（gate）：同时放开它，不然 3 分钟内再点「立即重启」会被当成「已在重启中」悄悄吞掉。
  try { appUpdateControllerRef?.applyCancelled?.(reason); } catch (error) { console.warn('[shutdown] app-update cancel failed:', error && error.message); }
  try { Promise.resolve(companyHubAdmin()?.quitCancelled?.(reason)).catch(error => console.warn('[shutdown] restart gate cancel failed:', error && error.message)); } catch (error) { console.warn('[shutdown] restart gate cancel failed:', error && error.message); }
  try {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
      return;
    }
    // 窗口最小化时从托盘退出（Issue #148）：show() 还原不了最小化窗口，改用 focusPrimaryWindow() 先还原再聚焦，
    // 会议页的「停止并保存后退出」确认框和其他页面的未保存提示才看得见。
    if (process.env.CLAUDE_HUB_E2E_WINDOW_MODE !== 'hidden') focusPrimaryWindow();
  } catch (error) {
    console.error('[shutdown] failed to preserve a retryable Hub window:', error && error.message);
  }
}

// The renderer throttles persist-sessions (up to 2 s), so its newest workscene
// may not have reached Main yet. Ask for it and wait for the acknowledgement:
// the renderer sends persist-sessions first and the ack second, and Main
// handles one renderer's messages in order, so the ack proves the workscene
// is in lastPersistedSessions. Without waiting, a close with no live PTY
// drained at once and the final save could beat the reply.
function flushRendererWorkscene(timeoutMs = 1500, { strict = false } = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return Promise.resolve(strict ? true : false);
  const requestId = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAck = (_event, ackId, detail) => {
      if (ackId !== requestId) return;
      if (strict && detail && detail.ok === false) {
        finish(false, new Error(detail.error || '界面工作现场保存失败'));
        return;
      }
      finish(true);
    };
    const finish = (ok, err = null) => {
      clearTimeout(timer);
      ipcMain.removeListener('hub:flush-workscene:done', onAck);
      if (strict && !ok) reject(err || new Error('界面工作现场尚未确认保存'));
      else resolve(ok);
    };
    timer = setTimeout(() => {
      console.warn('[shutdown] renderer did not confirm the final workscene; saving the last one received');
      finish(false, new Error('界面响应超时，最新工作现场尚未确认保存'));
    }, timeoutMs);
    ipcMain.on('hub:flush-workscene:done', onAck);
    try { mainWindow.webContents.send('hub:flush-workscene', strict ? { requestId, strict: true } : { requestId }); }
    catch (err) { finish(false, err); }
  });
}

// A renderer can refuse close while a recording is being saved. Confirm that
// every window has actually closed before terminating sessions or closing the
// databases; otherwise an update retry would read a database already closed by
// the cancelled quit. Leave the main window until last when another window
// refuses, so its workscene remains visible.
async function closeWindowsForShutdown(timeoutMs = 5000) {
  shutdownDrainState = 'closing-windows';
  // Desktop overlays have no unsaved content and are owned by their existing
  // final cleanup. Closing a pet early would leave it started without a window
  // if a content window subsequently refuses to quit.
  // 全天伴侣的隐藏录音窗口也不在这里关：等确定要退出后由 companion.shutdown() 收尾（等最后一块写完），退出被取消时照常录。
  const overlays = new Set([...(hubPetController?.getWindows?.() || []), desktopNotificationController?.getWindow?.(), globalVoice?.getWindow?.(), ...((typeof companyAssistantService !== 'undefined' && companyAssistantService?.companion?.windows?.()) || []), ...(require('./main/w3-builtin-browser').getBuiltinWindows?.() || []), ...(companyForumBrowser?.getWindows?.() || []), ...(companyAttendanceBrowser?.getWindows?.() || []), ...(companyW3Browser?.getWindows?.() || [])]);
  const windows = BrowserWindow.getAllWindows().filter(win => !overlays.has(win))
    .sort((a, b) => Number(a === mainWindow) - Number(b === mainWindow));
  for (const win of windows) {
    if (win.isDestroyed()) continue;
    const contents = win.webContents;
    await new Promise((resolve, reject) => {
      let timer = null;
      let settled = false;
      const finish = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        win.removeListener('closed', closed);
        contents?.removeListener('will-prevent-unload', prevented);
        error ? reject(error) : resolve();
      };
      const closed = () => finish();
      const prevented = () => {
        finish(new Error('窗口还有未保存的内容，已取消退出；请完成保存后再试'));
        // 会议录制中被拦下（Issue #148）：告诉页面，由会议页问「停止并保存后退出」，存完再调 hub:quit-after-meeting。
        // 只有主窗口有会议页；放行 hub:quit-after-meeting 一次（arm），页面存完后才能再请求退出。
        try { if (win === mainWindow && !contents.isDestroyed()) { meetingQuitGate.arm(); contents.send('hub:quit-blocked', { updateRestart: shutdownForRestart }); } } catch { /* 页面已不在 */ }
      };
      win.once('closed', closed);
      contents?.once('will-prevent-unload', prevented);
      timer = setTimeout(() => finish(new Error('窗口未能关闭，已取消退出；请关闭窗口后再试')), timeoutMs);
      try { win.close(); } catch (error) { finish(error); }
    });
  }
  shutdownDrainState = 'draining';
}

// 此刻正在回答的 Agent 会话（core/session-busy.js）：「立即重启」与关窗口退出前的保护共用（Issue #24）。
function answeringHubSessions() {
  try {
    return require('./core/session-busy').answeringSessions({
      listSessionIds: () => [...(sessionManager.sessions?.keys?.() || [])],
      getSession: id => sessionManager.getSession(id),
      isAgentTurnActive: id => sessionManager.isAgentTurnActive?.(id),
      hasPendingPrompt: id => promptOperations?.isAssistantSubmissionPending?.(id),
      hasBackgroundWork: id => sessionManager.hasBackgroundWork?.(id), // 回合结束后还在跑的后台任务（#2718）
    });
  } catch (error) { console.warn('[session-busy] 读不出正在回答的会话：', error && error.message); return []; }
}
function isIsolatedTestInstance() {
  return !!process.env.CLAUDE_HUB_E2E_WINDOW_MODE || process.env.CLAUDE_HUB_E2E === '1';
}

function beginGracefulHubShutdown(reason, { beforeQuit } = {}) {
  // 已经在退出了：停掉「等答完再退出」的等待器，免得会议拦退等情况下残留的定时器再触发一次退出（Issue #181）。
  try { quitWaiter?.dispose(); } catch { /* 没建过 */ }
  if (shutdownDrainPromise) return shutdownDrainPromise;

  shutdownDrainState = 'draining';
  // 只读的临时 serve（读额度、读模型清单、首次准备的探测）一开始退出就结束：退出总共可能要二三十秒，
  // 等到 will-quit 才结束，中途被强行结束就会留下孤儿进程（C4）。共享 serve 还要给会话收尾，照旧在 will-quit 结束。
  try { require('./core/codeagent-serve').shutdownTempServes(); } catch (error) { console.warn('[shutdown] 结束临时 serve 失败：' + (error && error.message)); }
  global.__deliveryEngine?.freeze(); global.__squadEngine?.freeze();
  global.__orchestrationService?.freeze(); global.__teamService?.freeze();
  // 队友服务先停：会话被关时，在答的来问保持「作答中」，下次启动按续答规则回送或明确回告（不当成没答完悄悄失败）。
  try { global.__teammates?.stop?.(); } catch { /* 没启用团队 */ }
  console.log(`[shutdown] draining PTYs before Electron teardown (${reason})`);
  shutdownForRestart = typeof beforeQuit === 'function';
  try { meetingQuitGate.disarm(); } catch { /* 切片单测里没有 gate */ }
  shutdownDrainPromise = flushRendererWorkscene()
    .then(() => closeWindowsForShutdown())
    .then(() => {
      // Do not hand off tasks until windows accept closing. Active tasks remain
      // durable/orphan-recoverable while their PTY exit callbacks settle.
      if (agentLeagueBridge && typeof agentLeagueBridge.beginHandoff === 'function') {
        try { agentLeagueBridge.beginHandoff(reason); }
        catch (error) { console.warn('[shutdown] agent league handoff preparation failed:', error && error.message); }
      }
      return sessionManager.disposeGracefully({ logger: console, warnAfterMs: 5000, drainTimeoutMs: 15_000 });
    })
    .then(async (result) => {
      if (!result || result.safeToQuit !== true) {
        shutdownDrainState = 'idle';
        shutdownDrainPromise = null;
        try { require('./core/codeagent-serve').resumeTempServes(); } catch { /* 恢复失败只影响读额度 */ }
        console.error('[shutdown] PTY drain did not reach a safe state; close was cancelled and may be retried', result);
        restoreWindowAfterFailedShutdown('有会话没能安全收尾');
        global.__deliveryEngine?.startWatching(); global.__squadEngine?.unfreeze(); global.__orchestrationService?.unfreeze(); global.__teamService?.unfreeze();
        try { global.__teammates?.resume?.(); } catch { /* 没启用团队 */ } // 退出取消：队友服务恢复收发（不重排在途来问）
        return result;
      }
      closeHookServerForShutdown();
      // 全天伴侣：确定退出了，停录并等最后一块写完、补好时长（最多约 4 秒，与下面的收尾并行）。
      const companionDrain = Promise.resolve().then(() => typeof companyAssistantService !== 'undefined' && companyAssistantService?.companion?.shutdown?.()).catch(() => {});
      // 远程会话已经在收尾。并行等已启动的任务，避免退出后 SSH 来不及把清理请求发到服务器。
      const remoteDrain = Promise.resolve().then(() => require('./core/codeagent-remote-host').waitForRemoteStops(3000))
        .catch(() => false);
      // 确定退出后就让接手的 Edge 并行关窗，不等进程快照或逐个服务收尾。
      if (typeof childLifecycle !== 'undefined') childLifecycle.beginShutdown();
      // 退出前并行处理，合计约 3 秒以内：
      //   - 还没查明的进程盒子查一次，含 Office／WPS 的去掉 KILL_ON_JOB_CLOSE，Hub 退出时内核关句柄不再带走用户的 PowerPoint；
      //   - 整机进程表取一次（core/office-safe-kill.js），后面收尾里所有「结束进程树」共用这一张，不再每个目标各起一个 PowerShell。
      try {
        await Promise.all([win32JobQos.spareOfficeBeforeExit(2000), require('./core/office-safe-kill').primeSnapshot()]);
      } catch (_) { /* 只少这一道保护，照常退出 */ }
      if (!await remoteDrain) console.warn('[shutdown] 远程会话未能在退出前确认收尾');
      await companionDrain;
      const cleanup = await runFinalShutdownCleanup();
      global.__deliveryEngine?.dispose();
      if (beforeQuit) {
        if (!cleanup.clean) throw new Error('最终保存或后台进程退出失败，已取消重启');
        await beforeQuit();
      }
      process.__hubShutdownCleanupClean = cleanup.clean === true;
      shutdownDrainState = 'drained';
      console.log(`[shutdown] PTY drain complete: ${result.drainedPtyCount} session(s), ${result.durationMs}ms`);
      if (!cleanup.clean) console.error('[shutdown] exiting with cleanShutdown=false because cleanup reported errors');
      // 2026-10-18：先让 V8 内存池「刚排过归还任务」，并给后台线程一点时间跑完，
      // 免得销毁 isolate 时再排任务、撞上 Node 平台关闭（0x80000003，见 core/v8-exit-guard.js）。
      const v8Prime = primeV8MemoryPoolForExit();
      if (!v8Prime.ok) console.warn('[shutdown] V8 memory-pool prime skipped:', v8Prime.error);
      await new Promise(resolve => setTimeout(resolve, 80));
      // Re-enter app.quit only after every node-pty onExit callback completed
      // while the Node environment was still alive.
      app.quit();
      return { ...result, cleanup };
    })
    .catch((error) => {
      shutdownDrainState = 'idle';
      shutdownDrainPromise = null;
      try { require('./core/codeagent-serve').resumeTempServes(); } catch { /* 恢复失败只影响读额度 */ }
      console.error('[shutdown] PTY drain failed; refusing unsafe Electron teardown:', error && error.stack || error);
      restoreWindowAfterFailedShutdown(error && error.message ? error.message : '');
      global.__deliveryEngine?.startWatching(); global.__squadEngine?.unfreeze(); global.__orchestrationService?.unfreeze(); global.__teamService?.unfreeze();
      try { global.__teammates?.resume?.(); } catch { /* 没启用团队 */ } // 退出取消（含窗口拒绝关闭）：队友服务恢复收发（不重排在途来问）
      return { safeToQuit: false, error: error && error.message ? error.message : String(error) };
    });
  return shutdownDrainPromise;
}

// 系统关机、注销或升级重启：不弹「会话正在回答」确认、不藏托盘，直接走正常收尾，别挡住 Windows 关机（Issue #24 审查）。
function markSystemShutdown() {
  // Windows 注销时不一定有 before-quit；先保存仍在运行的会话，再让命令行收尾。
  try { resumeCandidates?.beforeQuit(); } catch { /* 只影响下次启动 */ }
  try { trayController?.markQuitting(); } catch { /* 只影响关窗时是否再问一次 */ }
}
app.on('session-end', markSystemShutdown);
if (typeof app.whenReady === 'function') app.whenReady().then(() => { try { powerMonitor.on('shutdown', markSystemShutdown); } catch { /* 个别平台没有该事件 */ } });

app.on('before-quit', (event) => {
  try { resumeCandidates?.beforeQuit(); } catch { /* 只影响下次能否认出断了的会话 */ }
  trayController?.markQuitting();
  if (shutdownDrainState === 'drained' || shutdownDrainState === 'finalizing') {
    shutdownDrainState = 'finalizing';
    return;
  }
  event.preventDefault();
  void beginGracefulHubShutdown('before-quit');
});

app.on('window-all-closed', () => {
  // 多开选择框先于主窗口，点「再开一个」关掉的只是启动提示。
  if (!mainWindowCreatedOnce) return;
  void beginGracefulHubShutdown('window-all-closed');
});

// 'quit' 是原生收尾前最后一个能跑 JS 的点：再刷新一次 V8 内存池的计时，覆盖「前一次刷新后、
// 原生收尾前恰好过期」的窄窗口（core/v8-exit-guard.js）。
app.on('quit', () => {
  try { primeV8MemoryPoolForExit(); } catch (_) {}
});
// Windows 分层 Job Object 收尾放在全部 will-quit 之后（quit 晚于所有 will-quit，包括 whenReady 里后注册的那些）：
// 共享 serve、临时 serve、子进程登记都收完了，再关 broker、清表并设终态屏障；盒子句柄随 Hub 进程退出由内核关闭。
app.on('quit', () => { try { win32JobQos.shutdownSync(); } catch (_) {} });
