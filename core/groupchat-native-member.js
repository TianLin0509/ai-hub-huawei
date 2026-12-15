'use strict';

function isAcpCard(session) {
  return session?.runtimeBackend === 'acp' && session.channel !== 'pty' && !session.cardTerminal
    && (session.codeagentRunMode === 'serve' || session.cardRunMode === 'card');
}

function isNativeClaude(session) {
  return session?.runtimeBackend === 'claude-stream-json' && session.channel !== 'pty';
}

function isNativeMember(session) {
  return isAcpCard(session) || isNativeClaude(session);
}

// 只对自己排队的成员：Kimi、千问终端成员（2026-12-11 审查 P0-1 / P0-2，复审 P1-1 方案 A）——
// Kimi 终端上一轮还在跑时再发，晚到的回答会被新一轮收走；千问终端会话类在上一轮没完时直接拒收新消息。
// 群聊怎么快怎么来：只有这一位等自己上一轮答完再收新消息，群里其他成员照常立刻收到（不整室排队）。
// ZCode 终端成员（2026-12-12）同理：上一轮没完时 core/zcode-cli-session.js 直接拒收新消息。
const SERIAL_TERMINAL_KINDS = new Set(['kimi', 'qwen', 'glm']);
function serialTerminalMember(session) {
  return SERIAL_TERMINAL_KINDS.has(String(session?.kind || '').replace(/-resume$/, ''));
}

function usesRoomQueue(meeting) {
  return meeting?.scene !== 'dev' && !require('./orchestration/rules').enabled(meeting)
    && !require('./group-answer-files').legacyWorkflow(meeting?.serialWorkflow);
}

function canRetryRoomQueueMessage(message) {
  return ['cancelled', 'restart_unsent', 'not_sent'].includes(message?.roomQueueStatus);
}

function activeUnknownCardTurn(native, attemptId) {
  const client = native?.client;
  if (!attemptId || !client || client.closed || ('sse' in client && !client.sse)
      || native.runtime?.connection !== 'connected' || native.active?.id !== attemptId
      || native.runtime.submission?.id !== attemptId || native.runtime.submission.status !== 'unknown') return null;
  return native.active.turnId || null;
}

const ANSWER_RULE = '你在每条消息里的最后一段话，就是群里看到的回答；请把完整回答写在最后。';

module.exports = { isAcpCard, isNativeClaude, isNativeMember, serialTerminalMember, usesRoomQueue, canRetryRoomQueueMessage, activeUnknownCardTurn, ANSWER_RULE };
