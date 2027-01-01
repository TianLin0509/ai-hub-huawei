'use strict';

// 公司版启动中心的「模型卡」（2026-11-06）：选 Claude Code / Codex / DSH 后，下面一排卡片直接选模型——
// 两个公司模型（经本机反代，用 CodeAgent 账号）和这个工具自己的来源（自有接口 / CLI 默认）。
// 每张卡写模型名、来源和状态点；公司模型没就绪时用人话写原因。纯函数，workspace-controller.js 负责接线。
// 选中的卡在新建会话时写回「自有 API」里该工具的设置（core/company-api-config.js withSettings 的 proxy / own），
// 所以下次打开默认就是上次选的。

const COMPANY_KINDS = new Set(['claude', 'codex', 'deepseek-acp']);

// 按记录启动时那个模型用不了：写真实原因；没用过的不说「上次使用的」；缺区域时直说去选区域，不笼统指到连接管理（398）。
function unavailableNote({ name = '', reason = '', alt = '', neverUsed = false } = {}) {
  if (!alt && reason === ZONE_NEEDED) return neverUsed ? `「${name}」当前不可用：还没识别出你所在的区域，选好区域后再启动` : `上次使用的「${name}」当前不可用：还没识别出你所在的区域，选好区域后再启动`;
  if (alt && neverUsed) return reason ? `「${name}」当前不可用（${reason}），本次改用「${alt}」` : `「${name}」当前不可用，本次改用「${alt}」`;
  if (alt) return reason ? `上次使用的「${name}」当前不可用（${reason}），本次改用「${alt}」` : `上次使用的「${name}」当前不可用，本次改用「${alt}」`;
  if (neverUsed) return reason ? `「${name}」当前不可用（${reason}），且没有其他可用模型，请在连接管理中检查` : `「${name}」当前不可用，且没有其他可用模型，请在连接管理中检查`;
  return reason ? `上次使用的「${name}」当前不可用（${reason}），且没有其他可用模型，请在连接管理中检查` : `上次使用的「${name}」当前不可用，且没有其他可用模型，请在连接管理中检查`;
}

const ZONE_NEEDED = '需要选择区域';
function shortReason(status) {
  const code = String(status?.code || '');
  if (code === 'INITIALIZING') return { state: 'busy', text: '公司模型准备中' };
  if (code === 'ZONE_UNKNOWN') return { state: 'needs', text: ZONE_NEEDED };
  if (/^SIGNER_INIT/.test(code)) return { state: 'needs', text: '首次签名初始化未完成' };
  // 新版安装结构里没有能直接运行的命令行（Issue #850）：卡片上直说，详情（看过哪些、为什么不能用）在悬停说明里。
  if (code === 'CODEAGENT_CLI_MISSING') return { state: 'needs', text: '找不到 CodeAgent 命令行' };
  // 缺的只是 CodeAgent（没装或读不到版本）时直说，不笼统写「上游信息不全」。
  if (code === 'PROFILE_INCOMPLETE' && (status?.missing || []).includes('codeagentVersion')) {
    return { state: 'needs', text: /没找到 CodeAgent/.test(String(status?.message || '')) ? '没找到 CodeAgent' : '读不到 CodeAgent 版本' };
  }
  if (code === 'PROFILE_INCOMPLETE') return { state: 'needs', text: '公司上游信息不全' };
  return { state: 'needs', text: '公司上游还没准备好' };
}

const proxyReason = status => (!status?.shared && status?.state === 'not-ready' && status.code ? shortReason(status).text : '');

// 反代状态 → 卡片状态点：ready 可用 / busy 准备中 / needs 要你处理 / error 出错 / idle 还没启动（选中后自动启动）。
function proxyBadge(status, model = '') {
  const s = status || {};
  if (s.shared) {
    if (s.state !== 'running') return { state: 'needs', text: '共享主机暂不可用', tip: s.message || '请在号池内网共享中检查主机连接。' };
    const base = v => String(v || '').toLowerCase().replace(/-auto$/, '');
    const available = (s.accounts || []).filter(a => !a.paused && !a.coolingUntil
      && (!model || a.modelsAuthoritative !== true || (a.models || []).some(m => base(m) === base(model))));
    return available.length ? { state: 'ready', text: `共享可用 · ${available.length} 个号`, tip: '经团队共享主机自动选号，额度由所有同事共同使用；逐号读数见右侧栏。' }
      : { state: 'needs', text: '共享号池暂不可用', tip: '请联系主机管理员检查账号登录、暂停状态和模型权限。' };
  }
  if (!status || s.state === 'stopped' || s.state === 'draining') {
    return { state: 'idle', text: '选中后自动启动', tip: '公司模型反代现在没在运行；用公司模型新建会话时，Hub 会在后台启动它（几秒）。' };
  }
  if (s.state === 'starting') return { state: 'busy', text: '公司模型准备中', tip: s.message || '公司模型反代正在启动…' };
  if (s.state === 'failed') return { state: 'error', text: '反代没能启动', tip: s.message || '公司模型反代没能启动，详情见 Token 页「部门 API」：点任一工具的「设置」，看「公司模型」。' };
  if (s.state === 'not-ready') return { ...shortReason(s), tip: s.message || '' };
  const accounts = Array.isArray(s.accounts) ? s.accounts : [];
  // 限流按「号 + 模型」记（core/company-proxy/account-router.mjs rateLimitedModels，2026-11-12）：
  // 这张卡的模型被限流才算这个号用不了；没指定模型时看号上有没有任何限流。
  const limited = a => (a.rateLimitedModels || []).some(x => x && x.until > Date.now()
    && (!model || String(x.model || '').toLowerCase() === model.toLowerCase()));
  // loginFailed：公司拒绝过个人号的登录、还没重新登录（account-router，12-17）。冷却过了也不算可用；和账号下拉、主进程一样只看个人号。
  const isPersonal = a => a.kind === 'personal' || a.id === 'personal';
  const usable = a => !a.paused && !a.coolingUntil && !(a.loginFailed && isPersonal(a)) && !limited(a);
  const allowed = a => !model || !Array.isArray(a.models) || a.modelsAuthoritative !== true || a.models.some(m => String(m).toLowerCase() === model.toLowerCase());
  const pool = accounts.filter(a => a.kind !== 'personal');
  const personal = accounts.find(isPersonal);
  const poolOk = pool.filter(a => usable(a) && allowed(a));
  // 只看能用这个模型的号（审查 12-17：号池号只有别的模型权限时，不能让这张卡亮「可用」）；一个都没有时沿用原来的判断。
  const fit = accounts.filter(allowed);
  const candidates = fit.length ? fit : accounts;
  if (candidates.length && !candidates.some(usable)) {
    if (candidates.every(a => a.paused || a.coolingReason === 'credential' || (a.loginFailed && isPersonal(a)))) {
      return { state: 'needs', text: '需要在 CodeAgent 登录', tip: '公司模型的账号登录都读不出来（可能过期）。请到 Hub「Token」页点击个人账号的「登录」，号池的号也在该页重新登录；登录后自动恢复。' };
    }
    if (candidates.some(a => a.coolingReason === 'rate_limit' || limited(a))) return { state: 'busy', text: '号都在限流冷却', tip: '号池和个人号都被限流，冷却后自动恢复。' };
    return { state: 'needs', text: '号都已暂停', tip: 'Token 页里把号都暂停了，恢复一个号就能用。' };
  }
  if (poolOk.length) return { state: 'ready', text: `可用 · 号池 ${poolOk.length} 个号`, tip: '经本机反代，按会话分到号池里的号；号池用不了时退回你的个人号。' };
  if (personal && usable(personal)) return { state: 'ready', text: '可用 · 个人号', tip: pool.length ? '号池里没有能用这个模型的号，会用你的个人 CodeAgent 账号。' : '经本机反代，用你的个人 CodeAgent 账号。' };
  return { state: 'ready', text: '可用', tip: '经本机反代，用 CodeAgent 账号。' };
}

// API 网关（部门 API key，2026-11-19）的模型：网关配好了才有。R2 起只含用户勾选展示的模型。
function needsDshConnection(provider, status, installed) {
  return !!provider && installed === false && !status?.shared && !['running', 'starting'].includes(status?.state)
    && provider.backend !== 'api' && provider.own?.backend !== 'api' && !provider.apiKeySet && !provider.hasKey
    && !gatewayModels(provider).length && !apiSources(provider).length;
}

function gatewayModels(provider) {
  return (Array.isArray(provider?.gatewayModels) ? provider.gatewayModels : []).filter(m => m && typeof m.id === 'string' && m.id)
    .map(m => ({ id: m.id, label: m.label || m.id, note: m.note || '', ...(m.ok === false ? { ok: false } : {}),
      ...(m.claudeNative === true ? { claudeNative: true } : {}) }));
}
// 其他已启用的命名 API 源（R2）：[{ id, label, models }]，每个源只带勾选展示的模型。
const SOURCE_ID = /^[a-z0-9_]{1,24}$/;
function apiSources(provider) {
  return (Array.isArray(provider?.apiSources) ? provider.apiSources : []).filter(s => s && SOURCE_ID.test(String(s.id || '')) && s.id !== 'default')
    .map(s => ({ id: s.id, label: String(s.label || s.id), ...(s.model ? { model: String(s.model) } : {}), models: gatewayModels({ gatewayModels: s.models }) })).filter(s => s.models.length);
}
// 网关卡编号：默认源沿用老编号 gw:<模型>，其他源 gw@<源 id>:<模型>。
const gatewayCardId = (gatewayId, model) => (!gatewayId || gatewayId === 'default' ? 'gw:' + model : `gw@${gatewayId}:${model}`);
function parseGatewayCardId(id) {
  const text = String(id || '');
  if (text.startsWith('gw:')) return { gatewayId: 'default', model: text.slice(3) };
  const m = /^gw@([a-z0-9_]{1,24}):(.+)$/.exec(text);
  return m ? { gatewayId: m[1], model: m[2] } : null;
}
const sameSource = (pick, gatewayId) => (pick?.gatewayId || 'default') === (gatewayId || 'default');
// 建会话直接带上 API 源（R2）：这一个会话走该源，不改写全局「自有 API」接入方式；返回要并进建会话参数的字段。
function sourceLaunchOpts(pick) {
  if (!pick || pick.source !== 'gateway') return {};
  return { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: SOURCE_ID.test(String(pick.gatewayId || '')) ? pick.gatewayId : 'default',
    ...(pick.model ? { model: pick.model } : {}) };
}
// 记住的群聊成员点名的 API 来源 / API 账号现在还能不能用；能用（或设置还没读到）返回空串。
function sourceProblem(spec, provider) {
  if (!provider) return '';
  const id = String(spec?.companyGatewayId || '');
  if (SOURCE_ID.test(id)) {
    const models = id === 'default' ? gatewayModels(provider) : apiSources(provider).find(s => s.id === id)?.models || [];
    if (!models.length) return '上次用的 API 来源已停用或删除';
    return spec.model && !models.some(m => m.id === spec.model) ? `上次用的 API 来源里已没有模型 ${spec.model}` : '';
  }
  const profileId = spec?.detail?.cliApiProfileId;
  return profileId && !(provider.apiProfiles || []).some(p => p.id === profileId) ? '上次用的 API 账号已删除' : '';
}
const onGateway = provider => provider?.backend === 'proxy' && provider.upstream === 'gateway';
// 自有接口 / API 账号的模型表（R45：一个接口可配多个模型）：默认模型排第一；老配置只有默认模型这一个。
const listOr = (list, model) => (Array.isArray(list) && list.length ? list : [model || '']);
function ownModelList(provider) {
  const own = provider?.own || {};
  return listOr(own.models || provider?.ownModels, own.model || provider?.model || '');
}
const profileModels = profile => listOr(profile?.models, profile?.model || '');
// 卡片编号：默认模型沿用老编号（own / api:<账号>），其余模型在后面接「#模型名」。
const cardId = (base, list, model) => (model === list[0] ? base : `${base}#${model}`);
function parseCardId(id) {
  const m = /^(own|api:[A-Za-z0-9_-]{1,64})#(.+)$/.exec(String(id || ''));
  return m ? { base: m[1], model: m[2] } : { base: String(id || ''), model: '' };
}

function refreshedSharedPick(pick, provider, status) {
  if (!status?.shared || pick?.source !== 'company' || !pick.model) return pick;
  const available = companyModels(provider);
  if (!available.length || available.some(m => m.id === pick.model)) return pick;
  const model = available.find(m => m.id === provider.model) || available[0];
  return { source: 'company', model: model.id };
}

function companyModels(provider) {
  const list = Array.isArray(provider?.companyModels) && provider.companyModels.length ? provider.companyModels
    : Array.isArray(provider?.models) ? provider.models : [];
  return list.filter(m => m && typeof m.id === 'string' && m.id).map(m => ({ id: m.id, label: m.label || m.id,
    ...(m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
    ...(typeof m.thinking === 'boolean' ? { thinking: m.thinking } : {}) }));
}

// 打开启动中心时默认选中的卡：该工具在「自有 API」里保存的来源和模型（也就是上次选的）。
// 配过部门 API key 选 API 网关，否则选这个工具自己的来源；不默认选公司模型，免得一点创建就把设置改写成公司模型再报错（11-21 全新用户深查 #6）。
// preferred：Hub 里「设为默认」存下的模型（R49 审查 P1-2）。它在这个工具当前的模型卡里（没有 CodeAgent 时不算用不了的公司模型）
// 就默认选它那张卡；不在就照旧用保存的来源和模型。「设为默认」不改线路配置，线路在新建会话时按选中的卡保存。
function defaultPick(kind, provider, { codeagentInstalled = null, preferred = '', status = null } = {}) {
  const base = savedPick(kind, provider, { codeagentInstalled });
  const want = String(preferred || '');
  if (!base || !want || base.model === want) return base;
  // 已给工具明确指定来源时，通用的模型偏好不能把新会话切到另一个来源。
  if (base.gatewayId && base.gatewayId === provider.launchPick?.gatewayId) return base;
  const card = cardsFor(kind, provider, status, null, { codeagentInstalled }).find(c => (c.source === 'company' ? c.id : c.model) === want
    && ['gateway', 'own', 'api', 'company'].includes(c.source) && !(c.source === 'company' && codeagentInstalled === false));
  if (!card) return base;
  if (card.source === 'api') return { source: 'api', profileId: card.profileId, model: card.model };
  if (card.source === 'gateway') return { source: 'gateway', gatewayId: card.gatewayId || 'default', model: want };
  return { source: card.source, model: want };
}
// 来源自己的默认模型（接入时验证过能回答的那个）；它测速不通、或不在勾选展示的清单里，换第一个没测出问题的；全都不通（如断网时测的）仍用默认。
function preferredModel(models, id) {
  const own = models.find(m => m.id === id);
  return ((own?.ok !== false && own) || models.find(m => m.ok !== false) || own || models[0])?.id || '';
}
function savedPick(kind, provider, { codeagentInstalled = null } = {}) {
  if (!provider) return null;
  const lp = provider.launchPick;
  if (lp && SOURCE_ID.test(String(lp.gatewayId || '')) && lp.gatewayId !== 'default') {
    const hit = apiSources(provider).find(s => s.id === lp.gatewayId);
    if (hit) return { source: 'gateway', gatewayId: hit.id, model: preferredModel(hit.models, hit.models.some(m => m.id === lp.model) ? lp.model : hit.model) };
  }
  const untouched = provider.companyDefault === true && provider.backend === 'local';
  if (untouched && codeagentInstalled === false) {
    const gateway = gatewayModels(provider);
    if (gateway.length) return { source: 'gateway', gatewayId: 'default', model: preferredModel(gateway, provider.gatewayModel) };
    // 默认源没配、但有别的已启用 API 源（R2）：默认选第一个源的第一个模型。
    const other = apiSources(provider)[0];
    if (other) return { source: 'gateway', gatewayId: other.id, model: preferredModel(other.models, other.model) };
    if (kind !== 'deepseek-acp') return { source: 'own', model: provider.own?.model || provider.model || '' };
  }
  if (provider.backend === 'api' && provider.selectedProfileId) {
    const profile = provider.apiProfiles?.find(item => item.id === provider.selectedProfileId);
    if (profile) return { source: 'api', profileId: profile.id, model: profile.model };
  }
  if (onGateway(provider)) {
    const models = gatewayModels(provider);
    // 存的默认源已停用、或它的模型都不展示了：不再选中它。先找有同名模型的其他源，再依次是第一个可用的源、公司模型、自有来源。
    if (!models.length) {
      const sources = apiSources(provider), other = sources.find(s => s.models.some(m => m.id === provider.model && m.ok !== false)) || sources[0];
      if (other) return { source: 'gateway', gatewayId: other.id, model: preferredModel(other.models, other.models.some(m => m.id === provider.model) ? provider.model : other.model) };
      const company = codeagentInstalled === false ? [] : companyModels(provider);
      if (company.length) return { source: 'company', model: company.some(m => m.id === provider.model) ? provider.model : company[0].id };
      if (kind !== 'deepseek-acp' || provider.own?.backend === 'api') return { source: 'own', model: provider.own?.model || '' };
    }
    return { source: 'gateway', gatewayId: 'default', model: models.some(m => m.id === provider.model) ? provider.model : preferredModel(models, provider.gatewayModel) || provider.model || '' };
  }
  // DSH 存的是自有接口（2026-11-20 起可用）：默认选自有卡，不再悄悄切到公司模型。
  if (kind === 'deepseek-acp' && provider.backend === 'api') return { source: 'own', model: provider.model || '' };
  if (provider.backend === 'proxy' || kind === 'deepseek-acp' || untouched) {
    const models = companyModels(provider);
    const model = models.some(m => m.id === provider.model) ? provider.model : models[0]?.id || '';
    return { source: 'company', model };
  }
  return { source: 'own', model: provider.own?.model || provider.model || '' };
}

// 新建会话前要不要先改保存的设置（选了和保存的不同的卡）：返回 company-api:save 的请求，或 null。
function saveRequest(kind, provider, pick) {
  if (!pick || !provider || !COMPANY_KINDS.has(kind)) return null;
  if (pick.source === 'api') {
    // 选了这个账号的另一个模型：一并记成它的默认模型（下次打开默认选它）。
    const profile = provider.apiProfiles?.find(item => item.id === pick.profileId);
    return { kind, profileAction: 'select', profileId: pick.profileId, ...(pick.model && profile && pick.model !== profile.model ? { model: pick.model } : {}) };
  }
  if (pick.source === 'gateway') {
    // 其他 API 源：会话参数里直接带源标识，不改写全局设置（R2）。默认源仍记成这个工具的默认来源，下次打开默认选它。
    if (!sameSource(pick, 'default')) return null;
    return onGateway(provider) && provider.model === pick.model ? null : { kind, backend: 'gateway', model: pick.model };
  }
  if (pick.source === 'company') {
    return provider.backend === 'proxy' && !onGateway(provider) && provider.model === pick.model ? null : { kind, backend: 'proxy', model: pick.model };
  }
  // 自有接口选了另一个模型：带上 ownModel，记成它的默认模型（下次打开默认选它，R45-3）。
  const ownDefault = provider.own?.model || provider.model || '';
  const remember = pick.model && pick.model !== ownDefault && ownModelList(provider).includes(pick.model) ? { ownModel: pick.model } : {};
  if (kind === 'deepseek-acp') {
    if (provider.backend === 'proxy' && provider.own?.backend === 'api') return { kind, backend: 'own', ...remember };
    return remember.ownModel ? { kind, ...remember } : null;
  }
  if (provider.apiProfiles?.length) return { kind, useLocal: true };
  if (provider.backend === 'proxy' || provider.companyDefault === true) return { kind, backend: 'own', ...remember };
  return remember.ownModel ? { kind, ...remember } : null;
}

// 启动中心点选非默认命名 API 源（src_*）时的默认记忆请求（#3119）：不改写全局 backend（旧会话线路不受影响），
// 仅持久化该工具下次打开启动中心默认选中的源与模型；当用户切回默认源/公司模型/自有接口时自动清除。
function launchPickRequest(kind, provider, pick) {
  if (!pick || !provider || !COMPANY_KINDS.has(kind)) return null;
  if (pick.source === 'gateway' && !sameSource(pick, 'default') && SOURCE_ID.test(String(pick.gatewayId || ''))) {
    const cur = provider.launchPick;
    if (cur && cur.gatewayId === pick.gatewayId && cur.model === (pick.model || '')) return null;
    return { kind, launchPick: { gatewayId: pick.gatewayId, model: pick.model || '' } };
  }
  return provider.launchPick ? { kind, launchPick: null } : null;
}

// 群聊成员（建群 / 加成员）选了 Claude Code、Codex、DSH：每个成员各带各的模型，但同一种工具的来源（公司模型 / 自有来源）
// 全机只有一份设置，所以同一种工具的成员要么都用公司模型、要么都用自有来源。返回建成员前要先保存的设置请求。
function memberSaveRequests(slots, providers) {
  const requests = [];
  for (const kind of COMPANY_KINDS) {
    // 点名了 API 源的成员（R2，含默认源）：会话参数里已带源标识，不参与全局来源的保存。
    const models = (slots || []).filter(slot => slot && slot.kind === kind && !slot.companyGatewayId).map(slot => slot.model || '');
    const provider = providers && providers[kind];
    if (!models.length || !provider) continue;
    const companyIds = new Set(companyModels(provider).map(m => m.id));
    const gatewayIds = new Set(gatewayModels(provider).map(m => m.id));
    const apiProfile = provider.apiProfiles?.find(profile => profile.id === provider.selectedProfileId && models.every(id => profileModels(profile).includes(id)));
    // 当前走自有接口（没有命名 profile 的老配置）且模型都在它的模型表里：也算自有来源，不悄悄换到网关。
    const ownApi = provider.backend === 'api' && models.every(id => listOr(provider.ownModels, provider.model).includes(id));
    // 成员模型都在网关表里：走网关线路（当前就走网关，或这些名字既不是公司模型、也不是当前选中的自有接口——从公司线路切过来的也算，11-19 审查发现）。
    if (gatewayIds.size && models.every(id => gatewayIds.has(id)) && (onGateway(provider) || (!apiProfile && !ownApi && !models.some(id => companyIds.has(id))))) {
      const request = saveRequest(kind, provider, { source: 'gateway', model: models[0] });
      if (request) requests.push(request);
      continue;
    }
    const company = models.filter(id => companyIds.has(id));
    if (!company.length && apiProfile) {
      requests.push({ kind, profileAction: 'select', profileId: apiProfile.id });
      continue;
    }
    if (company.length && company.length < models.length) {
      throw new Error(`${require('../core/company-api-config').LABELS[kind]} 成员不能一部分用公司模型、一部分用自有来源，请选成同一种来源`);
    }
    const request = saveRequest(kind, provider, company.length ? { source: 'company', model: company[0] } : { source: 'own', model: models[0] });
    if (request) requests.push(request);
  }
  return requests;
}

function cardsFor(kind, provider, status, pick, { codeagentInstalled = null, keepCompany = false } = {}) {
  if (!COMPANY_KINDS.has(kind) || !provider) return [];
  const gatewayCards = gatewayModels(provider).map(m => ({ id: 'gw:' + m.id, model: m.id, name: m.id, detail: '', source: 'gateway', sourceText: provider.gatewayLabel || 'API 网关',
    gatewayId: 'default', state: 'ready', statusText: m.note || '用部门 API key', tip: '经本机反代转给 API 网关，用你保存的部门 API key，不走 CodeAgent 账号。网关排队时首字可能要等 10–30 秒。',
    ...(m.claudeNative === true ? { claudeNative: true } : {}),
    checked: pick?.source === 'gateway' && sameSource(pick, 'default') && pick.model === m.id }));
  // 其他已启用的 API 源（R2）：并排各出一组卡，卡上的来源名是源的名字。
  for (const s of apiSources(provider)) {
    for (const m of s.models) gatewayCards.push({ id: gatewayCardId(s.id, m.id), model: m.id, name: m.id, detail: '', source: 'gateway', sourceText: s.label,
      gatewayId: s.id, state: 'ready', statusText: m.note || '用你保存的 API Key', tip: `经本机反代转给「${s.label}」，用这个源保存的 Key，不走 CodeAgent 账号。`,
      ...(m.claudeNative === true ? { claudeNative: true } : {}),
      checked: pick?.source === 'gateway' && sameSource(pick, s.id) && pick.model === m.id });
  }
  const cards = companyModels(provider).map(m => {
    const badge = proxyBadge(status, m.id);
    return { id: m.id, name: m.label === m.id ? m.id : m.label, detail: m.label === m.id ? '' : m.id, source: 'company', sourceText: status?.shared ? '共享号池' : '公司模型',
      state: badge.state, statusText: badge.text,
      tip: `${badge.tip} · ${m.contextWindow > 0 ? `模型目录窗口 ${Number(m.contextWindow).toLocaleString()} tokens` : '上下文窗口未知'}`,
      checked: pick?.source === 'company' && pick.model === m.id };
  });
  if (kind !== 'deepseek-acp') {
    const own = provider.apiProfiles?.length ? { backend: 'local' }
      : provider.own || { backend: provider.backend === 'api' ? 'api' : 'local', model: provider.model || '' };
    const api = own.backend === 'api';
    const list = api ? ownModelList({ ...provider, own }) : [''];
    // 一个接口配了多个模型：每个模型一张卡（R45），选哪张会话就用哪个模型。
    for (const model of list) cards.push({ id: cardId('own', list, model), model, name: api ? (model || '自有接口默认模型') : '沿用本机 CLI 配置', detail: '', source: 'own',
      sourceText: api ? '自有接口' : 'CLI 默认', state: api && provider.apiKeyNeedsInput ? 'needs' : 'ready', statusText: api && provider.apiKeyNeedsInput ? 'Key 无法解密，点此补填' : api ? '用你在「连接管理」里填的接口' : '用这台电脑上 CLI 自己的配置',
      tip: api ? '经你自己的接口地址和 Key，不走公司模型。' : '不经 Hub 改接口，CLI 用它本机的登录和模型设置。',
      checked: pick?.source === 'own' && (!api || list.length < 2 || (pick.model || list[0]) === model) });
    for (const profile of provider.apiProfiles || []) {
      const models = profileModels(profile);
      for (const model of models) cards.push({ id: cardId('api:' + profile.id, models, model), profileId: profile.id, model,
        name: profile.label, detail: model, source: 'api', sourceText: '自有 API', state: profile.apiKeyNeedsInput ? 'needs' : 'ready',
        statusText: profile.apiKeyNeedsInput ? 'Key 无法解密，点此补填' : profile.baseURL, tip: profile.baseURL,
        checked: pick?.source === 'api' && pick.profileId === profile.id && (models.length < 2 || (pick.model || models[0]) === model) });
    }
  } else if (provider.own?.backend === 'api') {
    // DSH 只有填过自有接口才有自有卡（公司版 DSH 没有可沿用的本机配置）。
    const list = ownModelList(provider);
    for (const model of list) cards.push({ id: cardId('own', list, model), model, name: model || '自有接口', detail: '', source: 'own', sourceText: '自有接口', state: provider.apiKeyNeedsInput ? 'needs' : 'ready',
      statusText: provider.apiKeyNeedsInput ? 'Key 无法解密，点此补填' : '用你在「连接管理」里填的接口', tip: '直连你自己的 OpenAI 兼容接口和 Key，不走公司模型和 API 网关。',
      checked: pick?.source === 'own' && (list.length < 2 || (pick.model || list[0]) === model) });
  }
  // 正走 API 网关的工具，网关模型卡排在最前；否则排在公司模型后面。
  // 走 API 网关的用户多半没有 CodeAgent：公司模型此刻用不了就不显示那两张卡，免得一屏「公司上游信息不全」（E2E 截图发现）。
  // keepCompany（模型下拉清单用）：不按「此刻就绪」藏公司模型——固定在公司模型线路的老会话，反代启动中、限流冷却时也要能选（2026-12-09 审查 P1-2）。
  if (onGateway(provider)) return [...gatewayCards, ...cards.filter(c => c.source !== 'company' || keepCompany || c.state === 'ready' || c.checked)];
  const companyCount = companyModels(provider).length;
  if (gatewayCards.length) return [...cards.slice(0, companyCount), ...gatewayCards, ...cards.slice(companyCount)];
  // 还没配 API 网关（11-19 同事反馈找不到入口）：放一张「用部门 API key」卡，点了在卡下就地配置。
  // 这台电脑没装 CodeAgent、公司模型也还没跑起来：多半是 API 用户，把它排第一并标推荐。装了 CodeAgent 的老用户顺序不变。
  const companyReady = codeagentInstalled !== false || cards.slice(0, companyCount).some(c => c.state === 'ready');
  const setup = { id: 'gw-setup', name: '用部门 API key', detail: '', source: 'gateway-setup', sourceText: 'API 网关', state: companyReady ? 'setup' : 'suggest',
    statusText: companyReady ? '没有 CodeAgent 账号时用' : '推荐：粘贴部门发的 key 就能用', tip: '部门发了 API key、没有 CodeAgent 账号的同事用这个：点一下在下面粘贴 key，Claude Code、Codex、DSH 都能用。', checked: false };
  return companyReady ? [...cards.slice(0, companyCount), setup, ...cards.slice(companyCount)] : [setup, ...cards];
}

// 模型下拉 / 会话内切换 / 群聊成员用的清单（R49，11-26 反馈「我想选其他模型，但给的选项里只能选这几个，我也没有这些模型」）：
// 和模型卡同一份来源（cardsFor），卡上不显示的（走网关时用不了的公司模型）这里也不列。每项带 route，
// 会话内切换按会话实际走的线路过滤（网关会话只列网关模型、自有接口会话只列自有接口的模型）。
// 公司版 Claude Code / Codex 永远不回落到官方模型清单：一个也没有时返回空表，界面就地说明并给「去设置添加模型」。
function modelOptions(kind, provider, status, { codeagentInstalled = null } = {}) {
  const company = new Map(companyModels(provider).map(m => [m.id, m]));
  const profiles = new Map((Array.isArray(provider?.apiProfiles) ? provider.apiProfiles : []).map(p => [p.id, p]));
  const ownWireApi = kind === 'codex' ? (provider?.ownWireApi || (provider?.backend === 'api' ? provider?.wireApi : '') || '') : '';
  const out = [];
  // 本机装了 CodeAgent 时公司模型一律进清单（不看反代此刻是否就绪）：全局切到网关后，固定在公司模型线路的会话仍要选得到（2026-12-09 审查 P1-2）。
  for (const c of cardsFor(kind, provider, status, null, { codeagentInstalled, keepCompany: true })) {
    // 本机没有 CodeAgent 时公司模型用不了：没就绪的不进清单（R49 审查 P1-3；卡片上仍显示并写明原因）。
    if (c.source === 'company') {
      if (codeagentInstalled !== false || c.state === 'ready') {
        const cm = company.get(c.id);
        out.push({ id: c.id, label: cm?.label || c.id, route: 'company', ...(typeof cm?.thinking === 'boolean' ? { thinking: cm.thinking } : {}) });
      }
    } else if (c.source === 'gateway') out.push({ id: c.model, label: `${c.model}（${c.sourceText || 'API 网关'}）`, route: 'gateway', gatewayId: c.gatewayId || 'default',
      ...(c.claudeNative === true ? { claudeNative: true } : {}) });
    else if (c.source === 'api') {
      const wireApi = kind === 'codex' ? (profiles.get(c.profileId)?.wireApi || 'responses') : '';
      out.push({ id: c.model, label: c.name + ' · ' + c.model, route: 'api', ...(c.profileId ? { profileId: c.profileId } : {}), ...(wireApi ? { wireApi } : {}) });
    } else if (c.source === 'own' && c.sourceText === 'CLI 默认') out.push({ id: '', label: '沿用本机 CLI 配置', route: 'local' });
    else if (c.source === 'own') out.push({ id: c.model || '', label: c.model ? c.model + '（自有接口）' : '自有接口默认模型', route: 'own', ...(ownWireApi ? { wireApi: ownWireApi } : {}) });
  }
  return out;
}
// 会话实际走的线路 → 它能切到的模型来源（会话内切换只能在同一条线路里换模型；换线路要新建会话）。
function sessionRoute(session) {
  if (session?.companyRoute === 'proxy') return session.companyUpstream === 'gateway' ? 'gateway' : 'company';
  if (session?.companyRoute === 'api' && !session.cliApiProfileId) return 'own';
  return '';
}
// 菜单说明与空状态用的线路（R49 审查 P2）：在 sessionRoute 之外再认出命名 API 账号（api）和沿用本机 CLI 配置（local），
// 这两种的模型清单由主进程按会话读（session:local-models），不带 route，不参与上面的过滤。
function sessionLine(session) {
  if (session?.cliApiProfileId) return 'api';
  if (session?.companyRoute === 'local') return 'local';
  return sessionRoute(session);
}
// 多源（R2）：API 源会话只列它所属那个源的模型（没有 companyGatewayId 的老会话 = 默认源）。
function optionsForSession(options, session) {
  const list = Array.isArray(options) ? options : [];
  // Qwen Code 卡片：选项是「<Hub 线路>/<模型>」，qwen 进程只带着启动时那条线路的模型，会话内只列同线路的（2026-12-17）。
  // currentModel 取不到线路再看 fixedModel；清单里一个带线路前缀的都没有（读目录失败时的静态裸名表）才保留原表，
  // 有前缀项时只给同线路的，哪怕为空（跨线路点了也切不成，审查 P2-1/P2-2）。
  const lineOf = value => (/^(hub-[a-z]+)\//.exec(String(value || '')) || [])[1] || '';
  const qwenLine = /^qwen(?:-resume)?$/.test(String(session?.kind || '')) ? lineOf(session?.currentModel?.id) || lineOf(session?.fixedModel) : '';
  const sameLine = qwenLine ? list.filter(o => o && typeof o.id === 'string' && o.id.startsWith(qwenLine + '/')) : [];
  if (qwenLine && (sameLine.length || list.some(o => lineOf(o?.id)))) return sameLine;
  const route = sessionRoute(session);
  if (!route || !list.some(o => o && o.route)) return list;
  const gatewayId = session?.companyGatewayId || 'default';
  return list.filter(o => o && o.route === route && (route !== 'gateway' || (o.gatewayId || 'default') === gatewayId));
}

// 选了 CodeAgent、部门 key 已配好、而 CodeAgent 实时读不到任何可用模型（R45，v5.6.100「连上了对话不生效」）：
// CodeAgent 不走部门 key（已拍板），请求只会发去 CodeAgent 自己的账号然后失败。返回要就地显示的一句话；不该提示时返回空串。
// 模型清单还在读（loading / 还没读）时不提示，免得一闪而过。
function codeagentGatewayHint({ selectedKind, gatewayReady, catalogState, usableCount } = {}) {
  if (selectedKind !== 'codeagent' || !gatewayReady) return '';
  if (!catalogState || catalogState === 'loading' || usableCount == null || usableCount > 0) return '';
  return 'CodeAgent 这边没有可用模型；部门 API key 不走 CodeAgent，选 Claude Code / Codex / DSH 才会用它。';
}

// #132 返工（323 候选包真机）：CodeAgent 模型清单读取失败时，原因原先只在折叠的「配置说明」里；这句放到看得见的提示行，旁边配「重新读取」。
function codeagentCatalogFailure({ selectedKind, catalog } = {}) {
  if (selectedKind !== 'codeagent' || !catalog || catalog.state !== 'failed') return '';
  const pad = n => String(n).padStart(2, '0');
  const at = catalog.at ? new Date(catalog.at) : null;
  const old = at && !Number.isNaN(at.getTime()) ? `，先用 ${pad(at.getHours())}:${pad(at.getMinutes())} 读到的清单` : '';
  return `CodeAgent 模型清单这次没读到${old}：${String(catalog.error || '原因不明').slice(0, 200)}`;
}

// 复审 P2-3：「重新读取」共享一个进行中标记（提示行和折叠区两颗按钮同步置灰，途中重画不提前恢复可点、不重复读）；
// 读取出错也收住，最后必定重读清单并重画，落到结果或新的失败原因。
function createCatalogRetry({ probe, reload, repaint } = {}) {
  let busy = null;
  const safeRepaint = () => { try { repaint && repaint(); } catch { /* 重画失败不影响收尾 */ } };
  return {
    running: () => !!busy,
    run(keys = []) {
      if (busy) return busy;
      busy = (async () => {
        try { for (const id of keys) await probe(id); } catch { /* 原因由重读后的清单状态给出 */ }
        try { await reload(); } catch { /* 同上 */ }
      })().finally(() => { busy = null; safeRepaint(); });
      safeRepaint();
      return busy;
    },
  };
}

// 「改用部门 key」该开哪个工具（审查 P1-3）：本机已装、能走部门 key 的第一个，顺序 Claude Code → Codex → DSH；
// 都没装（或还不知道）才落回 Claude Code（点了会就地给安装说明）。installed(option) 返回 true / false / null。
const GATEWAY_TARGETS = Object.freeze([
  { option: 'claude', kind: 'claude', label: 'Claude Code' },
  { option: 'codex', kind: 'codex', label: 'Codex' },
  { option: 'deepseek', kind: 'deepseek-acp', label: 'DSH' },
]);
function gatewayLaunchTarget(installed = () => null) {
  return GATEWAY_TARGETS.find(t => installed(t.option, t.kind) === true) || GATEWAY_TARGETS[0];
}

// 模型卡太多时折叠（R45-3 审查 P1-3）：默认 3 行 = 8 张模型卡 + 1 张「更多模型（+K）」，当前选中的卡一定在可见的 8 张里；
// 点「更多模型」在同一区域展开全部，最后一张变「收起」。不超过 9 张时原样全显示。
const FOLD_CELLS = 9;
function foldCards(cards, { expanded = false, cells = FOLD_CELLS } = {}) {
  const list = Array.isArray(cards) ? cards : [];
  if (list.length <= cells) return list;
  const toggle = n => ({ id: 'more', name: expanded ? '收起' : `更多模型（+${n}）`, detail: '', source: 'more', sourceText: '',
    state: 'more', statusText: expanded ? '只显示前几个模型' : '展开这个工具的全部模型', tip: '', checked: false });
  if (expanded) return [...list, toggle(0)];
  let shown = list.slice(0, cells - 1);
  const picked = list.find(c => c.checked);
  if (picked && !shown.includes(picked)) shown = [...shown.slice(0, cells - 2), picked];
  return [...shown, toggle(list.length - shown.length)];
}

function renderCards(cards, escapeHtml) {
  return cards.map(c => `<button type="button" class="session-model-card" role="radio" aria-checked="${c.checked ? 'true' : 'false'}" tabindex="${c.checked ? '0' : '-1'}"`
    + ` data-model-card="${escapeHtml(c.id)}" data-source="${escapeHtml(c.source)}" data-state="${escapeHtml(c.state)}" title="${escapeHtml(c.tip || '')}">`
    + `<span class="smc-top"><span class="smc-name">${escapeHtml(c.name)}</span>${c.sourceText ? `<span class="smc-source" data-source="${escapeHtml(c.source)}">${escapeHtml(c.sourceText)}</span>` : ''}</span>`
    + (c.detail ? `<span class="smc-detail">${escapeHtml(c.detail)}</span>` : '')
    + `<span class="smc-status"><i class="smc-dot" aria-hidden="true"></i>${escapeHtml(c.statusText)}</span>`
    + '</button>').join('');
}

module.exports = { needsDshConnection, COMPANY_KINDS, ZONE_NEEDED, unavailableNote, proxyReason, proxyBadge, companyModels, gatewayModels, preferredModel, apiSources, gatewayCardId, parseGatewayCardId, sourceLaunchOpts, sourceProblem, ownModelList, profileModels, parseCardId, defaultPick, saveRequest, launchPickRequest, memberSaveRequests, cardsFor, renderCards, codeagentGatewayHint, codeagentCatalogFailure, createCatalogRetry, gatewayLaunchTarget, foldCards,
  modelOptions, sessionRoute, sessionLine, optionsForSession, refreshedSharedPick };
