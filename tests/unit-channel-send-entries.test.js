'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const watcher = require('../core/group-chat-watcher');
const { registerPromptSubmitIpc } = require('../main/ipc/prompt-submit-handlers');
const { CHANNEL_ROUTED } = require('../core/session-channel-host');

function fakeController(overrides = {}) {
  const calls = [];
  const c = {
    calls,
    state: { phase: 'active', channel: 'structured' },
    busy: false,
    gate: { ok: true },
    getState: () => c.state,
    isBusy: () => c.busy,
    attachedTurnActive: () => false,
    inputGate: (sid, writer) => { calls.push(['inputGate', sid, writer]); return c.gate; },
    submit: async (sid, text, source, options, deliver) => { calls.push(['submit', sid, text, source]); return deliver(text, options); },
    prepareStructuredSend: async (sid, prepare) => { calls.push(['prepareStructuredSend', sid]); return prepare(); },
    queueForRecovery: (sid, text, source, options, reason) => { calls.push(['queueForRecovery', sid, text, source, reason]); return { ok: true, queued: true, sendStatus: 'queued', outboxId: 'o1' }; },
    queueWhileAttachedTurn: (sid, text, source) => { calls.push(['queueWhileAttachedTurn', sid, text, source]); return { ok: true, queued: true }; },
    ...overrides,
  };
  return c;
}

function fakeNative(log) {
  return {
    runtime: { connection: 'connected' },
    records: new Map(),
    prepareForNewPrompt: async () => { log.push('prepare'); },
    submit: async (text, opts) => { log.push(['native-submit', text, opts?.clientSubmissionId]); return { ok: true, sendStatus: 'ok', mode: 'claude-stream-json', submissionId: opts?.clientSubmissionId }; },
    setModel: async id => { log.push(['setModel', id]); },
    reconnect: async () => { log.push('reconnect'); },
    recoveryRecords: () => [],
  };
}

function fakeManager({ managed, controller, native, restartLog = [] }) {
  return {
    isChannelManaged: () => managed,
    touched: 0,
    getChannelController() { if (!managed) { this.touched += 1; throw new Error('controller must not be touched for unmanaged sessions'); } return controller; },
    beginChannelRestart: (sid, reason) => { restartLog.push(['begin', sid, reason]); return { ok: true }; },
    endChannelRestart: sid => { restartLog.push(['end', sid]); },
    getNativeClaude: () => native,
    getNativeSession: () => native,
    getSession: () => ({ id: 'hub', kind: 'claude', runtimeBackend: 'claude-stream-json' }),
    updateSessionMeta: () => ({ id: 'hub' }),
    on() {},
  };
}

test('sendToPty: managed session goes through controller.submit, delivery comes back routed', async () => {
  const log = [];
  const controller = fakeController();
  const routed = [];
  const native = fakeNative(log);
  const manager = fakeManager({ managed: true, controller, native });
  watcher.init({ sessionManager: manager });
  // 控制器回投时带 CHANNEL_ROUTED，不会再进控制器（防重入）。
  controller.submit = async (sid, text, source, options, deliver) => {
    controller.calls.push(['submit', sid, text, source]);
    routed.push(options[CHANNEL_ROUTED] === true);
    return { ok: true, queued: true, sendStatus: 'queued' };
  };
  const r = await watcher.sendToPty('hub', '你好', 'claude', { clientSubmissionId: 'x1' });
  assert.equal(r.queued, true);
  assert.deepEqual(controller.calls.filter(c => c[0] === 'submit'), [['submit', 'hub', '你好', 'group']]);
  assert.deepEqual(routed, [false]);
  const r2 = await watcher.sendToPty('hub', '再来', 'claude', { channelSource: 'user' });
  assert.equal(r2.queued, true);
  assert.equal(controller.calls.at(-1)[3], 'user');
});

test('sendToPty: routed delivery reaches the original send path exactly once', async () => {
  const log = [];
  const controller = fakeController();
  const manager = fakeManager({ managed: true, controller, native: fakeNative(log) });
  let impl = 0;
  watcher.init({ sessionManager: manager });
  controller.submit = async (sid, text, source, options, deliver) => {
    controller.calls.push(['submit']);
    // 模拟投递：回到 sendToPty，此时带 CHANNEL_ROUTED，必须不再进控制器。
    manager.isChannelManaged = () => { impl += 1; return true; };
    try { await deliver(text, { ...options, requireReady: false }); } catch { /* 原路径的发送细节不在本测范围 */ }
    return { ok: true };
  };
  await watcher.sendToPty('hub', '一次', 'claude', {});
  assert.equal(controller.calls.filter(c => c[0] === 'submit').length, 1, 'controller.submit called once');
  assert.equal(impl, 0, 'routed delivery does not consult the channel again');
});

test('sendToPty: unmanaged session never touches the controller', async () => {
  const log = [];
  const manager = fakeManager({ managed: false, controller: null, native: fakeNative(log) });
  watcher.init({ sessionManager: manager });
  try { await watcher.sendToPty('hub', '普通', 'claude', { clientSubmissionId: 'u1' }); } catch { /* 原路径细节不在本测范围 */ }
  assert.equal(manager.touched, 0, 'controller never touched');
});

function registerPsh(manager) {
  const ipc = new Map();
  watcher.init({ sessionManager: manager });
  registerPromptSubmitIpc({ handle: (key, fn) => ipc.set(key, fn) }, { sessionManager: manager });
  return ipc;
}

test('send-prompt: managed Claude native send is held into the outbox while the controller is busy', async () => {
  const log = [];
  const controller = fakeController();
  controller.busy = true;
  const ipc = registerPsh(fakeManager({ managed: true, controller, native: fakeNative(log) }));
  const r = await ipc.get('session:send-prompt')({ sender: null }, { sessionId: 'hub', text: '交接中', clientSubmissionId: 'h1' });
  assert.equal(r.queued, true);
  const q = controller.calls.find(c => c[0] === 'queueForRecovery');
  assert.deepEqual(q.slice(0, 4), ['queueForRecovery', 'hub', '交接中', 'user'], 'UI send is marked user');
  assert.ok(!log.includes('prepare'), 'no native recovery while held');
});

test('send-prompt: failed handoff refuses explicitly instead of fake-queueing', async () => {
  const controller = fakeController();
  controller.state = { phase: 'failed', channel: 'structured' };
  const ipc = registerPsh(fakeManager({ managed: true, controller, native: fakeNative([]) }));
  const r = await ipc.get('session:send-prompt')({}, { sessionId: 'hub', text: '失败后', clientSubmissionId: 'f1' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'channel-failed');
  assert.equal(r.notSent, true);
});

test('send-prompt: managed native recovery failure goes to the outbox, unmanaged still reports the error', async () => {
  const log = [];
  const controller = fakeController();
  const native = fakeNative(log);
  native.prepareForNewPrompt = async () => { throw new Error('断线'); };
  let ipc = registerPsh(fakeManager({ managed: true, controller, native }));
  let r = await ipc.get('session:send-prompt')({}, { sessionId: 'hub', text: '断线时', clientSubmissionId: 'd1' });
  assert.equal(r.queued, true);
  assert.ok(controller.calls.some(c => c[0] === 'prepareStructuredSend'), 'recovery serialized by controller');
  assert.deepEqual(controller.calls.find(c => c[0] === 'queueForRecovery').slice(3), ['user', '断线']);
  ipc = registerPsh(fakeManager({ managed: false, controller: null, native }));
  r = await ipc.get('session:send-prompt')({}, { sessionId: 'hub', text: '断线时', clientSubmissionId: 'd2' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'native-recovery-failed');
});

test('claude-native:* write gate: managed session blocked during handoff; unmanaged unchanged', async () => {
  const log = [];
  const controller = fakeController();
  controller.gate = { ok: false, reason: '正在切换通道' };
  let ipc = registerPsh(fakeManager({ managed: true, controller, native: fakeNative(log) }));
  const blocked = await ipc.get('claude-native:set-model')({}, { sessionId: 'hub', modelId: 'opus' });
  assert.deepEqual(blocked, { ok: false, error: '正在切换通道', channelBlocked: true });
  assert.deepEqual(controller.calls.at(-1), ['inputGate', 'hub', 'structured']);
  assert.equal(log.length, 0);
  ipc = registerPsh(fakeManager({ managed: false, controller: null, native: fakeNative(log) }));
  const r = await ipc.get('claude-native:interrupt')({}, { sessionId: 'hub' });
  assert.equal(r.ok, false, 'fake native has no interrupt; the call reached the native handler');
});

test('#3216 用户按停止且命令已送出，不能等命令行写回中断行才阻止重启续跑', async t => {
  const existing = global.__resumeCandidates;
  t.after(() => {
    if (existing === undefined) delete global.__resumeCandidates;
    else global.__resumeCandidates = existing;
  });
  const stops = [];
  global.__resumeCandidates = { noteTurnAborted: sid => stops.push(sid) };
  const manager = fakeManager({ managed: false, native: { interrupt: async () => ({ requested: true }) } });
  const prompt = registerPsh(manager);
  const ptyCalls = [];
  const handlers = new Map();
  require('../main/ipc/session-handlers').registerSessionIpc({
    handle: (k, f) => handlers.set(k, f), on: (k, f) => handlers.set(k, f),
  }, { sessionManager: {
    getNativeSession: () => ({ interrupt: async () => ({ ok: true }), cancelQueuedPrompt: async () => ({ ok: true }) }),
    writeToSession: (id, data) => { ptyCalls.push(data); return id !== 'blocked'; },
  }, sendToRenderer() {} });
  const action = handlers.get('codex:native-action');
  const input = handlers.get('terminal-input');
  // 普通 Esc（例如关菜单）、没有写进终端的中断、只撤销队列都不能动当前回合。
  input(null, { sessionId: 'esc', data: '\x1b' });
  input(null, { sessionId: 'blocked', data: '\x1b', userStop: true });
  await action(null, { sessionId: 'queued', action: 'interrupt', queuedOnly: true });
  assert.deepEqual(stops, []);
  await prompt.get('claude-native:interrupt')({}, { sessionId: 'claude' });
  await action(null, { sessionId: 'codex', action: 'interrupt' });
  input(null, { sessionId: 'pty', data: '\x1b', userStop: true });
  assert.deepEqual(ptyCalls, ['\x1b', '\x1b', '\x1b']);
  assert.deepEqual(stops, ['claude', 'codex', 'pty']);
  t.mock.method(watcher, 'codeAgentInputAction', async sid => ({ ok: true, notSent: sid === 'idle' }));
  for (const sessionId of ['idle', 'codeagent']) await prompt.get('codeagent:input-stop')(null, { sessionId });
  assert.deepEqual(stops, ['claude', 'codex', 'pty', 'codeagent']);
});

test('#3216 工具授权明确拒绝且已提交，才阻止下一次启动自动恢复', async t => {
  const prior = global.__resumeCandidates;
  t.after(() => {
    if (prior === undefined) delete global.__resumeCandidates;
    else global.__resumeCandidates = prior;
  });
  const stops = [];
  global.__resumeCandidates = { noteTurnAborted(id, at) { stops.push([id, at]); } };
  const opts = [{ kind: 'allow_once', optionId: 'y' }, { kind: 'reject_once', optionId: 'n' }];
  const native = {
    runtime: { requests: [{ id: 'req', params: { options: opts } }] },
    async respond(id) { if (id !== 'req') throw new Error('旧连接'); return { ok: true }; },
    async reply(id) { if (id !== 'req') throw new Error('已失效'); return { ok: true }; },
  };
  const manager = fakeManager({ managed: false, native });
  const prompt = registerPsh(manager);
  const handlers = new Map();
  require('../main/ipc/session-handlers').registerSessionIpc({
    handle: (k, f) => handlers.set(k, f), on: (k, f) => handlers.set(k, f),
  }, { sessionManager: manager, sendToRenderer() {} });
  const respond = (decision, requestId = 'req') => prompt.get('claude-native:respond')({}, { sessionId: 'claude', requestId, decision });
  const reply = (result, requestId = 'req') => handlers.get('codex:native-action')({}, { sessionId: 'codex', action: 'reply', requestId, result });
  await respond({ behavior: 'allow' });
  await respond({ behavior: 'deny', message: '改用已有日志继续' });
  await respond({ behavior: 'deny' }, 'expired');
  await reply({ decision: 'decline' }, 'expired');
  await reply({ decision: 'accept' });
  await reply({ outcome: { outcome: 'selected', optionId: 'y' } });
  assert.deepEqual(stops, []);
  await respond({ behavior: 'deny' });
  await reply({ decision: 'decline' });
  await reply({ action: 'cancel' });
  await reply({ outcome: { outcome: 'cancelled' } });
  await reply({ outcome: { outcome: 'selected', optionId: 'n' } });
  assert.deepEqual(stops.map(([id]) => id), ['claude', 'codex', 'codex', 'codex', 'codex']);
  assert.ok(stops.every(([, at]) => Number.isFinite(at) && at > 0));
});

test('claude-native:reconnect holds the channel restart gate for managed sessions only', async () => {
  const log = [];
  const restartLog = [];
  const controller = fakeController();
  let ipc = registerPsh(fakeManager({ managed: true, controller, native: fakeNative(log), restartLog }));
  const r = await ipc.get('claude-native:reconnect')({}, { sessionId: 'hub' });
  assert.equal(r.ok, true);
  assert.deepEqual(restartLog, [['begin', 'hub', 'reconnect'], ['end', 'hub']]);
  assert.ok(log.includes('reconnect'));
  restartLog.length = 0;
  ipc = registerPsh(fakeManager({ managed: false, controller: null, native: fakeNative(log), restartLog }));
  assert.equal((await ipc.get('claude-native:reconnect')({}, { sessionId: 'hub' })).ok, true);
  assert.deepEqual(restartLog, []);
});
