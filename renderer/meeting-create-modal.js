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
const SLOT_NAMES = ['一号位', '二号位', '三号位'];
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
const ORCHESTRATOR_KINDS = GROUP_MEMBER_KINDS;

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
// 清单还没读到时不留空白下拉：先给一个禁用的「正在读取模型…」；重试用尽仍读不到，改成可选的「沿用 CLI 当前模型」（值为空，即不指定模型）。
let _modelsGaveUp = false;
function _modelOptions(opts, selected, kind = '', selectedGatewayId = '') {
  if (!opts || !opts.length) {
    // 只有 CodeAgent 的清单要向账号现读；其他 AI 没有清单时直接沿用 CLI 当前模型，不显示「正在读取」。
    return _modelsGaveUp || !/^codeagent/.test(String(kind))
      ? '<option value="" data-model-placeholder="1" selected>沿用 CLI 当前模型</option>'
      : '<option value="" data-model-placeholder="1" disabled selected>正在读取模型…</option>';
  }
  // #117 后启动中心清单会带同名不同供应商的两条线路；这里选项值只有模型名、建群也不带线路，同名非网关项只留第一条（与以前一样），免得两项选了落到同一条。
  opts = opts.filter((option, index) => option.route === 'gateway' || opts.findIndex(other => other.route !== 'gateway' && other.id === option.id) === index);
  const chosen = opts.some(option => option.id === selected) ? selected : opts[0]?.id;
  // 多个 API 源（R2）：同名模型可能出现在不同源，选项上记着源 id（默认源也记），选中项按「模型名 + 源」对上，读成员设置时按实际选中的那一项取。
  const sameSource = option => !selectedGatewayId || (option.gatewayId || '') === selectedGatewayId;
  const exact = opts.find(option => option.id === chosen && sameSource(option)) || opts.find(option => option.id === chosen);
  return opts.map(option => {
    const pick = option === exact;
    const source = option.route === 'gateway' && option.gatewayId ? ` data-gateway-id="${_escapeHtml(option.gatewayId)}"` : '';
    return `<option value="${_escapeHtml(option.id)}"${source}${pick ? ' selected' : ''}>${_escapeHtml(option.label || option.id)}</option>`;
  }).join('');
}

function _selectOptions(entries, selected) {
  return (entries || []).map(([value, label]) =>
    `<option value="${_escapeHtml(value)}"${value === selected ? ' selected' : ''}>${_escapeHtml(label)}</option>`
  ).join('');
}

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
  return {
    kind,
    ...(kind === 'deepseek-claude' ? { deepseekRoute: _deepseekRouteFor(spec) } : {}),
    // DSH 的接入方式：只在用户选过（规格里带着）时保留；没选时和以前一样由启动参数按配置定。
    ...(kind === 'deepseek-acp' && sameRuntime && deepseekProfile.normalizeRoute(spec.deepseekRoute) ? { deepseekRoute: deepseekProfile.normalizeRoute(spec.deepseekRoute) } : {}),
    // CodeAgent 的模型选择意图与供应商路由：同一种 AI、同一个模型时保留（编辑、打开详细配置不洗掉）。
    ...(kind === 'codeagent' && sameRuntime && typeof spec.codeagentModelPick === 'boolean' ? { codeagentModelPick: spec.codeagentModelPick } : {}),
    ...(kind === 'codeagent' && sameRuntime && spec.model && spec.model === tuning.model ? require('../core/codeagent-model-choice').routeFields(spec) : {}),
    followDefault,
    model: tuning.model,
    effort: tuning.effort,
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
async function _openSlotDetail(i, button) {
  _syncGroupSlotsFromDom();
  const spec = _groupSlots[i];
  if (!spec) return;
  const label = _memberLabel(spec.kind);
  const result = await _memberDetailModal().open({
    // 勾了「由负责人编排」：成员由自动流程驱动，权限按完全放开（与主进程同一口径），这里就锁住不给选。
    kind: spec.kind, spec, mode: 'create', lockPermission: !!_orchestrationPayload(),
    title: `详细配置 · 成员 ${i + 1} · ${label}`,
    onLoading: loading => { if (button && button.isConnected) { button.disabled = loading; button.textContent = loading ? '正在读取…' : _detailButtonText(spec); } },
  });
  if (!result || !_groupSlots[i] || _groupSlots[i].kind !== spec.kind) { _renderSlots(); return; }
  _membersEdited = true;
  _groupSlots[i] = _normalizeSlotSpec(result);
  _renderSlots();
}
function _detailButtonText(spec) {
  const count = require('./member-detail-modal').detailCount(spec);
  return count ? `详细配置 · 已改 ${count} 项` : '详细配置';
}

// 本机能不能用这种 AI：CodeAgent 看安装检测；Claude Code / Codex / DSH 看启动中心卡片上的安装结论（data-installed）。
function _kindAvailable(kind) {
  if (kind === 'codeagent') return require('./codeagent-preference').detectedInstalled();
  const button = document.querySelector(`.new-session-option[data-kind="${kind === 'deepseek-acp' ? 'deepseek' : kind}"]`);
  const flag = button && button.dataset ? button.dataset.installed : undefined;
  return flag === '1' ? true : flag === '0' ? false : null;
}
let _membersMissing = false;
function _defaultGroupMembers() {
  const kinds = GROUP_MEMBER_KINDS.filter(k => MODEL_KINDS.has(k) && !HIDDEN_CREATE_KINDS.has(k));
  const picked = require('./codeagent-preference').groupMembersFor(kinds, _kindAvailable, DEFAULT_GROUP_MEMBERS);
  _membersMissing = picked.missing;
  return picked.members;
}
// 一个能用的 AI 都没有：在成员区就地说明，并给「去新建会话」入口（那里点 AI 卡可一键安装，也能粘贴部门 API key）。
function _paintMembersNote() {
  const note = _modalEl && _modalEl.querySelector('#mcm-members-missing');
  if (!note) return;
  note.hidden = !_membersMissing;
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
    const lastScene = _lastGroup.recall(_storage())?.sceneHint || '';
    if (lastScene && _sceneHints.some(s => s.id === lastScene)) select.value = lastScene;
  } catch (error) {
    console.warn('[meeting-create] 场景库读取失败:', error && error.message);
  }
}

function _resetMembers() {
  const load = ++_membersLoad;
  _membersEdited = false;
  _membersMissing = false;
  _restoredMembers = null;
  _groupSlots = [];
  _modelsGaveUp = false;
  _renderSlots();
  _paintMembersNote();
  const input = _modalEl.querySelector('#mcm-title-input');
  input.value = '';
  input.placeholder = '例如：帮我拆解这个问题，给出可执行方案';
  // 公司版在检测前会把 CodeAgent 当作已安装；等真实结果再选默认成员。
  // 等待期间的手动选人，以及关掉后重新打开的成员，都不能被旧回调覆盖。
  _membersReady = Promise.all([require('./codeagent-preference').refresh(ipcRenderer), _loadCodeAgentModels()]).then(() => {
    if (load !== _membersLoad) return;
    // 用户已经动过成员（加人、换 AI）：不改他的选择，只把还空着的模型下拉补上。
    if (_membersEdited) { _refillEmptyModelSelects(); return; }
    _restoredMembers = _rememberedMembers();
    if (_restoredMembers) _membersMissing = false;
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
    if (_modalEl && _modalEl.querySelector('.mcm-model-select [data-model-placeholder][disabled]')) { _modelsGaveUp = true; _refillEmptyModelSelects(); }
  }, 5000);
}
// 只在有下拉还空着时重画：先从界面读回用户已选的成员和 AI，再按新清单重画。
function _refillEmptyModelSelects() {
  if (!_modalEl || ![..._modalEl.querySelectorAll('.mcm-model-select')].some(select => !select.options.length || select.querySelector('[data-model-placeholder]'))) return;
  if (_restoredMembers && !_membersEdited) _groupSlots = _cloneSlots(_restoredMembers);
  else _syncGroupSlotsFromDom({ strict: false });
  _renderSlots();
}

function _slotHtml(i, spec, isGroup) {
  const def = _normalizeSlotSpec(spec || DEFAULT_SLOTS[i] || DEFAULT_SLOTS[0]);
  const tuning = window.WorkspaceController.resolveSessionTuning(def.kind, def.model, def);
  const providerKinds = isGroup ? GROUP_MEMBER_KINDS : Array.from(MODEL_KINDS);
  const aiOptions = providerKinds.filter(k => !HIDDEN_CREATE_KINDS.has(k)).map(k =>
    `<option value="${_escapeHtml(k)}"${k === def.kind ? ' selected' : ''}>${_escapeHtml(_memberLabel(k))}</option>`
  ).join('');
  const avatarSrc = _aiLogo(def.kind);
  const avatarAlt = _memberLabel(def.kind);
  const orchLead = isGroup && _orchestrationOn && i === 0;
  const label = !isGroup ? `Slot ${i + 1} · ${SLOT_NAMES[i]}`
    : orchLead ? '成员 1 · 负责人'
    : _orchestrationOn ? `成员 ${i + 1} · 工作成员` : `成员 ${i + 1}`;
  const removeBtn = isGroup && i >= 1
    ? `<button type="button" class="mcm-remove-member" data-remove-member="${i}" title="移除此成员">×</button>`
    : '';
  const effortField = tuning.effortVisible ? `
      <label class="mcm-tuning-field"><span class="mcm-slot-field-name">思考强度</span>
        <select class="mcm-effort-select">${_selectOptions(tuning.effortOptions, tuning.effort)}</select>
      </label>` : '';
  const mcpField = tuning.showMcp ? `
      <label class="mcm-tuning-field"><span class="mcm-slot-field-name">MCP 加载</span>
        <select class="mcm-mcp-select">${_selectOptions(tuning.mcpOptions, tuning.mcpProfile)}</select>
      </label>` : '';
  const fastField = tuning.showFast ? `
      <label class="mcm-tuning-field mcm-fast-field">
        <span class="mcm-slot-field-name">快速模式</span>
        <span class="mcm-check"><input class="mcm-fast-checkbox" type="checkbox"${tuning.fastMode ? ' checked' : ''}> 启用 Claude Fast</span>
      </label>` : '';
  const codexTierField = tuning.showCodexTier ? `
      <label class="mcm-tuning-field"><span class="mcm-slot-field-name">速度通道</span>
        <select class="mcm-codex-tier-select">${_selectOptions(tuning.codexTierOptions, tuning.codexSpeedTier)}</select>
      </label>` : '';
  return `
    <div class="mcm-slot${isGroup ? ' mcm-group-member' : ''}${orchLead ? ' mcm-orch-lead' : ''}" data-slot="${i}" data-kind="${_escapeHtml(def.kind)}">
      ${removeBtn}
      <div class="mcm-slot-head">
        <img class="mcm-avatar" src="${_escapeHtml(avatarSrc)}" alt="${_escapeHtml(avatarAlt)}">
        <div><div class="mcm-slot-label">${_escapeHtml(label)}</div><strong>${_escapeHtml(avatarAlt)}</strong></div>
      </div>
      <div class="mcm-slot-fields">
        <label${(aiOptions.match(/<option/g) || []).length <= 1 ? ' style="display:none"' : ''}><span class="mcm-slot-field-name">AI</span><select class="mcm-ai-select">${aiOptions}</select></label>
        ${def.kind === 'deepseek-claude' ? _deepseekRouteHtml(def.deepseekRoute) : ''}
        <label><span class="mcm-slot-field-name">模型</span><select class="mcm-model-select">${_modelOptions(tuning.modelOptions, def.model, def.kind, def.companyGatewayId)}</select></label>
        ${effortField}
        ${mcpField}
        ${fastField}
        ${codexTierField}
      </div>
      <div class="mcm-slot-foot"><button type="button" class="mcm-detail-btn" data-member-detail="${i}" title="与新建会话一样的完整选项：权限模式、运行方式、账号等">${_escapeHtml(_detailButtonText(def))}</button></div>
    </div>
  `;
}

// 「DeepSeek 接入」与新建会话面板同一套：Token Plan 套餐（默认）/ DeepSeek 官方 API，都跑 Claude Code。
// 缺 Key 的一条置灰并写原因；选中的那条缺 Key 时创建会被拦下，不静默换线。
function _deepseekRouteHtml(route) {
  const status = id => window.WorkspaceController.deepseekRouteStatus?.(id) || { available: true, reason: '' };
  const options = deepseekProfile.ROUTE_IDS.map(id => {
    const st = status(id);
    const label = deepseekProfile.ROUTES[id].label + (st.available ? (id === deepseekProfile.DEFAULT_ROUTE ? ' · 默认' : '') : ' · 不可用');
    return `<option value="${_escapeHtml(id)}"${id === route ? ' selected' : ''}${st.available ? '' : ' disabled'} title="${_escapeHtml(st.reason || '')}">${_escapeHtml(label)}</option>`;
  }).join('');
  const current = status(route);
  const note = current.available ? '' : `<small class="mcm-deepseek-route-note" role="status">${_escapeHtml(deepseekProfile.ROUTES[route].label + '不可用：' + current.reason)}</small>`;
  return `<label><span class="mcm-slot-field-name">DeepSeek 接入</span><select class="mcm-deepseek-route">${options}</select>${note}</label>`;
}

function _readSlotSpec(el, i, { strict = true } = {}) {
  const aiSelect = el && el.querySelector('.mcm-ai-select');
  const modelSelect = el && el.querySelector('.mcm-model-select');
  if (!aiSelect || !aiSelect.value) {
    if (strict) throw new Error(`成员 ${i + 1} 未选择 AI`);
    return _groupSlots[i] ? _normalizeSlotSpec(_groupSlots[i]) : null;
  }
  const gatewayId = modelSelect?.selectedOptions?.[0]?.dataset?.gatewayId || '';
  const spec = {
    kind: aiSelect.value,
    model: modelSelect ? modelSelect.value : '',
    ...(gatewayId ? { companyGatewayId: gatewayId } : {}),
    ...(aiSelect.value === 'deepseek-claude'
      ? { deepseekRoute: el.querySelector('.mcm-deepseek-route')?.value || _groupSlots[i]?.deepseekRoute } : {}),
    ...(aiSelect.value === 'deepseek-acp' && _groupSlots[i]?.kind === 'deepseek-acp' && _groupSlots[i]?.deepseekRoute ? { deepseekRoute: _groupSlots[i].deepseekRoute } : {}),
    ...(aiSelect.value === 'codeagent' && _groupSlots[i]?.kind === 'codeagent'
      ? { ...(typeof _groupSlots[i].codeagentModelPick === 'boolean' ? { codeagentModelPick: _groupSlots[i].codeagentModelPick } : {}),
        ...require('../core/codeagent-model-choice').routeFields(_groupSlots[i]) } : {}),
    followDefault: _groupSlots[i]?.followDefault ?? !_groupSlots[i]?.model,
    ...(_groupSlots[i]?.detail ? { detail: _groupSlots[i].detail } : {}),
    ...(_groupSlots[i]?.mcpProfileExplicit ? { mcpProfileExplicit: true } : {}),
  };
  const effort = el.querySelector('.mcm-effort-select');
  const mcp = el.querySelector('.mcm-mcp-select');
  const fast = el.querySelector('.mcm-fast-checkbox');
  const codexTier = el.querySelector('.mcm-codex-tier-select');
  if (effort) spec.effort = effort.value;
  if (mcp) spec.mcpProfile = mcp.value;
  if (fast) spec.fastMode = !!fast.checked;
  if (codexTier) spec.codexSpeedTier = codexTier.value;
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
  wrap.querySelectorAll('.mcm-slot').forEach(slotEl => {
    slotEl.querySelector('.mcm-ai-select').addEventListener('change', () => {
      const i = Number(slotEl.getAttribute('data-slot'));
      const selected = slotEl.querySelector('.mcm-ai-select').value;
      const kind = selected;
      _groupSlots[i] = _normalizeSlotSpec({ kind });
      _renderSlots();
    });
    slotEl.querySelector('.mcm-model-select').addEventListener('change', () => {
      _groupSlots[Number(slotEl.dataset.slot)].followDefault = false;
      _syncGroupSlotsFromDom();
      // Codex 的 effort / Fast 选项跟模型目录走，切模型后要重新生成这一张卡。
      _renderSlots();
    });
    slotEl.querySelector('.mcm-deepseek-route')?.addEventListener('change', event => {
      const i = Number(slotEl.getAttribute('data-slot'));
      _syncGroupSlotsFromDom();
      if (_groupSlots[i]) _groupSlots[i].deepseekRoute = event.target.value;
      void window.WorkspaceController.saveDeepseekRoute?.(event.target.value);
      _renderSlots();
    });
    // 用户亲手改了 MCP：这一档算显式选择（Claude 的 None 由此才真正生效）。
    slotEl.querySelector('.mcm-mcp-select')?.addEventListener('change', () => {
      const i = Number(slotEl.dataset.slot);
      if (_groupSlots[i]) _groupSlots[i].mcpProfileExplicit = true;
    }, true);
    slotEl.querySelectorAll('.mcm-effort-select, .mcm-mcp-select, .mcm-fast-checkbox, .mcm-codex-tier-select')
      .forEach(control => control.addEventListener('change', () => _syncGroupSlotsFromDom()));
  });
  wrap.querySelectorAll('[data-member-detail]').forEach(btn => {
    btn.addEventListener('click', () => { void _openSlotDetail(Number(btn.dataset.memberDetail), btn); });
  });
  wrap.querySelectorAll('[data-remove-member]').forEach(btn => {
    btn.addEventListener('click', () => {
      _syncGroupSlotsFromDom();
      const idx = parseInt(btn.getAttribute('data-remove-member'), 10);
      if (Number.isInteger(idx) && idx >= 0 && idx < _groupSlots.length) {
        _groupSlots.splice(idx, 1);
        _renderSlots();
      }
    });
  });
  const addBtn = _modalEl.querySelector('#mcm-add-member');
  if (addBtn && _isGroupChat) {
    const nextKind = _nextGroupMemberKind();
    addBtn.disabled = false;
    addBtn.textContent = `+ 添加 ${_memberLabel(nextKind)}`;
    addBtn.title = `添加成员 ${_memberLabel(nextKind)}；同一种 AI 可以多开，人数不设上限`;
  }
}

function _ensureModal() {
  if (_modalEl && document.body.contains(_modalEl)) return _modalEl;
  _modalEl = document.createElement('div');
  _modalEl.id = 'meeting-create-modal';
  _modalEl.className = 'mcm-overlay';
  _modalEl.style.display = 'none';
  _modalEl.innerHTML = `
    <div class="mcm-dialog" role="dialog" aria-labelledby="mcm-title-text">
      <div class="mcm-header">
        <span class="mcm-title" id="mcm-title-text">新建<span id="mcm-mode-label">AI 群聊</span></span>
        <button class="mcm-close" aria-label="关闭">×</button>
      </div>
      <div class="mcm-body">
        <p class="mcm-team-tip" id="mcm-team-tip">群聊适合自己挑几个 AI 同场讨论、对比看法。只想把一件事分给几个 AI 做完，更推荐新开一个 CodeAgent 会话、说一句「需要的话组队做」，它会自己当负责人招队友，单个账号也行。</p>
        <div class="mcm-name-row">
          <label class="mcm-name-label" for="mcm-title-input">房名（可选）</label>
          <input id="mcm-title-input" class="mcm-title-input" type="text" maxlength="40"
                 placeholder="留空则自动编号：AI 群聊 #N" autocomplete="off">
        </div>
        <div class="mcm-workspace-block">
          <span class="mcm-workspace-caption">${PLAIN_COPY ? '工作目录' : 'Workspace'}</span>
          <div class="mcm-workspace-choices" role="radiogroup" aria-label="选择群聊 workspace 方式">
            <button type="button" class="mcm-workspace-choice selected" data-mcm-workspace-mode="default" role="radio" aria-checked="true"><strong>默认工作目录</strong><small>${PLAIN_COPY ? '开在默认文件夹，各会话的文件互相可见' : '全员开在工作根，跨会话文件互相可见'}</small></button>
            <button type="button" class="mcm-workspace-choice" data-mcm-workspace-mode="scratch" role="radio" aria-checked="false"><strong>临时目录</strong><small>${PLAIN_COPY ? '新建一个空文件夹，全员共用' : '随机新建一次性目录，全员共用'}</small></button>
            <button type="button" class="mcm-workspace-choice" data-mcm-workspace-mode="existing" role="radio" aria-checked="false"><strong>选择已有路径</strong><small>${PLAIN_COPY ? '选择电脑上已有的文件夹' : '可选项目、领域或外部目录'}</small></button>
          </div>
          <div class="mcm-workspace-existing" id="mcm-workspace-existing" hidden><code id="mcm-workspace-path">尚未选择</code><button type="button" class="mcm-workspace-button" id="mcm-project-library-button" aria-haspopup="listbox" aria-expanded="false" aria-controls="mcm-project-library" title="已整理过的项目，按最近活跃排序，点一下即选"${PROJECT_LIBRARY ? '' : ' style="display:none"'}>项目库 ▾</button><button type="button" class="mcm-workspace-button" id="mcm-workspace-button">选择文件夹…</button></div>
          <div class="mcm-project-library" id="mcm-project-library" role="listbox" aria-label="项目库" hidden></div>
        </div>
        <div class="mcm-scene" id="mcm-scene-row" hidden>
          <label class="mcm-scene-caption" for="mcm-scene-hint">场景</label>
          <select id="mcm-scene-hint" aria-label="群聊场景"><option value="">按话题自动</option></select>
        </div>
        <div class="mcm-orch-row" id="mcm-orch-row"${ADVANCED_GROUP && ORCHESTRATOR_KINDS.some(require('../core/distribution').kindAllowed) ? '' : ' style="display:none"'}>
          <label class="mcm-orch-switch"><input type="checkbox" id="mcm-orch-toggle" role="switch"><span class="mcm-orch-track" aria-hidden="true"></span><strong>负责人</strong></label>
          <span class="mcm-orch-hint" id="mcm-orch-hint">打开后成员 1 当负责人：你只和它对话，它像懂技术的领导一样拆解任务、给成员分工、审查交付并核实关键证据；具体实现交给成员。目标与停止条件直接用自然语言说明。</span>
          <div class="mcm-orch-options" id="mcm-orch-options" hidden>
            <span class="mcm-orch-note">模型由你选择；目标、分工、时间与停止条件直接在群聊中描述。成员有事可随时叫醒负责人；成员之间的交流由负责人安排。</span>
          </div>
        </div>
        <details class="mcm-advanced" id="mcm-advanced">
          <summary>高级</summary>
          <label class="mcm-advanced-row"><span>回答来源</span><select id="mcm-answer-source" aria-label="回答来源">
            <option value="">直接取卡片回答（默认）</option>
            <option value="file">让成员写回答文件</option>
          </select><small>卡片方式的成员默认由 Hub 从回答里直接取；出问题时可切回老办法，让成员自己把回答写进文件。</small></label>
        </details>
        <div class="mcm-member-caption">
          <strong>成员配置</strong>
          <span>${require('../core/distribution').kindAllowed('deepseek') ? '需要第三视角时再添加 DeepSeek。' : ''}可继续加人，同一种 AI 也能多开。${PLAIN_COPY ? '每位成员可以选不同的模型。' : '每位成员可独立选择模型、思考强度、速度与 MCP。'}</span>
        </div>
        <div class="mcm-members-missing" id="mcm-members-missing" role="status" hidden><span>这台电脑上还没有能用的 AI：CodeAgent、Claude Code、Codex、DSH 都没装，现在建群会失败。到「新建会话」点一个 AI 按提示一键安装；有部门 API key 的也在那里粘贴。装好后回来就能建群。</span><button type="button" class="mcm-workspace-button" id="mcm-members-missing-go">去新建会话</button></div>
        <div class="mcm-slots"></div>
        <button type="button" class="mcm-add-member" id="mcm-add-member">+ 添加成员</button>
      </div>
      <div class="mcm-footer">
        <button class="mcm-cancel">取消</button>
        <button type="button" class="mcm-create mcm-primary">创建群聊</button>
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
  _modalEl.querySelector('#mcm-members-missing-go').addEventListener('click', () => {
    if (window.LaunchCenter && typeof window.LaunchCenter.selectIntent === 'function') window.LaunchCenter.selectIntent('session');
    else if (window.LaunchCenter && typeof window.LaunchCenter.open === 'function') window.LaunchCenter.open('session');
  });
  _modalEl.querySelector('#mcm-add-member').addEventListener('click', () => {
    _membersEdited = true;
    _syncGroupSlotsFromDom();
    const nextKind = _nextGroupMemberKind();
    _groupSlots.push(_normalizeSlotSpec({ kind: nextKind }));
    _renderSlots();
  });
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
  createBtn.disabled = true;
  createBtn.setAttribute('aria-busy', 'true');
  createBtn.textContent = '正在准备 workspace...';
  _clearError();
  try {
    // 即使用户在模型目录异步返回前立刻点创建，也要先用真实目录重新归一化。
    // 否则 gpt-5.5 可能把 fallback 里的 max 带进 CLI（该模型真实只支持到 xhigh）。
    // 记住的目录、场景还在恢复：等它们落定再读，免得误弹选目录框或把场景记成空。
    await Promise.all([_membersReady, window.WorkspaceController.loadSessionDefaults(), _workspaceReady, _sceneReady]);
    // 沿用上次成员且没动过：按真实模型目录重新归一化记住的值，不读清单到之前画在界面上的回落值。
    if (_restoredMembers && !_membersEdited) _groupSlots = _cloneSlots(_restoredMembers);
    else _syncGroupSlotsFromDom({ strict: true });
    _renderSlots();
    // 读取 DOM 也必须在 try 内。历史状态或第三方样式脚本一旦留下残缺 slot / 未选
    // scene，旧代码会在 invoke 之前同步 throw，界面上就像按钮完全没反应。
    const slots = Array.from(_modalEl.querySelectorAll('.mcm-slot')).map((el, i) => {
      const spec = _readSlotSpec(el, i, { strict: true });
      if (spec.kind === 'deepseek-claude') {
        const st = window.WorkspaceController.deepseekRouteStatus?.(spec.deepseekRoute) || { available: true };
        if (!st.available) throw new Error(`成员 ${i + 1}：${deepseekProfile.ROUTES[spec.deepseekRoute].label}不可用：${st.reason}；请改选另一种接入方式`);
      }
      return {
        index: i,
        kind: spec.kind,
        ...window.WorkspaceController.buildSessionTuningOpts(spec.kind, spec.model, spec),
        ...(spec.kind === 'deepseek-claude' ? { deepseekRoute: spec.deepseekRoute } : {}),
        // 详细配置：没改过就不带，成员创建参数与改版前一致。
        ...(spec.detail ? { detail: spec.detail } : {}),
        ...(spec.mcpProfileExplicit ? { mcpProfileExplicit: true } : {}),
      };
    });
    if (!slots.length) throw new Error('请至少保留一个群聊成员');
    const orchestration = _orchestrationPayload();
    if (orchestration && slots.length < 2) throw new Error('编排群至少需要负责人和一位工作成员；请先选择成员');
    const sceneHint = _modalEl.querySelector('#mcm-scene-hint').value;
    const titleInput = _modalEl.querySelector('#mcm-title-input');
    const title = titleInput ? titleInput.value.trim() : '';

    // 成员选了 Claude Code / Codex / DSH 的公司模型或自有来源：和启动中心一样先把来源切好。
    await window.WorkspaceController.prepareCompanyMembers(slots);
    const workspace = await _syncWorkspace();
    // 创建时按钮上读秒（2026-11-06 用户：等 CodeAgent 要看到等了多久）。
    const waitUi = require('./wait-progress');
    createBtn.innerHTML = waitUi.waitHtml({ label: `正在创建 ${slots.length} 个成员会话`, from: Date.now() });
    const stopCreateTick = waitUi.startWaitTicker(() => createBtn);
    let meeting;
    try {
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
      });
    } finally { stopCreateTick(); }
    if (!meeting || !meeting.id) throw new Error('create-meeting returned empty meeting');
    try {
      _lastGroup.remember(_storage(), {
        members: _groupSlots,
        workspaceMode: _meetingWorkspaceMode,
        workspace: _meetingWorkspace,
        sceneHint: _sceneHints.some(s => s.id === sceneHint) ? sceneHint : '',
        orchestration: !!orchestration,
      });
    } catch (error) { console.warn('[meeting-create] 记住本次选择失败:', error && error.message); }
    const onCreated = _presentation.onCreated;
    closeMeetingCreateModal();
    if (typeof onCreated === 'function') {
      try { onCreated(meeting); } catch (error) { console.error('[meeting-create] onCreated failed', error); }
    }
    window.__revealCreatedMeeting?.(meeting.id);
    if (typeof selectMeeting === 'function') selectMeeting(meeting.id);
    else if (typeof window.selectMeeting === 'function') window.selectMeeting(meeting.id);
  } catch (e) {
    console.error('[meeting-create-modal] create failed:', e);
    _showError((e && e.message) ? e.message : String(e));
    _creating = false;
    createBtn.disabled = false;
    createBtn.removeAttribute('aria-busy');
    createBtn.textContent = '创建群聊';
  }
}

function _showError(text) {
  let bar = _modalEl.querySelector('.mcm-error');
  if (!bar) {
    bar = document.createElement('div');
    bar.className = 'mcm-error';
    const footer = _modalEl.querySelector('.mcm-footer');
    if (footer) footer.before(bar);
  }
  bar.textContent = `创建失败：${require('./ipc-error-text').cleanIpcError(text)}`;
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
  _clearError();
  const last = _lastGroup.recall(_storage());
  _orchestrationOn = false;
  _setOrchestration(!!last?.orchestration);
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
  const answerSource = _modalEl.querySelector('#mcm-answer-source');
  if (answerSource) answerSource.value = '';
  const advanced = _modalEl.querySelector('#mcm-advanced');
  if (advanced) advanced.open = false;
  const addBtn = _modalEl.querySelector('#mcm-add-member');
  if (addBtn) addBtn.style.display = 'inline-flex';
  const createBtn = _modalEl.querySelector('.mcm-create');
  _creating = false;
  createBtn.disabled = false;
  createBtn.removeAttribute('aria-busy');
  createBtn.textContent = '创建群聊';
  _modalEl.style.display = 'flex';
  // 单会话与群聊共用 codex-cli 的模型目录。目录异步返回后保留用户已选值重绘，
  // 让 gpt-5.6 的 ultra / Fast 与旧模型的较短枚举始终准确。
  void window.WorkspaceController.loadSessionDefaults().then(() => {
    if (!_modalEl || _modalEl.style.display === 'none') return;
    // 沿用上次成员且还没动过：按真实模型目录重新归一化记住的值，免得目录到之前被回落成默认模型。
    if (_restoredMembers && !_membersEdited) _groupSlots = _cloneSlots(_restoredMembers);
    else _syncGroupSlotsFromDom();
    _renderSlots();
  });
  if (_escListener) document.removeEventListener('keydown', _escListener);
  _escListener = null;
  if (!_presentation.embedded) {
    _escListener = (e) => {
      if (e.key === 'Escape' && _modalEl.style.display !== 'none') closeMeetingCreateModal();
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
  return ipcRenderer.invoke('add-meeting-sub', { meetingId, kind: spec.kind, opts });
}
// editMember：读该成员当前规格，保存后提示「重启该成员后生效」并给「立即重启」。
async function _editMemberDetail(meeting, index) {
  const raw = (meeting && Array.isArray(meeting.slotSpecs) ? meeting.slotSpecs[index] : null) || {};
  const kind = String(raw.kind || '').replace(/-resume$/, '');
  if (!kind) throw new Error('找不到这位成员的配置');
  await window.WorkspaceController.loadSessionDefaults();
  // 以成员会话当前值为准（模型、思考强度、MCP、速度、权限、目录限制），建群时的旧规格只作兜底；会话已休眠读不到时用规格。
  const sid = Array.isArray(meeting.subSessions) ? meeting.subSessions[index] : null;
  let live = null;
  try { live = sid ? (await ipcRenderer.invoke('get-sessions') || []).find(session => session && session.id === sid) || null : null; } catch { live = null; }
  const current = live ? {
    ...(live.currentModel?.id || live.fixedModel || live.model ? { model: live.currentModel?.id || live.fixedModel || live.model } : {}),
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
  }
  // 会话实际走的线路（API 源）：模型只在同一线路、同一个源里换，账号页按它判断（换源要移除后重新添加）。
  // 成员已休眠（读不到会话）时按成员规格里记的线路（slotSpecs 存了 companyRoute / companyUpstream / companyGatewayId）。
  // CodeAgent 带上实际运行方式（退回终端、开关翻过时与规格不同），弹窗据此判断权限档能不能选。
  const lineSource = live || raw;
  const line = Object.fromEntries(['companyRoute', 'companyUpstream', 'companyGatewayId', 'cliApiProfileId', ...(kind === 'codeagent' && live ? ['codeagentRunMode'] : [])]
    .filter(key => typeof lineSource[key] === 'string' && lineSource[key]).map(key => [key, lineSource[key]]));
  if (line?.companyUpstream === 'gateway' && !current.companyGatewayId) current.companyGatewayId = line.companyGatewayId || 'default';
  // 讨论群里只读的 CodeAgent 卡片成员：权限一栏按实际显示「只读（讨论群）」，不显示成完全放开（负责人 #1036）。
  if (kind === 'codeagent' && live?.memberReadOnly === true) line.memberReadOnly = true;
  const merged = { ...raw, ...current, kind, ...(Object.keys(detail).length ? { detail } : { detail: undefined }) };
  const spec = { ..._normalizeSlotSpec({ ...merged, followDefault: !merged.model }), ...(line && Object.keys(line).length ? { sessionLine: line } : {}) };
  const sw = meeting.serialWorkflow || null;
  let automated = !!meeting.orchestration?.enabled || meeting.mode === 'dev' || meeting.scene === 'dev'
    || !!(sw && (sw.enabled === true || sw.loop?.enabled === true || sw.fileFlowVersion === 2 || sw.deliveryVersion === 1 || sw.conversationVersion === 1));
  // 小队模式只有主进程看得到；已绑定会话的 CodeAgent 终端成员重启换不了权限。问不到按界面能判断的走。
  let terminal = false;
  try {
    const info = await ipcRenderer.invoke('meeting-member:edit-info', { meetingId: meeting.id, index });
    if (info && info.ok) { automated = automated || info.plain === false; terminal = info.codeagentTerminal === true; }
  } catch { /* 主进程兜底 */ }
  // 讨论群（普通群聊、非开发群）的 CodeAgent 成员：弹窗据此显示只读/可写和常驻「可写」开关（休眠成员读不到会话时也认得出，复核 d6be230b3 P1-4）。
  // 口径与主进程一致：非开发群的 CodeAgent 卡片成员都只读（main/ipc/meeting-create-handlers.js 建群分支），含小队、工作流群（复审 a1466b25c P2-1）。
  if (kind === 'codeagent' && !(meeting.mode === 'dev' || meeting.scene === 'dev')) spec.sessionLine = { ...(spec.sessionLine || {}), discussionGroup: true };
  if (kind === 'codeagent' && live?.memberReadOnly === true) spec.sessionLine = { ...(spec.sessionLine || {}), memberReadOnly: true };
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
