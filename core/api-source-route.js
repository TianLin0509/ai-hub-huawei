'use strict';

// 会话直接点名某个命名 API 源（2026-12-07 R2）：启动中心点了某个源的模型卡、群聊成员各自选了不同的源时，
// 建会话参数里带 companyGatewayId（以及 companyRoute 'proxy'、companyUpstream 'gateway'）。
// 这一个会话就走本机反代上的该源，不看、也不改写全局的「自有 API」接入方式——以前点网关卡会把整个工具的接入方式改成网关，
// 别的会话、别的工具跟着变，还可能误停反代。
// 旧会话（没有 companyGatewayId）完全照旧：按全局接入方式启动。
const ID = /^[a-z0-9_]{1,24}$/;
const baseKind = kind => String(kind || '').replace(/-resume$/, '');
const KINDS = new Set(['claude', 'codex', 'deepseek-acp']);

function gatewayIdOf(value) { return ID.test(String(value || '')) ? String(value) : ''; }

// 公司模型转发给上游的三档。只按会话自身判断，同一模型名也可能在本机、网关或自有来源上。
const COMPANY_PROXY_EFFORTS = Object.freeze(['low', 'medium', 'high']);
function companyEffortLevels(session) {
  const kind = baseKind(String(session?.kind || '').trim().toLowerCase());
  if (kind !== 'codex' && kind !== 'claude') return null;
  if (session.cliApiProfileId || session.companyUpstream === 'gateway' || gatewayIdOf(session.companyGatewayId)) return null;
  if (session.companyRoute) return session.companyRoute === 'proxy' ? COMPANY_PROXY_EFFORTS : null;
  // 旧 Codex 会话没有线路字段时，沿用其实际会话目录判断。
  return kind === 'codex' && /[\\/]codex-company-proxy[\\/]sessions[\\/]?$/.test(session.codexSessionsRoot || '')
    ? COMPANY_PROXY_EFFORTS : null;
}

function companyEffortError(session, effort) {
  const levels = effort && companyEffortLevels(session);
  const level = typeof effort === 'string' ? effort.trim().toLowerCase() : effort;
  return levels && !levels.includes(level) ? '公司模型只支持低、中、高三档思考强度，请重新选择。' : '';
}

// 这次启动是否点名了某个 API 源；是就返回 { gatewayId }，否则 null。只在公司版（COMPANY_CLI / companyCli）生效。
function sessionSource(kind, opts = {}, companyCli = false) {
  if (!companyCli || !opts || !KINDS.has(baseKind(kind))) return null;
  const gatewayId = gatewayIdOf(opts.companyGatewayId);
  if (!gatewayId) return null;
  if (opts.companyRoute && opts.companyRoute !== 'proxy') return null;
  if (opts.companyUpstream && opts.companyUpstream !== 'gateway') return null;
  return { gatewayId };
}
// Claude Code / Codex 的启动参数：只对这一个会话改成「经本机反代 → API 源」。
function launchValues(values = {}, kind) {
  const base = baseKind(kind);
  if (base === 'claude') return { ...values, CLAUDE_BACKEND: 'proxy', CLAUDE_UPSTREAM: 'gateway' };
  if (base === 'codex') return { ...values, CODEX_BACKEND: 'proxy', CODEX_UPSTREAM: 'gateway' };
  return values;
}
// DSH 读的是合成配置（hub-config）：同样只对这一个会话改。
function dshConfig(config = {}) { return { ...config, dshBackend: 'proxy', dshUpstream: 'gateway' }; }
// 建会话时走「公司模型」（经本机反代 → CodeAgent 账号，companyRoute 'proxy'、没有网关上游）的会话：
// 交接、重启、休眠恢复都固定在这条线路上，不随之后的全局接入方式漂走（2026-12-09 反馈：配过一次网关 key，
// 三个工具的全局接入方式被切到网关，升级重启后老会话跟着变成网关会话——会话内选不到 CodeAgent 模型、用错 key 报「key 无效」）。
function companyPinned(kind, opts = {}, companyCli = false) {
  if (!companyCli || !opts || !KINDS.has(baseKind(kind))) return false;
  return opts.companyRoute === 'proxy' && !opts.companyUpstream && !gatewayIdOf(opts.companyGatewayId);
}
// 公司模型线路的启动参数（Claude Code / Codex）：模型名沿用会话自己的，网关模型名公司线路认不了时 launchModel 自动回到公司默认模型。
function companyLaunchValues(values = {}, kind) {
  const base = baseKind(kind);
  if (base === 'claude') return { ...values, CLAUDE_BACKEND: 'proxy', CLAUDE_UPSTREAM: '' };
  if (base === 'codex') return { ...values, CODEX_BACKEND: 'proxy', CODEX_UPSTREAM: '' };
  return values;
}
// DSH 的合成配置：同样只对这一个会话改回公司模型线路。
function companyDshConfig(config = {}) { return { ...config, dshBackend: 'proxy', dshUpstream: '' }; }
// 写进会话记录的字段（恢复、分支、侧栏标签都靠它）。
function sessionFields(source) {
  return source ? { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: source.gatewayId } : {};
}

// 重启时「关掉再新建」要沿用的线路字段（main/ipc/session-handlers.js createFresh）：和休眠恢复
// （main/ipc/resume-session-handlers.js）同一口径——点名的 API 源、没有源 id 的老网关会话（= 默认源）、
// 本机配置线路、命名 API 账号、公司模型固定号、DeepSeek 接入方式，都原样带回，不随当时的全局接入方式漂走。
function carryFields(session = {}) {
  if (!session) return {};
  const routeKind = KINDS.has(baseKind(session.kind));
  return {
    ...(session.companyRoute === 'proxy' && session.companyUpstream === 'gateway' && routeKind
      ? { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: gatewayIdOf(session.companyGatewayId) || 'default' } : {}),
    // 公司模型（CodeAgent 账号）会话同样固定线路。
    ...(session.companyRoute === 'proxy' && session.companyUpstream !== 'gateway' && routeKind ? { companyRoute: 'proxy' } : {}),
    ...(session.companyRoute === 'local' ? { companyRoute: 'local' } : {}),
    ...require('./cli-api-profiles').metadata(session),
    ...(session.companyProxyAccount && routeKind ? { companyProxyAccount: session.companyProxyAccount } : {}),
    ...(session.deepseekRoute ? { deepseekRoute: session.deepseekRoute } : {}),
  };
}

module.exports = { gatewayIdOf, sessionSource, launchValues, dshConfig, companyPinned, companyLaunchValues, companyDshConfig, sessionFields, carryFields,
  COMPANY_PROXY_EFFORTS, companyEffortLevels, companyEffortError };
