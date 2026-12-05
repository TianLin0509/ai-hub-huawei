'use strict';
// 结束进程树时放过 Office／WPS 及其后代（core/office-safe-kill.js，2026-12-05 r7：一次快照共用，不再每个目标起 PowerShell）。
// 真机用例用无窗口的 PING.EXE 代替 POWERPNT（images 传 PING），不碰真实 Office；所有子进程无窗口。
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const osk = require('../core/office-safe-kill');
const { isOfficeImage, planTreeKill, killTreeSparingOffice, killTreeSparingOfficeSync, primeSnapshot, resetSnapshot } = osk;

const WIN = process.platform === 'win32';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
async function until(fn, timeoutMs = 8000) { const end = Date.now() + timeoutMs; while (Date.now() < end) { if (await fn()) return true; await sleep(50); } return !!(await fn()); }

test('Office／WPS 映像名：完整名匹配，大小写不敏感，只是包含字样的不算', () => {
  for (const n of ['POWERPNT.EXE', 'winword.exe', 'EXCEL', 'wpp.exe', 'et.exe', 'wps.exe']) assert.equal(isOfficeImage(n), true, n);
  for (const n of ['my-excel-tool.exe', 'powerpnt-helper.exe', 'node.exe', 'set.exe', '']) assert.equal(isOfficeImage(n), false, n);
});

test('按快照定结束方式：没有 Office 走 /T；有 Office 时非 Office 后代自底向上、根在最后，Office 子树跳过', () => {
  const rows = [
    { pid: 10, ppid: 1, birth: 100000, name: 'node.exe' },
    { pid: 11, ppid: 10, birth: 100100, name: 'cmd.exe' },
    { pid: 12, ppid: 11, birth: 100200, name: 'python.exe' },
    { pid: 13, ppid: 10, birth: 100300, name: 'POWERPNT.EXE' },
    { pid: 14, ppid: 13, birth: 100400, name: 'splwow64.exe' },
    { pid: 15, ppid: 10, birth: 1, name: 'old-recycled-ppid.exe' }, // 出生早于父进程：父 PID 是复用的，不算孩子
  ];
  assert.deepEqual(planTreeKill(10, rows), { mode: 'each', pids: [12, 11, 10] });
  assert.deepEqual(planTreeKill(11, rows), { mode: 'tree' });
  assert.deepEqual(planTreeKill(99, rows), { mode: 'tree' }, '目标不在快照里：照旧 /T');
  assert.deepEqual(planTreeKill(13, rows), { mode: 'office-root' });
});

test('快照取不到：返回 null 交给调用方照旧 taskkill /T（不再「只杀根并算成功」），并写日志', async () => {
  const logs = [];
  assert.equal(killTreeSparingOfficeSync(123, { platform: 'win32', snapshot: () => null, log: l => logs.push(l) }), null);
  assert.equal(await killTreeSparingOffice(123, { platform: 'win32', snapshot: async () => null, log: l => logs.push(l) }), null);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /退回 taskkill \/T/);
  assert.equal(await killTreeSparingOffice(123, { platform: 'linux' }), null);
});

const ROOT = `
const { spawn } = require('child_process');
// detached：PING 有自己的控制台。真 POWERPNT 是窗口程序、不挂在父进程的控制台上；不 detached 的 PING 会随父进程的 conhost 一起结束。
const ping = spawn('ping', ['-n', '120', '127.0.0.1'], { detached: true, stdio: 'ignore', windowsHide: true });
const node = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
process.stdout.write('ping ' + ping.pid + '\\nnode ' + node.pid + '\\n');
setInterval(() => {}, 1000);`;
function spawnRoot(t) {
  const proc = spawn(process.execPath, ['-e', ROOT], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const pids = {};
  let buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', c => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = buf.slice(0, i).match(/^(ping|node) (\d+)/); buf = buf.slice(i + 1); if (m) pids[m[1]] = Number(m[2]); } });
  t.after(() => { for (const pid of [proc.pid, pids.ping, pids.node]) { try { if (pid) process.kill(pid); } catch { /* 已结束 */ } } });
  return { pid: proc.pid, pids };
}

for (const sync of [false, true]) {
  test(`有 Office 在树里（${sync ? '同步' : '异步'}）：结束根和其他子孙，Office（PING 代替）留下`, { skip: !WIN }, async t => {
    resetSnapshot();
    const r = spawnRoot(t);
    assert.ok(await until(() => r.pids.ping && r.pids.node));
    const opts = { images: ['PING'] };
    const ok = sync ? killTreeSparingOfficeSync(r.pid, opts) : await killTreeSparingOffice(r.pid, opts);
    assert.equal(ok, true);
    assert.ok(await until(() => !alive(r.pid) && !alive(r.pids.node)), '根和 node 子进程已结束');
    await sleep(300);
    assert.ok(alive(r.pids.ping), 'PING 仍在');
  });
}

test('退出耗时量化：10 个目标、树里都有 Office（PING 代替）——快照 1 次 + 逐个结束，总耗时 ≤3 秒', { skip: !WIN }, async t => {
  resetSnapshot();
  const roots = Array.from({ length: 10 }, () => spawnRoot(t));
  assert.ok(await until(() => roots.every(r => r.pids.ping && r.pids.node), 15000));
  const t0 = Date.now();
  assert.equal(await primeSnapshot({ holdMs: 15000 }), true, '退出开始时取一次快照');
  const tPrime = Date.now() - t0;
  for (const r of roots) assert.equal(killTreeSparingOfficeSync(r.pid, { images: ['PING'] }), true);
  const total = Date.now() - t0;
  t.diagnostic(`快照 ${tPrime} ms，10 个目标合计 ${total} ms`);
  assert.ok(total <= 3000, `总耗时 ${total} ms`);
  assert.ok(await until(() => roots.every(r => !alive(r.pid) && !alive(r.pids.node))), '10 个根和它们的 node 全部结束');
  assert.ok(roots.every(r => alive(r.pids.ping)), '10 个 PING 都在');
  resetSnapshot();
});

test('PowerShell 结束脚本：整机枚举为空时只结束根且不碰 Office 根；根的创建时间读不到时用 StartTime 兜底', () => {
  const lines = osk.treeKillStatements('123');
  const script = lines.join('\n');
  assert.match(script, /if \(\$oall\.Count -eq 0\) \{ foreach \(\$or in \$oroots\) \{ \$og = Get-Process -Id \(\[int\]\$or\); if \(\$og -and -not \(\(\$og\.ProcessName \+ '\.exe'\) -match \$ore\)\)/);
  assert.match(script, /if \(-not \$oknown\[\$ori\]\) \{ \$og = Get-Process -Id \$ori; if \(\$og\) \{ \$oknown\[\$ori\] = \$og\.StartTime \}/);
});

test('快照取失败也记住：之后 10 个目标直接退回 /T，不再各等一次超时（总耗时量化）', { skip: !WIN }, () => {
  resetSnapshot();
  const t0 = Date.now();
  let calls = 0;
  const failRun = () => { calls++; const end = Date.now() + 200; while (Date.now() < end) { /* 模拟超时前的等待 */ } return { status: null }; };
  assert.equal(osk.snapshotSync({ run: failRun }), null);
  const logs = [];
  for (let i = 0; i < 10; i++) assert.equal(killTreeSparingOfficeSync(100000 + i, { log: l => logs.push(l) }), null);
  const total = Date.now() - t0;
  assert.equal(calls, 1, '只取了一次');
  assert.equal(logs.length, 10);
  assert.ok(total < 1000, `快照失败 + 10 个目标合计 ${total} ms`);
  resetSnapshot();
});

test('逐个结束前核对：PID 已被复用（出生时间对不上）或换了映像名的跳过，只结束身份对得上的', () => {
  const plan = [
    { pid: 60, ppid: 1, birth: 100000, name: 'node.exe' },
    { pid: 61, ppid: 60, birth: 100100, name: 'claude.exe' },
    { pid: 62, ppid: 60, birth: 100200, name: 'python.exe' },
    { pid: 63, ppid: 60, birth: 100300, name: 'POWERPNT.EXE' },
  ];
  const verify = [
    { pid: 60, ppid: 1, birth: 100000, name: 'node.exe' },
    { pid: 61, ppid: 4, birth: 900000, name: 'claude.exe' },   // 同号新进程（出生时间不同）
    { pid: 62, ppid: 4, birth: 100200, name: 'WINWORD.EXE' },  // 同号换了映像名
    { pid: 63, ppid: 60, birth: 100300, name: 'POWERPNT.EXE' },
  ];
  const killed = [], logs = [], seeds = [];
  const take = (opts = {}) => (opts.maxAge === osk.VERIFY_MAX_AGE_MS ? verify : plan);
  const ok = killTreeSparingOfficeSync(60, { platform: 'win32', snapshot: take, kill: pid => killed.push(pid), alive: () => false,
    log: l => logs.push(l), followUp: x => seeds.push(...(x.seeds || [])) });
  assert.equal(ok, true);
  assert.deepEqual(killed, [60]);
  assert.match(logs.join('\n'), /62,61/);
  assert.deepEqual(seeds.map(x => x.pid), [60], '结束后由后台补一轮（收快照后新生的子孙）');
});

test('核对快照取不到：不冒误杀的险，整棵树交给后台（逐个核对身份），返回 false', () => {
  const rows = [{ pid: 70, ppid: 1, birth: 10, name: 'node.exe' }, { pid: 71, ppid: 70, birth: 20, name: 'POWERPNT.EXE' }];
  const bg = [], killed = [];
  const ok = killTreeSparingOfficeSync(70, { platform: 'win32', snapshot: (opts = {}) => (opts.maxAge === osk.VERIFY_MAX_AGE_MS ? null : rows),
    kill: pid => killed.push(pid), log: () => {}, followUp: x => bg.push(x) });
  assert.equal(ok, false);
  assert.deepEqual(killed, []);
  assert.deepEqual(bg.map(x => x.roots), [[70]]);
});
