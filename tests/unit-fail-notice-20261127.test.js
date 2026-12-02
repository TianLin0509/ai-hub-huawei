'use strict';
// 失败提示降噪（2026-11-27）：CLI 已退出时输入框上方只留一句话 +「重连」，原文收进「详情」；
// × 只关这一次，下次真失败照常提示；设置关掉后不显示；新一轮开始后提示消失。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { deriveSessionRuntimeStatus } = require('../renderer/session-runtime-status');
const { buildComposerStatusModel } = require('../core/session-status-summary');
const { hostShellExitTail } = require('../core/host-shell-detector');

const MESSAGE = 'CLI 已退出到系统终端，本轮没有完成；请重连会话后再发消息。';
function failedSession(extra = {}) {
  const at = 1795740000000;
  return {
    id: 's1', kind: 'codeagent', agentRuntime: 'pty', status: 'running',
    runtimeTruth: { state: 'failed', source: 'codex-task-complete-error', confidence: 'authoritative', observedAt: at, completedAt: at, evidence: MESSAGE },
    lastError: MESSAGE,
    lastFailure: { kind: 'cli-exited', at, message: MESSAGE, tail: ['Starting CodeAgent...', 'Error: Effort level "max" is not available'] },
    ...extra,
  };
}
const model = (session, options = {}) => buildComposerStatusModel(session, { now: 1795740005000, runtime: deriveSessionRuntimeStatus(session, { now: 1795740005000 }), ...options });

test('CLI 已退出：一句话 +「重连」按钮，长原文不再挂在状态行', () => {
  const m = model(failedSession());
  assert.equal(m.text, 'CLI 已退出，点「重连」继续');
  assert.equal(m.detail, '');
  assert.deepEqual(m.action, { kind: 'reconnect', label: '重连' });
  assert.equal(m.failure.kind, 'cli-exited');
  assert.equal(m.failure.message, MESSAGE, '原文进详情');
  assert.equal(m.failure.tail.length, 2);
});

test('× 关掉后不显示；之后再失败一次照常显示', () => {
  const s = failedSession();
  s.failNoticeDismissedKey = model(s).failure.key;
  assert.equal(model(s).failure, null);
  assert.match(model(s).text, /^已就绪/);
  s.lastFailure = { ...s.lastFailure, at: 1795740003000 };
  assert.equal(model(s).failure?.kind, 'cli-exited');
});

test('点开会话把失败「看过」（侧栏消警）后，输入框提示和「重连」仍在', () => {
  const s = failedSession();
  s.runtimeTruth = { state: 'idle', source: 'user-acknowledged-failure', confidence: 'authoritative', observedAt: 1795740004000 };
  const m = model(s);
  assert.equal(m.failure?.kind, 'cli-exited');
  assert.deepEqual(m.action, { kind: 'reconnect', label: '重连' });
});

test('别的路径的新失败改了 lastError：不拿旧 lastFailure 顶替', () => {
  const s = failedSession({ lastError: 'Codex turn failed' });
  s.runtimeTruth = { ...s.runtimeTruth, evidence: 'Codex turn failed', completedAt: 1795740003000 };
  const m = model(s);
  assert.equal(m.failure.kind, 'turn-failed');
  assert.equal(m.failure.message, 'Codex turn failed');
  s.runtimeTruth = { state: 'idle', source: 'user-acknowledged-failure', confidence: 'authoritative', observedAt: 1795740004000 };
  assert.equal(model(s).failure, null, '看过且没有可信的 lastFailure 就不再提示');
});

test('设置「显示执行失败提示」关掉：状态行不提示', () => {
  const m = model(failedSession(), { showFailNotice: false });
  assert.equal(m.failure, null);
  assert.equal(m.action, null);
});

test('新一轮开始后不再提示（truth 不是 failed）', () => {
  const s = failedSession();
  s.runtimeTruth = { state: 'running', source: 'claude-user-prompt-submit', confidence: 'authoritative', observedAt: 1795740004000, startedAt: 1795740004000 };
  const m = model(s);
  assert.equal(m.failure ?? null, null);
  assert.doesNotMatch(m.text, /退出|失败/);
});

test('其他失败：保留原句，原因进详情，不给「重连」', () => {
  const s = failedSession({ lastFailure: { kind: 'turn-failed', at: 1795740000000, message: 'Codex turn failed', tail: [] }, lastError: 'Codex turn failed' });
  const m = model(s);
  assert.equal(m.text, '上一轮执行失败 · 可继续发送');
  assert.equal(m.detail, '');
  assert.equal(m.failure.message, 'Codex turn failed');
  assert.notEqual(m.action?.kind, 'reconnect');
});

test('退出前屏幕最后几行：去掉 PowerShell 提示符和空行，最多 4 行', () => {
  const raw = 'a\r\nb\r\nc\r\nStarting CodeAgent...\r\nError: boom\r\n\r\nPS C:\\work> ';
  assert.deepEqual(hostShellExitTail(raw), ['b', 'c', 'Starting CodeAgent...', 'Error: boom']);
  assert.deepEqual(hostShellExitTail(''), []);
});

test('主进程：CLI 退出写诊断日志并把屏幕最后几行带给界面；文案原句保留（群聊负责人掉线判定依赖它）', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /searchEventLog\('turn-failed'/);
  assert.match(main, /exitTail: tail/);
  assert.match(main, /CLI 已退出到系统终端，本轮没有完成；请重连会话后再发消息。/);
  const pref = require('../renderer/fail-notice-pref');
  assert.equal(pref.failNoticeEnabled(), true, '没有存储时默认开');
});
