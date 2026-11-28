'use strict';
const { getSessionRuntimeTruth } = require('./session-runtime-truth');
const { hasStreamDisconnectIssue } = require('./stream-disconnect');

// Attention is a projection, not another runtime state writer. In particular a
// disconnected native runtime remains unknown until the provider reconciles it.
function sessionRuntimeIssue(session, truth = getSessionRuntimeTruth(session)) {
  if (!session) return null;
  // HUB-H 重启后所有会话都是休眠态；休眠会话只认「上轮未完成」这一种提示。
  if (session.status === 'dormant' || truth.state === 'dormant') return unfinishedTurnPending(session, truth) ? unfinishedIssue(session) : null;
  if (truth.state === 'failed') return { label:'运行异常', message:truth.evidence || truth.reason || session.lastError || '本轮执行失败' };
  if (hasStreamDisconnectIssue(session)) return { label:'连接异常', message:session.connectionIssue.message || '连接已中断' };
  if (unfinishedTurnPending(session, truth)) return unfinishedIssue(session);
  const native = session.nativeRuntime;
  if (native?.connection === 'disconnected' && native.state !== 'interrupted' && !session._resumePending) {
    return { label:'连接异常', message:native.reason || '连接已断开，状态待核对' };
  }
  // Claude 的一条提交没拿到收到证据、连接仍在：下一次发送会自动恢复，输入框只
  // 平静地说一句，侧栏也不再亮「待核对」（2026-09-24 用户决定）。
  const quietClaudeReceipt = session.runtimeBackend === 'claude-stream-json' && native?.connection === 'connected'
    && native?.cancellation?.status !== 'unknown';
  if (!quietClaudeReceipt && (native?.submission?.status === 'unknown' || native?.submission?.sendStatus === 'unknown')
      || native?.cancellation?.status === 'unknown') {
    return { label:'状态待核对', message:native.reason || '提交或停止操作尚未获得原生确认' };
  }
  return null;
}
// 之后只要出现了新一轮（开工或收工时间晚于记录最后一次写入），或用户已点开看过，就撤掉。
const UNFINISHED_LABEL = '上轮未完成';
function unfinishedIssue(session) {
  return { label: UNFINISHED_LABEL, message: session.unfinishedTurn.message || '上一轮没跑完 CLI 就退出了' };
}
function unfinishedTurnPending(session, truth) {
  const mark = session && session.unfinishedTurn;
  if (!mark || mark.acknowledged) return false;
  if (session._resumePending) return false;
  if (truth && (truth.state === 'running' || truth.state === 'starting' || truth.state === 'waiting')) return false;
  const lastAt = Number(mark.lastAt) || 0;
  if ((Number(session.runStartedAt) || 0) > lastAt) return false;
  if ((Number(session.lastCompletedAt) || 0) > lastAt) return false;
  return true;
}
module.exports = { sessionRuntimeIssue, unfinishedTurnPending, UNFINISHED_LABEL };
