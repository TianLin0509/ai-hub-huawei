'use strict';
// Issue #122：底栏硬盘读数不再只认 C、D——枚举本机全部本地固定盘（不含网络盘、光驱、U 盘），
// 底栏最多显示 3 块（C 盘、Hub 所在盘、其余按使用率高的优先），其余进悬停提示；只有 C、D 的人外观不变。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSystemTelemetry, localDiskRoots, parseFixedDrives } = require('../core/system-telemetry');
const { pickStripVolumes } = require('../core/disk-strip-pick');

const stat = pctUsed => ({ bsize: 1, blocks: 100, bavail: 100 - pctUsed });
const C = 'C:\\';
const D = 'D:\\';
const E = 'E:\\';
const F = 'F:\\';
const G = 'G:\\';

test('解析 PowerShell 输出的固定盘清单', () => {
  assert.deepEqual(parseFixedDrives(`${C}\r\n${E}\r\nd:\\\r\n\r\n`), [C, D, E]);
  assert.deepEqual(parseFixedDrives(''), []);
  assert.deepEqual(parseFixedDrives('garbage\n'), []);
});

test('盘符清单：枚举成功用固定盘（加 Hub 所在盘），失败退回 C、D', () => {
  assert.deepEqual(localDiskRoots('C:\\x', 'win32', [C, E]), [C, E], '没有 D 盘就不硬塞 D');
  assert.deepEqual(localDiskRoots('F:\\hub', 'win32', [C, E]), [C, E, F]);
  assert.deepEqual(localDiskRoots('C:\\x', 'win32', []), [C, D]);
  assert.deepEqual(localDiskRoots('C:\\x', 'win32', null), [C, D]);
});

test('采样：E 盘被读到；枚举结果缓存、隐藏窗口', async () => {
  const calls = [];
  const execFile = async (file, args, options) => { calls.push({ file, options }); return { stdout: `${C}\r\n${D}\r\n${E}\r\n` }; };
  const stats = { [C]: stat(50), [D]: stat(70), [E]: stat(30) };
  let t = 0;
  const telemetry = createSystemTelemetry({ platform: 'win32', cwd: () => 'C:\\hub', execFile, now: () => t, statfs: async root => stats[root] });
  const disk = await telemetry.sampleDisk();
  assert.deepEqual(disk.volumes.map(v => [v.root, v.usagePct]), [[C, 50], [D, 70], [E, 30]]);
  assert.equal(disk.root, C);
  t += 120_000; // 硬盘读数过期，盘符清单仍在缓存内
  await telemetry.sampleDisk();
  assert.equal(calls.length, 1, '盘符清单缓存 10 分钟，不每分钟起进程');
  assert.equal(calls[0].file, 'powershell.exe');
  assert.equal(calls[0].options.windowsHide, true);
});

test('枚举失败：照旧看 C、D', async () => {
  const stats = { [C]: stat(50), [D]: stat(70), [E]: stat(30) };
  const telemetry = createSystemTelemetry({ platform: 'win32', cwd: () => 'C:\\hub', statfs: async root => stats[root],
    execFile: async () => { throw new Error('timeout'); } });
  assert.deepEqual((await telemetry.sampleDisk()).volumes.map(v => v.root), [C, D]);
});

test('非 Windows 不起 PowerShell', async () => {
  let called = false;
  const telemetry = createSystemTelemetry({ platform: 'linux', cwd: () => '/home/u', statfs: async () => stat(10),
    execFile: async () => { called = true; return { stdout: '' }; } });
  await telemetry.sampleDisk();
  assert.equal(called, false);
});

test('底栏挑盘：≤3 块全显示且顺序不变；多于 3 块留 C、Hub 所在盘、其余最满的', () => {
  const v = (root, usagePct) => ({ root, usagePct });
  const two = [v(C, 50), v(D, 70)];
  assert.deepEqual(pickStripVolumes(two, C), { shown: two, hidden: [] }, '只有 C、D 的人不变');
  const five = [v(C, 20), v(D, 40), v(E, 95), v(F, 10), v(G, 60)];
  const fromF = pickStripVolumes(five, F);
  assert.deepEqual(fromF.shown.map(x => x.root), [C, E, F]);
  assert.deepEqual(fromF.hidden.map(x => x.root), [D, G]);
  const fromC = pickStripVolumes(five, C);
  assert.deepEqual(fromC.shown.map(x => x.root), [C, E, G], 'Hub 在 C 时第二、三块给最满的');
});
