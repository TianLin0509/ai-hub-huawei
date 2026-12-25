'use strict';
// #139（2026-12-08）：Lite 回答到一半被收走，用户本地日志里却查不到「是谁收的」。
// 所有休眠路径统一留痕（回收了谁、为什么、Lite 这一轮在不在跑），被「回答中不收」挡下的也记；
// Lite 共享后台的起、空闲关、意外退出也记，分清是 Hub 收的还是后台自己退出。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { SessionManager } = require('../core/session-manager');

const MIN = 60 * 1000;
const T0 = Date.now() - 24 * 60 * MIN;
const FAR = Date.now() + 24 * 60 * MIN;

function liteEntry(sm, id, { inFlight = false } = {}) {
  const host = { refs: 2, pid: 4242 };
  const pty = { pid: 4242, host, inFlight, turnInFlight() { return this.inFlight; }, kill() {} };
  const info = { id, title: '写周报', kind: 'codeagent', status: 'idle', runtimeBackend: 'acp', codeagentRunMode: 'serve',
    acpSid: 'ses_' + id, ccSessionId: 'ses_' + id, nativeRuntime: { state: 'completed', connection: 'connected' } };
  sm.sessions.set(id, { info, pty, startedAt: T0, pendingTimers: [] });
  return pty;
}
function audit(sm) { const rows = []; sm.on('suspend-audit', r => rows.push(r)); return rows; }

test('#139 Lite 回答中被自动路径挡下：记一条 suspend-refused（带原因与在途标记），同一会话 10 分钟内不重复刷', () => {
  const sm = new SessionManager();
  const rows = audit(sm);
  liteEntry(sm, 'lite-aaaa-1', { inFlight: true });
  const opts = { minIdleMs: 3 * MIN, requireSettledCodeAgent: true, reason: 'memory-pressure', now: FAR };
  assert.equal(sm.suspendSession('lite-aaaa-1', opts).error, 'codeagent-lite-turn');
  assert.equal(sm.suspendSession('lite-aaaa-1', opts).error, 'codeagent-lite-turn');
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].event, 'suspend-refused');
  assert.equal(rows[0].reason, 'memory-pressure');
  assert.equal(rows[0].lite, true);
  assert.equal(rows[0].liteTurnInFlight, true);
  assert.equal(rows[0].session, 'lite-aaa');
});

test('#139 真休眠了：记一条 suspended，写清会话号、原因、闲置分钟、Lite 当时不在跑、共享后台挂了几个会话', () => {
  const sm = new SessionManager();
  sm._terminateWithTreeSweep = () => true;
  sm._armSuspendExitWatchdog = () => null;
  const rows = audit(sm);
  liteEntry(sm, 'lite-bbbb-2');
  const entry = sm.sessions.get('lite-bbbb-2');
  entry.agentTurnFinishedAt = T0; entry.info.lastCompletedAt = T0;
  const r = sm.suspendSession('lite-bbbb-2', { reason: 'low-overhead-soft-cap', minIdleMs: 10 * MIN, now: FAR });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.event, 'suspended');
  assert.equal(row.reason, 'low-overhead-soft-cap');
  assert.ok(!('title' in row), '不记标题（取自聊天内容）');
  assert.equal(row.liteTurnInFlight, false);
  assert.equal(row.serveRefs, 2);
  assert.equal(row.servePid, 4242);
  assert.equal(row.minIdleMin, 10);
  assert.ok(row.idleMin > 60);
});

test('#139 普通终端会话被一键休眠也留痕（不是只有闲置巡检写文件）', () => {
  const sm = new SessionManager();
  sm._terminateWithTreeSweep = () => true;
  sm._armSuspendExitWatchdog = () => null;
  const rows = audit(sm);
  sm.sessions.set('pty-cccc-3', { info: { id: 'pty-cccc-3', kind: 'claude', status: 'idle', ccSessionId: 'x' }, pty: { pid: 7, kill() {} }, startedAt: T0, pendingTimers: [] });
  assert.equal(sm.suspendSession('pty-cccc-3', { reason: 'memory-release', now: FAR }).ok, true);
  assert.deepEqual(rows.map(r => [r.event, r.reason, r.lite]), [['suspended', 'memory-release', false]]);
  assert.ok(!('liteTurnInFlight' in rows[0]));
});

test('#139 Lite 共享后台：起来、空闲关、意外退出各记一行', async () => {
  const serve = require('../core/codeagent-serve');
  const hostLib = require('../core/codeagent-serve-host');
  const orig = { freePort: serve.freePort, request: serve.request, killTree: serve.killTree, portOwner: serve.portOwner, killByToken: serve.killByToken };
  Object.assign(serve, { freePort: async () => 50123, request: async () => ({ status: 200 }), killTree: async () => {}, portOwner: async () => null, killByToken: async () => [] });
  const rows = [];
  hostLib.setLifecycleLog((event, detail) => rows.push({ event, ...detail }));
  try {
    const procs = [];
    const spawnImpl = () => { const p = Object.assign(new EventEmitter(), { pid: 900 + procs.length }); procs.push(p); return p; };
    const jobQos = () => ({ assign: () => '', terminate: async () => null });
    const host = new hostLib.ServeHost({ configDir: 'D:/Temp/m43-acct', cwd: require('os').tmpdir(), spawnImpl, jobQos, idleCloseMs: 5 });
    host.retain();
    await host.ensure();
    host.on('exit', () => {});
    procs[0].emit('exit');                       // 后台自己退出（崩溃、被外部结束）
    await host.ensure();
    host.release();                              // 最后一个会话走了：空闲关
    await new Promise(r => setTimeout(r, 30));
    assert.deepEqual(rows.map(r => r.event), ['serve-started', 'serve-exit-unexpected', 'serve-started', 'serve-stopped']);
    assert.equal(rows[1].pid, 900);
    assert.equal(rows[1].refs, 1);
    assert.equal(rows[3].reason, 'idle-close');
  } finally { hostLib.setLifecycleLog(null); Object.assign(serve, orig); }
});

test('#139 审查 P2：后台终端里发起的一轮（服务端忙、不是卡片发的）自动路径不收，用户手动休眠照常', () => {
  const sm = new SessionManager();
  sm._terminateWithTreeSweep = () => true;
  sm._armSuspendExitWatchdog = () => null;
  const rows = audit(sm);
  const pty = liteEntry(sm, 'lite-dddd-4');
  pty.backgroundBusy = () => true;
  const entry = sm.sessions.get('lite-dddd-4');
  entry.agentTurnFinishedAt = T0; entry.info.lastCompletedAt = T0;
  const auto = sm.suspendSession('lite-dddd-4', { reason: 'memory-pressure', minIdleMs: 3 * MIN, requireSettledCodeAgent: true, now: FAR });
  assert.equal(auto.error, 'codeagent-background-busy', '另起错误码，日志能分清是后台忙');
  assert.deepEqual([rows[0].event, rows[0].error], ['suspend-refused', 'codeagent-background-busy']);
  assert.equal(sm.suspendSession('lite-dddd-4', { reason: 'user-suspend', now: FAR }).ok, true);
});

test('#139 审查 P2：serve 会话对象报后台忙（busyWithoutPrompt / 后台终端命令）', () => {
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const fake = { closed: false, client: { closed: false, busyWithoutPrompt: true, lastEventAt: Date.now() }, host: { running: true }, terminalCommandBusy: false };
  assert.equal(CodeAgentServeSession.prototype.backgroundBusy.call(fake), true);
  fake.client.busyWithoutPrompt = false; assert.equal(CodeAgentServeSession.prototype.backgroundBusy.call(fake), false);
  fake.terminalCommandBusy = true; assert.equal(CodeAgentServeSession.prototype.backgroundBusy.call(fake), true);
  fake.host.running = false; assert.equal(CodeAgentServeSession.prototype.backgroundBusy.call(fake), false, 'serve 已退出不算忙');
});

test('#139 审查 P2：内存 ≥90% 巡检里被「回答中不收」挡下的 Lite 也留一笔 suspend-refused', () => {
  const { createSessionAutoSuspendScheduler } = require('../main/session-auto-suspend');
  const sm = new SessionManager();
  const rows = audit(sm);
  liteEntry(sm, 'lite-eeee-5', { inFlight: true });
  const sched = createSessionAutoSuspendScheduler({ sessionManager: sm, getMemoryUsage: () => 0.96, logger: { log() {}, warn() {} }, setIntervalFn: () => null, clearIntervalFn: () => {} });
  sched.memorySweep();
  assert.deepEqual(rows.map(r => [r.event, r.reason, r.liteTurnInFlight]), [['suspend-refused', 'memory-pressure', true]]);
});

test('#139 审查 P1：断线漏掉空闲、后台忙标记卡住 → 安静超过 30 分钟不再算忙，自动回收恢复', () => {
  const { CodeAgentServeSession, BACKGROUND_BUSY_MAX_QUIET_MS } = require('../core/codeagent-serve-session');
  const t0 = Date.now();
  const fake = { closed: false, client: { closed: false, busyWithoutPrompt: true, busySetAt: t0 - 40 * MIN, lastEventAt: t0 - 31 * MIN }, host: { running: true }, terminalCommandBusy: false };
  const busy = now => CodeAgentServeSession.prototype.backgroundBusy.call(fake, now);
  assert.equal(BACKGROUND_BUSY_MAX_QUIET_MS, 30 * MIN);
  assert.equal(busy(t0), false, '卡住超过 30 分钟：不算忙');
  fake.client.lastEventAt = t0 - 5 * MIN;
  assert.equal(busy(t0), true, '5 分钟前还有事件：仍算忙');
  fake.client.lastEventAt = 0; fake.client.busySetAt = 0;
  assert.equal(busy(t0), false, '没有任何时间戳：不算忙');

  // 会话层：同一个卡住的 Lite 会话，超时后能被内存回收收走
  const sm = new SessionManager();
  sm._terminateWithTreeSweep = () => true;
  sm._armSuspendExitWatchdog = () => null;
  const pty = liteEntry(sm, 'lite-ffff-6');
  fake.client.lastEventAt = t0 - 31 * MIN;
  pty.backgroundBusy = () => CodeAgentServeSession.prototype.backgroundBusy.call(fake);
  const entry = sm.sessions.get('lite-ffff-6');
  entry.agentTurnFinishedAt = T0; entry.info.lastCompletedAt = T0;
  assert.equal(sm.suspendSession('lite-ffff-6', { reason: 'memory-pressure', minIdleMs: 3 * MIN, requireSettledCodeAgent: true, now: FAR }).ok, true);
});

test('#139 审查 P1：serve 客户端收到本会话事件刷新最后活动时刻，转忙碌（非卡片发起）时记下置位时刻，空闲复位', () => {
  const { CodeAgentServeClient } = require('../core/codeagent-serve-client');
  const c = new CodeAgentServeClient({ host: { port: 1, token: 't', noteActivity() {}, touchActivity() {} }, cwd: require('os').tmpdir() });
  c.sessionId = 'ses_1';
  c.transcriptSize = () => 0;
  c.handleEvent({ type: 'session.status', properties: { sessionID: 'ses_1', status: { type: 'busy' } } });
  assert.equal(c.busyWithoutPrompt, true);
  assert.ok(c.busySetAt > 0 && c.lastEventAt > 0);
  c.handleEvent({ type: 'session.status', properties: { sessionID: 'other', status: { type: 'idle' } } });
  assert.equal(c.busyWithoutPrompt, true, '别的会话的空闲不复位');
  c.handleEvent({ type: 'session.status', properties: { sessionID: 'ses_1', status: { type: 'idle' } } });
  assert.equal(c.busyWithoutPrompt, false);
});

test('#139 遗留 P2-2：后台终端一直开不起来（start 不返回）→ 到总时限复位「后台忙」并报人话错误，迟到的终端不再代输入', async () => {
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const session = Object.create(CodeAgentServeSession.prototype);
  EventEmitter.call(session);
  let releaseAttach;
  const writes = [];
  let detached = 0;
  Object.assign(session, {
    options: { terminalCommandMaxMs: 50 },
    closed: false, active: false, terminalCommandBusy: false, terminal: null,
    client: { closed: false, busyWithoutPrompt: false, lastEventAt: Date.now() },
    host: { running: true },
    attachTerminal: () => new Promise(resolve => { releaseAttach = resolve; }),
    detachTerminal: () => { detached++; },
  });
  const started = Date.now();
  await assert.rejects(session.runInTerminal({ name: 'init', raw: '/init', reason: '终端专有' }), error => {
    assert.equal(error.code, 'terminal-timeout');
    assert.equal(error.notSent, true);
    assert.match(error.message, /没打开.*\/init 没有执行/);
    return true;
  });
  assert.ok(Date.now() - started < 2000);
  assert.equal(session.terminalCommandBusy, false);
  assert.equal(CodeAgentServeSession.prototype.backgroundBusy.call(session), false);
  // 迟到的终端打开了：不往里写命令，新开的终端交给「没人看就收起」。
  session.terminal = { written: writes, write: data => writes.push(data) };
  session.welinkHooks = require('./fixtures/codeagent-terminal-screen').hooksFor(session);
  releaseAttach({ ok: true, reused: true });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(writes, []);
  // 复位后下一条命令能正常进来（不再报「上一条终端命令还在代输入」）。
  session.options.terminalCommandMaxMs = 5000;
  session.attachTerminal = async () => ({ ok: true, reused: true });
  const result = await session.runInTerminal({ name: 'init', raw: '/init', reason: '终端专有' });
  assert.equal(result.ok, true);
  assert.equal(writes[0], '/init');
  assert.equal(detached, 0);
});
