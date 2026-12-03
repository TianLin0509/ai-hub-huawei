'use strict';
// 进程启动时间核对（core/owned-process.js）：主线程不再同步等子进程（2026-12-04）。
// 原来 startedAt() 同步拉一次 powershell（空闲 0.3–0.7 秒，换页时拖满 5 秒超时，低配实测主进程卡 5.2 秒）。
// 现在 startedAt() 只读缓存；没缓存就后台查、这一次按「身份暂时核对不了」抛出（调用方原有的安全分支）；
// 入口先 await prefetch() 查好，同步核对直接命中缓存。
// 判据都是「同步调用期间有没有起子进程」：数 child_process 同步 API 的调用次数，不看墙钟。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

const SYNC_APIS = ['execFileSync', 'spawnSync', 'execSync'];
function fresh(t) {
  const childProcess = require('node:child_process');
  const modulePath = require.resolve('../core/owned-process');
  const originalModule = require.cache[modulePath];
  t.after(() => { require.cache[modulePath] = originalModule; });
  const sync = SYNC_APIS.map(name => t.mock.method(childProcess, name));
  delete require.cache[modulePath];
  return { owned: require('../core/owned-process'), syncCalls: () => sync.reduce((n, m) => n + m.mock.callCount(), 0) };
}
async function liveChild(t) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},20000)'], { stdio: 'ignore', windowsHide: true });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  t.after(() => child.kill());
  return child;
}

test('同步核对不起子进程：没缓存时立即抛「后台核对中」，同时在后台把它查好', async t => {
  const child = await liveChild(t);
  const { owned, syncCalls } = fresh(t);
  const t0 = Date.now();
  assert.throws(() => owned.startedAt(child.pid), err => err.code === 'BIRTH_PENDING');
  assert.throws(() => owned.matches(child.pid, Date.now()), err => err.code === 'BIRTH_PENDING' && /无法核对会话占用进程身份/.test(err.message));
  assert.ok(Date.now() - t0 < 200, '同步调用立即返回');
  assert.equal(syncCalls(), 0, '主线程上没有同步起子进程');
  // 后台那次查询完成后，同步核对就能命中缓存。
  await owned.prefetch([child.pid]);
  const birth = owned.startedAt(child.pid);
  assert.ok(Number.isFinite(birth) && birth > 0 && birth <= Date.now(), '后台查到了启动时间：' + birth);
  assert.equal(syncCalls(), 0);
});

test('prefetch 之后同步核对命中缓存；同一 PID 并发 prefetch 只查一次', async t => {
  const child = await liveChild(t);
  const { owned, syncCalls } = fresh(t);
  await Promise.all([owned.prefetch([child.pid]), owned.prefetch([child.pid, child.pid])]);
  const birth = owned.startedAt(child.pid);
  assert.equal(owned.matches(child.pid, birth + 1000), true, '启动早于记录时刻：还是原来那个进程');
  assert.equal(owned.matches(child.pid, birth - 60_000), false, '启动晚于记录时刻：PID 被重用了');
  assert.equal(syncCalls(), 0, '全程没有同步起子进程');
});

test('prefetch 跳过本进程、非法 PID 和已退出的进程，不抛错', async t => {
  const { owned, syncCalls } = fresh(t);
  await owned.prefetch([process.pid, 0, -5, 1.5, null, 2147480000]);
  assert.equal(owned._births.size, 0);
  assert.equal(syncCalls(), 0);
});

test('自己的 PID 从来不起子进程', t => {
  const { owned, syncCalls } = fresh(t);
  const birth = owned.startedAt(process.pid);
  assert.equal(syncCalls(), 0, '本进程的启动时间来自 process.uptime()');
  assert.ok(Math.abs(birth - (Date.now() - process.uptime() * 1000)) < 1000);
});

test('注入的读取器仍然优先，缓存不许劫持它', () => {
  const { matches } = require('../core/owned-process');
  // 归属判定的可测性靠这个注入点；缓存只包在默认探测里，不能把它吃掉。
  assert.equal(matches(process.pid, Date.now() + 1000, () => 1), true);
  assert.equal(matches(process.pid, 500, () => 1000), false, '进程比记录更晚出生 = PID 被重用');
});

test('PID 被回收给读不到 StartTime 的系统服务时，仍能判出不是原进程', { skip: process.platform !== 'win32' && '只有 Windows 有这个权限差异' },
  async t => {
    const helper = require('../core/process-birth-helper');
    t.after(() => helper.stop());
    // 2026-11-23：重启后会话登记的后台 PID 被 svchost 捡走，Get-Process 读 StartTime
    // 拒绝访问，会话打开直接报「无法核对会话占用进程身份」。wininit 开机即起、对普通
    // 用户同样读不到 StartTime；管理员下第一条路就能读到，断言照样成立。
    const { execFileSync } = require('node:child_process');
    const pid = Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '(Get-CimInstance Win32_Process -Filter "Name=\'wininit.exe\'" | Select-Object -First 1).ProcessId'],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim());
    assert.ok(pid > 0, '找不到 wininit');
    const { startedAt, matches, prefetch } = require('../core/owned-process');
    await prefetch([pid]);
    const birth = startedAt(pid);
    assert.ok(Number.isFinite(birth) && birth > 0 && birth <= Date.now(), '系统进程的启动时间也要读得到：' + birth);
    assert.equal(matches(pid, birth - 60000), false, '登记早于它出生 = 号被回收，可以接管');
    assert.equal(matches(pid, birth + 60000), true, '登记晚于它出生 = 仍是原进程');
  });

test('常驻查询不可用时，后台退回一次性 powershell，读不到 StartTime 也走 CreationDate', { skip: process.platform !== 'win32' }, async t => {
  const helper = require('../core/process-birth-helper');
  t.mock.method(helper, 'birthAsync', async () => ({ ok: false }));
  const childProcess = require('node:child_process');
  const realExecFile = childProcess.execFile;
  const pid = await liveChild(t).then(c => c.pid);
  const expectedBirth = Date.UTC(2026, 10, 23, 1, 2, 3);
  const exec = t.mock.method(childProcess, 'execFile', (command, args, options, cb) => {
    assert.equal(command, 'powershell.exe');
    assert.equal(options.windowsHide, true);
    const fixture = `
      function Get-Process { throw 'StartTime access denied' }
      function Get-CimInstance($ClassName, $Filter) {
        if ($ClassName -ne 'Win32_Process' -or $Filter -ne 'ProcessId=${pid}') { throw 'Unexpected PID probe' }
        @{ CreationDate = [DateTimeOffset]::FromUnixTimeMilliseconds(${expectedBirth}).UtcDateTime }
      }
    `;
    return realExecFile(command, [...args.slice(0, -1), fixture + args.at(-1)], options, cb);
  });
  const { owned, syncCalls } = fresh(t);
  await owned.prefetch([pid]);
  assert.equal(owned.startedAt(pid), expectedBirth);
  assert.equal(exec.mock.callCount(), 1);
  assert.equal(syncCalls(), 0);
});
