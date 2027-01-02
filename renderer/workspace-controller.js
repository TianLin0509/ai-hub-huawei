'use strict';

(function () {
  const { ipcRenderer } = require('electron');
  const codeagentSetup = require('./codeagent-setup').createCodeAgentSetup({ document, ipcRenderer });
  const companyApi = require('../core/company-api-config');
  const companyApiKind = kind => companyApi.isCompany() && companyApi.KINDS.includes(kind);
  const companyApiModels = Object.create(null);
  const companyApiBackend = Object.create(null);
  // 启动中心模型卡（renderer/launch-model-cards.js）：每个工具保存的来源、本次打开里点选的卡、反代状态。
  const modelCards = require('./launch-model-cards');
  const createOutcome = require('./session-create-outcome');
  const companyProvider = Object.create(null);
  let dshImportAvailable = false;
  const companyPick = Object.create(null);
  let companyProxyStatus = null;
  const companyPickModel = kind => pickModelOf(kind, companyPick[kind]);
  const pickModelOf = (kind, pick) => {
    if (!pick) return '';
    if (pick.source === 'company') return pick.model;
    if (pick.source === 'api') return pick.model;
    if (pick.source === 'gateway') return pick.model;
    // 自有接口配了多个模型时，点的哪张卡就用哪个模型（R45）。
    if (pick.source === 'own' && pick.model) return pick.model;
    if (companyProvider[kind]?.apiProfiles?.length) return '';
    const own = companyProvider[kind]?.own;
    return own && own.backend === 'api' ? own.model || '' : '';
  };
  const launchModelOptions = kind => companyApiKind(kind) ? (companyApiModels[kind] || []) : modelOptionsFor(kind);
  // 选中的 API 源卡在摘要里显示源的名字（R2）。
  const gatewaySourceLabel = (kind, pick) => {
    if (!pick?.gatewayId || pick.gatewayId === 'default') return companyProvider[kind]?.gatewayLabel || 'API 网关';
    return modelCards.apiSources(companyProvider[kind]).find(s => s.id === pick.gatewayId)?.label || 'API 网关';
  };
  // 打开启动中心时默认选的卡（R49 审查 P1-2）：「设为默认」存下的模型在当前卡里就选它，否则用保存的来源和模型（上次选的）。
  // remembered：这个工具有没有「上次的选择」（有就不按 Hub 默认模型挑卡）；创建流程传点「创建」时固定下来的那份，不读当前窗口。
  const companyDefaultPick = (kind, codeagentInstalled = require('./codeagent-preference').detectedInstalled(), remembered = tuningMemory.has(kind)) =>
    modelCards.defaultPick(kind, companyProvider[kind], { codeagentInstalled, preferred: remembered ? '' : (hubDefaultModels[kind] || ''), status: companyProxyStatus });
  const accountRisk = require('./account-risk-state');
  // 字段说明：纯说明进标签旁的 ⓘ 悬停卡，要处理的提示才留在原位（renderer/launch-field-hint.js，2026-11-22）。
  const fieldHint = require('./launch-field-hint');
  fieldHint.installHintClickGuard(document);
  const path = require('path');
  const {
    modelOptionsFor,
    DEFAULT_MODEL_BY_KIND,
    setRuntimeModelOptions,
  } = require('../core/model-options.js');
  const {
    resolveDefaultModel,
  } = require('../core/default-model-preference.js');
  const { readLaunchDefaults } = require('../core/launch-defaults.js');
  const { defaultCodexContextWindow } = require('../core/codex-context-window.js');
  const { DEFAULT_EFFORT, DEFAULT_EFFORT_BY_KIND, DEFAULT_MCP_BY_KIND,
    DEFAULT_CODEX_SPEED_BY_KIND, defaultEffortFor } = require('../core/session-creation-defaults.js');

  const KIND_LABELS = {
    ...require('../core/acp-profiles').LABELS,
    claude: 'Claude Code',
    gemini: 'Antigravity CLI',
    codex: 'Codex CLI',
    deepseek: 'DeepSeek',
    // 旧 Claude Code 标签仅用于兼容；新建 DeepSeek 统一映射到 DSH。
    'deepseek-claude': 'DeepSeek · Claude Code',
    kimi: 'Kimi Code · K3',
    codeagent: 'CodeAgent · 公司内网',
    powershell: 'PowerShell',
  };

  const WORKSPACE_TIER_LABELS = {
    root: '组织根·不可用',
    category: '领域工作区',
    scratch: '临时工作区',
    project: '项目工作区',
    external: '外部工作区',
  };

  // 三个 kind 有"速度/质量"档位可调：Claude 走 CLI 的 --effort，
  // Codex 与新版 DeepSeek（同一条 codex runtime）走 -c model_reasoning_effort。
  // 两边的合法枚举不一样：Claude 是固定表，Codex 按模型目录取值（部分模型有 ultra）。
  const EFFORT_KINDS = new Set(['claude', 'codex', 'deepseek', 'codeagent', 'deepseek-claude']);
  const EFFORT_PICKER = require('../core/distribution').featureEnabled('launchEffort');
  // 公司版 10-30 起整组不给选思考强度；CodeAgent 例外（2026-12-13 产品负责人：启动中心要能选思考深度，精简默认低档）。
  const effortPickerFor = kind => EFFORT_PICKER || kind === 'codeagent';
  // 公司版群聊成员思考强度：传不到模型的线路不给下拉，在同一位置显示这一行说明（#2990）。
  const EFFORT_UNSUPPORTED_TEXT = '这条线路不支持调思考强度';
  // 公司模型反代上游只认 low / medium / high，更高档位会被收窄到 high（core/company-proxy/adapters.mjs:65,81-83,233-238）。
  const COMPANY_PROXY_EFFORTS = new Set(require('../core/api-source-route').COMPANY_PROXY_EFFORTS);
  const LAUNCH_LAYOUT_C = require('../core/distribution').featureEnabled('accounts');
  const PROJECT_LIBRARY = require('../core/distribution').featureEnabled('projectLibrary');
  // CodeAgent 不在内：它的 CLI 挡不住用户级 MCP（2026-10-15 公司真机实测 --strict-mcp-config 无效），
  // 选「精简 / 无」只会把 Hub 自己的工具关掉，用户级 MCP 照样全部加载；所以不给它这个下拉，一律按完整挂载。
  const MCP_KINDS = new Set(['claude', 'codex', 'deepseek', 'deepseek-claude']);
  // 新建面板上只有一个「DeepSeek」按钮；DeepSeek 新建别名统一使用 DSH。
  const DEEPSEEK_PANEL_KINDS = new Set(['deepseek', 'deepseek-acp', 'deepseek-claude']);
  const DEEPSEEK_ROUTE_KINDS = new Set(['deepseek-acp', 'deepseek-claude']);
  const deepseekProfile = require('../core/deepseek-claude-profile.js');
  // 这个开关只表示 Claude Code 的 fastMode；Codex 的 fast 是另一套
  const FAST_KINDS = new Set(['claude']);
  // 2026-09-05：Claude Fast 默认关闭。它更快出字，但交互式会话可能不落 transcript
  // （2026-06-11 实测），当默认值弊大于利；要用的人自己勾。
  const DEFAULT_FAST_MODE = false;
  // 跟 Claude 的 fastMode 完全两套机制，所以两个 kind 走两个不同控件。
  const CODEX_TIER_KINDS = new Set(['codex', 'deepseek']);
  // 2026-09-05：Claude / Codex 两家默认降到 high。max 在日常任务上只是更慢更贵，
  // 需要时用户仍可在弹窗里手动往上调。DeepSeek 未被点名，保持原来的 max。
  const CLAUDE_EFFORT_OPTIONS = [
    ['max', 'max · 最强'],
    ['xhigh', 'xhigh'],
    ['high', 'high · 深入思考'],
    ['medium', 'medium · 省额度'],
    ['low', 'low · 最省'],
  ];
  // Codex 的档位按模型下发（gpt-5.6-sol 有 ultra，5.5 只到 xhigh），
  // 开弹窗时向 main 要一次真实目录；拿不到就用这份保守兜底。
  const CODEX_EFFORT_FALLBACK = ['low', 'medium', 'high', 'xhigh', 'max'];
  const CODEX_EFFORT_HINTS = {
    low: '最快，推理最浅',
    medium: '速度与深度平衡',
    high: '更深的推理',
    xhigh: '超高推理深度',
    max: '最大推理深度',
    ultra: '最大推理 + 自动任务分派',
  };
  let chatgptCatalog = null;
  let codexTuningCatalog = null;
  let claudeModelCatalog = null;
  const codexCatalogInFlight = new Map();
  let codexAccounts = [];
  let claudeAccounts = [];
  let antigravityAccounts = [];
  let antigravityAccountId = 'default';
  let claudeAccountId = 'default';
  let claudeBackend = companyApi.isCompany() ? 'api' : 'subscription';
  let codexAccountId = '';
  // CodeAgent accounts share availability and labels with the company account page.
  const companyAccounts = require('../core/distribution').target === 'company';
  const { accountState, accountOptionLabel, usableAccounts, accountChoiceValue, accountChoiceSelection } = require('./codeagent-account-state');
  const { renderAccountControl } = require('./codeagent-accounts-view');
  const CODEAGENT_ACCOUNT_KEY = 'hub.codeagent.account';
  let codeagentPool = { usable: 0, accounts: [], personal: {} };
  let codeagentPoolError = '';
  // 三种：personal 个人账号；pool 号池自动挑号；pool-manual 号池里手动选一个号（2026-10-16 用户要求）。
  const CODEAGENT_POOL_PICK_KEY = 'hub.codeagent.poolPick';
  let codeagentAccount = (() => { try { const v = localStorage.getItem(CODEAGENT_ACCOUNT_KEY); return v === 'pool' || v === 'pool-manual' ? v : 'personal'; } catch { return 'personal'; } })();
  let codeagentPoolPick = (() => { try { return localStorage.getItem(CODEAGENT_POOL_PICK_KEY) || ''; } catch { return ''; } })();
  // 所选账号不选具体模型时启动会用的模型（主进程 codeagent:models 的 defaultModel）：「沿用」那一项就写成它（2026-10-19 用户：
  // 选了号，模型下拉只列这个号能用的模型、默认选中这个号的默认模型）。为空表示说不定（比如号池自动挑号、各号默认不同）。
  // 2026-10-22（用户报「个人账号建 codeagent 报 API deepseek 错误」）：个人账号的清单权威且只有一个模型时主进程也把它报上来，
  // 启动中心按它启动（session-manager），所以这东西同时是「摘要里写哪个模型」的来源（tuningTag）和「启动用哪个模型」的承诺，
  // 两处必须同一口径——摘要写空就是不承诺，那也确实是按配置里写的起。
  let codeagentDefaultModel = '';
  let codeagentCatalog = null;
  let codeagentLiveUsable = null;
  // 这个号用不了的模型（main codeagent:models 标 unavailable 的，core/codeagent-models.js unavailableModels）：不进可选清单，
  // 下拉最后单列「暂不可用」一组，选了只说明原因（2026-11-19 反馈：模型列表只保留能用的）。
  let codeagentUnavailableOptions = [];
  const UNAVAILABLE_PREFIX = '\u0001unavailable:';
  // 用户在启动中心明确选了「跟随 CodeAgent」那一项：这次不套 Hub 设的默认模型。
  let codeagentFollowCli = false;
  let codeagentUnavailableNote = '';
  // Hub 里「设为默认」的 CodeAgent 模型在这个号当前清单里对应的那一项（大小写、w3/ 前缀、-Auto 后缀及已下线构建戳继任者同 core hubDefaultModel）。
  function codeagentHubDefaultOption(options) {
    const saved = String(hubDefaultModels.codeagent || '');
    if (!saved) return null;
    const bare = saved.replace(/^(?:w3|built-in|builtin)\//i, '');
    const find = name => options.find(option => option.id.toLowerCase() === name.toLowerCase() && !option.provider)
      || options.find(option => option.id.toLowerCase() === name.toLowerCase());
    const direct = find(saved) || find(bare) || find(bare + '-Auto');
    if (direct) return direct;
    try {
      const { findRetiredBuildSuccessor } = require('../core/model-name-match');
      const dedupe = list => [...new Set(list.filter(Boolean))];
      const builtInIds = dedupe(options.filter(o => !o.provider).map(o => o.id));
      const allIds = dedupe(options.map(o => o.id));
      const successor = (builtInIds.length && findRetiredBuildSuccessor(bare, builtInIds))
        || findRetiredBuildSuccessor(bare, allIds);
      if (successor) return find(successor) || null;
    } catch { /* 匹配出错时按未命中处理 */ }
    return null;
  }
  const codeagentModelLabel = id => { try { return require('../core/codeagent-models').modelLabel(id); } catch { return id; } };
  // 个人账号的登录状态（号池列表里的 personal.state）：不是 ready 时在账号下拉和说明里写出来。
  const personalStateText = () => accountState(codeagentPool.personal, { personal: true }).detail || '';
  const usablePoolAccounts = () => usableAccounts(codeagentPool.accounts);
  // 自动挑号的候选：号池能用的号，再加能用的个人账号（排在最后，其他号都不可用时才轮到它；主进程 pickAutoChoice 定）。
  const personalAutoUsable = () => { const p = codeagentPool.personal || {}; return p.state === 'ready' && !p.avoid; };
  const autoCandidateCount = () => usablePoolAccounts().length + (personalAutoUsable() ? 1 : 0);
  // 账号选择默认读当前窗口；创建流程传点「创建」时固定下来的那份（account、poolPick），号池状态仍按最新读到的算。
  const codeagentPoolRequested = (account = codeagentAccount) => account === 'pool' || account === 'pool-manual';
  const codeagentUsesPool = (account = codeagentAccount) => codeagentPoolRequested(account) && usablePoolAccounts().length > 0;
  const codeagentManualPick = (account = codeagentAccount, poolPick = codeagentPoolPick) => {
    if (account !== 'pool-manual' || !codeagentUsesPool(account)) return '';
    const list = usablePoolAccounts();
    return (poolPick ? list.find(a => a.id === poolPick) : list[0])?.id || '';
  };
  const codeagentSelectionUnavailable = (kind = selectedKind, account = codeagentAccount, poolPick = codeagentPoolPick) => kind === 'codeagent' && codeagentPoolRequested(account)
    && (account === 'pool' ? autoCandidateCount() === 0 : !codeagentUsesPool(account) || !codeagentManualPick(account, poolPick));
  // 公司模型（经本机反代）的 Claude Code / Codex / DSH 也选账号（2026-11-07 用户：和 CodeAgent 一致）：自动挑号 / 个人账号 / 号 N，
  // 和 CodeAgent 的选择分开记（renderer/company-proxy-account-view.js）。团队共享主机上号由主机分配，不显示。
  const companyProxyAccountView = require('./company-proxy-account-view');
  const CATALOG_LIMIT_MS = 60000;
  const withinLimit = (work, ms, message) => { let timer; return Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]).finally(() => clearTimeout(timer)); };
  const rememberedCompanyChoice = () => { try { return companyProxyAccountView.normalizeChoice(localStorage.getItem(companyProxyAccountView.STORAGE_KEY)); } catch { return 'auto'; } };
  let companyProxyChoice = rememberedCompanyChoice();
  const companyAccountShown = (kind = selectedKind, pick = companyPick[kind]) => companyApiKind(kind) && !companyProxyStatus?.shared
    && (pick ? pick.source === 'company' : companyApiBackend[kind] === 'proxy');
  const companyAccountState = (kind = selectedKind, pick = companyPick[kind], choice = pick?.personalOnly ? 'personal' : companyProxyChoice) =>
    companyProxyAccountView.describe({ pool: codeagentPool, model: pickModelOf(kind, pick), choice, escapeHtml, proxy: companyProxyStatus });
  let codexBackend = companyApi.isCompany() ? 'api' : 'subscription';
  // DeepSeek 接入：上次选的方式（Hub 配置记住，默认 Token Plan）+ 两条线各自是否有 Key。
  let deepseekRoute = deepseekProfile.DEFAULT_ROUTE;
  let configuredDeepseekRoute = deepseekProfile.DEFAULT_ROUTE;
  let deepseekRoutes = null;
  // pi（r39）：pi:status 的结果（装没装、可用线路）；piInstalling 时按钮显示进度。
  let piStatus = null;
  // opencode（2026-11-26）：opencode:status 的结果；opencodeInstalling 时按钮显示进度。
  let opencodeStatus = null;
  let opencodeInstalling = false;
  // Hermes（2026-11-28）：hermes:status 的结果；hermesInstalling 时按钮显示进度。
  let hermesStatus = null;
  let hermesInstalling = false;
  // Kimi Code（2026-12-08）：kimi:status 的结果（装没装、哪些 Hub 模型线路）；kimiInstalling 时按钮显示进度。
  let kimiStatus = null;
  let kimiInstalling = false;
  // Qwen Code（2026-12-08）：qwen:status 的结果（装没装、哪些 Hub 模型线路）；qwenInstalling 时按钮显示进度。
  let qwenStatus = null;
  let qwenInstalling = false;
  // ZCode 公司版（2026-12-12）：zcode:status 的结果（装没装、公司线路的模型）；只在公司版且开关开着时有（ZCODE_ON）。
  const ZCODE_ON = (() => { try { return require('../core/distribution').target === 'company' && require('../core/company-ai-policy').ZCODE_COMPANY_ENABLED === true; } catch { return false; } })();
  let zcodeStatus = null;
  let zcodeInstalling = false;
  let piInstalling = false;
  let deepseekRouteTouched = false;
  function panelKind(kind) {
    if (DEEPSEEK_PANEL_KINDS.has(kind)) return 'deepseek-acp';
    if (kind === 'codeagent-lite') return 'codeagent';
    return KIND_LABELS[kind] ? kind : null;
  }
  function applyLaunchKind(kind) {
    selectedKind = panelKind(kind);
    codeagentCardOnce = false;
    return selectedKind;
  }
  // 缺 Key 的一条：置灰并写原因。读不到配置时不预判（创建时主进程会如实报错）。
  function deepseekRouteStatus(route) {
    const entry = deepseekRoutes && deepseekRoutes[route];
    return entry ? { available: entry.available !== false, reason: entry.reason || '' } : { available: true, reason: '' };
  }
  async function saveDeepseekRoute(route) {
    const normalized = deepseekProfile.normalizeRoute(route);
    if (!normalized) return null;
    deepseekRoute = normalized;
    deepseekRouteTouched = true;
    tuningTouchedByUser = true;
    return normalized;
  }
  let accountSaving = false;
  let pendingAccountId = '';
  // Per-launch pick from the launch ranking; the saved default stays untouched
  // until the user chooses an account by hand.
  let claudeRanking = null;
  let claudeAccountTouched = false;
  let accountReadError = '';
  let accountNotice = '';
  let configReadRevision = 0;
  let claudeCatalogInFlight = null;
  // 2026-08-29 起三家统一默认 none：一个 MCP 都不加载，要用哪个当场选。
  // 起因是 wireless-sim 这个 MCP 每个进程恒定提交 2.66 GB（实占只有 20–30 MB），
  // Claude 原来默认 full，13 个会话就吃掉 34.6 GB 提交内存。
  const MCP_OPTIONS = {
    claude: [
      ['none', 'None · 不加载工具'],
      ['browser', 'Browser · 浏览器工具'],
      ['lean', 'Lean · 工作区与群聊'],
      ['full', 'Full · 全部全局工具'],
    ],
    codex: [
      ['none', 'None · 不加载工具'],
      ['lean', 'Lean · 工作区与群聊'],
      ['browser', 'Browser · 浏览器工具'],
      ['full', 'Full · 全部全局工具'],
    ],
  };
  // 2026-09-05：Codex 的 fast（service_tier=priority）默认关掉 —— 用户要的是
  const EFFORT_LABEL_BY_KIND = {
    claude: '思考强度 (--effort)',
    codex: '思考强度 (reasoning effort)',
    deepseek: '思考强度 (reasoning effort)',
    'deepseek-claude': '思考强度 (--effort)',
  };
  // 用户按 kind 调过的档位记在这里，切回来时不必重选。
  const tuningMemory = new Map();
  let taskModes = null;
  function currentTaskMode() {
    // 组队成员有自己的配置，主进程也不会给成员附加独立会话的任务指令。
    if (!taskModes || codeagentTeamMember()) return undefined;
    const mode = taskModes.current(selectedKind, hubLaunchDefaults, hubDefaultModels);
    if (mode === 'native' && (codeagentRemoteSelected() || guardChecked())) return taskModes.initial(selectedKind, hubLaunchDefaults, hubDefaultModels);
    return mode;
  }
  // CodeAgent 的思考档跟着任务档走（2026-12-13 产品负责人定「精简默认用低档」；标准沿用 AI 默认）：
  // 本轮面板里用户亲手改过思考强度就照手选的，返回 null；选项里没有这一档也返回 null，交给原有回落。
  // kind、touched、taskMode 默认读当前窗口；建会话时传点「创建」时固定下来的那份（settleCreatePlan）。
  function codeagentModeEffort(options, kind = selectedKind, touched = effortTouchedByUser, taskMode = currentTaskMode()) {
    if (kind !== 'codeagent' || touched) return null;
    const want = defaultEffortFor('codeagent', { taskMode: taskMode || '' });
    return (options || []).some(([value]) => value === want) ? want : null;
  }
  // 外接工具只对本机 CodeAgent 卡片（精简 / 标准）有这一项；没手动选时精简 = 不加载、标准 = 加载（用到才启动）。
  function codeagentToolsApplies() {
    return selectedKind === 'codeagent' && !codeagentTeamMember() && !codeagentRemoteSelected()
      && effectiveCodeagentRunMode() === 'serve' && currentTaskMode() !== 'native';
  }
  function codeagentToolsValue() {
    if (!codeagentToolsApplies()) return '';
    return codeagentToolsChoice || (currentTaskMode() === 'lean' ? 'none' : 'all');
  }
  function selectCodeagentTools(value) {
    if (submitting || !codeagentToolsApplies() || !['none', 'all'].includes(value)) return;
    codeagentToolsChoice = value;
    paint();
  }
  function selectTaskMode(mode) {
    if (mode === 'native' && (codeagentRemoteSelected() || guardChecked())) return;
    if (submitting || codeagentTeamMember() || !taskModes?.pick(selectedKind, mode)) return;
    // 另记本次选择，不影响模型、思考与工具，也不妨碍异步清单到达后恢复上次的模型。
    paint();
  }
  const MCP_PROFILE_LABELS = {
    none: 'No MCP',
    lean: 'Lean MCP',
    browser: 'Browser MCP',
    wireless: 'Wireless MCP',
    full: 'Full MCP',
  };

  function effortFamily(kind) { return kind === 'claude' || kind === 'deepseek-claude' ? 'claude' : 'codex'; }
  function mcpOptionsFor(kind) { return MCP_OPTIONS[effortFamily(kind)] || []; }
  function defaultMcpFor(kind) { return DEFAULT_MCP_BY_KIND[kind] || 'none'; }
  function defaultCodexSpeedFor(kind, modelId) {
    const configuredDefault = DEFAULT_CODEX_SPEED_BY_KIND[kind] || 'inherit';
    // 2026-09-05 起配置默认就是 standard，这条分支只在有人把默认调回 fast 时才生效：
    if (configuredDefault === 'fast' && modelId && !codexModelTuning(modelId).supportsFast) return 'standard';
    return configuredDefault;
  }

  function codexModelTuning(modelId) {
    const entry = codexTuningCatalog && codexTuningCatalog.byModel && codexTuningCatalog.byModel[modelId];
    if (entry && Array.isArray(entry.efforts) && entry.efforts.length) return entry;
    return { efforts: CODEX_EFFORT_FALLBACK, supportsFast: true, fromCache: false };
  }

  function formatTokenCount(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed).toLocaleString('en-US') : null;
  }

  // Claude 的档位是固定枚举；Codex 的按当前选中的模型来 —— 给 5.5 显示 ultra
  // 会拼出它不认识的值，给 5.6-sol 藏掉 ultra 又是白白少一档。
  function effortOptionsFor(kind, modelId) {
    if (kind === 'claude' || kind === 'deepseek-claude') return CLAUDE_EFFORT_OPTIONS;
    // 公司 Code Agent 的 --effort 只有这四档（实测帮助文本），没有 xhigh。
    if (kind === 'codeagent') return [['max', 'max · 最强'], ['high', 'high · 推荐'], ['medium', 'medium'], ['low', 'low · 最快']];
    if (!CODEX_TIER_KINDS.has(kind)) return [];
    return codexModelTuning(modelId).efforts
      .slice()
      .reverse()
      .map(level => [level, CODEX_EFFORT_HINTS[level] ? `${level} · ${CODEX_EFFORT_HINTS[level]}` : level]);
  }

  function codexTierOptionsFor(modelId) {
    const configured = (codexTuningCatalog && codexTuningCatalog.configuredServiceTier) || '';
    const inheritLabel = configured ? `跟随全局配置（当前：${configured}）` : '跟随全局配置';
    const options = [
      ['standard', 'Standard · 标准速度'],
      ['inherit', inheritLabel],
    ];
    if (codexModelTuning(modelId).supportsFast) options.push(['fast', 'Fast · 优先通道']);
    options.push(['flex', 'Flex · 更慢更省']);
    return options;
  }

  // 用户在新建会话面板点过「设为默认」的 per-CLI 模型。由 main 从 config.json
  // 读来，空表示沿用 model-options.js 的出厂默认值。
  //
  // 模块加载时就拉一次，不能只在打开新建会话面板时拉：群聊/圆桌成员走的是
  // resolveSessionTuning，它不经过那个面板，晚加载的话成员会一律回落出厂默认。
  let hubDefaultModels = {};
  let hubLaunchDefaults = {};
  let defaultsSaving = false;
  let modalRevision = 0;
  // 本轮面板里用户有没有亲手调过配置。异步回读配置后靠它决定能不能覆盖
  // 当前选择，避免把用户刚选的值改掉。
  let tuningTouchedByUser = false;
  // 本轮面板里用户亲手改过思考强度没有：没改过时 CodeAgent 的思考档跟着任务档走（精简 = 低）。
  let effortTouchedByUser = false;
  // 外接工具（2026-12-13 产品负责人定：精简默认不加载，老用户在启动中心选加载）：null = 没手动选，跟任务档走。
  let codeagentToolsChoice = null;
  let codeagentRunMode = 'serve';
  let codeagentCardOnce = false;
  let codeagentCardSelectedThisTime = false;
  let codeagentRunModeExplicit = false;
  let codeagentRunModeSaving = false;
  // 设置里的运行方式读到没有（get-hub-config 返回过一次，或用户亲手改过）：读到前上面的 'serve' 只是占位。
  let codeagentRunModeLoaded = false;
  let codeagentCardEffort = true;
  // 群聊、组队 CodeAgent 成员运行方式开关（runtime.memberRunMode）：card 默认 / pty 全局关停。
  let memberRunMode = 'card';
  // 群聊成员卡片 / 结构化的发版开关（runtime.groupChatCardMembers = { dsh, claude }）；出厂默认与归一见 core/card-run-mode.js。
  let groupChatCardMembers = require('../core/card-run-mode').normalizeGroupChatSwitches(null);
  // 设置里哪些种类显式写过 cardRunModes（hub-config cardRunModesSet）；旧主进程没有这个字段时为 null。
  let cardRunModesSet = null;
  // 远程 CodeAgent（SSH 第 1 期）：「运行在」一行下拉选了服务器才开（renderer/codeagent-remote-panel.js），只管这一次面板，
  // 不存成默认运行方式；选「本机」时现有行为完全不变。
  const remotePanel = require('./codeagent-remote-panel').createRemotePanel({ document, ipcRenderer, onChange: () => {
    // 选服务器 / 回本机会改模型行、思考强度、运行方式的显隐：整块重画。
    paint();
    // 远程面板输入或检查连接后同步启动中心布局（F1 据此重排，审查 P0-3）。
    try { window.dispatchEvent(new CustomEvent('launch-center:painted')); } catch { /* 仅影响 F1 同步 */ }
  } });
  // 这一次窗口带来的交接材料只能交给本机会话（网页圆桌材料太长、写成了本机文件，远程 CodeAgent 读不到，2026-12-13 审查第 2 项）：
  // 非空时是给用户看的原因；「运行在」不出服务器选项，按本机建会话。随 handoffDraft 一起由 openNewSessionModal 设置、建成后清掉。
  let handoffLocalOnly = '';
  const codeagentTeamMember = () => !!document.getElementById('new-session-lead')?.value;
  const effectiveCodeagentRunMode = () => {
    if (codeagentTeamMember()) return 'pty';
    if (codeagentCardOnce) return 'serve';
    if (!codeagentRunModeExplicit && guardRemembered()) return 'pty';
    return codeagentRunMode;
  };
  // 给预热的运行方式提示：设置还没读到时，占位的 'serve' 不算数（传 undefined，主进程读真实设置）；
  // 走终端（组队成员、记住了守卫）和这次明确选卡片照传。
  const prewarmRunModeHint = () => {
    const mode = effectiveCodeagentRunMode();
    return codeagentRunModeLoaded || mode === 'pty' || codeagentCardOnce ? mode : undefined;
  };
  const codeagentRemoteSelected = () => selectedKind === 'codeagent' && remotePanel.isRemote() && !codeagentTeamMember() && !handoffLocalOnly;
  const codeagentCardMode = () => selectedKind === 'codeagent' && (effectiveCodeagentRunMode() === 'serve' || codeagentRemoteSelected());
  const codeagentEffortAvailable = () => !codeagentCardMode() || (!codeagentRemoteSelected() && codeagentCardEffort);
  const canUseCodeagentCardOnce = () => selectedKind === 'codeagent' && !codeagentCardMode() && !codeagentTeamMember()
    && !guardChecked() && codeagentSetup.current?.installed !== false && !structuredLaunchReady.codeagent;
  // Claude Code、DSH 的卡片试点：只给经本机反代的公司模型和 API 网关线路。
  let cardRunModes = {};
  let structuredSwitches = {};
  let structuredLaunchReady = {};
  let structuredSaving = false;
  // 按当前选中的模型卡实时判断（不等点「创建」后才写盘），运行方式下拉直接读写 structuredSwitches[家]。
  // 后面几家是 ACP 卡片一族（core/acp-cli-families.js）：不分线路，卡片 / 终端两种运行方式都能用，新接一家在两处各加一项。
  const ACP_CLI_RUN_KINDS = new Set(['opencode', 'kimi', 'pi', 'qwen', ...(ZCODE_ON ? ['glm'] : [])]);
  const STRUCTURED_KIND_FAMILY = Object.freeze({ claude: 'claude', 'deepseek-acp': 'dsh', codex: 'codex', opencode: 'opencode', kimi: 'kimi', pi: 'pi', qwen: 'qwen', ...(ZCODE_ON ? { glm: 'glm' } : {}) });
  // DSH 没配接口（本机配置）时没有可用线路，不显示运行方式。
  // pick：选中的模型卡，默认读当前窗口；创建流程传点「创建」时固定下来的那张。
  const structuredRunEligible = (kind = selectedKind, pick = companyPick[kind]) => !!STRUCTURED_KIND_FAMILY[kind] && (ACP_CLI_RUN_KINDS.has(kind) || companyApiKind(kind)
    && (pick ? (kind === 'deepseek-acp' ? ['company', 'gateway', 'own', 'api'] : ['company', 'gateway', 'own', 'api', 'local']).includes(pick.source)
      : (kind === 'deepseek-acp' ? ['proxy', 'api'] : ['proxy', 'api', 'local']).includes(companyApiBackend[kind] || 'local')));
  const cardRunEligible = (kind = selectedKind, pick = companyPick[kind]) => !structuredRunEligible(kind, pick) && ['claude', 'deepseek-acp'].includes(kind) && companyApiKind(kind)
    && (pick ? ['company', 'gateway'].includes(pick.source) : companyApiBackend[kind] === 'proxy');
  // CodeAgent 只有本次明确选了具体模型才打开原生 /model 菜单；
  // 调思考强度或 MCP 不表示选过模型，切换 AI 类型时这份意图也分别记忆。
  let modelTouchedByUser = false;

  function defaultModelConfig() {
    return { defaultModels: hubDefaultModels };
  }

  // 读一次用户设过的默认模型。读不到就保持空表、回落出厂默认值 —— 这条路径
  // 决定的只是"预选哪个"，失败不该挡住新建会话。
  async function loadHubDefaultModels({ refreshAccount = false } = {}) {
    const revision=++configReadRevision;
    try {
      const config = await ipcRenderer.invoke('get-hub-config');
      if (revision !== configReadRevision) return hubDefaultModels;
      hubDefaultModels = (config && config.defaultModels) || {};
      hubLaunchDefaults = readLaunchDefaults(config);
      if (!codeagentRunModeSaving) {
        codeagentRunMode = config?.codeagentRunMode === 'pty' ? 'pty' : 'serve';
        codeagentRunModeExplicit = config?.codeagentRunModeExplicit === true;
        codeagentRunModeLoaded = true;
      }
      codeagentCardEffort = config?.codeagentCardEffort !== false;
      memberRunMode = config?.memberRunMode === 'pty' ? 'pty' : 'card';
      groupChatCardMembers = require('../core/card-run-mode').normalizeGroupChatSwitches(config?.groupChatCardMembers);
      cardRunModesSet = config?.cardRunModesSet && typeof config.cardRunModesSet === 'object' ? config.cardRunModesSet : null;
      cardRunModes = config?.cardRunModes || {};
      structuredSwitches = config?.structuredPrimaryByKind && typeof config.structuredPrimaryByKind === 'object' ? config.structuredPrimaryByKind : {};
      // 主进程按「已放开 + 适配器已接入 + 新建准入」算好的每家结论；没有这个字段（旧主进程）就当都不会走结构化。
      structuredLaunchReady = config?.structuredLaunchReady && typeof config.structuredLaunchReady === 'object' ? config.structuredLaunchReady : {};
      if ((!accountSaving || refreshAccount) && revision===configReadRevision) {
        codexAccounts=(config.codexSubscriptionProfiles || []).map(p=>({...p,email:config.codexProfileIdentities?.[p.id] || ''}));
        codexAccountId=config.codexSubscriptionProfile || '';
        codexBackend=config.codexBackend;
        claudeAccounts=(config.claudeSubscriptionProfiles || []).map(p=>({...p,email:config.claudeProfileIdentities?.[p.id] || ''}));
        claudeAccountId=config.claudeSubscriptionProfile || 'default';
        claudeBackend=config.claudeBackend || 'subscription';
        antigravityAccounts=(config.antigravitySubscriptionProfiles?.length ? config.antigravitySubscriptionProfiles : [{id:'default',label:'主账号'}])
          .map(p=>({...p,email:config.antigravityProfileIdentities?.[p.id] || ''}));
        antigravityAccountId=config.antigravitySubscriptionProfile || 'default';
        accountReadError='';
      }
      if (config) {
        configuredDeepseekRoute = deepseekProfile.normalizeRoute(config.deepseekRoute) || deepseekProfile.DEFAULT_ROUTE;
        if (!deepseekRouteTouched) deepseekRoute = hubLaunchDefaults['deepseek-acp']?.deepseekRoute || hubLaunchDefaults['deepseek-claude']?.deepseekRoute || configuredDeepseekRoute;
        deepseekRoutes = config.deepseekRoutes || null;
      }
    } catch (error) {
      if (revision === configReadRevision) accountReadError='账号配置读取失败：'+error.message;
    }
    return hubDefaultModels;
  }

  // 群聊成员当前选中的模型项解析（memberLaunchFields 与 resolveSessionTuning 共用同一口径，避免界面和启动参数漂移）。
  function resolveGroupMemberModelOption(modelOptions, model, spec = {}) {
    let rawModels = Array.isArray(modelOptions) ? modelOptions : [];
    if (spec.sessionLine && typeof spec.sessionLine === 'object') rawModels = modelCards.optionsForSession(rawModels, spec.sessionLine);
    // #117：同名不同供应商的非网关项只留第一条（与成员卡下拉同一口径）；网关项按「源 + 模型」区分，值编成网关卡编号。
    rawModels = rawModels.filter((option, index, all) => option.route === 'gateway' || all.findIndex(other => other.route !== 'gateway' && other.id === option.id) === index);
    const wantGateway = /^[a-z0-9_]{1,24}$/.test(String(spec.companyGatewayId || '')) ? String(spec.companyGatewayId) : '';
    const sameModel = rawModels.filter(option => option.id === model);
    const currentModel = (wantGateway ? sameModel.find(option => option.route === 'gateway' && (option.gatewayId || 'default') === wantGateway)
      : sameModel.find(option => option.route !== 'gateway')) || sameModel[0] || rawModels[0] || null;
    return { rawModels, wantGateway, currentModel };
  }

  // 公司版群聊成员思考强度线路判定（#2990；拿不准的线路一律按「传不到」处理）：
  // - CodeAgent 终端：能传（core/session-manager.js:1041 传 --effort；core/company-proxy/adapters.mjs:63 已实测）；
  //   CodeAgent 卡片：codeagentCardEffort !== false 能传（core/session-manager.js:1392、core/codeagent-serve-session.js:256-257,1484、core/codeagent-lite-commands.js:38-41），关闭时传不到。
  // - Claude 本机配置（local）：能传，Haiku 除外（core/session-manager.js:485,789,1593-1605、core/claude-native-launch.js:86-89；Haiku 见 core/session-status-summary.js:200-201）。
  // - Claude 自有接口（own）与命名 API 账号（api）：能传，Haiku 除外（Claude CLI 直连 ANTHROPIC_BASE_URL /v1/messages 带 --effort，不经反代清洗；core/session-manager.js:485,789,1593-1605、core/claude-connection-settings.js:27-41、core/cli-api-profiles.js:179-183）。
  // - Claude 公司模型反代（company）：仅 thinking=true 家族（GLM / DeepSeek）能传且收窄为 low/medium/high（core/company-proxy/server.mjs:765、adapters.mjs:65,81-83、l1-provider.mjs:45,53-59、model-catalog.cjs:28-34,44-47）；其余家族（Qwen / Kimi / MiniMax 等）在 l1-provider.mjs:45 删除 thinking 与 reasoning_effort，传不到。
  // - Claude 部门 API 网关 / 命名 API 源（gateway）：仅确认直通 /v1/messages（core/api-gateway.js:555-575 返回 native / native-ok 且不在 noThinking，非 Haiku）能透传（core/company-proxy/server.mjs:772-784,804-805、gateway-provider.mjs:236-240）；转 chat（chat-manual / chat-auto / chat-nothink / off）、noThinking（server.mjs:801 覆写固定预算 1024）或未探测的 auto（server.mjs:781,806-812 首轮可能回落转 chat，在 gateway-provider.mjs:47,93-95,240 被 STRIP_FIELDS 删掉）均按传不到处理。
  // - Codex 部门 API 网关 / 命名 API 源（gateway）：全部传不到（core/company-proxy/server.mjs:687,832 始终转 chat 不设 NATIVE_MESSAGES，gateway-provider.mjs:47,93-95,240 STRIP_FIELDS 删掉 thinking / reasoning_effort）。
  // - Codex 公司模型反代（company）：仅 thinking=true 家族（GLM / DeepSeek）能传且收窄为 low/medium/high（core/company-model-proxy.js:253-256,291、core/session-manager.js:2314,2328,3830-3831,5148、adapters.mjs:65,232-238、l1-provider.mjs:45,48-59、model-catalog.cjs:28-34,44-47）；其余家族在 l1-provider.mjs:45 删除，传不到。
  // - Codex 本机配置（local）：能传（core/session-manager.js:161,2314,2328,3841-3843,5148 直接传 model_reasoning_effort）。
  function groupMemberEffortRoute(kind, { spec = {}, model = '', currentModel = null, codeagentCardRun = false } = {}) {
    const no = { applicable: true, supported: false, options: [], note: EFFORT_UNSUPPORTED_TEXT };
    if (!EFFORT_KINDS.has(kind)) return { applicable: false, supported: false, options: [], note: '' };
    if (kind === 'codeagent') {
      // 卡片方式在设置里关了思考强度：和以前一样不显示（是用户自己的设置，不是线路不支持，不写那行说明）
      if (codeagentCardRun && !codeagentCardEffort) return { applicable: false, supported: false, options: [], note: '' };
      return { applicable: true, supported: true, options: effortOptionsFor('codeagent', model), note: '' };
    }
    if (!companyApiKind(kind)) return { applicable: false, supported: false, options: [], note: '' };

    const line = spec.sessionLine && typeof spec.sessionLine === 'object' ? spec.sessionLine : null;
    const provider = companyProvider[kind] || {};
    const detailProfileId = typeof spec.detail?.cliApiProfileId === 'string' && spec.detail.cliApiProfileId ? spec.detail.cliApiProfileId : '';
    const explicitGatewayId = /^[a-z0-9_]{1,24}$/.test(String(spec.companyGatewayId || '')) ? String(spec.companyGatewayId) : '';
    const modelId = String(model || currentModel?.id || '').trim();

    let route = '';
    let gatewayId = 'default';
    let profileId = '';
    if (line?.companyRoute || line?.cliApiProfileId) {
      // 编辑已有成员：按会话实际线路（core/session-manager.js:3312-3319）。
      if (line.companyRoute === 'proxy') {
        route = line.companyUpstream === 'gateway' ? 'gateway' : 'company';
        if (route === 'gateway') gatewayId = line.companyGatewayId || explicitGatewayId || 'default';
      } else if (line.cliApiProfileId) {
        route = 'api';
        profileId = line.cliApiProfileId;
      } else if (line.companyRoute === 'api') route = 'own';
      else if (line.companyRoute === 'local') route = 'local';
    } else if (explicitGatewayId) {
      // 建群 / 加成员：显式 API 源优先于命名 API 账号（core/session-manager.js:3049-3053）。
      route = 'gateway';
      gatewayId = explicitGatewayId;
    } else if (detailProfileId) {
      route = 'api';
      profileId = detailProfileId;
    } else if (provider.backend === 'proxy' && provider.upstream === 'gateway'
      && Array.isArray(provider.gatewayModels) && provider.gatewayModels.some(m => m && m.id === modelId)) {
      // 当前全局在默认网关且模型在网关清单里：memberSaveRequests（launch-model-cards.js:208）会留在默认网关。
      route = 'gateway';
      gatewayId = 'default';
    } else if (currentModel?.route) {
      route = currentModel.route;
      if (route === 'gateway') gatewayId = currentModel.gatewayId || 'default';
      if (route === 'api') profileId = currentModel.profileId || '';
    } else {
      const backend = companyApiBackend[kind] || provider.backend || '';
      if (backend === 'proxy') route = provider.upstream === 'gateway' ? 'gateway' : 'company';
      else if (backend === 'api') {
        if (provider.selectedProfileId) { route = 'api'; profileId = provider.selectedProfileId; }
        else route = 'own';
      } else if (backend === 'local') route = 'local';
    }

    const companyThinking = () => {
      if (currentModel?.route === 'company' && currentModel.id === modelId && typeof currentModel.thinking === 'boolean') return currentModel.thinking;
      const listed = (provider.companyModels || provider.models || []).find(m => m && m.id === modelId);
      if (listed && typeof listed.thinking === 'boolean') return listed.thinking;
      return modelId ? require('../core/company-proxy/model-catalog.cjs').capabilities(modelId).thinking === true : false;
    };

    if (kind === 'claude') {
      if (/haiku/i.test(modelId)) return no;
      if (route === 'local' || route === 'own' || route === 'api') {
        return { applicable: true, supported: true, options: effortOptionsFor('claude', modelId), note: '' };
      }
      if (route === 'company') {
        if (!companyThinking()) return no;
        return { applicable: true, supported: true, options: effortOptionsFor('claude', modelId).filter(([v]) => COMPANY_PROXY_EFFORTS.has(v)), note: '' };
      }
      if (route === 'gateway') {
        const native = currentModel?.route === 'gateway' && currentModel.id === modelId && (currentModel.gatewayId || 'default') === gatewayId
          ? currentModel.claudeNative === true
          : (gatewayId === 'default'
            ? (Array.isArray(provider.gatewayModels) ? provider.gatewayModels : [])
            : (Array.isArray(provider.apiSources) ? provider.apiSources.find(s => s && s.id === gatewayId)?.models || [] : []))
            .some(m => m && m.id === modelId && m.claudeNative === true);
        return native ? { applicable: true, supported: true, options: effortOptionsFor('claude', modelId), note: '' } : no;
      }
      return no;
    }

    if (kind === 'codex') {
      if (route === 'gateway') return no;
      if (route === 'local') return { applicable: true, supported: true, options: effortOptionsFor('codex', modelId), note: '' };
      if (route === 'company') {
        if (!companyThinking()) return no;
        return { applicable: true, supported: true, options: effortOptionsFor('codex', modelId).filter(([v]) => COMPANY_PROXY_EFFORTS.has(v)), note: '' };
      }
      if (route === 'own') {
        const wireApi = currentModel?.route === 'own' && currentModel.wireApi
          ? currentModel.wireApi
          : (provider.ownWireApi || (provider.backend === 'api' ? provider.wireApi : '') || '');
        return wireApi === 'responses' ? { applicable: true, supported: true, options: effortOptionsFor('codex', modelId), note: '' } : no;
      }
      if (route === 'api') {
        const profile = profileId ? (Array.isArray(provider.apiProfiles) ? provider.apiProfiles : []).find(p => p && p.id === profileId) : null;
        const wireApi = profile ? (profile.wireApi || 'responses') : (!profileId && currentModel?.route === 'api' && currentModel.wireApi ? currentModel.wireApi : '');
        return wireApi === 'responses' ? { applicable: true, supported: true, options: effortOptionsFor('codex', modelId), note: '' } : no;
      }
      return no;
    }

    return no;
  }

  // Qwen Code 没单独「设为默认」时，用公司线路里配置的默认模型（不一定是清单第一项）。界面、提交、恢复默认都用这一处。
  const qwenConfiguredModel = (kind, options) => (kind === 'qwen' && companyApi.isCompany() && !hubDefaultModels[kind]
    && options.some(option => option.id === qwenStatus?.defaultModel) ? qwenStatus.defaultModel : '');
  // 新建 Session 与群聊成员共用这一份纯计算结果。群聊不能复制一套静态枚举：
  // Codex 的 effort / fast 支持会随模型目录变化，复制后迟早与单会话弹窗漂移。
  function resolveSessionTuning(kind, modelId, selection = {}) {
    const rawSelection = selection && typeof selection === 'object' ? selection : {};
    selection = { ...(hubLaunchDefaults[kind] || {}), ...rawSelection };
    const modelOptions = launchModelOptions(kind);
    // 用户设过默认就用它，否则才回落出厂值；两者都不在当前可选清单里时取第一项。
    // 群聊成员走的也是这里，所以「设为默认」对群聊同样生效。
    // 公司版 Claude Code / Codex / DSH 没指定模型时（群聊成员刚换成这个工具）：用启动中心保存的来源和模型，也就是上次选的。
    const savedCompanyModel = () => {
      const id = pickModelOf(kind, companyDefaultPick(kind));
      return modelOptions.some(option => option.id === id) ? id : modelOptions[0]?.id || '';
    };
    let model = companyApiKind(kind) ? (modelOptions.some(option => option.id === modelId) ? modelId : savedCompanyModel()) : modelOptions.some(option => option.id === modelId)
      ? modelId
      : resolveDefaultModel(kind, defaultModelConfig(), modelOptions.map(option => option.id));
    if (kind === 'qwen' && companyApi.isCompany()) {
      if (rawSelection.followDefault === false && /^hub-company\//.test(modelId)) model = modelId;
      else if (!modelOptions.some(option => option.id === modelId)) model = qwenConfiguredModel(kind, modelOptions) || model;
    }
    const effortOptions = EFFORT_KINDS.has(kind) ? effortOptionsFor(kind, model) : [];
    const kindDefaultEffort = defaultEffortFor(kind, { companyApi: companyApiKind(kind) });
    const fallbackEffort = effortOptions.some(([value]) => value === kindDefaultEffort)
      ? kindDefaultEffort
      : (effortOptions[0] ? effortOptions[0][0] : kindDefaultEffort);
    // 不给选思考强度的发行版（公司版）：启动中心与未手动选过的群成员固定用默认档，升级前存过的默认值也不再生效；
    // 群聊成员三处手动选过思考强度（effortExplicit）且当前线路能传到模型时，才带上新值（#2990）。
    let effort = effortPickerFor(kind) && effortOptions.some(([value]) => value === selection.effort)
      ? selection.effort
      : fallbackEffort;
    let effortExplicit = false;
    if (!EFFORT_PICKER && !effortPickerFor(kind) && rawSelection.effortExplicit === true) {
      const { currentModel } = resolveGroupMemberModelOption(modelOptions, model, rawSelection);
      const effortRoute = groupMemberEffortRoute(kind, { spec: rawSelection, model: currentModel ? currentModel.id : model, currentModel });
      if (effortRoute.supported && effortRoute.options.some(([value]) => value === rawSelection.effort)) {
        effort = rawSelection.effort;
        effortExplicit = true;
      }
    }
    const mcpOptions = MCP_KINDS.has(kind) ? mcpOptionsFor(kind) : [];
    const mcpProfile = mcpOptions.some(([value]) => value === selection.mcpProfile)
      ? selection.mcpProfile
      : defaultMcpFor(kind);
    const codexTierOptions = CODEX_TIER_KINDS.has(kind) ? codexTierOptionsFor(model) : [];
    const codexSpeedTier = codexTierOptions.some(([value]) => value === selection.codexSpeedTier)
      ? selection.codexSpeedTier
      : defaultCodexSpeedFor(kind, model);
    const contextMax = kind === 'codex' ? defaultCodexContextWindow(model) : null;

    return {
      model,
      modelOptions,
      showEffort: EFFORT_KINDS.has(kind),
      effortVisible: EFFORT_KINDS.has(kind) && EFFORT_PICKER,
      effort,
      ...(effortExplicit ? { effortExplicit: true } : {}),
      effortOptions,
      showMcp: MCP_KINDS.has(kind),
      mcpProfile,
      mcpOptions,
      showFast: FAST_KINDS.has(kind),
      fastMode: typeof selection.fastMode === 'boolean' ? selection.fastMode : DEFAULT_FAST_MODE,
      showCodexTier: CODEX_TIER_KINDS.has(kind),
      codexSpeedTier,
      codexTierOptions,
      contextMax,
      codexProfile: codexAccountId,
      antigravityProfile: selection.antigravityProfile || antigravityAccountId,
      // 记忆或旧配置里的路线 id 已不存在：回落到配置的路线，不让界面按非法 id 取文案出错。
      // 路线存在但暂不可用（如套餐缺 Key）不自动换线——换到付费 API 会静默花钱，留给创建时如实提示。
      deepseekRoute: deepseekProfile.normalizeRoute(selection.deepseekRoute) || configuredDeepseekRoute,
    };
  }

  function launchClaudeAccountId() {
    const open = menuEl?.style.display === 'flex';
    const recommended = claudeRanking?.recommendedId;
    return open && !claudeAccountTouched && claudeAccounts.some(p => p.id === recommended) ? recommended : claudeAccountId;
  }
  function rankedClaudeAccounts() {
    if (!claudeRanking) return claudeAccounts;
    const { accountHint } = require('../core/claude-launch-recommend');
    const rows = new Map(claudeRanking.rows.map((row, index) => [row.id, { row, index }]));
    return claudeAccounts.map(p => ({ ...p, hint: rows.has(p.id) ? accountHint(rows.get(p.id).row) : '',
      recommended: p.id === claudeRanking.recommendedId })).sort((a, b) =>
      (rows.get(a.id)?.index ?? rows.size) - (rows.get(b.id)?.index ?? rows.size));
  }
  function claudeRecommendationNote() {
    const row = claudeRanking?.rows.find(item => item.id === claudeRanking.recommendedId);
    if (!row || claudeAccountTouched) return '';
    const hint = require('../core/claude-launch-recommend').accountHint(row);
    return claudeRanking.plenty
      ? `推荐：会话 ≤ 1、5h 剩余 > 70%、7d 高于每周用 70% 的节奏（此时该剩 ${row.expected7d}%，余量 +${row.margin}%）；${hint}。`
      : `没有号同时满足「会话 ≤ 1、5h > 70%、7d 高于节奏」，按综合余量推荐：${hint}。`;
  }
  function loadClaudeRanking(revision) {
    if (companyApi.isCompany()) return;
    void ipcRenderer.invoke('claude:launch-ranking').then(ranking => {
      if (revision !== modalRevision) return;
      claudeRanking = ranking;
      paint();
    }).catch(() => {});
  }
  function buildSessionTuningOpts(kind, modelId, selection = {}) {
    if (kind === 'codeagent') {
      const choice = require('../core/codeagent-model-choice').decodeChoice(modelId);
      modelId = choice.id;
      selection = { ...selection, ...require('../core/codeagent-model-choice').routeFields(choice) };
    }
    const tuning = resolveSessionTuning(kind, modelId, selection);
    const opts = {};
    if (kind === 'chatgpt') {
      const route = require('../core/chatgpt-web-models').chatgptWebRoute(tuning.model);
      if (!route || (modelId && modelId !== route.id)) throw new Error('所选 ChatGPT 模型已不可用，请重新选择档位');
      return { model: route.id, effort: route.effort, mcpProfile: 'none', codexSpeedTier: 'inherit' };
    }
    if (kind === 'qwen' && companyApi.isCompany() && selection.followDefault === true) {
      // 建群弹窗打开后清单仍可能更新。仅传用户保存过的偏好，出厂默认留给启动时解析。
      if (hubDefaultModels[kind]) opts.model = hubDefaultModels[kind];
    } else if (kind === 'qwen' && selection.followDefault === false && /^hub-company\//.test(modelId)) {
      opts.model = modelId;
    } else if (tuning.modelOptions.length > 0 && tuning.model) opts.model = tuning.model;
    // 群聊成员选了某个 API 源的模型（R2）：成员会话直接带源标识，不改写全局接入方式。
    if (companyApiKind(kind) && /^[a-z0-9_]{1,24}$/.test(String(selection.companyGatewayId || ''))) {
      Object.assign(opts, modelCards.sourceLaunchOpts({ source: 'gateway', gatewayId: selection.companyGatewayId, model: opts.model || modelId }));
    }
    // 群聊/写作/造梦提交的具体型号是本次配置选择；解析出的默认型号本身不是选型请求。
    if (kind === 'codeagent') opts.codeagentModelPick = typeof selection.codeagentModelPick === 'boolean'
      ? selection.codeagentModelPick : !!modelId && selection.followDefault !== true;
    if (kind === 'codeagent') Object.assign(opts, require('../core/codeagent-model-choice').routeFields(selection));
    if (tuning.showEffort && tuning.effort) opts.effort = tuning.effort;
    if (tuning.showMcp) opts.mcpProfile = tuning.mcpProfile;
    // 只有"关"需要写字段：session-manager 全链路按 fastMode === false 判断，
    // 开着就是省略。2026-09-05 默认改成关之后这条会常态写出 false，是预期行为。
    if (tuning.showFast && tuning.fastMode === false) opts.fastMode = false;
    // inherit = 不覆盖 ~/.codex/config.toml。
    if (tuning.showCodexTier && tuning.codexSpeedTier !== 'inherit') {
      opts.codexSpeedTier = tuning.codexSpeedTier;
    }
    if (typeof tuning.contextMax === 'number') opts.contextMax = tuning.contextMax;
    if (kind === 'codex' && !companyApiKind(kind) && codexBackend !== 'api' && tuning.codexProfile) {
      opts.codexProfile = tuning.codexProfile;
      opts.codexAccountPinned = true;
      opts.codexAutoSwitch = false;
    }
    // 和启动页可见的接入选项保持一致。公司模型卡已记录来源，不再附带未展示的套餐选项。
    if (DEEPSEEK_ROUTE_KINDS.has(kind) && !companyApiKind(kind)) opts.deepseekRoute = tuning.deepseekRoute;
    if (kind === 'gemini') opts.antigravityProfile = tuning.antigravityProfile;
    if (kind === 'claude' && !companyApiKind(kind) && claudeBackend !== 'api') {
      opts.claudeProfile = selection.claudeProfile || launchClaudeAccountId();
      opts.claudeAccountSwitchable = true;
    }
    return opts;
  }
  const RECENT_LIMIT = 8;

  let menuEl = null;
  let selectedKind = 'claude';
  // 默认档从「新建临时目录」改成「工作根」（2026-08-31 平铺决策）。
  // 工作根没挂 .aiwork-root 标记时主进程会自动退回建 scratch，所以这个默认值
  // 在旧配置下也不会出错。
  let workspaceMode = 'default';
  let existingWorkspace = null;
  let preparedProjects = [];
  let projectLoadId = 0;
  let submitting = false;
  let checkingCodeagent = false;
  // 新建前的两步检查（内存预估、远程连接）进行中：paint() 也要读，声明放在它前面。
  let memoryPreflighting = false;
  let remoteSubmitChecking = false;
  let selectedModel = '';
  let selectedCodeagentRoute = {};
  const modelChoice = require('../core/codeagent-model-choice');
  const lastTuning = require('./launch-last-tuning');
  let selectedEffort = defaultEffortFor('claude', { companyApi: companyApiKind('claude') });
  let selectedMcpProfile = 'lean';
  let selectedFastMode = DEFAULT_FAST_MODE;
  let selectedCodexTier = 'inherit';
  let recentItems = [];
  let recommendedItems = [];
  let scratchRoot = '';
  let workspaceRoot = '';
  let configuredDefaultRoot = '';
  let configuredDefaultRootLoaded = false;
  let workspaceTouchedByUser = false;
  let flatWorkRoot = false;
  let rootDisk = null;
  let rootEditing = false;
  // 设置里的默认工作目录启动时不可用：{ error, missing }（missing 是已不在的原路径，可就地新建）。
  let rootInvalid = null;
  let rootCreating = false;
  const defaultRootFooter = require('./default-root-footer');
  let archiveModalEl = null;
  let archiveContext = null;
  let archiveParent = null;
  let archiveBusy = false;
  let archiveReturnFocus = null;
  let archiveDoneWithWarnings = false;
  const archiveQueue = [];
  const archivePendingKeys = new Set();
  const archivePromptedKeys = new Set();
  // 「真的被 UI 承载过」的 key。archivePromptedKeys 只表示「问过一次」，
  // 而 P1-2 的历史损伤恰恰是：建议进了没人读的 Map，key 却被标记成问过了 ——
  // 于是补上 UI 之后这些会话再也不会提示。两个集合分开记，判重时要求「问过」
  // 且「确实呈现过」，把那种只标记没露面的 key 放行重试。
  const archiveSurfacedKeys = new Set();
  // scope:id → archive-context。存的是「可以归档」的建议，不是「必须现在处理」的任务。
  // 由 workspace chip 读取显示轻提示；用户点了才真正打开归档框。
  const archiveSuggestions = new Map();
  // scope:id → 归档过程中 main 推来的降级信息（codex rollout 没搬动、transcript 缺失…）。
  // 这些以前只写 main 进程 console，桌面图标启动的 Hub 没有终端窗口 = 用户永远看不到。
  const archiveWarnings = new Map();

  function compactPath(value, max = 58) {
    const text = String(value || '');
    if (text.length <= max) return text;
    return `${text.slice(0, 3)}…${text.slice(-(max - 4))}`;
  }

  function workspacePathKey(value) {
    try { return path.resolve(String(value || '')).toLowerCase(); }
    catch { return String(value || '').toLowerCase(); }
  }

  // 平铺模式下工作根正是该用的目录，不能再显示成「组织根·不可用」——
  // 那会把默认落点标成不可用，与实际行为直接矛盾。
  function workspaceTierLabel(tier) {
    if (tier === 'root' && flatWorkRoot) return '工作根';
    return WORKSPACE_TIER_LABELS[tier] || '工作区';
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeFolderName(value) {
    return String(value || '')
      .normalize('NFKC')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
      .replace(/[. ]+$/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .slice(0, 48);
  }

  function setArchiveError(message = '') {
    const error = archiveModalEl && archiveModalEl.querySelector('#workspace-archive-error');
    if (!error) return;
    error.textContent = message;
    error.hidden = !message;
  }

  const ARCHIVE_WARNING_STAGES = {
    codex: 'Codex 会话目录',
    transcript: '对话记录',
    dormant: '休眠会话',
  };

  function archiveWarningKey(entry) {
    return `${entry && entry.stage}|${entry && entry.target}|${entry && entry.message}`;
  }

  function recordArchiveWarnings(key, entries) {
    if (!key || !Array.isArray(entries) || entries.length === 0) return;
    const list = archiveWarnings.get(key) || [];
    const seen = new Set(list.map(archiveWarningKey));
    for (const entry of entries) {
      if (!entry || seen.has(archiveWarningKey(entry))) continue;
      seen.add(archiveWarningKey(entry));
      list.push(entry);
    }
    archiveWarnings.set(key, list);
  }

  // 归档成功但有降级时的唯一呈现点。刻意复用已经在用户眼前的归档框，
  function setArchiveWarningList(entries = []) {
    const box = archiveModalEl && archiveModalEl.querySelector('#workspace-archive-warnings');
    if (!box) return;
    if (!entries.length) {
      box.innerHTML = '';
      box.hidden = true;
      return;
    }
    const items = entries.map(entry => {
      const stage = ARCHIVE_WARNING_STAGES[entry && entry.stage] || '归档';
      const target = entry && entry.target ? `${escapeHtml(entry.target)} · ` : '';
      return `<li><strong>${escapeHtml(stage)}</strong>${target}${escapeHtml((entry && entry.message) || '')}</li>`;
    }).join('');
    box.innerHTML = `<p>归档已完成，但有 ${entries.length} 项降级需要你知道：</p><ul>${items}</ul>`;
    box.hidden = false;
  }

  function archiveTargetPath() {
    const input = archiveModalEl && archiveModalEl.querySelector('#workspace-archive-folder-name');
    const name = input ? safeFolderName(input.value) : '';
    return archiveParent && name ? path.join(archiveParent, name) : '';
  }

  function paintArchiveModal() {
    if (!archiveModalEl || !archiveContext) return;
    archiveModalEl.querySelectorAll('[data-archive-parent]').forEach(button => {
      const selected = button.dataset.archiveParent === archiveParent;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', selected ? 'true' : 'false');
    });
    const custom = archiveModalEl.querySelector('#workspace-archive-custom-parent');
    if (custom) {
      const isCategory = (archiveContext.categories || []).some(item => item.path === archiveParent);
      custom.classList.toggle('selected', !!archiveParent && !isCategory);
      const value = custom.querySelector('small');
      if (value) value.textContent = archiveParent && !isCategory ? compactPath(archiveParent, 46) : '选择任意父目录，并在其中新建项目路径';
    }
    const target = archiveModalEl.querySelector('#workspace-archive-target');
    const targetPath = archiveTargetPath();
    if (target) {
      target.textContent = targetPath || '先选择正式分类或自定义位置';
      target.title = targetPath;
    }
    const submit = archiveModalEl.querySelector('#workspace-archive-submit');
    if (submit) submit.disabled = archiveBusy || !targetPath;
  }

  function ensureArchiveModal() {
    if (archiveModalEl && document.body.contains(archiveModalEl)) return archiveModalEl;
    archiveModalEl = document.createElement('div');
    archiveModalEl.id = 'workspace-archive-modal';
    archiveModalEl.className = 'workspace-archive-overlay';
    archiveModalEl.style.display = 'none';
    archiveModalEl.innerHTML = `
      <section class="workspace-archive-dialog" role="dialog" aria-modal="true" aria-labelledby="workspace-archive-title" aria-describedby="workspace-archive-description">
        <header class="workspace-archive-head">
          <div class="workspace-archive-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 7.5h6l2 2h8v9.5H4Z"/><path d="M12 4v10m-3-3 3 3 3-3"/></svg></div>
          <div><h2 id="workspace-archive-title">首轮完成，归档 Workspace</h2><p id="workspace-archive-description">选择正式位置后，Hub 会短暂重连 CLI，并从 _scratch 移走项目。</p></div>
          <button type="button" class="workspace-archive-close" aria-label="暂不归档">×</button>
        </header>
        <div class="workspace-archive-body">
          <div class="workspace-archive-source"><span>当前临时目录</span><strong id="workspace-archive-label"></strong><code id="workspace-archive-source"></code></div>
          <fieldset class="workspace-archive-fieldset"><legend>归档分类</legend><div class="workspace-archive-categories" id="workspace-archive-categories"></div></fieldset>
          <button type="button" class="workspace-archive-custom" id="workspace-archive-custom-parent"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h7l2 2h9v10H3Z"/><path d="M15 5v6m-3-3h6"/></svg><span><strong>完全新建路径</strong><small>选择任意父目录，并在其中新建项目路径</small></span></button>
          <label class="workspace-archive-name" for="workspace-archive-folder-name"><span>项目文件夹名称</span><input id="workspace-archive-folder-name" type="text" maxlength="48" autocomplete="off" spellcheck="false"></label>
          <div class="workspace-archive-preview"><span>归档后路径</span><code id="workspace-archive-target"></code></div>
          <div class="workspace-archive-error" id="workspace-archive-error" role="alert" hidden></div>
          <div class="workspace-archive-warnings" id="workspace-archive-warnings" role="status" hidden></div>
        </div>
        <footer class="workspace-archive-footer"><button type="button" class="workspace-archive-later">暂留 _scratch</button><button type="button" class="workspace-archive-submit" id="workspace-archive-submit">归档并继续</button></footer>
      </section>`;
    document.body.appendChild(archiveModalEl);

    archiveModalEl.querySelector('.workspace-archive-close').addEventListener('click', closeArchiveModal);
    archiveModalEl.querySelector('.workspace-archive-later').addEventListener('click', closeArchiveModal);
    archiveModalEl.querySelector('#workspace-archive-folder-name').addEventListener('input', () => {
      setArchiveError('');
      paintArchiveModal();
    });
    archiveModalEl.querySelector('#workspace-archive-custom-parent').addEventListener('click', async () => {
      if (archiveBusy) return;
      setArchiveError('');
      try {
        const picked = await ipcRenderer.invoke('workspace:pick-archive-parent');
        if (picked && picked.path) archiveParent = picked.path;
      } catch (error) {
        setArchiveError(`选择路径失败：${error && error.message ? error.message : String(error)}`);
      }
      paintArchiveModal();
    });
    archiveModalEl.querySelector('#workspace-archive-submit').addEventListener('click', () => void submitArchive());
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && archiveModalEl && archiveModalEl.style.display !== 'none' && !archiveBusy) closeArchiveModal();
    });
    return archiveModalEl;
  }

  function openArchiveContext(context) {
    ensureArchiveModal();
    archiveContext = context;
    archiveParent = null;
    archiveBusy = false;
    archiveDoneWithWarnings = false;
    archiveReturnFocus = document.activeElement;
    setArchiveWarningList([]);
    setArchiveError(context.resumeReady === false
      ? `正在等待安全重连信息：${(context.resumeIssues || []).join('；')}`
      : '');
    archiveModalEl.querySelector('#workspace-archive-label').textContent = context.label || context.title || '未命名任务';
    archiveModalEl.querySelector('#workspace-archive-source').textContent = compactPath(context.source, 76);
    archiveModalEl.querySelector('#workspace-archive-source').title = context.source || '';
    const categories = archiveModalEl.querySelector('#workspace-archive-categories');
    categories.innerHTML = (context.categories || []).map(item => `<button type="button" data-archive-parent="${escapeHtml(item.path)}" aria-pressed="false"><span>${escapeHtml(item.name)}</span><small>${escapeHtml(compactPath(item.path, 34))}</small></button>`).join('');
    categories.querySelectorAll('[data-archive-parent]').forEach(button => {
      button.addEventListener('click', () => {
        archiveParent = button.dataset.archiveParent;
        setArchiveError('');
        paintArchiveModal();
      });
    });
    const input = archiveModalEl.querySelector('#workspace-archive-folder-name');
    input.value = (context.workspace && context.workspace.suggestedName) || context.title || 'new-project';
    archiveModalEl.style.display = 'flex';
    paintArchiveModal();
    const firstCategory = categories.querySelector('button');
    (firstCategory || archiveModalEl.querySelector('#workspace-archive-custom-parent')).focus();
  }

  function closeArchiveModal() {
    if (!archiveModalEl || archiveBusy) return;
    // 这里原来会把「已问过」标记删掉，于是每轮回答结束都会重新弹一次归档框——
    // 用户点了「暂留 _scratch」等于白点。关闭 = 用户已经做过决定，本次运行不再打扰；
    // 同时落盘到 workspace 注册表，Hub 重启后也不再问同一个 workspace。
    if (archiveContext) {
      const key = `${archiveContext.scope}:${archiveContext.id}`;
      archivePromptedKeys.add(key);
      archiveSurfacedKeys.add(key);
      // 用户已经处理过这条建议（归档完成或明确暂留），chip 上的提示态要跟着落下，
      // 否则下一次 header 重绘又会把琥珀边点亮，看起来像没生效。
      archiveSuggestions.delete(key);
      if (archiveContext.source) {
        void ipcRenderer.invoke('workspace:dismiss-archive', { path: archiveContext.source })
          .catch(error => console.warn('[workspace] dismiss archive failed:', error && error.message));
      }
    }
    archiveModalEl.style.display = 'none';
    archiveDoneWithWarnings = false;
    setArchiveWarningList([]);
    archiveContext = null;
    archiveParent = null;
    if (archiveReturnFocus && typeof archiveReturnFocus.focus === 'function') archiveReturnFocus.focus();
    archiveReturnFocus = null;
    const next = archiveQueue.shift();
    if (next) setTimeout(() => openArchiveContext(next), 0);
  }

  async function submitArchive() {
    // 归档已经跑完、只剩「知道了」等用户确认降级信息时，这个按钮就是关闭键。
    if (archiveDoneWithWarnings) {
      closeArchiveModal();
      return;
    }
    if (!archiveContext || archiveBusy) return;
    const target = archiveTargetPath();
    if (!target) return;
    const key = `${archiveContext.scope}:${archiveContext.id}`;
    const input = archiveModalEl.querySelector('#workspace-archive-folder-name');
    archiveBusy = true;
    setArchiveError('');
    setArchiveWarningList([]);
    archiveWarnings.delete(key);
    paintArchiveModal();
    const submit = archiveModalEl.querySelector('#workspace-archive-submit');
    submit.textContent = '正在安全重连…';
    try {
      const result = await ipcRenderer.invoke('workspace:archive-and-restart', {
        scope: archiveContext.scope,
        id: archiveContext.id,
        parent: archiveParent,
        folderName: safeFolderName(input.value),
      });
      if (!result || !result.ok) throw new Error('归档未返回成功状态');
      // 返回值里的 warnings 与归档过程中推来的事件合并——两条腿都收，避免任一
      // 时序下漏掉降级信息。
      recordArchiveWarnings(key, result.warnings);
      const warnings = archiveWarnings.get(key) || [];
      window.dispatchEvent(new CustomEvent('workspace-archive-completed', {
        detail: { ...result, warnings },
      }));
      archiveBusy = false;
      if (warnings.length > 0) {
        // 归档本身成功了，不该报错，但也绝不能像以前那样只写 main 进程 console
        // 就当处理完了：框留在原地，把降级项摆出来，用户按「知道了」才关。
        archiveDoneWithWarnings = true;
        submit.textContent = '知道了';
        submit.disabled = false;
        setArchiveWarningList(warnings);
        return;
      }
      submit.textContent = '归档并继续';
      closeArchiveModal();
    } catch (error) {
      archiveBusy = false;
      submit.textContent = '重试归档';
      setArchiveError(error && error.message ? error.message : String(error));
      // 失败路径同样要带上已经推来的降级信息：main 里 restart 失败会 throw，
      // 那之前累积的 codex/transcript 降级过去就跟着返回值一起消失了。
      setArchiveWarningList(archiveWarnings.get(key) || []);
      paintArchiveModal();
    }
  }

  async function maybePromptArchive(scope, id) {
    const key = `${scope}:${id}`;
    if (!id || archivePendingKeys.has(key)) return false;
    // 判重要求两条同时成立：问过 + 真的呈现过。
    // 只满足前者的 key 是 P1-2 留下的历史损伤（建议被塞进没人读的 Map），
    // 补上 UI 之后必须放行重试，否则那些会话永远不会再被提示。
    if (archivePromptedKeys.has(key) && archiveSurfacedKeys.has(key)) return false;
    archivePendingKeys.add(key);
    try {
      let context = null;
      let ready = false;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        context = await ipcRenderer.invoke('workspace:archive-context', { scope, id });
        if (!context || !context.required) return false;
        if (context.workspace && context.workspace.suggestedName && context.resumeReady !== false) {
          ready = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 400));
      }
      // 轮询跑满还没就绪 = 拿到的是半成品 context（点开只会看到「正在等待安全重连信息」）。
      // 这种情况不落「已问过」标记，让下一轮 turn 结束时重新取一次，
      // 否则一个时序不巧的会话会被永久钉死在残缺建议上。
      if (ready) archivePromptedKeys.add(key);
      // 2026-07-29：不再自动弹全局模态。
      // 旧行为是首轮一结束就把归档框糊到用户脸上——既打断当前阅读，又可能弹在
      // 用户根本没在看的那个会话上（模态是全局的，不属于任何 session）。
      // 现在只记下建议并广播，由 workspace chip 上的一个轻提示承载，
      // 用户点它才打开归档框。什么都不点就当没这回事，不再追问。
      archiveSuggestions.set(key, context);
      if (ready) archiveSurfacedKeys.add(key);
      try {
        window.dispatchEvent(new CustomEvent('workspace-archive-suggestion', {
          detail: { key, scope, id, context },
        }));
      } catch {}
      return true;
    } catch (error) {
      console.warn('[workspace] archive reminder failed:', error && error.message);
      return false;
    } finally {
      archivePendingKeys.delete(key);
    }
  }

  // AI 群聊 header 的 workspace chip（meeting-room.js）和独立会话 header 的
  // 📁 路径（renderer.js renderMetricsRow）共用这一个函数。
  //
  // P1-2 的根因就是这段逻辑只在群聊侧写过一遍：独立会话的建议被存进
  // archiveSuggestions 之后没有任何消费点，用户永远看不到提示。抽成一个函数
  // 是为了让「只改一边」在结构上不再可能。
  //
  // 行为：有建议 → 加 has-archive-hint + 换 title，点击打开归档框；
  //       没建议 → 保持调用方当前行为（两处都是「打开工作目录」）。
  // 调用方每次重渲染都会重建元素，所以这里直接 addEventListener 不会重复绑定。
  function attachArchiveHint(el, scope, id, options = {}) {
    if (!el || !id) return false;
    const key = `${scope}:${id}`;
    const runFallback = () => {
      if (typeof options.onFallback === 'function') options.onFallback();
    };
    if (archiveSuggestions.has(key)) {
      el.classList.add('has-archive-hint');
      el.title = options.hintTitle || '这个任务还在临时区 · 点击归档到正式项目目录';
    } else {
      el.classList.remove('has-archive-hint');
      if (options.idleTitle) el.title = options.idleTitle;
    }
    el.addEventListener('click', () => {
      const context = archiveSuggestions.get(key);
      if (!context) {
        runFallback();
        return;
      }
      el.classList.remove('has-archive-hint');
      openArchiveContext(context);
    });
    return true;
  }

  // main 在归档过程中推来的降级信息。即使随后 restart 失败 throw，
  // 这些也已经落在 renderer 侧，不会跟着返回值一起丢。
  ipcRenderer.on('workspace-archive-warning', (_event, entry) => {
    if (!entry || !entry.id) return;
    recordArchiveWarnings(`${entry.scope}:${entry.id}`, [entry]);
  });

  async function createScratch(label = '未命名任务') {
    return ipcRenderer.invoke('workspace:create-scratch', { label });
  }

  // 平铺模式下的默认工作区 = 工作根本身。工作根没挂 .aiwork-root 标记时，
  // 主进程会自动退回建 _scratch，所以 renderer 这边不需要分支。
  async function createDefaultWorkspace(label = '未命名任务') {
    return ipcRenderer.invoke('workspace:default', { label });
  }

  async function pickWorkspace() {
    return ipcRenderer.invoke('workspace:pick');
  }

  // 新会话默认用「规则 → 场景」里设的默认场景（2026-10-13）；默认是编程开发时什么都不加。
  async function defaultSceneOpts(kind, opts) {
    if (opts.purpose) return {};
    const scenes = require('../core/session-scenes');
    if (!scenes.supportsScenes(kind, opts)) return {};
    try {
      const data = await require('./composer-scene').loadScenes(ipcRenderer);
      const id = data && data.defaultScene;
      const purpose = id && data.scenes.some(s => s.id === id) ? scenes.scenePurpose(id) : null;
      return purpose ? { purpose } : {};
    } catch (_) { return {}; }
  }

  async function createSession(kind, options = {}) {
    let workspace = options.workspace || null;
    if (!workspace && options.cwd) {
      workspace = await ipcRenderer.invoke('workspace:select', options.cwd);
    }
    // 兜底改成「默认工作区」而不是「新建 scratch」：平铺模式下任何没指定目录的
    // 入口（快捷键、外部调用、恢复流程）都该落到工作根，而不是又造一个一次性目录。
    if (!workspace) workspace = await createDefaultWorkspace(options.workspaceLabel || '未命名任务');
    return ipcRenderer.invoke('create-session', {
      kind,
      opts: {
        ...(options.opts?.taskMode === 'native' ? {} : await defaultSceneOpts(kind, options.opts || {})),
        ...(options.opts || {}),
        cwd: workspace.path,
        workspaceLabel: workspace.label,
        workspaceDraft: !!workspace.draft,
      },
    });
  }

  // quiet：后台刷新（模型清单等）报的错不抢滚动位置，只有用户点出来的操作才滚到报错。
  let createFailed = false; // 刚才那次创建没成功：启动窗口的状态行不再写「可用」；换配置、重试等清掉报错时一起清
  function setError(message = '', { quiet = false } = {}) {
    createFailed = false;
    const errorEl = document.getElementById('new-session-error');
    if (!errorEl) return;
    const text = message.replace(/Error invoking remote method '[^']+': (?:Error: )?/, '');
    // 5.5.24：报错用统一错误卡（已知问题直接给解法；悬停出现「问问 Agent」「一键反馈」）。CodeAgent 起不来时求助会改用别的 Agent。
    const card = text && window.HubErrorCard;
    if (card) {
      const split = /^([^：:]{1,24})[：:]\s*([\s\S]+)$/.exec(text);
      errorEl.innerHTML = card.html({ area: selectedKind === 'codeagent' ? 'codeagent' : 'session-create', severity: 'error',
        title: split ? split[1] : text.split(/\r?\n/)[0].slice(0, 120), cause: split ? split[2] : '', details: text,
        showDetails: /[A-Z]{4,}|Error|[{}\\/]|\b\d{3}\b/.test(text) });
    } else errorEl.textContent = text;
    errorEl.hidden = !message;
    // 报错卡在启动中心最底部；窗口不够高时它落在可视区外，点「创建会话」看起来毫无反应。出错就滚到它。
    if (message && !quiet && typeof errorEl.scrollIntoView === 'function') errorEl.scrollIntoView({ block: 'nearest' });
  }

  // Recent workspaces are the primary way to pick an existing path; the OS folder
  // dialog stays available as the fallback for directories Hub has never seen.
  let recentReadRevision = 0;
  async function loadRecent() {
    const ticket = ++recentReadRevision;
    try {
      const [listing, disk] = await Promise.all([
        ipcRenderer.invoke('workspace:list'),
        ipcRenderer.invoke('workspace:root-disk').catch(() => null),
      ]);
      if (ticket !== recentReadRevision) return;
      scratchRoot = (listing && listing.scratchRoot) || scratchRoot;
      workspaceRoot = (listing && listing.root) || workspaceRoot;
      if (listing && Object.prototype.hasOwnProperty.call(listing, 'configuredDefaultRoot')) {
        configuredDefaultRoot = String(listing.configuredDefaultRoot || '').trim();
        configuredDefaultRootLoaded = true;
      }
      flatWorkRoot = !!(listing && listing.flatRoot);
      rootInvalid = listing && listing.configuredRootError ? { error: listing.configuredRootError, missing: listing.configuredRootMissing || '' } : null;
      rootDisk = disk;
      recommendedItems = ((listing && listing.recommended) || [])
        .filter(item => item && item.path);
      recentItems = ((listing && listing.items) || [])
        .filter(item => item && item.path && !item.legacy)
        .slice(0, RECENT_LIMIT);
    } catch (error) {
      if (ticket !== recentReadRevision) return;
      recommendedItems = [];
      recentItems = [];
      console.warn('[workspace] recent list failed:', error && error.message);
    }
    renderRecommendations();
    renderRecent();
  }

  function renderRecommendations() {
    const section = document.getElementById('new-session-recommended-section');
    const listEl = document.getElementById('new-session-recommended');
    if (!section || !listEl) return;
    section.hidden = recommendedItems.length === 0;
    if (recommendedItems.length === 0) {
      listEl.innerHTML = '';
      return;
    }
    listEl.innerHTML = recommendedItems.map(item => {
      const selected = !!existingWorkspace
        && workspacePathKey(existingWorkspace.path) === workspacePathKey(item.path);
      return `<button type="button" class="session-recommended-item${selected ? ' selected' : ''}" role="option"`
        + ` aria-selected="${selected ? 'true' : 'false'}" data-recommended-path="${escapeHtml(item.path)}" title="${escapeHtml(item.path)}">`
        + `<strong>${escapeHtml(item.label || path.basename(item.path))}</strong>`
        + `<span>${escapeHtml(item.description || workspaceTierLabel(item.tier))}</span>`
        + `<small>${escapeHtml(compactPath(item.path, 30))}</small></button>`;
    }).join('');
    listEl.querySelectorAll('[data-recommended-path]').forEach(button => {
      button.addEventListener('click', () => {
        const target = recommendedItems.find(item => workspacePathKey(item.path) === workspacePathKey(button.dataset.recommendedPath));
        if (!target) return;
        existingWorkspace = target;
        workspaceMode = 'existing';
        workspaceTouchedByUser = true;
        setError('');
        renderRecommendations();
        renderRecent();
        paint();
      });
    });
  }

  async function loadPreparedProjects() {
    if (!PROJECT_LIBRARY) return;
    const loadId = ++projectLoadId;
    const list = document.getElementById('new-session-project-library');
    if (!list) return;
    list.textContent = '正在读取项目库…';
    try {
      const result = await ipcRenderer.invoke('workspace:prepared-projects');
      if (loadId !== projectLoadId) return;
      if (!Array.isArray(result?.items)) throw new Error('项目库返回格式无效');
      preparedProjects = result.items.filter(item => item && item.path);
      renderPreparedProjects();
    } catch (error) {
      if (loadId !== projectLoadId) return;
      preparedProjects = [];
      list.textContent = `项目库读取失败：${error.message}。可点击刷新重试，或浏览文件夹。`;
    }
  }

  function renderPreparedProjects() {
    const list = document.getElementById('new-session-project-library');
    if (!list) return;
    list.replaceChildren();
    if (!preparedProjects.length) {
      list.textContent = '暂无已整理的项目，可从下方最近工作区或浏览文件夹选择。';
      return;
    }
    for (const item of preparedProjects) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'session-recent-item';
      button.setAttribute('role', 'option');
      const selected = workspacePathKey(existingWorkspace?.path) === workspacePathKey(item.path);
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-selected', String(selected));
      button.dataset.projectPath = item.path;
      button.title = item.path;
      const text = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = item.name || path.basename(item.path);
      const location = document.createElement('small');
      location.textContent = item.path;
      text.append(name, location);
      button.append(text);
      button.addEventListener('click', async () => {
        button.disabled = true;
        setError('');
        try {
          const workspace = await ipcRenderer.invoke('workspace:select', item.path);
          if (!workspace?.path) throw new Error('项目目录不可用');
          existingWorkspace = workspace;
          workspaceMode = 'existing';
          workspaceTouchedByUser = true;
          await loadRecent();
          paint();
        } catch (error) {
          setError(`选择项目失败：${error.message}`);
        } finally {
          button.disabled = false;
          renderPreparedProjects();
        }
      });
      list.append(button);
    }
  }

  function renderRecent() {
    const listEl = document.getElementById('new-session-recent');
    if (!listEl) return;
    const recommendedKeys = new Set(recommendedItems.map(item => workspacePathKey(item.path)));
    const visibleRecentItems = recentItems.filter(item => !recommendedKeys.has(workspacePathKey(item.path)));
    if (visibleRecentItems.length === 0) {
      listEl.innerHTML = '<div class="session-recent-empty">暂无最近工作区，用右上角「浏览文件夹…」选择。</div>';
      return;
    }
    listEl.innerHTML = visibleRecentItems.map(item => {
      const selected = !!existingWorkspace && existingWorkspace.path === item.path;
      const disabled = item.tier === 'root';
      const badges = [];
      if (item.tier && item.tier !== 'project') {
        badges.push(`<span class="session-recent-badge tier-${escapeHtml(item.tier)}">${escapeHtml(workspaceTierLabel(item.tier))}</span>`);
      }
      if (item.draft && item.tier !== 'scratch') badges.push('<span class="session-recent-badge">临时</span>');
      if (item.pinned) badges.push('<span class="session-recent-badge">置顶</span>');
      return `<button type="button" class="session-recent-item${selected ? ' selected' : ''}" role="option"`
        + ` aria-selected="${selected ? 'true' : 'false'}" data-recent-path="${escapeHtml(item.path)}"`
        + ` title="${escapeHtml(disabled ? `${workspaceTierLabel(item.tier)}：${item.path}` : item.path)}"`
        + `${disabled ? ' disabled aria-disabled="true"' : ''}>`
        + `<div><strong>${escapeHtml(item.label || path.basename(item.path))}</strong>`
        + `<small>${escapeHtml(compactPath(item.path, 52))}</small></div><span class="session-recent-badges">${badges.join('')}</span></button>`;
    }).join('');
    listEl.querySelectorAll('[data-recent-path]').forEach(button => {
      button.addEventListener('click', () => {
        const target = visibleRecentItems.find(item => item.path === button.dataset.recentPath);
        if (!target) return;
        existingWorkspace = target;
        workspaceMode = 'existing';
        workspaceTouchedByUser = true;
        setError('');
        renderRecommendations();
        renderRecent();
        paint();
      });
    });
  }

  function launchSelection(kind, tuning, taskMode = taskModes?.initial(kind, hubLaunchDefaults, hubDefaultModels)) {
    const result = { model: tuning.model };
    if (taskMode && !codeagentTeamMember()) result.taskMode = taskMode;
    if (EFFORT_KINDS.has(kind)) result.effort = tuning.effort;
    if (MCP_KINDS.has(kind)) result.mcpProfile = tuning.mcpProfile;
    if (FAST_KINDS.has(kind)) result.fastMode = tuning.fastMode;
    if (CODEX_TIER_KINDS.has(kind)) result.codexSpeedTier = tuning.codexSpeedTier;
    if (DEEPSEEK_ROUTE_KINDS.has(kind)) result.deepseekRoute = tuning.deepseekRoute;
    return result;
  }

  function currentLaunchSelection() {
    return launchSelection(selectedKind, { model: selectedModel, effort: selectedEffort,
      mcpProfile: selectedMcpProfile, fastMode: selectedFastMode, codexSpeedTier: selectedCodexTier,
      deepseekRoute }, currentTaskMode());
  }

  // Compare saved tuning; the account selector saves immediately on its own.
  function paintDefaultModelButton() {
    const button = document.getElementById('new-session-model-default');
    if (!button) return;
    // CodeAgent 选了「跟随 CodeAgent」、而 Hub 里存着默认模型：按钮改成「改回跟随 CodeAgent」，点了清掉 Hub 的默认，
    // 以后新会话、助理、热帖整理都用 CodeAgent 自己的默认模型（2026-11-19 反馈 11e2dc81「怎么关掉默认的模型」的反方向）。
    const clearCodeagent = selectedKind === 'codeagent' && !selectedModel && !!hubDefaultModels.codeagent;
    button.dataset.action = clearCodeagent ? 'clear-codeagent' : '';
    if (clearCodeagent) {
      button.hidden = false;
      button.disabled = defaultsSaving || accountSaving || submitting;
      button.textContent = defaultsSaving ? '正在保存…' : '改回跟随 CodeAgent';
      button.title = `现在 Hub 默认用 ${hubDefaultModels.codeagent}；点了以后新会话、助理和热帖整理都用 CodeAgent 自己的默认模型`;
      const status = document.getElementById('new-session-default-status');
      if (status) status.textContent = `Hub 默认模型：${hubDefaultModels.codeagent} · 这次跟随 CodeAgent`;
      return;
    }
    const supported = !!selectedModel;
    button.hidden = !supported;
    if (!supported) return;
    // 公司版的「默认」是下次打开默认选中的那张卡（R49 审查 P1-2）：空 id 是「沿用本机 CLI 配置」卡，不能当成「没指定」。
    const defaults = launchSelection(selectedKind, resolveSessionTuning(selectedKind, companyApiKind(selectedKind) ? pickModelOf(selectedKind, companyDefaultPick(selectedKind)) : ''));
    const already = JSON.stringify(currentLaunchSelection()) === JSON.stringify(defaults);
    button.disabled = already || defaultsSaving || accountSaving || submitting || (selectedKind === 'codex' && !!accountReadError);
    button.textContent = defaultsSaving ? '正在保存…' : already ? (EFFORT_PICKER ? '整组默认 ✓' : '默认 ✓') : (EFFORT_PICKER ? '将整组设为默认' : '设为默认');
    button.title = already
      ? '下次新建会话将沿用这组配置'
      : (EFFORT_PICKER ? '保存模型、思考强度、速度和 MCP 等配置；用量账号切换后立即保存' : '下次新建会话默认用这个模型');
    const status = document.getElementById('new-session-default-status');
    if (status) status.textContent = defaultsSaving ? '正在保存整组配置' : already
      ? '新建会话将沿用这组配置' : '创建后下次自动沿用这次的选择';
  }

  function paintCodeagentAccount() {
    const field = document.getElementById('new-session-codeagent-account-field');
    const select = document.getElementById('new-session-codeagent-account');
    const control = document.getElementById('new-session-codeagent-choice');
    const note = document.getElementById('new-session-codeagent-account-note');
    const show = selectedKind === 'codeagent' && (companyAccounts || codeagentPool.usable > 0);
    const pickField = document.getElementById('new-session-codeagent-pool-field');
    const pickSelect = document.getElementById('new-session-codeagent-pool');
    if (field) field.hidden = !show;
    field?.classList.toggle('caa-account-field', companyAccounts);
    if (select) select.hidden = companyAccounts;
    if (control) control.hidden = !companyAccounts;
    fieldHint.setLabelText(fieldHint.fieldLabel(field), companyAccounts ? '账号' : '用量账号');
    if (note) note.hidden = !show;
    const manual = show && codeagentAccount === 'pool-manual';
    if (pickField) pickField.hidden = !manual || companyAccounts;
    if (selectedKind === 'codeagent' && codeagentSetup.current?.installed === false) {
      if (field) field.hidden = true;
      if (pickField) pickField.hidden = true;
      fieldHint.setFieldHint(note, 'CodeAgent 未安装。请先查看安装说明，安装后再选择账号与模型。', { level: 'warn', label: fieldHint.fieldLabel(field) });
      return;
    }
    if (!show || !select) return;
    const personal = codeagentPool.personal || {};
    const personalIssue = codeagentPoolError || personalStateText();
    const available = autoCandidateCount();
    const metadata = (type, account = {}) => companyAccounts ? ` data-account-info="${escapeHtml(JSON.stringify({ type, account, available }))}"` : '';
    select.dataset.accountList = companyAccounts ? '1' : '';
    const manage = companyAccounts ? `<option value="manage-accounts" data-account-divider="1"${metadata('manage')}>管理账号…</option>` : '';
    // 账号列表里个人账号是第一个（2026-11-05 用户定）；取值 personal / pool-manual 不变。
    const personalOption = section => `<option value="personal"${section ? ' data-account-section="指定账号"' : ''}${metadata('personal', personal)}>${escapeHtml('个人账号 · ' + accountOptionLabel(personal, { personal: true }))}</option>`;
    const autoOption = `<option value="pool"${metadata('auto')}${available ? '' : ' disabled'}>${escapeHtml(`自动挑号（${available} 个可用号，优先没有会话的号，个人账号最后用）`)}</option>`;
    let html = companyAccounts ? autoOption + personalOption(true) : personalOption(false) + autoOption;
    const chosenId = codeagentPoolPick || codeagentManualPick();
    if (companyAccounts) {
      const accounts = codeagentPool.accounts || [];
      const missing = manual && !accounts.some(a => a.id === chosenId);
      if (missing) html += `<option value="${escapeHtml(accountChoiceValue('pool-manual', chosenId))}" disabled>原账号不可用，请重新选择</option>`;
      html += accounts.map((a, index) => `<option value="${escapeHtml(accountChoiceValue('pool-manual', a.id))}"${metadata('account', a)}${accountState(a).usable ? '' : ' disabled'}>${escapeHtml(accountOptionLabel(a))}</option>`).join('') + manage;
    } else html += `<option value="pool-manual"${available ? '' : ' disabled'}>号池 · 手动选择</option>`;
    if (select.dataset.built !== html) { select.innerHTML = html; select.dataset.built = html; }
    select.value = companyAccounts ? accountChoiceValue(codeagentAccount, chosenId) : codeagentAccount;
    select.disabled = submitting;
    if (companyAccounts && control) {
      const account = manual ? (codeagentPool.accounts || []).find(a => a.id === chosenId) || { note: '原账号不可用', state: 'login-required' } : personal;
      const content = renderAccountControl({ type: manual ? 'account' : codeagentAccount === 'pool' ? 'auto' : 'personal', account, available });
      if (control.innerHTML !== content) control.innerHTML = content;
      control.disabled = submitting;
      control.title = select.selectedOptions[0]?.textContent || '选择账号';
    }
    if (manual && pickSelect && !companyAccounts) {
      pickSelect.dataset.accountList = companyAccounts ? '1' : '';
      const missing = codeagentPoolPick && !(codeagentPool.accounts || []).some(a => a.id === codeagentPoolPick);
      const options = (missing ? `<option value="${escapeHtml(codeagentPoolPick)}" disabled>原账号已移出，请重新选择</option>` : '') + (codeagentPool.accounts || []).map(a => `<option value="${escapeHtml(a.id)}"${metadata('account', a)}${accountState(a).usable ? '' : ' disabled'}>${escapeHtml(accountOptionLabel(a))}</option>`).join('') + manage;
      if (pickSelect.dataset.built !== options) { pickSelect.innerHTML = options; pickSelect.dataset.built = options; }
      pickSelect.value = codeagentPoolPick || codeagentManualPick();
      pickSelect.disabled = submitting;
    }
    // 不可用、个人账号有问题（含需登录的「登录」按钮）留在原位；其余是纯说明，进「账号」标签旁的 ⓘ。
    const unavailableNow = codeagentSelectionUnavailable();
    const accountHintIssue = unavailableNow || (!codeagentUsesPool() && !!personalIssue);
    fieldHint.setFieldHint(note, unavailableNow
      ? '当前账号不可用，请到「Token」页登录、恢复使用或添加账号。'
      : !codeagentUsesPool()
      ? (personalIssue ? `个人账号提示：${personalIssue}。仍可创建会话，在会话「后台」按提示处理。` : '个人账号：用你自己登录的 CodeAgent，和以前一样。')
      // 一个号固定一个模型（2026-10-20 用户）：启动中心不再有 CodeAgent 模型菜单，这里不再提它。
      : manual ? '指定账号：整段会话固定使用这个号及其默认模型。'
      : '自动挑号会跳过暂停或需登录的号，其他号都不可用时才用个人账号；整段会话固定使用选中的账号。',
    { level: unavailableNow ? 'error' : accountHintIssue ? 'warn' : 'info', label: fieldHint.fieldLabel(field) });
    if (note && !codeagentUsesPool() && accountState(personal, { personal: true }).label === '需登录') {
      require('./sticky-notice').appendCodeAgentLoginButton(document, note, ipcRenderer);
    }
  }

  function paintCompanyAccount() {
    const field = document.getElementById('new-session-company-account-field');
    const select = document.getElementById('new-session-company-account');
    const control = document.getElementById('new-session-company-account-choice');
    const note = document.getElementById('new-session-company-account-note');
    const show = companyAccountShown();
    if (field) field.hidden = !show;
    if (note) note.hidden = !show;
    if (!show || !select) return;
    const view = companyAccountState();
    if (select.dataset.built !== view.html) { select.innerHTML = view.html; select.dataset.built = view.html; }
    select.value = view.value;
    const pinned = !!(companyPick[selectedKind]?.once && companyPick[selectedKind]?.personalOnly);
    select.disabled = submitting || pinned;
    if (control) {
      const content = renderAccountControl(view.control);
      if (control.innerHTML !== content) control.innerHTML = content;
      control.disabled = submitting || pinned;
      control.title = pinned ? '本人模型已绑定个人账号。要改账号，请先恢复原设置。' : select.selectedOptions[0]?.textContent || '选择账号';
    }
    fieldHint.setFieldHint(note, codeagentPoolError ? `${codeagentPoolError}；仍可选「自动挑号」。` : view.note,
      { level: view.unavailable ? 'error' : codeagentPoolError ? 'warn' : 'info', label: fieldHint.fieldLabel(field) });
  }

  let launchConfigLayout = null, launchAccountCtx = null;
  // 2026-11-01 用户选定 C：左栏账号、右栏参数，少选项的下拉框画成分段按钮；原 <select> 仍是取值来源。
  function paintLaunchLayout() {
    if (!LAUNCH_LAYOUT_C) return;
    try {
      if (!launchConfigLayout) launchConfigLayout = require('./launch-config-layout.js').createLaunchConfigLayout({ document, ipcRenderer, escapeHtml });
      launchConfigLayout.paint(launchAccountCtx || { kind: selectedKind, showAccount: false });
    } catch (error) { globalThis.__launchLayoutError = error.stack || error.message; console.warn('[launch-center] 启动配置布局未生效：' + error.message); }
  }
  function paintModelCards(show = companyApiKind(selectedKind) && !!companyProvider[selectedKind]) {
    const wrap = document.getElementById('new-session-model-cards-wrap');
    const list = document.getElementById('new-session-model-cards');
    const note = document.getElementById('new-session-model-cards-note');
    if (!wrap || !list) return;
    wrap.hidden = !show;
    if (!show) return;
    const kind = selectedKind;
    const cards = modelCards.cardsFor(kind, companyProvider[kind], companyProxyStatus, companyPick[kind],
      { codeagentInstalled: require('./codeagent-preference').detectedInstalled() });
    // 卡太多时折成 3 行 +「更多模型」，1440×900 一屏放下（R45-3 审查 P1-3）。
    const html = modelCards.renderCards(modelCards.foldCards(cards, { expanded: !!modelCardsExpanded[kind] }), escapeHtml);
    if (list.dataset.built !== html) { list.innerHTML = html; list.dataset.built = html; }
    list.dataset.kind = kind;
    list.querySelectorAll('.session-model-card').forEach(card => { card.disabled = submitting; });
    // 选中的是公司模型、但反代还不能用：卡下面用一句话讲原因和怎么办。
    const picked = cards.find(card => card.checked);
    const explain = picked && picked.source === 'company' && ['needs', 'error', 'busy'].includes(picked.state) ? picked.tip : '';
    if (note) { note.hidden = !explain; note.textContent = explain; note.dataset.state = picked?.state || ''; }
    // 推荐用 API key（没装 CodeAgent）：每次打开启动中心自动展开一次就地配置，用户不用先找到那张卡。
    // F1 布局下改由右栏顶部状态行与连接管理承接，不在模型卡下就地展开。
    if (cards[0]?.state === 'suggest' && !gatewayAutoOpened && !window.LaunchF1?.hasConn?.()) { gatewayAutoOpened = true; void gatewaySetup().open(); }
  }

  // 启动中心就地配 API 网关（renderer/api-gateway-inline.js）：点「用部门 API key」卡展开，保存后选中网关默认模型。
  let gatewayInline = null, gatewayAutoOpened = false;
  const modelCardsExpanded = Object.create(null);
  function gatewaySetup() {
    if (!gatewayInline) gatewayInline = require('./api-gateway-inline').createGatewayInline({ document, ipcRenderer, escapeHtml,
      // meta（一键领取免费 key 时有）：target 'source' 表示免费 key 另存成了独立 API 源，选中它自己的模型卡，不改默认源的选择。
      onSaved: (gateway, meta = null) => {
        const pick = meta?.target === 'source'
          ? { source: 'gateway', gatewayId: meta.sourceId, model: meta.model || meta.models?.[0] || '' }
          : { source: 'gateway', model: gateway?.model || '' };
        void applyGatewayPick(pick);
      } });
    let panel = document.getElementById('new-session-gw-setup');
    if (!panel) {
      panel = Object.assign(document.createElement('div'), { id: 'new-session-gw-setup', className: 'gw-inline', hidden: true });
      document.getElementById('new-session-model-cards')?.after(panel);
      gatewayInline.attach(panel);
    }
    return gatewayInline;
  }

  // 新接入的来源只选给当前工具。刷新期间切走，不替别的工具选模型。
  async function applyPersonalModel(model, current, { once = false } = {}) {
    const kind = selectedKind;
    if (!companyApiKind(kind) || submitting || !model || !current()) return false;
    if (!once) await loadCompanyApiCatalog(kind);
    if (kind !== selectedKind || submitting || !current() || companyProxyStatus?.shared
      || companyProxyAccountView.personalLoginFailed(companyProxyStatus)
      || !modelCards.companyModels(companyProvider[kind]).some(item => item.id === model)) return false;
    // 仅绑定当前工具的这次选择，保留其他工具的默认账号。
    companyPick[kind] = { source: 'company', model, personalOnly: true, ...(once ? { once: true } : {}) };
    selectedModel = companyPickModel(kind); modelTouchedByUser = true; tuningTouchedByUser = true;
    setError(''); paint();
    return true;
  }
  // 「更多来源」只影响当前草稿。不复用普通模型卡的保存流程。
  const previousSources = new Map();
  function sourceAvailable(kind, pick) {
    const provider = companyProvider[kind];
    if (pick.source === 'company') return pick.personalOnly && !companyProxyStatus?.shared
      && !companyProxyAccountView.personalLoginFailed(companyProxyStatus)
      && modelCards.companyModels(provider).some(m => m.id === pick.model);
    if (pick.source !== 'gateway') return false;
    const models = pick.gatewayId === 'default' ? modelCards.gatewayModels(provider)
      : modelCards.apiSources(provider).find(s => s.id === pick.gatewayId)?.models;
    return !!models?.some(m => m.id === pick.model);
  }
  async function applySourcePick(kind, pick, current, launch) {
    const revision = modalRevision, before = selectedKind;
    if (!companyApiKind(kind) || submitting || !current()) return false;
    await loadCompanyApiCatalog(kind);
    if (revision !== modalRevision || submitting || !current() || !sourceAvailable(kind, pick)) return false;
    if (!launch) openNewSessionModal({ kind });
    else {
      if (selectedKind !== before || menuEl.style.display === 'none') return false;
      if (selectedKind !== kind) {
        rememberTuning(selectedKind);
        applyLaunchKind(kind);
        modelTouchedByUser = false;
        tuningTouchedByUser = false;
        applyTuningMemory(kind);
        prepareLaunchAuth();
      }
    }
    if (selectedKind !== kind) return false;
    if (!companyPick[kind]?.once) previousSources.set(kind, {
      pick: companyPick[kind] || companyDefaultPick(kind), touched: modelTouchedByUser, tuning: tuningTouchedByUser,
    });
    if (pick.source === 'company') {
      setError('');
      return applyPersonalModel(pick.model, current, { once: true });
    }
    companyPick[kind] = { ...pick, once: true };
    selectedModel = pick.model; modelTouchedByUser = tuningTouchedByUser = true;
    setError(''); paint(); return true;
  }
  function restoreSourcePick() {
    const prior = previousSources.get(selectedKind);
    if (!companyPick[selectedKind]?.once || submitting) return;
    companyPick[selectedKind] = prior?.pick || companyDefaultPick(selectedKind);
    selectedModel = companyPickModel(selectedKind);
    modelTouchedByUser = !!prior?.touched;
    tuningTouchedByUser = !!prior?.tuning;
    previousSources.delete(selectedKind);
    setError(''); paint();
  }
  function applyGatewayPick(pick) {
    if (!pick || !pick.source) return Promise.resolve(false);
    const kind = selectedKind;
    if (pick.protocol === 'anthropic' && kind !== 'claude') {
      setError('已保存。这个接口仅支持 Claude Code，请切换到 Claude Code 选择它。');
      return Promise.resolve(false);
    }
    return loadHubDefaultModels({ refreshAccount: true }).then(() => loadPrimaryModelCatalogs()).then(() => {
      if (kind !== selectedKind || !companyApiKind(kind)) return false;
      companyPick[kind] = { ...pick }; selectedModel = companyPickModel(kind); modelTouchedByUser = true; tuningTouchedByUser = true;
      setError(''); paint();
      return true;
    }).catch(error => { setError(error.message); return false; });
  }
  function pickModelCard(card) {
    if (!card) return;
    pickModelCardById(card.dataset.modelCard, { focus: true });
  }
  function pickModelCardById(id, { focus = false } = {}) {
    const kind = selectedKind;
    if (!id || !companyApiKind(kind) || submitting) return;
    // F1（renderer/launch-f1.js）：「用部门 API key」改去连接管理统一配置，不再在模型卡下就地展开。
    if (id === 'gw-setup' && window.LaunchF1?.hasConn?.()) { window.LaunchF1.openConn(); return; }
    if (id === 'gw-setup') { const g = gatewaySetup(); if (g.isOpen) g.close(); else void g.open(); return; }
    if (id === 'more') { modelCardsExpanded[kind] = !modelCardsExpanded[kind]; paint(); return; }
    const parsed = modelCards.parseCardId(id);
    const apiProfile = companyProvider[kind]?.apiProfiles?.find(item => parsed.base === 'api:' + item.id);
    // 解密失败时直接定位到这个账号补 Key，保留启动中心的目录及其他选择。
    if (apiProfile?.apiKeyNeedsInput || (parsed.base === 'own' && companyProvider[kind]?.apiKeyNeedsInput && !companyProvider[kind]?.apiProfiles?.length)) {
      void window.__companyApiOpen?.(kind, apiProfile?.id || '');
      return;
    }
    companyPick[kind] = apiProfile ? { source: 'api', profileId: apiProfile.id, model: parsed.model || apiProfile.model }
      : parsed.base === 'own' ? { source: 'own', model: parsed.model }
        : modelCards.parseGatewayCardId(id) ? { source: 'gateway', ...modelCards.parseGatewayCardId(id) } : { source: 'company', model: id };
    selectedModel = companyPickModel(kind);
    modelTouchedByUser = true;
    tuningTouchedByUser = true;
    setError(''); paint(); // 换了模型：上一次创建失败的提示不再挂着
    if (focus) document.querySelector(`#new-session-model-cards [data-model-card="${CSS.escape(id)}"]`)?.focus();
  }

  // 权限模式（core/permission-modes.js）：每个工具有自己的默认档（renderer/launch-last-permission.js，「设为默认」或建成会话时改它），
  // 本次打开里点选的只用于这次启动（本次覆盖）；新用户默认最保守的一档，老用户升级保留原来的选择。
  const permissionModes = require('../core/permission-modes');
  const lastPermission = require('./launch-last-permission');
  let permissionPick = Object.create(null);
  // ZCode 这次按终端方式启动（运行方式选了终端，或组队成员）：终端启动时进不了「只读」（审查 P0-1），这一档灰掉。
  const zcodeTerminalRun = (kind = selectedKind) => ZCODE_ON && kind === 'glm' && (structuredSwitches.glm === false || codeagentTeamMember());
  // 这次窗口里各工具的默认档：打开窗口时从「默认权限」读一次固定下来（pinLaunchDefaults，复审第 1 项补充 P1）。
  // 别的窗口建成会话会把它那次的档写回默认；已经开着的这次窗口照旧显示、照旧使用打开时的默认档，免得用户看到的是一档、建出来是另一档。
  // 只有这次窗口里自己的操作（设为默认、恢复默认、在这次窗口建成会话）才改它（adoptPermissionDefault）。
  let permissionDefaults = Object.create(null);
  function windowPermissionDefault(kind) {
    const base = permissionModes.baseKind(kind);
    if (!(base in permissionDefaults)) permissionDefaults[base] = lastPermission.recall(localStorage, kind);
    return permissionDefaults[base];
  }
  function adoptPermissionDefault(kind) {
    permissionDefaults[permissionModes.baseKind(kind)] = lastPermission.recall(localStorage, kind);
    delete permissionPick[kind];
  }
  function currentPermissionMode(kind = selectedKind) {
    if (!permissionModes.supportsSwitch(kind)) return permissionModes.DEFAULT_MODE;
    const picked = permissionModes.normalize(kind, permissionPick[kind]) || windowPermissionDefault(kind);
    // 终端进不去的档（ZCode 终端的只读）不带去启动：落回这个工具的保守默认档，下拉与说明行如实显示。
    return zcodeTerminalRun(kind) && permissionModes.terminalBlockedReason(kind, picked) ? permissionModes.launchDefault(kind) : picked;
  }
  // 「只允许 AI 改工作目录内的文件」（core/workspace-guard.js，R34）：Claude / CodeAgent 终端会话能挂拦截，记住上次勾选；
  // Codex、Lite 等拦不住的只显示一行小字，不给勾选框。
  const workspaceGuard = require('../core/workspace-guard');
  const GUARD_STORAGE_KEY = 'hub.launch.workspaceGuard.v1';
  let guardPick = null;
  // 上次勾没勾也按窗口固定（同权限）：null 表示还没打开过窗口，照存的读。
  let guardPinned = null;
  const guardStored = () => { try { return localStorage.getItem(GUARD_STORAGE_KEY) === '1'; } catch { return false; } };
  function guardRemembered() { return guardPinned === null ? guardStored() : guardPinned; }
  // 打开新的一次窗口时调用：权限默认档、工作区守卫的「上次勾选」按此刻存的固定下来，之后只认这次窗口里的操作。
  function pinLaunchDefaults() {
    permissionDefaults = Object.create(null);
    for (const kind of permissionModes.SWITCHABLE_KINDS) permissionDefaults[permissionModes.baseKind(kind)] = lastPermission.recall(localStorage, kind);
    guardPinned = guardStored();
  }
  function guardAvailable() {
    if (!workspaceGuard.supports(selectedKind)) return false;
    return !codeagentCardMode();
  }
  function guardChecked() { return guardAvailable() && (guardPick === null ? guardRemembered() : guardPick); }
  function paintWorkspaceGuard() {
    const box = document.getElementById('new-session-workspace-guard');
    const field = document.getElementById('new-session-workspace-guard-field');
    const input = document.getElementById('new-session-workspace-guard-input');
    const noteEl = document.getElementById('new-session-workspace-guard-note');
    if (!box) return;
    const text = workspaceGuard.note(selectedKind, guardChecked(), { available: guardAvailable() });
    box.hidden = !text;
    if (!text) return;
    if (field) field.hidden = !guardAvailable();
    if (input) { input.checked = guardChecked(); input.disabled = submitting; }
    // 窄窗口一行放不下时省略号截断，悬停看全文。
    if (noteEl) { noteEl.textContent = text; noteEl.title = text; noteEl.dataset.tone = guardChecked() ? '' : 'warn'; }
  }
  function paintPermission() {
    const field = document.getElementById('new-session-permission-field');
    const select = document.getElementById('new-session-permission');
    const note = document.getElementById('new-session-permission-note');
    const desc = document.getElementById('new-session-permission-desc');
    const reset = document.getElementById('new-session-permission-reset');
    const makeDefault = document.getElementById('new-session-permission-setdefault');
    if (!field || !select) return;
    const show = selectedKind !== 'powershell';
    field.hidden = !show;
    if (note) note.hidden = !show;
    if (!show) return;
    const supported = permissionModes.supportsSwitch(selectedKind);
    const userDefault = supported ? windowPermissionDefault(selectedKind) : permissionModes.DEFAULT_MODE;
    // 五档全列：不支持的灰掉、悬停看原因（公司版下拉 launch-select-popover.js 认 disabled 与 title）。
    const options = permissionModes.optionsFor(selectedKind, { userDefault, terminal: zcodeTerminalRun() });
    const signature = selectedKind + '|' + userDefault + '|' + options.map(option => option.id + (option.supported ? '' : '-')).join(',');
    if (select.dataset.builtFor !== signature) {
      select.innerHTML = options.map(option => `<option value="${escapeHtml(option.id)}"${option.supported ? '' : ' disabled'} title="${escapeHtml(option.desc)}">${escapeHtml(option.label)}</option>`).join('');
      select.dataset.builtFor = signature;
    }
    const mode = currentPermissionMode();
    select.value = mode;
    select.disabled = !supported || submitting;
    field.classList.toggle('is-unsupported', !supported);
    const bypass = mode === permissionModes.DEFAULT_MODE;
    const override = supported && mode !== userDefault;
    const grey = options.filter(option => !option.supported);
    const hint = [
      !supported ? `这个工具${permissionModes.UNSUPPORTED_NOTE}权限模式，始终完全放行：${permissionModes.BYPASS_RISK}`
        : bypass ? `完全放行：${permissionModes.BYPASS_RISK}`
        : permissionModes.describe(selectedKind, mode) + (mode === 'default' || mode === 'acceptEdits' ? ' 需要确认时会话显示「等待输入」，点进终端选择即可。' : ''),
      override ? `这次启动用「${permissionModes.MODES[mode].label}」，创建后下次也默认用它（原来是「${permissionModes.MODES[userDefault].label}」）。` : '',
      supported ? permissionModes.liveSwitchNote(selectedKind) : '',
      supported && grey.length ? '灰掉的档：' + grey.map(option => `${permissionModes.MODES[option.id].label}——${option.desc}`).join(' ') : '',
    ].filter(Boolean).join('\n');
    if (desc) desc.textContent = override ? `本次改为：${permissionModes.MODES[mode].label}（原默认 ${permissionModes.MODES[userDefault].label}）` : `默认：${permissionModes.MODES[userDefault].label}`;
    if (note) note.dataset.risk = bypass ? '1' : '';
    if (makeDefault) { makeDefault.hidden = !override; makeDefault.disabled = submitting; }
    if (reset) {
      reset.hidden = !supported || override || userDefault === permissionModes.launchDefault(selectedKind);
      reset.disabled = submitting;
      reset.title = supported ? `回到「${permissionModes.MODES[permissionModes.launchDefault(selectedKind)].label}」` : '';
    }
    // 档位说明（含「完全放开」的风险提示、已开会话怎么换档、灰掉的原因）进「权限模式」旁的 ⓘ，完全放开时图标染成琥珀色；
    // 下面只在「设为默认」「恢复默认」有用时留一行。
    fieldHint.setIconHint(fieldHint.fieldLabel(field), hint, { tone: bypass ? 'risk' : 'info' });
    if (note) { note.dataset.hintLevel = 'status'; note.hidden = (!reset || reset.hidden) && (!makeDefault || makeDefault.hidden); }
  }

  const STRUCTURED_RUN_NOTE = '运行方式：结构化主通道（实验）';
  function structuredRunNoteFull(kind) {
    const name = { claude: 'Claude Code', codeagent: 'CodeAgent', 'deepseek-acp': 'DSH' }[kind] || '这一家';
    return `「设置 → 模型与账号 → 接入与默认模型」里开了「实验：结构化主通道」，之后新建的 ${name} 单独会话平时看卡片，点「后台」立即打开真实终端；`
      + '出问题自动回终端。组队、群聊等仍用终端。';
  }
  function paintRunMode() {
    const field = document.getElementById('new-session-run-mode-field');
    const select = document.getElementById('new-session-run-mode');
    const note = document.getElementById('new-session-run-mode-note');
    if (!field || !select) return;
    // 「运行在」（远程 SSH）只给普通 CodeAgent 会话：其他种类、组队成员不显示这一行；交接材料只能给本机会话时也不显示（原因在提示区）。
    const teamMember = codeagentTeamMember();
    const remotePossible = selectedKind === 'codeagent' && !teamMember && !handoffLocalOnly;
    // 只在还没挂进页面时挂一次：F1 会把它挪到「工作目录」下面的「运行在」行，这里每次重挂会把它搬回收起的「更多设置」里（审查 P0-3）。
    const whereRoot = document.getElementById('new-session-where');
    if (!whereRoot || !whereRoot.isConnected) remotePanel.mount(document.getElementById('new-session-tuning'));
    remotePanel.setAvailable(remotePossible);
    if (remotePossible && remotePanel.isRemote()) {
      field.hidden = true;
      if (note) { note.hidden = true; if (note.dataset.structuredRun) delete note.dataset.structuredRun; note.removeAttribute('title'); }
      return;
    }
    if (structuredRunEligible() && !teamMember) {
      const family = STRUCTURED_KIND_FAMILY[selectedKind];
      const card = structuredSwitches[family] === true;
      const name = { claude: 'Claude Code', dsh: 'DSH', codex: 'Codex', opencode: 'opencode', kimi: 'Kimi Code', pi: 'pi', qwen: 'Qwen Code', glm: 'ZCode' }[family];
      if (note && note.dataset.structuredRun) delete note.dataset.structuredRun;
      if (note) note.removeAttribute('title');
      field.hidden = false;
      if (note) note.hidden = false;
      select.disabled = submitting || structuredSaving;
      select.value = card ? 'serve' : 'pty';
      fieldHint.setFieldHint(note, card
        ? `卡片模式：逐字流式显示回答，点「后台」可开真实终端接着聊。之后新建的 ${name} 单独会话都用它。`
        : `终端模式（PTY）：一直开着真实终端。之后新建的 ${name} 会话都用它。`, { label: fieldHint.fieldLabel(field) });
      return;
    }
    const structuredFamily = { codeagent: 'codeagent' }[selectedKind];
    if (structuredFamily && structuredSwitches[structuredFamily] === true && structuredLaunchReady[structuredFamily] === true && !teamMember) {
      // 只读一行：不给下拉，说明原位显示（下拉隐藏后标签看不见，说明不进 ⓘ），完整说明放悬停。
      field.hidden = true;
      if (note) {
        note.hidden = false;
        fieldHint.setFieldHint(note, STRUCTURED_RUN_NOTE, { level: 'status', label: fieldHint.fieldLabel(field) });
        note.title = structuredRunNoteFull(selectedKind);
        note.dataset.structuredRun = '1';
      }
      return;
    }
    if (note && note.dataset.structuredRun) delete note.dataset.structuredRun;
    const cardKind = cardRunEligible();
    if (note) note.removeAttribute('title');
    const show = selectedKind === 'codeagent' || cardKind;
    field.hidden = !show;
    if (note) note.hidden = !show;
    if (!show) return;
    select.disabled = submitting || codeagentRunModeSaving || (selectedKind === 'codeagent' && teamMember);
    if (cardKind) {
      const card = cardRunModes[selectedKind] === 'card';
      const name = selectedKind === 'claude' ? 'Claude Code' : 'DSH';
      select.value = card ? 'serve' : 'pty';
      fieldHint.setFieldHint(note, card
        ? `ACP 试点：平时看卡片，点「后台」时同一会话切到真实终端（${selectedKind === 'claude' ? '约 2 到 6 秒' : '约 5 到 15 秒，电脑忙时更久'}），回到卡片 3 分钟后自动换回。之后新建的 ${name} 会话都用它。`
        : `PTY：一直开着真实终端，和现在一样。之后新建的 ${name} 会话都用它。`, { label: fieldHint.fieldLabel(field) });
      return;
    }
    const runMode = effectiveCodeagentRunMode();
    select.value = runMode;
    // 卡片模式与终端模式的差异（#157）：一句定位接上不支持清单，进运行方式标签旁的 ⓘ 悬停看，不弹窗、不加横幅。
    fieldHint.setFieldHint(note, teamMember ? '组队成员使用终端模式，以启用成员操作守卫。' : runMode === 'serve'
      ? require('../core/codeagent-lite-limits').liteDiffText()
      : '终端模式：每个会话使用独立终端。', { label: fieldHint.fieldLabel(field) });
  }

  function paintTuning() {
    paintRunMode();
    const accountField=document.getElementById('new-session-account-field');
    const accountSelect=document.getElementById('new-session-account');
    const accountNote=document.getElementById('new-session-account-note');
    const isClaudeAccount=selectedKind === 'claude';
    const isAntigravityAccount=selectedKind === 'gemini';
    const accountKind=isAntigravityAccount ? 'gemini' : isClaudeAccount ? 'claude' : 'codex';
    const accounts=(isAntigravityAccount ? antigravityAccounts : isClaudeAccount ? rankedClaudeAccounts() : codexAccounts)
      .map(p => ({ ...p, risk: accountRisk.optionNote(accountKind, p.id) }));
    const selectedAccount=isAntigravityAccount ? antigravityAccountId : isClaudeAccount ? launchClaudeAccountId() : codexAccountId;
    const showAccount=!companyApiKind(selectedKind) && (isAntigravityAccount || selectedKind === 'codex' && codexBackend !== 'api' || isClaudeAccount && claudeBackend !== 'api');
    if (accountField) accountField.hidden=!showAccount;
    // 读取失败、正在切换、刚同步、风控留在原位一行；推荐理由和「新建 / 已有会话用哪个号」是纯说明，进「用量账号」旁的 ⓘ。
    let accountHintText='';
    if (accountNote) {
      const risk = showAccount ? accountRisk.describe(accountKind, pendingAccountId || selectedAccount) : '';
      accountNote.dataset.accountRisk = risk ? '1' : '';
      const info = isAntigravityAccount ? '新建会话使用所选 Antigravity 账号；已有会话保持原账号。首次使用请到账号页完成此账号授权。' : isClaudeAccount ? claudeRecommendationNote()+'新建会话使用所选账号；已有会话恢复、重启仍用原账号。首次使用请到账号页完成此账号授权。' : '新建会话使用所选账号；此会话随后独立换号，恢复和重启仍用会话自己的账号。';
      const [text, level] = risk ? ['⚠ 所选账号' + risk + '。建议换一个账号。', 'warn']
        : accountReadError ? [accountReadError, 'error'] : accountSaving ? ['正在切换用量账号…', 'status']
        : accountNotice ? [accountNotice, 'status'] : [info, 'info'];
      fieldHint.setFieldHint(accountNote, text, { level, label: fieldHint.fieldLabel(accountField) });
      if (!showAccount) accountNote.hidden = true;
      accountHintText = showAccount && level === 'info' ? text : '';
    }
    if (accountSelect) {
      const signature=JSON.stringify(accounts);
      if (accountSelect.dataset.accounts !== signature) {
        // The hand-typed label has been wrong before; lead with the account the profile is
        // actually logged into and keep the label as the secondary hint.
        accountSelect.innerHTML=accounts.map(p=>`<option value="${escapeHtml(p.id)}">${escapeHtml(`${p.risk ? p.risk + ' · ' : p.recommended ? '推荐 · ' : ''}${p.email ? `${p.email}（${p.label || p.id}）` : `${p.label || p.id} · 账号未确认`}${p.hint ? ` · ${p.hint}` : ''}`)}</option>`).join('');
        accountSelect.dataset.accounts=signature;
      }
      accountSelect.value=pendingAccountId || selectedAccount;
      accountSelect.disabled=accountSaving || submitting || !accounts.length || !!accountReadError;
    }
    // C 布局（launch-config-layout.js）左栏账号列表用的同一份数据。
    launchAccountCtx={kind:selectedKind,showAccount,accounts,selectedId:pendingAccountId || selectedAccount,disabled:accountSaving || submitting || !accounts.length || !!accountReadError,ranking:isClaudeAccount ? claudeRanking : null,hint:accountHintText};
    paintCodeagentAccount();
    paintCompanyAccount();
    const label = document.getElementById('new-session-tuning-label');
    const grid = document.getElementById('new-session-tuning');
    const modelSelect = document.getElementById('new-session-model');
    const effortField = document.getElementById('new-session-effort-field');
    const effortSelect = document.getElementById('new-session-effort');
    const mcpField = document.getElementById('new-session-mcp-field');
    const mcpSelect = document.getElementById('new-session-mcp');
    if (!grid || !modelSelect) return;
    grid.dataset.kind = selectedKind;
    grid.dataset.account = String(showAccount);

    const options = launchModelOptions(selectedKind);
    // 异步加载后的旧调参记忆可能覆盖卡片默认值；卡片存在时，它就是本次启动的选择。
    if (companyApiKind(selectedKind) && companyPick[selectedKind]) selectedModel = companyPickModel(selectedKind);
    const hasModels = options.length > 0 || selectedKind === 'codeagent';
    // 没有模型但有模型卡（没配 Key 的 DSH）：照样显示，「用部门 API key」引导卡就在里面。
    const useCards = companyApiKind(selectedKind) && !!companyProvider[selectedKind];
    const section = document.getElementById('new-session-config-section');
    if (section) section.hidden = !hasModels && !useCards;
    if (label) label.hidden = !hasModels && !useCards;
    grid.hidden = !hasModels;
    if (!hasModels) {
      // PowerShell 之类没有模型的 kind 整块 grid 隐藏。但提示条在 grid 外面，
      // 早退不管它就会把上一个 kind 的文案（"Codex 没有 fast 模式…"）留在屏幕上。
      // 顺手把三个 field 也归位，免得 hidden 属性停在上一个 kind 的状态。
      const staleNote = document.getElementById('new-session-tuning-note');
      if (staleNote) { staleNote.hidden = true; staleNote.textContent = ''; }
      // F1 布局把模型下拉挪出了 grid：只藏 grid 时下拉还显示上一个工具（如 CodeAgent）的选项。这里清空并藏起来，有模型时下面会再显示。
      // 连选项缓存签名一起清掉（复审 P0-1）：否则 CodeAgent → 没有模型的工具 → 切回 CodeAgent，签名没变就不重建，下拉永久为空。
      modelSelect.replaceChildren(); delete modelSelect.dataset.builtFor;
      const staleModelField = document.getElementById('new-session-model-field');
      if (staleModelField) staleModelField.hidden = true;
      for (const id of [
        'new-session-effort-field',
        'new-session-mcp-field',
        'new-session-fast-field',
        'new-session-codex-tier-field',
      ]) {
        const field = document.getElementById(id);
        if (field) field.hidden = true;
      }
      paintModelCards(useCards); // 不留上一个工具的模型卡
      return;
    }

    // 明确选了「跟随 CodeAgent」：保持空，不被 Hub 默认补回来（否则「改回跟随 CodeAgent」按钮出不来）。
    // Qwen Code 没点选过、也没有上次的选择：跟着配置的默认模型走，清单先到、默认模型后到时也不停在第一项。
    const qwenDefault = selectedKind === 'qwen' ? qwenConfiguredModel(selectedKind, options) : '';
    if (selectedKind === 'codeagent' && codeagentFollowCli && !modelTouchedByUser) selectedModel = '';
    else if (qwenDefault && !modelTouchedByUser && !tuningMemory.get(selectedKind)?.model) selectedModel = qwenDefault;
    else if (!options.some(option => option.id === selectedModel)) {
      selectedModel = companyApiKind(selectedKind) ? (options[0]?.id || '') : qwenDefault || resolveDefaultModel(selectedKind, defaultModelConfig(), options.map(option => option.id));
    }
    if (selectedKind === 'codeagent' && !options.length) selectedModel = '';
    // CodeAgent：「沿用」一项（值为空，不切换模型）知道所选账号的默认模型时就写成它，清单里不再重复列它。
    const codeagentDefault = selectedKind === 'codeagent' && codeagentDefaultModel
      && options.some(option => option.id.toLowerCase() === codeagentDefaultModel.toLowerCase()) ? codeagentDefaultModel : '';
    // CodeAgent：每个模型旁一小段今日用量（/model 菜单里读到的，core/codeagent-usage-menu.js），画在下拉列表里（launch-select-popover.js 读 data-usage）。
    // 号池自动路由创建时才定号，没有对应的号就不显示。
    const usageKey = selectedKind !== 'codeagent' ? '' : !codeagentUsesPool() ? 'personal' : codeagentManualPick();
    const usageEntry = usageKey && globalThis.codeagentQuotaBar && typeof globalThis.codeagentQuotaBar.usageFor === 'function' ? globalThis.codeagentQuotaBar.usageFor(usageKey) : null;
    const usageAttrs = modelId => {
      if (!usageEntry || !modelId) return '';
      const usageMenu = require('../core/codeagent-usage-menu.js');
      const hint = usageMenu.usageHint(usageMenu.modelUsage(usageEntry, modelId));
      return hint ? ` data-usage="${escapeHtml(hint.text)}" data-usage-level="${hint.level}"` : '';
    };
    const nativeCodeagentOption = selectedKind === 'codeagent'
      ? (codeagentDefault
        ? `<option value="" title="${escapeHtml(codeagentDefault + ' · 这个号的默认模型，启动后不切换')}"${usageAttrs(codeagentDefault)}>${escapeHtml(codeagentModelLabel(codeagentDefault) + (hubDefaultModels.codeagent ? '（跟随 CodeAgent）' : '（默认）'))}</option>`
        : '<option value="">沿用 CLI 当前模型</option>') : '';
    const listed = codeagentDefault ? options.filter(option => option.provider || option.id.toLowerCase() !== codeagentDefault.toLowerCase()) : options;
    const choiceValue = option => selectedKind === 'codeagent' ? modelChoice.choiceValue(option) : option.id;
    // 用不了的模型排在最后单列一组（launch-select-popover.js 按 data-section 画小标题、data-unavailable 画灰），选了只说明原因。
    // #117：同名不同供应商是两条线路，按「模型名＋供应商」比对（与会话内菜单同一口径）；可选清单里已有同一条线路才不重复置灰。
    const sameRoute = (a, b) => a.id.toLowerCase() === b.id.toLowerCase() && String(a.provider || '').toLowerCase() === String(b.provider || '').toLowerCase();
    const greyed = selectedKind === 'codeagent' ? codeagentUnavailableOptions.filter(option => !listed.some(item => sameRoute(item, option))) : [];
    const greyedHtml = greyed.map((option, index) => `<option value="${escapeHtml(UNAVAILABLE_PREFIX + option.id)}" data-unavailable="1"${index === 0 ? ' data-section="暂不可用 · 选了看原因"' : ''} title="${escapeHtml(option.unavailableReason || '这个号暂时用不了它')}">${escapeHtml(option.label)}</option>`).join('');
    const wanted = nativeCodeagentOption + listed.map(option => `${choiceValue(option)}\u0000${option.label}${selectedKind === 'codeagent' ? option.description || '' : ''}${usageAttrs(option.id)}`).join('|') + greyedHtml;
    if (modelSelect.dataset.builtFor !== wanted) {
      modelSelect.innerHTML = nativeCodeagentOption + listed
        .map(option => `<option value="${escapeHtml(choiceValue(option))}"${selectedKind === 'codeagent' && option.description ? ` title="${escapeHtml(option.description)}"` : ''}${usageAttrs(option.id)}>${escapeHtml(option.label)}</option>`)
        .join('') + greyedHtml;
      modelSelect.dataset.builtFor = wanted;
    }
    // Hub 里「设为默认」的 CodeAgent 模型（core/codeagent-launch-model.js hubDefaultModel，2026-11-19 反馈「设置默认模型不生效」）：
    // 没点选过、也没选「跟随 CodeAgent」时，下拉就显示它，启动也按它（主进程同一口径，清单里没有它时两边都回到账号默认）。
    // 它正好就是 CodeAgent 自己的默认时，显示「沿用」那一项即可（主进程也不开菜单）。
    const hubPickRaw = selectedKind === 'codeagent' && !modelTouchedByUser && !codeagentFollowCli ? codeagentHubDefaultOption(options) : null;
    const hubPick = hubPickRaw && !(codeagentDefault && !hubPickRaw.provider && hubPickRaw.id.toLowerCase() === codeagentDefault.toLowerCase()) ? hubPickRaw : null;
    if (hubPick) { selectedModel = hubPick.id; selectedCodeagentRoute = modelChoice.routeFields(hubPick); }
    // 之前点选过的模型正好是这个号的默认模型：按「沿用」处理（不切换，免得启动后再走一遍 /model 菜单）。
    if (codeagentDefault && modelTouchedByUser && !selectedCodeagentRoute.codeagentModelProvider && String(selectedModel || '').toLowerCase() === codeagentDefault.toLowerCase()) modelTouchedByUser = false;
    // CodeAgent 的模型选项（2026-10-20 隐藏，2026-10-29 用户要恢复）：默认一项是这个号启动会用的模型（main codeagent:models 的
    // defaultModel，和启动判断同一口径），不切换、不等；选别的模型启动时开一次 /model，选中的留作默认，下次就不用再等。
    const modelField = document.getElementById('new-session-model-field');
    if (modelField) modelField.hidden = useCards;
    // 选了服务器：模型由服务器上的 CodeAgent 自己定，本机模型清单对它没意义——下拉换成只读一句。
    const remoteModel = codeagentRemoteSelected();
    let remoteModelNote = document.getElementById('new-session-model-remote');
    if (!remoteModelNote && remoteModel && modelField) {
      remoteModelNote = Object.assign(document.createElement('div'), { id: 'new-session-model-remote', className: 'session-model-remote', textContent: '用服务器默认模型' });
      remoteModelNote.title = '远程会话用服务器上 CodeAgent 的默认模型；要换模型，在服务器上改 CodeAgent 的默认设置。';
      modelField.append(remoteModelNote);
    }
    if (remoteModelNote) remoteModelNote.hidden = !remoteModel;
    modelSelect.hidden = remoteModel;
    modelSelect.value = hubPick ? choiceValue(hubPick)
      : selectedKind === 'codeagent' && !modelTouchedByUser ? '' : selectedKind === 'codeagent' && selectedCodeagentRoute.codeagentModelProvider
      ? modelChoice.choiceValue({ id: selectedModel, provider: selectedCodeagentRoute.codeagentModelProvider, providerLabel: selectedCodeagentRoute.codeagentModelProviderLabel, menuLabel: selectedCodeagentRoute.codeagentModelMenuLabel }) : selectedModel;
    paintModelCards(useCards);

    const effortLabel = document.getElementById('new-session-effort-label');
    const fastField = document.getElementById('new-session-fast-field');
    const fastCheckbox = document.getElementById('new-session-fast');
    const note = document.getElementById('new-session-tuning-note');

    const codexTierField = document.getElementById('new-session-codex-tier-field');
    const codexTierSelect = document.getElementById('new-session-codex-tier');

    const showEffort = EFFORT_KINDS.has(selectedKind) && effortPickerFor(selectedKind) && codeagentEffortAvailable();
    const showMcp = MCP_KINDS.has(selectedKind);
    const showFast = FAST_KINDS.has(selectedKind);
    const showCodexTier = CODEX_TIER_KINDS.has(selectedKind);

    if (effortField) effortField.hidden = !showEffort;
    if (showEffort) {
      if (effortLabel) { effortLabel.textContent = '思考强度'; effortLabel.title = EFFORT_LABEL_BY_KIND[selectedKind] || '思考强度'; }
      const effortOptions = effortOptionsFor(selectedKind, selectedModel);
      fillSelect(effortSelect, effortOptions);
      const modeEffort = codeagentModeEffort(effortOptions);
      if (modeEffort) selectedEffort = modeEffort;
      // 切 kind / 切模型之后旧档位可能不在新枚举里（gpt-5.6-sol 的 ultra → 5.5 没有），
      // 回落而不是把非法值送进命令行。回落到该模型支持的最高档，不硬套 max。
      if (!effortOptions.some(([value]) => value === selectedEffort)) {
        const kindDefaultEffort = defaultEffortFor(selectedKind, { companyApi: companyApiKind(selectedKind) });
        selectedEffort = effortOptions.some(([value]) => value === kindDefaultEffort)
          ? kindDefaultEffort
          : (effortOptions[0] ? effortOptions[0][0] : kindDefaultEffort);
      }
      if (effortSelect) effortSelect.value = selectedEffort;
    }

    if (codexTierField) codexTierField.hidden = !showCodexTier;
    if (showCodexTier) {
      const tierOptions = codexTierOptionsFor(selectedModel);
      fillSelect(codexTierSelect, tierOptions);
      if (!tierOptions.some(([value]) => value === selectedCodexTier)) selectedCodexTier = defaultCodexSpeedFor(selectedKind, selectedModel);
      if (codexTierSelect) codexTierSelect.value = selectedCodexTier;
    }

    if (mcpField) mcpField.hidden = !showMcp;
    if (showMcp) {
      fillSelect(mcpSelect, mcpOptionsFor(selectedKind));
      if (!mcpOptionsFor(selectedKind).some(([value]) => value === selectedMcpProfile)) {
        selectedMcpProfile = defaultMcpFor(selectedKind);
      }
      if (mcpSelect) mcpSelect.value = selectedMcpProfile;
    }

    if (fastField) fastField.hidden = !showFast;
    if (fastCheckbox) fastCheckbox.checked = selectedFastMode;

    if (note) {
      const lines = [];
      // 卡片模式的模型由后端直接选用。
      if (remoteModel) lines.push('远程会话用服务器上 CodeAgent 的默认模型。');
      else if (codeagentCardMode()) lines.push(modelTouchedByUser
        ? '新会话直接用所选模型，不经过模型菜单。'
        : codeagentDefaultModel ? `用这个号的默认模型 ${codeagentModelLabel(codeagentDefaultModel)}。` : '用这个号的默认模型。');
      else if (selectedKind === 'codeagent') lines.push(modelTouchedByUser
        ? '启动后会在 CodeAgent 的模型菜单里切到所选模型（第一次要多等一会），之后这个号默认就用它。'
        : codeagentDefaultModel ? `用这个号的默认模型 ${codeagentModelLabel(codeagentDefaultModel)}，启动后不切换。`
        : '启动后在模型菜单里选第一个模型，之后这个号默认就用它。');
      // fast 有真实代价，别只写"更快"就完事：2026-06-11 实测 fastMode 交互式会话
      // 不落盘 transcript jsonl，卡片视图因此收不到回复。用户有权在勾之前知道。
      if (showFast && selectedFastMode) lines.push('fast 更快出字，但交互式会话可能不落 transcript，卡片视图收不到回复时可关掉它。');
      if (showCodexTier && selectedCodexTier === 'inherit') {
        lines.push('「跟随全局配置」不覆盖 ~/.codex/config.toml；若全局开启 Fast，本会话也会 Fast。');
      }
      if (showCodexTier && selectedCodexTier === 'standard') lines.push('Standard 会在本次启动显式关闭 Codex Fast，不改写全局配置。');
      if (showCodexTier && selectedCodexTier === 'fast') lines.push('Fast 会在本次启动使用 priority 通道，不改写全局配置。');
      if (showCodexTier && !codexModelTuning(selectedModel).fromCache) {
        lines.push('未读到 codex 模型目录（~/.codex/models_cache.json），思考强度用的是保守兜底档位。');
      }
      if (selectedKind === 'codex' && codexTuningCatalog && codexTuningCatalog.refreshError) {
        lines.push('Codex 在线目录刷新失败，当前显示最近一次 CLI 本地缓存；下次打开会自动重试。');
      } else if (selectedKind === 'codex' && codexTuningCatalog?.refreshing) {
        lines.push('模型与推理档位来自当前账号的 CLI 缓存；重新打开此面板时检查更新。');
      } else if (selectedKind === 'codex' && codexTuningCatalog) {
        lines.push(codexTuningCatalog.source === 'codex-app-server'
          ? '模型目录来自当前 Codex 账号的实时 model/list；打开界面时自动刷新。'
          : '模型目录来自 Codex CLI 本地缓存；打开界面时自动重读。');
      }
      if (selectedKind === 'claude' && claudeModelCatalog && claudeModelCatalog.catalogLoaded) {
        lines.push('额外模型来自当前 Claude Code 账号缓存；最新别名由 CLI 在切换时解析。');
      } else if (selectedKind === 'claude' && claudeModelCatalog && claudeModelCatalog.refreshError) {
        lines.push('Claude 账号模型缓存读取失败，当前显示内置兼容目录；下次打开会自动重试。');
      }
      if (showMcp && selectedMcpProfile !== 'full') lines.push('非 Full 档只在本次启动生效，不会改写你的全局 MCP 配置。');
      if (selectedKind === 'codex' && selectedMcpProfile === 'none') lines.push('None 会同时阻止 workspace、群聊通信与投研 MCP 注入。');
      if (selectedKind === 'codex' && defaultCodexContextWindow(selectedModel)) {
        const tuning = codexModelTuning(selectedModel);
        const catalogMax = formatTokenCount(tuning.maxContextWindow);
        const estimatedEffective = formatTokenCount(tuning.estimatedMaxEffectiveContextWindow);
        if (catalogMax && estimatedEffective) {
          const percent = Number(tuning.effectiveContextWindowPercent);
          lines.push(`Hub 会请求 1,000,000 tokens；当前模型目录最多接受 ${catalogMax}`
            + `${Number.isFinite(percent) ? `，按 ${percent}% 有效系数预计运行时为 ${estimatedEffective}` : ''}`
            + '。启动后以 Codex 的实时回报为准。');
        } else {
          lines.push('1M 是会话启动请求；实际可用窗口仍受当前 Codex 模型目录上限约束，启动后以实时回报为准。');
        }
      }
      if (selectedKind === 'claude' && selectedMcpProfile === 'full') lines.push('Full 会加载全局 MCP，开多个会话时可换 Lean 减少常驻进程。');
      note.hidden = lines.length === 0;
      note.textContent = lines.join(' ');
      if (selectedKind === 'codeagent') {
        const status = document.createElement('span');
        status.textContent = codeagentCatalog?.message || '正在读取 CodeAgent 模型清单…';
        note.appendChild(status); note.hidden = false;
        note.appendChild(codeagentCatalogRetryButton());
      }
    }

    paintDefaultModelButton();
    const details = document.getElementById('new-session-tuning-details');
    if (details) details.hidden = !note || note.hidden;
    const warning = document.getElementById('new-session-tuning-warning');
    if (warning) {
      const saved = hubLaunchDefaults[selectedKind] || {};
      const unavailable = [];
      if (hubDefaultModels[selectedKind] && (selectedKind === 'codeagent' ? options.length && !codeagentHubDefaultOption(options) : !options.some(o => o.id === hubDefaultModels[selectedKind]))) unavailable.push('默认模型');
      if (showEffort && saved.effort && !effortOptionsFor(selectedKind, selectedModel).some(([v]) => v === saved.effort)) unavailable.push('默认思考强度');
      if (showCodexTier && saved.codexSpeedTier && !codexTierOptionsFor(selectedModel).some(([v]) => v === saved.codexSpeedTier)) unavailable.push('默认速度');
      const notices = [];
      if (unavailable.length) notices.push(`${unavailable.join('、')}当前不可用，已显示可用选项，请确认后创建。`);
      if (selectedKind === 'codeagent' && codeagentUnavailableNote) notices.push(codeagentUnavailableNote);
      // 交接材料只能给本机会话：就地说清为什么没有「运行在」服务器选项，以及要交给远程会话该怎么做。
      if (selectedKind === 'codeagent' && handoffLocalOnly && !codeagentTeamMember()) notices.push(handoffLocalOnly);
      // 部门 key 已配好、CodeAgent 却没有可用模型（R45：v5.6.100「连上了对话不生效」那例）：CodeAgent 不走部门 key，就地说清并给一键改用。
      const gatewayHint = modelCards.codeagentGatewayHint({ selectedKind, gatewayReady: modelCards.gatewayModels(companyProvider.claude).length > 0,
        catalogState: codeagentCatalog?.state || null, usableCount: codeagentLiveUsable });
      if (showFast && selectedFastMode) notices.push('快速模式可能影响回复记录；卡片收不到回复时可关闭。');
      if (selectedKind === 'codex' && codexTuningCatalog?.refreshError) notices.push('在线模型目录刷新失败，当前使用缓存；下次打开会重试。');
      warning.textContent = notices.join(' ');
      if (gatewayHint) {
        const line = document.createElement('span');
        line.dataset.gatewayHint = '1';
        line.textContent = (notices.length ? ' ' : '') + gatewayHint + ' ';
        // 挑本机已装、能走部门 key 的第一个工具（Claude Code → Codex → DSH），都没装才落回 Claude Code。
        const target = modelCards.gatewayLaunchTarget(option => {
          const flag = menuEl?.querySelector(`.new-session-option[data-kind="${option}"]`)?.dataset.installed;
          return flag === '1' ? true : flag === '0' ? false : null;
        });
        const go = Object.assign(document.createElement('button'), { type: 'button', className: 'tuning-default-btn', textContent: `改用 ${target.label}（部门 key）` });
        go.dataset.gatewayHintAction = 'use-gateway';
        go.dataset.gatewayTarget = target.kind;
        go.addEventListener('click', () => {
          const provider = companyProvider[target.kind] || companyProvider.claude;
          const models = modelCards.gatewayModels(provider);
          const saved = provider?.backend === 'proxy' && provider?.upstream === 'gateway' ? provider.model : '';
          companyPick[target.kind] = { source: 'gateway', model: models.some(m => m.id === saved) ? saved : modelCards.preferredModel(models, provider?.gatewayModel) };
          menuEl?.querySelector(`.new-session-option[data-kind="${target.option}"]`)?.click();
        });
        line.appendChild(go);
        warning.appendChild(line);
      }
      // #132 返工：模型清单读取失败的原因放在这条看得见的提示行（「配置说明」默认折叠），旁边就地「重新读取」。
      const catalogFailure = modelCards.codeagentCatalogFailure({ selectedKind, catalog: codeagentCatalog });
      if (catalogFailure) {
        const line = document.createElement('span');
        line.dataset.codeagentCatalogFailure = '1';
        line.textContent = (warning.textContent ? ' ' : '') + catalogFailure + ' ';
        const retry = codeagentCatalogRetryButton();
        retry.className = 'tuning-default-btn';
        line.appendChild(retry);
        warning.appendChild(line);
      }
      warning.hidden = !notices.length && !gatewayHint && !catalogFailure;
    }
    grid.style.gridTemplateColumns = (showEffort || showMcp || showFast || showCodexTier) ? '' : '1fr';
  }

  // CodeAgent 模型清单「重新读取」：点下立刻变灰写「读取中…」，读完重画（结果或新的失败原因）。两颗按钮共用一个进行中标记。
  let codeagentCatalogRetry = null;
  function codeagentCatalogRetryButton() {
    if (!codeagentCatalogRetry) codeagentCatalogRetry = modelCards.createCatalogRetry({
      probe: id => ipcRenderer.invoke('codeagent-pool:probe', { id }),
      reload: () => loadModelCatalog('codeagent'),
      repaint: () => paint(),
    });
    const busy = codeagentCatalogRetry.running();
    const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = busy ? '读取中…' : '重新读取';
    retry.disabled = busy || codeagentCatalog?.state === 'loading';
    retry.addEventListener('click', () => {
      retry.disabled = true; retry.textContent = '读取中…';
      const keys = codeagentUsesPool() ? (codeagentManualPick() ? [codeagentManualPick()] : (codeagentPool?.accounts || [])
        .filter(account => account.state === 'ready' && !account.sameAsPersonal && !account.duplicateOf).map(account => account.id)) : ['personal'];
      codeagentCatalogRetry.run(keys);
    });
    return retry;
  }

  function fillSelect(selectEl, entries) {
    if (!selectEl) return;
    const signature = entries.map(([value, label]) => `${value}\u0000${label}`).join('|');
    if (selectEl.dataset.builtFor === signature) return;
    selectEl.innerHTML = entries
      .map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`)
      .join('');
    selectEl.dataset.builtFor = signature;
  }

  // pi 没装：就地给「一键安装 pi」；装好了说明这次走哪条模型线路（开箱即用：先用 Hub 已有的钥匙）。
  // 正在准备时几秒后自动再查一次（main/ipc/acp-handlers.js 查状态会先拉起反代）。
  // 自动重查最多 20 次（约 60 秒）：到点仍在准备就落终态，露出按钮，绝不留永远的「正在准备…」。关弹窗、切工具时停掉。
  const HUB_ROUTE_RECHECK_MAX = 20;
  // 公司版 ZCode（会话种类 glm）开关开着时也走公司线路（core/hub-route-proxy.js）。
  const HUB_ROUTE_TOOL_KINDS = ['pi', 'opencode', 'hermes', 'kimi', 'qwen', ...(ZCODE_ON ? ['glm'] : [])];
  let hubRouteRetrying = false, hubRouteRecheck = null, hubRouteRecheckKind = '', hubRouteRechecks = 0, hubRouteRestartError = '';
  function stopHubRouteRecheck() {
    if (hubRouteRecheck) clearTimeout(hubRouteRecheck);
    hubRouteRecheck = null; hubRouteRecheckKind = ''; hubRouteRechecks = 0;
  }
  function paintHubRouteNote() {
    const note = document.getElementById('new-session-hubroute-note');
    if (!note) return;
    if (hubRouteRecheckKind && hubRouteRecheckKind !== selectedKind) stopHubRouteRecheck();
    const status = { pi: piStatus, opencode: opencodeStatus, hermes: hermesStatus, kimi: kimiStatus, qwen: qwenStatus, glm: ZCODE_ON ? zcodeStatus : null }[selectedKind];
    const route = status?.companyRoute;
    note.hidden = !route || route.ok !== false;
    if (note.hidden) { stopHubRouteRecheck(); hubRouteRestartError = ''; return; }
    const gaveUp = !!route.pending && hubRouteRechecks >= HUB_ROUTE_RECHECK_MAX;
    const pending = !!route.pending && !gaveUp && !hubRouteRestartError;
    note.dataset.state = pending || hubRouteRetrying ? 'info' : 'error';
    const text = document.getElementById('new-session-hubroute-note-text');
    if (text) text.textContent = hubRouteRetrying ? '正在重新启动模型通道…'
      : hubRouteRestartError ? `重新启动模型通道没成功：${hubRouteRestartError}。可以再点一次，或到设置里查看公司模型。`
        : gaveUp ? '公司模型通道等了约 60 秒还没准备好。点「重新启动模型通道」再试；Hub 不会改用工具自带的模型。'
          : pending ? '公司模型通道正在准备，好了会自动出现公司模型（通常 10–20 秒）。'
            : `公司模型暂不可用：${route.message}。Hub 不会改用工具自带的模型。`;
    const retry = document.getElementById('new-session-hubroute-retry');
    if (retry) { retry.hidden = pending && !hubRouteRetrying; retry.disabled = hubRouteRetrying; retry.textContent = hubRouteRetrying ? '重启中…' : '重新启动模型通道'; }
    if (pending && !hubRouteRecheck) {
      hubRouteRecheckKind = selectedKind;
      const kind = selectedKind;
      hubRouteRecheck = setTimeout(() => {
        hubRouteRecheck = null;
        if (hubRouteRecheckKind !== kind || selectedKind !== kind || menuEl?.style.display === 'none') { stopHubRouteRecheck(); return; }
        hubRouteRechecks++;
        void loadModelCatalog(kind).then(paint).catch(() => {});
      }, 3000);
    }
  }
  async function restartHubRouteProxy() {
    if (hubRouteRetrying) return;
    hubRouteRetrying = true; hubRouteRestartError = ''; stopHubRouteRecheck(); paintHubRouteNote();
    const kind = selectedKind;
    try {
      // 失败时返回 { ok:false, error }，不抛错（config-handlers.js company-proxy:restart）：就地写原因，不再白等一次查状态。
      const result = await ipcRenderer.invoke('company-proxy:restart');
      if (result?.ok === false) hubRouteRestartError = String(result.error || '模型通道没有启动');
    } catch (error) { hubRouteRestartError = String(error?.message || error || '模型通道没有启动'); }
    finally { hubRouteRetrying = false; }
    if (!hubRouteRestartError) await loadModelCatalog(kind).catch(() => {});
    paint();
  }
  function paintPiNote() {
    const note = document.getElementById('new-session-pi-note');
    if (!note) return;
    note.hidden = selectedKind !== 'pi';
    if (note.hidden) return;
    const text = document.getElementById('new-session-pi-note-text');
    const install = document.getElementById('new-session-pi-install');
    const diagnosis = piStatus?.diagnosis;
    const ready = diagnosis?.state === 'ready';
    note.dataset.state = !piStatus || ready ? 'info' : 'error';
    const routes = (piStatus?.routes || []).map(route => route.label).join('、');
    // 一行短句留在原位（状态、要不要装），线路与降级功能等说明进句末的 ⓘ（2026-11-22：说明不喧宾夺主）。
    const [headline, detail] = !piStatus ? ['正在检查 pi…', '']
      : piInstalling ? ['正在安装 pi…', 'Hub 装进自己的目录，不改你的全局 npm。']
      : diagnosis?.state === 'none' ? ['这台电脑还没有 pi，点右边「一键安装 pi」。', 'Hub 装进自己的目录（约 1–3 分钟），不改你的全局 npm。']
      : !ready ? [diagnosis.message, '']
      : [`pi ${diagnosis.version} 已就绪（${diagnosis.source === 'hub' ? 'Hub 安装' : '本机已装'}）。`, (routes
        ? `模型线路：${routes}。`
        : '没有找到 Hub 可用的模型钥匙：pi 会用它自己的配置或登录；还没配过就在 pi 终端里 /login。')
        // 两种情况都说明降级功能（r39 审查：以前只有走 Hub 线路时才说）。
        + 'Hub 的「问一下」与分支按钮暂不支持 pi，终端里 /fork 可用。pi 本身不问权限，由 Hub 的权限关卡按所选档把关（卡片和终端都管）。'];
    fieldHint.setLabelText(text, headline);
    fieldHint.setIconHint(text, detail);
    if (install) {
      install.hidden = !piStatus || ready;
      install.disabled = piInstalling;
      install.textContent = piInstalling ? '安装中…' : '一键安装 pi';
      // r58：要装 pi 时，按钮旁显示「下载源：公司内源」（pi 与配套 Node 的内源状态）。
      let slot = document.querySelector('[data-dl-source="cli:pi"]');
      if (!install.hidden && !slot) { install.insertAdjacentHTML('afterend', require('./download-source-view').slotHtml('cli:pi', 'span')); slot = document.querySelector('[data-dl-source="cli:pi"]'); }
      if (slot) { slot.hidden = install.hidden || piInstalling; if (!install.hidden) void require('./download-source-view').fill(slot).catch(() => {}); }
    }
  }
  // opencode 没装：就地给「一键安装 opencode」；装好了说明走哪条模型线路。
  function paintOpencodeNote() {
    const note = document.getElementById('new-session-opencode-note');
    if (!note) return;
    note.hidden = selectedKind !== 'opencode';
    if (note.hidden) return;
    const text = document.getElementById('new-session-opencode-note-text');
    const install = document.getElementById('new-session-opencode-install');
    const diagnosis = opencodeStatus?.diagnosis;
    const ready = diagnosis?.state === 'ready';
    note.dataset.state = !opencodeStatus || ready ? 'info' : 'error';
    const routes = (opencodeStatus?.routes || []).map(route => route.label).join('、');
    const [headline, detail] = !opencodeStatus ? ['正在检查 opencode…', '']
      : opencodeInstalling ? ['正在安装 opencode…', '从公司内源下载（约 200 MB），装进 Hub 自己的目录，不改你的全局 npm。']
      : diagnosis?.state === 'none' ? ['这台电脑还没有 opencode，点右边「一键安装 opencode」。', '从公司内源下载（约 200 MB），装进 Hub 自己的目录；自己装过 opencode 的会自动识别。']
      : !ready ? [diagnosis.message, '']
      : [`opencode ${diagnosis.version || ''} 已就绪（${diagnosis.source === 'hub' ? 'Hub 安装' : '本机已装'}）。`, (routes
        ? `模型线路：${routes}。`
        : '没有找到 Hub 可用的模型钥匙：opencode 会用它自己的配置；还没配过就在 opencode 终端里 /connect，或在设置里接入公司模型。')
        + 'Hub 的「问一下」、分支按钮与附件暂不支持 opencode；回答进行中请等它答完或先停止再发。'];
    fieldHint.setLabelText(text, headline);
    fieldHint.setIconHint(text, detail);
    if (install) {
      install.hidden = !opencodeStatus || ready;
      install.disabled = opencodeInstalling;
      install.textContent = opencodeInstalling ? '安装中…' : '一键安装 opencode';
    }
  }
  // Hermes 没装：就地给「一键安装 Hermes」；装好了说明走哪条模型线路。
  function paintHermesNote() {
    const note = document.getElementById('new-session-hermes-note');
    if (!note) return;
    note.hidden = selectedKind !== 'hermes';
    if (note.hidden) return;
    const text = document.getElementById('new-session-hermes-note-text');
    const install = document.getElementById('new-session-hermes-install');
    const diagnosis = hermesStatus?.diagnosis;
    const ready = diagnosis?.state === 'ready';
    note.dataset.state = !hermesStatus || ready ? 'info' : 'error';
    const routes = (hermesStatus?.routes || []).map(route => route.label).join('、');
    const [headline, detail] = !hermesStatus ? ['正在检查 Hermes…', '']
      : hermesInstalling ? ['正在安装 Hermes…', '从公司内源下载（约 60 MB，自带 Python），装进 Hub 自己的目录，不改你电脑上的 Python。']
      : diagnosis?.state === 'none' ? ['这台电脑还没有 Hermes，点右边「一键安装 Hermes」。', '从公司内源下载（约 60 MB，自带 Python），装进 Hub 自己的目录；用官方脚本装过 Hermes 的会自动识别。']
      : !ready ? [diagnosis.message, '']
      : [`Hermes ${diagnosis.version || ''} 已就绪（${diagnosis.source === 'hub' ? 'Hub 安装' : '本机已装'}）。`, (routes
        ? `模型线路：${routes}。`
        : '没有找到 Hub 可用的模型钥匙：Hermes 会用它自己的配置（hermes model 里设置），或在设置里接入公司模型。')
        + '对话在卡片里进行；换模型请新建会话。'];
    fieldHint.setLabelText(text, headline);
    fieldHint.setIconHint(text, detail);
    if (install) {
      install.hidden = !hermesStatus || ready;
      install.disabled = hermesInstalling;
      install.textContent = hermesInstalling ? '安装中…' : '一键安装 Hermes';
    }
  }
  // Kimi Code：没装就地给「一键安装 Kimi Code」；装好了说明卡片 / 终端和模型线路。
  function paintKimiNote() {
    const note = document.getElementById('new-session-kimi-note');
    if (!note) return;
    note.hidden = selectedKind !== 'kimi';
    if (note.hidden) return;
    const text = document.getElementById('new-session-kimi-note-text');
    const install = document.getElementById('new-session-kimi-install');
    const diagnosis = kimiStatus?.diagnosis;
    // 0.x 旧版：终端照常能用，卡片的 Hub 模型线路要 2.x——显示升级提示和一键安装。
    const ready = diagnosis?.state === 'ready' && !diagnosis.outdated;
    note.dataset.state = !kimiStatus || ready ? 'info' : 'error';
    const routes = (kimiStatus?.routes || []).map(route => route.label).join('、');
    const [headline, detail] = !kimiStatus ? ['正在检查 Kimi Code…', '']
      : kimiInstalling ? ['正在安装 Kimi Code…', '从公司内源下载（约 55 MB），装进 Hub 自己的目录。']
      : diagnosis?.state === 'none' ? ['这台电脑还没有 Kimi Code，点右边「一键安装 Kimi Code」。', '从公司内源下载（约 55 MB），装进 Hub 自己的目录；用官方脚本装过的会自动识别。']
      : !ready ? [diagnosis.message, '']
      : [`Kimi Code ${diagnosis.version || ''} 已就绪（${diagnosis.source === 'hub' ? 'Hub 安装' : '本机已装'}）。`,
        '对话默认在卡片里进行，点「后台」可切到真实终端接着聊。' + (routes ? `可选 Hub 模型线路：${routes}；选 Kimi 自己的模型要先在终端里 kimi login。` : '用 Kimi 自己的模型要先在终端里 kimi login。')];
    fieldHint.setLabelText(text, headline);
    fieldHint.setIconHint(text, detail);
    if (install) {
      install.hidden = !kimiStatus || ready;
      install.disabled = kimiInstalling;
      install.textContent = kimiInstalling ? '安装中…' : '一键安装 Kimi Code';
    }
  }
  // Qwen Code：没装就地给「一键安装 Qwen Code」；装好了说明卡片 / 终端和模型线路（只走 Hub 线路）。
  function paintQwenNote() {
    const note = document.getElementById('new-session-qwen-note');
    if (!note) return;
    note.hidden = selectedKind !== 'qwen';
    if (note.hidden) return;
    const text = document.getElementById('new-session-qwen-note-text');
    const install = document.getElementById('new-session-qwen-install');
    const diagnosis = qwenStatus?.diagnosis;
    const ready = diagnosis?.state === 'ready';
    const routes = (qwenStatus?.routes || []).map(route => route.label).join('、');
    note.dataset.state = !qwenStatus || (ready && routes) ? 'info' : 'error';
    const [headline, detail] = !qwenStatus ? ['正在检查 Qwen Code…', '']
      : qwenInstalling ? ['正在安装 Qwen Code…', '从公司内源下载（约 55 MB），装进 Hub 自己的目录；没有 Node.js 22 时顺带装好。']
      : diagnosis?.state === 'none' ? ['这台电脑还没有 Qwen Code，点右边「一键安装 Qwen Code」。', '从公司内源下载（约 55 MB），装进 Hub 自己的目录；用 npm 全局装过的会自动识别。']
      : !ready ? [diagnosis?.message || 'Qwen Code 还不能用', '']
      : !routes ? ['Qwen Code 已装好，但 Hub 里还没有可用的模型线路。', '请在设置里接好公司模型、自有接口、DeepSeek API 或 Token Plan 其中一条后再新建。']
      : [`Qwen Code ${diagnosis.version || ''} 已就绪（${diagnosis.source === 'hub' ? 'Hub 安装' : '本机已装'}）。`,
        structuredSwitches.qwen === false ? `运行方式选了终端：对话在真实终端里进行。模型线路：${routes}。` : `对话默认在卡片里进行，点「后台」可切到真实终端接着聊。模型线路：${routes}。`];
    fieldHint.setLabelText(text, headline);
    fieldHint.setIconHint(text, detail);
    if (install) {
      install.hidden = !qwenStatus || ready;
      install.disabled = qwenInstalling;
      install.textContent = qwenInstalling ? '安装中…' : '一键安装 Qwen Code';
    }
  }
  // ZCode（公司版）：没装就地给「一键安装 ZCode」；装好了说明卡片 / 终端和模型线路（只走公司线路）。
  function paintZcodeNote() {
    const note = document.getElementById('new-session-glm-note');
    if (!note) return;
    const routeProblem = zcodeStatus?.companyRoute?.ok === false && !(zcodeStatus.routes || []).length && zcodeStatus.diagnosis?.state === 'ready';
    note.hidden = !ZCODE_ON || selectedKind !== 'glm' || routeProblem;
    if (note.hidden) return;
    const text = document.getElementById('new-session-glm-note-text');
    const install = document.getElementById('new-session-glm-install');
    const diagnosis = zcodeStatus?.diagnosis;
    const ready = diagnosis?.state === 'ready';
    const routes = (zcodeStatus?.routes || []).map(route => route.label).join('、');
    note.dataset.state = !zcodeStatus || (ready && routes) ? 'info' : 'error';
    const [headline, detail] = !zcodeStatus ? ['正在检查 ZCode…', '']
      : zcodeInstalling ? ['正在安装 ZCode…', '从公司内源下载（约 70 MB），装进 Hub 自己的目录，约 1–2 分钟；没有 Node.js 22.19 以上时顺带装好。']
      : diagnosis?.state === 'none' ? ['这台电脑还没有 ZCode，点右边「一键安装 ZCode」。', '从公司内源下载（约 70 MB），装进 Hub 自己的目录，约 1–2 分钟。']
      : !ready ? [diagnosis?.message || 'ZCode 还不能用', '']
      : !routes ? ['ZCode 已装好，但公司模型还没准备好。', '公司模型反代启动后（通常几秒）再新建；一直不行请在设置里检查公司模型接入。']
      : [`ZCode ${diagnosis.version || ''} 已就绪，在公司版走公司模型线路。`,
        structuredSwitches.glm === false ? `运行方式选了终端：对话在真实终端里进行。模型线路：${routes}。` : `对话默认在卡片里进行，点「后台」可切到真实终端接着聊。模型线路：${routes}。`];
    fieldHint.setLabelText(text, headline);
    fieldHint.setIconHint(text, detail);
    if (install) {
      install.hidden = !zcodeStatus || ready;
      install.disabled = zcodeInstalling;
      install.textContent = zcodeInstalling ? '安装中…' : '一键安装 ZCode';
    }
  }
  async function installZcodeFromLaunch() {
    if (zcodeInstalling) return;
    zcodeInstalling = true; paintZcodeNote();
    const button = document.getElementById('new-session-glm-install');
    let host = document.querySelector('[data-glm-dlp]');
    if (!host && button) { button.insertAdjacentHTML('afterend', '<div data-glm-dlp></div>'); host = document.querySelector('[data-glm-dlp]'); }
    const unmount = require('./download-progress-view').mount(host, 'cli:zcode', { title: '安装 ZCode', ipcRenderer });
    try {
      const result = await ipcRenderer.invoke('cli-tools:install', { id: 'zcode' });
      if (!result?.ok) setError(result?.cancelled ? '已取消安装 ZCode，可再点「安装」继续' : '安装 ZCode 没有成功：' + require('./hub-error-card').installFailureText(result?.error));
    } catch (error) { setError('安装 ZCode 没有成功：' + error.message); }
    finally { zcodeInstalling = false; setTimeout(unmount, 7000); await loadModelCatalog('glm'); paint(); }
  }
  async function installQwenFromLaunch() {
    if (qwenInstalling) return;
    qwenInstalling = true; paintQwenNote();
    const button = document.getElementById('new-session-qwen-install');
    let host = document.querySelector('[data-qwen-dlp]');
    if (!host && button) { button.insertAdjacentHTML('afterend', '<div data-qwen-dlp></div>'); host = document.querySelector('[data-qwen-dlp]'); }
    const unmount = require('./download-progress-view').mount(host, 'cli:qwen', { title: '安装 Qwen Code', ipcRenderer });
    try {
      const result = await ipcRenderer.invoke('cli-tools:install', { id: 'qwen' });
      if (!result?.ok) setError(result?.cancelled ? '已取消安装 Qwen Code，可再点「安装」继续' : '安装 Qwen Code 没有成功：' + require('./hub-error-card').installFailureText(result?.error));
    } catch (error) { setError('安装 Qwen Code 没有成功：' + error.message); }
    finally { qwenInstalling = false; setTimeout(unmount, 7000); await loadModelCatalog('qwen'); paint(); }
  }
  async function installKimiFromLaunch() {
    if (kimiInstalling) return;
    kimiInstalling = true; paintKimiNote();
    const button = document.getElementById('new-session-kimi-install');
    let host = document.querySelector('[data-kimi-dlp]');
    if (!host && button) { button.insertAdjacentHTML('afterend', '<div data-kimi-dlp></div>'); host = document.querySelector('[data-kimi-dlp]'); }
    const unmount = require('./download-progress-view').mount(host, 'cli:kimi', { title: '安装 Kimi Code', ipcRenderer });
    try {
      const result = await ipcRenderer.invoke('cli-tools:install', { id: 'kimi' });
      if (result?.ok) return true;
      if (!result?.ok) setError(result?.cancelled ? '已取消安装 Kimi Code，可再点「安装」继续' : '安装 Kimi Code 没有成功：' + require('./hub-error-card').installFailureText(result?.error));
    } catch (error) { setError('安装 Kimi Code 没有成功：' + error.message); }
    finally { kimiInstalling = false; setTimeout(unmount, 7000); await loadModelCatalog('kimi'); paint(); }
  }
  async function installHermesFromLaunch() {
    if (hermesInstalling) return;
    hermesInstalling = true; paintHermesNote();
    const button = document.getElementById('new-session-hermes-install');
    let host = document.querySelector('[data-hermes-dlp]');
    if (!host && button) { button.insertAdjacentHTML('afterend', '<div data-hermes-dlp></div>'); host = document.querySelector('[data-hermes-dlp]'); }
    const unmount = require('./download-progress-view').mount(host, 'cli:hermes', { title: '安装 Hermes', ipcRenderer });
    try {
      const result = await ipcRenderer.invoke('cli-tools:install', { id: 'hermes' });
      if (!result?.ok) setError('安装 Hermes 没有成功：' + (result?.error || '未知原因'));
    } catch (error) { setError('安装 Hermes 没有成功：' + error.message); }
    finally { hermesInstalling = false; setTimeout(unmount, 7000); await loadModelCatalog('hermes'); paint(); }
  }
  async function installOpencodeFromLaunch() {
    if (opencodeInstalling) return;
    opencodeInstalling = true; paintOpencodeNote();
    // 和 pi 一样在按钮下方挂统一进度条（进度、速度、剩余时间、来源）。
    const button = document.getElementById('new-session-opencode-install');
    let host = document.querySelector('[data-opencode-dlp]');
    if (!host && button) { button.insertAdjacentHTML('afterend', '<div data-opencode-dlp></div>'); host = document.querySelector('[data-opencode-dlp]'); }
    const unmount = require('./download-progress-view').mount(host, 'cli:opencode', { title: '安装 opencode', ipcRenderer });
    try {
      const result = await ipcRenderer.invoke('cli-tools:install', { id: 'opencode' });
      if (!result?.ok) setError('安装 opencode 没有成功：' + (result?.error || '未知原因'));
    } catch (error) { setError('安装 opencode 没有成功：' + error.message); }
    finally { opencodeInstalling = false; setTimeout(unmount, 7000); await loadModelCatalog('opencode'); paint(); }
  }
  async function installPiFromLaunch() {
    if (piInstalling) return;
    piInstalling = true; paintPiNote();
    // r59：按钮下方挂统一进度条（进度、速度、剩余时间、来源）。
    const button = document.querySelector('[data-dl-source="cli:pi"]') || null;
    let host = document.querySelector('[data-pi-dlp]');
    if (!host && button) { button.insertAdjacentHTML('afterend', '<div data-pi-dlp></div>'); host = document.querySelector('[data-pi-dlp]'); }
    const unmount = require('./download-progress-view').mount(host, 'cli:pi', { title: '安装 pi', ipcRenderer });
    try {
      const result = await ipcRenderer.invoke('cli-tools:install', { id: 'pi' });
      if (!result?.ok) setError('安装 pi 没有成功：' + (result?.error || '未知原因'));
    } catch (error) { setError('安装 pi 没有成功：' + error.message); }
    finally { piInstalling = false; setTimeout(unmount, 7000); await loadModelCatalog('pi'); paint(); }
  }

  let freeShellHint = null;
  function paint() {
    if (!menuEl) return;
    menuEl.querySelectorAll('.new-session-option').forEach(button => {
      const selected = button.dataset.kind === (DEEPSEEK_PANEL_KINDS.has(selectedKind) ? 'deepseek' : selectedKind);
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', selected ? 'true' : 'false');
      if (button.dataset.kind === 'codeagent' && codeagentSetup.current) {
        let badge = button.querySelector('.company-cli-status');
        if (!badge) { badge = document.createElement('small'); badge.className = 'company-cli-status'; button.append(badge); }
        badge.textContent = codeagentSetup.current.installed ? '' : '未安装'; badge.hidden = codeagentSetup.current.installed;
        badge.dataset.status = codeagentSetup.current.installed ? '' : 'missing';
      }
      // opencode、Hermes 没进定位中心：用各自的状态检查结果画「未安装」，和别的卡片一致，不必点进去才知道。
      const extStatus = button.dataset.kind === 'opencode' ? opencodeStatus : button.dataset.kind === 'hermes' ? hermesStatus : undefined;
      if (extStatus !== undefined) {
        const missing = extStatus?.diagnosis?.state === 'none';
        let badge = button.querySelector('.company-cli-status');
        if (missing && !badge) { badge = document.createElement('small'); badge.className = 'company-cli-status'; button.append(badge); }
        if (badge) { badge.textContent = missing ? '未安装' : ''; badge.hidden = !missing; badge.dataset.status = missing ? 'missing' : ''; }
      }
    });
    menuEl.querySelectorAll('.session-workspace-choice').forEach(button => {
      const selected = button.dataset.workspaceMode === workspaceMode;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-checked', selected ? 'true' : 'false');
    });

    paintTuning();
    paintPermission();
    paintWorkspaceGuard();
    // 账号下拉一更新就同步左栏：后面的代码偶尔在启动早期出错时，左栏也不会停在旧状态（2026-11-01 实测 5 次 1 次）。
    paintLaunchLayout();

    const routeField = document.getElementById('new-session-deepseek-route-field');
    const showRoute = DEEPSEEK_ROUTE_KINDS.has(selectedKind) && !companyApiKind(selectedKind);
    if (routeField) routeField.hidden = !showRoute;
    const routeSelect = document.getElementById('new-session-deepseek-route');
    if (routeSelect && showRoute) {
      for (const option of routeSelect.options) {
        const status = deepseekRouteStatus(option.value);
        const base = deepseekProfile.ROUTES[option.value] ? deepseekProfile.ROUTES[option.value].label : option.value;
        option.disabled = !status.available;
        option.textContent = status.available
          ? (option.value === deepseekProfile.DEFAULT_ROUTE ? `${base} · 默认` : base)
          : `${base} · 不可用`;
        option.title = status.reason || '';
      }
      routeSelect.value = deepseekRoute;
    }
    const routeNote = document.getElementById('new-session-deepseek-route-note');
    const routeStatus = deepseekRouteStatus(deepseekRoute);
    if (routeNote) {
      routeNote.dataset.state = routeStatus.available ? 'info' : 'error';
      fieldHint.setFieldHint(routeNote, !showRoute ? ''
        : routeStatus.available
          ? 'DeepSeek 使用 DSH；Token Plan 消耗套餐额度，API 使用 DeepSeek 官方 API 计费。'
          : `${deepseekProfile.ROUTES[deepseekRoute].label}不可用：${routeStatus.reason}。请改选另一种接入方式，Hub 不会自动替换。`,
      { level: routeStatus.available ? 'info' : 'error', label: fieldHint.fieldLabel(routeField) });
    }
    paintPiNote();
    paintOpencodeNote();
    paintHermesNote();
    paintKimiNote();
    paintQwenNote();
    paintHubRouteNote();
    paintZcodeNote();
    paintLaunchLayout();
    const existingRow = document.getElementById('new-session-existing-path');
    menuEl.querySelectorAll('[data-project-path]').forEach(button => {
      const selected = workspacePathKey(existingWorkspace?.path) === workspacePathKey(button.dataset.projectPath);
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-selected', String(selected));
    });
    const pathValue = document.getElementById('new-session-path-value');
    if (existingRow) existingRow.hidden = workspaceMode !== 'existing';
    if (pathValue) {
      pathValue.textContent = existingWorkspace
        ? `${workspaceTierLabel(existingWorkspace.tier)} · ${compactPath(existingWorkspace.path)}`
        : '尚未选择';
      pathValue.title = existingWorkspace ? existingWorkspace.path : '';
    }
    const summary = document.getElementById('new-session-summary');
    if (summary) {
      // 外层 span 是 rtl（为了从左侧省略），内容必须用 bdi 包回 ltr，
      // 否则路径里的 `\` 和标点会被双向算法重排。
      summary.innerHTML = `<bdi>${escapeHtml(summaryText())}</bdi>`;
      summary.title = summaryTitle();
    }
    paintRootFooter();
    const submit = document.getElementById('new-session-submit');
    // 点「创建」后到真正开建之前（重查 CodeAgent、检查内存、检查远程）按钮上显示着这一步的进度：这期间重画不改按钮，免得进度被冲掉、看着像没点上。
    const preparing = checkingCodeagent || memoryPreflighting || remoteSubmitChecking;
    if (submit && !preparing) submit.disabled = submitting || accountSaving || codeagentRunModeSaving || (selectedKind === 'codex' && !!accountReadError)
      || (currentTaskMode() !== 'native' && codeagentSelectionUnavailable() && !codeagentRemoteSelected())
      || (DEEPSEEK_ROUTE_KINDS.has(selectedKind) && !companyApiKind(selectedKind) && !routeStatus.available)
      || (workspaceMode === 'existing' && !existingWorkspace && !codeagentRemoteSelected());
    if (submit && !submitting && !preparing && selectedKind === 'codeagent' && codeagentSetup.current?.installed === false && !codeagentRemoteSelected()) {
      submit.textContent = '查看安装说明'; submit.disabled = false; submit.dataset.idle = '';
    } else if (submit && !submitting && !preparing && dshNeedsConnection()) {
      submit.textContent = '连接管理'; submit.disabled = false; submit.dataset.idle = '';
    } else if (submit && !submitting && !preparing) { submit.textContent = '创建会话'; submit.dataset.idle = '1'; }
    // 免费模型推荐外壳（renderer/launch-free-shell-hint.js FREE_LINE_PREFERRED；2026-12-11 起先推荐 Claude Code）：DSH、Claude Code 都没装时就地一键安装。
    try { (freeShellHint ||= require('./launch-free-shell-hint').createLaunchFreeShellHint({ document, ipcRenderer, esc: escapeHtml })).render(selectedKind)?.catch?.(() => {}); } catch { /* 提示挂不上不影响建会话 */ }
    // F1 布局（renderer/launch-f1.js）在每次重画后同步左栏、快速条和弹层里的显示。
    try { window.dispatchEvent(new CustomEvent('launch-center:painted')); } catch { /* 仅影响 F1 同步 */ }
  }

  // ---- F1 布局用的读写口（renderer/launch-f1.js）：读当前这组配置、按一条记录套回去、出厂默认。----
  // 记录只含能安全套回的选择；账号、远程（SSH）只管一次，不进记录。
  // kind、pick 默认读当前窗口；建会话时传点「创建」时固定下来的那张模型卡（launchRecordOf）。
  function selectedModelView(kind = selectedKind, pick = companyPick[kind]) {
    if (companyApiKind(kind) && companyProvider[kind]) {
      const cards = modelCards.cardsFor(kind, companyProvider[kind], companyProxyStatus, pick,
        { codeagentInstalled: require('./codeagent-preference').detectedInstalled() });
      const picked = cards.find(card => card.checked && !['gw-setup', 'more'].includes(card.id));
      // 选的公司模型不在清单里、同时缺所在区域：照实报缺区域，状态行才给得出「去选所在区域」。
      if (!picked && pick?.source === 'company' && modelCards.proxyReason(companyProxyStatus) === modelCards.ZONE_NEEDED) {
        return { label: pick.model || '', source: '', state: 'needs', tip: companyProxyStatus.message || modelCards.ZONE_NEEDED, text: modelCards.ZONE_NEEDED, cards: true };
      }
      return picked ? { label: picked.name, source: pick?.once && pick.personalOnly ? 'CodeAgent · 本人' : picked.sourceText || '', state: picked.state || '', tip: picked.tip || '', text: picked.statusText || '', cards: true }
        : { label: '', source: '', state: cards.some(card => !['gw-setup', 'more'].includes(card.id) && ['ready', 'idle', 'busy'].includes(card.state)) ? 'loading'
          : cards[0]?.state === 'suggest' ? 'suggest' : '', tip: '', text: '', cards: true };
    }
    const modelSelect = document.getElementById('new-session-model');
    const option = modelSelect && modelSelect.selectedOptions && modelSelect.selectedOptions[0];
    return { label: option ? option.textContent.trim() : (selectedModel || ''), source: '', state: '', tip: '', text: '', cards: false };
  }
  function selectedSourceUnsupported(kind) {
    const pick = companyPick[kind];
    if (pick?.source !== 'gateway') return false;
    const provider = companyProvider[kind];
    const source = pick.gatewayId && pick.gatewayId !== 'default'
      ? provider?.apiSources?.find(item => item.id === pick.gatewayId) : provider;
    return !source || !!source.companySourceUnsupported;
  }
  function dshNeedsConnection() {
    return selectedKind === 'deepseek-acp' && companyApiKind(selectedKind) && currentTaskMode() !== 'native'
      && modelCards.needsDshConnection(companyProvider[selectedKind], companyProxyStatus, require('./codeagent-preference').detectedInstalled());
  }
  function launchSnapshot() {
    const runSelect = document.getElementById('new-session-run-mode');
    const runField = document.getElementById('new-session-run-mode-field');
    const model = selectedModelView();
    return {
      kind: selectedKind,
      taskMode: currentTaskMode(),
      codeagentTools: codeagentToolsValue(),
      kindLabel: KIND_LABELS[selectedKind] || selectedKind,
      model: selectedModel,
      modelLabel: model.label,
      modelSource: model.source,
      dshNeedsConnection: dshNeedsConnection(),
      dshImportAvailable: dshImportAvailable && dshNeedsConnection(),
      modelState: model.state,
      modelTip: model.tip,
      modelNeedsZone: model.text === modelCards.ZONE_NEEDED,
      createFailed,
      modelCards: model.cards,
      modelTouched: modelTouchedByUser,
      companyPick: companyPick[selectedKind] ? { ...companyPick[selectedKind] } : null,
      ...(selectedSourceUnsupported(selectedKind) ? { companySourceUnsupported: true } : {}),
      companyAccount: companyAccountShown() ? companyProxyChoice : '',
      codeagentRoute: selectedKind === 'codeagent' ? { ...selectedCodeagentRoute } : null,
      codeagentFollowCli,
      effort: selectedEffort,
      // 用户本次手动点过思考深度（「高级设置」收起时据此列出「已改」；跟着任务模式自动变的档位不算改过）。
      effortTouched: effortTouchedByUser,
      mcpProfile: MCP_KINDS.has(selectedKind) ? selectedMcpProfile : '',
      mcpLabel: MCP_KINDS.has(selectedKind) ? (MCP_PROFILE_LABELS[selectedMcpProfile] || selectedMcpProfile) : '',
      fastMode: selectedFastMode,
      codexSpeedTier: selectedCodexTier,
      deepseekRoute,
      permission: permissionModes.supportsSwitch(selectedKind) ? currentPermissionMode() : '',
      permissionLabel: permissionModes.supportsSwitch(selectedKind) ? (permissionModes.MODES[currentPermissionMode()]?.label || '') : '',
      runMode: runSelect && runField && !runField.hidden ? runSelect.value : '',
      // 远程（SSH）：只给 F1 判断显隐用，不进「最近配置」记录（launch-f1-history.js 按白名单存）。
      remote: codeagentRemoteSelected(),
      workspaceMode,
      workspacePath: targetPathPreview(),
      workspace: existingWorkspace ? { ...existingWorkspace } : null,
      guard: guardChecked(),
      submitting,
    };
  }
  // F1 左栏分组：Kimi / Qwen / pi / opencode / Hermes 的安装状态（没查过返回 unknown，版本不够的 Kimi 算未就绪）。
  function harnessInstallState(kind) {
    const status = { pi: piStatus, opencode: opencodeStatus, hermes: hermesStatus, kimi: kimiStatus, qwen: qwenStatus, ...(ZCODE_ON ? { glm: zcodeStatus } : {}) }[kind];
    if (!status) return 'unknown';
    const diagnosis = status.diagnosis;
    return diagnosis?.state === 'ready' && !diagnosis.outdated ? 'ok' : 'missing';
  }
  function factoryLaunchRecord(kind = selectedKind) {
    const tuning = resolveSessionTuning(kind, '', {});
    return {
      kind,
      taskMode: taskModes?.initial(kind, hubLaunchDefaults, hubDefaultModels),
      model: tuning.model,
      modelTouched: false,
      companyPick: companyApiKind(kind) ? companyDefaultPick(kind) : null,
      effort: tuning.effort,
      mcpProfile: tuning.mcpProfile,
      fastMode: DEFAULT_FAST_MODE,
      codexSpeedTier: tuning.codexSpeedTier,
      deepseekRoute: tuning.deepseekRoute,
      permission: permissionModes.supportsSwitch(kind) ? permissionModes.launchDefault(kind) : '',
      workspaceMode: 'default',
      workspace: null,
    };
  }
  // 按一条记录套回：先切到记录的 AI、等真实模型清单到了再核对；用不了的就地换成可用的并返回说明（notes）。
  // cancelled：调用方等太久、已经放弃这次套回；之后清单才到也不再改窗口里的内容。
  async function applyLaunchRecord(record = {}, { keepWorkspace = false, cancelled = () => false } = {}) {
    const notes = [];
    if (!record || !record.kind || submitting) return { ok: false, notes };
    // 套回配置要等模型清单、查目录（异步）：等待期间用户关掉启动中心、又从别处（如负责人「创建子会话」）重开，
    // 这次套回作废，不能回来覆盖新窗口里的负责人、目录和权限（345，m1 转 Codex 建议：写配置前先核对窗口代次）。
    const revision = modalRevision;
    const stale = () => cancelled() || revision !== modalRevision || !menuEl || menuEl.style.display === 'none';
    const { kindAllowed } = require('../core/distribution');
    if (!kindAllowed(record.kind) || !KIND_LABELS[panelKind(record.kind)] && !menuEl?.querySelector(`.new-session-option[data-kind="${CSS.escape(panelKind(record.kind))}"]`)) {
      return { ok: false, notes: [`「${record.kindLabel || record.kind}」在当前版本不可用`] };
    }
    rememberTuning(selectedKind);
    applyLaunchKind(record.kind);
    const kind = selectedKind;
    taskModes?.restore(kind, record);
    // 按历史记录重开：外接工具照当时选的（没记录的按任务档默认）。
    // 和任务档默认一样的不算手动选过：之后在窗口里换任务档，外接工具仍跟着新档走。
    codeagentToolsChoice = ['none', 'all'].includes(record.codeagentTools) && record.codeagentTools !== (currentTaskMode() === 'lean' ? 'none' : 'all') ? record.codeagentTools : null;
    if (kind === 'claude' && companyApiKind(kind) && record.runMode !== 'pty' && !record.leadSid) prepareLaunchAuth();
    const saved = { model: record.model || '', modelTouchedByUser: !!record.modelTouched, effort: record.effort, mcpProfile: record.mcpProfile,
      fastMode: record.fastMode, codexSpeedTier: record.codexSpeedTier, deepseekRoute: record.deepseekRoute, ...(record.codeagentRoute || {}) };
    tuningMemory.set(kind, saved);
    codeagentFollowCli = !!record.codeagentFollowCli;
    applyTuningMemory(kind);
    paint();
    await loadModelCatalog(kind).catch(() => {});
    if (stale()) return { ok: false, stale: true, notes: [] };
    if (selectedKind !== kind) return { ok: false, notes };
    applyTuningMemory(kind);
    tuningTouchedByUser = true;
    if (record.modelTouched && record.model && !companyApiKind(kind) && kind !== 'codeagent' && selectedModel !== record.model) {
      notes.push(`上次使用的模型「${record.modelLabel || record.model}」当前不可用，本次改用「${selectedModelView().label || selectedModel}」`);
    }
    if (companyApiKind(kind) && companyProvider[kind]) {
      if (record.companyPick) companyPick[kind] = { ...record.companyPick };
      // 用哪个号跟着这个 Agent 自己的上次走；几个 Agent 共用的「上次选号」不改，重开窗口照旧。
      if (record.companyAccount && companyAccountShown(kind)) companyProxyChoice = companyProxyAccountView.normalizeChoice(record.companyAccount);
      selectedModel = companyPickModel(kind);
      const cards = modelCards.cardsFor(kind, companyProvider[kind], companyProxyStatus, companyPick[kind],
        { codeagentInstalled: require('./codeagent-preference').detectedInstalled() });
      const real = cards.filter(card => !['gw-setup', 'more'].includes(card.id));
      const picked = real.find(card => card.checked);
      if (!picked || ['needs', 'error'].includes(picked.state)) {
        const alt = real.find(card => card.state === 'ready') || real.find(card => card.state === 'idle');
        const was = record.modelLabel || picked?.name || record.model || '上次的模型';
        if (alt) {
          pickModelCardById(alt.id);
          notes.push(modelCards.unavailableNote({ name: was, reason: picked?.statusText, alt: alt.name, neverUsed: record.neverUsed }));
        } else {
          paint();
          const reason = picked?.statusText || ((companyPick[kind]?.source || 'company') === 'company' ? modelCards.proxyReason(companyProxyStatus) : ''), needZone = reason === modelCards.ZONE_NEEDED;
          return { ok: false, needConn: !needZone, needZone, notes: [modelCards.unavailableNote({ name: was, reason, neverUsed: record.neverUsed })] };
        }
      }
    }
    if (permissionModes.supportsSwitch(kind) && record.permission) {
      const mode = permissionModes.normalize(kind, record.permission);
      if (mode) permissionPick[kind] = mode;
    }
    if (!keepWorkspace) {
      if (record.workspaceMode === 'existing' && record.workspace && record.workspace.path) {
        const exists = await require('node:fs').promises.access(record.workspace.path).then(() => true, () => false);
        if (stale()) return { ok: false, stale: true, notes: [] };
        if (exists) { workspaceMode = 'existing'; existingWorkspace = { ...record.workspace }; }
        else { workspaceMode = 'default'; existingWorkspace = null; notes.push(`工作目录「${compactPath(record.workspace.path, 40)}」已不存在，本次改用默认工作目录`); }
      } else if (record.workspaceMode === 'scratch' || record.workspaceMode === 'default') {
        workspaceMode = record.workspaceMode; existingWorkspace = null;
      }
    }
    setError('');
    paint();
    return { ok: true, notes };
  }
  function setLaunchPermissionDefault(kind, mode) {
    if (!permissionModes.supportsSwitch(kind) || !mode) return;
    lastPermission.setDefault(localStorage, kind, mode);
    adoptPermissionDefault(kind);
  }
  // 「设为默认」：这组模型、思考强度、MCP 等写成该 AI 的上次记忆（下次打开即沿用），权限写成该 AI 的默认档。
  // 同时写主进程的默认模型（与模型区「设为默认」同一接口），助理、热帖整理等读 defaultModels 的入口口径一致（审查 P2）。
  async function saveLaunchDefaults() {
    if (currentTaskMode() === 'native') return { ok: false, error: '原生仅用于本次启动，之前的默认配置不变。' };
    const kind = selectedKind;
    const record = currentTuningRecord();
    tuningMemory.set(kind, { ...record, modelTouchedByUser: modelTouchedByUser || !!record.model });
    lastTuning.remember(localStorage, kind, tuningMemory.get(kind));
    if (permissionModes.supportsSwitch(kind)) setLaunchPermissionDefault(kind, currentPermissionMode());
    require('./launch-last-workspace').remember(localStorage, { mode: workspaceMode, workspace: existingWorkspace });
    if (companyApiKind(kind) && companyPick[kind] && !companyPick[kind].once) {
      const saveReq = modelCards.saveRequest(kind, companyProvider[kind], companyPick[kind])
        || modelCards.launchPickRequest?.(kind, companyProvider[kind], companyPick[kind]);
      if (saveReq) {
        const savedPick = await ipcRenderer.invoke('company-api:save', saveReq).catch(() => null);
        if (savedPick?.ok && savedPick.providers?.[kind]) companyProvider[kind] = savedPick.providers[kind];
      }
    }
    paint();
    const available = modelOptionsFor(kind).map(option => option.id);
    if (!available.length) return { ok: true };
    try {
      const result = await ipcRenderer.invoke('session:set-launch-defaults', { kind, selection: currentLaunchSelection(), available });
      if (!result || !result.ok) return { ok: false, error: (result && result.error) || '保存失败' };
      hubDefaultModels = result.defaultModels || {};
      hubLaunchDefaults = readLaunchDefaults(result);
      configReadRevision++;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) };
    }
  }

  // The footer states where the session will actually land, so a mis-set
  // AI_HUB_WORKSPACE_ROOT is visible before the session is created.
  function targetPathPreview() {
    if (workspaceMode === 'existing') return existingWorkspace ? existingWorkspace.path : '';
    // 工作根不能直接用（指定的根没挂 .aiwork-root）时主进程会退回建临时目录，这里照实显示。
    if (workspaceMode === 'default' && (flatWorkRoot || !scratchRoot)) return workspaceRoot || '默认工作目录';
    return scratchRoot ? path.join(scratchRoot, 'inbox-…') : '新建临时 workspace';
  }

  function tuningTag() {
    const options = launchModelOptions(selectedKind);
    if (options.length === 0) return '';
    const effortTag = EFFORT_PICKER && codeagentEffortAvailable() ? ` · ${selectedEffort}` : '';
    // 显示的是 Hub 默认模型时，摘要也写它（和下拉、启动同一口径）。
    const hubTag = selectedKind === 'codeagent' && !modelTouchedByUser && !codeagentFollowCli ? codeagentHubDefaultOption(options) : null;
    if (hubTag) return `${hubTag.label}${effortTag}`;
    if (selectedKind === 'codeagent' && !modelTouchedByUser) return codeagentDefaultModel ? `${codeagentModelLabel(codeagentDefaultModel)}${effortTag}` : (effortTag ? selectedEffort : '');
    const model = options.find(option => option.id === selectedModel && (!selectedCodeagentRoute.codeagentModelProvider || option.provider === selectedCodeagentRoute.codeagentModelProvider));
    const modelLabel = model ? model.label : selectedModel;
    if (selectedKind === 'codex') {
      return `${modelLabel} · ${selectedEffort} · ${MCP_PROFILE_LABELS[selectedMcpProfile] || 'No MCP'} · ${selectedCodexTier}`;
    }
    if (EFFORT_KINDS.has(selectedKind)) return `${modelLabel}${effortTag}`;
    return modelLabel;
  }

  function summaryText() {
    const parts = [KIND_LABELS[selectedKind] || selectedKind];
    if (selectedKind === 'gemini') {const p=antigravityAccounts.find(x=>x.id===antigravityAccountId);parts.push(p?(p.email||p.label||p.id):'读取账号中');}
    if (selectedKind === 'codex' && !companyApiKind(selectedKind) && codexBackend !== 'api') {const p=codexAccounts.find(x=>x.id===codexAccountId);parts.push(p?(p.email||p.label||p.id):'读取账号中');}
    if (selectedKind === 'codeagent' && codeagentUsesPool()) {
      const pick = usablePoolAccounts().find(a => a.id === codeagentManualPick());
      parts.push(pick ? `号池 · ${pick.accountLabel}${pick.note ? '（' + pick.note + '）' : ''}` : '号池（自动挑号）');
    }
    // 公司版 DSH 走「自有 API」里的设置（公司模型或自有接口），不走 Token Plan / DeepSeek 线路。
    if (DEEPSEEK_ROUTE_KINDS.has(selectedKind) && !companyApiKind(selectedKind)) parts.push(deepseekProfile.ROUTES[deepseekRoute].label);
    if (companyApiKind(selectedKind)) {
      const pick = companyPick[selectedKind];
      const own = companyProvider[selectedKind]?.apiProfiles?.length ? { backend: 'local' } : companyProvider[selectedKind]?.own;
      const companySource = companyProxyStatus?.shared ? '共享号池' : '公司模型';
      const apiProfile = companyProvider[selectedKind]?.apiProfiles?.find(profile => profile.id === pick?.profileId);
      parts.push(apiProfile ? apiProfile.label : !pick ? (companyApiBackend[selectedKind] === 'proxy' ? companySource : '') : pick.source === 'company' ? companySource : pick.source === 'gateway' ? gatewaySourceLabel(selectedKind, pick) : own?.backend === 'api' ? '自有接口' : 'CLI 默认');
      if (pick?.personalOnly) parts.push('个人账号');
      else if (companyAccountShown() && companyProxyAccountView.effectiveChoice(companyProxyChoice, companyProxyStatus) !== 'auto') {
        const account = (codeagentPool.accounts || []).find(a => a.id === companyProxyChoice);
        parts.push(companyProxyChoice === 'personal' ? '个人账号' : account ? `指定账号 · ${account.note || account.accountLabel || '未备注账号'}` : '指定账号');
      }
    }
    const tuning = tuningTag();
    if (tuning) parts.push(tuning);
    const target = targetPathPreview();
    if (workspaceMode === 'existing' && existingWorkspace) parts.push(workspaceTierLabel(existingWorkspace.tier));
    // 默认工作目录模式下路径由旁边的可点按钮显示，这里不重复。
    if (!rootEditable()) parts.push(target ? compactPath(target, 46) : '请选择目录');
    return parts.join(' · ');
  }

  // 「默认工作目录」模式下，底栏的路径单独做成按钮：点开选文件夹并保存为默认工作目录。
  function rootEditable() { return workspaceMode === 'default'; }

  function paintRootFooter() {
    const button = document.getElementById('new-session-root-edit');
    const info = document.getElementById('new-session-root-info');
    const disk = document.getElementById('new-session-root-disk');
    const editable = rootEditable();
    if (button) {
      button.hidden = !editable;
      button.disabled = rootEditing;
      const target = targetPathPreview();
      button.innerHTML = `<bdi>${escapeHtml(rootEditing ? '正在选择文件夹…' : compactPath(target, 46))}</bdi>`;
      button.title = `点这里修改默认工作目录 · 现在是 ${target}`;
      button.setAttribute('aria-label', `修改默认工作目录，现在是 ${target}`);
    }
    if (info) info.hidden = !editable;
    const hint = editable ? defaultRootFooter.diskHint(rootDisk) : '';
    if (disk) { disk.textContent = hint; disk.hidden = !hint; }
    const invalid = document.getElementById('new-session-root-invalid');
    if (invalid) {
      const show = editable && !!rootInvalid;
      invalid.hidden = !show;
      const text = document.getElementById('new-session-root-invalid-text');
      if (text) text.textContent = show ? rootInvalid.error : '';
      const create = document.getElementById('new-session-root-create');
      if (create) {
        create.hidden = !(show && rootInvalid.missing);
        create.disabled = rootCreating;
        create.textContent = rootCreating ? '正在新建…' : '新建此目录';
      }
    }
  }

  async function recreateDefaultRoot() {
    if (rootCreating || !rootInvalid || !rootInvalid.missing) return;
    rootCreating = true; setError(''); paintRootFooter();
    try {
      const result = await defaultRootFooter.recreateDefaultRoot(ipcRenderer, rootInvalid.missing);
      if (result.ok) await loadRecent();
      else setError(result.message);
    } finally {
      rootCreating = false; paint();
    }
  }

  async function editDefaultRoot() {
    if (rootEditing) return;
    rootEditing = true; setError(''); paintRootFooter();
    try {
      const result = await defaultRootFooter.changeDefaultRoot(ipcRenderer);
      if (result.ok) await loadRecent();
      else if (!result.canceled) setError(result.message);
    } catch (error) {
      setError(`默认工作目录没改成：${(error && error.message) || error}。可在「设置 → 会话与文件 → 文件位置 → 新建会话默认工作目录」里再试。`);
    } finally {
      rootEditing = false; paint();
    }
  }

  function summaryTitle() {
    const target = targetPathPreview();
    return target
      ? `${workspaceMode === 'existing' && existingWorkspace ? `${workspaceTierLabel(existingWorkspace.tier)}：` : ''}${target}`
      : '请选择目录';
  }

  async function chooseExistingPath() {
    setError('');
    try {
      const workspace = await pickWorkspace();
      if (workspace && workspace.path) {
        existingWorkspace = workspace;
        workspaceMode = 'existing';
        workspaceTouchedByUser = true;
        await loadRecent();
      }
    } catch (error) {
      setError(`选择目录失败：${error && error.message ? error.message : String(error)}`);
    }
    renderRecent();
    paint();
    return existingWorkspace;
  }

  let handoffDraft = '';
  function closeNewSessionModal() {
    if (menuEl) menuEl.style.display = 'none';
    stopHubRouteRecheck();
    setError('');
    window.dispatchEvent(new CustomEvent('launch-center:closed'));
  }

  function prepareLaunchAuth() {
    if (companyApiKind(selectedKind)) {
      // 公司 Claude 卡片只预读本机 CLI 能力。终端和成员不启动探测，不等探测结果。
      if (selectedKind === 'claude' && !codeagentTeamMember() && (structuredRunEligible()
        ? structuredSwitches.claude === true : cardRunEligible() && cardRunModes.claude === 'card')) {
        void ipcRenderer.invoke('session:prepare-launch-auth', { kind: 'claude', capabilitiesOnly: true }).catch(() => {});
      }
      return;
    }
    void ipcRenderer.invoke('session:prepare-launch-auth', {
      kind: selectedKind,
      launchProfile: selectedKind === 'gemini' ? antigravityAccountId : selectedKind === 'codex' ? codexAccountId : undefined,
      // 只给主进程判断要不要预热卡片 serve（core/codeagent-serve-prewarm.js），不进建会话路径。
      // 任务档与外接工具选择决定共享后台的禁用名单（审查 P1）：原生档、任务档未定时主进程不预热。
      ...(selectedKind === 'codeagent' ? { codeagentHints: { codeagentRunMode: prewarmRunModeHint(), codeagentAccount, codeagentRemote: codeagentRemoteSelected(),
        taskMode: currentTaskMode(), codeagentTools: codeagentToolsValue() } } : {}),
    }).catch(() => {});
  }

  function openNewSessionModal(options = {}) {
    gatewayAutoOpened = false; gatewayInline?.close();
    // 「改用 Claude Code 继续」带来的原文（#171）：只给这一次打开，建好会话后放进它的输入框；保留草稿重开时沿用。
    if (!options.preserveDraft) handoffDraft = typeof options.handoffDraft === 'string' ? options.handoffDraft : '';
    if (!options.preserveDraft) handoffLocalOnly = typeof options.handoffLocalOnly === 'string' ? options.handoffLocalOnly : '';
    for (const key of Object.keys(modelCardsExpanded)) delete modelCardsExpanded[key];
    void codeagentSetup.refresh().catch(error => setError('安装检测失败：' + error.message));
    // 整页（Token、个人主页、社区）不在这里收：按 Esc 关掉启动窗口要回到原来那一页；建好会话进去时由 selectSession 收。
    if (!menuEl) return;
    if (options.preserveDraft) {
      setError(''); paint(); menuEl.style.display = 'flex';
      window.dispatchEvent(new CustomEvent('launch-center:session-opened',{detail:{preserveDraft:true}}));
      prepareLaunchAuth();
      return;
    }
    const revision = ++modalRevision;
    // 新的一次窗口：上一次还没建完的创建，进度行不带过来（那次建好后也只管它自己，见 submitNewSession）。
    clearCreateProgress();
    // 「负责人」下拉：右键负责人「创建子会话…」进来时预选它，普通打开回到「无（独立会话）」。
    window.LaunchLeadPicker?.reset(options.leadSid);
    // 「侧栏目录」：从侧栏目录标题行「＋」进来时预选那个目录，普通打开回到「不放目录」（#1824）。
    window.LaunchFolderPicker?.reset(options.sidebarFolderId);
    claudeAccountTouched = false;
    loadClaudeRanking(revision);
    tuningMemory.clear();
    // 「跟随 CodeAgent」只管这一次新建（Codex 审查 P2-1）：重开面板回到 Hub 默认。
    codeagentFollowCli = false; codeagentUnavailableNote = '';
    // 上次建成会话时用的模型那一组（按 AI 类型，renderer/launch-last-tuning.js）：读回来当这次的初始选择。
    const recalled = lastTuning.recallAll(localStorage);
    for (const [kind, saved] of Object.entries(recalled)) tuningMemory.set(kind, saved);
    taskModes = null;
    if (companyApi.isCompany() && menuEl.classList?.contains('lc-f1')) {
      const history = require('./launch-f1-history');
      taskModes = require('./launch-task-mode').createTaskModeSelection({
        storage: localStorage, defaults: () => history.readDefaults(localStorage), recent: history.list(localStorage), lastTuning: recalled,
      });
    }
    previousSources.clear();
    for (const kind of Object.keys(companyPick)) delete companyPick[kind];
    accountNotice = '';
    tuningTouchedByUser = false;
    effortTouchedByUser = false;
    codeagentToolsChoice = null;
    companyProxyChoice = rememberedCompanyChoice();
    codeagentCardSelectedThisTime = false;
    // 远程（SSH）只管这一次：重开面板回到「本机」，不沿用上次选的服务器（服务器列表重新读，最近用过的直接可选）。
    remotePanel.reset();
    modelTouchedByUser = false;
    permissionPick = Object.create(null);
    guardPick = null;
    pinLaunchDefaults();
    const details = document.getElementById('new-session-tuning-details');
    if (details) details.open = false;
    const { kindAllowed } = require('../core/distribution');
    applyLaunchKind([panelKind(options.kind), window.__lanPoolConnected ? 'claude' : '', panelKind(require('./codeagent-preference').preferredKind(Object.keys(KIND_LABELS).filter(kindAllowed)))]
      .find(kind => kind && kindAllowed(kind)) || require('./codeagent-preference').preferredKind(Object.keys(KIND_LABELS).filter(kindAllowed)));
    if (selectedKind === 'codeagent' && (options.codeagentPoolPick || options.codeagentAccount === 'personal')) {
      codeagentAccount = options.codeagentPoolPick ? 'pool-manual' : 'personal';
      codeagentPoolPick = options.codeagentPoolPick || '';
      try { localStorage.setItem(CODEAGENT_ACCOUNT_KEY, codeagentAccount); localStorage.setItem(CODEAGENT_POOL_PICK_KEY, codeagentPoolPick); } catch { /* optional persistence */ }
    }
    deepseekRouteTouched = false;
    const requestedWorkspace = options.workspace && typeof options.workspace.path === 'string'
      ? { ...options.workspace }
      : null;
    // 没指定目录时：若刚在设置里改过默认工作目录则优先使用新默认目录，否则接着用上次的；留空沿用原行为（修 #3251）。
    workspaceTouchedByUser = false;
    const lastWorkspace = require('./launch-last-workspace');
    const initial = lastWorkspace.resolveInitialWorkspace({
      requestedWorkspace,
      storage: localStorage,
      configuredDefaultRoot,
      configuredDefaultRootKnown: configuredDefaultRootLoaded,
    });
    workspaceMode = initial.mode;
    existingWorkspace = initial.workspace;
    if (initial.rememberedPath) {
      const rememberedPath = initial.rememberedPath;
      require('node:fs').promises.access(rememberedPath).catch(() => {
        if (revision !== modalRevision || existingWorkspace?.path !== rememberedPath) return;
        lastWorkspace.forget(localStorage);
        if (existingWorkspace?.path === rememberedPath && workspaceMode === 'existing') { workspaceMode = 'default'; existingWorkspace = null; paint(); }
      });
    }
    void loadPreparedProjects();
    // 不在这里清 submitting：上一次创建还在途时关掉又重开，按钮要照旧显示进度、不能放第二次提交（由提交函数的 finally 收尾；审查 P1-1，12-16）。
    selectedModel = resolveDefaultModel(selectedKind, defaultModelConfig());
    applyTuningMemory(selectedKind);
    // 新手三步点名的来源：和用户亲手选的一样，后面的异步回读不改它。
    if (options.gatewayPick?.model && options.kind === selectedKind && companyApiKind(selectedKind)) {
      companyPick[selectedKind] = { ...options.gatewayPick }; selectedModel = companyPickModel(selectedKind); modelTouchedByUser = true; tuningTouchedByUser = true;
    }
    // 配置可能在别处被改过（设置面板、手改 config.json）。重读一次再决定预选值。
    //
    // 判据只能是「用户这轮有没有亲手动过模型下拉」，不能拿「当前值是否等于出厂
    // 默认」来推断：同步那次 paint 可能已经把值换成了 options[0]（出厂默认不在
    // 当前清单里时就会这样），判据直接落空、用户设的默认值被丢掉；反过来，用户
    // 手选的模型若恰好等于出厂默认，又会被这次回读悄悄改掉。
    const openingKind = selectedKind;
    const stillOpening = () => revision === modalRevision && openingKind === selectedKind && menuEl.style.display !== 'none';
    // 先恢复用户的默认模型，再据此选中公司卡。目录和账号池仍在同一轮并行读取。
    void loadHubDefaultModels().then(() => {
      if (!stillOpening()) return;
      prepareLaunchAuth();
      return loadModelCatalog(openingKind);
    }).then(() => {
      if (!stillOpening()) return;
      if (!tuningTouchedByUser) applyTuningMemory(selectedKind);
      paint();
    }).catch(() => { if (stillOpening()) showCatalogReadError(); });
    setError('');
    renderRecommendations();
    renderRecent();
    paint();
    // 「默认」档的页脚要显示真实的工作根路径，所以打开时就得先拿到 workspace:list，
    // 而不是等用户切到「选择已有路径」才加载 —— 否则默认档一直显示占位文案。
    void loadRecent().then(() => {
      if (revision !== modalRevision) return;
      if (!requestedWorkspace && !workspaceTouchedByUser && configuredDefaultRootLoaded) {
        const synced = lastWorkspace.resolveInitialWorkspace({
          requestedWorkspace: null,
          storage: localStorage,
          configuredDefaultRoot,
          configuredDefaultRootKnown: true,
        });
        if (synced.defaultRootChanged) {
          workspaceMode = synced.mode;
          existingWorkspace = synced.workspace;
        }
      }
      paint();
    });
    // 必须是 flex：.new-session-menu 用 column flex 把 head/footer 固定、中段滚动。
    // 早期这里写的是 'block'，内联样式压过 CSS 的 display:flex，
    // 于是 .session-create-body 拿不到 flex 高度，overflow-y 不生效，
    // max-height + overflow:hidden 直接把「创建会话」按钮裁掉。
    menuEl.style.display = 'flex';
    // Direct callers (workspace cards, launch links, E2E helpers) still open
    // this controller without going through the unified launcher. Always reset
    // the shell to the session intent before focusing the selected provider.
    window.dispatchEvent(new CustomEvent('launch-center:session-opened'));
    const selected = menuEl.querySelector(`.new-session-option[data-kind="${DEEPSEEK_PANEL_KINDS.has(selectedKind) ? 'deepseek' : selectedKind}"]`);
    if (selected) selected.focus();
    // opencode、Hermes 的卡片徽标靠各自的状态检查；还没查过就顺手查一次（只查一次，装好后安装流程会重查）。
    if (!opencodeStatus && selectedKind !== 'opencode' && menuEl.querySelector('.new-session-option[data-kind="opencode"]')) void loadModelCatalog('opencode').then(paint);
    if (!hermesStatus && selectedKind !== 'hermes' && menuEl.querySelector('.new-session-option[data-kind="hermes"]')) void loadModelCatalog('hermes').then(paint);
  }

  // 记住每个 kind 上次调过的档位：在 Claude / Codex 之间来回切时不用重选。
  // 键按 kind 存而不是全局一份 —— 两家的合法枚举和默认值都不一样。
  function rememberTuning(kind) {
    // 没动过：界面上就是记忆里的值（或默认），保留已有记忆，不删（不然切到别的类型再切回来，上次的选择就丢了）。
    if (!tuningTouchedByUser) return;
    tuningMemory.set(kind, currentTuningRecord());
  }

  // 模型那一组的本次选择（只读，不改状态）。
  function readTuningChoices() {
    return { model: selectedModel, modelTouched: modelTouchedByUser, effort: selectedEffort, mcpProfile: selectedMcpProfile,
      fastMode: selectedFastMode, codexSpeedTier: selectedCodexTier, deepseekRoute, codeagentRoute: { ...selectedCodeagentRoute } };
  }
  // 「上次的选择」记录（renderer/launch-last-tuning.js）的形状。
  function tuningRecordOf(kind, tuning) {
    return {
      model: tuning.model,
      modelTouchedByUser: tuning.modelTouched,
      effort: tuning.effort,
      mcpProfile: tuning.mcpProfile,
      fastMode: tuning.fastMode,
      codexSpeedTier: tuning.codexSpeedTier,
      deepseekRoute: tuning.deepseekRoute,
      ...(kind === 'codeagent' ? tuning.codeagentRoute : {}),
    };
  }
  function currentTuningRecord() {
    return tuningRecordOf(selectedKind, readTuningChoices());
  }

  // 会话建成后记下这次用的模型那一组：本次动过，或本来就是从上次记忆恢复的，才记（没动过的出厂默认不落盘，
  // 免得以后「设为默认」或设置页改了默认值还被旧记录盖住）。
  // plan：点「创建会话」时固定下来的那份（captureCreatePlan）；sameWindow：窗口还是那一次，才顺带改这次窗口里的记忆。
  function persistLastTuning(plan, sameWindow) {
    if (plan.companyPick?.once || (!plan.tuningTouched && !plan.savedTuning)) return;
    const record = tuningRecordOf(plan.kind, plan);
    if (sameWindow) tuningMemory.set(plan.kind, record);
    lastTuning.remember(localStorage, plan.kind, record);
  }

  // 按记忆（saved）和当前模型清单算出模型那一组（纯计算）；base 提供记忆管不到的几项（非 DeepSeek 的接入路线、非 CodeAgent 的模型路由）。
  function tuningFromMemory(kind, saved = {}, base = readTuningChoices()) {
    const tuning = resolveSessionTuning(kind, saved.model || '', saved);
    // 记住的模型已不在清单里（被回落了）：不再当成「用户指定过」，免得回落值盖住 Hub 默认。
    let modelTouched = saved.modelTouchedByUser === true && !!saved.model && tuning.model === saved.model;
    let codeagentRoute = base.codeagentRoute;
    if (kind === 'codeagent') {
      // CodeAgent 的模型按「模型 + 供应商」认：清单里找得到同一项才沿用它的路由，找不到就回到跟随默认。
      const savedProvider = saved.codeagentModelProvider || '';
      const hit = modelTouched ? launchModelOptions('codeagent').find(option =>
        String(option.id).toLowerCase() === String(saved.model).toLowerCase() && (option.provider || '') === savedProvider) : null;
      if (!hit) modelTouched = false;
      codeagentRoute = hit ? modelChoice.routeFields(hit) : {};
    }
    return { model: tuning.model, modelTouched, effort: tuning.effort, mcpProfile: tuning.mcpProfile, fastMode: tuning.fastMode,
      codexSpeedTier: tuning.codexSpeedTier, deepseekRoute: DEEPSEEK_ROUTE_KINDS.has(kind) ? tuning.deepseekRoute : base.deepseekRoute, codeagentRoute };
  }

  function applyTuningMemory(kind) {
    const saved = tuningMemory.get(kind) || {};
    const next = tuningFromMemory(kind, saved);
    selectedModel = next.model;
    modelTouchedByUser = next.modelTouched;
    selectedEffort = next.effort;
    selectedMcpProfile = next.mcpProfile;
    selectedFastMode = next.fastMode;
    selectedCodexTier = next.codexSpeedTier;
    if (DEEPSEEK_ROUTE_KINDS.has(kind)) {
      deepseekRoute = next.deepseekRoute;
      // 记忆里有路线：别让随后读回的 config 默认路线把它冲掉。
      if (saved.deepseekRoute) deepseekRouteTouched = true;
    }
    if (kind === 'codeagent') selectedCodeagentRoute = next.codeagentRoute;
  }

  function showCatalogReadError() {
    setError('暂时读不到模型配置，请重新点选当前工具。', { quiet: true });
  }

  // 只在同一轮刷新内共用结果。下一次打开、登录或更换来源时始终重新查。
  let companyReadRevision = 0, appliedCompanyRevision = 0;
  const latestRead = require('./latest-launch-read').latestLaunchRead();
  function launchReads() {
    let config, pool;
    return {
      company() {
        if (!config) {
          const ticket = ++companyReadRevision;
          config = ipcRenderer.invoke('company-api:get').then(result => {
            if (!result?.ok) throw new Error('没读到模型和线路设置，请稍后重试');
            if (ticket > appliedCompanyRevision && result.proxy !== undefined) {
              appliedCompanyRevision = ticket;
              companyProxyStatus = result.proxy;
            }
            return result;
          });
        }
        return config;
      },
      pool() {
        if (!pool) {
          pool = latestRead('pool', async current => {
            const status = await ipcRenderer.invoke('codeagent-pool:list').catch(() => null);
            if (!current()) return;
            if (status && status.ok !== false) { codeagentPool = status; codeagentPoolError = ''; }
            else codeagentPoolError = '账号状态暂时读取失败';
          });
        }
        return pool;
      },
    };
  }

  function loadCompanyApiCatalog(kind, reads = launchReads()) {
    return latestRead(kind, current => readCompanyCatalog(kind, reads, current));
  }

  async function readCompanyCatalog(kind, reads, current) {
    if (!current()) return;
    const [result, codeagentInstalled] = await Promise.all([
      reads.company(),
      require('./codeagent-preference').refresh(ipcRenderer).catch(() => null),
      reads.pool(),
    ]);
    if (!current()) return;
    const provider = result.providers?.[kind] || {};
    companyApiBackend[kind] = provider.backend || 'local';
    companyProvider[kind] = provider;
    if (kind === 'deepseek-acp') dshImportAvailable = result.dshImportAvailable === true;
    // 会话卡片、标题栏上的 API 源名字（R2）跟着最新设置走。
    try {
      require('./company-route-view').setSourceLabels(Object.fromEntries([['default', provider?.gatewayLabel || 'API 网关'],
        ...modelCards.apiSources(provider).map(s => [s.id, s.label])]));
    } catch { /* 名字更新失败只影响显示 */ }
    // 模型清单与模型卡同源（R49）：公司模型 / API 网关 / 自有接口 / 沿用本机 CLI 配置，卡上不显示的这里也不列；每项带 route。
    // 隐藏的模型下拉、会话内切换和群聊成员都读它。一个也没有时存空表，不回落到官方模型清单。
    const models = modelCards.modelOptions(kind, provider, companyProxyStatus, { codeagentInstalled });
    companyApiModels[kind] = models;
    setRuntimeModelOptions(kind, models, { keepEmpty: true });
    // 本次打开里没点过卡：默认选保存的来源和模型（也就是上次选的）。点过就保留点选，不被重新读配置冲掉。
    if (!companyPick[kind]) companyPick[kind] = companyDefaultPick(kind, codeagentInstalled);
    else {
      const pick = modelCards.refreshedSharedPick(companyPick[kind], provider, companyProxyStatus);
      if (pick !== companyPick[kind]) {
        companyPick[kind] = pick;
        if (selectedKind === kind && menuEl && menuEl.style.display !== 'none') {
          setError('共享主机已更新模型列表，原模型已下线。请确认当前选择后再创建会话。', { quiet: true });
        }
      }
    }
    if (selectedKind === kind) selectedModel = companyPickModel(kind);
    return { ok: true, models, source: 'company-api' };
  }

  // Main 优先调用 codex app-server model/list；失败再读 models_cache.json。
  // renderer 不做永久缓存，main 的短 TTL 既避免频繁拉进程，又能在 CLI 更新目录后自动刷新。
  async function loadCodexTuningCatalog(options = {}) {
    if (companyApi.isCompany()) return loadCompanyApiCatalog('codex');
    const profileId=options.codexProfile || codexAccountId;
    if (codexCatalogInFlight.has(profileId)) return codexCatalogInFlight.get(profileId);
    const task = (async () => {
      try {
        const result = await ipcRenderer.invoke('codex:tuning-catalog', {
          force: options.force === true,
          codexProfile: profileId || undefined,
        });
        if (profileId !== codexAccountId) return result;
        if (result && result.ok) {
          codexTuningCatalog = result;
          if (Array.isArray(result.models) && result.models.length) {
            setRuntimeModelOptions('codex', result.models);
          }
        }
      } catch (error) {
        if (profileId !== codexAccountId) throw error;
        codexTuningCatalog = {
          ok: false,
          refreshError: error && error.message ? error.message : String(error),
          source: 'static-fallback',
        };
      }
      return codexTuningCatalog;
    })().finally(() => { codexCatalogInFlight.delete(profileId); });
    codexCatalogInFlight.set(profileId,task);
    return task;
  }

  async function loadClaudeModelCatalog() {
    if (companyApi.isCompany()) return loadCompanyApiCatalog('claude');
    if (claudeCatalogInFlight) return claudeCatalogInFlight;
    claudeCatalogInFlight = (async () => {
      try {
        const result = await ipcRenderer.invoke('claude:model-catalog');
        if (result && result.ok) {
          claudeModelCatalog = result;
          if (Array.isArray(result.models) && result.models.length) {
            setRuntimeModelOptions('claude', result.models);
          }
        }
      } catch (error) {
        claudeModelCatalog = {
          ok: false,
          refreshError: error && error.message ? error.message : String(error),
          source: 'static-fallback',
        };
      }
      return claudeModelCatalog;
    })().finally(() => { claudeCatalogInFlight = null; });
    return claudeCatalogInFlight;
  }

  function loadModelCatalog(kind, options = {}) {
    const base = String(kind || '').replace(/-resume$/, '');
    if (companyApiKind(base)) return loadCompanyApiCatalog(base, options.reads);
    if (base === 'gemini') {
      const profileId=options.antigravityProfile || antigravityAccountId;
      return ipcRenderer.invoke('antigravity:model-catalog',{profileId}).then(result=>{
        if (profileId !== antigravityAccountId) return result;
        setRuntimeModelOptions('gemini',result.ok?result.models:[]);
        if(!result.ok){console.warn('[antigravity-models]',result.error);if(selectedKind==='gemini')setError(result.error || '未取得所选账号的模型清单');}
        return result;
      }).catch(error=>{
        if(profileId===antigravityAccountId){setRuntimeModelOptions('gemini',[]);if(selectedKind==='gemini')setError(error.message);}
        console.warn('[antigravity-models]',error.message);return {ok:false,error:error.message};
      });
    }
    if (base === 'chatgpt') {
      return ipcRenderer.invoke('chatgpt-web:status').then(result => {
        chatgptCatalog = result;
        setRuntimeModelOptions('chatgpt', result.models || []);
        return result;
      }).catch(error => {
        chatgptCatalog = { ok: false, models: [], message: error.message };
        setRuntimeModelOptions('chatgpt', []);
        return chatgptCatalog;
      });
    }
    // ZCode（公司版）：公司线路的模型；装没装也在这里拿。
    const statusReadFailed = (tag, clear, error) => {
      console.warn(tag, error.message);
      clear();
      if (!options.background) throw new Error(error?.message || '没读到模型和线路设置，请稍后重试');
      return null;
    };
    if (base === 'glm' && ZCODE_ON) return ipcRenderer.invoke('zcode:status', { background: !!options.background }).then(status => {
      if (Array.isArray(status?.models) && status.models.length) setRuntimeModelOptions('glm', status.models.filter(m => m.id));
      zcodeStatus = status?.enabled ? status : null;
      return status;
    }).catch(error => statusReadFailed('[zcode-status]', () => { zcodeStatus = null; }, error));
    // Qwen Code：Hub 模型线路（公司版公司线路排最前）；装没装也在这里拿。没有线路时保留原来的模型清单，由提示说明缺什么。
    if (base === 'qwen') return ipcRenderer.invoke('qwen:status', { background: !!options.background }).then(status => {
      if (Array.isArray(status?.models) && status.models.length) setRuntimeModelOptions('qwen', status.models.filter(m => m.id), { keepEmpty: !!status.companyRoute });
      qwenStatus = status || null;
      return status;
    }).catch(error => statusReadFailed('[qwen-status]', () => { qwenStatus = null; }, error));
    // Kimi Code：Kimi 自己的模型 + Hub 模型线路（公司版公司线路排最前）；装没装也在这里拿。
    if (base === 'kimi') return ipcRenderer.invoke('kimi:status', { background: !!options.background }).then(status => {
      if (Array.isArray(status?.models) && status.models.length) setRuntimeModelOptions('kimi', status.models.filter(m => m.id));
      kimiStatus = status || null;
      return status;
    }).catch(error => statusReadFailed('[kimi-status]', () => { kimiStatus = null; }, error));
    if (base === 'hermes') return ipcRenderer.invoke('hermes:status', { background: !!options.background }).then(status => {
      setRuntimeModelOptions('hermes', (status?.models || []).filter(m => m.id));
      hermesStatus = status || null;
      return status;
    }).catch(error => statusReadFailed('[hermes-status]', () => { hermesStatus = null; }, error));
    if (base === 'opencode') return ipcRenderer.invoke('opencode:status', { background: !!options.background }).then(status => {
      setRuntimeModelOptions('opencode', (status?.models || []).filter(m => m.id));
      opencodeStatus = status || null;
      return status;
    }).catch(error => statusReadFailed('[opencode-status]', () => { opencodeStatus = null; }, error));
    if (base === 'pi') return ipcRenderer.invoke('pi:status', { background: !!options.background }).then(status => {
      setRuntimeModelOptions('pi', (status?.models || []).filter(m => m.id));
      piStatus = status || null;
      return status;
    }).catch(error => statusReadFailed('[pi-status]', () => { piStatus = null; }, error));
    if (require('../core/acp-profiles').isAcpKind(base)) return ipcRenderer.invoke('acp:settings:get').then(settings=>{
      const model=settings.providers?.[base]?.model;
      setRuntimeModelOptions(base,require('../core/acp-model-catalog').acpModelOptions(base,model));
      return settings;
    });
    if (base === 'codex') return loadCodexTuningCatalog(options);
    if (base === 'claude') return loadClaudeModelCatalog(options);
    // CodeAgent：已知模型 + 本机回答里实际出现过的模型（如公司的 deepseek… 内部名）。
    if (base === 'codeagent') return latestRead(base, async current => {
        if (!current()) return;
        await (options.reads || launchReads()).pool();
        if (!current()) return;
        const unavailable = codeagentPoolRequested() && (!codeagentUsesPool() || (codeagentAccount === 'pool-manual' && !codeagentManualPick()));
        if (unavailable) setRuntimeModelOptions('codeagent', []);
        const result = unavailable ? null : await ipcRenderer.invoke('codeagent:models', { account: codeagentUsesPool() ? 'pool' : 'personal', poolAccount: codeagentManualPick() || undefined });
        if (!current()) return;
        // 实时读到的可用模型数（R45）：静态兜底清单不算，没读到时为 null。
        codeagentLiveUsable = result && Array.isArray(result.options) ? result.options.filter(option => !option.unavailable).length : null;
        if (result && Array.isArray(result.options)) {
          setRuntimeModelOptions('codeagent', result.options.filter(option => !option.unavailable));
          codeagentUnavailableOptions = result.options.filter(option => option.unavailable);
        }
        codeagentCatalog = result?.catalog || null;
        codeagentDefaultModel = result && typeof result.defaultModel === 'string' ? result.defaultModel : '';
        if (codeagentUnavailableOptions.some(option => option.id.toLowerCase() === codeagentDefaultModel.toLowerCase())) codeagentDefaultModel = '';
        return result;
    }).catch(error => { console.warn('[codeagent-models]', error.message); return null; });
    return Promise.resolve(null);
  }

  function loadPrimaryModelCatalogs(options = {}) {
    if (companyApi.isCompany()) {
      // Hub 线路工具的状态查询可能要等本机反代（最多 15 秒）：单独后台查、各自查完再刷新，不拖慢 CodeAgent / Claude / Codex 的主目录绘制。
      HUB_ROUTE_TOOL_KINDS.forEach(kind => { void loadModelCatalog(kind, { background: true }).then(() => paint()).catch(() => {}); });
      const reads = launchReads();
      return Promise.all(['claude', 'codex', 'deepseek-acp', 'codeagent'].map(kind => loadModelCatalog(kind, { reads })));
    }
    return Promise.all([
      loadClaudeModelCatalog(options),
      loadCodexTuningCatalog(options),
      loadModelCatalog('codeagent'),
      ...require('../core/acp-profiles').ACP_KINDS.map(kind=>loadModelCatalog(kind)),
      loadModelCatalog('pi'),
      loadModelCatalog('opencode'),
      loadModelCatalog('hermes'),
      loadModelCatalog('kimi'),
      loadModelCatalog('qwen'),
    ]);
  }

  // 建会话参数要用的本次窗口选择（只读，不改状态）。tuningOpts() 不带参数时读当前窗口；创建流程用点「创建会话」时
  // 固定下来的那份（captureCreatePlan），之后窗口关掉重开、改了什么都不影响这一次（2026-12-13 复审第 1 项补充）。
  // 模型清单、号池状态、自有 API 设置这类随读取更新的数据不在这里：算参数时按最新的读。
  function readLaunchChoices() {
    const kind = selectedKind;
    // CodeAgent 的思考档跟着任务档走（精简 = 低；本轮亲手改过思考强度就照手选的），与 paintTuning 同一口径。
    const modeEffort = EFFORT_KINDS.has(kind) ? codeagentModeEffort(effortOptionsFor(kind, selectedModel)) : null;
    return {
      kind,
      ...readTuningChoices(),
      ...(modeEffort ? { effort: modeEffort } : {}),
      // 任务档（精简 / 标准 / 原生）、外接工具、思考强度有没有亲手改过：都按点「创建」这一刻的窗口定。
      taskMode: currentTaskMode(),
      effortTouched: effortTouchedByUser,
      codeagentTools: codeagentToolsValue(),
      codeagentFollowCli,
      claudeProfile: kind === 'claude' ? launchClaudeAccountId() : '',
      permissionMode: permissionModes.supportsSwitch(kind) ? currentPermissionMode(kind) : '',
      guardAvailable: guardAvailable(),
      guard: guardChecked(),
      codeagentRunMode: effectiveCodeagentRunMode(),
      codeagentEffortAvailable: codeagentEffortAvailable(),
      codeagentCardThisTime: codeagentCardOnce || codeagentCardSelectedThisTime,
      cardRunMode: cardRunModes[kind] || '',
      // 运行位置：选了服务器、不是负责人成员、交接材料也不限本机（长材料只给本机会话，审查第 2 项）时才是远程，这里按当时的限制算好。
      remote: codeagentRemoteSelected() ? (remotePanel.value() || { invalid: true }) : null,
      codeagentAccount,
      codeagentPoolPick,
      companyPick: companyPick[kind] ? { ...companyPick[kind] } : null,
      // 个人账号的登录被公司拒了（反代记的）：这次按自动挑号建，不改记住的选择（12-17）。
      companyAccountWanted: companyProxyChoice,
      companyProxyChoice: companyPick[kind]?.personalOnly ? 'personal' : companyProxyAccountView.effectiveChoice(companyProxyChoice, companyProxyStatus),
    };
  }

  // Only send what the selected CLI understands: model for kinds with a model
  // list, effort/mcpProfile for the kinds whose CLI has the corresponding dial.
  // 省略等于沿用 session-manager 的默认值，所以只在"确实有这一档"时才传。
  // c：本次选择（readLaunchChoices 的形状），只从它读窗口里的选择。
  function tuningOpts(c = readLaunchChoices()) {
    const kind = c.kind;
    // 原生档：本机独立原生终端，沿用 CLI 自己的账号、模型和权限，只带任务档。
    if (c.taskMode === 'native') return { taskMode: 'native' };
    const opts = buildSessionTuningOpts(kind, c.model, {
      effort: c.effort,
      mcpProfile: c.mcpProfile,
      fastMode: c.fastMode,
      codexSpeedTier: c.codexSpeedTier,
      claudeProfile: c.claudeProfile,
    });
    // 这次亲手点的公司型号：没有就报错说明可选的，不换别的。沿用默认或记住的不算，下架了直接换成可用的并提示。
    if (c.modelTouched && opts.model && ['claude', 'codex', 'deepseek-acp', 'qwen'].includes(kind)) opts.strictModel = true;
    if (c.taskMode) opts.taskMode = c.taskMode;
    if (DEEPSEEK_ROUTE_KINDS.has(kind) && !companyApiKind(kind)) opts.deepseekRoute = c.deepseekRoute;
    if (kind === 'codeagent') opts.codeagentModelPick = c.modelTouched;
    if (kind === 'codeagent' && c.modelTouched) Object.assign(opts, c.codeagentRoute);
    // 明确选了「跟随 CodeAgent」：主进程不套 Hub 默认模型；没点选时由主进程按 Hub 默认 / 账号默认定（和下拉显示同一口径）。
    if (kind === 'codeagent' && !c.modelTouched && c.codeagentFollowCli) opts.codeagentFollowCli = true;
    if (permissionModes.supportsSwitch(kind)) opts.permissionMode = c.permissionMode;
    if (c.guard) opts.workspaceGuard = true;
    if (kind === 'codeagent') {
      opts.codeagentRunMode = c.codeagentRunMode;
      if (!c.codeagentEffortAvailable) delete opts.effort;
      // 外接工具（精简默认不加载、标准默认加载）：点「创建」时按当时的任务档和手选算好（readLaunchChoices）。
      if (c.codeagentTools) opts.codeagentTools = c.codeagentTools;
      // 本次手动选卡片时允许试连（codeagentCardThisTime = codeagentCardOnce || codeagentCardSelectedThisTime）。保存的默认方式仍遵守账号冷却。
      if (c.codeagentCardThisTime && opts.codeagentRunMode === 'serve') opts.explicitCodeagentLite = true;
    }
    if (!structuredRunEligible(kind, c.companyPick) && cardRunEligible(kind, c.companyPick) && c.cardRunMode === 'card') opts.cardRunMode = 'card';
    // 远程（SSH 试点）：带上检查通过的服务器与目录，主进程据此走远程 serve；不带低开销隐式标记。
    // 选了远程却没有检查通过的设置（检查后又改过输入等）：照样带上「必须远程」，主进程报错拦下，绝不悄悄建成本机会话。
    if (c.remote) {
      opts.codeagentRemote = c.remote;
      opts.codeagentRemoteRequired = true;
      opts.codeagentRunMode = 'serve';
      delete opts.explicitCodeagentLite; delete opts.effort;
      // 本机选的模型、模型菜单、供应商对服务器上的 CodeAgent 没意义：不带（主进程也会再清一次）。
      delete opts.model; delete opts.codeagentModelPick; delete opts.codeagentModelProvider; delete opts.codeagentUserModel;
    }
    if (kind === 'codeagent' && !opts.codeagentRemote && codeagentPoolRequested(c.codeagentAccount)) {
      opts.codeagentAccount = 'pool';
      const pick = codeagentManualPick(c.codeagentAccount, c.codeagentPoolPick);
      if (pick) opts.codeagentPoolPick = pick;
    }
    // 建会话途中个人号才被标「需重新登录」：提交前再按最新状态折一次（审查 12-17）。
    if (c.companyPick?.personalOnly) {
      opts.companyProxyPick = 'personal';
      if (c.companyPick.once) Object.assign(opts, { companyRoute: 'proxy', model: c.companyPick.model });
    }
    else if (companyAccountShown(kind, c.companyPick)) Object.assign(opts, companyProxyAccountView.launchOpts(companyProxyAccountView.effectiveChoice(c.companyProxyChoice, companyProxyStatus)));
    if (c.companyPick?.source === 'api') opts.cliApiProfileId = c.companyPick.profileId;
    // 选的是某个 API 源的模型卡（R2）：建会话参数里直接带源标识，这个会话走该源，不改写全局接入方式。
    if (companyApiKind(kind) && c.companyPick?.source === 'gateway') Object.assign(opts, modelCards.sourceLaunchOpts(c.companyPick));
    return opts;
  }

  // 点「创建会话」、最后一次窗口代次检查通过时调用一次：把这次创建要用的配置全部读出来——工具、模型那一组、工作目录、
  // 运行位置（已按交接限制算好）、负责人、侧栏目录、Hub 工具勾选、F1 看到的那条记录。之后的异步步骤、建会话参数、
  // 记住偏好都只用它：创建要等几秒，期间窗口可能关掉又打开成新的一次（另一份草稿、另一组选择），那些归新窗口（2026-12-13 复审第 1 项补充）。
  function captureCreatePlan(workspace) {
    const kind = selectedKind;
    const choices = readLaunchChoices();
    return {
      ...choices,
      tuningTouched: tuningTouchedByUser,
      savedTuning: tuningMemory.has(kind) ? { ...tuningMemory.get(kind) } : null,
      workspaceMode,
      workspace,
      leadChoice: choices.taskMode === 'native' ? null : window.LaunchLeadPicker?.selection() || null,
      folderChoice: window.LaunchFolderPicker?.selection() || null,
      hubToolsOpts: window.LaunchHubTools?.createOpts?.(kind) || {},
      shown: launchSnapshot(),
    };
  }
  // 模型清单读到以后核对这次的模型那一组：只改 plan，不碰窗口。顺序和口径与以前在窗口上做的三步一致——
  // ① 读清单时补默认卡、模型跟着卡走（loadCompanyApiCatalog）；② 本次没手动改过就按真清单套回上次的选择，免得用清单到之前的
  // 回落值建会话、还把它记下来（applyTuningMemory）；③ 按清单回落（paintTuning 里核对选择的那几行，改那边的规则时这里一起改）。
  function settleCreatePlan(plan) {
    const kind = plan.kind;
    const company = companyApiKind(kind);
    if (company) {
      if (!plan.companyPick) plan.companyPick = companyDefaultPick(kind, undefined, !!plan.savedTuning);
      plan.model = pickModelOf(kind, plan.companyPick);
    }
    if (!plan.tuningTouched && plan.savedTuning) Object.assign(plan, tuningFromMemory(kind, plan.savedTuning, plan));
    if (company && plan.companyPick) plan.model = pickModelOf(kind, plan.companyPick);
    const options = launchModelOptions(kind);
    if (!options.length && kind !== 'codeagent') return;
    const qwenDefault = kind === 'qwen' ? qwenConfiguredModel(kind, options) : '';
    if (kind === 'codeagent' && plan.codeagentFollowCli && !plan.modelTouched) plan.model = '';
    else if (qwenDefault && !plan.modelTouched && !plan.savedTuning?.model) plan.model = qwenDefault;
    else if (!options.some(option => option.id === plan.model) && !(plan.modelTouched && plan.model)) {
      plan.model = company ? (options[0]?.id || '') : qwenDefault || resolveDefaultModel(kind, defaultModelConfig(), options.map(option => option.id));
    }
    if (kind === 'codeagent' && !options.length) plan.model = '';
    if (kind === 'codeagent') {
      const accountDefault = codeagentDefaultModel && options.some(option => option.id.toLowerCase() === codeagentDefaultModel.toLowerCase()) ? codeagentDefaultModel : '';
      const hubRaw = !plan.modelTouched && !plan.codeagentFollowCli ? codeagentHubDefaultOption(options) : null;
      const hubPick = hubRaw && !(accountDefault && !hubRaw.provider && hubRaw.id.toLowerCase() === accountDefault.toLowerCase()) ? hubRaw : null;
      if (hubPick) { plan.model = hubPick.id; plan.codeagentRoute = modelChoice.routeFields(hubPick); }
      if (accountDefault && plan.modelTouched && !plan.codeagentRoute.codeagentModelProvider && String(plan.model || '').toLowerCase() === accountDefault.toLowerCase()) plan.modelTouched = false;
    }
    if (EFFORT_KINDS.has(kind) && effortPickerFor(kind) && plan.codeagentEffortAvailable) {
      const efforts = effortOptionsFor(kind, plan.model);
      // CodeAgent 思考档跟任务档（与 paintTuning 同序：先套任务档，再按清单回落）。
      const modeEffort = codeagentModeEffort(efforts, kind, plan.effortTouched, plan.taskMode);
      if (modeEffort) plan.effort = modeEffort;
      if (!efforts.some(([value]) => value === plan.effort)) {
        const kindDefault = defaultEffortFor(kind, { companyApi: company });
        plan.effort = efforts.some(([value]) => value === kindDefault) ? kindDefault : (efforts[0] ? efforts[0][0] : kindDefault);
      }
    }
    if (CODEX_TIER_KINDS.has(kind) && !codexTierOptionsFor(plan.model).some(([value]) => value === plan.codexSpeedTier)) plan.codexSpeedTier = defaultCodexSpeedFor(kind, plan.model);
    if (MCP_KINDS.has(kind) && !mcpOptionsFor(kind).some(([value]) => value === plan.mcpProfile)) plan.mcpProfile = defaultMcpFor(kind);
  }
  // F1「最近配置」与建成后的处理用的那条记录：点「创建」时窗口里显示的那组，模型那一组换成核对后实际用的，目录换成实际建好的。
  function launchRecordOf(plan) {
    const shown = plan.shown;
    const record = { ...shown, model: plan.model, modelTouched: plan.modelTouched, companyPick: plan.companyPick ? { ...plan.companyPick } : null,
      codeagentRoute: plan.kind === 'codeagent' ? { ...plan.codeagentRoute } : null, effort: plan.effort,
      mcpProfile: MCP_KINDS.has(plan.kind) ? plan.mcpProfile : '', fastMode: plan.fastMode, codexSpeedTier: plan.codexSpeedTier, deepseekRoute: plan.deepseekRoute,
      companyAccount: companyAccountShown(plan.kind, plan.companyPick) ? plan.companyAccountWanted : '' };
    if (companyApiKind(plan.kind) && companyProvider[plan.kind]) {
      const view = selectedModelView(plan.kind, plan.companyPick);
      Object.assign(record, { modelLabel: view.label, modelSource: view.source, modelState: view.state, modelTip: view.tip, modelCards: view.cards });
    } else if (record.model !== shown.model) record.modelLabel = launchModelOptions(plan.kind).find(option => option.id === record.model)?.label || '';
    if (record.mcpProfile !== shown.mcpProfile) record.mcpLabel = MCP_PROFILE_LABELS[record.mcpProfile] || record.mcpProfile;
    return { ...record, workspaceMode: plan.workspaceMode, workspace: plan.workspaceMode === 'existing' ? plan.workspace : null, workspacePath: plan.workspace?.path || '' };
  }

  // 创建过程的进度行（绝不「没有响应」）：点下即显示当前步骤与已用秒数；超过 60 秒说明仍在进行，超过 3 分钟给出原因与下一步。
  // 定时器只在创建进行中存在，结束即清。
  // active：这次创建是否还属于当前这一次窗口。窗口关掉又重开后，进度行归新窗口（打开时已清空），这次不再写它、也不去清它。
  function startCreateProgress(submit, active = () => true) {
    let el = document.getElementById('new-session-progress');
    const anchor = document.getElementById('new-session-error');
    if (!el && anchor) { el = Object.assign(document.createElement('div'), { id: 'new-session-progress', className: 'session-create-progress' }); el.setAttribute('role', 'status'); el.setAttribute('aria-live', 'polite'); anchor.before(el); }
    const started = Date.now();
    let timer = null;
    let observer = null;
    const release = () => { clearInterval(timer); observer?.disconnect(); };
    const tick = () => {
      if (!el) return;
      if (!active()) { release(); return; }
      const sec = Math.floor((Date.now() - started) / 1000);
      // 按钮上公司模型等待文字自带「· 已等 N 秒」（company-proxy-wait-label.js），这里只取步骤名，秒数以本行为准，不重复计时。
      const step = String(submit?.textContent || '正在创建会话').split(/ · (?:已等|waited)/i)[0].replace(/[…。.]+$/, '');
      el.hidden = false;
      el.dataset.state = sec >= 180 ? 'slow' : 'busy';
      el.innerHTML = `<i class="scp-bar" aria-hidden="true"></i><span>${escapeHtml(step)}…（已用 ${sec} 秒）${sec >= 180 ? `已超过 3 分钟仍未完成：卡在「${escapeHtml(step)}」。可关闭启动中心，稍后在侧栏查看会话是否已建成；未建成时重新启动即可。` : sec >= 60 ? '仍在进行，通常 10–30 秒，首次使用公司模型可能更久。' : ''}</span>`;
    };
    tick();
    timer = setInterval(tick, 1000);
    // 按钮步骤一变就跟着改（不等下一秒，审查 P2：进度行慢一拍）；只在创建进行中观察，结束即断开。
    try { if (submit && typeof MutationObserver === 'function') { observer = new MutationObserver(tick); observer.observe(submit, { childList: true, characterData: true, subtree: true }); } } catch { observer = null; }
    return { stop() { release(); if (el && active()) { el.hidden = true; el.innerHTML = ''; } } };
  }
  function clearCreateProgress() {
    const el = document.getElementById('new-session-progress');
    if (el) { el.hidden = true; el.innerHTML = ''; }
  }
  async function submitNewSession() {
    if (submitting || checkingCodeagent || accountSaving || (selectedKind === 'codex' && accountReadError)) return null;
    const native = currentTaskMode() === 'native';
    if (dshNeedsConnection()) { pickModelCardById('gw-setup'); return null; }
    if (native && (document.getElementById('lc-f1-prompt')?.value?.trim() || handoffDraft)) {
      if (handoffDraft) setError('已带入其他会话的草稿。请选择精简或标准，或从启动中心单独新建原生终端。');
      else document.getElementById('lc-f1-prompt')?.focus();
      return null;
    }
    // 这次创建属于点「创建会话」时的这一次窗口（窗口代次 modalRevision，每次重新打开加一）：交接草稿和代次一起记下（2026-12-13 审查第 1 项）。
    // 两道判断各管一段：
    // · abandoned()：开建之前（重查 CodeAgent、检查远程、检查内存、选目录）用户关掉或重开了启动中心，就不再拿这次点击去建会话；
    // · ownWindow()：开建以后照常建完，但只有窗口还是这一次才清草稿、关窗口、复原按钮、写报错；换成新的一次就不碰它（新草稿、新选择归新窗口）。
    const revision = modalRevision;
    const ticket = { revision, draft: handoffDraft };
    const ownWindow = () => ticket.revision === modalRevision;
    const abandoned = () => revision !== modalRevision || !menuEl || menuEl.style.display === 'none';
    // 下面每等完一步都先看窗口还是不是这一次：关掉或换成新的一次就停，不拿新窗口的选择替这次做检查、弹说明（复审第 1 项补充）。
    if (selectedKind === 'codeagent') {
      checkingCodeagent = true;
      // 点下去立刻显示「检查 CodeAgent…」，慢了带已用秒数，有等待上限（renderer/codeagent-recheck.js；2026-12-13 体检：刚就绪就点创建，按钮 30 秒不动）。
      let recheck = null;
      try { recheck = await require('./codeagent-recheck').recheckCodeagentBeforeCreate({ setup: codeagentSetup, button: document.getElementById('new-session-submit') }); }
      catch (error) { if (!abandoned()) setError('安装检测失败：' + error.message); return null; }
      // 重查期间重画不改按钮（见 paint 的 preparing）：结束后按当前类型、线路和安装状态重画一次，免得留着点击前的旧样子。
      finally { checkingCodeagent = false; paint(); }
      if (abandoned() || selectedKind !== 'codeagent') return null;
      if (!recheck.ok) { setError(recheck.message); return null; }
      // 远程会话用的是服务器上的 CodeAgent：本机没装也能建（「后台」终端才需要本机 CodeAgent）。
      if (codeagentSetup.current?.installed === false && !codeagentRemoteSelected()) { codeagentSetup.showGuide(); return null; }
    }
    if (DEEPSEEK_ROUTE_KINDS.has(selectedKind) && !companyApiKind(selectedKind) && !deepseekRouteStatus(deepseekRoute).available) {
      setError(`${deepseekProfile.ROUTES[deepseekRoute].label}不可用：${deepseekRouteStatus(deepseekRoute).reason}`);
      return null;
    }
    setError('');
    // 远程（SSH 试点）：没检查过连接（或改过地址）就先检查；不通就停在面板上，原因和下一步已显示在那里。
    if (codeagentRemoteSelected()) {
      // 防重入：检查期间再点「创建」不起第二次。
      if (remoteSubmitChecking) return null;
      remoteSubmitChecking = true;
      const submitEl = document.getElementById('new-session-submit');
      const before = submitEl ? submitEl.innerHTML : '';
      const beforeIdle = submitEl ? submitEl.dataset.idle || '' : '';
      if (submitEl) { submitEl.textContent = '检查远程连接…'; submitEl.disabled = true; submitEl.dataset.idle = ''; }
      let remoteOk = null;
      try { remoteOk = await remotePanel.ensureChecked(); }
      // 按钮只复原给这一次窗口：窗口换过，按钮已归新窗口（随后的 paint() 按新窗口的状态重画）。
      finally { remoteSubmitChecking = false; if (submitEl && ownWindow()) { submitEl.innerHTML = before; submitEl.disabled = false; submitEl.dataset.idle = beforeIdle; } paint(); }
      if (abandoned()) return null;
      if (!remoteOk) { setError('远程连接没通过检查，按上方提示处理后再创建。'); return null; }
    }
    // 新建前内存预估（2026-12-03 按电脑配置分档）：轻载 / 标准档在可用内存不够时就地建议先休眠几个闲置会话；高配档主进程恒答「不提示」。
    const preflight = window.__hubMemoryPressureBar?.confirmBeforeCreate;
    if (typeof preflight === 'function') {
      // 防重入：等内存预估或用户选择期间再点「创建」不再起第二次（审查 P1）；按钮立刻变「检查内存…」并禁用。
      if (memoryPreflighting) return null;
      memoryPreflighting = true;
      const submitEl = document.getElementById('new-session-submit');
      const before = submitEl ? submitEl.innerHTML : '';
      const beforeDisabled = submitEl ? submitEl.disabled : false;
      const beforeIdle = submitEl ? submitEl.dataset.idle || '' : '';
      if (submitEl) { submitEl.textContent = '检查内存…'; submitEl.disabled = true; submitEl.dataset.idle = ''; }
      let choice = null;
      try {
        choice = await preflight({ kind: selectedKind, runMode: native ? 'pty' : selectedKind === 'codeagent' ? effectiveCodeagentRunMode() : '' }).catch(() => ({ proceed: true }));
      } finally {
        memoryPreflighting = false;
        if (submitEl && ownWindow()) { submitEl.innerHTML = before; submitEl.disabled = beforeDisabled; submitEl.dataset.idle = beforeIdle; }
        paint();
      }
      if (abandoned() || !choice || choice.proceed === false) return null;
    }
    let workspace = existingWorkspace;
    if (workspaceMode === 'existing' && !workspace && !codeagentRemoteSelected()) {
      workspace = await chooseExistingPath();
      if (!workspace) return null;
    }
    // 上面几步要等（安装检测、远程连接、内存预估、选目录）：期间窗口已关掉或换成新的一次，就不拿新窗口的配置替那次点击建会话。
    if (abandoned()) return null;

    if (native !== (currentTaskMode() === 'native')) { setError('任务模式已改变，请核对后再启动。'); return null; }
    submitting = true;
    const submit = document.getElementById('new-session-submit');
    let progress = null;
    // 等公司模型就绪时刷新按钮秒数的定时器：每次创建各管各的，不和窗口重开后的另一次创建共用一个变量。
    let waitTimer = null;
    // 打开启动中心不再清 submitting（防在途重开重复建），所以上锁后的每一步都要在 try 里，任何异常都能在 finally 解锁（审查 P1，12-16）。
    try {
      paint();
      // 这次创建要用的配置在这里一次性固定（复审第 1 项补充）：后面每一步都要等，等的时候窗口可能关掉又打开成新的一次、
      // 换了工具 / 模型 / 目录 / 运行位置；从这里起只用 plan，不再读当前窗口。
      const plan = captureCreatePlan(workspace);
      // 按钮上的步骤文字：同一时刻只有一次创建在途（v5.6.342 起重开窗口不清「提交中」），途中关窗重开的新窗口按钮仍禁用，照常显示这次的步骤。
      const showStep = text => { if (submit) submit.textContent = text; };
      showStep(native ? '准备原生终端…' : '读取模型…');
      progress = startCreateProgress(submit, ownWindow);
      // 顺序不能换：先读完模型和线路设置、补齐这次的选择，再校验登录、保存来源，最后建会话。
      // 打开启动中心就点「启动」时，点下那一刻还没有选中的来源；先保存会漏掉它，会话就带着公司模型名走本机线路。
      // 与群聊成员同一条准确性门：提交前等真实 Codex 模型目录并重新归一化，
      // 避免快速点击把 fallback 中该模型不支持的 effort 送进 PTY。
      // Antigravity 的清单只增加可选模型，默认模型始终有效；`agy models` 要起完整服务、
      // 刷新登录（5–15 秒），创建会话不等它。
      // 原生档不读模型清单、不核对模型与账号：它沿用 CLI 自己的账号、模型和权限。
      // 清单一直没有回音时停下说明，不让「创建」一直占着（2026-12-22）。
      if (!native && plan.kind !== 'gemini') await withinLimit(loadModelCatalog(plan.kind), CATALOG_LIMIT_MS, '读取模型清单超过 60 秒没有回应，请检查网络后重试');
      // 清单刚到：按真清单核对这次的模型那一组（只改 plan）。窗口还是这一次、工具也没换时，界面跟着显示核对后的这组（与以前一致）。
      if (plan.companyPick?.once && !sourceAvailable(plan.kind, plan.companyPick)) throw new Error('来源已变更，请重新选择模型。');
      if (!native) {
        settleCreatePlan(plan);
        plan.companyProxyChoice = plan.companyPick?.personalOnly ? 'personal' : companyProxyAccountView.effectiveChoice(plan.companyAccountWanted, companyProxyStatus);
      }
      if (plan.companyPick?.once && plan.model !== plan.companyPick.model) throw new Error('该模型已不可用，请重新选择。');
      if (!native && ownWindow() && selectedKind === plan.kind && !tuningTouchedByUser && tuningMemory.has(plan.kind)) applyTuningMemory(plan.kind);
      if (!native && codeagentSelectionUnavailable(plan.kind, plan.codeagentAccount, plan.codeagentPoolPick) && !plan.remote) throw new Error('所选账号当前不可用，请到「Token」页登录或恢复使用后再试');
      const companyAccount = !native && companyAccountShown(plan.kind, plan.companyPick) ? companyAccountState(plan.kind, plan.companyPick, plan.companyProxyChoice) : null;
      if (companyAccount?.unavailable) throw new Error(companyAccount.note);
      // 模型卡选的来源和保存的不同：先写回「自有 API」里这个工具的设置（反代随之启动），下次打开默认就是它。
      if (companyApiKind(plan.kind)) {
        if (plan.companyPick?.personalOnly && (companyProxyStatus?.shared || companyProxyAccountView.personalLoginFailed(companyProxyStatus))) {
          throw new Error('本机个人账号不可用，请重新登录 CodeAgent 后再试。');
        }
        const request = plan.companyPick?.once ? null : (modelCards.saveRequest(plan.kind, companyProvider[plan.kind], plan.companyPick)
          || modelCards.launchPickRequest?.(plan.kind, companyProvider[plan.kind], plan.companyPick));
        if (request) {
          showStep('切换模型来源…');
          const saved = await ipcRenderer.invoke('company-api:save', request);
          if (!saved || !saved.ok) throw new Error((saved && saved.error) || '模型来源保存失败');
        }
      }
      if (ownWindow()) paintTuning();
      showStep('准备目录…');
      if (plan.workspaceMode === 'scratch') plan.workspace = await createScratch('未命名任务');
      else if (plan.workspaceMode === 'default') plan.workspace = await createDefaultWorkspace('未命名任务');
      showStep('检查账号并启动…');
      // 公司模型反代还没就绪（刚启动或首次签名初始化）：主进程会等它准备好再建会话，按钮上说一声。
      // 按钮每秒刷新「在做哪步 · 已等 N 秒」（renderer/company-proxy-wait-label.js），等满 90 秒主进程会报一张带「等它就绪后重试」的卡。
      if (submit && companyApiKind(plan.kind) && plan.companyPick?.source === 'company' && companyProxyStatus?.state !== 'running') {
        const { waitLabel } = require('./company-proxy-wait-label');
        const waitFrom = Date.now();
        const tick = () => {
          if (!submitting) return;
          // 就绪了：切回下一步的文字并停表，不停在最后一句「已等 N 秒」（审查 1080e509 P2-2）。
          if (companyProxyStatus?.state === 'running') { submit.textContent = '检查账号并启动…'; clearInterval(waitTimer); waitTimer = null; return; }
          submit.textContent = waitLabel(companyProxyStatus, Date.now() - waitFrom);
        };
        waitTimer = setInterval(tick, 1000);
        tick();
      }
      // 会话建没建成以「拿到会话」为准（session-create-outcome.js）：创建调用报错、但已收到带本次请求标识的
      // session-created 事件，也算建成；之后的附属步骤没成只给一行提示，不再报「创建失败」。
      // 负责人、侧栏目录都是点「创建会话」这一刻选的（plan 里，创建要等几秒，期间改下拉不影响这一次；原生档不挂负责人）。
      const { leadChoice, folderChoice } = plan;
      // F1：这次实际用的这组配置（含已建好的目录），建成后交给「最近配置」和初始指令。
      const launchRecord = launchRecordOf(plan);
      const createRequestId = createOutcome.newCreateRequestId(window.crypto);
      const createdEvents = [];
      const onCreated = (_event, payload) => { if (payload && payload.createRequestId === createRequestId) createdEvents.push(payload); };
      ipcRenderer.on('session-created', onCreated);
      let session, followup = null;
      try { session = await createSession(plan.kind, { workspace: plan.workspace, opts: native ? { taskMode: 'native', createRequestId } : { ...tuningOpts(plan), ...plan.hubToolsOpts, ...(window.LaunchLeadPicker?.memberCreateOpts?.(leadChoice) || {}), createRequestId } }); }
      catch (error) {
        session = createOutcome.matchCreatedSession(createdEvents, createRequestId);
        if (!session) throw error;
        followup = { step: 'launch', error };
      } finally {
        ipcRenderer.removeListener('session-created', onCreated);
        if (waitTimer) { clearInterval(waitTimer); waitTimer = null; }
      }
      // 记住的是这次实际用的（plan），不是此刻窗口里的。照常写回持久的默认值（下次打开就沿用）；
      // 窗口换过时不碰新窗口：它显示、使用的是自己打开时固定的默认档和勾选（pinLaunchDefaults），也不清它的本次选择。
      try {
        require('./codeagent-preference').rememberKind(plan.kind);
        require('./launch-last-workspace').remember(localStorage, { mode: plan.workspaceMode, workspace: plan.workspace });
        // 模型那一组、权限模式也沿用上次（2026-12-02 同事需求：启动中心每个可选点都默认记住上次的选择）。
        // 原生档只管这一次启动：不改模型那一组、权限默认档和守卫勾选的记忆。
        if (!native) persistLastTuning(plan, ownWindow());
        if (!native && permissionModes.supportsSwitch(plan.kind)) { lastPermission.setDefault(localStorage, plan.kind, plan.permissionMode); if (ownWindow()) adoptPermissionDefault(plan.kind); }
        if (!native && plan.guardAvailable) {
          if (plan.guard) localStorage.setItem(GUARD_STORAGE_KEY, '1'); else localStorage.removeItem(GUARD_STORAGE_KEY);
          if (ownWindow()) guardPinned = plan.guard;
        }
      } catch (error) { followup = followup || { step: 'remember', error }; }
      // 选了负责人：作为成员挂到它名下（失败只提示，不影响已建好的会话）。
      // 挂完才核对窗口代次（stillCurrent）：挂接要等，期间换成新的一次窗口时，不清新窗口里预选的负责人。
      if (leadChoice && session?.id) { showStep('加入负责人团队…'); await window.LaunchLeadPicker.attach(session, leadChoice, { stillCurrent: ownWindow }); }
      // 选了侧栏目录：建好后放进去（失败只提示，不影响已建好的会话）。
      if (folderChoice && session?.id) { showStep('放进侧栏目录…'); await window.LaunchFolderPicker.attach(session, folderChoice, { lead: leadChoice }); }
      if (!followup && session && session.createWarning) {
        followup = { step: session.createWarning.step || 'launch', error: new Error(session.createWarning.message || String(session.createWarning)) };
      }
      // 交接草稿只用点「创建会话」时记下的那份；代次没变才清草稿、关窗口（窗口已换成新的一次，就留给新窗口用）。原生档开头已拦下带草稿的创建。
      const sameWindow = ownWindow();
      if (!native && session?.id && ticket.draft) { try { window.__hubPrefillDraft?.(session.id, ticket.draft); } catch { /* 放不进去只是要用户自己粘贴 */ } }
      if (sameWindow) { handoffDraft = ''; handoffLocalOnly = ''; closeNewSessionModal(); }
      if (session?.id) {
        // staleWindow：窗口已换成新的一次，F1 的「初始指令」框里是新窗口的内容，不归这个会话（renderer/launch-f1.js）。
        try { window.dispatchEvent(new CustomEvent('launch-center:created', { detail: { session, record: { ...launchRecord, leadSid: leadChoice?.leadSid || '' }, staleWindow: !sameWindow } })); }
        catch { /* 仅影响 F1 最近配置与初始指令 */ }
      }
      if (followup) {
        const outcome = createOutcome.classifyCreateOutcome({ session, followup });
        console.warn('[new-session] created with follow-up failure:', followup.step, followup.error);
        ipcRenderer.emit('session-create-followup', {}, { sessionId: session.id, message: outcome.message, actions: outcome.actions });
      }
      return session;
    } catch (error) {
      const message = createOutcome.classifyCreateOutcome({ error }).message;
      // 窗口已换成新的一次：报错不写进新窗口（那里还没点创建），改用右下角提示说清是之前那次没建成。
      if (ownWindow()) { setError(message); createFailed = true; }
      else require('./ui-feedback').showHubAlert(`之前那次新建会话没有建成。${message}`, { document, title: '新建会话没有建成' });
      return null;
    } finally {
      // 同一时刻只有一次创建在途（重开窗口不清 submitting，见 openNewSessionModal，审查 P1-1）：
      // 这次收尾无论窗口换没换过都要放开「提交中」并复原按钮，否则途中关窗重开的新窗口点「创建」永远没反应（12-16 合 342 时定因）。
      submitting = false;
      try { progress?.stop(); } catch { /* 进度条收不了尾不影响解锁 */ }
      if (waitTimer) { clearInterval(waitTimer); waitTimer = null; }
      if (submit) { submit.textContent = '创建会话'; submit.dataset.idle = '1'; }
      paint();
    }
  }

  function init() {
    codeagentSetup.subscribe(() => paint());
    menuEl = document.getElementById('new-session-menu');
    if (!menuEl) return;
    const cardList = document.getElementById('new-session-model-cards');
    cardList?.addEventListener('click', event => pickModelCard(event.target.closest?.('.session-model-card')));
    cardList?.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
      const cards = [...cardList.querySelectorAll('.session-model-card')];
      const at = cards.indexOf(document.activeElement);
      if (at < 0) return;
      event.preventDefault();
      event.stopPropagation();
      const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
      pickModelCard(cards[(at + step + cards.length) % cards.length]);
    });
    // 「刷新模型列表」：让本机反代马上去 CodeAgent 重取模型目录，再按新目录重画模型卡（2026-11-20 定：不定时刷，打开 Hub 取一次 + 手动）。
    document.getElementById('new-session-model-refresh')?.addEventListener('click', async event => {
      const button = event.currentTarget, msg = document.getElementById('new-session-model-refresh-msg');
      const kind = selectedKind, before = new Set(modelCards.companyModels(companyProvider[kind]).map(m => m.id));
      button.disabled = true; button.textContent = '正在从 CodeAgent 获取…'; if (msg) msg.textContent = '';
      let text;
      try {
        const r = await ipcRenderer.invoke('company-proxy:refresh-models');
        if (!r?.ok) text = `没刷新成功：${r?.error || '没取到模型目录'}，先用原来的清单`;
        else {
          const reads = launchReads();
          await Promise.all(Object.keys(companyProvider).filter(companyApiKind).map(k => loadCompanyApiCatalog(k, reads)));
          const now = modelCards.companyModels(companyProvider[kind]), added = now.filter(m => !before.has(m.id)).map(m => m.label || m.id);
          text = `已从 CodeAgent 取到 ${now.length} 个模型${added.length ? '，新增 ' + added.join('、') : '，和原来一样'}${r.catalog?.lastError ? '（有的号没取到，沿用它上次的清单）' : ''}`;
        }
      } catch (error) { text = `没刷新成功：${error.message}`; }
      button.disabled = false; button.textContent = '刷新模型列表';
      if (msg) { msg.textContent = text; msg.title = text; }
      paint();
    });
    if (companyApi.isCompany()) {
      ipcRenderer.on('company-proxy:status', (_event, status) => {
        const shown = () => { const { state, text, tip } = selectedModelView(); return [state, text, tip].join('\n'); };
        const open = menuEl && menuEl.style.display !== 'none' && companyApiKind(selectedKind), before = open ? shown() : '';
        const needed = open && dshNeedsConnection();
        companyProxyStatus = status || null;
        appliedCompanyRevision = ++companyReadRevision; // 推送比在途的读取新，晚到的旧状态不再盖回来
        if (!open) return;
        if (needed !== dshNeedsConnection()) { paint(); return; }
        paintModelCards(); paintCompanyAccount();
        // 选中模型的可用状态变了（例如刚选好所在区域）：启动窗口的状态行跟着刷新。
        if (shown() !== before) { try { window.dispatchEvent(new CustomEvent('launch-center:painted')); } catch { /* 仅影响 F1 同步 */ } }
      });
    }
    ipcRenderer.on('company-api:changed', () => {
      void loadHubDefaultModels({ refreshAccount: true }).then(() => loadPrimaryModelCatalogs()).then(paint).catch(error => setError(error.message, { quiet: true }));
    });
    ipcRenderer.on('model-pool:default-model-changed', (_event, payload) => {
      if (payload && payload.defaultModels && typeof payload.defaultModels === 'object') {
        hubDefaultModels = { ...payload.defaultModels };
        if (menuEl && menuEl.style.display !== 'none') paint();
      } else {
        void loadHubDefaultModels().then(() => { if (menuEl && menuEl.style.display !== 'none') paint(); }).catch(() => {});
      }
    });
    // 启动中心开着时去设置里改了默认工作目录：底栏立即换成新目录，不继续显示旧的（C 盘）位置（RSI r1-a / #3251）。
    // 主进程保存后广播 workspace-root-changed；同窗口里的保存另有 hub-config-saved，两路都接，重复刷新无副作用。
    const refreshRootFooter = (nextRoot) => {
      if (typeof nextRoot === 'string') {
        configuredDefaultRoot = nextRoot.trim();
        configuredDefaultRootLoaded = true;
        require('./launch-last-workspace').onDefaultRootChanged(localStorage, configuredDefaultRoot);
        if (menuEl && menuEl.style.display !== 'none' && workspaceMode !== 'scratch') {
          workspaceMode = 'default';
          existingWorkspace = null;
        }
      }
      if (!menuEl || menuEl.style.display === 'none') return;
      void loadRecent().then(paint).catch(() => {});
    };
    ipcRenderer.on('workspace-root-changed', (_event, form) => {
      refreshRootFooter(typeof form?.defaultWorkspaceRoot === 'string' ? form.defaultWorkspaceRoot : undefined);
    });
    document.addEventListener('hub-config-saved', event => {
      const detail = event && event.detail;
      if (detail && typeof detail === 'object' && ('defaultWorkspaceRoot' in detail || 'workFileRoot' in detail)) {
        refreshRootFooter('defaultWorkspaceRoot' in detail ? String(detail.defaultWorkspaceRoot || '') : undefined);
      }
    });
    // 装了 CodeAgent 的电脑（公司内网）：把它排到会话类型第一位，默认选中它（见 renderer/codeagent-preference.js）。
    void require('./codeagent-preference').refresh(ipcRenderer).then(installed => {
      if (!installed || (window.LaunchF1 && menuEl.style.display !== 'none')) return; // 窗口已开着（新布局自己排行序）：不在用户眼前换行
      const grid = menuEl.querySelector('.session-kind-grid');
      const button = grid && grid.querySelector('.new-session-option[data-kind="codeagent"]');
      if (grid && button && grid.firstElementChild !== button) grid.insertBefore(button, grid.firstElementChild);
    });

    document.getElementById('new-session-account')?.addEventListener('change', async event => {
      if (accountSaving) return;
      const profileId=event.target.value;
      const accountKind=selectedKind;
      if (accountKind === 'claude') claudeAccountTouched=true;
      accountSaving=true;pendingAccountId=profileId;configReadRevision++;accountNotice='';setError('');paint();
      try {
        if (!(accountKind === 'gemini' ? antigravityAccounts : accountKind === 'claude' ? claudeAccounts : codexAccounts).some(p => p.id === profileId)) throw new Error('所选账号不可用，请重新选择');
        const result=await ipcRenderer.invoke(accountKind === 'gemini' ? 'antigravity:set-launch-account' : accountKind === 'claude' ? 'claude:set-launch-account' : 'codex:set-global-account',{profileId,scope:'launch'});
        if (!result?.ok) throw new Error(result?.error || '切换用量账号失败');
        if (accountKind === 'claude') claudeAccountId=result.profileId;
        else if(accountKind==='gemini') {antigravityAccountId=result.profileId;setRuntimeModelOptions('gemini',[]);}
        else codexAccountId=result.profileId;
        accountNotice='已与账号页同步；已打开的会话保持原账号。';
      } catch(error) { setError(error.message); }
      finally {
        try {
          // The broadcast can arrive while this selector is saving. Read back
          // the canonical value, including another selector's later change.
          await loadHubDefaultModels({refreshAccount:true});
          if (accountKind === 'codex') {
            codexTuningCatalog=null;
            await loadCodexTuningCatalog({force:true});
          }
          if(accountKind==='gemini')await loadModelCatalog('gemini');
        } catch(error) { setError(error.message); }
        accountSaving=false;pendingAccountId='';paint();
      }
    });
    ipcRenderer.on('codex-global-account-changed',()=>{
      // A second selector can finish while this one is still loading models.
      // Never discard that newer account notification.
      void loadHubDefaultModels({refreshAccount:true}).then(()=>loadCodexTuningCatalog()).then(paint).catch(error=>setError(error.message,{quiet:true}));
    });
    ipcRenderer.on('claude-launch-account-changed',()=>{
      void loadHubDefaultModels({refreshAccount:true}).then(paint).catch(error=>setError(error.message,{quiet:true}));
    });
    ipcRenderer.on('antigravity-launch-account-changed',()=>{
      void loadHubDefaultModels({refreshAccount:true}).then(()=>loadModelCatalog('gemini')).then(paint).catch(error=>setError(error.message,{quiet:true}));
    });
    // 号池或个人账号登录完成、模型权限获取完：启动中心开着且选的是 CodeAgent 时重新取账号状态和模型（2026-10-19 审核）
    ipcRenderer.on('codeagent-pool:changed', (_event, change) => {
      if (!menuEl || menuEl.style.display === 'none' || (change && change.probing)) return;
      if (selectedKind === 'codeagent') { void loadModelCatalog('codeagent').then(paint).catch(() => {}); return; }
      // 公司模型的账号下拉：号登录完成、暂停或恢复后跟着刷新。
      if (companyAccountShown()) void launchReads().pool().then(paint);
    });

    menuEl.querySelectorAll('.new-session-option').forEach(button => {
      button.addEventListener('click', () => {
        rememberTuning(selectedKind);
        if (!applyLaunchKind(button.dataset.kind)) applyLaunchKind('claude');
        // 记忆里的值先套上；模型清单是异步来的，清单到了且这期间没再手动改，再套一次（记住的模型这时才在清单里）。
        tuningTouchedByUser = false;
        applyTuningMemory(selectedKind);
        setError('');
        paint();
        prepareLaunchAuth();
        const kindNow = selectedKind, revision = modalRevision;
        void loadModelCatalog(kindNow).then(() => {
          if (revision !== modalRevision || kindNow !== selectedKind) return;
          if (kindNow === selectedKind && !tuningTouchedByUser && tuningMemory.has(kindNow)) applyTuningMemory(kindNow);
          paint();
        }).catch(() => {
          if (revision === modalRevision && kindNow === selectedKind && menuEl.style.display !== 'none') showCatalogReadError();
        });
      });
    });
    menuEl.querySelectorAll('.session-workspace-choice').forEach(button => {
      button.addEventListener('click', () => {
        const requested = button.dataset.workspaceMode;
        workspaceMode = requested === 'existing' || requested === 'scratch' ? requested : 'default';
        workspaceTouchedByUser = true;
        setError('');
        paint();
        // No auto-opening the OS dialog: the recent list is shown first and
        // "浏览文件夹…" is the explicit fallback.
        if (workspaceMode === 'existing') {
          void loadRecent().then(paint);
          void loadPreparedProjects();
        }
      });
    });
    document.getElementById('new-session-pi-install')?.addEventListener('click', () => { void installPiFromLaunch(); });
    document.getElementById('new-session-hubroute-retry')?.addEventListener('click', () => { void restartHubRouteProxy(); });
    document.getElementById('new-session-opencode-install')?.addEventListener('click', () => { void installOpencodeFromLaunch(); });
    document.getElementById('new-session-hermes-install')?.addEventListener('click', () => { void installHermesFromLaunch(); });
    document.getElementById('new-session-kimi-install')?.addEventListener('click', () => { void installKimiFromLaunch(); });
    document.getElementById('new-session-qwen-install')?.addEventListener('click', () => { void installQwenFromLaunch(); });
    document.getElementById('new-session-glm-install')?.addEventListener('click', () => { void installZcodeFromLaunch(); });
    document.getElementById('new-session-deepseek-route')?.addEventListener('change', event => {
      setError('');
      void saveDeepseekRoute(event.target.value).then(paint);
      paint();
    });
    document.getElementById('new-session-codeagent-pool')?.addEventListener('change', event => {
      if (event.target.value === 'manage-accounts') { paint(); window.__codeagentAccountsOpen?.(); return; }
      codeagentPoolPick = event.target.value;
      try { localStorage.setItem(CODEAGENT_POOL_PICK_KEY, codeagentPoolPick); } catch { /* 隐私模式 */ }
      // 换了号：模型回到这个号的默认（上一个号点选的模型这个号未必有权限）
      modelTouchedByUser = false; codeagentDefaultModel = ''; codeagentFollowCli = false; codeagentUnavailableNote = ''; selectedCodeagentRoute = {};
      setError('');
      paint();
      void loadModelCatalog('codeagent').then(paint);
    });
    document.getElementById('new-session-company-account')?.addEventListener('change', event => {
      if (event.target.value === 'manage-accounts') { paint(); window.__codeagentAccountsOpen?.(); return; }
      if (companyPick[selectedKind]?.once) { paintCompanyAccount(); return; }
      if (companyPick[selectedKind]?.personalOnly) delete companyPick[selectedKind].personalOnly;
      companyProxyChoice = companyProxyAccountView.choiceFromSelect(event.target.value);
      try { localStorage.setItem(companyProxyAccountView.STORAGE_KEY, companyProxyChoice); } catch { /* 隐私模式 */ }
      setError('');
      paint();
    });
    document.getElementById('new-session-codeagent-account')?.addEventListener('change', event => {
      if (event.target.value === 'manage-accounts') { paint(); window.__codeagentAccountsOpen?.(); return; }
      if (companyAccounts) {
        const choice = accountChoiceSelection(event.target.value);
        codeagentAccount = choice.mode;
        if (choice.mode === 'pool-manual') codeagentPoolPick = choice.pick;
      } else codeagentAccount = ['pool', 'pool-manual'].includes(event.target.value) ? event.target.value : 'personal';
      try { localStorage.setItem(CODEAGENT_ACCOUNT_KEY, codeagentAccount); localStorage.setItem(CODEAGENT_POOL_PICK_KEY, codeagentPoolPick); } catch { /* 隐私模式 */ }
      modelTouchedByUser = false; codeagentDefaultModel = ''; codeagentFollowCli = false; codeagentUnavailableNote = ''; selectedCodeagentRoute = {};
      setError('');
      paint();
      // 每个号能用的模型不同：换账号后按新账号重新取模型菜单。
      void loadModelCatalog('codeagent').then(paint);
    });
    const modelSelect = document.getElementById('new-session-model');
    document.getElementById('new-session-project-refresh')?.addEventListener('click', loadPreparedProjects);
    if (modelSelect) {
      modelSelect.addEventListener('change', () => {
        // 「暂不可用」一组：不切换，原地说明原因，下拉回到原来的选择。
        if (selectedKind === 'codeagent' && modelSelect.value.startsWith(UNAVAILABLE_PREFIX)) {
          const id = modelSelect.value.slice(UNAVAILABLE_PREFIX.length);
          const row = codeagentUnavailableOptions.find(option => option.id === id);
          codeagentUnavailableNote = `${row ? row.label : id} 暂时用不了：${row?.unavailableReason || '这个号暂时用不了它'}。`;
          modelSelect.dataset.builtFor = '';
          paint();
          return;
        }
        codeagentUnavailableNote = '';
        const choice = selectedKind === 'codeagent' ? modelChoice.decodeChoice(modelSelect.value) : { id: modelSelect.value };
        selectedModel = choice.id;
        selectedCodeagentRoute = modelChoice.routeFields(choice);
        modelTouchedByUser = selectedKind !== 'codeagent' || !!selectedModel;
        if (selectedKind === 'codeagent') codeagentFollowCli = !selectedModel;
        tuningTouchedByUser = true;
        paint();
      });
    }
    const defaultModelButton = document.getElementById('new-session-model-default');
    if (defaultModelButton) {
      defaultModelButton.addEventListener('click', async event => {
        event.preventDefault();
        event.stopPropagation();
        if (defaultModelButton.disabled) return;
        const kind = selectedKind;
        const selection = currentLaunchSelection();
        defaultsSaving = true;
        configReadRevision++;
        paintDefaultModelButton();
        if (defaultModelButton.dataset.action === 'clear-codeagent') {
          try {
            const result = await ipcRenderer.invoke('session:set-default-model', { kind: 'codeagent', model: '' });
            if (!result || !result.ok) throw new Error((result && result.error) || '保存失败');
            hubDefaultModels = result.defaultModels || {};
            configReadRevision++;
            lastTuning.forget(localStorage, 'codeagent');
            tuningMemory.delete('codeagent');
            if (selectedKind === 'codeagent') tuningTouchedByUser = false;
            setError('');
          } catch (error) {
            setError(`改回跟随 CodeAgent 失败：${error && error.message ? error.message : error}`);
          }
          defaultsSaving = false;
          paint();
          return;
        }
        try {
          const result = await ipcRenderer.invoke('session:set-launch-defaults', {
            kind,
            selection,
            // 把下拉里真正能选的清单一并带上：ACP 那几个 kind 会有用户自配的
            // 模型，main 侧的静态清单认不出来。
            available: modelOptionsFor(kind).map(option => option.id),
          });
          if (!result || !result.ok) throw new Error((result && result.error) || '保存失败');
          hubDefaultModels = result.defaultModels || {};
          hubLaunchDefaults = readLaunchDefaults(result);
          configReadRevision++;
          // 设成默认后就以默认为准，清掉这个类型的「上次选择」记录（值相同，免得以后改默认被旧记录盖住）。
          lastTuning.forget(localStorage, kind);
          tuningMemory.delete(kind);
          if (kind === selectedKind) tuningTouchedByUser = false;
          setError('');
        } catch (error) {
          setError(`设为默认失败：${error && error.message ? error.message : error}`);
        }
        defaultsSaving = false;
        paint();
      });
    }
    const effortSelect = document.getElementById('new-session-effort');
    if (effortSelect) {
      effortSelect.addEventListener('change', () => {
        tuningTouchedByUser = true;
        effortTouchedByUser = true;
        selectedEffort = effortSelect.value;
        paint();
      });
    }
    const mcpSelect = document.getElementById('new-session-mcp');
    if (mcpSelect) {
      mcpSelect.addEventListener('change', () => {
        tuningTouchedByUser = true;
        selectedMcpProfile = MCP_PROFILE_LABELS[mcpSelect.value] ? mcpSelect.value : defaultMcpFor(selectedKind);
        paint();
      });
    }
    const fastCheckbox = document.getElementById('new-session-fast');
    if (fastCheckbox) {
      fastCheckbox.addEventListener('change', () => {
        tuningTouchedByUser = true;
        selectedFastMode = !!fastCheckbox.checked;
        paint();
      });
    }
    document.addEventListener('change', event => {
      if (event.target.id === 'new-session-lead') paint();
    });
    const runModeSelect = document.getElementById('new-session-run-mode');
    if (runModeSelect) {
      runModeSelect.addEventListener('change', async () => {
        if (structuredRunEligible()) {
          const family = STRUCTURED_KIND_FAMILY[selectedKind];
          const before = structuredSwitches[family] === true;
          const enabled = runModeSelect.value === 'serve';
          structuredSwitches = { ...structuredSwitches, [family]: enabled };
          structuredSaving = true;
          paint();
          const saved = await ipcRenderer.invoke('session:set-structured-primary', { family, enabled }).catch(error => ({ ok: false, error: error.message }));
          structuredSaving = false;
          if (saved?.ok && saved.structuredPrimaryByKind && typeof saved.structuredPrimaryByKind === 'object') structuredSwitches = { ...saved.structuredPrimaryByKind };
          else if (!saved?.ok) { structuredSwitches = { ...structuredSwitches, [family]: before }; setError(`保存运行方式失败：${saved?.error || '未知错误'}`); }
          if (saved?.ok && family === 'claude' && selectedKind === 'claude' && enabled) prepareLaunchAuth();
          paint();
          return;
        }
        if (cardRunEligible()) {
          const kind = selectedKind;
          const before = cardRunModes[kind] || 'pty';
          cardRunModes = { ...cardRunModes, [kind]: runModeSelect.value === 'serve' ? 'card' : 'pty' };
          paint();
          const saved = await ipcRenderer.invoke('session:set-card-run-mode', { kind, mode: cardRunModes[kind] }).catch(error => ({ ok: false, error: error.message }));
          if (!saved?.ok) { cardRunModes = { ...cardRunModes, [kind]: before }; setError(`保存运行方式失败：${saved?.error || '未知错误'}`); paint(); }
          else if (kind === 'claude' && selectedKind === kind) prepareLaunchAuth();
          return;
        }
        const previous = codeagentRunMode;
        const previousExplicit = codeagentRunModeExplicit;
        const previousOnce = codeagentCardOnce;
        const previousLoaded = codeagentRunModeLoaded;
        codeagentCardOnce = false;
        codeagentRunModeSaving = true;
        codeagentRunModeExplicit = true;
        codeagentRunMode = runModeSelect.value === 'serve' ? 'serve' : 'pty';
        codeagentRunModeLoaded = true;
        paint();
        const result = await ipcRenderer.invoke('session:set-codeagent-run-mode', { mode: codeagentRunMode }).catch(error => ({ ok: false, error: error.message }));
        codeagentRunModeSaving = false;
        if (!result?.ok) {
          codeagentRunMode = previous;
          codeagentRunModeExplicit = previousExplicit;
          codeagentCardOnce = previousOnce;
          codeagentRunModeLoaded = previousLoaded;
          setError(`保存运行方式失败：${result?.error || '未知错误'}`);
        } else {
          codeagentCardSelectedThisTime = codeagentRunMode === 'serve';
        }
        paint();
      });
    }
    const permissionSelect = document.getElementById('new-session-permission');
    if (permissionSelect) {
      permissionSelect.addEventListener('change', async () => {
        const kind = selectedKind;
        const value = permissionModes.normalize(kind, permissionSelect.value);
        if (!value) { paint(); return; }
        // 选「完全放开」：第一次清楚提示风险、确认一次，记住后不再弹（老用户升级时已记为确认过）。
        if (value === permissionModes.DEFAULT_MODE && !lastPermission.bypassAcknowledged(localStorage)) {
          paint();
          const ok = await require('./ui-feedback').confirmHubAction(`${permissionModes.BYPASS_RISK}\n\n确认后这台电脑上不再提示；随时可以改回「编辑前确认」。`,
            { document, title: '改成「完全放行」？', acceptLabel: '我知道风险，改成完全放行', danger: true });
          if (!ok || kind !== selectedKind) { paint(); return; }
          lastPermission.acknowledgeBypass(localStorage);
        }
        permissionPick[kind] = value;
        paint();
      });
    }
    const guardInput = document.getElementById('new-session-workspace-guard-input');
    if (guardInput) guardInput.addEventListener('change', () => { guardPick = guardInput.checked; paint(); });
    const permissionReset = document.getElementById('new-session-permission-reset');
    if (permissionReset) {
      permissionReset.addEventListener('click', () => {
        lastPermission.forget(localStorage, selectedKind);
        adoptPermissionDefault(selectedKind);
        paint();
      });
    }
    const permissionMakeDefault = document.getElementById('new-session-permission-setdefault');
    if (permissionMakeDefault) {
      permissionMakeDefault.addEventListener('click', () => {
        lastPermission.setDefault(localStorage, selectedKind, currentPermissionMode());
        adoptPermissionDefault(selectedKind);
        paint();
      });
    }
    const codexTierSelect = document.getElementById('new-session-codex-tier');
    if (codexTierSelect) {
      codexTierSelect.addEventListener('change', () => {
        tuningTouchedByUser = true;
        selectedCodexTier = codexTierSelect.value || 'inherit';
        paint();
      });
    }
    const pick = document.getElementById('new-session-pick-path');
    if (pick) pick.addEventListener('click', () => void chooseExistingPath());
    document.getElementById('new-session-root-edit')?.addEventListener('click', () => void editDefaultRoot());
    document.getElementById('new-session-root-create')?.addEventListener('click', () => void recreateDefaultRoot());
    const submit = document.getElementById('new-session-submit');
    if (submit) submit.addEventListener('click', () => void submitNewSession());
    for (const id of ['new-session-close', 'new-session-cancel']) {
      const button = document.getElementById(id);
      if (button) button.addEventListener('click', closeNewSessionModal);
    }
    paint();
    // 默认模型要在这里就拉起来：群聊成员走 resolveSessionTuning，不经过新建
    // 会话面板，等到面板打开才加载的话成员会一律回落出厂默认。
    void loadHubDefaultModels().then(paint).catch(() => {});
    // 预热工作区信息：workspaceTierLabel() 要靠 flatWorkRoot 才能把工作根显示成
    // 「工作根」而不是「组织根·不可用」，而侧边栏 / 会话 header 的 chip 可能在
    // 启动中心第一次打开之前就调用它。不预热就会先闪一次错误标签。
    void loadRecent().then(paint).catch(() => {});
  }

  // 群聊成员（建群 / 加成员）用 Claude Code、Codex、DSH 时，和启动中心点模型卡一样：选的来源和保存的不同就先写回设置
  // （公司模型反代随之启动），下次打开默认就是它。
  async function prepareCompanyMembers(slots) {
    if (!companyApi.isCompany()) return;
    for (const request of modelCards.memberSaveRequests(slots, companyProvider)) {
      const saved = await ipcRenderer.invoke('company-api:save', request);
      if (!saved || !saved.ok) throw new Error((saved && saved.error) || '模型来源保存失败');
      delete companyPick[request.kind];
      await loadCompanyApiCatalog(request.kind);
    }
  }

  // ── 群聊成员「详细配置」（2026-12-06）────────────────────────────────────────
  // 与启动中心同一份选项来源：模型那一组走 resolveSessionTuning；权限模式、运行方式、账号走启动中心同样的表与状态
  // （permissionModes.optionsFor、workspaceGuard、codeagentPool、companyProxyAccountView、各家订阅账号）。
  // 只读不写：不改启动中心的本次选择（selectedKind、permissionPick、codeagentAccount 等），也不碰启动中心的 DOM。
  // 每个空值（''）都表示「不指定，按群聊成员原来的默认」：用户什么都不选时，成员创建参数与改版前一致。
  // scope：'spec' = 成员规格的顶层字段（模型、思考强度…，建群时已在传）；'detail' = 新增的详细配置，存进 spec.detail。
  const MEMBER_FIELD_GROUPS = Object.freeze([['model', '模型与思考'], ['run', '运行与权限'], ['account', '账号']]);
  function memberSelectOptions(entries, extra = {}) {
    return (entries || []).map(entry => Array.isArray(entry)
      ? { value: String(entry[0]), label: String(entry[1] ?? entry[0]), ...(extra[entry[0]] || {}) }
      : { value: String(entry.value), label: String(entry.label ?? entry.value), ...(entry.disabled ? { disabled: true } : {}), ...(entry.title ? { title: entry.title } : {}) });
  }
  function memberAccountLabel(p) {
    return p.email ? `${p.email}（${p.label || p.id}）` : `${p.label || p.id} · 账号未确认`;
  }
  // 群聊 DSH 成员能不能走卡片的线路（与 core/card-run-mode.js routeAllowed 及群聊放行的自有接口一致）。
  // 返回可走卡片的线路（'proxy' / 'gateway' / 'api'），不能走卡片返回 ''。
  function groupChatDshCardRoute(spec = {}) {
    if (!companyApiKind('deepseek-acp') || spec.sessionLine?.cliApiProfileId) return '';
    if (/^[a-z0-9_]{1,24}$/.test(String(spec.companyGatewayId || '')) || spec.sessionLine?.companyUpstream === 'gateway') return 'gateway';
    const line = spec.sessionLine?.companyRoute || companyApiBackend['deepseek-acp'] || 'local';
    return line === 'proxy' || line === 'api' ? line : '';
  }
  function memberLaunchFields(kind, selection = {}) {
    const { MISSING_VALUE } = require('./member-detail-modal');
    const spec = selection || {};
    const detail = spec.detail && typeof spec.detail === 'object' ? spec.detail : {};
    const tuning = resolveSessionTuning(kind, spec.followDefault ? undefined : spec.model, spec);
    const fields = [];
    const add = field => fields.push(field);
    // 模型与思考
    // 编辑已有成员（spec.sessionLine = 会话实际线路）：只列它当前线路、同一 API 源里的模型，换源要移除后重新添加。
    const { rawModels, wantGateway, currentModel } = resolveGroupMemberModelOption(tuning.modelOptions, tuning.model, spec);
    const modelValue = option => (option.route === 'gateway' ? modelCards.gatewayCardId(option.gatewayId || 'default', option.id) : option.id);
    const modelOptions = rawModels.map(option => ({ value: modelValue(option), label: option.label || option.id }));
    // 原来选的模型、API 源或 API 账号已不在清单里：顶上放一个选不回去的占位项并停在它上面。
    // 悄悄显示成第一项的话，用户想换成第一项时会被当成「没有改动」，旧的编号也清不掉。
    const chosen = spec.followDefault ? '' : String(spec.model || '');
    const onSource = option => !wantGateway || (option.route === 'gateway' && (option.gatewayId || 'default') === wantGateway);
    const savedProfile = typeof detail.cliApiProfileId === 'string' ? detail.cliApiProfileId : '';
    const apiProfiles = companyProvider[kind]?.apiProfiles || [];
    const profileGone = !!(savedProfile && companyApiKind(kind) && companyProvider[kind] && !apiProfiles.some(p => p.id === savedProfile));
    const missing = !modelOptions.length ? '' : profileGone && !spec.sessionLine ? '上次用的 API 账号已删除'
      : wantGateway && companyProvider[kind] && !rawModels.some(onSource) ? '上次用的 API 来源已停用或删除'
      : chosen && !rawModels.some(option => option.id === chosen && onSource(option)) ? `${chosen} · 不在当前清单里` : '';
    if (missing) modelOptions.unshift({ value: MISSING_VALUE, label: missing, disabled: true });
    add({ key: 'model', scope: 'spec', group: 'model', type: 'select', label: '模型',
      options: modelOptions.length ? modelOptions : [{ value: '', label: '沿用 CLI 当前模型' }],
      value: missing ? MISSING_VALUE : currentModel ? modelValue(currentModel) : '' });
    // 群聊 CodeAgent 成员的运行方式：显式选的为准，否则跟随成员开关（runtime.memberRunMode，默认卡片）；开关关成 pty 时一律终端。
    // 编辑已有成员：以会话实际的运行方式为准（退回终端、开关翻过的都按实际）。
    const actualRun = spec.sessionLine?.codeagentRunMode;
    const memberRun = kind !== 'codeagent' ? '' : actualRun ? (actualRun === 'serve' ? 'serve' : 'pty')
      : memberRunMode === 'pty' ? 'pty' : detail.codeagentRunMode === 'pty' ? 'pty' : 'serve';
    // CodeAgent 卡片方式在设置里关了思考强度（codeagentCardEffort=false）时不给选，与启动中心一致。
    const codeagentCardRun = memberRun === 'serve';
    if (EFFORT_PICKER) {
      if (tuning.effortVisible && !(codeagentCardRun && !codeagentCardEffort)) add({ key: 'effort', scope: 'spec', group: 'model', type: 'select', label: '思考强度',
        title: EFFORT_LABEL_BY_KIND[kind] || '思考强度', options: memberSelectOptions(tuning.effortOptions), value: tuning.effort });
    } else {
      // 公司版（launchEffort:false）：仅群聊成员三处在思考强度能传到模型的线路上开放；传不到的线路在同一位置显示一行说明（#2990）。
      const effortRoute = groupMemberEffortRoute(kind, { spec, model: currentModel ? currentModel.id : tuning.model, currentModel, codeagentCardRun });
      if (effortRoute.applicable && effortRoute.supported) {
        // 未手动选过思考强度的成员（effortExplicit !== true）始终按默认档显示，避免把升级前残留的旧字段显示成生效值。
        const wanted = effortPickerFor(kind) || spec.effortExplicit === true ? spec.effort : tuning.effort;
        const value = effortRoute.options.some(([v]) => v === wanted)
          ? wanted
          : (effortRoute.options.some(([v]) => v === tuning.effort) ? tuning.effort : (effortRoute.options[0]?.[0] || ''));
        add({ key: 'effort', scope: 'spec', group: 'model', type: 'select', label: '思考强度',
          title: EFFORT_LABEL_BY_KIND[kind] || '思考强度', options: memberSelectOptions(effortRoute.options), value });
      } else if (effortRoute.applicable) {
        add({ key: 'effort', scope: 'spec', group: 'model', type: 'note', label: '思考强度',
          title: EFFORT_LABEL_BY_KIND[kind] || '思考强度', text: effortRoute.note });
      }
    }
    if (tuning.showMcp) add({ key: 'mcpProfile', scope: 'spec', group: 'model', type: 'select', label: 'MCP 工具',
      options: memberSelectOptions(tuning.mcpOptions), value: tuning.mcpProfile });
    if (tuning.showFast) add({ key: 'fastMode', scope: 'spec', group: 'model', type: 'check', label: '快速模式',
      checkLabel: '启用 Fast', value: !!tuning.fastMode, hint: '更快出字，但交互式会话可能不落记录；卡片收不到回复时可关掉。' });
    if (tuning.showCodexTier) add({ key: 'codexSpeedTier', scope: 'spec', group: 'model', type: 'select', label: '速度通道',
      options: memberSelectOptions(tuning.codexTierOptions), value: tuning.codexSpeedTier });
    if (DEEPSEEK_ROUTE_KINDS.has(kind) && !companyApiKind(kind)) {
      add({ key: 'deepseekRoute', scope: 'spec', group: 'model', type: 'select', label: 'DeepSeek 接入',
        options: deepseekProfile.ROUTE_IDS.map(id => {
          const st = deepseekRouteStatus(id);
          return { value: id, label: deepseekProfile.ROUTES[id].label + (st.available ? (id === deepseekProfile.DEFAULT_ROUTE ? ' · 默认' : '') : ' · 不可用'),
            ...(st.available ? {} : { disabled: true, title: st.reason || '' }) };
        }), value: tuning.deepseekRoute });
    }
    // 运行与权限
    // Codex 群成员（原生 Codex）的权限档本期不开放：审批界面要到 Codex 适配阶段才有，置灰并说明，不显示成已生效。
    if (kind === 'codex') {
      add({ key: 'permissionMode', scope: 'detail', group: 'run', type: 'select', label: '权限模式', disabled: true,
        options: [{ value: '', label: `群聊默认 · ${permissionModes.MODES[permissionModes.DEFAULT_MODE].label}` }], value: '',
        hint: 'Codex 群成员的权限模式在 Codex 适配阶段开放，现在按完全放行运行。' });
    } else if (permissionModes.supportsSwitch(kind)) {
      const chosen = permissionModes.normalize(kind, detail.permissionMode) || '';
      // E7（2026-12-11）：群聊不再有只读的讨论群，成员一律全部权限；旧讨论群成员的只读标记在启动时摘掉（core/session-manager.js）。
      const defaultLabel = codeagentCardRun ? '群聊默认 · 全部权限'
        : `群聊默认 · ${permissionModes.MODES[permissionModes.DEFAULT_MODE].label}`;
      add({ key: 'permissionMode', scope: 'detail', group: 'run', type: 'select', label: '权限模式',
        options: [{ value: '', label: defaultLabel },
          // 群聊 ZCode 成员是终端（ZCode 终端会话类）：终端进不去的「只读」灰掉、悬停看原因。
          ...permissionModes.optionsFor(kind, { userDefault: permissionModes.DEFAULT_MODE, terminal: ZCODE_ON && kind === 'glm' }).map(option => ({ value: option.id,
            label: option.label, title: option.desc, ...(option.supported ? {} : { disabled: true }) }))],
        value: codeagentCardRun ? '' : chosen,
        // CodeAgent 卡片成员（每成员一个专用 serve）由成员守卫在进程内作答，不看权限档、不弹审批。
        ...(codeagentCardRun ? { disabled: true } : {}),
        hint: codeagentCardRun
          ? '卡片模式的 CodeAgent 成员由成员守卫自动作答，不按权限档弹「去批准」；群聊成员全部权限，可以改文件、跑命令，红线和公司外发仍被拦截。要按权限档确认，把运行方式改成终端模式。'
          : chosen && chosen !== permissionModes.DEFAULT_MODE
            ? permissionModes.describe(kind, chosen) + ' 需要确认时成员停在「等待输入」：卡片方式在群聊卡片上点「去批准」，终端方式要打开该成员的后台终端选择。'
            : `群聊成员默认完全放行：${permissionModes.BYPASS_RISK}` });
    }
    // E7（2026-12-11）：原「讨论群权限」开关随讨论群一起取消（群聊成员一律可写）。
    if (workspaceGuard.supports(kind)) add({ key: 'workspaceGuard', scope: 'detail', group: 'run', type: 'check', label: '工作目录',
      checkLabel: '只允许 AI 改工作目录内的文件', value: detail.workspaceGuard === true,
      hint: kind === 'codeagent' ? (codeagentCardRun ? '卡片模式下由成员守卫拦截工作目录外的改动。' : '终端模式下由 Hub 的工具守卫拦截工作目录外的改动。') : '' });
    if (kind === 'codeagent') {
      const off = memberRunMode === 'pty';
      add({ key: 'codeagentRunMode', scope: 'detail', group: 'run', type: 'select', label: '运行方式',
        options: [{ value: '', label: `跟随设置（当前：${off ? '终端模式（PTY）' : '卡片模式'}）` },
          { value: 'serve', label: '卡片模式', ...(off ? { disabled: true, title: '设置里把群聊成员运行方式关成了终端模式，成员一律走终端。' } : {}) },
          { value: 'pty', label: '终端模式（PTY）' }],
        value: ['serve', 'pty'].includes(detail.codeagentRunMode) && !(off && detail.codeagentRunMode === 'serve') ? detail.codeagentRunMode : '',
        ...(off ? { hint: '设置里把群聊成员运行方式关成了终端模式，成员一律走终端。' } : {}) });
    }
    // 群聊 DSH 留在卡片试点（方案 A）：按群聊 DSH 实际放行的线路判断（core/card-run-mode.js routeAllowed 同口径），
    // 不看启动中心的结构化开关：公司模型 / 网关（proxy）、点名 API 源、自有接口（api）都算；命名 API 账号不算。
    // 默认落在非默认命名源的模型：保存时会点名该源（member-detail-modal applyFieldValues），线路判断按点名后的算。
    const impliedGateway = !wantGateway && currentModel?.route === 'gateway' && currentModel.gatewayId && currentModel.gatewayId !== 'default' ? currentModel.gatewayId : '';
    const dshRoute = kind === 'deepseek-acp' ? groupChatDshCardRoute(impliedGateway ? { ...spec, companyGatewayId: impliedGateway } : spec) : '';
    if (dshRoute) {
      // 成员运行方式关停（memberRunMode=pty）优先于群聊开关（core/card-run-mode.js groupChatMembersEnabled）。
      const stopped = memberRunMode === 'pty';
      const on = groupChatCardMembers.dsh && !stopped;
      // 自有接口没填接口地址：建卡片成员会直接报错（acp-profiles dshOwnRoute），不给选。
      const noBaseUrl = dshRoute === 'api' && !String(companyProvider['deepseek-acp']?.baseURL || '').trim();
      // 「跟随设置」的当前值与 core/card-run-mode.js groupChatCardDefault 一致：设置里显式写过就按写的，没写过跟随 DSH 结构化开关。
      const explicit = cardRunModesSet ? cardRunModesSet[kind] === true : cardRunModes[kind] != null;
      const followCard = explicit ? cardRunModes[kind] === 'card' : structuredSwitches.dsh !== false;
      const current = on && !noBaseUrl && followCard ? '卡片模式' : '终端模式（PTY）';
      add({ key: 'cardRunMode', scope: 'detail', group: 'run', type: 'select', label: '运行方式',
        options: [{ value: '', label: `跟随设置（当前：${current}）` }, { value: 'card', label: '卡片模式' }, { value: 'pty', label: '终端模式（PTY）' }],
        value: ['card', 'pty'].includes(detail.cardRunMode) ? detail.cardRunMode : '',
        ...(stopped ? { disabled: true, hint: '成员运行方式已在设置里关停（全部走终端），群聊 DSH 成员也走终端。' }
          : !on ? { disabled: true, hint: '群聊 DSH 卡片开关未打开，成员走终端。' }
          : noBaseUrl ? { disabled: true, hint: 'DSH 自有接口还没填接口地址：先到 Token 页「部门 API」点 DSH 的「设置」填写，再选卡片模式。' } : {}) });
    }
    // 账号
    if (kind === 'codeagent' && (companyAccounts || codeagentPool.usable > 0)) {
      const available = autoCandidateCount();
      const accounts = codeagentPool.accounts || [];
      add({ key: 'codeagentAccount', scope: 'detail', group: 'account', type: 'select', label: '账号',
        options: [
          { value: '', label: `个人账号 · ${accountOptionLabel(codeagentPool.personal || {}, { personal: true })}` },
          { value: 'pool', label: `自动挑号（${available} 个可用号，优先没有会话的号，个人账号最后用）`, ...(available ? {} : { disabled: true }) },
          ...accounts.map(a => ({ value: 'pool:' + a.id, label: accountOptionLabel(a), ...(accountState(a).usable ? {} : { disabled: true }) })),
        ],
        value: typeof detail.codeagentAccount === 'string' ? detail.codeagentAccount : '' });
    }
    // 只有走公司模型反代的来源才选号（部门 API 网关不选号，与启动中心 companyAccountShown 一致）。
    // 点名了 API 源的成员（R2，含默认源）走 API key，不选号池账号；编辑已有成员按它实际线路判断。
    const onGatewaySource = !!wantGateway || spec.sessionLine?.companyUpstream === 'gateway'
      || (rawModels.length > 0 && currentModel?.route === 'gateway');
    if (companyApiKind(kind) && !companyProxyStatus?.shared && companyApiBackend[kind] === 'proxy' && companyProvider[kind]?.upstream !== 'gateway' && !onGatewaySource) {
      const savedPick = typeof detail.companyProxyPick === 'string' && detail.companyProxyPick ? detail.companyProxyPick : 'auto';
      // 传入已选的号：号被删了也会画出「原账号不可用」占位，重开再保存不会悄悄丢掉。
      const view = companyProxyAccountView.describe({ pool: codeagentPool, model: tuning.model, choice: savedPick, escapeHtml, proxy: companyProxyStatus });
      const options = [...view.html.matchAll(/<option value="([^"]*)"([^>]*)>([^<]*)</g)]
        .filter(m => m[1] !== 'manage-accounts')
        .map(m => {
          const choice = companyProxyAccountView.choiceFromSelect(m[1].replace(/&amp;/g, '&'));
          return { value: choice === 'auto' ? '' : choice, label: m[3].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'"),
            ...(/\sdisabled/.test(m[2]) ? { disabled: true } : {}) };
        });
      add({ key: 'companyProxyPick', scope: 'detail', group: 'account', type: 'select', label: '账号', options,
        value: typeof detail.companyProxyPick === 'string' ? detail.companyProxyPick : '' });
    }
    if (companyApiKind(kind) && (apiProfiles.length || profileGone)) {
      add({ key: 'cliApiProfileId', scope: 'detail', group: 'account', type: 'select', label: 'API 账号',
        options: [...(profileGone ? [{ value: MISSING_VALUE, label: '上次用的账号已删除', disabled: true }] : []),
          { value: '', label: '按「连接管理」里保存的来源' }, ...apiProfiles.map(p => ({ value: p.id, label: p.label || p.name || p.id }))],
        value: profileGone ? MISSING_VALUE : savedProfile });
    }
    const subscription = (key, accounts) => add({ key, scope: 'detail', group: 'account', type: 'select', label: '用量账号',
      options: [{ value: '', label: '默认账号（和普通群聊成员一样）' }, ...accounts.map(p => ({ value: p.id, label: memberAccountLabel(p) }))],
      value: typeof detail[key] === 'string' && accounts.some(p => p.id === detail[key]) ? detail[key] : '' });
    if (kind === 'claude' && !companyApiKind(kind) && claudeBackend !== 'api' && claudeAccounts.length) subscription('claudeProfile', claudeAccounts);
    if (kind === 'codex' && !companyApiKind(kind) && codexBackend !== 'api' && codexAccounts.length) subscription('codexProfile', codexAccounts);
    if (kind === 'gemini' && antigravityAccounts.length) subscription('antigravityProfile', antigravityAccounts);
    return { kind, groups: MEMBER_FIELD_GROUPS.filter(([id]) => fields.some(field => field.group === id)).map(([id, label]) => ({ id, label })), fields };
  }
  // 打开详细配置前读一次该 AI 的模型目录与号池（与启动中心同一个读取函数）；读不到不挡打开，按已有数据画。
  async function loadMemberLaunchState(kind) {
    const reads = launchReads();
    await loadHubDefaultModels();
    await Promise.all([Promise.resolve(loadModelCatalog(kind, { reads })).catch(() => null), reads.pool()]);
  }

  window.WorkspaceController = {
    closeNewSessionModal,
    compactPath,
    createScratch,
    createDefaultWorkspace,
    createSession,
    openNewSessionModal,
    canUseCodeagentCardOnce,
    useCodeagentCardOnce: () => {
      if (!canUseCodeagentCardOnce()) return;
      codeagentCardOnce = true;
      remotePanel.setLocal();
      paint();
    },
    maybePromptMeetingArchive: meetingId => maybePromptArchive('meeting', meetingId),
    maybePromptSessionArchive: sessionId => maybePromptArchive('session', sessionId),
    // 归档建议：由 UI（workspace chip / 会话 header 的 📁 路径）主动查询并显示轻提示，
    // 点了才开框。两处都走 attachArchiveHint，别再各写一套。
    attachArchiveHint,
    getArchiveSuggestion: (scope, id) => archiveSuggestions.get(`${scope}:${id}`) || null,
    getArchiveWarnings: (scope, id) => (archiveWarnings.get(`${scope}:${id}`) || []).slice(),
    hasArchiveSuggestion: (scope, id) => archiveSuggestions.has(`${scope}:${id}`),
    openArchiveSuggestion: (scope, id) => {
      const context = archiveSuggestions.get(`${scope}:${id}`);
      if (!context) return false;
      openArchiveContext(context);
      return true;
    },
    dismissArchiveSuggestion: (scope, id) => archiveSuggestions.delete(`${scope}:${id}`),
    pickWorkspace,
    submitNewSession,
    // F1 布局（renderer/launch-f1.js）用：读当前配置、套回一条记录、出厂默认、设为默认、选模型卡。
    launchSnapshot,
    async importDshRoute(approved) {
      if (!dshNeedsConnection() || !dshImportAvailable) return { ok: false };
      const result = await ipcRenderer.invoke('company-api:dsh-import', approved);
      if (approved && result?.ok) {
        const kind = 'deepseek-acp';
        companyPick[kind] = { source: 'own', model: approved.model };
        dshImportAvailable = false;
        try { await loadModelCatalog(kind); paint(); }
        catch { return { ok: true, refreshFailed: true }; }
      }
      return result;
    },
    selectTaskMode,
    selectCodeagentTools,
    applyLaunchRecord,
    factoryLaunchRecord,
    harnessInstallState,
    installKimiFromLaunch,
    installQwenFromLaunch,
    installZcodeFromLaunch,
    saveLaunchDefaults,
    pickModelCardById,
    applyGatewayPick, applyPersonalModel, applySourcePick, restoreSourcePick,
    isSubmitting: () => submitting,
    isBusy: () => submitting || checkingCodeagent || memoryPreflighting || remoteSubmitChecking,
    // 运行方式、用量账号正在异步保存（保存期间「创建」按钮禁用）：快速启动套回上次配置后要等它们存完再点（launch-f1.js quickStart）。
    isSettling: () => accountSaving || codeagentRunModeSaving || structuredSaving,
    // F1 布局用：选了服务器时隐藏本机工作目录行、不报本机目录问题。
    codeagentRemoteSelected,
    // 弹窗当前会送给 create-session 的 opts。暴露出来让 E2E 能断言"到底传了什么"，
    // 而不是靠截图猜 —— fast/思考强度/MCP 的默认值一旦漂移就是静默降级。
    tuningOpts,
    // 群聊成员配置必须与新建 Session 共用动态 Codex 模型目录和默认值。
    resolveSessionTuning,
    buildSessionTuningOpts,
    // 群聊成员「详细配置」：与启动中心同一份选项（只读，不改启动中心的本次选择）。
    memberLaunchFields,
    loadMemberLaunchState,
    prepareCompanyMembers,
    memberSourceProblem: spec => (companyApiKind(spec?.kind) ? modelCards.sourceProblem(spec, companyProvider[spec.kind]) : ''),
    codexModelTuning,
    loadClaudeModelCatalog,
    loadCodexTuningCatalog,
    loadModelCatalog,
    loadPrimaryModelCatalogs,
    loadSessionDefaults: async () => {
      const defaults = await loadHubDefaultModels();
      return [defaults, await loadPrimaryModelCatalogs()];
    },
    // 建群弹窗与新建面板共用 DeepSeek 接入的记忆与可用性。
    deepseekRouteState: () => ({ route: deepseekRoute, routes: deepseekRoutes }),
    deepseekRouteStatus: route => deepseekRouteStatus(deepseekProfile.normalizeRoute(route) || deepseekRoute),
    saveDeepseekRoute,
    workspaceTierLabel,
  };

  init();
})();
