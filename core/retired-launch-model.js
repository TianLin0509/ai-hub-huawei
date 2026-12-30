'use strict';
// 会话要用的型号在它那条公司线路上已下架时换成哪个、提示怎么写。只管公司模型和 API 网关两条线路；
// 自有接口、本机 CLI 配置、CodeAgent 各有自己的规则，不经这里。
// 新建、恢复、重启、分支、定时唤醒（session-manager _createSession）与终端里重拉（_relaunchCliInner）共用。
const base = kind => String(kind || '').replace(/-resume$/, '');

// values：COMPANY_CLI / *_BACKEND / *_UPSTREAM（Claude、Codex）；dshConfig：DSH 的合成配置。不走公司线路返回 null。
function lineOf(kind, { values = {}, dshConfig = {}, gatewayId = '' } = {}) {
  const k = base(kind);
  const [company, backend, upstream] = k === 'claude' ? [values.COMPANY_CLI, values.CLAUDE_BACKEND, values.CLAUDE_UPSTREAM]
    : k === 'codex' ? [values.COMPANY_CLI, values.CODEX_BACKEND, values.CODEX_UPSTREAM]
      : k === 'deepseek-acp' ? [dshConfig.companyCli, gatewayId ? 'proxy' : dshConfig.dshBackend, gatewayId ? 'gateway' : dshConfig.dshUpstream] : [];
  return company && backend === 'proxy' ? { gateway: upstream === 'gateway', gatewayId, dataDir: require('./data-dir').getHubDataDir() } : null;
}

// 型号还在（或本机没有目录、没法判断）返回 null；下架了返回 { from, to, reason, at }。
// strict：用户当场点名的，直接抛 MODEL_NOT_IN_CATALOG，由发起的那个入口接住。
// recorded：会话记录或配置明确保存过的型号（即使名字是 gpt-4.1 这类框架模型，下架替换时也要如实记下并提示）。
function changeFor(model, line, { strict = false, recorded = false } = {}) {
  if (!line || !model) return null;
  const proxy = require('./company-model-proxy');
  if (strict) proxy.launchModel(model, { ...line, strict: true });
  const picked = proxy.chooseLaunchModel(model, { ...line, recorded });
  return picked.retired ? change(picked.retired, picked.id) : null;
}
const change = (from, to) => ({ from, to, reason: '已下架', at: Date.now() });

// 换掉之后会话要记下的字段：恢复、重启都按新型号，同一会话因此只提示一次。
function pinFields(modelChange) {
  return { fixedModel: modelChange.to, modelPinSource: 'auto-switch', modelChange, modelSwitchConfirmedAt: modelChange.at, actualModel: undefined };
}

// 按会话记录认它在哪条公司线路上；不在公司线路返回 null。
function lineOfSession(session = {}, config = {}) {
  const dataDir = require('./data-dir').getHubDataDir();
  if (base(session.kind) === 'qwen') return String(session.acpProfileId || '') !== 'qwen:company' ? null
    : { gateway: config.dshBackend === 'proxy' && config.dshUpstream === 'gateway', gatewayId: '', dataDir };
  if (session.companyRoute !== 'proxy' || !['claude', 'codex', 'deepseek-acp'].includes(base(session.kind))) return null;
  return { gateway: session.companyUpstream === 'gateway', gatewayId: session.companyGatewayId || '', dataDir };
}
// 千问的型号带线路前缀（hub-company/型号），核对时去掉。
const bare = (session, model) => (base(session.kind) === 'qwen' ? String(model || '').replace(/^hub-company\//, '') : model);
// 正在运行的会话记着的型号是否已下架（决定重启时能不能沿用旧进程的启动参数）。
function changeForSession(session = {}, config = {}) {
  const line = lineOfSession(session, config);
  return line ? changeFor(bare(session, require('./session-capabilities').sessionModelId(session)), line, { recorded: true }) : null;
}
// 用户当场给一个已有会话换型号：能用返回空串，不能用返回白话原因（含可选型号）。会话不动。
function namedModelProblem(session, model, config = {}) {
  try { changeFor(bare(session, model), lineOfSession(session, config), { strict: true }); return ''; }
  catch (error) { if (error.code !== 'MODEL_NOT_IN_CATALOG' && error.code !== 'SHARED_MODEL_UNAVAILABLE') throw error; return error.message; }
}

const shown = id => String(id || '').replace(/^hub-company\//, '');
function notice(sessionId, modelChange) {
  return { sessionId, level: 'warning', persistent: true, noticeType: 'model-downgrade',
    message: `原来的模型 ${shown(modelChange.from)} 已下架，已改用 ${shown(modelChange.to)}。` };
}

module.exports = { lineOf, changeFor, change, pinFields, changeForSession, namedModelProblem, notice };
