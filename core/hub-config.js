/**
 * Hub 配置加载器
 *
 * 优先级（从高到低）：
 * 1. 环境变量（DEEPSEEK_API_KEY, CLAUDE_PROXY）
 * 2. config.json（~/.ai-hub-community/config.json）
 * 3. 默认值
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { getHubDataDir } = require('./data-dir');
const { isBusy, readTextSync } = require('./safe-read');
const { DEFAULT_MODEL_BY_KIND } = require('./model-options.js');
const { normalizeNotificationConfig } = require('./completion-notifier.js');
const { normalizeOperationsConfig } = require('./operations-config.js');
const {
  DEFAULT_CARD_FONT_SIZE,
  DEFAULT_CARD_FONT_FAMILY,
  normalizeCardFontSize,
  normalizeCardFontFamily,
} = require('./card-display-config.js');

// 默认值
const DEFAULTS = {
  proxy: '',
  claude_backend: 'subscription',
  // API 模式默认指向官方地址；订阅登录仍是默认后端。
  claude_api_base_url: 'https://api.anthropic.com',
  claude_api_model: 'claude-fable-5',
  codex_backend: 'subscription',
  codex_subscription_profile: 'default',
  codex_api_base_url: 'https://api.openai.com/v1',
  codex_api_model: DEFAULT_MODEL_BY_KIND.codex,
  codex_api_provider: 'openai-api',
  // 用户在新建会话面板点「设为默认」存下来的 per-CLI 默认模型，形如
  // { claude: 'claude-opus-5-5[1m]', codex: 'gpt-6-astra' }。空表示沿用
  // model-options.js 里的出厂默认值。config.json 里落在 models.defaults，
  // 校验与解析见 core/default-model-preference.js。
  models_defaults: {},
  ui_tool_fold_threshold: 15,
  ui_code_fold_threshold: 30,
  ui_card_font_size: DEFAULT_CARD_FONT_SIZE,
  ui_card_font_family: DEFAULT_CARD_FONT_FAMILY,
  // Native Claude quota auto-resume (core/claude-quota-watchdog.js). Defaults on
  // for parity with the CLI's own behaviour before the stream-json transport --
  // an opt-in would have to be clicked at the moment of failure, which is
  // exactly when nobody is watching.
  claude_quota_auto_resume: true,
};

// config.json 被杀毒、同步盘短暂占用时稍等再读（2026-12-30）。等满一次仍读不到，之后 5 秒内每次只试一下：
// 一次取配置要读很多遍，不能每遍都等，把界面卡住。
const CONFIG_WAIT_MS = 120;
let _busyUntil = 0;
let _busyReads = 0; // 因占用没读到的次数：取配置前后变了，说明那份不完整，不缓存
// always：读了就要改写的调用每次都等足。
function readConfigText(file, { always = false } = {}) {
  const parse = text => JSON.parse(text.replace(/^\uFEFF/, ''));
  try {
    const raw = parse(readTextSync(file, { waitMs: !always && Date.now() < _busyUntil ? 0 : CONFIG_WAIT_MS }));
    _busyUntil = 0;
    return raw;
  } catch (error) {
    if (isBusy(error) && Date.now() >= _busyUntil) _busyUntil = Date.now() + 5000;
    throw error;
  }
}

/**
 * 加载 config.json
 */
function loadConfigJson() {
  const configPath = path.join(getHubDataDir(), 'config.json');
  try {
    return openConfigJson(readConfigText(configPath));
  } catch (error) {
    if (isBusy(error)) {
      // 主文件是好的、只是现在读不到：先按上次保存前的备份用着，不写任何文件，也不缓存（见 getConfig）。
      _busyReads += 1;
      try { return require('./own-api-secrets').openConfig(JSON.parse(fs.readFileSync(configPath + '.bak', 'utf8').replace(/^\uFEFF/, ''))); }
      catch { return {}; }
    }
    // 主文件损坏（不是不存在）时回退到上一次保存前留下的 .bak，免得设置全回到默认。
    if (error.code !== 'ENOENT') {
      try { return openConfigJson(JSON.parse(fs.readFileSync(configPath + '.bak', 'utf8').replace(/^﻿/, ''))); } catch (bakError) { if (isBusy(bakError)) _busyReads += 1; /* 备份在、只是读不到：空白值不缓存；其他情况是没有可用备份 */ }
    }
    return {};
  }
}

function openConfigJson(raw) {
  const secrets = require('./own-api-secrets');
  const opened = secrets.openConfig(raw);
  if (secrets.hasPlaintext(raw)) {
    // 仅在加密及原子保存成功后清除明文；系统暂不可加密时保留原文件，保存仍会明确报错。
    try { saveConfig(opened); } catch { /* 不把迁移失败当成空配置 */ }
  }
  return opened;
}

/**
 * 供「读-改-写」使用的配置读取。
 *
 * 首次运行使用空对象；JSON 损坏复用备份回退逻辑并原子修复主文件。
 * 权限或占用等读取失败仍抛给调用方，避免把「读不到」当空配置覆盖。
 *
 * BOM 必须剥：Windows 上用记事本手改过 config.json 就会带 ﻿，
 * 直接 JSON.parse 会抛 Unexpected token，让调用方误判成「配置读不到」。
 */
function readConfigJsonForUpdate() {
  try {
    return openConfigJson(readConfigText(getConfigPath(), { always: true }));
  } catch (error) {
    if (error && error.code === 'ENOENT') return {};
    if (error instanceof SyntaxError) {
      // 备份在但读不到：现在修只会写出一份空白设置，先报错，稍后再试。
      let recovered = {};
      try { recovered = openConfigJson(readConfigText(getConfigPath() + '.bak', { always: true })); }
      catch (bakError) { if (bakError.code !== 'ENOENT' && !(bakError instanceof SyntaxError)) throw bakError; }
      // 两份都坏、只能从空白开始时，坏的主文件先留一份。
      if (!Object.keys(recovered).length) fs.copyFileSync(getConfigPath(), `${getConfigPath()}.corrupt-${Date.now()}`);
      // 只修复主文件；备份中的旧 Key 已由读取迁移处理，无 Key 的备份保留原字节及 BOM。
      const sealed = require('./own-api-secrets').sealConfig(recovered);
      require('./atomic-write').writeFileAtomic(fs, getConfigPath(), JSON.stringify(sealed, null, 2));
      clearConfigCache();
      return recovered;
    }
    throw error;
  }
}

/**
 * 获取配置值（优先级：env > config.json > default）
 */
function getConfigValue(key, envKey, configPath, defaultValue) {
  // 1. 环境变量
  if (process.env[envKey]) {
    return process.env[envKey];
  }

  // 2. config.json
  const config = loadConfigJson();
  const configValue = configPath.split('.').reduce((obj, k) => obj && obj[k], config);
  if (configValue !== undefined && configValue !== null && configValue !== '') {
    return configValue;
  }

  // 3. 默认值
  return defaultValue;
}

/**
 * 规范化 base URL（去掉末尾斜杠）
 */
function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function defaultCodexSubscriptionProfiles() {
  return [
    { id: 'default', label: '主账号', home: '' },
    { id: 'second', label: '新账号', home: path.join(process.env.CLAUDE_HUB_HOME_DIR || os.homedir(), '.codex-profiles', 'second') },
  ];
}

function normalizeCodexSubscriptionProfiles(profiles) {
  const byId = new Map(defaultCodexSubscriptionProfiles().map(p => [p.id, p]));
  if (Array.isArray(profiles)) {
    for (const p of profiles) {
      if (!p || typeof p !== 'object') continue;
      const id = String(p.id || '').trim();
      if (!id) continue;
      byId.set(id, {
        id,
        label: String(p.label || p.name || id).trim() || id,
        home: String(p.home || '').trim(),
        ...(require('./codex-browser-login').validBrowserIdentity(p.browserIdentity) ? {browserIdentity:p.browserIdentity} : {}),
        ...(typeof p.createdAt === 'string' ? {createdAt:p.createdAt} : {}),
      });
    }
  }
  return [...byId.values()];
}

// 导出配置值（惰性求值，首次访问时计算）
let _cachedConfig = null;
let _cachedReady = false; // 缓存算出时应用是否已就绪：就绪前的那份在就绪后作废重读一次

function getConfig() {
  const ready = secretsReady();
  if (_cachedConfig && (_cachedReady || !ready)) return _cachedConfig;
  const busyBefore = _busyReads;
  const rawConfig = loadConfigJson();
  const codexProvider = (rawConfig.providers && rawConfig.providers.codex) || {};
  const codexSubscriptionProfiles = normalizeCodexSubscriptionProfiles(codexProvider.subscription_profiles);

  _cachedConfig = {
    unifiedTools: rawConfig.unifiedTools !== false,
    codeagentPrefixBranch: rawConfig.experiments?.codeagentPrefixBranch !== false,
    sessionModelUnavailablePolicy: require('./session-model-pin').unavailablePolicy(rawConfig.experiments?.sessionModelUnavailablePolicy),
    acp: rawConfig.acp || {},
    proxy: getConfigValue('proxy', 'CLAUDE_PROXY', 'proxy.http', DEFAULTS.proxy),
    claudeBackend: getConfigValue('claudeBackend', 'HUB_CLAUDE_BACKEND', 'providers.claude.backend', DEFAULTS.claude_backend),
    claudeSubscriptionProfile: getConfigValue('claudeSubscriptionProfile', 'HUB_CLAUDE_PROFILE', 'providers.claude.subscription_profile', 'default'),
    claudeSubscriptionProfiles: require('./claude-subscription-profiles').normalizeProfiles(rawConfig.providers?.claude?.subscription_profiles),
    claudeApiKey: getConfigValue('claudeApiKey', 'HUB_CLAUDE_API_KEY', 'providers.claude.api_key', ''),
    claudeApiBaseUrl: normalizeBaseUrl(getConfigValue('claudeApiBaseUrl', 'HUB_CLAUDE_API_BASE_URL', 'providers.claude.base_url', DEFAULTS.claude_api_base_url)),
    claudeApiModel: getConfigValue('claudeApiModel', 'HUB_CLAUDE_API_MODEL', 'providers.claude.model', DEFAULTS.claude_api_model),
    deepseekApiKey: getConfigValue('deepseekApiKey', 'DEEPSEEK_API_KEY', 'providers.deepseek.api_key', ''),
    // 新建 DeepSeek（Claude Code）会话上次选的接入方式：tokenplan（默认）/ api。
    deepseekRoute: require('./deepseek-claude-profile.js').preferredRoute(rawConfig),
    codexBackend: getConfigValue('codexBackend', 'HUB_CODEX_BACKEND', 'providers.codex.backend', DEFAULTS.codex_backend),
    codexSubscriptionProfile: getConfigValue('codexSubscriptionProfile', 'HUB_CODEX_PROFILE', 'providers.codex.subscription_profile', DEFAULTS.codex_subscription_profile),
    codexSubscriptionProfiles,
    antigravitySubscriptionProfile: getConfigValue('antigravitySubscriptionProfile', 'HUB_ANTIGRAVITY_PROFILE', 'providers.antigravity.subscription_profile', 'default'),
    antigravitySubscriptionProfiles: require('./antigravity-subscription-profiles').normalizeProfiles(rawConfig.providers?.antigravity?.subscription_profiles),
    codexAccountSwitchScope: codexProvider.switch_scope === 'launch' ? 'launch' : 'live',
    codexApiKey: getConfigValue('codexApiKey', 'HUB_CODEX_API_KEY', 'providers.codex.api_key', ''),
    codexApiBaseUrl: normalizeBaseUrl(getConfigValue('codexApiBaseUrl', 'HUB_CODEX_API_BASE_URL', 'providers.codex.base_url', DEFAULTS.codex_api_base_url)),
    codexApiModel: getConfigValue('codexApiModel', 'HUB_CODEX_API_MODEL', 'providers.codex.model', DEFAULTS.codex_api_model),
    codexApiProvider: getConfigValue('codexApiProvider', 'HUB_CODEX_API_PROVIDER', 'providers.codex.provider', DEFAULTS.codex_api_provider),
    codexApiWireApi: codexProvider.wire_api || 'responses',
    // 每个 CLI 的默认模型。对象类型，不走 getConfigValue（那条路是给标量用的）。
    defaultModels: (rawConfig.models && rawConfig.models.defaults) || DEFAULTS.models_defaults,
    modelContextOverrides: require('./unified-model-pool').normalizeContextOverrides(rawConfig.models?.contextOverrides),
    launchDefaults: require('./launch-defaults').readLaunchDefaults({ launchDefaults: rawConfig.launch?.defaults }),
    uiToolFoldThreshold: parseInt(getConfigValue('uiToolFoldThreshold', 'HUB_UI_TOOL_FOLD', 'ui.tool_fold_threshold', DEFAULTS.ui_tool_fold_threshold), 10),
    uiCodeFoldThreshold: parseInt(getConfigValue('uiCodeFoldThreshold', 'HUB_UI_CODE_FOLD', 'ui.code_fold_threshold', DEFAULTS.ui_code_fold_threshold), 10),
    cardFontSize: normalizeCardFontSize(getConfigValue('cardFontSize', 'HUB_UI_CARD_FONT_SIZE', 'ui.card_font_size', DEFAULTS.ui_card_font_size)),
    cardFontFamily: normalizeCardFontFamily(getConfigValue('cardFontFamily', 'HUB_UI_CARD_FONT_FAMILY', 'ui.card_font_family', DEFAULTS.ui_card_font_family)),
    cardOpenAt: require('./card-display-config').normalizeCardOpenAt(getConfigValue('cardOpenAt', 'HUB_UI_CARD_OPEN_AT', 'ui.card_open_at', 'question')),
    cardSelectionAsk: require('./card-display-config').normalizeCardSelectionAsk(getConfigValue('cardSelectionAsk', 'HUB_UI_CARD_SELECTION_ASK', 'ui.card_selection_ask', true)),
    // 新建会话默认工作目录（Hub 设置）。环境变量 AI_HUB_WORKSPACE_ROOT 优先，由 core/storage-roots.js 处理。
    defaultWorkspaceRoot: typeof rawConfig.workspace?.default_root === 'string' ? rawConfig.workspace.default_root.trim() : '',
    workFileRoot: typeof rawConfig.work_files?.root === 'string' ? rawConfig.work_files.root.trim() : '',
    workFileRootHistory: Array.isArray(rawConfig.work_files?.history) ? rawConfig.work_files.history : [],
    // Claude / Codex 的会话后端。默认 pty（真实 CLI + 卡片旁读）；native 只是回退开关。
    agentRuntime: getConfigValue('agentRuntime', 'CLAUDE_HUB_AGENT_RUNTIME', 'runtime.agent', 'pty'),
    // The selector has always written this key only on change. Old configs with no key use the new default.
    codeagentRunMode: require('./codeagent-run-mode').configuredRunMode(rawConfig.runtime?.codeagentRunMode),
    codeagentRunModeExplicit: require('./codeagent-run-mode').hasRunModePreference(rawConfig.runtime?.codeagentRunMode),
    // 组队与群聊 CodeAgent 成员的运行方式：card（卡片，每成员一个专用 serve，默认）/ pty（终端，全局关停）。
    memberRunMode: require('./codeagent-run-mode').normalizeMemberRunMode(rawConfig.runtime?.memberRunMode),
    cardRunModes: require('./card-run-mode').cardModesFrom(rawConfig.runtime?.cardRunModes),
    // 哪几家在配置里显式写过卡片 / 终端偏好（群聊 DSH 成员没写过时跟随结构化开关，core/card-run-mode.js groupChatCardDefault）。
    cardRunModesSet: require('./card-run-mode').cardModesSet(rawConfig.runtime?.cardRunModes),
    // 群聊成员走卡片 / 结构化的发版开关（DSH、Claude 各一个；出厂默认与归一见 core/card-run-mode.js normalizeGroupChatSwitches）。
    groupChatCardMembers: require('./card-run-mode').normalizeGroupChatSwitches(rawConfig.runtime?.groupChatCardMembers),
    // CodeAgent-Lite 体验补齐的退路开关（core/codeagent-lite-parity.js）：runtime.liteParity.<开关> = false 退回旧行为。
    liteParity: require('./codeagent-lite-parity').normalizeLiteParity(rawConfig.runtime?.liteParity),
    // 不读旧的全局 runtime.structuredPrimary 布尔，也不读环境变量（只影响之后新建的会话）。
    structuredPrimaryByKind: require('./channel/registry').normalizeStructuredSwitches(rawConfig.runtime?.structuredPrimaryByKind),
    agentContextWindows: require('./agent-context-windows').normalized(rawConfig.runtime?.agentContextWindows),
    // Only an explicit false turns the watchdog off; an absent or malformed
    // value keeps CLI-parity behaviour rather than silently disabling it.
    claudeQuotaAutoResume: String(getConfigValue('claudeQuotaAutoResume', 'HUB_CLAUDE_QUOTA_AUTO_RESUME',
      'providers.claude.quota_auto_resume', DEFAULTS.claude_quota_auto_resume)) !== 'false',
    // 回答完成通知；飞书接收对象可由 config.json 或 HUB_NOTIFY_FEISHU_TARGET 提供。
    notifications: normalizeNotificationConfig(rawConfig.notifications),
    // 工作台运维：服务器健康检查和安全恢复 worktree 根目录。
    operations: normalizeOperationsConfig(rawConfig.operations),
    // 负责人组队（main/team/service.js）：autoApproveLeads（默认开，false 关回人工批准）。
    team: rawConfig.team && typeof rawConfig.team === 'object' && !Array.isArray(rawConfig.team) ? { ...rawConfig.team } : {},
    // config.json 的 providers.codeagent（指定 CodeAgent 目录 configDir、命令 command、提问拦截 choiceGate 等）：v5.3.0 起
    // core/codeagent-config.js、core/auto-dispatch-rules.js 等都按 getConfig().providers.codeagent 读，但这里从没带上，
    // 写了也一直不生效（2026-12-22 复现）。只透传 codeagent 这一份的浅拷贝；其余 providers（含密钥）仍只经上面拍平的字段给出。
    providers: { codeagent: rawConfig.providers && rawConfig.providers.codeagent && typeof rawConfig.providers.codeagent === 'object'
      && !Array.isArray(rawConfig.providers.codeagent) ? { ...rawConfig.providers.codeagent } : {} },
  };

  const config = require('./company-api-config').applyCompanyConfig(_cachedConfig, rawConfig);
  // 应用就绪前 safeStorage 解不开自有接口的 Key（会被当成「要重新填写」）：就绪前算出的那份只在就绪前复用，就绪后作废重读一次（复审 P2：避免就绪前反复读盘）。
  // 2026-11-28 Hermes 界面端到端实测：重开 Hub 后自有接口的 Key 变空，恢复的会话被接口拒绝。
  _cachedReady = ready;
  // 读的途中有哪一遍因占用没读到：这份只供这一次用，下次重读，不让备份值或空白默认值留到软件关掉为止。
  if (_busyReads !== busyBefore) _cachedConfig = null;
  return config;
}
function isConfigCacheClean() { return _cachedConfig !== null; }
function secretsReady() {
  try { const { app } = require('electron'); return !app || typeof app.isReady !== 'function' || app.isReady(); } catch { return true; }
}

/**
 * 清除缓存（用于测试或配置更新后重新加载）
 */
function clearConfigCache() {
  _cachedConfig = null;
}

/**
 * 保存配置到 config.json
 */
function saveConfig(config) {
  const configPath = path.join(getHubDataDir(), 'config.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const secrets = require('./own-api-secrets');
  const text = JSON.stringify(secrets.sealConfig(config), null, 2);
  const write = require('./atomic-write').writeFileAtomic;
  // 备份也走同一存储边界，避免迁移时把旧明文复制进 .bak。
  let previous = text;
  try { previous = JSON.stringify(secrets.sealConfig(readConfigText(configPath, { always: true })), null, 2); }
  catch (error) { if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error; }
  write(fs, configPath + '.bak', previous);
  write(fs, configPath, text);
  clearConfigCache();
}

/**
 * 获取 config.json 路径
 */
function getConfigPath() {
  return path.join(getHubDataDir(), 'config.json');
}

/**
 * 检查是否缺少必要配置（用于首次启动向导）
 */
function checkMissingConfig() {
  const config = getConfig();
  const missing = [];

  // DeepSeek 是可选功能，不强制要求
  // 但如果用户想用，需要配置
  if (!config.deepseekApiKey) {
    missing.push({ key: 'deepseek', label: 'DeepSeek API Key', required: false });
  }

  return missing;
}

function structuredPrimaryFor(config, kind) {
  return require('./channel/registry').structuredEnabledFor(kind, config?.structuredPrimaryByKind);
}

/** 写回某家开关（只接受布尔；其余家保持原值）。返回新的 runtime 段。 */
function withStructuredPrimaryInJson(raw, family, enabled) {
  const registry = require('./channel/registry');
  if (!registry.FAMILIES.includes(family)) throw new Error('未知的结构化家族：' + family);
  const runtime = raw && typeof raw.runtime === 'object' && !Array.isArray(raw.runtime) ? raw.runtime : {};
  // 只写这一家：其余没存过的家继续跟随默认值（不把当下的默认值冻结进配置）。
  const current = registry.savedStructuredSwitches(runtime.structuredPrimaryByKind);
  return { ...raw, runtime: { ...runtime, structuredPrimaryByKind: { ...current, [family]: enabled === true, defaultsRev: registry.STRUCTURED_DEFAULTS_REV } } };
}

module.exports = {
  normalizeCodexSubscriptionProfiles,
  structuredPrimaryFor,
  withStructuredPrimaryInJson,
  getConfig,
  isConfigCacheClean,
  clearConfigCache,
  saveConfig,
  getConfigPath,
  readConfigJsonForUpdate,
  checkMissingConfig,
  DEFAULTS,
};
