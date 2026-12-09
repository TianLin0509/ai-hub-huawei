'use strict';
// 并入 main（bf9fb7442）后「启动中可停止」（AcpSession.cancelStart）与群聊卡片的衔接（复核 d97355388，m14 探针 M1–M6）。
// 用真实的 CodeAgentServeSession / CodeAgentServeClient / DshCardSession：close 时真的会发 disconnect。
const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AcpSession } = require('../core/acp-session');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
const { CodeAgentServeClient } = require('../core/codeagent-serve-client');
const { DshCardSession } = require('../core/dsh-card-session');
const groupchat = require('../core/group-chat-orchestrator');
const { createGroupChatDispatcher } = require('../main/groupchat/dispatcher');
const AnswerCardState = require('../renderer/groupchat-answer-card-state');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label = '条件', ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await delay(10); }
  throw new Error('等待超时：' + label);
}
function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 句柄未释放 */ } });
  return dir;
}
const fakeServeHost = dir => Object.assign(new EventEmitter(), { running: true, port: 0, token: 'tok', url: 'http://127.0.0.1:0', configDir: dir, ensure: async () => {} });

// 真实 CodeAgentServeSession + 真实 CodeAgentServeClient：只把网络 I/O 换掉，第一次 session/new 挂住（正在启动）。
function startingServeSession(t, extra = {}) {
  const dir = tempDir(t, 'cancel-serve-');
  const session = new CodeAgentServeSession({ id: 'hub-c', kind: 'codeagent', cwd: dir, host: fakeServeHost(dir), profileId: 'codeagent-serve',
    storeDir: dir, recoverDelayMs: 20, ...extra });
  session.on('action-error', () => {});
  t.after(() => { try { session.kill(); } catch { /* 已关 */ } try { session._historyStore?.close(); } catch { /* 已关 */ } });
  const realFactory = session.options.clientFactory;
  const created = [];
  session.options.clientFactory = () => {
    const client = realFactory();
    const n = created.push(client);
    client._subscribe = async () => {};
    client._create = () => n === 1
      ? new Promise((_, reject) => client.on('disconnect', reject))
      : Promise.resolve({ sessionId: 'restarted', configOptions: [], models: null, modes: null });
    return client;
  };
  const fallbacks = [];
  session.on('serve-fallback', info => fallbacks.push(info));
  return { session, created, fallbacks };
}

test('P1-1 群聊 CodeAgent 卡片（带守卫）启动中取消：真实 client 断线后不按守卫断线改回终端', async t => {
  const { session, fallbacks } = startingServeSession(t, { permissionGate: async () => ({ decision: 'allow' }) });
  const starting = session.start();
  await until(() => session.bootstrapping && session.runtime.connection === 'connecting', '正在启动');
  assert.deepEqual(await session.interrupt(), { ok: true, cancelledStart: true });
  await starting.catch(() => {});
  await delay(120);   // recover 是 setTimeout(0) 排出去的
  assert.deepEqual(fallbacks, [], '不改回终端');
  assert.ok(!session.fellBack && !session.guardReleased);
  assert.match(session.runtime.reason || '', /已取消启动/);
});

test('P1-1 单独的 CodeAgent 卡片启动中取消：不在背后自动重连又启动起来', async t => {
  const { session, created } = startingServeSession(t);
  const starting = session.start();
  await until(() => session.bootstrapping && session.runtime.connection === 'connecting', '正在启动');
  await session.interrupt();
  await starting.catch(() => {});
  await delay(150);
  assert.equal(created.length, 1, '没有再起一条连接');
  assert.equal(session.runtime.connection, 'disconnected');
  await session.reconnect();   // 用户点「重新启动」照常能起
  assert.equal(session.runtime.connection, 'connected');
  assert.equal(created.length, 2);
});

test('P1-1 CodeAgentServeClient 在等宿主时被关掉：不再订阅事件流、启动按失败返回', async t => {
  let releaseEnsure, subscribed = 0;
  const host = Object.assign(new EventEmitter(), { ensure: () => new Promise(resolve => { releaseEnsure = resolve; }) });
  const client = new CodeAgentServeClient({ host, cwd: os.tmpdir() });
  client._subscribe = async () => { subscribed++; };
  client.on('disconnect', () => {});
  const starting = client.start();
  await until(() => !!releaseEnsure, '在等宿主');
  client.close();
  releaseEnsure();
  await assert.rejects(starting, /已关闭/);
  assert.equal(subscribed, 0);
});

test('P1-2 群聊 DSH 卡片启动中取消：不改回终端，这条按「已取消启动」退回、不改写成交接中', async t => {
  const dir = tempDir(t, 'cancel-dsh-');
  const host = { pid: 99999, ensure: () => new Promise(() => {}), closeSession: async () => {}, release() {}, addMember() {}, removeMember() {} };
  const session = new DshCardSession({ id: 'hub-d', kind: 'deepseek-acp', cwd: dir, host, profileId: 'dsh-card', storeDir: dir, managedByChannel: false });
  session.on('action-error', () => {});
  t.after(async () => { try { session.kill(); } catch { /* 已关 */ } await delay(100); try { session._historyStore?.close(); } catch { /* 已关 */ } });
  const fallbacks = [];
  session.on('card-fallback', info => fallbacks.push(info));
  const realFactory = session.options.clientFactory;
  session.options.clientFactory = () => {
    const client = realFactory();
    client.start = () => new Promise((_, reject) => client.on('disconnect', reject));
    return client;
  };
  const sending = session.send('请从 1 数到 200');
  await until(() => session.bootstrapping && session.runtime.connection === 'connecting', '正在启动');
  assert.deepEqual(await session.interrupt(), { ok: true, cancelledStart: true });
  const error = await sending.then(() => null, e => e);
  await delay(80);
  assert.deepEqual(fallbacks, [], '不改回终端');
  assert.ok(!session.fellBack);
  assert.equal(error?.startCancelled, true);
  assert.notEqual(error?.code, 'SERVE_FALLBACK_HANDOVER');
});

// ---------------------------------------------------------------- 群聊：真实 AcpSession + 会发 disconnect 的假 ACP 客户端
class FakeAcpClient extends EventEmitter {
  constructor(opts = {}) { super(); this.opts = opts; this.requests = []; this.closed = false; }
  async start() { if (this.closed) throw new Error('ACP 进程已退出'); return { agentCapabilities: { loadSession: true } }; }
  request(method, params) {
    if (this.closed) return Promise.reject(new Error('ACP 进程已退出'));
    if (method === 'session/new' || method === 'session/load') {
      const result = { sessionId: 'sess-1', configOptions: [], models: null, modes: null };
      if (!this.opts.hold) return Promise.resolve(result);
      return new Promise((resolve, reject) => { this.pendingStart = { resolve: () => resolve(result), reject }; });
    }
    if (method === 'session/prompt') {
      const text = (params.prompt || []).map(p => p.text || '').join('\n');
      return new Promise((resolve, reject) => this.requests.push({ text, resolve, reject }));
    }
    return Promise.resolve({});
  }
  async notify() {}
  respond() { return Promise.resolve({ sent: true }); }
  fail(error) {
    if (this.closed) return;
    this.closed = true;
    this.pendingStart?.reject(new Error('ACP 进程已退出'));
    this.emit('disconnect', error instanceof Error ? error : new Error(String(error)));
  }
  close() { this.fail(new Error('ACP 进程已退出')); }
}

function room(t) {
  const dir = tempDir(t, 'cancel-room-');
  const sid = 's1', meetingId = 'room-cancel';
  const clients = [];
  const tap = Object.assign(new EventEmitter(), { clearStreamingBuf() {}, getStreamingText: () => [] });
  const native = new AcpSession({ id: sid, kind: 'codeagent', profileId: 'codeagent-serve', cwd: dir, cancelTimeoutMs: 300,
    clientFactory: () => { const c = new FakeAcpClient({ hold: clients.length === 0 }); clients.push(c); return c; } });
  native.on('lifecycle', event => tap.emit(event.type, event));
  t.after(() => { try { native.kill?.(); } catch { /* 已关 */ } try { native._historyStore?.close(); } catch { /* 已关 */ } });
  const session = { id: sid, kind: 'codeagent', title: 'm1', cwd: dir, status: 'idle', runtimeBackend: 'acp', codeagentRunMode: 'serve', cardRunMode: 'card' };
  const meeting = { id: meetingId, title: '取消启动', groupChat: true, scene: 'free', workspace: dir, subSessions: [sid], participants: [0],
    slotSpecs: [{ memberId: 'm1', kind: 'codeagent', label: 'm1' }] };
  const sessionManager = Object.assign(new EventEmitter(), {
    getSession: id => (id === sid ? session : null), getNativeSession: id => (id === sid ? native : null),
    getNativeCodex: () => null, getNativeClaude: () => null, getGroupChatReady: () => true,
    writeToSession() {}, getSessionBuffer: () => '', getGroupChatLastActivity: () => Date.now(),
  });
  const orch = new groupchat._private.GroupChatOrchestrator(dir, meetingId);
  const deps = { ...groupchat, getOrchestrator: () => orch };
  const meetingManager = { getMeeting: () => meeting, getAllMeetings: () => [meeting] };
  const dispatcher = createGroupChatDispatcher({ sessionManager, meetingManager, groupchat: deps, getHubDataDir: () => dir,
    isCodexBaseKind: () => false, maybeAutoTitleMeetingFromPrompt() {}, transcriptTap: tap, sendToRenderer() {}, logger: { log() {}, warn() {}, error() {} } });
  const handlers = {};
  require('../main/ipc/groupchat-recovery-handlers').registerGroupchatRecoveryIpc({ handle: (name, fn) => { handlers[name] = fn; } }, {
    meetingManager, sessionManager, groupchat: deps, getHubDataDir: () => dir, logger: { log() {}, warn() {}, error() {} }, ...dispatcher });
  const cardOf = turnNum => orch.state.messages.find(m => m.sid === sid && m.turnNum === turnNum);
  return { sid, meetingId, native, clients, orch, dispatcher, handlers, cardOf };
}

async function cancelFirstTurn(r, text = '请从 1 数到 200') {
  const first = r.dispatcher.dispatchGroupChatTurn(r.meetingId, { userInput: text, recipientSids: [r.sid] });
  await until(() => r.native.bootstrapping && !!r.clients[0]?.pendingStart, '成员正在启动');
  await r.native.interrupt();   // 成员卡片上点停止 = 取消启动
  return first;
}

test('P1-3 取消启动后群聊下一轮：卡片说清是取消了启动、要重新启动，不露「进程已退出」', async t => {
  const r = room(t);
  await cancelFirstTurn(r);
  const second = await r.dispatcher.dispatchGroupChatTurn(r.meetingId, { userInput: '第二轮', recipientSids: [r.sid] });
  const card = r.cardOf(second.turnNum);
  assert.equal(card?.status, 'errored');
  const text = AnswerCardState.answerFailureText(card);
  assert.match(text, /已取消启动.*重新启动/, text);
  assert.doesNotMatch(text, /进程已退出/);
});

test('P1-3 取消启动后点「重新发送」：先把成员重新连上再发，不再原地失败', async t => {
  const r = room(t);
  await cancelFirstTurn(r);
  const second = await r.dispatcher.dispatchGroupChatTurn(r.meetingId, { userInput: '第二轮', recipientSids: [r.sid] });
  assert.equal(r.cardOf(second.turnNum)?.status, 'errored');
  const retry = r.handlers['groupchat-resend-participant']({}, { meetingId: r.meetingId, sid: r.sid, turnNum: second.turnNum });
  await until(() => (r.clients[1]?.requests.length || 0) === 1, '重新连上后发出', 5000);
  assert.equal(r.native.runtime.connection, 'connected');
  assert.match(r.clients[1].requests[0].text, /第二轮/);
  r.native.acknowledge();
  r.clients[1].requests[0].resolve({ stopReason: 'end_turn' });
  await retry;
  assert.notEqual(r.cardOf(second.turnNum)?.status, 'errored');
});

test('P2-1 单成员群聊在成员卡片上取消启动：第 1 轮用户发言标「已停止」，重新启动后第 2 轮 prompt 带标注', async t => {
  const r = room(t);
  const first = await cancelFirstTurn(r);
  assert.equal(r.cardOf(first.turnNum)?.stopReason, 'stopped_before_send');
  const u1 = r.orch.state.messages.find(m => m.role === 'user' && m.turnNum === first.turnNum);
  assert.equal(u1?.userStopped, true);
  await r.native.reconnect();
  const second = r.dispatcher.dispatchGroupChatTurn(r.meetingId, { userInput: '只回收到', recipientSids: [r.sid] });
  await until(() => (r.clients[1]?.requests.length || 0) === 1, '第 2 轮发出');
  assert.match(r.clients[1].requests[0].text, /请从 1 数到 200\n（用户已停止这一轮，不用回应这一条）/);
  r.native.acknowledge();
  r.clients[1].requests[0].resolve({ stopReason: 'end_turn' });
  await second;
});

test('编排通道：消息在成员冷启动时被整房停止（没投出去）→ 不记成已发送', async t => {
  const r = room(t);
  const ledger = { status: 'running' }, notices = [];
  const roster = [{ memberId: 'm0', sid: 'orch', name: '编排员', orchestrator: true }, { memberId: 'm1', sid: r.sid, name: '成员' }];
  const channel = require('../main/orchestration/channel').createChannel({
    ledgerFor: () => ledger, members: () => roster, persist() {}, notify: (_id, key, text) => notices.push({ key, text }),
    dispatch: (id, args) => r.dispatcher.dispatchGroupChatTurn(id, args), ensureReady: async () => {}, busy: () => false,
    now: () => Date.now(), isFrozen: () => false, logger: { warn() {} },
  });
  const { messageId } = channel.send(r.meetingId, roster[0], { to: 'm1', message: '去查一下日志' });
  await until(() => r.native.bootstrapping && !!r.clients[0]?.pendingStart, '成员正在启动');
  r.dispatcher.interruptMeetingTurn(r.meetingId);
  r.clients[0].pendingStart.resolve();
  const item = () => ledger.channel.messages.find(m => m.id === messageId);
  await until(() => !['queued', 'sending'].includes(item()?.state), '消息落定');
  assert.equal(r.clients[0].requests.length, 0, '确实没投出去');
  assert.notEqual(item().state, 'sent', JSON.stringify(item()));
  assert.equal(item().state, 'failed');
});
