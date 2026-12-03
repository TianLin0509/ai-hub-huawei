'use strict';
// 2026-12-03：会话占用核对改问常驻 PowerShell（core/process-birth-helper.js），不再每次同步新拉一个 powershell 卡主进程。
const test = require('node:test'), assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const helper = require('../core/process-birth-helper');

test('Windows：常驻查询与旧的一次性 powershell 结果一致，热了之后远快于旧办法；查不到的 PID 回 NaN', { skip: process.platform !== 'win32' }, async t => {
  t.after(() => helper.stop());
  // 冷的时候同步查询不等（走旧路径），先异步热起来（复审 r2 P1-2）。
  assert.equal(await helper.warmAsync({ timeoutMs: 30000 }), true);
  const first = helper.birthSync(process.ppid);
  assert.equal(first.ok, true);
  const oldStart = Date.now();
  const old = Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `([DateTimeOffset](Get-Process -Id ${process.ppid}).StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()`], { encoding: 'utf8', windowsHide: true }).trim());
  const oldMs = Date.now() - oldStart;
  assert.equal(first.birth, old);
  const times = [];
  for (let i = 0; i < 5; i++) { const s = Date.now(); assert.equal(helper.birthSync(process.ppid).birth, old); times.push(Date.now() - s); }
  times.sort((a, b) => a - b);
  // 要守的是「热了之后远快于旧办法」：空闲时旧办法 0.3–0.7 秒、热查询十几毫秒。电脑忙时两边一起变慢，
  // 固定 150ms 会误报（12-03 闸门），所以门槛取 150ms 与旧办法本次耗时一半中的较大者。
  assert.ok(times[2] < Math.max(150, oldMs / 2), `热查询中位 ${times[2]}ms，旧办法 ${oldMs}ms`);
  const missing = helper.birthSync(2_000_000_000);
  assert.equal(missing.ok, true); assert.equal(Number.isNaN(missing.birth), true);
});

test('owned-process 后台先走常驻查询：本进程的父进程能核对出启动时间', { skip: process.platform !== 'win32' }, async t => {
  t.after(() => helper.stop());
  const { startedAt, matches, prefetch } = require('../core/owned-process');
  // 上一个用例 stop() 了常驻 PowerShell，这里是冷启动：先异步热起来，再验 owned-process 走的是它。
  assert.equal(await helper.warmAsync({ timeoutMs: 30000 }), true);
  assert.equal(helper.birthSync(process.ppid).ok, true);
  const viaHelper = await helper.birthAsync(process.ppid);
  assert.equal(viaHelper.ok, true, '异步查询走常驻 PowerShell');
  await prefetch([process.ppid]);
  const birth = startedAt(process.ppid);
  assert.equal(birth, viaHelper.birth);
  assert.ok(Number.isFinite(birth) && birth > 0);
  assert.equal(matches(process.ppid, birth + 1000), true, '启动早于记录时刻：还是原来那个进程');
  assert.equal(matches(process.ppid, birth - 60_000), false, '启动晚于记录时刻：PID 被重用了');
});

test('非法 PID 立即回 NaN，不白等', () => {
  for (const pid of [0, -1, 1.5, NaN, 2 ** 40]) {
    const s = Date.now(); const r = helper.birthSync(pid);
    assert.equal(r.ok, true); assert.equal(Number.isNaN(r.birth), true); assert.ok(Date.now() - s < 50);
  }
});
