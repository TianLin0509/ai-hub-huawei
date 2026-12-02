'use strict';
// 结构化门控：上游新增的 MCP 表单、停止顺序、额度查询参数只对 structured 会话生效；
// 非结构化（含旧卡片试点）与改动前的协议写出逐项相同。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ClaudeNativeSession } = require('../core/claude-native-session');

function fakeClient(log) {
  return {
    requests: new Map(),
    respond: async (id, response, error) => { log.push(['respond', id, response, error || null]); return true; },
    control: async request => { log.push(['control', request]); return request.subtype === 'get_usage' ? {} : { cancelled: false }; },
  };
}

function session(structured, log) {
  const native = new ClaudeNativeSession({ id: 'gate', ...(structured ? { structured: true } : {}), cancelTimeoutMs: 60000 });
  native.client = fakeClient(log);
  native.runtime.connection = 'connected';
  return native;
}

const ELICITATION = { type: 'control_request', request_id: 'e1', request: { subtype: 'elicitation', mcp_server_name: 'srv',
  message: 'Sign in', mode: 'form', requested_schema: { type: 'object', properties: { name: { type: 'string' } } } } };

test('legacy card snapshot: an MCP elicitation is answered with the original "not supported" error and never waits', () => {
  const log = []; const errors = [];
  const native = session(false, log);
  native.on('action-error', message => errors.push(message));
  native.request(ELICITATION);
  assert.deepEqual(log, [['respond', 'e1', null, 'Hub 尚未支持 Claude 控制请求：elicitation']]);
  assert.deepEqual(native.runtime.requests, []);
  assert.notEqual(native.runtime.state, 'waiting');
  assert.deepEqual(errors, ['Hub 尚未支持 Claude 控制请求：elicitation']);
});

test('legacy card snapshot: during a stop an elicitation is refused with the original deny payload', () => {
  const log = [];
  const native = session(false, log);
  native.cancellation = { epoch: native.runtime.epoch };
  native.request(ELICITATION);
  assert.deepEqual(log, [['respond', 'e1', { behavior: 'deny', message: '该轮正在停止，旧请求已取消' }, null]]);
});

test('structured: an elicitation waits for a form answer and is not recorded as a tool approval', async () => {
  const log = [];
  const native = session(true, log);
  native.request(ELICITATION);
  assert.equal(native.runtime.requests.length, 1);
  assert.equal(native.runtime.requests[0].method, 'claude/elicitation');
  assert.equal(native.runtime.state, 'waiting');
  await native.respond('e1', { action: 'accept', content: { name: 'x' } });
  assert.deepEqual(log.at(-1).slice(0, 3), ['respond', 'e1', { action: 'accept', content: { name: 'x' } }]);
  assert.deepEqual(native.runtime.requests, []);
  assert.deepEqual(native.runtime.approvals || [], [], 'a form answer is not a tool approval');
});

function busy(native) {
  native.active = { submissionId: 's1', userMessageId: 'u1', writeStarted: true, accepted: true };
  native.runtime.requests = [{ id: 'r1', method: 'claude/requestApproval', epoch: native.runtime.epoch }];
  native.client.requests.set('r1', {});
  native.tasks.set('t1', { id: 't1' });
}

test('legacy card snapshot: stop writes deny, stop_task, then interrupt, in that order', async () => {
  const log = [];
  const native = session(false, log);
  busy(native);
  await native.interrupt();
  clearTimeout(native.cancellation?.timer);
  assert.deepEqual(log, [
    ['respond', 'r1', { behavior: 'deny', message: '用户已停止本轮' }, null],
    ['control', { subtype: 'stop_task', task_id: 't1' }],
    ['control', { subtype: 'interrupt' }],
  ]);
});

test('structured: stop writes interrupt first, then the side actions', async () => {
  const log = [];
  const native = session(true, log);
  busy(native);
  await native.interrupt();
  clearTimeout(native.cancellation?.timer);
  assert.deepEqual(log[0], ['control', { subtype: 'interrupt' }]);
  assert.equal(log.length, 3);
});

test('get_usage payload: original for legacy sessions, skip_behaviors only for structured', async () => {
  const legacy = []; const structured = [];
  await session(false, legacy).readAccountUsage();
  await session(true, structured).readAccountUsage();
  assert.deepEqual(legacy, [['control', { subtype: 'get_usage' }]]);
  assert.deepEqual(structured, [['control', { subtype: 'get_usage', skip_behaviors: true }]]);
});

test('structured + ownership: the server pid is bound after the probe-delayed spawn', async t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-owner-pid-'));
  const bound = [];
  const ownership = require('../core/native-session-ownership');
  const original = ownership.bindServerPid;
  ownership.bindServerPid = (lease, pid) => { bound.push(pid); return original(lease, pid); };
  const native = new ClaudeNativeSession({ id: 'own', structured: true, ownership: true, nativeProvider: 'claude',
    executable: process.execPath, commandArgs: [path.join(__dirname, 'fixtures', 'claude-npm-cli.js')],
    launchArgs: ['--permission-mode', 'default'],
    env: { ...process.env, CLAUDE_HUB_DATA_DIR: data, CLAUDE_CONFIG_DIR: data, CLAUDE_FIXTURE_HELP_FLAGS: '' } });
  t.after(async () => { ownership.bindServerPid = original; await native.close().catch(() => {}); fs.rmSync(data, { recursive: true, force: true }); });
  await native.start();
  assert.ok(native.pid > 0);
  assert.deepEqual(bound, [native.pid], 'bound exactly once, to the spawned child');
});

test('probe: any error (even with partial help output) is cached only for the retry window, never forever', async () => {
  const client = require('../main/claude-stream-client');
  client._resetFlagSupport();
  let calls = 0;
  const partial = (file, args, options, done) => { calls++; setImmediate(() => done(new Error('timeout'), '  --include-hook-events  x\n')); };
  const t0 = Date.now();
  assert.deepEqual(await client.supportedOptionalFlags('claude-partial.exe', {}, partial, t0), ['--include-hook-events']);
  await client.supportedOptionalFlags('claude-partial.exe', {}, partial, t0 + 60 * 1000);
  assert.equal(calls, 1, 'within the window the result is reused');
  await client.supportedOptionalFlags('claude-partial.exe', {}, partial, t0 + 6 * 60 * 1000);
  assert.equal(calls, 2, 'after the window the CLI is asked again');
  client._resetFlagSupport();
});

test('ownership: overwriting this Hub\'s stale record (server pid dead) is allowed only for structured sessions', t => {
  const ownership = require('../core/native-session-ownership');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-owner-stale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { CLAUDE_CONFIG_DIR: dir };
  const deadPid = 2147483000;
  ownership.claimThread({ nativeProvider: 'claude', env, id: 'a' }, 'thread-stale', deadPid);
  assert.throws(() => ownership.claimThread({ nativeProvider: 'claude', env, id: 'a' }, 'thread-stale', null), /仍由另一个进程持有/);
  const lease = ownership.claimThread({ nativeProvider: 'claude', env, id: 'a', structured: true }, 'thread-stale', null);
  assert.equal(lease.threadId, 'thread-stale');
  ownership.releaseThread(lease);
});
