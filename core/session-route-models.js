'use strict';

// 公司版会话在会话内能切到的模型表（R49 起的口径，2026-12-17 从 main/ipc/session-handlers.js 挪出来共用）：
// 公司模型 / API 网关（companyRoute=proxy）→ 反代模型表；沿用本机 CLI 配置或命名 API 账号 → 本机目录 / 账号模型表；
// 自有接口（companyRoute=api）→ 它的模型表。返回 null 表示不是公司版线路，调用方按 CLI 官方模型名校验。
//
// 终端（PTY）切换走 prepare / confirm-session-model-switch，卡片（Claude stream-json 原生）切换走
// claude-native:set-model；两条路必须用同一张表，否则下拉列出来的模型点了会被另一边拒掉
// （2026-12-17：网关会话卡片里点 glm / qwen 报「无法为当前 Claude 会话选择该模型」）。

const path = require('path');

function baseKind(session) {
  return String(session?.kind || '').replace(/-resume$/, '').toLowerCase();
}

function proxyModelIds(session) {
  const proxy = require('./company-model-proxy');
  return session?.companyUpstream === 'gateway'
    ? proxy.gatewayShownIds(require('./data-dir').getHubDataDir(), session.companyGatewayId)
    : proxy.MODEL_IDS;
}

// 自有接口（公司版 providers.<kind>.backend = api）的模型表：默认模型 + 可选模型（R45 起一个接口可配多个）。
// 全局线路此刻切到了公司模型 / 网关时，自有接口留在 own_api 里，ownSource 两种情况都读得到（R49 审查 P1-1）。
function ownApiModelIds(kind = 'claude') {
  try {
    const o = require('./company-api-config').ownSource(require('./hub-config').readConfigJsonForUpdate(), kind);
    return [...new Set([o.model, ...(o.models || [])].filter(Boolean))];
  } catch { return []; }
}

function localCliModels(session) {
  // 与原 session-handlers 版逐字一致：只去 -resume，不改大小写（审查第 3 条）。
  const kind = String(session?.kind || '').replace(/-resume$/, '');
  if ((session?.companyRoute !== 'local' && !session?.cliApiProfileId) || !['codex', 'claude'].includes(kind)) throw new Error('这个会话没有选择沿用本机 CLI 配置');
  if (session.cliApiProfileId) {
    const profiles = require('./cli-api-profiles');
    const profile = profiles.readConnection(kind, session, require('./data-dir').getHubDataDir());
    // 这个 API 账号配了多个模型：会话内模型菜单列全部（同一个接口地址才列，R45-3 审查 P2-1）。
    let current = null;
    try { current = profiles.profiles(require('./hub-config').readConfigJsonForUpdate(), kind).find(p => p.id === profile.id); } catch { current = null; }
    const ids = [...new Set([profile.model, ...(current && current.baseURL === profile.baseURL && Array.isArray(current.modelList) ? current.modelList : [])].filter(Boolean))];
    return { ok: true, models: ids.map(id => ({ id, label: id })), defaultModel: profile.model };
  }
  const configDir = kind === 'codex' ? session.codexRuntimeHome || (session.codexSessionsRoot ? path.dirname(session.codexSessionsRoot) : undefined)
    : session.claudeConfigDir || session.claudeRuntimeHome;
  return require('./local-cli-models').readLocalCliModels(kind, { configDir });
}

function companySwitchModels(session, kind = baseKind(session)) {
  if (!session || !['codex', 'claude'].includes(kind)) return null;
  if (session.companyRoute === 'proxy') return proxyModelIds(session);
  if (session.companyRoute === 'local' || session.cliApiProfileId) return localCliModels(session).models.map(model => model.id);
  if (session.companyRoute === 'api') return ownApiModelIds(kind);
  return null;
}

// Claude 会话能不能切到 modelId：公司版线路查线路模型表（读表出错按「不在表里」处理），其余按 Claude 官方模型名。
// 公司线路只收字符串、原样比对：校验的值就是下发和保存的值（审查第 4 条）。普通会话保持 isClaudeModelSelection 原口径。
function claudeSwitchAllowed(session, modelId) {
  let routeModels;
  try { routeModels = companySwitchModels(session, 'claude'); } catch { routeModels = []; }
  if (!routeModels) return require('./model-options').isClaudeModelSelection(modelId);
  return typeof modelId === 'string' && modelId !== '' && routeModels.includes(modelId);
}

module.exports = { proxyModelIds, ownApiModelIds, localCliModels, companySwitchModels, claudeSwitchAllowed };
