'use strict';
// startedAt() 是同步 spawn 一次 powershell（wmic 在 Win11 26200 已被移除，实测
// ENOENT），2026-09-22 实测 342~688 ms，而且跑在 Electron 主进程上 —— 这段时间
// 界面完全不响应。一次「打开被中断的原生会话」最坏会对同一批 PID 问六次：
// claude 的 _start 两次、claimThread 两次、session-open-ownership 两次。
// 进程的启动时间不会变，所以同一个 PID 在短时间内只该真正探一次。
//
// 这里不打假 probe：真实探测照跑，只在 execFileSync 外面套一层计数，
// 用调用次数证明「第二次没有再 spawn 进程」，不依赖机器快慢。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { startedAt, matches } = require('../core/owned-process');
// 常驻 PowerShell（core/process-birth-helper.js）起不来时退回下面这条一次性 powershell 的旧路径；这里的用例核对的就是这条退路，
// 所以把常驻查询设成「不可用」。常驻查询本身见 unit-process-birth-helper / unit-process-birth-prewarm。
const helper = require('../core/process-birth-helper');
const useLegacyProbe = t => t.mock.method(helper, 'birthSync', () => ({ ok: false, reason: 'unavailable' }));

test('Windows probe falls back to CreationDate when StartTime is inaccessible', { skip: process.platform !== 'win32' }, t => {
  useLegacyProbe(t);
  const childProcess = require('node:child_process');
  const realExec = childProcess.execFileSync;
  const pid = 432121;
  const expectedBirth = Date.UTC(2026, 10, 23, 1, 2, 3);
  const modulePath = require.resolve('../core/owned-process');
  const originalModule = require.cache[modulePath];
  t.after(() => { require.cache[modulePath] = originalModule; });
  const exec = t.mock.method(childProcess, 'execFileSync', (command, args, options) => {
    assert.equal(command, 'powershell.exe');
    assert.equal(options.windowsHide, true);
    const fixture = `
      function Get-Process { throw 'StartTime access denied' }
      function Get-CimInstance($ClassName, $Filter) {
        if ($ClassName -ne 'Win32_Process' -or $Filter -ne 'ProcessId=${pid}') { throw 'Unexpected PID probe' }
        @{ CreationDate = [DateTimeOffset]::FromUnixTimeMilliseconds(${expectedBirth}).UtcDateTime }
      }
    `;
    return realExec(command, [...args.slice(0, -1), fixture + args.at(-1)], options);
  });
  delete require.cache[modulePath];
  const probe = require('../core/owned-process').startedAt;
  assert.equal(probe(pid), expectedBirth);
  assert.equal(probe(pid), expectedBirth);
  assert.equal(exec.mock.callCount(), 1);
});

// 判据是「第二次没有再 spawn 进程」：数真实 execFileSync 的调用次数（透传给真实实现），不看墙钟。
function freshWithSpawnCounter(t) {
  const childProcess = require('node:child_process');
  const modulePath = require.resolve('../core/owned-process');
  const originalModule = require.cache[modulePath];
  t.after(() => { require.cache[modulePath] = originalModule; });
  const exec = t.mock.method(childProcess, 'execFileSync');
  delete require.cache[modulePath];
  return { probe: require('../core/owned-process').startedAt, exec };
}

test('同一个 PID 的启动时间在短时间内只探一次', { skip: process.platform !== 'win32' && '只有 Windows 走 powershell 探测' },
  async t => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},8000)'], { stdio: 'ignore', windowsHide: true });
    try {
      await new Promise(resolve => setTimeout(resolve, 50));
      useLegacyProbe(t);
      const { probe, exec } = freshWithSpawnCounter(t);
      const birth = probe(child.pid);
      const spawnsAfterFirst = exec.mock.callCount();
      const again = probe(child.pid);

      assert.ok(Number.isFinite(birth) && birth > 0, '第一次必须真的拿到启动时间：' + birth);
      assert.equal(spawnsAfterFirst, 1, '第一次真的探了一次');
      assert.equal(again, birth, '缓存命中不能改变答案');
      assert.equal(exec.mock.callCount(), 1, '第二次仍然 spawn 了进程');
    } finally { child.kill(); }
  });

test('自己的 PID 从来不 spawn 进程', t => {
  const { probe, exec } = freshWithSpawnCounter(t);
  const birth = probe(process.pid);
  assert.equal(exec.mock.callCount(), 0, '本进程的启动时间来自 process.uptime()');
  assert.ok(Math.abs(birth - (Date.now() - process.uptime() * 1000)) < 1000);
});

test('注入的读取器仍然优先，缓存不许劫持它', () => {
  // 归属判定的可测性靠这个注入点；缓存只包在默认探测里，不能把它吃掉。
  assert.equal(matches(process.pid, Date.now() + 1000, () => 1), true);
  assert.equal(matches(process.pid, 500, () => 1000), false, '进程比记录更晚出生 = PID 被重用');
});

test('PID 被回收给读不到 StartTime 的系统服务时，仍能判出不是原进程', { skip: process.platform !== 'win32' && '只有 Windows 有这个权限差异' },
  async t => {
    // 常驻查询冷时同步核对走旧的一次性 powershell（5 秒上限，复审 r2）；并发跑测试时旧路径可能超时，先异步热起来再验。
    t.after(() => helper.stop());
    await helper.warmAsync({ timeoutMs: 30000 });
    // 2026-11-23：重启后会话登记的后台 PID 被 svchost 捡走，Get-Process 读 StartTime
    // 拒绝访问，会话打开直接报「无法核对会话占用进程身份」。wininit 开机即起、对普通
    // 用户同样读不到 StartTime；管理员下第一条路就能读到，断言照样成立。
    const { execFileSync } = require('node:child_process');
    const pid = Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '(Get-CimInstance Win32_Process -Filter "Name=\'wininit.exe\'" | Select-Object -First 1).ProcessId'],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim());
    assert.ok(pid > 0, '找不到 wininit');
    const birth = startedAt(pid);
    assert.ok(Number.isFinite(birth) && birth > 0 && birth <= Date.now(), '系统进程的启动时间也要读得到：' + birth);
    assert.equal(matches(pid, birth - 60000), false, '登记早于它出生 = 号被回收，可以接管');
    assert.equal(matches(pid, birth + 60000), true, '登记晚于它出生 = 仍是原进程');
  });
