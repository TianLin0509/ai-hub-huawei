'use strict';
// #2899（2026-12-20）：ACP / DSH / Codex-native 进入「状态待核对（unknown）」后，
// 收到后端明确终态（turn/end completed、session/prompt end_turn/cancelled、snapshot 终态）必须收敛，
// 不得继续滞留 submission.status==='unknown' 或残留 error 阻塞分叉、队列恢复与 nativeTurnHasEnded；
// 同时保持进程意外退出（无 providerFinal）和旧 priorUnknown 的安全守卫不放宽。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { AcpSession } = require('../core/acp-session');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
const { DshCliSession } = require('../core/dsh-cli-session');
const { createNativeRuntime, reduceNativeRuntime, nativeTurnHasEnded } = require('../core/codex-native-runtime');

class FakeAcpClient extends EventEmitter {
  constructor() { super(); this.closed = false; this.proc = { pid: 1 }; this.incoming = new Set(); }
  async start() { return { agentCapabilities: { sessionCapabilities: { fork: {} } } }; }
  request(method) {
    if (method === 'session/new') return Promise.resolve({ sessionId: 'sid-2899' });
    if (method === 'session/prompt') return new Promise((resolve, reject) => { this.prompt = { resolve, reject }; });
    if (method === 'session/fork') return Promise.resolve({ sessionId: 'sid-forked' });
    return Promise.resolve({});
  }
  async notify() {}
  async respond() {}
  close() { this.closed = true; }
  update(text) {
    this.emit('notification', {
      method: 'session/update',
      params: { sessionId: 'sid-2899', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
    });
  }
  exit(code = 3) {
    if (this.closed) return;
    this.closed = true;
    const err = Object.assign(new Error(`ACP 进程退出 (${code})`), { uncertain: true, processExited: true });
    this.prompt?.reject(err);
    this.emit('disconnect', err);
  }
}

const wait = ms => new Promise(r => setTimeout(r, ms));

test('会话警告：默认等待确认满三分钟，过期前不误判，过期后同一笔不重发', async t => {
  const client = new FakeAcpClient();
  const s = new AcpSession({ id: 'slow', kind: 'deepseek-acp', cwd: os.tmpdir(), clientFactory: () => client });
  await s.start();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const sent = s.send('查清进度', { clientSubmissionId: 'slow' }).catch(error => error);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(120000);
  assert.equal(s.runtime.submission.status, 'submitting');
  t.mock.timers.tick(59999);
  assert.equal(s.runtime.submission.status, 'submitting');
  t.mock.timers.tick(1);
  assert.equal(s.runtime.submission.status, 'unknown');
  const error = await sent;
  assert.doesNotMatch(error.message, /ACP|执行证据|原生会话/);
  await assert.rejects(s.send('查清进度', { clientSubmissionId: 'slow' }), /不.*重发/);
  client.prompt.resolve({ stopReason: 'end_turn' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.runtime.submission.status, 'accepted');
});

test('会话警告：重启时旧的未结束记录不能覆盖新消息，重启两次仍拒绝旧编号', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-warnings-'));
  const sessions = [];
  t.after(() => {
    for (const s of sessions) s.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let client, sent = 0;
  const create = async () => {
    client = new FakeAcpClient();
    client.start = async () => ({ agentCapabilities: { loadSession: true } });
    const request = client.request.bind(client);
    client.request = (method, ...args) => { if (method === 'session/prompt') sent++; return request(method, ...args); };
    const s = new AcpSession({ id: 'resume', kind: 'deepseek-acp', cwd: dir, storeDir: dir, clientFactory: () => client });
    sessions.push(s);
    await s.start();
    return s;
  };
  const old = await create();
  const first = old.send('核查问题', { clientSubmissionId: 'first' }).catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  old.kill();
  await first;
  const next = await create();
  assert.equal(next.runtime.submission.status, 'unknown');
  const message = next.runtime.submission.error;
  const second = next.send('继续查下一项', { clientSubmissionId: 'second' });
  await new Promise(resolve => setImmediate(resolve));
  client.update('查完了');
  client.prompt.resolve({ stopReason: 'end_turn' });
  await second;
  await new Promise(resolve => setImmediate(resolve));
  next.kill();
  const again = await create();
  assert.equal(again.runtime.submission.status, 'accepted');
  assert.doesNotMatch(message, /ACP|原生会话|轮次无终态/);
  assert.deepEqual(again.runtime.submission.priorUnknown.map(row => row.id), ['first']);
  await assert.rejects(again.send('核查问题', { clientSubmissionId: 'first' }), /不.*重发/);
  await assert.rejects(again._send('核查问题', { clientSubmissionId: 'first' }), /不.*重发/);
  assert.equal(sent, 2);
  again.reviewUnknownSubmission('first', again.runtime.epoch);
  again.kill();
  const reviewed = await create();
  assert.equal(reviewed.runtime.submission.status, 'accepted');
  assert.equal(reviewed.runtime.submission.priorUnknown, undefined);
});

test('会话警告：休眠不算静默，唤醒后既不抢报也不会一直顺延', async t => {
  const clock = require('../core/session-warning');
  const client = new FakeAcpClient();
  const s = new AcpSession({ id: 'wake', kind: 'deepseek-acp', cwd: os.tmpdir(), clientFactory: () => client });
  t.after(() => { s.kill(); clock.noteResume(0); });
  await s.start();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const sent = s.send('继续检查').catch(error => error);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(179000);
  clock.noteResume();
  t.mock.timers.tick(1000);
  assert.equal(s.runtime.submission.status, 'submitting');
  t.mock.timers.tick(178999);
  assert.equal(s.runtime.submission.status, 'submitting');
  t.mock.timers.tick(1);
  assert.equal((await sent).message, clock.NO_REPLY);
  assert.equal(s.runtime.submission.status, 'unknown');
});

test('会话警告：计时器早于唤醒通知，墙钟跳变只顺延一个周期', async t => {
  const clock = require('../core/session-warning');
  const client = new FakeAcpClient();
  const s = new AcpSession({ id: 'wake-late', kind: 'deepseek-acp', cwd: os.tmpdir(), clientFactory: () => client });
  t.after(() => { s.kill(); clock.noteResume(0); });
  await s.start();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const sent = s.send('继续检查', { clientSubmissionId: 'wake-late' }).catch(error => error);
  await new Promise(setImmediate);
  t.mock.timers.setTime(s.active.ackDeadlineAt + 30_001);
  t.mock.timers.tick(0);
  assert.equal(s.runtime.submission.status, 'submitting');
  assert.equal(s.confirmationDelay('wake-late'), clock.SILENCE_MS + 1);
  t.mock.timers.tick(1000);
  clock.noteResume();
  t.mock.timers.tick(clock.SILENCE_MS - 1001);
  assert.equal(s.runtime.submission.status, 'submitting');
  t.mock.timers.tick(1);
  assert.equal(s.runtime.submission.status, 'unknown');
  assert.equal((await sent).message, clock.NO_REPLY);
});

test('会话警告：配置忙时只需稍等，结果不明才需要重连', () => {
  const { warningText, CHECK_SETTINGS } = require('../core/session-warning');
  assert.equal(warningText('原生配置正在确认，请稍后发送'), '设置正在确认，请稍后再发送');
  assert.equal(warningText('配置结果不明'), CHECK_SETTINGS);
});

test('会话警告：断线核对恰好晚 30 秒不顺延，超过 30 秒也只顺延一次', t => {
  const { CodeAgentServeClient } = require('../core/codeagent-serve-client');
  const client = Object.create(CodeAgentServeClient.prototype);
  const ms = client.recoveryResultMs = 180_000;
  const expired = [];
  client.markUnknown = () => expired.push(client.pending.id);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const late = delay => {
    t.mock.timers.setTime(Date.now() + ms + delay);
    t.mock.timers.tick(0);
  };
  client.armRecovery(client.pending = { id: 'boundary' });
  late(30_000);
  assert.deepEqual(expired, ['boundary']);
  client.armRecovery(client.pending = { id: 'late' });
  late(30_001);
  assert.deepEqual(expired, ['boundary']);
  late(30_001);
  assert.deepEqual(expired, ['boundary', 'late']);
});

test('会话警告：共享心跳与收件回执只延迟判断，其他会话事件不能确认执行', t => {
  const { CodeAgentServeClient } = require('../core/codeagent-serve-client');
  const session = new CodeAgentServeSession({ id: 'heartbeat', kind: 'codeagent', cwd: os.tmpdir() });
  const client = session.client = Object.create(CodeAgentServeClient.prototype);
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const active = session.active = { at: now, id: 'c', turnId: 't' };
  client.sessionId = 'local';
  client.sse = {};
  client.pending = { submitted: true };
  t.mock.timers.tick(180000);
  assert.equal(session.ackStillAlive(active, 180000), 0);
  client.handleEvent({ type: 'session.status', properties: { sessionID: 'local', status: { type: 'idle' } } });
  assert.equal(session.ackStillAlive(active, 180000), 0);
  client.handleEvent({ type: 'server.heartbeat', properties: {} });
  assert.equal(session.ackStillAlive(active, 180000), 180000);
  assert.equal(client.pending.lastEventAt, undefined);
  assert.equal(active.accepted, undefined);
  t.mock.timers.tick(180000);
  assert.equal(session.ackStillAlive(active, 180000), 0);
  client.pending.lastEventAt = Date.now() - 35000;
  assert.equal(session.ackStillAlive(active, 180000), 145000);
});

test('会话警告：冷启动收尾不能释放结果未确认的旧编号', async () => {
  const s = new CodeAgentServeSession({ id: 'restart', kind: 'codeagent', cwd: os.tmpdir() });
  s.runtime.submission = { id: 'old', status: 'unknown', priorUnknown: [{ id: 'older', status: 'unknown' }] };
  s.history.set('t', { id: 't', status: 'inProgress', items: [{ type: 'userMessage', clientId: 'old' }] });
  assert.ok(await s.settleUnfinishedOnResume({ uncertain: true, recordEvidence: {} }));
  assert.equal(s.runtime.submission.status, 'reviewed');
  assert.deepEqual(require('../core/acp-session').unknownSubmissionIds(s.runtime.submission), ['older', 'old']);
  assert.equal(s.history.get('t').status, 'interrupted');
});

test('会话警告：慢响应、已排队和并行长工具不误报，真正静默和工具超时能报', () => {
  const s = new CodeAgentServeSession({ id: 'tick', kind: 'codeagent', cwd: os.tmpdir() });
  const at = Date.now();
  s.active = { at, turnId: 't', id: 'c' };
  s.runtime = { ...s.runtime, state: 'running', connection: 'connected', turnId: 't' };
  s.client = { pending: {} };
  const phase = ms => { s.tickLiteWatch(at + ms); return s.runtime.liteWatch?.phase; };
  assert.equal(phase(120000), 'working');
  assert.equal(phase(180001), 'stuck');
  s.client.pending.ahead = 1;
  assert.equal(phase(181000), undefined);
  s.client.pending.ahead = 0;
  s.items.set('long', { type: 'acpTool', status: 'inProgress', hubRunningAt: at, rawInput: { timeout: 1200000 } });
  s.items.set('short', { type: 'acpTool', status: 'inProgress', hubRunningAt: at + 5000, rawInput: { timeout: 30000 } });
  assert.equal(phase(910000), 'tool');
  assert.equal(phase(1300000), 'stuck');
  s.items.clear();
  s.client.sse = {};
  s.items.set('build', { type: 'acpTool', status: 'inProgress', hubRunningAt: at });
  assert.equal(phase(910000), 'tool');
  assert.equal(phase(1860001), 'stuck');
  s.runtime.requests = [{ id: 'approve' }];
  assert.equal(phase(1860002), undefined);
  s.runtime.requests = [];
  s.runtime.state = 'completed';
  assert.equal(phase(1300100), undefined);
});

test('会话警告：远程重连耗尽后迟到的断开事件不能抹掉处理指引，未确认的编号仍受保护', () => {
  const s = new CodeAgentServeSession({ id: 'remote', kind: 'codeagent', cwd: os.tmpdir() });
  const reason = '远程连接已断开：连不上：网络不通或连接被对方断开';
  s.runtime = { ...s.runtime, state: 'running', connection: 'connected', turnId: 't',
    submission: { id: 'in-flight', status: 'submitting', priorUnknown: [{ id: 'old', status: 'unknown' }] } };
  let rejected = 0;
  s.active = { id: 'in-flight', turnId: 't', reject: () => { rejected++; } };
  s.remoteLost(reason);
  s.apply({ type: 'disconnect', reason });
  assert.match(s.runtime.reason, /核对连接/);
  assert.equal(s.runtime.connection, 'disconnected');
  assert.deepEqual(require('../core/acp-session').unknownSubmissionIds(s.runtime.submission), ['old', 'in-flight']);
  assert.equal(rejected, 1);
});

test('会话警告：状态行按本次开始与工具进度计时，同一会话不另判第二次静默', () => {
  const { deriveChannelStatus } = require('../renderer/channel-status');
  const now = Date.now();
  const state = { channel: 'structured', phase: 'active', lastOutputAt: now - 910000 };
  const isStale = (nativeRuntime, session = {}, overrides = {}) => deriveChannelStatus(
    { channelPrimary: 'structured', nativeRuntime, ...session }, { ...state, ...overrides }, { now, runtime: { state: 'running' } }).stale;
  assert.equal(isStale({ startedAt: now - 120000 }), false);
  assert.equal(isStale({ startedAt: now - 240000 }), true);
  assert.equal(isStale({}, {}, { activeTool: { name: 'Bash' } }), false);
  assert.equal(isStale({ liteWatch: { phase: 'tool' } }, { codeagentRunMode: 'serve' }), false);
  assert.equal(isStale({ liteWatch: { phase: 'stuck' } }, { codeagentRunMode: 'serve' }), false);
  assert.equal(isStale({ state: 'completed' }), false);
});

test('#2899.1 AcpSession ackTimeout 置 unknown 后收到终态：收敛 submission、清 error、解除队列恢复与分叉阻塞', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-2899-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const client = new FakeAcpClient();
  const s = new AcpSession({
    id: 'acp-2899-1', kind: 'deepseek-acp', cwd: os.tmpdir(), storeDir: dir,
    ackTimeoutMs: 30, clientFactory: () => client,
  });
  s.on('action-error', () => {});
  await s.start();

  // 第 1 条发送后超过 ackTimeoutMs → 变 unknown，再排一条消息被 hold
  const p1 = s.send('第一条慢压缩提问').catch(() => {});
  await wait(5);
  await s.send('排队中的第二条');
  await wait(45);
  await p1;
  assert.equal(s.runtime.submission.status, 'unknown', '超时后必须进入待核对');
  assert.equal(s.promptQueue.records[0].status, 'held');

  // 场景 A：尚未 acknowledge 就直接收到后端终态 → acknowledge + finish 须收敛并清 error
  client.update('这是回答');
  // 模拟在 active.accepted===true 后状态又落入 unknown（例如中途压缩/停止超时）再收到终态
  s.apply({ type: 'submission', submission: { ...s.runtime.submission, status: 'unknown', error: '临时待核对' } });
  client.prompt.resolve({ stopReason: 'end_turn' });
  await wait(10);

  assert.equal(s.runtime.state, 'completed');
  assert.equal(s.runtime.submission.status, 'accepted', '收到后端明确终态后 submission 不得滞留 unknown');
  assert.equal(s.runtime.submission.error, undefined, '收敛后不得残留旧 error 文案');
  assert.equal(nativeTurnHasEnded({ runtimeBackend: 'acp', nativeRuntime: s.runtime }, { threadId: s.threadId, turnId: s.runtime.turnId }), true, 'nativeTurnHasEnded 必须返回 true');

  // 队列恢复与分叉均应解除阻塞
  const resResume = s.promptQueue.action(s.promptQueue.records[0].id, 'resume', s.runtime.epoch);
  assert.equal(resResume.ok, true, '收敛后排队消息恢复发送不得继续报错');
  s.promptQueue.removeUnsent(s.promptQueue.records[0].id);
  const forked = await s.fork();
  assert.equal(forked.sessionId, 'sid-forked', '收敛后分叉不得继续被 unknown 阻塞');
  s.kill();
});

test('#2899.2 reduceNativeRuntime：匹配 turnId 的 completed/interrupted/snapshot 收敛 unknown；不匹配或本地 failed 不误清', () => {
  const base = createNativeRuntime(1, 'DSH');
  let r = reduceNativeRuntime(base, { type: 'snapshot', thread: { id: 'th-1', status: { type: 'idle' }, turns: [] } });
  r = reduceNativeRuntime(r, { type: 'started', threadId: 'th-1', turn: { id: 't-1' } });
  r = reduceNativeRuntime(r, { type: 'submission', submission: { id: 'sub-1', turnId: 't-1', status: 'unknown', error: '待核对', priorUnknown: [{ id: 'sub-0', status: 'unknown' }] } });
  assert.equal(nativeTurnHasEnded({ runtimeBackend: 'acp', nativeRuntime: r }, { threadId: 'th-1', turnId: 't-1' }), false);

  // 1) 收到不带 providerFinal 的本地 failed（进程崩溃兜底）：必须保留 unknown
  const crashed = reduceNativeRuntime(r, { type: 'completed', threadId: 'th-1', turn: { id: 't-1', status: 'failed', error: { message: '进程退出' } } });
  assert.equal(crashed.submission.status, 'unknown', '本地进程崩溃 failed 不得误清 unknown');

  // 2) 收到服务端明确 completed：收敛 unknown 为 accepted、清 error、保留 priorUnknown
  const done = reduceNativeRuntime(r, { type: 'completed', threadId: 'th-1', turn: { id: 't-1', status: 'completed' } });
  assert.equal(done.state, 'completed');
  assert.equal(done.submission.status, 'accepted');
  assert.equal(done.submission.error, undefined);
  assert.deepEqual(done.submission.priorUnknown, [{ id: 'sub-0', status: 'unknown' }], '旧的 priorUnknown 不得被顺带抹掉');
  assert.equal(nativeTurnHasEnded({ runtimeBackend: 'acp', nativeRuntime: done }, { threadId: 'th-1', turnId: 't-1' }), true);

  // 3) 收到 snapshot 中别的旧轮 t-0 终态，当前 submission 属于 t-1：不得误清 t-1 的 unknown
  let r2 = reduceNativeRuntime(base, { type: 'snapshot', thread: { id: 'th-1', status: { type: 'idle' }, turns: [] } });
  r2 = reduceNativeRuntime(r2, { type: 'submission', submission: { id: 'sub-2', turnId: 't-2', status: 'unknown', error: '待核对' } });
  const snapOld = reduceNativeRuntime(r2, { type: 'snapshot', thread: { id: 'th-1', status: { type: 'idle' }, turns: [{ id: 't-0', status: 'completed' }] } });
  assert.equal(snapOld.submission.status, 'unknown', '旧轮次 snapshot 绝不得误清不同 turnId 的 unknown');

  // 4) cancel-unknown 后收到 interrupted 终态：同时清 cancellation 与 unknown
  let r3 = reduceNativeRuntime(r, { type: 'cancelling', threadId: 'th-1', turnId: 't-1', deadlineAt: Date.now() + 5000 });
  r3 = reduceNativeRuntime(r3, { type: 'cancel-unknown', threadId: 'th-1', turnId: 't-1', reason: '停止待核对' });
  assert.equal(r3.state, 'unknown');
  const interrupted = reduceNativeRuntime(r3, { type: 'completed', threadId: 'th-1', turn: { id: 't-1', status: 'interrupted' } });
  assert.equal(interrupted.state, 'interrupted');
  assert.equal(interrupted.cancellation, null);
  assert.equal(interrupted.submission.status, 'accepted');
});

test('#2899.3 安全守卫：AcpSession 中途进程崩溃（已 acknowledge 后退出）仍保留 submission.status===unknown', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-2899-crash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const client = new FakeAcpClient();
  const s = new AcpSession({ id: 'acp-2899-crash', kind: 'deepseek-acp', cwd: os.tmpdir(), storeDir: dir, clientFactory: () => client });
  s.on('action-error', () => {});
  await s.start();
  const p = s._send('中途崩溃测试').catch(() => {});
  await wait(5);
  client.update('正在输出一半');
  await p;
  assert.equal(s.runtime.submission.status, 'accepted');
  client.exit(3);
  await wait(10);
  assert.equal(s.runtime.state, 'failed');
  assert.equal(s.runtime.submission.status, 'unknown', '已 acknowledge 后进程意外崩溃必须保持 submission unknown');
  s.kill();
});

test('#2899.4 DshCliSession：turn/end completed 收敛 unknown/waiting 状态与 submission，兼容无 record 轮次且不误结新轮 pending', () => {
  const s = Object.create(DshCliSession.prototype);
  EventEmitter.call(s);
  Object.assign(s, {
    options: { id: 'dsh-2899', kind: 'deepseek-acp' },
    threadId: 'dsh-th-1',
    records: [],
    seen: new Set(),
    seenFloor: 0,
    pendingSteers: [],
    jobs: new Map(),
    contentRevision: 0,
    activeTurn: '1',
    runtime: { connection: 'connected', state: 'unknown', turnId: '1', reason: '状态待核对', submission: { id: 'sub-d1', turnId: '1', status: 'unknown', error: '待核对' } },
  });

  // 1) 无 user/message record（如压缩/系统轮）收到 turn/end completed：state 与 submission 必须收敛
  s.event({ seq: 10, type: 'turn/end', time: 1000, data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(s.runtime.state, 'completed', '无 record 的 turn/end 也必须收敛 runtime.state');
  assert.equal(s.runtime.reason, null);
  assert.equal(s.runtime.submission.status, 'accepted');
  assert.equal(s.runtime.submission.error, undefined);

  // 2) 有 record 且本轮 pending 未匹配 user/message：turn/end completed 结算该 pending
  let resolvedA = null;
  s.records.push({ userMessageId: 'u2', turnId: '2', text: 'hello', createdAt: 2000, accepted: true, status: 'running', finalText: 'ok' });
  s.activeTurn = '2';
  s.pending = { id: 'sub-d2', text: 'hello', at: 1900, timer: setTimeout(() => {}, 60000), resolve: r => { resolvedA = r; } };
  s.apply({ state: 'unknown', turnId: '2', reason: '待核对', submission: { id: 'sub-d2', turnId: '2', status: 'unknown', error: '超时' } });
  s.event({ seq: 20, type: 'turn/end', time: 2100, data: { turn: 2, reason: { kind: 'completed' } } });
  assert.equal(s.runtime.state, 'completed');
  assert.equal(s.runtime.submission.status, 'accepted');
  assert.equal(resolvedA?.ok, true, '同轮正文匹配的 pending 应随 turn/end 结算');
  assert.equal(s.records.find(r => r.userMessageId === 'u2')?.submissionId, 'sub-d2', '结算后应把 submissionId 写回对应 record');
  assert.equal(s.pending, null);

  // 3) 较旧轮的 turn/end 不得提前结算刚发出的下一轮 pending（createdAt < pending.at - 1000）
  let resolvedNew = null;
  const newTimer = setTimeout(() => {}, 60000);
  s.records.push({ userMessageId: 'u3', turnId: '3', text: 'old', createdAt: 3000, accepted: true, status: 'running', finalText: 'done' });
  s.pending = { id: 'sub-d4', text: 'new', at: 10000, timer: newTimer, resolve: r => { resolvedNew = r; } };
  s.event({ seq: 30, type: 'turn/end', time: 10050, data: { turn: 3, reason: { kind: 'completed' } } });
  assert.equal(resolvedNew, null, '旧轮 turn/end 不得误结新轮 pending');
  assert.equal(s.pending?.id, 'sub-d4');
  clearTimeout(newTimer);
});

test('#2899.5 R2 回归（DSH）：正文不匹配绝不误确认 ok:true；无用户消息的后续轮失败不篡改上一轮记录', () => {
  const s = Object.create(DshCliSession.prototype);
  EventEmitter.call(s);
  Object.assign(s, {
    options: { id: 'dsh-2899-r2', kind: 'deepseek-acp' },
    threadId: 'dsh-th-2',
    records: [],
    seen: new Set(),
    seenFloor: 0,
    pendingSteers: [],
    jobs: new Map(),
    contentRevision: 0,
    activeTurn: null,
    runtime: { connection: 'connected', state: 'idle', turnId: null },
  });

  // 1) 发送「同意」，但终端记录收到的是「不同意」：turn/end 不得把 pending 误判为 ok:true
  let resolvedMismatch = null;
  const mismatchTimer = setTimeout(() => {}, 60000);
  s.pending = { id: 'sub-agree', text: '同意', at: 5000, timer: mismatchTimer, resolve: r => { resolvedMismatch = r; } };
  s.event({ seq: 1, type: 'turn/start', time: 5010, data: { turn: 1 } });
  s.event({ seq: 2, type: 'user/message', time: 5020, data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '不同意' }] } });
  s.event({ seq: 3, type: 'assistant/message', time: 5030, data: { message: { content: [{ type: 'text', text: '第一轮回答' }] } } });
  s.event({ seq: 4, type: 'turn/end', time: 5040, data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(resolvedMismatch, null, '正文不匹配时 turn/end 不得误判发送成功');
  assert.equal(s.pending?.id, 'sub-agree', '正文不匹配时 pending 应保留等待或超时');
  assert.equal(s.records[0].status, 'completed');
  assert.equal(s.records[0].finalText, '第一轮回答');
  clearTimeout(mismatchTimer);
  s.pending = null;

  // 2) 第 2 轮是无 user/message 的系统轮且失败：不得把第 1 轮 record 改写成 failed，也不得把第 1 轮回答带进第 2 轮 lastOutcome
  s.event({ seq: 5, type: 'turn/start', time: 6000, data: { turn: 2 } });
  s.event({ seq: 6, type: 'turn/end', time: 6050, data: { turn: 2, reason: { kind: 'error', error: { message: 'boom' } } } });
  assert.equal(s.records[0].status, 'completed', '第 2 轮无记录失败不得篡改第 1 轮已完成记录');
  assert.equal(s.lastOutcome.turnId, '2');
  assert.equal(s.lastOutcome.text, '', '第 2 轮无记录时 lastOutcome.text 不得复抄第 1 轮回答');
  assert.equal(s.runtime.state, 'failed');
});

test('#2899.6 R2 回归（CodeAgent 迟到正文）：unknown 期间调用 acknowledge 不对外闪出 accepted 状态事件', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-2899-ack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const client = new FakeAcpClient();
  const s = new CodeAgentServeSession({
    id: 'ca-2899-ack', kind: 'codeagent', cwd: os.tmpdir(), storeDir: dir, clientFactory: () => client,
  });
  s.on('action-error', () => {});
  s.apply({ type: 'snapshot', thread: { id: 'sid-ca-1', status: { type: 'idle' }, turns: [] } });
  s.threadId = 'sid-ca-1';
  s.active = { id: 'sub-ca-1', turnId: 'turn-1', text: '测试', at: Date.now(), accepted: true, timer: null, cancelTimer: null, resolve() {}, reject() {} };
  s.history.set('turn-1', { id: 'turn-1', status: 'inProgress', items: [] });
  s.apply({ type: 'started', threadId: 'sid-ca-1', turn: { id: 'turn-1' } });
  s.apply({ type: 'submission', submission: { id: 'sub-ca-1', turnId: 'turn-1', status: 'unknown', error: '等待超时' } });

  const emittedStatuses = [];
  s.on('state', rt => emittedStatuses.push(rt.submission?.status));
  s.acknowledge();
  assert.deepEqual(emittedStatuses, [], 'active.accepted && unknown 时迟到正文不得对外发布 accepted → unknown 闪烁事件');
  assert.equal(s.runtime.submission.status, 'unknown');
  assert.equal(s.runtime.submission.error, '等待超时');
  s.kill();
});

test('#2899.7 R2 回归（落盘失败守卫）：CodeAgent 与 AcpSession 持久化异常时绝不提前发布 accepted', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-2899-persist-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // A) CodeAgentServeSession.finish() 持久化失败：turn 回滚 inProgress，submission 保持 unknown + 原 error，不发 accepted 事件
  const ca = new CodeAgentServeSession({
    id: 'ca-2899-persist', kind: 'codeagent', cwd: os.tmpdir(), storeDir: dir, clientFactory: () => new FakeAcpClient(),
  });
  ca.on('action-error', () => {});
  ca.threadId = 'sid-ca-p';
  const activeCa = { id: 'sub-ca-p', turnId: 'turn-p1', text: '测试落盘失败', at: Date.now(), accepted: true, timer: null, cancelTimer: null, resolve() {}, reject() {} };
  ca.active = activeCa;
  ca.history.set('turn-p1', { id: 'turn-p1', status: 'inProgress', items: [] });
  ca.apply({ type: 'started', threadId: 'sid-ca-p', turn: { id: 'turn-p1' } });
  ca.apply({ type: 'submission', submission: { id: 'sub-ca-p', turnId: 'turn-p1', status: 'unknown', error: '原待核对原因' } });
  const origCaPersist = ca.persist.bind(ca);
  ca.persist = () => { throw new Error('disk full'); };
  const caEmitted = [];
  ca.on('state', rt => caEmitted.push(rt.submission?.status));
  assert.throws(() => ca.finish(activeCa, 'completed', null, { stopReason: 'end_turn' }), /disk full/);
  assert.equal(ca.history.get('turn-p1').status, 'inProgress');
  assert.equal(ca.runtime.submission.status, 'unknown', 'CodeAgent 落盘失败后 submission 必须保持 unknown');
  assert.equal(ca.runtime.submission.error, '原待核对原因', 'CodeAgent 落盘失败后不得清除原 error');
  assert.equal(caEmitted.includes('accepted'), false, 'CodeAgent 落盘失败全程不得提前发布 accepted');
  ca.persist = origCaPersist;
  ca.kill();

  // B) AcpSession：ackTimeout 置 unknown 后收到 session/prompt 终态，但 finish 落盘失败 → acknowledge→finish 全程不得发布 accepted
  const client = new FakeAcpClient();
  const s = new AcpSession({
    id: 'acp-2899-persist', kind: 'deepseek-acp', cwd: os.tmpdir(), storeDir: dir, ackTimeoutMs: 25, clientFactory: () => client,
  });
  const errors = [];
  s.on('action-error', m => errors.push(m));
  client.fail = () => {};
  await s.start();
  const p = s.send('落盘失败保护').catch(() => {});
  await wait(40);
  await p;
  assert.equal(s.runtime.submission.status, 'unknown');
  const origErr = s.runtime.submission.error;
  const realPersist = s.persist.bind(s);
  let failNextFinishPersist = false;
  s.persist = opts => {
    if (failNextFinishPersist) throw new Error('persist-boom');
    return realPersist(opts);
  };
  const acpEmitted = [];
  s.on('state', rt => acpEmitted.push(rt.submission?.status));
  // acknowledge() 在 !active.accepted 时先调一次 persist，finish() 再调一次 persist；直接让下一次起全部抛错
  failNextFinishPersist = true;
  client.prompt.resolve({ stopReason: 'end_turn' });
  await wait(15);
  assert.equal(s.runtime.submission.status, 'unknown', 'AcpSession 经 acknowledge→finish 落盘失败后必须保持 unknown');
  assert.equal(s.runtime.submission.error, origErr, 'AcpSession 落盘失败后不得丢失原 error');
  assert.equal(acpEmitted.includes('accepted'), false, 'AcpSession 落盘失败全程不得提前发布 accepted');
  s.persist = realPersist;
  s.kill();
});
