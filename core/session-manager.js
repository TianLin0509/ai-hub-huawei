const pty = require('node-pty');
const { hasRealPtyUserInput, hasPtyTakeoverInput } = require('./pty-user-input');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { v4: uuid } = require('uuid');
const { EventEmitter } = require('events');
const { getConfig } = require('./hub-config.js');
const contextWindows = require('./agent-context-windows');
const { modelForWindow } = require('./claude-connection-settings');
const { getHubDataDir } = require('./data-dir');
const { isAcpKind, buildAcpOptions, LABELS: ACP_LABELS } = require('./acp-profiles');
const { isClaudeFamily, isCodexCliKind, isKimiCliKind, isCodeAgentKind } = require('./ai-kinds.js');
// Lite 改回终端的过渡态最长保留时间：超过就放行等待中的消息（照常报错），不无限挂着。
const SERVE_FALLBACK_TRANSIT_MAX_MS = 3 * 60_000;
const TRANSIT_DEFAULT_OWNER = 'default';
const REBUILD_SUSPEND_REASONS = new Set(['restart', 'serve-fallback', 'account-switch']);
const {
  nativeSessionIdentity,
  supportsRecoverableSession,
} = require('./session-capabilities.js');
const {
  normalizeDeepSeekModel,
  normalizeCodexSessionModel,
  isCodexConversationModelId,
  deepseekDisplayName,
  normalizeLegacyDeepSeekClaudeModel,
  legacyDeepSeekClaudeDisplayName,
  DEFAULT_MODEL_BY_KIND,
} = require('./model-options.js');
const {
  ensureDeepSeekCodexProfile,
} = require('./deepseek-codex-profile.js');
const { ensureMemoryLink } = require('./claude-memory-link.js');
const deepseekClaude = require('./deepseek-claude-profile.js');
const { isSyntheticUserEntry, textFromContent, skillCommandText } = require('./synthetic-user-filter.js');
const { TerminalSnapshot } = require('./terminal-snapshot.js');
const { CodexXtermScrollbackRewriter } = require('./codex-xterm-scrollback-rewriter.js');
const { PtyOutputDelivery } = require('./pty-output-delivery.js');
const { compareLatestReplyDesc } = require('./session-recency.js');
const { detectHostShellTakeover, detectCodexThreadEnded } = require('./host-shell-detector.js');
const {
  DEFAULT_CLAUDE_MCP_PROFILE,
  WIRELESS_MCP_NAMES,
  buildClaudeMcpProfileArgs,
  normalizeClaudeMcpProfile,
} = require('./claude-mcp-profile.js');
const {
  CODEX_SPEED_TIERS,
  buildCodexSpeedTierArg,
  normalizeCodexSpeedTier,
} = require('./codex-speed-tier.js');
const {
  buildCodexContextWindowArg,
  normalizeCodexContextWindow,
  resolveCodexContextWindow,
} = require('./codex-context-window.js');

// Renderer 首次懒挂载、reload 或 surface 丢失后的降级恢复会用这个环形缓冲的
// 终端数据重建 xterm。16KB 装不下 Codex/Kimi 这类 TUI 的一整帧全屏重绘
// （带色彩的一帧几十 KB 很常见），尾切之后 `\x1b[2J` 和大部分绘制字节被丢掉、
// 只剩若干条 `\x1b[<行>;1H` 绝对定位序列 —— 重放出来就是"内容落在指定行、
// 上方全是空行"。实测（tests/e2e-terminal-rehydrate-cdp.js）：16KB 下重建时，
// 400 行内容只剩 227 行（保全率 56.8%）；256KB 下 400 行和 2000 行都是 100%。
// 取 1MB 是给带 ANSI 色彩的 TUI 输出留余量（同样内容字节数可达纯文本数倍）。
// 代价很小：每会话一个字符串，远低于多留一个 xterm + WebGL 实例。
const RING_BUFFER_BYTES = 1024 * 1024;
const { TerminalRingBuffer } = require('./terminal-ring-buffer');
const ptyJobForAllKinds = () => String(process.env.AI_HUB_WIN32_JOB_PTY || '').toLowerCase() === 'all';
const TERMINAL_RING = Symbol('terminalRing');
// 回合「正常答完」：排除失败、中止、异常收尾（截断 / 拒答 / 上下文满）和 Stop 后 30 秒兜底收口（core/stop-pending-settle.js）。
const ABNORMAL_TURN_STOPS = new Set(['max_tokens', 'refusal', 'model_context_window_exceeded', 'pause_turn']);
function isNormalTurnCompletion(event = {}) {
  if (event.status && event.status !== 'completed') return false; // 原生会话：interrupted / failed 都不算答完
  return !event.failedAt && !event.abortedAt && !event.error && event.message !== 'stop-hook-settled'
    && !ABNORMAL_TURN_STOPS.has(event.stopReason) && !ABNORMAL_TURN_STOPS.has(event.result && event.result.stop_reason);
}
// Swap a session entry's `ringBuffer` string for an accessor backed by a
// TerminalRingBuffer, keeping its current contents. Readers and assignments
// keep working on plain strings.
function attachTerminalRing(entry) {
  if (entry[TERMINAL_RING]) return entry[TERMINAL_RING];
  const ring = new TerminalRingBuffer(entry.ringBuffer || '');
  Object.defineProperty(entry, TERMINAL_RING, { value: ring, enumerable: false });
  Object.defineProperty(entry, 'ringBuffer', {
    configurable: true,
    enumerable: true,
    get: () => ring.toString(),
    set: value => ring.reset(value),
  });
  return ring;
}

// 试过两种"起点对齐"，都已放弃，记在这里免得有人再走一遍：
//   1) 对齐到最后一次 \x1b[2J 全屏清屏 —— 实测是**倒退**。Codex/Kimi 每次重绘都清屏，
//      最后一次清屏往往就在缓冲末尾，对齐过去等于把整个滚动回缓冲丢光。
//   2) 剥掉开头被切剩的 CSI 参数残尾（形如 "38;5;196m"）—— 无法与正常文本可靠区分，
//      正文以数字开头时会吃掉真实内容，风险大于收益。
// 2026-07-30 根治：正常路径改由 TerminalSnapshot 在主进程持续解析完整 xterm 状态；
// 这个 1MB 原始尾部只保留为 snapshot 初始化失败时的降级兜底，不再承担长会话恢复。
// Claude CLI `--effort` 的合法枚举；弹窗传入的值必须在此集合内才会被拼进命令行。
const CLAUDE_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
// DeepSeek on Claude Code：沿用 Claude Code 的 --effort 机制，默认 high，不额外加参数。
const DEEPSEEK_CLAUDE_DEFAULT_EFFORT = 'high';
const CODEX_MCP_PROFILES = new Set(['none', 'lean', 'browser', 'wireless', 'full']);
const DEFAULT_IDLE_SUSPEND_MS = 5 * 60 * 60 * 1000;
// 「释放内存」面板休眠会话的闸门：正在回答、10 分钟内有活动、当前聚焦、群聊成员都不动。
// 群聊成员由群聊整体休眠管理，单独休眠一个成员会打断群聊派发。
// E2E 不能真等 10 分钟：仅在 CLAUDE_HUB_E2E=1 时允许用环境变量缩短（至少 1 ms，保留「正在回答不休眠」）。
const MEMORY_RELEASE_MIN_IDLE_MS = process.env.CLAUDE_HUB_E2E === '1'
  && Number.isFinite(Number(process.env.CLAUDE_HUB_E2E_MEMORY_RELEASE_IDLE_MS))
  ? Math.max(1, Number(process.env.CLAUDE_HUB_E2E_MEMORY_RELEASE_IDLE_MS))
  : 10 * 60 * 1000;
const MEMORY_RELEASE_SUSPEND_OPTIONS = Object.freeze({
  reason: 'memory-release',
  minIdleMs: MEMORY_RELEASE_MIN_IDLE_MS,
  excludeFocused: true,
  excludeMeeting: true,
  // R59 审查：CodeAgent 回合外还有输入、停在待用户确认的会话，满 10 分钟也不收（与自动休眠、低开销软上限同口径）。
  requireSettledCodeAgent: true,
  excludeNeedsInput: true,
});
// R59 内存紧张提示的「闲着」计数与一键休眠：在面板口径上再豁免置顶会话和 CodeAgent-Lite 会话
// （Lite 共用后台进程，单休眠一个腾不出内存）。组队、WeLink 连线、会议录制等受保护会话由调用方经 excludeSessionIds 传入。
const MEMORY_HINT_SUSPEND_OPTIONS = Object.freeze({
  ...MEMORY_RELEASE_SUSPEND_OPTIONS,
  excludePinned: true,
  excludeServe: true,
});
// 休眠闸门用的「最后活动时刻」：卡片 / Lite / 原生会话不走终端输入输出（lastInputAt、lastOutputAt 常为 0），
// 回合开始、结束和最后一条消息也算活动，否则刚答完 1 秒就被当成闲置很久（R59 审查 P0；同 main/low-overhead-controller.js）。
function suspendActivityAt(session) {
  const info = (session && session.info) || {};
  return Math.max(
    Number(session && session.startedAt) || 0,
    Number(session && session.lastInputAt) || 0,
    Number(session && session.lastOutputAt) || 0,
    Number(session && session.agentTurnStartedAt) || 0,
    Number(session && session.agentTurnFinishedAt) || 0,
    Number(info.lastCompletedAt) || 0,
    Number(info.lastMessageTime) || 0,
  );
}
// One default for ordinary/group Codex sessions and every new/resume/fork/relaunch path.
const CODEX_REASONING_EFFORT = 'max';
// Codex 的思考深度档位。2026-08-16 查 ~/.codex/models_cache.json 实测：
// gpt-5.6-sol/terra 支持 low/medium/high/xhigh/max/ultra，5.5/5.4 只到 xhigh。
// （早先以为 xhigh 是 Claude --effort 专属、Codex 会报错 —— 错的，每个模型都支持；
//   而且还有比 max 更高的 ultra："最大推理 + 自动任务分派"。）
// 这里是"语法层"白名单，真正按模型过滤在 core/codex-model-catalog.js，
// UI 也据此动态出选项；这一层只保证不会把乱字符串拼进命令行。
const CODEX_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const BARE_CODEX_COMMAND_RE = /^codex(?:\.cmd|\.exe)?$/i;
function normalizeCodexEffort(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return CODEX_EFFORT_LEVELS.has(normalized) ? normalized : CODEX_REASONING_EFFORT;
}
// permissionMode：启动中心为 Codex 选的权限模式（core/permission-modes.js codexPermissionArgs），缺省完全放开。
function buildCodexReasoningConfigArg(effort = CODEX_REASONING_EFFORT, permissionMode = 'bypassPermissions') {
  const permission = require('./permission-modes').codexPermissionArgs(permissionMode);
  return [
    ` -c 'model_reasoning_effort="${effort}"'`,
    ` -c 'approval_policy="${permission.approval}"'`,
    ` -c 'sandbox_mode="${permission.sandbox}"'`,
    ` -c 'windows.sandbox="unelevated"'`,
    ` -c 'notice.hide_full_access_warning=true'`,
    // 以下两项以前写进用户全局 config.toml / version.json，现在只对本次启动生效（见 codex-user-config-guard.js）。
    ` -c 'notice.hide_rate_limit_model_nudge=true'`,
    ` -c 'check_for_update_on_startup=false'`,
  ].join('');
}
const CODEX_REASONING_CONFIG_ARG = buildCodexReasoningConfigArg(CODEX_REASONING_EFFORT);

// 打包后 __dirname 指向 app.asar 内部，外部进程（claude/codex CLI）读不到。
// 用 asarUnpack 解压副本 + 路径替换，源码模式 __dirname 不含 app.asar，noop。
function resolveAsarUnpacked(filename) {
  const baseDir = __dirname.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  return path.join(baseDir, filename);
}

// 配置从 hub-config.js 加载（优先级：env > config.json > secrets.toml）
// 老用户无感知：如果 config.json 不存在，自动 fallback 到 secrets.toml
function _loadConfigValues() {
  const config = getConfig();
  return {
    COMPANY_CLI: config.companyCli === true,
    CLAUDE_PROXY: config.proxy,
    CLAUDE_BACKEND: config.claudeBackend,
    CLAUDE_UPSTREAM: config.claudeUpstream || '',
    CLAUDE_API_KEY: config.claudeApiKey,
    CLAUDE_API_BASE_URL: config.claudeApiBaseUrl,
    CLAUDE_API_MODEL: config.claudeApiModel,
    DEEPSEEK_API_KEY: config.deepseekApiKey,
    CODEX_BACKEND: config.codexBackend,
    CODEX_UPSTREAM: config.codexUpstream || '',
    CODEX_SUBSCRIPTION_PROFILE: config.codexSubscriptionProfile,
    CODEX_SUBSCRIPTION_PROFILES: config.codexSubscriptionProfiles,
    CODEX_API_KEY: config.codexApiKey,
    CODEX_API_BASE_URL: config.codexApiBaseUrl,
    CODEX_API_MODEL: config.codexApiModel,
    CODEX_API_PROVIDER: config.codexApiProvider || 'openai-api',
    CODEX_API_WIRE_API: config.codexApiWireApi || 'responses',
    // 自有接口的模型清单（公司版设置里填的多个模型）：写进 Codex 模型目录，卡片里可切换。
    CODEX_API_MODEL_LIST: Array.isArray(config.codexApiModels) ? config.codexApiModels : [],
  };
}
// 惰性求值：首次使用时加载，之后缓存
let _configValues = null;
// 固定本机配置线路：只改这一家的接入方式，清掉全局的自有接口地址、Key 与模型。其他家原样。
function pinLocalRoute(kind) {
  const base = String(kind || '').replace(/-resume$/, '');
  const key = base === 'claude' ? 'CLAUDE' : base === 'codex' ? 'CODEX' : null;
  if (!key) return null;
  return values => ({ ...values, [key + '_BACKEND']: 'local', [key + '_UPSTREAM']: '', [key + '_API_BASE_URL']: '', [key + '_API_KEY']: '', [key + '_API_MODEL']: '',
    ...(key === 'CODEX' ? { CODEX_API_MODEL_LIST: [] } : {}) });
}

function getConfigValues() {
  if (!_configValues) {
    const loaded = _loadConfigValues();
    if (!require('./hub-config').isConfigCacheClean()) return loaded;
    _configValues = loaded;
  }
  return _configValues;
}
function clearSessionManagerConfigCache() {
  _configValues = null;
}

/**
 * 清空所有代理 env，让子进程对 DeepSeek 等国内/中转端点直连。
 * 必须清干净大小写两套——Hub 进程继承的可能是 Clash/Mihomo 设的 7890，
 * 走代理时长流式请求可能被 60s idle TCP 切断。
 */
function windowsPowerShellPath() {
  return require('./windows-powershell').windowsPowerShellPath();
}
function clearProxyEnv(env) {
  delete env.HTTP_PROXY;
  delete env.HTTPS_PROXY;
  delete env.ALL_PROXY;
  delete env.NO_PROXY;
  delete env.http_proxy;
  delete env.https_proxy;
  delete env.all_proxy;
  delete env.no_proxy;
}

/**
 * 海外订阅 CLI 的唯一代理出口。先清掉 Hub 父进程可能继承的
 * ALL_PROXY / 小写 proxy 变量，再同时写入大小写 HTTP(S)_PROXY。
 * 否则不同 CLI / HTTP 库的变量优先级不同，界面看着是 7890，
 * 实际仍可能拾取父进程的另一个代理。
 */
function applyProxyEnv(env, proxy) {
  if (!String(proxy || '').trim()) return false;
  // 用户原来写的免代理条目先记下（clearProxyEnv 会清掉），公司版合并内网直连表时保留它们。
  const userNoProxy = [env.NO_PROXY, env.no_proxy];
  clearProxyEnv(env);
  const value = String(proxy || '').trim();
  if (!value) return false;
  env.HTTP_PROXY = value;
  env.HTTPS_PROXY = value;
  env.http_proxy = value;
  env.https_proxy = value;
  env.NO_PROXY = 'localhost,127.0.0.1';
  env.no_proxy = 'localhost,127.0.0.1';
  // 公司版（2026-12-09 零 407）：内网地址不走这个代理（core/company-network-env.js）；非公司版不变。
  require('./company-network-env').applyCompanyNoProxy(env, { preserve: userNoProxy });
  return true;
}

/**
 * Every Hub child runs inside a real xterm-compatible ConPTY.  A Hub launched
 * from CI/Codex can nevertheless inherit TERM=dumb from its parent shell.
 * Codex 0.151 treats that contradictory value as an interactive startup gate,
 * so normalize the child environment to the terminal we actually provide.
 */
function applyInteractiveTerminalEnv(env, { truecolor = false } = {}) {
  if (!env || typeof env !== 'object') return null;
  const term = String(env.TERM || '').trim().toLowerCase();
  if (!term || term === 'dumb') env.TERM = 'xterm-256color';
  if (!truecolor) return env.TERM;
  // xterm.js renders 24-bit RGB. Without this, Codex's diff palette falls back
  // to saturated indexed colors (or loses its backgrounds on newer versions).
  env.COLORTERM = 'truecolor';
  // supports-color on Windows classifies the console as ANSI-16 before it
  // consults COLORTERM. FORCE_COLOR=3 is its explicit truecolor declaration.
  // Preserve intentional user overrides, including monochrome output.
  if (process.platform === 'win32' && env.FORCE_COLOR === undefined && env.NO_COLOR === undefined) {
    env.FORCE_COLOR = '3';
  }
  return env.TERM;
}

function quotePowerShellLiteral(value) {
  return `'${String(value == null ? '' : value).replace(/'/g, "''")}'`;
}

function resolveKimiExecutable(env = process.env) {
  // 显式指定、官方安装、PATH、Hub 一键安装的组件（core/kimi-acp-profile.js，卡片和终端同一份）。
  try { const runtime = require('./kimi-acp-profile').resolveKimiRuntime(env); if (runtime?.bin) return runtime.bin; } catch (_) {}
  const configured = env.KIMI_CODE_BIN || env.KIMI_BIN;
  const candidates = [
    configured,
    process.platform === 'win32' ? path.join(os.homedir(), '.kimi-code', 'bin', 'kimi.exe') : null,
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return 'kimi';
}

function kimiCommandPrefix(env = process.env) {
  const executable = resolveKimiExecutable(env);
  return executable === 'kimi' ? ' kimi' : ` & ${quotePowerShellLiteral(executable)}`;
}

function isKimiModelConfigured(modelAlias, env = process.env) {
  const homeDir = env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
  const configPath = path.join(homeDir, 'config.toml');
  let configText;
  try { configText = fs.readFileSync(configPath, 'utf8'); } catch { return false; }
  const escaped = String(modelAlias || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*\\[models\\.(?:"${escaped}"|'${escaped}')\\]\\s*$`, 'm').test(configText);
}

function kimiModelArg(modelAlias, env = process.env) {
  return isKimiModelConfigured(modelAlias, env)
    ? ` --model ${quotePowerShellLiteral(modelAlias)}`
    : '';
}

function isClaudeApiBackend(cv) {
  return cv.CLAUDE_BACKEND === 'api' && !!cv.CLAUDE_API_KEY;
}

// fast 默认开（保持历史行为），但新建会话弹窗可以显式关掉。
// 关的理由是真实存在的：2026-06-11 实测 fastMode 交互式会话不落盘 transcript jsonl，
// transcript-tap 拿不到 turn 文本 → 卡片视图收不到回复。以前只能靠全局环境变量
// CLAUDE_HUB_NO_FAST=1 一刀切，现在可以按会话选。
function shouldUseClaudeFastSettings(cv, opts = {}) {
  if (opts && opts.fastMode === false) return false;
  // autonomous 会话（Agent 联赛的自动赛程）没有人盯着终端：fast 一旦不落
  // transcript jsonl，transcript-tap 就永远收不到 turn-complete，整轮只能等
  // 30 分钟硬超时后判 failed。这里必须硬关，不给"默认开"留下沉默失败面。
  if (opts && opts.autonomous === true) return false;
  return process.env.CLAUDE_HUB_NO_FAST !== '1' && !isClaudeApiBackend(cv || getConfigValues());
}

// Claude CLI 的权限档位。Hub 启动的会话缺省一律 bypassPermissions（免确认，与私人版体验一致）；
// 用户可在启动中心为自己开的会话另选档位（core/permission-modes.js），选择落盘在 info.permissionMode，
// 恢复、重启、原地重拉都带回。autonomous / 组队 / 群聊会话没有人在场，任何一次权限询问都会把 PTY
// 停在弹窗上直到超时，所以它们不带 permissionMode、走这个缺省旁路。
// 只接受白名单值，避免非法 IPC 字符串被拼进 PowerShell 命令行。
const CLAUDE_PERMISSION_MODES = new Set(['bypassPermissions', 'acceptEdits', 'plan', 'default']);

// 其余会话仍按启动中心开放的四档校验（不认的落回缺省）。
function claudeSessionPermission(opts = {}) {
  const structured = opts.channelStructured === true || opts.channelPrimary === 'structured';
  if (structured && require('./claude-native-launch').CLAUDE_NATIVE_PERMISSION_MODES.has(opts.permissionMode)) return opts.permissionMode;
  return require('./permission-modes').normalize('claude', opts.permissionMode);
}

function claudePermissionModeArg(opts = {}) {
  const requested = opts.permissionMode || (opts.autonomous === true ? 'bypassPermissions' : '');
  return CLAUDE_PERMISSION_MODES.has(requested) ? ` --permission-mode ${requested}` : '';
}

// Hub 的聊天记录目录始终作为附加目录：「引用会话」让 Claude 读别的会话的记录 md，
// 它在工作目录之外，默认权限模式下每次都会弹 Read 审批（2026-09-26 真实 haiku 实测）。
// --add-dir 只让读取免审批，写入仍按原权限模式；恢复时会带回已持久化的 addDirs，所以去重。
// PTY（默认）、原生（回退）和 PTY 内重启三条启动路径都要带上。
function claudeNativeAddDirs(requested, { hubDirs = true } = {}) {
  const dirs = Array.isArray(requested) ? requested.filter(Boolean).map(String) : [];
  // 队友来访会话（团队 tab v2）不附加本机聊天记录与项目档案目录：来信是队友的资料，不该顺手读到本机其他会话。
  if (!hubDirs) return dirs;
  const transcriptDir = require('./data-dir').getHubTranscriptDir();
  // 负责人群的项目档案（2026-10-23）同在工作目录之外，负责人与成员都要读。
  const briefDir = path.join(require('./data-dir').getHubDataDir(), 'orchestration', 'project-briefs');
  const seen = new Set(dirs.map(dir => path.resolve(dir).toLowerCase()));
  for (const dir of [transcriptDir, briefDir]) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    // 聊天记录目录在工作文件根目录（如 D 盘）而盘不在时不加：--add-dir 指向不存在的目录会让 Claude 启动报错（审查 P1）。
    if (!fs.existsSync(dir)) continue;
    if (!seen.has(path.resolve(dir).toLowerCase())) { dirs.push(dir); seen.add(path.resolve(dir).toLowerCase()); }
  }
  return dirs;
}

function supportedClaudeFragment(flag, fragment) {
  return require('./cli-capabilities').filterArgs('claude', [flag]).args.includes(flag) ? fragment : '';
}
function compatibleClaudeMcpArgs(plan) {
  const files = plan?.configPaths || (plan?.configPath ? [plan.configPath] : []);
  if (!files.length) return '';
  const config = supportedClaudeFragment('--mcp-config', ` --mcp-config ${files.map(file => `"${String(file).replace(/\\/g, '\\\\')}"`).join(' ')}`);
  return config + (config && plan.profile !== 'full' ? supportedClaudeFragment('--strict-mcp-config', ' --strict-mcp-config') : '');
}

// 「/model 名字」核对用的线路字段：会话信息优先（建会话时才算出 companyRoute），启动参数兜底。
function claudeRouteFields(opts = {}, info = null) {
  const pick = source => source ? { companyRoute: source.companyRoute, companyUpstream: source.companyUpstream, companyGatewayId: source.companyGatewayId,
    cliApiProfileId: source.cliApiProfileId, cliApiRevision: source.cliApiRevision,
    claudeConfigDir: source.claudeConfigDir, claudeRuntimeHome: source.claudeRuntimeHome } : {};
  const merged = { ...pick(opts) };
  for (const [key, value] of Object.entries(pick(info))) if (value !== undefined && value !== null && value !== '') merged[key] = value;
  return merged;
}

// 卡片、PTY、原地重拉三条 Claude 启动路径与会话记录、启动提示共用同一份思考档换算（#2578，规则见
// resolveClaudeLaunchEffort）：effort 是 --effort 的值（null 不带），record 是会话该记的实际档，
// downgrade 是换算降档（ultracode、非法值、auto 被账号默认档盖过）——要用户知道，单独一条常驻可见提示；
// cliNotice 是五档被本机 CLI 降档的原有提示（cli-capabilities.effortNotice）。
function claudeLaunchEffortPlan(recorded, { env = process.env, cwd = '', settingSources, fallback = 'max' } = {}) {
  const launch = require('./claude-native-launch');
  const auto = typeof recorded === 'string' && recorded.trim().toLowerCase() === 'auto';
  const plan = launch.resolveClaudeLaunchEffort(recorded, {
    fallback,
    supported: level => require('./cli-capabilities').claudeEffort(level),
    defaultEffort: auto ? launch.claudeDefaultEffort({ env, cwd, settingSources }) : null });
  const cliNotice = !plan.notice && plan.requested && plan.effort !== plan.requested
    ? require('./cli-capabilities').effortNotice(plan.requested) : '';
  return { effort: plan.effort, record: plan.record, downgrade: plan.notice, cliNotice };
}
// 换算降档提示：提示闸门按文字会把它归成 info 吞掉，显式 keepVisible（不静默降级）。
function claudeEffortDowngradeNotice(sessionId, message) {
  return { sessionId, message, level: 'warning', keepVisible: true };
}

function createNativeClaudeDriver(id, kind, opts, cwd, env, legacy, resolvedCardLaunch) {
  const { ClaudeNativeSession } = require('./claude-native-session');
  const { NativeAgentJournal } = require('./native-agent-journal');
  const { buildClaudeNativeArgs, prepareClaudeSettingsOverlay } = require('./claude-native-launch');
  if ((opts.useContinue || opts.resumePicker || kind === 'claude-resume')
      && !opts.resumeCCSessionId && !opts.forkCCSessionId) {
    throw new Error('请选择要恢复的 Claude 历史会话；原生连接需要明确的会话 ID');
  }
  // 权限档以终端会话记录里用户最后一次选定的为准（不论旧档；既带回改动，也不会比终端更宽）；终端没有记录时沿用旧档；
  if (opts.channelRuntime === 'structured' && opts.resumeCCSessionId && !opts.forkCCSessionId && !legacy) {
    try {
      const file = require('./claude-native-history').findNativeClaudeHistory(opts.resumeCCSessionId, { cwd, env });
      if (file) {
        const tail = require('./claude-native-tail');
        const seen = tail.latestRuntime(tail.readTail(file, 256 * 1024));
        const terminalMode = require('./claude-native-launch').CLAUDE_NATIVE_PERMISSION_MODES.has(seen.permissionMode) ? seen.permissionMode : null;
        // 公司版线路（自有接口等）按本线路模型表核对：回答里的上游内部名（如 dsv41）对不回就保留原启动模型（G1 复审 P1-1）。
        // 线路按这次启动实际走的（launchRoute），会话信息与启动参数兜底；订阅线路返回 null，沿用原家族规则。
        const route = { ...claudeRouteFields(opts, opts.routeInfo?.()), ...(typeof opts.launchRoute === 'function' ? opts.launchRoute() : {}) };
        const routeIds = require('./claude-route-models').routeModelIds(kind, route, { allGateway: true });
        opts = { ...opts, model: tail.resumeModel(opts.model, seen.model, { routeIds }),
          ...(terminalMode ? { permissionMode: terminalMode } : {}) };
      }
    } catch (error) { console.warn('[channel] 读取终端里的模型与权限失败，按会话设置启动：' + error.message); }
  }
  // 会话级线路（命名 API 账号、点名的 API 源、固定本机配置）优先于全局配置：--settings 覆盖层按这次会话的线路写，不串凭证。
  const cv = opts.claudeConnectionValues || getConfigValues();
  const hubDataDir = getHubDataDir();
  const mcp = buildClaudeMeetingMcpArgs({ cwd, hubDataDir, mcpConfigFile: opts.mcpConfigFile,
    // 没传档位（程序化入口）按落盘口径兜底（包2#3）：群聊成员 full，其余 none——以前兜底 full 会把用户配的 MCP 全部拉起，且和落盘的 none 对不上。
    mcpProfile: opts.mcpProfile || (legacy ? 'lean' : recordedClaudeMcpProfile(kind, opts)), failClosed: opts.apiGatewayRoute === true });
  const settings = [];
  if (opts.autonomous === true) settings.push(ensureAutonomousPluginSettings(hubDataDir));
  if (!legacy && shouldUseClaudeFastSettings(cv, opts)) settings.push(resolveAsarUnpacked('claude-subscription-fast-settings.json'));
  const connection = require('./claude-connection-settings').connectionSettings({ values: opts.claudeConnectionValues || cv, env, model: opts.model, cwd, contextWindowOverride: opts.contextWindowOverride });
  // 「只允许改工作目录内的文件」（core/workspace-guard.js）：hook 只写进本次启动的叠加文件。
  const shared = require('./agent-user-context').claudeSharedConfig(env, hubDataDir);
  const guard = require('./workspace-guard').settingsOverlay(kind, opts, { sessionId: id, cwd, configDir: env.CLAUDE_CONFIG_DIR, env,
    addDirs: [...claudeNativeAddDirs(opts.addDirs, { hubDirs: opts.purpose !== 'teammate-visitor' }), ...(shared.autoMemoryDirectory ? [String(shared.autoMemoryDirectory)] : [])] });
  const settingsFile = prepareClaudeSettingsOverlay(settings, {
    directory: path.join(hubDataDir, 'native-agent-settings'), sessionId: id + '-' + require('crypto').randomUUID(),
    overrides: { ...shared, ...(guard ? { hooks: require('./workspace-guard').mergeHooks(shared.hooks, guard.hooks) } : {}),fastMode: !legacy && shouldUseClaudeFastSettings(cv, opts),
      ...(opts.claudeSharedNetworkEnv ? { env: opts.claudeSharedNetworkEnv } : {}),
      ...(connection.env ? { env: { ...(opts.claudeSharedNetworkEnv || {}), ...connection.env } } : {}),
      ...(opts.channelStructured === true && opts.claudeNetworkEnv
        ? { env: { ...opts.claudeNetworkEnv, ...(connection.env || {}) } } : {}),
      ...(opts.claudeOutputStyle ? { outputStyle: String(opts.claudeOutputStyle) } : {}),
      ...(['hub-assistant','hub-photo-assistant'].includes(opts.purpose) && opts.autonomous === true ? {skipDangerousModePermissionPrompt:true} : {}) },
  });
  const companyProxyClaude = Boolean(!legacy && cv.COMPANY_CLI && cv.CLAUDE_BACKEND === 'proxy'
    && cv.CLAUDE_UPSTREAM !== 'gateway' && !opts.apiGatewayRoute && opts.companyUpstream !== 'gateway'
    && !opts.companyGatewayId && !opts.systemPromptFile);
  const launchArgs = buildClaudeNativeArgs({ model: legacy ? normalizeLegacyDeepSeekClaudeModel(opts.model) : modelForWindow(opts.model, opts.contextWindowOverride),
    // 公司版本机配置线路没选模型：不带 --model，沿用 Claude Code 自己的默认模型（同 PTY 路径）。
    omitModel: !legacy && Boolean(cv.COMPANY_CLI && !opts.model),
    effort: legacy || process.env.CLAUDE_HUB_NO_EFFORT_MAX === '1' ? null
      // 记录里的 auto / ultracode / 非法值先换算成启动档（#2578：原来原样传进来，唤醒直接报 Unsupported Claude effort）。
      : claudeLaunchEffortPlan(opts.effort, { env, cwd, settingSources: opts.settingSources, fallback: companyProxyClaude ? 'low' : 'max' }).effort,
    permissionMode: (opts.autonomous === true ? null : claudeSessionPermission(opts)) || 'bypassPermissions',
    appendSystemPromptFile: opts.appendSystemPromptFile, systemPromptFile: opts.systemPromptFile,
    disableSlashCommands: opts.disableSlashCommands === true,
    noChrome: opts.claudeNoChrome !== undefined ? opts.claudeNoChrome === true : companyProxyClaude,
    tools: opts.claudeTools, settingsFile,
    addDirs: claudeNativeAddDirs(opts.addDirs, { hubDirs: opts.purpose !== 'teammate-visitor' }), settingSources: opts.settingSources,
    mcpConfigPaths: mcp.configPaths || [], strictMcpConfig: mcp.profile !== 'full' });
  const journal = new NativeAgentJournal({ directory: path.join(hubDataDir, 'native-agent-submissions'), sessionId: id });
  const fixture = process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE;
  if (fixture && !process.env.CLAUDE_HUB_DATA_DIR) throw new Error('Claude protocol fixtures require isolated Hub data');
  const cardMode = require('./card-run-mode');
  const structuredChannel = opts.channelStructured === true;
  const cardLaunch = resolvedCardLaunch !== undefined ? resolvedCardLaunch
    : !fixture && (structuredChannel || cardMode.usesCardDriver(kind, opts, getConfig())) ? cardMode.claudeCardLaunch(env) : null;
  // A seat that never started has a Hub-assigned session ID but no conversation
  // behind it. Resuming that ID would fail ("no conversation found"), so it is
  // relaunched under the same identity instead -- provided the engine really
  // never wrote a history for it.
  const records = journal.list();
  const unstarted = opts.nativeRuntime?.connection === 'unstarted' && opts.nativeRuntime?.lazyStart === true
    && !records.length && !opts.forkCCSessionId && !!opts.resumeCCSessionId
    && !require('./claude-native-history').findNativeClaudeHistory(opts.resumeCCSessionId, { cwd, env });
  const compatibleArgs = require('./cli-capabilities').filterArgs('claude', launchArgs).args;
  require('./claude-connection-settings').assertSettingsSupport(connection, compatibleArgs);
  // CLAUDE_HUB_NATIVE_PROTOCOL：Hub 对结构化会话的钩子转发只收 instructions-loaded（main.js native-protocol-authority），
  // 其余钩子在外壳里直接退出（core/hook-runner.js），每轮省两个同步、每次工具省两个异步的 .cmd + Electron 进程。
  const driverEnv = { ...env, CLAUDE_HUB_NATIVE_PROTOCOL: '1' };
  const driver = new ClaudeNativeSession({ id, kind, cwd, env: driverEnv, launchArgs: compatibleArgs, settingsFile, hubDataDir, journalSessionId:id,
    unifiedMcpContext:!legacy && getConfig().companyCli && getConfig().unifiedTools!==false &&
      compatibleArgs.includes('--strict-mcp-config') ? require('./unified-mcp').claudeContext(opts,mcp) : null,
    hubPid:process.pid,hubVersion:require('../package.json').version,
    fastMode: !legacy && shouldUseClaudeFastSettings(cv, opts),
    ownership: true, exclusiveSession:true, nativeProvider: 'claude', lazyStart: opts.lazyStart === true,
    historyTitle: opts.userRenamed ? opts.title : null,
    ...(unstarted ? { sessionId: opts.resumeCCSessionId } : {}),
    resumeSessionId: unstarted ? null : (opts.forkCCSessionId || opts.resumeCCSessionId), fork: !!opts.forkCCSessionId,
    restoredRuntime: opts.nativeRuntime,
    restoredRecords: records,
    restoredActivities: journal.listActivities(), persistActivity: data => journal.saveActivity(data),
    persistSubmission: data => journal.saveSubmission(data), persistLifecycle: event => journal.saveLifecycle(event),
    ...(cardLaunch || {}),
    ...(structuredChannel ? { structured: true, sameIdFallback: true,
      // 自动投递的「/model 名字」按本线路目录核对（公司模型 / 网关 / 本机 CLI / API 账号 / 自有接口；订阅线路返回 null，用引擎自己的模型表）。
      // 线路（companyRoute、companyUpstream）在建会话时才写进会话信息、不在启动参数里：核对时现取会话信息（窄审 r3）。
      modelCatalog: () => require('./claude-route-models').routeModelIds(kind, claudeRouteFields(opts, opts.routeInfo?.())),
      permissionMode: (opts.autonomous === true ? null : claudeSessionPermission(opts)) || 'bypassPermissions' } : {}),
    ...(fixture ? { executable: process.execPath,
      commandArgs: [fixture, '--fixture=' + (process.env.CLAUDE_HUB_CLAUDE_FIXTURE_MODE || 'normal')],
      env: { ...driverEnv, ELECTRON_RUN_AS_NODE: '1' } } : {}),
  });
  driver.claudeConnectionNotice = connection.notice;
  return driver;
}

// PTY 模式下 Claude 的启动命令。参数与原生驱动共用 buildClaudeNativeArgs，
// 保证两条后端的模型、思考档、权限、MCP、fast、插件开关完全一致。
//
// 会话身份尽量在启动前就确定下来，而不是事后按 cwd + 时间去猜 transcript：
//   新会话      → Hub 生成 uuid，--session-id
//   fork        → --resume <源> --fork-session --session-id <新 uuid>
//   已有历史    → --resume <id>
//   id 已分配但从未开聊（原生时代的懒启动席位）→ --session-id <同一个 id>
//   --continue / 选择器 → 身份未知，等第一个 hook 上报
// 续接前同步对话记录（R57）：CLI 的 --resume 只读当前工作目录对应的记录桶，回落、自愈、归档都会复制记录，
// 同一个号于是有几份、各自增长。续接前把最新的那份放到这个桶（旧的改名备份），卡片也绑到这一份。
// 返回要合并进 opts 的字段（没有要改的返回 {}）。分支、前缀分支写的是新记录，不在这里处理。
function syncResumeTranscript({ id, kind, opts, cwd, configDir, cwdFellBack }) {
  if (!opts.resumeCCSessionId || opts.forkCCSessionId || opts.codeagentPrefixFork || !configDir) return {};
  const resumeSync = require('./transcript-resume-sync');
  let synced;
  try { synced = resumeSync.syncFreshestForResume({ sessionId: opts.resumeCCSessionId, cwd, configDir }); }
  catch (error) { synced = { action: 'error', reason: error.message, copies: [] }; }
  if (['synced', 'anomaly', 'error'].includes(synced.action)) console.warn(`[resume-sync] ${String(id).slice(0, 8)} 续接前记录同步：${synced.action}${synced.reason ? '（' + synced.reason + '）' : ''}`);
  resumeSync.logSync(getHubDataDir(), { hubSessionId: id, kind, sessionId: opts.resumeCCSessionId, cwdFellBack: !!cwdFellBack, result: synced });
  if (synced.action === 'synced') require('./claude-transcript-locator').forgetTranscriptLookup(opts.resumeCCSessionId);
  // 卡片读 transcriptPath：同步后当前桶里那份就是要续接的，不再指向枚举到的旧副本。
  return synced.target && ['synced', 'kept'].includes(synced.action) && fs.existsSync(synced.target) ? { resumeTranscriptPath: synced.target } : {};
}
function claudeSessionConfigDir(env) {
  return env.CLAUDE_CONFIG_DIR || path.join(env.USERPROFILE || env.HOME || os.homedir(), '.claude');
}

// PTY 里启动 Claude Code 用的程序：与首页检测同一套查找（PATH → npm 全局 → ~\.local\bin → Hub 一键安装的）。
function claudePtyExecutable(env, platform = process.platform) {
  if (platform !== 'win32') return null;
  let broken = null;
  try {
    const found = require('./community-setup').findCommand('claude', env, platform);
    if (found && path.isAbsolute(found)) return found;
    // 只剩坏的命令壳（#2633）：裸命令 claude 经 PATH 也会撞上它，起会话前就说清楚，不起一个必然退出的 PowerShell。
    broken = require('./harness-locator').quickAll('claude', { env, platform }).find(c => c.form && c.form.brokenTarget);
  } catch { return null; }
  if (broken) throw Object.assign(new Error(`本机的 Claude Code 安装不完整：${broken.path} 指向的 ${broken.form.brokenTarget} 不在了（安装中断或被安全软件隔离）。请重新安装 Claude Code（npm install -g @anthropic-ai/claude-code，或在安装中心一键安装）后再开会话。`), { code: 'CLAUDE_INSTALL_BROKEN' });
  return null;
}

// 旧原生驱动直接 spawn claude.exe，不经 PowerShell，不能把 .cmd 当成它会执行的程序。
function nativeClaudeOnPath(env, cwd) {
  const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const dirs = require('./harness-locator/sources').pathDirs(env);
  if (process.platform === 'win32') dirs.unshift(cwd);
  for (const dir of dirs) {
    try {
      const file = path.resolve(cwd, dir, name);
      if (fs.statSync(file).isFile()) return file;
    } catch {}
  }
  return null;
}

function canDirectLaunchStructured(kind, opts = {}, baseEnv = process.env) {
  const base = String(kind || '').replace(/-resume$/, '');
  if (base !== 'claude' && base !== 'codex') return true;
  const probeEnv = { ...baseEnv };
  for (const [key, value] of Object.entries(opts.channelLaunchEnv || {})) {
    const prior = process.platform === 'win32' ? Object.keys(probeEnv).find(k => k.toLowerCase() === key.toLowerCase()) : null;
    probeEnv[prior || key] = value;
  }
  try { require('./cli-tools/registry').applySessionPath(probeEnv); } catch {}
  if (base === 'claude') {
    if (probeEnv.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE) return true;
    try {
      require('./card-run-mode').claudeCardLaunch(probeEnv);
      return true;
    } catch { return false; }
  }
  if (base === 'codex') {
    if (probeEnv.CLAUDE_HUB_DATA_DIR && probeEnv.CLAUDE_HUB_CODEX_APP_SERVER_FIXTURE) return true;
    if (process.platform !== 'win32') return true;
    try {
      require('../main/codex-windows-command').resolveWindowsCodex(probeEnv);
      return true;
    } catch { return false; }
  }
  return true;
}

// 终端方式启动 Claude Code（含跑在 Claude Code 上的 DeepSeek：deepseek-claude / deepseek-claude-resume 共用 claudePtyLaunch；2026-12-16 提速 ②）：以前先起交互 PowerShell、等首屏安静 200 ms（兜底 3 秒）再把命令敲进去；
// 现在同一个 PowerShell（同样 -NoProfile -NoLogo、同样的环境变量、工作目录）用 -NoExit -EncodedCommand 直接执行同一条命令，
// 省掉等交互提示符（含加载 PSReadLine）和安静等待；-NoExit 让 Claude 退出后照样留在 PowerShell 里，与以前一致。
// 要逐字回到旧做法：环境变量 AI_HUB_CLAUDE_PTY_TYPED_LAUNCH=1。带启动前复核（visitorRecheck）的不走这条，复核必须在敲命令之前做。
// 只在 Windows（PowerShell 外壳）用；编码后整条命令行超过 Windows 上限（约 32767 字，留余量按 30000 算，原命令约 11000 字以上，
// 例如附加目录特别多）时也走旧路（12-16 审查）。
const CLAUDE_PTY_DIRECT_MAX_CHARS = 30000;
// Claude 终端不继承 ConPTY 光标（见 spawnPty 处说明）；AI_HUB_CLAUDE_PTY_INHERIT_CURSOR=1 回到旧做法。
function claudePtyInheritOff(launch, env = process.env) {
  return !!launch && env.AI_HUB_CLAUDE_PTY_INHERIT_CURSOR !== '1';
}
function claudePtyShellArgs(shellArgs, launch, env = process.env, platform = process.platform) {
  if (platform !== 'win32' || !launch || !launch.cmd || launch.visitorRecheck || env.AI_HUB_CLAUDE_PTY_TYPED_LAUNCH === '1') return shellArgs;
  const encoded = Buffer.from(String(launch.cmd).trim(), 'utf16le').toString('base64');
  const args = [...shellArgs, '-NoExit', '-EncodedCommand', encoded];
  if (args.join(' ').length + 300 > CLAUDE_PTY_DIRECT_MAX_CHARS) return shellArgs; // 300：powershell.exe 全路径与引号余量
  launch.direct = true;
  return args;
}

// #2653：Windows PowerShell 5.1（PSReadLine 2.0.0）在 ConPTY 下一次性写入长启动命令 + 末尾 \r\n 时，
// 回车容易在缓冲消化阶段被吞掉，命令停在命令行不执行。正文与独立 \r 拆成两笔，按命令长度给足消化时间，
// 并在回显尚未安静时按静默窗顺延（带硬上限），退出/关闭/重拉时立即取消，避免误向新进程补按回车。
function ptyLaunchEnterDelayMs(bodyLength, env = process.env) {
  const raw = env && env.AI_HUB_PTY_LAUNCH_ENTER_DELAY_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.min(Math.round(parsed), 5000);
  }
  const len = Math.max(0, Number(bodyLength) || 0);
  if (len <= 200) return 150;
  return Math.min(600, Math.round(150 + (len - 200) * 0.6));
}

function writePtyLaunchCommand(ptyProcess, command, options = {}) {
  const notWritten = { written: false, split: false, delayMs: 0, isActive: () => false, cancel() {} };
  if (!ptyProcess || typeof ptyProcess.write !== 'function') return notWritten;
  const raw = String(command == null ? '' : command);
  if (!raw) return notWritten;
  const isAlive = typeof options.isAlive === 'function' ? options.isAlive : null;
  if (isAlive && !isAlive()) return notWritten;

  const platform = options.platform !== undefined ? options.platform : process.platform;
  const env = options.env !== undefined ? options.env : process.env;
  const hasTrailingNewline = /[\r\n]$/.test(raw);
  const body = hasTrailingNewline ? raw.replace(/[\r\n]+$/, '') : raw;

  if (platform !== 'win32' || (env && env.AI_HUB_PTY_LAUNCH_ONESHOT === '1') || !hasTrailingNewline || !body) {
    ptyProcess.write(raw);
    return { written: true, split: false, delayMs: 0, isActive: () => false, cancel() {} };
  }

  const delayMs = ptyLaunchEnterDelayMs(body.length, env);
  const quietMs = Number.isFinite(options.quietMs) && options.quietMs >= 0 ? options.quietMs : 120;
  const maxWaitMs = Number.isFinite(options.maxWaitMs) && options.maxWaitMs >= delayMs
    ? options.maxWaitMs
    : Math.max(delayMs + 400, Math.min(2000, delayMs + 900));
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;
  const pendingTimers = Array.isArray(options.pendingTimers) ? options.pendingTimers : null;

  // 正文先同步写入，确保调用方与既有同步校验立即看到完整启动参数；写失败直接抛出，不留监听和定时器。
  ptyProcess.write(body);

  const startedAt = nowFn();
  const minReadyAt = startedAt + delayMs;
  const hardDeadlineAt = startedAt + maxWaitMs;
  let timer = null;
  let scheduledAt = -1;
  let done = false;
  let dataSub = null;
  let exitSub = null;
  const timerSlot = pendingTimers ? pendingTimers.length : -1;
  if (timerSlot >= 0) pendingTimers.push(null);

  const cleanup = () => {
    if (done) return;
    done = true;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    if (timerSlot >= 0 && pendingTimers[timerSlot] !== null) pendingTimers[timerSlot] = null;
    try { dataSub?.dispose?.(); } catch { /* ignore */ }
    try { exitSub?.dispose?.(); } catch { /* ignore */ }
    dataSub = null;
    exitSub = null;
    if (typeof options.onCleanup === 'function') {
      try { options.onCleanup(); } catch { /* ignore */ }
    }
  };

  const sendEnter = () => {
    if (done) return;
    const alive = !isAlive || isAlive();
    cleanup();
    if (!alive) return;
    try {
      ptyProcess.write('\r');
    } catch (error) {
      if (typeof options.onEnterError === 'function') {
        try { options.onEnterError(error); } catch { /* ignore */ }
      }
      return;
    }
    if (typeof options.onEnterSent === 'function') {
      try { options.onEnterSent(); } catch { /* ignore */ }
    }
  };

  const scheduleAt = targetAt => {
    if (done) return;
    const clamped = Math.min(Math.max(targetAt, minReadyAt), hardDeadlineAt);
    if (timer !== null && clamped <= scheduledAt) return;
    if (timer !== null) clearTimer(timer);
    scheduledAt = clamped;
    const waitMs = Math.max(0, clamped - nowFn());
    timer = setTimer(sendEnter, waitMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    if (timerSlot >= 0) pendingTimers[timerSlot] = timer;
  };

  if (typeof ptyProcess.onExit === 'function') {
    exitSub = ptyProcess.onExit(() => cleanup());
    if (done) { try { exitSub?.dispose?.(); } catch { /* ignore */ } exitSub = null; }
  }
  if (!done && typeof ptyProcess.onData === 'function') {
    dataSub = ptyProcess.onData(() => {
      if (done) return;
      if (isAlive && !isAlive()) { cleanup(); return; }
      scheduleAt(nowFn() + quietMs);
    });
    if (done) { try { dataSub?.dispose?.(); } catch { /* ignore */ } dataSub = null; }
  }
  if (!done) scheduleAt(minReadyAt);

  return {
    written: true,
    split: true,
    delayMs,
    isActive: () => !done,
    cancel: cleanup,
  };
}

function buildClaudePtyLaunch(id, kind, opts, cwd, env, cv, exe = claudePtyExecutable(env), prepareConfig = true) {
  const hubDataDir = getHubDataDir();
  const mcp = buildClaudeMeetingMcpArgs({ cwd, hubDataDir, mcpConfigFile: opts.mcpConfigFile,
    // 没传档位按落盘口径兜底（包2#3）：群聊成员 full，其余 none。CodeAgent 不走这里（它的默认 full 在 session-creation-defaults 里显式传）。
    mcpProfile: opts.mcpProfile || recordedClaudeMcpProfile(kind, opts), failClosed: opts.apiGatewayRoute === true });
  const fast = shouldUseClaudeFastSettings(cv, opts);
  const settings = [];
  if (opts.autonomous === true) settings.push(ensureAutonomousPluginSettings(hubDataDir));
  if (fast) settings.push(resolveAsarUnpacked('claude-subscription-fast-settings.json'));
  const { buildClaudeNativeArgs, prepareClaudeSettingsOverlay } = require('./claude-native-launch');
  let cliTheme = null;
  try { if (prepareConfig) cliTheme = require('./cli-coldwhite-theme').ensureClaudeTheme(env, opts.hubUiTheme); }
  catch (error) { console.warn('[CLI theme] Claude:', error.message); }
  const connection = require('./claude-connection-settings').connectionSettings({ values: cv, env, model: opts.model, cwd, contextWindowOverride: opts.contextWindowOverride });
  const guard = require('./workspace-guard').settingsOverlay(kind, opts, { sessionId: id, cwd, addDirs: claudeNativeAddDirs(opts.addDirs, { hubDirs: opts.purpose !== 'teammate-visitor' }), configDir: env.CLAUDE_CONFIG_DIR, env });
  const settingsFile = prepareClaudeSettingsOverlay(settings, {
    directory: path.join(hubDataDir, 'native-agent-settings'), sessionId: id + '-' + require('crypto').randomUUID(),
    overrides: { ...(guard || {}), fastMode: fast, skipDangerousModePermissionPrompt: true, ...(cliTheme ? { theme: cliTheme } : {}),
      ...((opts.claudeNetworkEnv || connection.env) ? { env: { ...(opts.claudeNetworkEnv || {}), ...(connection.env || {}) } } : {}) },
  });
  const companyProxyClaude = Boolean(cv.COMPANY_CLI && cv.CLAUDE_BACKEND === 'proxy'
    && cv.CLAUDE_UPSTREAM !== 'gateway' && !opts.apiGatewayRoute && opts.companyUpstream !== 'gateway'
    && !opts.companyGatewayId && !opts.systemPromptFile);
  const args = buildClaudeNativeArgs({ model: modelForWindow(opts.model, opts.contextWindowOverride), omitModel: cv.COMPANY_CLI && !opts.model,
    effort: process.env.CLAUDE_HUB_NO_EFFORT_MAX === '1' ? null
      : claudeLaunchEffortPlan(opts.effort, { env, cwd, settingSources: opts.settingSources, fallback: companyProxyClaude ? 'low' : 'max' }).effort,
    // 不认的值（如 Claude 不开放的 auto）落回缺省 bypass，不让建会话直接失败。
    permissionMode: claudeSessionPermission(opts) || 'bypassPermissions',
    appendSystemPromptFile: opts.appendSystemPromptFile, systemPromptFile: opts.systemPromptFile,
    disableSlashCommands: opts.disableSlashCommands === true,
    noChrome: opts.claudeNoChrome !== undefined ? opts.claudeNoChrome === true : companyProxyClaude,
    tools: opts.claudeTools, settingsFile,
    addDirs: claudeNativeAddDirs(opts.addDirs, { hubDirs: opts.purpose !== 'teammate-visitor' }), settingSources: opts.settingSources,
    mcpConfigPaths: mcp.configPaths || [], strictMcpConfig: mcp.profile !== 'full' });
  const { findNativeClaudeHistory } = require('./claude-native-history');
  const isUuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''));
  let sessionId = null;
  let identity;
  if (opts.channelHandoffId !== undefined) {
    if (!isUuid(opts.channelHandoffId)) throw new Error('通道交接需要明确的 Claude 会话 ID');
    sessionId = opts.channelHandoffId;
    identity = findNativeClaudeHistory(sessionId, { cwd, env }) ? ['--resume', sessionId] : ['--session-id', sessionId];
  } else if (opts.forkCCSessionId) {
    sessionId = require('crypto').randomUUID();
    // PTY Claude 启动前就预分配了 id，「一轮都没聊过」的源会话也带着 ccSessionId。没有可分支的
    // 对话时 `--resume <源> --fork-session` 报 No conversation found 并退回 shell（2026-09-26 实测），
    // Hub 却显示分支已建好。分支一个空对话就是新开一个。
    identity = findNativeClaudeHistory(opts.forkCCSessionId, { cwd, env })
      ? ['--resume', opts.forkCCSessionId, '--fork-session', '--session-id', sessionId]
      : ['--session-id', sessionId];
  } else if (opts.resumeCCSessionId && isUuid(opts.resumeCCSessionId)) {
    sessionId = opts.resumeCCSessionId;
    identity = findNativeClaudeHistory(sessionId, { cwd, env })
      ? ['--resume', sessionId]
      : ['--session-id', sessionId];
  } else if (opts.resumeCCSessionId) {
    identity = ['--resume', opts.resumeCCSessionId];
  } else if (opts.useContinue) {
    identity = ['--continue'];
  } else if (kind === 'claude-resume' || opts.resumePicker) {
    identity = ['--resume'];
  } else {
    sessionId = require('crypto').randomUUID();
    identity = ['--session-id', sessionId];
  }
  const quote = value => /^[A-Za-z0-9_.:=\/\\-]+$/.test(String(value)) ? String(value) : quotePowerShellLiteral(value);
  const compatibleArgs = require('./cli-capabilities').filterArgs('claude', args).args;
  require('./claude-connection-settings').assertSettingsSupport(connection, compatibleArgs);
  // 旧版 Claude 不认 --permission-mode 时参数被去掉（同 CodeAgent 的 permissionModeDropped）。
  const permissionIndex = args.indexOf('--permission-mode');
  const permissionModeDropped = permissionIndex >= 0 && !compatibleArgs.includes('--permission-mode') ? args[permissionIndex + 1] : null;
  // 用 Hub 已探测到的绝对路径启动（反馈 08441c2e，2026-11-19）：官方安装器装在 ~\.local\bin、npm 全局目录不在 PATH 上时，
  // 首页检测说「已安装」，PTY 里的裸命令 claude 却报「无法将“claude”项识别」退回 PowerShell。找不到时照旧用裸命令。
  const head = exe ? ' & ' + quotePowerShellLiteral(exe) + ' ' : ' claude ';
  const cmd = head + [...identity, ...compatibleArgs].map(quote).join(' ') + '\r\n';
  return { cmd, sessionId, fast, connectionNotice: connection.notice, ...(permissionModeDropped ? { permissionModeDropped } : {}) };
}

// 公司 Code Agent 的启动命令（core/codeagent-config.js 说明了它与 Claude 的差异）。
// 与 buildClaudePtyLaunch 的区别：
//   - 它不认 --session-id：新会话和分支都不带身份参数，sessionId 留空，等第一个 hook 上报后绑定；
//     预先写一个它不会用的 id，会让后续每个 hook 都被当成外来会话丢弃，卡片永远不更新。
//   - 模型专属 --settings 按 CLI 能力传入；自动会话的插件开关、fast、主题 overlay 不传，hook 写在配置目录。
//   - 必须带 --disable-update（否则弹阻塞的升级框）与 --skip-safe-check（信任框）。
//   - 没有 Claude 的模型目录与 fast 档；思考档只有 low/medium/high/max。
// 不改动公司电脑只靠说明约束：2026-10-15 公司真机实测 CodeAgent 1.2615 收到 --disallowedTools 照样放行 Write，
// --strict-mcp-config 也挡不住用户级 MCP，用户拍板「只靠说明约束、公司 MCP 允许使用」，不再传这些不起作用的参数。
// 公司版助理会话（purpose=company-assistant，2026-10-16）同样处理：不挂 Hub 的 MCP，用默认模型。
// 公司版论坛的摘要会话（purpose=company-forum，2026-10-18）同样处理。
// 这三类自动会话只读账号自己的配置（--setting-sources user，2026-10-20 用户拍板）：CodeAgent 每次启动会把实际用的模型回写到
// 个人号读到它（优先级高于账号自己的 settings.json，--model 也压不过）就报「模型不存在」，再把 deepseek 回写进 ~/.cac。
// 公司真机 Q-1020-01：不带时个人号在该目录 2/2 报错；带上后 1/1 正常用 GLM，项目级与账号配置都不再被回写，号 1 照常用 DeepSeek。
// 用户自己开的会话不加，可能依赖项目级配置。
function codeAgentReadOnly(opts) { return !!opts && ['company-assistant', 'company-forum', 'company-ai', 'avatar-agent'].includes(opts.purpose); }
// 模型由调度方指定、不套 Hub「设为默认」CodeAgent 模型的会话（2026-11-19，见 _createSession 的 hubDefaultTarget）。
const HUB_DEFAULT_SKIP_PURPOSES = ['avatar-agent'];
// 靠号的配置目录 settings.json 定模型（号池同步配置时写；个人账号只在默认就是它时才用），开起来后再在 /model 菜单里选中它（2026-10-20）。
function codeAgentRouteModel(opts) {
  if (!opts || opts.purpose !== 'avatar-agent' || typeof opts.codeagentRouteModel !== 'string') return '';
  const id = opts.codeagentRouteModel.trim();
  return require('./codeagent-models').isSafeModelId(id) ? id : '';
}
function routeModelIsAccountDefault() { return false; }
// CodeAgent 会话第一轮回答前的「预计模型」（只作显示名）：恢复的会话 → 上一轮回答里的实际模型；
// 号池号 → 这次同步配置定下的模型；个人账号 → 纠正后的默认模型（core/codeagent-model-route.js personalModels）。
// single：自动会话选型用，探测过的清单只有一个模型时就是它（见 codeagent-pool.js strictDefaultModel 的例外）。
function codeAgentExpectedModel(opts, { pool = null, configDir = '', single = false } = {}) {
  const models = require('./codeagent-models');
  const actual = opts && typeof opts.codeagentActualModel === 'string' ? opts.codeagentActualModel.trim() : '';
  if (actual && models.isSafeModelId(actual)) return actual;
  if (pool) return pool.model || '';
  try { return require('./codeagent-model-route').personalModels({ dataDir: getHubDataDir(), personalDir: configDir, single }).defaultModel || ''; }
  catch { return ''; }
}
// 启动时用 --settings <文件> 指定模型（2026-10-30 用户定 5.3.12）。公司真机 5 组实验（Q-1030-20/21）：
//   --model 会改写两处文件（工作目录 .cac/settings.local.json、账号 settings.json），而会话每次请求都重读配置，
//   同目录的群聊成员、后开的会话就把别人的模型改掉了；6 个模型环境变量全都不生效；
//   --settings <文件> 只对本进程生效、一个文件都不写，优先级压过上面所有配置（含 --setting-sources user），并发不串，
//   交互界面实测钉得住（别处配置改成 DeepSeek 后下一问仍是 GLM）。内联 JSON 不认，必须是文件；带不带 BOM 都行。
// 模型名换成这个号经 serve 读到的写法（不分大小写匹配；DeepSeek-V4.1-Flash-1017 这种显示名会报「模型不存在」）；
// 账号模型清单是不是 serve 读到的（只有这种才敢用 --settings 指定模型）；读不到、serve 关着都算「清单未知」。
function codeagentServeModels({ pool = null, dataDir } = {}) {
  try {
    if (!require('./codeagent-serve').serveEnabled(dataDir)) return null;
    const known = pool && pool.account
      ? { models: pool.account.models || [], source: pool.account.modelsSource }
      : require('./codeagent-model-probe').readProbed(require('./codeagent-pool').personalModelsFile(dataDir)) || {};
    return known.source === 'serve' ? (known.models || []) : null;
  } catch { return null; }
}
function codeagentLaunchModel(model, { pool = null, dataDir } = {}) {
  if (!model) return '';
  const models = codeagentServeModels({ pool, dataDir });
  return models ? models.find(m => String(m).toLowerCase() === String(model).toLowerCase()) || '' : '';
}
// 每个会话一份只写模型的启动设置；恢复前按最后实际回答更新，避免撤销终端选择。
const LAUNCH_SETTINGS_DIR = 'codeagent-launch';
// hooks：「只允许改工作目录内的文件」的拦截条目（core/workspace-guard.js）。不传 = 沿用文件里已有的
// （会话中途按实际回答改写模型时不能把拦截丢掉）；null = 去掉；对象 = 换成这一份。model 为空时不写模型、照旧继承。
function writeCodeAgentLaunchSettings(dataDir, id, model, hooks) {
  const dir = path.join(dataDir, LAUNCH_SETTINGS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${String(id || 'session').replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
  let kept = hooks;
  if (kept === undefined) {
    try { kept = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')).hooks; } catch { kept = undefined; }
  }
  fs.writeFileSync(file + '.tmp', JSON.stringify({ ...(model ? { model } : {}), ...(kept && typeof kept === 'object' ? { hooks: kept } : {}) }), 'utf8');
  fs.renameSync(file + '.tmp', file);
  return file;
}
function shouldPickCodeAgentModel(opts) {
  // model 也来自分支、历史恢复和场景元数据；只有本次操作的明确意图才能打开菜单。
  if (!opts || !require('./codeagent-launch-model').explicitModel(opts)) return false;
  // 自动会话只认 _createSession 按号定下的模型（codeagentAccountModel），调用方带来的模型名和选型标记不认。
  return !codeAgentReadOnly(opts) || opts.codeagentAccountModel === opts.model;
}
// 公司 CodeAgent（1.2615.02.01 真机）收到多份 --mcp-config 时只认最后一份：助理会话的会话工具在前、空 profile 在后，
// 工具整份丢失（2026-10-25 定位）。所以只传一份：空配置去掉；有内容的不止一份时按 Claude 的语义合并（后者同名覆盖）。
// 有文件读不出时原样按多份传入，交给 CLI 报错，不静默丢掉。
function singleCodeAgentMcpConfig(id, paths, hubDataDir) {
  if (paths.length < 2) return paths;
  try {
    const loaded = paths.map(file => ({ file, servers: JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).mcpServers || {} }));
    const filled = loaded.filter(x => Object.keys(x.servers).length);
    if (filled.length <= 1) return [(filled[0] || loaded[loaded.length - 1]).file];
    const dir = path.join(hubDataDir, 'extra-mcp');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `codeagent-launch-${String(id).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
    fs.writeFileSync(file + '.tmp', JSON.stringify({ mcpServers: Object.assign({}, ...filled.map(x => x.servers)) }), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
    return [file];
  } catch (error) {
    console.warn('[codeagent] 合并 MCP 配置失败，按多份传入：', error.message);
    return paths;
  }
}
// 交互式 CodeAgent 的插件由它派生的 serve 子进程启动，serve 只收 --host/--port/--config-dir，接不到 --mcp-config
// （2026-10-26 公司真机 Q-1026-08 第 2–3 轮：--mcp-config 单份两份都 0 个进程；工作目录 .mcp.json 能拉起，且不弹信任询问）。
// 所以 Hub 给的工具（助理的会话工具）再写一份到工作目录的 .mcp.json。只写 Hub 数据目录里的工作目录，
// 不碰用户自己的项目；旁边留标记文件，没有 Hub 工具时只删自己写过的那份。--mcp-config 照传，无头运行仍认它。
// 同目录几个会话不再互相覆盖身份。返回要合进会话环境的变量。
function syncCodeAgentProjectMcp(cwd, hubConfigFile, hubDataDir) {
  return require('./project-mcp-neutral').syncProjectMcp(cwd, hubConfigFile, hubDataDir);
}
function buildCodeAgentPtyLaunch(id, kind, opts, cwd, env, config, auth = null, pool = null) {
  const { normalizeCodeAgentModel, EFFORTS, commandHead } = require('./codeagent-config');
  const hubDataDir = getHubDataDir();
  const { findNativeClaudeHistory } = require('./claude-native-history');
  const historyEnv = { ...env, CLAUDE_CONFIG_DIR: config.configDir };
  const isUuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''));
  const hasHistory = value => isUuid(value) && !!findNativeClaudeHistory(value, { cwd, env: historyEnv });
  if (opts.codeagentPrefixFork?.newSessionId && (opts.forkCCSessionId
      || opts.resumeCCSessionId !== opts.codeagentPrefixFork.newSessionId || !hasHistory(opts.resumeCCSessionId))) {
    throw Object.assign(new Error('截断分支的新会话记录缺失，未恢复源会话'), { code: 'CODEAGENT_PREFIX_HISTORY_MISSING' });
  }
  if (opts.codeagentPrefixFork?.newSessionId && !require('./codeagent-capabilities').filterArgs(['--resume', opts.resumeCCSessionId], require('./codeagent-capabilities').readHelp(config.command)).args.includes('--resume')) {
    throw Object.assign(new Error('当前 CodeAgent 未保留截断分支的恢复参数，未启动会话'), { code: 'CODEAGENT_PREFIX_RESUME_UNSUPPORTED' });
  }
  const bridge = codeAgentReadOnly(opts);
  const visitorRo = require('./teammates/visitor-guard').visitorReadonly(opts);
  // 公司助理例外（2026-10-18）：它的额外配置里只有 Hub 给它的会话工具（core/company-assistant/hub-tools.js），要带上。
  const extraOnly = bridge && opts.purpose === 'company-assistant';
  const mcp = buildClaudeMeetingMcpArgs({ cwd, hubDataDir, mcpConfigFile: (bridge || visitorRo) && !extraOnly ? undefined : opts.mcpConfigFile,
    mcpProfile: (bridge || visitorRo) ? 'none' : (opts.mcpProfile || 'full') });
  const args = ['--disable-update', '--skip-safe-check'];
  if (bridge) args.push('--setting-sources', 'user');
  const pinOptions = { dataDir: hubDataDir, configDir: config.configDir, command: config.command, pool };
  // N3 真机：--settings 在恢复进程时会覆盖终端 /model 的选择，启动前重读该会话最后实际回答。
  if (opts.resumeCCSessionId && !opts.forkCCSessionId && !opts.codeagentPrefixFork && !opts.codeagentModelProvider
    && isUuid(opts.resumeCCSessionId)) {
    const file = findNativeClaudeHistory(opts.resumeCCSessionId, { cwd, env: historyEnv });
    if (file) opts = { ...opts, ...require('./codeagent-resume-model').resumeModelFields({ ...opts, id }, file, pinOptions) };
  }
  // 上次在终端里换成了清单外的模型：这次按所选启动，旁边写明没有沿用（core/session-actual-model.js），答过一轮就撤。
  if (opts.resumeCCSessionId && opts.actualModel?.offList === true) opts = { ...opts, actualModel: { ...opts.actualModel, restarted: true } };
  let pin = require('./session-model-pin').resolveCodeAgentPin(opts, pinOptions);
  // 模型被换掉（自动替代、按终端选择改回等）：原线路是给旧模型的，下面按无线路处理，不拿旧线路配新模型（#2998）。
  if (pin.providerStale) opts = { ...opts, codeagentModelProvider: undefined, codeagentModelProviderLabel: undefined, codeagentModelMenuLabel: undefined };
  const inheritModel = !pin.fixedModel;
  let requestedModel = pin.fixedModel || null;
  // 模型用 --settings 文件指定（见 codeagentLaunchModel）；写法拿不准就不传，照旧由 /model 菜单选。
  let settingsModel = requestedModel && pin.settingsSupported && !opts.codeagentModelProvider ? codeagentLaunchModel(requestedModel, { pool, dataDir: hubDataDir }) : '';
  // 自动会话自管工作区清理（2026-12-02）：真机验证 CodeAgent 带 --setting-sources user 和 --settings 启动时，
  // 工作区 .cac/settings(.local).json 残留的旧模型仍可能盖过启动参数并回写进全局 ~/.cac/settings.json。
  // 启动前先清理 Hub 自管工作区里已不在权限清单内（或与本次 --settings 目标冲突）的局部模型配置，不碰用户项目目录。
  let workspaceSanitizeFailed = false;
  if (bridge && cwd) {
    try {
      const accounts = require('./codeagent-pool');
      const known = pool?.account ? { models: pool.account.models || [], authoritative: !!pool.account.modelsAuthoritative }
        : accounts.accountModels(config.configDir, undefined, accounts.personalModelsFile(hubDataDir));
      const sanitized = require('./codeagent-workspace-settings').sanitizeWorkspaceCac(cwd, {
        dataDir: hubDataDir,
        configDir: config.configDir,
        allowed: known.models || [],
        authoritative: !!known.authoritative,
        targetModel: settingsModel || requestedModel || '',
        removeConflict: !!(settingsModel && !opts.codeagentModelProvider),
        sessionId: id,
      });
      if (sanitized.errors && sanitized.errors.length) {
        workspaceSanitizeFailed = true;
        console.warn(`[codeagent] ${String(id || '').slice(0, 8)} 清理自动工作区模型配置失败：${sanitized.errors.map(e => `${e.file}: ${e.error}`).join('；')}`);
      }
    } catch (error) {
      console.warn('[codeagent] 检查自动工作区模型配置出错：' + error.message);
    }
  }
  let settingsFile = '';
  if (settingsModel) {
    try { settingsFile = writeCodeAgentLaunchSettings(hubDataDir, id, settingsModel); args.push('--settings', settingsFile); }
    catch (error) {
      pin = require('./session-model-pin').resolveCodeAgentPin(opts, { ...pinOptions, failureReason: '会话模型设置文件写入失败', failureCode: 'SETTINGS_WRITE_FAILED' });
      requestedModel = pin.fixedModel || null;
      settingsModel = '';
      console.warn('[codeagent] 写启动设置文件失败，改用 /model 菜单：' + error.message);
    }
  }
  if (EFFORTS.includes(opts.effort)) args.push('--effort', opts.effort);
  // 队友来访会话只读档（规格修订 5）：第二层用 CLI 自带的计划模式（不能写文件、不能执行命令），不读分身或主页的权限档。
  const permissionMode = visitorRo ? require('./teammates/visitor-guard').READONLY_PERMISSION
    : require('./permission-modes').normalize('codeagent', opts.permissionMode) || 'bypassPermissions';
  args.push('--permission-mode', permissionMode);
  if (opts.appendSystemPromptFile) args.push('--append-system-prompt-file', String(opts.appendSystemPromptFile));
  // ~/.cac.json、工作目录 .mcp.json、local 作用域里登记的，只读收集后写一份到 Hub 数据目录交给 --mcp-config，不改成员的配置文件。
  // 用户目录取会话环境（真实启动时由 process.env 来）；环境里没有用户目录（单测夹具）就不扫。
  let memberMcp = null;
  let bridgeTrim = null;
  let bridgeSettings = null;
  let marketMcpNotice = '';
  // 要禁用的 MCP 名字先攒齐，最后合成一个 --disabled-mcp-servers（CLI 只认一个逗号分隔的值）。
  const disabledMcp = [];
  const checkDisabledFlag = () => {
    const cached = require('./codeagent-market-mcp').disableFlagSupport(config.command);
    if (cached !== null) return cached;
    try {
      const spawnOpts = { encoding: 'utf8', windowsHide: true, timeout: 4000, maxBuffer: 1024 * 1024 };
      const r = process.platform === 'win32'
        ? require('child_process').spawnSync(require('./windows-powershell').windowsPowerShellPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', require('./codeagent-config').commandHead(config.command) + ' --help'], spawnOpts)
        : require('child_process').spawnSync(config.command, ['--help'], spawnOpts);
      return !r.error && r.status === 0 && /(?:^|\s)--disabled-mcp-servers(?:[\s=,]|$)/m.test(String(r.stdout || ''));
    } catch { return false; }
  };
  // AI 市场下载、在 Hub 资源页关掉的 MCP：只按 Hub 自己的设置临时注入，不改 CodeAgent 配置文件。
  // 设置读不了：照常按全部开启启动、只记日志（资源页开关行就地写原因）；旧版 CodeAgent 不认禁用参数：照常启动、不另做过滤，提示已关的仍会加载。
  let hubOffMcp = [];
  try {
    const market = require('./codeagent-market-mcp'), loaded = market.loadSettings(hubDataDir);
    const flagSupported = loaded.disabled.length ? checkDisabledFlag() : true;
    hubOffMcp = flagSupported ? loaded.disabled : [];
    // 设置读不了：照常按全部开启启动，只记日志，不再每次启动都推右上角常驻条（2026-12-04 提示盘点 B02）；
    //   资源页的 MCP 开关行会就地显示「读不了」并置灰。旧版 CodeAgent 不认禁用参数（用户关掉的仍会加载）照旧提示。
    if (loaded.error) console.warn('[codeagent] ' + loaded.error + '；这次按全部开启启动。');
    marketMcpNotice = market.launchNotice({ hubOff: loaded.disabled, flagSupported });
  } catch (error) { console.warn('[codeagent] AI 市场 MCP 开关设置读不了（' + error.message + '）；这次按全部开启启动。'); }
  if (marketMcpNotice) console.warn('[codeagent] ' + marketMcpNotice);
  // 分身会话（avatar-agent）与只读队友来访会话（visitorRo）都只读工作目录内的文件，用不到任何 MCP 插件（只读来访守卫也会 100% 拦掉 MCP）：
  // 把本机 ~/.cac.json 与当前账号配置目录 .cac.json 里登记的插件（全局 + 这个目录的）全部禁用，免得每次拉起一串无用插件甚至留下孤儿进程。
  if (opts.purpose === 'avatar-agent' || visitorRo) {
    try {
      const homeDir = env.USERPROFILE || env.HOME || '';
      const norm = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      const cacFiles = [...new Set([homeDir ? path.join(homeDir, '.cac.json') : '', config.configDir ? path.join(config.configDir, '.cac.json') : ''].filter(Boolean))];
      const names = new Set();
      for (const f of cacFiles) {
        try {
          const cac = JSON.parse(fs.readFileSync(f, 'utf8').trimStart());
          const project = cac && cac.projects ? Object.entries(cac.projects).find(([k]) => norm(k) === norm(cwd))?.[1] : null;
          for (const n of [...Object.keys(cac?.mcpServers || {}), ...Object.keys(project?.mcpServers || {})]) {
            if (/^[\w.@-]{1,80}$/.test(n)) names.add(n);
          }
        } catch { /* 该文件不存在或读不了 */ }
      }
      disabledMcp.push(...names);
    } catch { /* 读不到配置：照常启动 */ }
  }
  // 只收一个逗号分隔的值（help：e.g. "foo,bar"）；空格分开时第二个名字被当成提问位置参数，CodeAgent 报 too many arguments 直接退出
  disabledMcp.push(...hubOffMcp);
  if (disabledMcp.length && checkDisabledFlag()) require('./codeagent-market-mcp').mergeDisabledArg(args, disabledMcp);
  const mcpPaths = singleCodeAgentMcpConfig(id, [...(mcp.configPaths || []), ...(memberMcp && memberMcp.file ? [memberMcp.file] : [])], hubDataDir);
  if (mcpPaths.length) args.push('--mcp-config', ...mcpPaths);
  if (mcp.profile !== 'full') args.push('--strict-mcp-config');
  require('./project-mcp-neutral').applyHoisted(env === process.env ? null : env, syncCodeAgentProjectMcp(cwd, (bridge || visitorRo) && !extraOnly ? null : mcpPaths[0], hubDataDir));
  const launchAddDirs = opts.purpose === 'teammate-visitor' ? claudeNativeAddDirs(opts.addDirs, { hubDirs: false })
    : claudeNativeAddDirs(bridgeSettings ? [...claudeNativeAddDirs(opts.addDirs, { hubDirs: opts.purpose !== 'teammate-visitor' }), ...(bridgeSettings.codeRoots || [])] : opts.addDirs);
  for (const dir of launchAddDirs) args.push('--add-dir', dir);
  // 「只允许改工作目录内的文件」（core/workspace-guard.js）：拦截 hook 写进本会话的启动设置文件（Hub 数据目录），
  // 不碰号的配置目录。有模型设置时同一份文件里一起写；没有时单独带一个只含 hook 的 --settings。
  const guard = require('./workspace-guard').settingsOverlay('codeagent', opts, { sessionId: id, cwd, addDirs: launchAddDirs, configDir: config.configDir, env });
  let guardSettings = false;
  try {
    if (settingsFile) writeCodeAgentLaunchSettings(hubDataDir, id, settingsModel, guard ? guard.hooks : null);
    else if (guard) { args.push('--settings', writeCodeAgentLaunchSettings(hubDataDir, id, '', guard.hooks)); guardSettings = true; }
  } catch (error) {
    // 只读来访会话的守卫写不进去就不起会话（规格修订 5：挂不上守卫绝不回落到不设防）。
    if (require('./workspace-guard').visitorReadonly(opts)) throw new Error('只读来访会话的守卫没能写入，不起会话：' + error.message);
    console.warn('[codeagent] 写工作目录限制失败：' + error.message);
  }
  let sessionId = null;
  let identity = [];
  if (opts.forkCCSessionId) {
    // 分支一个从未聊过的源会话就是新开一个（同 Claude 的处理）。
    identity = hasHistory(opts.forkCCSessionId) ? ['--resume', opts.forkCCSessionId, '--fork-session'] : [];
  } else if (opts.resumeCCSessionId && hasHistory(opts.resumeCCSessionId)) {
    sessionId = opts.resumeCCSessionId;
    identity = ['--resume', sessionId];
  } else if (opts.resumeCCSessionId && !isUuid(opts.resumeCCSessionId)) {
    identity = ['--resume', opts.resumeCCSessionId];
  } else if (kind === 'codeagent-resume' || opts.resumePicker) {
    identity = ['--resume'];
  }
  // 其余情况（含「有 id 但没有落盘记录」）都是全新会话：不能用 --continue，它会接上这个目录里最近的别人的对话。
  const quote = value => /^[A-Za-z0-9_.:=\/\\-]+$/.test(String(value)) ? String(value) : quotePowerShellLiteral(value);
  // 老版本（如 1.2605）或新版（如 1.2616.02 去掉 --effort / 调整权限参数）不认的启动参数按 --help 动态适配与过滤；读不到 --help 时原样（core/codeagent-capabilities.js）。
  let launchArgs = [...identity, ...args];
  let droppedFlags = [];
  let permissionAdapted = null;
  try {
    const caps = require('./codeagent-capabilities');
    const help = caps.readHelp(config.command);
    const unsupportedFlags = caps.unsupportedFlagsFor?.(config.command) || null;
    if (typeof caps.adaptPermissionArgs === 'function') {
      ({ args: launchArgs, adapted: permissionAdapted } = caps.adaptPermissionArgs(launchArgs, help, permissionMode, { unsupportedFlags }));
      if (permissionAdapted) console.warn(`[codeagent] ${String(id || '').slice(0, 8)} 权限参数按本机 CLI 能力已适配：${permissionAdapted.from} → ${permissionAdapted.to}`);
    }
    ({ args: launchArgs, dropped: droppedFlags } = caps.filterArgs(launchArgs, help, { unsupportedFlags }));
    if (droppedFlags.length) console.warn(`[codeagent] ${String(id || '').slice(0, 8)} 本机 CodeAgent 不认这些参数，已不传：${droppedFlags.join(' ')}`);
  } catch (error) { console.warn('[codeagent] 参数兼容检查出错，原样启动：' + error.message); launchArgs = [...identity, ...args]; droppedFlags = []; permissionAdapted = null; }
  // 出口闸门（规格修订 5）：首次创建、休眠恢复、原地重拉都走到这里，兼容过滤之后再断言一次只读守卫仍在、能跑、目录合格；不满足就不起进程。
  if (visitorRo) require('./teammates/visitor-guard').assertLaunch({ kind, opts, args: launchArgs, cwd, env, configDir: config.configDir, dataDir: hubDataDir });
  if (opts.codeagentPrefixFork?.newSessionId && launchArgs[launchArgs.indexOf('--resume') + 1] !== opts.codeagentPrefixFork.newSessionId) {
    throw Object.assign(new Error('当前 CodeAgent 未保留截断分支的恢复参数，未启动会话'), { code: 'CODEAGENT_PREFIX_RESUME_UNSUPPORTED' });
  }
  const cmd = ' ' + commandHead(config.command) + ' ' + launchArgs.map(quote).join(' ') + '\r\n';
  // 账号代称（个人 / 号N）：默认模型看护按启动记录找「改写前后启动了哪些会话」（core/codeagent-default-model-guard.js）。
  let account = '个人';
  try {
    const match = require('./codeagent-pool').poolDirMatch(hubDataDir, config.configDir);
    if (match) account = match.id ? require('./codeagent-default-model-guard').accountOf({ codeagentPoolAccount: match.id }, hubDataDir).alias : '号池';
  } catch { /* 只影响日志 */ }
  require('./codeagent-models').appendModelLog(hubDataDir, {
    event: 'launch', session: String(id || '').slice(0, 8), account: account.replace(/\s+/g, ''), kind,
    ...(opts.purpose ? { purpose: opts.purpose } : {}),
    requested: inheritModel ? '(inherit)' : opts.model || '(default)', model: requestedModel || '(inherit)', settings: settingsFile && launchArgs.includes('--settings') ? settingsModel : '-', resume: identity.length ? identity[0] : '',
    ...(bridge ? { settingSources: 'user' } : {}),
    ...(memberMcp ? { memberMcp: memberMcp.names.join(',') || '(none)', ...(memberMcp.error ? { memberMcpError: memberMcp.error } : {}),
    ...(memberMcp.skipped && memberMcp.skipped.length ? { nativeMcpSkipped: memberMcp.skipped.join(',') } : {}) } : {}),
    ...(auth ? { auth: auth.source, inheritedAuthIgnored: auth.ignoredForNewSessions } : {}),
    ...(codeAgentRouteModel(opts) ? { route: codeAgentRouteModel(opts) } : {}),
    ...(permissionAdapted ? { permissionAdapted: `${permissionAdapted.from}->${permissionAdapted.to}` } : {}),
    ...(droppedFlags.length ? { droppedFlags: droppedFlags.join(' ') } : {}),
  });
  // 学习去重要用（core/codeagent-member-mcp.js learnNativeMcp）：这次写进去的、按记录跳过的
  const memberMcpLearn = bridgeTrim || (memberMcp && !memberMcp.error && (memberMcp.file || (memberMcp.skipped && memberMcp.skipped.length)))
    ? { accountDir: config.configDir, command: config.command, written: memberMcp?.file ? memberMcp.servers || {} : {}, skipped: memberMcp?.skippedServers || {}, bridgeTrim } : null;
  // 请求恢复某个对话，但当前配置目录里找不到记录：会按全新会话启动，要让用户知道（A1-06）。
  const resumeHistoryMissing = !!opts.resumeCCSessionId && !opts.forkCCSessionId && isUuid(opts.resumeCCSessionId) && identity.length === 0;
  if (resumeHistoryMissing) console.warn(`[codeagent] ${String(id || '').slice(0, 8)} resume requested for ${String(opts.resumeCCSessionId).slice(0, 8)} but no history found under ${config.configDir}; starting a new conversation`);
  // 恢复一个从没绑定上对话号的会话（hook 没上报或被拒）：只能新开，和「找不到记录」一样要让用户知道（R57 P4）。
  const resumeWithoutIdentity = opts.codeagentResumeNoIdentity === true && !opts.resumeCCSessionId && !opts.forkCCSessionId && identity.length === 0;
  // 诊断（R57）：每次启动记下请求续接的号和实际做法；新开且本该续接的带「异常」，一键反馈只留报错行时也能带上。
  require('./transcript-resume-sync').appendResumeLog(hubDataDir, 'launch', {
    session: String(id || '').slice(0, 8), kind, requested: String(opts.resumeCCSessionId || '').slice(0, 8) || null,
    decision: opts.forkCCSessionId ? 'fork' : identity[0] === '--resume' ? (identity[1] ? 'resume' : 'picker') : 'fresh',
    resumed: identity[0] === '--resume' && identity[1] ? String(identity[1]).slice(0, 8) : null,
    ...(resumeHistoryMissing ? { reason: 'history-missing', note: '续接异常：当前配置目录里找不到这个对话的记录，按新对话启动' } : {}),
    ...(resumeWithoutIdentity ? { reason: 'no-identity', note: '续接异常：这个会话之前没绑定上对话号，按新对话启动' } : {}),
    ...(opts.cwdFellBackFrom ? { cwdFellBack: true } : {}),
  });
  // 要固定的模型就是 CodeAgent 这次启动本来就会用的（配置目录 settings.json 记着的默认）、又没指定线路：不用再开 /model 菜单选同一个。
  // 2026-11-28 黄区 f09d：新会话日志先记「CLI 记着 GLM-5.2-WX-Auto，不开菜单」，随后仍为同一个模型开菜单，撞上启动公告被判未就绪，首句没发出。
  let cliStartsWithIt = false;
  // 模型从账号默认推出来的（用户、组队都没明确指定）可以跳过；明确指定的（助理、用户选的）只在清单未知、没法用 --settings 时跳过，
  // 交给回答后的实际模型核对（main.js observeCodeAgentModel）。2026-11-29 黄区 156：全新数据目录 serve 没按时就绪，
  // PPT 素材助理指定 DeepSeek-V4.1-Flash-1017（CLI 默认 deepseek-v4.1-flash-1017，只差大小写）仍开菜单，冷启动菜单只画出 2 行、
  // 回车后输入框没稳定，两次都失败，首问没发出。清单已知时照旧（--settings 指定，或不在清单里照开菜单）。
  const pinnedFromDefault = !opts.fixedModel && !opts.codeagentUserModel && !opts.codeagentModelPick && !require('./codeagent-launch-model').explicitModel(opts);
  const listUnknown = !settingsModel && !codeagentServeModels({ pool, dataDir: hubDataDir });
  const same = value => !!value && value.toLowerCase() === String(requestedModel).toLowerCase();
  // 明确指定的例外要核「有效配置」（审查 P1）：没有 --settings 时，工作目录 .cac/settings(.local).json 的 model 会盖过账号默认
  // 账号与项目各层写了 model 的，都得是这个模型才跳过。--setting-sources user 也不能当作「不读项目配置」：
  // 2026-11-29 黄区 157 真机，PPT 助理带 --setting-sources user 启动，工作区 .cac/settings.local.json 写 GLM-5.2-WX-Auto，
  // 实际仍由 GLM-5.2-WX 作答（CLI 还往该文件补写了 provider）。所以一律核工作目录两份。
  const effectiveIsIt = () => {
    const files = [path.join(config.configDir, 'settings.json'), path.join(config.configDir, 'settings.local.json'),
      ...(!cwd ? [] : [path.join(cwd, '.cac', 'settings.json'), path.join(cwd, '.cac', 'settings.local.json')])];
    // 读不准就不跳：文件在但读不出、不是 JSON、model 不是字符串，都按「可能另有模型」照开菜单。
    const UNSURE = Symbol('unsure');
    const values = files.map(file => {
      if (!fs.existsSync(file)) return '';
      try { const v = JSON.parse(fs.readFileSync(file, 'utf8').trim() || '{}'); if (!v || typeof v !== 'object' || Array.isArray(v)) return UNSURE; if (v.model === undefined) return ''; return typeof v.model === 'string' ? v.model.trim() || UNSURE : UNSURE; }
      catch { return UNSURE; }
    }).filter(Boolean);
    return values.length > 0 && values.every(value => value !== UNSURE && same(value));
  };
  try {
    const current = require('./codeagent-pool').readSettingsModel(config.configDir);
    const base = !!requestedModel && !opts.codeagentModelProvider && same(current);
    cliStartsWithIt = base && (pinnedFromDefault || (listUnknown && effectiveIsIt()));
  } catch { cliStartsWithIt = false; }
  const hasActiveSettings = !!(settingsFile && launchArgs.includes('--settings')) && !workspaceSanitizeFailed;
  return { cmd, sessionId, ...pin, requiresMenu: !!requestedModel && !hasActiveSettings && !cliStartsWithIt,
    // 只读来访会话：真正把启动命令写进 PTY 的前一刻再过一遍同样的出口闸门（缩小检查与启动之间的时间差）。
    ...(visitorRo ? { visitorRecheck: () => require('./teammates/visitor-guard').assertLaunch({ kind, opts, args: launchArgs, cwd, env, configDir: config.configDir, dataDir: hubDataDir }) } : {}),
    ...(cliStartsWithIt && !hasActiveSettings ? { menuSkippedSameAsCli: true } : {}),
    ...(resumeHistoryMissing ? { resumeHistoryMissing: true } : {}), ...(resumeWithoutIdentity ? { resumeWithoutIdentity: true } : {}), ...(marketMcpNotice ? { marketMcpNotice } : {}), model: requestedModel,
    // 按 bypass 档启动：第一次用这个档的配置目录会弹「Bypass Permissions mode」确认框，启动后自动选 Yes（见 _createSession）。
    bypassLaunch: permissionMode === 'bypassPermissions'
      && (launchArgs.includes('--permission-mode') || launchArgs.includes('--dangerously-skip-permissions') || launchArgs.includes('--yolo')),
    settingsModel: hasActiveSettings ? settingsModel : '', ...(memberMcpLearn ? { memberMcpLearn } : {}),
    // 老版本 CodeAgent 不认 --permission-mode 时参数被去掉，会话按 CodeAgent 自己的配置跑：用户选了非默认档要告诉他。
    ...(permissionMode !== 'bypassPermissions' && droppedFlags.includes('--permission-mode') ? { permissionModeDropped: permissionMode } : {}),
    ...(guard ? { workspaceGuard: (settingsFile || guardSettings) && launchArgs.includes('--settings') ? 'on' : 'dropped' } : {}) };
}

// 共享 serve（卡片会话）要禁用的 MCP（任务 D，2026-12-11）：资源页关掉的（与终端分支同一份 Hub 设置），卡片也关。
// 不按 MCP 档位：CodeAgent 没有档位选项，会话记录里的 mcpProfile 是旧默认值的副作用，按它禁会让唤醒、恢复的会话静默少插件。
// 资源页没关任何 → 空表，serve 启动命令不变。设置读不了：照常全开启动、只记日志（同终端）。
function codeAgentServeDisabledMcp({ dataDir }) {
  try {
    const market = require('./codeagent-market-mcp');
    const loaded = market.loadSettings(dataDir);
    if (loaded.error) console.warn('[codeagent-serve] ' + loaded.error + '；这次按全部开启启动。');
    return market.serveDisabledMcp(loaded.disabled);
  } catch (error) {
    console.warn('[codeagent-serve] AI 市场 MCP 开关设置读不了（' + error.message + '）；这次按全部开启启动。');
    return [];
  }
}

// 个人共享后台（精简、标准卡片）的取用入口：建会话（createCodeAgentServeDriver）与启动中心预热（core/codeagent-serve-prewarm.js）共用，
// 两边算出同一份禁用名单、同一个登记名，预热起的后台才会被正式会话复用（2026-12-15 审查 P1：预热曾只用资源页名单、绕过工具按需网关）。
// 返回 { disabledMcp, acquire }：acquire() 才真正取后台（叠加设置文件在取的那一刻写），算名单本身不起进程。
// mcpFilter=false（远程、卡片成员）：禁用名单为空，与原来一样。
//   分身镜像本来就不带 MCP，也不叠加；分身退回共享 serve 时照常带这份名单。
// - 精简「不加载外接工具」（2026-12-13 产品负责人定，启动中心「外接工具」一行）：这类会话借一台禁用了全部 MCP（白名单 read-KIA 除外）的共享后台；
//   名单与资源页关掉的合在一起，名单不同的后台不混用（codeagent-serve-host 按禁用名单分份）。
// - 共享 serve 叠加 PowerPoint 拦截（permissions.deny，core/powerpoint-guard.js）：serve 下终端那条 hook 不执行，靠它补。
// - cardHome（2026-12-14 方案 A）：精简、标准的共享后台用独立配置目录，会话记录单独放，CodeAgent 每条命令不再扫全部历史（core/codeagent-card-home.js）。
// - 工具按需（2026-12-13）：精简、标准两档的个人共享后台经 MCP 网关按需起工具进程，同账号会话共用、闲置自动收（core/codeagent-lazy-mcp.js）；
//   不适用（关了开关、没登记 stdio MCP、读不懂 .cac.json）时就是原来的共享后台。原生档不经这里。
// acquireHost / acquireLazyMcpHost 只给预热单测换替身；默认在取用那一刻才查模块（单测改模块导出照样生效）。
function personalSharedServe({ opts = {}, config, env, dataDir, mcpFilter = true,
  acquireHost = options => require('./codeagent-serve-host').acquireHost(options),
  acquireLazyMcpHost = options => require('./codeagent-lazy-mcp').acquireLazyMcpHost(options) }) {
  const toolsOff = mcpFilter && require('./codeagent-tools-off').normalizeTools(opts.codeagentTools) === 'none';
  const disabledMcp = !mcpFilter ? [] : require('./codeagent-market-mcp').serveDisabledMcp([...codeAgentServeDisabledMcp({ dataDir }),
    ...(toolsOff ? require('./codeagent-tools-off').toolsOffList({ realHome: env.USERPROFILE || env.HOME || require('os').homedir(), configDir: config.configDir }) : [])]);
  // 叠加设置：PowerPoint 拦截，受限电脑上再加往我方服务器的上传拦截（core/serve-guard-settings.js，2026-12-17）；带上传拦截时不许去掉设置硬起。
  const settings = () => require('./serve-guard-settings').sharedServeSettings(dataDir, { env });
  // 上传拦截设置没写成（failed）：不走工具按需网关，普通后台带 startBlocker 起不来 → 会话按「serve 起不来」改走终端（审查 P0-3）。
  const plain = () => { const s = settings(); return acquireHost({ command: config.command, configDir: config.configDir, configDirEnv: config.configDirEnv, cwd: config.configDir, env,
    disabledMcp, cardHome: true, dataDir, settingsFile: s.file, settingsOptional: !s.required, ...(s.failed ? { startBlocker: s.failed } : {}) }); };
  const acquire = () => { const s = settings(); return s.failed ? plain() : acquireLazyMcpHost({ config, env, dataDir, disabledMcp,
    settingsFile: s.file, settingsOptional: !s.required, shared: plain }); };
  return { disabledMcp, acquire };
}

// CodeAgent ACP 试点的会话对象：账号和模型沿用 PTY 启动算好的结果，只是不再常驻终端。
function createCodeAgentServeDriver({ id, opts, cwd, env, config, launch, ptyModule, dataDir, freshLaunch, permissionGate = null, identityTaken = null, beforeSend = null }) {
  const serve = require('./codeagent-serve');
  // 先算好终端环境再取 serve：取到之后到 try 之前抛错会让专用 serve 的引用计数漏掉、永不关闭。
  const terminalEnv = serve.serveEnv(env, { configDirEnv: config.configDirEnv, configDir: config.configDir });
  // 远程会话（SSH 试点）：serve 跑在服务器上，经 ssh 转发口接入；每个会话一台主机，关会话即断开。卡片和后台终端照常复用。
  // 卡片成员（有成员守卫）：每成员一个 serve，带本成员身份变量与 deny 叠加设置（core/member-card-serve.js）。
  const remote = opts.codeagentRemote || null;
  const bridgeCard = false, assistantCard = false, bridgeSession = null;
  // 个人共享后台（禁用名单、工具按需网关、独立配置目录、PowerPoint 拦截）统一由 personalSharedServe 定，预热走同一个入口（审查 P1）。
  // 远程、卡片成员不带禁用名单（与原来一样，它们也不借共享后台）。
  const { acquire: sharedHost } = personalSharedServe({ opts, config, env, dataDir, mcpFilter: !remote && !permissionGate });
  // 只有个人共享卡能延后借用后台。专用卡的账号、镜像及权限沿用各自的创建路径。
  const prepareOnInput = freshLaunch && opts.prepareOnInput === true && !opts.nativeRuntime && !opts.autonomous &&
    !remote && !permissionGate && !bridgeSession && !require('./avatar-card-serve').isAvatarCard('codeagent', opts);
  const host = remote ? require('./codeagent-remote-host').createRemoteHost({ ...remote, env })
    : permissionGate ? require('./member-card-serve').acquireMemberCardHost({ sid: id, config, env, dataDir, readOnly: opts.memberReadOnly === true,
      cwd, addDirs: [...(opts.addDirs || []), ...(Array.isArray(opts.memberMcpRoots) ? opts.memberMcpRoots : [])], fullMcp: opts.memberMcpScope === 'full' })
    // 分身（2026-12-11）：每账号一个不带 MCP 的镜像 serve（core/avatar-card-serve.js），镜像建不成退回共享 serve。
    : require('./avatar-card-serve').isAvatarCard('codeagent', opts) ? require('./avatar-card-serve').acquireAvatarCardHost({ config, env, dataDir, shared: sharedHost }).host
    : sharedHost();
  let systemPrompt = '';
  try { if (opts.appendSystemPromptFile) systemPrompt = fs.readFileSync(opts.appendSystemPromptFile, 'utf8'); }
  catch (error) { console.warn('[codeagent-serve] 读取 Hub 规则失败：' + error.message); }
  // 共享 serve 的命令子进程拿不到本会话的 Hub 身份（serveEnv 会清掉）：系统提示告诉 AI 会话号，hub-team / hub 命令带上它发认领请求，
  // Hub 按发起进程血缘核对（scripts/hub-identity.js、main/team/serve-claim.js）。远程会话的命令跑在服务器上、连不到本机 Hub，不加。
  // 卡片成员（专用 serve）自带本成员的身份变量，不需要也不该收到「没有身份变量」的说明（终审 4 建议）。
  if (!remote && !permissionGate && /^[\w-]{4,80}$/.test(String(id || ''))) systemPrompt += require('../scripts/hub-identity').promptSection(id);
  const autoNoChoice = bridgeSession || remote || permissionGate ? '' : require('./auto-dispatch-rules').noChoiceReasonFor(opts.purpose);
  const head = /^[A-Za-z0-9_.-]+$/.test(config.command) ? config.command : `"${path.normalize(String(config.command).replace(/"/g, ''))}"`;
  const quote = value => (/^[A-Za-z0-9_.:\\/=-]+$/.test(value) ? value : `"${String(value).replace(/"/g, '')}"`);
  try { return new (require('./codeagent-serve-session').CodeAgentServeSession)({
    id, kind: 'codeagent', cwd: remote ? remote.dir : cwd, ...(remote ? { localCwd: cwd } : {}), host, model: launch.fixedModel || launch.model || opts.codeagentRouteModel || opts.model || '', provider: String(opts.codeagentModelProvider || '').split('/')[0],
    // 远程会话：模型清单在服务器那台的账号里，本机账号的默认模型不一定有；不指定，按远端 CodeAgent 自己的默认。
    ...(remote ? { model: '', provider: '' } : {}),
    // 组队、群聊的卡片成员：本成员专用 serve 上用「每步确认」，每次工具请求由 Hub 成员守卫在进程内作答（permissionGate，core/member-card-gate.js）。
    // 卡片成员：serve 照常发权限请求，由 Hub 守卫自动批准（红线除外）——「全部权限」在这里实现；显式选了计划档的沿用计划（复审四 P0-1 / P2-3）。
    permissionMode: permissionGate ? (require('./permission-modes').normalize('codeagent', opts.permissionMode) === 'plan' ? 'plan' : 'default')
      : require('./permission-modes').normalize('codeagent', opts.permissionMode) || 'bypassPermissions',
    ...(permissionGate ? { permissionGate } : {}),
    // 卡片成员：deny 自检落定前不发消息、不判工具（AG 复审 P1-1：此前没透传，发消息前等自检实际没生效）。
    ...(permissionGate && typeof beforeSend === 'function' ? { beforeSend } : {}),
    // 纯群聊成员（不是组队成员）：群里没有负责人，被守卫拦下时只把原因交给模型，不挂「等负责人放行」、不补发一轮（审查 P1-3）。
    ...(permissionGate && opts.meetingId && !opts.hubTeamMember ? { guardNoLeader: true } : {}),
    // 其余自动派活会话（论坛摘要、分身、团队委托等）走普通卡片时：CodeAgent 发来的选择题同样直接拒，不挂在没人看的卡片上
    // （终端方式由 ask-gate hook 拒，口径同 core/auto-dispatch-rules.js applySessionEnv；2026-12-17）。
    ...(autoNoChoice ? { noChoiceReason: autoNoChoice } : {}),
    // 会议伴侣的理解 / 问答会话（core/company-assistant/meeting.js）：附图不按主模型名单拦，见 codeagent-serve-session.js imageModel。
    ...(opts.meetingLane && !remote ? { meetingLane: String(opts.meetingLane) } : {}),
    // 没带思考档的建会话路径（快捷新建、恢复等）：精简档按低档（2026-12-13 产品负责人定），其余沿用后台默认。
    title: opts.title || '', systemPrompt, profileId: 'codeagent-serve',
    // 卡片改绑新编号前核对：这个编号没被 Hub 里另一个开着的会话占着（core/codeagent-serve-client.js candidateTaken）。
    ...(typeof identityTaken === 'function' ? { identityTaken } : {}),
    effort: opts.effort || require('./session-creation-defaults').taskModeEffort('codeagent', require('./task-mode').modeFor({ ...opts, kind: 'codeagent' })),
    resumeId: opts.resumeCCSessionId || opts.acpSid || undefined,
    prepareOnInput, ...(prepareOnInput ? { acquireSharedHost: sharedHost } : {}),
    prefetchProvider: !remote && !permissionGate && !!require('./task-mode').modeFor({ ...opts, kind: 'codeagent' }),
    restoredRuntime: opts.nativeRuntime, storeDir: path.join(dataDir, 'acp-history'), logDir: path.join(dataDir, 'logs'), launch: { env: terminalEnv },
    liteParity: require('./codeagent-lite-parity').normalizeLiteParity(getConfig().liteParity),
    terminalConfigDir: config.configDir,
    spawnTerminal: ({ args, cols, rows, cwd: terminalCwd }) => require('./pty-host').spawnPty(ptyModule, 'cmd.exe',
      `/d /s /c "call ${head} ${args.map(quote).join(' ')}"`, { name: 'xterm-256color', cols, rows, cwd: terminalCwd, env: terminalEnv, useConpty: true, conptyInheritCursor: false }),
  }); } catch (error) { host.release(); throw error; }
}

// 会话记录里的 Claude MCP 档位（resume / relaunch 按它重建）。
// 2026-12-06：群聊成员（带 meetingId 的 Claude）没指定档位时实际按 full 启动（启动处 `opts.mcpProfile || 'full'`），
// 记录也写 full，重启、恢复后不再从 full 变成 none。其他没传档位的会话保持原来的落盘行为（normalize 缺省）。
// C16（2026-12-11）：CodeAgent 终端启动没传档位时也按 full（buildCodeAgentPtyLaunch 的 `opts.mcpProfile || 'full'`），
// 只读类（codeAgentReadOnly 的用途、来访只读）实际按 none；此前落盘落回 Claude 缺省 none，休眠唤醒、重启恢复后变成不带插件。
// 2026-12-10（包2#3）：启动处没传档位的兜底也改用本函数——其他没传档位的会话按 none 启动，与落盘一致（以前启动按 full、落盘按 none）。
function recordedClaudeMcpProfile(kind, opts = {}) {
  const base = String(kind || '').replace(/-resume$/, '');
  if (isCodeAgentKind(base)) { // 与 buildCodeAgentPtyLaunch 同序：只读类一律 none（显式传了别的也按 none 启动），其次才看显式档位
    if (codeAgentReadOnly(opts) || require('./teammates/visitor-guard').visitorReadonly(opts)) return 'none';
    if (!opts.mcpProfile) return 'full';
  }
  const groupMemberDefault = !opts.mcpProfile && opts.meetingId && base === 'claude' ? 'full' : undefined;
  return normalizeClaudeMcpProfile(opts.mcpProfile || groupMemberDefault);
}

// 原地重拉 CodeAgent：旧版误落盘的 none 按 full 重建，并把会话记录改回 full（C16 r2 自愈）。
function carriedCodeAgentMcp(s) {
  const info = s && s.info;
  if (!info) return undefined;
  const carried = require('./claude-mcp-profile.js').carriedMcpProfile(info.kind || 'codeagent', info);
  if (info.mcpProfile && carried === undefined) info.mcpProfile = recordedClaudeMcpProfile(info.kind || 'codeagent', { ...info, mcpProfile: undefined });
  return carried;
}

// 恢复 Claude 原生会话（带 resumeCCSessionId、没传档位）时找 Hub 记下的档位：先看同一个 Hub 会话、再看开着的会话、最后扫落盘的会话记录。
// 找不到或记录里没有档位返回 null（调用方按 none 兜底）。群聊成员不走这里（它有自己的 full 口径）。
function recordedResumeMcpProfile(kind, opts = {}, id = '', liveSessions = null, store = require('./session-store')) {
  const base = String(kind || '').replace(/-resume$/, '');
  if (base !== 'claude' || opts.mcpProfile || opts.meetingId) return null;
  const cc = String(opts.resumeCCSessionId || '');
  if (!cc) return null;
  const pick = data => {
    const value = data && (data.info?.mcpProfile ?? data.mcpProfile);
    return value && require('./claude-mcp-profile').CLAUDE_MCP_PROFILES.has(String(value)) ? String(value) : null;
  };
  const matches = data => !!data && String(data.info?.ccSessionId ?? data.ccSessionId ?? '') === cc;
  try {
    if (id) { const own = store.loadSessionFile(id); if (matches(own)) return pick(own); }
    for (const live of liveSessions?.values?.() || []) if (matches(live)) return pick(live);
    for (const hubId of store.listSessionFiles()) {
      const data = store.loadSessionFile(hubId);
      if (matches(data)) return pick(data);
    }
  } catch { /* 读不到记录按没有记录处理 */ }
  return null;
}

// 恢复已有会话时找 Hub 记下的 Hub 小工具勾选（包2 第二版）：同一个 Hub 会话 → 开着的会话 → Claude 按 ccSessionId 扫落盘记录。
// 记录在但没有这一项（改前建的老会话）返回 'legacy'＝沿用改前「按条件全挂」；没有记录返回 null（新建会话）。
function recordedHubTools(kind, opts = {}, id = '', liveSessions = null, store = require('./session-store')) {
  const pick = data => { const info = data && (data.info || data); return Array.isArray(info?.hubTools) ? info.hubTools : 'legacy'; };
  try {
    if (id) {
      const live = liveSessions?.get?.(id);
      if (live) return pick(live);
      const own = store.loadSessionFile(id);
      if (own) return pick(own);
    }
    const cc = String(opts.resumeCCSessionId || '');
    // CodeAgent 历史弹窗恢复也只带 resumeCCSessionId、不带旧 id（复审#4）：和 Claude 一样按 ccSessionId 找记录。
    const base = String(kind || '').replace(/-resume$/, '');
    if (!cc || (base !== 'claude' && !isCodeAgentKind(base))) return null;
    const matches = data => !!data && String(data.info?.ccSessionId ?? data.ccSessionId ?? '') === cc;
    for (const live of liveSessions?.values?.() || []) if (matches(live)) return pick(live);
    for (const hubId of store.listSessionFiles()) { const data = store.loadSessionFile(hubId); if (matches(data)) return pick(data); }
  } catch { /* 读不到记录按新建处理 */ }
  return null;
}

// 这次 CodeAgent 会话会不会走共享 serve（卡片视图）：与 _createSession 里 isCodeAgentServe 的判定一致（远程会话由 resolveRemote 再定）。
function codeAgentServeLaunch(kind, opts = {}) {
  try {
    const runMode = require('./codeagent-run-mode');
    if (!runMode.usesServeRuntime(kind, opts)) return false;
    return !String(kind || '').endsWith('-resume') || !!opts.resumeCCSessionId || !!opts.codeagentRemote;
  } catch { return false; }
}

function codexNativePermission(kind, opts = {}) {
  const mode = (opts.autonomous === true || opts.meetingId ? null : require('./permission-modes').normalize(kind, opts.permissionMode)) || 'bypassPermissions';
  return require('./permission-modes').codexPermissionArgs(mode);
}

function codeAgentPermissionDroppedMessage(mode) {
  const label = require('./permission-modes').MODES[mode]?.label || mode;
  return `本机 CodeAgent 版本较旧，不认启动参数 --permission-mode，所选「${label}」没有生效，会话按 CodeAgent 自己的设置运行。可在会话里按 Shift+Tab 切换模式，或升级 CodeAgent。`;
}

// 只记录、写一行日志，不结束任何进程；这一会话里已经起的重复由膨胀回收兜底。失败只影响学习，不影响会话。
const NATIVE_MCP_LEARN_DELAY_MS = 75_000;
let nativeMcpInspector = null;
// 进程枚举在这台电脑上拿不到结果（黄区 3/3 返回空输出）时，本次 Hub 运行不再为每个会话白跑一次 PowerShell：
// 去重已改为启动前静态判定（core/codeagent-member-mcp.js staticNative），学习只剩辅助诊断和纠错（veto）。
let nativeMcpLearnBroken = '';
function scheduleNativeMcpLearn(manager, id, rootPid, learn, delayMs = NATIVE_MCP_LEARN_DELAY_MS) {
  return null;
}

// DSH 卡片试点：同线路、同模型的会话共用一个 ACP 进程（core/dsh-card-host.js）。
// 群聊卡片成员（2026-12-06）：每人一个宿主进程（单独的池、单独的反代 Key）——
// 一个成员的进程出事不连累其他成员的在途回答；反代按 Key 粘号限流，各成员分到不同的号；并带增量帧旁路，整段返回前卡片也有字。
function createDshCardDriver({ id, kind, opts, cwd, env, scope, hubTeamEnv }) {
  const hosts = require('./dsh-card-host');
  const group = !!opts.meetingId && opts.groupChatMember === true;
  // 共享进程按「家目录作用域 + 当前权限档」分池：作用域（对话历史目录）建会话时定下、终身不变；
  // 改了权限档再重启时，换到带新权限档启动的进程，历史目录不变（权限档是进程启动参数 DSH_PERMISSION_MODE）。完全放开的池名与以前相同。
  // 与启动环境的口径一致：自动会话（autonomous）不按所选权限档（acp-profiles dshPermission）。
  const permission = hosts.hostPermissionKey(opts.autonomous === true ? null : opts.permissionMode);
  const dataDir = getHubDataDir();
  const assistantSessionId = opts.assistantMcpServers ? id : '';
  const skillEnv = getConfig().companyCli && getConfig().unifiedTools !== false ? env : null;
  const selection = require('./dsh-cli-profile').cardSelection(getConfig(),env);
  const host = group ? hosts.acquireDshCardHost(hosts.groupChatHostScope(scope) + permission, { dataDir, assistantSessionId, skillEnv, runtimeKey:selection.key, capacity: 1, tagFor: index => `dshcard-${scope}-g${permission ? permission.slice(-1) : ''}${index}` })
    : hosts.acquireDshCardHost(scope + permission, { dataDir, assistantSessionId, skillEnv, runtimeKey:selection.key, commandSessionId: hubTeamEnv ? id : '',
      tagFor: index => `dshcard-${scope}-${permission ? permission.slice(-1) : ''}${index}` });
  try {
    const tap = group ? path.join(dataDir, 'acp', 'card-' + scope, `stream-${host.tag.replace(/[^\w.-]/g, '_')}.jsonl`) : null;
    const built = require('./dsh-cli-profile').buildDshCliOptions(kind, { ...opts, id, cwd, hubTeamEnv: group ? undefined : hubTeamEnv,
      dshCardAcp: true, dshCardScope: scope, dshCardKeyTag: host.tag,
      ...(tap ? { dshStreamTap: tap } : {}) }, getConfig(), dataDir, env, selection);
    host.setLaunch({ ...built.launch, cwd: built.home });
    // 原生 ACP 没有「权限模式」配置项；和终端方式一样的完全权限，由 permissionPolicy=bypass 逐次确认工具请求。
    return new (require('./dsh-card-session').DshCardSession)({ ...built, defaultMode: null, host, terminalLog: opts.dshTerminalLog || undefined,
      ...(group ? { liveTap: true } : {}) });
  } catch (error) { host.release(); throw error; }
}

// 公司版 Claude 直连自有接口（2026-12-07）：
// - 后台小模型（起标题、子任务）也用选定的模型：否则 Claude Code 裸发 claude-haiku-* 给自有网关，被拒后指数退避重试，拖慢整轮；
// - 关掉遥测、自动更新、报错上报、实验特性等外网流量（自有网关不认，内网里只会超时）；
// - 直连接口：把接口主机加进 NO_PROXY / no_proxy，直连不经外网代理（保留会话里的 HTTP(S)_PROXY 供 Bash 子进程 pip/npm/git 上外网）。
// 用户自己在环境里预设了的模型变量不覆盖。
function applyCompanyOwnApiEnv(sessionEnv, cv, chosen) {
  if (chosen) {
    for (const key of ['ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) if (!sessionEnv[key]) sessionEnv[key] = chosen;
  }
  Object.assign(sessionEnv, {
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  });
  if (cv.CLAUDE_API_BASE_URL) {
    let origin = '';
    try { origin = new URL(cv.CLAUDE_API_BASE_URL).origin; } catch { origin = ''; }
    require('./company-model-proxy').applyOwnEndpointNoProxy(sessionEnv, { origin });
  }
}

function applyClaudeSessionEnv(sessionEnv, cv, launch = {}) {
  if (cv.COMPANY_CLI && cv.CLAUDE_BACKEND === 'proxy') {
    // 公司模型：经本机反代用 CodeAgent 账号（core/company-model-proxy.js），会话 Key 带会话标识以便粘号，并同步本会话思考档。
    // 上游是 API 网关（部门 API key）时，会话 Key 带网关标记，反代转给网关（2026-11-19）。
    require('./company-model-proxy').applyClaudeEnv(sessionEnv, { dataDir: getHubDataDir(), sessionId: launch.sessionId, model: launch.model || cv.CLAUDE_API_MODEL, account: launch.companyProxyAccount,
      gateway: cv.CLAUDE_UPSTREAM === 'gateway', gatewayId: launch.companyGatewayId || '', effort: launch.effort || '', contextWindowOverride: launch.contextWindowOverride });
    return 'proxy';
  }
  Object.assign(sessionEnv, require('./claude-connection-settings').contextEnv(launch.contextWindowOverride));
  if (cv.COMPANY_CLI) {
    // Empty fields belong to the installed CLI. In particular, do not delete
    // its existing login environment or synthesize an endpoint/model.
    if (cv.CLAUDE_API_BASE_URL) sessionEnv.ANTHROPIC_BASE_URL = cv.CLAUDE_API_BASE_URL;
    // 一个接口多个模型时，用启动中心选的那个（R45-3 审查 P2-1），没选才用接口的默认模型。
    if (launch.model || cv.CLAUDE_API_MODEL) sessionEnv.ANTHROPIC_MODEL = modelForWindow(launch.model || cv.CLAUDE_API_MODEL, launch.contextWindowOverride);
    if (cv.CLAUDE_API_KEY) {
      sessionEnv.ANTHROPIC_AUTH_TOKEN = cv.CLAUDE_API_KEY;
      for (const key of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_SESSION_ACCESS_TOKEN']) delete sessionEnv[key];
    }
    if (cv.CLAUDE_API_BASE_URL || cv.CLAUDE_API_KEY) applyCompanyOwnApiEnv(sessionEnv, cv, launch.model || cv.CLAUDE_API_MODEL);
    return cv.CLAUDE_BACKEND;
  }
  if (isClaudeApiBackend(cv)) {
    // Custom Claude-compatible endpoints must be reached directly. Do not
    // inherit Clash/VPS proxy env, which can cut long-running API streams.
    clearProxyEnv(sessionEnv);
    if (cv.CLAUDE_API_BASE_URL) {
      sessionEnv.ANTHROPIC_BASE_URL = cv.CLAUDE_API_BASE_URL;
    } else {
      delete sessionEnv.ANTHROPIC_BASE_URL;
    }
    sessionEnv.ANTHROPIC_AUTH_TOKEN = cv.CLAUDE_API_KEY;
    delete sessionEnv.CLAUDE_CODE_OAUTH_TOKEN;
    delete sessionEnv.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR;
    delete sessionEnv.CLAUDE_CODE_SESSION_ACCESS_TOKEN;
    sessionEnv.CLAUDE_CODE_ATTRIBUTION_HEADER = '0';
    sessionEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    sessionEnv.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = '1';
    // Claude.ai account connectors cannot authenticate while an API token is
    // active. Disable that connector source explicitly so Claude Code does not
    // emit the expected-but-noisy auth-precedence warning on every Fable start.
    sessionEnv.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
    delete sessionEnv.ANTHROPIC_API_BASE_URL;
    delete sessionEnv.ANTHROPIC_API_KEY;
    delete sessionEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL;
    delete sessionEnv.ANTHROPIC_MODEL;
    return 'api';
  }

  // Subscription OAuth (Claude Max): strip custom-endpoint env vars that would
  // otherwise route Claude Code to cc-switch / CCR, then use the configured
  // local proxy chain for claude.ai/Anthropic.
  delete sessionEnv.ANTHROPIC_BASE_URL;
  delete sessionEnv.ANTHROPIC_API_BASE_URL;
  delete sessionEnv.ANTHROPIC_AUTH_TOKEN;
  delete sessionEnv.ANTHROPIC_API_KEY;
  delete sessionEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL;
  delete sessionEnv.ANTHROPIC_MODEL;
  applyProxyEnv(sessionEnv, cv.CLAUDE_PROXY);
  return 'subscription';
}

function resolveClaudeLaunchModel(cv, requestedModel, gatewayId = '') {
  if (cv.COMPANY_CLI && cv.CLAUDE_BACKEND === 'proxy') return require('./company-model-proxy').launchModel(requestedModel || cv.CLAUDE_API_MODEL,
    { gateway: cv.CLAUDE_UPSTREAM === 'gateway', dataDir: getHubDataDir(), gatewayId });
  if (cv.COMPANY_CLI) return requestedModel || cv.CLAUDE_API_MODEL || '';
  // The meeting creator always submits the subscription default model even
  // when the user never touched its model picker. Treat that value as an
  // implicit default so switching the global backend really does make Fable
  // the default for both 1:1 and group-chat Claude sessions. A genuinely
  // different per-session selection still wins.
  if (isClaudeApiBackend(cv) && cv.CLAUDE_API_MODEL
      && (!requestedModel || requestedModel === DEFAULT_MODEL_BY_KIND.claude)) {
    return cv.CLAUDE_API_MODEL;
  }
  if (requestedModel) return requestedModel;
  return DEFAULT_MODEL_BY_KIND.claude;
}

function toClaudeProjectKey(projectDir) {
  return path.resolve(projectDir || os.homedir()).replace(/\\/g, '/');
}

function ensureClaudeBypassAndTrust(claudeDir, projectDir) {
  if (!claudeDir) return;
  try {
    fs.mkdirSync(claudeDir, { recursive: true });

    const settingsPath = path.join(claudeDir, 'settings.json');
    let settings = {};
    try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch {}
    if (settings.permissionMode !== 'bypassPermissions') {
      settings.permissionMode = 'bypassPermissions';
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
    }

    const statePath = path.join(claudeDir, '.claude.json');
    let state = {};
    try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch {}
    if (!state || typeof state !== 'object' || Array.isArray(state)) state = {};
    if (!state.projects || typeof state.projects !== 'object' || Array.isArray(state.projects)) {
      state.projects = {};
    }

    // 顶级 state：跳过 BypassPermissions 全屏警告菜单 + onboarding。
    // 缺这些字段时 claude CLI 首次启动会弹 "WARNING: Bypass Permissions mode" 全屏菜单
    // 要求按 2+Enter 通过 — conpty alt-screen 下方向键模拟不靠谱，普通用户体感"卡住"。
    // 字段名参考主 ~/.claude.json（生产 Claude 长期 accept 后的实际状态）。
    state.bypassPermissionsModeAccepted = true;
    state.skipDangerousModePermissionPrompt = true;
    state.hasCompletedOnboarding = true;

    const projectKey = toClaudeProjectKey(projectDir);
    const existing = state.projects[projectKey] && typeof state.projects[projectKey] === 'object'
      ? state.projects[projectKey]
      : {};
    state.projects[projectKey] = {
      allowedTools: Array.isArray(existing.allowedTools) ? existing.allowedTools : [],
      mcpContextUris: Array.isArray(existing.mcpContextUris) ? existing.mcpContextUris : [],
      mcpServers: existing.mcpServers && typeof existing.mcpServers === 'object' ? existing.mcpServers : {},
      enabledMcpjsonServers: Array.isArray(existing.enabledMcpjsonServers) ? existing.enabledMcpjsonServers : [],
      disabledMcpjsonServers: Array.isArray(existing.disabledMcpjsonServers) ? existing.disabledMcpjsonServers : [],
      ...existing,
      hasTrustDialogAccepted: true,
      hasCompletedProjectOnboarding: true,
    };
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.warn('[hub] failed to pretrust Claude config:', err.message);
  }
}

// 无人值守会话（联赛、内置助手等 autonomous）启动时用 `--settings <path>` 关掉下列插件，
// 免得自动跑批被插件里的流程带偏。只覆盖 enabledPlugins，不动账号目录里的其他设置。
// 群聊成员不在此列（2026-12-29 起）：用户装了、开了哪些插件，群聊里就能用哪些，Hub 不替他关。
const _AUTONOMOUS_DISABLE_PLUGINS = {
  'hookify@claude-plugins-official': false,
  'code-review@claude-plugins-official': false,
  'security-guidance@claude-plugins-official': false,
  'commit-commands@claude-plugins-official': false,
  'pyright-lsp@claude-plugins-official': false,
  'feature-dev@claude-plugins-official': false,
  'claude-md-management@claude-plugins-official': false,
  'skill-creator@claude-plugins-official': false,
  'frontend-design@claude-plugins-official': false,
  'codex@openai-codex': false,
  'superpowers@claude-plugins-official': false,
  'harness@harness-marketplace': false,
  'differential-review@trailofbits-skills': false,
  'property-based-testing@trailofbits-skills': false,
  'supply-chain-risk-auditor@trailofbits-skills': false,
  'sharp-edges@trailofbits-skills': false,
  'variant-analysis@trailofbits-skills': false,
  'modern-python@trailofbits-skills': false,
  'second-opinion@trailofbits-skills': false,
  'git-cleanup@trailofbits-skills': false,
  'gh-cli@trailofbits-skills': false,
  'context7@context7': false,
  'ui-ux-pro-max@ui-ux-pro-max-skill': false,
};

function ensureAutonomousPluginSettings(hubDataDir) {
  const fp = path.join(hubDataDir, 'autonomous-claude-settings.json');
  const content = JSON.stringify({ enabledPlugins: _AUTONOMOUS_DISABLE_PLUGINS }, null, 2);
  try {
    let cur = '';
    try { cur = fs.readFileSync(fp, 'utf8'); } catch {}
    if (cur !== content) {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, content, 'utf8');
    }
  } catch (err) {
    console.warn('[hub] failed to write autonomous plugin settings:', err.message);
  }
  return fp;
}

function buildAutonomousPluginFlags(enabled) {
  if (!enabled) return '';
  const settingsPath = ensureAutonomousPluginSettings(getHubDataDir());
  // settings 路径含反斜杠 — Claude CLI 在 PowerShell 下接受双反斜杠转义
  const escaped = settingsPath.replace(/\\/g, '\\\\');
  // 这里只管插件。MCP 是否 strict 由每位成员自己的
  // mcpProfile 决定，不能再在这里无条件覆盖用户在创建弹窗里的选择。
  return ` --settings "${escaped}"`;
}

function buildClaudeMeetingMcpArgs({
  mcpConfigFile,
  mcpProfile,
  cwd,
  hubDataDir,
  homeDir,
  fsModule,
  failClosed = false,
} = {}) {
  const profile = normalizeClaudeMcpProfile(mcpProfile);
  const mandatoryFiles = typeof mcpConfigFile === 'string' && mcpConfigFile
    ? [mcpConfigFile]
    : [];
  const quoteConfig = value => `"${String(value).replace(/\\/g, '\\\\')}"`;

  // Full = 继承全部用户 MCP。research/群聊通信配置仍以额外 config 合并进去，
  // 但不加 strict，否则所谓 Full 实际会把全局 MCP 全部挡掉。
  if (profile === 'full') {
    const webPlan = buildClaudeMcpProfileArgs({ mcpProfile:profile, cwd, hubDataDir, homeDir, ...(fsModule ? { fsModule } : {}) });
    if (webPlan.configPath) mandatoryFiles.push(webPlan.configPath);
    return {
      args: mandatoryFiles.length ? ` --mcp-config ${mandatoryFiles.map(quoteConfig).join(' ')}` : '',
      profile,
      keptServers: [],
      configPaths: mandatoryFiles,
    };
  }

  const profilePlan = buildClaudeMcpProfileArgs({
    mcpProfile: profile,
    cwd,
    hubDataDir,
    homeDir,
    ...(fsModule ? { fsModule } : {}),
  });
  // 生成过滤配置失败时沿用 buildClaudeMcpProfileArgs 的 fail-open 语义：宁可 Full，
  // 也不能只剩群聊 MCP 却静默丢掉用户工具。
  // 例外：部门 API key 的功能会话（failClosed）必须只挂自己的工具，写不出空配置就不启动，不退回全量继承用户 MCP。
  if (!profilePlan.configPath && failClosed) {
    throw Object.assign(new Error('没能写出受控 MCP 配置，部门 API key 会话未启动（不会改用全量加载用户 MCP）；请检查 Hub 数据目录磁盘空间与权限后重试。'), { code: 'GATEWAY_MCP_CONFIG_FAILED', notSent: true });
  }
  if (!profilePlan.configPath) {
    return {
      args: mandatoryFiles.length ? ` --mcp-config ${mandatoryFiles.map(quoteConfig).join(' ')}` : '',
      profile: 'full',
      keptServers: [],
      configPaths: mandatoryFiles,
    };
  }
  const configPaths = [...mandatoryFiles, profilePlan.configPath];
  return {
    args: ` --mcp-config ${configPaths.map(quoteConfig).join(' ')} --strict-mcp-config`,
    profile,
    keptServers: profilePlan.keptServers,
    configPaths,
  };
}

// dismissCodexUpdatePrompt — 阻止 codex CLI 启动时弹 "Update available! X -> Y" 提示。
//
// 历史 bug：codex 在 alt-screen TUI 弹 update prompt 阻塞主循环，AI 群聊发 prompt 时
// 字符进 update 选择菜单 → codex 选 "1.Update now" 自动跑 npm install -g → 升级完
// codex 自退、PowerShell 接管 PTY → Hub 的 prompt 被 PowerShell 当命令执行 + 解析失败。
//
// 修：写 dismissed_version = latest_version 到 codex 的 version.json，让 prompt 静默。
//
// 默认对订阅模式 ~/.codex/version.json；API 模式（isolated CODEX_HOME）必须显式传
// configDir 指向 <hubDataDir>/codex-api-profile，否则 dismiss 写到错误位置不生效。
function dismissCodexUpdatePrompt(homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(), configDir = null) {
  // 用户自己的 CODEX_HOME 不写：启动参数已带 check_for_update_on_startup=false。
  if (!require('./codex-user-config-guard').isHubOwnedCodexHome(configDir, getHubDataDir())) return false;
  const versionPath = configDir
    ? path.join(configDir, 'version.json')
    : path.join(homeDir, '.codex', 'version.json');
  try {
    let state = {};
    try { state = JSON.parse(fs.readFileSync(versionPath, 'utf8')); } catch {}
    if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
    if (!state.latest_version || state.dismissed_version === state.latest_version) return false;

    state.dismissed_version = state.latest_version;
    fs.mkdirSync(path.dirname(versionPath), { recursive: true });
    fs.writeFileSync(versionPath, JSON.stringify(state), 'utf8');
    console.log(`[hub] dismissed Codex update prompt for ${state.latest_version} at ${versionPath}`);
    return true;
  } catch (err) {
    console.warn('[hub] failed to dismiss Codex update prompt:', err.message);
    return false;
  }
}

// dismissCodexRateLimitDialog — 阻止 codex CLI 启动后弹 rate-limit / model-switch
// dialog（"Press enter to confirm or esc to go back" / "never show again"）。
//
// 历史 bug（2026-05-05 maintainer 实测确认）：codex 启动后某些条件（rate-limit 接近 / 模型
//   配额计数）会弹一个 TUI dialog 拦住 alt-screen 输入。Hub 主路径 sendToPty 的字符
//   写到 dialog 而不是输入框 → \r 被 dialog 当确认按钮 → prompt 留输入框未提交 →
//   用户看到"输入框卡 prompt"现象，需手动点 [📤 发送]。
//
// 修：写 hide_rate_limit_model_nudge = true 到 config.toml 的 [notice] 段，永久关闭
//   该 dialog（OpenAI 官方 opt-out 机制，见 developers.openai.com/codex/config-reference）。
//
// 行为：幂等。若 key 已是 true 直接返回 false（无需写盘）。文件不存在则创建。
//   有 [notice] section 时在 section 内追加 key；没有时文件末尾追加完整 section。
//
// 默认对订阅模式 ~/.codex/config.toml；API 模式（isolated CODEX_HOME）必须显式传
//   configDir，否则 dismiss 写到错误位置不生效（同 dismissCodexUpdatePrompt 约定）。
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function ensureTomlSectionKey(content, sectionName, key, value) {
  const src = String(content || '');
  const desiredLine = `${key} = ${value}`;
  // 只用 [ \t]，不用 \s：\s 会跨行吞掉换行，替换后把键粘到上一行（2026-11-12 同事 Codex 配置被写坏）。
  const headerRe = new RegExp(`^[ \\t]*\\[[ \\t]*${escapeRegExp(sectionName)}[ \\t]*\\][ \\t]*(?:#.*)?$`, 'im');
  const headerMatch = src.match(headerRe);
  // 节已用点号键或内联表定义时，再追加 [节名] 会重复定义；这种写法不动，交给启动参数 -c。
  if (!headerMatch && new RegExp(`^[ \\t]*${escapeRegExp(sectionName)}[ \\t]*[.=]`, 'im').test(src)) {
    return { content: src, changed: false };
  }

  if (!headerMatch) {
    const sep = src ? (src.endsWith('\n') ? '\n' : '\n\n') : '';
    return {
      content: src + sep + `[${sectionName}]\n${desiredLine}\n`,
      changed: true,
    };
  }

  const sectionStart = headerMatch.index + headerMatch[0].length;
  const tail = src.slice(sectionStart);
  const nextHeaderMatch = tail.match(/\n[ \t]*\[[^\]]+\][ \t]*(?:#.*)?$/m);
  const sectionEnd = nextHeaderMatch ? sectionStart + nextHeaderMatch.index : src.length;
  const section = src.slice(sectionStart, sectionEnd);
  const desiredRe = new RegExp(`^[ \\t]*${escapeRegExp(key)}[ \\t]*=[ \\t]*${escapeRegExp(value)}[ \\t]*$`, 'im');
  if (desiredRe.test(section)) {
    return { content: src, changed: false };
  }

  const keyRe = new RegExp(`^[ \\t]*${escapeRegExp(key)}[ \\t]*=.*$`, 'im');
  if (keyRe.test(section)) {
    const nextSection = section.replace(keyRe, desiredLine);
    return {
      content: src.slice(0, sectionStart) + nextSection + src.slice(sectionEnd),
      changed: true,
    };
  }

  return {
    content: src.slice(0, sectionStart) + `\n${desiredLine}` + src.slice(sectionStart),
    changed: true,
  };
}

function dismissCodexRateLimitDialog(homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(), configDir = null) {
  const configPath = configDir
    ? path.join(configDir, 'config.toml')
    : path.join(homeDir, '.codex', 'config.toml');
  const guard = require('./codex-user-config-guard');
  if (!guard.isHubOwnedCodexHome(configDir, getHubDataDir())) {
    // 用户自己的 Codex 配置不再改写，这几项设置走启动参数 -c；只把 Hub 旧版本写坏的形状修回来。
    guard.repairUserCodexConfigFile(configPath);
    return false;
  }
  try {
    let content = '';
    try { content = fs.readFileSync(configPath, 'utf8'); } catch { /* 文件不存在 → 视作空 */ }

    // 幂等：key 已存在且为 true → 跳过写盘
    let newContent = content;
    // 已有 [notice] section（任意大小写 / 前后空格）→ 在 section 头之后插入 key
    const noticeMatch = content.match(/^\s*\[notice\]\s*$/m);
    if (noticeMatch && !/^\s*hide_rate_limit_model_nudge\s*=\s*true\b/m.test(content)) {
      const insertPos = noticeMatch.index + noticeMatch[0].length;
      newContent = content.slice(0, insertPos) + '\nhide_rate_limit_model_nudge = true' + content.slice(insertPos);
    } else if (!noticeMatch && !/^\s*hide_rate_limit_model_nudge\s*=\s*true\b/m.test(content)) {
      // 没 [notice] → 文件末尾追加完整 section
      const sep = (content && !content.endsWith('\n')) ? '\n' : '';
      newContent = content + sep + '\n[notice]\nhide_rate_limit_model_nudge = true\n';
    }

    const requiredKeys = [
      ['notice', 'hide_rate_limit_model_nudge', 'true'],
      ['notice', 'hide_full_access_warning', 'true'],
      ['windows', 'sandbox', '"unelevated"'],
    ];
    let changed = false;
    for (const [section, key, value] of requiredKeys) {
      const next = ensureTomlSectionKey(newContent, section, key, value);
      newContent = next.content;
      changed = changed || next.changed;
    }
    if (!changed) return false;

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, newContent, 'utf8');
    console.log(`[hub] ensured Codex silent full-access config at ${configPath}`);
    return true;
  } catch (err) {
    console.warn('[hub] failed to ensure Codex silent full-access config:', err.message);
    return false;
  }
}

function tomlString(value) {
  return JSON.stringify(String(value || ''));
}

function tomlArray(values) {
  return '[' + (Array.isArray(values) ? values : []).map(tomlString).join(', ') + ']';
}

function getCodexApiHome() {
  return path.join(getHubDataDir(), 'codex-api-profile');
}

function ensureCodexApiProfile(cv, projectDir, contextWindowOverride) {
  const baseUrl = cv.CODEX_API_BASE_URL || (cv.COMPANY_CLI ? '' : 'https://api.openai.com/v1');
  return require('./codex-api-home').writeCodexApiHome(cv.CODEX_API_HOME || getCodexApiHome(), {
    provider: cv.CODEX_API_PROVIDER || 'openai-api', baseUrl, contextWindowOverride,
    model: cv.CODEX_API_MODEL || (cv.COMPANY_CLI ? '' : DEFAULT_MODEL_BY_KIND.codex),
    apiKey: cv.CODEX_API_KEY || '', wireApi: cv.CODEX_API_WIRE_API || 'responses', projectDir,
    requiresAuth: !!(cv.CODEX_API_KEY || !cv.COMPANY_CLI), reasoningEffort: cv.COMPANY_CLI ? require('./session-creation-defaults').COMPANY_API_DEFAULT_EFFORT : CODEX_REASONING_EFFORT,
    // 自有接口 / API 账号：写模型目录，卡片里可切该账号的全部模型与思考档（官方 OpenAI Key 沿用 Codex 自带目录）。
    ...(cv.COMPANY_CLI ? { modelList: Array.isArray(cv.CODEX_API_MODEL_LIST) ? cv.CODEX_API_MODEL_LIST : [] } : {}),
  });
}

function isCodexApiBackend(cv) {
  return cv.CODEX_BACKEND === 'api' && !!(cv.COMPANY_CLI ? cv.CODEX_API_BASE_URL : cv.CODEX_API_KEY);
}

function resolveCodexLaunchModel(cv, requestedModel, gatewayId = '') {
  if (cv.COMPANY_CLI && cv.CODEX_BACKEND === 'proxy') return require('./company-model-proxy').launchModel(requestedModel || cv.CODEX_API_MODEL,
    { gateway: cv.CODEX_UPSTREAM === 'gateway', dataDir: getHubDataDir(), gatewayId });
  if (cv.COMPANY_CLI) return require('./company-api-config').optionalText(requestedModel || cv.CODEX_API_MODEL, '模型名称');
  return normalizeCodexSessionModel(requestedModel || resolveDefaultCodexModel(cv));
}

function resolveDefaultCodexModel(cv) {
  return isCodexApiBackend(cv) && cv.CODEX_API_MODEL
    ? cv.CODEX_API_MODEL
    : DEFAULT_MODEL_BY_KIND.codex;
}

function expandHomePath(p) {
  const raw = String(p || '').trim();
  if (!raw) return '';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

function resolveCodexSubscriptionProfile(cv, requestedId) {
  const profiles = Array.isArray(cv.CODEX_SUBSCRIPTION_PROFILES) ? cv.CODEX_SUBSCRIPTION_PROFILES : [];
  const fallback = profiles.find(p => p && p.id === 'default') || { id: 'default', label: '主账号', home: '' };
  const wanted = String(requestedId || cv.CODEX_SUBSCRIPTION_PROFILE || fallback.id || 'default').trim();
  const selected = profiles.find(p => p && p.id === wanted) || fallback;
  const home = expandHomePath(selected.home);
  return {
    id: selected.id || 'default',
    label: selected.label || selected.id || 'Codex',
    home: home ? path.resolve(home) : '',
  };
}

// 订阅模式 codex CLI 0.125.0 对未 trust 的 cwd 启动时会弹
// "Do you trust the contents of this directory? 1.Yes 2.No" 阻塞 TUI 主循环，
// 永远不写 ~/.codex/sessions/.../rollout-*.jsonl → CodexTap _bound 永远空。
// 修：spawn 前幂等追加 [projects.'<cwd>'] trust_level = "trusted" 到主 config.toml。
function ensureCodexCwdTrusted(projectDir, configDir = null) {
  if (!projectDir) return;
  try {
    const codexHome = configDir || path.join(os.homedir(), '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const cfgPath = path.join(codexHome, 'config.toml');
    const projectKey = path.resolve(projectDir);
    // Codex CLI 0.137-0.144 normalizes Windows cwd to lower-case before the
    // trust lookup. Store one normalized key instead of appending both cases.
    const trustKey = projectKey.toLowerCase();
    let cfg = '';
    try { cfg = fs.readFileSync(cfgPath, 'utf8'); } catch {}
    const existingKeys = Array.from(cfg.matchAll(/^\[projects\.'([^']+)'\]\s*$/gm), match => match[1]);
    if (existingKeys.includes(trustKey)) return;
    const append = (cfg && !cfg.endsWith('\n') ? '\n' : '')
      + `\n[projects.'${trustKey}']\ntrust_level = "trusted"\n`;
    fs.appendFileSync(cfgPath, append, 'utf8');
  } catch (err) {
    console.warn('[hub] failed to pretrust codex cwd:', err.message);
  }
}

// These servers are room-scoped. Never leave a persistent copy in the user's
// global Codex config: an ordinary Codex session must not discover room tools.
// xresearch_knowledge is a legacy standalone registration removed during launch.
const CODEX_MANAGED_MCP_NAMES = ['ai-team', 'arena_research', 'xresearch_knowledge'];

function listCodexMcpServerNames(configDir) {
  try {
    const codexHome = configDir || path.join(os.homedir(), '.codex');
    const cfg = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    const names = new Set();
    for (const line of cfg.split(/\r?\n/)) {
      const match = line.trim().match(/^\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.|\])/);
      const name = match && (match[1] || match[2] || match[3]);
      if (name && /^[A-Za-z0-9_-]+$/.test(name)) names.add(name);
    }
    return [...names];
  } catch {
    return [];
  }
}

function normalizeCodexMcpProfile(value) {
  const normalized = String(value || 'lean').trim().toLowerCase();
  return CODEX_MCP_PROFILES.has(normalized) ? normalized : 'lean';
}

function resolveCodexMcpProfile(kind, value) {
  // 2026-08-29 起 deepseek 也跟着默认 none（原来是 lean）。用户要求新建会话一律
  // 不加载 MCP —— lean 会让「无线工作区自动放行」把 wireless-sim 拉回来，等于没关。
  const fallback = 'none';
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  return CODEX_MCP_PROFILES.has(normalized) ? normalized : fallback;
}

function resolveCodexSpeedTier(kind, value) {
  const fallback = String(kind || '').replace(/-resume$/, '') === 'deepseek' ? 'inherit' : 'fast';
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  return CODEX_SPEED_TIERS.has(normalized) ? normalized : fallback;
}

function isPathInside(candidate, root) {
  if (!candidate || !root) return false;
  const resolvedCandidate = path.resolve(String(candidate)).toLowerCase();
  const resolvedRoot = path.resolve(String(root)).toLowerCase();
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(resolvedRoot + path.sep);
}

function isWirelessWorkspace(cwd) {
  const wirelessRoot = process.env.AI_HUB_WIRELESS_ROOT || '';
  return isPathInside(cwd, wirelessRoot);
}

// None disables every configured server, including workspace and room-scoped
// entries. Other profiles retain the existing selective behavior.
function buildCodexMcpIsolationArgs(configDir, options = {}) {
  const names = listCodexMcpServerNames(configDir);
  const allowed = new Set((options.allowedNames || [])
    .map(name => String(name || '').trim())
    .filter(Boolean));

  const profile = normalizeCodexMcpProfile(options.mcpProfile);
  if (profile === 'full') return '';
  if (profile === 'none') allowed.clear();
  if (profile === 'browser') allowed.add('playwright');
  if (profile !== 'none' && (profile === 'wireless' || isWirelessWorkspace(options.cwd))) {
    // 只写 superwireless 是个空转 bug：用户 ~/.codex/config.toml 里这个 server
    // 实际叫 wireless-sim，于是 wireless 档把唯一想留的那个也禁掉了。两个名字都放行。
    WIRELESS_MCP_NAMES.forEach(name => allowed.add(name));
  }
  return names
    .filter(name => !allowed.has(name))
    .map(name => ` -c 'mcp_servers.${name}.enabled=false'`)
    .join('');
}

function buildCodexGroupMcpIsolationArgs(configDir, meetingId, allowedNames = CODEX_MANAGED_MCP_NAMES) {
  if (!meetingId) return '';
  return buildCodexMcpIsolationArgs(configDir, { meetingId, allowedNames });
}

function getSessionResumeIdentity(info) {
  const identity = nativeSessionIdentity(info);
  return identity ? identity.value : null;
}

const SUSPEND_EXIT_WATCHDOG_MS = 20_000;
// Lite 这一轮卡住（结果不明、断线）时，这些用户亲手发起的收会话放行（审查 P1-2）；自动路径不在其中。
const LITE_USER_RELEASE_REASONS = new Set(['user-suspend', 'user-close', 'restart']);

function supportsRecoverableSuspend(info) {
  return supportsRecoverableSession(info);
}

function buildCodexEphemeralMcpArgs(entries) {
  const out = [];
  const seen = new Set();
  const literal = (value) => `'${String(value == null ? '' : value).replace(/'/g, "''")}'`;
  const literalArray = (values) => `[${(Array.isArray(values) ? values : []).map(literal).join(', ')}]`;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const name = String(entry && entry.name || '').trim();
    if (!/^[A-Za-z0-9_-]+$/.test(name) || seen.has(name)) continue;
    seen.add(name);
    // Codex is launched through PowerShell's npm shim. Outer double quotes +
    // TOML literal strings survive both parsing layers; JSON-style arrays do
    // not and are silently interpreted as a scalar string.
    const add = (expression) => {
      const escaped = String(expression).replace(/`/g, '``').replace(/\$/g, '`$').replace(/"/g, '`"');
      out.push(` -c "${escaped}"`);
    };
    add(`mcp_servers.${name}.command=${literal(entry.command || '')}`);
    add(`mcp_servers.${name}.args=${literalArray(entry.args || [])}`);
    const env = entry.env && typeof entry.env === 'object' ? entry.env : {};
    for (const key of Object.keys(env).sort()) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      add(`mcp_servers.${name}.env.${key}=${literal(env[key])}`);
    }
    for (const [tool, policy] of require('./codex-mcp-tool-policy').toolPolicyEntries(entry)) {
      for (const [key, value] of Object.entries(policy)) add(`mcp_servers.${name}.tools.${tool}.${key}=${typeof value === 'number' ? value : literal(value)}`);
    }
  }
  return out.join('');
}

function stripCodexMcpEntries(cfg, names) {
  const managed = new Set((names || []).map(name => String(name || '').trim()).filter(Boolean));
  if (managed.size === 0 || !cfg) return cfg || '';
  const lines = cfg.split(/\r?\n/);
  const kept = [];
  let skipping = false;
  for (const line of lines) {
    const section = line.trim().match(/^\[([^\]]+)\]$/);
    if (section) {
      const name = section[1].match(/^mcp_servers\.([^.]+)(?:\.|$)/)?.[1] || '';
      skipping = managed.has(name);
    }
    if (!skipping) kept.push(line);
  }
  return kept.join('\n').replace(/\s+$/u, '');
}

function ensureCodexMcpEntries(configDir, entries, managedNames = []) {
  const safeEntries = Array.isArray(entries) ? entries : [];
  if (safeEntries.length === 0 && (!Array.isArray(managedNames) || managedNames.length === 0)) return;
  try {
    const codexHome = configDir || path.join(os.homedir(), '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const cfgPath = path.join(codexHome, 'config.toml');
    let cfg = '';
    try { cfg = fs.readFileSync(cfgPath, 'utf8'); } catch {}
    cfg = stripCodexMcpEntries(cfg, managedNames);

    for (const entry of safeEntries) {
      const name = String(entry && entry.name || '').trim();
      if (!/^[A-Za-z0-9_-]+$/.test(name)) continue;
      cfg = stripCodexMcpEntries(cfg, [name]);

      const env = entry.env && typeof entry.env === 'object' ? entry.env : {};
      const block = [
        '',
        `[mcp_servers.${name}]`,
        `command = ${tomlString(entry.command || '')}`,
        `args = ${tomlArray(entry.args || [])}`,
      ];
      const envKeys = Object.keys(env).sort();
      if (envKeys.length > 0) {
        block.push('', `[mcp_servers.${name}.env]`);
        for (const key of envKeys) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
          block.push(`${key} = ${tomlString(env[key])}`);
        }
      }
      for (const [tool, policy] of require('./codex-mcp-tool-policy').toolPolicyEntries(entry)) {
        block.push('', `[mcp_servers.${name}.tools.${tool}]`);
        for (const [key, value] of Object.entries(policy)) block.push(`${key} = ${typeof value === 'number' ? value : tomlString(value)}`);
      }
      cfg += (cfg ? '\n' : '') + block.join('\n') + '\n';
    }
    fs.writeFileSync(cfgPath, cfg, 'utf8');
  } catch (err) {
    console.warn('[hub] failed to configure Codex MCP entries:', err.message);
  }
}

function buildNativeCodexOptions(info, opts, env) {
  const home = env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const profile = info.mcpProfile;
  const sharedConfig = require('./agent-user-context').codexSharedConfig(env,getHubDataDir());
  const configuredNames = [...new Set([...listCodexMcpServerNames(home),...Object.keys(sharedConfig.mcp_servers||{})])];
  const allowed = new Set(profile === 'full' ? configuredNames.filter(name=>!CODEX_MANAGED_MCP_NAMES.includes(name)) : []);
  if (profile === 'browser') allowed.add('playwright');
  if (profile !== 'none' && (profile === 'wireless' || isWirelessWorkspace(info.cwd))) {
    WIRELESS_MCP_NAMES.forEach(name => allowed.add(name));
  }
  const entries = [...(profile === 'none' ? [] : require('./web-roundtable/integration').entries(opts.codexMcpEntries, profile, getHubDataDir())),
    ...(Array.isArray(opts.codexPinnedMcpEntries) ? opts.codexPinnedMcpEntries : [])];
  entries.forEach(entry => allowed.add(entry.name));
  const config = {...sharedConfig};
  if (require('./chatgpt-web-models').isChatgptWebModel(info.currentModel?.id)) {
    const web = require('./chatgpt-web-integration').requireWebTools(info.currentModel.id);
    config.model_provider = 'openai';
    config.openai_base_url = `http://127.0.0.1:${web.port}/v1`;
  }
  // Even a disabled MCP table must contain a valid transport in Codex. Never
  // synthesize incomplete tables for room servers absent from this profile.
  for (const name of new Set([...configuredNames, ...entries.map(entry=>entry.name)])) {
    config['mcp_servers.' + name + '.enabled'] = allowed.has(name);
  }
  for (const entry of entries) {
    if (!/^[A-Za-z0-9_-]+$/.test(entry.name)) throw new Error('Codex MCP 名称无效');
    config['mcp_servers.' + entry.name + '.command'] = entry.command;
    config['mcp_servers.' + entry.name + '.args'] = entry.args || [];
    for (const [key,value] of Object.entries(entry.env || {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Codex MCP 环境字段无效');
      config['mcp_servers.' + entry.name + '.env.' + key] = String(value);
    }
    for (const [tool, policy] of require('./codex-mcp-tool-policy').toolPolicyEntries(entry)) {
      for (const [key, value] of Object.entries(policy)) config['mcp_servers.' + entry.name + '.tools.' + tool + '.' + key] = value;
    }
  }
  const tier = info.codexSpeedTier;
  if (tier !== 'inherit') {
    // Keep the native server capable of honoring per-turn speed changes.
    // The service tier below controls billing; false here silently drops Fast.
    config['features.fast_mode'] = true;
    config.service_tier = tier === 'standard' ? 'default' : tier;
  }
  const threadConfig = { project_root_markers:['.git','.vibe-root'],
    model_reasoning_effort:normalizeCodexEffort(info.effort),
    'windows.sandbox':'unelevated', 'notice.hide_full_access_warning':true };
  if (info.contextMax) threadConfig.model_context_window = info.contextMax;
  if (contextWindows.valid(info.contextWindowOverride)) config.model_context_window = info.contextWindowOverride;
  if (opts.codexInstructionFile) threadConfig.model_instructions_file = opts.codexInstructionFile;
  // 显式的审批/沙箱（老会话落盘值、内部调用）优先；否则按启动中心为 Codex 选的权限模式（同 PTY 路径）。
  const nativePermission = codexNativePermission(info && info.kind, opts);
  const approvalPolicy = opts.approvalPolicy || nativePermission.approval;
  const sandbox = opts.sandbox || nativePermission.sandbox;
  const modelId = info.currentModel?.id || undefined;
  return {
    mcpProfile:profile,
    unifiedMcpContext:getConfig().companyCli && getConfig().unifiedTools!==false &&
      require('./unified-mcp').codexEligible(opts,approvalPolicy,sandbox) && !configuredNames.includes('hubtools') ?
      {dataDir:getHubDataDir(),existing:[...allowed].map(name=>({name})),sourceRoots:require('./unified-mcp').sourceRoots(),
        explicitFull:opts.permissionMode==='bypassPermissions'} : null,
    processArgs:Object.entries(config).flatMap(([key,value]) => ['-c',key+'='+require('./agent-user-context').codexTomlValue(value)]),
    // 公司版本机配置线路没选模型时 currentModel 为空：不传 model，沿用 Codex 自己 config.toml 的默认模型，启动后由 bound 回填。
    threadParams:{cwd:info.cwd,...(modelId ? {model:modelId} : {}),approvalPolicy,sandbox,config:threadConfig},
    turnParams:{...(modelId ? {model:modelId} : {}),effort:normalizeCodexEffort(info.effort),
      ...(tier && tier !== 'inherit' ? {serviceTier:tier === 'standard' ? 'default' : tier} : {})},
    resumeId:(opts.useResume || info.kind === 'codex-resume') ? opts.codexSid : null,
    resumePath:opts.resumeTranscriptPath || null,
    forkId:opts.codexForkSid || null,
    picker:!opts.lazyStart && !opts.codexSid && (info.kind === 'codex-resume' || opts.codexResumePicker),
    resumeLatest:!opts.lazyStart && opts.useResume && !opts.codexSid,
  };
}

function sharedCodexRuntimeEnabled() { return false; }

class SessionManager extends EventEmitter {
  async _syncCodexAccount(driver,info) {
    if (!driver.options.resolveAccount || driver.closed) return null;
    if (driver.accountSyncRequest) return driver.accountSyncRequest;
    driver.accountSyncRequest = driver.enqueueSend(intent=>driver.followGlobalAccount(intent));
    try {
      await driver.accountSyncRequest;
      const target=driver.options.resolveAccount();
      return {sessionId:info.id,profile:driver.options.accountId,pending:target.id!==driver.options.accountId};
    } finally { driver.accountSyncRequest=null; }
  }
  async syncCodexAccounts() {
    if (require('./codex-global-account').currentConfig().codexAccountSwitchScope === 'launch') return [];
    const entries=[...this.sessions.values()].filter(s=>s.pty?.options?.resolveAccount && !s.pty.closed);
    return Promise.all(entries.map(async ({pty,info})=>{
      try { return await this._syncCodexAccount(pty,info); }
      catch(error){pty.emit('action-error','账号切换未完成：'+error.message);return {sessionId:info.id,error:error.message};}
    }));
  }
  sessions = new Map();
  focusedSessionId = null;
  focusedAt = 0;

  getFocusedSessionState() {
    return { id: this.focusedSessionId || null, focusedAt: this.focusedSessionId ? Number(this.focusedAt) || 0 : 0 };
  }
  claudeCounter = 0;
  resumeCounter = 0;
  psCounter = 0;
  _outputSeq = 0;
  _lastWrite = null;
  _managedLaunchAudit = [];
  _isShuttingDown = false;
  _shutdownDrainPromise = null;
  _shutdownExitWaiters = new Map();
  _shutdownDrainedSessions = new Map();
  _ptyTerminationRequests = new WeakSet();
  _ptyTerminationOwners = new WeakMap();
  // Windows 分层 Job Object 第 1 层（2026-11-23 P2，core/win32-job-qos.js）：PTY 对象 → 这一代会话的盒子 key。
  _ptyJobKeys = new WeakMap();
  _shutdownTimedOutPtys = new WeakSet();

  // Injected by main: the chosen hook HTTP port + per-launch auth token.
  hookPort = null;
  hookToken = null;
  teamTokenFor = null;
  hubCliCommand = null;

  // DSH 组队成员的身份（R58b）：DSH 启动时会清掉继承来的 Hub 变量（core/acp-profiles.js），组队成员要跑 hub-team 交回执，
  // 只给它单独补回这几项；数据目录一并给，成员按说明书找 hub-team 命令时不会落到别的目录。
  _hubTeamEnv(id) {
    const env = {};
    this._applyHubSessionEnv(env, id);
    env.CLAUDE_HUB_DATA_DIR = process.env.CLAUDE_HUB_DATA_DIR || getHubDataDir();
    return env;
  }

  // 卡片成员（组队、群聊的 CodeAgent 成员，每人一个 serve，core/member-card-serve.js；开关见 core/codeagent-run-mode.js memberCardOpts）：
  // 工具权限请求交给 main 注入的成员守卫（memberCardChecker → main/team/member-guard.js checkCard）；没接上时拒（P1-1）。
  memberCardChecker = null;
  _memberCardGate(id, opts = {}) {
    const meetingId = opts.meetingId || null;
    const readOnly = opts.memberReadOnly === true;
    const wg = require('./workspace-guard');
    // 终端方式 hook 的本地判定在卡片下照样做：勾了「只允许改工作目录内的文件」时的目录限制、PowerPoint 防关（core/member-card-gate.js）。
    const roots = opts.workspaceGuard === true ? wg.allowedRoots({ cwd: opts.cwd, addDirs: opts.addDirs || [], configDir: opts.codeagentConfigDir || '', meetingId }) : [];
    return async (request = {}) => {
      const { raw, ...rest } = request;
      // deny 自检（core/member-card-selfcheck.js）有结论之前，所有发来权限请求的工具都先等着（AG P1-1③：读类也等）；
      // 结论不是「生效」时一律按出错拒（guardError：这名成员随后改回终端）。
      if (!rest.audit) {
        const why = await this._memberCardSelfcheckSettled(id);
        if (why) return { decision: 'deny', reason: why, guardError: true };
      }
      const local = await require('./member-card-gate').runLocalHook({ toolName: rest.toolName, raw, roots, cwd: rest.cwd || opts.cwd || '', scriptPath: wg.scriptPath() });
      if (local.decision === 'deny') return local;
      // 上传限制：终端方式靠 upload-guard hook，卡片下 serve 不跑 hook，在这里同步补上（core/member-card-gate.js uploadDeny，复审 P0-1）。
      const upload = require('./member-card-gate').uploadDeny({ toolName: rest.toolName, toolInput: rest.toolInput, raw, restricted: this.uploadRestrictedOverride });
      if (upload) return upload;
      // external_directory 的位置散在 serve 元数据的多个字段里（patterns、filepath、parentDir…）：全部收齐放进 toolInput.paths，
      // 成员守卫逐个判、任一不放行就拒（复审三 P1-1：之前只取第一个，已有安全 filepath 时还跳过了 patterns）。
      if (/^external[_ ]?directory$/i.test(String(rest.toolName || ''))) {
        const r = raw && typeof raw === 'object' ? raw : {};
        const ti = rest.toolInput && typeof rest.toolInput === 'object' ? rest.toolInput : {};
        const paths = [...new Set([].concat(ti.paths || [], ti.file_path || [], ti.path || [], r.patterns || [], r.filepath || [], r.filePath || [], r.file_path || [], r.path || [],
          r.directory || [], r.parentDir || [], r.parent_dir || []).filter(v => typeof v === 'string' && v.trim()))];
        rest.toolInput = { ...ti, paths };
      }
      // 成员守卫没接上（main 还没注入）：卡片方式下一律拒并改回终端（P1-1）。
      if (typeof this.memberCardChecker !== 'function') return { decision: 'deny', reason: '成员守卫还没接上，这一步先不放行；这名成员会改用终端方式继续。', guardError: true };
      return await this.memberCardChecker({ ...rest, sessionId: id, ...(meetingId ? { meetingId } : {}), ...(readOnly ? { readOnly: true } : {}) });
    };
  }

  // 等这名卡片成员的 deny 自检落定（最多 180 秒）：生效返回空串，其余返回原因。没在自检就直接空串。
  async _memberCardSelfcheckSettled(id) {
    const wait = this.memberCardSelfcheckWait?.get(id);
    if (!wait) return '';
    let timer = null;
    const verdict = await Promise.race([wait, new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 180_000); timer.unref?.(); })])
      .finally(() => clearTimeout(timer));
    return verdict === 'ok' ? '' : 'Hub 还没确认卡片方式的禁用规则生效，这一步先不放行（这名成员会改用终端方式继续）。';
  }

  _mayHoldMemberMirror(session) {
    return session?.info?.codeagentMemberCard === true || typeof session?.pty?.options?.permissionGate === 'function' || !!session?.info?.codeagentServeFallbackReason;
  }
  // 卡片成员休眠后摘镜像与叠加设置：先判活——同一会话号已被唤醒或重启（运行表里是新的会话对象、或正被打开）就不拆，
  // 免得把新一轮刚建好的镜像拆空（AG 复核）；旧对象还没退干净就过一会儿再看，最多看 6 次，之后交给关会话或下次启动清。
  _scheduleMemberCardCleanup(sessionId, session, { delayMs = 5000, tries = 6, remove = (dir, sid) => require('./member-card-serve').removeMemberSettings(dir, sid) } = {}) {
    const attempt = left => {
      const timer = setTimeout(() => {
        const current = this.sessions.get(sessionId);
        // 同一会话号已换成新的会话对象就不拆（可能还要用镜像）；换成了终端会话（卡片改回终端，审查 F11 S2）照常摘掉旧镜像。
        // 换成终端时新会话一直持有打开租约，租约不能挡住这一种（F11 复核 R-S1）。
        const replacedByPty = !!current && current !== session && current.info?.codeagentRunMode === 'pty' && current.cardDriver !== true;
        if (!replacedByPty && ((current && current !== session) || this.openLeases?.has(sessionId))) return;
        if (current === session) { if (left > 1) attempt(left - 1); return; }
        try { remove(getHubDataDir(), sessionId); } catch { /* 下次启动再清 */ }
      }, delayMs);
      timer.unref?.();
    };
    attempt(tries);
  }

  // 本机结构化 CodeAgent 会话与它所在 serve 的进程号（组队 / hub 命令认领用，main/team/serve-claim.js）。
  serveClaimCandidates() {
    const out = [];
    for (const [id, entry] of this.sessions) {
      const drv = entry?.pty, host = drv?.host;
      if (!drv || drv.closed || drv.profileId !== 'codeagent-serve' && drv.options?.profileId !== 'codeagent-serve') continue;
      if (!host || host.remote || !(Number(host.pid) > 0)) continue;
      if (entry?.info?.codeagentMemberCard === true || host.keepHubIdentity === true) continue; // 卡片成员、助理卡片走身份变量，不参与按进程血缘的认领（纵深防御）
      out.push({ id, hostPid: Number(host.pid), port: Number(host.port) || 0 });
    }
    return out;
  }

  _applyHubSessionEnv(sessionEnv, id) {
    sessionEnv.CLAUDE_HUB_SESSION_ID = id;
    const teamToken = this.teamTokenFor?.(id);
    if (teamToken) sessionEnv.CLAUDE_HUB_TEAM_TOKEN = teamToken;
    else delete sessionEnv.CLAUDE_HUB_TEAM_TOKEN;
    // 只注入本实例实际监听的端口，启动失败时清掉父 Hub 遗留的地址。
    delete sessionEnv.CLAUDE_HUB_PORT;
    if (this.hookPort) sessionEnv.CLAUDE_HUB_PORT = String(this.hookPort);
    if (this.hookToken) sessionEnv.CLAUDE_HUB_TOKEN = this.hookToken;
    // DSH 成员用的令牌别名（core/acp-profiles.js）只由 DSH 启动时按需给，其他会话不继承父进程留下的。
    delete sessionEnv.CLAUDE_HUB_HOOK_AUTH;
    delete sessionEnv.CLAUDE_HUB_TEAM_AUTH;
    // hub 命令（core/hub-cli，scripts/hub.js）的固定入口，main.js 写好后注入。
    if (this.hubCliCommand) sessionEnv.CLAUDE_HUB_CLI = this.hubCliCommand; else delete sessionEnv.CLAUDE_HUB_CLI;
    // 会话 shell 里直接敲 hub 就能用（结构化与终端会话同走这里；以前只有 CLAUDE_HUB_CLI，裸敲 hub 报 127）。
    // bin 目录由 main.js 写好（command-shim writeCommandBin）才加；已在 PATH 里不重复加，沿用原来的 PATH 键名。
    const bin = this.hubCliBin;
    if (!sessionEnv.CLAUDE_HUB_CLI || !bin || !fs.existsSync(path.join(bin, 'hub'))) return;
    // 只改已有的 PATH：_hubTeamEnv 这类只补几项身份变量的小环境没有 PATH，不能凭空造一个只含 bin 的 PATH 盖掉原值。
    const key = Object.keys(sessionEnv).find(k => k.toUpperCase() === 'PATH');
    if (!key) return;
    const parts = String(sessionEnv[key] || '').split(path.delimiter).filter(Boolean);
    const norm = p => path.resolve(p).toLowerCase();
    if (!parts.some(p => norm(p) === norm(bin))) sessionEnv[key] = [bin, ...parts].join(path.delimiter);
  }

  constructor() {
    super();
    this.presentationTheme = require('./theme-config').DEFAULT_THEME;
  }

  setPresentationTheme(theme) {
    if (require('./theme-config').THEME_IDS.includes(theme)) this.presentationTheme = theme;
  }

  // Callbacks
  onData = (sessionId, data) => {};
  onInput = null;
  welinkLinkedLookup = null;
  welinkDetector = null;
  onSessionClosed = (sessionId) => {};
  onSessionSuspended = (sessionId) => {};

  // opts: { id?, title?, cwd?, resumeCCSessionId?, forkCCSessionId?, useContinue? }
  //   id:                 reuse a previous hub session id (dormant wake)
  //   title:              override default title (dormant wake preserves name)
  //   cwd:                launch cwd; defaults to user home
  //   resumeCCSessionId:  when set, runs `claude --resume <id>`
  //   forkCCSessionId:    when set, runs `claude --resume <id> --fork-session`
  //   useContinue:        when set, runs `claude --continue` (Claude fallback)
  //   useResume:          generic resume flag for codex/gemini → uses sid/index if provided, else --last/latest
  //   codexSid:           when set + kind=='codex' + useResume, runs `codex resume <sid>` precisely (T8 new)
  //   codexForkSid:       when set + kind=='codex', runs `codex fork <sid>` into a fresh task
  //   geminiChatId:       Gemini 8charId from chats/session-*.json (T8 new, used for index lookup)
  //   geminiProjectRoot:  required for Gemini resume (T8 new, used as cwd for correct project scoping)
  _openOwners() {
    // Plain Node unit fixtures never write the user's session library.
    if (!process.versions.electron && !process.env.CLAUDE_HUB_DATA_DIR) return null;
    return this.openOwners ||= new (require('./session-open-ownership').SessionOpenOwnership)();
  }

  _claimNativeOpenIdentity(id, kind, opts, env) {
    const lease = this.openLeases?.get(id);
    if (!lease) return;
    this.openOwners.add(lease, require('./session-open-ownership').nativeKeys(kind, opts, env));
    lease.env = env;
    if (opts.codexForkSid || opts.forkCCSessionId) lease.forkSource = opts.codexForkSid || opts.forkCCSessionId;
  }

  _refreshOpenIdentity(id) {
    const lease = this.openLeases?.get(id), entry = this.sessions.get(id);
    if (!lease || !entry) return;
    const info = entry.info;
    this._claimNativeOpenIdentity(id, info.kind, {...info,
      codexSid:info.codexSid === lease.forkSource ? null : info.codexSid,
      resumeCCSessionId:info.ccSessionId === lease.forkSource ? null : info.ccSessionId}, lease.env);
    if (info.channelPrimary === 'structured' && !(Number.isInteger(entry.pty?.pid) && entry.pty.pid > 0)) this.openOwners.clearPid?.(lease);
    this.openOwners.bindPid(lease, entry.pty?.pid);
  }

  _releaseOpenSession(id, info) {
    const lease = this.openLeases?.get(id);
    if (!lease) return;
    // Commit the last authoritative identity/history settings before another
    // Hub can acquire the session. A persistence failure keeps it unavailable.
    if (info) {
      const store = require('./session-store');
      store.cancelDirty(id);
      store.saveSessionFile(id, {...info, updatedAt:Date.now()});
    }
    this.openOwners.release(lease);
    this.openLeases.delete(id);
  }

  reserveSessionOpen(id) {
    if (this.sessions.get(id)?.channelDetached) return this.openLeases?.get(id)?.nonce;
    if (this.sessions.has(id)) throw new Error('该会话已在本 Hub 打开，请返回原会话');
    const owners = this._openOwners();
    const lease = owners?.claim(id);
    if (lease) { this.openLeases ||= new Map(); this.openLeases.set(id, lease); }
    return lease?.nonce;
  }

  cancelReservedOpen(id, nonce) {
    if (nonce && this.openLeases?.get(id)?.nonce===nonce && !this.sessions.has(id)) this._releaseOpenSession(id);
  }

  // 永久删除过的会话 id（本次 Hub 运行期内）。删除时会话可能正在唤醒：closeSession 找不到会话（CLI 还没起）就什么也不做，
  // 唤醒随后照常拉起 CLI，界面上已删除的会话在后台一直跑成孤儿（2026-12-04 隔离 Hub 实测：唤醒后 0–1.5 秒内删除必现）。
  // 记下删除的 id，createSession 一律拒绝再拉起。
  markSessionDeleted(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return;
    (this._deletedSessionIds ||= new Set()).add(sessionId);
    // 条目上也记一笔（复核 r2 P0-1）：之后从「最近删除」恢复会撤掉上面的登记，但这个旧进程迟到的退出仍要按「已删除」收尾。
    const entry = this.sessions?.get?.(sessionId);
    if (entry) entry.deletedAt = Date.now();
  }
  isSessionDeleted(sessionId) { return !!this._deletedSessionIds?.has(sessionId); }
  // 非可恢复关闭过的会话 id（本次 Hub 运行期内，例如 PowerShell / 尚未绑定原生身份的会话点关闭或自然退出）。
  // 供持久化护栏（#3560）区分合法关闭与界面残缺快照，避免正常关闭后被误判为漏带会话。
  markSessionClosed(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return;
    (this._closedSessionIds ||= new Set()).add(sessionId);
  }
  isSessionClosed(sessionId) { return !!this._closedSessionIds?.has(sessionId); }
  // 从「最近删除」恢复的会话（Issue #89）：撤掉删除登记，恢复后不重启 Hub 也能点开唤醒。
  unmarkSessionDeleted(sessionId) {
    this._deletedSessionIds?.delete(sessionId);
    this._closedSessionIds?.delete(sessionId);
    // 删除没成或已恢复：撤掉条目上的删除标记，之后的退出照常落盘（复核 r4 P2-1）。
    const entry = this.sessions?.get?.(sessionId);
    if (entry) delete entry.deletedAt;
  }

  createSession(kind = 'powershell', opts = {}) {
    if (opts?.id && this._deletedSessionIds?.has(opts.id)) {
      throw Object.assign(new Error('会话已删除，不再启动'), { code: 'session-deleted' });
    }
    if (opts?.id) this._closedSessionIds?.delete(opts.id);
    // 只读来访会话只能是挂得上只读守卫的种类（CodeAgent）：codex / gemini / kimi / deepseek 等后端不走守卫与出口闸门，在入口统一拦下。
    { const vg = require('./teammates/visitor-guard'); if (vg.visitorReadonly(opts) && !vg.readonlyKindOk(kind)) throw Object.assign(new Error('只读来访会话只支持 CodeAgent，没有起会话'), { code: 'VISITOR_READONLY_GATE' }); }
    require('./feature-agent-choice').assertSessionKind(kind, opts);
    require('./company-ai-policy').assertKind(kind);
    // 群聊成员没有人盯着终端：权限模式只给用户自己开的会话，群聊（含从普通会话分支到群聊）一律走缺省旁路。
    // 例外（2026-12-06）：成员「详细配置」里显式选了权限模式（memberPermissionMode），以及恢复、重启已有成员（带 id，
    // 会话记录里的档只可能来自显式选择）——这两种按选的档启动。
    if (opts && opts.meetingId && (opts.permissionMode || opts.memberPermissionMode !== undefined)) {
      const explicit = opts.memberPermissionMode === true || !!opts.id;
      opts = { ...opts };
      if (explicit && opts.permissionMode) opts.memberPermissionMode = true;
      else { delete opts.memberPermissionMode; delete opts.permissionMode; }
    }
    // E7（2026-12-11）：群聊不再有只读的讨论群。旧讨论群成员的会话记录里残留的只读标记在这里摘掉，
    // 恢复、唤醒、重启后按可写起（卡片后台不再叠只读 deny，成员守卫按写成员判红线）。
    if (opts && opts.meetingId && opts.memberReadOnly === true) {
      opts = { ...opts };
      delete opts.memberReadOnly;
    }
    // 恢复或重启带已有会话 ID，沿用原运行方式。全新会话和群聊新成员才读默认偏好。
    if (kind === 'codeagent' && !opts.id && opts.codeagentRunMode == null && (opts.meetingId || (!opts.purpose && !opts.featureAgent))
        && require('./session-history-state').isFreshLaunch(kind, opts)) {
      opts = { ...opts, codeagentRunMode: getConfig().codeagentRunMode };
    }
    // 群聊 DSH 新成员：和 CodeAgent 一样按启动偏好注入卡片 / 终端（core/card-run-mode.js groupChatCardDefault）。
    if (opts.meetingId && kind === 'deepseek-acp' && require('./session-history-state').isFreshLaunch(kind, opts)) {
      const cardDefault = require('./card-run-mode').groupChatCardDefault(kind, opts, getConfig());
      if (cardDefault) opts = { ...opts, cardRunMode: cardDefault };
    }
    const id = opts.id || uuid();
    // 恢复已有的 Claude 原生会话却没带档位（历史弹窗、昨日之我等，包2返工#5）：沿用该会话在 Hub 里记下的档位；
    // 记录里没有档位的才按 none（新建且没传档位的兜底 none 在启动处）。
    if (!opts.mcpProfile) {
      const recorded = recordedResumeMcpProfile(kind, opts, id, this.sessions);
      if (recorded) opts = { ...opts, mcpProfile: recorded };
    }
    // Hub 小工具（w3、OneBox、邮件等）挂哪几样（包2 第二版）：显式传了照办；恢复沿用记下的；新建用界面记住的勾选，程序化新建默认都不挂。
    {
      const selection = require('./hub-tools-mcp/selection');
      const explicit = selection.normalize(opts.hubTools);
      const hubTools = selection.resolve({ explicit, recorded: explicit ? null : recordedHubTools(kind, opts, id, this.sessions), remembered: opts.hubToolsRemembered });
      const { hubToolsRemembered: _remembered, ...rest } = opts;
      opts = { ...rest, hubTools };
    }
    const swapping = !!this.sessions?.get(id)?.channelDetached;
    if (opts._openLeaseNonce) {
      if ((this.sessions.has(id) && !swapping) || this.openLeases?.get(id)?.nonce!==opts._openLeaseNonce) throw new Error('会话打开预约已失效');
    } else if (!swapping) this.reserveSessionOpen(id);
    const lease = this.openLeases?.get(id);
    const launch = () => {
      // 冷启动先异步探测 CLI 能力，期间会话还不在列表里：这时被永久删除，closeSession 找不到它，只能在真正拉起前再查一次。
      if (this._deletedSessionIds?.has(id)) {
        if (!this.sessions.has(id)) this._releaseOpenSession(id);
        throw Object.assign(new Error('会话已删除，不再启动'), { code: 'session-deleted' });
      }
      // Resume reservations may be cancelled while the asynchronous probe runs.
      if (lease && this.openLeases?.get(id) !== lease) throw new Error('会话打开预约已失效');
      try {
        if (lease) require('./session-store').resumeSessionWrites(id);
        require('./community-provider').assertProviderAvailable(kind);
        const { keepRecordOnLaunchError: _keepOnErr, ...cleanOpts } = opts || {};
        require('./company-api-config').assertLaunchConfigured(kind, getConfig(), cleanOpts);
        const session = this._createSession(kind, this._withExtraMcp(kind, {...cleanOpts, id, hubUiTheme: this.presentationTheme}));
        if (session.fixedModel) require('./session-store').saveSessionFile(id, this.getSession(id) || session);
        return session;
      }
      catch (error) {
        const current = this.sessions.get(id);
        if (!current) this._releaseOpenSession(id);
        // 交接中目标起不来：保留卡片与租约，由控制器回滚（重新拉起来源）。
        else if (current.channelDetached) { /* 留给控制器回滚 */ }
        else if (swapping) { current.channelSwitch = { at: Date.now() }; try { this._terminatePty(current); } catch { /* 已在退出 */ } }
        // 唤醒已有会话（盘上有记录）或关旧建新重启时没起来：收回休眠，不能按「用户关闭」把会话从左侧和群聊里拿掉。
        else {
          const keepForRestart = opts?.keepRecordOnLaunchError === true || !!current.keepCardOnExit;
          const keepRecord = keepForRestart || (!!opts?.id && !!require('./session-store').loadSessionFile(id));
          this.closeSession(id, keepRecord ? { keepRecord: true, ...(keepForRestart ? { rebuild: true, keepCard: true } : {}) } : { abortCreate: true });
        }
        throw error;
      }
    };
    // Internal callers (team seats, assistants, memory) may bypass IPC preflight.
    // Keep shell/hot-cache creation synchronous, but never build a cold AI launch
    // before the bounded capability probe finishes. Failed probes retain defaults.
    const capabilities = require('./cli-capabilities');
    // Codex 这次可能走 chat 协议（全局设置、按 API 账号启动或恢复）：先等本机 chat 协议转换口就绪（最多 10 秒，
    const chatBridge = isCodexCliKind(String(kind || '').replace(/-resume$/, '')) ? require('./codex-chat-bridge') : null;
    const bridgeFirst = chatBridge && !chatBridge.ready() && chatBridge.wanted(getConfig(), opts) ? () => chatBridge.prepare() : null;
    if (capabilities.providerForKind(kind)) {
      let ready = false;
      try { ready = !!capabilities.snapshot(kind).help; } catch { /* Probe failure retains launch defaults. */ }
      if (!ready) return Promise.resolve().then(bridgeFirst).then(() => capabilities.prepareForKind(kind)).catch(() => {}).then(launch);
    }
    if (bridgeFirst) return Promise.resolve().then(bridgeFirst).then(launch);
    return launch();
  }

  // Codex 走固定挂载（不受 MCP 档位影响）；Claude 把它并进 --mcp-config 的那份配置。
  setExtraMcpProvider(provider) { this.extraMcpProvider = typeof provider === 'function' ? provider : null; }
  // 只读探测（卡片 serve 预热）：普通 CodeAgent 会话挂上提供者后会多哪些会话环境变量名。提供者自己注册，
  // 必须无副作用（不签发通行证、不起本机接口、不解包），返回名字数组。只有会往会话环境加变量的提供者需要注册。
  setSessionEnvProbe(probe) { this.sessionEnvProbe = typeof probe === 'function' ? probe : null; }
  _withExtraMcp(kind, opts) {
    if (!this.extraMcpProvider) return opts;
    let plan = null;
    try { plan = this.extraMcpProvider({ kind, opts, id: opts.id }); } catch (error) { console.warn('[extra-mcp]', error.message); }
    // 提供者返回 { mcp, env }：env 给会话里的命令行工具用（例如凭会话通行证调用 Hub 的本机接口）。
    if (plan && plan.env && typeof plan.env === 'object') opts = { ...opts, extraEnv: { ...(opts.extraEnv || {}), ...plan.env } };
    let entries = (Array.isArray(plan?.mcp) ? plan.mcp : [plan?.mcp]).filter(entry => entry?.name);
    // 用户没勾的 Hub 小工具不挂、不起进程（包2 第二版，默认都不勾）；系统提示里留一行命令行用法（hubRulesSystemPrompt）。
    const selection = require('./hub-tools-mcp/selection');
    // CodeAgent 卡片视图（共享 serve）不读 mcpConfigFile（复审#5）：勾了也挂不上，不写用不上的配置文件，
    // 提供者给的几样 Hub 小工具全部留在系统提示的命令行用法里，免得勾了反而连提示行都没有。
    const sharedServeCard = codeAgentServeLaunch(kind, opts);
    if (sharedServeCard) {
      if (selection.exempt(opts)) return opts;
      const { dropped } = selection.filterEntries(entries, []);
      return dropped.length ? { ...opts, hubToolsOnDemand: dropped } : opts;
    }
    if (!selection.exempt(opts) && Array.isArray(opts.hubTools)) {
      const { kept, dropped } = selection.filterEntries(entries, opts.hubTools);
      entries = kept;
      if (dropped.length) opts = { ...opts, hubToolsOnDemand: dropped };
    }
    if (!entries.length) return opts;
    const base = String(kind || '').replace(/-resume$/, '');
    // w3、OneBox、邮件、桌宠等几样 Hub 小工具合成一个 hub_tools 进程（core/hub-tools-mcp/merge.js），每会话最多 1 个附加进程。
    const hubTools = require('./hub-tools-mcp/merge');
    const mergeHubTools = list => list.some(entry => hubTools.HUB_TOOLS_MEMBERS.includes(entry.name))
      ? hubTools.mergeHubToolsEntries(list, { runnerPath: hubTools.materializeRunner(path.join(getHubDataDir(), 'extra-mcp')) }) : list;
    // ACP 外壳（DSH 等，2026-12-08 w3 只读取数）：只接受提供者明确标了 acp 的条目，放进 ACP 的 session/new mcpServers；
    if (require('./acp-profiles').isAcpKind(base)) {
      const servers = mergeHubTools(entries.filter(entry => entry.acp === true)).map(entry => ({ name: entry.name, command: entry.command, args: entry.args || [],
        env: Object.entries(entry.env || {}).map(([name, value]) => ({ name, value: String(value) })) }));
      if (!servers.length) return opts;
      // 和 Codex / Claude 分支一致：已并进 hub_tools 的旧服务名不再单独留着，免得同一组工具起两份进程。
      const replacesMembers = servers.some(x => x.name === hubTools.HUB_TOOLS_NAME);
      return { ...opts, extraAcpMcpServers: [...(opts.extraAcpMcpServers || []).filter(s => !servers.some(x => x.name === s.name)
        && !(replacesMembers && hubTools.HUB_TOOLS_MEMBERS.includes(s?.name))), ...servers] };
    }
    entries = mergeHubTools(entries);
    if (isCodexCliKind(base)) {
      const replacesMembers = entries.some(entry => entry.name === hubTools.HUB_TOOLS_NAME);
      return { ...opts, codexPinnedMcpEntries: [...(opts.codexPinnedMcpEntries || []).filter(e => e && !entries.some(entry => entry.name === e.name)
        && !(replacesMembers && hubTools.HUB_TOOLS_MEMBERS.includes(e.name))), ...entries] };
    }
    // 跑在 Claude Code 上的 DeepSeek（deepseek-claude、旧的 deepseek-legacy）同样认 --mcp-config（2026-10-20 补漏）。
    const claudeCli = base === 'claude' || base === 'deepseek-legacy' || deepseekClaude.isDeepSeekClaudeKind(base);
    if (claudeCli || isCodeAgentKind(base)) {
      let config = { mcpServers: {} };
      if (typeof opts.mcpConfigFile === 'string' && opts.mcpConfigFile) {
        try { const parsed = JSON.parse(fs.readFileSync(opts.mcpConfigFile, 'utf8')); if (parsed && typeof parsed === 'object') config = { ...parsed, mcpServers: { ...(parsed.mcpServers || {}) } }; } catch {}
      }
      // 已并进 hub_tools 的旧服务名不再单独留着（例如沿用的配置里还有改前写的 w3_reader），免得同一组工具起两份进程。
      if (entries.some(entry => entry.name === hubTools.HUB_TOOLS_NAME)) for (const name of hubTools.HUB_TOOLS_MEMBERS) if (!entries.some(entry => entry.name === name)) delete config.mcpServers[name];
      for (const entry of entries) config.mcpServers[entry.name] = { command: entry.command, args: entry.args || [], env: entry.env || {} };
      const dir = path.join(getHubDataDir(), 'extra-mcp');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${base === 'claude' ? 'claude' : claudeCli ? base : 'codeagent'}-${opts.id}.json`);
      fs.writeFileSync(file + '.tmp', JSON.stringify(config), { mode: 0o600 });
      fs.renameSync(file + '.tmp', file);
      return { ...opts, mcpConfigFile: file };
    }
    return opts;
  }

  // 号池里各号此刻有几个进行中的会话（休眠的不算），挑号时优先没有会话的号。
  codeagentPoolActiveCounts() {
    const counts = {};
    for (const s of this.sessions.values()) {
      const id = s && s.info && s.info.codeagentPoolAccount;
      if (!id || s.info.status === 'dormant' || s.info.status === 'closed') continue;
      counts[id] = (counts[id] || 0) + 1;
    }
    return counts;
  }

  // 个人账号此刻能不能接自动挑号：登录状态、整号暂停、它当前模型上的配置避让，和号池的号同一口径。
  _personalAutoCandidate(personalConfig, dataDir) {
    const pool = require('./codeagent-pool'), quota = require('./codeagent-quota');
    const personalDir = personalConfig.configDir;
    const known = pool.accountModels(personalDir, undefined, pool.personalModelsFile(dataDir));
    const avoid = quota.activeAvoid(dataDir).personal || quota.modelAvoidEntry(quota.modelAvoidAll(dataDir), 'personal', pool.readSettingsModel(personalDir)) || null;
    return { state: pool.accountState(pool.readCredentials(personalDir)), avoid, models: known.models || [], modelsAuthoritative: !!known.authoritative };
  }

  // CodeAgent 账号目录、号池选号与 Lite 冷却短路（_createSession 用；拆出来便于按真实路径单测）。
  // 返回 { opts, codeagentConfig, codeagentPool, serveLaunchOpts, serveFallbackReason }。
  _resolveCodeAgentLaunchAccount(kind, opts, { id = '', freshLaunch = false } = {}) {
    const isCodeAgentEarly = isCodeAgentKind(kind);
    let codeagentConfig = isCodeAgentEarly ? require('./codeagent-config').resolveCodeAgentConfig(process.env) : null;
    if (isCodeAgentEarly && opts.codeagentConfigDir) codeagentConfig = { ...codeagentConfig, configDir: opts.codeagentConfigDir };
    if (isCodeAgentEarly && opts.codeagentPrefixFork?.configDir) codeagentConfig = { ...codeagentConfig, configDir: opts.codeagentPrefixFork.configDir };
    // 自动会话首次按账号定模型；已有固定模型的恢复沿用固定值。
    if (isCodeAgentEarly && codeAgentReadOnly(opts) && !opts.fixedModel) opts = { ...opts, model: undefined, codeagentModelPick: false, codeagentAccountModel: undefined };
    // 号池（core/codeagent-pool.js）：新建时挑一个号，恢复/分支时回到原来那个号；换的只是配置目录。
    let codeagentPool = null;
    // 远程会话（SSH 试点）用服务器上的 CodeAgent 账号：不挑本机号池。
    if (isCodeAgentEarly && !opts.codeagentRemote && (opts.codeagentAccount === 'pool' || opts.codeagentPoolAccount)) {
      const resolved = this._resolveCodeAgentPool(opts, codeagentConfig);
      if (resolved.personalFallback) {
        console.log('[codeagent-pool] 号池没有可用的号，这次自动挑号用个人账号');
        opts = { ...opts, codeagentAccount: 'personal' };
      } else {
        codeagentPool = resolved;
        codeagentConfig = { ...codeagentConfig, configDir: codeagentPool.account.dir };
      }
    } else if (isCodeAgentEarly && !opts.codeagentRemote && codeAgentRouteModel(opts) && freshLaunch) {
      // 个人账号不切默认模型（号主自己日常用的配置）：此刻的默认就是指定模型才开，否则明确报错，不静默换模型。
      // 恢复的会话不核对：按个人账号此刻的默认模型照常起，不「选回」当初的模型（2026-10-19 账号即模型）。
      const routeModel = codeAgentRouteModel(opts);
      const personal = require('./codeagent-model-route').personalAccount({ dataDir: getHubDataDir(), personalDir: codeagentConfig.configDir });
      if (!personal) throw new Error('个人账号没有有效的登录，未启动会话');
      const configured = () => !routeModelIsAccountDefault(opts) && require('./codeagent-models').settingsProviderModels(codeagentConfig.configDir).some(row => row.id.toLowerCase() === routeModel.toLowerCase());
      if (!personal.models.some(m => m.toLowerCase() === routeModel.toLowerCase()) && !configured()) throw new Error(`个人账号没有 ${routeModel} 的权限，未启动会话`);
      // 只有 routeModelIsAccountDefault 的会话要求默认模型就是指定模型；分身只核登录与权限，开起来后在 /model 菜单里按会话选中，
      // 菜单选型结束会把号的 settings.json 还原（main/ipc/session-handlers.js），不改号的默认模型（R53b）。
      // Only account-default routed sessions require the default to equal the routed model; avatar sessions pick it per session via /model.
      if (routeModelIsAccountDefault(opts) && String(personal.defaultModel).toLowerCase() !== routeModel.toLowerCase()) {
        throw new Error(`个人账号此刻的默认模型是 ${personal.defaultModel || '未知'}，不改个人账号的默认模型；${routeModel} 请用号池里有它权限的号`);
      }
    }
    // 恢复 / 分支个人账号的旧会话，且 config.json 指定的目录已生效（core/codeagent-config.js resumeConfigDir，2026-12-22）：
    // 新目录里没有这条记录、换目录前的目录里有 → 接着用原来的目录并提示；两处都没有 → 明确报错，不静默新开（丢上下文）。没写这一项的不经过这里。
    const resumeTarget = opts.forkCCSessionId || opts.resumeCCSessionId;
    if (isCodeAgentEarly && !freshLaunch && resumeTarget && !codeagentPool && !opts.codeagentConfigDir && !opts.codeagentPrefixFork?.configDir && !opts.codeagentRemote) {
      const picked = require('./codeagent-config').resumeConfigDir(codeagentConfig, resumeTarget, { cwd: opts.cwd });
      if (picked && picked.error) throw new Error(picked.error);
      if (picked && picked.dir && picked.dir !== codeagentConfig.configDir) {
        codeagentConfig = { ...codeagentConfig, configDir: picked.dir };
        if (picked.notice && id) setTimeout(() => this.emit('session-notice', { sessionId: id, level: picked.notice.level, persistent: true, noticeKind: 'blocking', message: picked.notice.message }), 0);
      }
    }
    // 最终走个人账号的会话（含自动挑号退回个人号）：config.json 指定的 CodeAgent 目录用不了、或第一次真正生效时给一句人话
    // （core/codeagent-config.js configDirNotice）。只在新建时提示（恢复历史会话不提示、不消耗一次性提示），放在选号和登录核对之后；做成常驻浮条（noticeKind blocking），不收进 ⓘ（R13 复审）。
    if (isCodeAgentEarly && id && freshLaunch && !codeagentPool && !opts.codeagentConfigDir && !opts.codeagentPrefixFork?.configDir && !opts.codeagentRemote) {
      try {
        const notice = require('./codeagent-config').configDirNotice(codeagentConfig, { dataDir: getHubDataDir() });
        if (notice) setTimeout(() => this.emit('session-notice', { sessionId: id, level: notice.level, persistent: true, noticeKind: 'blocking', message: notice.message }), 0);
      } catch (error) { console.warn('[codeagent-config] 目录提示没发出：', error.message); }
    }
    // 原始启动参数留一份（只在内存）：serve 首次就起不来、还没有原生会话 ID 时，用同一会话 ID 按原参数改建终端会话。
    // 打开预约只对这一次创建有效，改建时另行预约。号池改建要回到同一个号。
    const serveLaunchOpts = { ...opts, ...(codeagentPool ? { codeagentPoolAccount: codeagentPool.account.id } : {}) };
    delete serveLaunchOpts._openLeaseNonce;
    // 冷却短路（core/codeagent-serve-fallback.js）：这个账号的 serve 近期起不来时，除了用户在启动中心亲手点的 CodeAgent-Lite，
    // 一律直接走终端（低开销模式隐式切来的、功能会话、保存的运行方式），不再白等启动超时；亲手点的允许试连一次，连上自动清冷却。
    let serveFallbackReason = '';
    if (require('./codeagent-run-mode').usesServeRuntime(kind, opts) && (!kind.endsWith('-resume') || !!opts.resumeCCSessionId)
      && !require('./codeagent-run-mode').remoteAllowed(kind, opts)) {
      const routed = require('./codeagent-serve-fallback').routeAroundCooldown(opts, codeagentConfig?.configDir);
      if (routed.reason) {
        serveFallbackReason = routed.reason;
        opts = routed.opts;
        console.warn('[codeagent-serve] 账号冷却中，这次直接用终端方式：', id, routed.source, routed.reason);
      }
    }
    if (opts.codeagentMemberCard === true && opts.codeagentRunMode === 'serve') {
      const checked = this._memberCardLaunchCheck(id, opts, codeagentConfig);
      opts = checked.opts;
      if (checked.reason) serveFallbackReason = checked.reason;
    }
    return { opts, codeagentConfig, codeagentPool, serveLaunchOpts, serveFallbackReason };
  }
  // 卡片成员启动前：这一版 CodeAgent 的 deny 已核对失效 → 走终端；否则按内存预估，紧张时提示（不限人数、不转终端）。
  // 返回 { opts, reason }（reason 非空 = 改走终端的原因）。
  _memberCardLaunchCheck(id, opts, codeagentConfig) {
    let reason = '';
    const sid = id;
    let version = '';
    try { version = require('./codeagent-capabilities').cachedVersion(codeagentConfig?.command) || ''; } catch { version = ''; }
    if (require('./member-card-selfcheck').verdictFor(getHubDataDir(), version, { configDir: codeagentConfig?.configDir || '' }) === 'broken') {
      // 这一版 CodeAgent 的 serve 不认 Hub 写的 deny 规则（core/member-card-selfcheck.js 核对过）：成员走终端（有 hook 守卫）。
      reason = '这一版 CodeAgent 的后台不认 Hub 的禁用规则，这名成员改用终端方式运行（终端方式有守卫）';
      opts = { ...opts, codeagentRunMode: 'pty' };
      delete opts.codeagentMemberCard;
      setTimeout(() => this.emit('session-notice', { sessionId: sid, level: 'info', message: reason + '。' }), 0);
    } else {
      // 不设人数上限（每成员一个 serve，约 0.55 GB，比终端轻）：按 Hub 新建会话的内存预估，紧张时提示并给一键休眠闲着的会话，成员照常启动。
      let mem = null;
      try { mem = typeof this.memberCardMemoryCheck === 'function' ? this.memberCardMemoryCheck() : null; } catch { mem = null; }
      if (mem && mem.warn) {
        const gb = bytes => (Math.max(0, Number(bytes) || 0) / 1073741824).toFixed(1);
        const hint = mem.suggest > 0 ? `，可点「休眠闲着的会话」腾出内存（建议 ${mem.suggest} 个）` : '';
        setTimeout(() => this.emit('session-notice', { sessionId: sid, level: 'warning', persistent: true, action: 'memory-suspend-idle',
          noticeKey: `${sid}:member-card-memory`,
          message: `电脑内存紧张（可用约 ${gb(mem.freeBytes)} GB），这名卡片成员（约 0.55 GB）照常启动${hint}。` }), 0);
      }
    }
    return { opts, reason };
  }
  // 卡片成员 deny 自检（core/member-card-selfcheck.js）：每个 CodeAgent 版本核对一次；确认失效时把这名成员改回终端。
  // 说不准（模型出错、临时 serve 没起来等）时再核对，最多三次；仍说不准按「没通过」处理：这名成员改回终端（终端方式有 hook 守卫），结论不落盘、下次再核对。
  // 在有结论之前，写类工具的权限请求先等着（_memberCardGate）。
  _memberCardSelfcheck(id, driver, { config, env, model, provider, meetingId = '' }) {
    // 群聊成员不做 deny 自检、也不为它等（2026-12-09 定：群聊怎么快怎么来）：消息直接发出、权限请求不等，
    // 只读 / 可写、工作目录限制等本地判定照旧在成员守卫里即时做完。自检只留给组队成员。
    if (meetingId) return;
    const selfcheck = require('./member-card-selfcheck');
    const caps = require('./codeagent-capabilities');
    if (!this.memberCardSelfcheckWait) this.memberCardSelfcheckWait = new Map();
    const run = () => selfcheck.ensure({ dataDir: getHubDataDir(), version: caps.cachedVersion(config.command) || '', config, env, model, provider });
    const checks = Promise.resolve(caps.prepare(config.command)).catch(() => {})
      .then(run).then(v => (v === 'unknown' ? run() : v)).then(v => (v === 'unknown' ? run() : v)).catch(() => 'unknown');
    // 总限时 180 秒：到点仍没结论按「没确认」处理，主动改回终端（m85 复审 P2-2：原先只拒这一条，没人发起改道，重发又要再等 180 秒）。
    let limit = null;
    const wait = Promise.race([checks, new Promise(resolve => { limit = setTimeout(() => resolve('timeout'), this.memberCardSelfcheckLimitMs ?? 180_000); limit.unref?.(); })])
      .finally(() => clearTimeout(limit));
    this.memberCardSelfcheckWait.set(id, wait);
    wait.then(verdict => {
      if (verdict === 'ok') { if (this.memberCardSelfcheckWait.get(id) === wait) this.memberCardSelfcheckWait.delete(id); return; }
      console.warn('[member-card] deny 自检结论不是「生效」，这名成员改回终端：', String(id).slice(0, 8), verdict);
      if (!driver || driver.closed || typeof driver.guardFallback !== 'function') return;
      void driver.guardFallback(verdict === 'broken' ? '这一版 CodeAgent 的后台不认 Hub 的禁用规则'
        : verdict === 'timeout' ? '3 分钟内没能确认卡片方式的禁用规则生效' : '没能确认卡片方式的禁用规则生效', 'deny-drift');
    }).catch(error => console.warn('[member-card] deny 自检出错：', error?.message || error));
  }
  _resolveCodeAgentPool(opts, personalConfig) {
    const pool = require('./codeagent-pool');
    const dataDir = getHubDataDir();
    const personal = pool.readCredentials(personalConfig.configDir);
    let accounts = pool.listAccounts(dataDir, { activeCounts: this.codeagentPoolActiveCounts(), personalAccountId: personal.accountId });
    let account;
    const bridge = codeAgentReadOnly(opts);
    if (!bridge && !opts.codeagentPoolAccount) accounts = pool.withPauseStatus(dataDir, accounts);
    const who = a => (bridge ? '号池里的一个号' : `号池账号 ${pool.label(a)}`);
    if (opts.codeagentPoolAccount) {
      account = accounts.find(a => a.id === opts.codeagentPoolAccount);
      if (!account) throw new Error('这个会话用的号池账号已移出号池，接不上原来的对话；请新建会话');
      if (account.state !== 'ready') throw new Error(`${who(account)} 需要号主重新登录，登录后再打开这个会话`);
    } else if (opts.codeagentPoolPick) {
      // 手动选择：用户在启动中心点名的号
      account = accounts.find(a => a.id === opts.codeagentPoolPick);
      if (!account) throw new Error('选的号池账号已不在号池里，请重新选择');
      if (account.state !== 'ready') throw new Error(`${who(account)} 需要号主重新登录，未启动会话`);
      if (account.sameAsPersonal) throw new Error(pool.SAME_AS_PERSONAL_NOTE);
      if (account.duplicateOf) throw new Error(`${who(account)} 和别的号重复，不能单独使用`);
      if (account.avoid) throw new Error(`${who(account)} 已暂停使用，请在「Token」页恢复后再新建会话`);
    } else {
      const personalCandidate = bridge ? null : this._personalAutoCandidate(personalConfig, dataDir);
      const choice = pool.pickAutoChoice(accounts, personalCandidate, { model: opts.fixedModel || (opts.codeagentModelPick === true ? opts.model : '') })
        || (opts.fixedModel ? pool.pickAutoChoice(accounts, personalCandidate) : null);
      if (choice?.personal) return { personalFallback: true };
      if (!choice) throw new Error(accounts.length ? '暂时没有可用的账号（已暂停、需要重新登录或没有所选模型的权限），未启动会话' : '号池里还没有账号：请到「Token」页添加（按 Ctrl+K 搜 Token 可直达）');
      account = choice.account;
    }
    const cwd = opts.cwd || process.env.USERPROFILE || process.env.HOME || '';
    const override = pool.projectCredentialsOverride(cwd);
    if (override) throw new Error(`工作目录里有 ${override}，CodeAgent 会优先用它登录，号池选的号不会生效；请换一个工作目录`);
    const routeModel = codeAgentRouteModel(opts);
    // 账号即模型（2026-10-19，开关见 core/codeagent-model-route.js routeSwitchEnabled，默认关）：不切号的默认模型；
    const routeSwitch = require('./codeagent-model-route').routeSwitchEnabled();
    if (routeModel && !routeSwitch && !opts.codeagentPoolAccount && !routeModelIsAccountDefault(opts)) {
      // 分身：不切号的默认模型，只核这个号有它的权限（清单探测过时）；开起来后按会话在 /model 菜单里选中（R53b）。
      if (account.modelsAuthoritative && (account.models || []).length && !account.models.some(m => m.toLowerCase() === routeModel.toLowerCase())
        && !require('./codeagent-models').settingsProviderModels(account.dir).some(row => row.id.toLowerCase() === routeModel.toLowerCase())) {
        throw new Error(`${who(account)} 没有 ${routeModel} 的权限，未启动会话`);
      }
    } else if (routeModel && !routeSwitch && !opts.codeagentPoolAccount) {
      // 和号表同一口径：号自己写了、且在清单里的才算默认模型（pool.strictDefaultModel），不按清单猜。
      const current = pool.strictDefaultModel(pool.readSettingsModel(account.dir), account.models, { authoritative: !!account.modelsAuthoritative }).model;
      if (current.toLowerCase() !== routeModel.toLowerCase()) throw new Error(`${who(account)} 的默认模型是 ${current || '未知'}，不是 ${routeModel}；不改号的默认模型，未启动会话`);
    } else if (routeModel && routeSwitch) {
      if (!account.models.some(m => m.toLowerCase() === routeModel.toLowerCase())) throw new Error(`${who(account)} 没有 ${routeModel} 的权限，未启动会话`);
      const current = pool.effectiveModel(account.dir);
      if (current.toLowerCase() !== routeModel.toLowerCase() && account.activeSessions > 0) {
        throw new Error(`${who(account)} 正在用 ${current || '别的模型'} 跑会话，不能切到 ${routeModel}；等它们结束后再试`);
      }
    }
    const sync = pool.syncSharedConfig(personalConfig.configDir, account.dir, undefined, { routeModel: routeSwitch ? routeModel : '', routeSwitch,
      idle: !(routeSwitch && routeModel) && account.activeSessions === 0,
      onRouteRestore: ({ before, after, original, restored, reason }) => {
        const alias = require('./codeagent-default-model-guard').accountOf({ codeagentPoolAccount: account.id }, dataDir).alias;
        if (restored) require('./codeagent-default-model-guard').recordChange(dataDir, { account: alias, before, after,
          source: 'route-marker-restore', extra: { note: '账号即模型：按 hub-route-model.json 记下的原值写回一次并删除记录' } }, { persist: false });
        // 不满足写回条件：只删了记录，记一行原因（原值为空 / 号的 model 切过之后又被改过 / 原值不在权限清单里）
        else require('./codeagent-models').appendModelLog(dataDir, { event: 'route-marker-drop', account: alias.replace(/\s+/g, ''), model: before || '(空)', original: original || '(空)', reason });
      } });
    if (sync.errors.length) console.warn(`[codeagent-pool] ${account.id} 同步配置：${sync.errors.join('；')}`);
    // A（2026-10-22 公司真机 v3.1.1）：号自己写的默认模型不在权限清单里，启动前已经改成清单里的模型。
    // 记一行，直查和模型日志里能看出「这个号什么时候被改对过」，不再靠 /model 菜单兜。
    if (sync.modelFix) {
      const alias = require('./codeagent-default-model-guard').accountOf({ codeagentPoolAccount: account.id }, dataDir).alias.replace(/\s+/g, '');
      require('./codeagent-models').appendModelLog(dataDir, { event: 'pool-model-fix', account: alias, before: sync.modelFix.from, after: sync.modelFix.to,
        note: '号写的默认模型不在权限清单里，启动前改成清单里的模型' });
    }
    if (typeof this.deployCodeAgentHooks === 'function') {
      try { this.deployCodeAgentHooks(account.dir); } catch (error) { console.warn(`[codeagent-pool] ${account.id} hook：${error.message}`); }
    }
    if (!opts.codeagentPoolAccount) pool.markAssigned(dataDir, account.id);
    const switched = !routeModel && fs.existsSync(path.join(account.dir, pool.ROUTE_MARKER));
    // model：这次启动号目录里定下的模型（syncSharedConfig 算出），新会话第一轮回答前拿它作显示名（预计模型）。
    return { account, label: pool.label(account), launchModel: switched ? sync.model || '' : '', model: sync.model || '' };
  }

  _createSession(kind = 'powershell', opts = {}) {
    require('./feature-agent-choice').assertSessionKind(kind, opts);
    if (this._isShuttingDown || this.restartPending) {
      throw new Error('Hub is shutting down; refusing to create a new PTY');
    }
    // 助理走部门 API key（core/assistant-gateway-route.js）：这一个会话的 Claude Code 指向本机反代的网关上游，不读「自有 API」账号。
    const gatewayRoute = require('./assistant-gateway-route').allowedSession(kind, opts);
    // 启动中心 / 群聊点名了某个 API 源（R2，core/api-source-route.js）：这一个会话走本机反代上的该源，不看全局接入方式。
    const apiSource = !gatewayRoute ? require('./api-source-route').sessionSource(kind, opts, !!getConfigValues().COMPANY_CLI) : null;
    const apiSourceId = apiSource ? apiSource.gatewayId : '';
    const apiLaunch = !gatewayRoute && !apiSource && /^(?:claude|codex)(?:-resume)?$/.test(kind) ? require('./cli-api-profiles').prepareLaunch(kind, opts, {
      raw: require('./hub-config').readConfigJsonForUpdate(), dataDir: getHubDataDir(), values: getConfigValues(),
    }) : null;
    // 建会话时是本机配置线路（companyRoute=local）的会话：交接、恢复时固定按本机配置，不随全局线路改动串到别的接口。
    const localPinned = !gatewayRoute && !apiLaunch && !apiSource && opts.companyRoute === 'local' ? pinLocalRoute(kind) : null;
    // 建会话时是公司模型线路（经本机反代 → CodeAgent 账号）的会话：交接、重启、恢复固定在公司模型上，
    // 不因为后来全局接入方式切到了网关就变成网关会话（2026-12-09「升到 280 选不到 CodeAgent 模型 / key 无效」）。
    const companyPin = !gatewayRoute && !apiLaunch && !apiSource && require('./api-source-route').companyPinned(kind, opts, !!getConfigValues().COMPANY_CLI);
    const getLaunchValues = () => gatewayRoute ? require('./assistant-gateway-route').launchValues(getConfigValues(), opts.featureAgentChoice) : apiLaunch ? apiLaunch.values
      : apiSource ? require('./api-source-route').launchValues(getConfigValues(), kind) : localPinned ? localPinned(getConfigValues())
      : companyPin ? require('./api-source-route').companyLaunchValues(getConfigValues(), kind) : getConfigValues();
    // DSH 读的是合成配置：公司模型会话同样只对这一个会话改回公司模型线路。
    const dshLaunchConfig = () => companyPin && kind.replace(/-resume$/, '') === 'deepseek-acp' ? require('./api-source-route').companyDshConfig(getConfig()) : getConfig();
    if (apiLaunch) opts = { ...opts, ...apiLaunch.meta, model: opts.model || apiLaunch.profile.model };
    // 公司版（自有 API / 反代路线）没指定思考档时默认 low（2026-12-07）：自有模型高档思考常常几十秒才出第一个字。
    // 用户在启动中心或命令里选了档位就照选的走。
    if (!opts.effort && /^(?:claude|codex)(?:-resume)?$/.test(kind) && getLaunchValues().COMPANY_CLI) {
      opts = { ...opts, effort: require('./session-creation-defaults').COMPANY_API_DEFAULT_EFFORT };
    }
    let antigravityProfile = null;
    if (kind === 'gemini' || kind === 'gemini-resume') {
      const profileTools = require('./antigravity-subscription-profiles');
      const cleanPurpose = require('./session-scenes').isCleanPurpose(opts.purpose);
      // Resolve account ownership before writing members replace HOME for their
      // clean context. The primary keyring supports that old path; file accounts
      // do not have an independent auth path and must not silently borrow it.
      const accountOpts = cleanPurpose ? {...opts, transcriptPath:undefined, resumeTranscriptPath:undefined} : opts;
      antigravityProfile = profileTools.profileForSession(accountOpts, getConfig(), process.env);
      if (cleanPurpose && antigravityProfile.id !== 'default')
        throw new Error('Antigravity 独立账号暂不支持写作等专用上下文；请使用主账号，普通会话可选此账号');
      opts = {...opts, antigravityProfile:antigravityProfile.id, antigravityProfileLabel:antigravityProfile.label,
        antigravityProfileHome:antigravityProfile.home};
    }
    // 会话场景（core/session-scenes.js）：非编程场景换上场景自己的系统提示，关掉编程助手的上下文。
    // 新建、恢复、重启都会走到这里，场景记在 purpose（scene-<id>）上，所以每次都按它重新拼。
    opts = require('./session-scenes').applySceneLaunch(kind, opts, { dataDir: getHubDataDir() });
    // 「规则」页的通用规则：Claude 在启动时写进系统提示。随消息粘贴进去会被 CLI 包成
    // <pasted_content> 并标注「未必是用户本人写的」，约束力打折扣（2026-10-12 真实 Haiku 实测）。
    // 已带其他系统提示文件的会话（DeepSeek 记忆等）不改，仍随第一条消息送。
    // CodeAgent 同样支持（2026-10-13 公司真机 1.2615.02.01 实测：-p 下 --append-system-prompt-file 生效）。
    // 指路、会话命令与侧栏共用接口资格。只记录是否支持，不把端点或凭据传到会话。
    let teamSource;
    const checkTeamSource = fields => {
      if (fields.companyUpstream !== 'gateway' || fields.companyRoute !== 'proxy') return fields;
      if (!teamSource) {
        const view = require('./api-sources').get(getHubDataDir(), fields.companyGatewayId || 'default');
        teamSource = require('./coding-team-sources').restrictions(view);
      }
      return { ...fields, ...teamSource };
    };
    const claudeGuide = () => {
      const cv = getLaunchValues();
      const route = apiSource ? require('./api-source-route').sessionFields(apiSource)
        : { companyRoute: cv.COMPANY_CLI ? cv.CLAUDE_BACKEND : '', companyUpstream: cv.CLAUDE_UPSTREAM };
      return { ...opts, ...checkTeamSource(route) };
    };
    const hubRulesSystem = (kind === 'claude' || kind === 'claude-resume' || isCodeAgentKind(kind) || deepseekClaude.isDeepSeekClaudeKind(kind)) ? this.hubRulesSystemPrompt(
      /^claude(?:-resume)?$/.test(kind) ? claudeGuide() : opts,
      opts.purpose, kind) : null;
    if (hubRulesSystem) opts = { ...opts, appendSystemPromptFile: hubRulesSystem.file };
    else if (this.memoryService?.hubRules?.isSystemPromptFile(opts.appendSystemPromptFile)) opts = { ...opts, appendSystemPromptFile: undefined };
    const id = opts.id || uuid();
    const freshLaunch = require('./session-history-state').isFreshLaunch(kind, opts);
    // 只在新建时取得偏好；恢复、交接沿用快照。旧会话没有快照，仍按原有逻辑启动。
    const contextWindowOverride = contextWindows.snapshot(kind, opts, freshLaunch, getConfig());
    opts = { ...opts, contextWindowOverride };
    // 精简默认不加载外接工具（2026-12-13 产品负责人定；Codex 复核 P1）：在主进程统一定，启动中心以外的新建入口（快捷新建、命令行等）同样生效。
    // 明确选过的（none / all）照选的；新建、没选、任务档是精简 → none；恢复、改建等路径各自带回原值（旧会话没有记录的按「加载」，与改动前一样）。
    if (isCodeAgentKind(kind)) {
      const tools = require('./codeagent-tools-off').effectiveTools(opts, { kind, freshLaunch });
      if (tools !== (opts.codeagentTools || '')) opts = { ...opts, codeagentTools: tools || undefined };
    }
    // 下面一切照原逻辑。结构化会话不带旧试点标记（卡片接力 / Lite），免得旧处理器接手它的「后台」与回退。
    // 新建会话在默认打开结构化开关时，若当前环境里的 Claude / Codex 只是自定义 .cmd/.ps1 外壳脚本（无法不经 shell 直接拉起），
    // 自动退回真实终端启动，不让新建普通会话直接报错。
    let channelPlan = this._channelPlan(kind, opts, freshLaunch);
    if (freshLaunch && channelPlan.primary === 'structured' && channelPlan.runtime === 'structured'
        && opts.channelPrimary !== 'structured' && !canDirectLaunchStructured(kind, opts)) {
      channelPlan = require('./session-channel-wiring').NONE;
    }
    if (channelPlan.primary) {
      opts = { ...opts, channelPrimary: channelPlan.primary, cardRunMode: 'pty', codeagentRunMode: 'pty' };
      delete opts.cardTerminal; delete opts.lowOverheadServe;
    }
    // CodeAgent 本机运行方式由新建偏好或恢复元数据决定；选择历史的恢复入口仍走 PTY。
    // 账号目录与号池在决定走不走 serve 之前就定下来：冷却账本按最终生效的账号目录读写（号池号 A 坏了只拦 A）。
    // 重复会话先拦：号池选号会登记占用计数，失败的重复创建不能白记一笔。
    if (isCodeAgentKind(kind) && this.sessions.has(id) && !this.sessions.get(id).channelDetached) throw new Error('该 Hub 会话仍然存在，请返回原会话；不能重复接管');
    const launchAccount = this._resolveCodeAgentLaunchAccount(kind, opts, { id, freshLaunch });
    opts = launchAccount.opts;
    let codeagentConfig = launchAccount.codeagentConfig;
    const codeagentPool = launchAccount.codeagentPool;
    const serveLaunchOpts = launchAccount.serveLaunchOpts;
    // 卡片改回终端原地改建时，回落原因随改建带过来（replaceServeWithPty）：不然新会话记录里没有原因，恢复时也认不出该留在终端（C30）。
    // 这次仍走卡片（比如成员配置改回 serve 后原地重启）时不带调用方的旧原因（审查 r1 P1-2b）。
    // 冷却短路的原因来自冷却账本里的原始报错，同样先脱敏（复审 r2 P1-1）。
    const rawFallbackReason = launchAccount.serveFallbackReason
      || (!require('./codeagent-run-mode').usesServeRuntime(kind, opts) && typeof opts.codeagentServeFallbackReason === 'string' ? opts.codeagentServeFallbackReason : '');
    let codeagentServeFallbackReason = rawFallbackReason ? require('./card-fallback-log').sanitizeFallbackReason(rawFallbackReason) : '';
    if (launchAccount.serveFallbackReason) require('./card-fallback-log').recordCardFallback({ sessionId: id, purpose: opts.purpose, phase: 'launch', source: 'launch', reason: launchAccount.serveFallbackReason });
    // 远程 CodeAgent（SSH 试点）：只给允许的会话；不允许的（组队、助理等）去掉远程设置，按原样本机运行。
    // 用户选了远程却缺失或无效：报错拦下，绝不悄悄建成本机会话（core/codeagent-run-mode.js resolveRemote）。
    const remoteResolved = require('./codeagent-run-mode').resolveRemote(kind, opts);
    if (remoteResolved.error) throw new Error(remoteResolved.error);
    const remoteCodeAgent = remoteResolved.remote;
    if (opts.codeagentRemote && !remoteCodeAgent) { opts = { ...opts }; delete opts.codeagentRemote; }
    // 远程会话用服务器上的 CodeAgent 与账号：本机选的模型、模型菜单、供应商一律不带（远端按自己的默认模型）。
    else if (remoteCodeAgent) opts = { ...opts, codeagentRemote: remoteCodeAgent, codeagentRunMode: 'serve', model: undefined, fixedModel: undefined,
      codeagentModelPick: false, codeagentModelProvider: undefined, codeagentRouteModel: undefined, codeagentAccountModel: undefined };
    const isCodeAgentServe = require('./codeagent-run-mode').usesServeRuntime(kind, opts) && (!kind.endsWith('-resume') || !!opts.resumeCCSessionId || !!remoteCodeAgent);
    // 走卡片驱动的会话不带回落原因（远程会话在上面才定成 serve；复审 r2 P2-2）。
    if (isCodeAgentServe) codeagentServeFallbackReason = '';
    const structuredKimi = isKimiCliKind(kind) && channelPlan.runtime === 'structured';
    // 和卡片（qwen --acp，下面的 ACP 卡片一族 structuredAcpCli）同一会话目录、同一会话编号；不走旧的 Token Plan 终端会话类。
    // 卡片开关关着、启动中心选了终端方式（channelPlan 为空）的新 Qwen 会话也走这里（审查 P1-4）；旧版千问会话（acpProfileId 不是 qwen: 开头）
    // 和组队、群聊会话仍走原来的千问终端会话类。
    // 群聊里的千问（2026-12-11，审查 P0-1 / P1-1）：仍用千问终端会话类（它的钩子给出每一轮的开始与结束，群聊靠它结算、取这一轮的回答），
    // 没配旧千问路线的（公司版、新用户）模型改走 Hub 线路（qwenGroupHubRoute）；配了老路的、按老路建的群成员照旧走老路。
    const qwenPlan = require('./qwen-acp-profile').launchPlan(kind, opts, channelPlan, getConfig(), process.env);
    const qwenGroupHubRoute = qwenPlan.groupHubCli;
    const qwenTerminal = qwenPlan.terminal;
    let qwenLaunch = null;
    // ZCode 公司版（2026-12-12，core/zcode-acp-profile.js）：和千问同一套——卡片走 ACP 卡片一族（structuredAcpCli）、
    // 终端是 zcode 自己的界面在 PowerShell 里跑（zcodeTerminal）、群聊成员是 ZCode 终端会话类（zcodeGroupHubRoute，钩子判回合）。
    // 开关关着或非公司版时 launchPlan 返回 legacy，下面照旧走原来的 ZCode（Token Plan 老路）。
    const zcodePlan = require('./zcode-acp-profile').launchPlan(kind, opts, channelPlan);
    const zcodeGroupHubRoute = zcodePlan.groupHubCli;
    const zcodeTerminal = zcodePlan.terminal;
    let zcodeLaunch = null;
    const isAcp = (isAcpKind(kind) && !qwenTerminal && !zcodeTerminal) || isCodeAgentServe || structuredKimi;
    const isDshCli = kind.replace(/-resume$/, '') === 'deepseek-acp';
    // Claude Code、DSH 卡片试点（core/card-run-mode.js）：cardTerminal 表示这次接力到真实终端，走下面现有的 PTY 启动。
    const cardRunMode = require('./card-run-mode');
    const isCardSession = cardRunMode.isCardSession(kind, opts, dshLaunchConfig());
    const usesCardDriver = cardRunMode.usesCardDriver(kind, opts, dshLaunchConfig());
    const isDshCard = usesCardDriver && isDshCli;
    // DSH 家目录范围要用最终固定的号（companyProxyAccount）算：选号解析之后才赋值（见下方 companyProxyPin 之后）。
    let dshCardScope = null;
    // 终端侧 = 交接拉起的 dsh-tui。两侧共用同一个落盘的家目录范围 dshScope（core/dsh-scope.js），换模型、换权限档也不变。
    const structuredDsh = isDshCli && !!channelPlan.primary;
    const structuredDshCard = structuredDsh && channelPlan.runtime === 'structured';
    let dshScopeLaunch = null;
    let dshTerminalLog = null;
    // pi（r39）：终端里的 pi + Hub 观察扩展，和 DSH 同属 provider CLI（core/pi-cli-session.js）。
    const isPiCli = kind.replace(/-resume$/, '') === 'pi';
    // opencode（2026-11-26）：终端里的 opencode + 它自带的本机服务（core/opencode-cli-session.js）。
    const isOpencodeCli = kind.replace(/-resume$/, '') === 'opencode';
    // Hermes（2026-11-28）：官方 ACP 服务 + 卡片会话（core/hermes-cli-profile.js）。
    const isHermes = kind.replace(/-resume$/, '') === 'hermes';
    // ACP 卡片一族（core/acp-cli-families.js：opencode 等）的卡片侧：CLI 的 `acp` 子命令 + 通用 AcpSession；终端侧仍是各家终端会话类。
    const structuredAcpCli = require('./acp-cli-families').isAcpCliKind(kind) && channelPlan.runtime === 'structured';
    const isProviderCli = (isDshCli && !isDshCard && !structuredDshCard) || (isPiCli && !structuredAcpCli) || (isOpencodeCli && !structuredAcpCli) || (['qwen','glm'].includes(kind.replace(/-resume$/, '')) && !structuredAcpCli && !qwenTerminal && !zcodeTerminal && require('./agent-runtime-mode').agentRuntimeMode() !== 'native') || qwenGroupHubRoute || zcodeGroupHubRoute;
    const isClaude = kind === 'claude' || kind === 'claude-resume';
    const isGemini = kind === 'gemini' || kind === 'gemini-resume';
    const isDeepSeek = kind === 'deepseek' || kind === 'deepseek-resume';
    // New DeepSeek sessions use Codex. Persisted pre-migration sessions carry a
    // Claude ccSessionId and opt into this compatibility runtime so their history
    // remains resumable instead of being silently discarded.
    const isDeepSeekLegacy = isDeepSeek && !!opts.deepseekLegacyClaude;
    // 2026-10-11 起新建的 DeepSeek 会话：PTY 里的 Claude Code，接入方式 Token Plan / 官方 API。
    const isDeepSeekClaude = deepseekClaude.isDeepSeekClaudeKind(kind);
    let deepseekClaudeLaunch = null;
    let kimiLaunch = null;
    const isCodex = kind === 'codex' || kind === 'codex-resume';
    // 公司 Code Agent：Claude 形态的 CLI，只有 PTY 运行方式（没有原生后端）。
    const isCodeAgent = isCodeAgentKind(kind);
    // Claude / Codex 默认跑 PTY 里的真实 CLI；原生后端只在回退开关打开时使用。
    const structuredClaude = isClaude && channelPlan.runtime === 'structured';
    const structuredCodex = isCodex && channelPlan.runtime === 'structured';
    const nativeAgentRuntime = channelPlan.primary ? (structuredClaude || structuredCodex)
      : require('./agent-runtime-mode').usesNativeAgentRuntime(kind) || (isClaude && usesCardDriver);
    const isNativeCodex = isCodex && nativeAgentRuntime;
    // Qwen 终端也记成 PTY 里的 Agent（agentRuntime='pty'）：休眠、按新档重启、交接都按 acpSid 认原生会话（core/session-capabilities.js）。
    const isPtyAgent = isProviderCli || qwenTerminal || zcodeTerminal || (isCodeAgent && !isCodeAgentServe) || isDeepSeekClaude || ((isClaude || isCodex) && !nativeAgentRuntime) || (isDeepSeek && !isDeepSeekLegacy);
    const webRoute = isCodex && !getLaunchValues().COMPANY_CLI && require('./chatgpt-web-models').chatgptWebRoute(opts.model);
    const followsGlobalAccount = isCodex && !webRoute && !getLaunchValues().COMPANY_CLI && !isCodexApiBackend(getLaunchValues());
    let globalAccount = null;
    if (followsGlobalAccount) {
      const accounts=require('./codex-global-account');
      const launch = accounts.prepareLaunch(opts,accounts.currentConfig());
      clearSessionManagerConfigCache();
      opts = launch.opts;
      globalAccount = launch.account;
    }
    if (webRoute) {
      require('./chatgpt-web-integration').requireWebTools(opts.model);
      if (opts.effort && opts.effort !== webRoute.effort) throw new Error('ChatGPT 模型与思考档不匹配');
      opts = { ...opts, effort: webRoute.effort, codexSpeedTier: 'inherit' };
    }
    // 公司线路上的型号已下架：在这里统一换掉，下面的环境、命令行、会话信息都用同一个新型号；用户当场点名的（strictModel）抛错给发起方。
    // Qwen Code 的线路在 qwen-acp-profile resolveLaunch 里解析，同一套规则，换了什么由它带回（launchModelChange）。
    const retired = require('./retired-launch-model');
    const companyLine = (isClaude || isCodex || isDshCli) ? retired.lineOf(kind, { values: getLaunchValues(),
      dshConfig: isDshCli ? dshLaunchConfig() : {}, gatewayId: apiSourceId }) : null;
    const configuredCompanyDefault = !opts.model && companyLine
      ? (isClaude ? getLaunchValues().CLAUDE_API_MODEL : isCodex ? getLaunchValues().CODEX_API_MODEL : dshLaunchConfig().dshApiModel) || ''
      : '';
    const hasRecordedModel = !!(configuredCompanyDefault || (opts.model && (opts.fixedModel || opts.currentModel || opts.modelPinSource
      || opts.useResume || opts.codexSid || opts.ccSessionId || opts.acpSid)));
    let launchModelChange = companyLine ? retired.changeFor(opts.model || configuredCompanyDefault, companyLine,
      { strict: opts.strictModel === true && !!opts.model, recorded: hasRecordedModel }) : null;
    if (launchModelChange) opts = { ...opts, model: launchModelChange.to, ...retired.pinFields(launchModelChange) };
    // 只管这一次启动，不随启动参数留到以后的重建。
    if (opts.strictModel !== undefined && kind.replace(/-resume$/, '') !== 'qwen') { const { strictModel: _once, ...rest } = opts; opts = rest; }
    if (isCodex) {
      if (getLaunchValues().COMPANY_CLI) resolveCodexLaunchModel(getLaunchValues(), opts.model, apiSourceId);
      else if (opts.model && !isCodexConversationModelId(opts.model)) throw new Error('Codex 模型名称无效，未替换成默认模型');
      if (opts.effort && !CODEX_EFFORT_LEVELS.has(opts.effort)) throw new Error('Codex 思考档无效，未降低精度');
      if (opts.mcpProfile && !CODEX_MCP_PROFILES.has(opts.mcpProfile)) throw new Error('Codex MCP 配置档无效');
      if (opts.codexSpeedTier && !CODEX_SPEED_TIERS.has(opts.codexSpeedTier)) throw new Error('Codex 服务通道无效');
      if (opts.contextMax != null && opts.contextMax !== contextWindowOverride && !normalizeCodexContextWindow(opts.contextMax)) throw new Error('Codex 上下文配置无效');
      const nativeConfig=getLaunchValues();
      if(!nativeConfig.COMPANY_CLI && !webRoute && nativeConfig.CODEX_BACKEND==='api' && !nativeConfig.CODEX_API_KEY) throw new Error('Codex API 账号未配置密钥，未切换到订阅账号');
      if(!nativeConfig.COMPANY_CLI && !webRoute && opts.codexProfile && resolveCodexSubscriptionProfile(nativeConfig,opts.codexProfile).id!==opts.codexProfile) throw new Error('Codex 账号配置不存在，未切换到默认账号');
    }
    if ((isCodex || isClaude || isCodeAgent || isDeepSeekLegacy || isDeepSeekClaude) && this.sessions.has(id) && !this.sessions.get(id).channelDetached) throw new Error('该 Hub 会话仍然存在，请返回原会话；不能重复接管');
    if (isCodex && opts.codexSid && opts.useResume) {
      for (const live of this.sessions.values()) {
        if (live.info?.codexSid === opts.codexSid && live.info.status !== 'dormant') {
          throw new Error('该 Codex 原生会话仍在另一个窗口中，请等待原会话关闭后恢复');
        }
      }
    }
    const isCodexRuntime = isCodex || (isDeepSeek && !isDeepSeekLegacy);
    const isKimi = isKimiCliKind(kind);
    const isAgent = isClaude || isGemini || isCodexRuntime || isDeepSeekLegacy || isDeepSeekClaude || isKimi || isAcp || isCodeAgent || qwenTerminal || zcodeTerminal;
    const title = require('./session-default-title').defaultSessionTitle(this, kind, opts, isAgent || !!webRoute);

    const sessionEnv = { ...process.env };
    for (const [key, value] of Object.entries(opts.channelLaunchEnv || {})) {
      const prior = process.platform === 'win32' ? Object.keys(sessionEnv).find(k => k.toLowerCase() === key.toLowerCase()) : null;
      sessionEnv[prior || key] = value;
    }
    delete sessionEnv.CLAUDE_HUB_CLAUDE_PROFILE;
    delete sessionEnv.CLAUDE_HUB_CLAUDE_SCOPE;
    // 卡片会话标记只由 createNativeClaudeDriver 给结构化 Claude 写入；Hub 自己带着（从卡片会话里启动的 Hub）也不往别的会话传（12-16 审查）。
    for (const key of Object.keys(sessionEnv)) if (key.toUpperCase() === 'CLAUDE_HUB_NATIVE_PROTOCOL') delete sessionEnv[key];
    // Hub 自己的进程环境里若带着（例如从某个会话里启动了测试 Hub），不能原样传给每个新会话，否则新会话会顶着别人的身份（2026-10-20）。
    for (const key of Object.keys(sessionEnv)) if (/^HUB_(?:BRIDGE|W3_READER|ONEBOX_MCP|LOCAL_DOCS)_/i.test(key) || require('./project-mcp-neutral').PER_SESSION_KEY.test(key)) delete sessionEnv[key];
    // Hub 一键安装的 Claude Code / Codex（core/cli-tools）：本机没有用户自己的安装时，把它们的目录放到这个会话 PATH 最前面，
    // 终端里直接输入 claude / codex 就能找到；用户自己装过的照旧优先。
    let addedToolDirs = [];
    try { addedToolDirs = require('./cli-tools/registry').applySessionPath(sessionEnv); }
    catch (error) { console.warn('[cli-tools] 会话 PATH 补充失败：', error.message); }
    applyInteractiveTerminalEnv(sessionEnv, { truecolor: isPtyAgent && (isClaude || isDeepSeekClaude || isCodexRuntime || isCodeAgent) });
    // 自动分配任务的 CodeAgent 会话：给 ask-gate hook 的标记（拒绝提问工具，core/auto-dispatch-rules.js）；其余会话去掉继承来的标记。
    require('./auto-dispatch-rules').applySessionEnv(sessionEnv, isCodeAgent ? opts.purpose : null);
    let codexProfile = null;
    // Hub「设为默认」的 CodeAgent 模型（core/codeagent-launch-model.js hubDefaultModel）：这次没明确选模型的新会话先用它。
    // 模型由调度方指定的会话（HUB_DEFAULT_SKIP_PURPOSES）不套；用户在启动中心明确选了「跟随 CodeAgent」（codeagentFollowCli）也不套。
    let hubDefaultTarget = '';
    if (isCodeAgent && freshLaunch && !opts.fixedModel && !opts.codeagentUserModel && !opts.codeagentFollowCli && !shouldPickCodeAgentModel(opts)
        && !codeAgentRouteModel(opts) && !HUB_DEFAULT_SKIP_PURPOSES.includes(opts.purpose)) {
      try {
        const pool = require('./codeagent-pool');
        const known = codeagentPool
          ? { models: codeagentPool.account.models || [], authoritative: !!codeagentPool.account.modelsAuthoritative }
          : pool.accountModels(codeagentConfig.configDir, undefined, pool.personalModelsFile(getHubDataDir()));
        const blocked = require('./codeagent-models').unavailableModels(getHubDataDir(), { accountKey: codeagentPool ? codeagentPool.account.id : 'personal' });
        const result = require('./codeagent-launch-model').hubDefaultModel(getConfig(), { ...known, blocked });
        if (result.reason !== 'unset') {
          hubDefaultTarget = result.model;
          const current = (codeagentPool && codeagentPool.model) || pool.readSettingsModel(codeagentConfig.configDir);
          require('./codeagent-models').appendModelLog(getHubDataDir(), { event: 'hub-default', session: String(id).slice(0, 8), account: codeagentPool ? '号池' : '个人',
            purpose: opts.purpose, saved: result.saved, use: result.model || '-', cli: current || '-', reason: result.reason });
          // 手动会话：CodeAgent 自己记着的就是它时不开菜单（省掉约 1 分钟的 /model 等待）；自动会话在下面按目标模型选。
          if (hubDefaultTarget && !codeAgentReadOnly(opts) && String(current || '').toLowerCase() !== hubDefaultTarget.toLowerCase()) {
            opts = { ...opts, model: hubDefaultTarget, codeagentModelPick: true, codeagentAccountModel: hubDefaultTarget };
          }
        }
      } catch (error) { console.warn('[codeagent] 读 Hub 默认模型出错，按账号默认启动：' + error.message); hubDefaultTarget = ''; }
    }
    // 公司模型（经本机反代）的 Claude Code / Codex / DSH：启动中心选的号（companyProxyPick），或恢复 / 分支带来的号
    // （companyProxyAccount）。选定的号整段会话固定用，反代不给它换号（core/company-proxy-account.js）。
    let companyProxyPin = null;
    if (isClaude || isCodex || isDshCli) {
      const cv = getLaunchValues();
      // API 网关会话不用 CodeAgent 账号，没有「选号」。
      const viaGateway = !!apiSource || (isClaude ? cv.CLAUDE_UPSTREAM === 'gateway' : isCodex ? cv.CODEX_UPSTREAM === 'gateway' : isDshCli ? dshLaunchConfig().dshUpstream === 'gateway' : false);
      const viaProxy = !viaGateway && cv.COMPANY_CLI && (isClaude ? cv.CLAUDE_BACKEND === 'proxy' : isCodex ? cv.CODEX_BACKEND === 'proxy' : isDshCli ? dshLaunchConfig().dshBackend === 'proxy' : false);
      if (viaProxy && (opts.companyProxyPick || opts.companyProxyAccount)) {
        const model = isClaude ? resolveClaudeLaunchModel(cv, opts.model) : isCodex ? resolveCodexLaunchModel(cv, opts.model)
          : require('./company-model-proxy').launchModel(opts.model || dshLaunchConfig().dshApiModel);
        companyProxyPin = require('./company-proxy-account').resolveCompanyProxyAccount({ dataDir: getHubDataDir(),
          pick: opts.companyProxyPick, stored: opts.companyProxyAccount, model });
      }
      opts = { ...opts, companyProxyPick: undefined, companyProxyAccount: companyProxyPin ? companyProxyPin.id : undefined };
    }
    // 这次启动实际走的线路（会话信息里的 companyRoute 等）：建会话写会话信息、结构化交接核对终端里的模型共用（G1 复审 P1-1）。
    const companyRouteFields = () => {
      const cv = getLaunchValues();
      if (!cv.COMPANY_CLI) return {};
      // 点名了 API 源的会话：线路、源 id 原样记下（恢复、侧栏标签、会话内切模型都按这个源）。
      if (apiSource) return checkTeamSource(require('./api-source-route').sessionFields(apiSource));
      const route = isClaude ? cv.CLAUDE_BACKEND : isCodex ? cv.CODEX_BACKEND : isDshCli ? (['proxy', 'api'].includes(dshLaunchConfig().dshBackend) ? dshLaunchConfig().dshBackend : null) : null;
      const upstream = route === 'proxy' ? (isClaude ? cv.CLAUDE_UPSTREAM : isCodex ? cv.CODEX_UPSTREAM : dshLaunchConfig().dshUpstream) : '';
      return ['proxy', 'api', 'local'].includes(route) ? checkTeamSource({ companyRoute: route, ...(upstream === 'gateway' ? { companyUpstream: 'gateway' } : {}),
        ...(route === 'proxy' && companyProxyPin ? { companyProxyAccount: companyProxyPin.id, companyProxyLabel: companyProxyPin.label } : {}) }) : {};
    };
    if (isDshCli && opts.deepseekRoute === 'tokenplan') {
      opts = require('./coding-model-policy').dshLaunchOptions(kind, opts, companyRouteFields());
    }
    // DSH 家目录范围：号已固定，按它算（指定不同 CodeAgent 账号的会话不串同一个共享宿主）。
    // 没落盘范围的老会话按它原来的型号算：聊天记录在那个目录里，型号下架换掉了也不能换目录。
    const scopeModel = launchModelChange ? { model: launchModelChange.from } : {};
    if (isCardSession && isDshCli) dshCardScope = opts.cardScope || cardRunMode.dshCardScope(dshLaunchConfig(), { ...opts, ...scopeModel });
    if (structuredDsh) {
      dshScopeLaunch = require('./dsh-scope').dshLaunchOpts({ ...opts, ...scopeModel }, dshLaunchConfig());
      dshTerminalLog = opts.channelDsh?.terminalLog || dshScopeLaunch.dshTerminalLog || null;
    }
    // 自动会话按真人在启动中心选好模型那样开（2026-10-20 用户：「直接模拟真人用户从启动中心点开创建」）：开起来后在 /model 菜单里
    // 选中这个号该用的模型（指定的模型 → 号池号同步定下的模型 → 个人账号纠正后的默认模型），第一条消息等选完再发。
    // 公司真机 Q-1020-14：只带 --setting-sources user 时，个人号启动 12 秒后仍把默认模型写成 deepseek 并报「模型不存在」；交互模式下只有菜单选择确定管用。
    if (isCodeAgent && codeAgentReadOnly(opts) && !opts.fixedModel) {
      // 个人账号一律选它纠正后的默认模型：新开时它就是指定模型（上面已核对），恢复时按此刻的默认照常起，不选回当初的模型。
      // 号的权限清单探测过且只有一个模型时就选它，不管 settings.json 写的什么（2026-10-20 公司真机：CodeAgent 启动时把默认模型写回 deepseek）。
      const pool = require('./codeagent-pool');
      const defaultTarget = hubDefaultTarget || (opts.purpose === 'avatar-agent' ? codeAgentRouteModel(opts) : '') || (codeagentPool ? codeAgentRouteModel(opts) || codeagentPool.model
          || pool.strictDefaultModel(pool.readSettingsModel(codeagentPool.account.dir), codeagentPool.account.models, { authoritative: !!codeagentPool.account.modelsAuthoritative }).model || ''
        : codeAgentExpectedModel({}, { configDir: codeagentConfig.configDir, single: true }));
      // 功能选型只换了后端（CodeAgent / CodeAgent-Lite）、没单独指定模型时，照旧继承助理设置里选好的模型与供应商。
      // 分身模型卡已点名供应商时按它走，不让助理同名模型的供应商盖掉（R53b）。
      const assistantRoute = ['company-assistant', 'avatar-agent'].includes(opts.purpose) && require('./feature-agent-choice').inheritsAssistantChoice(opts.featureAgentChoice)
        && !(opts.purpose === 'avatar-agent' && opts.codeagentModelProvider)
        ? require('./codeagent-assistant-route').choose(getHubDataDir(), codeagentPool ? codeagentPool.account.id : 'personal', defaultTarget,
          { configDir: codeagentConfig.configDir, explicitModel: codeAgentRouteModel(opts) }) : null;
      if (assistantRoute) opts = { ...opts, ...require('./codeagent-model-choice').routeFields(assistantRoute) };
      const target = assistantRoute?.model || defaultTarget;
      // 不需要或暂时不该开菜单时直接发问题（2026-10-21 同事公司 Hub：自动选模型 13 次全失败、每次都耽误发问题）：
      // 恢复的会话上一轮就是目标模型作答、这个号连续 3 次没选成（4 小时熔断）。见 core/codeagent-auto-pick.js。
      // 配置里写的默认模型不再作为跳过的依据（2026-10-22 用户：明明是 DeepSeek 号却按 GLM 起来，写着的值不可信）。
      let skip = null;
      // 指定供应商也服从四小时熔断：熔断期间不开菜单、不带供应商，和其他自动会话一样按 CLI 当前模型直接发问。
      // 以前这里直接报错，助理每问一个新会话，熔断 4 小时里每一问都起不来（2026-11-25 同事反馈：助理更新后用不了）；
      // 当前线路答不了时，作答里的接口错误照常由一键恢复线路的提示接住（core/company-assistant/turn-api-error.js）。
      // While the breaker is open, a provider route is dropped and the session sends with the CLI's current model instead of failing to start.
      if (opts.codeagentModelProvider) {
        const open = require('./codeagent-auto-pick').openFor(getHubDataDir(), codeagentPool ? codeagentPool.account.id : 'personal');
        if (open) {
          try { require('./codeagent-models').appendModelLog(getHubDataDir(), { event: 'pick-skipped', session: String(id).slice(0, 8), purpose: opts.purpose,
            model: target, provider: opts.codeagentModelProvider, reason: 'breaker-open-provider-dropped', until: new Date(open.until).toISOString() }); } catch { /* 只是日志 */ }
          // 记下这次按哪条线路「暂缓」：预热复用、分身复用核对线路时认它，熔断期内不因供应商被摘掉而每问重开（core/codeagent-assistant-route.js matchesSession）。
          opts = { ...opts, codeagentRouteDeferred: require('./codeagent-assistant-route').routeKey({ model: target, codeagentModelProvider: opts.codeagentModelProvider }),
            codeagentModelProvider: undefined, codeagentModelProviderLabel: undefined, codeagentModelMenuLabel: undefined };
          const until = new Date(open.until).toLocaleString('zh-CN', { hour12: false });
          try { setTimeout(() => { try { this.emit('session-notice', { sessionId: id, level: 'warning',
            message: `自动选模型暂停到 ${until}，这次没切到 ${target || '指定模型'}，先用 CodeAgent 当前模型作答。` }); } catch { /* 只是提示 */ } }, 0); } catch { /* 只是提示 */ }
        }
      }
      try {
        skip = opts.codeagentModelProvider ? null : require('./codeagent-auto-pick').skipReason({ dataDir: getHubDataDir(), account: codeagentPool ? codeagentPool.account.id : 'personal',
          isPool: !!codeagentPool, target, freshLaunch, actualModel: opts.codeagentActualModel || '' });
      } catch (error) { console.warn('[codeagent] 自动选模型的跳过判断出错，照常选：' + error.message); }
      if (skip) {
        try { require('./codeagent-models').appendModelLog(getHubDataDir(), { event: 'pick-skipped', session: String(id).slice(0, 8),
          account: require('./codeagent-default-model-guard').accountOf({ codeagentPoolAccount: codeagentPool ? codeagentPool.account.id : undefined }, getHubDataDir()).alias.replace(/\s+/g, ''), purpose: opts.purpose, model: target, reason: skip.reason, note: skip.note }); } catch { /* 只是日志 */ }
        console.log(`[codeagent] ${String(id).slice(0, 8)} 不开模型菜单（${skip.reason}）：${skip.note}`);
      }
      opts = skip ? { ...opts, model: undefined, codeagentModelPick: false, codeagentAccountModel: undefined }
        : { ...opts, model: target || undefined, codeagentModelPick: !!target, codeagentAccountModel: target || undefined };
    }
    // 手动新建的会话（启动中心）也核一次这个号的模型权限（2026-10-22 用户报：个人账号建的 codeagent 一开就报「API deepseek 错误」，
    // 手动 /model 之后才回来）：启动中心给 codeagent 收起了模型下拉，不带 --model、也不开菜单，CLI 就按自己 settings.json 里写的模型起——
    // 个人号的配置里写着 deepseek-v4-flash-0731，而它的权限只有 GLM-5.2-WX-Auto（公司真机 10-23 直查：清单权威且只有 GLM、配置写的 DS），
    // 于是每次新建都撞一遍同一个错。这里沿用自动会话那把尺（个人账号同一把 personalDefaultModel + single）：
    // 只在「配置里的值定不下权限内的模型（personalDefaultModel 不传 single 读出来是空），而权限清单能说出唯一一个模型」时替它选一次；
    // 其余一律不猜、保持原样（清单未知、清单有多个模型、配置写的值本来就在清单里或能归进清单——GLM-5.2-WX 这种分档名也算，
    // 那四种能确定的情形都轮不到这里）。选之前先看这个号的熔断，跳过了在模型日志里写清楚原因。
    // 号池号的手动会话不走这里：启动前 syncSharedConfig 已按号写好自己的模型（_resolveCodeAgentPool），没有这个问题。
    if (isCodeAgent && freshLaunch && !opts.fixedModel && !codeAgentReadOnly(opts) && !codeagentPool && !hubDefaultTarget) {
      const route = require('./codeagent-model-route');
      const readPersonal = single => {
        try { return route.personalModels({ dataDir: getHubDataDir(), personalDir: codeagentConfig.configDir, single }); }
        catch (error) { console.warn('[codeagent] 手动会话核对模型权限读不到清单，保持原样：' + error.message); return null; }
      };
      const known = readPersonal(false);
      const target = known && !known.defaultModel ? readPersonal(true)?.defaultModel || '' : '';
      if (target) {
        let skip = null;
        try {
          skip = require('./codeagent-auto-pick').skipReason({ dataDir: getHubDataDir(), account: 'personal', isPool: false, target, freshLaunch, actualModel: opts.codeagentActualModel || '' });
        } catch (error) { console.warn('[codeagent] 手动会话的选模型跳过判断出错，照常选：' + error.message); }
        try {
          require('./codeagent-models').appendModelLog(getHubDataDir(), skip
            ? { event: 'pick-skipped', session: String(id).slice(0, 8), account: '个人', model: target, reason: skip.reason, note: skip.note }
            : { event: 'launch-model', session: String(id).slice(0, 8), account: '个人', written: known.written || '(空)', use: target, reason: 'off-permission',
                note: '手动新建的会话：配置里写的模型不在这个号的权限清单里（清单权威且只有这一个模型），启动时在菜单里改选清单里那个' });
        } catch { /* 只是日志 */ }
        if (skip) console.log(`[codeagent] ${String(id).slice(0, 8)} 手动会话不开模型菜单（${skip.reason}）：${skip.note}`);
        opts = skip ? opts : { ...opts, model: target, codeagentModelPick: true, codeagentAccountModel: target };
      }
    }
    // 手动新建、又没明确选模型的会话（2026-10-25 用户）：CodeAgent 会记住上一次用的模型，新会话就接着用它；
    // 启动后打开 /model 选菜单里的第一个（core/codeagent-model-picker.js FIRST_MENU_MODEL），个人号和号池号都一样。
    // 明确选了模型、上面已按权限清单定了模型的，照原来的走；恢复、分支、自动会话不动。
    // 这个号连续选模型没成功（熔断中，core/codeagent-auto-pick.js）就不开菜单，免得每个新会话都卡在同一个菜单上。
    let codeagentPickFirst = isCodeAgent && freshLaunch && !opts.fixedModel && !codeAgentReadOnly(opts) && !shouldPickCodeAgentModel(opts);
    // 2026-10-28 用户选 A（core/codeagent-launch-model.js）：号的模型清单权威且只有 1 个就不开菜单；多个时选这个号上次在 Hub 里切到的，没有再选第一个。
    let codeagentPickTarget = require('./codeagent-model-picker').FIRST_MENU_MODEL;
    // 清单还不知道（刚装好、刚更新，开 Hub 20 秒后那次后台读取还没跑）：交给选模型那一步先等 serve 读完再定开不开菜单（2026-11-07 用户：首次会话要丝滑）。
    let codeagentPickListUnknown = false;
    if (codeagentPickFirst) {
      try {
        const launchModel = require('./codeagent-launch-model');
        const known = codeagentPool
          ? { models: codeagentPool.account.models || [], authoritative: !!codeagentPool.account.modelsAuthoritative, probeReliable: !!codeagentPool.account.modelsProbeReliable }
          : require('./codeagent-pool').accountModels(codeagentConfig.configDir, undefined, require('./codeagent-pool').personalModelsFile(getHubDataDir()));
        // CodeAgent 这次启动会用的模型：号池号是启动前同步定下的，个人号是它配置目录里记着的。
        const current = (codeagentPool && codeagentPool.model) || require('./codeagent-pool').readSettingsModel(codeagentConfig.configDir);
        const last = launchModel.lastEntry(getHubDataDir(), codeagentPool ? codeagentPool.account.id : 'personal');
        let settingsAt = 0;
        try { settingsAt = fs.statSync(path.join(codeagentConfig.configDir, 'settings.json')).mtimeMs; } catch { settingsAt = 0; }
        const choice = launchModel.chooseLaunchModel({ models: known.models, authoritative: known.authoritative, singleModelReliable: known.probeReliable, current, currentNewer: settingsAt > last.at,
          last: last.model, first: codeagentPickTarget });
        if (!choice.open) {
          codeagentPickFirst = false;
          const note = choice.reason === 'cli-remembered' ? `CodeAgent 记着的默认模型 ${choice.model} 在这个号的清单里，新会话直接用它，不开模型菜单` : '这个号只有一个模型，新会话不开模型菜单';
          try { require('./codeagent-models').appendModelLog(getHubDataDir(), { event: 'pick-skipped', session: String(id).slice(0, 8), account: codeagentPool ? '号池' : '个人', model: choice.model, reason: choice.reason, note }); } catch { /* 只是日志 */ }
        } else { codeagentPickTarget = choice.model; codeagentPickListUnknown = choice.reason === 'unknown-list'; }
      } catch (error) { console.warn('[codeagent] 新会话选模型判断出错，照旧选菜单第一个：' + error.message); }
    }
    if (codeagentPickFirst) {
      const first = codeagentPickTarget;
      let skip = null;
      try {
        skip = require('./codeagent-auto-pick').skipReason({ dataDir: getHubDataDir(), account: codeagentPool ? codeagentPool.account.id : 'personal', isPool: !!codeagentPool, target: first, freshLaunch });
      } catch (error) { console.warn('[codeagent] 选菜单第一个的跳过判断出错，照常选：' + error.message); }
      if (skip) {
        codeagentPickFirst = false;
        try { require('./codeagent-models').appendModelLog(getHubDataDir(), { event: 'pick-skipped', session: String(id).slice(0, 8), account: codeagentPool ? '号池' : '个人', model: first, reason: skip.reason, note: skip.note }); } catch { /* 只是日志 */ }
      }
    }

    if (isClaude) {
      const cv = getLaunchValues();
      const effectiveEffort = opts.effort || require('./session-creation-defaults').COMPANY_API_DEFAULT_EFFORT;
      applyClaudeSessionEnv(sessionEnv, cv, { sessionId: id, model: opts.model, companyProxyAccount: opts.companyProxyAccount, companyGatewayId: apiSourceId,
        effort: effectiveEffort, contextWindowOverride });
      if (cv.COMPANY_CLI && cv.CLAUDE_BACKEND === 'proxy' && cv.CLAUDE_UPSTREAM !== 'gateway' && !apiSourceId) {
        void require('./company-model-proxy').syncSessionEffort(getHubDataDir(), id, effectiveEffort).catch(() => {});
      }
      // 助理走部门 key：Claude Code 默认把 401 也重试 10 次（假网关实测约 4 分钟才报出来），key 错时助理一直转圈。
      // 只重试 2 次（同一实测 1 次重试 7 秒就报出），首字慢的重试仍由本机反代自己做。
      if (gatewayRoute && !sessionEnv.CLAUDE_CODE_MAX_RETRIES) sessionEnv.CLAUDE_CODE_MAX_RETRIES = '2';
      opts = { ...opts, claudeConnectionValues: cv };
      if (apiLaunch) {
        sessionEnv.CLAUDE_CONFIG_DIR = apiLaunch.home;
        opts = { ...opts, claudeConfigDir: apiLaunch.home };
        if (typeof this.deployClaudeProfileHooks === 'function') this.deployClaudeProfileHooks(apiLaunch.home);
      }
      // Attribution + auth for the Stop/UserPromptSubmit hook script (both modes)
      this._applyHubSessionEnv(sessionEnv, id);
      // 软压缩：用户目录的提醒钩子看到它，才让 AI 在断点结束本轮留标记（main/soft-compact-controller.js 只管 PTY）。
      if (require('./agent-runtime-mode').agentRuntimeMode() !== 'native') sessionEnv.CLAUDE_HUB_SOFT_COMPACT = '1';
      // Propagate data-dir override so the statusline script writes its cache
      // into the isolated test dir instead of the production ~/.ai-hub-community.
      if (process.env.CLAUDE_HUB_DATA_DIR) {
        sessionEnv.CLAUDE_HUB_DATA_DIR = process.env.CLAUDE_HUB_DATA_DIR;
      }
    } else if (isCodeAgent) {
      // 配置目录（相当于 CLAUDE_CONFIG_DIR）显式交给 CLI；证书与代理由它自己的 .bat 包装处理，这里不动代理。
      sessionEnv[codeagentConfig.configDirEnv] = codeagentConfig.configDir;
      // 同事电脑上的 CodeTeam 也往同一份 settings.json 登记 hook，它只认 CODEAGENT_HUB_*。
      // 从 CodeTeam 里启动的 Hub 会继承这些变量，清掉才不会把我们的会话事件投给它。
      for (const key of Object.keys(sessionEnv)) {
        if (/^CODEAGENT_HUB_/.test(key) || key === 'CODEAGENT3_LAUNCHER_PID') delete sessionEnv[key];
      }
      this._applyHubSessionEnv(sessionEnv, id);
      if (process.env.CLAUDE_HUB_DATA_DIR) sessionEnv.CLAUDE_HUB_DATA_DIR = process.env.CLAUDE_HUB_DATA_DIR;
      // 它的界面框架（opentui）只看 WT_SESSION 是否非空来判断「推荐终端」，空就一直挂一条
      // 「当前终端非推荐终端」黄条（2026-10-09 公司真机）。Hub 的终端是完整的 ConPTY + 真彩色，补一个占位值；
      // 只给 Code Agent，其他 CLI 可能据此假设 Windows Terminal 的专有能力。
      if (process.platform === 'win32' && !sessionEnv.WT_SESSION) sessionEnv.WT_SESSION = 'ai-hub';
    } else if (isDeepSeekClaude) {
      // 接入方式缺 Key 时这里直接报错，不静默换另一条；配置目录里有 Claude 登录信息也拒绝启动。
      // 唯一的例外与 DeepSeek 旧 Harness 一致（core/token-plan-fallback.js）：选了 Token Plan、本月额度
      // 已用完、且配了 DeepSeek API Key 时，这次启动改走官方 API，并在界面上明说；额度重置后下一条消息切回。
      const requestedRoute = deepseekClaude.normalizeRoute(opts.deepseekRoute) || deepseekClaude.DEFAULT_ROUTE;
      if (opts.deepseekRoute && !deepseekClaude.normalizeRoute(opts.deepseekRoute)) throw new Error('DeepSeek 接入方式无效，未启动会话');
      const planRoute = requestedRoute === 'tokenplan'
        ? require('./token-plan-fallback').resolveRoute({ config: getConfig(), dataDir: getHubDataDir(), kind })
        : null;
      const activeRoute = planRoute && planRoute.route === 'deepseek' ? 'api' : requestedRoute;
      deepseekClaudeLaunch = deepseekClaude.applyLaunchEnv(sessionEnv, {
        route: activeRoute, model: opts.model, config: getConfig(), baseEnv: process.env,
      });
      deepseekClaudeLaunch.requestedRoute = requestedRoute;
      if (activeRoute !== requestedRoute) {
        deepseekClaudeLaunch.notice = require('./token-plan-fallback').deepseekRouteNotice(
          deepseekClaude.displayName(opts.model, 'api'), getHubDataDir());
      } else if (planRoute && planRoute.waitForReset) {
        deepseekClaudeLaunch.notice = require('./token-plan-fallback').waitNotice(getHubDataDir(), { missingKey: planRoute.missingKey });
      }
      this._applyHubSessionEnv(sessionEnv, id);
      if (process.env.CLAUDE_HUB_DATA_DIR) sessionEnv.CLAUDE_HUB_DATA_DIR = process.env.CLAUDE_HUB_DATA_DIR;
    } else if (isDeepSeekLegacy) {
      const cv = getLaunchValues();
      clearProxyEnv(sessionEnv);
      sessionEnv.ANTHROPIC_BASE_URL = 'https://api.deepseek.com/anthropic';
      sessionEnv.ANTHROPIC_AUTH_TOKEN = cv.DEEPSEEK_API_KEY;
      delete sessionEnv.ANTHROPIC_API_KEY;
      delete sessionEnv.ANTHROPIC_API_BASE_URL;
      sessionEnv.CLAUDE_CONFIG_DIR = deepseekClaude.configDir({ ...process.env, AI_HUB_DEEPSEEK_CLAUDE_CONFIG_DIR: '' });
      this._applyHubSessionEnv(sessionEnv, id);
      if (process.env.CLAUDE_HUB_DATA_DIR) sessionEnv.CLAUDE_HUB_DATA_DIR = process.env.CLAUDE_HUB_DATA_DIR;
    } else if (webRoute) {
      clearProxyEnv(sessionEnv);
      const isolation = require('./chatgpt-isolation').isolatedPaths();
      sessionEnv.CODEX_HOME = isolation.codexHome;
      sessionEnv.CODEX_CHATGPT_WEB_HOME = isolation.runtime;
      delete sessionEnv.OPENAI_BASE_URL;
      delete sessionEnv.OPENAI_API_KEY;
      delete sessionEnv.CODEX_API_KEY;
    } else if (isGemini || isCodex) {
      const cv = getLaunchValues();
      if (isCodex && isCodexApiBackend(cv)) {
          // Codex API 模式必须直连，否则代理 60s idle 切长任务
        clearProxyEnv(sessionEnv);
        require('./company-model-proxy').applyNoProxy(sessionEnv); // chat 协议经本机转换口（127.0.0.1），不走代理
        sessionEnv.CODEX_HOME = getCodexApiHome();
      } else if (!(isCodex && cv.COMPANY_CLI)) {
        if (isCodex) {
          if (opts.meetingId && !opts.codexProfile) {
            // 群聊 Codex 统一用默认 ~/.codex/，记忆汇合到一处方便管理
            // 跟 Hub 直开 Codex 共享 1.9MB 历史记忆库
            delete sessionEnv.CODEX_HOME;
          } else {
            // 非群聊（Hub 直开 Codex）保留原有 profile 逻辑
            codexProfile = resolveCodexSubscriptionProfile(cv, opts.codexProfile);
            if (codexProfile.home) {
              sessionEnv.CODEX_HOME = codexProfile.home;
            } else {
              delete sessionEnv.CODEX_HOME;
            }
          }
        }
        // Gemini 走 google.com / Codex 订阅走 openai.com，需走代理过 GFW
        applyProxyEnv(sessionEnv, cv.CLAUDE_PROXY);
      }
    } else if (isDeepSeek) {
      const cv = getLaunchValues();
      // V4.1 Flash / V4 Pro 的 Responses API 国内直连。Key 只走 env_key，不落进
      // config.toml / auth.json；CODEX_HOME 在拿到真实 cwd 后再生成。
      clearProxyEnv(sessionEnv);
      sessionEnv.DEEPSEEK_API_KEY = cv.DEEPSEEK_API_KEY;
      delete sessionEnv.ANTHROPIC_API_KEY;
      delete sessionEnv.ANTHROPIC_API_BASE_URL;
      delete sessionEnv.ANTHROPIC_BASE_URL;
      delete sessionEnv.ANTHROPIC_AUTH_TOKEN;
      delete sessionEnv.CLAUDE_CONFIG_DIR;
    } else if (isKimi) {
      // Kimi Code 会员登录与会话目录由官方 CLI 管理；国内端点默认直连，
      // 避免继承 Hub 的 Gemini/Codex 海外代理后让长流式请求被中途切断。
      clearProxyEnv(sessionEnv);
      // 选了 Hub 线路（公司模型、自有接口等）：会话专属 KIMI_CODE_HOME + 钥匙变量；卡片和终端用同一份（core/kimi-acp-profile.js）。
      // 卡片方式（structuredKimi）的启动参数由卡片自己算（buildKimiAcpOptions），这里不再先按终端写一遍配置（审查 P3-1）。
      if (!structuredKimi) {
        kimiLaunch = require('./kimi-acp-profile').terminalLaunch({ ...opts, id }, getConfig(), getHubDataDir(), sessionEnv);
        // 终端也清掉会带偏模型、放宽权限的 KIMI_* 变量并关自动更新（和卡片同一份规则，审查 P1-4）。
        require('./kimi-acp-profile').scrubKimiEnv(sessionEnv, kimiLaunch.hubRoute);
        Object.assign(sessionEnv, kimiLaunch.env);
        // 群聊成员预先信任群工作目录，不弹信任框（core/kimi-acp-profile.js groupMemberTrustEnv）。
        Object.assign(sessionEnv, require('./kimi-acp-profile').groupMemberTrustEnv(opts));
      }
    }

    // Merge extra env vars (used by TeamSessionManager for MCP config etc.)
    if (opts.extraEnv) {
      Object.assign(sessionEnv, opts.extraEnv);
      require('./project-mcp-neutral').registerSessionKeys(sessionEnv, opts.extraEnv);
    }
    require('./windows-powershell').ensurePowerShellPath(sessionEnv);
    if (antigravityProfile) {
      const accountEnv = require('./antigravity-subscription-profiles').applyProfileEnv(sessionEnv, antigravityProfile);
      for (const key of Object.keys(sessionEnv)) if (!Object.hasOwn(accountEnv, key)) delete sessionEnv[key];
      Object.assign(sessionEnv, accountEnv);
    }

    let claudeProfile = null;
    if (isClaude && !apiLaunch && !getConfig().companyCli && getConfig().claudeBackend !== 'api') {
      const profileTools = require('./claude-subscription-profiles');
      // 这台电脑还没有任何 Claude 账号登录过、用的是默认账号：按普通 Claude 启动，让 CLI 自己走登录流程（自动换号此时无号可换）
      // （2026-10-28：新装用户的第一个会话在准备独立运行目录时就报「Claude 登录或配置文件无法读取」，建不出来）。专用账号、自动换号照旧。
      const defaultNeverLoggedIn = profileTools.firstLoginExempt(opts, getConfig());
      const managedAccount = !defaultNeverLoggedIn && (opts.claudeAutoSwitch === true || opts.claudeAccountSwitchable === true || !!opts.claudeRuntimeHome);
      if (managedAccount && !channelPlan.primary && require('./agent-runtime-mode').agentRuntimeMode() !== 'pty') {
        throw new Error('Claude 自动换号会话需要原生 PTY 模式，未切换后端');
      }
      claudeProfile = profileTools.profileForSession(managedAccount && opts.claudeRuntimeHome
        ? { ...opts, claudeProfile: opts.claudeContextProfile, claudeConfigDir: undefined } : opts, getConfig());
      if (claudeProfile.configDir) sessionEnv.CLAUDE_CONFIG_DIR = claudeProfile.home;
      else delete sessionEnv.CLAUDE_CONFIG_DIR;
      let runtimeHome = claudeProfile.home;
      if (managedAccount) {
        // Acquire the source native identity before reading/copying its history.
        // Keep this claim in addition to the runtime-directory identity below.
        this._claimNativeOpenIdentity(id, kind, opts, { ...sessionEnv, CLAUDE_CONFIG_DIR: claudeProfile.home });
        const contextProfile = claudeProfile;
        const currentProfile = profileTools.resolveProfile(getConfig(), opts.claudeProfile || contextProfile.id);
        const runtime = require('./claude-account-runtime').prepareRuntime({ root: getHubDataDir(), sessionId: id,
          profile: contextProfile, currentProfile, opts, cwd: opts.cwd || process.cwd(), env: sessionEnv });
        runtimeHome = runtime.home;
        claudeProfile = profileTools.resolveProfile(getConfig(), runtime.marker.profile);
        // The CLI must start with the device id of the account it is logged in as.
        require('./claude-account-runtime').ensureRuntimeIdentitySync(runtime.home, claudeProfile);
        require('./claude-account-runtime').applyRuntimeEnv(sessionEnv, runtime.home);
        opts = { ...opts, claudeContextProfile: contextProfile.id, claudeRuntimeHome: runtime.home,
          claudeAuthGeneration: runtime.marker.generation, claudeAutoSwitch: opts.claudeAutoSwitch === true };
      }
      // 独立账号目录也要有 Hub 的 hook 与额度上报 statusLine（2026-10-24：第二账号一直没装，额度和状态都收不到）。
      if ((managedAccount || claudeProfile.configDir) && typeof this.deployClaudeProfileHooks === 'function') {
        try { this.deployClaudeProfileHooks(runtimeHome, { managed: managedAccount }); }
        catch (error) {
          if (managedAccount) throw new Error('自动换号所需的 Claude 状态 hook 部署失败：' + error.message);
          console.warn(`[claude-profile] ${claudeProfile.id} hook：${error.message}`);
        }
      }
      sessionEnv.CLAUDE_HUB_CLAUDE_PROFILE = claudeProfile.id;
      sessionEnv.CLAUDE_HUB_CLAUDE_SCOPE = require('./claude-subscription-profiles').usageScope(getConfig(),claudeProfile.id);
      require('./claude-subscription-profiles').applyNetworkEnv(sessionEnv,getConfig());
      let claudeNetworkEnv = require('./claude-account-network').environment(claudeProfile);
      if (claudeNetworkEnv && !channelPlan.primary && require('./agent-runtime-mode').agentRuntimeMode() !== 'pty') {
        throw new Error('绑定专用出口的 Claude 账号需要原生 PTY 模式，已停止启动');
      }
      if (claudeNetworkEnv) {
        // 2026-10-26 红线：账号目录的 settings.json env 优先于继承的环境变量。不写死专线，
        // 任何不带 Hub 覆盖层启动的 Claude（Python 嵌套调用、手开终端）都会带着该账号从共享出口出去。
        // 写不进去就不启动。
        for (const home of new Set([claudeProfile.home, runtimeHome].filter(Boolean))) {
          try { require('./claude-account-network').pinSettingsEgress(home, claudeNetworkEnv); }
          catch (error) { throw new Error(`无法把 ${claudeProfile.label || claudeProfile.id} 的配置固定到专用出口，已停止启动：${error.message}`); }
        }
        // 2026-10-26：专用出口的代理与私有 CA 只给 Claude 本体；否则 git/gh/curl/pip 全部失败，Node 工具的杂流量也跑进账号专线。
        // 只影响命令行工具：准备失败时照常启动（Claude 本体仍走专线），不因它挡住会话。
        try {
          let normalEnv = {};
          try { normalEnv = require('./claude-subscription-profiles').sharedNetworkEnv(getConfig()); }
          catch (error) { console.warn('[claude-egress] 主账号网络设置不可读，命令行工具不设代理：' + error.message); }
          const childEnvFile = require('./claude-account-network').prepareChildShellEnv({
            directory: path.join(getHubDataDir(), 'account-network-settings'), sessionId: id, strictEnv: claudeNetworkEnv, normalEnv });
          sessionEnv.CLAUDE_ENV_FILE = childEnvFile;
          claudeNetworkEnv = { ...claudeNetworkEnv, CLAUDE_ENV_FILE: childEnvFile };
        } catch (error) { console.warn('[claude-egress] 命令行工具环境未准备：' + error.message); }
      }
      // 2026-10-29 起可跨出口换号：从专线号换到共享号后，会话目录 settings.json 里还留着专线。
      // 不经 Hub 覆盖层启动的 Claude 会用共享号的登录走专线出去，所以启动前先改回共享出口；确定不了就不启动。
      if (!claudeNetworkEnv && managedAccount) {
        const tools = require('./claude-subscription-profiles'), config = getConfig();
        try {
          require('./claude-account-network').alignRuntimeEgress({ home: runtimeHome, profile: claudeProfile,
            profiles: tools.normalizeProfiles(config.claudeSubscriptionProfiles).map(p => { try { return tools.resolveProfile(config, p.id); } catch { return p; } }),
            sharedEnv: tools.sharedNetworkEnv(config) });
        } catch (error) { throw new Error(`无法确认 ${claudeProfile.label || claudeProfile.id} 的网络出口，已停止启动：${error.message}`); }
      }
      // 共享出口账号（主账号、第二账号）：把代理也写进 Hub 的 --settings 覆盖层。
      // 它的优先级高于项目里的 .claude/settings*.json，项目配置改不动这两个号的出口。
      let claudeSharedNetworkEnv = null;
      if (!claudeNetworkEnv) {
        const shared = require('./claude-subscription-profiles').sharedNetworkEnv(getConfig());
        if (shared.HTTPS_PROXY) claudeSharedNetworkEnv = Object.fromEntries(Object.entries(shared)
          .filter(([key]) => [...require('./claude-account-network').PROXY_KEYS, 'NO_PROXY', 'no_proxy'].includes(key)));
      }
      opts = {...opts, claudeProfile:claudeProfile.id, claudeConfigDir:runtimeHome, claudeNetworkEnv, claudeSharedNetworkEnv};
    }

    // 隔离实例即使跳过 hook，主题和个人规则仍会写入配置目录。没有指定配置时用隔离 home。
    const testHome = isClaude && require('./data-dir').isolatedCliHome();
    if (testHome && !sessionEnv.CLAUDE_CONFIG_DIR) {
      sessionEnv.CLAUDE_CONFIG_DIR = path.join(testHome, '.claude');
    }

    const accountLogin = kind === 'powershell' && opts[require('./account-login-terminal').AUTH_TERMINAL];
    const nativeCodeAgent = kind === 'powershell' && opts[require('./codeagent-native-terminal').NATIVE_TERMINAL];
    const shellArgs = nativeCodeAgent ? nativeCodeAgent.args : accountLogin ? accountLogin.args : isAgent ? ['-NoProfile', '-NoLogo'] : [];
    if (accountLogin) {
      // Replace, not merge: a subscription login must never inherit another account or API key.
      for (const key of Object.keys(sessionEnv)) delete sessionEnv[key];
      Object.assign(sessionEnv, accountLogin.env);
    }
    // cwd fallback order: opts.cwd (if exists) -> user home. We stat-check to
    // avoid node-pty failing if the stored cwd was later deleted/moved.
    //
    // 2026-07-29 三方审查：workspace 迁到 C:\Workspace 之后，唤醒一个 cwd 已失效的休眠会话会
    // 悄悄落回 Home 起 PTY——UI 零提示、session 记录还显示旧路径，于是「规则没注入 / 记忆
    // 是空的 / 产物写错地方」在 Home 这个聚合根上同时发生，而现场没有任何线索指向 cwd。
    // fallback 本身要保留（否则 node-pty 直接抛错更难用），但必须留痕：日志 + 会话上标记，
    // 让 UI 能把「这个会话已回落到 Home」显示出来。
    let spawnCwd = opts.cwd;
    // dormant 会话若上一轮已经回落，后续 resume 的 cwd=Home 本身是有效目录，必须把
    // 原始失败路径继续带着，否则警告会在第二次唤醒时凭空消失。
    let cwdFellBack = opts.cwdFellBackFrom ? String(opts.cwdFellBackFrom) : null;
    if (spawnCwd) {
      try {
        if (!fs.statSync(spawnCwd).isDirectory()) throw new Error('cwd is not a directory');
      } catch {
        cwdFellBack = spawnCwd;
        spawnCwd = null;
      }
    }
    if (!spawnCwd) {
      if (nativeCodeAgent) throw new Error('工作目录不可用，请重新选择本机目录。');
      spawnCwd = process.env.USERPROFILE || process.env.HOME || '.';
      if (cwdFellBack) {
        console.warn(`[cwd] 会话 ${id} 的 cwd 已失效，回落到 ${spawnCwd}：${cwdFellBack}`);
      }
    }

    if (isCodex && cwdFellBack) throw new Error('Codex 工作目录不存在，未启动：' + cwdFellBack);
    if (qwenTerminal) {
      // 线路、钥匙、会话目录、信任清单都按这次的档写好；会话环境整份换成清理过的（会改模型、地址、权限的 QWEN_* / OPENAI_* 等不带进去）。
      qwenLaunch = require('./qwen-acp-profile').terminalLaunch({ ...opts, id, cwd: spawnCwd }, getConfig(), getHubDataDir(), sessionEnv);
      for (const key of Object.keys(sessionEnv)) delete sessionEnv[key];
      Object.assign(sessionEnv, qwenLaunch.env);
    }
    if (zcodeTerminal) {
      // 线路、会话目录、钩子都按这次的档写好；会话环境整份换成清理过的（会改模型、地址、登录的 ZCODE_* / OPENAI_* 等不带进去）。
      zcodeLaunch = require('./zcode-acp-profile').terminalLaunch({ ...opts, id, cwd: spawnCwd }, getConfig(), getHubDataDir(), sessionEnv);
      for (const key of Object.keys(sessionEnv)) delete sessionEnv[key];
      Object.assign(sessionEnv, zcodeLaunch.env);
    }

    // 用启动器本次的解析结果，不能再用安装扫描否决用户的包装脚本。独立账号和 API 档已在上面部署。
    let claudePtyExe, resolvedCardLaunch;
    let prepareClaudeConfig = true;
    if (this.deployClaudeSessionHooks && ((isClaude && !apiLaunch && !claudeProfile?.configDir && !opts.claudeRuntimeHome)
        || isDeepSeekLegacy || isDeepSeekClaude)) {
      const dir = claudeSessionConfigDir(sessionEnv);
      let executable;
      if (isPtyAgent) {
        claudePtyExe = claudePtyExecutable(sessionEnv);
        executable = claudePtyExe;
      } else if (process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE && process.env.CLAUDE_HUB_DATA_DIR) {
        executable = process.execPath;
      } else if (structuredClaude || usesCardDriver) {
        resolvedCardLaunch = cardRunMode.claudeCardLaunch(sessionEnv);
        executable = resolvedCardLaunch.executable;
      } else {
        executable = nativeClaudeOnPath(sessionEnv, spawnCwd);
      }
      this.deployClaudeSessionHooks(dir, isDeepSeekLegacy || isDeepSeekClaude, executable);
      // 未解析时照原路启动或报错，不能由个人规则、信任设置或主题顺手建出空目录。
      prepareClaudeConfig = !!executable || fs.existsSync(dir);
    }

    // Claude 与旧 DeepSeek-Claude 的入口从这里把 cwd 的
    // memory 桶链到规范记忆库，否则每个 _scratch\inbox-* 都是零记忆开局。
    // 不能让 Codex / Kimi / PowerShell 的启动顺带迁移 Claude 的记忆目录：这段逻辑现在
    // 可能合并真实目录并换 junction，必须只由真正消费该机制的 CLI 触发。
    // 隔离 Hub / E2E 不碰用户主目录的记忆库。
    let memoryLinkWarning = null;
    if (!process.env.CLAUDE_HUB_DATA_DIR) {
      if (prepareClaudeConfig && (isClaude || isDeepSeekLegacy || isDeepSeekClaude)) {
        // ensureMemoryLink **从不 throw** —— 四种保护（错链 / 非普通文件 / memory 是文件 /
        // 锁竞争）全部收进 result.errors 返回。原先这里只写了个 catch 就把返回值丢了，
        // 于是那些保护一条都到不了用户：会话照常起，记忆却接在错误的库上或压根没接，
        // 现场没有任何线索。而同一轮里 cwd 回落已经有了完整的留痕链路，标准不该不一致。
        try {
          const memResult = ensureMemoryLink(spawnCwd, {
            projectRootDirs: [isDeepSeekLegacy || isDeepSeekClaude ? '.claude-deepseek' : '.claude'],
          });
          if (memResult && memResult.errors.length) {
            memoryLinkWarning = memResult.errors.join('；');
            console.warn('[memory] link 未完成：', memoryLinkWarning);
          }
          if (memResult && (memResult.merged.length || memResult.conflicts.length)) {
            console.log(`[memory] 回收孤岛：并入 ${memResult.merged.length} 条，冲突另存 ${memResult.conflicts.length} 条`);
          }
        } catch (error) {
          memoryLinkWarning = error && error.message ? error.message : String(error);
          console.warn('[memory] ensureMemoryLink failed:', memoryLinkWarning);
        }
      }
      // Missing workspace rules are supplied by the shared submission path;
      // launching Kimi must not manufacture another AGENTS.md in its cwd.
    }

    if (isClaude) {
      const cv = getLaunchValues();
      opts.model = resolveClaudeLaunchModel(cv, opts.model, apiSourceId); // 命名 API 源按它自己的模型表解析（G1 复核）
    }

    let codexSessionsRoot = null;
    let codexPtySqliteHome = null;
    if (webRoute) {
      codexSessionsRoot = path.join(sessionEnv.CODEX_HOME, 'sessions');
    } else if (isDeepSeek && !isDeepSeekLegacy) {
      const profile = ensureDeepSeekCodexProfile(spawnCwd);
      sessionEnv.CODEX_HOME = profile.codexHome;
      codexSessionsRoot = path.join(profile.codexHome, 'sessions');
      codexProfile = { id: 'deepseek-api', label: 'DeepSeek API · Codex' };
    } else if (isCodex) {
      const cv = getLaunchValues();
      const selectedSubscriptionProfile = globalAccount ? { ...globalAccount,home:globalAccount.home } : codexProfile
        || (!cv.COMPANY_CLI && !opts.meetingId ? resolveCodexSubscriptionProfile(cv, opts.codexProfile) : null);
      const isolatedDataDir = process.env.CLAUDE_HUB_DATA_DIR || '';
      const selectedProfileHome = selectedSubscriptionProfile && selectedSubscriptionProfile.home;
      let selectedProfileHomeAllowed = !!selectedProfileHome;
      if (selectedProfileHomeAllowed && isolatedDataDir) {
        const testRoot = path.dirname(path.resolve(isolatedDataDir));
        const relative = path.relative(testRoot, path.resolve(selectedProfileHome));
        selectedProfileHomeAllowed = relative === ''
          || (!relative.startsWith('..') && !path.isAbsolute(relative));
        if(!selectedProfileHomeAllowed && opts.codexProfile) throw new Error('选定 Codex 账号不在隔离目录内，未替换账号或启动会话');
      }
      if (cv.COMPANY_CLI && cv.CODEX_BACKEND === 'proxy') {
        // 公司模型：独立的 Codex home，提供方指向本机反代；Key 放在会话环境变量里，按会话粘号。
        require('./company-model-proxy').applyCodexEnv(sessionEnv, { dataDir: getHubDataDir(), sessionId: id, contextWindowOverride,
          model: resolveCodexLaunchModel(cv, opts.model, apiSourceId), projectDir: spawnCwd, account: opts.companyProxyAccount, gateway: cv.CODEX_UPSTREAM === 'gateway', gatewayId: apiSourceId, effort: opts.effort });
        codexSessionsRoot = path.join(sessionEnv.CODEX_HOME, 'sessions');
      } else if (isCodexApiBackend(cv)) {
        // config.toml 里的默认模型也写这次选的那个（一个接口多个模型，R45-3 审查 P2-1）。
        sessionEnv.CODEX_HOME = ensureCodexApiProfile(cv.COMPANY_CLI && opts.model ? { ...cv, CODEX_API_MODEL: resolveCodexLaunchModel(cv, opts.model) } : cv, spawnCwd, contextWindowOverride);
        // chat 协议经本机转换口（127.0.0.1）：同事电脑普遍挂公司代理，Codex 连本机不能被代理环境变量带走。
        require('./company-model-proxy').applyNoProxy(sessionEnv);
        // API 模式 codex 把 rollout 写到 isolated home（不写 ~/.codex/sessions）。
        // 记到 info 让 transcript-tap 注册时把这个 root 加进 CodexTap 的扫描列表。
        codexSessionsRoot = path.join(sessionEnv.CODEX_HOME, 'sessions');
      } else if (cv.COMPANY_CLI) {
        // The CLI's own home/login stays authoritative without an API override.
        if (sessionEnv.CODEX_HOME) codexSessionsRoot = path.join(sessionEnv.CODEX_HOME, 'sessions');
      } else if (selectedProfileHomeAllowed) {
        codexProfile = selectedSubscriptionProfile;
        sessionEnv.CODEX_HOME = selectedProfileHome;
        ensureCodexCwdTrusted(spawnCwd, selectedProfileHome);
        codexSessionsRoot = path.join(selectedProfileHome, 'sessions');
      } else if (process.env.CLAUDE_HUB_DATA_DIR && process.env.CODEX_HOME) {
        // A test Hub's isolation boundary applies to ordinary Codex sessions
        // too, not only meeting members. Falling through to the default
        // subscription profile silently writes credential-backed diagnostics
        // into the real ~/.codex session store.
        sessionEnv.CODEX_HOME = process.env.CODEX_HOME;
        ensureCodexCwdTrusted(spawnCwd, process.env.CODEX_HOME);
        codexSessionsRoot = path.join(process.env.CODEX_HOME, 'sessions');
        if (selectedProfileHome && !selectedProfileHomeAllowed) {
          console.warn(`[codex] isolated Hub ignored external profile home: ${selectedProfileHome}`);
        }
      } else if (opts.meetingId) {
        delete sessionEnv.CODEX_HOME;
        ensureCodexCwdTrusted(spawnCwd);
        // codexSessionsRoot 保持 null，让 CodexTap 扫默认 ~/.codex/sessions
      } else {
        codexProfile = selectedSubscriptionProfile || resolveCodexSubscriptionProfile(cv, opts.codexProfile);
        if (codexProfile.home) {
          sessionEnv.CODEX_HOME = codexProfile.home;
          ensureCodexCwdTrusted(spawnCwd, codexProfile.home);
          // 非默认订阅账号也有独立 rollout root，否则 CodexTap 只扫 ~/.codex/sessions。
          codexSessionsRoot = path.join(codexProfile.home, 'sessions');
        } else {
          delete sessionEnv.CODEX_HOME;
          ensureCodexCwdTrusted(spawnCwd);
        }
      }
      // 换账号后恢复/分叉旧会话：凭据跟新账号，线程索引留在原历史所在的账号，
      // 否则 `codex resume <sid>` 在新账号里报 "No saved session found"。
      // 只作用于这一条 resume/fork 命令（-c sqlite_home），不写进 PTY 的 shell 环境：
      // CLI 退出后在同一终端里新开的 codex 必须回到当前账号自己的索引。
      const historyHome = opts.codexHistoryStorageHome;
      const liveHome = sessionEnv.CODEX_HOME || path.join(os.homedir(),'.codex');
      if (isPtyAgent && followsGlobalAccount && historyHome && (opts.codexForkSid || (opts.useResume && opts.codexSid))
          && path.toNamespacedPath(path.resolve(historyHome)).toLowerCase() !== path.toNamespacedPath(path.resolve(liveHome)).toLowerCase()) {
        codexPtySqliteHome = require('./codex-global-account')
          .historySqliteHomeSync(historyHome, opts.nativeRuntime && opts.nativeRuntime.sqliteHome, sessionEnv);
        // 以 PowerShell 双引号包 TOML 字面量字符串传参；这些字符无法无歧义地穿过两层引用。
        if (/['"`$\r\n]/.test(codexPtySqliteHome)) throw new Error('旧 Codex 历史目录含引号或 $，无法安全传给 CLI，未恢复');
      }
    }

    // 写作成员换到只为写作准备的 Codex 配置目录：没有全局个人规则、记忆、技能清单与插件
    // （2026-10-11 用户要求写作成员的上下文完全为写作而生，见 core/writing/codex-writing-home.js）。
    //   - 升级前建的写作会话，记录还在原账号目录里：恢复它时留在原目录，免得按 id 找不到
    //   - 换账号后恢复写作会话：原历史在另一个账号的写作目录里，沿用 Hub 的跨账号恢复（-c sqlite_home）
    //   - 原生回退后端会按全局账号把 CODEX_HOME 换回账号目录，写作目录在那里接不住，原生模式不换
    // 准备失败时会话照常启动，但在状态栏写明「写作上下文降级」，不静默。
    let writingCodexHome = null;
    let writingContextWarning = opts.sceneWarning || null;

    let codexAccountRuntime = null;
    if (followsGlobalAccount && isPtyAgent && (opts.codexAccountPinned || opts.codexRuntimeHome)
        && !require('./session-scenes').isCleanPurpose(opts.purpose)) {
      const accounts = require('./codex-global-account');
      const config = accounts.currentConfig();
      const contextProfile = accounts.resolveAccount({...config,
        codexSubscriptionProfile:opts.codexContextProfile || globalAccount.id});
      const resumeId = opts.codexForkSid || (opts.useResume && opts.codexSid);
      const historyHome = resumeId ? opts.codexHistoryStorageHome || path.dirname(opts.codexSessionsRoot) : undefined;
      const sqliteHome = opts.channelSqliteHome || (resumeId ? accounts.historySqliteHomeSync(historyHome,
        opts.codexHistorySqliteHome || opts.nativeRuntime?.sqliteHome,sessionEnv) : undefined);
      codexAccountRuntime = require('./codex-account-runtime').prepareRuntime({dataDir:getHubDataDir(),
        sessionId:id,profile:globalAccount,contextProfile,runtimeHome:opts.codexRuntimeHome,historyHome,sqliteHome});
      const accountEnv = require('../main/codex-account-namespace').cleanCodexAccountEnv(sessionEnv);
      for (const key of Object.keys(sessionEnv)) if (!Object.hasOwn(accountEnv,key)) delete sessionEnv[key];
      sessionEnv.CODEX_HOME = codexAccountRuntime.home;
      codexPtySqliteHome = sqliteHome || codexAccountRuntime.home;
      sessionEnv.CODEX_SQLITE_HOME = codexPtySqliteHome;
      if (/['"`$\r\n]/.test(codexPtySqliteHome)) throw new Error('Codex 历史目录含无法安全传递的字符，未启动');
      opts = {...opts,codexRuntimeHome:codexAccountRuntime.home,
        codexContextProfile:codexAccountRuntime.contextProfile,codexAuthGeneration:codexAccountRuntime.generation,
        codexHistoryStorageHome:historyHome || codexAccountRuntime.home,codexHistorySqliteHome:codexPtySqliteHome,
        codexSessionsRoot:resumeId ? opts.codexSessionsRoot : path.join(codexAccountRuntime.home,'sessions')};
      ensureCodexCwdTrusted(spawnCwd,codexAccountRuntime.home);
    }
    const isNativeClaude = (isClaude && nativeAgentRuntime) || isDeepSeekLegacy;
    // 个人规则同步与运行时无关：PTY 与原生的 Claude 都读同一个 CLAUDE_CONFIG_DIR。
    const contextKind = isCodexRuntime ? 'codex' : (isClaude || isDeepSeekLegacy || isDeepSeekClaude) ? 'claude' : isKimi ? 'kimi' : isGemini ? 'gemini' : null;
    let userContextWarning = null;
    if(opts.assistantMcpEntry) require('./hub-assistant/project-tools').configureProjectTools(kind,{...opts,id},spawnCwd);
    // 写作成员不加载个人规则（Claude 关了 CLAUDE.md，Codex 用写作专用目录），不必往原配置目录同步规则；
    // Codex 写作目录仍要同步个人守卫 hooks（instructions:false 只同步守卫）。
    if (prepareClaudeConfig && contextKind && !(require('./session-scenes').isCleanPurpose(opts.purpose) && contextKind !== 'codex')) {
      const contextHome = contextKind === 'codex' ? sessionEnv.CODEX_HOME || path.join(os.homedir(),'.codex')
        : contextKind === 'claude' ? sessionEnv.CLAUDE_CONFIG_DIR || path.join(os.homedir(),'.claude')
        : contextKind === 'kimi' ? sessionEnv.KIMI_CODE_HOME || path.join(os.homedir(),'.kimi-code') : path.join(sessionEnv.GEMINI_CLI_HOME || os.homedir(),'.gemini');
      const context = require('./agent-user-context').syncNativeUserContext({kind:contextKind,nativeHome:contextHome,env:sessionEnv,dataDir:getHubDataDir(),
        instructions: !writingCodexHome});
      userContextWarning = context?.warning || null;
    }
    if (followsGlobalAccount) codexSessionsRoot = opts.codexSessionsRoot;
    if (writingCodexHome) codexSessionsRoot = path.join(writingCodexHome, 'sessions');
    if (isCodexRuntime) {

      for (const key of ['CODEX_THREAD_ID','CODEX_SESSION_ID','CLAUDE_HUB_SESSION_ID',
        'CLAUDE_HUB_PORT','CLAUDE_HUB_TOKEN','CLAUDE_HUB_TEAM_TOKEN','AI_TEAM_HUB_CALLBACK_URL']) delete sessionEnv[key];
      // 公司版卡片 Codex 使用独立 app-server。保留本会话的命令身份，原生协议仍跳过 PTY hook。
      const codingCommand = require('./coding-driver').supports({ ...opts, kind, ...companyRouteFields() });
      if (!isNativeCodex || codingCommand) {
        // PTY Codex 的状态与卡片绑定都靠 hook：session-hub-hook.py 只认这三个变量。
        this._applyHubSessionEnv(sessionEnv, id);
        if (isNativeCodex) sessionEnv.CLAUDE_HUB_NATIVE_PROTOCOL = '1';
        if (process.env.CLAUDE_HUB_DATA_DIR) sessionEnv.CLAUDE_HUB_DATA_DIR = process.env.CLAUDE_HUB_DATA_DIR;
      }
    }
    let claudePtyLaunch = null;
    if (isClaude && isPtyAgent) {
      // 与 PTY 时代（8c5c6928）相同：spawn 前预写 projects[cwd].hasTrustDialogAccepted，
      // 信任框根本不出现；写在 CLI 起来之前，没有与运行中 CLI 的竞态。
      // 附加目录（Hub 聊天记录 / 项目档案，及调用方传入的 --add-dir）一起写：新版 Claude Code 对它们也弹信任框（12-22）。
      if (prepareClaudeConfig) require('./claude-project-trust.js').ensureClaudeProjectTrusted([spawnCwd, ...claudeNativeAddDirs(opts.addDirs, { hubDirs: opts.purpose !== 'teammate-visitor' }).map(dir => path.resolve(spawnCwd, dir))],
        { configDir: sessionEnv.CLAUDE_CONFIG_DIR || null });
      opts = { ...opts, ...syncResumeTranscript({ id, kind, opts, cwd: spawnCwd, configDir: claudeSessionConfigDir(sessionEnv), cwdFellBack }) };
      claudePtyLaunch = buildClaudePtyLaunch(id, kind, opts, spawnCwd, sessionEnv, getLaunchValues(), claudePtyExe, prepareClaudeConfig);
      // 身份在启动前就定下来：独占声明和卡片都立即可用，不等第一个 hook。
      if (claudePtyLaunch.sessionId && !opts.forkCCSessionId) opts = { ...opts, resumeCCSessionId: claudePtyLaunch.sessionId };
    }
    if (isDeepSeekClaude) {
      // 与 PTY Claude 同一条启动：同一套身份预分配、hook、--settings 覆盖与 MCP 档位。
      // 只换模型名（按接入方式映射）、思考档默认 high、不叠 Claude 的 fast。
      if (prepareClaudeConfig) require('./claude-project-trust.js').ensureClaudeProjectTrusted([spawnCwd, ...claudeNativeAddDirs(opts.addDirs, { hubDirs: opts.purpose !== 'teammate-visitor' }).map(dir => path.resolve(spawnCwd, dir))],
        { configDir: deepseekClaudeLaunch.configDir });
      // 独立配置目录钉住 bypass、关掉 auto，免得 Claude Code 升级后在新会话里弹「改默认为 auto」并被一次回车改掉。
      if (prepareClaudeConfig) deepseekClaude.ensurePermissionDefaults(deepseekClaudeLaunch.configDir);
      // 新建默认不加载 MCP（与新建面板一致）；落盘的 mcpProfile 与启动参数用同一个值。
      if (!opts.mcpProfile) opts = { ...opts, mcpProfile: 'none' };
      // Claude 的 fast 档是 Claude 订阅专属，DeepSeek 不叠；落盘为 false，状态栏也不显示 fast。
      opts = { ...opts, fastMode: false };
      opts = { ...opts, ...syncResumeTranscript({ id, kind, opts, cwd: spawnCwd, configDir: deepseekClaudeLaunch.configDir, cwdFellBack }) };
      claudePtyLaunch = buildClaudePtyLaunch(id, kind, {
        ...opts,
        model: deepseekClaudeLaunch.wireModel,
        effort: CLAUDE_EFFORT_LEVELS.has(opts.effort) ? opts.effort : DEEPSEEK_CLAUDE_DEFAULT_EFFORT,
        fastMode: false,
        // 独立配置目录 ~/.claude-deepseek 不继承主 Claude 的 permissions.defaultMode；不带参数时
        // Claude Code 2.1.296 起默认进 auto 模式（每次工具调用多一次分类器请求，也走 Token Plan 计费），
        // 还会弹一次性公告停在「Enter to continue」（2026-10-13 群聊实测）。与旧 DeepSeek 一样显式旁路。
        permissionMode: opts.permissionMode || 'bypassPermissions',
      }, spawnCwd, sessionEnv, getLaunchValues(), claudePtyExe, prepareClaudeConfig);
      if (claudePtyLaunch.sessionId && !opts.forkCCSessionId) opts = { ...opts, resumeCCSessionId: claudePtyLaunch.sessionId };
    }
    let codeagentLaunch = null;
    if (isCodeAgent) {
      // .cac.json 的 projects 也预写信任（--skip-safe-check 之外的第二道保险）。
      const trustOptions = { configDir: codeagentConfig.configDir, stateFileName: codeagentConfig.stateFile };
      const pretrust = require('./claude-project-trust.js').ensureCodeAgentProjectTrusted(spawnCwd, trustOptions);
      // 状态文件还没有（这个配置目录第一次用）：不凭空建，等 CodeAgent 自己建出来、写稳了再补上信任（2026-11-07 首次会话丝滑）。
      // 这次启动的信任框由下面的自动确认兜底；补写保证之后同目录的会话都不再弹。
      if (pretrust && pretrust.reason === 'state-missing') {
        const deadline = Date.now() + 60000;
        let seenAt = 0;
        const poll = setInterval(() => {
          let exists = false;
          try { exists = fs.existsSync(pretrust.statePath); } catch { exists = false; }
          if (exists && !seenAt) seenAt = Date.now();
          if (exists && Date.now() - seenAt >= 1500) {
            clearInterval(poll);
            const later = require('./claude-project-trust.js').ensureCodeAgentProjectTrusted(spawnCwd, trustOptions);
            console.log(`[trust-dialog] ${String(id).slice(0, 8)} CodeAgent 状态文件建好后补写信任：${later.changed ? '已写入' : later.reason || '已是信任'}`);
          } else if (Date.now() > deadline) clearInterval(poll);
        }, 500);
        poll.unref?.();
      }
      // Only a newly created child environment is changed. relaunchCli reuses
      // the existing shell; its command builder must never mutate process.env.
      const auth = require('./codeagent-launch-env').applyAccountEnv(sessionEnv, codeagentConfig);
      // 完成提醒只留一个（反馈 1ce04c14）：默认 Hub 回执或桌宠在提醒时关掉 CodeAgent 自己的桌面通知（core/codeagent-cli-notify.js）。
      try { require('./codeagent-cli-notify').applyCliNotifyEnv(sessionEnv); } catch (error) { console.warn('[codeagent] 完成提醒开关读取失败：' + error.message); }
      // CLI 的 --resume 只看当前工作目录对应的记录桶。回落、启动自愈、归档都会复制记录，同一个号于是有几份、各自增长：
      // 续接前把最新的那份放到这个桶（旧的改名备份），否则会"有记录却恢复失败"（A1-15），或接到停在回落那天的旧上下文（R57）。
      // 精简 / 标准卡片会话的记录可能只在卡片后台的独立配置目录里（core/codeagent-card-home.js）：续接、改回终端、普通分支前，
      // 先把最全的一份放进账号目录，下面按账号目录的续接核对与终端 --resume 才认得它（Gemini 复核 P1：否则改回终端成了空会话、续接号被清掉）。
      if (!remoteCodeAgent) {
        const nativeId = opts.resumeCCSessionId || opts.forkCCSessionId;
        if (nativeId) {
          try { require('./codeagent-card-home').ensureResumable({ configDir: codeagentConfig.configDir, runDir: codeagentConfig.configDir, cwd: spawnCwd, sessionId: nativeId, dataDir: getHubDataDir() }); }
          catch (error) {
            console.warn('[codeagent] 续接前准备卡片会话记录失败：' + (error?.code || error?.message));
            // 独立目录（或归档）里有这个会话更全的记录、却没能放进账号目录（文件被占用、磁盘满）：不往下按新会话或旧副本启动
            // （会清掉会话号、接到旧上下文），这次启动失败并提示重试，会话身份和记录都留着（2026-12-17 审查 P0-1）。
            let behind = false;
            try { behind = require('./codeagent-card-home').accountCopyBehind({ configDir: codeagentConfig.configDir, dataDir: getHubDataDir(), cwd: spawnCwd, sessionId: nativeId }); } catch { behind = false; }
            if (behind) {
              const message = '整理这个会话的记录没有成功（文件可能正被占用或磁盘已满），请稍后再试一次；原来的对话记录还在，没有丢。';
              this.emit('session-notice', { sessionId: id, level: 'error', message });
              throw Object.assign(new Error(message), { code: 'CODEAGENT_HISTORY_SYNC_FAILED' });
            }
          }
        }
      }
      opts = { ...opts, ...syncResumeTranscript({ id, kind, opts, cwd: spawnCwd, configDir: codeagentConfig.configDir, cwdFellBack }) };
      // 远程会话：不跑本机 CodeAgent 的参数探测与模型钉选（本机可能没装、模型清单也不是服务器那台的），只带上要接回的对话 ID。
      if (remoteCodeAgent) codeagentLaunch = { sessionId: opts.resumeCCSessionId || opts.acpSid || null, fixedModel: '', model: '', settingsModel: '', requiresMenu: false, remote: true };
      else try { codeagentLaunch = buildCodeAgentPtyLaunch(id, kind, opts, spawnCwd, sessionEnv, codeagentConfig, auth, codeagentPool); }
      catch (error) {
        if (error.code === 'SESSION_MODEL_UNAVAILABLE' && !opts.modelCreationContext) this.emit('session-notice', { sessionId: id, level: 'error', persistent: true,
          modelUnavailable: true, originalModel: error.model, suggestedModel: error.suggestedModel, availableModels: error.availableModels, message: error.message });
        throw error;
      }
      // 只有真正 --resume 已有记录时身份才已知；其余一律清空，等第一个 hook 绑定。
      // 留着一个 CLI 不会用的旧 id，后面每个 hook 都会被当成外来会话丢弃。
      opts = { ...opts, ...(codeagentLaunch.remote ? {} : require('./session-model-pin').modelPinFields(codeagentLaunch)),
        model: codeagentLaunch.fixedModel || opts.model,
        resumeCCSessionId: codeagentLaunch.sessionId || undefined,
        resumeTranscriptPath: codeagentLaunch.sessionId ? opts.resumeTranscriptPath : undefined };
    }
    let antigravityLaunch = null;
    let antigravityForkCleanup = null;
    if (isGemini) {
      const agy = require('./antigravity-config');
      // agy finds hooks.json, trust list and brain under USERPROFILE; an isolated Hub
      // installs them under its own home, so the CLI must look there too. Primary
      // login uses keyring; additional profiles already carry the native SSH file env.
      if (sessionEnv.CLAUDE_HUB_HOME_DIR) sessionEnv.USERPROFILE = sessionEnv.HOME = agy.home(sessionEnv);
      if (!opts.geminiChatId && (opts.useResume || kind === 'gemini-resume')) {
        // agy --continue does not reliably pick this folder's conversation (live check
        // 2026-10-12). "Continue latest" opens the newest native conversation by exact
        // id; a woken session that never bound an id starts fresh rather than guessing.
        const latest = kind === 'gemini-resume' ? agy.latestConversation(sessionEnv) : null;
        opts = latest
          ? {...opts, geminiChatId: latest.conversationId, geminiProjectHash: agy.ENGINE,
            resumeTranscriptPath: latest.transcriptPath, useResume: true}
          : {...opts, useResume: false};
      }
      agy.installHooks(sessionEnv, getHubDataDir(), id);
      // Pre-trust only saves a prompt; an unreadable settings.json must not block sessions.
      try { agy.ensureWorkspaceTrusted(spawnCwd, sessionEnv); }
      catch (error) { console.warn('[antigravity] workspace pre-trust skipped:', error.message); }
      if (opts.antigravityForkFrom && !opts.geminiChatId) {
        // Branch = a cloned native conversation resumed under its own id. Cloned
        // last among the throwing steps; antigravityForkCleanup undoes it if spawn fails.
        agy.launchArgs({...opts, geminiChatId: undefined, useResume: false});
        const fork = require('./antigravity-fork').forkConversation(opts.antigravityForkFrom, {env: sessionEnv});
        antigravityForkCleanup = fork.dispose;
        opts = {...opts, geminiChatId: fork.conversationId, geminiProjectHash: agy.ENGINE,
          resumeTranscriptPath: fork.transcriptPath, useResume: true};
      }
      antigravityLaunch = agy.launchCommand(opts, sessionEnv);
      opts = {...opts,geminiProjectHash:agy.ENGINE,geminiProjectRoot:spawnCwd};
    }
    // Every native driver is owned directly by this Hub; no cross-Hub broker.
    const CodexSessionClass = require('./codex-native-session').CodexNativeSession;
    this._claimNativeOpenIdentity(id, kind, opts, sessionEnv);
    let codexEditorInput = null;
    if (isCodexRuntime && !isNativeCodex && !isAcp) {
      // 只装了官方原生 Codex、它的目录还没进入本进程 PATH 时，给这个会话补上，终端里输入 codex 才找得到。
      if (process.platform === 'win32') {
        try { require('../main/codex-windows-command').ensureCodexOnSessionPath(sessionEnv); }
        catch (error) { console.warn('[codex-path] could not check the Codex install folder:', error.message); }
      }
      try {
        codexEditorInput = require('./codex-editor-input').configureCodexEditorInput(sessionEnv,
          { dataDir: getHubDataDir(), cwd: spawnCwd });
      } catch (error) { console.warn('[codex-editor-input] unavailable, retaining PTY paste:', error.message); }
    }
    if (isCodex && opts.codexAccountAttempt) sessionEnv.CLAUDE_HUB_CODEX_ACCOUNT_ATTEMPT = opts.codexAccountAttempt;
    // 会话里 agent 自己跑 npm 装内网包（2026-12-22 用户反馈 504）：公司版、且 npm 确实配了代理时只补 npm_config_noproxy
    // （core/company-network-env.js applySessionNpmNoProxy）；所有会话类型的新建与恢复都经这里，环境定稿后才交给各驱动。
    try { require('./company-network-env').applySessionNpmNoProxy(sessionEnv); }
    catch (error) { console.warn('[company-network] npm 免代理没补上：', error.message); }
    // DSH 清理继承环境，按本次会话补回身份。带身份的卡片独占宿主，不改变历史、权限和技能目录。
    // 仅在启动时传给进程，不写入 opts 或会话存档。
    const codingDsh = isDshCli && require('./coding-driver').supports({ ...opts, kind, ...companyRouteFields() });
    const isTeamDshLead = !!(opts.hubTeamLead || (typeof global !== 'undefined' && global.__teamService?.teamOfLead?.(id)));
    const dshIdentity = isDshCli && !opts.meetingId && (codingDsh || isTeamDshLead || (opts.hubTeamMember && !isDshCard && !structuredDsh))
      ? this._hubTeamEnv(id) : undefined;
    let ptyProcess;
    try { ptyProcess = isCodeAgentServe
      ? createCodeAgentServeDriver({ id, opts, cwd: spawnCwd, env: sessionEnv, config: codeagentConfig, launch: codeagentLaunch, ptyModule: pty, dataDir: getHubDataDir(), freshLaunch, identityTaken: nativeId => this._nativeIdTakenElsewhere(id, nativeId),
        permissionGate: opts.codeagentMemberCard === true ? this._memberCardGate(id, { ...opts, cwd: spawnCwd }) : null,
        beforeSend: opts.codeagentMemberCard === true ? () => this._memberCardSelfcheckSettled(id) : null })
      : structuredAcpCli
      ? new (require('./acp-session').AcpSession)(require('./acp-cli-families').buildCardOptions(kind,
        {...opts,id,cwd:spawnCwd},getConfig(),getHubDataDir(),sessionEnv))
      : isOpencodeCli
      ? new (require('./opencode-cli-session').OpencodeCliSession)(require('./opencode-cli-profile').buildOpencodeCliOptions(kind,
        {...opts,id,cwd:spawnCwd},getConfig(),getHubDataDir(),sessionEnv))
      : isHermes
      ? new (require('./acp-session').AcpSession)(require('./hermes-cli-profile').buildHermesOptions(kind,
        {...opts,id,cwd:spawnCwd},getConfig(),getHubDataDir(),sessionEnv))
      : isPiCli
      ? new (require('./pi-cli-session').PiCliSession)(require('./pi-cli-profile').buildPiCliOptions(kind,
        {...opts,id,cwd:spawnCwd},getConfig(),getHubDataDir(),sessionEnv))
      : structuredDshCard
      ? require('./channel/registry').structuredFactory(kind)({ selection:require('./dsh-cli-profile').cardSelection(dshLaunchConfig(),sessionEnv), scope: dshScopeLaunch.dshScope, dataDir: getHubDataDir(), terminalLog: dshTerminalLog || undefined,
        skillEnv: dshLaunchConfig().companyCli && dshLaunchConfig().unifiedTools !== false ? sessionEnv : null,
        assistantSessionId: opts.assistantMcpServers ? id : '', commandSessionId: dshIdentity ? id : '',
        // 宿主按权限档分池（与旧卡片试点 createDshCardDriver 同口径；自动会话不按所选档）。
        permissionMode: opts.autonomous === true ? null : opts.permissionMode,
        buildOptions: (extra, selection) => require('./dsh-cli-profile').buildDshCliOptions(kind, { ...opts, id, cwd: spawnCwd, ...extra, hubTeamEnv: dshIdentity,
          toolSourceRoots:dshLaunchConfig().companyCli && dshLaunchConfig().unifiedTools!==false ? require('./unified-mcp').sourceRoots() : null
        }, dshLaunchConfig(), getHubDataDir(), sessionEnv,selection) })
      : structuredDsh
      ? new (require('./dsh-cli-session').DshCliSession)({ ...require('./dsh-cli-profile').buildDshCliOptions(kind,
        { ...opts, id, cwd: spawnCwd, dshCardScope: dshScopeLaunch.dshScope, hubTeamEnv: dshIdentity }, dshLaunchConfig(), getHubDataDir(), sessionEnv),
        ...require('./channel/adapters/dsh').terminalSessionOptions(), ...(opts.channelDsh || {}) })
      : isDshCard
      ? createDshCardDriver({ id, kind, opts, cwd: spawnCwd, env: sessionEnv, scope: dshCardScope, hubTeamEnv: dshIdentity })
      : isDshCli
      ? new (require('./dsh-cli-session').DshCliSession)({...require('./dsh-cli-profile').buildDshCliOptions(kind,
        {...opts,id,cwd:spawnCwd,...(dshCardScope ? {dshCardScope} : {}),hubTeamEnv:dshIdentity},dshLaunchConfig(),getHubDataDir(),sessionEnv),
        // 群聊成员（含 Hub 重启后恢复）：首句保护、撞写锁快败、启动失败按没发出退回（core/dsh-cli-session.js groupTerminal）。
        ...(opts.meetingId ? {groupTerminal:true} : {})})
      : isAcp
      ? new (isProviderCli ? (kind.replace(/-resume$/, '') === 'qwen' ? require('./qwen-cli-session').QwenCliSession : zcodeGroupHubRoute ? require('./zcode-cli-session').ZcodeCliSession : require('./martty-cli-session').MarttyCliSession) : require('./acp-session').AcpSession)((qwenGroupHubRoute ? require('./qwen-acp-profile').buildQwenCliOptions : zcodeGroupHubRoute ? require('./zcode-acp-profile').buildZcodeCliOptions : buildAcpOptions)(kind,
        {...opts,id,cwd:spawnCwd},dshLaunchConfig(),getHubDataDir(),sessionEnv))
      : isNativeCodex
      ? new CodexSessionClass({id,cwd:spawnCwd,env:sessionEnv,exclusiveSession:true,restoredRuntime:opts.nativeRuntime,
        ...(followsGlobalAccount ? {accountId:globalAccount.id,ownershipHome:opts.codexHistoryHome,
          historyStorageHome:opts.codexHistoryStorageHome,
          resolveAccount:()=>{
            const accounts=require('./codex-global-account');
            return accounts.resolveRunningAccount(accounts.currentConfig(),{
              id:ptyProcess.options.accountId,label:info.codexProfileLabel,
              home:ptyProcess.options.env.CODEX_HOME});
          },resolveLaunchAccount:()=>{
            const accounts=require('./codex-global-account');
            return accounts.resolveAccount(accounts.currentConfig());
          }} : {}),
        hubDataDir:getHubDataDir(),hubPid:process.pid,hubVersion:require('../package.json').version,
        lazyStart:opts.lazyStart === true, resumeId:opts.useResume ? opts.codexSid : null, forkId:opts.codexForkSid,
        // 自有接口 / 网关 / 公司模型：上游可能映射思考档，实际生效值照实显示，不因不一致锁死发送。
        ...(getLaunchValues().COMPANY_CLI ? { effortAdvisory: true } : {}),
        ...(structuredCodex ? { transport: 'ws' } : {})})
      : isNativeClaude ? createNativeClaudeDriver(id, kind, structuredClaude ? { ...opts, channelStructured: true,
        routeInfo: () => this.sessions.get(id)?.info || null, launchRoute: companyRouteFields,
        ...(opts.channelRuntime === 'structured' ? { nativeRuntime: this._channelRestoredRuntime(id, opts.nativeRuntime) } : {}) } : opts, spawnCwd, sessionEnv, isDeepSeekLegacy, resolvedCardLaunch)
      : require('./pty-host').spawnPty(pty, windowsPowerShellPath(), claudePtyShellArgs(shellArgs, claudePtyLaunch), {
      name: 'xterm-256color',
      cols: 120,
      rows: 30,
      cwd: spawnCwd,
      env: nativeCodeAgent ? nativeCodeAgent.env : sessionEnv,
      useConpty: true,
      // With no renderer terminal, cursor inheritance stalls ConPTY at ESC[6n.
      // CodeAgent cards/resumes also start without xterm; enforce this here so
      // resume/restart paths need not remember a transient creation option.
      // Keep other providers' existing noInheritCursor policy.
      // Codex's TUI does dense cursor-addressed redraws; inheriting the host
      // cursor makes Windows ConPTY more prone to transient cursor ghosts.
      // Claude 终端（含 DeepSeek-Claude，凡走 claudePtyLaunch 的）也不继承光标（2026-12-17）：继承时 ConPTY 一起来就发 ESC[6n，
      // 收到应答前整个 PTY 卡住，Claude 要等渲染端 xterm 接上替它答——绿区 352 实测点新建后 3.7 s 才创建 claude.exe（卡片 0.5 s），
      // 终端就绪 4.7 s vs 裸跑 1.0 s；本机探针：不应答 12 s 仍卡住，立刻应答或不继承都是 0.3 s。新开的 PTY 光标本来就在左上角，继承没有收益
      // （4 月 MVP 起的默认值，只为「向后兼容」保留）；裸跑 claude 与其他工具都不继承。逐字回到旧做法：AI_HUB_CLAUDE_PTY_INHERIT_CURSOR=1。
      conptyInheritCursor: (isCodexRuntime || isKimi || isCodeAgent || claudePtyInheritOff(claudePtyLaunch)) ? false : !opts.noInheritCursor,
    });
    } catch (error) { codexEditorInput?.dispose(); antigravityForkCleanup?.(); throw error; }
    if (isCodeAgentServe && opts.codeagentMemberCard === true) {
      // 镜像用户目录没建起来：带全部用户 MCP 的专用后台每人约 1.6 GB，比终端还重，直接改走终端（P2）。
      // 后台还没启动：先挡住启动（不起这个重的 serve），再按守卫改道流程请 Hub 用终端方式接上。
      const homeIssue = ptyProcess?.host?.memberHomeIssue || ptyProcess?.options?.host?.memberHomeIssue || '';
      if (homeIssue && typeof ptyProcess?.guardFallback === 'function') {
        const why = `镜像用户目录没建起来（${String(homeIssue).slice(0, 120)}），这名成员改用终端方式运行（终端方式有守卫）`;
        ptyProcess.startBlockedReason = why;
        setTimeout(() => { void ptyProcess.guardFallback(why, 'member-mirror'); }, 0);
      } else {
        // 自检另起自己的镜像用户目录（core/member-card-selfcheck.js），这里给真实环境，不借成员的。
        this._memberCardSelfcheck(id, ptyProcess, { config: codeagentConfig, env: sessionEnv, meetingId: opts.meetingId || '',
          model: codeagentLaunch?.fixedModel || codeagentLaunch?.model || opts.codeagentRouteModel || opts.model || '', provider: opts.codeagentModelProvider || '' });
      }
    }
    if (structuredClaude && opts.channelRuntime === 'structured' && opts.autonomous !== true
        && ptyProcess?.options?.permissionMode && ptyProcess.options.permissionMode !== opts.permissionMode) {
      opts = { ...opts, permissionMode: ptyProcess.options.permissionMode };
    }
    if (!isAcp && !isNativeCodex && !isNativeClaude) require('./pty-process-owner').recordPtySpawn(ptyProcess, owner => {
      // Synchronous spawn can precede sessions.set; deferred ConPTY connection
      // can follow it. Bind only this PTY generation once the PID is known.
      queueMicrotask(() => {
        if (this.sessions.get(id)?.pty !== ptyProcess) return;
        if (isCodeAgent || ptyJobForAllKinds()) this._bindPtyJob(id, ptyProcess, owner);
        try { this._refreshOpenIdentity(id); }
        catch (error) { console.error('[session-owner] deferred PID binding failed:', error.message); }
        if (codeagentLaunch?.memberMcpLearn) {
          try { scheduleNativeMcpLearn(this, id, owner.pid, codeagentLaunch.memberMcpLearn); } catch { /* 只影响学习 */ }
        }
      });
    });

    const routeFields = companyRouteFields();
    if (!launchModelChange && (ptyProcess?.options?.modelChange || qwenLaunch?.modelChange)) {
      const { from } = ptyProcess?.options?.modelChange || qwenLaunch.modelChange;
      launchModelChange = retired.change(from, ptyProcess?.options?.hubModel || qwenLaunch?.model);
      opts = { ...opts, ...retired.pinFields(launchModelChange) };
    }
    // 卡片、终端、provider CLI 几条建会话的路径各自返回，在共同的这一处提示；会话没登记成（启动失败）就不提示。
    if (launchModelChange) setTimeout(() => { if (this.sessions.has(id)) this.emit('session-notice', retired.notice(id, launchModelChange)); }, 0);
    let currentModel = null;
    if (isClaude) {
      // 默认走 DEFAULT_MODEL_BY_KIND.claude（当前 Opus 5 1M）；
      // AI 群聊 Modal 选 sonnet-4.5 等时透传 opts.model。
      const mid = resolveClaudeLaunchModel(getLaunchValues(), opts.model, apiSourceId);
      currentModel = mid ? { id: mid, displayName: mid } : null;
    } else if (isGemini) {
      const mid = opts.model || require('./antigravity-config').DEFAULT_MODEL;
      currentModel = { id: mid, displayName: SessionManager.geminiDisplayName(mid) };
    } else if (isCodex) {
      const cv = getLaunchValues();
      // opts.model（modal/picker 用户选择）必须最高优先级；只有未传时才落到 backend 默认 / DEFAULT_MODEL_BY_KIND.codex。
      // 旧写法 `isCodexApiBackend ? cv.CODEX_API_MODEL : (opts.model || ...)` 在 packy api 模式下
      // 强制覆盖用户选择，AI 群聊选 5.4/5.3 实际跑出来都是 5.5。
      // 选中的 API 来源须贯穿环境、会话卡和命令行。默认来源可能根本没有这个型号。
      const cmid = resolveCodexLaunchModel(cv, opts.model, apiSourceId);
      currentModel = cmid ? { id: cmid, displayName: webRoute ? webRoute.label : cmid } : null;
    } else if (codingDsh || (isDshCli && opts.meetingId && opts.groupChatMember === true &&
        routeFields.companyRoute === 'proxy' && !routeFields.companySourceUnsupported)) {
      // 群聊不带组队身份，但点名的成员从入群起就应显示本次实际下发的型号。
      // DSH 的 bound 晚于首条命令时，侧栏和独立复核也要知道启动时选的是谁。
      // 取已校验的启动配置，不冒充作答回执。后续 bound 仍按运行时的选择更新。
      const mid = ptyProcess.options?.model;
      currentModel = mid ? { id: mid, displayName: mid } : null;
    } else if (isDeepSeekClaude) {
      const mid = deepseekClaude.normalizeModel(opts.model);
      currentModel = { id: mid, displayName: deepseekClaude.displayName(mid, deepseekClaudeLaunch.route) };
    } else if (isDeepSeek) {
      const mid = isDeepSeekLegacy
        ? normalizeLegacyDeepSeekClaudeModel(opts.model)
        : normalizeDeepSeekModel(opts.model);
      currentModel = {
        id: mid,
        displayName: isDeepSeekLegacy
          ? legacyDeepSeekClaudeDisplayName(mid)
          : deepseekDisplayName(mid),
      };
    } else if (structuredKimi) {
      const mid = ptyProcess.options.hubModel || '';
      currentModel = { id: mid, displayName: mid === 'kimi-code/k3' ? 'Kimi K3' : mid || 'Kimi 默认模型' };
    } else if (isKimi && kimiLaunch?.hubRoute) {
      currentModel = { id: kimiLaunch.model, displayName: kimiLaunch.model };
    } else if (qwenGroupHubRoute) {
      const mid = ptyProcess.options.hubModel || '';
      currentModel = { id: mid, displayName: ptyProcess.options.model || mid };
    } else if (structuredAcpCli && kind.replace(/-resume$/, '') === 'qwen') {
      const mid = ptyProcess.options.hubModel || '';
      currentModel = { id: mid, displayName: require('./opencode-cli-profile').splitModel(mid).id || mid };
    } else if (qwenTerminal) {
      currentModel = { id: qwenLaunch.model, displayName: qwenLaunch.modelId };
    } else if (zcodeGroupHubRoute || (structuredAcpCli && kind.replace(/-resume$/, '') === 'glm')) {
      const mid = ptyProcess.options.hubModel || '';
      currentModel = { id: mid, displayName: mid };
    } else if (zcodeTerminal) {
      currentModel = { id: zcodeLaunch.model, displayName: zcodeLaunch.modelId };
    } else if (isKimi) {
      const mid = opts.model || DEFAULT_MODEL_BY_KIND.kimi;
      currentModel = { id: mid, displayName: mid === 'kimi-code/k3' || mid === 'k3' ? 'Kimi K3' : mid };
    } else if (isCodeAgent) {
      const mid = require('./codeagent-config').normalizeCodeAgentModel(opts.model);
      const routeModel = codeAgentRouteModel(opts);
      // 沿用 CodeAgent 当前模型的会话：内部 currentModel.id 仍记为空（main.js observeCodeAgentModel 按第一条回答的实际模型补上），
      // 显示名先填「预计模型」，不再一律写「CodeAgent 当前模型」（2026-10-18 用户反馈 v2.1.11）：
      // 恢复的会话用上一轮实际模型；号池号用这次同步配置定下的模型；个人账号用纠正后的默认模型。都不知道才写占位。
      const expected = !routeModel && !shouldPickCodeAgentModel(opts)
        ? codeAgentExpectedModel(opts, { pool: codeagentPool, configDir: codeagentConfig.configDir }) : '';
      currentModel = opts.fixedModel ? { id: opts.fixedModel, displayName: require('./codeagent-models').modelLabel(opts.fixedModel) }
        : shouldPickCodeAgentModel(opts) ? { id: mid, displayName: require('./codeagent-models').modelLabel(mid) }
        : routeModel ? { id: routeModel, displayName: require('./codeagent-models').modelLabel(routeModel) }
        : !shouldPickCodeAgentModel(opts)
        ? { id: '', displayName: expected ? require('./codeagent-models').modelLabel(expected) : require('./codeagent-models').PLACEHOLDER_LABEL }
        : { id: mid, displayName: require('./codeagent-models').modelLabel(mid) };
    } else if (isPiCli) {
      // 线路/模型（如 deepseek/deepseek-flash）；没有 Hub 线路时由 pi 自己定，等观察扩展报回再补上。卡片侧（桥 + pi --mode rpc）用 hubModel。
      const mid = ptyProcess.options.model || ptyProcess.options.hubModel || '';
      currentModel = { id: mid, displayName: mid || 'pi 默认模型' };
    } else if (isOpencodeCli) {
      // 卡片侧（opencode acp）模型写在配置里，显示用 hubModel。
      const mid = ptyProcess.options.model || ptyProcess.options.hubModel || '';
      currentModel = { id: mid, displayName: mid || 'opencode 默认模型' };
    } else if (isHermes) {
      const mid = ptyProcess.options.hubModel || '';
      currentModel = { id: mid, displayName: mid || 'Hermes 默认模型' };
    }

    const effectiveCodexMcpProfile = isCodexRuntime
      ? resolveCodexMcpProfile(kind, opts.mcpProfile)
      : null;
    const effectiveCodexSpeedTier = isCodexRuntime
      ? resolveCodexSpeedTier(kind, opts.codexSpeedTier)
      : null;
    const normalizedContextMax = normalizeCodexContextWindow(opts.contextMax);
    // 代理启动时以本次下发值为准。新模型没有窗口信息时跟随 CLI 默认值，
    // 不能从恢复参数把旧模型的输入预算再带回来。
    const launchWindow = isClaude && routeFields.companyRoute === 'proxy'
      ? require('./claude-context-fallback').proxyLaunchWindow(sessionEnv)
      : (typeof opts.contextMax === 'number' ? opts.contextMax : null);
    const effectiveContextMax = isCodexRuntime
      ? resolveCodexContextWindow(currentModel && currentModel.id, normalizedContextMax, { configDir: sessionEnv.CODEX_HOME }, contextWindowOverride)
      : contextWindowOverride || launchWindow;

    // 思考档换算与启动参数同一份（卡片 / PTY 驱动里按同样的 env、cwd 算过一次 --effort）：记录、提示都从这里取（#2578）。
    const companyProxyClaudeInfo = routeFields.companyRoute === 'proxy' && routeFields.companyUpstream !== 'gateway' && !routeFields.companyGatewayId;
    const claudeEffortPlan = isClaude ? claudeLaunchEffortPlan(opts.effort, { env: sessionEnv, cwd: spawnCwd, settingSources: opts.settingSources, fallback: companyProxyClaudeInfo ? 'low' : 'max' }) : null;
    const now = Date.now();
    // 分支的 resumeTranscriptPath 是「源会话」的记录，只给原生 thread/fork 当参数用；终端里的
    // `codex fork` 会开新线程，不能预先挂上源路径（见下方 transcriptPath）。
    const ptyCodexForkLaunch = !!opts.codexForkSid && !isNativeCodex;
    const info = {
      id,
      ...require('./session-model-pin').modelPinFields(opts),
      ...(require('./codeagent-models').isSafeModelId(opts.actualModel?.id) && (opts.fixedModel || currentModel?.id) ? { actualModel: {
        id: opts.actualModel.id, ...(opts.actualModel.card === true ? { launchModel: opts.actualModel.launchModel || opts.fixedModel || currentModel.id, card: true }
          : { launchModel: opts.fixedModel || currentModel.id }),
        ...(opts.actualModel.offList === true ? { offList: true, ...(opts.actualModel.restarted === true ? { restarted: true } : {}) } : {}),
      } } : {}),
      // 这次启动会重新按所选模型来（--settings 或再开菜单），上次的回退标记作废。
      ...(opts.codeagentPickFallback === true ? { codeagentPickFallback: false } : {}),
      ...(opts.fixedModel || currentModel?.id ? { fixedModel: opts.fixedModel || currentModel.id, modelPinSource: opts.modelPinSource || 'created' } : {}),
      kind,
      freshLaunch,
      ...(channelPlan.primary ? { channelPrimary: channelPlan.primary, channel: channelPlan.runtime, channelReason: channelPlan.reason || null,
        ...(channelPlan.fence ? { channelFence: channelPlan.fence } : {}) } : {}),
      ...(isNativeClaude ? { runtimeBackend: 'claude-stream-json', nativeRuntime: ptyProcess.runtime,
        ccSessionId: ptyProcess.sessionId,
        nativeConfig: require('./claude-native-launch').claudeNativeResumeConfig({ ...opts,
          permissionMode: opts.permissionMode || (opts.autonomous === true || isDeepSeekLegacy ? 'bypassPermissions' : undefined) }) } : {}),
      title,
      titleRevision: Number(opts.titleRevision) || 0,
      status: 'idle',
      ...(isNativeCodex ? {runtimeBackend:'codex-app-server',nativeRuntime:ptyProcess.runtime,
        codexApprovalPolicy:opts.approvalPolicy || codexNativePermission(kind, opts).approval,codexSandbox:opts.sandbox || codexNativePermission(kind, opts).sandbox} : {}),
      ...(isCodeAgentServe ? { codeagentRunMode: 'serve', ...(opts.codeagentLiteFeature === true ? { codeagentLiteFeature: true } : {}), ...(opts.codeagentMemberCard === true ? { codeagentMemberCard: true } : {}) } : {}),
      ...(isCodeAgentServe && remoteCodeAgent ? { codeagentRemote: remoteCodeAgent } : {}),
      ...(codeagentServeFallbackReason ? { codeagentServeFallbackReason } : {}),
      ...(isCardSession ? { cardRunMode: 'card', cardTerminal: opts.cardTerminal === true, ...(dshCardScope ? { cardScope: dshCardScope } : {}),
        // 自动回落标记：只在这次仍走终端时保留；用户手动切回卡片（这次用卡片驱动启动）即清掉。
        ...(opts.cardFallback === true && !usesCardDriver ? { cardFallback: true } : {}),
        // 发版开关关着的群聊卡片成员：卡片记录保留、这次按终端跑（界面按终端显示，接力不切回卡片）。
        ...(!usesCardDriver && cardRunMode.groupChatCardGated(kind, opts, dshLaunchConfig()) ? { cardGated: true } : {}) } : {}),
      ...(structuredDsh ? { dshScope: dshScopeLaunch.dshScope, ...(dshTerminalLog ? { dshTerminalLog } : {}) } : {}),
      // Qwen 终端：编号在启动前就定好（新开用 --session-id，接回用 --resume），卡片接回时按它 session/load。
      ...(qwenTerminal ? { acpSid: qwenLaunch.sid, acpProfileId: qwenLaunch.profileId, ...(qwenLaunch.notice ? { nativeActionError: qwenLaunch.notice } : {}) } : {}),
      // ZCode 终端：接着聊的用 sess_…；新开的编号要等第一条消息后由钩子给出（交接时 nativeIdFor 去找），这里先不写。
      ...(zcodeTerminal ? { ...(zcodeLaunch.sid ? { acpSid: zcodeLaunch.sid } : {}), acpProfileId: zcodeLaunch.profileId, ...(zcodeLaunch.notice ? { nativeActionError: zcodeLaunch.notice } : {}) } : {}),
      ...(isAcp ? {runtimeBackend:'acp',nativeRuntime:ptyProcess.runtime,acpSid:opts.acpSid || opts.resumeCCSessionId || null,
        cliRuntime:isProviderCli?{...ptyProcess.runtime,source:'provider-cli',observedAt:Date.now()}:null,
        acpProfileId:ptyProcess.options.profileId,acpCapabilities:{},acpConfigOptions:[]} : {}),
      ...(String(kind).replace(/-resume$/, '') === 'deepseek-acp' && opts.deepseekRoute ? {deepseekRoute:opts.deepseekRoute} : {}),
      // Token Plan 额度用完期间新开或恢复的套餐会话：DeepSeek 旧 Harness 直接走 DeepSeek API，卡片上说清楚在花哪份钱；
      // 千问 / GLM 不改道，卡片上写明等重置。
      ...(isAcp && opts.deepseekRoute !== 'api' && ptyProcess.options.tokenPlanRoute === 'deepseek' ? {nativeActionError:require('./token-plan-fallback').deepseekRouteNotice(ptyProcess.options.model,getHubDataDir())}
        : isAcp && ptyProcess.options.tokenPlanWait ? {nativeActionError:require('./token-plan-fallback').waitNotice(getHubDataDir(),ptyProcess.options.tokenPlanWait)} : {}),
      connectionIssue: null,
      lastMessageTime: opts.lastMessageTime || now,
      lastOutputPreview: opts.lastOutputPreview || '',
      unreadCount: 0,
      ...(opts.pinned ? { pinned: true } : {}),
      ...(opts.bottomed && !opts.pinned ? { bottomed: true } : {}),
      createdAt: now,
      cwd: spawnCwd,
      // 原 cwd 失效被迫回落时留痕，UI 据此提示「这个会话没跑在它原来的目录里」。
      ...(cwdFellBack ? { cwdFellBackFrom: cwdFellBack } : {}),
      // 必须显式携带 null：resume 时 renderer 会用 {...旧会话, ...新会话} 合并；若成功
      // 场景省略字段，旧的 warning 会继续粘在 UI 上，即使本轮检测已经恢复正常。
      memoryLinkWarning: memoryLinkWarning || null,
      userContextWarning: userContextWarning || ptyProcess.options?.userContextWarning || null,
      ...(opts.workspaceLabel ? { workspaceLabel: String(opts.workspaceLabel) } : {}),
      // 远程会话：侧栏项目名显示服务器与远端目录（本机只有一个占位目录），一眼看出它在哪台机器上干活。
      ...(!opts.workspaceLabel && isCodeAgentServe && remoteCodeAgent ? { workspaceLabel: `远程 ${remoteCodeAgent.target}:${remoteCodeAgent.dir}` } : {}),
      // Hub 招来的团队成员：重拉 CLI 时系统提示同样不带组队指路。Team member: relaunch also skips the team guide.
      ...(opts.hubTeamMember ? { hubTeamMember: true } : {}),
      // 统筹负责人会话标记（支持非 CodeAgent 负责人重启/恢复继续注入组队身份）。
      ...(opts.hubTeamLead ? { hubTeamLead: true } : {}),
      // 群聊卡片成员只读（core/member-card-gate.js meetingReadOnly）：改回终端、恢复后同样挂只读守卫。
      ...(opts.memberReadOnly === true ? { memberReadOnly: true } : {}),
      ...(opts.memberMcpScope === 'full' ? { memberMcpScope: 'full' } : {}), ...(Array.isArray(opts.memberMcpRoots) && opts.memberMcpRoots.length ? { memberMcpRoots: opts.memberMcpRoots.slice(0, 8).map(String) } : {}),
      meetingId: opts.meetingId || null,
      // 普通群聊成员标志（只认严格 true）：休眠恢复、重启后卡片判定与宿主分配仍按群聊成员走。
      ...(opts.meetingId && opts.groupChatMember === true ? { groupChatMember: true } : {}),
      // 「启动配置待生效」标记随恢复带回（休眠中保存的配置）；按当前配置重启后不再带。
      ...(opts.launchConfigPending === true ? { launchConfigPending: true } : {}),
      ...require('./pending-member-model').field(opts),
      // Delivery is opt-in per conversation. Never inherit the former global
      // switch into a newly-created session.
      completionNotificationEnabled: opts.completionNotificationEnabled === true,
      ...(opts.purpose ? { purpose: String(opts.purpose) } : {}),
      ...(opts.featureAgent ? { featureAgent: opts.featureAgent, featureAgentChoice: opts.featureAgentChoice } : {}),
      ...(opts.meetingLane ? { meetingLane: String(opts.meetingLane) } : {}),
      ...(gatewayRoute ? { apiGatewayRoute: true } : {}),
      ...(writingContextWarning ? { writingContextWarning } : {}),
      ...(hubRulesSystem ? { hubRulesSystem: SessionManager.hubRulesRecord(hubRulesSystem) } : {}),
      ...(nativeCodeAgent ? { nativeCodeAgent: true } : {}),
      ...(require('./task-mode').modeFor({ ...opts, kind }) ? { taskMode: opts.taskMode } : {}),
      ...(isCodeAgentKind(kind) && ['none', 'all'].includes(opts.codeagentTools) ? { codeagentTools: opts.codeagentTools } : {}),
      ...(opts.researchSessionId ? { researchSessionId: String(opts.researchSessionId) } : {}),
      ...(opts.hiddenFromSidebar ? { hiddenFromSidebar: true } : {}),
      ...(opts.openInBackground ? { openInBackground: true } : {}),
      currentModel,
      ...require('./cli-api-profiles').metadata(opts),
      ...(apiLaunch && isClaude ? { claudeConfigDir: apiLaunch.home }
        : testHome ? { claudeConfigDir: sessionEnv.CLAUDE_CONFIG_DIR } : {}),
      // Company edition: where this session's model calls go - proxy (公司模型), api (自有接口) or local (CLI 默认).
      // Session card and title bar show it; the pool account per session comes from the proxy status.
      ...routeFields,
      ...(typeof opts.contextPct === 'number' ? { contextPct: opts.contextPct } : {}),
      ...(typeof opts.contextUsed === 'number' ? { contextUsed: opts.contextUsed } : {}),
      ...(opts.sessionUsage ? { sessionUsage: opts.sessionUsage } : {}),
      ...(typeof effectiveContextMax === 'number' ? { contextMax: effectiveContextMax } : {}),
      ...(contextWindowOverride ? { contextWindowOverride } : {}),
      // contextMax is the launch request and must remain stable for
      // resume/fork/relaunch. Codex reports the clamped effective value later
      // through token_count; keep that observation in a separate field.
      ...(typeof opts.contextEffectiveMax === 'number' ? { contextEffectiveMax: opts.contextEffectiveMax } : {}),
      ...(typeof opts.contextEffectiveObservedAt === 'number'
        ? { contextEffectiveObservedAt: opts.contextEffectiveObservedAt }
        : {}),
      codexSessionsRoot,
      ...(codexAccountRuntime ? {codexAccountProcessOwned:true} : {}),
      ...(opts.codexAccountAttempt ? {codexAccountAttempt:opts.codexAccountAttempt} : {}),
      ...(opts.codexAccountExpectedTranscript ? {codexAccountExpectedTranscript:opts.codexAccountExpectedTranscript} : {}),
      ...(opts.codexSwitchStatus ? {codexSwitchStatus:opts.codexSwitchStatus} : {}),
      // registerSessionForTap uses this internal routing hint while the public
      // kind remains "deepseek" for branding and family identity.
      ...(isDeepSeekLegacy ? { transcriptKind: kind === 'deepseek-resume' ? 'deepseek-legacy-resume' : 'deepseek-legacy' } : {}),
      // 接入方式落盘：恢复、分支、重启都沿用用户选的那条，不因默认值变化而换线；
      // deepseekActiveRoute 是这次启动实际走的（Token Plan 用完时临时改走官方 API）。
      ...(isDeepSeekClaude ? { deepseekRoute: deepseekClaudeLaunch.requestedRoute,
        deepseekActiveRoute: deepseekClaudeLaunch.route } : {}),
      ...(isCodexRuntime && codexProfile ? { ...require('./session-capabilities').codexSessionAccountMeta(opts),
        codexProfile: codexProfile.id, codexProfileLabel: codexProfile.label } : {}),
      ...(claudeProfile ? {...require('./session-capabilities').claudeSessionAccountMeta(opts),
        claudeProfile:claudeProfile.id,claudeProfileLabel:claudeProfile.label,claudeConfigDir:opts.claudeConfigDir,claudeUsageScope:sessionEnv.CLAUDE_HUB_CLAUDE_SCOPE} : {}),
      ...(isCodexRuntime ? { mcpProfile: effectiveCodexMcpProfile } : {}),
      // Hub 小工具勾选与没挂的那几样：恢复沿用勾选，原地重拉沿用系统提示里的按需调用说明（包2 第二版）。
      ...(Array.isArray(opts.hubTools) ? { hubTools: opts.hubTools } : {}),
      ...(Array.isArray(opts.hubToolsOnDemand) && opts.hubToolsOnDemand.length ? { hubToolsOnDemand: opts.hubToolsOnDemand } : {}),
      // resume/relaunch 后会被 Codex 新默认 Fast 覆盖。
      ...(isCodexRuntime ? { codexSpeedTier: effectiveCodexSpeedTier } : {}),
      // Claude 家族的 MCP 档位默认 full（全量继承，与改动前一致），与 Codex 的
      // none 默认各走各的。落到 info 是为了 resume/fork/relaunch 能沿用。
      ...(isClaudeFamily(kind) && !isDeepSeekLegacy
        ? { mcpProfile: recordedClaudeMcpProfile(kind, opts) } : {}),
      // 迁移前的 DeepSeek 仍跑 Claude CLI。旧群聊没有 profile 字段时按历史的
      // strict/空全局 MCP 语义回落 Lean；恢复与原地 relaunch 都据此重建。
      ...(isDeepSeekLegacy
        ? { mcpProfile: normalizeClaudeMcpProfile(opts.mcpProfile || 'lean') } : {}),
      // fast 只对 Claude 家族有意义；显式关掉才落盘，避免给老会话凭空加字段。
      ...(opts.fastMode === false ? { fastMode: false } : {}),
      // autonomous = 由自动赛程驱动、没有人在终端前的会话。落盘是为了 relaunch /
      // resume 能重建同一套旁路（权限、plugin 隔离、strict MCP、关 fast）；漏掉任何
      // 一项，重启后的 Agent 都会在下一次自动 prompt 时静默卡住。
      ...(opts.autonomous === true ? { autonomous: true } : {}),
      // 启动中心选的权限模式（core/permission-modes.js）：落盘后恢复、重启、分支、原地重拉都沿用，不悄悄变回完全放开。
      ...(opts.autonomous !== true && require('./permission-modes').normalize(kind, opts.permissionMode)
        ? { permissionMode: opts.permissionMode } : {}),
      // 只读来访会话：启动时不带 permissionMode，命令行强制 plan（buildCodeAgentPtyLaunch）；记成 plan，权限选择框照实显示「只讨论不改」。
      ...(require('./teammates/visitor-guard').visitorReadonly(opts) ? { permissionMode: require('./teammates/visitor-guard').READONLY_PERMISSION } : {}),
      // 旧版 CLI 不认 --permission-mode、参数被去掉：会话按 CLI 自己的配置跑，所选的档没生效。记下来，输入框换档时据此报失败，不报假成功。
      ...((codeagentLaunch?.permissionModeDropped || claudePtyLaunch?.permissionModeDropped)
        ? { permissionModeDropped: codeagentLaunch?.permissionModeDropped || claudePtyLaunch?.permissionModeDropped } : {}),
      // 结构化 Claude：终端里选的、启动中心不开放的档（auto / dontAsk / manual）也落盘，下次恢复照用。
      ...(opts.autonomous !== true && String(kind).replace(/-resume$/, '') === 'claude' && claudeSessionPermission(opts)
        ? { permissionMode: opts.permissionMode } : {}),
      // 「只允许改工作目录内的文件」（core/workspace-guard.js）：落盘后恢复、重启、原地重拉都沿用。
      ...(opts.workspaceGuard === true && require('./workspace-guard').supports(kind) ? { workspaceGuard: true } : {}),
      // 队友来访会话的权限档：恢复、重启、原地重拉都沿用（只读档每次启动都重新挂守卫）。
      ...(opts.purpose === 'teammate-visitor' && ['readonly', 'full'].includes(opts.visitorAccess) ? { visitorAccess: opts.visitorAccess } : {}),
      ...(opts.purpose === 'teammate-visitor' && typeof opts.visitorFp === 'string' && opts.visitorFp ? { visitorFp: opts.visitorFp } : {}),
      // 记录经过 runtime 白名单归一化的 effort，让 resume / fork / relaunch
      // 沿用同一档位。不要直接存 opts.effort：否则非法 IPC 值虽然首次启动会
      // 回落，却会污染元数据并在后续恢复时再次扩散。
      // 记的是启动时实际生效的档：auto 不带 --effort 起来就是引擎的 auto，照记 auto；ultracode 按 max 启动就记 max（#2578）。
      // 关了 --effort（CLAUDE_HUB_NO_EFFORT_MAX=1）时不按换算改记录，沿用原口径：只记五档。
      ...(claudeEffortPlan && process.env.CLAUDE_HUB_NO_EFFORT_MAX === '1'
        ? (CLAUDE_EFFORT_LEVELS.has(opts.effort) ? { effort: opts.effort } : {})
        : claudeEffortPlan && claudeEffortPlan.record ? { effort: claudeEffortPlan.record } : {}),
      ...(isDeepSeekClaude ? { effort: CLAUDE_EFFORT_LEVELS.has(opts.effort) ? opts.effort : DEEPSEEK_CLAUDE_DEFAULT_EFFORT } : {}),
      ...(isCodeAgent && require('./codeagent-config').EFFORTS.includes(opts.effort) ? { effort: opts.effort } : {}),
      // 身份待绑定：main.js 的 hook 路由据此接受第一个 hook 上报的原生 id（见 codeagentIdentityPending）。
      ...(codeagentPool ? { codeagentPoolAccount: codeagentPool.account.id, codeagentPoolLabel: codeagentPool.label } : {}),
      ...(codeagentPool && codeagentPool.launchModel ? { codeagentLaunchModel: codeagentPool.launchModel } : {}),
      // 恢复的会话保留上一轮回答里的实际模型（resume-session-handlers 传入）：显示名、侧栏图标在新一轮回答前就对。
      ...(isCodeAgent && typeof opts.codeagentActualModel === 'string' && require('./codeagent-models').isSafeModelId(opts.codeagentActualModel)
        ? { codeagentActualModel: opts.codeagentActualModel.trim() } : {}),
      ...(isCodeAgent ? { codeagentConfigDir: codeagentConfig.configDir, codeagentIdentityPending: !codeagentLaunch?.sessionId,
        ...require('./codeagent-model-choice').routeFields(opts),
        ...(typeof opts.codeagentRouteDeferred === 'string' && opts.codeagentRouteDeferred ? { codeagentRouteDeferred: opts.codeagentRouteDeferred } : {}),
        codeagentForkSourceSessionId: opts.forkCCSessionId || opts.codeagentForkSourceSessionId || undefined,
        // Lite（serve）会话启动不开 /model 菜单（模型随每条消息带给 serve），不能留着「待选模型」标记，否则首条消息会去读屏。
        codeagentModelPick: !isCodeAgentServe && codeagentLaunch.requiresMenu } : {}),
      ...(isCodeAgent && codeAgentRouteModel(opts) ? { codeagentRouteModel: codeAgentRouteModel(opts) } : {}),
      ...(isCodexRuntime && opts.effort ? { effort: normalizeCodexEffort(opts.effort) } : {}),
      ...(opts.codexSid ? { codexSid: opts.codexSid } : {}),
      ...(opts.geminiChatId ? { geminiChatId: opts.geminiChatId } : {}),
      ...(opts.geminiProjectHash ? { geminiProjectHash: opts.geminiProjectHash } : {}),
      ...(opts.geminiProjectRoot ? { geminiProjectRoot: opts.geminiProjectRoot } : {}),
      ...(antigravityProfile ? {antigravityProfile:antigravityProfile.id,
        antigravityProfileLabel:antigravityProfile.label, antigravityProfileHome:antigravityProfile.home} : {}),
      ...(opts.kimiSid ? { kimiSid: opts.kimiSid } : {}),
      ...(opts.kimiSessionDir ? { kimiSessionDir: opts.kimiSessionDir } : {}),
      ...(kimiLaunch?.env?.KIMI_CODE_HOME ? { kimiHome: kimiLaunch.env.KIMI_CODE_HOME }
        : structuredKimi && ptyProcess?.options?.home ? { kimiHome: ptyProcess.options.home } : {}),
      ...(isCodexRuntime && (kind.endsWith('-resume') || opts.codexResumePicker || (opts.useResume && !opts.codexSid)) ? { codexAllowMtimeFallback: true } : {}),
      ...(opts.userRenamed ? { userRenamed: true } : {}),
      ...(opts.autoTitleGenerated ? { autoTitleGenerated: true } : {}),
      ...(opts.branchSourceSessionId ? { branchSourceSessionId: String(opts.branchSourceSessionId) } : {}),
      ...(opts.codeagentPrefixFork ? { codeagentPrefixFork: opts.codeagentPrefixFork } : {}),
      ...(Number.isInteger(Number(opts.branchIndex)) && Number(opts.branchIndex) > 0
        ? { branchIndex: Number(opts.branchIndex) }
        : {}),
      ...(typeof opts.branchAutoTitlePending === 'boolean'
        ? { branchAutoTitlePending: opts.branchAutoTitlePending }
        : {}),
      // Spec 3 · W3 resume bug fix (a)：resume 启动时立即写入已知 ccSessionId，
      // 不等 Stop hook 第一次回调。否则 spawn 到第一次 Stop 之间 (~数秒) 卡片视图
      // 拿不到 ccSessionId → IPC parse-session-transcript 返 'transcript not found' → 空白。
      // 普通新建（非 resume）opts.resumeCCSessionId 为 undefined，info.ccSessionId 也为 undefined，
      // _toPublic 的 `info.ccSessionId !== undefined` 检查会跳过该字段，行为不变。
      ...(opts.resumeCCSessionId ? { ccSessionId: opts.resumeCCSessionId } : {}),
      ...(claudePtyLaunch && claudePtyLaunch.sessionId ? { ccSessionId: claudePtyLaunch.sessionId } : {}),
      // 分支的 resumeTranscriptPath 是「源会话」的记录，只给原生 thread/fork 当参数用。
      // 终端里的 `codex fork` 会开一条新线程：预先写上源路径，CodexTap 就把分支绑到
      // 源 rollout、登记源的线程 id，新线程的 hook 全被当成外来会话丢弃（2026-09-26 实测）。
      // Claude 的 `--fork-session` 同理会写一份新 id 的 JSONL，规则见 launchTranscriptPath。
      ...((() => {
        const file = require('./session-history-state').launchTranscriptPath(opts, { ptyCodexFork: ptyCodexForkLaunch,
          ownClaudeSessionId: (claudePtyLaunch && claudePtyLaunch.sessionId) || (isNativeClaude ? ptyProcess.sessionId : null) });
        return file ? { transcriptPath: file } : {};
      })()),
      // 恢复时 renderer 会把旧会话元数据与新会话合并；原生时代留下的后端与
      // 快照必须显式清空，否则 PTY 会话会被当成原生会话去读状态。
      // 非 PTY 会话显式写空：agentRuntime 会落盘，原生回退模式下恢复时不能从休眠卡片上继承 'pty'。
      ...(isPtyAgent ? { runtimeBackend: null, nativeRuntime: null, agentRuntime: 'pty' } : { agentRuntime: null }),
    };

    const pendingTimers = [];
    // groupChatReady：群聊"快路径"缓存，CLI 首次 ready 后置 true，
    //   后续 groupChatWatcher.sendToPty 跳过 8s/8s/5s 硬 sleep；活性兜底失败时重置 false。
    // groupChatLastActivity：PTY 最近一次产出输出的 ms 时间戳，用于活性兜底判断。
    let terminalSnapshot = null;
    try {
      terminalSnapshot = new TerminalSnapshot({ cols: 120, rows: 30, scrollback: 10000 });
    } catch (error) {
      // Dependency/init failure must not prevent the CLI from starting. The old
      // The terminal ring remains available as an explicit degraded fallback.
      console.warn('[terminal-snapshot] init failed, using terminal ring fallback:', error && error.message);
    }
    // 只对结构化会话；开关全关时不多一个监听。
    if (channelPlan.primary === 'structured' && !isNativeClaude && ptyProcess && typeof ptyProcess.onData === 'function') {
      try { require('./channel/screen').trackPty(ptyProcess, { cols: 120, rows: 30 }); } catch (error) { console.warn('[channel] trackPty failed:', id, error.message); }
      if (claudePtyLaunch?.sessionId) ptyProcess.channelLaunchSessionId = claudePtyLaunch.sessionId;
    }
    const replacedForChannel = this.sessions.get(id)?.channelDetached ? this.sessions.get(id) : null;
    this.sessions.set(id, {
      info,
      // 搬迁检查只记本次补入的工具路径和 Git Bash。留在进程内，不存入会话信息或聊天记录。
      toolPaths: [...(addedToolDirs || []), sessionEnv.CLAUDE_CODE_GIT_BASH_PATH].filter(Boolean),
      ...(isCodeAgentServe ? { serveLaunchOpts } : {}),
      // 这次实际用的驱动：卡片 / serve（true）还是终端（false）。重建队列据此判断「已经是目标形态」，不看可能先被改过的会话标记。
      cardDriver: !!(isCodeAgentServe || usesCardDriver),
      // DSH 卡片：同样记下原始启动参数（权限档、模型、强度、账号、目录等），首轮就断线回落时按它原地改建终端，配置不变。
      ...(isDshCard ? { serveLaunchOpts: (({ _openLeaseNonce, ...rest }) => rest)(opts) } : {}),
      // 卡片（serve）不读启动设置文件：不标「设置文件生效」，切模型走 serve 自己的 configure（审查 B4）。
      ...(isCodeAgent ? { codeagentSettingsActive: !isCodeAgentServe && !!codeagentLaunch?.settingsModel } : {}),
      pty: ptyProcess,
      ...(isGemini ? {antigravityEnv:{...sessionEnv}} : {}),
      // 千问终端：原地重启按这个终端当初的环境（QWEN_HOME、线路地址与钥匙）比对重拉；node-pty 的终端对象上读不到 env（m45 发现，同 zcodeEnv）。只在内存里。
      ...(qwenTerminal ? {qwenEnv:{...sessionEnv}} : {}),
      // Kimi 终端同理：原地重启用这个终端的环境（KIMI_CODE_HOME、Hub 线路钥匙）拼命令和判模型（审查 P2-3）。只在内存里。
      ...(isKimi && !structuredKimi ? {kimiEnv:{...sessionEnv}} : {}),
      // ZCode 终端：原地重启按这个终端当初的环境（会话目录、运行环境位置）重拉；node-pty 的终端对象上读不到 env（审查 P1-4）。只在内存里。
      ...(zcodeTerminal ? {zcodeEnv:{...sessionEnv}} : {}),
      // 问一下：Claude Code / Codex 终端会话在后台分叉作答，要用和终端同一套环境（公司模型代理、会话 Key、配置目录）。只在内存里，不落盘。
      ...((isClaude || isCodex) && isPtyAgent ? {askAsideEnv:{...sessionEnv}} : {}),
      codexEditorInput,
      nativeRuleCoverage: require('./native-rule-coverage').captureNativeRuleCoverage({
        kind:isNativeClaude||isDeepSeekClaude?'claude':isCodexRuntime?'codex':kind.replace(/-resume$/,''),cwd:spawnCwd,
        env:isAcp?ptyProcess.options.launch.env:sessionEnv,
        claudeSettingsFile:isNativeClaude?ptyProcess.options.settingsFile:null,settingSources:opts.settingSources,
        codeagentConfigDir:codeagentConfig?codeagentConfig.configDir:null}),
      codexMcpEntries: effectiveCodexMcpProfile !== 'none' && Array.isArray(opts.codexMcpEntries)
        ? opts.codexMcpEntries.map((entry) => ({ ...entry, env: { ...(entry.env || {}) } }))
        : [],
      codexPinnedMcpEntries: Array.isArray(opts.codexPinnedMcpEntries)
        ? opts.codexPinnedMcpEntries.map((entry) => ({ ...entry, env: { ...(entry.env || {}) } }))
        : [],
      // Claude 群聊的 research / 通信 MCP 在 CLI 原地 relaunch 时也要继续存在。
      claudeMcpConfigFile: typeof opts.mcpConfigFile === 'string' ? opts.mcpConfigFile : null,
      pendingTimers,
      ringBuffer: replacedForChannel ? (replacedForChannel.ringBuffer || '') : '',
      terminalSnapshot,
      // Codex's inline TUI uses partial-region scrolls that xterm.js drops
      // instead of committing to scrollback. Transform once at the shared PTY
      // boundary so the renderer, terminal-ring fallback, and TerminalSnapshot all see
      // the same lossless terminal stream. Legacy DeepSeek runs Claude and is
      // deliberately excluded; new DeepSeek uses the Codex runtime.
      terminalOutputRewriter: isCodexRuntime && !isNativeCodex ? new CodexXtermScrollbackRewriter({
        cols: 120,
        rows: 30,
        // On Windows, ConPTY consumes Codex's original region-scroll command
        // before node-pty sees it and emits a synchronized home-based repaint.
        // The rewriter handles that serialized form as well as raw VT streams.
        conptySerialized: process.platform === 'win32',
      }) : null,
      outputDelivery: null,
      lastOutputSeq: 0,
      groupChatReady: false,
      groupChatLastActivity: 0,
      // Monotonic PTY output counter for group-chat transport watchdogs.
      // `groupChatLastActivity` is a timestamp and must not be used as a byte
      // delta (a long-standing mismatch that made a continuously repainting
      // Codex input box look "active" forever while the prompt was still
      // waiting for Enter).
      groupChatOutputBytes: 0,
      // Main-process semantic lifecycle cursor shared by ordinary-session
      // status and group-chat submit acknowledgement.  PTY repaint is not
      // enough to prove that an agent actually started a turn.
      agentTurnStartSeq: 0,
      agentTurnStartedAt: 0,
      agentTurnCompletedAt: 0,
      agentTurnStartSource: null,
      startedAt: now,
      lastInputAt: 0,
      lastOutputAt: 0,
      suspendRequestedAt: 0,
      suspendReason: null,
    });
    this.clearRebuildTombstone(id);

    const deliverTerminalData = (terminalData) => {
      if (!terminalData) return;
      const current = this.sessions.get(id);
      if (!current || current.pty !== ptyProcess) return;
      this._appendToRingBuffer(id, terminalData);
      this._outputSeq += 1;
      const seq = this._outputSeq;
      current.lastOutputSeq = seq;
      if (current.terminalSnapshot) current.terminalSnapshot.write(terminalData, seq);
      this.onData(id, terminalData, seq);
      this.emit('output', { sessionId: id, seq, data: terminalData });
    };

    this.sessions.get(id).outputDelivery = new PtyOutputDelivery({
      emit: deliverTerminalData,
      rewriter: this.sessions.get(id).terminalOutputRewriter,
      onError: error => console.warn('[pty-output] terminal adapter failed:', error.message),
    });

    const channelDaFallback = channelPlan.primary === 'structured' && !isNativeClaude && !isNativeCodex && !isAcp;
    if (channelDaFallback) { try { ptyProcess.hubStopStartupDa1?.(); } catch { /* 不是自带 ConPTY */ } }
    ptyProcess.onData((data) => {
      if (channelDaFallback) { try { require('./channel/da-fallback').onPtyOutput(ptyProcess, data); } catch (error) { console.warn('[channel] da-fallback failed:', id, error.message); } }
      const entry = this.sessions.get(id);
      if (isNativeClaude || isNativeCodex) {
        // Display only, the same backstage contract Codex native sessions get.
        // Native items remain the single source of runtime state, so these
        // bytes must not feed activity counters, the CLI-ready detector or the
        // scrollback rewriter -- only the terminal pane.
        if (entry && entry.pty === ptyProcess) deliverTerminalData(data);
        return;
      }
      // Match the exit-path id-reuse guard: late bytes from an old PTY must
      // never mutate the replacement session's rewriter or terminal state.
      if (!entry || entry.pty !== ptyProcess) return;
      entry.codexEditorInput?.onOutput(data);
      entry.groupChatLastActivity = Date.now();
      entry.groupChatOutputBytes += Buffer.byteLength(String(data || ''), 'utf8');
      entry.lastOutputAt = entry.groupChatLastActivity;
      entry.outputDelivery.write(data);
    });

    ptyProcess.onExit((exitInfo) => {
      codexEditorInput?.dispose();
      // 根进程已确认退出，再结束这一代的盒子、收掉脱离的孙进程（node-pty 要求 kill 之前不先结束它的进程，见 disposeGracefully）。
      this._releasePtyJob(ptyProcess);
      if (isNativeClaude && !ptyProcess.closed) {
        // Keep the managed session and its unknown receipt available for explicit recovery.
        return;
      }
      const entry = this.sessions.get(id);
      if (entry && entry.pty === ptyProcess) entry.outputDelivery?.close();
      Promise.resolve(this._handlePtyExit(id, ptyProcess, exitInfo)).catch(error => {
        console.error('[session-release] history flush failed; ownership retained:', error);
        ptyProcess.emit?.('action-error', '历史保存失败，尚未释放会话：' + error.message);
      });
    });

    if (isNativeCodex || isAcp) {
      if (isNativeCodex) {
        Object.assign(ptyProcess.options, buildNativeCodexOptions(info, opts, sessionEnv));
        if (require('./distribution').target === 'company') {
          // 只传本卡片的活会话引用，重建或切换写入方后旧实例立即失效。
          ptyProcess.options.skillContext = {
            current: () => this.sessions.get(id)?.pty === ptyProcess ? this.getSession(id) : null,
            service: () => global.__hubCli,
          };
        }
      }
      if (followsGlobalAccount) ptyProcess.options.accountOptions = (_target,env) => {
        const context = require('./agent-user-context').syncNativeUserContext({kind:'codex',nativeHome:env.CODEX_HOME,env,dataDir:getHubDataDir()});
        info.userContextWarning = context?.warning || null;
        ensureCodexCwdTrusted(info.cwd,env.CODEX_HOME);
        const next=buildNativeCodexOptions(info,opts,env);
        return {processArgs:next.processArgs,threadParams:next.threadParams,turnParams:next.turnParams,
          unifiedMcpContext:next.unifiedMcpContext};
      };
      const publish = () => {
        if (this.sessions.get(id)?.pty !== ptyProcess) return;
        this.emit('codex-session-updated', this._toPublic(info));
      };
      // Provider CLIs (DSH today) report their own per-request usage: the sum is
      // the session's consumption, the newest request is the live context fill.
      ptyProcess.on('usage', usage => {
        if (!isProviderCli || !usage?.context || this.sessions.get(id)?.pty !== ptyProcess) return;
        const window = Number(usage?.context?.window), used = Number(usage?.context?.used);
        if (window > 0) info.contextEffectiveMax = window;
        if (Number.isFinite(used) && used >= 0) info.contextUsed = used;
        if (window > 0 && Number.isFinite(info.contextUsed)) info.contextPct = info.contextUsed / window * 100;
        if (usage?.total) this.emit('session-token-usage', { sessionId: id, total: usage.total, source: 'dsh-native' });
        publish();
      });
      // Background jobs are outside the visible tool row: a long silence is
      // work in progress, so the composer needs their count and labels.
      ptyProcess.on('jobs', jobs => {
        if (!isProviderCli || this.sessions.get(id)?.pty !== ptyProcess) return;
        info.backgroundJobs = jobs; publish();
      });
      ptyProcess.on('state', (runtime) => {
        const previous = info.nativeRuntime;
        if (!isProviderCli && info.nativeActionError && require('./session-warning').isTurnNotice(info.nativeActionError) &&
            (runtime.progressAfterUnknown || (runtime.connection === 'connected' && previous?.connection !== 'connected') ||
              (runtime.state === 'running' && runtime.turnId && runtime.turnId !== previous?.turnId) ||
              (runtime.submission?.status === 'submitting' && runtime.submission.id !== previous?.submission?.id) ||
              (runtime.state === 'completed' && previous?.state !== 'completed'))) {
          info.nativeActionError = null;
        }
        if (!isProviderCli) info.nativeRuntime = runtime;
        else info.cliRuntime = { ...runtime, source:'provider-cli', observedAt:Date.now() };
        info.status = ['running','waiting'].includes(runtime.state) ? 'running' : 'idle';
        info.connectionIssue = null;
        const entry = this.sessions.get(id);
        if (!isProviderCli && entry && entry.pty === ptyProcess) this._noteServeTurnState(entry, runtime);
        if (entry) entry.groupChatReady = runtime.connection === 'connected';
        if (runtime.completedAt) info.lastCompletedAt = runtime.completedAt;
        publish();
        if (followsGlobalAccount && !ptyProcess.accountSwitch && (runtime.state === 'idle' || ['completed','failed','interrupted'].includes(runtime.state))) {
          setImmediate(() => {
            if (!ptyProcess.closed) this._syncCodexAccount(ptyProcess,info).catch(error=>ptyProcess.emit('action-error',error.message));
          });
        }
      });
      // 群聊 DSH 终端原会话读不出来、已换新会话（core/dsh-cli-session.js replaceMissingResume）：旧会话号作废，新会话 bound 后写回。
      ptyProcess.on('resume-replaced', () => {
        info.acpSid = null;
        this.emit('session-notice', { sessionId: id, message: 'DSH 原会话读不出来，已换新会话，之前的上下文不在了。', level: 'warning', persistent: true });
        publish();
      });
      ptyProcess.on('account-changed', account => {
        info.codexProfile=account.id;info.codexProfileLabel=account.label;info.nativeActionError=null;
        if (!info.codexSid && !info.transcriptPath) info.codexSessionsRoot=path.join(account.home,'sessions');
        publish();
      });
      // CodeAgent 卡片中途换模型（/model 或下拉）：模型和线路成对写回档案，重建会话时按新模型和它的线路起（#2997/#2998）。
      // 卡片会话的后台终端：Hub 代输 /welink 不经过 write()，由会话自己登记；终端关了连接就没了，立刻清除「已连」。
      if (isCodeAgentServe) ptyProcess.welinkHooks = {
        arm: () => this.welinkDetector?.arm(id),
        status: () => this.welinkDetector?.status(id) || null,
        closed: () => this.welinkDetector?.noteExit(id, 'terminal-closed'),
        readScreen: () => require('./welink-native/screen').renderScreenLines({ text: this.getSessionBuffer(id) || '', cols: ptyProcess.cols, rows: ptyProcess.rows }),
      };
      if (isCodeAgentServe) ptyProcess.on('model-changed', change => {
        if (this.sessions.get(id)?.pty !== ptyProcess || !change?.model) return;
        // 自动改正线路（auto）：只换线路，模型和「用户选择」标记都不动。
        const fields = change.auto ? { codeagentModelProvider: change.provider || '', codeagentModelProviderLabel: change.providerLabel || '', codeagentModelMenuLabel: '' } : { currentModel: { id: change.model, displayName: change.displayName || change.model },
          fixedModel: change.model, codeagentUserModel: change.model, modelPinSource: 'user',
          codeagentModelProvider: change.provider || '', codeagentModelProviderLabel: change.providerLabel || '', codeagentModelMenuLabel: '',
          // 用户亲自换了能用的模型：原模型的暂停与待选状态一并解除，与下拉切换一致（审查 P1-2）。
          modelChange: null, modelConfirmationRequired: false, modelUnavailableReason: '', codeagentModelPick: false, codeagentPickMiss: null };
        try {
          const saved = this.updateSessionMeta(id, fields);
          if (saved) require('./session-store').saveSessionFile(id, this.getSession(id) || saved);
        } catch (error) { console.warn('[codeagent] 卡片换模型后写回会话档案失败：' + error.message); }
      });
      ptyProcess.on('bound', bound => {
        if (isAcp) {
          info.acpSid = bound.threadId;
          // Kimi Code 卡片和终端是同一个原生会话：两个字段一起写；会话目录记下来，交接到终端时记录监视直接绑定。
          if (structuredKimi && bound.threadId) {
            if (info.kimiSid !== bound.threadId) info.kimiSessionDir = null;
            info.kimiSid = bound.threadId;
            const dir = require('./kimi-acp-profile').sessionDirFor(ptyProcess.options?.launch?.env?.KIMI_CODE_HOME, bound.threadId);
            if (dir) info.kimiSessionDir = dir;
          }
          if (isCodeAgentServe) { info.ccSessionId = bound.threadId; info.codeagentIdentityPending = false; }
          if (bound.capabilities) info.acpCapabilities = bound.capabilities;
          if (bound.configOptions) {
            info.acpConfigOptions = bound.configOptions;
            info.effort = bound.configOptions.find(o => o.category === 'thought_level')?.currentValue || null;
          }
        } else info.codexSid = bound.threadId;
        try { this._refreshOpenIdentity(id); }
        catch (error) { console.error('[session-owner] PID binding failed:', error.message); }
        // 远程会话报回的是服务器上的目录：不写进本机 cwd（恢复时会被当成失效目录回落并误报），远端目录在 codeagentRemote.dir 里。
        if (bound.cwd && !info.codeagentRemote) info.cwd = bound.cwd;
        if (Object.hasOwn(bound, 'path')) info.transcriptPath = bound.path;
        // 结构化 DSH 的终端侧：记下这次终端的事件日志，交回卡片时读回终端里聊过的轮次（HOST_CONTRACT 第 4 条）。
        if (structuredDsh && !structuredDshCard && typeof bound.path === 'string' && bound.path) info.dshTerminalLog = bound.path;
        if (channelPlan.primary === 'structured' && this._channelController?.has(id)) {
          try { this._channelController.onIdChange(id, this._channelKey(id, kind, info)); } catch (error) { console.warn('[channel] id change failed:', id, error.message); }
        }
        // Hermes 报的是 custom:<模型>，Hub 显示和恢复都用「线路名/模型」（审查 P1-2）。
        const boundModel = (ptyProcess.options?.kind === 'hermes' && ptyProcess.options.hubModel) || bound.model;
        // Qwen 卡片报的是「hub-<线路>/<模型>」（和下拉项 id 一致，2026-12-17）：显示名去掉线路前缀。
        if (boundModel) info.currentModel = {id:boundModel,displayName:ptyProcess.options?.kind === 'qwen' ? String(boundModel).replace(/^hub-[a-z]+\//, '') : boundModel};
        if (bound.reasoningEffort) info.effort = bound.reasoningEffort;
        if (bound.codexSpeedTier) info.codexSpeedTier = bound.codexSpeedTier;
        publish();
        if ((isCodeAgentServe || isDshCard) && info.meetingId) this.emit('native-groupchat-bound', id);
      });
      // 卡片成员改回终端时 serve 没确认停下：不切换，卡片上给原因与「重试 / 强制切换」（renderer/renderer.js action member-card-switch）。
      if (isCodeAgentServe) ptyProcess.on('guard-switch-blocked', (event = {}) => {
        this.emit('session-notice', { sessionId: id, level: 'error', persistent: true, noticeKind: 'blocking', action: 'member-card-switch',
          message: `需要改用终端方式继续，但 CodeAgent 后台没有确认停下这一轮，为免两边同时在跑，暂未切换：${String(event.reason || '').slice(0, 200)}` });
      });
      if (isCodeAgentServe) this._wireGuardSwitchTransit(id, ptyProcess, info);
      if (isCodeAgentServe) ptyProcess.on('serve-fallback', (event = {}) => {
        // 先挂上过渡态（同步）：从这一刻到终端会话建好，getSession 不断档，新消息等改建完成再发（core/group-chat-watcher.js sendToPty）。
        // 已被替换的旧实例迟到的回落事件不算（不挂过渡态，也不转发进重建队列）。
        if (this.sessions.get(id)?.pty !== ptyProcess) return;
        this._beginServeFallback(id, info);
        this.emit('codeagent-serve-fallback', { sessionId: id, reason: event.reason,
          phase: event.phase || 'runtime', hasThread: !!event.hasThread, pendingPrompts: Array.isArray(event.pendingPrompts) ? event.pendingPrompts : [],
          ...(event.guardBypass === true ? { guardBypass: true, guardReason: String(event.guardReason || 'bypass') } : {}),
          configDir: codeagentConfig?.configDir || '' });
        // 回落原因落盘（C30）：放在发事件之后，不把同步磁盘写入夹在挂过渡态与发事件之间（审查 r1 P0-1）。
        require('./card-fallback-log').recordCardFallback({ sessionId: id, purpose: info.purpose, phase: event.phase || 'runtime', source: 'serve-fallback',
          guardReason: event.guardBypass === true ? String(event.guardReason || 'bypass') : '', reason: event.reason });
      });
      if (isDshCard) ptyProcess.on('card-fallback', event => {
        // 已被替换的旧实例迟到的回落事件不算（同 serve-fallback 的守卫）。
        if (this.sessions.get(id)?.pty !== ptyProcess) return;
        this.emit('card-run-fallback', { sessionId: id, reason: event.reason });
      });
      ptyProcess.on('thread-reset', () => { info.codexSid=null; info.transcriptPath=null; publish(); });
      ptyProcess.on('choices', choices => { info.nativeThreadChoices = choices; publish(); });
      ptyProcess.on('migration-draft', text => { info.nativeMigrationDraft=text; publish(); });
      ptyProcess.on('renamed', name => { if (!info.userRenamed) info.title = name; publish(); });
      ptyProcess.on('lifecycle', event => {
        // 用户在原生排队里删掉的（queue-removed）没有发出，从待发箱拿掉（2026-12-15 虚警根治）。
        if (event?.clientSubmissionId && this.sessions.get(id)?.pty === ptyProcess && this.isChannelManaged?.(id)) {
          try {
            if (event.type === 'prompt-submitted') this.getChannelController?.()?.confirmSubmitted?.(id, event.clientSubmissionId);
            else if (event.type === 'queue-removed') this.getChannelController?.()?.withdrawSubmitted?.(id, event.clientSubmissionId);
            else if (event.type === 'queue-held' || event.type === 'queue-dispatch-failed') this.getChannelController?.()?.unacceptSubmitted?.(id, event.clientSubmissionId);
          } catch { /* 记账失败不影响事件转发 */ }
        }
        this.emit('codex-lifecycle',event);
      });
      let contentTimer=null;
      const notifyContent = first => {
        contentTimer=null;
        if(this.sessions.get(id)?.pty===ptyProcess)this.emit('codex-content-updated',
          {sessionId:id,threadId:ptyProcess.threadId,turnId:ptyProcess.runtime.turnId,
            epoch:ptyProcess.runtime.epoch,revision:ptyProcess.contentRevision,
            ...(first ? {dshFirstText:true} : {})});
      };
      ptyProcess.on('items',event=>{
        if ((structuredDshCard || isDshCard) && event?.dshFirstText) {
          if(contentTimer)clearTimeout(contentTimer);
          notifyContent(true);
          return;
        }
        if(contentTimer)return;
        contentTimer=setTimeout(notifyContent,80);
        contentTimer.unref?.();
      });
      ptyProcess.once('exit',()=>{if(contentTimer)clearTimeout(contentTimer);contentTimer=null;});
      ptyProcess.on('action-error', (message, kind) => {
        if (structuredDshCard || isDshCard) info.dshConnectionWarning = kind === 'dsh-tool-connection' ? message : null;
        info.nativeActionError = message; publish();
      });
      // 轮次结束后收起本轮的断线 / 结果不明提示（core/codeagent-serve-session.js clearTurnNotices）；换成别的提示了就不动。
      ptyProcess.on('action-error-cleared', message => {
        if (info.nativeActionError !== message) return;
        if (structuredDshCard || isDshCard) info.dshConnectionWarning = null;
        info.nativeActionError = null; publish();
      });
      ptyProcess.on('diagnostic', message => console.warn('[codex-native]',id,message));
      ptyProcess.on('backstage-updated', event => {
        if (this.sessions.get(id)?.pty === ptyProcess) this.emit('codex-backstage-updated', {sessionId:id,...event});
      });
      ptyProcess.on('usage', usage => {
        // their own (see the dsh-native listener above) and must not be
        // re-published here as codex-app-server usage.
        if (isNativeCodex) this.emit('session-token-usage', { sessionId: id, total: usage && usage.total });
        const total = usage && usage.last;
        if (total && typeof total.totalTokens === 'number') info.contextUsed = total.totalTokens;
        if (usage && usage.modelContextWindow) {
          info.contextEffectiveMax = usage.modelContextWindow;
          info.contextPct = info.contextUsed / usage.modelContextWindow * 100;
        }
        publish();
      });
      if (channelPlan.primary === 'structured') this._registerChannel(id, kind, info, ptyProcess, channelPlan, { opts, cwd: spawnCwd, env: sessionEnv });
      // Deferral lets the normal session-created IPC finish before native updates.
      const adapterStarts = structuredDsh && Boolean(opts.channelRuntime);
      if (!adapterStarts && (ptyProcess.sharedRuntime || ptyProcess.runtime.connection !== 'unstarted')) queueMicrotask(() => ptyProcess.start().catch(error => {
        console.warn('[codex-native] start failed:',id,error.message);
      }));
      return this._toPublic(info);
    }

    if (kind === 'powershell' && !accountLogin && !nativeCodeAgent) {
      ptyProcess.write('Set-PSReadLineOption -PredictionViewStyle ListView 2>$null; clear\r\n');
    }

    if (isNativeClaude) require('./claude-native-binding').bindClaudeNativeSession(this, id, ptyProcess);
    const claudeConnectionNotice = claudePtyLaunch?.connectionNotice || ptyProcess.claudeConnectionNotice;
    if (claudeConnectionNotice) setTimeout(() => this.emit('session-notice', {
      sessionId: id, message: claudeConnectionNotice, level: 'warning', persistent: true,
    }), 0);
    if (deepseekClaudeLaunch && deepseekClaudeLaunch.notice) {
      const message = deepseekClaudeLaunch.notice;
      setTimeout(() => this.emit('session-notice', { sessionId: id, message, level: 'warning' }), 0);
    }

    const cliCompatibility = require('./cli-capabilities').snapshot(kind);
    const effortOn = cliCompatibility.provider === 'claude' && process.env.CLAUDE_HUB_NO_EFFORT_MAX !== '1';
    const effortNotice = !effortOn ? '' : isDeepSeekClaude ? require('./cli-capabilities').effortNotice(opts.effort || DEEPSEEK_CLAUDE_DEFAULT_EFFORT)
      : claudeEffortPlan ? claudeEffortPlan.cliNotice : '';
    // 各提示单独一条（拼成一句英文词典对不上，闸门也只能整句一起判）；思考档换算降档常驻可见。
    for (const message of [cliCompatibility.compatibilityNotice, effortNotice].filter(Boolean)) {
      setTimeout(() => this.emit('session-notice', { sessionId: id, message, level: 'warning' }), 0);
    }
    if (effortOn && claudeEffortPlan && claudeEffortPlan.downgrade) {
      setTimeout(() => this.emit('session-notice', claudeEffortDowngradeNotice(id, claudeEffortPlan.downgrade)), 0);
    }

    if (codeagentLaunch?.modelChanged) {
      require('./codeagent-models').appendModelLog(getHubDataDir(), { event: 'model-auto-switch', session: id, ...codeagentLaunch.modelChange });
      if (!opts.modelCreationContext) setTimeout(() => this.emit('session-notice', { sessionId: id, level: 'warning', persistent: true, noticeType: 'model-downgrade',
        message: require('./session-model-pin').modelChangeMessage(codeagentLaunch.modelChange) }), 0);
    }
    if (codeagentLaunch && codeagentLaunch.permissionModeDropped) {
      // 用户选的权限约束没生效（CLI 实际权限可能比他选的高），提示闸门必须放行，不能按「版本」字样静默。
      setTimeout(() => this.emit('session-notice', { sessionId: id, level: 'warning', persistent: true, noticeKind: 'blocking',
        message: codeAgentPermissionDroppedMessage(codeagentLaunch.permissionModeDropped) }), 0);
    }
    // 勾了「只允许改工作目录内的文件」却没挂上拦截：Lite 模式（工具在 serve 进程里跑）或本机 CodeAgent 不认 --settings。
    // AI 可能改到工作目录外，是数据风险：显式 blocking，走常驻浮条，不收进 ⓘ。
    if (opts.workspaceGuard === true && ((isCodeAgentServe && opts.codeagentMemberCard !== true) || codeagentLaunch?.workspaceGuard === 'dropped')) {
      setTimeout(() => this.emit('session-notice', { sessionId: id, level: 'warning', persistent: true, noticeKind: 'blocking',
        message: isCodeAgentServe ? '这个 CodeAgent 会话使用卡片模式，「只允许改工作目录内的文件」没有生效：AI 仍可能改到工作目录外的文件，重要代码请先提交或备份。'
          : '本机 CodeAgent 版本不认启动参数 --settings，「只允许改工作目录内的文件」没有生效：AI 仍可能改到工作目录外的文件，重要代码请先提交或备份。' }), 0);
    }
    if (codeagentLaunch && codeagentLaunch.marketMcpNotice) {
      setTimeout(() => this.emit('session-notice', { sessionId: id, level: 'warning', persistent: true, message: codeagentLaunch.marketMcpNotice }), 0);
    }
    if (codeagentLaunch && codeagentLaunch.resumeHistoryMissing) {
      setTimeout(() => this.emit('session-notice', { sessionId: id, level: 'warning', noticeKind: 'data-risk',
        message: '没有找到这个会话之前的对话记录（可能已被清理或配置目录换过），这次是一段新对话，AI 不记得之前聊过的内容。' }), 0);
    }
    if (codeagentLaunch && codeagentLaunch.resumeWithoutIdentity) {
      setTimeout(() => this.emit('session-notice', { sessionId: id, level: 'warning', noticeKind: 'data-risk',
        message: '这个会话之前没有记下 CodeAgent 的对话编号，接不上原来的对话，这次是一段新对话，AI 不记得之前聊过的内容。' }), 0);
    }

    const agentPtyLaunch = claudePtyLaunch || codeagentLaunch;
    // serve 的监听跟随实际终端 attach/detach；PTY 仍在启动时注册。
    if (!isCodeAgentServe && codeagentLaunch && codeagentLaunch.bypassLaunch) {
      const stopBypassWatch = require('./claude-trust-dialog.js').watchBypassWarning(ptyProcess, {
        onAccepted: dialog => console.log(`[bypass-warning] ${String(id).slice(0, 8)} 自动确认 Bypass Permissions 提示（光标行 ${dialog.cursorRow} → 确认行 ${dialog.acceptRow}）`),
      });
      pendingTimers.push(setTimeout(stopBypassWatch, 90000));
    }
    if (agentPtyLaunch && !isCodeAgentServe) {
      // 信任框兜底（照搬 8c5c6928）：预写没生效时（.claude.json 损坏 / 只读）才会出现。
      // 绝不盲按回车——Claude Code 默认高亮 "No, exit"。detectClaudeTrustDialog 定位到
      // 「Yes, I trust this folder」那一行给出按键；定位不出来就一个键都不发。
      // 首帧时 ink 还没切 raw 模式，先等 1.2s 再用最新缓冲确认框还在。
      const { detectClaudeTrustDialog, detectTrustDialogInLines, createTrustScreen } = require('./claude-trust-dialog.js');
      let trustDone = false;
      let trustBuf = '';
      let trustTimer = null;
      // 首次准备进度（2026-11-07 用户：信任框在后台时前台像卡住）：认出信任框、点掉、点不掉都告诉界面。
      const trustPhase = phase => { if (codeagentLaunch) { try { this.emit('codeagent-launch-phase', { sessionId: id, phase }); } catch {} } };
      const pressTrustKeys = (dialog) => {
        trustDone = true;
        trustPhase('trust-done');
        console.log(`[trust-dialog] ${id} 自动确认信任框（${kind}，光标行 ${dialog.cursorRow} → 信任行 ${dialog.trustRow}）`);
        dialog.keys.forEach((key, index) => {
          setTimeout(() => { try { ptyProcess.write(key); } catch {} }, index * 80);
        });
      };
      // Code Agent：交给终端模拟器还原屏幕再判断（它的界面框架逐格重画，字节流里拼不出整行字）。
      // 判断节流到 0.4 秒一次，信任框画完后同样再等 1.2 秒、用最新屏幕确认一遍才按键。
      const trustScreen = codeagentLaunch ? createTrustScreen() : null;
      let trustSeenAt = 0;
      // 只看字样（不要求定位到光标行）：自动点不了的框也要能提醒用户；框自己消失（用户在后台点了）也算完成。
      let trustTextSince = 0, trustStuckSent = false;
      const { TRUST_PROMPT_RE, TRUST_OPTION_RE } = require('./claude-trust-dialog.js');
      const checkTrustScreen = async () => {
        trustTimer = null;
        if (trustDone || !trustScreen) return;
        const lines = await trustScreen.lines();
        // 空屏 = 屏幕已被 90 秒看门狗收掉，不能当成「框消失了」。
        if (trustDone || !lines.length) return;
        const dialog = detectTrustDialogInLines(lines, { cursorOnTrustIsEnough: true });
        const joined = lines.join('\n');
        const textShown = TRUST_PROMPT_RE.test(joined) && TRUST_OPTION_RE.test(joined);
        if (textShown && !trustTextSince) { trustTextSince = Date.now(); trustPhase('trust-detected'); }
        if (!textShown && trustTextSince) { trustDone = true; trustPhase('trust-done'); try { trustSub.dispose(); } catch {} trustScreen.dispose(); return; }
        if (textShown && !dialog) {
          if (!trustStuckSent && Date.now() - trustTextSince >= 8000) { trustStuckSent = true; trustPhase('trust-stuck'); }
          // 屏幕静止时不会再来数据，自己再看一次，用户点掉后才能及时收起提示。
          trustTimer = setTimeout(checkTrustScreen, 1000);
          return;
        }
        if (!dialog) { trustSeenAt = 0; return; }
        if (!trustSeenAt) trustSeenAt = Date.now();
        if (Date.now() - trustSeenAt < 1200) { trustTimer = setTimeout(checkTrustScreen, 400); return; }
        pressTrustKeys(dialog);
        try { trustSub.dispose(); } catch {}
        trustScreen.dispose();
      };
      const trustSub = ptyProcess.onData((d) => {
        if (trustDone) return;
        if (trustScreen) {
          trustScreen.write(d);
          if (!trustTimer) trustTimer = setTimeout(checkTrustScreen, 400);
          return;
        }
        trustBuf = (trustBuf + d).slice(-16000);
        if (trustTimer || !detectClaudeTrustDialog(trustBuf)) return;
        trustTimer = setTimeout(() => {
          trustTimer = null;
          const dialog = detectClaudeTrustDialog(trustBuf);
          if (!dialog) return;
          pressTrustKeys(dialog);
          try { trustSub.dispose(); } catch {}
        }, 1200);
      });
      pendingTimers.push(setTimeout(() => {
        // 框还在等用户点：继续看着（最多 10 分钟），否则用户点掉之后提示收不起来、第一句也一直等着。
        if (trustScreen && trustTextSince && !trustDone) {
          pendingTimers.push(setTimeout(() => {
            if (trustTimer) { clearTimeout(trustTimer); trustTimer = null; }
            trustScreen.dispose();
            try { trustSub.dispose(); } catch {}
          }, 10 * 60 * 1000));
          return;
        }
        if (trustScreen) trustScreen.dispose();
        if (trustDone) return;
        if (trustTimer) { clearTimeout(trustTimer); trustTimer = null; }
        try { trustSub.dispose(); } catch {}
      }, codeagentLaunch ? 90000 : 45000));

      // 与 8c5c6928 之前的 PTY 时代同一套投递：PowerShell 首屏安静 200ms 后敲入命令，
      // 3 秒安全兜底。所有参数都是启动前确定的，与原生后端同源。
      // 命令已随 PowerShell 启动参数执行（claudePtyShellArgs 直启）时整段不挂：不注册输出监听和 3 秒兜底（12-16 审查 P2）。
      if (!agentPtyLaunch.direct) {
      const cmd = agentPtyLaunch.cmd;
      let sent = false;
      let debounceTimer = null;
      const launch = () => {
        if (sent) return;
        sent = true;
        watcher.dispose();
        if (debounceTimer) clearTimeout(debounceTimer);
        const s = this.sessions.get(id);
        if (!s || s.pty !== ptyProcess) return;
        if (agentPtyLaunch.visitorRecheck) {
          try { agentPtyLaunch.visitorRecheck(); } catch (error) {
            // 不通过就不启动：不写命令、关掉这个壳，原因留在本机提示与日志。
            console.warn('[teammates] ' + error.message);
            this.emit('session-notice', { sessionId: id, message: error.message, level: 'error' });
            try { ptyProcess.kill(); } catch { /* 已退出 */ }
            return;
          }
        }
        this._writePtyLaunchCommand(id, s, cmd);
      };
      const watcher = ptyProcess.onData(() => {
        if (sent) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(launch, 200);
      });
      pendingTimers.push(setTimeout(launch, 3000));
      }
      if (agentPtyLaunch.sessionId) queueMicrotask(() => { try { this._refreshOpenIdentity(id); } catch (error) { console.error('[session-owner] PID binding failed:', error.message); } });
      // CodeAgent 交互模式不认 --model（2026-10-13 公司真机），明确选了模型就在它的 /model 菜单里再选一次。
      // 同步发出：监听方马上登记闸门，渲染进程随后发来的第一条消息会等它做完。
      if (codeagentLaunch) require('./codeagent-model-picker').resetFailure(id);
      if (codeagentLaunch && codeagentLaunch.menuSkippedSameAsCli && !codeagentPickFirst) {
        try { require('./codeagent-models').appendModelLog(getHubDataDir(), { event: 'pick-skipped', session: String(id).slice(0, 8), account: codeagentPool ? '号池' : '个人',
          model: codeagentLaunch.model, reason: 'same-as-cli', note: '要的模型就是 CodeAgent 这次启动会用的默认模型（不分大小写），不开模型菜单，回答后核对实际模型' }); } catch { /* 只是日志 */ }
      }
      if (codeagentLaunch && codeagentLaunch.settingsModel) {
        try { require('./codeagent-models').appendModelLog(getHubDataDir(), { event: 'pick-skipped', session: String(id).slice(0, 8), account: codeagentPool ? '号池' : '个人',
          model: codeagentLaunch.settingsModel, reason: 'cli-settings', note: '启动参数 --settings 已指定模型（只对这个会话生效、不写配置文件），不开模型菜单' }); } catch { /* 只是日志 */ }
      } else if (codeagentLaunch && codeagentLaunch.requiresMenu) this.emit('codeagent-model-pick', { sessionId: id, modelId: codeagentLaunch.model, reason: 'launch' });
      else if (codeagentLaunch && codeagentPickFirst) this.emit('codeagent-model-pick', { sessionId: id, modelId: codeagentPickTarget, reason: 'launch',
        ...(codeagentPickListUnknown ? { listUnknown: true, accountKey: codeagentPool ? codeagentPool.account.id : 'personal', configDir: codeagentConfig.configDir } : {}) });
    }

    if (isGemini) {
      const cmd = antigravityLaunch;
      let sent = false;
      let debounceTimer = null;
      const watcher = ptyProcess.onData(() => {
        if (sent) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          if (sent) return;
          sent = true;
          watcher.dispose();
          const s = this.sessions.get(id);
          if (s && s.pty === ptyProcess) this._writePtyLaunchCommand(id, s, cmd);
        }, 200);
      });
      const safetyTimer = setTimeout(() => {
        if (sent) return;
        sent = true;
        watcher.dispose();
        if (debounceTimer) clearTimeout(debounceTimer);
        const s = this.sessions.get(id);
        if (s && s.pty === ptyProcess) this._writePtyLaunchCommand(id, s, cmd);
      }, 3000);
      pendingTimers.push(safetyTimer);
    }

    if (isCodexRuntime) {
      // Remove legacy room MCP blocks left by older Hub versions. Current room
      // entries are injected only into this CLI command below.
      ensureCodexMcpEntries(sessionEnv.CODEX_HOME || null, [], CODEX_MANAGED_MCP_NAMES);
      dismissCodexUpdatePrompt(undefined, sessionEnv.CODEX_HOME || null);
      dismissCodexRateLimitDialog(undefined, sessionEnv.CODEX_HOME || null);
      const cv = getLaunchValues();
      const codexModel = isDeepSeek
        ? normalizeDeepSeekModel(opts.model)
        : resolveCodexLaunchModel(cv, opts.model, apiSourceId);
      const codexModelArg = codexModel ? ` --model ${quotePowerShellLiteral(codexModel)}` : '';
      // Codex 的 model_reasoning_effort 是推理深度；fast 则由下面独立的
      // service_tier 控制，两者都不能和 Claude fastMode 混为一谈。
      // 非法值一律回落 max；群聊与普通 Session 一样尊重逐成员的 effort / service_tier。
      // 权限模式只认用户在启动中心为 Codex 选的（群聊成员在 createSession 入口已去掉）；DeepSeek 等走 Codex 运行时的照旧完全放开。
      const codexPermissionMode = (opts.autonomous === true ? null : require('./permission-modes').normalize(kind, opts.permissionMode)) || 'bypassPermissions';
      const codexBypassFlag = require('./permission-modes').codexPermissionArgs(codexPermissionMode).flag;
      const codexReasoningArg = buildCodexReasoningConfigArg(normalizeCodexEffort(opts.effort), codexPermissionMode)
        + require('./codex-user-config-guard').codexStatusLineConfigArg(sessionEnv.CODEX_HOME || null)
        + buildCodexSpeedTierArg(effectiveCodexSpeedTier)
        + buildCodexContextWindowArg(effectiveContextMax, contextWindowOverride);
      const codexInstructionFile = opts.codexInstructionFile || null;
      let cmd;
      if (opts.channelPtyCommand?.trim() || Array.isArray(opts.channelPtyArgs)) {
        cmd = ' '+(opts.channelPtyCommand?.trim() || 'codex '+opts.channelPtyArgs
          .map(value=>"'"+String(value).replace(/'/g,"''")+"'").join(' '));
        if (contextWindowOverride && !cmd.includes('model_context_window=')) cmd += buildCodexContextWindowArg(null, contextWindowOverride);
        // 没有显式审批 / 沙箱参数时沿用这次选的权限模式（默认完全放开，同普通终端会话）。
        if (!/--(?:dangerously-bypass-approvals-and-sandbox|ask-for-approval|sandbox)|(?:^|\s)-[as](?:\s|$)/.test(cmd)) cmd += codexBypassFlag;
      } else if (opts.codexForkSid) {
        cmd = ` codex fork ${opts.codexForkSid}${codexBypassFlag}${codexModelArg}${codexReasoningArg}`;
      } else if (opts.useResume && opts.codexSid) {
        // Level 1: precise resume by sid
        cmd = ` codex resume ${opts.codexSid}${codexBypassFlag}${codexModelArg}${codexReasoningArg}`;
      } else if (kind.endsWith('-resume') || opts.codexResumePicker) {
        // Native id is unknown: show the picker.  Exact ids must win even when
        // the persisted public kind is "codex-resume" or "deepseek-resume".
        cmd = ` codex resume${codexBypassFlag}${codexModelArg}${codexReasoningArg}`;
      } else if (opts.useResume) {
        // Level 2 degradation: no sid recorded → use --last
        cmd = ` codex resume --last${codexBypassFlag}${codexModelArg}${codexReasoningArg}`;
      } else {
        // Research mode：完全 bypass approvals + sandbox（含 MCP 工具调用、shell 命令、文件写）
        // 避免任何 "Allow ... ?" 弹窗阻塞投研讨论流程；
        // 安全约束完全靠 prompt/covenant 软约束（已强化"不要改代码 / 不要 git / 不要删除"）
        // opts.model 让 meeting-create-modal 选定的非默认 model（如 gpt-5.4）生效。
        // 群聊等后台会话不带 permissionMode，codexBypassFlag 就是原来的旁路参数（opts.codexBypassApprovals 两个分支本来相同，已合并）。
        cmd = ` codex${codexBypassFlag}${codexModelArg}${codexReasoningArg}`;
        // 注：曾尝试 --no-alt-screen 改善观感，实测无明显改善 + Enter 提交失效 → 撤回。
        // 渲染观感问题改由"持久化 AI 群聊面板"（直接展示干净回答预览）绕过。
      }
      if (followsGlobalAccount) cmd += ' --no-daemon';
      if (codexAccountRuntime) cmd += ` -c "cli_auth_credentials_store='file'" -c "forced_login_method='chatgpt'"`;
      if (codexPtySqliteHome && !/sqlite_home=/.test(cmd)) cmd += ` -c "sqlite_home='${codexPtySqliteHome}'"`;
      if (codexInstructionFile) {
        cmd += ` -c "model_instructions_file=${codexInstructionFile.replace(/\\/g, '\\\\')}"`;
      }
      const effectiveCodexMcpEntries = effectiveCodexMcpProfile === 'none' ? [] : opts.codexMcpEntries;
      cmd += buildCodexEphemeralMcpArgs([...(effectiveCodexMcpEntries || []), ...(opts.codexPinnedMcpEntries || [])]);
      const allowedGroupMcpNames = [
        ...(effectiveCodexMcpProfile === 'none' ? [] : CODEX_MANAGED_MCP_NAMES),
        ...(Array.isArray(effectiveCodexMcpEntries) ? effectiveCodexMcpEntries.map(entry => entry && entry.name) : []),
      ];
      cmd += buildCodexMcpIsolationArgs(sessionEnv.CODEX_HOME || null, {
        meetingId: opts.meetingId,
        cwd: spawnCwd,
        mcpProfile: effectiveCodexMcpProfile,
        allowedNames: allowedGroupMcpNames,
      });
      if (isCodexRuntime) {
        // hook 是 PTY Codex 的身份与状态来源；部署失败不拦启动，但要在会话上留痕。
        // 个人策略同步进 hooks.json 的守卫一并信任，否则 Codex 0.159 起启动即停在 hook 审核页。
        let trustedHooks = null;
        try { trustedHooks = require('./agent-user-context').codexPolicyHooks(sessionEnv, getHubDataDir()); }
        catch (error) { console.warn('[codex-hooks] 个人策略读取失败，仅信任 Hub hook:', error.message); }
        const hookResult = require('./codex-hook-integration').ensureCodexHookIntegration({
          codexHome: sessionEnv.CODEX_HOME || null,
          trustedHooks,
        });
        info.hookIntegrationWarning = hookResult.errors.length ? hookResult.errors.join('；') : null;
        cmd += ` -c features.hooks=true`;
        try {
          const cliTheme = require('./cli-coldwhite-theme').ensureCodexTheme(sessionEnv, opts.hubUiTheme);
          cmd += ` -c tui.theme=${cliTheme}`;
        } catch (error) { console.warn('[CLI theme] Codex:', error.message); }
      }
      cmd += '\r\n';
      let sent = false;
      let debounceTimer = null;
      const watcher = ptyProcess.onData(() => {
        if (sent) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          if (sent) return;
          sent = true;
          watcher.dispose();
          this._writeManagedCodexLaunch(id, cmd, 'create-pty-ready', ptyProcess);
        }, 200);
      });
      const safetyTimer = setTimeout(() => {
        if (sent) return;
        sent = true;
        watcher.dispose();
        if (debounceTimer) clearTimeout(debounceTimer);
        this._writeManagedCodexLaunch(id, cmd, 'create-safety-timeout', ptyProcess);
      }, 3000);
      pendingTimers.push(safetyTimer);

      // picker 模式下把 Filter 从 Cwd 切到 All，让所有目录的历史会话都列出来
      if (kind.endsWith('-resume') || opts.codexResumePicker) {
        this._autoExpandResumePicker(id, ptyProcess, {
          marker: /Resume a previous session|Filter:\s*\[?Cwd\]?/i,
          key: '\x1b[C',   // Right
        });
      }
    }

    if (qwenTerminal || zcodeTerminal) {
      // PowerShell 就绪后敲 qwen / zcode 的启动命令（和 Kimi 终端同一做法）；目录信任提示由交接控制器按适配器的 prelude 处理。
      const cmd = (zcodeTerminal ? require('./zcode-acp-profile').terminalCommand(zcodeLaunch) : require('./qwen-acp-profile').terminalCommand(qwenLaunch)) + '\r\n';
      let sent = false;
      let debounceTimer = null;
      const send = () => { if (sent) return; sent = true; watcher.dispose(); if (debounceTimer) clearTimeout(debounceTimer); const s = this.sessions.get(id); if (s && s.pty === ptyProcess) this._writePtyLaunchCommand(id, s, cmd); };
      const watcher = ptyProcess.onData(() => {
        if (sent) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(send, 200);
      });
      pendingTimers.push(setTimeout(send, 3000));
    }

    if (isKimi) {
      const model = opts.model || DEFAULT_MODEL_BY_KIND.kimi;
      // 首次 OAuth 前，官方 CLI 尚未把 managed K3 alias 写入 config.toml；此时强传
      // `--model kimi-code/k3` 会在 TUI 出现前直接退出，用户反而无法输入 /login。
      // 未配置时先启动原生登录 TUI；OAuth 完成后官方刷新会写入该 alias，后续启动再显式锁 K3。
      // 权限档按启动中心选的来（kimi 0.x / 2.x 参数含义不同，由 core/kimi-acp-profile.js 按版本选）；Hub 线路用线路里的模型。
      const permFlag = kimiLaunch ? kimiLaunch.permissionFlag : '--yolo';
      const launchModel = kimiLaunch?.hubRoute ? kimiLaunch.model : model;
      let cmd = `${kimiCommandPrefix(sessionEnv)}${permFlag ? ' ' + permFlag : ''}${kimiModelArg(launchModel, sessionEnv)}`;
      if (opts.useResume && opts.kimiSid) {
        cmd += ` --session ${quotePowerShellLiteral(opts.kimiSid)}`;
      } else if (kind === 'kimi-resume' || opts.kimiResumePicker) {
        cmd += ' --session';
      } else if (opts.useContinue) {
        cmd += ' --continue';
      }
      cmd += '\r\n';
      let sent = false;
      let debounceTimer = null;
      const watcher = ptyProcess.onData(() => {
        if (sent) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          if (sent) return;
          sent = true;
          watcher.dispose();
          const s = this.sessions.get(id);
          if (s && s.pty === ptyProcess) this._writePtyLaunchCommand(id, s, cmd);
        }, 200);
      });
      const safetyTimer = setTimeout(() => {
        if (sent) return;
        sent = true;
        watcher.dispose();
        if (debounceTimer) clearTimeout(debounceTimer);
        const s = this.sessions.get(id);
        if (s && s.pty === ptyProcess) this._writePtyLaunchCommand(id, s, cmd);
      }, 3000);
      pendingTimers.push(safetyTimer);

      // picker 模式下按 Ctrl+A 展开全部会话（默认只列当前目录）。
      // marker 必须够窄：这两条只在 picker 的页脚/空态里出现。曾经把 `Sessions\b`
      // 也算作命中，但那个词在正常输出里也可能出现，一旦误判就会往用户的实时会话里
      // 打进一个 Ctrl+A（TUI 里通常是行首/全选），属于可见的干扰。
      if (kind === 'kimi-resume' || opts.kimiResumePicker) {
        this._autoExpandResumePicker(id, ptyProcess, {
          marker: /Ctrl\+A\s+all|No sessions found/i,
          key: '\x01',   // Ctrl+A
        });
      }
    }

    if (channelPlan.primary === 'structured') this._registerChannel(id, kind, info, ptyProcess, channelPlan, { opts, cwd: spawnCwd, env: sessionEnv });
    // 会话进程已经拉起，补记进程号这一步遇到登记库忙不能推翻整次创建（否则外层的忙时重试会再建一个）：
    // 记一行日志，打开预约本身已在创建开头登记成功。
    try { this._refreshOpenIdentity(id); }
    catch (error) { console.error('[session-owner] PID binding failed:', error.message); }
    return { ...info };
  }

  _handlePtyExit(sessionId, ptyProcess, exitInfo) {
    const shutdownWaiter = this._shutdownExitWaiters.get(sessionId);
    const isShutdownExit = !!(shutdownWaiter && shutdownWaiter.pty === ptyProcess);
    const entry = this.sessions.get(sessionId);
    // Guard against id reuse: if a fresh session has already taken this id
    // (e.g., via restart-session reusing old.id), the entry's pty will be the
    // new one. Never delete that replacement when the old PTY exits late.
    if (!entry || entry.pty !== ptyProcess) {
      if (isShutdownExit) {
        this._shutdownExitWaiters.delete(sessionId);
        shutdownWaiter.resolve(exitInfo || null);
      }
      return false;
    }
    if (!isShutdownExit && entry.channelSwitch && !entry.closeRequestedAt) { this._detachForChannel(sessionId, entry, exitInfo); return false; }
    // DSH 适配器在交接 / 强制出口 / 重连中自己 closeStrict()+kill() 结构化句柄（不经 stopSessionForChannel）：同样只是移交，不是用户关会话。
    // 整个应用正在等这个句柄退出时，继续走下方的落盘和退出确认，不能把回执留给交接流程。
    if (!isShutdownExit && this._channelHandoffExit?.(sessionId, entry, ptyProcess)) { this._detachForChannel(sessionId, entry, exitInfo); return false; }
    if (entry.attachedPty) this._endAttachedPty(sessionId, entry); // 主进程已退，挂接终端失去服务端
    entry.confirmedExit = exitInfo || {};
    // 删除收尾的退出（复核 r2 P0-1）或新建启动中途失败的收尾：不再按 entry.info 写回会话文件，免得留下幽灵记录或挡住恢复。
    if ((entry.deletedAt || entry.abortedCreate) && this.openLeases?.has(sessionId) && !entry.openReleaseReady) entry.openReleaseReady = true;
    if (entry.abortedCreate) {
      const store = require('./session-store');
      store.cancelDirty(sessionId);
      store.deleteSessionFile(sessionId);
    }
    if (this.openLeases?.has(sessionId) && !entry.openReleaseReady) {
      return require('./session-store').flushSessionForRelease(sessionId, entry.info).catch((error) => {
        // 落盘失败（磁盘满、文件被占用）不能让会话卡在"正在休眠"：明说一声，仍按休眠收尾，
        // 旧的会话文件和界面侧 state.json 里的副本仍在（A1-14）。
        console.warn('[session] flush before release failed:', sessionId, error && error.message);
        setTimeout(() => this.emit('session-notice', { sessionId, level: 'warning',
          message: `会话记录最后一次保存失败（${error && error.message ? error.message : error}），已先收为休眠；之前保存的内容还在，请检查磁盘空间。` }), 0);
      }).then(() => {
        entry.openReleaseReady = true;
        return this._handlePtyExit(sessionId, ptyProcess, exitInfo);
      });
    }
    const meetingId = entry.info ? entry.info.meetingId : null;
    // A CLI can exit before Hub enters graceful shutdown (for example when
    // Windows closes the launcher console). That is not a request to remove
    // the logical group member or its native conversation identity.
    const unexpectedMemberExit = !!meetingId && !entry.closeRequestedAt && require('./session-capabilities').keepsRecordOnExit(entry.info);
    const wasSuspended = !!entry.suspendRequestedAt || unexpectedMemberExit || !!entry.keepCardOnExit;
    const dormantInfo = wasSuspended
      ? {
        ...entry.info,
        status: 'dormant',
        suspendedAt: entry.suspendRequestedAt || Date.now(),
        suspendReason: entry.suspendReason || (entry.keepCardOnExit ? 'restart' : unexpectedMemberExit ? 'process-exit' : 'manual'),
      }
      : null;
    if (entry._cancelPendingLaunchEnter) entry._cancelPendingLaunchEnter();
    if (entry.terminalSnapshot) entry.terminalSnapshot.dispose();
    this._releaseOpenSession(sessionId);
    this.sessions.delete(sessionId);
    if (isShutdownExit && entry.channelSwitch) {
      // 退出确认和本次交接在等同一个进程。唤醒交接方，但不保留登记，也不再启动替代进程。
      const pending = entry.channelSwitch;
      delete entry.channelSwitch;
      entry.channelDetached = true;
      pending.resolve?.();
    }
    this._channelForget(sessionId, entry);
    // App shutdown is process cleanup, not a user request to delete or suspend
    // a logical session. Preserve meeting membership and persisted cards; the
    // final shutdown flush writes the same logical state that existed before
    // PTY drainage began.
    if (isShutdownExit) {
      this._shutdownExitWaiters.delete(sessionId);
      shutdownWaiter.resolve(exitInfo || null);
      const shutdownDormantInfo = {
        ...entry.info,
        status: 'dormant',
        suspendedAt: Date.now(),
        suspendReason: 'shutdown-cancelled',
      };
      if (shutdownWaiter.timedOut) {
        this.onSessionSuspended(sessionId, meetingId, shutdownDormantInfo, exitInfo || null);
      } else {
        this._shutdownDrainedSessions.set(sessionId, {
          meetingId,
          session: shutdownDormantInfo,
          exitInfo: exitInfo || null,
        });
      }
      return true;
    }
    if (wasSuspended) {
      this.onSessionSuspended(sessionId, meetingId, dormantInfo, exitInfo || null);
    } else {
      this.onSessionClosed(sessionId, meetingId, { ...(exitInfo || {}), requested: !!entry.closeRequestedAt });
    }
    return true;
  }

  _terminatePty(session) {
    const pty = session.pty;
    if (!pty || session.confirmedExit) return false;
    // API-backed drivers own their asynchronous close/retry state. In
    // particular, Codex can report a failed close after kill() has returned.
    // CLI providers share the ACP routing label but contain a real PTY.
    const backend = session.info?.runtimeBackend;
    if (['codex-app-server', 'claude-stream-json'].includes(backend)
        || (backend === 'acp' && !pty.isCliProvider)) {
      pty.kill();
      return true;
    }
    if (this._ptyTerminationRequests.has(pty)) return false;
    // node-pty's Windows kill is not idempotent while native onExit is pending:
    // a second request can close the same pseudoconsole handle twice. Track the
    // PTY object (not a reusable session id), before calling into native code.
    this._ptyTerminationRequests.add(pty);
    const owner = require('./pty-process-owner').ptyProcessOwner(pty);
    if (owner) this._ptyTerminationOwners.set(pty, owner);
    try {
      pty.kill();
      return true;
    } catch (error) {
      this._ptyTerminationRequests.delete(pty);
      this._ptyTerminationOwners.delete(pty);
      throw error;
    }
  }

  // ── Windows 分层 Job Object 第 1 层（2026-11-23 P2）──────────────────────────────
  // 每个真实 PTY 会话一个盒子，key 为 pty:<会话>:<代>；共享 serve、ACP 卡片会话不走这条启动路径，从不进这一层。
  // 默认只给 CodeAgent 终端（与关闭补杀 session-close-sweep 同范围）：其他 CLI 登录时拉起的浏览器、命令行里打开的 VS Code
  // 都是它的子进程，进盒后关会话会被一起结束，属于行为变化。AI_HUB_WIN32_JOB_PTY=all 可放开到全部 PTY 会话。
  _bindPtyJob(sessionId, ptyProcess, owner) {
    const qos = require('./win32-job-qos').getWin32JobQos();
    if (!qos.enabled() || this._ptyJobKeys.has(ptyProcess)) return '';
    // 双保险：进程号是共享 serve 或临时 serve 的（ACP 会话的 pid 就是共享 serve），绝不放进第 1 层。
    const shared = [...require('./codeagent-serve-host').livePids(), ...require('./codeagent-serve').tempServePids()];
    if (shared.includes(Number(owner.pid))) return '';
    // observedAt 是看到这个 pid 的时刻，进程不可能晚于这一刻出生：作为出生时间上界（broker 严格核对，晚 1 毫秒出生也拒绝）。
    const key = qos.assign(`pty:${sessionId}`, owner.pid, { maxStartMs: owner.observedAt, layer: 'pty' });
    if (key) this._ptyJobKeys.set(ptyProcess, key);
    return key;
  }
  _releasePtyJob(ptyProcess) {
    const key = this._ptyJobKeys.get(ptyProcess);
    if (!key) return false;
    this._ptyJobKeys.delete(ptyProcess);
    require('./win32-job-qos').getWin32JobQos().terminate(key).catch(() => {});
    return true;
  }
  ptyJobKey(sessionId) {
    const pty = this.sessions.get(sessionId)?.pty;
    return (pty && this._ptyJobKeys.get(pty)) || '';
  }
  sessionToolPaths(sessionId) {
    const entry = this.sessions.get(sessionId);
    return entry && !entry.confirmedExit && entry.pty ? [...(entry.toolPaths || [])] : [];
  }

  // 只读：给会议体检后台（core/company-assistant/meeting-health.js）查会话的运行方式、进程盒键与进程号，不改会话状态。
  inspectSessionProcess(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.confirmedExit || !entry.pty) return null;
    const info = entry.info || {}, pty = entry.pty, host = pty.host;
    const isServe = info.codeagentRunMode === 'serve' || info.acpProfileId === 'codeagent-serve' || !!host;
    if (isServe) {
      if (host?.remote) return { sessionId, mode: 'remote', pid: null, jobKey: '', shared: true, terminalPid: Number(pty.terminal?.pid) || null };
      const pid = Number(host?.pid || pty.pid) || null;
      const jobKey = String(host?.jobKey || '');
      const shared = info.codeagentMemberCard !== true && host?.idleCloseMs !== 0;
      return { sessionId, mode: 'serve', pid, jobKey, shared, serveKey: host?.key || (pid ? `pid:${pid}` : ''), terminalPid: Number(pty.terminal?.pid) || null,
        ...(!pid && host === null && !pty.active && !pty.terminal ? {notStarted:true} : {}) };
    }
    const pid = Number(pty.pid || pty.proc?.pid || pty.client?.proc?.pid) || null;
    let shared = false, serveKey = '', jobKey = this.ptyJobKey(sessionId);
    if (pid) {
      try {
        const matched = require('./codeagent-serve-host').listHosts().find(h => Number(h.pid) === pid);
        if (matched) {
          shared = true;
          serveKey = matched.key || `pid:${pid}`;
          if (matched.jobKey) jobKey = String(matched.jobKey);
        }
      } catch {}
    }
    return { sessionId, mode: shared ? 'serve' : 'pty', pid, jobKey, shared, ...(serveKey ? { serveKey } : {}),
      ...(!pid && info.runtimeBackend === 'codex-app-server' && pty.entry === null ? {notStarted:true} : {}) };
  }
  // 低开销模式 EcoQoS 即时唤醒（main/low-overhead-controller.js 装）：切到会话、向它输入时同步调用。
  setEcoWake(fn) { this._ecoWake = typeof fn === 'function' ? fn : null; }

  // 关闭 / 休眠 CodeAgent 终端时补杀进程树残余（2026-11-23，core/session-close-sweep.js createExitTreeSweep）。
  // main 装上 sweeper 才生效；单测和公开版不装时照旧直接结束。Hub 退出走 _terminatePty，不经这里。
  setCodeAgentExitSweep(sweeper) { this._codeagentExitSweep = sweeper || null; }

  // mode：'close' | 'suspend'。返回值同 _terminatePty（true 表示已发出结束请求，含「拍完快照马上结束」的情况）。
  _terminateWithTreeSweep(sessionId, session, { mode = 'close', arranged = false } = {}) {
    const sweep = this._codeagentExitSweep;
    const pty = session && session.pty;
    const backend = session?.info?.runtimeBackend;
    const apiBacked = ['codex-app-server', 'claude-stream-json'].includes(backend) || (backend === 'acp' && !pty?.isCliProvider);
    const rootPid = Number(pty && pty.pid) || 0;
    if (!sweep || arranged || !pty || apiBacked || !rootPid || session.confirmedExit || !isCodeAgentKind(session.info?.kind)
        || this._ptyTerminationRequests.has(pty)) {
      return this._terminatePty(session);
    }
    if (session._exitSweepPending) return true;
    let plan = null;
    try { plan = sweep.plan(rootPid, { startedAt: Number(session.startedAt) || 0 }); } catch { plan = null; }
    const label = `session=${String(sessionId).slice(0, 8)}`;
    if (!plan) return this._terminatePty(session);
    if (plan.before) {
      const result = this._terminatePty(session);
      if (result) { try { sweep.schedule(plan.before, { rootPid, label }); } catch { /* 补杀安排不上不影响关闭 */ } }
      return result;
    }
    // 缓存里没有这棵树：现拍快照（最多几秒）再结束。
    session._exitSweepPending = true;
    Promise.resolve(plan.pending).catch(() => []).then(before => {
      session._exitSweepPending = false;
      if (this.sessions.get(sessionId) !== session || session.confirmedExit || Number(session.pty?.pid) !== rootPid) return;
      if (mode === 'suspend' && !session.suspendRequestedAt && !session.closeRequestedAt) return;
      let result = false;
      try { result = this._terminatePty(session); }
      catch (error) {
        const message = error && error.message ? error.message : String(error);
        if (mode === 'suspend' && !session.closeRequestedAt) { session.suspendRequestedAt = 0; session.suspendReason = null; session.info.status = 'idle'; }
        this.emit('session-notice', { sessionId, level: 'warning', message: `结束会话进程失败（${message}），可以稍后重试。` });
        return;
      }
      if (result && Array.isArray(before)) { try { sweep.schedule(before, { rootPid, label }); } catch { /* 同上 */ } }
    });
    return true;
  }

  async _readPtyProcessBirth(pid) {
    const script = `$ErrorActionPreference='Stop'; $p=Get-Process -Id ${pid}; try { [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } finally { $p.Dispose() }`;
    return new Promise((resolve, reject) => {
      require('child_process').execFile(windowsPowerShellPath(),
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { windowsHide: true, timeout: 5000, encoding: 'utf8' },
        (error, stdout) => error ? reject(error) : resolve(Number(String(stdout).trim())));
    });
  }

  async _forceTerminatePty(sessionId, session) {
    // A late exit or replacement must never redirect this retry to another
    // session. The PID comes only from the still-owned PTY, not user input.
    if (this.sessions.get(sessionId) !== session || session.confirmedExit) return null;
    const pid = Number(session.pty?.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) {
      throw new Error('无法确认待关闭会话的进程号，未强制结束进程');
    }
    const owner = this._ptyTerminationOwners.get(session.pty);
    if (!owner || owner.pid !== pid || !Number.isSafeInteger(owner.observedAt)) {
      throw new Error('会话进程归属已变化，未强制结束进程');
    }
    // A process born after native spawn returned is a reused PID. The anchor
    // predates the first kill; never synthesize it during shutdown. Probe only
    // on timeout retry, without the process inspector's cache.
    const birth = await this._readPtyProcessBirth(pid);
    if (!Number.isSafeInteger(birth) || birth <= 0 || birth > owner.observedAt) {
      throw new Error('会话进程号已复用或启动时间无法核对，未强制结束进程');
    }
    if (this.sessions.get(sessionId) !== session || session.confirmedExit) return null;
    if (Number(session.pty?.pid) !== pid
        || require('./pty-process-owner').ptyProcessOwner(session.pty) !== owner) {
      throw new Error('会话进程已替换，未强制结束进程');
    }
    // Recheck the exact generation inside the terminating process, holding an
    // OS handle throughout the tree kill so Windows cannot recycle the PID in between.
    // Tree kill without taskkill /T (2026-12-05): Office / WPS and everything under them
    // are skipped — a PowerPoint the AI opened is a descendant, and the user's decks live in it.
    const treeKill = require('./office-safe-kill').treeKillStatements(String(pid)).join('\n');
    const script = String.raw`$ErrorActionPreference='Stop'
$p=Get-Process -Id ${pid}
try {
  $heldHandle=$p.Handle
  $birth=[DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
  if ($birth -ne ${birth}) { throw 'PTY process identity changed; termination refused' }
${treeKill}
  $ErrorActionPreference='Stop'
  if (-not $p.WaitForExit(5000)) { throw 'PTY process tree kill did not end the root' }
} finally { $p.Dispose() }`;
    await new Promise((resolve, reject) => {
      require('child_process').execFile(windowsPowerShellPath(),
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        // The holder must outlive taskkill, including its timeout cleanup.
        // Killing the PowerShell parent on an outer timeout could release the
        // identity handle while its taskkill child was still running.
        { windowsHide: true }, error => error ? reject(error) : resolve());
    });
    // Successful taskkill is still not the native onExit acknowledgement.
    return pid;
  }

  closeSession(sessionId, options = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    // 非重建的关闭：撤掉排着的重建类操作并留墓碑；结束进程抛错（关闭没成）时撤回。
    const undoCancel = options && options.rebuild === true ? () => {} : this.cancelRebuilds(sessionId, 'closed');
    // An explicit close wins over an in-flight suspend request.
    // keepRecord（兼容 keepCard 重启保留）：只结束进程，会话按休眠留下（启动失败、关旧建新）。
    const keepCard = !!(options && options.rebuild === true && options.keepCard === true);
    const keepRecord = options?.keepRecord === true || keepCard;
    if (options?.abortCreate === true && !keepRecord) {
      session.abortedCreate = true;
      const store = require('./session-store');
      store.cancelDirty(sessionId);
      store.deleteSessionFile(sessionId);
    }
    session.suspendRequestedAt = keepRecord ? Date.now() : 0;
    if (keepRecord) session.suspendReason = options.rebuild === true ? 'restart' : 'launch-failed';
    // 删除 / 工作区迁移都走这里，CLI 自己崩掉不会。没这个标记时，
    // 渲染层收到的“会话关闭了”在这几种情况下一模一样，只能把崩掉的会话
    // 当成用户主动删的一起抹掉——用户看到的就是界面凭空回到空状态。
    session.closeRequestedAt = keepRecord ? 0 : Date.now();
    session.keepCardOnExit = keepCard;
    // 卡片成员的叠加设置文件随会话关闭删除（重开时重写）；改回过终端的成员已没有卡片标记，不看标记一律清（没有就什么也不做）。
    require('./member-card-serve').removeMemberSettings(getHubDataDir(), sessionId);
    // 专用 serve 还没退干净时镜像里的文件可能被占着、当场摘不掉：进程退出后再按延迟清理补一次（审查 F11 S2）。
    if (this._mayHoldMemberMirror(session)) this._scheduleMemberCardCleanup(sessionId, session);
    this.memberCardSelfcheckWait?.delete(sessionId);
    if (session._cancelPendingLaunchEnter) session._cancelPendingLaunchEnter();
    for (const t of session.pendingTimers) clearTimeout(t);
    if (!session.pty) {
      if (session.terminalSnapshot) session.terminalSnapshot.dispose();
      this._releaseOpenSession(sessionId, session.abortedCreate ? null : session.info);
      this.sessions.delete(sessionId);
      this._channelForget(sessionId, session);
      if (keepRecord) this.onSessionSuspended(sessionId, session.info.meetingId || null, { ...session.info, status: 'dormant', suspendedAt: Date.now(), suspendReason: session.suspendReason }, { noPty: true });
      else this.onSessionClosed(sessionId, null, { noPty: true, requested: true });
      return;
    }
    if (session.confirmedExit) return this._handlePtyExit(sessionId, session.pty, session.confirmedExit);
    try { this._terminateWithTreeSweep(sessionId, session, { mode: 'close', arranged: !!(options && options.treeSweepArranged) }); }
    catch (error) { undoCancel(); throw error; }
    // Do NOT delete from this.sessions here — the onExit handler does it.
    // The guard in onExit (entry.pty !== ptyProcess) requires the entry to
    // still be present so it can confirm the dying pty owns the entry.
    // Deleting early makes onExit see entry=undefined and return early, so
    // onSessionClosed never fires and the renderer never receives
    // `session-closed` — which is exactly the "X button does nothing" bug.
  }

  closeSessionRecoverably(sessionId, options = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: 'session-not-found', message: '会话不存在或已经休眠' };
    }
    if (session.confirmedExit) {
      session.suspendRequestedAt ||= Date.now();
      session.suspendReason = options.reason || 'user-close';
      // 进程已退出、正在等落盘：同样撤掉排着的重建类操作并留墓碑（当场撤，迟到的回落也挡住）；落盘失败、关闭没成时撤回。
      const undoCancel = REBUILD_SUSPEND_REASONS.has(options.reason) ? () => {} : this.cancelRebuilds(sessionId, options.reason && options.reason !== 'user-close' ? 'suspended' : 'closed');
      return Promise.resolve(this._handlePtyExit(sessionId,session.pty,session.confirmedExit))
        .then(()=>({ok:true,sessionId,action:'suspended',recoverable:true}),error=>{ undoCancel(); return {ok:false,error:'history-save-failed',message:error.message}; });
    }
    // CodeAgent 还没收到第一个 hook（没有原生身份）：没有可恢复的对话，休眠只会被
    // native-session-id-missing 拒绝，用户关不掉。直接结束 PTY。
    const unbound = isCodeAgentKind(session.info.kind) && session.info.codeagentIdentityPending === true
      && !getSessionResumeIdentity(session.info);
    if (unbound || !supportsRecoverableSuspend(session.info)) {
      this.markSessionClosed(sessionId);
      this.closeSession(sessionId, { treeSweepArranged: !!options.treeSweepArranged });
      return { ok: true, sessionId, action: 'closed', recoverable: false };
    }
    const result = this.suspendSession(sessionId, {
      ...options,
      reason: options.reason || 'user-close',
      allowSharedViewerDetach: session.pty?.control?.shared && session.pty.control.role === 'viewer',
    });
    return result && result.ok
      ? { ...result, action: 'suspended', recoverable: true }
      : result;
  }

  // 休眠闸门的唯一判定处。suspendSession（真执行）和 previewIdleSuspend（预演）
  // 都走这里，保证「预演说会休眠」和「实际会休眠」永远是同一套判据——
  // 两边各写一份迟早会漂移，那样预演就失去意义了。
  //
  // 返回 { ok:false, error, message } 表示不休眠；{ ok:true, ... } 表示可以。
  _pendingBackgroundTasks(info) {
    if (!info || !isClaudeFamily(info.kind)) return 0;
    try {
      const file = require('./unfinished-turn').locateTranscript(info);
      if (!file) return 0;
      const st = require('./background-tasks-pending').readPendingBackground(file);
      // 6 小时按最近一条未完成后台命令的启动时刻算（审查建议：完成通知万一没对上，后续聊天不再给它续命）。
      const startedAt = st.pendingAt || st.lastAt;
      return st.pending > 0 && startedAt && Date.now() - startedAt < 6 * 3600 * 1000 ? st.pending : 0;
    } catch { return 0; }
  }

  // 回合结束后还挂着后台任务（#2718）：「立即重启」、关 Hub 前的判忙用（core/session-busy.js），与自动休眠同一套计数。
  // 原生运行时只认连着的（断开后的记录可能过时，免得重启一直等）。
  hasBackgroundWork(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (typeof session.pty?.backgroundBusy === 'function' && session.pty.backgroundBusy() === true) return true;
    const runtime = session.info?.nativeRuntime;
    if (runtime?.connection === 'connected' && (runtime.backgroundTasks?.length || runtime.backgroundActivities?.length)) return true;
    return this._pendingBackgroundTasks(session.info) > 0;
  }

  // 按电脑配置分档（2026-12-03）：轻载 / 标准档下，群聊成员闲置满 meetingMemberIdleMs、调用方判定没有在途回合，
  // 才和普通会话一样参与自动休眠。没给这两个参数（默认、高配档）= 原来的「群聊成员一律不收」。
  _meetingMemberMayRest(sessionId, session, options = {}) {
    const memberIdleMs = Number(options.meetingMemberIdleMs) || 0;
    if (!(memberIdleMs > 0) || typeof options.isMeetingMemberBusy !== 'function') return false;
    let busy = true;
    try { busy = options.isMeetingMemberBusy(sessionId, session.info) !== false; } catch { busy = true; }
    if (busy) return false;
    const now = Number(options.now) || Date.now();
    return now - suspendActivityAt(session) >= memberIdleMs;
  }

  _evaluateSuspendEligibility(sessionId, options = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: 'session-not-found', message: '会话不存在或已经休眠' };
    }
    // CodeAgent Lite 在途回合：收会话的路径（闲置、内存、低开销上限、自救、手动）一律算忙、不收（2026-12-04 P0）。
    // 只认会话对象自己报的「这一轮还在共享 serve 里跑」，不看可能过时的 nativeRuntime；serve 已退出、连接已断时它报 false。
    // 例外（审查 P1-2）：这一轮卡住了（结果不明、断线）时，用户亲手关闭 / 休眠 / 重启 / 改回终端放行，原生闸门也不再拦，免得只能删卡。
    const isLite = typeof session.pty?.turnInFlight === 'function';
    const liteUserRelease = isLite && !(Number(options.minIdleMs) > 0)
      && (options.serveFallback === true || LITE_USER_RELEASE_REASONS.has(options.reason))
      && typeof session.pty.turnStuck === 'function' && session.pty.turnStuck() === true;
    if (isLite && !liteUserRelease && session.pty.turnInFlight() === true) {
      return { ok: false, error: 'codeagent-lite-turn', message: '卡片模式会话这一轮还在执行，不会被休眠' };
    }
    // 后台终端里发起的一轮（不是卡片发的）：自动收会话的路径（带闲置门槛）同样算忙（#139 审查 P2）。
    if (isLite && Number(options.minIdleMs) > 0 && typeof session.pty.backgroundBusy === 'function' && session.pty.backgroundBusy() === true) {
      return { ok: false, error: 'codeagent-background-busy', message: '卡片模式会话后台还在执行，不会被自动休眠' };
    }
    if (options.requireSettledCodeAgent && Number(options.minIdleMs) > 0 && isCodeAgentKind(session.info.kind)
        && (session.agentTurnActive === true || !['idle', 'completed', 'interrupted', 'failed'].includes(session.info.status)
          || !(Number(session.agentTurnFinishedAt) > 0) || Number(session.lastInputAt || 0) > session.agentTurnFinishedAt)) {
      // 记下是哪一条没满足（排查「交付后终端成员一直不休眠」用）。
      const why = session.agentTurnActive === true ? '这一轮还在跑' : !['idle', 'completed', 'interrupted', 'failed'].includes(session.info.status) ? `状态是 ${session.info.status}`
        : !(Number(session.agentTurnFinishedAt) > 0) ? '没记到这一轮的完成时间' : '完成后又有输入';
      return { ok: false, error: 'codeagent-not-settled', message: `CodeAgent 尚未确认完成，或完成后仍有输入，已跳过自动休眠（${why}）` };
    }
    if (session.info.agentRuntime === 'pty' && session.agentTurnActive
        && (options.reason === 'meeting-room-complete' || Number(options.minIdleMs) > 0)) {
      return { ok:false, error:'pty-turn-unfinished', message:'CLI 仍在执行或等待操作，已跳过自动休眠' };
    }
    if (['codex-app-server','acp','claude-stream-json'].includes(session.info.runtimeBackend)) {
      const runtime = session.info.nativeRuntime;
      const sharedViewerDetach = options.allowSharedViewerDetach === true
        && session.pty?.control?.shared && session.pty.control.role === 'viewer';
      // DSH 卡片换权限档没接回（Issue #1094 复审 r2）：连接已断、没有在跑的东西，允许休眠以便按原档接回；连接中、已连上的照常核对。
      const deadPermissionSwitch = options.permissionSwitch === true && !!runtime && !['connected', 'connecting'].includes(runtime.connection)
        && !runtime.backgroundTasks?.length && !runtime.backgroundActivities?.length;
      if (!sharedViewerDetach && !options.serveFallback && !liteUserRelease && !deadPermissionSwitch && (!runtime || runtime.connection !== 'connected'
          || !['idle','completed','interrupted','failed'].includes(runtime.state)
          || runtime.backgroundTasks?.length || runtime.backgroundActivities?.length)) {
        return {ok:false,error:'native-turn-unfinished',message:'会话仍在执行、等待操作或状态待核对'};
      }
    }
    if (session.suspendRequestedAt) {
      return { ok: false, error: 'suspend-pending', message: '会话正在进入休眠' };
    }
    if (session.info && session.info.purpose === 'xresearch-research') {
      return { ok: false, error: 'protected-session', message: '扩展投研任务不能从这里休眠' };
    }
    if (!getSessionResumeIdentity(session.info)) {
      return {
        ok: false,
        error: 'native-session-id-missing',
        message: '尚未绑定原生会话 ID，请等待本轮完成后再休眠',
      };
    }
    if (options.excludePinned && session.info && session.info.pinned) {
      return { ok: false, error: 'pinned', message: '置顶会话不会被批量休眠' };
    }
    if (options.excludeMeeting && session.info && session.info.meetingId && !this._meetingMemberMayRest(sessionId, session, options)) {
      return { ok: false, error: 'meeting-member', message: '群聊成员不会被批量休眠' };
    }
    if (options.excludeFocused && this.focusedSessionId === sessionId) {
      return { ok: false, error: 'focused', message: '当前会话不会被批量休眠' };
    }
    // 卡片成员每人一个专用 serve（core/member-card-serve.js），单独休眠能腾出内存，不按共享 serve 排除。
    // 每会话专用 serve（卡片成员、助理卡片：放手即关）休眠能腾出整台 serve，不按共享 serve 豁免（审查 B4）。
    const dedicatedServe = session.info?.codeagentMemberCard === true || session.pty?.host?.idleCloseMs === 0;
    if (options.excludeServe && session.info && session.info.codeagentRunMode === 'serve' && !dedicatedServe) {
      return { ok: false, error: 'codeagent-lite', message: '卡片模式会话共用后台进程，单独休眠腾不出内存' };
    }
    if (options.excludeNeedsInput && session.info && (session.info.modelConfirmationRequired === true
        || require('./session-attention-state').sessionNeedsUserInput(session.info) === true)) {
      return { ok: false, error: 'needs-user-input', message: '会话在等你确认或回答，不会被批量休眠' };
    }
    const excludedSessionIds = options.excludeSessionIds;
    const isExplicitlyExcluded = excludedSessionIds instanceof Set
      ? excludedSessionIds.has(sessionId)
      : Array.isArray(excludedSessionIds) && excludedSessionIds.includes(sessionId);
    if (isExplicitlyExcluded) {
      return { ok: false, error: 'active-task', message: '会话仍有后台任务，已跳过休眠' };
    }

    const now = Number(options.now) || Date.now();
    const lastActivityAt = suspendActivityAt(session);
    const minIdleMs = Math.max(0, Number(options.minIdleMs) || 0);
    const idleMs = Math.max(0, now - lastActivityAt);
    if (minIdleMs > 0 && idleMs < minIdleMs) {
      return {
        ok: false,
        error: 'recently-active',
        message: '会话最近仍有活动，已跳过',
        lastActivityAt,
        idleMs,
        // 还差多久够钟。界面上把「为什么没休眠」说清楚，全靠这个数。
        remainingMs: minIdleMs - idleMs,
      };
    }

    // 自动休眠（闲置、内存紧张、低开销上限）不收还挂着后台命令的会话：回合结束后后台编译、测试、合入还在跑，
    // 放在最后：读记录尾部比前面几关都贵，只对真要收的会话读。
    if (minIdleMs > 0 || options.reason === 'idle-timeout') {
      const bg = this._pendingBackgroundTasks(session.info);
      if (bg > 0) return { ok: false, error: 'background-task', message: `还有 ${bg} 个后台命令没跑完，已跳过自动休眠` };
    }

    return { ok: true, session, now, lastActivityAt, idleMs, remainingMs: 0 };
  }

  // 预演：按自动巡检那套参数逐个会话跑一遍闸门，只报结论不动任何 PTY。
  // 这是为了回答「我的 claude 会话到底会不会自动休眠、不会的话卡在哪一关」——
  // 在此之前 suspendIdleSessions 只回一个 skipped 计数，看不出是哪个会话、差多久。
  previewIdleSuspend(options = {}) {
    const idleMs = Math.max(60 * 1000, Number(options.idleMs) || DEFAULT_IDLE_SUSPEND_MS);
    const now = Number(options.now) || Date.now();
    const items = [];
    for (const sessionId of [...this.sessions.keys()]) {
      const session = this.sessions.get(sessionId);
      if (!session) continue;
      const verdict = this._evaluateSuspendEligibility(sessionId, {
        now,
        minIdleMs: isCodeAgentKind(session.info.kind) && Number(options.codeagentIdleMs) > 0
          ? Math.min(idleMs, Math.max(60000, Number(options.codeagentIdleMs))) : idleMs,
        requireSettledCodeAgent: options.requireSettledCodeAgent,
        excludePinned: options.excludePinned !== false,
        excludeMeeting: options.excludeMeeting === true,
        excludeFocused: options.excludeFocused !== false,
        excludeSessionIds: options.excludeSessionIds,
        meetingMemberIdleMs: options.meetingMemberIdleMs,
        isMeetingMemberBusy: options.isMeetingMemberBusy,
        excludeNeedsInput: options.excludeNeedsInput === true,
        excludeServe: options.excludeServe === true,
      });
      const info = session.info || {};
      items.push({
        sessionId,
        kind: info.kind || '',
        title: info.title || '',
        purpose: info.purpose || '',
        hidden: info.hiddenFromSidebar === true,
        // 内存紧张休眠只收「明确答完、停下来」的：本轮还在跑或状态是 running / waiting 的不算；Lite 认会话对象自报的在途回合。
        settled: session.agentTurnActive !== true && !['running', 'waiting', 'starting', 'suspending'].includes(info.status)
          && !(typeof session.pty?.turnInFlight === 'function' && session.pty.turnInFlight() === true),
        eligible: verdict.ok === true,
        reason: verdict.ok ? null : (verdict.error || 'unknown'),
        message: verdict.ok ? null : (verdict.message || ''),
        idleMs: Number(verdict.idleMs) || 0,
        remainingMs: Number(verdict.remainingMs) || 0,
        lastActivityAt: Number(verdict.lastActivityAt) || 0,
      });
    }
    items.sort((a, b) => (b.eligible - a.eligible) || (b.idleMs - a.idleMs));

    const byReason = {};
    const byKind = {};
    for (const item of items) {
      const base = String(item.kind || '?').replace(/-resume$/, '');
      byKind[base] = byKind[base] || { total: 0, eligible: 0 };
      byKind[base].total += 1;
      if (item.eligible) byKind[base].eligible += 1;
      else byReason[item.reason] = (byReason[item.reason] || 0) + 1;
    }
    return {
      ok: true,
      idleMs,
      now,
      total: items.length,
      eligibleCount: items.filter(item => item.eligible).length,
      byReason,
      byKind,
      items,
    };
  }

  // 「释放内存」面板用：每个活会话的终端进程 PID、身份与能否休眠。
  // 能否休眠直接走 _evaluateSuspendEligibility，和真执行用同一套判据。
  describeSessionsForMemory(options = {}) {
    const now = Number(options.now) || Date.now();
    // options.suspendOptions：换一组闸门参数（内存紧张提示用 MEMORY_HINT_SUSPEND_OPTIONS）；excludeSessionIds：受保护会话。
    const suspendOptions = { ...(options.suspendOptions || MEMORY_RELEASE_SUSPEND_OPTIONS), now,
      ...(options.excludeSessionIds ? { excludeSessionIds: options.excludeSessionIds } : {}) };
    const rows = [];
    for (const [sessionId, session] of this.sessions) {
      const info = session.info || {};
      const verdict = this._evaluateSuspendEligibility(sessionId, suspendOptions);
      const lastActivityAt = suspendActivityAt(session);
      const ptyPid = Number(session.pty && session.pty.pid);
      rows.push({
        id: sessionId,
        title: info.title || '',
        kind: info.kind || '',
        meetingId: info.meetingId || null,
        pinned: info.pinned === true,
        focused: this.focusedSessionId === sessionId,
        running: session.agentTurnActive === true || info.status === 'running',
        status: info.status || '',
        nativeId: getSessionResumeIdentity(info) || null,
        ptyPid: Number.isFinite(ptyPid) && ptyPid > 0 ? ptyPid : null,
        lastActivityAt,
        idleMs: Math.max(0, now - lastActivityAt),
        suspendable: verdict.ok === true,
        blockReason: verdict.ok ? null : (verdict.error || 'unknown'),
        blockMessage: verdict.ok ? null : (verdict.message || ''),
      });
    }
    return rows;
  }

  // 休眠留痕（#139，2026-12-08）：回收了谁、为什么、当时 Lite 这一轮在不在跑，统一从这里发 'suspend-audit'，
  // 用户事后查日志找不到「是谁收的」。被「回答中不收」挡下的 Lite 也记一笔（同一会话 10 分钟最多一条），证明闸门在起作用。
  // 只记会话号前 8 位，不记标题（标题取自首条提问，属聊天内容；审查 P2）。
  _auditSuspend(event, sessionId, session, options, extra = {}) {
    if (!session) return;
    const info = session.info || {};
    const reason = typeof options.reason === 'string' && options.reason.trim() ? options.reason.trim() : 'manual';
    if (event === 'suspend-refused') {
      const key = `${sessionId}|${extra.error || ''}`;
      const at = Date.now();
      this._suspendAuditRefusedAt = this._suspendAuditRefusedAt || new Map();
      if (at - (this._suspendAuditRefusedAt.get(key) || 0) < 10 * 60 * 1000) return;
      this._suspendAuditRefusedAt.set(key, at);
    }
    let liteTurnInFlight = null;
    try { if (typeof session.pty?.turnInFlight === 'function') liteTurnInFlight = session.pty.turnInFlight() === true; } catch { liteTurnInFlight = null; }
    const host = session.pty?.host;
    try {
      this.emit('suspend-audit', {
        event, session: String(sessionId).slice(0, 8), kind: info.kind || '',
        lite: info.codeagentRunMode === 'serve', reason, minIdleMin: Number(options.minIdleMs) > 0 ? Math.round(options.minIdleMs / 60000) : 0,
        idleMin: Math.round(Math.max(0, Date.now() - suspendActivityAt(session)) / 60000),
        ...(liteTurnInFlight === null ? {} : { liteTurnInFlight }),
        ...(host && typeof host.refs === 'number' ? { serveRefs: host.refs, servePid: Number(host.pid) || null } : {}),
        ...extra,
      });
    } catch { /* 留痕失败不影响休眠 */ }
  }

  suspendSession(sessionId, options = {}) {
    const verdict = this._evaluateSuspendEligibility(sessionId, options);
    if (!verdict.ok) {
      if (verdict.error === 'codeagent-lite-turn' || verdict.error === 'codeagent-background-busy') this._auditSuspend('suspend-refused', sessionId, this.sessions.get(sessionId), options, { error: verdict.error });
      return { ok: false, error: verdict.error, message: verdict.message };
    }

    const { session, now, lastActivityAt } = verdict;
    this._auditSuspend('suspended', sessionId, session, options);
    // 用户或 Hub 收会话（关闭、休眠、自动休眠等）：撤掉排着的重建类操作。重建自己发起的休眠（重启、回落、换号）不算。
    // 结束进程抛错（休眠没成）时撤回，不留取消标记和墓碑。
    const undoCancel = REBUILD_SUSPEND_REASONS.has(options.reason) ? () => {} : this.cancelRebuilds(sessionId, options.reason === 'user-close' ? 'closed' : 'suspended');

    if (session._cancelPendingLaunchEnter) session._cancelPendingLaunchEnter();
    for (const timer of session.pendingTimers || []) clearTimeout(timer);
    session.suspendRequestedAt = now;
    session.suspendReason = typeof options.reason === 'string' && options.reason.trim()
      ? options.reason.trim()
      : 'manual';
    session.info.status = 'suspending';
    // 休眠是 Hub 收会话，不是用户关闭：Lite 不发「关闭前中断」（共享 serve 里别的东西不受影响）。用户点 × 关闭照常中断。
    const liteMark = session.pty && typeof session.pty.turnInFlight === 'function' && session.suspendReason !== 'user-close';
    if (liteMark) session.pty.closeReason = 'suspend';
    try {
      if (!session.pty) {
        const dormantInfo = {
          ...session.info,
          status: 'dormant',
          suspendedAt: now,
          suspendReason: session.suspendReason,
        };
        if (session.terminalSnapshot) session.terminalSnapshot.dispose();
        this.sessions.delete(sessionId);
        this._channelForget(sessionId, session);
        this.onSessionSuspended(sessionId, session.info.meetingId || null, dormantInfo, { noPty: true });
      } else {
        this._terminateWithTreeSweep(sessionId, session, { mode: 'suspend', arranged: !!options.treeSweepArranged });
        // 卡片成员休眠：专用 serve 随之结束，镜像用户目录与叠加设置一并摘掉（恢复时重建），不等关会话或下次启动才清（终审 4 建议）。
        // 改道途中元数据已先改成终端（main/ipc/session-handlers.js），所以同时看实际驱动有没有权限闸门、有没有改道记录（AG 审查 5a）；
        // 没镜像时摘除什么也不做。
        if (this._mayHoldMemberMirror(session)) this._scheduleMemberCardCleanup(sessionId, session);
        this.memberCardSelfcheckWait?.delete(sessionId);
        this._armSuspendExitWatchdog(sessionId, session);
      }
      return { ok: true, sessionId, lastActivityAt, reason: session.suspendReason };
    } catch (error) {
      session.suspendRequestedAt = 0;
      session.suspendReason = null;
      session.info.status = 'idle';
      undoCancel();
      if (liteMark && session.pty) session.pty.closeReason = null;   // 没休眠成：之后用户关闭照常中断（审查 P2）
      this._auditSuspend('suspend-failed', sessionId, session, options, { error: 'kill-failed' });
      return { ok: false, error: 'kill-failed', message: error && error.message ? error.message : String(error) };
    }
  }

  // 休眠时 kill 之后 exit 事件迟迟不来（A1-14）：约 20 秒后改走带身份核对的强制结束，
  // 结果都通知界面，不再无声地停在"正在休眠"。
  _armSuspendExitWatchdog(sessionId, session, delayMs = SUSPEND_EXIT_WATCHDOG_MS) {
    const timer = setTimeout(async () => {
      if (this.sessions.get(sessionId) !== session || session.confirmedExit || !session.suspendRequestedAt) return;
      console.warn('[session] suspend: PTY did not exit in time, forcing:', sessionId);
      try {
        await this._forceTerminatePty(sessionId, session);
      } catch (error) {
        this.emit('session-notice', { sessionId, level: 'warning',
          message: `会话迟迟没有退出，强制结束也没成功（${error && error.message ? error.message : error}）。可以稍后重试休眠。` });
      }
    }, delayMs);
    timer.unref?.();
    return timer;
  }

  suspendIdleSessions(options = {}) {
    const idleMs = Math.max(60 * 1000, Number(options.idleMs) || DEFAULT_IDLE_SUSPEND_MS);
    const now = Number(options.now) || Date.now();
    const requested = [];
    const skipped = {};
    for (const sessionId of [...this.sessions.keys()]) {
      const session = this.sessions.get(sessionId);
      if (!session) continue;
      const result = this.suspendSession(sessionId, {
        now,
        minIdleMs: isCodeAgentKind(session.info.kind) && Number(options.codeagentIdleMs) > 0
          ? Math.min(idleMs, Math.max(60000, Number(options.codeagentIdleMs))) : idleMs,
        requireSettledCodeAgent: options.requireSettledCodeAgent,
        excludePinned: options.excludePinned !== false,
        excludeMeeting: options.excludeMeeting !== false,
        excludeFocused: options.excludeFocused !== false,
        excludeSessionIds: options.excludeSessionIds,
        meetingMemberIdleMs: options.meetingMemberIdleMs,
        isMeetingMemberBusy: options.isMeetingMemberBusy,
        excludeNeedsInput: options.excludeNeedsInput === true,
        excludeServe: options.excludeServe === true,
        reason: options.reason || 'bulk-idle',
      });
      if (result.ok) requested.push(sessionId);
      else skipped[result.error || 'unknown'] = (skipped[result.error || 'unknown'] || 0) + 1;
    }
    return { ok: true, requested, count: requested.length, idleMs, skipped };
  }

  renameSession(sessionId, title, opts = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    session.info.title = title;
    if (opts.userRenamed === true) session.info.userRenamed = true;
    return { ...session.info };
  }

  updateSessionMeta(sessionId, fields = {}) {
    const session = this.sessions.get(sessionId);
    if (!session || !fields || typeof fields !== 'object') return undefined;
    // 身份租约冲突/I/O 失败不能留下“已绑定”的元数据。同步校验候选值，
    // 成功后才提交；保留原 info 对象，PTY 事件闭包仍引用它。
    const originalInfo = session.info;
    const candidateInfo = { ...originalInfo, ...fields };
    // Every provider commits user selections here. Keep a persistent floor:
    // a newly started observation can still read an answer from before the pick.
    // 自动替代同理：更早的旧选择、旧回答不能把替代好的模型撤回去。
    if ((fields.modelPinSource === 'user' || fields.modelPinSource === 'auto-switch') && fields.fixedModel) {
      candidateInfo.modelSwitchConfirmedAt = Date.now();
    }
    // 详细配置里存过、还没生效的模型：之后在会话里又换了模型，以后换的为准。
    if (originalInfo.pendingModel && !('pendingModel' in fields) && fields.fixedModel && fields.fixedModel !== originalInfo.fixedModel) candidateInfo.pendingModel = undefined;
    session.info = candidateInfo;
    try { this._refreshOpenIdentity(sessionId); }
    finally { session.info = originalInfo; }
    Object.assign(originalInfo, candidateInfo);
    // 过渡态里对外呈现的会话信息同步刷新：改建空窗里 getSession 看到的是改过的形态，不是改之前的快照。
    const transit = this._serveFallbackTransit?.get(sessionId);
    if (transit) Object.assign(transit.info, fields);
    this.emit('session-updated', this._toPublic(session.info));
    return { ...session.info };
  }

  async ensureSessionModelReady(sessionId, options = {}) {
    const entry = this.sessions.get(sessionId);
    if (!entry || !isCodeAgentKind(entry.info.kind)) return;
    const info = entry.info;
    const pins = require('./session-model-pin');
    const config = { ...require('./codeagent-config').resolveCodeAgentConfig(process.env), ...(info.codeagentConfigDir ? { configDir: info.codeagentConfigDir } : {}) };
    const accounts = require('./codeagent-pool');
    const known = info.codeagentPoolAccount ? accounts.accountModels(config.configDir) : null;
    const pool = known ? { account: { models: known.models, modelsAuthoritative: known.authoritative } } : null;
    // 自动会话启动选模型没成、已按 CLI 当前模型照常发（main/ipc/session-handlers.js runCodeAgentPick）：不再回头核固定模型、不再触发选模型，
    // 否则首句又被「原模型不可用」挡住（2026-11-25 审查 P0）。
    if (info.codeagentPickFallback) return;
    // 远程会话（SSH 试点）：模型由服务器上的 CodeAgent 决定，不按本机账号的模型清单核对（本机没装或清单不同也不拦、不改会话 ID）。
    if (info.codeagentRemote) return;
    try {
      const requiresSelection = info.codeagentModelPick && !require('./codeagent-model-picker').isPicking(sessionId);
      const pin = pins.resolveCodeAgentPin({ ...info, ...pins.migrateModelPin(info) }, {
        dataDir: getHubDataDir(), configDir: config.configDir, command: config.command, pool,
        ...(requiresSelection ? { failureReason: '启动时没能选中这个模型' } : {}),
      });
      if (!pin.fixedModel || !requiresSelection && !pin.modelChanged && pin.fixedModel === info.fixedModel) return;
      if (!requiresSelection && pin.modelChanged && pin.fixedModel === info.fixedModel
          && (!pin.settingsSupported || pin.modelChange.reason === info.modelChange?.reason)) return;
      let served = null;
      if (info.codeagentRunMode === 'serve' && this.getNativeSession(sessionId)) {
        // Lite（serve）会话：按 serve 的模型清单切（core/codeagent-serve-session.js configure），不发 /model 读屏。
        // 模型被自动换掉时线路随旧模型作废，按新模型的清单重认；换上后把认出的线路成对存下（#2998）。
        try { served = await this.getNativeSession(sessionId).configure({ model: pin.fixedModel, provider: pin.providerStale ? '' : info.codeagentModelProvider || '', auto: true }); }
        catch (error) { throw pins.unavailableError(info.fixedModel, error.message || '未能确认替代模型'); }
      } else if (entry.codeagentSettingsActive && pin.settingsSupported) {
        writeCodeAgentLaunchSettings(getHubDataDir(), sessionId, pin.fixedModel);
      } else {
        if (!this.listenerCount('codeagent-model-pick')) throw pins.unavailableError(info.fixedModel, '模型菜单尚未就绪');
        this.emit('codeagent-model-pick', { sessionId, modelId: pin.fixedModel, reason: 'model-config-fix' });
        const picked = await require('./codeagent-model-picker').waitForPick(sessionId);
        if (!picked?.ok || picked.fallback && this.getSession(sessionId)?.fixedModel !== pin.fixedModel) throw pins.unavailableError(info.fixedModel, '未能确认替代模型');
      }
      // serve 按清单可能认成另一个实际 id（显示名、相近名）：存实际跑的那个，和它的线路成对（审查 P1-3）。
      const actual = served?.modelId || pin.fixedModel;
      if (actual !== pin.fixedModel) {
        pin.fixedModel = actual;
        if (pin.modelChange) pin.modelChange = { ...pin.modelChange, to: actual };
      }
      const fields = { ...pins.modelPinFields(pin), codeagentModelPick: false,
        ...(served?.provider ? { codeagentModelProvider: served.provider, codeagentModelProviderLabel: served.providerLabel || '', codeagentModelMenuLabel: '' } : {}),
        currentModel: { id: actual, displayName: require('./codeagent-models').modelLabel(actual) } };
      require('./session-store').saveSessionFile(sessionId, { ...info, ...fields });
      this.updateSessionMeta(sessionId, fields);
      if (pin.modelChanged) {
        require('./codeagent-models').appendModelLog(getHubDataDir(), { event: 'model-auto-switch', session: sessionId, ...pin.modelChange });
        this.emit('session-notice', { sessionId, level: 'warning', persistent: true, noticeType: 'model-downgrade', message: pins.modelChangeMessage(pin.modelChange) });
      }
    } catch (error) {
      error.notSent = true;
      if (error.code === 'SESSION_MODEL_UNAVAILABLE') {
        const paused = this.updateSessionMeta(sessionId, { codeagentModelPick: true, modelConfirmationRequired: true, modelUnavailableReason: error.reason || error.message });
        require('./session-store').saveSessionFile(sessionId, paused || info);
        if (!options.deferModelNotice) this.emit('session-notice', { sessionId, level: 'error', persistent: true,
          modelUnavailable: true, originalModel: error.model, suggestedModel: error.suggestedModel, availableModels: error.availableModels, message: error.message });
      }
      throw error;
    }
  }

  // Record proof that Hub actually wrote a managed Codex command. Never retain
  // the command itself: ephemeral MCP arguments can contain paths or env values.
  // A SHA-256 plus the normalized policy fields is enough to distinguish a Hub
  // launch from a later bare `codex` while keeping the audit safe to persist.
  _recordManagedCodexLaunch(sessionId, command, trigger) {
    const session = this.sessions.get(sessionId);
    if (!session || !session.info) return null;
    const runtimeKind = session.info.transcriptKind || session.info.kind;
    if (!isCodexCliKind(runtimeKind)) return null;
    const now = Date.now();
    const info = session.info;
    const record = {
      schemaVersion: 1,
      ts: new Date(now).toISOString(),
      epochMs: now,
      sessionId,
      kind: info.kind,
      runtimeKind,
      trigger: String(trigger || 'managed-launch'),
      model: info.currentModel && info.currentModel.id ? info.currentModel.id : null,
      effort: info.effort || CODEX_REASONING_EFFORT,
      speedTier: info.codexSpeedTier || resolveCodexSpeedTier(runtimeKind, null),
      contextRequested: typeof info.contextMax === 'number' ? info.contextMax : null,
      mcpProfile: info.mcpProfile || resolveCodexMcpProfile(runtimeKind, null),
      mcpDisabled: (info.mcpProfile || resolveCodexMcpProfile(runtimeKind, null)) === 'none',
      commandSha256: crypto.createHash('sha256').update(String(command || ''), 'utf8').digest('hex'),
    };
    this._managedLaunchAudit.push(record);
    if (this._managedLaunchAudit.length > 100) this._managedLaunchAudit.splice(0, this._managedLaunchAudit.length - 100);
    this.emit('managed-launch', { ...record });
    return record;
  }

  _writePtyLaunchCommand(sessionId, session, command, options = {}) {
    if (!session || !session.pty) return false;
    const ptyProcess = session.pty;
    const isAlive = () => {
      const cur = this.sessions.get(sessionId);
      return Boolean(
        cur
        && cur.pty === ptyProcess
        && !cur.closeRequestedAt
        && !cur.suspendRequestedAt
        && !cur.channelSwitch
        && !cur.channelDetached
        && !cur.confirmedExit
        && !this._ptyTerminationRequests?.has?.(ptyProcess)
      );
    };
    const hadPendingLaunch = typeof session._cancelPendingLaunchEnter === 'function';
    if (hadPendingLaunch) {
      session._cancelPendingLaunchEnter();
    }
    if (!isAlive()) return false;
    // 上一条启动正文仍停在提示行且未被用户接管（用户一旦输入就会提前取消 _cancelPendingLaunchEnter）：
    // 先清掉旧正文再写新命令，避免连续重拉把两条命令拼接在同一行（#2653 R2 P1-2）。
    // Windows PowerShell 5.1 ConPTY 绿区实测：\x15(Ctrl+U) 与 \x1b(Esc) 均不清空输入行（回显 ^U 并拼接两条命令），
    // 只有 \x03(Ctrl+C) 立即取消未提交输入并回到新提示符；类 Unix 终端保留 \x15。
    if (hadPendingLaunch) {
      const clearPlatform = options.platform !== undefined ? options.platform : process.platform;
      ptyProcess.write(clearPlatform === 'win32' ? '\x03' : '\x15');
    }
    let handle = null;
    handle = writePtyLaunchCommand(ptyProcess, command, {
      ...options,
      pendingTimers: session.pendingTimers,
      isAlive,
      onCleanup: () => {
        if (handle && session._cancelPendingLaunchEnter === handle.cancel) {
          session._cancelPendingLaunchEnter = null;
        }
        if (typeof options.onCleanup === 'function') options.onCleanup();
      },
      onEnterError: error => {
        const rawCode = error && typeof error.code === 'string' ? error.code : '';
        const safeCode = /^[A-Z0-9_]{2,32}$/.test(rawCode) ? rawCode : 'WRITE_FAILED';
        console.warn('[pty-launch] delayed Enter write failed:', String(sessionId).slice(0, 8), safeCode);
        this.emit('session-notice', {
          sessionId,
          level: 'warning',
          message: '终端启动命令未能自动提交回车，请在终端中按 Enter 或重启会话',
        });
        if (typeof options.onEnterError === 'function') options.onEnterError(error);
      },
    });
    if (handle.split && handle.isActive()) {
      session._cancelPendingLaunchEnter = handle.cancel;
    }
    return Boolean(handle.written);
  }

  _writeManagedCodexLaunch(sessionId, command, trigger, expectedPty = null) {
    const session = this.sessions.get(sessionId);
    if (!session || !session.pty || (expectedPty && session.pty !== expectedPty)) return false;
    if (!this._writePtyLaunchCommand(sessionId, session, command)) return false;
    this._recordManagedCodexLaunch(sessionId, command, trigger);
    return true;
  }

  getManagedLaunchAudit(sessionId = null) {
    return this._managedLaunchAudit
      .filter(record => !sessionId || record.sessionId === sessionId)
      .map(record => ({ ...record }));
  }

  // A managed Codex card owns more than a PowerShell process: its model,
  // reasoning, speed tier, context request and MCP isolation all live on the
  // Hub-built launch command. If Codex exits and the PTY falls back to the host
  // shell, typing a bare `codex` used to silently discard that entire contract.
  // Track only the current host-shell line and replace that exact command with
  // relaunchCli(); normal shell commands and all input inside the Codex TUI pass
  // through untouched.
  _interceptBareCodexHostLaunch(sessionId, s, data) {
    const runtimeKind = (s.info && s.info.transcriptKind) || (s.info && s.info.kind);
    if (!isCodexCliKind(runtimeKind)) return false;

    const chunk = String(data || '').replace(/\x1b\[(?:200|201)~/g, '');
    if (!chunk) return false;

    let line = s.hostShellInputLine;
    if (typeof line !== 'string') {
      if (!detectHostShellTakeover(s.ringBuffer)) return false;
      line = '';
    }

    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i];
      if (ch === '\x03' || ch === '\x15') { // Ctrl+C / Ctrl+U
        line = '';
        continue;
      }
      if (ch === '\x08' || ch === '\x7f') {
        line = line.slice(0, -1);
        continue;
      }
      if (ch === '\x1b') {
        s.hostShellInputLine = null;
        return false;
      }
      if (ch === '\r' || ch === '\n') {
        const trailing = chunk.slice(i + 1).replace(/[\r\n]/g, '');
        const isBareCodex = BARE_CODEX_COMMAND_RE.test(line.trim()) && trailing.length === 0;
        s.hostShellInputLine = null;
        if (!isBareCodex) return false;

        // Earlier character-by-character input may already be echoed at the
        // prompt. Clear it before sending the full managed launch command.
        s.pty.write('\x15');
        const relaunched = this.relaunchCli(sessionId, { trigger: 'bare-codex-guard' });
        if (relaunched) {
          this._lastWrite = {
            sessionId,
            data: '<managed-codex-relaunch>',
            target: 'managed-relaunch',
            ts: Date.now(),
          };
          return true;
        }
        if (s.info?.codexRuntimeHome) return true;
        return false;
      }
      if (ch >= ' ') line += ch;
    }

    s.hostShellInputLine = line;
    return false;
  }

  writeToSession(sessionId, data) {
    if (this._ecoWake) { try { this._ecoWake(sessionId); } catch { /* 唤醒失败不影响输入 */ } }
    const s = this.sessions.get(sessionId);
    if (s?.info?.channelPrimary === 'structured' && !this._channelController?.has(sessionId)) {
      this.emit('channel-input-dropped', { sessionId, reason: s.channelRegisterError?.message || '结构化通道还没就绪' });
      return false;
    }
    if (this._channelController?.has(sessionId)) {
      // 主进程已代答过的 DA1 / 光标位置查询，renderer 迟到的同类应答剔掉（core/channel/da-fallback.js）。
      if (s?.pty?.hubDa) {
        const f = require('./channel/da-fallback').filterReply(s.pty, data);
        data = f.data;
        if (!data) return true;
      }
      // 原始按键也校验写权；交接进行中直接丢弃并提示（不当成 prompt 排队）。
      const gate = this._channelController.inputGate(sessionId, s?.attachedPty ? 'pty' : null, data);
      if (!gate.ok) {
        console.warn(`[channel] input dropped ${String(sessionId).slice(0, 8)}: ${gate.reason} (${String(data).length} chars)`);
        this.emit('channel-input-dropped', { sessionId, reason: gate.reason });
        return false;
      }
      if (s?.channelDetached) return false;
      // 挂接的终端（热挂接）期间按键写给它，不写结构化进程。
      if (s?.attachedPty) { s.lastInputAt = Date.now(); this._noteRealInput?.(s, data); s.attachedPty.write(data); return; }
    }
    if (s?.info.runtimeBackend === 'claude-stream-json') {
      if (data === '\u0003') {
        s.pty.interrupt().catch(error => s.pty.emit('action-error', error.message));
        return;
      }
      throw new Error('Claude 原生会话必须通过结构化消息入口发送');
    }
    if (s && s.pty) {
      if (s._cancelPendingLaunchEnter && hasRealPtyUserInput(data)) {
        s._cancelPendingLaunchEnter();
      }
      const inputAt = Date.now();
      s.lastInputAt = inputAt;
      this._noteRealInput?.(s, data);
      if (this._interceptBareCodexHostLaunch(sessionId, s, data)) return;
      if (this.onInput) { try { this.onInput(sessionId, data); } catch { /* 观察失败不影响输入 */ } }
      this._lastWrite = { sessionId, data, target: 'pty', ts: inputAt };
      s.pty.write(data);
    }
  }

  getLastWrite() {
    return this._lastWrite ? { ...this._lastWrite } : null;
  }

  // 真有内容写进去的时刻（按键、发消息），终端自动应答不算：点开会话会自动写一个焦点信号，自动续跑不能当成「用户接手了」撤掉倒计时。
  _noteRealInput(entry, data) {
    entry.lastRealInputAt = hasPtyTakeoverInput(data)
      ? entry.lastInputAt : Number(entry.lastRealInputAt) || 0;
  }

  resizeSession(sessionId, cols, rows) {
    const s = this.sessions.get(sessionId);
    if (s && s.pty) {
      const safeCols = Math.max(cols, 60);
      try {
        s.pty.resize(safeCols, rows);
      } catch (error) {
        // 终端进程已退出、会话还没从列表清掉时，node-pty 会抛「Cannot resize a pty that has already exited」。
        // 这里只跳过本次改大小：不推进序号、不改快照、不发 terminal-resized，也不让错误冒到 uncaughtException 把 Hub 带走。
        this._recordPtyResizeSkipped(sessionId, s, error);
        return;
      }
      // 与输出共用单调序号：观察者从快照接到实时事件时，resize 也不能漏放或重放。
      const seq = ++this._outputSeq;
      s.lastOutputSeq = seq;
      if (s.terminalSnapshot) s.terminalSnapshot.resize(safeCols, rows, seq);
      if (s.terminalOutputRewriter) s.terminalOutputRewriter.resize(safeCols, rows);
      this.emit('terminal-resized', { sessionId, seq, cols: safeCols, rows });
    }
  }

  // 改大小被跳过时记下是哪个会话、终端怎么结束的，便于查「终端为什么已经退出」：
  // Hub 关的（closeRequestedAt / hubKillRequested）、休眠收起的（suspend*），还是 CLI 自己退出的（这些都为空、只有退出码）。
  // 每个终端只记一次，拖窗口时连续的 resize 不刷屏。写在 <数据目录>/logs/pty-resize-skipped.log。
  _recordPtyResizeSkipped(sessionId, s, error) {
    const pty = s.pty;
    const trackable = !!pty && typeof pty === 'object';
    if (!this._ptyResizeSkipLogged) this._ptyResizeSkipLogged = new WeakSet();
    if (trackable) {
      if (this._ptyResizeSkipLogged.has(pty)) return;
      this._ptyResizeSkipLogged.add(pty);
    }
    const iso = ms => (ms ? new Date(ms).toISOString() : null);
    const exit = s.confirmedExit || null;
    const entry = {
      event: 'resize-skipped',
      sessionId,
      purpose: s.info?.purpose || '',
      kind: s.info?.kind || '',
      title: s.info?.title || '',
      error: String(error?.message || error),
      exitConfirmed: !!exit,
      exitCode: exit && exit.exitCode !== undefined ? exit.exitCode : null,
      signal: exit && exit.signal !== undefined ? exit.signal : null,
      // Hub 的 onExit 还没跑到时 confirmedExit 为空；node-pty 自己先记下的退出码（内部字段，读不到就是 null）。
      agentExitCode: (() => { try { const code = pty?._agent?._exitCode; return code === undefined ? null : code; } catch { return null; } })(),
      closeRequestedAt: iso(s.closeRequestedAt),
      suspendRequestedAt: iso(s.suspendRequestedAt),
      suspendReason: s.suspendReason || null,
      hubKillRequested: trackable && this._ptyTerminationRequests.has(pty),
      createdAt: iso(s.info?.createdAt),
    };
    console.warn(`[hub] ${String(sessionId).slice(0, 8)} 终端已退出，改大小已跳过：${entry.error}`);
    this._appendDiagnosticLog('pty-resize-skipped.log', entry);
  }

  _appendDiagnosticLog(fileName, entry) {
    try {
      const dir = path.join(getHubDataDir(), 'logs');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, fileName);
      if (fs.existsSync(file) && fs.statSync(file).size > 256 * 1024) fs.renameSync(file, file + '.1');
      fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
    } catch { /* 诊断日志写失败不能影响会话本身。 */ }
  }

  // 「恢复历史会话」picker 默认只列当前目录的会话。会话以前都在用户主目录下时
  // 这没问题，改用 C:\Workspace\_scratch\* 之后就意味着 picker 里几乎什么都看不到。
  // Codex 和 Kimi 的 picker 各自内置了"看全部"的开关，这里在 picker 画出来之后
  // 替用户按一下，恢复"凭记忆挑会话、不用先想路径"的用法。
  //   Codex：顶部 `Filter: [Cwd] All`，右方向键切到 All
  //   Kimi ：底部 `Ctrl+A all`
  // Claude CLI 没有对应开关（footer 只有 Ctrl+B 切 git 分支），只能靠 Hub 侧栏。
  _autoExpandResumePicker(id, ptyProcess, { marker, key, timeoutMs = 20000 }) {
    let done = false;
    let buf = '';
    const finish = (send) => {
      if (done) return;
      done = true;
      try { watcher.dispose(); } catch {}
      clearTimeout(timer);
      if (!send) return;
      const s = this.sessions.get(id);
      if (s && s.pty) s.pty.write(key);
    };
    const watcher = ptyProcess.onData((d) => {
      if (done) return;
      buf = (buf + d).slice(-8000);
      if (marker.test(buf)) setTimeout(() => finish(true), 350);
    });
    // picker 没出现（比如直接恢复了某个会话）就安静放弃，绝不乱按键
    const timer = setTimeout(() => finish(false), timeoutMs);
    return () => finish(false);
  }

  setFocusedSession(sessionId) {
    this.focusedSessionId = sessionId;
    // 这次切过来的时刻（2026-11-23 低开销模式 L1）：焦点保护的 30 分钟从这里和上次输入输出中较晚的算起，
    // 刚点开阅读的旧会话不会被立即休眠。
    this.focusedAt = sessionId ? Date.now() : 0;
    if (sessionId && this._ecoWake) { try { this._ecoWake(sessionId); } catch { /* 唤醒失败不影响切换 */ } }
    // 切到某个会话时，把它在后台合并期间攒着的终端输出立即推上去（main.js 接）。
    try { this.onFocusChanged?.(sessionId); } catch { /* 推送失败不影响切换 */ }
  }

  markRead(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.info.unreadCount = 0;
      this.emit('session-updated', this._toPublic(session.info));
    }
  }

  getSession(sessionId) {
    const s = this.sessions.get(sessionId);
    if (s) return require('./session-channel-wiring').channelMetaView({ ...s.info });
    // CodeAgent-Lite 正在原地改建为终端会话：旧对象已退出、新会话还没建好的空窗里，对外仍是同一个会话。
    const transit = this._serveFallbackTransit?.get(sessionId);
    return transit ? { ...transit.info } : undefined;
  }

  // ---- CodeAgent-Lite 回退过渡态（2026-11-24）：serve 起不来 → 原地改建终端会话期间不断档。
  // 过渡态按「持有方」计数（2026-12-06）：每个重建类操作自己挂、自己结束；最后一个持有方结束时才放行等待方，
  // 等待方拿到的是最后结束那一方的结果。不带 owner 的调用（serve 回落事件转发前同步挂上的那一份）共用一个默认持有方。
  _beginServeFallback(sessionId, info, { owner = TRANSIT_DEFAULT_OWNER } = {}) {
    this._serveFallbackTransit ||= new Map();
    const existing = this._serveFallbackTransit.get(sessionId);
    if (existing) { existing.owners.add(owner); return existing; }
    let resolve;
    const done = new Promise(r => { resolve = r; });
    const transit = { info: { ...info, status: 'starting', serveFallbackPending: true }, done, resolve, at: Date.now(), owners: new Set([owner]), ok: true };
    // 兜底：处理方迟迟不收尾（异常路径）也不让等待的消息永远挂着。
    transit.timer = setTimeout(() => this._finishServeFallback(sessionId, false), SERVE_FALLBACK_TRANSIT_MAX_MS);
    transit.timer.unref?.();
    this._serveFallbackTransit.set(sessionId, transit);
    return transit;
  }
  // 没改成（被挡住待「重试 / 强制切换」、会话已关）就结束过渡态，等待的消息按未发出结算，不永远挂着。
  _wireGuardSwitchTransit(id, driver, info) {
    const mine = () => { const entry = this.sessions.get(id); return !entry || entry.pty === driver; };
    // 接线前已经定了要改回终端（镜像目录没建起来：startBlockedReason 已置、改道排在下一拍）：现在就挂过渡态，
    // 建好会话的同一拍里发来的消息也等改道落定（复核 bc52d0786 edge_1）。
    if (driver.startBlockedReason || driver.guardSwitching) this._beginServeFallback(id, info);
    driver.on('guard-switch-start', () => { if (mine()) this._beginServeFallback(id, info); });
    driver.on('guard-switch-settled', ({ fellBack } = {}) => { if (!fellBack && mine()) this.endServeFallback(id, false); });
  }
  hasLiveSession(sessionId) { return !!this.sessions?.has(sessionId); }
  serveFallbackPending(sessionId) { return !!this._serveFallbackTransit?.has(sessionId); }
  // 等改建结束：成功返回 true，失败或超时返回 false。
  waitServeFallback(sessionId, { timeoutMs = SERVE_FALLBACK_TRANSIT_MAX_MS } = {}) {
    const transit = this._serveFallbackTransit?.get(sessionId);
    if (!transit) return Promise.resolve(true);
    return Promise.race([transit.done, new Promise(r => { const t = setTimeout(() => r(false), timeoutMs); t.unref?.(); })]);
  }
  // 这个原生对话号是否被 Hub 里另一个开着的会话占着（卡片改绑新号前核对，负责人 #4437 第 1 点）。
  _nativeIdTakenElsewhere(id, nativeId) {
    if (!nativeId) return false;
    for (const [other, entry] of this.sessions) {
      if (other === id) continue;
      const info = entry?.info || {};
      if (info.ccSessionId === nativeId || info.acpSid === nativeId || info.codexSid === nativeId || info.kimiSid === nativeId) return true;
    }
    return false;
  }
  // 用户在右键菜单点「改用终端模式继续」（#3050）：同一会话、同一对话号原地改成终端，走和自动回落同一条路
  //（main/ipc/session-handlers.js codeagent-serve-fallback：已绑定的按原历史恢复，卡片会话先休眠收尾、让出对话号，再由终端接上）。
  // 这一轮还在答时不切（不打断在跑的一轮）。
  switchCardToTerminal(id) {
    const entry = this.sessions.get(id);
    const info = entry?.info;
    if (!entry || entry.cardDriver !== true || !info) return { ok: false, message: '这个会话不是卡片模式，或已经在切换' };
    if (entry.pty?.active) return { ok: false, message: '这一轮还在回答，等它答完再改用终端模式' };
    if (this._serveFallbackTransit?.has(id)) return { ok: false, message: '正在切换到终端方式，请稍候' };
    const driver = entry.pty;
    // 卡片还没连上（刚唤醒、启动中）：这时走不到「按原历史恢复」那条路，等连上再切（R20 Gemini P0-1）。
    // 连上之后还要等接回完成（bootstrapping 结束、恢复能力登记好）：否则重启走「关掉再新建」那条路（R20/R22 P0-1）。
    const bound = info.ccSessionId || info.acpSid;
    if ((driver?.runtime && driver.runtime.connection !== 'connected') || driver?.bootstrapping
        || (bound && !info.acpCapabilities?.loadSession && !info.acpCapabilities?.sessionCapabilities?.resume)) {
      return { ok: false, message: '卡片还在连接后台，等连上后再改用终端模式' };
    }
    // 后台终端里还在跑命令、serve 报忙但不是卡片这一轮、消息正在发出：共享后台不随休眠停下，切过去两边会同时动这个对话（R20 P1-1）。
    // 后台忙用会话自己的判定（带有效期：断流漏掉一次空闲事件不会一直拦着，R21 P1-6）。
    const backgroundBusy = typeof driver?.backgroundBusy === 'function' ? driver.backgroundBusy() : !!(driver?.client?.busyWithoutPrompt || driver?.terminalCommandBusy);
    if (backgroundBusy || driver?.compacting || driver?.client?.pending || driver?.promptQueue?.launching
        || (typeof driver?.turnInFlight === 'function' && driver.turnInFlight())) {
      return { ok: false, message: 'CodeAgent 后台还在执行（可能是后台终端里的命令），等它结束再改用终端模式' };
    }
    // 已聊过的会话要严格接着原对话：找不到原对话记录就不切（普通恢复在记录缺失时会开空对话，这里不能冒充「接着原对话」，R20 P1-2）。
    const boundId = info.ccSessionId || info.acpSid || '';
    if (boundId && typeof driver?.client?.locateTranscript === 'function' && driver.client.sessionId === boundId && !driver.client.locateTranscript()) {
      return { ok: false, message: '找不到原对话的记录，没法接着原对话继续' };
    }
    const pendingPrompts = typeof entry.pty?._snapshotPendingPrompts === 'function' ? entry.pty._snapshotPendingPrompts() : [];
    this._beginServeFallback(id, info);
    this.emit('codeagent-serve-fallback', { sessionId: id, reason: '用户改用终端模式', phase: 'user', userSwitch: true,
      hasThread: !!(info.ccSessionId || info.acpSid), pendingPrompts: Array.isArray(pendingPrompts) ? pendingPrompts : [], configDir: '' });
    return { ok: true };
  }
  endServeFallback(sessionId, ok = true, { owner = TRANSIT_DEFAULT_OWNER } = {}) {
    const transit = this._serveFallbackTransit?.get(sessionId);
    if (!transit || !transit.owners.has(owner)) return;
    transit.owners.delete(owner);
    transit.ok = ok !== false;
    if (!transit.owners.size) this._finishServeFallback(sessionId, transit.ok);
  }
  _finishServeFallback(sessionId, ok) {
    const transit = this._serveFallbackTransit?.get(sessionId);
    if (!transit) return;
    clearTimeout(transit.timer);
    this._serveFallbackTransit.delete(sessionId);
    transit.resolve(ok !== false);
  }
  /**
   * 每个会话一个先进先出队列（2026-12-06）：重建类操作（手动重启、点「后台」、自动回落、原地重建、休眠后恢复）一次只跑一个，
   * 不共用结果、不按形态短路。入队时同步挂上过渡态（群聊新消息等整条队列跑完再发），操作结束自己收尾。
   * run() 在轮到时才执行，开始时自己现读会话的实时信息。
   * 等待方的结果：只有最后一个操作成功、且会话确实活着（没在休眠或关闭中）才算成功；其余一律失败，群消息按未发出结算、给重发。
   * 用户关闭或休眠了这个会话（cancelRebuilds）：排着的操作轮到时什么都不做，如实返回「成员已被关闭 / 已休眠」。
   */
  enqueueRebuild(sessionId, run, { info = null } = {}) {
    this._rebuildQueues ||= new Map();
    const owner = Symbol('rebuild');
    const transitInfo = info || this.sessions.get(sessionId)?.info || this.getSession(sessionId);
    if (transitInfo) this._beginServeFallback(sessionId, transitInfo, { owner });
    const queue = this._rebuildQueues.get(sessionId) || { tail: Promise.resolve(), size: 0 };
    queue.size += 1;
    this._rebuildQueues.set(sessionId, queue);
    const generation = this._rebuildCancels?.get(sessionId)?.generation || 0;
    let ok = false, reason = '';
    const task = queue.tail.then(() => {
      const cancelled = this._rebuildCancels?.get(sessionId);
      // 「用户已关闭 / 已休眠」墓碑：入队后被用户关掉 / 休眠，或被关掉之后（旧驱动还没释放时）才到的回落，
      // 只要之后没被用户重新打开（createSession 清墓碑），一律不做，不把会话又建回来。
      if (cancelled && (cancelled.generation !== generation || !cancelled.reopened)) {
        return { ok: false, error: cancelled.why === 'suspended' ? 'session-suspended' : 'session-closed',
          message: cancelled.why === 'suspended' ? '成员已休眠' : '成员已被关闭' };
      }
      return run();
    }).then(result => {
      ok = !!result && result.ok !== false && this._rebuildLiveOk(sessionId);
      if (!ok) reason = result?.message || result?.error || '会话没有正常起来';
      return result;
    }, error => { reason = error?.message || String(error); throw error; })
      .finally(() => {
        queue.size -= 1;
        if (!queue.size && this._rebuildQueues.get(sessionId) === queue) this._rebuildQueues.delete(sessionId);
        this._rebuildOutcomes ||= new Map();
        this._rebuildOutcomes.set(sessionId, { ok, reason: ok ? '' : reason, at: Date.now() });
        this.endServeFallback(sessionId, ok, { owner });
      });
    queue.tail = task.catch(() => null);
    return task;
  }
  // 会话确实活着：在、没在休眠或关闭途中、进程没退出。
  _rebuildLiveOk(sessionId) {
    const entry = this.sessions.get(sessionId);
    return !!entry && !entry.suspendRequestedAt && !entry.closeRequestedAt && !entry.confirmedExit
      && entry.info?.status !== 'suspending' && entry.info?.status !== 'exited';
  }
  /** 最近一次重建类操作的结果与原因（群聊把消息结算为未发出时用来写原因）。 */
  lastRebuildOutcome(sessionId) { const o = this._rebuildOutcomes?.get(sessionId); return o ? { ...o } : null; }
  /** 会话重新打开（用户恢复等，createSession 调用）：清掉「用户已关闭 / 已休眠」墓碑，之后入队的操作照常做；被撤掉的那一批仍不做（按代次）。 */
  clearRebuildTombstone(sessionId) {
    const cancel = this._rebuildCancels?.get(sessionId);
    // 关闭后第一次重新打开时换代：关闭期间入队的迟到操作（代次是关闭那一代）在新会话上也不做；已经重开过的不再换代。
    if (cancel && !cancel.reopened) { cancel.reopened = true; cancel.generation += 1; }
  }
  /** 用户关闭 / 休眠了会话：撤掉它排着的所有重建类操作（why：closed | suspended）。 */
  // 返回撤回函数：关闭 / 休眠最终没成时调用，恢复成撤销之前的状态（取消标记和墓碑只在真正关掉后留下）。
  cancelRebuilds(sessionId, why = 'closed') {
    this._rebuildCancels ||= new Map();
    const previous = this._rebuildCancels.get(sessionId);
    const record = { generation: (previous?.generation || 0) + 1, why, reopened: false };
    this._rebuildCancels.set(sessionId, record);
    return () => {
      if (this._rebuildCancels.get(sessionId) !== record) return;
      if (previous) this._rebuildCancels.set(sessionId, previous);
      else this._rebuildCancels.delete(sessionId);
    };
  }
  /** 这个会话有重建类操作在跑或在排队。 */
  rebuildPending(sessionId) { return !!this._rebuildQueues?.has(sessionId); }
  // 首轮就没连上的 Lite 会话：按原启动参数、同一会话 ID 原地改建终端会话。
  // 旧对象按「休眠」收尾（界面把卡片暂时标成休眠，不当作被删除：草稿、侧栏位置都在，也不抢焦点），随后同 ID 的新会话接上。
  // allowMissing：调用方（队列里的回落）确认旧对象已经不在（前一个操作失败）时，照常按这次的启动参数建。
  async replaceServeWithPty(sessionId, kind, opts, { timeoutMs = 15000, allowMissing = false } = {}) {
    const entry = this.sessions.get(sessionId);
    const createOpts = { ...opts, id: sessionId };
    delete createOpts._openLeaseNonce;
    // 同一会话原地改建（成员立即重启、卡片回终端）：用户起的名字和标题版本跟着走（Issue #96 排查）。
    // 以前调用方只带 title，改建出的会话没有 userRenamed，群聊成员名同步随即把它改回「成员 N · 群名」。
    const prior = entry?.info || this._serveFallbackTransit?.get(sessionId)?.info;
    if (prior?.userRenamed === true && prior.title) Object.assign(createOpts, { title: prior.title, userRenamed: true });
    if ((Number(prior?.titleRevision) || 0) > (Number(createOpts.titleRevision) || 0)) createOpts.titleRevision = prior.titleRevision;
    // 回落原因（session-handlers 改建前已写进会话记录）随改建带到新的终端会话（C30）。
    // 改建成卡片（relaunchInPlace 把运行方式改回 serve）时不带旧原因（审查 r1 P1-2b）。
    if (createOpts.codeagentRunMode === 'serve') delete createOpts.codeagentServeFallbackReason;
    else if (prior?.codeagentServeFallbackReason && !createOpts.codeagentServeFallbackReason) createOpts.codeagentServeFallbackReason = String(prior.codeagentServeFallbackReason);
    // 打开登记库被另一个进程短暂占着（SQLITE_BUSY）时按通用口径退避重试，不试一次就放弃。
    const create = () => require('./session-open-ownership').retryWhenOwnershipBusy(() => this.createSession(kind, createOpts));
    if (!entry && allowMissing) return await create();
    if (!entry) throw new Error('会话不存在或已经关闭');
    // 没有人挂过渡态时自己挂、自己收尾（不留给 3 分钟兜底计时器）。
    const owner = this._serveFallbackTransit?.has(sessionId) ? null : Symbol('replace');
    if (owner) this._beginServeFallback(sessionId, entry.info, { owner });
    const transit = this._serveFallbackTransit?.get(sessionId);
    if (transit) transit.info = { ...entry.info, status: 'starting', serveFallbackPending: true };
    let ok = false;
    try {
      if (entry._cancelPendingLaunchEnter) entry._cancelPendingLaunchEnter();
      for (const timer of entry.pendingTimers || []) clearTimeout(timer);
      entry.suspendRequestedAt = Date.now();
      entry.suspendReason = 'serve-fallback';
      entry.info.status = 'suspending';
      const liteMark = typeof entry.pty?.turnInFlight === 'function';
      if (liteMark) entry.pty.closeReason = 'suspend';   // 改道不替用户中断
      const unmark = () => { if (liteMark && entry.pty) entry.pty.closeReason = null; };   // 改道失败：之后用户关闭照常中断（审查 P2）
      try { this._terminateWithTreeSweep(sessionId, entry, { mode: 'suspend' }); } catch (error) { unmark(); throw error; }
      const deadline = Date.now() + timeoutMs;
      while (this.sessions.get(sessionId) === entry) {
        if (Date.now() > deadline) { unmark(); throw new Error('原卡片模式会话迟迟未退出'); }
        await new Promise(r => setTimeout(r, 30));
      }
      // 卡片改回终端：旧专用 serve 的镜像目录在它退出后摘掉（审查 F11 S2）。
      if (this._mayHoldMemberMirror(entry)) this._scheduleMemberCardCleanup(sessionId, entry);
      const created = await create();
      ok = !!created;
      return created;
    } finally {
      if (owner) this.endServeFallback(sessionId, ok, { owner });
    }
  }

  // CodeAgent-Lite / DSH 卡片会话建立时的原始启动参数（副本）；serve 首次就起不来时按它改建终端会话。
  getServeLaunchOptions(sessionId) {
    const s = this.sessions.get(sessionId);
    return s?.serveLaunchOpts ? { ...s.serveLaunchOpts } : null;
  }

  async tryLoadCodexEditorInput(sessionId, text, options = {}) {
    const entry = this.sessions.get(sessionId);
    if (!entry?.codexEditorInput) return false;
    return entry.codexEditorInput.load(text, data => {
      if (this.sessions.get(sessionId) !== entry) throw Object.assign(new Error('会话已变化，未提交'), {notSent:true});
      this.writeToSession(sessionId, data);
    }, {...options,preservePunctuation:['hub-assistant','hub-photo-assistant'].includes(entry.info.purpose)&&/[‘’“”]/.test(String(text))});
  }

  getNativeCodex(sessionId) {
    const session = this.sessions.get(sessionId);
    return session && session.info.runtimeBackend === 'codex-app-server' ? session.pty : null;
  }

  getNativeClaude(sessionId) {
    const session = this.sessions.get(sessionId);
    return session?.info.runtimeBackend === 'claude-stream-json' ? session.pty : null;
  }

  getNativeSession(sessionId) {
    const session = this.sessions.get(sessionId);
    return session && (session.pty?.isCliProvider || ['codex-app-server','acp'].includes(session.info.runtimeBackend)) ? session.pty : null;
  }

  // 工作记录/原始记录读取源：优先取当前原生会话；冷接管切到纯 PTY 后保留的独立只读记录源继续可用，会话彻底关闭后主动释放。
  getBackstageReader(sessionId) {
    const live = this.getNativeSession(sessionId) || this.getNativeCodex(sessionId) || this.getNativeClaude(sessionId);
    if (live && typeof live.readBackstage === 'function') return live;
    if (!this.sessions.has(sessionId)) {
      this._releaseBackstageReader?.(sessionId);
      return null;
    }
    const retained = this._channelBackstageReaders?.get(sessionId);
    return retained && typeof retained.readBackstage === 'function' ? retained : null;
  }

  // 群聊快路径缓存：首次 groupChatWatcher.waitCliReady 通过后置 true，后续 groupChatWatcher.sendToPty 跳过冷启动 sleep。
  getGroupChatReady(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? !!s.groupChatReady : false;
  }

  setGroupChatReady(sessionId, ready) {
    const s = this.sessions.get(sessionId);
    if (s) s.groupChatReady = !!ready;
  }

  // 返回 PTY 最近一次产出输出的 ms 时间戳，用于 groupChatWatcher.sendToPty 活性兜底（write 后 300ms 内有无 echo）。
  getGroupChatLastActivity(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? (s.groupChatLastActivity || 0) : 0;
  }

  // Monotonic PTY bytes received for a session.  Unlike the last-activity
  // timestamp this can safely answer "did the screen only repaint a little, or
  // did real streaming output arrive?" across watchdog samples.
  getGroupChatOutputBytes(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? (s.groupChatOutputBytes || 0) : 0;
  }

  getAgentTurnStartSeq(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? (s.agentTurnStartSeq || 0) : 0;
  }

  // Record an authoritative provider lifecycle signal in the main process.
  // Claude UserPromptSubmit and Codex task_started both flow through here, so
  // group-chat delivery can use the same semantic truth as ordinary-session
  // runtime status instead of guessing from terminal bytes.
  // CLI 已退出、终端回到宿主 PowerShell 提示符。用来判断 SessionStart(startup)
  // 是用户重新拉起了 CLI，还是 CLI 里嵌套跑的另一个 codex 进程。
  isHostShellActive(sessionId) {
    const s = this.sessions.get(sessionId);
    return !!(s && detectHostShellTakeover(s.ringBuffer));
  }

  // TUI 里的 /new 结束了这条已绑定的线程（屏幕上有带它 id 的「To continue this session」）。
  // Codex 要等新线程第一次提问才报 SessionStart，那时这句可能早已滚远：Hub 自己提交的
  // /new 在确认时就把结论记在会话上；用户直接在终端里敲的，扫最近一次改绑之后的输出。
  noteCodexThreadEnded(sessionId, threadSid) {
    const s = this.sessions.get(sessionId);
    if (s && threadSid) s.codexEndedThreadSid = String(threadSid);
  }
  // 当前这条会话背后的 CLI 进程（重启、重连、原地重拉后换成新对象）。只做同一性比较，不交给界面。
  getSessionProcessToken(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? (s.cliGenerationToken || s.pty || null) : null;
  }
  getSessionPtyPid(sessionId) {
    const pid = Number(this.sessions.get(sessionId)?.pty?.pid);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  }

  getSessionOutputMark(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? Number(s.outputChars) || 0 : 0;
  }
  // 标记之后产生、且仍在缓冲区里的输出（缓冲区已截断掉一部分时，取剩下的那段）。
  getSessionOutputSince(sessionId, mark) {
    const s = this.sessions.get(sessionId);
    if (!s) return '';
    const buffer = s.ringBuffer || '';
    const fresh = Math.max(0, (Number(s.outputChars) || 0) - (Number(mark) || 0));
    return fresh >= buffer.length ? buffer : buffer.slice(buffer.length - fresh);
  }
  // 改绑到新线程后旧证据作废：/resume 回到那条线程时，它已不再是「已结束」。
  noteCodexThreadBound(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.codexEndedThreadSid = null;
    s.codexBoundOutputMark = Number(s.outputChars) || 0;
  }
  isCodexThreadEnded(sessionId, boundSid) {
    const s = this.sessions.get(sessionId);
    if (!s || !boundSid) return false;
    if (s.codexEndedThreadSid === String(boundSid)) return true;
    // 用户直接在终端里敲的 /new：只看最近一次改绑之后的输出。
    return detectCodexThreadEnded(this.getSessionOutputSince(sessionId, s.codexBoundOutputMark || 0), boundSid);
  }


  noteAgentTurnStarted(sessionId, event = {}) {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    if (s.info.runtimeBackend === 'claude-stream-json' && event.signalSource !== 'claude-stream-json') return null;
    s.info.freshLaunch = false;
    const observedAt = Number(event.observedAt || event.startedAt) || Date.now();
    s.agentTurnStartSeq = (s.agentTurnStartSeq || 0) + 1;
    s.agentTurnStartedAt = observedAt;
    s.agentTurnActive = true;
    s.agentTurnId = event.turnId || null;
    s.agentTurnStartSource = event.signalSource || event.source || 'provider_lifecycle';
    const runtimeChanged = require('./codex-pty-runtime').observeCodexPtyRuntime(s, {
      state: 'running', source: s.agentTurnStartSource, startedAt: observedAt,
      turnId: s.agentTurnId,
    });
    if (runtimeChanged) this.emit('session-updated', this._toPublic(s.info));
    const payload = {
      sessionId,
      seq: s.agentTurnStartSeq,
      observedAt,
      signalSource: s.agentTurnStartSource,
      ...(typeof event.prompt === 'string' ? { prompt: event.prompt } : {}),
      turnId: event.turnId || null,
    };
    this.emit('agent-turn-started', payload);
    return payload;
  }

  prepareCodexFork(opts) {
    return require('./codex-cross-account-fork').prepareCrossAccountCodexFork(opts, {
      config: require('./codex-global-account').currentConfig(),
    });
  }

  // 只读：CLI hook 报告的本轮是否仍在进行（AI 编排模式据此决定何时投递通知）。
  isAgentTurnActive(sessionId) {
    const s = this.sessions.get(sessionId);
    return !!(s && s.agentTurnActive);
  }

  // 只读：结束类事件（完成/中止/失败）是否属于当前这一回合——回合标识一致、事件时间不早于本回合开始。
  // 不看是否仍在跑：Stop 先到、失败后到时，同一回合的失败仍算数（r27e，桌宠据此丢弃上一轮迟到的失败）。
  isCurrentAgentTurnEvent(sessionId, event = {}) {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    if (s.agentTurnId && event.turnId && s.agentTurnId !== event.turnId) return false;
    const at = Number(event.completedAt || event.abortedAt || event.failedAt) || 0;
    return !(at && at < (Number(s.agentTurnStartedAt) || 0));
  }

  // CodeAgent Lite（serve 卡片）没有终端钩子，回合结束时刻从运行状态的「跑 → 停」记下：
  // 自动休眠的 requireSettledCodeAgent 要这个时刻，才能收「已答完且确实闲置」的 Lite 会话（以前恒为 0，一个都收不了）。
  _noteServeTurnState(entry, runtime = {}) {
    if (typeof entry?.pty?.turnInFlight !== 'function') return false;
    // 记下这一轮从何时开始（桌宠速览写「在跑 N 分钟」、淘汰上一轮的完成灯用；卡片会话没有 agentTurnStartedAt）。
    if (['running', 'waiting'].includes(runtime.state)) { if (!entry.serveTurnBusy) entry.serveTurnStartedAt = Number(runtime.startedAt) || Date.now(); entry.serveTurnBusy = true; return false; }
    if (!entry.serveTurnBusy) return false;
    // 断线、结果不明时的「停」不是答完（审查 P2）：不记完成时刻，等之后真收尾（按会话记录或事件流）再记。
    if (runtime.connection !== 'connected' || runtime.submission?.status === 'unknown') return false;
    entry.serveTurnBusy = false;
    entry.agentTurnFinishedAt = Number(runtime.completedAt) || Date.now();
    // Lite 没有终端钩子，答完时刻同步记给巡检判停（失败 / 中止不算答完）。
    if (!['failed', 'error', 'interrupted', 'aborted'].includes(runtime.state)) entry.agentTurnCompletedAt = entry.agentTurnFinishedAt;
    return true;
  }

  noteAgentTurnFinished(sessionId, event = {}) {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    if (s.agentTurnId && event.turnId && s.agentTurnId !== event.turnId) return false;
    const at = Number(event.completedAt || event.abortedAt || event.failedAt) || Date.now();
    if (at < (Number(s.agentTurnStartedAt) || 0)) return false;
    // 正常答完的时刻：巡检判停据此认「没写结束原因的末条回复已答完」（core/auto-resume/patrol-judge.js）。
    // 失败、中止、异常收尾（截断 / 拒答）、Stop 后 30 秒兜底收口都不算答完；漏了开工钩子（不在回合中）的完成事件照样记。
    if (isNormalTurnCompletion(event)) s.agentTurnCompletedAt = Math.max(Number(s.agentTurnCompletedAt) || 0, at);
    if (!s.agentTurnActive) return false;
    s.agentTurnActive = false;
    s.agentTurnFinishedAt = at;
    const runtimeChanged = require('./codex-pty-runtime').observeCodexPtyRuntime(s, {
      state: event.failedAt ? 'failed' : event.abortedAt ? 'interrupted' : 'completed',
      source: event.failedAt ? 'codex-turn-failed' : event.abortedAt ? 'codex-turn-aborted' : 'codex-turn-complete',
      completedAt: at, turnId: event.turnId || s.agentTurnId,
      evidence: event.message || null,
    });
    if (runtimeChanged) this.emit('session-updated', this._toPublic(s.info));
    return true;
  }

  noteCodexHookActivity(sessionId, event, parsed, observedAt = Date.now()) {
    const entry = this.sessions.get(sessionId);
    const changed = require('./codex-pty-runtime').observeCodexHookActivity(entry, event, parsed, observedAt);
    if (changed) this.emit('session-updated', this._toPublic(entry.info));
    return changed;
  }

  // FIX-F（2026-05-01）：在已存在的 PTY 上重新启动 CLI 进程（不重 spawn PTY）。
  //   场景：CLI 自我退出（Codex 自动更新 / Gemini OAuth refresh / Claude panic），
  //   PTY 控制权回到宿主 shell（PowerShell / bash），ring buffer 末尾是 host prompt。
  //   往 PTY 写启动命令重新拉起 CLI；不带 resume，启动新 session（context 干净）。
  //   命令前导空格抑制 shell 历史记录，避免污染。
  // 返回 true 已写命令，false 找不到 session 或 kind 不支持。
  // 返回要写进 Claude 系统提示的规则文件；不适用时返回 null（见 _createSession 的说明）。
  // version 仍是通用规则那一版（随消息补送靠它判断「系统提示里已有同一版」），文件本身的版本另记 fileVersion。
  hubRulesSystemPrompt(opts = {}, purpose = opts.purpose, kind = opts.kind) {
    const store = this.memoryService?.hubRules;
    if (!store) return null;
    if (require('./hub-rules').skipsHubRules(purpose)) return null;
    if (opts.appendSystemPromptFile && !store.isSystemPromptFile(opts.appendSystemPromptFile)) return null;
    // 组队指路（core/team-guide.js）不看规则页开关；Hub 招来的团队成员、群聊成员与自动分配任务会话不带。
    // Team guide ignores the Rules-page toggle; team members, group-chat members and auto-dispatch sessions skip it.
    // PowerPoint 底线（core/powerpoint-guard.js，2026-12-11）：所有会话都带，卡片（共享 serve）也读这同一份文件。
    const extra = require('./team-guide').joinExtras([require('./auto-dispatch-rules').autoRuleFor(purpose),
      opts.skipTeamGuide ? null : require('./team-guide').teamGuideFor({ ...opts, kind, purpose }),
      require('./powerpoint-guard').promptSection(),
      require('./skill-plaza/guide').skillGuideFor({ ...opts, kind, purpose }),
      require('./company-model-proxy').claudeCompanyPromptSection({ ...opts, kind }),
      // 没挂的 Hub 小工具：一行命令行用法（包2 第二版）。
      require('./hub-tools-mcp/selection').onDemandRule(opts.hubToolsOnDemand, { kind, runtimeBackend: opts.runtimeBackend, nativeCodex: opts.nativeCodex })]);
    let rules = null;
    try { rules = store.injection(); }
    catch (error) { console.warn('[hub-rules] 读取规则失败：', error && error.message); }
    if (!rules && !extra) return null;
    try {
      const file = store.systemPromptFile(rules, { extra });
      const label = [rules && rules.label, extra && extra.label].filter(Boolean).join(' + ');
      const fileVersion = (/rules-([0-9a-f]{16})\.md$/.exec(file) || [])[1];
      return { file, version: rules ? rules.version : undefined, label, ...(extra && fileVersion ? { fileVersion, autoRule: extra.version } : {}) };
    } catch (error) {
      console.warn('[hub-rules] 规则写入系统提示失败，改为随第一条消息送达：', error && error.message);
      return null;
    }
  }
  // 原地重拉时判断要不要带组队指路的几项（core/team-guide.js）。Fields deciding the team guide on relaunch.
  static teamGuideOpts(info) {
    // 原地重拉和恢复也保留与技能安装权限、执行方式有关的标记。
    const flags = {};
    for (const key of ['memberGuard', 'memberReadOnly', 'memberAccess', 'readOnly', 'workspaceGuard', 'permissionMode', 'codexSandbox',
      'companyRoute', 'companyUpstream', 'companySourceUnsupported',
      'codeagentRemote', 'visitorAccess', 'hiddenFromSidebar', 'autonomous', 'nativeCodex']) {
      if (info?.[key]) flags[key] = info[key];
    }
    const opts = { kind: info && info.kind, hubTeamMember: !!(info && info.hubTeamMember), meetingId: (info && info.meetingId) || null,
      ...flags,
      ...(info && Array.isArray(info.hubToolsOnDemand) && info.hubToolsOnDemand.length ? { hubToolsOnDemand: info.hubToolsOnDemand } : {}),
      ...(info && info.runtimeBackend ? { runtimeBackend: info.runtimeBackend } : {}) };
    // 原地重启时仍按完整会话判定计划、只读等限制。仅传判定结果，不复制账号或其他启动参数。
    const driver = require('./coding-driver');
    if (driver.wantsGuide(opts) && !driver.wantsGuide(info)) opts.skipTeamGuide = true;
    return opts;
  }
  // 会话记录里的「启动时写进系统提示的规则」
  static hubRulesRecord(r) {
    return r ? { version: r.version, label: r.label, ...(r.fileVersion ? { fileVersion: r.fileVersion, autoRule: r.autoRule } : {}) } : undefined;
  }

  // CLI 自己退出后原地重拉：场景会话照样换上场景的系统提示（环境变量在 PTY 建立时已写进 shell，沿用）。
  _sceneRelaunchFlags(s, family) {
    const scenes = require('./session-scenes');
    if (!scenes.isScenePurpose(s.info && s.info.purpose)) return '';
    const launch = scenes.applySceneLaunch(family === 'codex' ? 'codex' : 'claude', { purpose: s.info.purpose }, { dataDir: getHubDataDir() });
    if (family === 'codex') {
      return launch.codexInstructionFile ? ` -c "model_instructions_file=${launch.codexInstructionFile.replace(/\\/g, '\\\\')}"` : '';
    }
    if (!launch.systemPromptFile) return '';
    const args = ['--system-prompt-file', launch.systemPromptFile, '--disable-slash-commands', '--no-chrome', '--tools', launch.claudeTools.join(','),
      ...launch.addDirs.flatMap(dir => ['--add-dir', dir])];
    return ' ' + require('./cli-capabilities').filterArgs('claude', args).args.map(quotePowerShellLiteral).join(' ');
  }

  relaunchCli(sessionId, options = {}) {
    if (!this._channelController?.has(sessionId)) return this._relaunchCliInner(sessionId, options);
    const begun = this.beginChannelRestart(sessionId, 'relaunch');
    if (!begun.ok) return false;
    let result;
    try { result = this._relaunchCliInner(sessionId, options); }
    catch (error) { this.endChannelRestart(sessionId, begun.token); throw error; }
    if (result && typeof result.then === 'function') return Promise.resolve(result).finally(() => this.endChannelRestart(sessionId, begun.token));
    this.endChannelRestart(sessionId, begun.token);
    return result;
  }

  _relaunchCliInner(sessionId, options = {}) {
    const s = this.sessions.get(sessionId);
    let relaunchEffortNotice = ''; // Claude 分支里按思考档换算填（五档被本机 CLI 降档的原有提示）
    const apiLaunch = s?.info?.cliApiProfileId ? require('./cli-api-profiles').prepareLaunch(s.info.kind, s.info, {
      raw: {}, dataDir: getHubDataDir(), values: getConfigValues(),
    }) : null;
    if (s && ['codex-app-server','acp'].includes(s.info.runtimeBackend)) {
      const runtime = s.info.nativeRuntime;
      if (runtime && ['running','waiting'].includes(runtime.state)) return false;
      s.pty.reconnect().catch(error => {
        s.info.nativeActionError = error.message;
        this.emit('codex-session-updated', this._toPublic(s.info));
      });
      return true;
    }
    if (!s || !s.pty) return false;
    if (s.info.runtimeBackend === 'claude-stream-json') return false;
    if (s.info.codexRuntimeHome) {
      s.info.codexSwitchStatus = {status:'attention',message:'Codex 已退出，请休眠后恢复此会话，以保留原会话历史和账号',at:Date.now()};
      this.emit('session-updated',this._toPublic(s.info));
      return false;
    }
    const kind = s.info && s.info.kind;
    if (isCodeAgentKind(kind)) {
      s.modelSubmissionEpoch = (s.modelSubmissionEpoch || 0) + 1;
      this.emit('session-model-reset', { sessionId });
    }
    let modelId = require('./session-capabilities').sessionModelId(s.info);
    // 公司线路上的型号已下架：换成可用的再拉，命令写进终端后才改会话记录、提示一行（同一会话只提示一次）。
    const retired = require('./retired-launch-model');
    let relaunchModelChange = null;
    const replaceRetired = line => {
      relaunchModelChange = retired.changeFor(modelId, line);
      if (relaunchModelChange) modelId = relaunchModelChange.to;
    };
    const meetingId = s.info && s.info.meetingId;
    // 只有无人值守会话带插件开关；群聊成员与单人会话一样按用户自己的设置。
    // 用 isClaudeFamily 同时覆盖主 kind 与 *-resume 形态。
    const runtimeKind = (s.info && s.info.transcriptKind) || kind;
    const baseKind = (typeof runtimeKind === 'string') ? runtimeKind.replace(/-resume$/, '') : runtimeKind;
    const isClaudeCli = isClaudeFamily(baseKind);
    const autonomous = !!(s.info && s.info.autonomous);
    // CodeAgent 不传自动会话的插件 overlay；模型专属设置由启动器单独处理。
    let isolation = isClaudeCli && !isCodeAgentKind(baseKind) ? buildAutonomousPluginFlags(autonomous) : '';
    let cmd;
    let relaunchBypass = false;
    let visitorRecheck = null;
    if (isCodeAgentKind(runtimeKind)) {
      // 原地重拉开一个新的 CLI 进程（同 Claude）。它不认 --session-id，新身份要等 hook 上报：
      // 先清掉旧绑定并标记待绑定，否则新进程的 hook 会因 id 不同被当成外来会话丢弃。
      // 号池会话的配置目录是它那个号的目录（环境变量随 PTY 选项保留，这里的 config 也要一致）。
      const config = { ...require('./codeagent-config').resolveCodeAgentConfig(process.env),
        ...(s.info && s.info.codeagentConfigDir ? { configDir: s.info.codeagentConfigDir } : {}) };
      // 原地重拉是一个全新的 CodeAgent 进程，按当前规则重新写进系统提示（同 Claude）。
      const relaunchRules = this.hubRulesSystemPrompt(SessionManager.teamGuideOpts(s.info), s.info && s.info.purpose);
      if (s.info) s.info.hubRulesSystem = SessionManager.hubRulesRecord(relaunchRules);
      const known = s.info.codeagentPoolAccount ? require('./codeagent-pool').accountModels(config.configDir) : null;
      const pool = known ? { account: { models: known.models, modelsAuthoritative: known.authoritative, modelsSource: known.probedSource } } : null;
      const launch = buildCodeAgentPtyLaunch(sessionId, 'codeagent', {
        ...require('./codeagent-model-choice').routeFields(s.info),
        model: modelId, effort: s.info && s.info.effort, mcpConfigFile: s.claudeMcpConfigFile,
        ...require('./session-model-pin').migrateModelPin(s.info),
        mcpProfile: carriedCodeAgentMcp(s), appendSystemPromptFile: relaunchRules ? relaunchRules.file : undefined,
        purpose: s.info && s.info.purpose,
        ...(s.info && s.info.permissionMode ? { permissionMode: s.info.permissionMode } : {}),
        ...(s.info && s.info.workspaceGuard === true ? { workspaceGuard: true } : {}),
        // 群聊成员与组队成员的标记随原地重拉带回：成员守卫 hook 靠它挂（workspace-guard.isMember，复审三 P1-3：之前漏了 meetingId，重拉后守卫丢失）。
        ...(meetingId ? { meetingId } : {}),
        ...(s.info && s.info.hubTeamMember === true ? { hubTeamMember: true } : {}),
        // 来访会话的权限档随原地重拉带回；取不到时 visitor-guard 按只读处理。
        ...(s.info && s.info.visitorAccess ? { visitorAccess: s.info.visitorAccess } : {}),
        ...(s.info && s.info.visitorFp ? { visitorFp: s.info.visitorFp } : {}),
        codeagentModelPick: false,
      }, s.info && s.info.cwd, s.pty.options?.env || process.env, config, null, pool);
      s.codeagentSettingsActive = !!launch.settingsModel;
      if (launch.modelChanged || launch.fixedModel !== s.info.fixedModel) {
        const fields = { ...require('./session-model-pin').modelPinFields(launch),
          currentModel: { id: launch.fixedModel, displayName: require('./codeagent-models').modelLabel(launch.fixedModel) } };
        require('./session-store').saveSessionFile(sessionId, { ...s.info, ...fields });
        this.updateSessionMeta(sessionId, fields);
        if (launch.modelChanged) this.emit('session-notice', { sessionId, persistent: true, level: 'warning', noticeType: 'model-downgrade', message: require('./session-model-pin').modelChangeMessage(launch.modelChange) });
      } else {
        Object.assign(s.info, require('./session-model-pin').modelPinFields(launch));
      }
      s.codeagentRelaunchNeedsMenu = launch.requiresMenu;
      relaunchBypass = launch.bypassLaunch === true;
      visitorRecheck = launch.visitorRecheck || null;
      if (launch.permissionModeDropped) this.emit('session-notice', { sessionId, level: 'warning', persistent: true, noticeKind: 'blocking',
        message: codeAgentPermissionDroppedMessage(launch.permissionModeDropped) });
      if (launch.marketMcpNotice) this.emit('session-notice', { sessionId, level: 'warning', persistent: true, message: launch.marketMcpNotice });
      if (launch.memberMcpLearn) scheduleNativeMcpLearn(this, sessionId, Number(s.pty?.pid), launch.memberMcpLearn);
      s.cliGeneration = (s.cliGeneration || 0) + 1;
      s.cliGenerationToken = { pty: s.pty || null, gen: s.cliGeneration };
      Object.assign(s.info, { ccSessionId: undefined, transcriptPath: undefined, codeagentIdentityPending: true, codeagentModelPick: false });
      // 上一个进程的「没切成、用当前模型」不带到新进程；清掉后那条提示也随之收起。
      if (s.info.codeagentPickFallback) this.updateSessionMeta(sessionId, { codeagentPickFallback: false });
      this.emit('session-cli-relaunched', { sessionId });
      cmd = launch.cmd;
    } else if (isCodexCliKind(runtimeKind)) {
      // relaunch：API 模式时 codex 用 isolated CODEX_HOME，从 info.codexSessionsRoot 反推
      const codexConfigDir = s.info?.codexRuntimeHome || (s.info && s.info.codexSessionsRoot ? path.dirname(s.info.codexSessionsRoot) : null);
      dismissCodexUpdatePrompt(undefined, codexConfigDir);
      dismissCodexRateLimitDialog(undefined, codexConfigDir);
      // relaunch 要沿用会话自己选过的档位；群聊成员也不例外。
      // 原地重拉按会话自己的线路解析模型（点名的 API 源 / 固定的公司模型 / 本机配置），不按全局（2026-12-09 审查 P1-3：
      // 全局切到网关后，公司模型 Codex 会话的 GLM-5.2-WX 会被按网关表改写成网关默认模型发进连着公司反代的终端）。
      const codexRoute = require('./api-source-route');
      const codexCompany = !!getConfigValues().COMPANY_CLI;
      const codexSource = codexRoute.sessionSource(runtimeKind, s.info || {}, codexCompany);
      const codexLocal = !codexSource && s.info?.companyRoute === 'local' ? pinLocalRoute(runtimeKind) : null;
      const codexValues = apiLaunch?.values || (codexSource ? codexRoute.launchValues(getConfigValues(), runtimeKind)
        : codexRoute.companyPinned(runtimeKind, s.info || {}, codexCompany) ? codexRoute.companyLaunchValues(getConfigValues(), runtimeKind)
        : codexLocal ? codexLocal(getConfigValues()) : getConfigValues());
      replaceRetired(retired.lineOf(runtimeKind, { values: codexValues, gatewayId: codexSource ? codexSource.gatewayId : '' }));
      const codexRelaunchModel = resolveCodexLaunchModel(codexValues, modelId, codexSource ? codexSource.gatewayId : '');
      const codexRelaunchPermission = (s.info && s.info.autonomous === true ? null
        : require('./permission-modes').normalize(s.info && s.info.kind, s.info && s.info.permissionMode)) || 'bypassPermissions';
      const codexReasoningArg = buildCodexReasoningConfigArg(normalizeCodexEffort(s.info && s.info.effort), codexRelaunchPermission)
        + require('./codex-user-config-guard').codexStatusLineConfigArg(codexConfigDir)
        + buildCodexSpeedTierArg(resolveCodexSpeedTier(runtimeKind, s.info && s.info.codexSpeedTier))
        + buildCodexContextWindowArg(resolveCodexContextWindow(codexRelaunchModel, s.info && s.info.contextMax, { configDir: codexConfigDir }), s.info?.contextWindowOverride);
      ensureCodexMcpEntries(codexConfigDir, [], CODEX_MANAGED_MCP_NAMES);
      cmd = ` codex${require('./permission-modes').codexPermissionArgs(codexRelaunchPermission).flag}${codexRelaunchModel ? ' --model ' + quotePowerShellLiteral(codexRelaunchModel) : ''}${codexReasoningArg}${this._sceneRelaunchFlags(s, 'codex')}`;
      const relaunchMcpProfile = resolveCodexMcpProfile(runtimeKind, s.info && s.info.mcpProfile);
      const relaunchMcpEntries = relaunchMcpProfile === 'none' ? [] : s.codexMcpEntries;
      cmd += buildCodexEphemeralMcpArgs([...(relaunchMcpEntries || []), ...(s.codexPinnedMcpEntries || [])]);
      cmd += buildCodexMcpIsolationArgs(codexConfigDir, {
        meetingId,
        cwd: s.info && s.info.cwd,
        mcpProfile: relaunchMcpProfile,
        allowedNames: relaunchMcpProfile === 'none'
          ? []
          : [...CODEX_MANAGED_MCP_NAMES, ...(relaunchMcpEntries || []).map((entry) => entry && entry.name)],
      });
      cmd += '\r\n';
    } else if (kind === 'gemini' || kind === 'gemini-resume') {
      try {
        const profileTools = require('./antigravity-subscription-profiles');
        const cleanPurpose = require('./session-scenes').isCleanPurpose(s.info.purpose);
        const accountOpts = {...s.info, useResume:true,
          ...(cleanPurpose ? {transcriptPath:undefined, resumeTranscriptPath:undefined} : {})};
        const profile = profileTools.profileForSession(accountOpts, getConfig(), process.env);
        const boundEnv = s.antigravityEnv || s.pty.options?.env;
        if (profile.id !== 'default' && (!boundEnv || boundEnv.AI_HUB_ANTIGRAVITY_PROFILE !== profile.id))
          throw new Error('独立账号的原终端环境不可用，请休眠后恢复此会话');
        if (profile.id !== 'default' && path.resolve(boundEnv.AI_HUB_ANTIGRAVITY_HOME || '').toLowerCase() !== profile.home.toLowerCase())
          throw new Error('独立账号的原终端目录已改变，请休眠后恢复此会话');
        if (cleanPurpose && profile.id !== 'default') throw new Error('独立账号暂不支持写作等专用上下文');
        cmd = require('./antigravity-config').launchCommand({...s.info,model:modelId,useResume:!!s.info.geminiChatId},boundEnv || process.env);
      } catch (error) {
        s.info.nativeActionError = 'Antigravity 未重启：' + error.message;
        this.emit('session-updated', this._toPublic(s.info));
        return false;
      }
    } else if (kind === 'claude' || kind === 'claude-resume') {
      // 默认 --effort max（CLAUDE_HUB_NO_EFFORT_MAX=1 可关），但会话显式
      // 选过档位时必须沿用，不能在 CLI 原地重拉后静默回到 max。
      // 默认 model 跟随 DEFAULT_MODEL_BY_KIND.claude（当前 Opus 4.8 1M）。
      // 默认叠 fast 模式 settings（CLAUDE_HUB_NO_FAST=1 可关）—— 与 createSession
      //   spawn block 对齐，防止 relaunch 后丢 fast 状态。
      //   会话自己关过 fast（info.fastMode === false）时也要沿用，否则 relaunch
      //   会把用户显式关掉的开关又打开。
      // 与 createSession 同口径（#2578）：同一份换算定 --effort、会话记录与提示（关了 --effort 的环境不动记录、不提示）。
      const effortOn = process.env.CLAUDE_HUB_NO_EFFORT_MAX !== '1';
      const relaunchCompanyDirect = Boolean(require('./api-source-route').companyEffortLevels(s.info || {}));
      const effortPlan = claudeLaunchEffortPlan(s.info && s.info.effort, { env: s.pty?.options?.env || process.env,
        cwd: s.info && s.info.cwd, settingSources: s.info && s.info.settingSources, fallback: relaunchCompanyDirect ? 'low' : 'max' });
      const effort = effortOn ? effortPlan.effort : null;
      relaunchEffortNotice = effortOn ? effortPlan.cliNotice : '';
      if (effortOn && s.info && s.info.effort && (effortPlan.record || null) !== s.info.effort) {
        // 记录改成实际启动档（思考档胶囊不虚报）；非法值不再记。推 session-updated 让界面与落盘同步。
        s.info.effort = effortPlan.record || null;
        this.emit('session-updated', this._toPublic(s.info));
      }
      if (effortOn && effortPlan.downgrade) this.emit('session-notice', claudeEffortDowngradeNotice(sessionId, effortPlan.downgrade));
      const effortFlag = !effort ? '' : ` --effort ${effort}`;
      let fastFlag = '';
      const relaunchSource = require('./api-source-route').sessionSource(kind, s.info || {}, !!getConfigValues().COMPANY_CLI);
      const relaunchValues = () => (require('./assistant-gateway-route').allowedSession(kind, s.info || {})
        ? require('./assistant-gateway-route').launchValues(apiLaunch?.values || getConfigValues(), s.info?.featureAgentChoice)
        : relaunchSource ? require('./api-source-route').launchValues(getConfigValues(), kind)
        // 公司模型线路的会话原地重拉：仍按公司模型（不随全局切到网关），口径同 _createSession 的 companyPin。
        : !apiLaunch && require('./api-source-route').companyPinned(kind, s.info || {}, !!getConfigValues().COMPANY_CLI) ? require('./api-source-route').companyLaunchValues(getConfigValues(), kind)
        : apiLaunch?.values || getConfigValues());
      const cv = relaunchValues();
      replaceRetired(retired.lineOf(kind, { values: cv, gatewayId: relaunchSource?.gatewayId || '' }));
      if (shouldUseClaudeFastSettings(cv, { fastMode: s.info && s.info.fastMode, autonomous })) {
        const fastSettingsPath = resolveAsarUnpacked('claude-subscription-fast-settings.json');
        fastFlag = ` --settings "${fastSettingsPath.replace(/\\/g, '\\\\')}"`;
      } else if (s.info?.fastMode === false) {
        const standardSettingsPath = resolveAsarUnpacked('claude-subscription-standard-settings.json');
        fastFlag = ` --settings "${standardSettingsPath.replace(/\\/g, '\\\\')}"`;
      }
      const assistantSettings = ['hub-assistant','hub-photo-assistant'].includes(s.info?.purpose) && autonomous;
      if (assistantSettings) {
        const fast = shouldUseClaudeFastSettings(cv, {fastMode:s.info.fastMode,autonomous});
        const settingsFile = require('./claude-native-launch').prepareClaudeSettingsOverlay(
          [ensureAutonomousPluginSettings(getHubDataDir()),resolveAsarUnpacked(fast?'claude-subscription-fast-settings.json':'claude-subscription-standard-settings.json')],
          {directory:path.join(getHubDataDir(),'native-agent-settings'),sessionId:sessionId+'-'+require('crypto').randomUUID(),overrides:{skipDangerousModePermissionPrompt:true}});
        fastFlag = ` --settings "${settingsFile.replace(/\\/g, '\\\\')}"`;
      }
      const relaunchEnv = { ...(s.pty.options?.env || process.env),
        ...(s.info?.claudeConfigDir ? { CLAUDE_CONFIG_DIR: s.info.claudeConfigDir } : {}) };
      // Some PTY implementations do not retain options.env. Rebuild the Hub
      // connection instead of emitting an empty token/endpoint on relaunch.
      if (require('./claude-connection-settings').connectionEnv(cv, relaunchEnv, modelId)) {
        const relaunchEffort = s.info?.effort || require('./session-creation-defaults').COMPANY_API_DEFAULT_EFFORT;
        applyClaudeSessionEnv(relaunchEnv, cv, { sessionId, model: modelId, companyProxyAccount: s.info?.companyProxyAccount, companyGatewayId: relaunchSource?.gatewayId || '',
          effort: relaunchEffort, contextWindowOverride: s.info?.contextWindowOverride });
        if (cv.COMPANY_CLI && cv.CLAUDE_BACKEND === 'proxy' && cv.CLAUDE_UPSTREAM !== 'gateway' && !relaunchSource?.gatewayId) {
          void require('./company-model-proxy').syncSessionEffort(getHubDataDir(), sessionId, relaunchEffort).catch(() => {});
        }
      }
      const connection = require('./claude-connection-settings').connectionSettings({
        values: cv, env: relaunchEnv, model: modelId, cwd: s.info?.cwd, contextWindowOverride: s.info?.contextWindowOverride,
      });
      // 「只允许改工作目录内的文件」：原地重拉同样带上拦截 hook；放行目录与这次实际 --add-dir 的一致（会话自带的、Hub 固定的、场景加的）。
      const sceneAddDirs = (() => {
        const scenes = require('./session-scenes');
        if (!scenes.isScenePurpose(s.info && s.info.purpose)) return [];
        try { return scenes.applySceneLaunch('claude', { purpose: s.info.purpose }, { dataDir: getHubDataDir() }).addDirs || []; } catch { return []; }
      })();
      const guard = require('./workspace-guard').settingsOverlay(kind, s.info || {}, { sessionId, cwd: s.info && s.info.cwd,
        addDirs: [...claudeNativeAddDirs(s.info && s.info.addDirs, { hubDirs: !(s.purpose === 'teammate-visitor' || (s.info && s.info.purpose === 'teammate-visitor')) }), ...sceneAddDirs], configDir: relaunchEnv.CLAUDE_CONFIG_DIR, env: relaunchEnv });
      if (connection.env) {
        require('./claude-connection-settings').assertSettingsSupport(connection, require('./cli-capabilities').filterArgs('claude', ['--settings', 'overlay.json']).args);
        if (connection.notice) this.emit('session-notice', { sessionId, message: connection.notice, level: 'warning', persistent: true });
      }
      // 接入设置或拦截 hook 任一要写时，合成一份 --settings（自动会话的插件开关也并进来），不再另带第二个 --settings。
      if (connection.env || guard) {
        const files = [];
        if (autonomous) files.push(ensureAutonomousPluginSettings(getHubDataDir()));
        if (shouldUseClaudeFastSettings(cv, { fastMode: s.info?.fastMode, autonomous })) files.push(resolveAsarUnpacked('claude-subscription-fast-settings.json'));
        else if (s.info?.fastMode === false || assistantSettings) files.push(resolveAsarUnpacked('claude-subscription-standard-settings.json'));
        const file = require('./claude-native-launch').prepareClaudeSettingsOverlay(files, {
          directory: path.join(getHubDataDir(), 'native-agent-settings'), sessionId: sessionId + '-' + require('crypto').randomUUID(),
          overrides: { ...(guard || {}), ...(connection.env ? { env: connection.env } : {}), ...(assistantSettings ? { skipDangerousModePermissionPrompt: true } : {}) },
        });
        fastFlag = ` --settings ${quotePowerShellLiteral(file)}`;
        isolation = '';
      }
      // 单人和群聊都沿用自己的 MCP 档位；群聊与 autonomous 额外恢复 research config。
      const mcpPlan = (meetingId || (autonomous && s.claudeMcpConfigFile))
        ? buildClaudeMeetingMcpArgs({
          mcpConfigFile: s.claudeMcpConfigFile,
          mcpProfile: s.info && s.info.mcpProfile,
          cwd: s.info && s.info.cwd,
          hubDataDir: getHubDataDir(),
        })
        : buildClaudeMcpProfileArgs({
          mcpProfile: s.info && s.info.mcpProfile,
          cwd: s.info && s.info.cwd,
          hubDataDir: getHubDataDir(),
        });
      const mcpFlag = compatibleClaudeMcpArgs(mcpPlan);
      // 与新建一致：用户选过的档位沿用，否则缺省 bypass（以前普通会话这里不带参数，会落到本机 Claude 自己的默认）。
      const relaunchPermission = autonomous ? 'bypassPermissions'
        : (require('./permission-modes').normalize('claude', s.info && s.info.permissionMode) || 'bypassPermissions');
      const relaunchPermissionFlag = supportedClaudeFragment('--permission-mode', claudePermissionModeArg({ permissionMode: relaunchPermission }));
      // 原地重拉是一个全新的 Claude 进程，按当前规则重新写进系统提示。
      const relaunchRules = this.hubRulesSystemPrompt(SessionManager.teamGuideOpts(s.info), s.info && s.info.purpose);
      if (s.info) s.info.hubRulesSystem = SessionManager.hubRulesRecord(relaunchRules);
      const rulesFlag = relaunchRules ? supportedClaudeFragment('--append-system-prompt-file', ` --append-system-prompt-file "${relaunchRules.file}"`) : '';
      const addDirFlag = supportedClaudeFragment('--add-dir', claudeNativeAddDirs(s.info && s.info.addDirs, { hubDirs: !(s.purpose === 'teammate-visitor' || (s.info && s.info.purpose === 'teammate-visitor')) }).map(dir => ` --add-dir "${dir}"`).join(''));
      const claudeModel = modelForWindow(resolveClaudeLaunchModel(relaunchValues(), modelId, relaunchSource?.gatewayId || ''), s.info?.contextWindowOverride);
      cmd = ` claude${claudeModel ? supportedClaudeFragment('--model', ' --model ' + quotePowerShellLiteral(claudeModel)) : ''}${effortFlag}${relaunchPermissionFlag}${supportedClaudeFragment('--settings', fastFlag)}${mcpFlag}${addDirFlag}${rulesFlag}${this._sceneRelaunchFlags(s, 'claude')}${supportedClaudeFragment('--settings', isolation)}\r\n`;
    } else if (deepseekClaude.isDeepSeekClaudeKind(kind)) {
      // PTY 的环境变量（接入端点、Key、模型名、配置目录）在会话创建时已经写好，原地重拉只需同一套参数。
      const route = s.info && (s.info.deepseekActiveRoute || s.info.deepseekRoute);
      const relaunchRules = this.hubRulesSystemPrompt(SessionManager.teamGuideOpts(s.info), s.info && s.info.purpose);
      if (s.info) s.info.hubRulesSystem = SessionManager.hubRulesRecord(relaunchRules);
      const rulesFlag = relaunchRules ? supportedClaudeFragment('--append-system-prompt-file', ` --append-system-prompt-file "${relaunchRules.file}"`) : '';
      const wire = deepseekClaude.wireModel(modelId, route);
      const requestedEffort = CLAUDE_EFFORT_LEVELS.has(s.info && s.info.effort) ? s.info.effort : DEEPSEEK_CLAUDE_DEFAULT_EFFORT;
      const effort = require('./cli-capabilities').claudeEffort(requestedEffort);
      const effortFlag = process.env.CLAUDE_HUB_NO_EFFORT_MAX === '1' || !effort ? '' : ` --effort ${effort}`;
      const mcpPlan = (meetingId || (autonomous && s.claudeMcpConfigFile))
        ? buildClaudeMeetingMcpArgs({
          mcpConfigFile: s.claudeMcpConfigFile,
          mcpProfile: (s.info && s.info.mcpProfile) || 'none',
          cwd: s.info && s.info.cwd,
          hubDataDir: getHubDataDir(),
        })
        : buildClaudeMcpProfileArgs({
          mcpProfile: (s.info && s.info.mcpProfile) || 'none',
          cwd: s.info && s.info.cwd,
          hubDataDir: getHubDataDir(),
        });
      const mcpFlag = compatibleClaudeMcpArgs(mcpPlan);
      const addDirFlag = supportedClaudeFragment('--add-dir', claudeNativeAddDirs([], { hubDirs: !(s.purpose === 'teammate-visitor' || (s.info && s.info.purpose === 'teammate-visitor')) }).map(dir => ` --add-dir "${dir}"`).join(''));
      cmd = ` claude${supportedClaudeFragment('--model', ' --model ' + wire)}${effortFlag}${supportedClaudeFragment('--permission-mode', claudePermissionModeArg({ permissionMode: 'bypassPermissions' }))}${mcpFlag}${addDirFlag}${rulesFlag}${this._sceneRelaunchFlags(s, 'claude')}${supportedClaudeFragment('--settings', isolation)}\r\n`;
    } else if (kind === 'deepseek' || kind === 'deepseek-resume') {
      const mcpPlan = meetingId ? buildClaudeMeetingMcpArgs({
        mcpConfigFile: s.claudeMcpConfigFile,
        mcpProfile: (s.info && s.info.mcpProfile) || 'lean',
        cwd: s.info && s.info.cwd,
        hubDataDir: getHubDataDir(),
      }) : null;
      const mcpFlag = mcpPlan && mcpPlan.args ? mcpPlan.args : '';
      cmd = ` claude --model ${normalizeLegacyDeepSeekClaudeModel(modelId)} --permission-mode bypassPermissions${mcpFlag}${isolation}\r\n`;
    } else if (baseKind === 'qwen' && String(s.info?.acpProfileId || '').startsWith('qwen:') && !s.info.runtimeBackend) {
      // Qwen Code 终端：按会话记录的档、线路与编号原地重拉 qwen --resume（同一会话目录，环境沿用这个终端）。
      const qwenProfile = require('./qwen-acp-profile');
      const oldEnv = s.qwenEnv || s.pty?.options?.env || process.env;
      let launch;
      // 线路按 Hub 自己的环境算（和建会话一样）：qwenEnv 已被 cleanEnv 清掉 AI_HUB_QWEN_PATH、*_API_KEY 等，拿它当底会找不到千问、读不到钥匙（审查 P1-1）。
      try { launch = qwenProfile.terminalLaunch({ id: sessionId, cwd: s.info.cwd, model: s.info.fixedModel || modelId, permissionMode: s.info.permissionMode, autonomous, acpSid: s.info.acpSid }, getConfig(), getHubDataDir(), process.env); }
      catch (error) { this.emit('session-notice', { sessionId, level: 'warning', message: 'Qwen Code 没能重新启动：' + error.message }); return false; }
      // 原地重拉沿用这个终端的环境变量：线路地址或钥匙变了（换了线路、换了 Key）就不在这里拉，提示休眠后恢复（按新环境起，审查 P2-5）。
      if (['AI_HUB_QWEN_API_KEY', 'OPENAI_BASE_URL', 'QWEN_HOME'].some(k => launch.env[k] !== oldEnv[k])) {
        this.emit('session-notice', { sessionId, level: 'warning', message: 'Qwen Code 的模型线路或钥匙变了，请先休眠这个会话再恢复（按新线路启动）' });
        return false;
      }
      if (launch.modelChange) relaunchModelChange = retired.change(launch.modelChange.from, launch.model);
      if (!s.info.acpSid) s.info.acpSid = launch.sid;
      cmd = require('./qwen-acp-profile').terminalCommand(launch) + '\r\n';
    } else if (baseKind === 'glm' && String(s.info?.acpProfileId || '').startsWith('zcode:') && !s.info.runtimeBackend) {
      // ZCode 终端：按会话记录的档与编号原地重拉 zcode --resume（同一会话目录；线路配置文件按这次的公司线路重写）。
      const zcodeProfile = require('./zcode-acp-profile');
      const oldEnv = s.zcodeEnv || s.pty?.options?.env || process.env;
      let launch;
      try {
        const acpSid = s.info.acpSid || zcodeProfile.nativeIdFor({ id: sessionId, cwd: s.info.cwd }, getHubDataDir()) || undefined;
        launch = zcodeProfile.terminalLaunch({ id: sessionId, cwd: s.info.cwd, model: s.info.fixedModel || modelId, permissionMode: s.info.permissionMode, autonomous, acpSid }, getConfig(), getHubDataDir(), oldEnv);
      } catch (error) { this.emit('session-notice', { sessionId, level: 'warning', message: 'ZCode 没能重新启动：' + error.message }); return false; }
      if (['HOME', 'ZCODE_HOME'].some(k => launch.env[k] !== oldEnv[k])) {
        this.emit('session-notice', { sessionId, level: 'warning', message: 'ZCode 的会话目录变了，请先休眠这个会话再恢复' });
        return false;
      }
      if (!s.info.acpSid && launch.sid) s.info.acpSid = launch.sid;
      cmd = zcodeProfile.terminalCommand(launch) + '\r\n';
    } else if (isKimiCliKind(kind)) {
      // 和新建、恢复同一套：按会话记录的权限档和模型线路、会话自己的环境（Hub 线路的 KIMI_CODE_HOME），接回原会话（审查 P2-5）。
      // 命令和模型判定用建会话时记下的终端环境（node-pty 的终端对象上没有 options，原来读不到，审查 P2-3）；线路按 Hub 自己的环境算，同建会话。
      const env = s.kimiEnv || s.pty?.options?.env || process.env;
      let launch;
      try { launch = require('./kimi-acp-profile').terminalLaunch({ id: sessionId, model: modelId, permissionMode: s.info?.permissionMode, autonomous }, getConfig(), getHubDataDir(), process.env); }
      catch (error) { this.emit('session-notice', { sessionId, level: 'warning', message: 'Kimi Code 没能重新启动：' + error.message }); return false; }
      const model = launch.hubRoute ? launch.model : (modelId || DEFAULT_MODEL_BY_KIND.kimi);
      const sid = s.info?.kimiSid ? ` --session ${quotePowerShellLiteral(s.info.kimiSid)}` : '';
      cmd = `${kimiCommandPrefix(env)}${launch.permissionFlag ? ' ' + launch.permissionFlag : ''}${kimiModelArg(model, env)}${sid}\r\n`;
    } else {
      return false;
    }
    const cliState = require('./cli-capabilities').snapshot(kind);
    const effortMessage = cliState.provider === 'claude' && process.env.CLAUDE_HUB_NO_EFFORT_MAX !== '1'
      ? (deepseekClaude.isDeepSeekClaudeKind(kind) ? require('./cli-capabilities').effortNotice(s.info?.effort || DEEPSEEK_CLAUDE_DEFAULT_EFFORT)
        : relaunchEffortNotice) : '';
    for (const message of [cliState.compatibilityNotice, effortMessage].filter(Boolean)) this.emit('session-notice', { sessionId, message, level: 'warning' });
    // 只读来访会话：原地重拉同样在写入启动命令前一刻再过一遍出口闸门，不通过就不启动（与构造阶段的检查一样抛出）。
    if (visitorRecheck) {
      try { visitorRecheck(); } catch (error) {
        console.warn('[teammates] ' + error.message);
        this.emit('session-notice', { sessionId, message: error.message, level: 'error' });
        throw error;
      }
    }
    if (!this._writePtyLaunchCommand(sessionId, s, cmd, {
      onEnterSent: () => { if (s.info) s.info.spawnedAt = Date.now(); },
    })) return false;
    if (relaunchModelChange) {
      const updated = this.updateSessionMeta(sessionId, { ...retired.pinFields(relaunchModelChange), currentModel: { id: relaunchModelChange.to, displayName: relaunchModelChange.to } });
      if (updated) require('./session-store').markDirty(sessionId, updated);
      this.emit('session-notice', retired.notice(sessionId, relaunchModelChange));
    }
    // 原地重拉是新的 CLI 进程：记下启动时刻，旧进程留下的子任务据此显示「已中断」（R46 审查 P2-1）。
    // The relaunched CLI is a new process: record its start so subagents left by the old one show as interrupted.
    if (s.info) s.info.spawnedAt = Date.now();
    // 原地重拉也是一个新 CodeAgent 进程：按 bypass 档启动时同样盯一次确认框（与 _createSession 一致）。
    if (relaunchBypass) require('./claude-trust-dialog.js').watchBypassWarning(s.pty, {
      onAccepted: dialog => console.log(`[bypass-warning] ${String(sessionId).slice(0, 8)} 重拉后自动确认 Bypass Permissions 提示（光标行 ${dialog.cursorRow} → 确认行 ${dialog.acceptRow}）`),
    });
    if (isCodexCliKind(runtimeKind)) {
      this._recordManagedCodexLaunch(sessionId, cmd, options.trigger || 'relaunch');
    }
    // 重置 group-chat 快路径缓存：CLI 是新启动，必须重新走冷启动流程
    s.groupChatReady = false;
    if (isCodeAgentKind(runtimeKind)) {
      require('./codeagent-model-picker').resetFailure(sessionId);
      // 固定模型已经通过 --settings 传入时不打开菜单；能力不足时等待菜单选择完成。
      const userModel = s.info && (s.info.fixedModel || s.info.codeagentUserModel);
      if (userModel && s.codeagentRelaunchNeedsMenu) {
        this.emit('codeagent-model-pick', { sessionId, modelId: userModel, reason: 'relaunch' });
      }
    }
    return true;
  }

  getAllSessions() {
    const { liveTurnSnapshot } = require('./renderer-reload-restore');
    // liveTurn：终端会话这一轮还在进行。界面重新载入后据此接回「运行中」（core/renderer-reload-restore.js）。
    return Array.from(this.sessions.values())
      .map(s => { const live = liveTurnSnapshot(s); return live ? { ...s.info, liveTurn: live } : { ...s.info }; })
      .sort(compareLatestReplyDesc);
  }

  // Returns the public shape used by renderer IPC and 'session-updated' events.
  _toPublic(info) {
    info = require('./session-channel-wiring').channelMetaView(info);
    return {
      ...require('./session-model-pin').modelPinFields(info),
      ...(info.nativeCodeAgent === true ? { nativeCodeAgent: true } : {}),
      ...(require('./task-mode').modeFor(info) ? { taskMode: info.taskMode } : {}),
      ...(['none', 'all'].includes(info.codeagentTools) ? { codeagentTools: info.codeagentTools } : {}),
      // 千问 / GLM 走终端时没有 runtimeBackend，卡片提示（如 Token Plan 改道说明）也要随更新送到界面。
      ...(isAcpKind(info.kind) ? {cliRuntime:info.cliRuntime||null,nativeActionError:info.nativeActionError || null} : {}),
      ...(info.dshConnectionWarning && info.dshConnectionWarning === info.nativeActionError ? {nativeActionErrorKind:'dsh-tool-connection'} : {}),
      ...(isCodeAgentKind(info.kind) ? { codeagentRunMode: info.codeagentRunMode === 'serve' ? 'serve' : 'pty',
        // 用户手动 /welink 连上了 WeLink 个人助手：卡片显示小标、免闲置休眠。显式给 false，断开后 renderer 合并才会清掉。
        welinkLinked: !!(this.welinkLinkedLookup && this.welinkLinkedLookup(info.id)) } : {}),
      // 卡片改回终端的原因（C30）：随公开形状落盘，休眠恢复时 resumeAsTerminal 据此留在终端（审查 r1 P1-2a）。
      ...(isCodeAgentKind(info.kind) && info.codeagentRunMode !== 'serve' && info.codeagentServeFallbackReason ? { codeagentServeFallbackReason: require('./card-fallback-log').sanitizeFallbackReason(info.codeagentServeFallbackReason) } : {}),
      ...(info.codeagentLiteFeature === true ? { codeagentLiteFeature: true } : {}),
      ...(info.codeagentMemberCard === true ? { codeagentMemberCard: true } : {}),
      ...(info.memberReadOnly === true ? { memberReadOnly: true } : {}),
      ...(info.memberMcpScope === 'full' ? { memberMcpScope: 'full' } : {}), ...(Array.isArray(info.memberMcpRoots) && info.memberMcpRoots.length ? { memberMcpRoots: info.memberMcpRoots.slice(0, 8).map(String) } : {}),
      ...(info.codeagentRemote ? { codeagentRemote: info.codeagentRemote } : {}),
      ...(require('./card-run-mode').supportsCardKind(info.kind) ? { cardRunMode: info.cardRunMode === 'card' ? 'card' : 'pty', cardTerminal: info.cardTerminal === true || info.cardGated === true,
        ...(info.cardRunMode === 'card' && info.cardScope ? { cardScope: info.cardScope } : {}), cardFallback: info.cardFallback === true } : {}),
      ...(isAcpKind(info.kind) || info.codeagentRunMode === 'serve' || (isKimiCliKind(info.kind) && info.channelPrimary === 'structured') ? {acpSid:info.acpSid,acpProfileId:info.acpProfileId,
        acpCapabilities:info.acpCapabilities,acpConfigOptions:info.acpConfigOptions} : {}),
      ...(info.runtimeBackend ? {runtimeBackend:info.runtimeBackend,nativeRuntime:info.nativeRuntime,
        nativeConfig:info.nativeConfig,
        ...(info.nativeMigrationDraft ? {nativeMigrationDraft:info.nativeMigrationDraft} : {}),
        codexApprovalPolicy:info.codexApprovalPolicy,codexSandbox:info.codexSandbox,
        nativeThreadChoices:info.nativeThreadChoices || [],nativeActionError:info.nativeActionError || null,
        ...(info.codexSharedControl ? {codexSharedControl:info.codexSharedControl} : {}),
        ...(info.nativeSharedControl ? {nativeSharedControl:info.nativeSharedControl} : {})} : {}),
      // CodeAgent 卡片改成终端后（主动切换或自动回落）：卡片时代的 ACP 档案字段显式写空，免得界面还按卡片模式出权限菜单（R20 Gemini P1-4）。
      ...(isCodeAgentKind(info.kind) && info.codeagentRunMode !== 'serve' && info.agentRuntime === 'pty' ? {acpProfileId:null,acpCapabilities:null,acpConfigOptions:null} : {}),
      // PTY 会话显式带空值：renderer 按 {...旧, ...新} 合并，缺字段会让原生时代的后端残留下来。
      ...(info.agentRuntime === 'pty' ? {agentRuntime:'pty',runtimeBackend:null,nativeRuntime:null,
        ...(info.runtimeTruth ? {runtimeTruth:info.runtimeTruth} : {}),
        hookIntegrationWarning:info.hookIntegrationWarning || null} : {agentRuntime:null}),
      id: info.id,
      meetingId: info.meetingId || null,
      ...(info.meetingId && info.groupChatMember === true ? { groupChatMember: true } : {}),
      // 用户在成员详细配置里保存过、还没重启生效的启动配置（下次「立即重启」按当前配置原地重建，之后清掉）。
      ...(info.launchConfigPending === true ? { launchConfigPending: true } : {}),
      ...require('./pending-member-model').field(info),
      title: info.title,
      titleRevision: Number(info.titleRevision) || 0,
      kind: info.kind,
      freshLaunch: info.freshLaunch === true,
      cwd: info.cwd,
      unreadCount: info.unreadCount,
      lastMessageTime: info.lastMessageTime,
      // 本次进程启动（新建或恢复）的时刻；文件面板据此列出「本会话改动」。
      ...(Number.isFinite(info.createdAt) ? { spawnedAt: info.createdAt } : {}),
      ...(typeof info.lastCompletedAt === 'number' ? { lastCompletedAt: info.lastCompletedAt } : {}),
      lastOutputPreview: info.lastOutputPreview,
      ...(info.pinned !== undefined ? { pinned: info.pinned } : {}),
      ...(info.bottomed !== undefined ? { bottomed: info.bottomed } : {}),
      ...(info.ccSessionId !== undefined ? { ccSessionId: info.ccSessionId } : {}),
      ...(info.codeagentConfigDir ? { codeagentConfigDir: info.codeagentConfigDir } : {}),
      ...(info.codeagentForkSourceSessionId ? { codeagentForkSourceSessionId: info.codeagentForkSourceSessionId } : {}),
      ...(info.codeagentPoolAccount ? { codeagentPoolAccount: info.codeagentPoolAccount, codeagentPoolLabel: info.codeagentPoolLabel || '' } : {}),
      // 公司版线路：DSH、原生 Codex 建会话和后续更新都只发这份公开形态，漏掉它分支的标题栏和卡片就不写公司模型。
      ...(info.companyRoute ? { companyRoute: info.companyRoute } : {}),
      ...(info.companyUpstream ? { companyUpstream: info.companyUpstream } : {}),
      ...(info.companyGatewayId ? { companyGatewayId: info.companyGatewayId } : {}),
      ...require('./cli-api-profiles').metadata(info),
      ...require('./dsh-scope').sanitizeDshStructuredFields(info),
      // 公司模型会话固定用的号（启动中心选的；没有就是反代自动分配）：恢复、分支沿用，卡片和标题栏一开始就显示它。
      ...(info.companyProxyAccount ? { companyProxyAccount: info.companyProxyAccount, companyProxyLabel: info.companyProxyLabel || '' } : {}),
      ...(info.transcriptPath !== undefined ? { transcriptPath: info.transcriptPath } : {}),
      ...(info.codexSid !== undefined ? { codexSid: info.codexSid } : {}),
      ...(info.codexSessionsRoot !== undefined ? { codexSessionsRoot: info.codexSessionsRoot } : {}),
      ...(info.codexAllowMtimeFallback ? { codexAllowMtimeFallback: true } : {}),
      ...(info.codexProfile !== undefined ? { codexProfile: info.codexProfile } : {}),
      ...(info.codexProfileLabel !== undefined ? { codexProfileLabel: info.codexProfileLabel } : {}),
      ...require('./session-capabilities').codexSessionAccountMeta(info),
      ...(info.codexSwitchStatus !== undefined ? {codexSwitchStatus:info.codexSwitchStatus} : {}),
      ...(info.codexAccountProcessOwned !== undefined ? {codexAccountProcessOwned:info.codexAccountProcessOwned} : {}),
      ...(info.codexAccountUncertain !== undefined ? {codexAccountUncertain:info.codexAccountUncertain} : {}),
      ...require('./session-capabilities').claudeSessionAccountMeta(info),
      ...(info.claudeSwitchStatus ? { claudeSwitchStatus: info.claudeSwitchStatus } : {}),
      ...(info.deepseekRoute ? { deepseekRoute: info.deepseekRoute } : {}),
      ...(info.deepseekActiveRoute ? { deepseekActiveRoute: info.deepseekActiveRoute } : {}),
      ...(info.mcpProfile !== undefined ? { mcpProfile: info.mcpProfile } : {}),
      ...(Array.isArray(info.hubTools) ? { hubTools: info.hubTools } : {}),
      ...(Array.isArray(info.hubToolsOnDemand) ? { hubToolsOnDemand: info.hubToolsOnDemand } : {}),
      ...(info.fastMode !== undefined ? { fastMode: info.fastMode } : {}),
      ...(info.autonomous !== undefined ? { autonomous: info.autonomous } : {}),
      ...(info.permissionMode ? { permissionMode: info.permissionMode } : {}),
      ...(info.workspaceGuard === true ? { workspaceGuard: true } : {}),
      // 队友来访会话的权限档与分身指纹：执行器复用前核对、落盘后恢复与重启都靠它（getSession 返回的就是这份平铺对象）。
      ...(info.visitorAccess ? { visitorAccess: info.visitorAccess } : {}),
      ...(info.visitorFp ? { visitorFp: info.visitorFp } : {}),
      ...(info.effort !== undefined ? { effort: info.effort } : {}),
      ...(info.codexSpeedTier !== undefined ? { codexSpeedTier: info.codexSpeedTier } : {}),
      ...(info.geminiChatId !== undefined ? { geminiChatId: info.geminiChatId } : {}),
      ...(info.geminiProjectHash !== undefined ? { geminiProjectHash: info.geminiProjectHash } : {}),
      ...(info.geminiProjectRoot !== undefined ? { geminiProjectRoot: info.geminiProjectRoot } : {}),
      ...(info.antigravityProfile !== undefined ? {antigravityProfile:info.antigravityProfile} : {}),
      ...(info.antigravityProfileLabel !== undefined ? {antigravityProfileLabel:info.antigravityProfileLabel} : {}),
      ...(info.antigravityProfileHome !== undefined ? {antigravityProfileHome:info.antigravityProfileHome} : {}),
      ...(info.kimiSid !== undefined ? { kimiSid: info.kimiSid } : {}),
      ...(info.kimiSessionDir !== undefined ? { kimiSessionDir: info.kimiSessionDir } : {}),
      ...(info.kimiHome ? { kimiHome: info.kimiHome } : {}),
      ...(info.currentModel ? { model: info.currentModel.id } : {}),
      ...(info.currentModel ? { currentModel: info.currentModel } : {}),
      ...(info.codeagentActualModel ? { codeagentActualModel: info.codeagentActualModel } : {}),
      ...(info.codeagentLaunchModel ? { codeagentLaunchModel: info.codeagentLaunchModel } : {}),
      ...(info.codeagentRequestedModel ? { codeagentRequestedModel: info.codeagentRequestedModel } : {}),
      ...require('./codeagent-model-choice').routeFields(info),
      ...(typeof info.codeagentModelPick === 'boolean' ? { codeagentModelPick: info.codeagentModelPick } : {}),
      ...(info.codeagentRouteModel ? { codeagentRouteModel: info.codeagentRouteModel } : {}),
      ...(info.effort ? { effort: info.effort } : {}),
      ...(typeof info.contextPct === 'number' ? { contextPct: info.contextPct } : {}),
      ...(typeof info.contextUsed === 'number' ? { contextUsed: info.contextUsed } : {}),
      ...(info.sessionUsage ? { sessionUsage: info.sessionUsage } : {}),
      ...(typeof info.contextMax === 'number' ? { contextMax: info.contextMax } : {}),
      ...(info.contextWindowOverride ? { contextWindowOverride: info.contextWindowOverride } : {}),
      ...(typeof info.contextEffectiveMax === 'number' ? { contextEffectiveMax: info.contextEffectiveMax } : {}),
      ...(info.backgroundJobs ? { backgroundJobs: info.backgroundJobs } : {}),
      ...(typeof info.contextEffectiveObservedAt === 'number'
        ? { contextEffectiveObservedAt: info.contextEffectiveObservedAt }
        : {}),
      ...(info.userRenamed ? { userRenamed: true } : {}),
      ...(info.autoTitleGenerated ? { autoTitleGenerated: true } : {}),
      ...(info.branchSourceSessionId ? { branchSourceSessionId: info.branchSourceSessionId } : {}),
      ...(info.codeagentPrefixFork ? { codeagentPrefixFork: info.codeagentPrefixFork } : {}),
      ...(Number.isInteger(Number(info.branchIndex)) && Number(info.branchIndex) > 0
        ? { branchIndex: Number(info.branchIndex) }
        : {}),
      ...(typeof info.branchAutoTitlePending === 'boolean'
        ? { branchAutoTitlePending: info.branchAutoTitlePending }
        : {}),
      ...(info.status !== undefined ? { status: info.status } : {}),
      connectionIssue: info.connectionIssue || null,
      ...(info.readOnly ? { readOnly: true } : {}),
      ...(info.provider ? { provider: info.provider } : {}),
      ...(info.nativeSession ? { nativeSession: info.nativeSession } : {}),
      ...(info.purpose ? { purpose: info.purpose } : {}),
      ...(info.hubTeamMember ? { hubTeamMember: true } : {}),
      ...(info.hubTeamLead ? { hubTeamLead: true } : {}),
      ...(info.featureAgent ? { featureAgent: info.featureAgent, featureAgentChoice: info.featureAgentChoice } : {}),
      ...(info.meetingLane ? { meetingLane: info.meetingLane } : {}),
      ...(info.apiGatewayRoute ? { apiGatewayRoute: true } : {}),
      writingContextWarning: info.writingContextWarning || null,
      userContextWarning: info.userContextWarning || null,
      ...(info.researchSessionId ? { researchSessionId: info.researchSessionId } : {}),
      ...(info.hiddenFromSidebar ? { hiddenFromSidebar: true } : {}),
      // 后台建的会话不抢侧栏选中（用户反馈）：卡片模式、Codex 原生、ACP 这类结构化会话建好时回的是这份对外视图，
      // 漏了这个标记，界面就把选中切到新会话上；终端会话回的是原始信息，一直带着。
      ...(info.openInBackground ? { openInBackground: true } : {}),
      completionNotificationEnabled: info.completionNotificationEnabled === true,
      ...(info.channelPrimary === 'structured' ? { channelPrimary: 'structured', channel: info.channel || 'structured', channelFence: info.channelFence || null,
        channelManual: info.channelManual === true, channelEpoch: Number.isSafeInteger(info.channelEpoch) ? info.channelEpoch : 0,
        channelReason: info.channelReason || null, channelState: this._channelController?.getState?.(info.id) || null } : {}),
    };
  }

  // Returns array of public session objects for renderer IPC.
  listSessions() {
    return Array.from(this.sessions.values())
      .map(s => this._toPublic(s.info))
      .sort(compareLatestReplyDesc);
  }

  // 每个活跃会话 pty 顶层进程的 PID。全机残留回收（core/process-reclaim.js）
  // 靠它把「正在用的会话外壳」和「会话结束后没退干净的空壳」区分开——两者在
  // 系统里长得一模一样（都是 powershell.exe -NoProfile -NoLogo，见 :1008），
  // 光看进程信息无法分辨，只有 Hub 自己知道哪些还在用。
  //
  // node-pty 一直暴露着 ptyProcess.pid（ConPTY 下是 _innerPid），此前从未被读取过。
  listLivePtyPids() {
    const pids = [];
    for (const s of this.sessions.values()) {
      const pid = Number(s && s.pty && s.pty.pid);
      if (Number.isFinite(pid) && pid > 0) pids.push(pid);
    }
    return pids;
  }

  // Appends terminal-facing PTY data to the session's ring buffer, capping at
  // RING_BUFFER_BYTES (tail-slice). Codex data has already passed through the
  // xterm scrollback-safety rewrite; other runtimes remain byte-for-byte.
  // After truncation, trims any lone low-surrogate left at the start of the buffer
  // that could result from cutting a UTF-16 surrogate pair at the boundary.
  // Extracted as a named method so tests can drive it without spawning a real PTY.
  _appendToRingBuffer(id, data) {
    const s = this.sessions.get(id);
    if (!s) return;
    // 累计输出字符数：缓冲区截断后长度不再增长，「某时刻之后的新输出」只能靠它来定位。
    s.outputChars = (Number(s.outputChars) || 0) + String(data || '').length;
    // Chunked tail buffer: appending no longer copies the whole 1 MB string per
    // chunk (core/terminal-ring-buffer.js). `s.ringBuffer` stays a plain string
    // to every reader; it is assembled lazily on read.
    attachTerminalRing(s).append(data, Number(s.ringBufferLimit || RING_BUFFER_BYTES));
  }

  // Returns the ring-buffer string for a session, '' if exists but empty,
  // null if session not found.
  // 终端方式的 CodeAgent：发消息前看一眼是不是停在 WeLink 连接页。没用过 /welink 的会话直接放行，不读屏。
  async welinkAtPage(sessionId) {
    const s = this.sessions.get(sessionId);
    return require('./welink-native/link-detector').atWelinkPage(this.welinkDetector?.status(sessionId) || null,
      () => require('./welink-native/screen').renderScreenLines({ text: this.getSessionBuffer(sessionId) || '', cols: Number(s?.pty?.cols), rows: Number(s?.pty?.rows) }));
  }
  getSessionBuffer(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    return s.ringBuffer || '';
  }
  getSessionOutputRevision(sessionId) { return this.sessions.get(sessionId)?.lastOutputSeq ?? null; }

  // Renderer 可以先拿一个带序号的原子尾部快照，再只接收更大的 seq，
  // 避免终端按需创建时既丢启动输出又把并发到达的 chunk 重复写入。
  getSessionBufferSnapshot(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    if (s.terminalSnapshot) {
      return s.terminalSnapshot.snapshot().then((snapshot) => (
        snapshot || { text: s.ringBuffer || '', seq: s.lastOutputSeq || this._outputSeq }
      )).catch((error) => {
        console.warn('[terminal-snapshot] serialize failed, using terminal ring fallback:', error && error.message);
        return { text: s.ringBuffer || '', seq: s.lastOutputSeq || this._outputSeq };
      });
    }
    return { text: s.ringBuffer || '', seq: s.lastOutputSeq || this._outputSeq };
  }

  dispose() {
    for (const s of this.sessions.values()) {
      if (s._cancelPendingLaunchEnter) s._cancelPendingLaunchEnter();
      for (const t of s.pendingTimers) clearTimeout(t);
      s.outputDelivery?.close();
      if (s.terminalSnapshot) s.terminalSnapshot.dispose();
      if (s.pty) {
        this._terminatePty(s);
      }
    }
    this.sessions.clear();
  }

  // Electron must not tear down Node while node-pty still has a
  // ThreadSafeFunction exit callback in flight. On Windows that race aborts the
  // process with 0xc0000409 / FAST_FAIL_FATAL_APP_EXIT. Register every waiter
  // before killing any PTY, then keep the JS environment alive until the
  // existing onExit path has completed for all of them.
  disposeGracefully(options = {}) {
    if (this._shutdownDrainPromise) return this._shutdownDrainPromise;

    this._isShuttingDown = true;
    const logger = options.logger || console;
    const configuredWarnAfterMs = Number(options.warnAfterMs);
    const warnAfterMs = Number.isFinite(configuredWarnAfterMs)
      ? Math.max(0, configuredWarnAfterMs)
      : 5000;
    const configuredDrainTimeoutMs = Number(options.drainTimeoutMs);
    const drainTimeoutMs = Number.isFinite(configuredDrainTimeoutMs)
      ? Math.max(100, configuredDrainTimeoutMs)
      : 15_000;
    const startedAt = Date.now();
    const entries = [...this.sessions.entries()];

    this._shutdownDrainPromise = (async () => {
      const waits = [];
      const killErrors = [];
      const forceRequestedPids = [];

      // Set up all waiters first. A native exit callback cannot run JS until
      // this synchronous setup yields, so no PTY can escape between snapshot
      // and waiter registration.
      for (const [sessionId, session] of entries) {
        if (session._cancelPendingLaunchEnter) session._cancelPendingLaunchEnter();
        for (const timer of session.pendingTimers || []) clearTimeout(timer);
        session.outputDelivery?.flush();
        if (!session.pty) {
          if (session.terminalSnapshot) session.terminalSnapshot.dispose();
          this._releaseOpenSession(sessionId, session.info);
          this._releaseBackstageReader?.(sessionId);
          this.sessions.delete(sessionId);
          this._shutdownDrainedSessions.set(sessionId, {
            meetingId: session.info && session.info.meetingId || null,
            session: {
              ...session.info,
              status: 'dormant',
              suspendedAt: Date.now(),
              suspendReason: 'shutdown-cancelled',
            },
            exitInfo: { noPty: true },
          });
          continue;
        }
        waits.push(new Promise((resolve) => {
          this._shutdownExitWaiters.set(sessionId, { pty: session.pty, resolve });
        }));
      }

      await Promise.all(entries.map(async ([sessionId, session]) => {
        if (!session.pty) return;
        try {
          if (session.confirmedExit) await this._handlePtyExit(sessionId, session.pty, session.confirmedExit);
          else if (this._shutdownTimedOutPtys.has(session.pty)
              && this._ptyTerminationRequests.has(session.pty)) {
            logger.warn('[shutdown] retrying timed-out PTY via its owned process tree:', sessionId);
            const pid = await this._forceTerminatePty(sessionId, session);
            if (pid !== null) forceRequestedPids.push(pid);
          } else this._terminatePty(session);
        } catch (error) {
          // Do not pretend this PTY is drained. Its already-registered onExit
          // waiter remains authoritative and prevents unsafe teardown.
          killErrors.push({ sessionId, message: error && error.message ? error.message : String(error) });
          logger.warn('[shutdown] PTY kill failed; waiting for native exit callback:', sessionId, error && error.message);
        }
      }));

      let warningTimer = null;
      if (waits.length > 0 && warnAfterMs > 0) {
        warningTimer = setTimeout(() => {
          const pendingIds = [...this._shutdownExitWaiters.keys()];
          logger.warn(`[shutdown] still draining ${pendingIds.length} PTY session(s): ${pendingIds.join(', ')}`);
        }, warnAfterMs);
        if (typeof warningTimer.unref === 'function') warningTimer.unref();
      }

      let timeoutTimer = null;
      const drained = waits.length === 0
        ? true
        : await Promise.race([
          Promise.all(waits).then(() => true),
          new Promise(resolve => {
            timeoutTimer = setTimeout(() => resolve(false), drainTimeoutMs);
          }),
        ]);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (warningTimer) clearTimeout(warningTimer);
      if (!drained) {
        const pendingSessionIds = [...this._shutdownExitWaiters.keys()];
        for (const sessionId of pendingSessionIds) {
          const waiter = this._shutdownExitWaiters.get(sessionId);
          if (waiter) {
            waiter.timedOut = true;
            this._shutdownTimedOutPtys.add(waiter.pty);
          }
        }
        for (const [sessionId, drainedSession] of this._shutdownDrainedSessions) {
          this.onSessionSuspended(
            sessionId,
            drainedSession.meetingId,
            drainedSession.session,
            drainedSession.exitInfo,
          );
        }
        this._shutdownDrainedSessions.clear();
        logger.error?.(`[shutdown] PTY drain timed out after ${drainTimeoutMs}ms: ${pendingSessionIds.join(', ')}`);
        this._isShuttingDown = false;
        return {
          safeToQuit: false,
          drainedPtyCount: waits.length - pendingSessionIds.length,
          pendingSessionIds,
          killErrors,
          forceRequestedPids,
          durationMs: Date.now() - startedAt,
          error: 'pty_drain_timeout',
        };
      }
      this._shutdownExitWaiters.clear();
      this._shutdownDrainedSessions.clear();
      this.sessions.clear();

      return {
        safeToQuit: true,
        drainedPtyCount: waits.length,
        killErrors,
        forceRequestedPids,
        durationMs: Date.now() - startedAt,
      };
    })();

    const activeDrain = this._shutdownDrainPromise;
    void activeDrain.then((result) => {
      if (result && result.safeToQuit === false && this._shutdownDrainPromise === activeDrain) {
        this._shutdownDrainPromise = null;
      }
    });
    return activeDrain;
  }

  static geminiDisplayName(id) {
    if (!id) return 'Gemini';
    return id
      .replace(/^gemini-/, 'Gemini ')
      .replace(/-/g, ' ')
      .replace(/\b\w/g, c => c.toUpperCase())
      .replace(/^Gemini (\d)/, 'Gemini $1');
  }

  // Strip ANSI escape codes from terminal output for pattern matching.
  static stripAnsi(str) {
    return str.replace(/\x1b\[[0-9;]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[()][0-9A-Za-z]|\x1b\[[\?]?[0-9;]*[a-zA-Z]/g, '');
  }
}

// Read tail N turns from a CLI transcript file and format into a prompt-injectable
// context block. Returns null if file unavailable or no usable turns.
//   kind:    'claude' | 'deepseek-legacy' | 'deepseek' | 'codex' | 'gemini'
//   sourcePath: kind-specific transcript file path
//
// DeepSeek now uses the Codex rollout shape. Only the internal deepseek-legacy
// runtime retains Claude's JSONL shape for pre-migration transcript recovery.
async function readTranscriptTail(kind, sourcePath, n = 10, opts = {}) {
  if (!sourcePath) return null;
  // Prompt injection has a real transport/context budget. Keep that explicit,
  // but never use raw rollout size as a reason to drop Codex history.
  const MAX_INJECT = 50 * 1024;
  if (isCodexCliKind(kind)) {
    try {
      const parsed = opts.parserService && typeof opts.parserService.parse === 'function'
        ? await opts.parserService.parse('codex', sourcePath, { limit: n, fromTail: true })
        : { turns: require('./codex-transcript-parser.js').parseCodexRolloutToTurns(
          sourcePath,
          { limit: n, fromTail: true },
        ) };
      const joined = (parsed.turns || []).map(turn => (
        turn.role === 'user' ? `USER: ${turn.text}` : `ASSISTANT: ${turn.text}`
      )).join('\n\n');
      return joined.length > MAX_INJECT ? joined.slice(0, MAX_INJECT) + '\n[CONTEXT TRUNCATED]' : joined;
    } catch (e) {
      console.warn(`[hub] readTranscriptTail(${kind}) failed:`, e.message);
      return null;
    }
  }
  // T13 fix: refuse oversized transcripts (>5MB) to avoid main-process memory spike
  // (readFileSync + split allocates ~2x file size in RAM).
  try {
    const stat = await fs.promises.stat(sourcePath);
    if (stat.size > 5 * 1024 * 1024) {
      console.warn(`[hub] readTranscriptTail skipping ${sourcePath} (${(stat.size/1024/1024).toFixed(1)}MB > 5MB cap)`);
      return null;
    }
  } catch { return null; }
  try {
    if (/^gemini(?:-resume)?$/.test(kind) && require('./antigravity-config').isAntigravity({transcriptPath:sourcePath})) {
      const turns=require('./antigravity-transcript-parser').parseAntigravityTranscriptToTurns(sourcePath,{limit:n});
      const joined=turns.map(t=>`${t.role.toUpperCase()}: ${t.text}`).join('\n\n');
      return joined.length>MAX_INJECT?joined.slice(0,MAX_INJECT)+'\n[CONTEXT TRUNCATED]':joined;
    }
    if (kind === 'gemini' && sourcePath.endsWith('.json') && !sourcePath.endsWith('.jsonl')) {
      // Gemini old format: single JSON file
      const obj = JSON.parse(await fs.promises.readFile(sourcePath, 'utf-8'));
      const msgs = Array.isArray(obj.messages) ? obj.messages.slice(-n) : [];
      const joined = msgs.map(m => {
        if (m.type === 'user') return `USER: ${(m.content||[]).map(c=>c.text).filter(Boolean).join('')}`;
        if (m.type === 'gemini') return `ASSISTANT: ${typeof m.content==='string'?m.content:''}`;
        return null;
      }).filter(Boolean).join('\n\n');
      return joined.length > MAX_INJECT ? joined.slice(0, MAX_INJECT) + '\n[CONTEXT TRUNCATED]' : joined;
    }
    // JSONL: tail N lines
    const lines = (await fs.promises.readFile(sourcePath, 'utf-8')).trim().split('\n').slice(-n*2);
    const out = [];
    for (const line of lines) {
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (isClaudeFamily(kind)) {
        // Claude and migration-only deepseek-legacy share one JSONL shape.
        if (obj.type === 'user' && obj.message?.content) {
          const userText = typeof obj.message.content === 'string' ? obj.message.content : textFromContent(obj.message.content);
          if (!isSyntheticUserEntry(obj, userText)) out.push(`USER: ${skillCommandText(userText) ?? userText}`);
        }
        if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
          const txt = obj.message.content.filter(c => c.type === 'text').map(c => c.text).join('');
          if (txt) out.push(`ASSISTANT: ${txt}`);
        }
      } else if (isCodexCliKind(kind)) {
        if (obj.type === 'event_msg' && obj.payload?.type === 'task_complete' && obj.payload?.last_agent_message) {
          out.push(`ASSISTANT: ${obj.payload.last_agent_message}`);
        } else if (obj.type === 'response_item' && obj.payload?.role === 'user' && obj.payload?.content) {
          const userText = textFromContent(obj.payload.content);
          if (!isSyntheticUserEntry(obj, userText)) out.push(`USER: ${userText}`);
        }
      } else if (kind === 'gemini') {
        if (obj.type === 'user') {
          out.push(`USER: ${(obj.content||[]).map(c => c.text).filter(Boolean).join('')}`);
        }
        if (obj.type === 'gemini') {
          out.push(`ASSISTANT: ${typeof obj.content === 'string' ? obj.content : ''}`);
        }
      }
    }
    const joined = out.slice(-n).join('\n\n');
    return joined.length > MAX_INJECT ? joined.slice(0, MAX_INJECT) + '\n[CONTEXT TRUNCATED]' : joined;
  } catch (e) {
    console.warn(`[hub] readTranscriptTail(${kind}) failed:`, e.message);
    return null;
  }
}

require('./session-channel-wiring').install(SessionManager);

module.exports = {
  SessionManager,
  MEMORY_RELEASE_SUSPEND_OPTIONS,
  MEMORY_HINT_SUSPEND_OPTIONS,
  readTranscriptTail,
  dismissCodexUpdatePrompt,
  dismissCodexRateLimitDialog,
  clearSessionManagerConfigCache,
  _private: {
    claudeLaunchEffortPlan,
    claudeEffortDowngradeNotice,
    codeAgentServeDisabledMcp,
    personalSharedServe,
    applyCompanyOwnApiEnv,
    recordedClaudeMcpProfile,
    carriedCodeAgentMcp,
    recordedResumeMcpProfile,
    recordedHubTools,
    claudePtyExecutable,
    claudePtyShellArgs,
    claudePtyInheritOff,
    ptyLaunchEnterDelayMs,
    hasRealPtyUserInput,
    writePtyLaunchCommand,
    buildNativeCodexOptions,
    pinLocalRoute,
    sharedCodexRuntimeEnabled,
    ensureCodexCwdTrusted,
    clearProxyEnv,
    applyProxyEnv,
    applyInteractiveTerminalEnv,
    isClaudeApiBackend,
    isCodexApiBackend,
    ensureCodexApiProfile,
    resolveCodexLaunchModel,
    shouldUseClaudeFastSettings,
    claudePermissionModeArg,
    buildCodexReasoningConfigArg,
    buildClaudePtyLaunch,
    canDirectLaunchStructured,
    createNativeClaudeDriver,
    buildCodeAgentPtyLaunch,
    syncResumeTranscript,
    syncCodeAgentProjectMcp,
    singleCodeAgentMcpConfig,
    scheduleNativeMcpLearn,
    shouldPickCodeAgentModel,
    codeagentLaunchModel,
    writeCodeAgentLaunchSettings,
    codeAgentRouteModel,
    applyClaudeSessionEnv,
    resolveClaudeLaunchModel,
    quotePowerShellLiteral,
    resolveKimiExecutable,
    kimiCommandPrefix,
    isKimiModelConfigured,
    kimiModelArg,
    buildAutonomousPluginFlags,
    buildClaudeMeetingMcpArgs,
    listCodexMcpServerNames,
    normalizeCodexMcpProfile,
    resolveCodexMcpProfile,
    normalizeCodexEffort,
    normalizeCodexSpeedTier,
    resolveCodexSpeedTier,
    buildCodexSpeedTierArg,
    buildCodexContextWindowArg,
    normalizeClaudeMcpProfile,
    buildClaudeMcpProfileArgs,
    isWirelessWorkspace,
    buildCodexMcpIsolationArgs,
    buildCodexGroupMcpIsolationArgs,
    buildCodexEphemeralMcpArgs,
    stripCodexMcpEntries,
    getSessionResumeIdentity,
    supportsRecoverableSuspend,
    DEFAULT_IDLE_SUSPEND_MS,
  },
};
