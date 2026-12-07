'use strict';
// CodeAgent Lite 在途回合在所有收会话的路径里都算忙（2026-12-04 P0：长任务跑到一半被收走、点进去又在重启）。
// 只收已答完且确实闲置的 Lite 会话；休眠、改回终端不替用户发「关闭前中断」。
const test = require('node:test');
const assert = require('node:assert/strict');
const { SessionManager } = require('../core/session-manager');

const MIN = 60 * 1000;
const T0 = Date.now() - 24 * 60 * MIN;
const FAR = Date.now() + 24 * 60 * MIN;

function liteEntry(sm, id, { inFlight = true, runtime = { state: 'completed', connection: 'connected' } } = {}) {
  let kills = 0;
  const pty = { pid: 0, inFlight, turnInFlight() { return this.inFlight; }, kill() { kills += 1; } };
  const info = { id, kind: 'codeagent', status: 'idle', runtimeBackend: 'acp', codeagentRunMode: 'serve',
    acpSid: 'ses_' + id, ccSessionId: 'ses_' + id, nativeRuntime: runtime };
  sm.sessions.set(id, { info, pty, startedAt: T0, pendingTimers: [] });
  return { pty, info, kills: () => kills };
}

// 各收会话路径的参数（与 main/session-auto-suspend、low-overhead-controller、memory-pressure-watch、session-handlers 一致的关键项）。
const PATHS = {
  '闲置巡检': { minIdleMs: 30 * MIN, requireSettledCodeAgent: true, excludePinned: true, excludeFocused: true, reason: 'idle-timeout' },
  '内存分档': { minIdleMs: 3 * MIN, requireSettledCodeAgent: true, excludePinned: true, excludeFocused: true, excludeMeeting: true, excludeNeedsInput: true },
  '档位自救': { minIdleMs: 3 * MIN, requireSettledCodeAgent: true, excludeServe: true, excludePinned: true, excludeFocused: true },
  '低开销上限': { minIdleMs: 10 * MIN, requireSettledCodeAgent: true, reason: 'low-overhead-soft-cap' },
  '一键释放内存': { reason: 'memory-release', excludeFocused: true },
  '手动休眠': { reason: 'manual' },
  '改回终端': { serveFallback: true, reason: 'serve-fallback' },
};

for (const [name, options] of Object.entries(PATHS)) {
  test(`Lite 在途回合：${name} 不收（即使运行状态已过时显示为空闲）`, () => {
    const sm = new SessionManager();
    const e = liteEntry(sm, 'lite-a');
    const r = sm.suspendSession('lite-a', { ...options, now: FAR });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.error, 'codeagent-lite-turn');
    assert.equal(e.kills(), 0, '进程没被动');
    assert.equal(sm.sessions.get('lite-a').info.status, 'idle', '没进入「正在休眠」');
  });
}

test('serve 已退出（会话对象报不在跑）：改回终端照常放行，不被在途判据卡死', () => {
  const sm = new SessionManager();
  liteEntry(sm, 'lite-b', { inFlight: false, runtime: { state: 'running', connection: 'connected' } });
  const v = sm._evaluateSuspendEligibility('lite-b', { serveFallback: true, now: FAR });
  assert.equal(v.ok, true, JSON.stringify(v));
});

test('Lite 回合「跑 → 停」记下完成时刻：已答完且闲置满时长的才可被自动休眠', () => {
  const sm = new SessionManager();
  const e = liteEntry(sm, 'lite-c', { inFlight: false });
  const entry = sm.sessions.get('lite-c');
  const idle = { ...PATHS['闲置巡检'], now: FAR };
  // 从没见过一轮跑完（以前 Lite 恒为这个状态）：不收
  assert.equal(sm._evaluateSuspendEligibility('lite-c', idle).error, 'codeagent-not-settled');
  // 没先见到「跑」的停：不记
  assert.equal(sm._noteServeTurnState(entry, { state: 'completed' }), false);
  assert.ok(!(entry.agentTurnFinishedAt > 0));
  // 跑 → 完成：记下完成时刻
  sm._noteServeTurnState(entry, { state: 'running' });
  const done = Date.now() - 60 * MIN;
  assert.equal(sm._noteServeTurnState(entry, { state: 'completed', connection: 'connected', completedAt: done }), true);
  assert.equal(entry.agentTurnFinishedAt, done);
  e.info.lastCompletedAt = done;
  const ok = sm._evaluateSuspendEligibility('lite-c', idle);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  // 刚答完不久：闲置不满时长，不收
  const fresh = sm._evaluateSuspendEligibility('lite-c', { ...idle, now: done + 5 * MIN });
  assert.equal(fresh.error, 'recently-active');
  // 新一轮又跑起来：即使会话对象尚未报在途，运行状态是 running 也不收
  sm._noteServeTurnState(entry, { state: 'running' });
  e.info.status = 'running';
  assert.equal(sm._evaluateSuspendEligibility('lite-c', idle).ok, false);
});

test('休眠 Lite 会话：标记为 Hub 收会话（不替用户发关闭前中断）；普通关闭不标', () => {
  const sm = new SessionManager();
  sm._terminateWithTreeSweep = (id, session) => { session.pty.kill(); };
  sm._armSuspendExitWatchdog = () => {};
  const e = liteEntry(sm, 'lite-d', { inFlight: false });
  sm.sessions.get('lite-d').agentTurnFinishedAt = T0 + MIN;
  const r = sm.suspendSession('lite-d', { reason: 'manual', now: FAR });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(e.pty.closeReason, 'suspend');
  assert.equal(e.kills(), 1);
});

// ---------- 负责人调整：闲置 Lite 只在内存真紧时可收；闲置巡检与低开销保活上限不收 Lite，手动休眠照常 ----------
function idleLiteManager(ids) {
  const sm = new SessionManager();
  sm._terminateWithTreeSweep = (id, session) => { session.pty.kill(); };
  sm._armSuspendExitWatchdog = () => {};
  const entries = {};
  for (const id of ids) {
    entries[id] = liteEntry(sm, id, { inFlight: false });
    const entry = sm.sessions.get(id);
    entry.agentTurnFinishedAt = T0 + MIN;           // 早就答完
    entry.info.lastCompletedAt = T0 + MIN;
  }
  return { sm, entries };
}
const quiet = { log() {}, warn() {} };

test('闲置巡检：已答完闲置很久的 Lite 也不收（预演同口径）', () => {
  const { createSessionAutoSuspendScheduler } = require('../main/session-auto-suspend');
  const { sm, entries } = idleLiteManager(['lite-1', 'lite-2']);
  const s = createSessionAutoSuspendScheduler({ sessionManager: sm, getMemoryUsage: () => 0.5, logger: quiet });
  const preview = s.preview();
  for (const item of preview.items.filter(i => i.sessionId.startsWith('lite-'))) assert.equal(item.reason || item.error, 'codeagent-lite', JSON.stringify(item));
  const r = s.sweep();
  assert.equal((r.requested || []).length, 0, JSON.stringify(r));
  assert.equal(entries['lite-1'].kills() + entries['lite-2'].kills(), 0);
});

test('低开销保活上限：Lite 不占名额也不被收', () => {
  const { createLowOverheadController } = require('../main/low-overhead-controller');
  const { sm, entries } = idleLiteManager(['lite-1', 'lite-2', 'lite-3']);
  const ctrl = createLowOverheadController({ getMode: () => ({ on: true, keepAlive: 1 }), sessionManager: sm, logger: quiet,
    setIntervalFn: () => ({}), clearIntervalFn: () => {} });
  const r = ctrl.softCapSweep();
  assert.equal((r.requested || []).length, 0, JSON.stringify(r.plan || r));
  assert.equal(entries['lite-1'].kills() + entries['lite-2'].kills() + entries['lite-3'].kills(), 0);
});

test('内存真紧（≥ 90%）：已答完闲置的 Lite 可以收；在途的照样不收', () => {
  const { createSessionAutoSuspendScheduler } = require('../main/session-auto-suspend');
  const { sm, entries } = idleLiteManager(['lite-idle', 'lite-busy']);
  entries['lite-busy'].pty.inFlight = true;
  const s = createSessionAutoSuspendScheduler({ sessionManager: sm, getMemoryUsage: () => 0.96, logger: quiet });
  const r = s.memorySweep();
  assert.deepEqual((r.requested || []).map(x => x.sessionId), ['lite-idle'], JSON.stringify(r));
  assert.equal(entries['lite-busy'].kills(), 0);
});

test('手动休眠：已答完的 Lite 照常可休眠', () => {
  const { sm, entries } = idleLiteManager(['lite-m']);
  assert.equal(sm.suspendSession('lite-m', { reason: 'user-suspend' }).ok, true);
  assert.equal(entries['lite-m'].kills(), 1);
});

// ---------- 审查 r2（2 P1 + 3 P2） ----------
test('审查 P1-1：保活上限里 Lite 不占名额，唯一的终端会话不被挤走；预演 settled 认 Lite 在途', () => {
  const { createLowOverheadController } = require('../main/low-overhead-controller');
  const { sm, entries } = idleLiteManager(['lite-new']);
  sm.sessions.get('lite-new').info.lastCompletedAt = Date.now() - 20 * MIN;   // Lite 比终端会话新
  sm.sessions.get('lite-new').agentTurnFinishedAt = Date.now() - 20 * MIN;
  let ptyKills = 0;
  sm.sessions.set('pty-old', { info: { id: 'pty-old', kind: 'claude', status: 'idle', ccSessionId: 'cc-old', lastCompletedAt: T0 },
    pty: { pid: 0, kill() { ptyKills += 1; } }, startedAt: T0, pendingTimers: [] });
  const ctrl = createLowOverheadController({ getMode: () => ({ on: true, keepAlive: 1 }), sessionManager: sm, logger: quiet,
    setIntervalFn: () => ({}), clearIntervalFn: () => {} });
  const r = ctrl.softCapSweep();
  assert.equal((r.requested || []).length, 0, JSON.stringify(r.plan));
  assert.equal(ptyKills, 0, '保活名额留给终端会话');
  assert.equal(entries['lite-new'].kills(), 0);
  assert.ok(r.plan.exempt.some(e => e.sessionId === 'lite-new' && e.why === 'codeagent-lite'), JSON.stringify(r.plan.exempt));
  // 预演：在途 Lite 不算 settled
  entries['lite-new'].pty.inFlight = true;
  const item = sm.previewIdleSuspend({ idleMs: MIN, now: FAR }).items.find(i => i.sessionId === 'lite-new');
  assert.equal(item.settled, false);
});

function stuckLite(sm, id, stuck) {
  const e = liteEntry(sm, id, { runtime: { state: 'running', connection: stuck ? 'disconnected' : 'connected' } });
  e.pty.turnStuck = () => stuck;
  return e;
}
test('审查 P1-2：结果不明 / 断线时，用户关闭、休眠、重启、改回终端放行；自动路径照样拒', () => {
  for (const reason of ['user-suspend', 'user-close', 'restart']) {
    const sm = new SessionManager();
    stuckLite(sm, 's', true);
    const v = sm._evaluateSuspendEligibility('s', { reason, now: FAR });
    assert.equal(v.ok, true, reason + ' ' + JSON.stringify(v));
  }
  const smF = new SessionManager();
  stuckLite(smF, 's', true);
  assert.equal(smF._evaluateSuspendEligibility('s', { serveFallback: true, reason: 'serve-fallback', now: FAR }).ok, true);
  for (const [name, options] of Object.entries(PATHS)) {
    if (name === '改回终端') continue;
    const sm = new SessionManager();
    stuckLite(sm, 's', true);
    assert.equal(sm._evaluateSuspendEligibility('s', { ...options, now: FAR }).ok, false, name);
  }
  // 健康地在跑：用户休眠也不收（先停再收）
  const sm2 = new SessionManager();
  stuckLite(sm2, 's', false);
  assert.equal(sm2._evaluateSuspendEligibility('s', { reason: 'user-suspend', now: FAR }).error, 'codeagent-lite-turn');
});

test('审查 P2-1：85–89% 分档也不收 Lite，≥ 90% 才收', () => {
  const { createSessionAutoSuspendScheduler } = require('../main/session-auto-suspend');
  for (const [usage, expectExcluded] of [[0.87, true], [0.96, undefined]]) {
    const calls = [];
    const mgr = { suspendIdleSessions: () => ({ ok: true }),
      previewIdleSuspend(o) { calls.push(['preview', o.excludeServe]); return { items: [{ sessionId: 'x', eligible: true, settled: true, idleMs: 99 * MIN, lastActivityAt: 1 }] }; },
      suspendSession(id, o) { calls.push(['suspend', o.excludeServe]); return { ok: true }; } };
    createSessionAutoSuspendScheduler({ sessionManager: mgr, getMemoryUsage: () => usage, logger: quiet }).memorySweep();
    assert.deepEqual(calls, [['preview', expectExcluded], ['suspend', expectExcluded]], String(usage));
  }
});

test('审查 P2-2：断线 / 结果不明时的「停」不记完成时刻，之后真收尾再记', () => {
  const sm = new SessionManager();
  liteEntry(sm, 'n', { inFlight: false });
  const entry = sm.sessions.get('n');
  sm._noteServeTurnState(entry, { state: 'running', connection: 'connected' });
  assert.equal(sm._noteServeTurnState(entry, { state: 'idle', connection: 'disconnected' }), false);
  assert.equal(sm._noteServeTurnState(entry, { state: 'completed', connection: 'connected', submission: { status: 'unknown' } }), false);
  assert.ok(!(entry.agentTurnFinishedAt > 0));
  assert.equal(sm._noteServeTurnState(entry, { state: 'completed', connection: 'connected', completedAt: 1234 }), true);
  assert.equal(entry.agentTurnFinishedAt, 1234);
});

test('审查 P2-3：休眠失败清掉 closeReason；用户点 × 关闭不标（照常中断）；改道超时清标记', async () => {
  const sm = new SessionManager();
  sm._terminateWithTreeSweep = () => { throw new Error('boom'); };
  const e = liteEntry(sm, 'f', { inFlight: false });
  sm.sessions.get('f').agentTurnFinishedAt = T0 + MIN;
  assert.equal(sm.suspendSession('f', { reason: 'user-suspend', now: FAR }).ok, false);
  assert.equal(e.pty.closeReason, null);
  const sm2 = new SessionManager();
  sm2._terminateWithTreeSweep = (id, s) => s.pty.kill();
  sm2._armSuspendExitWatchdog = () => {};
  const e2 = liteEntry(sm2, 'c', { inFlight: false });
  assert.equal(sm2.suspendSession('c', { reason: 'user-close', now: FAR }).ok, true);
  assert.notEqual(e2.pty.closeReason, 'suspend');
  const sm3 = new SessionManager();
  sm3._terminateWithTreeSweep = () => {};
  sm3._serveFallbackTransit = new Map([['r', null]]);
  const e3 = liteEntry(sm3, 'r', { inFlight: false });
  await assert.rejects(sm3.replaceServeWithPty('r', 'codeagent', {}, { timeoutMs: 50 }), /迟迟未退出/);
  assert.equal(e3.pty.closeReason, null);
});

test('卡片成员（每人一个专用 serve）不按共享 serve 排除：闲置时可单独休眠腾内存；普通 Lite 照旧排除', () => {
  const { sm } = idleLiteManager(['lite-a', 'card-m']);
  sm.sessions.get('card-m').info.codeagentMemberCard = true;
  assert.equal(sm._evaluateSuspendEligibility('lite-a', { excludeServe: true, now: FAR }).error, 'codeagent-lite');
  const r = sm._evaluateSuspendEligibility('card-m', { excludeServe: true, now: FAR });
  assert.notEqual(r.error, 'codeagent-lite', JSON.stringify(r));
});
