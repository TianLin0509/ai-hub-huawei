'use strict';
// Distribution identity comes from the shipped marker, never from an API key or user preference.
const distribution = require('./distribution');
const companyOnly = () => distribution.target === 'company';
function assertExternalAiAllowed() {
  if (companyOnly()) throw new Error('公司版 AI 任务只使用 CodeAgent；语音只使用本地识别，不调用外部 AI 服务。');
}
function assertKind(kind) {
  if (!distribution.kindAllowed(kind)) throw new Error('当前发行版不支持此会话类型，请选择启动中心提供的工具。');
}
// 功能里的单次模型调用（蒸馏自己等）：公司版本来就只用 CodeAgent，CodeAgent（含 Lite）放行，其余后端照旧拦。
// 2026-11-30：蒸馏自己曾不分后端直接调 assertExternalAiAllowed，公司版连 CodeAgent 也被拦，点一次秒回 model-failed。
function featureKindAllowed(kind, company) {
  // company 只认布尔（测试注入）；别的值（例如被 .filter 当下标传进来）一律按本机发行版判断。
  if (typeof company !== 'boolean') company = companyOnly();
  return !company || String(kind || '').replace(/-(?:resume|lite)$/, '') === 'codeagent';
}
function assertFeatureKindAllowed(kind, company) {
  if (!featureKindAllowed(kind, company)) throw new Error('公司版 AI 任务只使用 CodeAgent；语音只使用本地识别，不调用外部 AI 服务。');
}
// Single-session CLI availability does not widen company automation or group membership.
function taskKindAllowed(kind) {
  return distribution.kindAllowed(kind)
    && (!companyOnly() || String(kind || '').replace(/-(?:resume|lite)$/, '') === 'codeagent');
}
function assertTaskKind(kind) {
  assertKind(kind);
  if (!taskKindAllowed(kind)) throw new Error('公司版后台 AI 任务只使用 CodeAgent；其他工具请从启动中心新建单会话。');
}
// 群聊成员（2026-11-12 同事提出）：和启动中心的单会话一样可选 CodeAgent / Claude Code / Codex / DSH，默认仍是 CodeAgent。
// 后台 AI 任务仍只用 CodeAgent。组队成员（R58b）另见 main/team/backends.js TEAM_MEMBER_KINDS，负责人仍只能是 CodeAgent。
const COMPANY_GROUP_KINDS = ['codeagent', 'claude', 'codex', 'deepseek-acp'];
function groupKindAllowed(kind) {
  return distribution.kindAllowed(kind)
    && (!companyOnly() || COMPANY_GROUP_KINDS.includes(String(kind || '').replace(/-(?:resume|lite)$/, '')));
}
function assertGroupKind(kind) {
  assertKind(kind);
  if (!groupKindAllowed(kind)) throw new Error('公司版群聊成员可选 CodeAgent、Claude Code、Codex、DSH。');
}
module.exports = { companyOnly, assertExternalAiAllowed, featureKindAllowed, assertFeatureKindAllowed, assertKind, taskKindAllowed, assertTaskKind, COMPANY_GROUP_KINDS, groupKindAllowed, assertGroupKind };
