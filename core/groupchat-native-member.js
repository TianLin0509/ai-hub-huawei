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

module.exports = { isAcpCard, isNativeClaude, isNativeMember, usesRoomQueue, canRetryRoomQueueMessage, activeUnknownCardTurn, ANSWER_RULE };
