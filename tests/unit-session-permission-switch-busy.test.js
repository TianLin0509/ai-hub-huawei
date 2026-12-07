'use strict';
// 「正在回答」判定只认真在跑的证据（审查 r4 P1）：懒启动的空闲 Claude、交接到终端的结构化 Claude、断连的 DSH / opencode
// 都不能被误拦；真在回答、连接中、等确认、后台任务中的照拦。另含就绪等待的「进程退出」与总时长出口、芯片跨重建显示「切换中…」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const sw = require('../core/session-permission-switch');

const lazyClaude = { id: 'c1', kind: 'claude', runtimeBackend: 'claude-stream-json', permissionMode: 'default',
  nativeRuntime: { state: 'idle', connection: 'unstarted', lazyStart: true } };
const handedToTerminal = { id: 'c2', kind: 'claude', channelPrimary: 'structured', channel: 'pty', agentRuntime: 'pty', permissionMode: 'default', ccSessionId: 'x',
  nativeRuntime: { state: 'idle', connection: 'disconnected' } };
const dshDown = { id: 'd1', kind: 'deepseek-acp', agentRuntime: 'pty', permissionMode: 'default', acpSid: 'a1', cliRuntime: { connection: 'disconnected', state: 'failed' } };
const opencodeDown = { id: 'o1', kind: 'opencode', agentRuntime: 'pty', permissionMode: 'default', acpSid: 'a2', cliRuntime: { connection: 'disconnected', state: 'failed' } };
const dshIdle = { id: 'd2', kind: 'deepseek-acp', agentRuntime: 'pty', permissionMode: 'default', cliRuntime: { connection: 'connected', state: 'idle' } };

test('空闲会话不算「正在回答」：懒启动 Claude、交接到终端的 Claude、断连 DSH / opencode、已连接空闲、普通终端', () => {
  for (const s of [lazyClaude, handedToTerminal, dshDown, opencodeDown, dshIdle, { kind: 'codeagent' }, { kind: 'claude', agentRuntime: 'pty' }]) {
    assert.equal(sw.turnBusy(s), false, JSON.stringify(s));
  }
});

test('真在回答的照拦：hook 记下的当前回合、运行态在跑 / 等确认 / 连接中、有后台任务', () => {
  assert.equal(sw.turnBusy({ kind: 'codeagent' }, { turnActive: true }), true);
  assert.equal(sw.turnBusy({ kind: 'claude', runtimeBackend: 'claude-stream-json', nativeRuntime: { state: 'running', connection: 'connected' } }), true);
  assert.equal(sw.turnBusy({ kind: 'claude', runtimeBackend: 'claude-stream-json', nativeRuntime: { state: 'waiting', connection: 'connected' } }), true);
  assert.equal(sw.turnBusy({ kind: 'opencode', cliRuntime: { state: 'idle', connection: 'connecting' } }), true);
  assert.equal(sw.turnBusy({ kind: 'deepseek-acp', cliRuntime: { state: 'idle', connection: 'connected', backgroundTasks: [{ id: 't' }] } }), true);
  // 交接到终端的会话看的是终端那边的运行态（cliRuntime 没有就按空闲），不看结构化那边固定的 disconnected。
  assert.equal(sw.turnBusy({ ...handedToTerminal, nativeRuntime: { state: 'running', connection: 'disconnected' } }), false);
});

function harness(sessions, extra = {}) {
  const handlers = new Map();
  const manager = new Proxy({
    getSession: id => sessions.get(id) || null,
    getNativeClaude: id => extra.nativeClaude?.[id] || null,
    getNativeSession: id => extra.native?.[id] || null,
    updateSessionMeta: (id, patch) => { const s = sessions.get(id); if (!s) return null; Object.assign(s, patch); return { ...s }; },
    isChannelManaged: () => false,
    isAgentTurnActive: id => !!extra.turnActive?.[id],
    suspendSession: id => { sessions.delete(id); return { ok: true }; },
    on() {}, emit() {},
  }, { get: (t, k) => (k in t ? t[k] : (() => undefined)) });
  require('../main/ipc/session-handlers').registerSessionIpc({ handle: (ch, fn) => handlers.set(ch, fn), on() {} }, {
    sessionManager: manager, sendToRenderer: () => {}, resumeSession: extra.resumeSession,
    permissionRestartReady: extra.ready || (async () => true), permissionRestartReadyMs: extra.readyMs || 50,
  });
  return { invoke: req => handlers.get('session:set-permission-mode')(null, req) };
}

test('IPC：懒启动的空闲 Claude 能当场切（引擎自己会先连上），不被误拦成正在回答', async () => {
  const calls = [];
  const native = { setPermissionMode: async mode => { calls.push(mode); return { permissionMode: mode }; } };
  const h = harness(new Map([['c1', { ...lazyClaude }]]), { nativeClaude: { c1: native } });
  const r = await h.invoke({ sessionId: 'c1', mode: 'acceptEdits' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(calls, ['acceptEdits']);
});

test('IPC：交接到终端的 Claude、断连的 DSH / opencode 都能按新档重启续接，不被永久锁死', async () => {
  for (const base of [handedToTerminal, dshDown, opencodeDown]) {
    const sessions = new Map([[base.id, { ...base }]]);
    const resumeSession = async meta => { const fresh = { ...base, permissionMode: meta.launchOverrides.permissionMode }; sessions.set(base.id, fresh); return fresh; };
    const h = harness(sessions, { resumeSession });
    const r = await h.invoke({ sessionId: base.id, mode: 'bypassPermissions' });
    assert.notEqual(r.error, 'busy', base.id + ' ' + JSON.stringify(r));
    assert.equal(r.ok, true, base.id + ' ' + JSON.stringify(r));
  }
});

test('IPC：hook 记着这一轮还在跑时照拦', async () => {
  const sessions = new Map([['p1', { id: 'p1', kind: 'claude', agentRuntime: 'pty', permissionMode: 'default', ccSessionId: 'x' }]]);
  const h = harness(sessions, { turnActive: { p1: true }, resumeSession: async () => { throw new Error('不该重启'); } });
  const r = await h.invoke({ sessionId: 'p1', mode: 'bypassPermissions' });
  assert.equal(r.error, 'busy');
});

test('就绪等待：新进程启动后又退出（例如选了退出），当场报 exited，不空等满时长', async () => {
  const base = { id: 'e1', kind: 'claude', agentRuntime: 'pty', permissionMode: 'default', ccSessionId: 'x' };
  const sessions = new Map([['e1', { ...base }]]);
  const resumeSession = async meta => {
    const fresh = { ...base, permissionMode: meta.launchOverrides.permissionMode };
    sessions.set('e1', fresh);
    setTimeout(() => sessions.delete('e1'), 100); // 进程随即退出
    return fresh;
  };
  const started = Date.now();
  const h = harness(sessions, { resumeSession, ready: () => new Promise(() => {}), readyMs: 20000 });
  const r = await h.invoke({ sessionId: 'e1', mode: 'bypassPermissions' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'exited');
  assert.match(r.message, /唤醒/);
  assert.ok(Date.now() - started < 5000, '没有空等 20 秒');
});

test('就绪等待：后端自己的启动等待不返回时，按总时长兜底报 not-ready', async () => {
  const base = { id: 'n1', kind: 'opencode', agentRuntime: 'pty', permissionMode: 'default', acpSid: 'a3' };
  const sessions = new Map([['n1', { ...base }]]);
  const resumeSession = async meta => { const fresh = { ...base, permissionMode: meta.launchOverrides.permissionMode }; sessions.set('n1', fresh); return fresh; };
  const h = harness(sessions, { resumeSession, ready: () => new Promise(() => {}), readyMs: 100 });
  const r = await h.invoke({ sessionId: 'n1', mode: 'bypassPermissions' });
  assert.equal(r.error, 'not-ready');
});

test('芯片：进行中的切换按会话记在模块里，重启后新挂的选择框接着显示「切换中…」', () => {
  const chip = fs.readFileSync(path.join(__dirname, '../renderer/composer-permission.js'), 'utf8');
  assert.ok(chip.includes('const inflight = new Map();'));
  assert.ok(chip.includes('const busyNow = () => inflight.get(sid()) || null;'));
  assert.ok(!/let busy = null/.test(chip), '不再存在闭包里');
});
