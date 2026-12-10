'use strict';
const codex = require('./codex-native-runtime');
const claude = require('./claude-native-runtime');

function isNativeAgent(session) {
  return codex.isNativeSession(session) || session?.runtimeBackend === 'claude-stream-json';
}

function nativeRuntimeTruth(session) {
  return claude.isNativeClaude(session) ? claude.claudeRuntimeTruth(session) : codex.nativeRuntimeTruth(session);
}

// Renderer copies never restore transport-bound approval requests. Submission
// identities and the previous process owner remain available for reconciliation.
function persistNativeRuntime(session) {
  if (session?.runtimeBackend !== 'claude-stream-json') return codex.persistNativeRuntime(session);
  const runtime = session.nativeRuntime;
  if (!runtime) return null;
  // "Never started" is not "disconnected": a seat that has not run yet must come
  // back unstarted instead of asking the user to reconcile a thread that never
  // existed.
  const connection = runtime.connection === 'unstarted' ? 'unstarted' : 'disconnected';
  // 停止时撤回放回输入框的原文（returnedToInput）是一次性的界面动作，原文已进草稿：不落盘，免得用户原话留在会话总表里。
  // bypassAvailable 只说明那次进程的启动参数，恢复后要按新进程重算：不落盘（审查 C3 P2-2）。
  const { returnedToInput: _returned, bypassAvailable: _bypass, ...rest } = runtime;
  return { ...rest, connection, requests: [], waitingFlags: [], recoveryReady: false };
}

module.exports = { isNativeAgent, persistNativeRuntime, nativeRuntimeTruth };
