'use strict';
// 真实 DshCardSession / DshCardHost；终端用假句柄（真实 DshCliSession 的撞锁、首句保护见 unit-dsh-structured-cli）。
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const adapter = require('../core/channel/adapters/dsh');
const { DshCardHost, acquireDshCardHost, shutdownDshCardHosts } = require('../core/dsh-card-host');
const ops = require('../core/dsh-session-ops');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

class FakeAcp extends EventEmitter {
  constructor(world) { super(); this.world = world; this.calls = []; this.incoming = new Set(); this.proc = { pid: 7000 + world.hostsMade }; this.closed = false; this.n = 0; }
  async start() { return { protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } } }; }
  request(method, params) {
    this.calls.push([method, params]);
    this.world.calls.push([method, params?.sessionId]);
    const h = this.world.handlers[method];
    if (h) return Promise.resolve().then(() => h(params, this));
    if (method === 'session/new') return Promise.resolve({ sessionId: 'sid-' + (++this.n) });
    return Promise.resolve({});
  }
  notify(method, params) { this.world.calls.push([method, params?.sessionId]); return Promise.resolve(); }
  respond() { return Promise.resolve(); }
  close() { if (!this.closed) { this.closed = true; this.emit('disconnect', new Error('closed')); } }
}

class FakeTui {
  constructor(world, { outcome = 'ok', sessionId, exits = true } = {}) {
    Object.assign(this, { world, outcome, sessionId, exits });
    this.pid = 9100 + world.tuis.length;
    this.log = `tui-${this.pid}.jsonl`;
    this.runtime = { connection: 'starting' };
    this.threadId = null; this.killed = 0;
    world.tuis.push(this);
  }
  async start() {
    this.world.running++; this.world.peak = Math.max(this.world.peak, this.world.running);
    try {
      await wait(15);
      if (this.outcome === 'lock') throw Object.assign(new Error('写入锁还被占着'), { code: 'DSH_LOCK_BUSY' });
      if (this.outcome === 'exit') throw Object.assign(new Error('退出'), { code: 'DSH_EXITED', exitCode: 3 });
      this.threadId = this.sessionId; this.runtime = { connection: 'connected' };
    } finally { this.world.running--; }
  }
  async killAndWait() { this.killed++; return { exited: this.exits, pid: this.pid }; }
}

function world(t, { tuiPlan = [], handlers = {} } = {}) {
  const w = { calls: [], handlers, hostsMade: 0, tuis: [], running: 0, peak: 0, tuiPlan: [...tuiPlan], fakes: [] };
  w.acquire = (scope, opts) => acquireDshCardHost(scope, { ...opts, idleCloseMs: 20, createClient: () => { w.hostsMade++; const f = new FakeAcp(w); w.fakes.push(f); return f; } });
  t.after(() => { shutdownDshCardHosts(); ops._resetDshSessionOps(); adapter._lastHandles.clear(); });
  return w;
}

function makeCtx(w, sessionId = 'hub-1', { acpSid } = {}) {
  const ctx = {
    sessionId, kind: 'deepseek-acp', info: { acpSid: acpSid || null }, structured: null, pty: null, steps: [],
    emitStep: (name, detail) => ctx.steps.push([name, detail]),
    relaunches: [],
    relaunchStructured: async ({ resumeId, dsh } = {}) => (ctx.relaunches.push(dsh || null), adapter.createStructuredDshDriver({ scope: 'a'.repeat(24), acquire: w.acquire, terminalLog: dsh?.terminalLog,
      buildOptions: () => ({ id: sessionId, kind: 'deepseek-acp', cwd: os.tmpdir(), permissionPolicy: 'bypass', resumeId, launch: { command: 'x', env: {} }, home: os.tmpdir() }) })),
    relaunchPty: async () => { const plan = w.tuiPlan.shift() || {}; return new FakeTui(w, { sessionId: ctx.info.acpSid, ...plan }); },
    stopPty: async () => {},
  };
  return ctx;
}

async function onCard(w, ctx) {
  const handle = await ctx.relaunchStructured({});
  await handle.start();
  ctx.structured = handle;
  ctx.info.acpSid = handle.threadId;
  return handle;
}

test('合同声明：冷接、共享宿主、就绪上限 150 秒；PID 只含 TUI，不含共享宿主', () => {
  assert.equal(adapter.kind, 'dsh');
  assert.equal(adapter.hotAttach, false);
  assert.equal(adapter.sharedHost, true);
  assert.equal(adapter.terminalWritesWhenAttached, false);
  assert.ok(adapter.ptyReadyTimeoutMs >= 120000);
  assert.deepEqual(adapter.structuredPids({ structured: { pid: 7000 } }), []);
  assert.deepEqual(adapter.ptyPids({ pty: { pid: 9100, killAndWait() {} }, sharedHostPid: 7000 }), [9100]);
  assert.deepEqual(adapter.ptyPids({ pty: { pid: 7000, killAndWait() {} }, sharedHostPid: 7000 }), []);
  assert.equal(adapter.nativeId({ acpSid: 'x' }), 'x');
  assert.equal(adapter.unsupportedInStructured('/fork'), true);
  assert.equal(adapter.unsupportedInStructured('/model deepseek-v4'), true);
  assert.equal(adapter.unsupportedInStructured('/model'), false);
});

test('完整往返：严格释放 → 撞锁快速失败、结束旧 TUI 后重试成功 → 交回时宿主已空闲退出，重新取宿主 resume 同一会话', async t => {
  const w = world(t, { tuiPlan: [{ outcome: 'lock' }, { outcome: 'ok' }] });
  const ctx = makeCtx(w);
  const card = await onCard(w, ctx);
  const sid = card.threadId;
  const firstHost = card.host;
  const stopped = await adapter.stopStructured(ctx);
  assert.equal(stopped.sourceConfirmedStopped, true);
  assert.deepEqual(w.calls.filter(c => c[0] === 'session/close'), [['session/close', sid]]);
  const at = Date.now();
  const tui = await adapter.startPty(ctx, { resumeId: sid });
  assert.equal(w.tuis.length, 2);
  assert.equal(w.tuis[0].killed, 1, '撞锁的那只先结束并确认退出');
  assert.equal(tui.threadId, sid);
  assert.ok(Date.now() - at < 5000, '撞锁快速失败，不等满 150 秒');
  assert.ok(ctx.steps.some(s => s[0] === 'dsh-lock-retry'));
  await adapter.ready(ctx, 'pty');
  assert.deepEqual(adapter.ptyPids(ctx), [tui.pid]);
  // 用户在终端里待了一阵：共享宿主已空闲退出。
  await wait(60);
  assert.equal(firstHost.stopped, true);
  assert.equal((await adapter.stopPty(ctx)).sourceConfirmedStopped, true);
  assert.equal(tui.killed, 1);
  const back = await adapter.startStructured(ctx, { resumeId: sid });
  await adapter.ready(ctx, 'structured');
  assert.notEqual(back.host, firstHost, '交回时重新取宿主');
  assert.equal(ctx.relaunches.at(-1).terminalLog, tui.log, '回卡片时读回刚结束的终端日志');
  assert.equal(back.options.terminalLog, tui.log);
  assert.equal(back.threadId, sid);
  assert.deepEqual(w.calls.filter(c => c[0] === 'session/resume').map(c => c[1]), [sid]);
  // 第二次交接仍真的发 close（不复用第一次的结果）。
  await adapter.stopStructured(ctx);
  assert.equal(w.calls.filter(c => c[0] === 'session/close').length, 2);
});

test('close 失败：停结构化 reject，原绑定保持，卡片继续可用（控制器据此回滚）', async t => {
  const w = world(t, { handlers: { 'session/close': () => { throw new Error('busy'); } } });
  const ctx = makeCtx(w);
  const card = await onCard(w, ctx);
  await assert.rejects(adapter.stopStructured(ctx), { code: 'DSH_CLOSE_FAILED' });
  assert.equal(card.host.members.get(card.threadId), card.client);
  assert.equal(card.runtime.connection, 'connected');
  assert.equal(card.closed, false);
  // 控制器回滚到卡片：沿用原会话对象，不新建、不重新 resume。
  const relaunches = ctx.relaunches.length;
  assert.equal(await adapter.startStructured(ctx, { resumeId: card.threadId }), card);
  assert.equal(ctx.relaunches.length, relaunches);
  assert.equal(w.calls.filter(c => c[0] === 'session/resume').length, 0);
});

test('close 超时（结果未知）：回滚接回同一会话被拒，不重绑；迟到 ACK 到达后才能接回', async t => {
  let ack;
  const w = world(t, { handlers: { 'session/close': () => new Promise(resolve => { ack = resolve; }) } });
  const ctx = makeCtx(w);
  const card = await onCard(w, ctx);
  const sid = card.threadId;
  const closing = card.host.closeSessionStrict(sid, card.client, { timeoutMs: 20 });
  await assert.rejects(closing, { code: 'DSH_CLOSE_TIMEOUT' });
  await assert.rejects(adapter.startStructured(ctx, { resumeId: sid }), { code: 'DSH_CLOSE_PENDING' });
  await assert.rejects(adapter.startPty(ctx, { resumeId: sid }), { code: 'DSH_CLOSE_PENDING' });
  assert.equal(w.tuis.length, 0, '释放结果未知时不起 TUI');
  ack({});
  await wait(5);
  const tui = await adapter.startPty(ctx, { resumeId: sid });
  assert.equal(tui.threadId, sid);
});

test('同一会话并发打开终端：第二次立即 DSH_SESSION_BUSY；不同会话的冷启也排队，同一时刻只起一个', async t => {
  const w = world(t);
  const a = makeCtx(w, 'hub-a', { acpSid: 'sid-A' }), b = makeCtx(w, 'hub-b', { acpSid: 'sid-B' });
  const first = adapter.startPty(a, { resumeId: 'sid-A' });
  await assert.rejects(adapter.startPty(a, { resumeId: 'sid-A' }), { code: 'DSH_SESSION_BUSY' });
  const second = adapter.startPty(b, { resumeId: 'sid-B' });
  await Promise.all([first, second]);
  assert.equal(w.peak, 1);
});

test('终端接回的不是原会话：结束该 TUI，报 DSH_SESSION_MISMATCH', async t => {
  const w = world(t, { tuiPlan: [{ sessionId: 'sid-OTHER' }] });
  const ctx = makeCtx(w, 'hub-1', { acpSid: 'sid-A' });
  await assert.rejects(adapter.startPty(ctx, { resumeId: 'sid-A' }), { code: 'DSH_SESSION_MISMATCH' });
  assert.equal(w.tuis[0].killed, 1);
});

test('撞锁后旧 TUI 没能确认退出：不再重试，报 DSH_TUI_NOT_EXITED', async t => {
  const w = world(t, { tuiPlan: [{ outcome: 'lock', exits: false }] });
  const ctx = makeCtx(w, 'hub-1', { acpSid: 'sid-A' });
  await assert.rejects(adapter.startPty(ctx, { resumeId: 'sid-A' }), { code: 'DSH_TUI_NOT_EXITED' });
  assert.equal(w.tuis.length, 1);
});

test('非撞锁的启动失败不重试，原因原样交给控制器回滚', async t => {
  const w = world(t, { tuiPlan: [{ outcome: 'exit' }] });
  const ctx = makeCtx(w, 'hub-1', { acpSid: 'sid-A' });
  await assert.rejects(adapter.startPty(ctx, { resumeId: 'sid-A' }), e => e.code === 'DSH_EXITED' && e.exitCode === 3 && !e.handle);
  assert.equal(w.tuis.length, 1);
  assert.equal(w.tuis[0].killed, 1);
});

test('重连超时后才返回的错误不能覆盖新通道进度', async t => {
  const ctx = makeCtx(world(t), 'hub-1', { acpSid: 'sid-A' });
  let alive = true;
  ctx.channelToken = () => alive;
  ctx.relaunchStructured = async () => ({
    async start() { alive = false; throw new Error('请求超时'); },
    kill() {},
  });
  await assert.rejects(adapter.startStructured(ctx, { resumeId: 'sid-A' }), { code: 'SUPERSEDED' });
  assert.deepEqual(ctx.steps, []);
});

test('交接被新一次操作取代：迟到的重试自己停下', async t => {
  const w = world(t, { tuiPlan: [{ outcome: 'lock' }, { outcome: 'ok' }] });
  const ctx = makeCtx(w, 'hub-1', { acpSid: 'sid-A' });
  let alive = true;
  ctx.channelToken = () => alive;
  const pending = adapter.startPty(ctx, { resumeId: 'sid-A' });
  await wait(40);
  alive = false;
  await assert.rejects(pending, { code: 'SUPERSEDED' });
  assert.equal(w.tuis.length, 1);
});

test('强制用终端打开：结构化侧回合收不了尾时只报结果未知，永不结束共享宿主；邻居会话照常', async t => {
  const w = world(t, { handlers: { 'session/prompt': () => new Promise(() => {}) } });
  const ctx = makeCtx(w, 'hub-1');
  const card = await onCard(w, ctx);
  const neighbourCtx = makeCtx(w, 'hub-2');
  const neighbour = await onCard(w, neighbourCtx);
  assert.equal(neighbour.host, card.host, '同一个共享宿主');
  card._send('跑个长任务').catch(() => {});
  await wait(5);
  const r = await adapter.forceStop(ctx, { from: 'structured', timeoutMs: 60 });
  assert.equal(r.sourceConfirmedStopped, false);
  assert.equal(r.resultUnknown, true);
  assert.equal(card.host.client.closed, false, '共享宿主没有被结束');
  assert.ok(w.calls.some(c => c[0] === 'session/cancel'));
  assert.equal(w.calls.filter(c => c[0] === 'session/close').length, 0);
  assert.equal(neighbour.runtime.connection, 'connected');
  card.kill(); neighbour.kill();
});

test('待发箱核对：游标之后的用户原话从卡片历史与终端记录读出；读不到任何一侧时 complete=false', async t => {
  const w = world(t);
  const ctx = makeCtx(w);
  const card = await onCard(w, ctx);
  const empty = await adapter.transcriptTail({ sessionId: 'nobody', info: {} }, {});
  assert.equal(empty.complete, false);
  assert.equal(empty.danglingTool, null);
  const cursor = await adapter.transcriptCursor(ctx);
  await wait(2);
  w.handlers['session/prompt'] = () => ({ stopReason: 'end_turn' });
  await card._send('卡片里说的话');
  await wait(5);
  ctx.pty = { killAndWait() {}, records: [{ userMessageId: 'u1', text: '终端里说的话', createdAt: Date.now(), submissionId: null }] };
  const tail = await adapter.transcriptTail(ctx, { cursor });
  assert.equal(tail.complete, true);
  assert.deepEqual(tail.messages.map(m => m.text).sort(), ['卡片里说的话', '终端里说的话'].sort());
  assert.equal(tail.danglingTool, null);
  card.kill();
});

test('结构化会话工厂：每次新建都重新取结构化专用宿主池，与旧卡片试点的宿主分开', async t => {
  const scopes = [];
  const acquire = (scope, opts) => { scopes.push([scope, opts.tagFor(0)]); const h = new DshCardHost({ scope, index: 0, tag: opts.tagFor(0), createClient: () => new FakeAcp({ calls: [], handlers: {}, hostsMade: 0 }) }); h.retain(); return h; };
  let extra;
  const s = adapter.createStructuredDshDriver({ scope: 'b'.repeat(24), dataDir: os.tmpdir(), acquire,
    buildOptions: o => { extra = o; return { id: 'h', kind: 'deepseek-acp', cwd: os.tmpdir(), launch: { command: 'x', env: { AI_HUB_DSH_STREAM_LOG: o.dshStreamTap } }, home: os.tmpdir() }; } });
  assert.equal(scopes[0][0], 'structured:' + 'b'.repeat(24));
  assert.equal(scopes[0][1], 'dshcard-' + 'b'.repeat(24) + '-s0');
  assert.equal(extra.dshCardAcp, true);
  assert.equal(extra.dshCardScope, 'b'.repeat(24));
  assert.match(extra.dshStreamTap, /stream-dshcard-b+-s0\.jsonl$/);
  assert.equal(s.managedByChannel, true);
  assert.equal(s.host.streamLog, extra.dshStreamTap);
  s.host.stop();
});

test('终端绑定前退出，回卡片不能拿空日志覆盖上一次终端记录', async t => {
  const w = world(t, { tuiPlan: [{ outcome: 'exit' }] });
  const ctx = makeCtx(w, 'log-test', { acpSid: 'original' });
  ctx.info.dshTerminalLog = 'previous-bound.jsonl';
  await assert.rejects(adapter.startPty(ctx), { code: 'DSH_EXITED' });
  const back = await adapter.startStructured(ctx);
  assert.equal(back.threadId, 'original');
  assert.equal(ctx.relaunches.at(-1)?.terminalLog || ctx.info.dshTerminalLog, 'previous-bound.jsonl');
});

for (const side of ['pty', 'structured']) test('换代后才启动成功的句柄必须收回：' + side, async t => {
  const w = world(t);
  const ctx = makeCtx(w, 'late', { acpSid: 'original' });
  let current = true, killed = 0, stoppedReplacement = 0;
  ctx.stopPty = () => { stoppedReplacement++; };
  ctx.channelToken = () => current;
  const stale = {
    threadId: 'original',
    async start() { current = false; ctx.pty = { pid: 20002 }; },
    async killAndWait() { killed++; return { exited: true }; },
    kill() { killed++; },
  };
  ctx.relaunchPty = ctx.relaunchStructured = async () => stale;
  await assert.rejects(side === 'pty' ? adapter.startPty(ctx) : adapter.startStructured(ctx), { code: 'SUPERSEDED' });
  assert.equal(killed, 1);
  assert.equal(stoppedReplacement, 0);
  assert.ok(!ctx.steps.some(([name]) => name.endsWith('retry')));
});
