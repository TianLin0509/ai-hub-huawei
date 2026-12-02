'use strict';
// 窄复审（第 2 轮）返工的反向用例：每条一个（或一组）在修之前会失败的用例，用例名带复审条目号。
// 全部跑在内存假适配器 / 假进程表上，不起真进程。
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, until, sleep } = require('./fixtures/channel-fake-adapters');
const { snapshot, killFromSnapshot, descendantsOf } = require('../core/channel/process-tree');

function gate() { let open; const p = new Promise(r => { open = r; }); return { p, open }; }

// ── 1. 进程树：根已退出时只认快照记录过的身份 ────────────────────────────────

test('[复审1 P0] 根退出、PID 被复用者也退出后：复用者留下的孩子不归原会话', async () => {
  // 根 81（出生 100）已退出；PID 81 曾被别的进程复用（出生 200），它起了 86（出生 210）后自己也退出了。
  // 86 的父 PID 仍是 81、出生也晚于原根——旧实现只凭这两点就把它授权给原会话。
  const rows = [{ pid: 82, ppid: 81, birth: 110 }, { pid: 86, ppid: 81, birth: 210 }, { pid: 87, ppid: 86, birth: 220 }];
  const opts = { killablePids: [{ pid: 81, birth: 100 }], listProcesses: async () => rows, now: () => 1000 };
  const recorded = [{ pid: 81, birth: 100, root: 81 }, { pid: 82, birth: 110, root: 81 }];
  const snap = await snapshot(81, { ...opts, known: recorded });
  assert.deepEqual(snap.map(r => r.pid), [82], '只认快照里记录过的 82');
  const found = await descendantsOf(recorded, opts);
  assert.deepEqual(found.map(r => r.pid), [82]);
  const killed = [];
  await killFromSnapshot(recorded, { killablePids: [81], rootPid: 81, listProcesses: async () => rows,
    readBirth: pid => ({ 82: 110, 86: 210, 87: 220 })[pid] ?? null, killPid: pid => { killed.push(pid); return true; } });
  assert.ok(!killed.includes(86) && !killed.includes(87), '复用者的子孙一个都不结束：' + killed);
  assert.deepEqual(killed, [82]);
});

test('[复审1 对照] 根还活着：只沿已验证存活的祖先链往下授权', async () => {
  // 83 的父进程 82 已退出（不在进程表里）：即使 83 出生晚于根，也不经根授权。
  const rows = [{ pid: 81, ppid: 1, birth: 100 }, { pid: 83, ppid: 82, birth: 120 }, { pid: 84, ppid: 81, birth: 130 }];
  const snap = await snapshot(81, { killablePids: [{ pid: 81, birth: 100 }], listProcesses: async () => rows, now: () => 1000 });
  assert.deepEqual(snap.map(r => r.pid), [81, 84]);
});

test('[复审2 P1] descendantsOf 的结果直接交给 killFromSnapshot 能结束（保留 root 字段）', async () => {
  const rows = [{ pid: 92, ppid: 91, birth: 110 }, { pid: 93, ppid: 92, birth: 120 }];
  const recorded = [{ pid: 91, birth: 100 }, { pid: 92, birth: 110, root: 91 }];
  const opts = { killablePids: [91], listProcesses: async () => rows };
  const found = await descendantsOf(recorded, opts);
  assert.ok(found.every(r => r.root === 91), JSON.stringify(found));
  const killed = [];
  const r = await killFromSnapshot(found, { killablePids: [91], readBirth: pid => ({ 92: 110, 93: 120 })[pid], killPid: pid => { killed.push(pid); return true; } });
  assert.deepEqual(killed.sort(), [92, 93], JSON.stringify(r));
});

// ── 3. 重连被强制出口取代 ──────────────────────────────────────────────────

test('[复审3 P1] 重连缺省「停 + 起」等停期间被强制出口取代：不再拉起结构化，不改写强制出口的状态', async () => {
  const h = harness('claude');
  h.c.policy.onStructuredFailure = () => ({ action: 'reconnect', attempt: 1 });
  h.adapter.reconnectStructured = undefined; // 走缺省「停 + 起」
  const g = gate();
  const stop = h.adapter.stopStructured;
  let first = true;
  h.adapter.stopStructured = async (...a) => { if (first) { first = false; await g.p; } return stop(...a); };
  const exit = h.c.onStructuredExit('s', { reason: '断了', dead: true });
  await until(() => !first);
  const forcing = h.c.forceTerminal('s');
  const fr = await forcing;
  assert.equal(fr.ok, true, JSON.stringify(fr));
  g.open();
  await exit;
  assert.ok(!h.w.starts.some(x => x[0] === 'structured'), '被取代后不得再起结构化：' + JSON.stringify(h.w.starts));
  assert.equal(h.c.getState('s').channel, 'pty');
  assert.equal(h.c.getState('s').phase, 'active');
});

test('[复审3 P1] 重连超时停半起进程期间被强制出口取代：醒来不写 active、不清强制出口的交接标记', async () => {
  const h = harness('claude');
  h.c.policy.onStructuredFailure = () => ({ action: 'reconnect', attempt: 1 });
  h.adapter.structuredReadyTimeoutMs = 80;
  h.adapter.reconnectStructured = async () => ({ sourceConfirmedStopped: true });
  h.adapter.ready = async (_ctx, ch) => { if (ch === 'structured') await new Promise(() => {}); };
  const g = gate(), ptyGate = gate();
  let stopping = false;
  h.adapter.stopStructured = async () => { stopping = true; await g.p; return { sourceConfirmedStopped: true }; };
  const exit = h.c.onStructuredExit('s', { reason: '断了', dead: true });
  await until(() => stopping);
  // 强制出口：停来源直接确认，起终端卡住——此刻它正处在交接中。
  h.adapter.forceStop = async () => ({ sourceConfirmedStopped: true });
  const startPty = h.adapter.startPty;
  h.adapter.startPty = async (...a) => { await ptyGate.p; return startPty(...a); };
  const forcing = h.c.forceTerminal('s');
  await until(() => h.w.lastHandoffMark?.to === 'pty');
  g.open();
  await exit;
  assert.equal(h.c.getState('s').phase, 'handing-off', '重连的收尾不得把进行中的强制出口改成 active');
  assert.equal(h.w.lastHandoffMark?.to, 'pty', '强制出口的交接标记不得被清掉');
  ptyGate.open();
  const fr = await forcing;
  assert.equal(fr.ok, true, JSON.stringify(fr));
  assert.equal(h.c.getState('s').channel, 'pty');
});

// ── 4. serverSerialized 挂接态下 serve 退出 ─────────────────────────────────

test('[复审4 P1] serve 串行挂接态下 serve 退出：卡片的话不死等，摘下 TUI、重连 serve 后送达 1 次', async () => {
  const h = harness('codeagent');
  const a = await h.c.takeover('s', 'pty');
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(h.c.getState('s').channel, 'pty-attached');
  h.w.alive = false; // serve 崩了
  const r = await h.c.submit('s', '挂接时卡片发的一句', 'user');
  assert.equal(r.ok, true, JSON.stringify(r));
  await until(() => h.w.structuredSubmits.some(x => x.text === '挂接时卡片发的一句'), 3000);
  assert.equal(h.w.structuredSubmits.filter(x => x.text === '挂接时卡片发的一句').length, 1, '只送达 1 次');
  assert.ok(h.w.starts.some(x => x[0] === 'reconnect'), '重连了 serve');
  await h.c._serial('s', () => null);
  assert.equal(h.c.getState('s').channel, 'structured', '挂在旧 serve 上的 TUI 已摘下，回到结构化');
  assert.equal(h.c.getState('s').phase, 'active');
});

test('[复审4 P1] serve 串行挂接态下宿主报告 serve 退出：不被忽略，触发重连', async () => {
  const h = harness('codeagent');
  await h.c.takeover('s', 'pty');
  h.w.alive = false;
  const r = await h.c.onStructuredExit('s', { reason: 'serve 退出', dead: true });
  assert.notEqual(r.ignored, true, JSON.stringify(r));
  assert.ok(h.w.starts.some(x => x[0] === 'reconnect'));
});

// ── 5. serverSerialized 挂接失败不退冷接 ────────────────────────────────────

test('[复审5 P1] serve 串行挂接失败（空闲）：保留 serve、不停结构化、不换写权，提示可重试；重试能挂上', async () => {
  const h = harness('codeagent');
  const fence = h.c.getState('s').fence;
  h.w.fail.startPty = 1;
  const r = await h.c.takeover('s', 'pty');
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.retryable, true, '提示可重试');
  assert.equal(h.c.getState('s').channel, 'structured');
  assert.equal(h.c.getState('s').fence, fence, '写权不换代');
  assert.ok(!h.w.stops.includes('structured'), '不停 serve 上的会话');
  assert.ok(!h.w.starts.some(x => x[0] === 'pty'), '不起独立终端（不退冷接）');
  const again = await h.c.takeover('s', 'pty');
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(h.c.getState('s').channel, 'pty-attached');
});

// ── 6. _takeover 内的探测有上限、退冷接前复核 ───────────────────────────────

test('[复审6 P2] 非串行家族热接失败后探测回合状态卡住：有上限，按忙处理，不退冷接，锁释放', { timeout: 5000 }, async () => {
  const h = harness('codeagent', { w: { terminalWrites: true }, limits: { probeMs: 80 } });
  h.w.fail.startPty = 1;
  h.adapter.remoteTurnActive = () => new Promise(() => {});
  const r = await h.c.takeover('s', 'pty');
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.hotAttachFailed, true, '按忙：给两个选择');
  assert.ok(!h.w.stops.includes('structured'), '不退冷接');
  await h.c._serial('s', () => null);
  assert.equal(h.c.isBusy('s'), false);
});

test('[复审6 P2] 非串行家族热接失败、探测期间开始重启：不再退冷接停来源', async () => {
  const h = harness('codeagent', { w: { terminalWrites: true } });
  h.w.fail.startPty = 1;
  // 宿主在探测期间开始了一次重启（换号 / 改道）。
  h.adapter.remoteTurnActive = async () => { h.c.states.get('s').restarting = { reason: '换号', at: Date.now() }; return false; };
  const r = await h.c.takeover('s', 'pty');
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.ok(!h.w.stops.includes('structured'), '重启中不停来源');
  assert.ok(!h.w.starts.some(x => x[0] === 'pty'));
});

test('[复审6 P2] 冷接冲刷期间被强制出口取代：不清强制出口的交接标记、不改状态', async () => {
  const h = harness('claude');
  // 先让待发箱里有一句，冷接落定后冲刷它；冲刷投递时卡住，期间强制出口接手。
  const g = gate(), ptyGate = gate();
  let flushing = false;
  await h.c.submit('s', '排队的一句', 'user', { queueOnly: true }).catch(() => {});
  h.c.states.get('s').outbox.add('冷接后放行的一句', 'user');
  const deliver = h.host.deliver;
  h.host.deliver = async (...a) => { if (a[1] === '冷接后放行的一句' && !flushing) { flushing = true; await g.p; } return deliver(...a); };
  const cold = h.c.takeover('s', 'pty', { when: 'now' });
  await until(() => flushing);
  h.adapter.forceStop = async () => ({ sourceConfirmedStopped: true });
  const startPty = h.adapter.startPty;
  h.adapter.startPty = async (...a) => { await ptyGate.p; return startPty(...a); };
  const forcing = h.c.forceTerminal('s');
  await until(() => h.w.lastHandoffMark?.force === true);
  g.open();
  const r = await cold;
  assert.equal(r.superseded, true, JSON.stringify(r));
  assert.equal(h.w.lastHandoffMark?.force, true, '强制出口的交接标记不得被冷接收尾清掉');
  ptyGate.open();
  assert.equal((await forcing).ok, true);
});

// ── 7. 交接标记写不进去 ─────────────────────────────────────────────────────

for (const [label, run] of [['冷接', h => h.c.takeover('s', 'pty', { when: 'now' })], ['强制出口', h => h.c.forceTerminal('s')]]) {
  test(`[复审7 P1] ${label}时交接标记写盘 EPERM：进 fencePersistFailed 拒写，不起终端、不放行待发的话`, async () => {
    const h = harness('claude');
    h.c.states.get('s').outbox.add('排队的一句', 'user');
    h.host.persistHandoff = mark => { if (mark) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); };
    const r = await run(h);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.fencePersistFailed, true, JSON.stringify(r));
    assert.equal(h.c.getState('s').phase, 'fencePersistFailed');
    assert.ok(!h.w.starts.some(x => x[0] === 'pty'), '不得起终端');
    assert.equal(h.w.ptyWrites.length + h.w.structuredSubmits.length, 0, '不得放行待发的话');
    const s = await h.c.submit('s', '新的一句', 'user');
    assert.equal(s.ok, false, '拒写：' + JSON.stringify(s));
  });
}

// ── 8. killablePids 必须带登记出生时间 ─────────────────────────────────────

test('[复审8 P1] 宿主只给裸 PID（没有登记出生时间）：不授权，不拍快照、不按树结束', async () => {
  const h = harness('claude', { w: { bareKillable: true } });
  await h.c.forceTerminal('s');
  assert.deepEqual(h.w.snapshots, [], '裸 PID 不当授权根：' + JSON.stringify(h.w.treeOptions));
  assert.ok(!h.w.killed.some(pid => pid > 100000), '不按树结束子孙：' + h.w.killed);
  for (const o of h.w.treeOptions.filter(Boolean)) assert.ok(o.killablePids.every(x => x && typeof x === 'object' && x.birth > 0), JSON.stringify(o));
});

test('[复审8 对照] 宿主给 {pid, birth}：照常按身份拍快照并结束', async () => {
  const h = harness('claude');
  await h.c.forceTerminal('s');
  assert.ok(h.w.snapshots.length > 0);
  assert.ok(h.w.treeOptions.filter(Boolean).every(o => o.killablePids.every(x => typeof x === 'object' && x.birth === 1)));
});

// ── 9. 先落盘「已发出」再投递 ───────────────────────────────────────────────

function failWrites(h, which) {
  const ob = h.c.states.get('s').outbox;
  const write = ob._write.bind(ob);
  let n = 0;
  ob._write = entries => { n += 1; if (which(n)) throw Object.assign(new Error('EPERM: disk'), { code: 'EPERM' }); return write(entries); };
  return () => { ob._write = write; };
}

test('[复审9 P1] 直接发送时待发箱写盘失败：不投递、不留条目，恢复后的冲刷也不会再发', async () => {
  const h = harness('claude');
  const restore = failWrites(h, n => n === 1);
  const r = await h.c.submit('s', '写盘失败的一句', 'user');
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.notSent, true);
  restore();
  assert.equal(h.c.states.get('s').outbox.list().length, 0);
  await h.c.takeover('s', 'pty', { when: 'now' });
  assert.equal(h.w.structuredSubmits.length + h.w.ptyWrites.length, 0, '恢复后的冲刷不得把它发出去');
});

test('[复审9 P1] 建条目成功、第二次写盘失败：投递只发生 1 次，调用方拿到真实结果，之后冲刷不重发', async () => {
  const h = harness('claude');
  const restore = failWrites(h, n => n === 2);
  const r = await h.c.submit('s', '第二次写盘失败的一句', 'user');
  assert.equal(r.ok, true, '已经发出去了：' + JSON.stringify(r));
  restore();
  await h.c.takeover('s', 'pty', { when: 'now' });
  const n = [...h.w.structuredSubmits, ...h.w.ptyWrites].filter(x => x.text === '第二次写盘失败的一句').length;
  assert.equal(n, 1, '总共只发 1 次');
});

test('[复审9 对照] 冲刷认领时写盘失败：这条不投递、留在待发，磁盘恢复后放行 1 次', async () => {
  const h = harness('claude');
  h.c.states.get('s').outbox.add('排队的一句', 'user');
  const restore = failWrites(h, () => true);
  await h.c._serial('s', () => h.c._flush(h.c.states.get('s'), { sourceExited: false })).catch(() => {});
  assert.equal(h.w.structuredSubmits.length, 0, '认领没落盘：不投递');
  assert.equal(h.c.states.get('s').outbox.list()[0]?.state, 'pending');
  restore();
  await h.c._serial('s', () => h.c._flush(h.c.states.get('s'), { sourceExited: false }));
  assert.equal(h.w.structuredSubmits.filter(x => x.text === '排队的一句').length, 1);
});

// ── 10. 冲刷超时后「Hub 正在打字」保持到底层结束 ────────────────────────────

test('[复审10 P2] 打进 TUI 超过投递时限：用户按键继续被挡，直到底层真正打完', async () => {
  const h = harness('codeagent', { w: { terminalWrites: true }, limits: { deliverMs: 80 } });
  await h.c.takeover('s', 'pty');
  const g = gate();
  const type = h.adapter.typeIntoTerminal;
  let typing = false;
  h.adapter.typeIntoTerminal = async (...a) => { typing = true; await g.p; return type(...a); };
  const sending = h.c.submit('s', '打得很慢的一句', 'user', { viewOrigin: 'card' });
  await until(() => typing);
  await sleep(200); // 已超过投递时限
  assert.equal(h.c.inputGate('s', 'pty').ok, false, '底层还在打字：用户按键仍被挡');
  g.open();
  await sending;
  await until(() => h.c.inputGate('s', 'pty').ok);
  assert.equal(h.c.inputGate('s', 'pty').ok, true);
});

// ── 附加：clearNeedsTerminal 公开方法 ───────────────────────────────────────

test('[附加] clearNeedsTerminal：清掉「需要在终端里做」并推送状态；没有提示 / 会话不在时返回 false', async () => {
  const h = harness('claude');
  const r = await h.c.submit('s', '/login', 'user');
  assert.equal(r.needsTerminal, true, JSON.stringify(r));
  assert.ok(h.c.getState('s').needsTerminal, '前提：提示已挂上');
  const before = h.events.length;
  assert.equal(h.c.clearNeedsTerminal('s'), true);
  assert.equal(h.c.getState('s').needsTerminal, null);
  assert.ok(h.events.length > before, '推送了状态');
  assert.equal(h.events.at(-1).needsTerminal ?? null, null);
  assert.equal(h.c.clearNeedsTerminal('s'), false, '已经没有提示');
  assert.equal(h.c.clearNeedsTerminal('nope'), false, '会话不在控制下');
});
