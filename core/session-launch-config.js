'use strict';
// 会话「当前配置」与建会话时记下的启动参数（serveLaunchOpts）之间的口径：原地重建、回落改建都用这里，
// 用户在详细配置里刚改过的模型、权限档等以会话当前值为准，整体覆盖旧启动参数。
// - 布尔项按显式值带（从 true 改回 false 也能清回）；没设置过的项不带，沿用启动参数；
// - 会话里显式清空了的项（字段在、值为空）从启动参数里去掉，不回弹旧值；
// - 模型连同钉选字段（fixedModel、codeagentUserModel、modelPinSource）和供应商路由字段一起覆盖：启动时 fixedModel 优先于 model，
//   只覆盖 model 会被快照里旧的 fixedModel 反压回去；供应商不跟着换会把新模型配到旧供应商上。
// 「要不要按当前配置重建」不在这里比对：由成员详细配置保存时落的「启动配置待生效」标记（launchConfigPending）决定。

const VALUE_KEYS = ['permissionMode', 'effort', 'mcpProfile', 'codexSpeedTier', 'contextMax', 'contextWindowOverride', 'deepseekRoute', 'codeagentPoolAccount', 'companyProxyAccount', 'taskMode'];
const BOOL_KEYS = ['workspaceGuard', 'fastMode'];
const MODEL_PIN_KEYS = ['fixedModel', 'codeagentUserModel', 'modelPinSource'];
const ROUTE_KEYS = ['codeagentModelProvider', 'codeagentModelProviderLabel', 'codeagentModelMenuLabel', 'codeagentRouteModel'];
// 接入线路一组（公司模型 / 网关源 / 自有接口 / 本机配置 / 命名 API 账号）：会话记录里有线路时整体以它为准，旧线路残留一起清掉。
const LINE_KEYS = ['companyRoute', 'companyUpstream', 'companyGatewayId', 'cliApiProfileId', 'cliApiProfileLabel', 'cliApiRevision'];
function lineFields(info = {}) {
  const out = {};
  if (['proxy', 'api', 'local'].includes(info.companyRoute)) out.companyRoute = info.companyRoute;
  if (info.companyRoute === 'proxy' && info.companyUpstream === 'gateway') Object.assign(out, { companyUpstream: 'gateway', companyGatewayId: info.companyGatewayId || 'default' });
  return Object.assign(out, require('./cli-api-profiles').metadata(info));
}
const empty = value => value === undefined || value === null || value === '';

function currentLaunchConfig(info = {}) {
  const out = {};
  for (const key of VALUE_KEYS) if (!empty(info[key])) out[key] = info[key];
  out.workspaceGuard = info.workspaceGuard === true;
  if (typeof info.fastMode === 'boolean') out.fastMode = info.fastMode;
  const model = require('./session-capabilities').sessionModelId(info);
  if (model) {
    out.model = model;
    const pins = require('./session-model-pin').modelPinFields(info);
    for (const key of MODEL_PIN_KEYS) if (pins[key]) out[key] = pins[key];
    Object.assign(out, require('./codeagent-model-choice').routeFields(info));
  }
  return out;
}

/** 启动参数 + 会话当前配置：模型变了时旧的钉选与供应商路由字段整体去掉，换成当前的；会话里清空了的项不回弹。 */
function overlayLaunchConfig(launch = {}, info = {}) {
  const current = currentLaunchConfig(info);
  const merged = { ...(launch || {}) };
  if (current.model) for (const key of [...MODEL_PIN_KEYS, ...ROUTE_KEYS]) delete merged[key];
  const line = lineFields(info);
  if (Object.keys(line).length) { for (const key of LINE_KEYS) delete merged[key]; Object.assign(merged, line); }
  for (const key of [...VALUE_KEYS, ...BOOL_KEYS]) if (key in info && empty(info[key]) && !(key in current)) delete merged[key];
  return Object.assign(merged, current);
}

module.exports = { currentLaunchConfig, overlayLaunchConfig };
