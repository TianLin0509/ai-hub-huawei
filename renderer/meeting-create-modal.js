'use strict';

(function () {
const { ipcRenderer } = require('electron');
const { KIND_LABELS, GROUP_MEMBER_KINDS } = require('../core/ai-kinds.js');
const { MODEL_OPTIONS_BY_KIND } = require('../core/model-options.js');

const MODEL_KINDS = new Set(Object.keys(MODEL_OPTIONS_BY_KIND).filter(require('../core/distribution').kindAllowed));
const deepseekProfile = require('../core/deepseek-claude-profile.js');
// 2026-10-22：新建入口里 DeepSeek 默认使用 DSH；旧 Codex / Claude Code
// 接入只留给历史会话恢复，ChatGPT 网页路由也不再作为新建成员出现。
const LEGACY_DEEPSEEK_KINDS = new Set(['deepseek', 'deepseek-claude']);
const HIDDEN_CREATE_KINDS = new Set(['chatgpt', 'deepseek', 'deepseek-claude']);
// 公司版成员的工具名和启动中心、「自有 API」页一致（Claude Code / Codex / DSH）。
const companyApi = require('../core/company-api-config');
const _memberLabel = kind => (companyApi.isCompany() && companyApi.LABELS[kind]) || KIND_LABELS[kind] || kind;

const DEFAULT_SLOTS = [
  { kind: 'claude' },
  { kind: 'codex' },
  { kind: 'deepseek-acp' },
];
// Claude + Codex are the durable default pair. DeepSeek is an explicit third
// member rather than a cost/latency-bearing default in every room.
const DEFAULT_GROUP_MEMBERS = DEFAULT_SLOTS.slice(0, 2).map(x => ({ ...x }));
// 新群统一通用；可选场景只提示成员按需读文件，不改变会话启动配置。
const PROJECT_LIBRARY = require('../core/distribution').featureEnabled('projectLibrary');
const PLAIN_COPY = !require('../core/distribution').featureEnabled('launchEffort');
const ADVANCED_GROUP = require('../core/distribution').featureEnabled('advancedGroupChat');
let _sceneHints = [];
let _sceneHintLoad = 0;

let _modalEl = null;
let _isGroupChat = true;
let _groupSlots = DEFAULT_GROUP_MEMBERS.map(x => ({ ...x }));
let _membersEdited = false;
let _membersLoad = 0;
let _membersReady = Promise.resolve();
let _escListener = null;
let _meetingWorkspace = null;
// 群聊与单会话同一个默认档：工作根（2026-08-31 平铺决策）。
// 群聊尤其需要——180 场会议 100% 共用 cwd，本来就是「多个 AI 同一个目录」的场景。
let _meetingWorkspaceMode = 'existing';
// 项目库：已被 project-prep 整理过的项目（中文名 → 路径，按活跃时间排序）。
// 建群那一刻从主进程取快照；「选择已有路径」的下拉和开发场景的 prompt 都用它。
let _projectLibrary = [];
let _projectLibraryError = null;
let _projectLibraryLoading = null;
let _projectLibraryOpen = false;
let _creating = false;
let _presentation = { embedded: false, onCreated: null };
// AI 编排模式：成员 1 当负责人，用户预先选定工作成员，负责人安排其分工与参与阶段。
let _orchestrationOn = false;
// 负责人靠 MCP 工具指挥成员：Claude 家族用 --mcp-config，Codex 用 config 覆盖。CodeAgent 同 Claude（2026-10-14 公司版加入）。
// 负责人只能是挂得上编排工具的种类（main/orchestration/service.js MEMBER_KINDS）：别的种类当负责人没有任何编排工具（审查 P1-3）。
const ORCHESTRATOR_KINDS = ['claude', 'codex', 'codeagent'].filter(kind => GROUP_MEMBER_KINDS.includes(kind));
const LEAD_MODE = ADVANCED_GROUP && ORCHESTRATOR_KINDS.some(require('../core/distribution').kindAllowed);

// ── 启动中心终版 F2（2026-12-10，按 12-09 选定的终版原型）────────────────────
// 左栏：能进群的 AI（点一下加一位，行尾是它在群里的编号）+ 一键安装 + 模板；右栏：按上次一键开群、成员卡、负责人开关与场景、话题、工作文件夹。
const GROUP_MAX = 8;
const GROUP_NO = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧'];
const KIND_SUB = { codeagent: '公司内网账号', claude: '写代码、长任务', codex: '规格清楚的实现', 'deepseek-acp': 'DeepSeek 终端', qwen: '通义千问终端', glm: '智谱终端',
  kimi: 'Kimi 终端', pi: '终端 Agent', opencode: '终端 Agent', hermes: 'Agent 框架', gemini: 'Google 终端' };
// 群聊模式（E7，2026-12-11）：不再分讨论群 / 开发模式，建群一律按开发模式、成员全部权限（完全放行档）；
// 公司外发、PPT 底线、上传守卫、成员红线照常拦截。负责人模式（成员 1 当负责人）保留成一个可选开关，只在有编排能力的版本里出现。
const GROUP_MODES = {
  dev: { name: '群聊', tag: '全部权限', tip: '成员都能在工作文件夹里改文件、运行命令（完全放行）；公司外发、PPT 等安全守卫照常拦截。' },
  lead: { name: '负责人模式', tag: '队长统筹', tip: '队长拆任务、分工、审查验收，其余成员干活、可以改文件；你只和队长对话。至少 2 位。' },
};
// 旧记录里的模式（含已取消的讨论群 talk）一律落到开发模式；负责人模式只在有编排能力的版本里认。
const _normalizeGroupMode = mode => (mode === 'lead' && LEAD_MODE ? 'lead' : 'dev');
// 模板：没装的 AI 自动换成已装的（先换 CodeAgent，再换第一个能用的）。
const GROUP_TEMPLATES = [
  { id: 'review3', icon: '🗳', name: '方案评审 3 人', mode: 'dev', kinds: ['claude', 'codex', 'claude'] },
  { id: 'pair', icon: '🔍', name: '代码互审 2 人', mode: 'dev', kinds: ['claude', 'codex'] },
  { id: 'lead3', icon: '👑', name: '队长带 2 人干活', mode: 'lead', kinds: ['claude', 'codex', 'codex'] },
];
let _groupMode = 'dev';
let _createRunning = false;
let _createSteps = null;
// 后台开群失败：重新打开群聊页时把原因和停在哪一步再显示一次。
let _lastFailed = null;
// 话题没能发出也没能放进群聊草稿：重新打开群聊页时写回话题框，不丢。
let _unsentTopic = '';

// 卡面上的模型名：清单里有就用显示名；清单还没读到时和下拉的占位一致。
function _modelLabel(opts, selected, kind) {
  const list = Array.isArray(opts) ? opts : [];
  if (!list.length) return _modelsGaveUp || !/^codeagent/.test(String(kind)) ? '沿用 CLI 当前模型' : '正在读取模型…';
  // 选中的不在清单里就落到第一项（与建群时实际用的模型一致）。
  const hit = list.find(option => option.id === selected) || list[0];
  return hit.label || hit.id || '沿用 CLI 当前模型';
}

function _paintWorkspace(workspace) {
  if (workspace) _meetingWorkspace = workspace;
  if (!_modalEl) return;
  const path = _modalEl.querySelector('#mcm-workspace-path');
  if (path) {
    path.textContent = _meetingWorkspaceMode === 'existing' && _meetingWorkspace
      ? `${window.WorkspaceController.workspaceTierLabel(_meetingWorkspace.tier)} · ${window.WorkspaceController.compactPath(_meetingWorkspace.path, 58)}`
      : '尚未选择';
    path.title = _meetingWorkspaceMode === 'existing' && _meetingWorkspace ? _meetingWorkspace.path : '';
  }
  const existingRow = _modalEl.querySelector('#mcm-workspace-existing');
  if (existingRow) existingRow.hidden = _meetingWorkspaceMode !== 'existing';
  if (_meetingWorkspaceMode !== 'existing') _projectLibraryOpen = false;
  _modalEl.querySelectorAll('[data-mcm-workspace-mode]').forEach(button => {
    const selected = button.getAttribute('data-mcm-workspace-mode') === _meetingWorkspaceMode;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-checked', selected ? 'true' : 'false');
  });
  _renderProjectLibrary();
  if (_modalEl.querySelector('.mcm-f2')) _paintSummary();
}

// ── 项目库下拉 ──────────────────────────────────────────────────────────────
// 用户的原话：「AI HUB 就应该作为一个选项，我点击就行，不需要我自己输入路径去找」。
// 数据源是主进程的 workspace:prepared-projects（core/prepared-project-library.js）。
async function _loadProjectLibrary(force = false) {
  if (!PROJECT_LIBRARY) return [];
  if (_projectLibraryLoading) return _projectLibraryLoading;
  // Refresh every open; no stale enrollment cache.
  _projectLibraryLoading = (async () => {
    try {
      const result = await ipcRenderer.invoke('workspace:prepared-projects');
      if (!Array.isArray(result?.items)) throw new Error('项目库返回格式无效');
      _projectLibrary = result.items.filter(item => item && item.path);
      _projectLibraryError = null;
    } catch (error) {
      console.warn('[meeting-create] 项目库读取失败:', error && error.message);
      _projectLibrary = [];
      _projectLibraryError = error;
    } finally {
      _projectLibraryLoading = null;
    }
    _renderProjectLibrary();
    return _projectLibrary;
  })();
  return _projectLibraryLoading;
}

function _pathKey(value) {
  return String(value || '').replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
}

function _relativeActiveLabel(activeAt) {
  const at = Number(activeAt) || 0;
  if (!at) return '';
  const diff = Date.now() - at;
  if (diff < 60 * 60 * 1000) return '刚刚活跃';
  if (diff < 24 * 60 * 60 * 1000) return `${Math.max(1, Math.round(diff / 3600000))} 小时前`;
  return `${Math.max(1, Math.round(diff / 86400000))} 天前`;
}

function _renderProjectLibrary() {
  if (!_modalEl) return;
  const listEl = _modalEl.querySelector('#mcm-project-library');
  const toggle = _modalEl.querySelector('#mcm-project-library-button');
  if (!listEl || !toggle) return;
  const open = _projectLibraryOpen && _meetingWorkspaceMode === 'existing';
  listEl.hidden = !open;
  toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  toggle.textContent = `项目库 ${open ? '▴' : '▾'}`;
  if (!open) return;
  if (_projectLibraryLoading && !_projectLibrary.length) {
    listEl.innerHTML = '<div class="mcm-project-library-empty">正在读取项目库…</div>';
    return;
  }
  if (_projectLibraryError) {
    listEl.textContent = `项目库读取失败：${_projectLibraryError.message}。重新打开可重试。`;
    return;
  }
  if (!_projectLibrary.length) {
    listEl.innerHTML = '<div class="mcm-project-library-empty">还没有整理过的项目。'
      + '在项目目录开一个普通会话，说「用 project-prep skill 整理这个仓库」，完成后按 docs/project-prep.md 登记正式目录。</div>';
    return;
  }
  const currentKey = _meetingWorkspace && _meetingWorkspace.path ? _pathKey(_meetingWorkspace.path) : '';
  listEl.innerHTML = _projectLibrary.map(item => {
    const selected = !!currentKey && _pathKey(item.path) === currentKey;
    const when = _relativeActiveLabel(item.activeAt);
    return `<button type="button" class="mcm-project-library-item${selected ? ' selected' : ''}" role="option"`
      + ` aria-selected="${selected ? 'true' : 'false'}" data-mcm-project-path="${_escapeHtml(item.path)}" title="${_escapeHtml(item.path)}">`
      + `<strong>${_escapeHtml(item.name || item.path)}</strong>`
      + `<small>${_escapeHtml(window.WorkspaceController.compactPath(item.path, 56))}</small>`
      + (when ? `<span>${_escapeHtml(when)}</span>` : '')
      + '</button>';
  }).join('');
  listEl.querySelectorAll('[data-mcm-project-path]').forEach(button => {
    button.addEventListener('click', () => {
      const target = _projectLibrary.find(item => item.path === button.dataset.mcmProjectPath);
      if (!target) return;
      void _selectLibraryProject(target).catch(err => _showError(`选择项目失败：${err && err.message ? err.message : String(err)}`));
    });
  });
}

async function _selectLibraryProject(item) {
  // workspace:select 让主进程把这条路径登记进工作区注册表并回 tier/label，
  // 与「选择文件夹…」走的是同一条归一化路径，后面的建群逻辑不用区分来源。
  const workspace = await ipcRenderer.invoke('workspace:select', item.path);
  if (!workspace || !workspace.path) throw new Error('主进程没有返回工作区');
  _meetingWorkspaceMode = 'existing';
  _meetingWorkspace = { ...workspace, label: workspace.label || item.name };
  _projectLibraryOpen = false;
  _clearError();
  _paintWorkspace(_meetingWorkspace);
  return _meetingWorkspace;
}

function _toggleProjectLibrary(open) {
  _projectLibraryOpen = typeof open === 'boolean' ? open : !_projectLibraryOpen;
  if (_projectLibraryOpen) void _loadProjectLibrary();
  _renderProjectLibrary();
}

async function _syncWorkspace() {
  if (_meetingWorkspaceMode === 'scratch') {
    _meetingWorkspace = await window.WorkspaceController.createScratch('未命名群聊');
  } else if (_meetingWorkspaceMode === 'default') {
    _meetingWorkspace = await window.WorkspaceController.createDefaultWorkspace('未命名群聊');
  } else if (!_meetingWorkspace || !_meetingWorkspace.path) {
    _meetingWorkspace = await window.WorkspaceController.pickWorkspace();
  }
  if (!_meetingWorkspace || !_meetingWorkspace.path) throw new Error('请选择群聊 workspace');
  _paintWorkspace(_meetingWorkspace);
  return _meetingWorkspace;
}

async function _chooseMeetingExistingWorkspace() {
  const workspace = await window.WorkspaceController.pickWorkspace();
  if (workspace && workspace.path) {
    _meetingWorkspaceMode = 'existing';
    _meetingWorkspace = workspace;
    _paintWorkspace(workspace);
  }
  return workspace;
}

function _escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function _aiLogo(kind) {
  // *-resume 复用基础 kind 的 svg（assets 里没有 *-resume.svg）
  const base=String(kind).replace(/-resume$/, '');
  return `assets/ai-logos/${base.startsWith('deepseek') ? 'deepseek' : base}.svg`;
}

// opts 用成员调参算出的清单（和启动中心同一份）：公司版 Claude Code / Codex 多一项空值的「沿用本机 CLI 配置」，
// modelOptionsFor 的清单里没有它。
// 清单还没读到时卡面写「正在读取模型…」；重试用尽仍读不到，改写「沿用 CLI 当前模型」（不指定模型）。
let _modelsGaveUp = false;
function _deepseekRouteFor(spec) {
  return deepseekProfile.normalizeRoute(spec && spec.deepseekRoute)
    || window.WorkspaceController.deepseekRouteState?.().route
    || deepseekProfile.DEFAULT_ROUTE;
}

function _normalizeSlotSpec(spec = {}) {
  const requestedKind = LEGACY_DEEPSEEK_KINDS.has(spec.kind) ? 'deepseek-acp' : spec.kind;
  const kind = MODEL_KINDS.has(requestedKind) && requestedKind !== 'chatgpt' ? requestedKind : 'claude';
  // 旧 DeepSeek 成员模板换到 DSH 后，旧的 Codex 模型名不能带过去。
  const sameRuntime = kind === spec.kind;
  const followDefault = sameRuntime ? (spec.followDefault ?? !spec.model) : true;
  const tuning = window.WorkspaceController.resolveSessionTuning(kind, followDefault ? undefined : spec.model,
    sameRuntime ? spec : {});
  // 点名的 API 来源没了、或来源里没有那个模型了：保留原模型名，成员弹窗停在「不在清单里」等用户重选。
  // 换成清单里的一项会让人以为已经选好，再选同一项又不算改动，开群一直被拦。
  const sourceGone = !!(sameRuntime && !followDefault && spec.companyGatewayId && window.WorkspaceController.memberSourceProblem?.(spec));
  return {
    kind,
    ...(kind === 'deepseek-claude' ? { deepseekRoute: _deepseekRouteFor(spec) } : {}),
    // DSH 的接入方式：只在用户选过（规格里带着）时保留；没选时和以前一样由启动参数按配置定。
    ...(kind === 'deepseek-acp' && sameRuntime && deepseekProfile.normalizeRoute(spec.deepseekRoute) ? { deepseekRoute: deepseekProfile.normalizeRoute(spec.deepseekRoute) } : {}),
    // CodeAgent 的模型选择意图与供应商路由：同一种 AI、同一个模型时保留（编辑、打开详细配置不洗掉）。
    ...(kind === 'codeagent' && sameRuntime && typeof spec.codeagentModelPick === 'boolean' ? { codeagentModelPick: spec.codeagentModelPick } : {}),
    ...(kind === 'codeagent' && sameRuntime && spec.model && spec.model === tuning.model ? require('../core/codeagent-model-choice').routeFields(spec) : {}),
    followDefault,
    model: sourceGone ? spec.model : tuning.model,
    effort: tuning.effort,
    ...(sameRuntime && spec.effortExplicit === true && tuning.effortExplicit === true ? { effortExplicit: true } : {}),
    // 群聊 Claude 成员没显式选 MCP 时主进程按 full 启动（「None」只在显式选择时生效）：界面如实显示 full。
    mcpProfile: kind === 'claude' && tuning.mcpProfile === 'none' && !(sameRuntime && spec.mcpProfileExplicit === true) ? 'full' : tuning.mcpProfile,
    ...(sameRuntime && spec.mcpProfileExplicit === true ? { mcpProfileExplicit: true } : {}),
    fastMode: tuning.fastMode,
    codexSpeedTier: tuning.codexSpeedTier,
    contextMax: tuning.contextMax,
    ...(spec.companyGatewayId && /^[a-z0-9_]{1,24}$/.test(String(spec.companyGatewayId)) ? { companyGatewayId: String(spec.companyGatewayId) } : {}),
    // 详细配置（member-detail-modal.js）：只在同一种 AI 上沿用；换了 AI 就清掉（选项不通用）。
    ...(sameRuntime && spec.detail && typeof spec.detail === 'object' && Object.keys(spec.detail).length ? { detail: { ...spec.detail } } : {}),
  };
}

// 成员「详细配置」弹窗：与启动中心同一份选项，建群、加成员、改已有成员共用（renderer/member-detail-modal.js）。
let _memberDetail = null;
function _memberDetailModal() {
  if (!_memberDetail) _memberDetail = require('./member-detail-modal').createMemberDetailModal({ document, ipcRenderer, controller: window.WorkspaceController,
    host: () => (_modalEl && _modalEl.isConnected && _modalEl.style.display !== 'none' ? _modalEl : document.body) });
  return _memberDetail;
}
// 本机能不能用这种 AI：CodeAgent 看安装检测；Claude Code / Codex / DSH 看启动中心卡片上的安装结论（data-installed）。
function _kindAvailable(kind) {
  if (kind === 'codeagent') return require('./codeagent-preference').detectedInstalled();
  const button = document.querySelector(`.new-session-option[data-kind="${kind === 'deepseek-acp' ? 'deepseek' : kind}"]`);
  const flag = button && button.dataset ? button.dataset.installed : undefined;
  if (flag === '1' || flag === '0') return flag === '1';
  // Kimi、千问、pi、opencode、Hermes 的安装结论在启动中心的状态检测里（没装就在左栏「未安装」里给「安装」，#1437）
  const state = window.WorkspaceController?.harnessInstallState?.(kind);
  if (state === 'ok' || state === 'missing') return state === 'ok';
  // 查过一次仍不知道（检测失败）：按没装处理，左栏给「安装」，不当成已装好（审查 P1-2）。
  return HARNESS_PROBE_KINDS.includes(kind) && _harnessProbed.has(kind) ? false : null;
}
// Kimi、千问装没装要问一次主进程（启动中心「新建会话」页打开时才会问）：建群面板自己发起，查完重画左栏。
// ZCode 只在公司版且开关开着时走一键安装（core/zcode-acp-profile.js enabled）；其他情况仍是原来的 ZCode，不在这里查。
const HARNESS_PROBE_KINDS = ['kimi', 'qwen', ...((() => { try { return require('../core/zcode-acp-profile').enabled(); } catch { return false; } })() ? ['glm'] : [])];
const _harnessProbed = new Set();
const _harnessProbing = new Set();
function _probeHarnessKinds() {
  const wc = window.WorkspaceController;
  if (!wc?.loadModelCatalog || !wc.harnessInstallState) return;
  for (const kind of HARNESS_PROBE_KINDS) {
    if (_harnessProbing.has(kind) || !GROUP_MEMBER_KINDS.includes(kind) || wc.harnessInstallState(kind) !== 'unknown') continue;
    _harnessProbing.add(kind);
    Promise.resolve().then(() => wc.loadModelCatalog(kind)).catch(() => null).then(() => {
      _harnessProbing.delete(kind);
      _harnessProbed.add(kind);
      // 查完连带补上右栏这家成员卡空着的模型下拉（审查 P2-1）。
      if (_modalEl) { _paintLeft(); try { _refillEmptyModelSelects(); } catch { /* 下拉补不上只是要用户自己点开选 */ } }
    });
  }
}
function _defaultGroupMembers() {
  const kinds = _groupKinds();
  return require('./codeagent-preference').groupMembersFor(kinds, _kindAvailable, DEFAULT_GROUP_MEMBERS).members;
}
// 直接建群时，工具检测可能晚于默认成员初始化。只按最新结果更新提示，不改用户选的人。
function _paintMembersNote() {
  const note = _modalEl && _modalEl.querySelector('#mcm-members-missing');
  if (!note) return;
  const states = _groupKinds().map(_kindAvailable);
  const ready = states.includes(true);
  const allUnavailable = states.length > 0 && states.every(state => state === false);
  const needsChange = ready && _groupSlots.some(slot => _kindAvailable(slot.kind) === false);
  note.hidden = !allUnavailable && !needsChange;
  if (!note.hidden) {
    const hint = _modalEl.querySelector('#mcm-members-missing span');
    const text = ready
      ? '有成员的工具仍不可用。请点成员卡，换成左侧已装好的工具。'
      : '暂时没有可用的群聊工具。请按左侧提示处理，或到「新建会话」安装工具、填写部门 API Key。';
    if (hint && hint.textContent !== text) hint.textContent = text;
  }
}

// 上次建成的群聊（renderer/launch-last-group.js）：成员、目录、场景、负责人开关默认沿用。
const _lastGroup = require('./launch-last-group');
let _restoredMembers = null;
// 测试桩里可能没有 localStorage：取不到就当没记过、也不记。
const _storage = () => (typeof localStorage === 'undefined' ? null : localStorage);
function _memberKindAllowed(kind) {
  return GROUP_MEMBER_KINDS.includes(kind) && MODEL_KINDS.has(kind) && !HIDDEN_CREATE_KINDS.has(kind);
}
// 记住的成员里还能用的；一个都不剩返回 null，走原来的默认成员。
function _rememberedMembers() {
  return _lastGroup.usableMembers(_lastGroup.recall(_storage()), { allowed: _memberKindAllowed, available: _kindAvailable });
}

function _cloneSlots(slots) {
  return (slots || _defaultGroupMembers()).map(x => _normalizeSlotSpec(x));
}

async function _loadSceneHints() {
  const load = ++_sceneHintLoad;
  _sceneHints = [];
  const row = _modalEl.querySelector('#mcm-scene-row');
  const select = _modalEl.querySelector('#mcm-scene-hint');
  row.hidden = true;
  select.innerHTML = '<option value="">按话题自动</option>';
  try {
    const result = await ipcRenderer.invoke('session-scenes:snapshot');
    if (load !== _sceneHintLoad) return;
    _sceneHints = (result?.data?.scenes || []).filter(s => s.id !== 'coding' && s.file);
    select.innerHTML = '<option value="">按话题自动</option>' + _sceneHints.map(s =>
      `<option value="${_escapeHtml(s.id)}">${_escapeHtml(s.label)}</option>`).join('');
    row.hidden = !_sceneHints.length;
    _paintModeRow();
    const lastScene = _lastGroup.recall(_storage())?.sceneHint || '';
    if (lastScene && _sceneHints.some(s => s.id === lastScene)) select.value = lastScene;
  } catch (error) {
    console.warn('[meeting-create] 场景库读取失败:', error && error.message);
  }
}

function _resetMembers() {
  const load = ++_membersLoad;
  _membersEdited = false;
  _restoredMembers = null;
  _groupSlots = [];
  _modelsGaveUp = false;
  _renderSlots();
  _paintMembersNote();
  const input = _modalEl.querySelector('#mcm-title-input');
  input.value = '';
  input.placeholder = '最多 40 字';
  // 公司版在检测前会把 CodeAgent 当作已安装；等真实结果再选默认成员。
  // 等待期间的手动选人，以及关掉后重新打开的成员，都不能被旧回调覆盖。
  _membersReady = Promise.all([require('./codeagent-preference').refresh(ipcRenderer), _loadCodeAgentModels()]).then(() => {
    if (load !== _membersLoad) return;
    // 用户已经动过成员（加人、换 AI）：不改他的选择，只把还空着的模型下拉补上。
    if (_membersEdited) { _paintMembersNote(); _refillEmptyModelSelects(); return; }
    _restoredMembers = _rememberedMembers();
    _groupSlots = _cloneSlots(_restoredMembers || _defaultGroupMembers());
    _renderSlots();
    _paintMembersNote();
  });
  // 清单还在读（新装、刚启动）：读到后补一次，成员的模型下拉不再空着。
  _retryCodeAgentModels(load);
}

// CodeAgent 成员的模型下拉（2026-11-28 黄区真机：群聊成员模型全空，账号默认模型下线时每建一个成员弹一次「换个模型」）。
// 启动中心单会话会主动读账号模型清单，群聊面板以前只看已经学到的运行时清单，新装或刚启动时是空的。
// 这里同样向主进程要一次个人账号的可用模型（不可用的不列），默认选中的就是可用模型，建群时不再逐个弹确认。
async function _loadCodeAgentModels() {
  const { modelOptionsFor, setRuntimeModelOptions } = require('../core/model-options.js');
  const wc = window.WorkspaceController;
  // 公司版 CodeAgent 的成员下拉读启动中心同一份模型卡清单（公司模型 / 沿用本机 CLI 配置），没打开过启动中心时它是空的：先读一次。
  if (wc?.resolveSessionTuning && wc?.loadModelCatalog) {
    if (!(wc.resolveSessionTuning('codeagent')?.modelOptions || []).length) { try { await wc.loadModelCatalog('codeagent'); } catch { /* 读不到下面再试 */ } }
    if ((wc.resolveSessionTuning('codeagent')?.modelOptions || []).length) return true;
  }
  if (modelOptionsFor('codeagent').length) return true;
  try {
    const result = await ipcRenderer.invoke('codeagent:models', { account: 'personal' });
    const usable = (result?.options || []).filter(option => option && option.id && !option.unavailable)
      .map(option => ({ id: option.id, label: option.label || option.displayName || option.id }));
    if (!usable.length) return false;
    setRuntimeModelOptions('codeagent', usable);
    return true;
  } catch { return false; }
}
function _retryCodeAgentModels(load, left = 6) {
  setTimeout(async () => {
    if (load !== _membersLoad) return;
    if (left <= 0) { _modelsGaveUp = true; _refillEmptyModelSelects(); return; }
    const ok = await _loadCodeAgentModels();
    if (load !== _membersLoad) return;
    if (!ok) { _retryCodeAgentModels(load, left - 1); return; }
    _refillEmptyModelSelects();
    // 读到了清单但某个成员仍没有可选模型（该 AI 不提供清单）：直接落到「沿用 CLI 当前模型」，不留永远的「正在读取」。
    if (_groupSlots.some(spec => !(window.WorkspaceController.resolveSessionTuning(spec.kind, spec.model, spec)?.modelOptions || []).length)) { _modelsGaveUp = true; _refillEmptyModelSelects(); }
  }, 5000);
}
// 模型清单读到（或放弃）后重画成员卡上的模型名；成员配置弹窗开着时一并刷新。
function _refillEmptyModelSelects() {
  if (!_modalEl) return;
  if (_restoredMembers && !_membersEdited) _groupSlots = _cloneSlots(_restoredMembers);
  else _syncGroupSlotsFromDom({ strict: false });
  _renderSlots();
  if (_memberDialog && _memberDialog.isOpen()) _memberDialog.refresh();
}

function _slotHtml(i, spec, isGroup) {
  const def = _normalizeSlotSpec(spec || DEFAULT_SLOTS[i] || DEFAULT_SLOTS[0]);
  const tuning = window.WorkspaceController.resolveSessionTuning(def.kind, def.model, def);
  const avatarSrc = _aiLogo(def.kind);
  const avatarAlt = _memberLabel(def.kind);
  const orchLead = isGroup && _orchestrationOn && i === 0;
  const removeBtn = isGroup && i >= 1
    ? `<button type="button" class="mcm-remove-member" data-remove-member="${i}" title="移出群聊">×</button>`
    : '';
  // 成员卡（终版 F2）：卡面只显示编号、AI、模型和标签；点开是「小号新建会话」成员配置弹窗（renderer/group-member-dialog.js）。
  const modelLabel = _modelLabel(tuning.modelOptions, def.model, def.kind);
  const tags = [];
  if (orchLead) tags.push('<span class="mcm-f2-tag lead">队长</span>');
  if (def.kind === 'codeagent') tags.push('<span class="mcm-f2-tag rw">可写</span>');
  const changed = require('./member-detail-modal').detailCount(def);
  if (changed) tags.push(`<span class="mcm-f2-tag">已改 ${changed} 项</span>`);
  const open = !!(_memberDialog && _memberDialog.index() === i);
  return `
    <div class="mcm-slot${isGroup ? ' mcm-group-member' : ''}${orchLead ? ' mcm-orch-lead' : ''}${open ? ' open' : ''}" data-slot="${i}" data-kind="${_escapeHtml(def.kind)}">
      <button type="button" class="mcm-f2-card" data-mcm-card="${i}" aria-haspopup="dialog" aria-expanded="${open ? 'true' : 'false'}" title="点开配置这位成员：AI、模型、运行方式、权限、插件工具">
        <span class="mcm-f2-card-top"><span class="mcm-f2-no">${GROUP_NO[i] || i + 1}</span><img class="mcm-f2-logo" src="${_escapeHtml(avatarSrc)}" alt=""><strong>${_escapeHtml(avatarAlt)}</strong></span>
        <span class="mcm-f2-model">${_escapeHtml(modelLabel)}</span>
        <span class="mcm-f2-tags">${tags.join('')}</span>
      </button>
      ${removeBtn}
    </div>
  `;
}

// 成员规格以 _groupSlots 为准（成员配置弹窗改完即写回）；el 保留参数位置，旧调用不用改。
function _readSlotSpec(el, i, { strict = true } = {}) {
  const spec = _groupSlots[i];
  if (!spec || !spec.kind) {
    if (strict) throw new Error(`成员 ${i + 1} 未选择 AI`);
    return null;
  }
  return _normalizeSlotSpec(spec);
}

function _syncGroupSlotsFromDom({ strict = false } = {}) {
  if (!_modalEl || !_isGroupChat) return;
  _groupSlots = Array.from(_modalEl.querySelectorAll('.mcm-slot'))
    .map((el, i) => _readSlotSpec(el, i, { strict }))
    .filter(Boolean);
}

// 「+ 添加成员」下一个默认落哪种 AI：先补齐还没出场的（Claude+Codex 两人时给 DeepSeek），
//   补齐后按顺序轮换。同一种 AI 允许多开（两个 Claude 跑不同模型/角色是有效用法），
//   成员数也不设上限——实际基本停在 3 人，但那是用户的选择，不该由代码写死。
function _nextGroupMemberKind() {
  // 公司版：新加的成员默认还是 CodeAgent，要换工具在成员卡的「AI」下拉里改。
  // 确认没装 CodeAgent 时改用第一个确认能用的 AI（11-21 深查 #9）。
  if (companyApi.isCompany() && GROUP_MEMBER_KINDS.includes('codeagent')) {
    if (_kindAvailable('codeagent') !== false) return 'codeagent';
    const ready = GROUP_MEMBER_KINDS.find(kind => kind !== 'codeagent' && MODEL_KINDS.has(kind) && _kindAvailable(kind) === true);
    if (ready) return ready;
    return (_groupSlots[0] && _groupSlots[0].kind) || 'codeagent';
  }
  const present = new Set(_groupSlots.map(slot => slot.kind));
  return GROUP_MEMBER_KINDS.find(kind => !present.has(kind))
    || GROUP_MEMBER_KINDS[_groupSlots.length % GROUP_MEMBER_KINDS.length];
}

function _renderSlots() {
  if (!_modalEl) return;
  const wrap = _modalEl.querySelector('.mcm-slots');
  if (!wrap) return;
  const specs = _isGroupChat ? _groupSlots : DEFAULT_SLOTS;
  wrap.innerHTML = specs.map((spec, i) => _slotHtml(i, spec, _isGroupChat)).join('');
  wrap.querySelectorAll('[data-remove-member]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (_createRunning) { _note('正在开群，完成前不能改配置'); return; }
      _removeMember(parseInt(btn.getAttribute('data-remove-member'), 10));
    });
  });
  wrap.querySelectorAll('[data-mcm-card]').forEach(card => {
    card.addEventListener('click', () => {
      if (_createRunning) { _note('正在开群，完成前不能改配置'); return; }
      _openMemberDialog(Number(card.dataset.mcmCard));
    });
  });
  const addBtn = _modalEl.querySelector('#mcm-add-member');
  if (addBtn && _isGroupChat) {
    const nextKind = _nextGroupMemberKind();
    const full = _groupSlots.length >= GROUP_MAX;
    addBtn.disabled = full;
    addBtn.title = full ? `最多 ${GROUP_MAX} 位成员` : `添加一位 ${_memberLabel(nextKind)}；也可以点左栏的 AI 直接加`;
  }
  _paintF2();
}

function _removeMember(idx) {
  if (_createRunning) return;
  if (!Number.isInteger(idx) || idx < 1 || idx >= _groupSlots.length) return;
  _membersEdited = true;
  _groupSlots.splice(idx, 1);
  _renderSlots();
}

// 成员配置弹窗（12-09 终版「小号新建会话」）：左栏选 AI，右栏模型、文件夹、运行方式、权限、插件工具；改完自动写回成员卡。
let _memberDialog = null;
function _memberDialogApi() {
  if (_memberDialog) return _memberDialog;
  _memberDialog = require('./group-member-dialog').createGroupMemberDialog({
    document,
    controller: window.WorkspaceController,
    adapter: {
      // 挂在群聊页自己的节点里（与成员「详细配置」同一做法）：启动中心在最上层，挂到 body 会被它盖住。
      host: () => (_modalEl && _modalEl.isConnected ? _modalEl : document.body),
      max: GROUP_MAX,
      slots: () => _groupSlots,
      kinds: () => _groupKinds(),
      available: kind => _kindAvailable(kind),
      repairKinds: () => _f2Kinds().repair,
      label: kind => _memberLabel(kind),
      sub: kind => KIND_SUB[kind] || '',
      logo: kind => _aiLogo(kind),
      leadIndex: () => (_groupMode === 'lead' ? 0 : -1),
      // 由负责人编排的群：成员按完全放开运行，权限锁住（与原「详细配置」同一口径）。
      lockPermission: () => !!_orchestrationPayload(),
      folder: () => ({ label: _dirLabel(), path: _meetingWorkspaceMode === 'existing' && _meetingWorkspace ? _meetingWorkspace.path : '' }),
      setSlot: (i, spec, { kindChanged = false } = {}) => {
        if (_createRunning || !_groupSlots[i]) return;
        _membersEdited = true;
        _groupSlots[i] = _normalizeSlotSpec(kindChanged ? { kind: spec.kind } : spec);
        _renderSlots();
      },
      duplicate: i => {
        if (_createRunning || !_groupSlots[i] || _groupSlots.length >= GROUP_MAX) return -1;
        _membersEdited = true;
        _groupSlots.splice(i + 1, 0, _cloneSlots([_groupSlots[i]])[0]);
        _renderSlots();
        return i + 1;
      },
      remove: i => _removeMember(i),
      install: (kind, repair) => { _memberDialog.close(); _installKind(kind, repair); },
      onClose: () => _renderSlots(),
    },
  });
  return _memberDialog;
}
function _openMemberDialog(i) {
  if (!_groupSlots[i]) return;
  _memberDialogApi().open(i);
  _renderSlots();
}
function _memberDialogOpen() { return !!(_memberDialog && _memberDialog.isOpen()); }
function _closeMemberDialog() { if (_memberDialogOpen()) _memberDialog.close(); }

// ── F2：左栏、模式、模板、摘要、按上次开群、进度 ─────────────────────────────
function _groupKinds() {
  return GROUP_MEMBER_KINDS.filter(kind => _memberKindAllowed(kind));
}
// 没装的换成已装的：先 CodeAgent，再第一个确认能用的；都不知道就原样（交给建群时报错）。
function _substituteKind(kind) {
  if (_kindAvailable(kind) !== false) return kind;
  const kinds = _groupKinds();
  if (kinds.includes('codeagent') && _kindAvailable('codeagent') !== false) return 'codeagent';
  return kinds.find(other => _kindAvailable(other) === true) || kinds.find(other => _kindAvailable(other) !== false) || kind;
}
function _f2Kinds() {
  const kinds = _groupKinds();
  // 还在检测的 Kimi、千问先不列进「已装好」（没装的点了建群会直接报错），查完自动重画。
  const pending = kind => HARNESS_PROBE_KINDS.includes(kind) && _kindAvailable(kind) === null;
  // 装了但用不了的（版本或 Node 太低、跑不起来）单独一组「需要处理」，不混进「未安装」。
  const off = kinds.filter(kind => _kindAvailable(kind) === false), broken = kind => window.LaunchF1?.kindState?.(kind === 'deepseek-acp' ? 'deepseek' : kind) === 'repair';
  return { ready: kinds.filter(kind => _kindAvailable(kind) !== false && !pending(kind)), repair: off.filter(broken), missing: off.filter(kind => !broken(kind)) };
}
function _addMemberOfKind(kind) {
  if (!_modalEl || _createRunning) return;
  _syncGroupSlotsFromDom();
  if (_groupSlots.length >= GROUP_MAX) { _toast(`最多 ${GROUP_MAX} 位成员`); return; }
  _membersEdited = true;
  _groupSlots.push(_normalizeSlotSpec({ kind }));
  _renderSlots();
  const card = _modalEl.querySelector(`.mcm-slot[data-slot="${_groupSlots.length - 1}"]`);
  if (card && card.classList && typeof card.classList.add === 'function') { card.classList.add('flash'); setTimeout(() => card.classList.remove('flash'), 900); }
}
function _toast(message, level = 'info') {
  // 与新建会话页同一个提示条（renderer.js 的 showToast，出在标题栏中间）。
  const show = typeof window.__hubToast === 'function' ? window.__hubToast : (typeof showToast === 'function' ? showToast : null); // eslint-disable-line no-undef
  if (show) { try { show(message, level); return; } catch { /* 落到下面 */ } }
  const note = _modalEl && _modalEl.querySelector('#mcm-f2-mode-note');
  if (note) note.textContent = message;
}
// 页内说明行（负责人 / 场景那一行下面）：模式说明、模板换人、开群中不能改等，不用飘在右下角挡住按钮的提示条。
function _note(message) {
  const note = _modalEl && _modalEl.querySelector('#mcm-f2-mode-note');
  if (!note) { _toast(message); return; }
  note.textContent = message;
  if (note.dataset) note.dataset.custom = '1';
}
// 去「新建会话」：嵌入启动中心时切页签；独立弹窗（首页海报打开的）先关掉自己再打开启动中心。
function _goSessionTab() {
  if (_presentation.embedded) window.LaunchCenter?.selectIntent?.('session', { focus: false });
  else { closeMeetingCreateModal(); window.LaunchCenter?.open?.('session'); }
}
const _installingKinds = new Set();
async function _installKind(kind, repair = false) {
  const f1Kind = kind === 'deepseek-acp' ? 'deepseek' : kind;
  // 「去处理」只打开体检。检测结论可能刚好变化，按点击的入口和当前状态双重判断。
  if (repair || window.LaunchF1?.kindState?.(f1Kind) === 'repair') {
    const focus = require('./harness-view').KIND_TO_ID[f1Kind];
    try {
      if (focus && window.__envCheck?.open) {
        await window.__envCheck.open({ focus });
        return;
      }
    } catch (error) { console.warn('[meeting-create] 体检打开失败', error.message); }
    _note('暂时无法打开体检，请从设置中检查工具。');
    return;
  }
  const cliId = { claude: 'claude', codex: 'codex', deepseek: 'dsh' }[f1Kind];
  const direct = { kimi: 'installKimiFromLaunch', qwen: 'installQwenFromLaunch', glm: 'installZcodeFromLaunch' }[f1Kind];
  const wc = window.WorkspaceController;
  if (direct && typeof wc?.[direct] === 'function') { void wc[direct](); return; }
  if (cliId && ipcRenderer?.invoke) {
    if (_installingKinds.has(kind)) return;
    _installingKinds.add(kind);
    const badge = _modalEl?.querySelector(`[data-mcm-install-kind="${kind}"] .mcm-f2-install`);
    if (badge) badge.textContent = '安装中…';
    try {
      const r = await ipcRenderer.invoke('cli-tools:install', { id: cliId }).catch(e => ({ ok: false, error: e.message }));
      if (r && r.ok !== false) {
        // 下载成功不能说明工具能运行。卡片与左栏共用定位中心的结果。
        const check = await ipcRenderer.invoke('harness:locate', { id: cliId, fresh: true }).catch(() => null);
        if (check?.verdict !== 'ok') _note('安装结束，尚未确认工具可用。请打开体检查看。');
        _paintLeft();
        return;
      }
      const toolLabel = { claude: 'Claude Code', codex: 'Codex', dsh: 'DSH' }[cliId] || kind;
      _note(`${toolLabel} 安装未完成：${r?.error || '请检查网络连接后重试'}`);
      return;
    } finally {
      _installingKinds.delete(kind);
      const b2 = _modalEl?.querySelector(`[data-mcm-install-kind="${kind}"] .mcm-f2-install`);
      if (b2) b2.textContent = window.LaunchF1?.kindState?.(f1Kind) === 'repair' ? '去处理' : '安装';
    }
  }
  // 回退走「新建会话」页一键安装：切过去，点这个 AI 行上的「安装」（没有就点中这一行）。
  _goSessionTab();
  const startedAt = Date.now();
  const tryClick = () => {
    const install = document.querySelector(`[data-f1-install="${f1Kind}"]`);
    if (install) { install.click(); return; }
    if (Date.now() - startedAt < 3000) { setTimeout(tryClick, 100); return; }
    const button = document.querySelector(`.new-session-option[data-kind="${f1Kind}"]`);
    if (button) button.click();
  };
  setTimeout(tryClick, 0);
}
function _paintLeft() {
  const readyEl = _modalEl.querySelector('#mcm-f2-ready');
  const missingEl = _modalEl.querySelector('#mcm-f2-missing');
  if (!readyEl || !missingEl) return;
  _probeHarnessKinds();
  const { ready, repair, missing } = _f2Kinds();
  _paintMembersNote();
  _memberDialog?.refreshKinds?.(repair);
  const repairEl = _modalEl.querySelector('#mcm-f2-repair');
  const full = _groupSlots.length >= GROUP_MAX;
  const numbers = kind => _groupSlots.map((slot, i) => (slot.kind === kind ? String(i + 1) : '')).filter(Boolean);
  const sig = JSON.stringify([ready, repair, missing, _groupSlots.map(s => s.kind), full, _createRunning]);
  if (readyEl.dataset.sig !== sig) {
    readyEl.dataset.sig = sig;
    readyEl.innerHTML = ready.map(kind => {
      const nos = numbers(kind);
      return `<button type="button" class="mcm-f2-kind${nos.length ? ' in' : ''}" data-mcm-add-kind="${_escapeHtml(kind)}"${full || _createRunning ? ' aria-disabled="true"' : ''} title="${_escapeHtml(full ? `最多 ${GROUP_MAX} 位成员` : `点一下加一位 ${_memberLabel(kind)}；同一种可以加多位`)}">`
        + `<img class="mcm-f2-logo" src="${_escapeHtml(_aiLogo(kind))}" alt="">`
        + `<span class="mcm-f2-kind-text"><strong>${_escapeHtml(_memberLabel(kind))}</strong><small>${_escapeHtml(KIND_SUB[kind] || '')}</small></span>`
        + `<span class="mcm-f2-kind-end">${nos.slice(0, 3).map(n => `<i>${n}</i>`).join('')}${nos.length > 3 ? `<i class="more">+${nos.length - 3}</i>` : ''}<span class="mcm-f2-plus" aria-hidden="true">＋</span></span>`
        + '</button>';
    }).join('');
    const offRows = (list, title, action) => list.map(kind => `<button type="button" class="mcm-f2-kind" data-mcm-install-kind="${_escapeHtml(kind)}" title="${_escapeHtml(title(kind))}">`
      + `<img class="mcm-f2-logo" src="${_escapeHtml(_aiLogo(kind))}" alt="">`
      + `<span class="mcm-f2-kind-text"><strong>${_escapeHtml(_memberLabel(kind))}</strong><small>${_escapeHtml(KIND_SUB[kind] || '')}</small></span>`
      + `<span class="mcm-f2-install">${action}</span></button>`).join('');
    repairEl.innerHTML = offRows(repair, kind => `${_memberLabel(kind)} 已安装，但需要处理`, '去处理');
    missingEl.innerHTML = offRows(missing, kind => `到「新建会话」一键安装 ${_memberLabel(kind)}`, '安装');
  }
  _modalEl.querySelector('#mcm-f2-ready-count').textContent = String(ready.length);
  _modalEl.querySelector('#mcm-f2-repair-count').textContent = String(repair.length);
  _modalEl.querySelector('#mcm-f2-repair-head').hidden = repairEl.hidden = !repair.length;
  _modalEl.querySelector('#mcm-f2-missing-count').textContent = String(missing.length);
  _modalEl.querySelector('#mcm-f2-missing-head').hidden = !missing.length;
  missingEl.hidden = !missing.length;
  // 新建会话里有、群聊不支持的 AI：一行说明，悬停看名单。
  const unsupported = [...document.querySelectorAll('#launch-center-session-panel .new-session-option[data-kind]')]
    .filter(button => !button.hidden && button.style.display !== 'none')
    .map(button => button.dataset.kind)
    .filter(kind => kind !== 'powershell' && !_groupKinds().includes(kind === 'deepseek' ? 'deepseek-acp' : kind));
  const unsupportedEl = _modalEl.querySelector('#mcm-f2-unsupported');
  const names = [...new Set(unsupported)].map(kind => _memberLabel(kind));
  unsupportedEl.hidden = !names.length;
  unsupportedEl.textContent = names.length ? `${names[0]} 等 ${names.length} 个暂不支持群聊 ⓘ` : '';
  // 有原因的写出原因（pi、opencode、Hermes：群聊的停止、连发保护还没接好）。
  const reasons = require('../core/company-ai-policy').GROUP_UNSUPPORTED_REASON || {};
  const why = [...new Set(unsupported)].filter(kind => reasons[kind]).map(kind => `${_memberLabel(kind)}：${reasons[kind]}`);
  unsupportedEl.title = names.length ? `${names.join('、')} 在「新建会话」里单独用；群聊支持 ${_groupKinds().map(_memberLabel).join('、')}${why.length ? '\n' + why.join('\n') : ''}` : '';
}
function _paintTemplates() {
  const host = _modalEl.querySelector('#mcm-f2-tpls');
  if (!host || host.dataset.ready === '1') return;
  host.dataset.ready = '1';
  host.innerHTML = '<div class="mcm-f2-grp"><span>模板 · 一键换成整套成员</span></div>'
    + GROUP_TEMPLATES.filter(t => t.mode !== 'lead' || LEAD_MODE).map(t =>
      `<button type="button" class="mcm-f2-tpl" data-mcm-template="${t.id}" title="${_escapeHtml(t.kinds.map((k, i) => `${GROUP_NO[i]} ${_memberLabel(k)}`).join('\n'))}">`
      + `<span class="mcm-f2-tpl-ic" aria-hidden="true">${t.icon}</span><span class="mcm-f2-tpl-name">${_escapeHtml(t.name)}</span>${t.mode === 'lead' ? `<small>${_escapeHtml(GROUP_MODES.lead.name)}</small>` : ''}</button>`).join('');
}
function _applyTemplate(id) {
  const t = GROUP_TEMPLATES.find(x => x.id === id);
  if (!t) return;
  if (_createRunning) { _note('正在开群，完成前不能改配置'); return; }
  const swapped = [];
  const kinds = t.kinds.map(kind => {
    const next = _substituteKind(kind);
    if (next !== kind) swapped.push(`${_memberLabel(kind)} → ${_memberLabel(next)}`);
    return next;
  });
  _membersEdited = true;
  _closeMemberDialog();
  // 先切模式（它会按界面读回成员），再换成模板成员。
  _setGroupMode(t.mode, { quiet: true });
  _groupSlots = kinds.map(kind => _normalizeSlotSpec({ kind }));
  _renderSlots();
  _note(`已套用「${t.name}」${swapped.length ? `；没装的换成了已装的：${[...new Set(swapped)].join('、')}` : ''}`);
}
function _setGroupMode(mode, { quiet = false } = {}) {
  const next = _normalizeGroupMode(mode);
  _syncGroupSlotsFromDom();
  _groupMode = next;
  _setOrchestration(next === 'lead');
  const note = _modalEl && _modalEl.querySelector('#mcm-f2-mode-note');
  if (note && note.dataset && !quiet) delete note.dataset.custom;
}
function _paintModeRow() {
  const row = _modalEl && _modalEl.querySelector('[data-mcm-row="mode"]');
  if (!row) return;
  const seg = _modalEl.querySelector('#mcm-f2-mode');
  if (seg) seg.hidden = !LEAD_MODE;
  const scene = _modalEl.querySelector('#mcm-scene-row');
  row.hidden = !LEAD_MODE && (!scene || scene.hidden);
  const label = row.querySelector('.mcm-f2-lbl');
  if (label) label.textContent = LEAD_MODE ? '负责人' : '场景';
  // 行名已经写了「场景」时，下拉旁边那个「场景」小标签不再重复出现（复审二 P2）。
  const caption = _modalEl.querySelector('#mcm-scene-row .mcm-scene-caption');
  if (caption) caption.hidden = !LEAD_MODE;
}
function _paintMode() {
  const seg = _modalEl.querySelector('#mcm-f2-mode');
  if (!seg) return;
  // 不再有讨论/开发二选一；只剩「负责人模式」一个可选开关（没有编排能力的版本不出）。
  // 同一行里还有「场景」下拉：没有负责人开关时这一行只当场景行用，场景也没有时整行才藏（复审 P1-1）。
  _paintModeRow();
  if (LEAD_MODE && !seg.querySelector('[data-mcm-lead]')) {
    seg.innerHTML = `<button type="button" role="switch" data-mcm-lead="1" title="${_escapeHtml(GROUP_MODES.lead.tip)}">${_escapeHtml(GROUP_MODES.lead.name)}<small>${_escapeHtml(GROUP_MODES.lead.tag)}</small></button>`;
  }
  const toggle = seg.querySelector('[data-mcm-lead]');
  if (toggle) {
    toggle.setAttribute('aria-checked', _groupMode === 'lead' ? 'true' : 'false');
    toggle.disabled = _createRunning;
  }
  const leadWrap = _modalEl.querySelector('#mcm-f2-lead-wrap');
  const lead = _modalEl.querySelector('#mcm-f2-lead');
  leadWrap.hidden = _groupMode !== 'lead';
  if (_groupMode === 'lead') {
    // 队长只列挂得上编排工具的成员（Claude、Codex、CodeAgent），别的种类当队长没有编排工具（审查 P1-3）。
    const eligible = _groupSlots.map((slot, i) => ({ slot, i })).filter(({ slot }) => ORCHESTRATOR_KINDS.includes(slot.kind));
    // 成员 1 当不了负责人时：首项写明，选一位能当的就挪到第一位。
    const firstOk = !!_groupSlots[0] && ORCHESTRATOR_KINDS.includes(_groupSlots[0].kind);
    lead.innerHTML = eligible.length
      ? (firstOk ? '' : `<option value="" selected disabled>${GROUP_NO[0]} ${_escapeHtml(_memberLabel(_groupSlots[0]?.kind))} 当不了负责人，请选一位</option>`)
        + eligible.map(({ slot, i }) => `<option value="${i}"${firstOk && i === 0 ? ' selected' : ''}>${GROUP_NO[i]} ${_escapeHtml(_memberLabel(slot.kind))}</option>`).join('')
      : '<option value="" selected disabled>没有能当负责人的成员（要 Claude、Codex 或 CodeAgent）</option>';
  }
  // 说明行默认写当前模式的真话；模板换人、开群中等临时说明在下一次切模式前保留。
  const note = _modalEl.querySelector('#mcm-f2-mode-note');
  if (note && !(note.dataset && note.dataset.custom)) note.textContent = `${GROUP_MODES[_groupMode].name}：${GROUP_MODES[_groupMode].tip}`;
}
function _dirLabel() {
  if (_meetingWorkspaceMode === 'scratch') return '临时文件夹';
  if (_meetingWorkspaceMode === 'existing') return _meetingWorkspace?.path ? '已有文件夹' : '已有文件夹（未选）';
  return '默认文件夹';
}
function _paintSummary() {
  const n = _groupSlots.length;
  const countEl = _modalEl.querySelector('#mcm-f2-count');
  if (countEl) countEl.textContent = `${n} / 最多 ${GROUP_MAX} 位`;
  const title = (_modalEl.querySelector('#mcm-title-input')?.value || '').trim();
  const summary = _modalEl.querySelector('#mcm-f2-summary');
  if (summary && !_createRunning) {
    // 每段一个节点，英文界面逐段翻译。
    const parts = [`${n} 位`, `${GROUP_MODES[_groupMode].name}（${GROUP_MODES[_groupMode].tag}）`, _dirLabel(), ...(title ? [`群名 ${title}`] : [])];
    summary.innerHTML = parts.map(part => `<span>${_escapeHtml(part)}</span>`).join(' · ');
  }
  const dirNote = _modalEl.querySelector('#mcm-f2-dir-note');
  if (dirNote) dirNote.textContent = _meetingWorkspaceMode === 'existing' ? '' : _meetingWorkspaceMode === 'scratch' ? '开群时新建一个空文件夹，全员共用' : '开在默认文件夹，各会话的文件互相可见';
}
// 「按上次配置一键开群」：有记录才出现，悬停看完整配置。
function _paintQuick() {
  const bar = _modalEl.querySelector('#mcm-f2-quick');
  if (!bar) return;
  const last = _lastGroup.recall(_storage());
  const members = last ? _rememberedMembers() : null;
  bar.hidden = !members;
  if (!members) return;
  const mode = _lastMode(last);
  const dir = last.workspace?.mode === 'existing' ? (last.workspace.workspace?.path || '') : last.workspace?.mode === 'scratch' ? '临时文件夹' : '默认文件夹';
  const desc = `上次：${members.map(m => _memberLabel(m.kind)).join(' + ')} · ${GROUP_MODES[mode].name} · ${dir}`;
  bar.querySelector('#mcm-f2-quick-desc').textContent = desc;
  bar.title = members.map((m, i) => `${GROUP_NO[i]} ${_memberLabel(m.kind)}${m.model ? ` · ${m.model}` : ''}${m.effort ? ` · 思考 ${m.effort}` : ''}`).join('\n')
    + `\n模式：${GROUP_MODES[mode].name}\n文件夹：${dir}${last.sceneHint ? `\n场景：${last.sceneHint}` : ''}${last.savedAt ? `\n时间：${new Date(last.savedAt).toLocaleString()}` : ''}`;
  const go = bar.querySelector('#mcm-f2-quick-go');
  go.disabled = _createRunning;
}
// 上次的群聊模式：负责人模式只在有编排能力的版本里认；其余（含旧的讨论群）一律按开发模式。
function _lastMode(last) {
  return _normalizeGroupMode(last && (last.groupMode === 'lead' || last.orchestration === true) ? 'lead' : 'dev');
}
let _quickBusy = false;
// 点过「放到后台」：只有这时建好才算后台建群（首页独立弹窗前台建群不弹「已建好」）。
let _backgrounded = false;
// 「按上次配置一键开群」：成员、模式、文件夹、场景都按上次；等待期间按钮立刻变「正在准备…」。
// fromShortcut：Ctrl+Shift+N 不看界面就开，上次是可写的模式时只把配置填好、请用户按 Enter 确认，不免确认开出可写群。
async function _quickCreate({ fromShortcut = false } = {}) {
  if (!_modalEl || _createRunning || _quickBusy) return;
  const last = _lastGroup.recall(_storage());
  if (!last || !_rememberedMembers()) { _note('还没有上次的群聊配置，开过一次群后可用'); return; }
  _quickBusy = true;
  const go = _modalEl.querySelector('#mcm-f2-quick-go');
  if (go) { go.disabled = true; go.textContent = '正在准备…'; }
  try {
    await _membersReady;
    // 检测完才知道上次用的 AI 还在不在：不在就说明，不悄悄换成默认成员开群。
    const members = _rememberedMembers();
    if (!members || members.length < (last.members || []).length) {
      _note('上次用到的 AI 现在有的没装或不可用，没有开群；请在左栏重新选成员');
      return;
    }
    _closeMemberDialog();
    const mode = _lastMode(last);
    _setGroupMode(mode, { quiet: true });
    _restoredMembers = members;
    _membersEdited = false;
    _groupSlots = _cloneSlots(_restoredMembers);
    _renderSlots();
    // 文件夹与场景也按上次；上次的已有文件夹不在了退回默认文件夹（_restoreWorkspace 的规则）。
    _meetingWorkspaceMode = last.workspace?.mode || 'default';
    _meetingWorkspace = null;
    _paintWorkspace();
    _restoreWorkspace(last.workspace);
    await Promise.all([_workspaceReady, _sceneReady]);
    const scene = _modalEl.querySelector('#mcm-scene-hint');
    if (scene) scene.value = last.sceneHint && [...scene.options].some(o => o.value === last.sceneHint) ? last.sceneHint : '';
    if (fromShortcut) {
      _note(`已按上次填好（${GROUP_MODES[mode].name}，成员可以改文件），确认无误按 Enter 开群`);
      _modalEl.querySelector('.mcm-create')?.focus({ preventScroll: true });
      return;
    }
    await _onCreate();
  } catch (error) {
    _note(`按上次开群没成：${error && error.message ? error.message : error}`);
  } finally {
    _quickBusy = false;
    if (go) { go.textContent = '一键开群'; go.disabled = _createRunning; }
  }
}
function _resetRecommended() {
  if (_createRunning) { _note('正在开群，完成前不能改配置'); return; }
  _membersEdited = true;
  _closeMemberDialog();
  _restoredMembers = null;
  _setGroupMode('dev', { quiet: true });
  _groupSlots = _cloneSlots(_defaultGroupMembers());
  _meetingWorkspaceMode = 'default';
  _meetingWorkspace = null;
  ++_workspaceRestore;
  _paintWorkspace();
  _renderSlots();
  _note('已恢复推荐配置：成员和文件夹回到默认');
}
function _memberDetailOpen() {
  const overlay = document.getElementById('member-detail-modal');
  return !!(overlay && !overlay.hidden && overlay.style.display !== 'none');
}
function _paintF2() {
  if (!_modalEl || !_modalEl.querySelector('.mcm-f2')) return;
  // 只是画界面：哪一块画不出来（如测试替身里没有这块 DOM）不影响建群逻辑。
  for (const paint of [_paintLeft, _paintTemplates, _paintMode, _paintSummary, _paintQuick]) {
    try { paint(); } catch (error) { console.warn('[meeting-create] F2 界面刷新失败:', paint.name, error && error.message); }
  }
}
// 开群进度：每一步的状态和已用时间；失败停在出错那一步。
function _paintProgress() {
  const host = _modalEl && _modalEl.querySelector('#mcm-f2-progress');
  if (!host) return;
  host.hidden = !_createSteps;
  if (!_createSteps) { host.innerHTML = ''; return; }
  const waitUi = require('./wait-progress');
  host.innerHTML = _createSteps.map((step, i) => {
    const mark = step.state === 'done' ? '✓' : step.state === 'fail' ? '!' : step.state === 'run' ? '' : String(i + 1);
    const body = step.state === 'run' ? waitUi.waitHtml({ label: step.label, verb: '已用', from: step.at }) : _escapeHtml(step.label);
    return `<span class="mcm-f2-step ${step.state}"><i>${mark}</i>${body}</span>`;
  }).join('<span class="mcm-f2-step-sep" aria-hidden="true">›</span>');
}
function _step(key, state) {
  if (!_createSteps) return;
  for (const step of _createSteps) {
    if (step.key === key) { step.state = state; if (state === 'run') step.at = Date.now(); }
    else if (state === 'run' && step.state === 'run') step.state = 'done';
  }
  _paintProgress();
}
function _paintCreateButton(state) {
  const btn = _modalEl && _modalEl.querySelector('.mcm-create');
  if (!btn) return;
  if (state === 'busy') return;
  btn.innerHTML = `${state === 'retry' ? '重试开群' : '开群'}<small>Enter</small>`;
}

function _ensureModal() {
  if (_modalEl && document.body.contains(_modalEl)) return _modalEl;
  _modalEl = document.createElement('div');
  _modalEl.id = 'meeting-create-modal';
  _modalEl.className = 'mcm-overlay';
  _modalEl.style.display = 'none';
  _modalEl.innerHTML = `
    <div class="mcm-dialog mcm-f2" role="dialog" aria-labelledby="mcm-title-text">
      <div class="mcm-header">
        <span class="mcm-title" id="mcm-title-text">新建<span id="mcm-mode-label">AI 群聊</span></span>
        <button class="mcm-close" aria-label="关闭">×</button>
      </div>
      <div class="mcm-f2-body">
        <aside class="mcm-f2-left" aria-label="能进群的 AI">
          <div class="mcm-f2-kinds">
            <div class="mcm-f2-grp"><span>点一下加进群 · 已装好</span><b id="mcm-f2-ready-count"></b></div>
            <div class="mcm-f2-list" id="mcm-f2-ready" role="group" aria-label="已装好的 AI"></div>
            <div class="mcm-f2-grp" id="mcm-f2-repair-head" hidden><span>需要处理</span><b id="mcm-f2-repair-count"></b></div>
            <div class="mcm-f2-list" id="mcm-f2-repair" role="group" aria-label="已安装但需要处理的 AI" hidden></div>
            <div class="mcm-f2-grp" id="mcm-f2-missing-head" hidden><span>${companyApi.isCompany() ? '一键安装（公司内源）' : '未安装'}</span><b id="mcm-f2-missing-count"></b></div>
            <div class="mcm-f2-list" id="mcm-f2-missing" role="group" aria-label="还没装的 AI" hidden></div>
            <div class="mcm-f2-unsupported" id="mcm-f2-unsupported" hidden></div>
          </div>
          <div class="mcm-f2-tpls" id="mcm-f2-tpls" role="group" aria-label="模板"></div>
        </aside>
        <section class="mcm-f2-right">
          <div class="mcm-body">
            <p class="mcm-team-tip" id="mcm-team-tip" hidden>群聊适合自己挑几个 AI 同场讨论、对比看法。只想把一件事分给几个 AI 做完，更推荐新开一个 CodeAgent 会话、说一句「需要的话组队做」，它会自己当负责人招队友，单个账号也行。</p>
            <div class="mcm-f2-quick" id="mcm-f2-quick" hidden>
              <span class="mcm-f2-quick-icon" aria-hidden="true">⚡</span>
              <strong>按上次配置一键开群</strong>
              <span class="mcm-f2-quick-desc" id="mcm-f2-quick-desc"></span>
              <kbd>Ctrl+Shift+N</kbd>
              <button type="button" class="mcm-f2-btn primary" id="mcm-f2-quick-go">一键开群</button>
            </div>
            <div class="mcm-f2-title"><span class="mcm-f2-badge" aria-hidden="true">群</span><div><h2>AI 群聊</h2><small>挑几个 AI 同场讨论，或分工一起改文件。</small></div></div>
            <div class="mcm-f2-row" data-mcm-row="members">
              <div class="mcm-f2-lbl">群成员<small id="mcm-f2-count"></small></div>
              <div class="mcm-f2-cell">
                <div class="mcm-f2-cards"><div class="mcm-slots"></div><button type="button" class="mcm-add-member" id="mcm-add-member"><span aria-hidden="true">＋</span><span class="mcm-f2-add-text">加成员</span></button></div>
                <div class="mcm-member-caption"><strong>成员配置</strong><span>点成员卡改 AI、模型和设置；同一种 AI 可以加多位。</span></div>
                <div class="mcm-members-missing" id="mcm-members-missing" role="status" hidden><span></span><button type="button" class="mcm-workspace-button" id="mcm-members-missing-go">去新建会话</button></div>
              </div>
            </div>
            <div class="mcm-f2-row" data-mcm-row="mode">
              <div class="mcm-f2-lbl">负责人</div>
              <div class="mcm-f2-cell mcm-f2-inline">
                <div class="mcm-f2-seg" id="mcm-f2-mode" aria-label="负责人模式"></div>
                <label class="mcm-f2-pill" id="mcm-f2-lead-wrap" hidden><span>队长</span><select id="mcm-f2-lead" aria-label="队长"></select></label>
                <div class="mcm-scene mcm-f2-pill" id="mcm-scene-row" hidden>
                  <label class="mcm-scene-caption" for="mcm-scene-hint">场景</label>
                  <select id="mcm-scene-hint" aria-label="群聊场景"><option value="">按话题自动</option></select>
                </div>
                <div class="mcm-orch-row" id="mcm-orch-row" hidden>
                  <label class="mcm-orch-switch"><input type="checkbox" id="mcm-orch-toggle" role="switch"><span class="mcm-orch-track" aria-hidden="true"></span><strong>负责人</strong></label>
                  <span class="mcm-orch-hint" id="mcm-orch-hint"></span>
                  <div class="mcm-orch-options" id="mcm-orch-options" hidden><span class="mcm-orch-note">模型由你选择；目标、分工、时间与停止条件直接在群聊中描述。成员有事可随时叫醒负责人；成员之间的交流由负责人安排。</span></div>
                </div>
              </div>
            </div>
            <div class="mcm-f2-mode-note" id="mcm-f2-mode-note" role="note"></div>
            <div class="mcm-f2-row" data-mcm-row="topic">
              <div class="mcm-f2-lbl">话题或任务</div>
              <div class="mcm-f2-cell mcm-f2-topic-cell">
                <textarea id="mcm-f2-topic" class="mcm-f2-topic" placeholder="可选：写下要大家讨论或一起做的事，开群后自动发到群里；空着也能开群"></textarea>
                <div class="mcm-name-row mcm-f2-name">
                  <label class="mcm-name-label" for="mcm-title-input">群名（可选）</label>
                  <input id="mcm-title-input" class="mcm-title-input" type="text" maxlength="40" placeholder="最多 40 字" autocomplete="off">
                  <small>不填就自动编号</small>
                </div>
              </div>
            </div>
            <div class="mcm-f2-row mcm-workspace-block" data-mcm-row="dir">
              <div class="mcm-f2-lbl mcm-workspace-caption">工作文件夹</div>
              <div class="mcm-f2-cell">
                <div class="mcm-f2-dir">
                  <div class="mcm-workspace-choices mcm-f2-seg" role="radiogroup" aria-label="选择群聊工作文件夹">
                    <button type="button" class="mcm-workspace-choice selected" data-mcm-workspace-mode="default" role="radio" aria-checked="true" title="开在默认文件夹，各会话的文件互相可见"><strong>默认</strong><small>各会话文件互相可见</small></button>
                    <button type="button" class="mcm-workspace-choice" data-mcm-workspace-mode="scratch" role="radio" aria-checked="false" title="新建一个空文件夹，全员共用"><strong>临时</strong><small>新建空文件夹</small></button>
                    <button type="button" class="mcm-workspace-choice" data-mcm-workspace-mode="existing" role="radio" aria-checked="false" title="选择电脑上已有的文件夹"><strong>已有</strong><small>电脑上已有的文件夹</small></button>
                  </div>
                  <div class="mcm-workspace-existing" id="mcm-workspace-existing" hidden><code id="mcm-workspace-path">尚未选择</code><button type="button" class="mcm-workspace-button" id="mcm-project-library-button" aria-haspopup="listbox" aria-expanded="false" aria-controls="mcm-project-library" title="已整理过的项目，按最近活跃排序，点一下即选"${PROJECT_LIBRARY ? '' : ' style="display:none"'}>项目库 ▾</button><button type="button" class="mcm-workspace-button" id="mcm-workspace-button">选择文件夹…</button></div>
                  <span class="mcm-f2-dir-note" id="mcm-f2-dir-note"></span>
                </div>
                <div class="mcm-project-library" id="mcm-project-library" role="listbox" aria-label="项目库" hidden></div>
              </div>
            </div>
            <details class="mcm-advanced" id="mcm-advanced">
              <summary>高级</summary>
              <label class="mcm-advanced-row"><span>回答来源</span><select id="mcm-answer-source" aria-label="回答来源">
                <option value="">直接取卡片回答（默认）</option>
                <option value="file">让成员写回答文件</option>
              </select><small>卡片方式的成员默认由 Hub 从回答里直接取；出问题时可切回老办法，让成员自己把回答写进文件。</small></label>
              <label class="mcm-advanced-row"><span>成员权限模式</span><select id="mcm-member-permission-mode" aria-label="成员权限模式">
                <option value="">跟随全局设置（默认开放全部权限）</option>
                <option value="open">开放全部权限</option>
                <option value="safe">安全模式（拦截高危操作）</option>
              </select><small>默认开放全部权限，避免成员执行正常命令被拦截；切到「安全模式」后将启用高危命令守卫（含命令替换防绕过），牺牲部分权限换取安全。</small></label>
            </details>
          </div>
          <div class="mcm-f2-progress" id="mcm-f2-progress" role="status" aria-live="polite" hidden></div>
          <div class="mcm-footer">
            <button type="button" class="mcm-f2-reset" id="mcm-f2-reset" title="成员和文件夹回到推荐配置">↺ 恢复推荐</button>
            <span class="mcm-f2-summary" id="mcm-f2-summary"></span>
            <button class="mcm-cancel">取消</button>
            <button type="button" class="mcm-f2-btn" id="mcm-f2-bg" hidden title="关掉启动中心，群聊在后台继续创建，建好后自动打开">放到后台</button>
            <button type="button" class="mcm-create mcm-primary">开群</button>
          </div>
        </section>
      </div>
    </div>
  `;
  document.body.appendChild(_modalEl);
  _bindEvents();
  return _modalEl;
}

function _setOrchestration(on) {
  _orchestrationOn = ADVANCED_GROUP && !!on;
  if (!_modalEl) return;
  const toggle = _modalEl.querySelector('#mcm-orch-toggle');
  if (toggle) toggle.checked = _orchestrationOn;
  _modalEl.querySelector('#mcm-orch-row')?.classList.toggle('on', _orchestrationOn);
  const options = _modalEl.querySelector('#mcm-orch-options');
  if (options) options.hidden = !_orchestrationOn;
  const caption = _modalEl.querySelector('.mcm-member-caption span');
  if (caption) {
    if (!caption.dataset.plainText) caption.dataset.plainText = caption.textContent;
    caption.textContent = _orchestrationOn
      ? '成员 1 为负责人（懂项目、定方案、审查验收），其余为工作成员。任意模型均可；目标、分工和停止条件用自然语言说明。'
      : caption.dataset.plainText;
  }
  const hint = _modalEl.querySelector('#mcm-orch-hint');
  if (hint && PLAIN_COPY && !_orchestrationOn) hint.textContent = '打开后成员 1 当负责人：你只和它对话，它来拆任务、分工和审查。';
  else if (hint) hint.textContent = _orchestrationOn
    ? '已开启：成员 1 当负责人。它亲自定方案、分工、审查与核实，具体实现交给你选好的成员；成员间交流由它安排。'
    : '打开后成员 1 当负责人：你只和它对话，它像懂技术的领导一样拆解任务、给成员分工、审查交付并核实关键证据；具体实现交给成员。目标与停止条件直接用自然语言说明。';
  _renderSlots();
}

function _orchestrationPayload() {
  if (!_orchestrationOn || !_modalEl) return null;
  return { enabled: true, settings: { coordination: 'star' } };
}

function _bindEvents() {
  const slots = _modalEl.querySelector('.mcm-slots');
  slots.addEventListener('change', () => { _membersEdited = true; }, true);
  slots.addEventListener('click', event => {
    if (event.target.closest('[data-remove-member]')) _membersEdited = true;
  }, true);
  _modalEl.querySelector('.mcm-close').addEventListener('click', closeMeetingCreateModal);
  _modalEl.querySelector('.mcm-cancel').addEventListener('click', closeMeetingCreateModal);
  _modalEl.querySelector('.mcm-create').addEventListener('click', (event) => {
    event.preventDefault();
    void _onCreate();
  });
  _modalEl.querySelector('#mcm-members-missing-go').addEventListener('click', _goSessionTab);
  _modalEl.querySelector('#mcm-add-member').addEventListener('click', () => {
    _syncGroupSlotsFromDom();
    _addMemberOfKind(_nextGroupMemberKind());
  });
  // ── F2 新增的控件 ──
  _modalEl.querySelector('.mcm-f2-left').addEventListener('click', event => {
    const add = event.target.closest('[data-mcm-add-kind]');
    if (_createRunning) { _note('正在开群，完成前不能改配置'); return; }
    if (add) { if (add.getAttribute('aria-disabled') !== 'true') _addMemberOfKind(add.dataset.mcmAddKind); else _note(`最多 ${GROUP_MAX} 位成员`); return; }
    const install = event.target.closest('[data-mcm-install-kind]');
    if (install) { _installKind(install.dataset.mcmInstallKind, !!install.closest('#mcm-f2-repair')); return; }
    const tpl = event.target.closest('[data-mcm-template]');
    if (tpl) _applyTemplate(tpl.dataset.mcmTemplate);
  });
  _modalEl.querySelector('#mcm-f2-mode').addEventListener('click', event => {
    const button = event.target.closest('[data-mcm-lead]');
    if (!button || button.disabled) return;
    _membersEdited = true;
    _setGroupMode(_groupMode === 'lead' ? 'dev' : 'lead');
  });
  _modalEl.querySelector('#mcm-f2-lead').addEventListener('change', event => {
    // 队长就是成员 1：选谁当队长就把谁挪到第一位。开群中不改。
    if (_createRunning) { event.target.value = '0'; return; }
    _syncGroupSlotsFromDom();
    const i = Number(event.target.value);
    if (i > 0 && _groupSlots[i]) { _membersEdited = true; _groupSlots.unshift(_groupSlots.splice(i, 1)[0]); _closeMemberDialog(); _renderSlots(); }
  });
  _modalEl.querySelector('#mcm-f2-quick-go').addEventListener('click', () => { void _quickCreate(); });
  _modalEl.querySelector('#mcm-f2-reset').addEventListener('click', _resetRecommended);
  _modalEl.querySelector('#mcm-f2-bg').addEventListener('click', () => {
    _backgrounded = true;
    _toast('群聊在后台继续创建，建好后自动打开');
    if (window.LaunchCenter && typeof window.LaunchCenter.close === 'function') window.LaunchCenter.close();
    else closeMeetingCreateModal();
  });
  _modalEl.querySelector('#mcm-title-input').addEventListener('input', () => _paintSummary());
  // Enter 开群（话题框里 Shift+Enter 换行）；下拉、按钮、弹层里的 Enter 照常。
  _modalEl.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.isComposing) return;
    const target = event.target;
    if (target.closest && target.closest('#group-member-dialog, .mcm-project-library, select, button, details, #member-detail-modal, .launch-select-popover')) return;
    if (_memberDetailOpen() || _memberDialogOpen()) return;
    if (target.tagName === 'TEXTAREA' && target.id !== 'mcm-f2-topic') return;
    event.preventDefault();
    event.stopPropagation();
    void _onCreate();
  });
  if (typeof window.addEventListener === 'function') window.addEventListener('launch-center:painted', () => {
    // 体检完只刷新候选工具，保留已经输入的话题、成员和分工。
    if (_modalEl && _modalEl.style.display !== 'none' && !_createRunning) _paintLeft();
  });
  if (typeof window.addEventListener === 'function') window.addEventListener('launch-center:intent', event => {
    if (event?.detail?.intent !== 'group') _closeMemberDialog();
  });
  window.LaunchTabQuick = Object.assign(window.LaunchTabQuick || {}, { group: () => _quickCreate({ fromShortcut: true }) });
  _modalEl.querySelectorAll('[data-mcm-workspace-mode]').forEach(button => {
    button.addEventListener('click', () => {
      const requested = button.getAttribute('data-mcm-workspace-mode');
      ++_workspaceRestore; // 用户亲手切了目录方式：取消还在路上的「恢复上次目录」
      _meetingWorkspaceMode = requested === 'existing' || requested === 'scratch' ? requested : 'default';
      _paintWorkspace();
      // 切到「选择已有路径」还没选过目录时，先展开项目库让用户点选；
      // 只有项目库确实是空的才回落到系统文件夹对话框（老行为）。
      if (_meetingWorkspaceMode === 'existing' && !_meetingWorkspace) {
        _toggleProjectLibrary(true);
        void _loadProjectLibrary().then(items => {
          if (_meetingWorkspaceMode !== 'existing' || _meetingWorkspace) return;
          if (!items.length) {
            _projectLibraryOpen = false;
            _renderProjectLibrary();
            return _chooseMeetingExistingWorkspace();
          }
          return undefined;
        }).catch(err => _showError(`选择目录失败：${err && err.message ? err.message : String(err)}`));
      }
    });
  });
  _modalEl.querySelector('#mcm-project-library-button').addEventListener('click', () => {
    _toggleProjectLibrary();
  });
  _modalEl.querySelector('#mcm-workspace-button').addEventListener('click', () => {
    _projectLibraryOpen = false;
    _renderProjectLibrary();
    void _chooseMeetingExistingWorkspace().catch(err => _showError(`选择目录失败：${err && err.message ? err.message : String(err)}`));
  });
  _modalEl.querySelector('#mcm-orch-toggle').addEventListener('change', event => {
    _syncGroupSlotsFromDom();
    _setOrchestration(event.target.checked);
  });
  _modalEl.addEventListener('click', (e) => {
    if (!_presentation.embedded && e.target === _modalEl) closeMeetingCreateModal();
  });
}

async function _onCreate() {
  if (_creating) return;
  const createBtn = _modalEl && _modalEl.querySelector('.mcm-create');
  if (!createBtn) return;
  _creating = true;
  _createRunning = true;
  _backgrounded = false;
  _closeMemberDialog();
  createBtn.disabled = true;
  createBtn.setAttribute('aria-busy', 'true');
  // 点下去立刻有变化：按钮变「正在开群…」，下方出分步进度。
  createBtn.textContent = '正在开群…';
  _clearError();
  const topic = (_modalEl.querySelector('#mcm-f2-topic')?.value || '').trim();
  _createSteps = [
    { key: 'check', label: '核对成员和模型', state: 'run', at: Date.now() },
    { key: 'dir', label: '准备工作文件夹', state: 'wait' },
    { key: 'members', label: '创建成员会话', state: 'wait' },
    { key: 'open', label: topic ? '打开群聊并发出话题' : '打开群聊', state: 'wait' },
  ];
  _paintProgress();
  const summary = _modalEl.querySelector('#mcm-f2-summary');
  if (summary) summary.textContent = '';
  const bgBtn = _modalEl.querySelector('#mcm-f2-bg');
  if (bgBtn) bgBtn.hidden = false;
  let stopTick = () => {};
  _modalEl.querySelector('.mcm-f2')?.classList?.toggle?.('busy', true);
  _note('正在开群，完成前不能改配置');
  _paintF2();
  let failedStep = 'check';
  try {
    stopTick = require('./wait-progress').startWaitTicker(() => _modalEl && _modalEl.querySelector('#mcm-f2-progress'),
      { isActive: () => !!(_modalEl && _modalEl.style.display !== 'none') });
    // 即使用户在模型目录异步返回前立刻点创建，也要先用真实目录重新归一化。
    // 否则 gpt-5.5 可能把 fallback 里的 max 带进 CLI（该模型真实只支持到 xhigh）。
    // 记住的目录、场景还在恢复：等它们落定再读，免得误弹选目录框或把场景记成空。
    await Promise.all([_membersReady, window.WorkspaceController.loadSessionDefaults(), _workspaceReady, _sceneReady]);
    // 沿用上次成员且没动过：按真实模型目录重新归一化记住的值，不读清单到之前画在界面上的回落值。
    const untouched = _restoredMembers && !_membersEdited;
    if (!untouched) _syncGroupSlotsFromDom({ strict: true });
    // 上次点名的 API 来源没了：说清楚、停下，不按同名模型换到别的线路上开群。
    (untouched ? _restoredMembers : _groupSlots).forEach((member, i) => {
      const problem = window.WorkspaceController.memberSourceProblem?.(member);
      if (problem) throw new Error(`成员 ${i + 1}：${problem}，请重新选择模型`);
    });
    if (untouched) _groupSlots = _cloneSlots(_restoredMembers);
    _renderSlots();
    // 读取 DOM 也必须在 try 内。历史状态或第三方样式脚本一旦留下残缺 slot / 未选
    // scene，旧代码会在 invoke 之前同步 throw，界面上就像按钮完全没反应。
    const slots = Array.from(_modalEl.querySelectorAll('.mcm-slot')).map((el, i) => {
      const spec = _readSlotSpec(el, i, { strict: true });
      if (spec.kind === 'deepseek-claude') {
        const st = window.WorkspaceController.deepseekRouteStatus?.(spec.deepseekRoute) || { available: true };
        if (!st.available) throw new Error(`成员 ${i + 1}：${deepseekProfile.ROUTES[spec.deepseekRoute].label}不可用：${st.reason}；请改选另一种接入方式`);
      }
      // 群聊一律开发模式：主进程不再给成员设只读，成员规格里也不再写 memberWritable（E7）。
      const detail = spec.detail;
      return {
        index: i,
        kind: spec.kind,
        ...window.WorkspaceController.buildSessionTuningOpts(spec.kind, spec.model, spec),
        ...(spec.kind === 'deepseek-claude' ? { deepseekRoute: spec.deepseekRoute } : {}),
        // 详细配置：没改过就不带，成员创建参数与改版前一致。
        ...(detail ? { detail } : {}),
        ...(spec.mcpProfileExplicit ? { mcpProfileExplicit: true } : {}),
        // 手动选过思考强度的标记随档位交给主进程，之后打开「详细配置」才显示实际在跑的档位（#2990）。
        ...require('./member-detail-modal').editEffortFlags(spec),
      };
    });
    if (!slots.length) throw new Error('请至少保留一个群聊成员');
    if (slots.length > GROUP_MAX) throw new Error(`最多 ${GROUP_MAX} 位成员，请先移出几位`);
    const orchestration = _orchestrationPayload();
    if (orchestration && slots.length < 2) throw new Error('负责人模式至少需要队长和一位干活的成员；请点左栏的 AI 再加一位');
    const sceneHint = _modalEl.querySelector('#mcm-scene-hint').value;
    const titleInput = _modalEl.querySelector('#mcm-title-input');
    const title = titleInput ? titleInput.value.trim() : '';

    // 成员选了 Claude Code / Codex / DSH 的公司模型或自有来源：和启动中心一样先把来源切好。
    await window.WorkspaceController.prepareCompanyMembers(slots);
    failedStep = 'dir';
    _step('dir', 'run');
    const workspace = await _syncWorkspace();
    failedStep = 'members';
    _step('members', 'run');
    if (_createSteps) _createSteps.find(s => s.key === 'members').label = `创建 ${slots.length} 位成员会话`;
    _paintProgress();
    let meeting;
    meeting = await ipcRenderer.invoke('create-meeting', {
      mode: 'general',
      scene: 'general',
      sceneHint: _sceneHints.some(s => s.id === sceneHint) ? sceneHint : '',
      slots,
      title,
      groupChat: _isGroupChat,
      groupMode: _isGroupChat ? 'deliberation' : null,
      groupRecentRawN: 5,
      participants: _isGroupChat ? (orchestration ? [slots[0].index] : slots.map((_, i) => i)) : null,
      workspace: workspace.path,
      workspaceLabel: workspace.label,
      workspaceDraft: !!workspace.draft,
      serialWorkflow: null,
      ...(orchestration ? { orchestration } : {}),
      ...(_modalEl.querySelector('#mcm-answer-source')?.value === 'file' ? { answerSource: 'file' } : {}),
      ...((() => { const v = _modalEl.querySelector('#mcm-member-permission-mode')?.value; return v === 'open' || v === 'safe' ? { memberPermissionMode: v } : {}; })()),
    });
    // 是否点过「放到后台」：在这里取，建好后的收尾按它决定关启动中心还是提示。
    const background = _backgrounded;
    _backgrounded = false;
    failedStep = 'open';
    _step('open', 'run');
    if (!meeting || !meeting.id) throw new Error('create-meeting returned empty meeting');
    try {
      _lastGroup.remember(_storage(), {
        members: _groupSlots,
        workspaceMode: _meetingWorkspaceMode,
        workspace: _meetingWorkspace,
        sceneHint: _sceneHints.some(s => s.id === sceneHint) ? sceneHint : '',
        orchestration: !!orchestration,
        groupMode: _groupMode,
      });
    } catch (error) { console.warn('[meeting-create] 记住本次选择失败:', error && error.message); }
    const onCreated = _presentation.onCreated;
    // 放到后台时启动中心已关（onCreated 被清掉）：若用户又打开了启动中心、正停在群聊页，建好后替他关掉，免得群聊被挡在后面。
    _creating = false;
    _createRunning = false;
    _createSteps = null;
    _lastFailed = null;
    closeMeetingCreateModal();
    try {
      if (background) {
        const menu = document.getElementById('new-session-menu');
        if (menu && menu.style.display !== 'none' && window.LaunchCenter?.getActiveIntent?.() === 'group') window.LaunchCenter.close();
        else _toast(`群聊「${meeting.title || '新群聊'}」已建好`);
      }
    } catch { /* 只是收尾提示 */ }
    if (typeof onCreated === 'function') {
      try { onCreated(meeting); } catch (error) { console.error('[meeting-create] onCreated failed', error); }
    }
    window.__revealCreatedMeeting?.(meeting.id);
    if (typeof selectMeeting === 'function') selectMeeting(meeting.id);
    else if (typeof window.selectMeeting === 'function') window.selectMeeting(meeting.id);
    // 话题：群聊打开后按用户在输入框里点发送的同一条路发出去；发不出就留在输入框里并说明。
    try { _sendTopic(meeting.id, topic); } catch (error) { console.warn('[meeting-create] 话题发送失败:', error && error.message); }
  } catch (e) {
    console.error('[meeting-create-modal] create failed:', e);
    const message = (e && e.message) ? e.message : String(e);
    _step(failedStep, 'fail');
    _showError(message);
    _creating = false;
    _createRunning = false;
    createBtn.disabled = false;
    createBtn.removeAttribute('aria-busy');
    _paintCreateButton('retry');
    if (bgBtn) bgBtn.hidden = true;
    // 放到后台后失败：面板看不见，先用提示条说一声；下次打开群聊页再把原因和停在哪一步显示出来。
    if (_backgrounded || !_modalEl || _modalEl.style.display === 'none') {
      _backgrounded = false;
      _lastFailed = { message, steps: _createSteps ? _createSteps.map(step => ({ ...step })) : null };
      _toast(`后台开群没成：${require('./ipc-error-text').cleanIpcError(message)}。打开「AI 群聊」可以重试`, 'error');
    }
    _renderSlots();
  } finally {
    stopTick();
    _creating = _createRunning;
    _modalEl?.querySelector('.mcm-f2')?.classList?.toggle?.('busy', false);
    const note = _modalEl && _modalEl.querySelector('#mcm-f2-mode-note');
    if (note && note.dataset) delete note.dataset.custom;
    if (_modalEl) _paintF2();
  }
}

function _sendTopic(meetingId, topic, { ensured = false } = {}) {
  if (!topic) return;
  const keepInPanel = reason => {
    // 群聊那边也没存下：话题留给启动中心，下次打开群聊页写回话题框。
    _unsentTopic = topic;
    _toast(`群已建好，话题没能自动发出${reason ? `（${reason}）` : ''}；原文留在启动中心「AI 群聊」的话题框里`, 'warn');
  };
  // 群聊页脚本按需加载（包5#3）：刚建好群、群聊页还没加载时先加载再发话题。
  // 与打开群聊共用同一次加载和同一张提示条；已加载好时立即返回。
  if (!ensured && typeof window.__hubEnsureMeetingRoom === 'function') {
    Promise.resolve().then(() => window.__hubEnsureMeetingRoom())
      .then(room => (room ? _sendTopic(meetingId, topic, { ensured: true }) : keepInPanel('群聊页还没准备好')))
      .catch(error => keepInPanel(error && error.message ? `群聊页面没加载出来：${error.message}` : '群聊页面没加载出来'));
    return;
  }
  let pending;
  try { pending = window.MeetingRoom && typeof window.MeetingRoom.sendText === 'function' ? window.MeetingRoom.sendText(meetingId, topic) : null; }
  catch (error) { keepInPanel(error && error.message); return; }
  if (!pending) { keepInPanel('群聊页还没准备好'); return; }
  void Promise.resolve(pending).then(result => {
    if (result && result.ok) { _unsentTopic = ''; return; }
    if (result && result.drafted) _toast(`群已建好，话题没能自动发出${result.reason ? `（${result.reason}）` : ''}，已放在这个群的输入框里，按发送即可`, 'warn');
    else keepInPanel(result && result.reason);
  }).catch(error => keepInPanel(error && error.message ? error.message : String(error)));
}

function _showError(text) {
  let bar = _modalEl.querySelector('.mcm-error');
  if (!bar) {
    bar = document.createElement('div');
    bar.className = 'mcm-error';
    const footer = _modalEl.querySelector('.mcm-footer');
    if (footer) footer.before(bar);
  }
  bar.setAttribute('role', 'alert');
  bar.textContent = `开群失败：${require('./ipc-error-text').cleanIpcError(text)}。改好后点「重试开群」。`;
  // 命中已知问题（缺 Kimi / 千问 / DSH 等）：在报错下面给一键补装，装好自动点「重试开群」（审查 P0-3）。
  try {
    const known = require('./hub-error-card').knownHtml({ area: 'session-create', title: '开群失败', details: String(text || '') });
    if (known) { const box = document.createElement('div'); box.className = 'mcm-error-known'; box.innerHTML = known; bar.appendChild(box); }
  } catch { /* 已知问题表读不到：只显示文字 */ }
}

function _clearError() {
  const bar = _modalEl && _modalEl.querySelector('.mcm-error');
  if (bar) bar.remove();
}

function openMeetingCreateModal(mode = 'general', options = {}) {
  if (mode === 'group') {
    _isGroupChat = true;
  } else {
    _isGroupChat = true;
  }
  _ensureModal();
  const embeddedHost = options.embedded === true && options.host && typeof options.host.appendChild === 'function'
    ? options.host
    : null;
  if (embeddedHost) embeddedHost.appendChild(_modalEl);
  else if (_modalEl.parentElement !== document.body) document.body.appendChild(_modalEl);
  _modalEl.classList.toggle('mcm-embedded', !!embeddedHost);
  const dialogEl = _modalEl.querySelector('.mcm-dialog');
  if (dialogEl) {
    dialogEl.setAttribute('role', embeddedHost ? 'group' : 'dialog');
    dialogEl.setAttribute('aria-labelledby', embeddedHost ? 'launch-center-group-title' : 'mcm-title-text');
  }
  _presentation = {
    embedded: !!embeddedHost,
    onCreated: typeof options.onCreated === 'function' ? options.onCreated : null,
  };
  // 群聊还在后台创建（点过「放到后台」后又打开）：原样显示进度，不重置、不重复创建。
  if (_createRunning) { _modalEl.style.display = 'flex'; _paintProgress(); _paintF2(); _bindEsc(); return; }
  // 上次在后台开群失败：成员、模式、文件夹都还是失败时那一套，原样显示原因和停在哪一步，主按钮是「重试开群」。
  if (_lastFailed) {
    const failed = _lastFailed;
    _lastFailed = null;
    _modalEl.style.display = 'flex';
    _createSteps = failed.steps;
    _paintProgress();
    _createSteps = null;
    _showError(failed.message);
    _paintCreateButton('retry');
    _paintF2();
    _bindEsc();
    return;
  }
  _clearError();
  const last = _lastGroup.recall(_storage());
  _orchestrationOn = false;
  _closeMemberDialog();
  _createSteps = null;
  _paintProgress();
  _groupMode = _lastMode(last);
  _setOrchestration(_groupMode === 'lead');
  _resetMembers();
  _sceneReady = _loadSceneHints().catch(() => {});
  _meetingWorkspaceMode = last?.workspace?.mode || 'default';
  _meetingWorkspace = null;
  _projectLibraryOpen = false;
  _paintWorkspace();
  _restoreWorkspace(last?.workspace);
  // 项目库每次开弹窗都重新拉：别的终端刚 commit 过的项目要排到前面来。
  void _loadProjectLibrary(true);

  const modeLabel = _modalEl.querySelector('#mcm-mode-label');
  modeLabel.textContent = 'AI 群聊';

  const titleInput = _modalEl.querySelector('#mcm-title-input');
  if (titleInput) titleInput.value = '';
  const topicInput = _modalEl.querySelector('#mcm-f2-topic');
  if (topicInput) topicInput.value = _unsentTopic || '';
  _unsentTopic = '';
  const modeNote = _modalEl.querySelector('#mcm-f2-mode-note');
  if (modeNote && modeNote.dataset) delete modeNote.dataset.custom;
  const bgBtn = _modalEl.querySelector('#mcm-f2-bg');
  if (bgBtn) bgBtn.hidden = true;
  const answerSource = _modalEl.querySelector('#mcm-answer-source');
  if (answerSource) answerSource.value = '';
  const permMode = _modalEl.querySelector('#mcm-member-permission-mode');
  if (permMode) permMode.value = '';
  const advanced = _modalEl.querySelector('#mcm-advanced');
  if (advanced) advanced.open = false;
  const addBtn = _modalEl.querySelector('#mcm-add-member');
  if (addBtn) addBtn.style.display = '';
  const createBtn = _modalEl.querySelector('.mcm-create');
  _creating = false;
  createBtn.disabled = false;
  createBtn.removeAttribute('aria-busy');
  _paintCreateButton('idle');
  _modalEl.style.display = 'flex';
  _paintF2();
  // 单会话与群聊共用 codex-cli 的模型目录。目录异步返回后保留用户已选值重绘，
  // 让 gpt-5.6 的 ultra / Fast 与旧模型的较短枚举始终准确。
  void window.WorkspaceController.loadSessionDefaults().then(() => {
    if (!_modalEl || _modalEl.style.display === 'none') return;
    // 沿用上次成员且还没动过：按真实模型目录重新归一化记住的值，免得目录到之前被回落成默认模型。
    if (_restoredMembers && !_membersEdited) _groupSlots = _cloneSlots(_restoredMembers);
    else _syncGroupSlotsFromDom();
    _renderSlots();
  }).catch(error => console.warn('[meeting-create] 默认模型没读到，先用当前显示的：', error?.message));
  _bindEsc();
}

// 独立弹窗（首页海报打开的）按 Esc 关闭；嵌入启动中心时由启动中心管。
function _bindEsc() {
  if (_escListener) document.removeEventListener('keydown', _escListener);
  _escListener = null;
  if (!_presentation.embedded) {
    _escListener = (e) => {
      if (e.key === 'Escape' && !e.target?.closest?.('dialog[open]') && _modalEl.style.display !== 'none' && !_memberDialogOpen() && !_memberDetailOpen()) closeMeetingCreateModal();
    };
    document.addEventListener('keydown', _escListener);
  }
}

// 上次选的已有目录：还在就重新登记拿到 tier/label 后显示；不在了（或读不到）退回默认工作目录，不报错。
let _workspaceRestore = 0;
let _workspaceReady = Promise.resolve();
let _sceneReady = Promise.resolve();
function _restoreWorkspace(saved) {
  const token = ++_workspaceRestore;
  _workspaceReady = Promise.resolve();
  if (!saved || saved.mode !== 'existing' || !saved.workspace?.path) return;
  const fallback = () => {
    if (token !== _workspaceRestore || _meetingWorkspace) return;
    if (_meetingWorkspaceMode === 'existing') { _meetingWorkspaceMode = 'default'; _paintWorkspace(); }
  };
  _workspaceReady = require('node:fs').promises.access(saved.workspace.path)
    .then(() => ipcRenderer.invoke('workspace:select', saved.workspace.path))
    .then(workspace => {
      if (token !== _workspaceRestore || _meetingWorkspace || _meetingWorkspaceMode !== 'existing') return;
      if (!workspace || !workspace.path) return fallback();
      _meetingWorkspace = { ...workspace, label: workspace.label || saved.workspace.label };
      _paintWorkspace(_meetingWorkspace);
    })
    .catch(fallback);
}

function closeMeetingCreateModal() {
  _memberDetail?.close();
  // 成员配置弹窗也一起关：否则它挂在窗口上的 Esc 监听和读取计时会留下来，吞掉下一次 Esc。
  _closeMemberDialog();
  ++_membersLoad;
  ++_workspaceRestore;
  if (_modalEl) _modalEl.style.display = 'none';
  if (_escListener) {
    document.removeEventListener('keydown', _escListener);
    _escListener = null;
  }
  _presentation = { embedded: false, onCreated: null };
}

// 已有群聊用的入口（群聊页的「+ 成员」与成员菜单调用）：和建群弹窗同一个「详细配置」。
// addMember：先选详细配置再加人；返回 add-meeting-sub 的结果，用户取消返回 null。
async function _addMemberWithDetail(meetingId, kind) {
  await window.WorkspaceController.loadSessionDefaults();
  const base = _normalizeSlotSpec({ kind });
  const spec = await _memberDetailModal().open({ kind: base.kind, spec: base, mode: 'create', title: `新成员 · ${_memberLabel(base.kind)} · 详细配置` });
  if (!spec) return null;
  const opts = window.WorkspaceController.buildSessionTuningOpts(spec.kind, spec.model, spec);
  // 点名了 API 源的成员不改全局来源设置（memberSaveRequests 按 companyGatewayId 跳过）。
  await window.WorkspaceController.prepareCompanyMembers([{ kind: spec.kind, model: opts.model, ...(opts.companyGatewayId ? { companyGatewayId: opts.companyGatewayId } : {}) }]);
  if (spec.kind === 'deepseek-claude' || (spec.kind === 'deepseek-acp' && spec.deepseekRoute)) opts.deepseekRoute = spec.deepseekRoute;
  if (spec.detail) opts.detail = spec.detail;
  if (spec.mcpProfileExplicit) opts.mcpProfileExplicit = true;
  Object.assign(opts, require('./member-detail-modal').editEffortFlags(spec));
  return ipcRenderer.invoke('add-meeting-sub', { meetingId, kind: spec.kind, opts });
}
// editMember：读该成员当前规格，保存后提示「重启该成员后生效」并给「立即重启」。
async function _editMemberDetail(meeting, index) {
  const raw = (meeting && Array.isArray(meeting.slotSpecs) ? meeting.slotSpecs[index] : null) || {};
  const sid = Array.isArray(meeting?.subSessions) ? meeting.subSessions[index] : null;
  // 老群的成员规格没存种类：种类和休眠成员的当前配置都从会话列表里取。
  const listed = !raw.kind && sid && typeof sessions !== 'undefined' ? sessions.get(sid) || null : null;
  const kind = String(raw.kind || listed?.kind || '').replace(/-resume$/, '');
  if (!kind) throw new Error('找不到这位成员的配置');
  await window.WorkspaceController.loadSessionDefaults();
  // 以成员会话当前值为准（模型、思考强度、MCP、速度、权限、目录限制），建群时的旧规格只作兜底；会话已休眠读不到时用规格。
  let live = null;
  try { live = sid ? (await ipcRenderer.invoke('get-sessions') || []).find(session => session && session.id === sid) || null : null; } catch { live = null; }
  live = live || listed;
  const current = live ? {
    // 换过、还没重启生效的模型以它为准：弹窗里看到的是「下次启动用哪个」，想撤回就改选原来的那个再保存。
    ...(live.pendingModel?.id || live.currentModel?.id || live.fixedModel || live.model ? { model: live.pendingModel?.id || live.currentModel?.id || live.fixedModel || live.model } : {}),
    ...(live.effort ? { effort: live.effort } : {}),
    // 会话记录里的档就是它下次启动会用的档：如实显示（None 记成显式，界面不再改成 full）。
    ...(live.mcpProfile ? { mcpProfile: live.mcpProfile, ...(live.mcpProfile === 'none' ? { mcpProfileExplicit: true } : {}) } : {}),
    ...(kind === 'claude' ? { fastMode: live.fastMode !== false } : {}),
    ...(live.codexSpeedTier ? { codexSpeedTier: live.codexSpeedTier } : {}),
    ...(live.deepseekRoute ? { deepseekRoute: live.deepseekRoute } : {}),
  } : {};
  const detail = { ...(raw.detail || {}) };
  if (live) {
    if (live.permissionMode && live.permissionMode !== 'bypassPermissions') detail.permissionMode = live.permissionMode; else delete detail.permissionMode;
    if (live.workspaceGuard === true) detail.workspaceGuard = true; else delete detail.workspaceGuard;
    // DSH 成员如实显示它实际在走的运行方式：老用户升级前按默认建的终端成员，升级后（DSH 默认改卡片）仍走终端，
    // 不能按新建成员的出厂默认显示成「跟随设置（当前：卡片模式）」（快审 P1，12-16）。会话记录口径见 core/session-manager.js 的 cardRunMode / cardTerminal / cardFallback。
    const actualRun = kind === 'deepseek-acp' && !['card', 'pty'].includes(detail.cardRunMode) ? require('./member-detail-modal').liveCardRunMode(live) : '';
    if (actualRun) detail.cardRunMode = actualRun;
  }
  // 会话实际走的线路（API 源）：模型只在同一线路、同一个源里换，账号页按它判断（换源要移除后重新添加）。
  // 成员已休眠（读不到会话）时按成员规格里记的线路（slotSpecs 存了 companyRoute / companyUpstream / companyGatewayId）。
  // CodeAgent 带上实际运行方式（退回终端、开关翻过时与规格不同），弹窗据此判断权限档能不能选。
  const lineSource = live || raw;
  const line = Object.fromEntries(['companyRoute', 'companyUpstream', 'companyGatewayId', 'cliApiProfileId', ...(kind === 'codeagent' && live ? ['codeagentRunMode'] : [])]
    .filter(key => typeof lineSource[key] === 'string' && lineSource[key]).map(key => [key, lineSource[key]]));
  if (line?.companyUpstream === 'gateway' && !current.companyGatewayId) current.companyGatewayId = line.companyGatewayId || 'default';
  const merged = { ...raw, ...current, kind, ...(Object.keys(detail).length ? { detail } : { detail: undefined }) };
  const hasLine = !!(line && Object.keys(line).length);
  const spec = { ..._normalizeSlotSpec({ ...merged, followDefault: !merged.model, ...(hasLine ? { sessionLine: line } : {}),
    ...require('./member-detail-modal').editEffortFlags(raw) }), ...(hasLine ? { sessionLine: line } : {}) };
  // 它的模型已不在清单里：保留原名，由弹窗标明「不在当前清单里」，不替换成清单第一项（那样改选第一项存不下来）。
  if (merged.model) spec.model = merged.model;
  const sw = meeting.serialWorkflow || null;
  let automated = !!meeting.orchestration?.enabled || meeting.mode === 'dev' || meeting.scene === 'dev'
    || !!(sw && (sw.enabled === true || sw.loop?.enabled === true || sw.fileFlowVersion === 2 || sw.deliveryVersion === 1 || sw.conversationVersion === 1));
  // 小队模式只有主进程看得到；已绑定会话的 CodeAgent 终端成员重启换不了权限。问不到按界面能判断的走。
  let terminal = false;
  try {
    const info = await ipcRenderer.invoke('meeting-member:edit-info', { meetingId: meeting.id, index });
    if (info && info.ok) { automated = automated || info.plain === false; terminal = info.codeagentTerminal === true; }
  } catch { /* 主进程兜底 */ }
  // E7（2026-12-11）：群聊不再有只读的讨论群，成员一律可写，弹窗不再出「讨论群权限」开关。
  return _memberDetailModal().open({ kind, spec, mode: 'edit', meetingId: meeting.id, index, lockPermission: automated || (terminal ? 'terminal' : false),
    title: `详细配置 · ${raw.displayName || raw.title || `成员 ${index + 1}`} · ${_memberLabel(kind)}` });
}
// 群级「回答来源」：已有群改用。返回 meeting:set-answer-source 的结果。
function _setAnswerSource(meetingId, value) {
  return ipcRenderer.invoke('meeting:set-answer-source', { meetingId, answerSource: value === 'file' ? 'file' : '' });
}

window.MemberDetailModal = { addMember: _addMemberWithDetail, editMember: _editMemberDetail, setAnswerSource: _setAnswerSource };
window.openMeetingCreateModal = openMeetingCreateModal;
window.closeMeetingCreateModal = closeMeetingCreateModal;
})();
