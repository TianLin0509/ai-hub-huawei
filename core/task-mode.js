'use strict';

// Deliberately separate from effort, service tier, UI tier and permission modes.
// Empty is an old session/configuration or a non-participating launch path.
const { isAcpCliKind } = require('./acp-cli-families');
const KINDS = new Set(['codeagent', 'claude', 'deepseek', 'deepseek-acp', 'codex', 'hermes']);
function supportsTaskMode(kind) {
  return KINDS.has(String(kind || '').replace(/-resume$/, '')) || isAcpCliKind(kind);
}
function normalizeTaskMode(value) {
  return value === 'lean' || value === 'standard' ? value : '';
}
function modeFor(session) {
  if (!session || !supportsTaskMode(session.kind) || session.meetingId || session.hubTeamMember || session.codeagentMemberCard || session.purpose) return '';
  return normalizeTaskMode(session.taskMode);
}
// The live channel wins. A restored renderer can still carry a legacy
// cardRunMode of "pty" after switching to structured Claude messages.
function composerModeFor(session) {
  if ((session?.channel || session?.cardRunMode) === 'pty' || session?.agentRuntime === 'pty' || session?.codeagentRunMode === 'pty') return '';
  // 休眠的会话没有在跑的进程，切不了档：不显示切档按钮（三档补审：以前点了只报「请从启动中心新建」，与真实原因不符）。
  if (session?.status === 'dormant') return '';
  return modeFor(session);
}
const GUIDE = Object.freeze({
  lean: '精简模式。信息够就直接答，缺什么查什么。路径明确时直读。改动须验证，简报未验项。',
  standard: '标准模式。逐项对照任务要求。复用上下文里适用的项目规则，按需核对变化。路径明确时直读，独立查询可并行。修改前确认影响范围，修改后验证结果与边界。用户限定格式时仅按指定格式回复，其他情况简述结果、依据和未验项。'
});
// CodeAgent must apply any user-specified tool and output boundaries from the start of the turn.
const CODEAGENT_STANDARD = '标准模式。逐项核对任务要求与项目规则。用户限定工具时，全程只用指定工具。修改前查清影响范围，改后验证结果与边界。用户限定格式时，仅在核验后按该格式一次回复。其他情况简述结果、依据和未验项。';
// The existing rules receipt owns retry identity, compaction and deduplication.
// Do not repeat rules already sent via the native system prompt.
function taskRules(session, rules, deliveredBaseVersion) {
  const mode = modeFor(session);
  if (!mode) return rules;
  const base = rules && session.hubRulesSystem?.version !== rules.version ? rules : null;
  // 只在同一原生上下文确认收过这一版规则后才省掉正文。版本仍描述完整目标，压缩时可重建。
  const modeOnly = !base || (!!base.version && base.version === deliveredBaseVersion);
  const codeAgentStandard = mode === 'standard' && (session.kind === 'codeagent' || session.kind === 'codeagent-resume');
  const guide = codeAgentStandard ? CODEAGENT_STANDARD : GUIDE[mode];
  const label = mode === 'lean' ? '精简模式' : '标准模式';
  return {
    content: modeOnly ? guide : [base.content, guide].join('\n\n'),
    modeOnly, baseVersion: base?.version,
    label: base?.label ? base.label + ' + ' + label : label,
    version: (codeAgentStandard ? 'task-v4-' : 'task-v3-') + mode + '-' + (base?.version || 'only')
  };
}
function ruleIntro(rules, defaultIntro) {
  return rules.modeOnly || /^task-v\d+-(lean|standard)-only$/.test(rules.version)
    ? '用户要求与项目规则优先。'
    : defaultIntro(rules.label);
}
module.exports = { supportsTaskMode, normalizeTaskMode, modeFor, composerModeFor, taskRules, ruleIntro };
