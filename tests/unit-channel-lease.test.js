'use strict';
const assert = require('assert');
const { ChannelLease, KeyedMutex } = require('../core/channel/channel-lease');

(async function run() {
  // L1：首次授权、fence 单调、写入闸门、双写尝试被拒、移交放行
  {
    const lease = new ChannelLease();
    const a = lease.acquire('claude:h:1', 'structured', {});
    assert.strictEqual(a.fence, 1);
    assert.ok(lease.check('claude:h:1', 'structured', 1));
    assert.ok(!lease.check('claude:h:1', 'pty', 1), '通道不对不能写');
    assert.ok(!lease.check('claude:h:1', 'structured', 0), '旧 fence 不能写');
    assert.throws(() => lease.acquire('claude:h:1', 'pty', {}), e => e.code === 'LEASE_HELD', '没有来源 fence 的双写尝试');
    const b = lease.acquire('claude:h:1', 'pty', {}, { fromFence: a.fence });
    assert.strictEqual(b.fence, 2);
    assert.ok(!lease.check('claude:h:1', 'structured', 1), '交接后旧通道失效');
    assert.throws(() => lease.acquire('claude:h:1', 'structured', {}, { fromFence: 1 }), e => e.code === 'LEASE_HELD', '拿旧 fence 当来源');
    assert.strictEqual(lease.release('claude:h:1', 1), false);
    assert.strictEqual(lease.release('claude:h:1', 2), true);
    assert.strictEqual(lease.acquire('claude:h:1', 'structured', {}).fence, 3, '释放后 fence 不回退');
    console.log('PASS L1 fence/check/handoff');
  }

  // L2：持久化 fence 接续（Hub 重启后新 fence 一定更大）
  {
    const lease = new ChannelLease();
    lease.seed('k', 41);
    assert.strictEqual(lease.acquire('k', 'structured', {}).fence, 42);
    lease.seed('k', 5);
    assert.strictEqual(lease.acquire('k', 'pty', {}, { fromFence: 42 }).fence, 43, 'seed 只会抬高水位');
    console.log('PASS L2 seed');
  }

  // L3：rekey 换代（新 fence 大于新旧两键的高水位）、新键冲突拒绝；bindHolder 只认当前 fence
  {
    const lease = new ChannelLease();
    const g = lease.acquire('hub:s', 'structured', {});
    const f = lease.rekey('hub:s', 'claude:h:new', g.fence);
    assert.ok(Number.isSafeInteger(f) && f > g.fence, 'rekey 换代');
    assert.ok(lease.check('claude:h:new', 'structured', f));
    assert.ok(!lease.check('claude:h:new', 'structured', g.fence), '旧 fence 失效');
    assert.strictEqual(lease.current('hub:s'), null);
    assert.ok(!lease.rekey('claude:h:new', 'x', f + 5));
    lease.acquire('other', 'pty', {});
    assert.throws(() => lease.rekey('claude:h:new', 'other', f), e => e.code === 'LEASE_HELD');
    assert.ok(lease.bindHolder('claude:h:new', f, { pid: 42 }));
    assert.strictEqual(lease.current('claude:h:new').holder_pid, 42);
    assert.ok(!lease.bindHolder('claude:h:new', f + 1, { pid: 43 }));
    console.log('PASS L3 rekey/bindHolder');
  }

  // L3b：新键上曾有写入方用到 fence 7；把 fence 1 的记录换绑过去，不得让 1..7 的旧 fence 在新键上复活
  {
    const lease = new ChannelLease();
    lease.seed('claude:h:b', 7);
    const g = lease.acquire('hub:a', 'structured', {});
    assert.strictEqual(g.fence, 1);
    const f = lease.rekey('hub:a', 'claude:h:b', 1);
    assert.strictEqual(f, 8, '按两侧最大 fence 换代');
    for (let stale = 1; stale <= 7; stale++) assert.ok(!lease.check('claude:h:b', 'structured', stale), `旧 fence ${stale} 不得复活`);
    console.log('PASS L3b rekey 不复活旧 fence');
  }

  // L4：并发 acquireSerial 同一键 —— 只有一个成功，其余被拒（mutex 串行 + 来源校验）
  {
    const lease = new ChannelLease();
    let wins = 0, rejects = 0;
    await Promise.all(Array.from({ length: 20 }, () => lease.acquireSerial('race', 'structured', {})
      .then(() => wins++, e => { assert.strictEqual(e.code, 'LEASE_HELD'); rejects++; })));
    assert.strictEqual(wins, 1); assert.strictEqual(rejects, 19);
    const m = new KeyedMutex(); const order = [];
    await Promise.all([m.run('k', async () => { await new Promise(r => setTimeout(r, 20)); order.push(1); }), m.run('k', () => order.push(2))]);
    assert.deepStrictEqual(order, [1, 2]);
    console.log('PASS L4 serial race 1/20');
  }

  console.log('ALL PASS unit-channel-lease');
})().catch(e => { console.error(e); process.exit(1); });
