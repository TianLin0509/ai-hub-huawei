'use strict';
// 假 ACP 宿主与假终端。钉住：去终端 / 回卡片走通、close 失败时回滚留在卡片、撞锁重试对控制器透明、共享宿主永不进 killable。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { ChannelController } = require('../core/channel/handoff-controller');
const { ChannelLease } = require('../core/channel/channel-lease');
const { FallbackPolicy } = require('../core/channel/fallback-policy');
const adapter = require('../core/channel/adapters/dsh');
const { acquireDshCardHost, shutdownDshCardHosts } = require('../core/dsh-card-host');
const ops = require('../core/dsh-session-ops');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

class FakeAcp extends EventEmitter {
  constructor(w) { super(); this.w = w; this.incoming = new Set(); this.proc = { pid: 7100 + w.hosts }; this.closed = false; this.n = 0; }
  async start() { return { protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } } }; }
  request(method, params) {
    this.w.calls.push([method, params?.sessionId]);
    const h = this.w.handlers[method];
    if (h) return Promise.resolve().then(() => h(params));
    if (method === 'session/new') return Promise.resolve({ sessionId: 'sid-' + (++this.n) });
    return Promise.resolve({});
  }
  notify(method, params) { this.w.calls.push([method, params?.sessionId]); return Promise.resolve(); }
  respond() { return Promise.resolve(); }
  close() { if (!this.closed) { this.closed = true; this.emit('disconnect', new Error('closed')); } }
}

class FakeTui {
  constructor(w, { outcome = 'ok', sessionId } = {}) {
    Object.assign(this, { w, outcome, sessionId });
    this.pid = 9200 + w.tuis.length; this.log = `tui-${this.pid}.jsonl`;
    this.runtime = { connection: 'starting' }; this.threadId = null; this.killed = 0;
    w.tuis.push(this);
  }
  async start() {
    await wait(10);
    if (this.outcome === 'lock') throw Object.assign(new Error('写入锁还被占着'), { code: 'DSH_LOCK_BUSY' });
    this.threadId = this.sessionId; this.runtime = { connection: 'connected', state: 'idle' };
  }
  async killAndWait() { this.killed++; this.runtime = { connection: 'disconnected' }; return { exited: true, pid: this.pid }; }
}

async function setup(t, { handlers = {}, tuiPlan = [] } = {}) {
  const w = { calls: [], handlers, hosts: 0, tuis: [], tuiPlan: [...tuiPlan], killedTree: [] };
  const acquire = (scope, opts) => acquireDshCardHost(scope, { ...opts, idleCloseMs: 20, createClient: () => { w.hosts++; return new FakeAcp(w); } });
  const ctx = {
    sessionId: 's', kind: 'deepseek-acp', info: { acpSid: null }, structured: null, pty: null,
    relaunchStructured: async ({ resumeId, dsh } = {}) => adapter.createStructuredDshDriver({ scope: 'c'.repeat(24), acquire, terminalLog: dsh?.terminalLog,
      buildOptions: () => ({ id: 'hub-s', kind: 'deepseek-acp', cwd: os.tmpdir(), permissionPolicy: 'bypass', resumeId, launch: { command: 'x', env: {} }, home: os.tmpdir() }) }),
    relaunchPty: async () => new FakeTui(w, { sessionId: ctx.info.acpSid, ...(w.tuiPlan.shift() || {}) }),
    stopPty: async () => {},
    screenText: () => '', writeRaw() {}, writeKeys() {},
  };
  Object.defineProperty(ctx, 'handle', { get: () => ctx.pty || ctx.structured, enumerable: true });
  // 会话已在卡片上：建一个原生会话。
  const card = await ctx.relaunchStructured({});
  await card.start();
  ctx.structured = card; ctx.info.acpSid = card.threadId;
  const host = {
    context: () => ctx,
    async deliver() { return { ok: true, sendStatus: 'ok' }; },
    channelPids: () => ({ killablePids: [ctx.pty?.pid].filter(Boolean), sharedHostPid: ctx.structured?.host?.pid || card.host.pid, attachedPid: null }),
    setChannel() {}, persistHandoff() {}, isTurnActive: () => false, wasTurnActive: () => false,
    async interrupt() {}, holderOf: () => null, isChannelDead: () => false,
  };
  const processTree = {
    snapshot: async (pid, o) => (o?.killablePids?.includes(pid) ? [{ pid, birth: 1 }] : []),
    killFromSnapshot: async (rows, o) => { const pids = rows.map(r => r.pid).filter(p => o?.killablePids?.includes(p)); w.killedTree.push(...pids); return { ok: true, killed: pids, skipped: [], failed: [] }; },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chdsh-'));
  const c = new ChannelController({ lease: new ChannelLease(), dataDir: dir, host, registry: { adapterFor: () => adapter },
    policy: new FallbackPolicy(), processTree, logger: { warn() {} } });
  c.register('s', { kind: 'deepseek-acp', channel: 'structured', key: `dsh:h:${card.threadId}` });
  t.after(() => { shutdownDshCardHosts(); ops._resetDshSessionOps(); adapter._lastHandles.clear(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { w, c, ctx, card };
}

test('控制器驱动：卡片 → 终端（撞锁一次后成功）→ 卡片，同一原生会话，close 与 resume 各一次', async t => {
  const { w, c, ctx, card } = await setup(t, { tuiPlan: [{ outcome: 'lock' }, {}] });
  const sid = card.threadId;
  const r1 = await c.takeover('s', 'pty', { immediate: true });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(c.getState('s').channel, 'pty');
  assert.equal(ctx.pty.threadId, sid);
  assert.equal(w.tuis.length, 2);
  assert.equal(w.tuis[0].killed, 1);
  assert.deepEqual(w.calls.filter(x => x[0] === 'session/close'), [['session/close', sid]]);
  const r2 = await c.takeover('s', 'structured', { immediate: true });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(c.getState('s').channel, 'structured');
  assert.equal(ctx.structured.threadId, sid);
  assert.notEqual(ctx.structured, card);
  assert.deepEqual(w.calls.filter(x => x[0] === 'session/resume'), [['session/resume', sid]]);
  assert.equal(w.tuis[1].killed, 1, '交回时终端已结束并确认退出');
});

test('控制器驱动：close 失败 → 交接失败、留在卡片，原卡片仍绑定、可继续用', async t => {
  const { w, c, ctx, card } = await setup(t, { handlers: { 'session/close': () => { throw new Error('busy'); } } });
  const r = await c.takeover('s', 'pty', { immediate: true });
  assert.notEqual(r.ok, true);
  assert.equal(c.getState('s').channel, 'structured');
  assert.equal(w.tuis.length, 0, '没释放成功就不起终端');
  assert.equal(ctx.structured, card);
  assert.equal(card.host.members.get(card.threadId), card.client);
  assert.equal(card.runtime.connection, 'connected');
});

test('控制器驱动：强制用终端打开不结束共享宿主', async t => {
  const { w, c, ctx, card } = await setup(t);
  // 同宿主上的邻居会话让宿主保持在用（没有邻居时宿主按空闲 60 秒规则自己退出，属正常）。
  const neighbour = await ctx.relaunchStructured({});
  await neighbour.start();
  assert.equal(neighbour.host, card.host);
  const hostPid = card.host.pid;
  const r = await c.forceTerminal('s');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(c.getState('s').channel, 'pty');
  assert.ok(!w.killedTree.includes(hostPid), '共享宿主不进进程树结束名单');
  assert.equal(card.host.client.closed, false, '共享宿主进程还在');
  assert.equal(neighbour.runtime.connection, 'connected', '邻居会话不受影响');
  neighbour.kill();
});

test('强制打开按 DSH 的实际启动时限等待，普通工具的短上限不截断它', async t => {
  const { c, ctx } = await setup(t);
  c.limits.forceStartMs = 1; // 假终端要 10ms 才会绑定，模拟 30s < DSH 实际启动时间 < 150s。
  const r = await c.forceTerminal('s');
  await wait(25);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(ctx.pty.threadId, ctx.info.acpSid);
  assert.equal(c.getState('s').phase, 'active');
});

for (const force of [false, true]) test('新卡未拿会话号时保留原卡和待发内容：' + (force ? '强制打开' : '后台'), async t => {
  const { c, ctx, w, card } = await setup(t);
  const originalId = ctx.info.acpSid;
  ctx.info.acpSid = null;
  const before = c.getState('s');
  const result = await (force ? c.forceTerminal('s') : c.takeover('s', 'pty', { immediate: true }));
  assert.equal(result.ok, false);
  assert.equal(w.calls.filter(([m]) => m === 'session/close').length, 0);
  assert.equal(w.tuis.length, 0);
  assert.equal(card.runtime.connection, 'connected');
  assert.equal(c.getState('s').phase, 'active');
  assert.equal(c.getState('s').channel, 'structured');
  assert.match(result.error, /会话.*(准备|就绪|稍后)/);
  assert.equal(c.getState('s').reason, before.reason, '准备提示不残留在原卡的状态栏');
  assert.equal(c.getState('s').epoch, before.epoch, '不提前改变交接代次');
  ctx.info.acpSid = originalId;
  const next = await c.takeover('s', 'pty', { immediate: true });
  assert.equal(next.ok, true, '就绪后手动打开正常');
  assert.equal(ctx.pty.threadId, originalId);
});
