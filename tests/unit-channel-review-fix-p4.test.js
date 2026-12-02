'use strict';
// P4 + P5 三方审查返工（主进程侧）逐条单测：登记失败拒写、进程身份、交回权限档、旧卡片不建控制器、
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { SessionManager } = require('../core/session-manager');
const watcher = require('../core/group-chat-watcher');
const { registerPromptSubmitIpc } = require('../main/ipc/prompt-submit-handlers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-p4fix-'));

function bareManager({ sessions = {}, controller = null } = {}) {
  const m = Object.create(SessionManager.prototype);
  EventEmitter.call(m);
  m.sessions = new Map(Object.entries(sessions));
  if (controller) m._channelController = controller;
  m._ptyTerminationRequests = new WeakSet();
  return m;
}

function fakeController(over = {}) {
  const calls = [];
  const c = { calls, managed: new Set(['s1']), state: { phase: 'active', channel: 'structured', outboxPending: 0 }, busy: false, restarting: false,
    has: id => c.managed.has(id), getState: () => c.state, isBusy: () => c.busy, isRestarting: () => c.restarting,
    unregister: id => { calls.push(['unregister', id]); c.managed.delete(id); },
    endRestart: (id, token) => { calls.push(['endRestart', id, token]); c.restarting = false; return true; },
    beginRestart: () => ({ ok: true, token: 'tok-1' }),
    bindHolder: (id, holder) => calls.push(['bindHolder', id, holder]),
    inputGate: () => ({ ok: true }),
    queueForRecovery: (id, text, source, opts, reason) => { calls.push(['queueForRecovery', id, text, source, opts, reason]); return { ok: true, queued: true }; },
    prepareStructuredSend: async (id, prepare) => prepare(),
    ...over };
  return c;
}

// ── P0-1 ────────────────────────────────────────────────────────────────────
test('P0-1: a structured session whose registration failed refuses every send path instead of bypassing the controller', async () => {
  const entry = { info: { id: 's1', kind: 'claude', channelPrimary: 'structured', channelReason: '通道登记失败，暂不发送：EPERM' },
    channelRegisterError: { message: '通道登记失败，暂不发送：EPERM' }, pty: { write() { throw new Error('must not write'); } } };
  const m = bareManager({ sessions: { s1: entry } });
  const refused = m.channelSendRefusal('s1');
  assert.equal(refused.ok, false); assert.equal(refused.notSent, true); assert.equal(refused.error, 'channel-unregistered');
  assert.match(refused.message, /EPERM/);
  // 普通会话、受管会话：不拒。
  assert.equal(bareManager({ sessions: { p: { info: { kind: 'claude' } } } }).channelSendRefusal('p'), null);
  assert.equal(bareManager({ sessions: { s1: entry }, controller: fakeController() }).channelSendRefusal('s1'), null);
  // 原始按键：拒写并提示。
  const dropped = [];
  m.on('channel-input-dropped', e => dropped.push(e));
  assert.equal(m.writeToSession('s1', 'x'), false);
  assert.equal(dropped.length, 1);
  // 群聊 / 自动投递（sendToPty）与界面发送（session:send-prompt）都拒。
  m.getSession = () => ({ id: 's1', kind: 'claude', channelPrimary: 'structured' });
  m.getNativeClaude = () => ({ prepareForNewPrompt() { throw new Error('must not prepare'); } });
  watcher.init({ sessionManager: m });
  const viaWatcher = await watcher.sendToPty('s1', 'hi', 'claude', {});
  assert.equal(viaWatcher.error, 'channel-unregistered');
  const ipc = new Map();
  registerPromptSubmitIpc({ handle: (k, fn) => ipc.set(k, fn) }, { sessionManager: m });
  const viaUi = await ipc.get('session:send-prompt')({}, { sessionId: 's1', text: 'hi', clientSubmissionId: 'c1' });
  assert.equal(viaUi.error, 'channel-unregistered');
});

// ── P0-2 ────────────────────────────────────────────────────────────────────
test('P0-2: killable roots carry the real birth; unverified PIDs are never killable and holder birth is not faked', async t => {
  let release;
  const gate = new Promise(r => { release = r; });
  const entry = { info: { id: 's1', kind: 'claude', channelPrimary: 'structured' }, pty: { pid: 4321, runtime: { childPid: 4322 } } };
  const m = bareManager({ sessions: { s1: entry } });
  m._channelBirthProbe = async pid => { await gate; return pid === 4322 ? 1700000000000 : null; };
  m.protectedChannelPids = () => [];
  let p = m.channelPids('s1');
  assert.deepEqual(p.killablePids, []);
  assert.deepEqual(p.unverifiedPids.sort(), [4321, 4322]);
  assert.deepEqual(m._channelHolder(entry.pty, entry), { pid: 4322, birth: null }, 'no Date.now() stand-in');
  const host = require('../core/session-channel-host').createChannelHost(m);
  assert.equal(host.holderOf('s1').birth, null);
  // 身份没核实：不按 PID 结束。
  const tree = require('../core/channel/process-tree');
  t.mock.method(tree, 'killTree', async () => { throw new Error('must not kill an unverified pid'); });
  assert.equal(await m.killChannelProcessTree('s1', 4322), !tree.alive(4322));
  release();
  await m._noteChannelPid('s1', 4322); await m._noteChannelPid('s1', 4321);
  p = m.channelPids('s1');
  assert.deepEqual(p.killablePids, [{ pid: 4322, birth: 1700000000000 }]);
  assert.deepEqual(p.unverifiedPids, [4321]);
  assert.deepEqual(host.holderOf('s1'), { pid: 4322, birth: 1700000000000 });
  assert.deepEqual(host.currentPid('s1'), 4322);
  assert.deepEqual(m._treeOptions(p.killablePids).killablePids, [{ pid: 4322, birth: 1700000000000 }]);
});

// ── P0-3 ────────────────────────────────────────────────────────────────────
test('P0-3: handback to structured uses the permission mode last chosen in the terminal', t => {
  const home = tmp(); const cwd = tmp(); const dataDir = tmp();
  const prev = { data: process.env.CLAUDE_HUB_DATA_DIR, fixture: process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE };
  process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE = path.join(__dirname, 'fixtures', 'claude-stream.js');
  t.after(() => {
    for (const [k, v] of [['CLAUDE_HUB_DATA_DIR', prev.data], ['CLAUDE_HUB_CLAUDE_STREAM_FIXTURE', prev.fixture]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  const { createNativeClaudeDriver } = require('../core/session-manager')._private;
  const slug = path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');
  fs.mkdirSync(path.join(home, 'projects', slug), { recursive: true });
  const history = (id, mode) => fs.writeFileSync(path.join(home, 'projects', slug, id + '.jsonl'),
    [{ type: 'user', ...(mode ? { permissionMode: mode } : {}), message: { role: 'user', content: 'x' } }].map(r => JSON.stringify(r)).join('\n') + '\n');
  const launch = (id, oldMode, extra = {}) => createNativeClaudeDriver('s-' + id.slice(0, 6), 'claude', { model: 'opus[1m]', effort: 'low', resumeCCSessionId: id, permissionMode: oldMode,
    channelRuntime: 'structured', channelPrimary: 'structured', channelStructured: true, ...extra }, cwd, { CLAUDE_CONFIG_DIR: home }, false).options.permissionMode;
  const a = randomUUID(); history(a, 'plan');
  assert.equal(launch(a, 'bypassPermissions'), 'plan', 'old bypass + terminal plan -> plan');
  const b = randomUUID(); history(b, 'acceptEdits');
  assert.equal(launch(b, 'default'), 'acceptEdits', 'old default + terminal acceptEdits -> acceptEdits');
  const c = randomUUID(); history(c, null);
  assert.equal(launch(c, 'acceptEdits'), 'acceptEdits', 'no terminal record -> old mode');
  // P2-14 驱动级：交出前运行态 epoch=5，交回时会话记录里的旧快照只有 epoch=2 → 新驱动 epoch 严格大于 5、revision 从 0 重计。
  const m = bareManager();
  m._noteChannelNativeEpoch('s-epoch', { epoch: 5, revision: 40 });
  const driver = createNativeClaudeDriver('s-epoch', 'claude', { model: 'opus[1m]', resumeCCSessionId: c, permissionMode: 'default',
    channelRuntime: 'structured', channelPrimary: 'structured', channelStructured: true,
    nativeRuntime: m._channelRestoredRuntime('s-epoch', { state: 'idle', epoch: 2, revision: 9 }) }, cwd, { CLAUDE_CONFIG_DIR: home }, false);
  assert.ok(driver.runtime.epoch > 5, 'epoch continues past the pre-handoff value: ' + driver.runtime.epoch);
  assert.equal(driver.runtime.revision, 0);
});

// ── P1-4 ────────────────────────────────────────────────────────────────────
test('P1-4: receipts and id changes of an unmanaged native card never create the channel controller', () => {
  const { bindClaudeNativeSession } = require('../core/claude-native-binding');
  for (const managed of [false, true]) {
    const driver = new EventEmitter();
    driver.historyPath = () => null; driver.runtime = {}; driver.start = async () => {};
    let created = 0;
    const controller = { confirmSubmitted() {}, withdrawSubmitted() {}, onIdChange() {} };
    const manager = { sessions: new Map([['n1', { pty: driver, info: { kind: 'claude' } }]]), emit() {}, _refreshOpenIdentity() {}, _channelKey: () => 'k', _toPublic: info => info, getSession: () => null,
      isChannelManaged: () => managed, getChannelController: () => { created += 1; return controller; } };
    bindClaudeNativeSession(manager, 'n1', driver);
    driver.emit('lifecycle', { type: 'submission-accepted', clientSubmissionId: 'c1' });
    driver.emit('session-id-changed', { to: randomUUID() });
    assert.equal(created, managed ? 2 : 0, `managed=${managed}`);
  }
});

// ── P1-5 / P1-6 ─────────────────────────────────────────────────────────────
function pshFor(controller, native) {
  const m = { isChannelManaged: () => true, getChannelController: () => controller, getNativeClaude: () => native, getNativeSession: () => native,
    getSession: () => ({ id: 's1', kind: 'claude', runtimeBackend: 'claude-stream-json', channelPrimary: 'structured' }), on() {},
    beginChannelRestart: () => ({ ok: true }), endChannelRestart() {}, channelSendRefusal: () => null };
  watcher.init({ sessionManager: m });
  const ipc = new Map();
  registerPromptSubmitIpc({ handle: (k, fn) => ipc.set(k, fn) }, { sessionManager: m });
  return ipc;
}
test('P1-5: fence persist failure refuses explicitly instead of queueing', async () => {
  const controller = fakeController({ state: { phase: 'fencePersistFailed', channel: 'structured', reason: '写权记录保存失败' } });
  const ipc = pshFor(controller, { runtime: { connection: 'connected' }, prepareForNewPrompt: async () => {} });
  const r = await ipc.get('session:send-prompt')({}, { sessionId: 's1', text: 'x', clientSubmissionId: 'c1' });
  assert.deepEqual([r.ok, r.notSent, r.error], [false, true, 'fence-persist-failed']);
  assert.ok(!controller.calls.some(c => c[0] === 'queueForRecovery'));
});
test('P1-6: a send queued after a failed native preparation keeps attachments and view origin', async () => {
  const controller = fakeController();
  const native = { runtime: { connection: 'connected' }, prepareForNewPrompt: async () => { throw new Error('断线'); } };
  const ipc = pshFor(controller, native);
  const attachments = [{ path: 'a.png' }];
  const r = await ipc.get('session:send-prompt')({}, { sessionId: 's1', text: 'x', clientSubmissionId: 'c1', attachments, viewOrigin: 'terminal' });
  assert.equal(r.queued, true);
  const q = controller.calls.find(c => c[0] === 'queueForRecovery');
  assert.deepEqual(q[4], { clientSubmissionId: 'c1', attachments, viewOrigin: 'terminal' });
});

// ── P1-7 / P2-11 ────────────────────────────────────────────────────────────
test('P1-7: account switch / restart suspend keeps the controller state; unregistered only if the session did not come back', () => {
  for (const comesBack of [true, false]) {
    const controller = fakeController();
    controller.restarting = true;
    const entry = { info: { id: 's1' }, suspendReason: 'account-switch' };
    const m = bareManager({ sessions: { s1: entry }, controller });
    m._channelForget('s1', entry);
    assert.ok(!controller.calls.some(c => c[0] === 'unregister'), 'kept during restart');
    if (!comesBack) m.sessions.delete('s1');
    m.endChannelRestart('s1', 'tok-1');
    assert.deepEqual(controller.calls.find(c => c[0] === 'endRestart'), ['endRestart', 's1', 'tok-1'], 'P2-11 token passed through');
    assert.equal(controller.calls.some(c => c[0] === 'unregister'), !comesBack);
  }
  // 普通关闭 / 用户休眠照常注销。
  const controller = fakeController();
  const m = bareManager({ sessions: {}, controller });
  m._channelForget('s1', { suspendReason: 'user-close' });
  assert.ok(controller.calls.some(c => c[0] === 'unregister'));
});

// ── P1-8 ────────────────────────────────────────────────────────────────────
test('P1-8: low-overhead leaves a managed session alone while it is busy, queued, uncertain or has a terminal attached', () => {
  const controller = fakeController();
  const m = bareManager({ sessions: { s1: { info: {} } }, controller });
  assert.equal(m.channelHoldsSession('s1'), false);
  assert.equal(m.channelHoldsSession('other'), false, 'unmanaged sessions are not exempt');
  for (const [label, patch] of [['busy', () => { controller.busy = true; }], ['phase', () => { controller.state = { ...controller.state, phase: 'handing-off' }; }],
    ['outbox', () => { controller.state = { ...controller.state, outboxPending: 2 }; }], ['unknown', () => { controller.state = { ...controller.state, blocked: true }; }],
    ['uncertain', () => { controller.state = { ...controller.state, uncertainSends: [{ id: 'u' }] }; }], ['attached', () => { m.sessions.get('s1').attachedPty = {}; }]]) {
    controller.busy = false; controller.state = { phase: 'active', channel: 'structured', outboxPending: 0 }; delete m.sessions.get('s1').attachedPty;
    patch();
    assert.equal(m.channelHoldsSession('s1'), true, label);
  }
});

// ── P1-9 ────────────────────────────────────────────────────────────────────
test('P1-9: channelManual is public; autosave keeps nativeConfig and channel fields of a structured session on the terminal', () => {
  const m = bareManager();
  const view = m._toPublic({ id: 's1', kind: 'claude', channelPrimary: 'structured', channel: 'pty', channelManual: true, channelEpoch: 3, status: 'idle' });
  assert.equal(view.channelManual, true);
  assert.equal(view.channelEpoch, 3);
  const { mergeResumeMetaFields } = require('../main/ipc/persistence-handlers');
  const list = [{ hubId: 's1', kind: 'claude', agentRuntime: 'pty', channelPrimary: 'structured', channel: 'pty', channelManual: false }];
  mergeResumeMetaFields(list, [{ hubId: 's1', kind: 'claude', channelPrimary: 'structured', channel: 'pty', channelManual: true, nativeConfig: { model: 'opus' } }]);
  assert.equal(list[0].channelManual, true);
  assert.deepEqual(list[0].nativeConfig, { model: 'opus' });
  // 普通 PTY 会话照旧清原生字段。
  const plain = [{ hubId: 'p', kind: 'claude', agentRuntime: 'pty' }];
  mergeResumeMetaFields(plain, [{ hubId: 'p', kind: 'claude', nativeConfig: { model: 'opus' } }]);
  assert.equal(plain[0].nativeConfig, undefined);
});

// ── P1-10 ───────────────────────────────────────────────────────────────────
test('P1-10: destructive slash commands are blocked for managed sessions, with the sender-specific message', async () => {
  const entry = { info: { id: 's1', kind: 'claude', channelPrimary: 'structured', runtimeBackend: 'claude-stream-json' } };
  const m = bareManager({ sessions: { s1: entry }, controller: fakeController() });
  const host = require('../core/session-channel-host').createChannelHost(m);
  assert.match(host.slashBlocked('s1', '/logout'), /logout/);
  assert.equal(host.slashBlocked('s1', '你好'), null);
  m.getSession = () => ({ id: 's1', kind: 'claude', channelPrimary: 'structured', runtimeBackend: 'claude-stream-json' });
  watcher.init({ sessionManager: m });
  const r = await watcher.sendToPty('s1', '/logout', 'claude', { channelSource: 'group' });
  assert.equal(r.error, 'slash-blocked');
  assert.match(r.message, /群聊/);
});

// ── literal:true（用户确认按原文发送）─────────────────────────────────────────
test('literal send: an unknown / terminal-only slash text reaches the engine as typed, destructive commands stay blocked', async () => {
  const entry = { info: { id: 's1', kind: 'claude', channelPrimary: 'structured', runtimeBackend: 'claude-stream-json' } };
  const adapter = require('../core/channel/adapters/claude');
  const m = bareManager({ sessions: { s1: entry } });
  m.getSession = () => ({ ...entry.info });
  const host = require('../core/session-channel-host').createChannelHost(m);
  const seen = [];
  const controller = { has: id => id === 's1', getState: () => ({ phase: 'active', channel: 'structured' }),
    // 与控制器 submit 开头的同步判定同序：先 slashBlocked，再 unsupportedInStructured。
    submit(id, text, source, options, deliver) {
      const blocked = host.slashBlocked(id, text, source);
      if (blocked) return Promise.resolve({ ok: false, notSent: true, error: 'slash-blocked', message: blocked });
      if (adapter.unsupportedInStructured(text, { sessionId: id }, { source, literal: options?.literal === true })) return Promise.resolve({ ok: false, needsTerminal: true });
      seen.push(text);
      return Promise.resolve({ ok: true });
    } };
  m._channelController = controller;
  m.getChannelController = () => controller;
  m.isChannelManaged = id => id === 's1';
  watcher.init({ sessionManager: m });
  // 不带 literal：/login 要终端、/logout 被拦。
  assert.equal((await watcher.sendToPty('s1', '/login', 'claude', { channelSource: 'user' })).needsTerminal, true);
  assert.equal((await watcher.sendToPty('s1', '/logout', 'claude', { channelSource: 'user' })).error, 'slash-blocked');
  // 带 literal：/login 按原文送达；/logout 仍拦（CLI 只认首个词，按原文也会被当命令执行）。
  assert.equal((await watcher.sendToPty('s1', '/login', 'claude', { channelSource: 'user', literal: true })).ok, true);
  assert.deepEqual(seen, ['/login']);
  const r = await watcher.sendToPty('s1', '/logout', 'claude', { channelSource: 'user', literal: true });
  assert.equal(r.error, 'slash-blocked');
  assert.match(host.slashBlocked('s1', '/exit') || '', /exit/);
});

// ── P2-14 ───────────────────────────────────────────────────────────────────
test('P2-14: the structured driver after handback continues the native epoch so the renderer accepts its snapshots', () => {
  const m = bareManager();
  m._noteChannelNativeEpoch('s1', { epoch: 5, revision: 40 });
  assert.deepEqual(m._channelRestoredRuntime('s1', null), { state: 'idle', epoch: 5 });
  assert.equal(m._channelRestoredRuntime('s1', { epoch: 7, state: 'idle' }).epoch, 7);
  assert.equal(m._channelRestoredRuntime('other', null), null);
});
