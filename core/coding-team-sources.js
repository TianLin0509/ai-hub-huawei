'use strict';

// 只把对话所需的目录给小队。地址、个人备注、凭据与网络配置都留在主进程。
// 由主进程判断，界面和会话只需要知道是否可用。自有端点沿用原有对话能力。
function restrictions(view) {
  return gatewayModels(view).length ? {} : { companySourceUnsupported: true };
}
function gatewayModels(view) {
  if (!view?.keySet || view.enabled === false || view.protocol !== 'chat' ||
      !require('./coding-model-policy').trustedGateway(view.baseURL)) return [];
  const allowed = new Set([...(view.models || []), ...(view.customModels || [])]);
  const ids = (view.enabledModels?.length ? view.enabledModels : [...allowed]).filter(id => allowed.has(id));
  return require('./api-gateway-catalog').partitionChatModels(ids).chatModels;
}

function list(dataDir) {
  if (!require('./coding-driver').enabled()) return [];
  const proxy = require('./company-model-proxy');
  const models = proxy.companyModels(dataDir).filter(m => !m.routeOnly).map(m => m.id);
  const preferred = proxy.companyDefaultModel(dataDir);
  const out = [{ id: 'company', label: 'CodeAgent 公司模型', models, defaultModel: models.includes(preferred) ? preferred : models[0] }];
  const labels = new Map();
  for (const row of require('./api-sources').enabledSources(dataDir)) {
    const models = gatewayModels(row);
    if (!models.length || row.id === 'company' || !require('./api-source-route').gatewayIdOf(row.id)) continue;
    const name = row.origin === 'ascend-free' ? '免费 API' : '部门 API';
    const index = (labels.get(name) || 0) + 1;
    labels.set(name, index);
    out.push({ id: row.id, label: name + (index > 1 ? ' ' + index : ''), models,
      defaultModel: models.includes(row.model) ? row.model : models[0] });
  }
  return out;
}

// 只有经检查的顶层会话可以发起协作。API 负责人未另指来源时，沿用所选源，不动全局首选。
function inherited(lead) {
  if (!require('./coding-driver').supports(lead) || lead.companyRoute !== 'proxy') return '';
  return lead.companyUpstream === 'gateway' ? lead.companyGatewayId || 'default' : 'company';
}
function forBackend(backend, sources, source) {
  if (!source) return backend;
  if (!backend || backend.installed === false) return backend;
  // 点名的来源由 launch(source) 只给这个成员带上，不看这个工具自己的全局接入方式。
  if (!['claude', 'codex', 'deepseek-acp'].includes(backend.kind)) return { ...backend, ready: false, models: [], unavailableReason: '仅支持公司模型。' };
  const row = sources.find(s => s.id === source);
  if (!row) return { ...backend, ready: false, models: [], defaultModel: '', routeLabel: '原来源不可用',
    unavailableReason: '所选公司来源不可用，请查 hub team accounts 的 sources。不自动更换。' };
  return { ...backend, companyRoute: true, ready: true, routeLabel: row.label, models: row.models, defaultModel: row.defaultModel, unavailableReason: '' };
}
function launch(source) {
  if (!source || !require('./coding-driver').enabled()) return {};
  return source === 'company' ? { companyRoute: 'proxy' } :
    { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: source };
}
module.exports = { restrictions, gatewayModels, list, inherited, forBackend, launch };
