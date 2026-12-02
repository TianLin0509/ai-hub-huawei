'use strict';
// 运行期判定：这个会话背后是不是结构化驱动（设计 v2 §3.1 持久化、v2.1 R4-1）。
// 落盘不带旧字段）。需要「接手后台 / 回退」的旧处理器不要用这里的判定放行结构化会话——它们要用 isStructuredPrimary 早退。
const baseKind = kind => String(kind || '').replace(/-resume$/, '');

function isStructuredPrimary(s) { return !!s && s.channelPrimary === 'structured'; }

function isCodeAgentServeBacked(s) {
  return !!s && baseKind(s.kind) === 'codeagent' && (s.codeagentRunMode === 'serve' || isStructuredPrimary(s));
}

function isDshCardBacked(s) {
  return !!s && baseKind(s.kind) === 'deepseek-acp' && (s.cardRunMode === 'card' || isStructuredPrimary(s));
}

function isClaudeStructuredBacked(s) {
  return !!s && baseKind(s.kind) === 'claude' && (s.cardRunMode === 'card' || isStructuredPrimary(s));
}

function isLegacyPilot(s) {
  if (!s || isStructuredPrimary(s)) return false;
  return s.codeagentRunMode === 'serve' || s.cardRunMode === 'card';
}

module.exports = { isStructuredPrimary, isCodeAgentServeBacked, isDshCardBacked, isClaudeStructuredBacked, isLegacyPilot };
