'use strict';

const fs = require('fs');
const {
  getConfig,
  saveConfig,
  checkMissingConfig,
  getConfigPath,
  readConfigJsonForUpdate,
  DEFAULTS,
} = require('../../core/hub-config.js');
const {
  normalizeCardFontSize,
  normalizeCardFontFamily,
} = require('../../core/card-display-config.js');
const { withDefaultModelInJson } = require('../../core/default-model-preference.js');
const {
  isUsableFeishuTarget,
  normalizeNotificationConfig,
} = require('../../core/completion-notifier.js');
const {
  normalizeOperationsConfig,
  serializeOperationsConfig,
} = require('../../core/operations-config.js');

// 哪几家可勾由 core/channel/registry.js 的 STRUCTURED_AVAILABLE 决定（没放开的设置页置灰「验收中」）。
function structuredPrimaryForm(config) {
  const registry = require('../../core/channel/registry');
  let raw = config?.structuredPrimaryByKind;
  if (raw === undefined) { try { raw = readConfigJsonForUpdate()?.runtime?.structuredPrimaryByKind; } catch { raw = null; } }
  const switches = registry.normalizeStructuredSwitches(raw);
  return {
    structuredPrimaryByKind: switches,
    structuredPrimaryAvailable: { ...registry.STRUCTURED_AVAILABLE },
    structuredLaunchReady: structuredLaunchReady(registry, switches, config),
  };
}
// 新建会话的准入（路由、冷却等）通过。开关关着的家不加载适配器（全关零影响）。
function structuredLaunchReady(registry, switches, config) {
  const ready = {};
  for (const [family, kind] of Object.entries(registry.FAMILY_KIND)) {
    let ok = false;
    if (switches[family] === true && registry.STRUCTURED_AVAILABLE[family] === true) {
      try {
        const adapter = registry.adapterFor(kind);
        ok = !!adapter && !adapter.noop && registry.structuredEligibility(kind, {}, { switches, config: config || {} }).ok;
      } catch { ok = false; }
    }
    ready[family] = ok;
  }
  return ready;
}

function maskSecret(secret) {
  const value = String(secret || '');
  return value ? `***${value.slice(-4)}` : '';
}

function toMaskedConfig(config) {
  config = config ?? {};
  const notifications = normalizeNotificationConfig(config.notifications || {});
  const operations = normalizeOperationsConfig(config.operations || {});
  return {
    codeagentPrefixBranch: config.codeagentPrefixBranch !== false,
    sessionModelUnavailablePolicy: require('../../core/session-model-pin').unavailablePolicy(config.sessionModelUnavailablePolicy),
    proxy: config.proxy,
    claudeBackend: config.claudeBackend,
    claudeSubscriptionProfile: config.claudeSubscriptionProfile || 'default',
    claudeSubscriptionProfiles: config.claudeSubscriptionProfiles || [],
    claudeProfileIdentities: Object.fromEntries((config.claudeSubscriptionProfiles || []).map(p => {
      const profiles = require('../../core/claude-subscription-profiles');
      return [p.id, profiles.accountLabel(profiles.resolveProfile(config,p.id).home)];
    })),
    claudeApiKey: config.claudeApiKey ? '***' + config.claudeApiKey.slice(-4) : '',
    claudeApiKeySet: !!config.claudeApiKey,
    claudeApiBaseUrl: config.claudeApiBaseUrl,
    claudeApiModel: config.claudeApiModel,
    deepseekApiKey: config.deepseekApiKey ? '***' + config.deepseekApiKey.slice(-4) : '',
    deepseekApiKeySet: !!config.deepseekApiKey,
    // DeepSeek on Claude Code：上次选的接入方式和两条线各自是否有 Key（只给布尔与原因，不给 Key）。
    deepseekRoute: config.deepseekRoute || require('../../core/deepseek-claude-profile').DEFAULT_ROUTE,
    deepseekRoutes: require('../../core/deepseek-claude-profile').routeAvailability(config),
    codexBackend: config.codexBackend,
    codexSubscriptionProfile: config.codexSubscriptionProfile,
    codexSubscriptionProfiles: config.codexSubscriptionProfiles || [],
    antigravitySubscriptionProfile: config.antigravitySubscriptionProfile || 'default',
    antigravitySubscriptionProfiles: config.antigravitySubscriptionProfiles || [],
    antigravityProfileIdentities: {},
    // Display-only, read fresh from each profile's own auth.json. Kept out of the profile
    // objects themselves so the account form cannot round-trip it back into config.json.
    codexProfileIdentities: Object.fromEntries((config.codexSubscriptionProfiles || []).map(p => [p.id,
      require('../../core/account-center').codexAccountLabel(
        require('path').resolve(require('../../core/codex-usage-scope').expandHomePath(
          p.home || process.env.CODEX_HOME || require('path').join(require('os').homedir(), '.codex'),
          require('os').homedir())))])),
    codexApiKey: config.codexApiKey ? '***' + config.codexApiKey.slice(-4) : '',
    codexApiKeySet: !!config.codexApiKey,
    codexApiBaseUrl: config.codexApiBaseUrl,
    codexApiModel: config.codexApiModel,
    codexApiWireApi: config.codexApiWireApi || 'responses',
    // 新建会话面板要靠它决定预选哪个模型，不含敏感信息，原样透出。
    defaultModels: config.defaultModels || {},
    modelContextOverrides: require('../../core/unified-model-pool').normalizeContextOverrides(config.modelContextOverrides),
    launchDefaults: config.launchDefaults || {},
    codeagentRunMode: require('../../core/codeagent-run-mode').configuredRunMode(config.codeagentRunMode),
    codeagentRunModeExplicit: config.codeagentRunModeExplicit === true,
    codeagentCardEffort: config.liteParity?.effort !== false,
    cardRunModes: config.cardRunModes || {},
    // 群聊、组队 CodeAgent 成员的运行方式开关（card 默认 / pty 全局关停）：成员「详细配置」据此显示「跟随设置」的当前值。
    memberRunMode: require('../../core/codeagent-run-mode').normalizeMemberRunMode(config.memberRunMode),
    // 群聊成员卡片 / 结构化发版开关（{ dsh, claude }，只认严格 true）：成员「详细配置」据此显示 DSH 运行方式。
    groupChatCardMembers: require('../../core/card-run-mode').normalizeGroupChatSwitches(config.groupChatCardMembers),
    // 哪些种类在设置里显式写过 cardRunModes（没写过的群聊 DSH 默认跟随结构化开关）。
    ...(config.cardRunModesSet && typeof config.cardRunModesSet === 'object' ? { cardRunModesSet: config.cardRunModesSet } : {}),
    ...structuredPrimaryForm(config),
    agentContextWindows: require('../../core/agent-context-windows').normalized(config.agentContextWindows),
    notificationEnabled: notifications.enabled,
    notificationIncludePreview: notifications.includePreview,
    notificationNotifyGroupChats: notifications.notifyGroupChats,
    notificationConfigured: isUsableFeishuTarget(notifications.feishuTarget),
    feishuTarget: notifications.feishuTarget,
    feishuTargetSet: isUsableFeishuTarget(notifications.feishuTarget),
    aliyunMonitorEnabled: operations.aliyunMonitor.enabled,
    aliyunMonitorLabel: operations.aliyunMonitor.label,
    aliyunHealthUrl: operations.aliyunMonitor.healthUrl,
    aliyunMetricsUrl: operations.aliyunMonitor.metricsUrl,
    aliyunBearerToken: maskSecret(operations.aliyunMonitor.bearerToken),
    aliyunBearerTokenSet: !!operations.aliyunMonitor.bearerToken,
    teamMemberPermissionMode: config.team?.memberPermissionMode === 'safe' ? 'safe' : 'open',
  };
}

function toEditableConfig(config) {
  config = config ?? {};
  const notifications = normalizeNotificationConfig(config.notifications || {});
  const operations = normalizeOperationsConfig(config.operations || {});
  return {
    codeagentPrefixBranch: config.codeagentPrefixBranch !== false,
    sessionModelUnavailablePolicy: require('../../core/session-model-pin').unavailablePolicy(config.sessionModelUnavailablePolicy),
    proxy: config.proxy,
    claudeBackend: config.claudeBackend,
    claudeApiKey: config.claudeApiKey || '',
    claudeApiBaseUrl: config.claudeApiBaseUrl,
    claudeApiModel: config.claudeApiModel,
    deepseekApiKey: config.deepseekApiKey || '',
    codexBackend: config.codexBackend,
    codexSubscriptionProfile: config.codexSubscriptionProfile,
    codexSubscriptionProfiles: config.codexSubscriptionProfiles || [],
    antigravitySubscriptionProfile: config.antigravitySubscriptionProfile || 'default',
    antigravitySubscriptionProfiles: config.antigravitySubscriptionProfiles || [],
    antigravityProfileIdentities: {},
    // Display-only, read fresh from each profile's own auth.json. Kept out of the profile
    // objects themselves so the account form cannot round-trip it back into config.json.
    codexProfileIdentities: Object.fromEntries((config.codexSubscriptionProfiles || []).map(p => [p.id,
      require('../../core/account-center').codexAccountLabel(
        require('path').resolve(require('../../core/codex-usage-scope').expandHomePath(
          p.home || process.env.CODEX_HOME || require('path').join(require('os').homedir(), '.codex'),
          require('os').homedir())))])),
    codexApiKey: config.codexApiKey || '',
    codexApiBaseUrl: config.codexApiBaseUrl,
    codexApiModel: config.codexApiModel,
    uiToolFoldThreshold: Number.isFinite(config.uiToolFoldThreshold) ? config.uiToolFoldThreshold : 15,
    uiCodeFoldThreshold: Number.isFinite(config.uiCodeFoldThreshold) ? config.uiCodeFoldThreshold : 30,
    cardFontSize: normalizeCardFontSize(config.cardFontSize),
    cardFontFamily: normalizeCardFontFamily(config.cardFontFamily),
    cardOpenAt: require('../../core/card-display-config').normalizeCardOpenAt(config.cardOpenAt),
    cardSelectionAsk: require('../../core/card-display-config').normalizeCardSelectionAsk(config.cardSelectionAsk),
    notificationEnabled: notifications.enabled,
    notificationIncludePreview: notifications.includePreview,
    notificationNotifyGroupChats: notifications.notifyGroupChats,
    notificationConfigured: isUsableFeishuTarget(notifications.feishuTarget),
    feishuTarget: notifications.feishuTarget,
    feishuCliPath: notifications.feishuCliPath,
    aliyunMonitorEnabled: operations.aliyunMonitor.enabled,
    aliyunMonitorLabel: operations.aliyunMonitor.label,
    aliyunHealthUrl: operations.aliyunMonitor.healthUrl,
    aliyunMetricsUrl: operations.aliyunMonitor.metricsUrl,
    aliyunBearerToken: operations.aliyunMonitor.bearerToken,
    operationsRestoreRoot: operations.restoreRoot,
    teamAutoApproveLeads: config.team?.autoApproveLeads !== false,
    teamMemberPermissionMode: config.team?.memberPermissionMode === 'safe' ? 'safe' : 'open',
    ...structuredPrimaryForm(config),
    agentContextWindows: require('../../core/agent-context-windows').normalized(config.agentContextWindows),
    modelContextOverrides: require('../../core/unified-model-pool').normalizeContextOverrides(config.modelContextOverrides),
    ...workspaceRootForm(config),
    ...workFileRootForm(config),
  };
}

// 「新建会话默认工作目录」表单字段：设置值、环境变量（只读，优先）、当前实际生效的目录。
function workFileRootForm(config = {}) {
  return { workFileRoot: config.workFileRoot || '', workFileRootActive: require('../../core/work-file-root').current(),
    workFileRootInvalid: require('../../core/work-file-root').configuredRootError(),
    workFileRootState: require('../../core/work-file-root').stateForChild(),
    workFileOriginalDirs: originalWorkDirectories(config) };
}
function originalWorkDirectories(config = {}) {
  const path = require('path'), os = require('os');
  const data = require('../../core/data-dir').getHubDataDir();
  let assistant = path.join(data, 'company-assistant');
  try {
    const s = JSON.parse(fs.readFileSync(path.join(assistant, 'settings.json'), 'utf8'));
    assistant = s.dataRootActive || s.dataRoot || assistant;
  } catch {}
  return [...new Set([path.join(os.homedir(), 'Workspaces'), config.defaultWorkspaceRoot,
    process.env.AI_HUB_WORKSPACE_ROOT, path.join(assistant, 'workspace'), path.join(assistant, 'ppt-workspace'),
    path.join(assistant, 'meeting-room'), path.join(data, 'company-forum', 'workspace'),
    path.join(data, 'workspaces'), path.join(os.homedir(), 'AI-Artifacts'),
    require('../../core/storage-roots').workspaceRoot({ fallback: 'C:/Work' }),
    require('../../core/storage-roots').workspaceRoot({ fallback: 'D:/AIWork' }),
    config.workFileRoot, require('../../core/work-file-root').current(),
    ...require('../../core/work-file-root').previousDirectories('assistant-workspace', null).map(p => path.dirname(p)),
  ].filter(p => typeof p === 'string' && p.trim() && path.isAbsolute(p)))];
}
function workspaceRootForm(config = {}) {
  const storageRoots = require('../../core/storage-roots.js');
  const envRoot = String(process.env.AI_HUB_WORKSPACE_ROOT || '').trim();
  let effective = '';
  try { effective = new (require('../../core/workspace-service.js').WorkspaceService)().getWorkspaceRoot(); } catch {}
  return {
    defaultWorkspaceRoot: config.defaultWorkspaceRoot || '',
    workspaceRootEnv: envRoot,
    workspaceRootEffective: effective || storageRoots.sessionWorkspaceRoot() || '',
    // 启动时设置里的目录不存在或不合法、已当没设（main.js），设置页据此提示。
    workspaceRootInvalid: storageRoots.configuredWorkspaceRootError() || '',
  };
}

// 默认工作目录不能落在 Hub 自己的程序目录、数据目录里（含生产与社区版默认数据目录）。
function hubProtectedDirs() {
  const path = require('path');
  const os = require('os');
  const dirs = [path.resolve(__dirname, '..', '..'), path.dirname(process.execPath),
    path.join(os.homedir(), '.claude-session-hub'), path.join(os.homedir(), '.ai-hub-community')];
  try { dirs.push(require('../../core/data-dir.js').getHubDataDir()); } catch {}
  return dirs.filter(Boolean);
}

// 启动时重新校验设置里的根（main.js）：不存在、或落在不允许的位置，就当没设。
function defaultRootCheckOptions() {
  return { home: require('os').homedir(), protectedDirs: hubProtectedDirs() };
}

function startupDefaultWorkspaceRoot(value) {
  return require('../../core/storage-roots.js').setConfiguredWorkspaceRoot(value, { ...defaultRootCheckOptions(), requireExisting: true });
}

// 保存设置时默认工作目录这一项要不要校验、建目录（见 save-hub-config）。返回去掉控制字段后的 config 与 validate。
function workspaceRootSavePlan(newConfig = {}, existing = {}) {
  const { recreateDefaultWorkspaceRoot, ...config } = newConfig || {};
  if (!Object.prototype.hasOwnProperty.call(config, 'defaultWorkspaceRoot')) return { config, validate: false };
  const changed = String(config.defaultWorkspaceRoot || '').trim() !== String(existing?.workspace?.default_root || '').trim();
  if (changed || recreateDefaultWorkspaceRoot === true) return { config, validate: true };
  const { defaultWorkspaceRoot: _unchanged, ...rest } = config;
  return { config: rest, validate: false };
}

// 空值 = 恢复默认；非空必须是绝对路径、不能是盘根/主目录/Hub 目录，不存在就建（建不了说明路径不能用）。
// 新建的或空的目录顺手放 .aiwork-root 标记：这是专门给新会话用的工作根，直接平铺；
// 已有内容又没标记的（可能是 C:\Workspace 这类组织根）不补，仍走原来的组织根守卫。
function validateDefaultWorkspaceRoot(value, checkOpts = defaultRootCheckOptions()) {
  const raw = String(value || '').trim();
  if (!raw) return { ok: true, value: '' };
  const path = require('path');
  const reason = require('../../core/storage-roots.js').defaultRootRejectReason(raw, checkOpts);
  if (reason) return { ok: false, message: reason };
  let flat = false;
  try {
    const existed = fs.existsSync(raw);
    fs.mkdirSync(raw, { recursive: true });
    if (!fs.statSync(raw).isDirectory()) return { ok: false, message: '这个路径是文件，不是文件夹' };
    // 是否新建或空目录要在试写前判断：试写文件万一删不掉，也不能让它把目录变「非空」而漏写工作根标记。
    const fresh = !existed || fs.readdirSync(raw).length === 0;
    // 建得出来不等于写得进去（只读盘、没权限的文件夹）：先试写一次，写不进就当场说明，不存一个之后会话都开不起来的目录（RSI r1-a）。
    const probe = path.join(raw, `.hub-write-check-${require('crypto').randomUUID()}`);
    try { fs.writeFileSync(probe, '', { flag: 'wx' }); } catch (error) {
      // 刚为这次保存建出来的空目录顺手删掉，不留一个用不了的空文件夹。
      if (!existed) try { fs.rmdirSync(raw); } catch { /* 删不掉就留着 */ }
      return { ok: false, message: `这个文件夹写不进去（${error && error.code || '没有写入权限'}），请换一个有写入权限的文件夹` };
    }
    try { fs.unlinkSync(probe); } catch { /* 试写文件删不掉不影响使用 */ }
    const { WORK_ROOT_MARKER } = require('../../core/workspace-service.js');
    const marker = path.join(raw, WORK_ROOT_MARKER);
    if (fresh) fs.writeFileSync(marker, '');
    flat = fs.existsSync(marker);
  } catch (error) {
    return { ok: false, message: `建不了这个文件夹：${error && error.code || error && error.message || '未知原因'}` };
  }
  return { ok: true, value: path.resolve(raw), flat };
}

const NOTIFICATION_UPDATE_FIELDS = [
  'notificationEnabled',
  'notificationIncludePreview',
  'notificationNotifyGroupChats',
  'feishuTarget',
  'feishuCliPath',
];

const OPERATIONS_UPDATE_FIELDS = [
  'aliyunMonitorEnabled',
  'aliyunMonitorLabel',
  'aliyunHealthUrl',
  'aliyunMetricsUrl',
  'aliyunBearerToken',
  'operationsRestoreRoot',
];

function buildNotificationJsonUpdate(existingNotifications, newConfig, hasOwn) {
  const previous = normalizeNotificationConfig(existingNotifications || {}, {});
  const candidate = normalizeNotificationConfig({
    enabled: hasOwn('notificationEnabled') ? newConfig.notificationEnabled : previous.enabled,
    includePreview: hasOwn('notificationIncludePreview')
      ? newConfig.notificationIncludePreview
      : previous.includePreview,
    notifyGroupChats: hasOwn('notificationNotifyGroupChats')
      ? newConfig.notificationNotifyGroupChats
      : previous.notifyGroupChats,
    feishuTarget: hasOwn('feishuTarget')
      ? newConfig.feishuTarget
      : previous.feishuTarget,
    feishuCliPath: hasOwn('feishuCliPath')
      ? newConfig.feishuCliPath
      : previous.feishuCliPath,
  }, {});

  const existingFeishu = existingNotifications?.feishu && typeof existingNotifications.feishu === 'object'
    ? existingNotifications.feishu
    : {};
  const updated = {
    ...(existingNotifications || {}),
    enabled: candidate.enabled,
    provider: 'feishu-cli',
    include_preview: candidate.includePreview,
    preview_chars: candidate.previewChars,
    notify_group_chats: candidate.notifyGroupChats,
    feishu: {
      ...existingFeishu,
      target: candidate.feishuTarget || undefined,
      ...(hasOwn('feishuCliPath') ? { cli_path: candidate.feishuCliPath || undefined } : {}),
    },
  };
  // 旧版曾按窗口焦点/系统空闲/任务耗时自动过滤。连接设置变更时清理这些
  // 遗留字段；是否推送已经由 session / meeting 自己的开关决定。
  delete updated.mode;
  delete updated.idle_seconds;
  delete updated.min_duration_seconds;
  delete updated.serverchan;
  if (!updated.feishu.target) delete updated.feishu.target;
  if (!updated.feishu.cli_path) delete updated.feishu.cli_path;
  return updated;
}

function completionNotificationState(config = getConfig()) {
  const notifications = normalizeNotificationConfig(config.notifications || {});
  return {
    enabled: notifications.enabled,
    configured: isUsableFeishuTarget(notifications.feishuTarget),
  };
}

function buildConfigJsonUpdate(existing, newConfig) {
  // 2026-06-14 修复部分提交数据丢失：config-modal 全量提交始终带全部字段。旧逻辑对每个 provider 字段无条件
  //   `newConfig.X || default/undefined`，使部分提交把未提交的 deepseek
  //   api_key、各 base_url/model、proxy、packy cookie 全部重置/抹掉。
  //   修法：仅当 newConfig 显式带了该字段(hasOwnProperty)才用其值，否则保留 existing。
  //   全量提交所有 key 都在 → 行为与旧版完全一致(零回归)；部分提交其余字段原样保留。
  const H = (k) => Object.prototype.hasOwnProperty.call(newConfig, k);
  const hasNotificationUpdate = NOTIFICATION_UPDATE_FIELDS.some(H);
  const hasOperationsUpdate = OPERATIONS_UPDATE_FIELDS.some(H);
  const merged = {
    ...existing,
    ...(H('sessionModelUnavailablePolicy') ? { experiments: {
      ...(existing.experiments || {}),
      sessionModelUnavailablePolicy: require('../../core/session-model-pin').unavailablePolicy(newConfig.sessionModelUnavailablePolicy),
    } } : {}),
    proxy: { http: H('proxy') ? (newConfig.proxy || DEFAULTS.proxy) : (existing.proxy?.http || DEFAULTS.proxy) },
    providers: {
      ...(existing.providers || {}),
      claude: {
        ...(existing.providers?.claude || {}),
        backend: H('claudeBackend')
          ? (newConfig.claudeBackend === 'api' ? 'api' : DEFAULTS.claude_backend)
          : (existing.providers?.claude?.backend || DEFAULTS.claude_backend),
        api_key: H('claudeApiKey')
          ? (newConfig.claudeApiKey || undefined)
          : existing.providers?.claude?.api_key,
        base_url: H('claudeApiBaseUrl')
          ? (newConfig.claudeApiBaseUrl || DEFAULTS.claude_api_base_url)
          : (existing.providers?.claude?.base_url || DEFAULTS.claude_api_base_url),
        model: H('claudeApiModel')
          ? (newConfig.claudeApiModel || DEFAULTS.claude_api_model)
          : (existing.providers?.claude?.model || DEFAULTS.claude_api_model),
      },
      deepseek: {
        ...(existing.providers?.deepseek || {}),
        api_key: H('deepseekApiKey') ? (newConfig.deepseekApiKey || undefined) : existing.providers?.deepseek?.api_key,
      },
      antigravity: {
        ...existing.providers?.antigravity,
        subscription_profile: H('antigravitySubscriptionProfile') ? newConfig.antigravitySubscriptionProfile : (existing.providers?.antigravity?.subscription_profile || 'default'),
        subscription_profiles: H('antigravitySubscriptionProfiles')
          ? require('../../core/antigravity-subscription-profiles').normalizeProfiles(newConfig.antigravitySubscriptionProfiles)
          : existing.providers?.antigravity?.subscription_profiles,
      },
      codex: (() => {
        return {
          ...(existing.providers?.codex || {}),
          backend: H('codexBackend')
            ? (newConfig.codexBackend === 'api' ? 'api' : DEFAULTS.codex_backend)
            : (existing.providers?.codex?.backend || DEFAULTS.codex_backend),
          subscription_profile: H('codexSubscriptionProfile')
            ? (newConfig.codexSubscriptionProfile || DEFAULTS.codex_subscription_profile)
            : (existing.providers?.codex?.subscription_profile || DEFAULTS.codex_subscription_profile),
          subscription_profiles: H('codexSubscriptionProfiles')
            ? (Array.isArray(newConfig.codexSubscriptionProfiles) ? newConfig.codexSubscriptionProfiles : undefined)
            : existing.providers?.codex?.subscription_profiles,
          api_key: H('codexApiKey')
            ? (newConfig.codexApiKey || undefined)
            : existing.providers?.codex?.api_key,
          base_url: H('codexApiBaseUrl')
            ? (newConfig.codexApiBaseUrl || DEFAULTS.codex_api_base_url)
            : (existing.providers?.codex?.base_url || DEFAULTS.codex_api_base_url),
          model: H('codexApiModel')
            ? (newConfig.codexApiModel || DEFAULTS.codex_api_model)
            : (existing.providers?.codex?.model || DEFAULTS.codex_api_model),
          provider: existing.providers?.codex?.provider || DEFAULTS.codex_api_provider,
        };
      })(),
    },
    ui: {
      ...(existing.ui || {}),
      card_font_size: H('cardFontSize')
        ? normalizeCardFontSize(newConfig.cardFontSize)
        : normalizeCardFontSize(existing.ui?.card_font_size),
      card_font_family: H('cardFontFamily')
        ? normalizeCardFontFamily(newConfig.cardFontFamily)
        : normalizeCardFontFamily(existing.ui?.card_font_family),
      card_open_at: require('../../core/card-display-config').normalizeCardOpenAt(
        H('cardOpenAt') ? newConfig.cardOpenAt : existing.ui?.card_open_at),
      card_selection_ask: require('../../core/card-display-config').normalizeCardSelectionAsk(
        H('cardSelectionAsk') ? newConfig.cardSelectionAsk : existing.ui?.card_selection_ask),
    },
    ...(hasNotificationUpdate ? {
      notifications: buildNotificationJsonUpdate(existing.notifications, newConfig, H),
    } : {}),
    ...(hasOperationsUpdate ? {
      operations: serializeOperationsConfig(existing.operations, {
        aliyunMonitor: {
          ...(H('aliyunMonitorEnabled') ? { enabled: newConfig.aliyunMonitorEnabled === true } : {}),
          ...(H('aliyunMonitorLabel') ? { label: newConfig.aliyunMonitorLabel } : {}),
          ...(H('aliyunHealthUrl') ? { healthUrl: newConfig.aliyunHealthUrl } : {}),
          ...(H('aliyunMetricsUrl') ? { metricsUrl: newConfig.aliyunMetricsUrl } : {}),
          ...(H('aliyunBearerToken') ? { bearerToken: newConfig.aliyunBearerToken } : {}),
        },
        ...(H('operationsRestoreRoot') ? { restoreRoot: newConfig.operationsRestoreRoot } : {}),
      }),
    } : {}),
    ...(H('defaultWorkspaceRoot') ? {
      workspace: (() => {
        const base = existing.workspace && typeof existing.workspace === 'object' && !Array.isArray(existing.workspace) ? { ...existing.workspace } : {};
        const value = String(newConfig.defaultWorkspaceRoot || '').trim();
        if (value) base.default_root = value; else delete base.default_root;
        return base;
      })(),
    } : {}),
    ...(H('workFileRoot') ? {
      work_files: (() => {
        const base = { ...existing.work_files }, old = base.root;
        base.root = String(newConfig.workFileRoot || '').trim();
        base.history = [...new Set([...(Array.isArray(base.history) ? base.history : []), old].filter(r => typeof r === 'string' && r && r !== base.root))];
        return base;
      })(),
    } : {}),
    // 只盖这次提交的几家（设置页只提交可勾的），其余保留原值；非 true 一律 false。
    ...(H('structuredPrimaryByKind') ? {
      runtime: (() => {
        const registry = require('../../core/channel/registry');
        const base = existing.runtime && typeof existing.runtime === 'object' && !Array.isArray(existing.runtime) ? existing.runtime : {};
        const submitted = newConfig.structuredPrimaryByKind && typeof newConfig.structuredPrimaryByKind === 'object' ? newConfig.structuredPrimaryByKind : {};
        const picked = Object.fromEntries(registry.FAMILIES.filter(f => Object.prototype.hasOwnProperty.call(submitted, f)).map(f => [f, submitted[f] === true]));
        // 只写这次提交的几家：没提交、也没存过的家继续跟随 STRUCTURED_DEFAULTS（手动关掉的 false 原样保留）。
        // 只改与当前生效值不同的家（用户这次真正改动的），并记下默认值版本；旧版冻结的整表不带进来。
        const saved = registry.savedStructuredSwitches(base.structuredPrimaryByKind);
        const effective = registry.normalizeStructuredSwitches(base.structuredPrimaryByKind);
        const changed = Object.fromEntries(Object.entries(picked).filter(([f, v]) => effective[f] !== v || typeof saved[f] === 'boolean'));
        return { ...base, structuredPrimaryByKind: { ...saved, ...changed, defaultsRev: registry.STRUCTURED_DEFAULTS_REV } };
      })(),
    } : {}),
    ...((H('teamAutoApproveLeads') || H('teamMemberPermissionMode')) ? {
      team: {
        ...(existing.team && typeof existing.team === 'object' && !Array.isArray(existing.team) ? existing.team : {}),
        ...(H('teamAutoApproveLeads') ? { autoApproveLeads: newConfig.teamAutoApproveLeads !== false } : {}),
        ...(H('teamMemberPermissionMode') ? { memberPermissionMode: newConfig.teamMemberPermissionMode === 'safe' ? 'safe' : 'open' } : {}),
      },
    } : {}),
  };

  if (H('agentContextWindows')) {
    const windows = require('../../core/agent-context-windows').merge(merged.runtime?.agentContextWindows, newConfig.agentContextWindows);
    merged.runtime = { ...merged.runtime };
    if (Object.keys(windows).length) merged.runtime.agentContextWindows = windows;
    else delete merged.runtime.agentContextWindows;
  }
  if (H('modelContextOverrides')) {
    const overrides = require('../../core/unified-model-pool').mergeContextOverridesPatch(
      merged.models?.contextOverrides,
      newConfig.modelContextOverrides
    );
    merged.models = { ...(merged.models && typeof merged.models === 'object' && !Array.isArray(merged.models) ? merged.models : {}) };
    if (Object.keys(overrides).length) merged.models.contextOverrides = overrides;
    else delete merged.models.contextOverrides;
    if (!Object.keys(merged.models).length) delete merged.models;
  }
  if (require('../../core/company-api-config').isCompany()) {
    // This form only owns general UI settings in the company edition. API
    // overrides have their own IPC; hidden legacy fields must not add defaults.
    for (const kind of ['claude', 'codex']) merged.providers[kind] = { ...existing.providers?.[kind] };
  }
  if (!merged.providers.claude.api_key) delete merged.providers.claude.api_key;
  if (!merged.providers.claude.base_url) delete merged.providers.claude.base_url;
  if (!merged.providers.deepseek.api_key) delete merged.providers.deepseek.api_key;
  if (!merged.providers.codex.api_key) delete merged.providers.codex.api_key;

  return merged;
}

function registerConfigIpc(ipcMain, deps) {
  const featureAgents = require('../../core/feature-agent-choice');
  const featureDataDir = () => require('../../core/data-dir').getHubDataDir();
  ipcMain.handle('feature-agents:get', () => featureAgents.state(featureDataDir()));
  ipcMain.handle('feature-agents:set', (_event, request = {}) => {
    try {
      // 设置页按下拉的值传 ui（公司版外壳 + 模型来源，core/feature-agent-choice.js choiceFromUi）；分身页等仍可直接传 choice。
      if (request.ui) featureAgents.setFromUi(featureDataDir(), request.feature, request.ui);
      else featureAgents.set(featureDataDir(), request.feature, request.choice || null);
      deps.sendToRenderer?.('feature-agents:changed', { feature: request.feature });
      // 选上或撤下部门 API key 时，本机反代按新设置起停（main.js isEnabled）。
      void deps.companyProxyService?.syncWithConfig?.()?.catch?.(() => {});
      return featureAgents.state(featureDataDir());
    } catch (error) { return { ok: false, error: error.message }; }
  });
  // 接口方式自动降级的一行提示：转给界面（「已改用 X，原因 Y」+「改回」）；改回 = 清掉降级记忆，下次从默认档起。
  const featureRuntime = require('../../core/feature-runtime');
  featureRuntime.onNotice(note => deps.sendToRenderer?.('feature-runtime:notice', note));
  // 预热：打开接口化功能的页面或面板时，后台拉起本机模型代理并等模型目录（只在这一行会走接口时）。
  ipcMain.handle('feature-runtime:warm', (_event, request = {}) => {
    try { return featureRuntime.warm(String(request.feature || ''), { dataDir: featureDataDir() }); } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('feature-runtime:revert', (_event, request = {}) => {
    try { featureRuntime.revert(String(request.feature || '')); return { ok: true }; } catch (error) { return { ok: false, error: error.message }; }
  });
  // 「方式」：接口 / 卡片 / 终端 / 一问一答（core/feature-runtime），空 = 自动。
  ipcMain.handle('feature-agents:set-mode', (_event, request = {}) => {
    try {
      const res = featureAgents.setMode(featureDataDir(), request.feature, request.mode || '');
      deps.sendToRenderer?.('feature-agents:changed', { feature: request.feature });
      return res;
    } catch (error) { return { ok: false, error: error.message }; }
  });
  // 一键预设：8 项会话类功能一键切 CodeAgent-Lite（省内存）或把 Lite 还原为默认（core/feature-agent-choice.js applyPreset）。
  ipcMain.handle('feature-agents:preset', (_event, request = {}) => {
    try {
      const res = featureAgents.applyPreset(featureDataDir(), request.preset);
      deps.sendToRenderer?.('feature-agents:changed', { preset: request.preset });
      void deps.companyProxyService?.syncWithConfig?.()?.catch?.(() => {});
      return { ...res.state, changed: res.changed, skipped: res.skipped };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  // 手填网关模型：先做一次轻量连通检测（一句话试跑），通了才记下并选用；不通返回一行原因（网关口径）。
  ipcMain.handle('feature-agents:custom-model', async (_event, request = {}) => {
    try {
      const dir = featureDataDir(), feature = request.feature || 'assistant';
      // 问问 Hub / PPT 库地图 / 进展卡摘要选 CodeAgent 时手填模型：按真实单次执行试跑一句，通了才选用（core/feature-agent-choice.js，R53）。
      if (request.backend === 'codeagent') {
        const r = await featureAgents.customCodeAgentModel(dir, feature, request.model);
        if (!r.ok) return { ok: false, code: r.code, error: r.error };
        deps.sendToRenderer?.('feature-agents:changed', { feature, checked: true });
        return { ...featureAgents.state(dir), checked: { model: r.model, firstMs: r.firstMs || null, already: !!r.already } };
      }
      // 走接口的行手填部门 key 的模型：试跑通过就记成这一行的接口模型，不动后端选择。
      const iface = request.backend === 'interface';
      // 先挡住：功能不支持部门 key、或还没存 key 时不试跑、不往网关配置里记手填模型。
      if (!iface && !featureAgents.FEATURES.find(f => f.id === feature)?.kinds.includes(featureAgents.GATEWAY)) return { ok: false, error: '这个功能不支持部门 API key（网关）' };
      const available = iface ? { available: require('../../core/api-gateway').configured(dir), reason: '还没添加部门 API key' } : require('../../core/assistant-gateway-route').availability(dir);
      if (!available.available) return { ok: false, error: available.reason, actions: ['gateway-settings'] };
      const r = await require('../../core/api-gateway').addCustomModel(dir, request.model, { safeStorage: require('electron').safeStorage });
      if (!r.ok) return { ok: false, code: r.code, error: r.message, actions: r.actions || [] };
      // 先记下选型（反代据此决定要不要常驻），再把新模型表交给本机反代；反代没收到时不吞：照样选用（已测通），但告诉用户要重启 Hub 才生效。
      if (iface) featureAgents.setInterface(dir, feature, `src:gateway:${r.model}`);
      else featureAgents.set(dir, feature, { kind: featureAgents.GATEWAY, model: r.model });
      const applied = await Promise.resolve(deps.companyProxyService?.applyGatewayChange?.()).catch(() => ({ gatewayStale: true }));
      deps.sendToRenderer?.('feature-agents:changed', { feature, checked: true });
      return { ...featureAgents.state(dir), checked: { model: r.model, firstMs: r.firstMs || null, already: !!r.already },
        ...(applied?.gatewayStale ? { warning: '已连通，但本机反代的模型表没刷新，重启 Hub 后生效' } : {}) };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  const {
    attachCodexUsageScope,
    clearCodexJsonlCache,
    clearSessionManagerConfigCache,
    currentCodexUsageScope,
    getCompletionNotificationHealth,
    scanAgentSessions,
    sendToRenderer,
    sessionManager,
    meetingManager,
    testCompletionNotification,
    ensureLaunchAuth,
    listSessionsForAccounts = () => [],
    prepareClaudeAccountDir = () => {},
    companyProxyService = null,
    prepareNewClaudeAccount = async () => ({}),
    requireClaudeExit = () => false,
  } = deps;

  const companyApi = require('../../core/company-api-config');
  if (companyApi.isCompany()) {
    // 后端配置变了（部门 API key、自有 API、公司模型、共享模型）：先让后端清单的缓存失效（会议 status 等据此立即重列，
    // core/feature-agent-choice.js bumpBackends），再通知界面刷新。
    const backendsChanged = payload => { require('../../core/feature-agent-choice').bumpBackends(); sendToRenderer('company-api:changed', payload); };
    const proxyStatus = () => deps.lanPoolService?.clientProxyStatus() || companyProxyService?.status() || null;
    if (deps.lanPoolService) require('./lan-pool-handlers').registerLanPoolIpc(ipcMain, {
      service: deps.lanPoolService, readConfig: readConfigJsonForUpdate, saveConfig,
      clearConfig: clearSessionManagerConfigCache, proxyService: companyProxyService,
      changed: () => backendsChanged({}),
    });
    ipcMain.handle('company-api:get', () => {
      // 老用户升级后不进设置页、直接开启动中心：也要先把老配置合成成命名 API 源（R2），启动中心才看得到它们。
      try { require('../../core/api-sources').migrate(require('../../core/data-dir').getHubDataDir(), { config: readConfigJsonForUpdate(), safeStorage: require('electron').safeStorage }); }
      catch { /* 合成失败不挡启动中心 */ }
      const raw = readConfigJsonForUpdate();
      let externalCli = null;
      try { externalCli = require('../../core/external-cli-proxy').publicStatus(require('../../core/data-dir').getHubDataDir()); } catch { externalCli = null; }
      const files = [raw.acp?.nodePath, raw.acp?.providers?.['deepseek-acp']?.entryPath];
      const dshRuntimeInstalled = files.every(file => {
        try { return !!file && require('path').isAbsolute(file) && fs.statSync(file).isFile(); } catch { return false; }
      });
      let dshCliReady = false;
      try { require('../../core/dsh-cli-profile').resolveDshCliRuntime(raw.acp?.providers?.['deepseek-acp'], process.env, { card: true }); dshCliReady = true; } catch { dshCliReady = false; }
      return { ok: true, providers: companyApi.settings(raw), dshRuntimeInstalled, dshCliReady,
        dshImportAvailable: require('../../core/dsh-import-route').available(raw) && !companyApi.gatewayView().keySet,
        proxy: proxyStatus(), gateway: companyApi.gatewayView(), externalCli };
    });
    ipcMain.handle('company-proxy:status', () => ({ ok: true, proxy: proxyStatus() }));
    ipcMain.handle('company-proxy:restart', async () => {
      if (deps.lanPoolService?.client()?.enabled) {
        await deps.lanPoolService.snapshot({ force: true }); return { ok: true, proxy: proxyStatus() };
      }
      if (!companyProxyService) return { ok: false, error: '反代服务不可用' };
      try { return { ok: true, proxy: await companyProxyService.restart() }; }
      catch (error) { return { ok: false, error: error.message, proxy: companyProxyService.status() }; }
    });
    ipcMain.handle('company-proxy:verify-model', (_event, request) =>
      require('./verify-source-model').verifySourceModel(request, companyProxyService, () => !!deps.lanPoolService?.client()?.enabled));
    ipcMain.handle('company-proxy:personal-models', async () => {
      if (deps.lanPoolService?.client()?.enabled) return { ok: false, code: 'shared' };
      if (!companyProxyService) return { ok: false, code: 'not_ready' };
      try {
        const { configDir } = require('../../core/codeagent-config').resolveCodeAgentConfig(process.env);
        if (!fs.existsSync(require('path').join(configDir, '.credentials.json'))) return { ok: false, code: 'login' };
        const status = await companyProxyService.ensureReady({ timeoutMs: 60000 });
        if (status?.state !== 'running') {
          const pending = status?.state === 'starting' || status?.code === 'INITIALIZING';
          return { ok: false, code: pending ? 'preparing' : 'not_ready' };
        }
        const r = await companyProxyService.request('/admin/personal-models', { method: 'POST', timeoutMs: 45000 });
        if (!r?.ok) return { ok: false, code: r?.code || 'failed' };
        const models = Array.isArray(r.models) ? r.models.filter(m => typeof m === 'string') : [];
        if (!models.length) return { ok: false, code: 'empty' };
        await companyProxyService.poll({ fresh: true });
        clearSessionManagerConfigCache();
        return { ok: true, models };
      } catch { return { ok: false, code: 'failed' }; }
    });
    ipcMain.handle('company-proxy:refresh-models', async () => {
      if (deps.lanPoolService?.client()?.enabled) return { ok: false, error: '共享模型的清单由主机那台电脑管理' };
      if (!companyProxyService) return { ok: false, error: '反代服务不可用' };
      // 成功后广播 company-api:changed：启动中心、会议、助理等已打开的页面按新目录重读（#2603）。
      try { const r = await companyProxyService.refreshModels(); if (r?.ok !== false) backendsChanged({ reason: 'models' }); return { ok: r?.ok !== false, error: r?.error, catalog: r?.modelCatalog || null, changed: !!r?.changed }; }
      catch (error) { return { ok: false, error: error.message }; }
    });
    ipcMain.handle('company-proxy:set-zone', async (_event, request = {}) => {
      if (deps.lanPoolService?.client()?.enabled) return { ok: false, error: '共享模型的区域由主机管理员设置', proxy: proxyStatus() };
      if (!companyProxyService) return { ok: false, error: '反代服务不可用' };
      try { return { ok: true, proxy: await companyProxyService.setZone(request.zone) }; }
      catch (error) { return { ok: false, error: error.message, proxy: companyProxyService.status() }; }
    });
    ipcMain.handle('company-proxy:external-cli', async (_event, request = {}) => {
      const dataDir = require('../../core/data-dir').getHubDataDir();
      const extCli = require('../../core/external-cli-proxy');
      try {
        if (request.enabled === false) {
          const disabled = extCli.disableExternalCli(dataDir);
          if (companyProxyService && !deps.lanPoolService?.client()?.enabled) void companyProxyService.syncWithConfig();
          return { ok: true, dshSkippedYaml: disabled?.dshSkippedYaml === true, externalCli: extCli.publicStatus(dataDir), proxy: proxyStatus() };
        }
        if (deps.lanPoolService?.client()?.enabled) {
          return { ok: false, error: '当前已连接团队共享主机，本机反代未运行', externalCli: extCli.publicStatus(dataDir), proxy: proxyStatus() };
        }
        if (!companyProxyService) {
          return { ok: false, error: '本机公司模型反代服务不可用', externalCli: extCli.publicStatus(dataDir), proxy: null };
        }
        const status = await companyProxyService.ensureReady({ timeoutMs: 45000 }).catch(error => ({ state: 'failed', message: error.message }));
        const liveEndpoint = companyProxyService.endpoint;
        if (status?.state !== 'running' || !liveEndpoint?.port || !liveEndpoint?.key) {
          return {
            ok: false,
            error: status?.message || '本机公司模型反代尚未就绪，未修改外部命令行配置',
            externalCli: extCli.publicStatus(dataDir),
            proxy: proxyStatus(),
          };
        }
        extCli.enableExternalCli(dataDir, {
          model: request.model,
          account: request.account,
          endpoint: liveEndpoint,
        });
        void companyProxyService.syncWithConfig();
        return { ok: true, externalCli: extCli.publicStatus(dataDir), proxy: proxyStatus() };
      } catch (error) {
        return { ok: false, error: error.message, externalCli: extCli.publicStatus(dataDir), proxy: proxyStatus() };
      }
    });
    ipcMain.handle('company-proxy:rotate-key', async () => {
      if (deps.lanPoolService?.client()?.enabled) return { ok: false, error: '当前已连接团队共享主机，本机反代未运行' };
      const dataDir = require('../../core/data-dir').getHubDataDir();
      const pm = require('../../core/company-model-proxy');
      const extCli = require('../../core/external-cli-proxy');
      try {
        pm.rotateEndpointKey(dataDir);
        clearSessionManagerConfigCache();
        let proxy = null;
        if (companyProxyService && (companyProxyService.child || extCli.isEnabled(dataDir) || companyApi.anyProxy(readConfigJsonForUpdate()))) {
          proxy = await companyProxyService.restart();
          if (extCli.isEnabled(dataDir) && companyProxyService.endpoint?.port && companyProxyService.endpoint?.key) {
            extCli.syncExternalCli(dataDir, { endpoint: companyProxyService.endpoint });
          }
        } else {
          proxy = proxyStatus();
        }
        return { ok: true, externalCli: extCli.publicStatus(dataDir), proxy };
      } catch (error) {
        return { ok: false, error: error.message, externalCli: extCli.publicStatus(dataDir), proxy: proxyStatus() };
      }
    });
    ipcMain.handle('company-proxy:external-snippet', async () => {
      if (deps.lanPoolService?.client()?.enabled) return { ok: false, error: '当前已连接团队共享主机，本机反代未运行' };
      const dataDir = require('../../core/data-dir').getHubDataDir();
      const extCli = require('../../core/external-cli-proxy');
      try {
        if (!companyProxyService) return { ok: false, error: '本机公司模型反代服务不可用' };
        const status = await companyProxyService.ensureReady({ timeoutMs: 45000 }).catch(error => ({ state: 'failed', message: error.message }));
        if (status?.state !== 'running') return { ok: false, error: status?.message || '本机公司模型反代尚未就绪' };
        return { ok: true, snippet: extCli.connectionSnippet(dataDir) };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    });
    ipcMain.handle('company-api:dsh-import', (_event, approved) => {
      try {
        const kind = 'deepseek-acp';
        require('../../core/company-ai-policy').assertKind(kind);
        const route = require('../../core/dsh-import-route');
        const raw = readConfigJsonForUpdate();
        const status = proxyStatus();
        const dsh = companyApi.settings(raw)[kind];
        if (!route.available(raw) || status?.shared || ['running','starting'].includes(status?.state)
            || companyApi.gatewayView().keySet || dsh.apiSources?.length || dsh.gatewayModels?.length) return { ok: false };
        if (!approved) return { ok: true, preview: route.preview() };
        const next = route.importSettings(raw, approved);
        saveConfig(next);
        clearSessionManagerConfigCache();
        backendsChanged({ kind });
        if (companyProxyService) void companyProxyService.syncWithConfig();
        return { ok: true };
      } catch { return { ok: false }; } // Do not echo YAML errors, which may contain credentials.
    });

    ipcMain.handle('company-api:save', (_event, request = {}) => {
      try {
        require('../../core/company-ai-policy').assertKind(request.kind);
        const next = companyApi.withSettings(readConfigJsonForUpdate(), request);
        saveConfig(next);
        clearSessionManagerConfigCache();
        backendsChanged({ kind: request.kind });
        // 选了或取消了「公司模型」：反代随之启动或停下（不等它就绪，状态在弹窗里刷新）。
        if (companyProxyService) void companyProxyService.syncWithConfig();
        if (request.backend === 'proxy' && request.model) {
          try {
            const dir = require('../../core/data-dir').getHubDataDir();
            const extCli = require('../../core/external-cli-proxy');
            if (extCli.isEnabled(dir)) extCli.syncExternalCli(dir, { model: request.model, endpoint: companyProxyService?.endpoint || null });
          } catch { /* 外部配置稍后随反代启动补同步 */ }
        }
        return { ok: true, providers: companyApi.settings(next), proxy: proxyStatus() };
      } catch (error) { return { ok: false, error: error.message }; }
    });

    // 自有接口「测试连接」（2026-11-20，群诉求：配了自有 API 还是不行、不知道哪里错）：请求一次 /models，
    // 不发对话、不耗额度；Key 留空时用已保存的那份。地址少了 /v1 时自动补上再试，并把补好的地址告诉界面。
    ipcMain.handle('company-api:probe', async (_event, request = {}) => {
      // 整条路径（补 /v1 → 选模型 → 按会话真实协议对话测试）在 main/ipc/company-api-probe.js，单测直接调它。
      try { return await require('./company-api-probe').probeOwnApi(request, { raw: readConfigJsonForUpdate() }); }
      catch (error) { return { ok: false, error: error.message }; }
    });

    // API 网关（部门 API key 用户，2026-11-19）：欢迎页「用 API key 开始」和设置里的「API 网关」共用这几个入口。
    // Key 只在主进程里经 safeStorage 加解密；返回给界面的只有「已保存」与否。
    const gateway = require('../../core/api-gateway');
    const gatewayDir = () => require('../../core/data-dir').getHubDataDir();
    const safe = () => require('electron').safeStorage;
    // 多个命名 API 源（R2，core/api-sources.js）：第一次用到时从老的 gateway.json 与各工具的自有接口无损合成一次。
    const apiSources = require('../../core/api-sources');
    const migrateSources = () => { try { apiSources.migrate(gatewayDir(), { config: readConfigJsonForUpdate(), safeStorage: safe() }); } catch { /* 合成失败不挡设置页，照常只显示默认源 */ } };
    // 源 id 不合法直接报错（core/api-gateway.js scope），不悄悄改去默认源。
    const sourceScope = id => gateway.scope(gatewayDir(), id == null || id === '' ? apiSources.DEFAULT_ID : String(id));
    const sourcesView = () => { try { return apiSources.list(gatewayDir()); } catch { return []; } };
    // claudeRoutes：每个模型 Claude 实际走哪条接口（没体检过、能力表按模型名临时建行时用，12-16 复核）。
    const claudeRoutes = () => { try { const view = gateway.read(gatewayDir()), route = gateway.claudeRouteOf(gatewayDir(), view); return Object.fromEntries([...new Set([...view.models, ...view.customModels])].map(id => [id, route(id)])); } catch { return {}; } };
    const gatewayPayload = () => ({ gateway: companyApi.gatewayView(), proxyGateway: proxyStatus()?.gateway || null, providers: companyApi.settings(readConfigJsonForUpdate()),
      claudeRoutes: claudeRoutes(), health: gateway.healthView(gatewayDir()), catalog: gateway.catalogSummary(gatewayDir()), sources: sourcesView() });
    // 某个源的详情（设置页右侧勾选面板用）：全部对话模型带体检结果、被隐藏的非对话模型、勾选。
    const sourcePayload = id => {
      let scope;
      try { scope = sourceScope(id); } catch { return { source: null, choices: [], health: null, catalog: null, sources: sourcesView() }; }
      const source = apiSources.get(gatewayDir(), gateway.sourceIdOf(scope));
      return { source, choices: source ? gateway.modelChoices(scope, { all: true }) : [], health: source ? gateway.healthView(scope) : null,
        catalog: source ? gateway.catalogSummary(scope) : null, sources: sourcesView() };
    };
    // 把指定的工具切到「API 网关」线路（首次使用时三种一起切，之后在设置里逐个改）。
    // DSH 配 deepseek 系模型最稳（2026-12-10 产品负责人拍板「免费模型推荐 DSH」）：网关默认模型不是 deepseek 系、表里又有时，DSH 单独选它。
    // explicit：用户在设置页明确选了模型——原样保留，不擅自换（审查 P1-2）。只在领免费 key、首次填 key 用网关默认时挑 deepseek 系。
    const modelForKind = (kind, model, explicit = false) => {
      if (explicit || kind !== 'deepseek-acp' || /deepseek/i.test(String(model || ''))) return model;
      let list = [];
      try { list = gateway.read(gatewayDir()).models || []; } catch { list = []; }
      return list.find(id => /deepseek/i.test(String(id))) || model;
    };
    const routeKindsToGateway = (kinds, model, explicit = false) => {
      let raw = readConfigJsonForUpdate();
      const switched = [];
      for (const kind of kinds) {
        try { require('../../core/company-ai-policy').assertKind(kind); } catch { continue; }
        raw = companyApi.withSettings(raw, { kind, backend: 'gateway', model: modelForKind(kind, model, explicit) });
        switched.push(kind);
      }
      if (switched.length) { saveConfig(raw); clearSessionManagerConfigCache(); backendsChanged({ kinds: switched }); }
      return switched;
    };
    ipcMain.handle('api-gateway:get', () => { migrateSources(); return { ok: true, ...gatewayPayload() }; });
    // 自动发现不读取文件内容。只有用户选择了具体来源，才生成短期、绑定当前窗口的预览。
    // 公司版：只有 DEEPSEEK_API_KEY 没写地址时按部门模型网关识别（12-20）。
    const detector = require('../../core/api-gateway-detect').createDetector({
      fallbackURL: require('../../core/distribution').target === 'company' ? require('../../core/api-gateway').DEFAULT_BASE_URL : '' });
    ipcMain.handle('api-gateway:detect', event => {
      try { return { ok: true, found: detector.detect(event) }; }
      catch { return { ok: false, found: [] }; }
    });
    ipcMain.handle('api-gateway:preview', (event, request = {}) => {
      try { return detector.preview(event, request.id); }
      catch { return { ok: false, error: '无法读取该配置。请改用手填或粘贴配置。' }; }
    });
    ipcMain.handle('api-gateway:discard', (event, request = {}) => detector.discard(event, request.ids));
    // 测速（一键体检）：逐个模型流式试跑一句，每测完一个推一次进度。同一个源同一时间只跑一轮，重复点直接等这一轮的结果。
    // 跑完把首字时间交给反代，首包等待上限随之自适应。
    // R2：只在用户点按钮时跑，且默认只测这个源已勾选的模型；保存 key、打开设置页都不再自动全量体检（对几十个模型连发请求会触发限流）。
    const healthRuns = new Map();
    const startHealthcheck = (sourceId = apiSources.DEFAULT_ID, { all = false, models } = {}) => {
      let scope;
      try { scope = sourceScope(sourceId); } catch (error) { return Promise.resolve({ ok: false, error: error.message, sources: sourcesView() }); }
      const id = gateway.sourceIdOf(scope);
      if (healthRuns.has(id)) return healthRuns.get(id);
      const run = (async () => {
        try {
          const r = await gateway.healthcheck(scope, { safeStorage: safe(), all, models, onProgress: row => sendToRenderer('api-gateway:health-progress', { ...row, sourceId: id }) });
          if (r.ok && companyProxyService) await companyProxyService.applyGatewayChange().catch(() => {});
          const { health, choices, catalog, ...rest } = r;
          return id === apiSources.DEFAULT_ID ? { ...rest, ...gatewayPayload() } : { ...rest, ...sourcePayload(id) };
        } catch (error) { return { ok: false, error: error.message, ...gatewayPayload() }; }
        finally { healthRuns.delete(id); require('../../core/feature-agent-choice').bumpBackends(); sendToRenderer('api-gateway:health-done', { sourceId: id }); }
      })();
      healthRuns.set(id, run);
      return run;
    };
    const verifier = require('../../core/gateway-verification').createVerifier(safe);
    ipcMain.handle('api-gateway:cancel', verifier.cancel);
    // 验证期间如用户已清除或更换来源，迟到的结果不能复活旧配置。
    const commitIfCurrent = (scope, fn) => {
      const snapshot = gateway.readRaw(scope);
      return (input, signal) => {
        const current = gateway.readRaw(scope);
        if (['baseURL', 'encryptedKey', 'checkedAt'].some(k => snapshot[k] !== current[k])) {
          return { ok: false, code: 'changed', message: '接口设置已变化，请刷新后再试。' };
        }
        if (input.verified.protocol === 'anthropic' && gateway.read(scope).protocol !== 'anthropic' &&
            (snapshot.encryptedKey || gateway.sourceIdOf(scope) === apiSources.DEFAULT_ID)) {
          return { ok: false, code: 'claude_only', message: '这个接口仅支持 Claude Code。请在连接管理里添加为独立来源，保留其他工具的现有线路。' };
        }
        return fn(input, signal);
      };
    };
    const saveGateway = async (request, apiKey, { origin, event } = {}) => {
      try {
        // 地址改了却没重新粘贴 Key：已保存的 Key 只发往原地址（和其他 API 源同一条规则）。
        const before = gateway.read(gatewayDir());
        if (!apiKey && before.keySet && request.baseURL && gateway.normalizeBaseUrl(request.baseURL) !== before.baseURL) {
          return { ok: false, code: 'key_needed', error: '网关地址改了：已保存的 key 只会发往原来的地址，请重新粘贴 key 再保存。', ...gatewayPayload() };
        }
        const dir = gatewayDir();
        const result = origin === FREE_ORIGIN
          ? await gateway.save(dir, { baseURL: request.baseURL, apiKey, model: request.model, origin, headerAuth: null }, { safeStorage: safe() })
          : await verifier.run(event, dir, { ...request, apiKey }, commitIfCurrent(dir,
            (input, signal) => gateway.save(dir, input, { safeStorage: safe(), signal })));
        if (!result.ok) return { ok: false, code: result.code, error: result.error || result.message, ...gatewayPayload() };
        const protocol = gateway.read(dir).protocol;
        const kinds = Array.isArray(request.useFor) ? request.useFor.filter(k => companyApi.KINDS.includes(k) && (protocol !== 'anthropic' || k === 'claude')) : [];
        const switched = kinds.length ? routeKindsToGateway(kinds, result.model, !!String(request.model || '').trim()) : [];
        if (companyProxyService) await companyProxyService.applyGatewayChange().catch(() => {});
        // 不再在保存后自动全量体检（R2）：手工接入只试选定的模型；要测速由用户点「测速已勾选模型」。
        // 网关模型表变了，启动中心等处要跟着刷新（审查 P2：useFor 为空时 routeKindsToGateway 不会广播）。
        if (!switched.length) backendsChanged({});
        return { ok: true, protocol, switched, healthRunning: healthRuns.has(apiSources.DEFAULT_ID), ...gatewayPayload() };
      } catch (error) { return { ok: false, error: error.message, ...gatewayPayload() }; }
    };
    ipcMain.handle('api-gateway:save', (_event, request = {}) => saveGateway(request, request.apiKey, { event: _event }));
    // 一键领取免费 key（2026-12-08）：无头 Edge 借 W3 登录态在网关上建 free 分组令牌（main/ascend-free-key.js），进度逐步推给界面。
    // 默认源还没有 key（含改过地址但没存 key）：一律写进默认源、地址回到公司默认网关，并按 useFor 切线路（与「用这个 key」、添加第一个源一致）；
    // 默认源已经存了别的 key：另存成「免费模型」源，原 key 和地址不动。
    // 整个过程（无头 Edge 领取 + 验证 + 写盘）同一时间只跑一趟：首页卡片和启动中心同时点，共用同一个结果，不会并发写 gateway.json。
    let claimInflight = null;
    // 一键领取的 key 落盘时带的来源标记：Token 页、启动中心、每日签到只认它判「免费来源」，不按同网关地址猜（审查 P0-1）。
    const FREE_ORIGIN = 'ascend-free';
    const claimFree = async (request) => {
      const free = require('../ascend-free-key');
      const progress = p => sendToRenderer('api-gateway:claim-progress', p);
      // 隔离 E2E 钩子（只在隔离测试实例里由 main.js 提供，生产为 null）：假领取 + 本机假网关，验证「登录并继续领取」真写盘。
      const hook = (typeof deps.freeClaimTestHook === 'function' && deps.freeClaimTestHook()) || null;
      const claimed = hook ? await hook.claim() : await free.claimFreeKey({ onStage: progress });
      if (!claimed.ok) {
        // 领取失败只记固定词和次数（D2 对话成功率，随心跳的诊断计数送出）。
        try { deps.recordDiag?.('freekey', 'fail'); } catch { /* 计数失败不影响 */ }
        return { ok: false, code: claimed.code, error: claimed.message, tookMs: claimed.tookMs, ...gatewayPayload() };
      }
      progress({ stage: 'saving', text: '已领到 key，正在验证并保存…', elapsedMs: claimed.tookMs });
      const extra = { claimed: true, checkin: claimed.checkin || null, tookMs: claimed.tookMs };
      try {
        const baseURL = hook ? hook.baseURL : gateway.DEFAULT_BASE_URL;
        const before = gateway.read(gatewayDir());
        if (!before.keySet) {
          const r = await saveGateway({ useFor: request.useFor, baseURL }, claimed.key, { origin: FREE_ORIGIN });
          return { ...r, ...extra, target: 'default' };
        }
        const sameHost = (() => { try { return new URL(before.baseURL).host === new URL(baseURL).host; } catch { return false; } })();
        if (sameHost && gateway.decryptKey(gatewayDir(), safe()) === claimed.key) {
          // 老数据（标记上线前领的）补上免费来源标记。
          if (before.origin !== FREE_ORIGIN) { try { apiSources.update(gatewayDir(), apiSources.DEFAULT_ID, { origin: FREE_ORIGIN }); } catch { /* 标记失败不影响使用 */ } }
          return { ok: true, ...extra, target: 'default', already: true, ...gatewayPayload() };
        }
        migrateSources();
        const existing = sourcesView().find(s => s && s.id !== apiSources.DEFAULT_ID && s.label === free.FREE_SOURCE_LABEL);
        const r = existing
          ? await gateway.save(sourceScope(existing.id), { baseURL, apiKey: claimed.key, label: free.FREE_SOURCE_LABEL, headerAuth: null, origin: FREE_ORIGIN }, { safeStorage: safe() })
          : await apiSources.add(gatewayDir(), { label: free.FREE_SOURCE_LABEL, baseURL, apiKey: claimed.key, origin: FREE_ORIGIN }, { safeStorage: safe() });
        if (!r.ok) return { ok: false, code: r.code, error: r.message, ...extra, ...gatewayPayload() };
        await sourcesChanged();
        return { ok: true, ...extra, target: 'source', sourceId: existing ? existing.id : r.id, ...gatewayPayload() };
      } catch (error) { return { ok: false, error: error.message, ...extra, ...gatewayPayload() }; }
    };
    const runClaim = (request) => {
      if (claimInflight) return claimInflight;
      claimInflight = claimFree(request || {}).then(r => {
        // 领到 key：让每日自动签到重新判断要不要挂定时器（之前没在用网关时它什么都不挂，怠速零开销）。
        // 顺手签到的结果直接入账（不再另起一趟浏览器去签，首日金额也记得住，审查 R2 P1-B）。
        if (r && r.ok) { try { require('../../core/token-free-source').recordClaimCheckin(r.checkin || null); } catch { /* 没有自动签到 */ } }
        return r;
      }).finally(() => { claimInflight = null; });
      return claimInflight;
    };
    ipcMain.handle('api-gateway:claim-free', (_event, request = {}) => runClaim(request));
    // 登录 w3 并继续领取（2026-12-09，新手兜底链设计稿 B v2 §4）：一道题与首页「先连上 AI」卡片共用。
    // 包的是完整 claimFree（验证、写 gateway.json、切线路、进度、防重），不是只领 key 的 claimFreeKey；
    // forceLogin：门户之前确认过也真正拉起登录（防「门户 ok 但领 key 仍要登录」死循环）；userInitiated：用户点击，已退出也照常开跑；
    // source='onboarding'：第 ② 步（日常浏览器）对新手默认开；skipSilent：刚判过没登录，跳过第 ① 步免密静默。
    ipcMain.handle('api-gateway:login-and-claim', async (_event, request = {}) => {
      const center = deps.getW3LoginCenter?.();
      const clickedAt = Date.now();
      const note = code => { try { require('../../core/w3-login/chain-diag').noteClaim(featureDataDir(), code, { since: clickedAt }); } catch { /* 诊断失败不影响领取 */ } };
      if (!center || !center.enabled?.()) return { ok: false, code: 'w3_unavailable', error: 'w3 登录中心没有启用，可以改用部门 key。', ...gatewayPayload() };
      const r = await center.loginAndContinue('ascend-free-key', () => runClaim(request || {}),
        { forceLogin: true, userInitiated: true, source: 'onboarding', skipSilent: request?.skipSilent !== false, startStep: typeof request?.startStep === 'string' ? request.startStep : '' });
      if (r.ok) {
        const v = r.value || {};
        note(v.ok ? 'ok' : v.code === 'needs_login' ? 'needs_login' : v.code === 'timeout' ? 'timeout' : 'failed');
        return v;
      }
      note(r.paused ? 'w3_paused' : 'needs_login');
      return { ok: false, code: r.paused ? 'w3_paused' : 'needs_login', error: r.error || 'w3 这次没有登录上', w3: center.status?.() || null, ...gatewayPayload() };
    });
    ipcMain.handle('api-gateway:set-model', async (_event, request = {}) => {
      try {
        gateway.setModel(gatewayDir(), String(request.model || ''));
        if (companyProxyService) await companyProxyService.applyGatewayChange().catch(() => {});
        backendsChanged({});
        return { ok: true, ...gatewayPayload() };
      } catch (error) { return { ok: false, error: error.message, ...gatewayPayload() }; }
    });
    // 手填网关模型（R45，11-23 反馈「只会检测搜索到的，不能完全自定义」）：在网关设置里就能加，先试跑一句测通才记下；
    // 记下后启动中心的网关卡、默认模型下拉、各功能的网关模型表都能选到。不通时返回网关口径的一句人话。
    ipcMain.handle('api-gateway:add-model', async (_event, request = {}) => {
      try {
        const r = await gateway.addCustomModel(gatewayDir(), request.model, { safeStorage: safe() });
        if (!r.ok) return { ok: false, code: r.code, error: r.message, actions: r.actions || [], ...gatewayPayload() };
        if (companyProxyService) await companyProxyService.applyGatewayChange().catch(() => {});
        backendsChanged({});
        return { ok: true, model: r.model, already: !!r.already, firstMs: r.firstMs || null, ...gatewayPayload() };
      } catch (error) { return { ok: false, error: error.message, ...gatewayPayload() }; }
    });
    ipcMain.handle('api-gateway:test', async (event, request = {}) => {
      try {
        const scope = sourceScope(request.sourceId);
        const view = gateway.read(scope);
        const payload = () => request.sourceId && request.sourceId !== apiSources.DEFAULT_ID ? sourcePayload(request.sourceId) : gatewayPayload();
        if (!view.keySet) return { ok: false, code: 'no_key', error: '还没保存 API key', ...payload() };
        if (request.verifyChat === true) {
          const result = await verifier.run(event, scope, { model: request.model || view.model, requestId: request.requestId, protocol: view.protocol });
          return { ...result, ...payload() };
        }
        const started = Date.now();
        const result = await gateway.probe(gateway.resolveConnection(scope, {}, safe()));
        return result.ok ? { ok: true, ms: Date.now() - started, models: result.models, ...payload() }
          : { ok: false, code: result.code, error: result.message, ...payload() };
      } catch (error) { return { ok: false, error: error.message }; }
    });
    ipcMain.handle('api-gateway:usage', async () => {
      try {
        if (!gateway.read(gatewayDir()).keySet) return { ok: false, code: 'no_key', error: '还没保存 API key' };
        return await gateway.usage(gateway.resolveConnection(gatewayDir(), {}, safe()));
      } catch (error) { return { ok: false, error: error.message }; }
    });
    // 打开设置时刷新网关公开目录（不用 key、不耗额度，约 0.1 秒）；拿不到保留上一版。
    ipcMain.handle('api-gateway:catalog', async () => {
      try {
        const before = gateway.nativeMessages(gatewayDir()).join(',');
        const r = await gateway.refreshCatalog(gatewayDir());
        if (r.ok) require('../../core/feature-agent-choice').bumpBackends();
        // 目录新声明了 anthropic 接口的模型（直通名单变了）：热更新给反代，不等下次重启。
        if (r.ok && companyProxyService && gateway.read(gatewayDir()).keySet && gateway.nativeMessages(gatewayDir()).join(',') !== before) await companyProxyService.applyGatewayChange().catch(() => {});
        return { ok: r.ok, stale: r.stale, code: r.code, ...gatewayPayload() };
      }
      catch (error) { return { ok: false, error: error.message, ...gatewayPayload() }; }
    });
    ipcMain.handle('api-gateway:healthcheck', (_event, request = {}) => startHealthcheck(apiSources.DEFAULT_ID, { all: request?.all === true }));
    // 能力表里「关闭思考 / 恢复思考」：按模型存，立即热更新给反代（新请求生效，在途的不受影响）。
    ipcMain.handle('api-gateway:set-thinking', async (_event, request = {}) => {
      try {
        gateway.setThinking(gatewayDir(), String(request.model || ''), request.enabled !== false);
        if (companyProxyService) await companyProxyService.applyGatewayChange().catch(() => {});
        return { ok: true, ...gatewayPayload() };
      } catch (error) { return { ok: false, error: error.message, ...gatewayPayload() }; }
    });
    // 能力表「改回转 chat / 恢复直通」（2026-12-16）：Claude 会话对这个模型走不走 /v1/messages，按模型存、立即热更新给反代。
    ipcMain.handle('api-gateway:set-claude-native', async (_event, request = {}) => {
      try {
        const model = String(request.model || ''), enabled = request.enabled !== false;
        gateway.setClaudeNative(gatewayDir(), model, enabled);
        // 「恢复原生 / 再试原生」同时清掉反代记下的「这个模型不支持直通」（24 小时记忆），下一条请求就再试。
        // 热更新没送到（反代忙、没在跑）时如实告诉界面：已保存、还没生效（12-16 审查）。
        const applied = companyProxyService
          ? await Promise.resolve(companyProxyService.applyGatewayChange(enabled ? { forgetNative: [model] } : {})).catch(() => ({ gatewayStale: true }))
          : null;
        const warning = !applied?.gatewayStale ? '' : enabled ? '本机反代正忙，这次没收到，还没生效；请稍后再点一次' : '已保存，但本机反代没收到新设置，重启 Hub 后生效';
        return { ok: true, ...(warning ? { warning } : {}), ...gatewayPayload() };
      } catch (error) { return { ok: false, error: error.message, ...gatewayPayload() }; }
    });
    // ---------- 多个命名 API 源（R2） ----------
    // 源有变化（加、删、启停、勾选、快模型）：热更新给反代（不重启、不打断在途会话），启动中心跟着刷新。
    const sourcesChanged = async () => {
      if (companyProxyService) await companyProxyService.applyGatewayChange().catch(() => {});
      backendsChanged({});
    };
    const guard = fn => async (_event, request = {}) => {
      try { return await fn(request || {}, _event); }
      catch (error) { return { ok: false, error: error.message, ...sourcePayload(request?.sourceId) }; }
    };
    ipcMain.handle('api-sources:list', guard(async () => { migrateSources(); return { ok: true, sources: sourcesView(), proxyGateway: proxyStatus()?.gateway || null }; }));
    ipcMain.handle('api-sources:get', guard(async request => ({ ok: true, ...sourcePayload(request.sourceId) })));
    const addSource = async (request, event) => {
      migrateSources();
      const r = await verifier.run(event, null, request, (input, signal) =>
        apiSources.add(gatewayDir(), { ...input, label: request.label }, { safeStorage: safe(), signal, named: input.verified.protocol === 'anthropic' || request.named === true }));
      if (!r.ok) return { ok: false, code: r.code, error: r.error || r.message, sources: sourcesView() };
      // 第一次接入（新手三步）：存进默认来源时，把点名的工具一起切过来，与 api-gateway:save 的 useFor 同一套规则。
      // 用户已经给某个工具选过线路（公司模型、自己的接口）的不动它：加一把 Key 不该悄悄换掉原来的模型。
      const raw = readConfigJsonForUpdate();
      const chosen = kind => { const c = companyApi.connection(raw, kind); return c.backend === 'proxy' ? c.upstream !== 'gateway' : !!(c.baseURL || c.apiKey || c.model); };
      const kinds = r.id === apiSources.DEFAULT_ID && Array.isArray(request.useFor)
        ? request.useFor.filter(k => companyApi.KINDS.includes(k) && !chosen(k)) : [];
      if (kinds.length) routeKindsToGateway(kinds, r.model || r.source?.model || '', !!String(request.model || '').trim());
      await sourcesChanged();
      return { ok: true, sourceId: r.id, protocol: r.source?.protocol, ...sourcePayload(r.id) };
    };
    ipcMain.handle('api-gateway:adopt', guard(async (request, event) => {
      const hit = detector.take(event, request.id);
      if (!hit) return { ok: false, code: 'not_found', error: '授权已过期，请重新选择并预览。' };
      // 只用此窗口明确预览的地址和钥匙，不接受界面更换地址，也不改其他工具的线路。
      return addSource({ label: hit.source, baseURL: hit.baseURL, apiKey: hit.key,
        model: request.model ?? hit.model, protocol: request.protocol || hit.protocol, requestId: request.requestId, named: true }, event);
    }));
    ipcMain.handle('api-sources:add', guard(addSource));
    // 改名、换地址或 Key（Key 留空沿用原来的）：先验证再存；地址变了必须重新粘贴 Key（已存的 Key 只发往原地址）。
    ipcMain.handle('api-sources:save', guard(async (request, event) => {
      const scope = sourceScope(request.sourceId);
      const before = gateway.read(scope);
      if (!request.apiKey && request.baseURL && gateway.normalizeBaseUrl(request.baseURL) !== before.baseURL) {
        return { ok: false, code: 'key_needed', error: '接口地址改了：已保存的 Key 只会发往原来的地址，请重新粘贴 Key 再保存。', ...sourcePayload(request.sourceId) };
      }
      const r = await verifier.run(event, scope, request, commitIfCurrent(scope,
        (input, signal) => gateway.save(scope, { ...input, label: request.label }, { safeStorage: safe(), signal })));
      if (!r.ok) return { ok: false, code: r.code, error: r.error || r.message, ...sourcePayload(request.sourceId) };
      await sourcesChanged();
      return { ok: true, ...sourcePayload(request.sourceId) };
    }));
    ipcMain.handle('api-sources:update', guard(async request => {
      apiSources.update(gatewayDir(), request.sourceId, { label: request.label, enabled: request.enabled, supportsAnthropic: request.supportsAnthropic });
      await sourcesChanged();
      return { ok: true, ...sourcePayload(request.sourceId) };
    }));
    ipcMain.handle('api-sources:remove', guard(async request => {
      apiSources.remove(gatewayDir(), request.sourceId);
      await sourcesChanged();
      return { ok: true, sources: sourcesView() };
    }));
    ipcMain.handle('api-sources:set-enabled-models', guard(async request => {
      gateway.setEnabledModels(sourceScope(request.sourceId), Array.isArray(request.models) ? request.models : []);
      await sourcesChanged();
      return { ok: true, ...sourcePayload(request.sourceId) };
    }));
    ipcMain.handle('api-sources:set-fast-model', guard(async request => {
      gateway.setFastModel(sourceScope(request.sourceId), request.model || '');
      await sourcesChanged();
      return { ok: true, ...sourcePayload(request.sourceId) };
    }));
    ipcMain.handle('api-sources:set-default-model', guard(async request => {
      gateway.setModel(sourceScope(request.sourceId), String(request.model || ''));
      await sourcesChanged();
      return { ok: true, ...sourcePayload(request.sourceId) };
    }));
    // 手填模型：先试跑一句测通才记下，记下即视同已勾选。
    ipcMain.handle('api-sources:add-model', guard(async request => {
      const r = await gateway.addCustomModel(sourceScope(request.sourceId), request.model, { safeStorage: safe() });
      if (!r.ok) return { ok: false, code: r.code, error: r.message, actions: r.actions || [], ...sourcePayload(request.sourceId) };
      await sourcesChanged();
      return { ok: true, model: r.model, already: !!r.already, firstMs: r.firstMs || null, ...sourcePayload(request.sourceId) };
    }));
    // 重新拉模型表（只拉 /models 与公开目录，不跑体检）。
    ipcMain.handle('api-sources:refresh', guard(async request => {
      const scope = sourceScope(request.sourceId);
      const r = await gateway.save(scope, { baseURL: gateway.read(scope).baseURL }, { safeStorage: safe() });
      if (!r.ok) return { ok: false, code: r.code, error: r.message, ...sourcePayload(request.sourceId) };
      await sourcesChanged();
      return { ok: true, ...sourcePayload(request.sourceId) };
    }));
    // 测速：默认只测这个源已勾选的模型；models 给了就只测这几个，all=true 测全部对话模型。
    ipcMain.handle('api-sources:healthcheck', (_event, request = {}) => startHealthcheck(request?.sourceId, { all: request?.all === true, models: request?.models }));
    ipcMain.handle('api-gateway:clear', async () => {
      gateway.clear(gatewayDir());
      if (companyProxyService) await companyProxyService.applyGatewayChange().catch(() => {});
      backendsChanged({});
      return { ok: true, ...gatewayPayload() };
    });
  }

  // 账号页：新建 / 改名 / 移除 Claude、Codex 订阅账号（2026-10-27）。
  // 只改 config.json 的账号表；新建时只建一个空的账号目录，登录由账号页的「授权」完成。
  const accountRegistry = require('../../core/subscription-account-registry');
  function shownAccounts(kind) {
    const config = getConfig();
    return kind === 'claude' ? require('../../core/claude-subscription-profiles').normalizeProfiles(config.claudeSubscriptionProfiles)
      : config.codexSubscriptionProfiles || [];
  }
  function saveAccounts(kind, change) {
    const raw = readConfigJsonForUpdate();
    const { raw: next, profile } = change(raw);
    saveConfig(next);
    clearSessionManagerConfigCache();
    sendToRenderer('subscription-accounts-changed', { kind, profileId: profile.id });
    return profile;
  }
  ipcMain.handle('accounts:add-subscription', async (_e, payload = {}) => {
    try {
      const kind = payload.kind;
      const homeDir = process.env.CLAUDE_HUB_HOME_DIR || require('os').homedir();
      const label = accountRegistry.cleanLabel(payload.label);
      // Refused before anything is created on the VPS, so a typo leaves no orphan environment behind.
      if (shownAccounts(kind).some(r => String(r.label || '').trim() === label)) throw new Error(`已有名为「${label}」的${kind === 'claude' ? 'Claude' : 'Codex'}账号`);
      // 2026-10-28：Claude 新账号一次定好出口和 VPS 登录环境，第一次授权就走日后使用的同一 IP。
      // 本机能管 VPS 登录环境时，没选出口就不建：不能留下一个出口不明的账号。
      if (kind === 'claude' && !payload.route && requireClaudeExit()) throw new Error('还没读到出口和登录环境，请等账号页加载完成（或刷新）后再新建；未创建任何账号');
      const born = kind === 'claude' && payload.route ? await prepareNewClaudeAccount({ route: payload.route, loginEnv: payload.loginEnv }) : {};
      const profile = saveAccounts(kind, raw => accountRegistry.addAccount(raw, kind, payload.label, { homeDir, normalized: shownAccounts(kind), ...born }));
      require('fs').mkdirSync(profile.home, { recursive: true });
      // Settings (with the shared egress) are in place before the first login request.
      if (kind === 'claude') { try { prepareClaudeAccountDir(profile.home); } catch {} }
      const connection = kind === 'claude' ? require('../../core/claude-subscription-profiles').connectionId(profile.id) : 'codex-' + profile.id;
      return { ok: true, profile: { id: profile.id, label: profile.label, home: profile.home }, connection };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('accounts:rename-subscription', async (_e, payload = {}) => {
    try {
      const profile = saveAccounts(payload.kind, raw => accountRegistry.renameAccount(raw, payload.kind, payload.profileId, payload.label, { normalized: shownAccounts(payload.kind) }));
      return { ok: true, profile: { id: profile.id, label: profile.label } };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('accounts:remove-subscription', async (_e, payload = {}) => {
    try {
      const kind = payload.kind;
      const config = getConfig();
      const selectedId = kind === 'claude' ? (config.claudeSubscriptionProfile || 'default') : (config.codexSubscriptionProfile || 'default');
      const sessionsUsing = accountRegistry.countSessionsUsing(listSessionsForAccounts(), kind, payload.profileId);
      const profile = saveAccounts(kind, raw => accountRegistry.removeAccount(raw, kind, payload.profileId, { selectedId, sessionsUsing }));
      return { ok: true, profile: { id: profile.id, label: profile.label, home: profile.home } };
    } catch (error) { return { ok: false, error: error.message }; }
  });

  ipcMain.handle('get-hub-config', () => toMaskedConfig(require('../../core/codex-global-account').currentConfig()));

  ipcMain.handle('get-hub-config-raw', () => toEditableConfig(require('../../core/codex-global-account').currentConfig()));

  // 远程 CodeAgent（SSH，第 1 期）：启动中心「运行在」下拉的服务器列表、「检查连接」与「帮我配免密」。
  // 最近用过的服务器最多 5 个，存 Hub 配置（含跳板机、是否只能密码登录；不含密码）。密码只经 setup-key 用一次，不记日志不落盘。
  const readRemoteRecent = () => require('../../core/codeagent-remote-host').rememberRecent(readConfigJsonForUpdate().codeagentRemoteRecent, null);
  ipcMain.handle('codeagent-remote:recent', () => {
    try { return { ok: true, items: readRemoteRecent() }; } catch (error) { return { ok: false, items: [], error: error.message }; }
  });
  ipcMain.handle('codeagent-remote:hosts', () => {
    const items = [];
    try {
      for (const r of readRemoteRecent()) items.push({ ...r, label: `${r.target}  ${r.dir}`, source: 'recent' });
    } catch (error) { console.warn('[codeagent-remote] 读最近服务器失败：' + error.message); }
    try {
      const seen = new Set(items.map(item => item.target));
      for (const h of require('../../core/ssh-config-hosts').listSshConfigHosts()) {
        if (seen.has(h.alias)) continue;
        const where = h.hostName ? `${h.user ? h.user + '@' : ''}${h.hostName}${h.port ? ':' + h.port : ''}` : '';
        // ~/.ssh/config 里写了 ProxyJump 的由 ssh 自己经跳板连（跳板机不单设）；proxyJump 只给界面显示。
        items.push({ target: h.alias, label: where ? `${h.alias}（${where}）` : h.alias, source: 'ssh-config',
          ...(h.hostName ? { hostName: h.hostName } : {}), ...(h.user ? { user: h.user } : {}), ...(h.port ? { port: h.port } : {}), ...(h.proxyJump ? { proxyJump: h.proxyJump } : {}) });
      }
    } catch (error) { console.warn('[codeagent-remote] 读 ~/.ssh/config 失败：' + error.message); }
    return { ok: true, items };
  });
  ipcMain.handle('codeagent-remote:precheck', async (_e, raw) => {
    const payload = raw && typeof raw === 'object' ? raw : {};
    const remoteHost = require('../../core/codeagent-remote-host');
    const input = { target: payload.target, dir: payload.dir, command: payload.command };
    let installCommand;
    try { installCommand = String(getConfig()?.providers?.codeagent?.remoteInstallCommand || '').trim() || undefined; } catch { /* 用环境变量兜底 */ }
    const result = await remoteHost.precheck(input, { installCommand }).catch(error => ({ ok: false, code: 'error', message: error.message, hint: '', steps: [] }));
    if (result.ok) {
      try {
        const raw = readConfigJsonForUpdate();
        raw.codeagentRemoteRecent = remoteHost.rememberRecent(raw.codeagentRemoteRecent, { target: result.target, dir: result.dir, command: result.command,
          ...(result.auth === 'password' ? { auth: 'password' } : {}) });
        saveConfig(raw);
      } catch (error) { console.warn('[codeagent-remote] 记最近服务器失败：' + error.message); }
    }
    return result;
  });
  ipcMain.handle('codeagent-remote:setup-key', async (_e, raw) => {
    const payload = raw && typeof raw === 'object' ? raw : {};
    const input = { target: payload.target, password: payload.password };
    return require('../../core/codeagent-remote-host').setupKey(input)
      .catch(error => ({ ok: false, code: 'error', message: '配置免密失败：' + String(error.message || '').slice(0, 160), hint: '' }));
  });

  ipcMain.handle('claude:set-launch-account', async (_e, payload = {}) => {
    try {
      const profiles = require('../../core/claude-subscription-profiles');
      const profile = profiles.resolveProfile(getConfig(), payload.profileId);
      // Selecting an account is also how a user reaches its login button. Do not
      // silently launch a browser or require a successful login just to select it.
      const raw = readConfigJsonForUpdate();
      raw.providers = {...raw.providers, claude:{...raw.providers?.claude,subscription_profile:profile.id}};
      saveConfig(raw);
      clearSessionManagerConfigCache();
      sendToRenderer('claude-launch-account-changed',{profileId:profile.id,claudeScope:profiles.usageScope(getConfig(),profile.id)});
      return {ok:true,profileId:profile.id};
    } catch (error) { return {ok:false,error:error.message}; }
  });

  ipcMain.handle('antigravity:set-launch-account', async (_e, payload = {}) => {
    try {
      const profile = require('../../core/antigravity-subscription-profiles').resolveProfile(getConfig(),payload.profileId);
      const raw = readConfigJsonForUpdate();
      raw.providers = {...raw.providers,antigravity:{...raw.providers?.antigravity,subscription_profile:profile.id}};
      saveConfig(raw);
      clearSessionManagerConfigCache();
      sendToRenderer('antigravity-launch-account-changed',{profileId:profile.id});
      return {ok:true,profileId:profile.id};
    } catch(error) {return {ok:false,error:error.message};}
  });

  ipcMain.handle('codex:set-global-account', async (_e, payload = {}) => {
    try {
      if (payload.scope === 'launch' && ensureLaunchAuth) await ensureLaunchAuth('codex',{launchProfile:payload.profileId});
      const merged = require('../../core/codex-global-account').withGlobalAccount(
        readConfigJsonForUpdate(),require('../../core/codex-global-account').currentConfig(),payload.profileId,process.env,payload.scope);
      saveConfig(merged);
      clearSessionManagerConfigCache();
      const scope=currentCodexUsageScope();
      clearCodexJsonlCache();
      sendToRenderer('agent-usage',{codex:attachCodexUsageScope({usage5h:null,usage7d:null,unavailable:true},scope)});
      sendToRenderer('codex-global-account-changed',{profileId:payload.profileId});
      const switchScope=require('../../core/codex-global-account').currentConfig().codexAccountSwitchScope;
      const sessions=switchScope === 'launch' ? [] : await sessionManager.syncCodexAccounts();
      return {ok:true,profileId:payload.profileId,scope:switchScope,sessions};
    } catch(error) { return {ok:false,error:error.message}; }
  });

  ipcMain.handle('get-completion-notification-health', () => (
    typeof getCompletionNotificationHealth === 'function'
      ? getCompletionNotificationHealth()
      : { lastDelivery: null, retrying: false }
  ));

  ipcMain.handle('test-completion-notification', async (_event, payload = {}) => {
    if (typeof testCompletionNotification !== 'function') {
      return { ok: false, status: 'unavailable', errorCode: 'notifier_unavailable' };
    }
    try {
      return await testCompletionNotification({
        target: typeof payload.target === 'string' ? payload.target : '',
      });
    } catch {
      return { ok: false, status: 'failed', errorCode: 'unexpected_error' };
    }
  });

  ipcMain.handle('set-completion-notification-enabled', (_event, payload = {}) => {
    const enabled = payload.enabled === true;
    const connection = completionNotificationState();
    if (enabled && !connection.configured) {
      return { ok: false, status: 'configuration_missing', enabled: false, configured: false };
    }

    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    const meetingId = typeof payload.meetingId === 'string' ? payload.meetingId : '';
    if (!sessionId && !meetingId) {
      return { ok: false, status: 'missing_target', enabled: false, configured: connection.configured };
    }

    let updated = null;
    let state = null;
    if (sessionId) {
      updated = sessionManager && sessionManager.updateSessionMeta(sessionId, {
        completionNotificationEnabled: enabled,
      });
      if (!updated) {
        return { ok: false, status: 'target_not_found', enabled: false, configured: connection.configured };
      }
      sendToRenderer('session-updated', { session: updated });
      state = { enabled, configured: connection.configured, targetType: 'session', targetId: sessionId };
    } else {
      updated = meetingManager && meetingManager.updateMeeting(meetingId, {
        completionNotificationEnabled: enabled,
      });
      if (!updated) {
        return { ok: false, status: 'target_not_found', enabled: false, configured: connection.configured };
      }
      sendToRenderer('meeting-updated', { meeting: updated });
      state = { enabled, configured: connection.configured, targetType: 'meeting', targetId: meetingId };
    }
    sendToRenderer('completion-notification-target-changed', state);
    return { ok: true, status: 'saved', ...state };
  });

  // 新建会话面板的「设为默认」。刻意不复用 save-hub-config：那条路要求 renderer
  // 提交一份完整表单，而这里只想改一个字段；走读-改-写并只替换 models.defaults，
  // 别的字段一律原样带过去。model 传空表示恢复出厂默认值。
  ipcMain.handle('session:set-default-model', (_e, payload = {}) => {
    let existing;
    try {
      // readConfigJsonForUpdate 只把「文件还不存在」当成空配置，其它读取失败会抛
      // 出来，由这里中止——否则整份写回会把别的字段静默抹掉。它同时剥 BOM，
      // 记事本改过 config.json 的机器才不会一直报 config_read_failed。
      existing = readConfigJsonForUpdate();
    } catch (e) {
      console.error('[config] set-default-model: 读取现有配置失败，已中止:', e && e.message);
      return { ok: false, error: 'config_read_failed' };
    }
    let merged;
    try {
      merged = withDefaultModelInJson(existing, payload.kind, payload.model, {
        // renderer 传来的是当前下拉里真正能选的清单。ACP 那几个 kind 的下拉会
        // 追加用户在配置里自定义的模型（acpModelOptions 的第二个参数），静态
        // 清单认不出来——下拉里选得到却存不进去就成了死路。清单只负责放行，
        // 命令行安全白名单仍然照样把关。
        availableIds: Array.isArray(payload.available) ? payload.available : null,
      });
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) };
    }
    saveConfig(merged);
    clearSessionManagerConfigCache();
    return { ok: true, defaultModels: (merged.models && merged.models.defaults) || {} };
  });

  // One read/validate/write saves the whole group without replacing unrelated settings.
  ipcMain.handle('session:set-launch-defaults', (_e, payload = {}) => {
    try {
      const existing = readConfigJsonForUpdate();
      const merged = require('../../core/launch-defaults').withLaunchDefaultsInJson(
        existing, payload.kind, payload.selection, {
          availableIds: Array.isArray(payload.available) ? payload.available : null,
        },
      );
      saveConfig(merged);
      clearSessionManagerConfigCache();
      return { ok: true, defaultModels: merged.models.defaults, launchDefaults: merged.launch.defaults };
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) };
    }
  });

  // 启动中心的 CodeAgent「运行方式」：改了就记住，之后新建的 CodeAgent 会话默认用它，已有会话不变。
  ipcMain.handle('session:set-card-run-mode', (_e, payload = {}) => {
    try {
      const cardMode = require('../../core/card-run-mode');
      if (!cardMode.supportsCardKind(payload.kind)) throw new Error('这个工具没有卡片运行方式');
      saveConfig(cardMode.withCardModeInJson(readConfigJsonForUpdate(), payload.kind, payload.mode));
      clearSessionManagerConfigCache();
      return { ok: true, mode: cardMode.normalizeCardMode(payload.mode) };
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) };
    }
  });

  // 设置「高级」页与启动中心「运行方式」：某家开或关（payload = {family: 'claude'|'codeagent'|'dsh'|'codex', enabled: boolean}）。
  ipcMain.handle('session:set-structured-primary', (_e, payload = {}) => {
    try {
      const hubConfig = require('../../core/hub-config');
      saveConfig(hubConfig.withStructuredPrimaryInJson(readConfigJsonForUpdate(), payload.family, payload.enabled === true));
      clearSessionManagerConfigCache();
      return { ok: true, structuredPrimaryByKind: hubConfig.getConfig().structuredPrimaryByKind };
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) };
    }
  });

  ipcMain.handle('session:set-codeagent-run-mode', (_e, payload = {}) => {
    try {
      const runMode = require('../../core/codeagent-run-mode');
      if (!runMode.hasRunModePreference(payload.mode)) return { ok: false, error: '运行方式无效' };
      saveConfig(runMode.withRunModeInJson(readConfigJsonForUpdate(), payload.mode));
      clearSessionManagerConfigCache();
      return { ok: true, mode: runMode.normalizeRunMode(payload.mode) };
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) };
    }
  });

  // 新建面板 / 建群弹窗里改「DeepSeek 接入」时记住选择；只写 providers.deepseek.route 一个字段。
  ipcMain.handle('deepseek:set-route', (_e, payload = {}) => {
    let existing;
    try { existing = readConfigJsonForUpdate(); }
    catch (e) { return { ok: false, error: 'config_read_failed' }; }
    try {
      const merged = require('../../core/deepseek-claude-profile').withPreferredRoute(existing, payload.route);
      saveConfig(merged);
      clearSessionManagerConfigCache();
      return { ok: true, route: merged.providers.deepseek.route };
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) };
    }
  });

  ipcMain.handle('work-files:open-original', async (_e, index) => {
    const dirs = originalWorkDirectories(getConfig());
    if (!Number.isInteger(index) || !dirs[index]) return { ok: false, message: '请选择原目录。' };
    try {
      if (!fs.statSync(dirs[index]).isDirectory()) throw new Error('原目录不存在。');
      const error = await require('electron').shell.openPath(dirs[index]);
      return error ? { ok: false, message: error } : { ok: true };
    } catch (e) { return { ok: false, message: '原目录无法打开：' + (e.code || e.message) }; }
  });

  ipcMain.handle('save-hub-config', (_e, newConfig) => {
    if (newConfig && Object.hasOwn(newConfig, 'agentContextWindows')) {
      // 先校验整组，再执行同一笔提交中可能包含的目录迁移等操作。
      try { require('../../core/agent-context-windows').merge({}, newConfig.agentContextWindows); }
      catch (error) { return { success: false, error: 'invalid_context_window', message: error.message }; }
    }
    if (newConfig && Object.hasOwn(newConfig, 'modelContextOverrides')) {
      try { require('../../core/unified-model-pool').mergeContextOverridesPatch({}, newConfig.modelContextOverrides); }
      catch (error) { return { success: false, error: 'invalid_model_context_override', message: error.message }; }
    }
    if (newConfig && Object.hasOwn(newConfig, 'moveInstalledTools')) {
      return require('./tool-move-handlers').saveWithMove(deps.toolMove?.(), newConfig, persistConfig);
    }
    return persistConfig(newConfig);
  });
  function persistConfig(newConfig) {
    let existing;
    try {
      // ENOENT = 配置文件还不存在（首次运行），当成空配置继续保存。
      // 其它错误（文件被锁 EBUSY/EPERM、JSON 损坏等）说明现有配置确实读不到——
      // 此时若用空对象合并，部分字段提交（如 网关 弹窗只发 3 个字段）会静默
      // 抹掉其它 provider 的已存 API key。宁可中止本次保存，也不能静默覆盖。
      // 这两种语义连同 BOM 剥离都收在 readConfigJsonForUpdate 里（旧代码漏了
      // 剥 BOM，记事本改过 config.json 的机器会一直存不进去）。
      existing = readConfigJsonForUpdate();
    } catch (e) {
      console.error('[config] save-hub-config: 读取现有配置失败，已中止保存以防覆盖其它字段:', e && e.message);
      return { success: false, error: 'config_read_failed' };
    }

    let workFileRootNote = '';
    if (Object.prototype.hasOwnProperty.call(newConfig || {}, 'workFileRoot')) {
      const raw = String(newConfig.workFileRoot || '').trim();
      // Unrelated saves must not probe an offline work disk.
      if (raw !== (existing.work_files?.root || '')) {
        const checked = require('../../core/work-file-root').validate(raw, defaultRootCheckOptions());
        if (!checked.ok) return { success: false, error: 'work_file_root_invalid', message: checked.message };
        newConfig = { ...newConfig, workFileRoot: checked.value };
        if (checked.note) workFileRootNote = checked.note;
      }
    }
    // 没改这一项的保存（改字体等别的设置）不去建目录、试写：不重建用户删掉或拔掉盘的目录，也不挡别的设置保存。
    // 只有值确实变了，或底栏「新建此目录」显式要求（recreateDefaultWorkspaceRoot: true）才校验并建目录。
    const rootPlan = workspaceRootSavePlan(newConfig, existing);
    newConfig = rootPlan.config;
    const hasWorkspaceRoot = rootPlan.validate;
    if (hasWorkspaceRoot) {
      const checked = validateDefaultWorkspaceRoot(newConfig.defaultWorkspaceRoot);
      if (!checked.ok) return { success: false, error: 'workspace_root_invalid', message: checked.message };
      newConfig = { ...newConfig, defaultWorkspaceRoot: checked.value };
    }
    const merged = buildConfigJsonUpdate(existing, newConfig);
    saveConfig(merged);
    clearSessionManagerConfigCache();
    if (hasWorkspaceRoot) {
      require('../../core/storage-roots.js').setConfiguredWorkspaceRoot(newConfig.defaultWorkspaceRoot);
      sendToRenderer('workspace-root-changed', workspaceRootForm({ defaultWorkspaceRoot: newConfig.defaultWorkspaceRoot }));
    }
    if (NOTIFICATION_UPDATE_FIELDS.some(key => Object.prototype.hasOwnProperty.call(newConfig, key))) {
      sendToRenderer('completion-notification-config-changed', completionNotificationState());
    }

    if (newConfig.codexSubscriptionProfile !== undefined || newConfig.codexSubscriptionProfiles !== undefined) {
      sendToRenderer('codex-global-account-changed',{profileId:getConfig().codexSubscriptionProfile});
      sessionManager?.syncCodexAccounts?.().catch(error=>console.error('[config] Codex account switch:',error.message));
    }

    if (newConfig.codexBackend !== undefined || newConfig.codexSubscriptionProfile !== undefined) {
      const scope = currentCodexUsageScope();
      clearCodexJsonlCache();
      sendToRenderer('agent-usage', { codex: attachCodexUsageScope({ usage5h: null, usage7d: null, unavailable: true }, scope) });
      setImmediate(() => {
        Promise.resolve(scanAgentSessions()).catch(error => {
          console.warn('[config] usage rescan failed:', error && error.message);
        });
      });
    }
    const result = workFileRootNote ? { success: true, workFileRootNote } : { success: true };
    if (Object.hasOwn(newConfig || {}, 'modelContextOverrides')) {
      sendToRenderer('model-pool:context-overrides-changed', {
        overrides: require('../../core/unified-model-pool').normalizeContextOverrides(merged.models?.contextOverrides),
      });
    }
    if (['claude', 'codex', 'dsh'].some(k => Object.hasOwn(newConfig.agentContextWindows || {}, k))) {
      try {
        const ext = require('../../core/external-cli-proxy'), dir = featureDataDir();
        if (ext.isEnabled(dir)) ext.syncExternalCli(dir, { endpoint: deps.companyProxyService?.endpoint || null });
      } catch {
        result.contextSyncWarning = '外部命令行同步失败，请在连接设置中重新同步。';
      }
    }
    return result;
  }

  ipcMain.handle('check-config-missing', () => {
    return checkMissingConfig();
  });

  ipcMain.handle('get-config-path', () => {
    return getConfigPath();
  });

  // 统一模型池只读快照：聚合全部可用模型、来源、状态、上下文窗口及 CodeAgent Credit 只读余量。
  // 绝不改写任何 CLI 独立配置，不发起网络请求，不触发额外轮询。
  ipcMain.handle('model-pool:snapshot', (_e, payload = {}) => {
    try {
      const pool = require('../../core/unified-model-pool');
      const dataDir = featureDataDir();
      const config = getConfig();
      const runtimeCatalogs = payload && typeof payload.runtimeCatalogs === 'object' ? payload.runtimeCatalogs : {};
      return pool.collectUnifiedModelPool({ config, dataDir, runtimeCatalogs });
    } catch (error) {
      return {
        ok: false,
        error: error && error.message ? error.message : String(error),
        groups: [],
        overrides: {},
        codeagentCredit: null,
        summary: { totalGroups: 0, readyGroups: 0, totalModels: 0, overriddenCount: 0 },
      };
    }
  });

  // 按 provider + modelId 保存可选自定义上下文窗口覆盖（留空还原内置值），只写 Hub config.json。
  ipcMain.handle('model-pool:set-context-override', (_e, payload = {}) => {
    let existing;
    try { existing = readConfigJsonForUpdate(); }
    catch { return { ok: false, error: '配置读取失败，未修改已有设置。' }; }
    try {
      const pool = require('../../core/unified-model-pool');
      const merged = pool.withModelContextOverrideInJson(existing, {
        provider: payload?.provider,
        modelId: payload?.modelId,
        contextWindow: payload?.contextWindow,
      });
      saveConfig(merged);
      clearSessionManagerConfigCache();
      const overrides = pool.normalizeContextOverrides(merged.models?.contextOverrides);
      sendToRenderer('model-pool:context-overrides-changed', { overrides });
      return {
        ok: true,
        overrides,
        provider: pool.normalizeProvider(payload?.provider),
        modelId: pool.normalizeModelId(payload?.modelId),
        contextWindow: pool.resolveModelContextOverride(overrides, payload?.provider, payload?.modelId),
      };
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) };
    }
  });

  // 在模型池总览中一键设为某工具的默认模型：仅写入 Hub config.json 的 models.defaults，绝不改 CLI 原生配置。
  // 公司版下 claude/codex/deepseek-acp 的默认模型归连接管理/启动中心路由管辖，拒绝写 models.defaults 以防假成功。
  ipcMain.handle('model-pool:set-default-model', (_e, payload = {}) => {
    const baseKind = String(payload?.kind || '').replace(/-resume$/, '').trim().toLowerCase();
    if (require('../../core/company-api-config').isCompany() && ['claude', 'codex', 'deepseek-acp'].includes(baseKind)) {
      return { ok: false, error: '公司版请在连接管理或启动中心切换该工具的默认模型与线路。' };
    }
    let existing;
    try { existing = readConfigJsonForUpdate(); }
    catch { return { ok: false, error: '配置读取失败，未修改已有设置。' }; }
    try {
      const merged = withDefaultModelInJson(existing, payload?.kind, payload?.modelId, {
        availableIds: Array.isArray(payload?.available) ? payload.available : null,
      });
      saveConfig(merged);
      clearSessionManagerConfigCache();
      const defaultModels = (merged.models && merged.models.defaults) || {};
      sendToRenderer('model-pool:default-model-changed', { kind: payload?.kind, modelId: payload?.modelId || '', defaultModels });
      return { ok: true, defaultModels };
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) };
    }
  });

}

module.exports = {
  workFileRootForm,
  validateDefaultWorkspaceRoot,
  startupDefaultWorkspaceRoot,
  workspaceRootSavePlan,
  hubProtectedDirs,
  workspaceRootForm,
  buildConfigJsonUpdate,
  completionNotificationState,
  registerConfigIpc,
  toEditableConfig,
  toMaskedConfig,
  structuredPrimaryForm,
};
