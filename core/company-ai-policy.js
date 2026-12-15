'use strict';
// Distribution identity comes from the shipped marker, never from an API key or user preference.
// 发行版模块按需取（不在加载时取）：core/distribution.js 加载时要读下面的 ZCode 开关，两边互相引用时不能拿到半成品。
const dist = () => require('./distribution');
const distribution = { get target() { return dist().target; }, kindAllowed: kind => dist().kindAllowed(kind) };
// ZCode 公司版开关（2026-12-12）：开 = 公司版能用 ZCode（启动中心、卡片 ⇄ 终端、群聊、一键补装），模型只走公司线路
// （core/zcode-acp-profile.js）；关 = 公司版里 ZCode 整个不出现（发行版的 AI 列表、群聊成员都去掉它）。只有这一个开关。
const ZCODE_COMPANY_ENABLED = true;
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
// 2026-12-11：千问能进群（每一轮的开始、结束信号已接好，群里能正确结算、取到这一轮的回答）。
// Kimi 群聊代码保留，但 Kimi Code 2.9.1 真机上长消息还提交不上、提交不上时也不会及时落成「未发出」，这一版先不进群（负责人 #1788）。
// pi、opencode、Hermes 还没接好群聊的停止结算和连发保护，这一版不进群（GROUP_UNSUPPORTED_REASON）。
// 2026-12-12：ZCode 能进群（钩子给出每一轮的开始、结束信号，结束信号里带着这一轮的回答，core/zcode-cli-session.js），跟开关走。
const COMPANY_GROUP_KINDS = Object.freeze(['codeagent', 'claude', 'codex', 'deepseek-acp', 'kimi', 'qwen', ...(ZCODE_COMPANY_ENABLED ? ['glm'] : [])]);
const GROUP_UNSUPPORTED_REASON = Object.freeze({
  kimi: '即将支持，这一版先在「新建会话」里单独用',
  pi: '群聊里的停止、连发保护还没接好，下一版支持',
  opencode: '群聊里的停止、连发保护还没接好，下一版支持',
  hermes: '群聊里的停止、连发保护还没接好，下一版支持',
});
const GROUP_KIND_NAMES = Object.freeze({ kimi: 'Kimi', pi: 'pi', opencode: 'opencode', hermes: 'Hermes' });
function groupKindAllowed(kind) {
  const base = String(kind || '').replace(/-(?:resume|lite)$/, '');
  // 暂不支持群聊的种类两个版本都拦（审查 P1-3：非公司版后端原来不拦）。
  if (Object.prototype.hasOwnProperty.call(GROUP_UNSUPPORTED_REASON, base)) return false;
  return distribution.kindAllowed(kind)
    && (!companyOnly() || COMPANY_GROUP_KINDS.includes(base));
}
function assertGroupKind(kind) {
  assertKind(kind);
  if (groupKindAllowed(kind)) return;
  const base = String(kind || '').replace(/-(?:resume|lite)$/, '');
  if (GROUP_UNSUPPORTED_REASON[base]) throw new Error(`${GROUP_KIND_NAMES[base] || base} 暂不支持群聊：${GROUP_UNSUPPORTED_REASON[base]}${base === 'kimi' ? '' : '。可以在「新建会话」里单独用'}。`);
  throw new Error(`公司版群聊成员可选 CodeAgent、Claude Code、Codex、DSH、千问${ZCODE_COMPANY_ENABLED ? '、ZCode' : ''}。`);
}
module.exports = { ZCODE_COMPANY_ENABLED, companyOnly, assertExternalAiAllowed, featureKindAllowed, assertFeatureKindAllowed, assertKind, taskKindAllowed, assertTaskKind, COMPANY_GROUP_KINDS, GROUP_UNSUPPORTED_REASON, groupKindAllowed, assertGroupKind };
