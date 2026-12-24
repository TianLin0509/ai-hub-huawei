'use strict';
// #3113：Claude 会话执行 /compact 等命令时连接断开，重连后「核对失败：原生历史与旧消息身份不一致」，之后的新消息全发不出去。
// 引擎把斜杠命令改写成 <command-name> 信封再写进会话记录，核对时又没带上「这是命令」，于是必然对不上并抛错锁死会话。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ClaudeNativeSession } = require('../core/claude-native-session');
const { NativeAgentJournal } = require('../core/native-agent-journal');
const { settleFromRecord } = require('../core/claude-group-interruption');
const fixture = path.join(__dirname, 'fixtures', 'claude-stream.js');
// 引擎真实写进会话记录的样子（本机 169 条命令全部是这种信封）。
const ENVELOPE = name => `<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args></command-args>`;

async function crashed(t, text, options = {}, extra = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'recover-3113-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const journal = new NativeAgentJournal({ directory, sessionId: 'hub' });
  const session = new ClaudeNativeSession({ id: 'hub', kind: 'claude', executable: process.execPath, commandArgs: [fixture, '--fixture=crash-on-user'],
    env: { ...process.env, CLAUDE_CONFIG_DIR: directory }, homeDir: directory,
    persistSubmission: row => journal.saveSubmission(row), persistLifecycle: row => journal.saveLifecycle(row), ...extra });
  t.after(() => session.close());
  await assert.rejects(session.submit(text, { submissionId: 'old', ...options }));
  const write = (content, tail = '') => {
    const bucket = path.join(directory, 'projects', 'fixture'); fs.mkdirSync(bucket, { recursive: true });
    fs.writeFileSync(path.join(bucket, session.sessionId + '.jsonl'), JSON.stringify({ type: 'user', uuid: session.records.get('old').userMessageId,
      sessionId: session.sessionId, message: { role: 'user', content } }) + '\n' + tail);
  };
  return { directory, session, write };
}
const history = session => session.records.get('old').reconciliation?.history;

test('命令执行中断开：重连后自动核对通过，新消息能发，旧命令不重发也不算成功', async t => {
  const { session, write } = await crashed(t, '/compact', { localCommand: true });
  write(ENVELOPE('compact'));
  session.options.commandArgs = [fixture];
  await session.reconnect();
  if (session.unreconciled) await session.reconcileFromHistory();
  assert.equal(session.unreconciled, false);
  assert.equal(history(session), 'received');
  assert.equal(session.records.get('old').status, 'unknown');
  assert.equal((await session.submit('新消息', { submissionId: 'new' })).ok, true);
});

test('重启 Hub 后从提交日志恢复，也认得这是命令', async t => {
  const { directory, session, write } = await crashed(t, '/compact', { localCommand: true });
  write(ENVELOPE('compact'));
  const runtime = { ...session.runtime, state: 'unknown' };
  await session.close();
  const restored = new ClaudeNativeSession({ ...session.options, commandArgs: [fixture], resumeSessionId: session.sessionId,
    sessionId: session.sessionId, restoredRuntime: runtime, restoredRecords: new NativeAgentJournal({ directory, sessionId: 'hub' }).list() });
  t.after(() => restored.close());
  await restored.start();
  if (restored.unreconciled) await restored.reconcileFromHistory();
  assert.equal(history(restored), 'received');
  assert.equal(restored.unreconciled, false);
});

test('正文确实对不上、又有坏行：如实记「对不上」，不当成已收到，也不锁死会话', async t => {
  const { session, write } = await crashed(t, '原来的问题');
  write('别的内容', '{broken\n');
  session.options.commandArgs = [fixture];
  await session.reconnect();
  if (session.unreconciled) await session.reconcileFromHistory();
  assert.equal(history(session), 'mismatch');
  assert.equal(session.unreconciled, false);
  assert.equal(session.records.get('old').status, 'unknown');
});

test('群聊成员执行命令时退出：结论是「已收到、被中断」，不会当成没送到而重复派工', async t => {
  const { session, write } = await crashed(t, '/compact', { localCommand: true }, { meetingId: 'm1' });
  write(ENVELOPE('compact'));
  assert.equal((await settleFromRecord(session, 'old')).evidence, 'received');
});

test('旧消息那一行只写了一半：记成读不全，不说「没送到」，会话照样放行', async t => {
  const { directory, session } = await crashed(t, '写到一半', {}, { meetingId: 'm1' });
  const bucket = path.join(directory, 'projects', 'fixture'); fs.mkdirSync(bucket, { recursive: true });
  fs.writeFileSync(path.join(bucket, session.sessionId + '.jsonl'), JSON.stringify({ type: 'user', uuid: session.records.get('old').userMessageId, message: { content: '写到一半' } }).slice(0, -12));
  assert.equal((await settleFromRecord(session, 'old')).evidence, 'inspect-failed');
  session.options.commandArgs = [fixture];
  await session.reconnect(); await session.reconcileFromHistory();
  assert.equal(history(session), 'inspect-failed');
  assert.equal(session.unreconciled, false);
});
