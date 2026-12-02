'use strict';
// 代码审查返工的反向用例：每条必修项一个（或一组）在修之前会失败的用例。
// 用例名带审查条目号，方便对照交卷表；全部跑在内存假适配器上，不起真进程。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { harness, until, sleep } = require('./fixtures/channel-fake-adapters');
const { ChannelController } = require('../core/channel/handoff-controller');
const { ChannelLease } = require('../core/channel/channel-lease');
const { Outbox } = require('../core/channel/outbox');

function gate() { let open; const p = new Promise(r => { open = r; }); return { p, open }; }
const stuck = async () => ({ ok: true, unconfirmed: true, sendStatus: 'stuck' }); // 送出了但回执丢了、也没写进记录
const deliveries = (w, text) => [...w.structuredSubmits, ...w.ptyWrites].filter(x => x.text === text).length;

// 先让一句话处在「已发待核对、记录里却没有」的状态。
async function lostAck(h, text, options = {}) {
  const orig = h.host.deliver;
  h.host.deliver = stuck;
  await h.c.submit('s', text, 'user', options);
  h.host.deliver = orig;
  const e = h.c.states.get('s').outbox.list().find(x => x.text === text);
  assert.equal(e?.state, 'sent', '前提：这句已发待核对');
}

// ── 1. 补发条件 ─────────────────────────────────────────────────────────────

test('[必修1 Codex② / Claude C2] 独占进程的 forceStop 抛错：不算来源已退出，缺的话交人核对、不自动补发', async () => {
  const h = harness('claude');
  await lostAck(h, '回执丢了的一句');
  h.adapter.forceStop = async () => { throw new Error('force boom'); };
  const r = await h.c.forceTerminal('s');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(h.w.ptyWrites.length, 0, '不得往终端补发');
  assert.equal(h.c.getState('s').undelivered, 1, '交给人：「可能没送到」');
});

for (const [label, fault] of [['停止抛错', { stop: true }], ['按快照结束有失败', { kill: true }], ['快照失败', { snapshot: true }]]) {
  test(`[必修1 Claude C2] 独占家族缺省强制停止：${label} 时不补发`, async () => {
    const h = harness('claude');
    await lostAck(h, '回执丢了的一句');
    Object.assign(h.w.fail, fault);
    const r = await h.c.forceTerminal('s');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(h.w.ptyWrites.length, 0, '不得补发');
    assert.equal(h.c.getState('s').undelivered, 1);
  });
}

for (const [label, w] of [['结构化侧没确认（stopPty 确认）', { confirmStop: false }], ['终端侧没确认（stopStructured 确认）', { ptyConfirmStop: false }]]) {
  test(`[必修1 agy P0-2 / Claude C1] 共享家族从挂接强制打开：${label} → 不补发（所有停止都确认才算）`, async () => {
    const h = harness('codeagent');
    const a = await h.c.takeover('s', 'pty');
    assert.equal(a.ok, true, JSON.stringify(a));
    await lostAck(h, '挂接时卡片发的一句');
    Object.assign(h.w, w);
    const r = await h.c.forceTerminal('s');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(h.w.ptyWrites.filter(x => x.text === '挂接时卡片发的一句').length, 0, '不补发');
    assert.equal(h.c.getState('s').undelivered, 1);
  });
}

test('[必修1] 反向对照：所有停止都确认时照常补发 1 次', async () => {
  const h = harness('codeagent');
  await h.c.takeover('s', 'pty');
  await lostAck(h, '可以补发的一句');
  const r = await h.c.forceTerminal('s');
  assert.equal(r.ok, true);
  assert.equal(h.w.ptyWrites.filter(x => x.text === '可以补发的一句').length, 1);
});

// ── 2. fence 落盘 ───────────────────────────────────────────────────────────

function failingPersist(h) {
  const base = h.c.getState('s').fence;
  h.host.setChannel = (_sid, o) => { if (o.fence > base) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); };
  return () => { h.host.setChannel = () => {}; };
}

test('[必修2 agy P0-4 / Codex③] 冷接写权落盘失败：不起目标、进 fencePersistFailed、拒写；修好后能再切', async () => {
  const h = harness('claude');
  const restore = failingPersist(h);
  const r = await h.c.takeover('s', 'pty', { when: 'now' });
  assert.equal(r.ok, false);
  assert.equal(r.fencePersistFailed, true, JSON.stringify(r));
  const s = h.c.getState('s');
  assert.equal(s.phase, 'fencePersistFailed');
  assert.equal(s.fencePersistFailed, true);
  assert.match(s.reason, /写权没能存盘/);
  assert.ok(!h.w.starts.some(x => x[0] === 'pty'), '落盘失败后不得启动目标');
  const sent = await h.c.submit('s', '拒写期间的话', 'user');
  assert.equal(sent.ok, false); assert.equal(sent.notSent, true); assert.equal(sent.error, 'fence-persist-failed');
  assert.equal(h.c.inputGate('s').ok, false);
  restore();
  const again = await h.c.forceTerminal('s');
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(h.c.getState('s').phase, 'active');
});

test('[必修2 agy P0-4] 强制出口写权落盘失败：不卡在交接中，进 fencePersistFailed，不起终端', async () => {
  const h = harness('dsh');
  failingPersist(h);
  const r = await h.c.forceTerminal('s');
  assert.equal(r.fencePersistFailed, true, JSON.stringify(r));
  assert.equal(h.c.getState('s').phase, 'fencePersistFailed');
  assert.equal(h.c.states.get('s').forcing, null);
  assert.ok(!h.w.starts.some(x => x[0] === 'pty'));
});

test('[必修2 agy P0-4] 登记时写权落盘失败：释放写锁、撤销登记', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chfix-reg-'));
  const lease = new ChannelLease();
  const c = new ChannelController({ lease, dataDir: dir, logger: { warn() {} },
    host: { setChannel() { throw new Error('EPERM'); } }, registry: { adapterFor: () => ({ kind: 'claude' }) } });
  assert.throws(() => c.register('s', { kind: 'claude', channel: 'structured', key: 'claude:h:1' }), e => e.code === 'FENCE_PERSIST');
  assert.equal(c.has('s'), false);
  assert.equal(lease.current('claude:h:1'), null, '写锁已释放');
});

test('[必修2 Codex⑥] 登记时拿不到写权（LEASE_HELD）：输入闸门与提交都拒，释放后可重新登记', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chfix-held-'));
  const lease = new ChannelLease();
  const other = lease.acquire('claude:h:1', 'pty', {});
  const host = { setChannel() {}, async deliver() { return { ok: true }; } };
  const c = new ChannelController({ lease, dataDir: dir, logger: { warn() {} }, host, registry: { adapterFor: () => ({ kind: 'claude' }) } });
  assert.throws(() => c.register('s', { kind: 'claude', channel: 'structured', key: 'claude:h:1' }), e => e.code === 'LEASE_HELD');
  assert.equal(c.inputGate('s').ok, false, 'fence=0 不得放行按键');
  const r = await c.submit('s', '不该发出', 'user');
  assert.equal(r.ok, false);
  lease.release('claude:h:1', other.fence);
  c.register('s', { kind: 'claude', channel: 'structured', key: 'claude:h:1' });
  assert.equal(c.inputGate('s').ok, true);
});

test('[必修2 Codex⑥] 原生 id 换绑：按两侧最大 fence 换代并落盘', () => {
  const h = harness('claude');
  const persisted = [];
  h.host.setChannel = (_sid, o) => persisted.push(o.fence);
  h.c.lease.seed('claude:h:other', 40);
  const f0 = h.c.getState('s').fence;
  assert.equal(h.c.onIdChange('s', 'claude:h:other'), true);
  const f1 = h.c.getState('s').fence;
  assert.ok(f1 > 40 && f1 > f0, `新 fence ${f1}`);
  assert.deepEqual(persisted, [f1], '新 fence 已落盘');
  assert.equal(h.c.lease.check('claude:h:other', 'structured', f0), false, '旧 fence 不复活');
});

test('[必修2 Claude C4] 热接失败且写权交不回结构化：进 failed，不退回旧 fence', async () => {
  const h = harness('codeagent', { w: { terminalWrites: true } });
  h.w.fail.startPty = 1;
  const acquire = h.c.lease.acquire.bind(h.c.lease);
  h.c.lease.acquire = (key, ch, holder, o) => { if (ch === 'structured') throw Object.assign(new Error('lease boom'), { code: 'LEASE_HELD' }); return acquire(key, ch, holder, o); };
  const r = await h.c.takeover('s', 'pty');
  assert.equal(r.ok, false);
  assert.equal(r.hotAttachFailed, true, JSON.stringify(r));
  assert.equal(r.failed, true, '热接失败的收尾自己进 failed，不靠退回旧 fence 再落到冷接');
  assert.ok(!h.w.stops.includes('structured'), '没有接着去停结构化做冷接');
  assert.equal(h.c.getState('s').phase, 'failed', JSON.stringify(r));
  const sent = await h.c.submit('s', '失败态的话', 'user');
  assert.equal(sent.error, 'channel-failed');
});

// ── 3. 游标窗口 ─────────────────────────────────────────────────────────────

function gatedCursor(h) {
  const g = gate();
  const orig = h.adapter.transcriptCursor;
  let first = true;
  h.adapter.transcriptCursor = async (...a) => { if (first) { first = false; await g.p; } return orig(...a); };
  return g;
}

test('[必修3 Codex① / agy P0-5] 提交等游标期间另一次冲刷：同一句只发 1 次', async () => {
  const h = harness('claude');
  const g = gatedCursor(h);
  const sending = h.c.submit('s', '窗口里的一句', 'user');
  await sleep(10);
  await h.c.sendQueuedNow('s');
  g.open();
  const r = await sending;
  assert.notEqual(r.ok, false, JSON.stringify(r));
  await until(() => h.c.states.get('s').outbox.list().every(e => e.state !== 'pending'));
  assert.equal(deliveries(h.w, '窗口里的一句'), 1);
});

test('[必修3 agy P0-5] 提交等游标期间被接管（换代）：不按旧通道发，排进待发箱，交接后发 1 次', async () => {
  const h = harness('claude');
  const g = gatedCursor(h);
  const sending = h.c.submit('s', '换代窗口里的一句', 'user');
  await sleep(10);
  const t = h.c.takeover('s', 'pty', { when: 'now' });
  await sleep(30);
  g.open();
  const r = await sending;
  assert.equal(r.queued, true, JSON.stringify(r));
  const done = await t;
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.ok(await until(() => deliveries(h.w, '换代窗口里的一句') === 1, 4000));
  assert.equal(h.w.structuredSubmits.length, 0, '没往已停的结构化侧发');
});

test('[必修3 Codex⑦] 冲刷等游标期间撤回：撤回返回 true 的条目绝不再投递', async () => {
  const h = harness('claude');
  const st = h.c.states.get('s');
  const q = h.c._queue(st, '要撤回的一句', 'user', {}, 'handing-off');
  const g = gatedCursor(h);
  const flushing = h.c._serial('s', () => h.c._flush(st, { sourceExited: false }));
  await sleep(10);
  assert.equal(h.c.cancelQueued('s', q.outboxId), true);
  g.open();
  await flushing;
  assert.equal(deliveries(h.w, '要撤回的一句'), 0);
});

test('[必修3 Codex①] 等游标前已登记在途：这时点「去终端」按本轮结束后处理', async () => {
  const h = harness('claude');
  const g = gatedCursor(h);
  const sending = h.c.submit('s', '在途的一句', 'user');
  await sleep(10);
  const t = await h.c.takeover('s', 'pty');
  assert.equal(t.deferred, true, JSON.stringify(t));
  h.c.cancelDeferred('s');
  g.open();
  await sending;
});

// ── 4. 并发与作废 ───────────────────────────────────────────────────────────

test('[必修4 agy P0-1] 强制出口进行中再点交接：不并发起第二个写入方', async () => {
  const h = harness('claude');
  const g = gate();
  h.adapter.forceStop = async () => { await g.p; return { sourceConfirmedStopped: true }; };
  const forcing = h.c.forceTerminal('s');
  await sleep(10);
  const direct = await h.c._takeover('s', 'pty', {});
  assert.equal(direct.busy, true, '锁外直接进来的交接见 forcing 回 busy');
  const queued = h.c.takeover('s', 'pty', { when: 'now' });
  await sleep(20);
  g.open();
  const [f, t] = await Promise.all([forcing, queued]);
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.equal(t.ok, true, JSON.stringify(t));
  assert.equal(h.w.starts.filter(x => x[0] === 'pty').length, 1, '终端只起一次');
});

test('[必修4 Claude C3 / agy P0-1] 冷接超时后等落定期间被强制出口取代：醒来不改状态', async () => {
  const h = harness('claude', { budgets: { cold: 150 }, limits: { settleAfterTimeoutMs: 300 } });
  h.w.fail.stopHang = true;
  h.adapter.forceStop = async () => ({ sourceConfirmedStopped: true });
  const phases = [];
  h.c.on('channel-state', e => phases.push(e.phase));
  const cold = h.c.takeover('s', 'pty', { when: 'now' });
  await sleep(200);
  const forcing = h.c.forceTerminal('s');
  const r = await cold;
  assert.equal(r.superseded, true, JSON.stringify(r));
  const f = await forcing;
  assert.equal(f.ok, true);
  assert.equal(h.c.getState('s').channel, 'pty');
  assert.ok(!phases.includes('failed'), '没有被冷接的收尾覆盖成 failed');
});

test('[必修4 Claude C4] 热接失败摘 TUI 期间被强制出口取代：不抢写权、不改通道', async () => {
  const h = harness('codeagent', { w: { terminalWrites: true } });
  h.w.fail.startPty = 1;
  const stopPty = h.adapter.stopPty;
  h.adapter.stopPty = async (ctx, o = {}) => { if (o.attach) await sleep(150); return stopPty(ctx, o); };
  h.adapter.forceStop = async () => ({ sourceConfirmedStopped: true });
  const hot = h.c.takeover('s', 'pty');
  await sleep(30);
  const forcing = h.c.forceTerminal('s');
  const r = await hot;
  assert.equal(r.superseded, true, JSON.stringify(r));
  assert.equal((await forcing).ok, true);
  const st = h.c.states.get('s');
  assert.equal(st.channel, 'pty');
  assert.ok(h.c.lease.check(st.key, 'pty', st.fence), '写权仍在强制出口起的终端');
});

test('[必修4 Claude C5 / Codex⑤] 重连读记录期间会话关闭：不抢写锁，可重新登记', async () => {
  const h = harness('claude');
  const g = gate();
  const tail = h.adapter.transcriptTail;
  h.adapter.transcriptTail = async (...a) => { await g.p; return tail(...a); };
  const exit = h.c.onStructuredExit('s', { reason: '断了', dead: true });
  await sleep(10);
  h.c.unregister('s');
  g.open();
  await exit;
  assert.equal(h.c.lease.current('claude:h:native-1'), null, '写锁没有泄漏');
  h.c.register('s', { kind: 'claude', channel: 'structured', key: 'claude:h:native-1' });
  assert.equal(h.c.getState('s').phase, 'active');
});

test('[必修4 Claude C5 / Codex⑤] 强制出口停来源期间会话关闭：不抢写锁、不起终端', async () => {
  const h = harness('claude');
  const g = gate();
  h.adapter.forceStop = async () => { await g.p; return { sourceConfirmedStopped: true }; };
  const forcing = h.c.forceTerminal('s');
  await sleep(10);
  h.c.unregister('s');
  g.open();
  const r = await forcing;
  assert.equal(r.ok, false); assert.equal(r.superseded, true);
  assert.equal(h.c.lease.current('claude:h:native-1'), null);
  assert.ok(!h.w.starts.some(x => x[0] === 'pty'));
});

test('[必修4 agy P1-1] 强制出口就绪超时：作废代号，迟到的终端拿到的是失效代号', async () => {
  const h = harness('claude');
  let ctxSeen = null;
  const startPty = h.adapter.startPty;
  h.adapter.startPty = async (ctx, o) => { ctxSeen = ctx; return startPty(ctx, o); };
  h.adapter.ptyReadyTimeoutMs = 80;
  h.adapter.ready = async (_ctx, ch) => { if (ch === 'pty') await new Promise(() => {}); };
  h.adapter.forceStop = async () => ({ sourceConfirmedStopped: true });
  const r = await h.c.forceTerminal('s');
  assert.equal(r.ok, false);
  assert.equal(ctxSeen.channelToken(), false, '超时后代号作废');
});

test('[必修4 agy P1-1 / Claude P2-7] 收回挂接停 TUI 超时：作废代号', async () => {
  const h = harness('codeagent', { w: { terminalWrites: true }, limits: { stopMs: 80 } });
  await h.c.takeover('s', 'pty');
  let ctxSeen = null;
  h.adapter.stopPty = async ctx => { ctxSeen = ctx; await new Promise(() => {}); };
  const r = await h.c.takeover('s', 'structured', { when: 'now' });
  assert.equal(r.ok, false);
  assert.equal(ctxSeen.channelToken(), false);
});

test('[必修4 agy P1-1 / Codex⑤] 重连就绪超时：作废代号并停掉半起的进程', async () => {
  const h = harness('claude');
  let ctxSeen = null;
  const events = [];
  h.adapter.structuredReadyTimeoutMs = 100;
  h.adapter.reconnectStructured = async ctx => { ctxSeen = ctx; events.push('reconnect'); return { sourceConfirmedStopped: true }; };
  const stop = h.adapter.stopStructured;
  h.adapter.stopStructured = async (...a) => { events.push('stop'); return stop(...a); };
  h.adapter.ready = async (_ctx, ch) => { if (ch === 'structured') await new Promise(() => {}); };
  h.c.policy.onStructuredFailure = () => ({ action: 'reconnect', attempt: 1 }); // 只看重连本身
  await h.c.onStructuredExit('s', { reason: '断了', dead: true });
  assert.equal(ctxSeen.channelToken(), false, '超时后代号作废');
  assert.deepEqual(events.slice(0, 2), ['reconnect', 'stop'], '超时后主动停半起的进程');
});

// ── 5. 串行锁内等待有上限 ───────────────────────────────────────────────────

test('[必修5 Claude C6] 回滚时重新拉起来源卡住：有上限，作废代号，标 failed，锁释放', { timeout: 5000 }, async () => {
  const h = harness('claude', { limits: { rollbackStartMs: 120 } });
  h.adapter.structuredReadyTimeoutMs = 100;
  h.adapter.ready = async (_ctx, ch) => { if (ch === 'pty') throw new Error('终端没就绪'); };
  let ctxSeen = null;
  const startStructured = h.adapter.startStructured;
  let calls = 0;
  h.adapter.startStructured = async (ctx, o) => { if (++calls === 1) { ctxSeen = ctx; await new Promise(() => {}); } return startStructured(ctx, o); };
  const r = await h.c.takeover('s', 'pty', { when: 'now' });
  assert.equal(r.failed, true, JSON.stringify(r));
  assert.equal(ctxSeen.channelToken(), false);
  await h.c._serial('s', () => null);
  assert.equal(h.c.isBusy('s'), false);
});

test('[必修5 Claude C6] 放行一句话时投递卡住：有上限，留「已发待核对」，锁释放', { timeout: 5000 }, async () => {
  const h = harness('claude', { limits: { deliverMs: 80 } });
  const st = h.c.states.get('s');
  h.c._queue(st, '卡住的一句', 'user', {}, 'handing-off');
  h.host.deliver = () => new Promise(() => {});
  await h.c._serial('s', () => h.c._flush(st, { sourceExited: false }));
  assert.equal(st.outbox.list()[0].state, 'sent');
  assert.equal(h.c.isBusy('s'), false);
  assert.equal(st.inflightSends, 0);
});

// ── 6. 重启标记 ─────────────────────────────────────────────────────────────

test('[必修6 Codex⑨] withRestart 之后新进程退出照常算故障；旧进程迟到的退出仍算预期', async () => {
  const h = harness('claude');
  let pid = 4100;
  h.host.currentPid = () => pid;
  await h.c.withRestart('s', '换号', async () => { pid = 5000; });
  const old = await h.c.onStructuredExit('s', { reason: '旧进程退出', dead: true, pid: 4100 });
  assert.equal(old.ignored, true);
  const fresh = await h.c.onStructuredExit('s', { reason: '新进程崩了', dead: true, pid: 5000 });
  assert.notEqual(fresh.expected, '换号', JSON.stringify(fresh));
  assert.notEqual(fresh.ignored, true, '新进程退出不被旧标记吞掉');
});

// ── 7. 进程树（控制器侧） ───────────────────────────────────────────────────

test('[必修7 Codex④] 强制出口按宿主登记的身份（pid + 出生时间）拍快照', async () => {
  const h = harness('claude');
  h.host.channelPids = () => ({ killablePids: [{ pid: 4100, birth: 123 }], sharedHostPid: null, attachedPid: null });
  const r = await h.c.forceTerminal('s');
  assert.equal(r.ok, true);
  assert.deepEqual(h.w.treeOptions[0].killablePids, [{ pid: 4100, birth: 123 }]);
});

test('[必修7 agy P0-3] 快照在停根之前拍完', async () => {
  const h = harness('claude');
  const order = [];
  const snap = h.c.snapshotTree;
  h.c.snapshotTree = async (pid, o) => { await sleep(30); order.push('snapshot'); return snap(pid, o); };
  const stop = h.adapter.stopStructured;
  h.adapter.stopStructured = async (...a) => { order.push('stop'); return stop(...a); };
  await h.c.forceTerminal('s');
  assert.deepEqual(order.slice(0, 2), ['snapshot', 'stop']);
});

// ── 8. 待发箱 ───────────────────────────────────────────────────────────────

function patch(obj, key, fn) { const orig = obj[key]; obj[key] = fn(orig); return () => { obj[key] = orig; }; }

test('[必修8 agy P1-2 / Codex⑧] 写盘失败：内存不变（仍是 pending），与磁盘一致', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chfix-ob-'));
  const ob = new Outbox({ directory: dir, sessionId: 's' });
  const e = ob.add('一句话', 'user');
  let fail = true;
  const undo = patch(fs, 'writeFileSync', orig => (f, ...a) => {
    if (fail && String(f).startsWith(dir)) { fail = false; throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); }
    return orig(f, ...a);
  });
  try { assert.throws(() => ob.markSent(e.id, { cursor: 1 }), e2 => e2.code === 'ENOSPC'); }
  finally { undo(); }
  assert.equal(ob.get(e.id).state, 'pending', '内存没被改脏');
  assert.equal(new Outbox({ directory: dir, sessionId: 's' }).get(e.id).state, 'pending', '磁盘一致');
  assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith('.tmp')), [], '不留临时文件');
});

test('[必修8 Claude M2] 读文件遇 EBUSY：短重试后读到；一直被占用就抛给调用方，不当损坏清空', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chfix-busy-'));
  new Outbox({ directory: dir, sessionId: 's' }).add('占用时也不能丢的话', 'user');
  const file = path.join(dir, 's.json');
  let busy = 2;
  let undo = patch(fs, 'readFileSync', orig => (f, ...a) => {
    if (String(f) === file && busy-- > 0) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
    return orig(f, ...a);
  });
  try { assert.equal(new Outbox({ directory: dir, sessionId: 's' }).list().length, 1, '短重试后读到'); }
  finally { undo(); }
  undo = patch(fs, 'readFileSync', orig => (f, ...a) => {
    if (String(f) === file) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    return orig(f, ...a);
  });
  try { assert.throws(() => new Outbox({ directory: dir, sessionId: 's' }), e => e.code === 'EPERM'); }
  finally { undo(); }
  assert.ok(fs.existsSync(file), '原文件还在');
  assert.deepEqual(fs.readdirSync(dir).filter(n => n.includes('.corrupt-')), [], '没被当成损坏改名');
  assert.equal(new Outbox({ directory: dir, sessionId: 's' }).list().length, 1);
});

test('[必修8 agy P1-2] 清空待发箱删文件遇 EPERM：短重试', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chfix-unlink-'));
  const ob = new Outbox({ directory: dir, sessionId: 's' });
  const e = ob.add('最后一句', 'user');
  let fail = 1;
  const undo = patch(fs, 'unlinkSync', orig => (f, ...a) => {
    if (fail-- > 0 && String(f).endsWith('s.json')) throw Object.assign(new Error('perm'), { code: 'EPERM' });
    return orig(f, ...a);
  });
  try { assert.equal(ob.remove(e.id), true); } finally { undo(); }
  assert.equal(fs.existsSync(path.join(dir, 's.json')), false);
});

test('[必修8 agy P1-2] 打进 TUI 的冲刷中途抛错：调用方拿到「结果不明」，不会永远等', async () => {
  const h = harness('codeagent', { w: { terminalWrites: true } });
  await h.c.takeover('s', 'pty');
  h.c._flushInner = async st => { const e = st.outbox.list()[0]; st.outbox.markSent(e.id, {}); throw new Error('flush boom'); };
  const r = await Promise.race([h.c.submit('s', '会抛错的一句', 'user', { viewOrigin: 'card' }), sleep(1500).then(() => 'hang')]);
  assert.notEqual(r, 'hang', '调用方被永久挂住');
  assert.equal(r.ok, false); assert.equal(r.unconfirmed, true);
});

// ── 9. 输入闸门 ─────────────────────────────────────────────────────────────

test('[必修9 agy P1-3] 挂接时 Hub 正往 TUI 里打字：用户按键被拦，Hub 自己的写入放行', async () => {
  const h = harness('codeagent', { w: { terminalWrites: true } });
  await h.c.takeover('s', 'pty');
  const g = gate();
  let hubGate = null;
  const type = h.adapter.typeIntoTerminal;
  h.adapter.typeIntoTerminal = async (...a) => { hubGate = h.c.inputGate('s', 'pty'); await g.p; return type(...a); };
  const sending = h.c.submit('s', '正在打进去的一句', 'user', { viewOrigin: 'card' });
  assert.ok(await until(() => h.c.states.get('s').typing));
  assert.equal(h.c.inputGate('s', 'pty').ok, false, '用户按键被拦');
  assert.equal(hubGate.ok, true, 'Hub 自己的写入放行');
  g.open();
  await sending;
  assert.equal(h.c.inputGate('s', 'pty').ok, true);
});

// ── 10. 代答与读屏 ──────────────────────────────────────────────────────────

test('[必修10 agy P1-7] 没有屏幕时光标查询也销账：之后同形按键不被当成应答', async () => {
  const da = require('../core/channel/da-fallback');
  const pty = { write() {} };
  da.onPtyOutput(pty, '\x1b[6n', { setTimer: fn => { fn(); return null; }, cursor: async () => null });
  await sleep(5);
  assert.equal(pty.hubDa.pend6n, 0);
  assert.equal(da.filterReply(pty, '\x1b[1;5R').unmatched, true);
});

test('[必修10 agy P1-7] 读屏 dispose 时结算未写完的 flush', async () => {
  const { ChannelScreen } = require('../core/channel/screen');
  const s = new ChannelScreen({ cols: 80, rows: 24 });
  // 模拟终端销毁时还没回调的写入（回调永远不来）。
  const realWrite = s.terminal.write.bind(s.terminal);
  s.terminal.write = data => realWrite(data);
  s.write('x'.repeat(1000));
  s.dispose();
  const r = await Promise.race([s.flush().then(() => 'done'), sleep(1000).then(() => 'hang')]);
  assert.equal(r, 'done');
});

// ── 11–12. 只读判定、准入 ──────────────────────────────────────────────────

test('[必修11 Claude M3] PowerShell 括号求值 / 数组子表达式 / 脚本块判有副作用', () => {
  const { isReadOnlyTool, isReadOnlyCommand } = require('../core/channel/tool-readonly');
  for (const cmd of ['cat (Remove-Item x)', 'Get-ChildItem @(rm x)', 'type $(rm x)', 'ls {rm x}']) {
    assert.equal(isReadOnlyCommand(cmd), false, cmd);
    assert.equal(isReadOnlyTool({ name: 'PowerShell', input: { command: cmd } }), false, cmd);
  }
  assert.equal(isReadOnlyCommand('Get-ChildItem src'), true, '普通只读命令不受影响');
});

test('[必修12 agy P1-6 / P2-4] 准入：分叉会话不算新建；冷却拒绝带原因', () => {
  const registry = require('../core/channel/registry');
  const env = { switches: { claude: true, codeagent: true, dsh: true }, config: { companyCli: true, claudeBackend: 'proxy', dshBackend: 'proxy' } };
  assert.equal(registry.structuredEligibility('claude', { forkCCSessionId: 'abc' }, env).reason, 'not-new');
  const r = registry.structuredEligibility('codeagent', {}, { ...env, cooldown: () => ({ cooling: true, reason: 'serve 连续起不来' }) });
  assert.equal(r.reason, 'cooldown');
  assert.equal(r.detail, 'serve 连续起不来');
});

// ── 13. serverSerialized ───────────────────────────────────────────────────

test('[必修13 v2.1 R1 / Codex⑩ / agy P1-4] serve 串行：挂接期间 fence 不变、卡片消息直发结构化、不进 Hub 待发箱、输入不冻结', async () => {
  const h = harness('codeagent');
  assert.equal(h.adapter.serverSerialized, true);
  const g = gate();
  const startPty = h.adapter.startPty;
  h.adapter.startPty = async (ctx, o) => { if (o.attach) await g.p; return startPty(ctx, o); };
  const f0 = h.c.getState('s').fence;
  const attaching = h.c.takeover('s', 'pty');
  assert.ok(await until(() => h.c.getState('s').attaching));
  // 挂接进行中：不是交接，输入照常，卡片的话直发。
  assert.equal(h.c.getState('s').phase, 'active');
  assert.equal(h.c.isBusy('s'), false);
  assert.equal(h.c.inputGate('s', 'structured').ok, true);
  assert.equal(await h.c.prepareStructuredSend('s', () => 'prepared'), 'prepared', '发送准备不被挂接挡住');
  const r1 = await h.c.submit('s', '挂接中卡片发的', 'user', { viewOrigin: 'card' });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.notEqual(r1.queued, true);
  g.open();
  const a = await attaching;
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(h.c.getState('s').channel, 'pty-attached');
  assert.equal(h.c.getState('s').fence, f0, '挂上后 fence 不变');
  // 挂着时：卡片与终端都能写，卡片的话照常直发结构化（serve 自己排队）。
  h.w.remoteBusy = true; // 即使 serve 正忙也不由 Hub 扣着
  const r2 = await h.c.submit('s', '挂着时卡片发的', 'user', { viewOrigin: 'card' });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  h.w.remoteBusy = false;
  assert.equal(h.c.inputGate('s', 'structured').ok, true);
  assert.equal(h.c.inputGate('s', 'pty').ok, true);
  assert.deepEqual(h.w.structuredSubmits.map(x => x.text), ['挂接中卡片发的', '挂着时卡片发的']);
  assert.equal(h.c.states.get('s').outbox.list().filter(e => e.state === 'pending').length, 0, '不进 Hub 待发箱');
  assert.deepEqual(h.w.typed, [], '不往 TUI 里粘贴');
  // 收回：只结束 TUI，fence 仍不变。
  const back = await h.c.takeover('s', 'structured');
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(h.c.getState('s').channel, 'structured');
  assert.equal(h.c.getState('s').fence, f0, '收回后 fence 不变');
});

test('[必修13] serve 串行：挂接超时作废挂接代号，迟到挂上的 TUI 拿到失效代号（留在结构化，可重试）', async () => {
  const h = harness('codeagent');
  h.adapter.hotAttachTimeoutMs = 50;
  let ctxSeen = null;
  h.adapter.ready = async (ctx, ch) => { if (ch === 'pty-attached') { ctxSeen = ctx; await new Promise(() => {}); } };
  const r = await h.c.takeover('s', 'pty');
  assert.equal(r.channel, 'structured', JSON.stringify(r));
  assert.equal(r.retryable, true);
  assert.equal(ctxSeen.channelToken(), false);
  assert.equal(h.c.getState('s').attaching, false);
});
