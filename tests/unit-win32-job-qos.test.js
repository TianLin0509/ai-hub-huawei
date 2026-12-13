'use strict';
// Windows 分层 Job Object + EcoQoS（core/win32-job-qos.js + scripts/win32-job-qos.cs）真实内核验证（2026-11-23 P2）。
// 每个用例都用一个独立的「持有者」子进程代替 Hub 主进程持有盒子句柄：用例结束结束持有者，内核会把它名下的盒子全部清掉，
// 测试不留残余进程。所有子进程无窗口（windowsHide）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { createWin32JobQos, getWin32JobQos, brokerScript } = require('../core/win32-job-qos');

const WIN = process.platform === 'win32';
const SCRIPT = path.join(__dirname, '..', 'scripts', 'win32-job-qos.ps1');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
async function until(fn, timeoutMs = 8000, stepMs = 50) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (await fn()) return true; await sleep(stepMs); }
  return !!(await fn());
}
const quietLogger = { warn() {}, info() {}, log() {} };

// 「根进程」：起来先派生一个脱离父进程（detached）的孙进程，之后每收到一行 stdin 再派生一个；每个孙进程号打印一行。
const ROOT_CODE = `
const { spawn } = require('child_process');
const kid = () => { const c = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore', windowsHide: true }); c.unref(); process.stdout.write('kid ' + c.pid + '\\n'); };
kid();
process.stdin.on('data', () => kid());
setInterval(() => {}, 1000);`;

function spawnRoot(t) {
  const proc = spawn(process.execPath, ['-e', ROOT_CODE], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const kids = [];
  let buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', chunk => { buf += chunk; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = buf.slice(0, i).match(/^kid (\d+)/); buf = buf.slice(i + 1); if (m) kids.push(Number(m[1])); } });
  t.after(() => { for (const pid of [proc.pid, ...kids]) { try { process.kill(pid); } catch { /* 已结束 */ } } });
  return { proc, kids, pid: proc.pid, startedAt: Date.now(), spawnKid: () => proc.stdin.write('x\n') };
}
function spawnHolder(t) {
  const holder = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true, stdio: 'ignore' });
  t.after(() => { try { holder.kill(); } catch { /* 已结束 */ } });
  return holder;
}
function makeQos(t, holder, options = {}) {
  const qos = createWin32JobQos({ ownerPid: holder.pid, scriptPath: SCRIPT, logger: quietLogger, env: {}, spareFirstMs: 0, ...options });
  t.after(() => qos.shutdownSync());
  return qos;
}
async function settle(qos, key) { const e = qos.get(key); assert.ok(e, 'entry exists'); await until(() => qos.get(key)?.state !== 'pending', 45000); return qos.get(key); }
function handleCount(pid) {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).HandleCount`], { windowsHide: true, encoding: 'utf8' });
  return Number(String(out).trim());
}

test('分层隔离：结束 A 盒只收 A 的根与脱离的孙进程，B 盒（模拟共享 serve）根与孙进程全部存活', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder);
  const a = spawnRoot(t), b = spawnRoot(t);
  await until(() => a.kids.length >= 1 && b.kids.length >= 1);
  const keyA = qos.assign('pty:session-a', a.pid, { expectedStartMs: a.startedAt });
  const keyB = qos.assign('serve:account-b', b.pid, { expectedStartMs: b.startedAt });
  assert.match(keyA, /^pty:session-a:\d+$/);
  assert.match(keyB, /^serve:account-b:\d+$/);
  assert.equal((await settle(qos, keyA)).state, 'active');
  assert.equal((await settle(qos, keyB)).state, 'active');
  // 绑定之后再派生的孙进程自动进盒；绑定之前就有的由 assign 一并收进盒（descendants）。
  a.spawnKid(); b.spawnKid();
  await until(() => a.kids.length >= 2 && b.kids.length >= 2);
  for (const pid of [a.kids[0], a.kids[1]]) assert.equal((await qos.request('inJob', { jobHandle: qos.get(keyA).handle, pid })).inJob, true, `A 孙进程 ${pid} 在 A 盒`);
  assert.equal((await qos.request('inJob', { jobHandle: qos.get(keyA).handle, pid: b.pid })).inJob, false, 'B 根不在 A 盒');
  const res = await qos.terminate(keyA);
  assert.equal(res.ok, true);
  assert.equal(res.terminated, true);
  assert.ok(await until(() => ![a.pid, ...a.kids].some(alive)), 'A 根与全部孙进程已结束');
  assert.ok([b.pid, ...b.kids].every(alive), 'B 根与孙进程全部存活');
  assert.equal(qos.get(keyA), null);
  assert.equal(qos.get(keyB).state, 'active');
  await qos.terminate(keyB);
  assert.ok(await until(() => ![b.pid, ...b.kids].some(alive)));
});

test('Hub 硬崩：broker 空闲退出后盒子仍在（稳态 0 MB），强杀持有者后内核自动清掉盒里的根与脱离孙进程', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder, { idleExitMs: 300 });
  const b = spawnRoot(t);
  await until(() => b.kids.length >= 1);
  const key = qos.assign('serve:account', b.pid, { expectedStartMs: b.startedAt });
  assert.equal((await settle(qos, key)).state, 'active');
  b.spawnKid();
  await until(() => b.kids.length >= 2);
  const brokerPid = qos.brokerPid();
  assert.ok(brokerPid > 0);
  assert.ok(await until(() => qos.brokerPid() === 0 && !alive(brokerPid), 10000), 'broker 空闲后自己退出');
  await sleep(300);
  assert.ok([b.pid, ...b.kids].every(alive), 'broker 退出不影响盒里进程');
  holder.kill();
  assert.ok(await until(() => ![b.pid, ...b.kids].some(alive), 10000), '持有者一死，盒里进程全部被内核结束');
});

test('PID 复用防护：启动时间对不上时拒绝绑定、拒绝改 EcoQoS，进程毫发无损', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder);
  const r = spawnRoot(t);
  const key = qos.assign('pty:reused', r.pid, { expectedStartMs: Date.now() - 3600_000 });
  assert.ok(key);
  const res = await qos.get(key) && (await until(() => !qos.get(key), 45000));
  assert.ok(res, '绑定失败后条目移除');
  assert.equal(qos.stats().failed, 1);
  const eco = await qos.setPidEco('search', r.pid, { expectedStartMs: Date.now() - 3600_000, enabled: true });
  assert.equal(eco.ok, false);
  assert.equal(eco.code, 'start-mismatch');
  assert.equal(qos.pidEcoOn('search'), false);
  const described = (await qos.request('describe', { pid: r.pid })).process;
  assert.equal(described.controlMask, 0, '没有被施加 EcoQoS');
  assert.ok(alive(r.pid));
  assert.equal(qos.terminate(key) instanceof Promise, true);
  assert.equal((await qos.terminate(key)).code, 'unknown-key');
});

test('异步竞态：assign 还没回来就 terminate，拿到句柄立刻补发结束，零句柄泄漏、目标被清理', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder);
  // 先热一次 broker，持有者句柄数基线稳定后再计。
  await qos.request('ping');
  const before = handleCount(holder.pid);
  const roots = [];
  for (let i = 0; i < 6; i++) {
    const r = spawnRoot(t);
    await until(() => r.kids.length >= 1);
    const key = qos.assign('task:race-' + i, r.pid, { expectedStartMs: r.startedAt });
    assert.equal(qos.get(key).state, 'pending');
    const res = await qos.terminate(key); // 同一拍内结束
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.terminated, true);
    assert.equal(qos.get(key), null);
    roots.push(r);
  }
  assert.ok(await until(() => !roots.some(r => [r.pid, ...r.kids].some(alive))), '全部根和孙进程已结束');
  const after = handleCount(holder.pid);
  assert.ok(after - before <= 2, `持有者句柄数 ${before} → ${after}，没有泄漏 6 个盒子句柄`);
  assert.equal(qos.list().length, 0);
});

const PRIO = os.constants.priority;
// 本机算力账本（machine_slots v1.11 起）把登记任务的整棵进程树关进「优先级最高到低于正常」的作业对象，
// 盒内把进程设回正常优先级会被内核静默忽略（实测设完读回仍是低于正常）。下面三条用例验证的是「正常优先级被降速、
// 再抬回正常」，这个前提在账本作业里根本造不出来：设完读回不是正常就明确跳过并写明原因（绿区、本机直接跑照常验证），
// 而不是让它每次都报成偶发失败。
function normalBaseline(t, pids) {
  for (const pid of pids) os.setPriority(pid, PRIO.PRIORITY_NORMAL);
  if (pids.every(pid => os.getPriority(pid) === PRIO.PRIORITY_NORMAL)) return true;
  const prios = pids.map(pid => `${pid}=${os.getPriority(pid)}`).join(', ');
  t.diagnostic(`跳过原因：设成正常优先级后读回 ${prios}（0 才是正常），测试进程树被作业对象限制；在绿区或本机直跑可完整验证`);
  t.skip(`当前测试进程树被作业对象限制在低于正常优先级（MACHINE_SLOTS_CONFINED=${process.env.MACHINE_SLOTS_CONFINED || '未设'}），无法构造正常优先级前提`);
  return false;
}
async function rowsOf(qos, key) { return (await qos.request('inspect', { jobHandle: qos.get(key).handle })).processes.filter(p => p.open); }

test('EcoQoS：正常优先级的整盒开启 → 同步唤醒根进程 → 异步全量恢复；相同状态不重复唤醒 broker', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder, { idleExitMs: 400 });
  const r = spawnRoot(t);
  await until(() => r.kids.length >= 1);
  // 不依赖测试运行环境的优先级：显式设成正常再测「降了再抬回」；账本作业里设不回正常时跳过（见 normalBaseline）。
  if (!normalBaseline(t, [r.pid, ...r.kids])) return;
  const key = qos.assign('pty:eco', r.pid, { expectedStartMs: r.startedAt });
  await settle(qos, key);
  const on = await qos.setJobEco(key, true);
  assert.equal(on.ok, true, JSON.stringify(on));
  assert.ok(on.processes >= 2 && on.applied === on.processes && on.failed === 0, JSON.stringify(on));
  let rows = await rowsOf(qos, key);
  const normalAtStart = rows.filter(p => [r.pid, ...r.kids].includes(p.pid)).map(p => p.pid);
  for (const p of rows) { assert.equal(p.controlMask, 1); assert.equal(p.stateMask, 1); assert.equal(p.priorityClass, 0x4000, `pid ${p.pid} BELOW_NORMAL`); }
  assert.ok(qos.get(key).lowered.includes(`${r.pid}:${qos.get(key).startMs}`), '根进程记在「被我们降过」的清单里');
  assert.equal((await qos.setJobEco(key, true)).unchanged, true, '重复开启短路');
  const t0 = process.hrtime.bigint();
  assert.equal(qos.wake(key), true);
  const wakeUs = Number(process.hrtime.bigint() - t0) / 1000;
  assert.equal(os.getPriority(r.pid), PRIO.PRIORITY_NORMAL, '唤醒返回时根进程已回到正常优先级');
  const raiseUs = qos.stats().lastRaiseUs;
  assert.ok(raiseUs < 2000, `抬回优先级耗时 ${raiseUs}µs`);
  t.diagnostic(`同步唤醒：抬回根进程优先级 ${raiseUs.toFixed(1)}µs，整个 wake() 调用 ${wakeUs.toFixed(1)}µs`);
  assert.ok(await until(async () => {
    rows = await rowsOf(qos, key);
    return rows.every(p => p.controlMask === 0 && p.stateMask === 0) && rows.filter(p => normalAtStart.includes(p.pid)).every(p => p.priorityClass === 0x20);
  }), '整盒 EcoQoS 清除、被降过的进程回到正常');
  assert.equal(qos.get(key).dirty, false);
  assert.deepEqual(qos.get(key).lowered, []);
  assert.ok(await until(() => qos.brokerPid() === 0, 8000));
  const spawns = qos.stats().spawns;
  assert.equal((await qos.setJobEco(key, false)).unchanged, true);
  assert.equal(qos.wake(key), false, '没在降速时唤醒是空操作');
  assert.equal(qos.restoreAllEco(), 0);
  assert.equal(qos.stats().spawns, spawns, '没有为相同状态重新启动 broker');
  await qos.terminate(key);
});

test('EcoQoS 基线保护：本来就是低于正常的进程（算力账本长任务、手动降权的仿真），开关一轮后仍是低于正常', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder);
  const r = spawnRoot(t);
  await until(() => r.kids.length >= 1);
  for (const pid of [r.pid, ...r.kids]) os.setPriority(pid, PRIO.PRIORITY_BELOW_NORMAL);
  const key = qos.assign('pty:baseline', r.pid, { expectedStartMs: r.startedAt });
  await settle(qos, key);
  const on = await qos.setJobEco(key, true);
  assert.equal(on.ok, true);
  const loweredPids = on.lowered.split(',').filter(Boolean).map(x => Number(x.split(':')[0]));
  assert.ok(![r.pid, ...r.kids].some(pid => loweredPids.includes(pid)), `根与孙进程都不是我们降的（${on.lowered}）`);
  assert.equal(qos.wake(key), true);
  assert.equal(os.getPriority(r.pid), PRIO.PRIORITY_BELOW_NORMAL, '同步唤醒不抬不是我们降的根');
  let rows;
  assert.ok(await until(async () => { rows = await rowsOf(qos, key); return rows.every(p => p.controlMask === 0); }));
  for (const pid of [r.pid, ...r.kids]) assert.equal(rows.find(p => p.pid === pid).priorityClass, 0x4000, `pid ${pid} 保持 BELOW_NORMAL`);
  await qos.terminate(key);
});

test('EcoQoS 后台高 CPU 保护：盒里有进程在满负荷算（>20% 单核）时这轮不降速，10 分钟内不再试', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder);
  const busy = spawn(process.execPath, ['-e', 'for(;;){}'], { windowsHide: true, stdio: 'ignore' });
  t.after(() => { try { busy.kill(); } catch { /* 已结束 */ } });
  const key = qos.assign('pty:busy', busy.pid, { expectedStartMs: Date.now() });
  await settle(qos, key);
  const res = await qos.setJobEco(key, true);
  assert.equal(res.ok, true);
  assert.equal(res.skipped, 'cpu-busy', JSON.stringify(res));
  t.diagnostic(`盒内 CPU ${res.cpuPercent}% 单核`);
  assert.equal(qos.isEco(key), false);
  assert.equal((await rowsOf(qos, key))[0].controlMask, 0, '没有施加 EcoQoS');
  assert.equal((await qos.setJobEco(key, true)).skipped, 'cpu-busy', '冷却期内直接跳过，不再测');
  assert.equal(qos.stats().cpuSkips, 1);
  await qos.terminate(key);
});

test('EcoQoS 恢复失败不丢账：broker 起不来时保持「未落实」，熔断解除后 restoreAllEco 重试成功', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  let failSpawn = false;
  const spawnImpl = (...args) => { if (failSpawn) throw new Error('simulated spawn block'); return spawn(...args); };
  const qos = makeQos(t, holder, { idleExitMs: 200, brokerRetryMs: 300, dirtyRetryMs: 60_000, spawnImpl });
  const r = spawnRoot(t);
  await until(() => r.kids.length >= 1);
  const key = qos.assign('pty:dirty', r.pid, { expectedStartMs: r.startedAt });
  await settle(qos, key);
  assert.equal((await qos.setJobEco(key, true)).ok, true);
  assert.ok(await until(() => qos.brokerPid() === 0, 8000), 'broker 空闲退出');
  failSpawn = true;
  assert.equal(qos.wake(key), true);
  await until(() => qos.get(key).dirty === true && qos.get(key).eco === false);
  await sleep(50);
  assert.equal(qos.get(key).dirty, true, '恢复没落实：记为 dirty');
  assert.equal(qos.wake(key), false, '限速：不会每次输入都去拉 broker');
  failSpawn = false;
  await sleep(350); // 熔断解除
  assert.equal(qos.restoreAllEco(), 1, '关模式时强制重试');
  assert.ok(await until(async () => qos.get(key).dirty === false && (await rowsOf(qos, key)).every(p => p.controlMask === 0), 45000), '重试后整盒恢复');
  await qos.terminate(key);
});

test('setPidEco 开关重叠：开、关、开连发不等回包，代次保护下最终状态与最后一次一致', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder);
  const r = spawnRoot(t);
  const opts = { expectedStartMs: r.startedAt, priority: false };
  const p1 = qos.setPidEco('s', r.pid, { ...opts, enabled: true });
  const p2 = qos.setPidEco('s', r.pid, { ...opts, enabled: false });
  const p3 = qos.setPidEco('s', r.pid, { ...opts, enabled: true });
  await Promise.all([p1, p2, p3]);
  assert.equal(qos.pidEcoOn('s'), true, '记录没被前两次的回包删掉');
  assert.equal((await qos.request('describe', { pid: r.pid })).process.controlMask, 1);
  const q1 = qos.setPidEco('s', r.pid, { ...opts, enabled: false });
  const q2 = qos.setPidEco('s', r.pid, { ...opts, enabled: true });
  const q3 = qos.setPidEco('s', r.pid, { ...opts, enabled: false });
  await Promise.all([q1, q2, q3]);
  assert.equal(qos.pidEcoRecord('s'), null);
  assert.equal((await qos.request('describe', { pid: r.pid })).process.controlMask, 0);
});

test('出生时间上界：晚于观察时刻出生的进程（号码复用）拒绝绑定；出生时间窗外也拒绝', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder);
  const r = spawnRoot(t);
  await sleep(300);
  const k1 = qos.assign('pty:late', r.pid, { maxStartMs: r.startedAt - 2000 });
  assert.ok(await until(() => !qos.get(k1), 45000), '比上界晚 2 秒出生：拒绝');
  const k2 = qos.assign('serve:early', r.pid, { minStartMs: r.startedAt + 5000, maxStartMs: r.startedAt + 8000 });
  assert.ok(await until(() => !qos.get(k2), 45000), '早于窗口：拒绝');
  const k3 = qos.assign('pty:ok', r.pid, { maxStartMs: Date.now() });
  assert.equal((await settle(qos, k3)).state, 'active', '上界之前出生：接受');
  assert.equal(qos.stats().failed, 2);
  await qos.terminate(k3);
});

// 盒内进程用 CREATE_BREAKAWAY_FROM_JOB 起子进程：默认（无 BREAKAWAY_OK）被拒绝访问；应急开关打开时允许。
const BREAKAWAY_PS = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class P2Breakaway {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct SI { public int cb; public string r; public string d; public string t; public int x, y, w, h, cx, cy, fa, f; public short sw, r2; public IntPtr r3, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr hp, ht; public int pid, tid; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string app, System.Text.StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref SI si, out PI pi);
  public static string Run(string exe) {
    SI si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); PI pi;
    bool ok = CreateProcessW(exe, new System.Text.StringBuilder("\\"" + exe + "\\" -e \\"setTimeout(()=>{},30000)\\""), IntPtr.Zero, IntPtr.Zero, false, 0x01000000 | 0x08000000, IntPtr.Zero, null, ref si, out pi);
    return ok ? ("ok " + pi.pid) : ("err " + Marshal.GetLastWin32Error());
  }
}
'@
[Console]::Out.WriteLine([P2Breakaway]::Run($args[0]))
`;
async function breakawayAttempt(t, env) {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder, { env });
  const file = path.join(os.tmpdir(), `p2-breakaway-${process.pid}-${Date.now()}.ps1`);
  fs.writeFileSync(file, BREAKAWAY_PS, 'utf8');
  t.after(() => { try { fs.unlinkSync(file); } catch { /* 已删 */ } });
  // 启动器先进盒，收到信号再跑 PowerShell（它在盒里创建）。
  const launcher = spawn(process.execPath, ['-e', `process.stdin.once('data',()=>{const r=require('child_process').spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',${JSON.stringify(file)},${JSON.stringify(process.execPath)}],{windowsHide:true,encoding:'utf8'});process.stdout.write(String(r.stdout||'').trim()+'\\n');});setInterval(()=>{},1000);`],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { try { launcher.kill(); } catch { /* 已结束 */ } });
  const key = qos.assign('task:breakaway', launcher.pid, { expectedStartMs: Date.now() });
  assert.equal((await settle(qos, key)).state, 'active');
  let out = '';
  launcher.stdout.setEncoding('utf8');
  launcher.stdout.on('data', d => { out += d; });
  launcher.stdin.write('go\n');
  assert.ok(await until(() => /^(ok|err) \d+/m.test(out), 60000), out);
  const line = out.trim().split(/\r?\n/).pop();
  const m = line.match(/^ok (\d+)/);
  const child = m ? Number(m[1]) : 0;
  if (child) t.after(() => { try { process.kill(child); } catch { /* 已结束 */ } });
  const inJob = child ? (await qos.request('inJob', { jobHandle: qos.get(key).handle, pid: child })).inJob : null;
  await qos.terminate(key);
  await sleep(500);
  return { line, child, inJob, aliveAfter: child ? alive(child) : false };
}
// 实测：盒内 node 起的子进程还会被 libuv 再套一层允许脱离的盒子，CreateProcess 能成功，但只脱离 libuv 那层、仍留在我们的盒里；
// 没有 libuv 那层时直接拒绝访问（错误 5）。两种结果都等于「逃不出去」。
test('BREAKAWAY 收紧：默认盒内进程用 CREATE_BREAKAWAY_FROM_JOB 也逃不出我们的盒子，结束盒子时一起结束', { skip: !WIN }, async t => {
  const r = await breakawayAttempt(t, {});
  t.diagnostic(`默认：${r.line}，仍在盒内=${r.inJob}，结束盒子后存活=${r.aliveAfter}`);
  if (r.line === 'err 5') return;
  assert.equal(r.inJob, true, '仍在我们的盒里');
  assert.equal(r.aliveAfter, false, '随盒子结束');
});
test('BREAKAWAY 应急开关：AI_HUB_WIN32_JOB_BREAKAWAY=1 时允许显式脱盒（兼容个别必须脱盒的程序）', { skip: !WIN }, async t => {
  const r = await breakawayAttempt(t, { AI_HUB_WIN32_JOB_BREAKAWAY: '1' });
  t.diagnostic(`应急开关：${r.line}，仍在盒内=${r.inJob}，结束盒子后存活=${r.aliveAfter}`);
  assert.ok(r.child > 0, r.line);
  assert.equal(r.inJob, false, '已脱离我们的盒子');
  assert.equal(r.aliveAfter, true, '脱盒的进程没被结束盒子带走');
});

test('broker 生命周期：空闲关闭临界窗口的新请求发给新 broker；超时晚到的 assign 被认领或回收；早退熔断；shutdownSync 终态屏障', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  // 1) 空闲关闭临界窗口
  const idle = makeQos(t, holder, { idleExitMs: 120 });
  for (let i = 0; i < 4; i++) {
    assert.equal((await idle.request('ping')).ok, true, `第 ${i + 1} 轮`);
    await sleep(120 + (i % 3) * 5);
  }
  assert.ok(idle.stats().spawns >= 2, `空闲后重建了 broker（${idle.stats().spawns} 次）`);
  // 2) 超时晚到：认领
  const late = makeQos(t, holder, { requestTimeoutMs: 1 });
  const r1 = spawnRoot(t);
  const k1 = late.assign('pty:late-claim', r1.pid, { expectedStartMs: r1.startedAt });
  assert.ok(await until(() => late.get(k1)?.state === 'lost', 5000), '先超时');
  assert.ok(await until(() => late.get(k1)?.state === 'active', 45000), '晚到的句柄被认领回来');
  assert.ok(late.stats().lateAssigns >= 1);
  await late.terminate(k1);
  assert.ok(await until(() => !alive(r1.pid), 10000), '认领后照常能结束');
  // 3) 超时晚到：期间已被要求结束 → 拿到就回收（新的冷 broker，保证先超时）
  const late2 = makeQos(t, holder, { requestTimeoutMs: 1 });
  const r2 = spawnRoot(t);
  const k2 = late2.assign('pty:late-cancel', r2.pid, { expectedStartMs: r2.startedAt });
  assert.ok(await until(() => late2.get(k2)?.state === 'lost', 5000));
  assert.equal((await late2.terminate(k2)).code, 'pending-late');
  assert.ok(await until(() => !alive(r2.pid), 45000), '晚到后立刻补发结束');
  assert.ok(await until(() => !late2.get(k2), 10000), '不留账');
  // 4) 早退熔断：脚本缺失只拉起一次 PowerShell
  const broken = makeQos(t, holder, { scriptPath: path.join(os.tmpdir(), 'no-such-dir-p2', 'win32-job-qos.ps1') });
  assert.equal((await broken.request('ping')).ok, false);
  assert.equal(broken.stats().breakerOpen, true, '早退触发熔断');
  assert.equal((await broken.request('ping')).code, 'broker-unavailable');
  assert.equal(broken.stats().spawns, 1, '熔断期间不再拉起');
  // 5) 终态屏障
  const fin = makeQos(t, holder);
  const r3 = spawnRoot(t);
  const k3 = fin.assign('pty:fin', r3.pid, { expectedStartMs: r3.startedAt });
  await settle(fin, k3);
  fin.shutdownSync();
  const spawns = fin.stats().spawns;
  assert.equal(fin.assign('pty:after', r3.pid), '');
  assert.equal((await fin.setJobEco(k3, true)).skipped, 'shutting-down');
  assert.equal((await fin.setPidEco('s', r3.pid, { enabled: true })).skipped, 'shutting-down');
  assert.equal((await fin.request('ping')).code, 'shutting-down');
  assert.equal(fin.stats().spawns, spawns, '退出后不再拉起 broker');
});

test('setJobEco 在途被唤醒覆盖（1 秒 CPU 采样期间切回会话）：最终整盒全部回到正常、EcoQoS 清除、不留未落实', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder);
  const r = spawnRoot(t);
  await until(() => r.kids.length >= 1);
  if (!normalBaseline(t, [r.pid, ...r.kids])) return;
  const key = qos.assign('pty:inflight', r.pid, { expectedStartMs: r.startedAt });
  await settle(qos, key);
  const pending = qos.setJobEco(key, true); // broker 先量 1 秒 CPU 再降
  await sleep(150);
  assert.equal(qos.wake(key), true, '采样期间用户切回');
  const res = await pending;
  assert.equal(res.ok, true);
  assert.ok(res.lowered, `broker 已经降了一批：${res.lowered}`);
  let rows;
  assert.ok(await until(async () => {
    rows = await rowsOf(qos, key);
    const e = qos.get(key);
    return e.dirty === false && rows.every(p => p.controlMask === 0) && [r.pid, ...r.kids].every(pid => rows.find(p => p.pid === pid)?.priorityClass === 0x20);
  }, 15000), `最终全部回到正常：${JSON.stringify(rows)} ${JSON.stringify(qos.get(key))}`);
  assert.equal(os.getPriority(r.pid), PRIO.PRIORITY_NORMAL);
  assert.equal(qos.isEco(key), false);
  await qos.terminate(key);
});

test('setPidEco 并发开/关（带优先级）：开启回包晚于关闭发出，最终回到正常优先级、EcoQoS 清除、记录不留', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder);
  const r = spawnRoot(t);
  if (!normalBaseline(t, [r.pid])) return;
  const opts = { expectedStartMs: r.startedAt, priority: true };
  const on = qos.setPidEco('p', r.pid, { ...opts, enabled: true });
  const off = qos.setPidEco('p', r.pid, { ...opts, enabled: false });
  await Promise.all([on, off]);
  let d;
  assert.ok(await until(async () => {
    d = (await qos.request('describe', { pid: r.pid })).process;
    return d.controlMask === 0 && d.priorityClass === 0x20 && qos.pidEcoRecord('p') === null;
  }, 15000), `最终回到正常：${JSON.stringify(d)} ${JSON.stringify(qos.pidEcoRecord('p'))}`);
  assert.equal(os.getPriority(r.pid), PRIO.PRIORITY_NORMAL);
});

test('出生时间上界严格：比观察时刻晚 250 毫秒出生的进程拒绝绑定（与 _forceTerminatePty 一致），恰好等于上界接受', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder);
  const r = spawnRoot(t);
  const birth = (await qos.request('describe', { pid: r.pid })).process.startMs;
  assert.ok(birth > 0);
  const late = qos.assign('pty:late250', r.pid, { maxStartMs: birth - 250 });
  assert.ok(await until(() => !qos.get(late), 45000), '晚 250 毫秒：拒绝');
  const early = qos.assign('pty:late1', r.pid, { maxStartMs: birth - 1 });
  assert.ok(await until(() => !qos.get(early), 45000), '晚 1 毫秒：拒绝');
  const exact = qos.assign('pty:exact', r.pid, { maxStartMs: birth });
  assert.equal((await settle(qos, exact)).state, 'active', '等于上界：接受');
  assert.equal(qos.stats().failed, 2);
  await qos.terminate(exact);
});

test('历史搜索类独立进程：setPidEco 只动 EcoQoS、不碰调用方设好的低于正常优先级', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder);
  const r = spawnRoot(t);
  os.setPriority(r.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  const on = await qos.setPidEco('search-child', r.pid, { expectedStartMs: r.startedAt, enabled: true, priority: false });
  assert.equal(on.ok, true, JSON.stringify(on));
  let d = (await qos.request('describe', { pid: r.pid })).process;
  assert.equal(d.controlMask, 1);
  assert.equal(qos.wakePid('search-child'), true);
  assert.ok(await until(async () => { d = (await qos.request('describe', { pid: r.pid })).process; return d.controlMask === 0; }));
  assert.equal(d.priorityClass, 0x4000, '原本的低于正常优先级保持不变');
  assert.equal(qos.pidEcoOn('search-child'), false);
});

test('降级与开关：AI_HUB_WIN32_JOB_OBJECT=0 / AI_HUB_WIN32_ECOQOS=0 / 非 Windows / 非法句柄 / 脚本缺失都安静退回', async t => {
  const off = createWin32JobQos({ env: { AI_HUB_WIN32_JOB_OBJECT: '0' }, logger: quietLogger });
  assert.equal(off.enabled(), false);
  assert.equal(off.assign('pty:x', process.pid + 1), '');
  const linux = createWin32JobQos({ platform: 'linux', env: {}, logger: quietLogger });
  assert.equal(linux.enabled(), false);
  assert.equal(linux.ecoAvailable(), false);
  assert.equal(linux.assign('pty:x', 1234), '');
  assert.equal((await linux.request('ping')).code, 'not-windows');
  assert.equal(linux.stats().spawns, 0);
  // 主进程没装之前，全局实例是空壳：不起 broker、不绑定。
  assert.equal(getWin32JobQos().enabled(), false);
  assert.equal(getWin32JobQos().assign('pty:x', 1234), '');
  assert.equal(getWin32JobQos().wake('pty:x:1'), false);
  // 打包后的脚本路径：asar 里优先 app.asar.unpacked。
  assert.equal(brokerScript('C:\\App\\resources\\app.asar\\core', 'C:\\App\\resources', () => true), path.join('C:\\App\\resources', 'app.asar.unpacked', 'scripts', 'win32-job-qos.ps1'));
  assert.equal(brokerScript(path.join(__dirname, '..', 'core'), undefined), path.join(__dirname, '..', 'core', '..', 'scripts', 'win32-job-qos.ps1'));
  if (!WIN) return;
  const holder = spawnHolder(t);
  const noEco = makeQos(t, holder, { env: { AI_HUB_WIN32_ECOQOS: '0' } });
  assert.equal(noEco.ecoAvailable(), false);
  assert.equal(noEco.enabled(), true);
  const r = spawnRoot(t);
  const key = noEco.assign('pty:noeco', r.pid, { expectedStartMs: r.startedAt });
  await settle(noEco, key);
  assert.equal((await noEco.setJobEco(key, true)).code, 'eco-disabled');
  assert.equal((await noEco.setPidEco('s', r.pid, { enabled: true })).code, 'eco-disabled');
  const bad = await noEco.request('terminate', { jobHandle: 0x7ffff0 });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'duplicate-handle');
  assert.equal((await noEco.request('terminate', { jobHandle: 0 })).code, 'bad-handle');
  assert.equal((await noEco.request('nope')).code, 'unknown-command');
  await noEco.terminate(key);
  const missing = makeQos(t, holder, { scriptPath: path.join(os.tmpdir(), 'no-such-dir-p2', 'win32-job-qos.ps1') });
  const r2 = spawnRoot(t);
  const k2 = missing.assign('pty:missing', r2.pid, { expectedStartMs: r2.startedAt });
  assert.ok(await until(() => !missing.get(k2), 45000), '脚本缺失：绑定失败、条目移除');
  assert.ok(alive(r2.pid), '会话进程不受影响');
});

test('broker 编译缓存、局部 env 保留系统变量、冷启动与就绪请求分口径超时', { skip: !WIN }, async t => {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const holder = spawnHolder(t);
  // 1) 编译缓存：首次生成按内容哈希命名的 DLL，重启复用不重编；损坏自愈；缓存目录不可写时回退内存编译。
  const fakeLocalApp = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-cache-'));
  t.after(() => { try { fs.rmSync(fakeLocalApp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* 清理 */ } });
  const cacheDir = path.join(fakeLocalApp, 'ai-hub-win32-job-qos');
  let seenEnv = null;
  const captureSpawn = (cmd, args, opts) => { seenEnv = opts.env; return spawn(cmd, args, opts); };
  const q1 = makeQos(t, holder, { env: { LOCALAPPDATA: fakeLocalApp, PSModulePath: 'C:\\FakePS7\\Modules' }, spawnImpl: captureSpawn });
  assert.equal((await q1.request('ping')).ok, true);
  assert.ok(seenEnv && Object.keys(seenEnv).some(k => k.toLowerCase() === 'systemroot'), '局部 env 仍保留 SystemRoot 等基础环境变量');
  assert.ok(!Object.keys(seenEnv).some(k => k.toLowerCase() === 'psmodulepath'), '仍剥掉 PSModulePath 避免混进 PS7 模块');
  const dlls = fs.readdirSync(cacheDir).filter(f => /^win32-job-qos-[0-9a-f]{16}\.dll$/.test(f));
  assert.equal(dlls.length, 1, `生成一份内容哈希 DLL（${JSON.stringify(dlls)}）`);
  const dllPath = path.join(cacheDir, dlls[0]);
  const stat1 = fs.statSync(dllPath);
  const p1 = q1.brokerPid();
  q1.shutdownSync();
  await until(() => !alive(p1), 5000);
  // 命中已有 DLL 时也会清扫旧哈希 DLL 与超过 5 分钟的遗留 tmp，同时保留活跃的近期 tmp。
  const oldHashDll = path.join(cacheDir, 'win32-job-qos-0000000000000000.dll');
  const staleTmp = path.join(cacheDir, 'win32-job-qos-0000000000000000.99999.tmp.dll');
  const freshTmp = path.join(cacheDir, 'win32-job-qos-0000000000000000.88888.tmp.dll');
  fs.writeFileSync(oldHashDll, 'old', 'utf8');
  fs.writeFileSync(staleTmp, 'stale', 'utf8');
  fs.writeFileSync(freshTmp, 'fresh', 'utf8');
  const tenMinAgo = new Date(Date.now() - 10 * 60_000);
  fs.utimesSync(staleTmp, tenMinAgo, tenMinAgo);
  const q2 = makeQos(t, holder, { env: { LOCALAPPDATA: fakeLocalApp } });
  assert.equal((await q2.request('ping')).ok, true);
  assert.equal(fs.statSync(dllPath).mtimeMs, stat1.mtimeMs, '二次启动直接复用已编译 DLL');
  assert.equal(fs.existsSync(oldHashDll), false, '命中缓存时也清扫旧哈希 DLL');
  assert.equal(fs.existsSync(staleTmp), false, '命中缓存时也清扫过期 tmp');
  assert.equal(fs.existsSync(freshTmp), true, '近期活跃 tmp 保留不误删');
  const p2 = q2.brokerPid();
  q2.shutdownSync();
  await until(() => !alive(p2), 5000);
  // 损坏缓存 DLL 后自动删除并重编自愈（用独立目录预置坏文件，避免刚退出的进程或杀毒短锁句柄）。
  const corruptRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-cache-bad-'));
  t.after(() => { try { fs.rmSync(corruptRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* 清理 */ } });
  const corruptDir = path.join(corruptRoot, 'ai-hub-win32-job-qos');
  fs.mkdirSync(corruptDir, { recursive: true });
  const corruptDll = path.join(corruptDir, dlls[0]);
  fs.writeFileSync(corruptDll, 'not-a-valid-pe', 'utf8');
  const q3 = makeQos(t, holder, { env: { LOCALAPPDATA: corruptRoot } });
  assert.equal((await q3.request('ping')).ok, true, '损坏缓存自动重编恢复');
  assert.ok(fs.statSync(corruptDll).size > 1000);
  const p3 = q3.brokerPid();
  q3.shutdownSync();
  await until(() => !alive(p3), 5000);
  // 缓存父路径被普通文件占住（不可建目录）：静默回退到原 Add-Type -Path 内存编译。
  const blocker = path.join(fakeLocalApp, 'not-a-dir');
  fs.writeFileSync(blocker, 'block', 'utf8');
  const q4 = makeQos(t, holder, { env: { LOCALAPPDATA: blocker } });
  assert.equal((await q4.request('ping')).ok, true, '缓存不可写时回退内存编译');
  const p4 = q4.brokerPid();
  q4.shutdownSync();
  await until(() => !alive(p4), 5000);

  // 2) 冷启动宽限 vs 就绪后请求超时：未就绪时用 startupTimeoutMs，就绪后用更紧的 requestTimeoutMs。
  let reqIdx = 0;
  const fakeBrokerSpawn = () => {
    const proc = new EventEmitter();
    proc.pid = 99999;
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.kill = () => { proc.emit('exit', 0); };
    let buf = '';
    proc.stdin.setEncoding('utf8');
    proc.stdin.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        reqIdx += 1;
        if (reqIdx === 1) {
          // 模拟慢冷启动（180ms > requestTimeoutMs 80ms，但 < startupTimeoutMs 1000ms）。
          setTimeout(() => {
            proc.stdout.write('{"ready":true,"pid":99999}\n');
            proc.stdout.write(JSON.stringify({ id: req.id, cmd: req.cmd, ok: true, pid: 99999 }) + '\n');
          }, 180);
        }
        // reqIdx === 2 故意不回包：就绪后应在 requestTimeoutMs（80ms）附近超时，而非等 1000ms。
      }
    });
    return proc;
  };
  const qTimed = makeQos(t, holder, { spawnImpl: fakeBrokerSpawn, requestTimeoutMs: 80, startupTimeoutMs: 1000 });
  const r1 = await qTimed.request('ping');
  assert.equal(r1.ok, true, '冷启动慢于 requestTimeoutMs 但在 startupTimeoutMs 内照常成功');
  const tWarm = Date.now();
  const r2 = await qTimed.request('ping');
  const warmElapsed = Date.now() - tWarm;
  assert.equal(r2.code, 'timeout');
  assert.ok(warmElapsed < 500, `就绪后按紧超时（${warmElapsed}ms < 500ms）`);
});

// 依据：child-lifecycle 是否把无头 Edge 放进收纳盒，取决于 Chromium 沙箱在嵌套 KILL_ON_JOB_CLOSE 盒里能否正常工作。
function findEdge() {
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  for (const root of roots) { const file = path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'); if (fs.existsSync(file)) return file; }
  return '';
}
const EDGE = WIN ? findEdge() : '';
test('无头 Edge（同 main/edge-headless.js 的启动参数）在嵌套 KILL_ON_JOB_CLOSE 盒内能起调试端口并应答，结束盒子后整组进程不留', { skip: !EDGE && '本机没有 msedge.exe' }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-edge-'));
  t.after(async () => { await sleep(500); try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* Edge 刚退出时可能还占着 */ } });
  // 启动器先进盒，再由它拉起 Edge：Edge 的启动进程、接手的浏览器进程和沙箱渲染进程全部在嵌套盒里创建。
  const launcherCode = `
    process.stdin.once('data', () => {
      const { spawn } = require('child_process');
      const edge = spawn(${JSON.stringify(EDGE)}, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + ${JSON.stringify(profile)},
        '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-mode', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
      process.stdout.write('edge ' + edge.pid + '\\n');
    });
    setInterval(() => {}, 1000);`;
  const launcher = spawn(process.execPath, ['-e', launcherCode], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => { try { launcher.kill(); } catch { /* 已结束 */ } });
  const key = qos.assign('task:edge', launcher.pid, { expectedStartMs: Date.now() });
  assert.equal((await settle(qos, key)).state, 'active');
  launcher.stdin.write('go\n');
  const portFile = path.join(profile, 'DevToolsActivePort');
  assert.ok(await until(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').trim().length > 0, 30000), 'Edge 写出调试端口');
  const port = Number(fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0]);
  const version = await new Promise(resolve => require('node:http').get({ host: '127.0.0.1', port, path: '/json/version', timeout: 5000 }, res => {
    let body = ''; res.on('data', d => { body += d; }); res.on('end', () => resolve(body));
  }).on('error', () => resolve('')));
  assert.match(version, /Browser/, '调试协议正常应答');
  // 打开一个页面，确认沙箱渲染进程能在嵌套盒里起来。
  const opened = await new Promise(resolve => {
    const req = require('node:http').request({ host: '127.0.0.1', port, path: '/json/new?data:text/html,ok', method: 'PUT', timeout: 5000 }, res => { let b = ''; res.on('data', d => { b += d; }); res.on('end', () => resolve(b)); });
    req.on('error', () => resolve('')); req.end();
  });
  assert.match(opened, /"id"/, '新标签页已创建');
  await sleep(1500);
  const rows = (await qos.request('inspect', { jobHandle: qos.get(key).handle })).processes.filter(p => p.open);
  t.diagnostic(`嵌套盒内无头 Edge：调试端口 ${port} 应答正常，盒内 ${rows.length} 个进程（含启动器）`);
  assert.ok(rows.length >= 4, `Edge 浏览器、GPU/网络、渲染进程都在盒里（${rows.length} 个）`);
  const pids = rows.map(p => p.pid);
  const res = await qos.terminate(key);
  assert.equal(res.ok, true);
  assert.ok(await until(() => !pids.some(alive), 10000), '结束盒子后 Edge 整组进程全部退出');
});

// Office 例外（2026-12-05）：AI 直接启动的 PowerPoint 落在 AI 会话的盒子里，结束盒子／Hub 被强杀都会连带结束它。
// 用无窗口的 PING.EXE 代替 POWERPNT（放过清单传 PING），不碰真实 PowerPoint，也不弹窗口。
const OFFICE_ROOT_CODE = `
const { spawn } = require('child_process');
const ping = spawn('ping', ['-n', '120', '127.0.0.1'], { detached: true, stdio: 'ignore', windowsHide: true }); ping.unref();
const node = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore', windowsHide: true }); node.unref();
process.stdout.write('ping ' + ping.pid + '\\nnode ' + node.pid + '\\n');
setInterval(() => {}, 1000);`;
function spawnOfficeRoot(t) {
  const proc = spawn(process.execPath, ['-e', OFFICE_ROOT_CODE], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const pids = {};
  let buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', chunk => { buf += chunk; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = buf.slice(0, i).match(/^(ping|node) (\d+)/); buf = buf.slice(i + 1); if (m) pids[m[1]] = Number(m[2]); } });
  t.after(() => { for (const pid of [proc.pid, pids.ping, pids.node]) { try { if (pid) process.kill(pid); } catch { /* 已结束 */ } } });
  return { proc, pids, pid: proc.pid, startedAt: Date.now() };
}

test('Office 例外：结束盒子时放过 Office 进程（以 PING 代替），其余进程照常结束；关掉盒子句柄也不再连带结束它', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder, { spareImages: ['PING'], spareFirstMs: 0 });
  const r = spawnOfficeRoot(t);
  assert.ok(await until(() => r.pids.ping && r.pids.node), '根进程派生了 PING 和 node');
  const key = qos.assign('pty:office', r.pid, { expectedStartMs: r.startedAt });
  assert.equal((await settle(qos, key)).state, 'active');
  assert.equal((await qos.request('inJob', { jobHandle: qos.get(key).handle, pid: r.pids.ping })).inJob, true, 'PING（代替 POWERPNT）在盒里');
  const res = await qos.terminate(key);
  assert.equal(res.ok, true);
  assert.match(String(res.spared), /^PING:\d+$/i, '回报放过了 PING');
  assert.equal(res.disarmed, true);
  assert.ok(await until(() => !alive(r.pid) && !alive(r.pids.node)), '根和其他子进程已结束');
  await sleep(500);
  assert.ok(alive(r.pids.ping), 'PING 仍在（盒子句柄关了也没被内核连带结束）');
  holder.kill();
  await sleep(800);
  assert.ok(alive(r.pids.ping), '持有者（代替 Hub）被杀后 PING 仍在');
});

test('Office 例外：spareOffice 让含 Office（PING）的盒子去掉 KILL_ON_JOB_CLOSE，Hub 被强杀时不带走它；不含的盒子照常清光', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder, { spareImages: ['PING'], spareFirstMs: 0 });
  const office = spawnOfficeRoot(t), plain = spawnRoot(t);
  assert.ok(await until(() => office.pids.ping && office.pids.node && plain.kids.length >= 1));
  const k1 = qos.assign('pty:office', office.pid, { expectedStartMs: office.startedAt });
  const k2 = qos.assign('pty:plain', plain.pid, { expectedStartMs: plain.startedAt });
  assert.equal((await settle(qos, k1)).state, 'active');
  assert.equal((await settle(qos, k2)).state, 'active');
  const results = await qos.spareOffice();
  assert.deepEqual(results.map(x => !!(x && x.disarmed)).sort(), [false, true], '只有含 PING 的盒子被去掉 KILL_ON_JOB_CLOSE');
  holder.kill();
  assert.ok(await until(() => ![plain.pid, ...plain.kids].some(alive), 10000), '不含 Office 的盒子：Hub 一死照常清光');
  await sleep(500);
  assert.ok(alive(office.pids.ping), '含 Office 的盒子：PING 仍在');
});

test('Office 例外：Hub 侧定时检查（不依赖 PowerPoint 守护）发现盒里有 Office（PING）就去掉 KILL_ON_JOB_CLOSE，Hub 被强杀不带走它', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder, { spareImages: ['PING'], spareFirstMs: 200, spareEveryMs: 200 });
  const r = spawnOfficeRoot(t);
  assert.ok(await until(() => r.pids.ping && r.pids.node));
  const key = qos.assign('pty:office-poll', r.pid, { expectedStartMs: r.startedAt });
  assert.equal((await settle(qos, key)).state, 'active');
  assert.ok(await until(() => qos.get(key)?.spared === true, 15000), '定时检查把这个盒子标成已放过 Office');
  holder.kill();
  await sleep(800);
  assert.ok(alive(r.pids.ping), 'PING（代替 POWERPNT）仍在');
  // 代价（写在 core/win32-job-qos.js 开头）：这个盒子去掉了 KILL_ON_JOB_CLOSE，Hub 被强杀时盒里其他进程也留下，
  // 由下次启动的孤儿回收兜底；正常关会话走选择性结束（上一条用例）。用例结束时 t.after 清掉它们。
  assert.ok(alive(r.pid), '已去标记的盒子：Hub 被强杀时其他进程不再被内核连带结束');
});

// r2（2026-12-05）：AI 在盒子绑定很久之后才起 Office、结束时成员还在派生、Office 的子进程、EcoQoS 不碰 Office。
// 「根进程」收到 stdin 的一个字母就派生对应进程：p=PING（代替 POWERPNT），c=cmd 再派生 PING（cmd 代替 Office、PING 是它的后代），
// s=每 15 毫秒派生一个 node 子进程、持续 1.5 秒（结束盒子时还在派生）。每个子进程号打印一行。
const LATE_ROOT_CODE = `
const { spawn } = require('child_process');
const say = (k, c) => process.stdout.write(k + ' ' + c.pid + '\\n');
const run = (cmd, args, k) => { const c = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }); c.unref(); say(k, c); };
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => {
  if (d.includes('p')) run('ping', ['-n', '120', '127.0.0.1'], 'ping');
  if (d.includes('c')) run('cmd.exe', ['/d', '/c', 'ping -n 120 127.0.0.1'], 'cmd');
  if (d.includes('s')) { const end = Date.now() + 1500; const h = setInterval(() => { if (Date.now() > end) return clearInterval(h); run(process.execPath, ['-e', 'setInterval(()=>{},1000)'], 'kid'); }, 15); }
});
setInterval(() => {}, 1000);`;
function childrenOf(pid) {
  const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${Number(pid)}" | ForEach-Object { [string]$_.ProcessId + ':' + $_.Name }) -join ','`],
  { windowsHide: true, encoding: 'utf8' });
  return String(raw).trim().split(',').filter(Boolean).map(x => { const [p, n] = x.split(':'); return { pid: Number(p), name: n }; });
}
function spawnLateRoot(t) {
  const proc = spawn(process.execPath, ['-e', LATE_ROOT_CODE], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const out = { ping: [], cmd: [], kid: [] };
  let buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', chunk => { buf += chunk; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = buf.slice(0, i).match(/^(ping|cmd|kid) (\d+)/); buf = buf.slice(i + 1); if (m) out[m[1]].push(Number(m[2])); } });
  t.after(() => {
    // cmd 派生的 PING 不在 out 里：按这个用例的 cmd 的父子关系收（不按名字成批杀）。
    const grand = [];
    for (const c of out.cmd) { try { grand.push(...childrenOf(c).map(x => x.pid)); } catch { /* 已结束 */ } }
    for (const pid of [proc.pid, ...out.ping, ...out.cmd, ...out.kid, ...grand]) { try { process.kill(pid); } catch { /* 已结束 */ } }
  });
  return { proc, out, pid: proc.pid, startedAt: Date.now(), send: s => proc.stdin.write(s) };
}

test('Office 例外 r2：定时检查用非 0 间隔，AI 在绑定之后过了几轮才起 Office（PING）也能被发现并去掉 KILL_ON_JOB_CLOSE', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder, { spareImages: ['PING'], spareFirstMs: 250, spareEveryMs: 250 });
  const r = spawnLateRoot(t);
  const key = qos.assign('pty:late', r.pid, { expectedStartMs: r.startedAt });
  assert.equal((await settle(qos, key)).state, 'active');
  await sleep(1200); // 已轮询过几次，盒里还没有 Office
  assert.equal(qos.get(key).spared, false, '起 Office 之前不去标记');
  r.send('p');
  assert.ok(await until(() => r.out.ping.length === 1));
  assert.ok(await until(() => qos.get(key)?.spared === true, 10000), '之后的轮询发现了后来才起的 PING');
  holder.kill();
  await sleep(800);
  assert.ok(alive(r.out.ping[0]), '持有者（代替 Hub）被杀后 PING 仍在');
});

test('Office 例外 r2：结束时成员还在不停派生——反复枚举直到只剩 Office，一个非 Office 进程都不漏', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder, { spareImages: ['PING'] });
  const r = spawnLateRoot(t);
  const key = qos.assign('pty:storm', r.pid, { expectedStartMs: r.startedAt });
  assert.equal((await settle(qos, key)).state, 'active');
  r.send('p');
  assert.ok(await until(() => r.out.ping.length === 1));
  r.send('s');
  assert.ok(await until(() => r.out.kid.length >= 5), '根在持续派生 node 子进程');
  const res = await qos.terminate(key);
  assert.equal(res.ok, true);
  assert.equal(res.failed, 0, `没有剩下的非 Office 进程（left=${res.left}）`);
  assert.ok(res.rounds >= 1 && res.rounds <= 5);
  assert.ok(await until(() => ![r.pid, ...r.out.kid].some(alive), 8000), `根和派生出的 ${r.out.kid.length} 个 node 全部结束`);
  assert.ok(alive(r.out.ping[0]), 'PING 仍在');
});

test('Office 例外 r2：Office 的后代（cmd 代替 Office、它派生的 PING 代替 splwow64 等）一并放过，其余照常结束', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder, { spareImages: ['cmd'] });
  const r = spawnLateRoot(t);
  const key = qos.assign('pty:office-kids', r.pid, { expectedStartMs: r.startedAt });
  assert.equal((await settle(qos, key)).state, 'active');
  r.send('c');
  assert.ok(await until(() => r.out.cmd.length === 1));
  let grand = [];
  assert.ok(await until(() => (grand = childrenOf(r.out.cmd[0]).filter(c => /^PING/i.test(c.name))).length === 1, 10000, 300), 'cmd 派生了 PING');
  const res = await qos.terminate(key);
  assert.equal(res.ok, true);
  assert.match(String(res.spared), /cmd:\d+/i);
  assert.match(String(res.spared), new RegExp(`PING:${grand[0].pid}`, 'i'), 'Office 的后代也在放过名单里');
  assert.ok(await until(() => !alive(r.pid), 8000), '根已结束');
  await sleep(500);
  assert.ok(alive(r.out.cmd[0]) && alive(grand[0].pid), 'cmd（代替 Office）和它的子进程都还在');
});

test('Office 例外 r2：EcoQoS 降速跳过 Office（PING），之前被降过的也恢复成正常优先级、关掉节能；其余成员照常降', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder, { spareImages: ['PING'], ecoCpuPercent: 0 });
  const r = spawnLateRoot(t);
  const key = qos.assign('pty:eco-office', r.pid, { expectedStartMs: r.startedAt });
  assert.equal((await settle(qos, key)).state, 'active');
  r.send('p');
  assert.ok(await until(() => r.out.ping.length === 1));
  const ping = r.out.ping[0];
  // 模拟「Office 起来之前盒子已降过速、它继承了低优先级」：先单独把 PING 降成低于正常 + EcoQoS。
  // 测试进程树本身可能已是低于正常优先级（全量单测和发版预检低优先级跑，PING 继承过来），这时 lowered 为 false；只核对结果状态。
  await qos.request('setPidEco', { pid: ping, enabled: true });
  assert.equal((await qos.request('describe', { pid: ping })).process.priorityClass, 0x4000);
  const res = await qos.setJobEco(key, true);
  assert.equal(res.ok, true);
  const p = (await qos.request('describe', { pid: ping })).process;
  assert.equal(res.officeRestored, 1, 'PING 被放过并恢复');
  // 测试进程低于正常优先级时（算力账本作业盒、发版预检）外层作业盒可能限死优先级，提不回正常；只在正常优先级下核对数值。
  if (os.getPriority() <= 0) assert.equal(p.priorityClass, 0x20, 'PING 恢复正常优先级');
  assert.equal(p.stateMask, 0, 'PING 关掉了节能（EcoQoS）');
  assert.equal((await qos.request('describe', { pid: r.pid })).process.priorityClass, 0x4000, '根（AI 进程）照常降速');
  assert.ok(!qos.get(key).lowered.some(tag => tag.startsWith(`${ping}:`)), 'PING 不记进「被我们降过」的名单');
});

// r3（2026-12-05）：绑定时不收编已在跑的 Office；Hub 退出前限时查一次。
test('Office 例外 r3：绑定时收编已有子孙进程，但不收编已在跑的 Office（PING 代替）', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder);
  const r = spawnOfficeRoot(t);
  assert.ok(await until(() => r.pids.ping && r.pids.node));
  const res = await qos.request('assign', { pid: r.pid, expectedStartMs: r.startedAt, descendants: true, spare: 'PING' });
  assert.equal(res.ok, true);
  assert.equal((await qos.request('inJob', { jobHandle: res.jobHandle, pid: r.pids.node })).inJob, true, 'node 子进程被收编');
  assert.equal((await qos.request('inJob', { jobHandle: res.jobHandle, pid: r.pids.ping })).inJob, false, 'PING（代替 Office）不收编');
});

test('Office 例外 r3：Hub 退出前 spareOfficeBeforeExit 限时查一次，含 Office 的盒子去掉 KILL_ON_JOB_CLOSE', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder, { spareImages: ['PING'] });
  const r = spawnOfficeRoot(t);
  assert.ok(await until(() => r.pids.ping && r.pids.node));
  const key = qos.assign('pty:exit', r.pid, { expectedStartMs: r.startedAt });
  assert.equal((await settle(qos, key)).state, 'active');
  assert.equal(qos.get(key).spared, false, '定时检查关掉时还没查过');
  const t0 = Date.now();
  await qos.spareOfficeBeforeExit(2000);
  assert.ok(Date.now() - t0 < 2500, '不超过限时');
  assert.equal(qos.get(key).spared, true);
  holder.kill();
  await sleep(800);
  assert.ok(alive(r.pids.ping), '持有者（代替 Hub）退出后 PING 仍在');
});

test('Describe 只读扩展：describe 与 inspect 附带 workingSet、privateBytes、cpuMs，且不改变原有字段与已退出回包', { skip: !WIN }, async t => {
  const holder = spawnHolder(t);
  const qos = makeQos(t, holder);
  const r = spawnRoot(t);
  await until(() => r.kids.length >= 1);
  const key = qos.assign('pty:mem-describe', r.pid, { expectedStartMs: r.startedAt });
  assert.equal((await settle(qos, key)).state, 'active');

  const descRes = await qos.request('describe', { pid: r.pid });
  assert.equal(descRes.ok, true);
  const p = descRes.process;
  assert.equal(p.pid, r.pid);
  assert.equal(p.open, true);
  assert.ok(p.startMs > 0);
  assert.ok(p.priorityClass > 0);
  assert.equal(typeof p.throttleRead, 'boolean');
  assert.ok(Number.isFinite(p.workingSet) && p.workingSet > 0, `workingSet 应为正字节数（${p.workingSet}）`);
  assert.ok(Number.isFinite(p.privateBytes) && p.privateBytes > 0, `privateBytes 应为正字节数（${p.privateBytes}）`);
  assert.ok(Number.isFinite(p.cpuMs) && p.cpuMs >= 0, `cpuMs 应为非负毫秒（${p.cpuMs}）`);

  const rows = await rowsOf(qos, key);
  assert.ok(rows.length >= 2, '盒内根与孙进程都被 inspect 列出');
  for (const row of rows) {
    assert.ok(Number.isFinite(row.workingSet) && row.workingSet > 0, `inspect 进程 ${row.pid} 带 workingSet`);
    assert.ok(Number.isFinite(row.privateBytes) && row.privateBytes > 0, `inspect 进程 ${row.pid} 带 privateBytes`);
    assert.ok(Number.isFinite(row.cpuMs) && row.cpuMs >= 0, `inspect 进程 ${row.pid} 带 cpuMs`);
  }

  const closedProc = new Promise(resolve => r.proc.once('close', resolve));
  await qos.terminate(key);
  await closedProc;
  assert.ok(await until(() => !alive(r.pid), 8000));
  const nonexistent = (await qos.request('describe', { pid: 0x7ffffffc })).process;
  assert.deepEqual(nonexistent, { pid: 0x7ffffffc, open: false }, '不存在进程回包保持不变');
});
