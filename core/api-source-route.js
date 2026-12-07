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
// 写进会话记录的字段（恢复、分支、侧栏标签都靠它）。
function sessionFields(source) {
  return source ? { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: source.gatewayId } : {};
}

module.exports = { gatewayIdOf, sessionSource, launchValues, dshConfig, sessionFields };
