'use strict';
// 答疑沿用新建会话的默认选型；替代候选来自这台电脑实际可用的模型，不把 CLI 的 "default" 占位词当具体模型名（#3184）。
const fs = require('node:fs');
const path = require('node:path');
const eq = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
const isPlaceholderModel = value => /^default$/i.test(String(value || '').trim());
const concreteModel = value => {
  const s = String(value || '').trim();
  return s && !isPlaceholderModel(s) && require('../model-id').isSafeModelId(s) ? s : '';
};

function usableCodeAgentModels(dataDir, configDir = null, { env = process.env,
  resolveCodeAgent = require('../codeagent-config').resolveCodeAgentConfig } = {}) {
  let dir = configDir;
  if (!dir) { try { dir = resolveCodeAgent(env)?.configDir || ''; } catch { dir = ''; } }
  const modelsMod = require('../codeagent-models');
  const pool = require('../codeagent-pool');
  const avoided = dataDir ? modelsMod.unavailableModels(dataDir, { accountKey: 'personal' }) : new Map();
  const out = [];
  const push = item => {
    const id = concreteModel(item?.id);
    if (!id || item?.unavailable || avoided.has(id.toLowerCase())) return;
    const provider = String(item?.provider || '').trim();
    if (out.some(x => eq(x.id, id) && (x.provider || '') === provider)) return;
    out.push({ ...item, id, label: item?.label || modelsMod.modelLabel(id), ...(provider ? { provider } : {}) });
  };
  if (dataDir) {
    for (const m of require('../codeagent-assistant-route').modelOptions(dataDir, 'personal', dir)) push(m);
  }
  if (dir) {
    for (const row of modelsMod.settingsProviderModels(dir)) {
      push({ id: row.id, label: row.providerName ? `${row.id} · ${row.providerName}` : row.id,
        provider: row.providerName, providerLabel: row.providerName, menuLabel: row.id });
    }
    const known = pool.accountModels(dir, undefined, dataDir ? pool.personalModelsFile(dataDir) : null);
    const configured = modelsMod.configuredModels(dir);
    const allLower = new Set((known.models || []).map(id => String(id || '').toLowerCase()));
    for (const rawId of known.models || []) {
      const id = concreteModel(rawId);
      if (!id) continue;
      const authListed = configured.authoritative && (configured.models || []).some(x => eq(x, id));
      if (!authListed && allLower.has(id.toLowerCase() + '-auto')) continue;
      push({ id });
    }
  }
  if (dataDir) {
    try {
      const cache = require('../company-proxy/model-catalog.cjs').readCache(dataDir);
      for (const row of cache?.accounts?.personal?.models || []) {
        if (!row?.routeOnly) push({ id: concreteModel(row?.menuId) || concreteModel(row?.id), label: row?.label });
      }
    } catch { /* 代理目录缓存尚未生成 */ }
  }
  return out;
}

function defaultChoice(dataDir, kind, { config = require('../hub-config').getConfig(), env = process.env,
  resolveCodeAgent = require('../codeagent-config').resolveCodeAgentConfig } = {}) {
  if (kind !== 'codeagent' && require('../company-api-config').isCompany()) {
    const saved = concreteModel(require('../default-model-preference').readDefaultModels(config)[kind]);
    return { kind, model: saved };
  }
  if (kind !== 'codeagent') {
    return { kind, model: concreteModel(require('../default-model-preference').resolveDefaultModel(kind, config)) };
  }
  const dir = resolveCodeAgent(env)?.configDir;
  if (!dir) return { kind, model: '' };
  const pool = require('../codeagent-pool'), launch = require('../codeagent-launch-model');
  const known = pool.accountModels(dir, undefined, pool.personalModelsFile(dataDir));
  const blocked = require('../codeagent-models').unavailableModels(dataDir, { accountKey: 'personal' });
  const hub = launch.hubDefaultModel(config, { ...known, blocked });
  if (concreteModel(hub.model)) return { kind, model: concreteModel(hub.model) };
  let model = concreteModel(require('../codeagent-model-route').personalModels({ dataDir, personalDir: dir, single: true }).defaultModel);
  const rawSettings = pool.readSettingsModel(dir);
  const current = concreteModel(rawSettings);
  if (!model) {
    const last = launch.lastEntry(dataDir, 'personal');
    let settingsAt = 0;
    try { settingsAt = fs.statSync(path.join(dir, 'settings.json')).mtimeMs; } catch { /* CLI 尚无配置 */ }
    model = concreteModel(launch.chooseLaunchModel({ ...known, singleModelReliable: true, current,
      currentNewer: settingsAt > last.at, last: concreteModel(last.model), first: '' }).model);
  }
  // 清单未知且配置里是具体模型名时沿用它；若配置里写的是 "default" 占位词，从这台电脑可用模型里挑第一个直接覆盖，免得 CLI 按 "default" 请求被拒。
  if (model || current) return { kind, model: model || current };
  if (isPlaceholderModel(rawSettings) || isPlaceholderModel(config?.defaultModels?.codeagent)) {
    const hit = usableCodeAgentModels(dataDir, dir, { env, resolveCodeAgent })[0];
    if (hit) return { kind, model: hit.id, ...require('../codeagent-model-choice').routeFields(hit) };
  }
  return { kind, model: '' };
}

function defaultModel(dataDir, kind, options = {}) {
  return defaultChoice(dataDir, kind, options).model;
}

function modelUnavailable(error) {
  const text = String(error?.message || error || '');
  return /模型[^\n]*(?:升级|调整.{0,4}权限|无权限|没有权限|不可用|不存在|不支持|未授权|配置有误)|(?:无权限|没有权限|无权|不支持|无法使用)[^\n]*模型|model[^\n]*(?:not[_ -]found|not[_ -]available|unavailable|does not exist|not exist|not[_ -]supported|not[_ -]permitted|permission|access|unauthorized|forbidden)|(?:no access|do not have access|not authorized)[^\n]*model/i.test(text);
}

function alternative(dataDir, failed, { env = process.env, findCommand, config, resolveCodeAgent } = {}) {
  const routeFields = require('../codeagent-model-choice').routeFields;
  const ROUTE_SOURCES = require('../harness-route').SOURCES;
  const routeSource = s => (s && ROUTE_SOURCES.includes(s) ? s : '');
  const catalog = () => require('../feature-agent-choice').catalog(dataDir, { env, findCommand });
  let backends = null;
  const rows = () => (backends ||= catalog());
  const models = failed.kind === 'codeagent'
    ? usableCodeAgentModels(dataDir, null, { env, resolveCodeAgent })
    : rows().find(b => b.kind === failed.kind && b.available)?.models || [];
  // 公司版外壳的模型带线路来源（部门 key / 公司模型），同引擎替代只在同一线路来源里找；非公司版模型的 source 是目录出处元数据（如 official-catalog），不能写进线路 source。
  const failedSource = routeSource(failed.source);
  const options = models.filter(m => !m.unavailable && concreteModel(m.id) && !eq(m.id, failed.model) && (!failedSource || routeSource(m.source) === failedSource));
  const preferred = defaultModel(dataDir, failed.kind, { env, config, resolveCodeAgent });
  const next = options.find(m => eq(m.id, preferred)) || options[0];
  if (next) {
    const pickedSource = failedSource || routeSource(next.source);
    return { kind: failed.kind, model: next.id, ...(pickedSource ? { source: pickedSource } : {}),
      ...(pickedSource === 'api' && next.profileId ? { profileId: next.profileId } : {}), ...routeFields(next) };
  }
  // 当前引擎真没有其他可用模型时（如 CodeAgent 只配了 default 且账号无权限），再看这台电脑上已配好的其他可用后端（部门 API key / 自有接口等）。
  for (const b of rows()) {
    if (!b.available || b.kind === failed.kind || b.kind === 'codeagent-lite' || b.kind === 'api-gateway') continue;
    const list = b.kind === 'codeagent'
      ? usableCodeAgentModels(dataDir, null, { env, resolveCodeAgent })
      : (b.models || []).filter(m => !m.unavailable && concreteModel(m.id) && !(failed.kind === 'codeagent' && routeSource(m.source) === 'company'));
    const defSrc = routeSource(b.defaultSource);
    const hit = list.find(m => (!defSrc || routeSource(m.source) === defSrc) && eq(m.id, b.defaultModel)) || list[0];
    if (hit) {
      const hitSrc = routeSource(hit.source);
      return { kind: b.kind, model: hit.id, ...(hitSrc ? { source: hitSrc } : {}),
        ...(hitSrc === 'api' && hit.profileId ? { profileId: hit.profileId } : {}), ...routeFields(hit) };
    }
  }
  return null;
}

module.exports = { isPlaceholderModel, concreteModel, usableCodeAgentModels, defaultChoice, defaultModel, modelUnavailable, alternative };
