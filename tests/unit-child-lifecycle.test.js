'use strict';
// 后台子进程生命周期登记（core/child-lifecycle.js）与分身会话关闭兜底（2026-11-19，后台 Edge 越开越多）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { holdEventLoop } = require('./helpers/hold-event-loop');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createChildLifecycle } = require('../core/child-lifecycle');

const tmpDir = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'child-lc-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const plenty = { freeMem: () => 8 * 1024 ** 3, totalMem: () => 16 * 1024 ** 3 };

test('fix3 真实 Node 子进程在系统查询失效时仍能回收，不依赖调用方注销', async t => {
  const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'],
    { windowsHide: true, stdio: 'ignore', env: {} });
  const exited = require('node:events').once(child, 'exit');
  t.after(async () => { if (child.exitCode == null && child.signalCode == null) child.kill(); await exited; });
  let queries = 0;
  const life = createChildLifecycle({ watchMs: 0, ...plenty, env: {}, logger: {},
    probeStarts: async () => { queries++; return new Map(); },
    killTree: async pid => {
      assert.equal(pid, child.pid);
      child.kill();
      await exited;
      return true;
    } });
  const release = await life.acquire('edge');
  const id = life.register({ child, pid: child.pid, kind: 'edge', purpose: '帖子取数' });
  release.track(id);
  const ok = await life.reclaimAsync(id);
  assert.deepEqual([ok, life.status().used.edge, queries], [true, 0, 0]);
});

test('edge 名额默认同时 1 个：第二个排队，前一个交还后才拿到', async () => {
  const lc = createChildLifecycle({ watchMs: 0, ...plenty, env: {} });
  const r1 = await lc.acquire('edge', { purpose: 'a' });
  let got2 = false;
  const p2 = lc.acquire('edge', { purpose: 'b' }).then(r => { got2 = true; return r; });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(got2, false);
  assert.equal(lc.status().queued.edge, 1);
  r1();
  const r2 = await p2;
  assert.equal(got2, true);
  assert.equal(lc.status().used.edge, 1);
  r2(); r2(); // 重复交还不多算
  assert.equal(lc.status().used.edge, 0);
});

test('环境变量 CLAUDE_HUB_EDGE_MAX 可调上限；排队超时报错', async () => {
  const lc = createChildLifecycle({ watchMs: 0, ...plenty, env: { CLAUDE_HUB_EDGE_MAX: '2' } });
  const a = await lc.acquire('edge'); const b = await lc.acquire('edge');
  await assert.rejects(lc.acquire('edge', { waitMs: 30 }), e => e.code === 'CHILD_QUEUE_TIMEOUT');
  a(); b();
});

test('排队时先请闲着的实例收掉（帖子页的复用 Edge）', async () => {
  const lc = createChildLifecycle({ watchMs: 0, ...plenty, env: {} });
  const r1 = await lc.acquire('edge');
  let asked = 0;
  lc.onIdleClose(() => { asked += 1; r1(); });
  const r2 = await lc.acquire('edge');
  assert.equal(asked, 1);
  r2();
});

test('内存紧张：等不到就这次不开，名额交还', async () => {
  const lc = createChildLifecycle({ watchMs: 0, env: {}, freeMem: () => 0.5 * 1024 ** 3, totalMem: () => 16 * 1024 ** 3 });
  await assert.rejects(lc.acquire('edge', { memWaitMs: 0 }), e => e.code === 'CHILD_LOW_MEMORY');
  assert.equal(lc.status().used.edge, 0);
  assert.equal(lc.status().memory.low, true);
  assert.match(lc.status().recent[0].reason, /内存紧张/);
});

test('低内存不排队的 Edge 请求立即给出可用内存，已有名额不受影响', async () => {
  let freeGB = 8;
  const lc = createChildLifecycle({ watchMs: 0, env: {}, freeMem: () => freeGB * 1024 ** 3, totalMem: () => 64 * 1024 ** 3 });
  const release = await lc.acquire('edge');
  freeGB = 3.5;
  try {
    await assert.rejects(lc.acquire('edge', { waitMs: 100, memWaitMs: 0 }), { code: 'CHILD_LOW_MEMORY', freeMB: 3584 });
    assert.equal(lc.status().queued.edge, 0);
    assert.equal(lc.status().used.edge, 1);
  } finally { release(); }
});

test('超过最长运行时间：按 PID 结束整棵树并删临时目录', async t => {
  const dir = tmpDir(t), ud = path.join(dir, 'hub-posts-x'); fs.mkdirSync(ud);
  let clock = 1000; const killed = [];
  const lc = createChildLifecycle({ watchMs: 0, ...plenty, now: () => clock, probeStarts: async () => new Map([[process.pid, 1000]]), killTree: pid => { killed.push(pid); return true; } });
  lc.register({ pid: process.pid, kind: 'edge', purpose: '帖子取数', userDataDir: ud, maxLifeMs: 5000 });
  lc.watchTick();
  assert.deepEqual(killed, []);
  clock += 6000;
  lc.watchTick();
  // 看门狗走异步回收（结束进程、删目录都不在主线程上同步等），等它收完
  for (let i = 0; i < 200 && lc.status().active.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(killed, [process.pid]);
  assert.equal(fs.existsSync(ud), false);
  assert.equal(lc.status().active.length, 0);
  assert.match(lc.status().recent[0].reason, /超过最长运行时间/);
});

test('启动清理遗留：只结束「登记它的 Hub 已不在、PID 和启动时间都对得上」的条目；别的 Hub 还活着的原样保留', async t => {
  const dataDir = tmpDir(t);
  const file = path.join(dataDir, 'runtime', 'child-registry.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadHub = 2147480000; // 不存在的进程号
  const ud1 = path.join(dataDir, 'hub-posts-1'), ud2 = path.join(dataDir, 'hub-w3-2'); fs.mkdirSync(ud1); fs.mkdirSync(ud2);
  fs.writeFileSync(file, JSON.stringify({ entries: [
    { id: 'a', hubPid: deadHub, pid: process.pid, startedAt: 50000, kind: 'edge', purpose: '帖子取数', userDataDir: ud1 },        // 启动时间对得上 → 结束
    { id: 'b', hubPid: deadHub, pid: process.ppid, startedAt: 1, kind: 'edge', purpose: '门户待办取数', userDataDir: ud2 },        // 对不上（PID 被复用）→ 只清目录
    { id: 'c', hubPid: process.ppid, pid: 4242, startedAt: 1, kind: 'edge', purpose: '别的 Hub', userDataDir: '' },               // 别的 Hub 还活着 → 保留
  ] }));
  const killed = [];
  const lc = createChildLifecycle({ dataDir, watchMs: 0, ...plenty, hubPid: 999999,
    killTree: pid => { killed.push(pid); return true; },
    probeStarts: async pids => new Map(pids.map(p => [p, p === process.pid ? 52000 : 99999999])) });
  const r = await lc.reclaimOrphans();
  assert.deepEqual(killed, [process.pid]);
  assert.equal(r.checked, 2); assert.equal(r.killed, 1); assert.equal(r.cleaned, 2);
  assert.equal(fs.existsSync(ud1) || fs.existsSync(ud2), false);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')).entries;
  assert.deepEqual(saved.map(e => e.id), ['c']);
});

test('登记写进数据目录、用完注销；Hub 退出时同步收掉自己登记的', t => {
  const dataDir = tmpDir(t); const killed = [];
  const lc = createChildLifecycle({ dataDir, watchMs: 0, ...plenty, probeSync: () => 1234, killTree: pid => { killed.push(pid); return true; } });
  const id1 = lc.register({ pid: process.pid, kind: 'edge', purpose: 'x' });
  lc.register({ pid: process.pid, kind: 'edge', purpose: 'y', processStart: 1234 });
  const saved = () => { try { return JSON.parse(fs.readFileSync(lc.file, 'utf8')).entries; } catch { return []; } };
  assert.equal(saved().length, 2);
  lc.unregister(id1);
  assert.equal(saved().length, 1);
  lc.shutdownSync();
  assert.deepEqual(killed, [process.pid]);
  assert.equal(saved().length, 0);
  assert.equal(fs.existsSync(lc.file), false, '登记清空后不留空文件');
});

test('最终清理：关窗和落盘各等超过 5 秒，killAll 与 shutdownSync 只累计同步查询耗时', t => {
  let clock = 10000;
  const probes = [], killed = [];
  t.mock.method(process, 'kill', () => true);
  const life = createChildLifecycle({ watchMs: 0, now: () => clock, logger: {},
    probeSync(pid, timeout) {
      probes.push([pid, timeout]);
      clock += pid === 101 ? 1200 : timeout;
      return pid === 101 ? 10000 : 0;
    },
    killTreeSync(pid) { killed.push(pid); return true; } });
  const ids = [101, 102, 103].map(pid => life.register({ pid, kind: 'edge', processStart: 10000 }));
  const killAll = () => life.reclaim(ids[0]);
  life.beginShutdown();
  clock += 8000; // 等登录窗口关闭
  killAll();
  clock += 6000; // 等后台任务结束、数据落盘
  life.shutdownSync();
  assert.deepEqual(probes, [[101, 5000], [102, 3800]]);
  assert.deepEqual(killed, [101]);
  assert.deepEqual(life.status().active.map(e => e.pid), [102, 103]);
});

test('退出总时限：进程核验、Office 快照和 taskkill 共同计时，耗尽后只关自启 Edge 句柄', { skip: process.platform !== 'win32' }, t => {
  const office = require('../core/office-safe-kill');
  office.resetSnapshot();
  t.after(() => office.resetSnapshot());
  let clock = 10000;
  const calls = [], handles = [];
  t.mock.method(process, 'kill', () => true);
  const life = createChildLifecycle({ watchMs: 0, now: () => clock, logger: {},
    probeSync() { clock += 2400; return 10000; },
    runSync(exe, args, opts) {
      calls.push([path.basename(exe).toLowerCase(), opts.timeout]);
      clock += opts.timeout;
      return { status: null };
    } });
  life.register({ pid: 101, kind: 'edge', processStart: 10000 });
  life.register({ pid: 102, kind: 'edge', child: { pid: 102, kill() { handles.push(102); return true; } } });
  life.shutdownSync();
  assert.deepEqual(calls, [['powershell.exe', 2000], ['taskkill.exe', 600]]);
  assert.deepEqual(handles, [102]);
  assert.deepEqual(life.status().active.map(e => e.pid), [101]);
});

test('退出先并行通知两个接手者关窗，异步关闭不再等待运行期的进程查询', async t => {
  const requests = [], probes = [], alive = new Set([101, 102]);
  t.mock.method(process, 'kill', pid => { if (alive.has(pid)) return true; throw Error('gone'); });
  const life = createChildLifecycle({ watchMs: 0, logger: {},
    probeStarts: async pids => { probes.push(...pids); return new Map(); },
    probeSync: pid => { probes.push(pid); return 0; } });
  const ids = [...alive].map(pid => life.register({ pid, kind: 'edge', requestClose: () => requests.push(pid) }));
  life.beginShutdown();
  await life.reclaimAsync(ids[0], '用完已关');
  assert.deepEqual(probes, []);
  assert.deepEqual(requests, [101, 102]);
  alive.clear();
  life.shutdownSync();
  assert.deepEqual(requests, [101, 102]);
  assert.deepEqual(probes, []);
  assert.equal(life.status().active.length, 0);
});

test('退出时限不足不污染后续 Office 保护，也不按未经保护的 PID 结束进程树', { skip: process.platform !== 'win32' }, t => {
  const office = require('../core/office-safe-kill');
  t.after(() => office.resetSnapshot());
  t.mock.method(process, 'kill', () => true);
  for (const elapsed of [4600, 5000]) {
    office.resetSnapshot();
    let clock = 10000;
    const calls = [], handles = [];
    const life = createChildLifecycle({ watchMs: 0, now: () => clock, logger: {},
      probeSync() { clock += elapsed; return 0; },
      runSync(exe) { calls.push(exe); return { status: null }; } });
    life.register({ pid: 101, kind: 'edge', processStart: 10000 });
    life.register({ pid: 102, kind: 'edge', child: { pid: 102, kill() { handles.push(102); return true; } } });
    life.shutdownSync();
    const next = office.snapshotSync({ run: () => ({ status: 0, stdout: '203|202|10000|POWERPNT.EXE' }) });
    assert.equal(next?.[0]?.pid, 203, '后续正常快照不应被失败缓存拦截');
    assert.deepEqual(calls, []);
    assert.deepEqual(handles, [102]);
  }
});

test('最终清理：已认出进程号复用，剩余时间充足也不跨阶段重查', t => {
  const probes = [], killed = [];
  t.mock.method(process, 'kill', () => true);
  const life = createChildLifecycle({ watchMs: 0, logger: {},
    probeSync(pid) { probes.push(pid); return 10001; },
    killTreeSync(pid) { killed.push(pid); return true; } });
  const id = life.register({ pid: 101, kind: 'edge', processStart: 10000 });
  life.beginShutdown();
  life.reclaim(id);
  life.shutdownSync();
  assert.deepEqual(probes, [101]);
  assert.deepEqual(killed, []);
});

test('最终清理：两个接手者先经 killAll 和 closeSync，再到 shutdownSync 共用 5 秒', t => {
  const dataDir = tmpDir(t), probes = [], killed = [];
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  t.mock.method(process, 'kill', () => true);
  const life = createChildLifecycle({ dataDir, watchMs: 0, logger: {},
    probeSync(pid, timeout) {
      probes.push([pid, timeout]);
      Atomics.wait(sleeper, 0, 0, timeout);
      return 0;
    },
    killTreeSync(pid) { killed.push(pid); return true; } });
  const handles = [101, 102].map(pid => {
    const id = life.register({ pid, kind: 'edge' });
    return { closeSync: () => life.reclaim(id, '用完已关') };
  });
  const killAll = () => { for (const h of handles) h.closeSync(); };
  life.beginShutdown?.(); // 旧版没有入口，仍走完原顺序以测出重复等待。
  const start = performance.now();
  killAll();
  life.shutdownSync();
  const elapsed = performance.now() - start;
  t.diagnostic(`closeSync → shutdownSync ${elapsed.toFixed(1)} ms, probes=${JSON.stringify(probes)}`);
  assert.ok(elapsed <= 5500, `退出耗时 ${elapsed.toFixed(1)} ms，超过 5500 ms`);
  assert.deepEqual(probes.map(([pid]) => pid), [101]);
  assert.ok(probes[0][1] > 4500 && probes[0][1] <= 5000);
  assert.deepEqual(killed, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(life.file, 'utf8')).entries.map(e => e.pid), [101, 102]);
});

test('最终清理：main.js 在首次 killAll 或 closeSync 前开启退出时限', () => {
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const cleanup = main.match(/async function runFinalShutdownCleanup\(\) \{[\s\S]*?\n\}/)[0];
  const begin = cleanup.indexOf('childLifecycle.beginShutdown()');
  const close = cleanup.search(/\.(?:killAll|closeSync)\(/);
  assert.ok(begin >= 0 && begin < close, `beginShutdown 位置 ${begin}，首次同步关闭位置 ${close}`);
});

test('最终清理：取消重启后正常关闭重新获得独立的查询时间', t => {
  let clock = 10000;
  const probes = [];
  t.mock.method(process, 'kill', () => true);
  const life = createChildLifecycle({ watchMs: 0, now: () => clock, logger: {},
    probeSync(pid, timeout) { probes.push([pid, timeout]); clock += timeout; return 0; } });
  const id = life.register({ pid: 101, kind: 'edge' });
  life.beginShutdown();
  life.reclaim(id);
  life.cancelShutdown();
  life.reclaim(id);
  assert.deepEqual(probes, [[101, 5000], [101, 5000]]);
});

test('退出总时限：三个接手者查询挂满，后续 closeSync 不再等，仍直接结束有句柄的进程', t => {
  const dataDir = tmpDir(t), probes = [], killed = [];
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  t.mock.method(process, 'kill', () => true);
  const life = createChildLifecycle({ dataDir, watchMs: 0, logger: {},
    probeSync(pid, timeout = 5000) {
      probes.push([pid, timeout]);
      Atomics.wait(sleeper, 0, 0, timeout);
      return 0;
    },
    killTreeSync(pid) { killed.push(pid); return true; } });
  const ids = [101, 102, 103].map(pid => life.register({ pid, kind: 'edge' }));
  life.register({ pid: 104, child: { pid: 104 }, kind: 'edge' });
  const start = performance.now();
  life.shutdownSync();
  const elapsed = performance.now() - start;
  t.diagnostic(`shutdownSync ${elapsed.toFixed(1)} ms, probes=${JSON.stringify(probes)}`);
  assert.ok(elapsed <= 5500, `退出耗时 ${elapsed.toFixed(1)} ms，超过 5500 ms`);
  assert.equal(life.reclaim(ids[0], '用完已关'), false);
  assert.deepEqual(probes.map(([pid]) => pid), [101]);
  assert.ok(probes[0][1] > 4500 && probes[0][1] <= 5000);
  assert.deepEqual(killed, [104]);
  assert.deepEqual(JSON.parse(fs.readFileSync(life.file, 'utf8')).entries.map(e => e.pid), [101, 102, 103]);
  const row = JSON.parse(fs.readFileSync(path.join(dataDir, 'logs', 'child-lifecycle.log'), 'utf8'));
  assert.deepEqual([row.event, row.count], ['shutdown-unverified', 3]);
});

test('退出总时限：前一个进程和首次核对耗时都要从复核超时中扣除', t => {
  let clock = 10000;
  const probes = [], killed = [];
  t.mock.method(process, 'kill', () => true);
  const life = createChildLifecycle({ watchMs: 0, now: () => clock, logger: {},
    probeSync(pid, timeout = 5000) {
      probes.push([pid, timeout]);
      clock += probes.length === 1 ? 1200 : probes.length === 2 ? 2300 : timeout;
      return probes.length <= 2 ? 10000 : 0;
    },
    killTreeSync(pid) { killed.push(pid); return true; } });
  life.register({ pid: 101, kind: 'edge', processStart: 10000 });
  life.register({ pid: 102, kind: 'edge' });
  life.register({ pid: 103, kind: 'edge' });
  life.shutdownSync();
  assert.deepEqual(probes, [[101, 5000], [102, 3800], [102, 1500]]);
  assert.deepEqual(killed, [101]);
});

test('退出总时限：下次启动只收原进程，登记后瞬间复用的 PID 也不收', async t => {
  const dataDir = tmpDir(t), killed = [];
  let clock = 10000;
  t.mock.method(process, 'kill', pid => { if (pid === 900) throw new Error('gone'); });
  const opts = { dataDir, watchMs: 0, now: () => clock, logger: {},
    killTree(pid) { killed.push(pid); return true; } };
  const old = createChildLifecycle({ ...opts, hubPid: 900,
    probeSync(pid, timeout = 5000) { clock += timeout; return 0; } });
  old.register({ kind: 'edge', pid: 101, startedAt: 9900 });
  old.register({ kind: 'edge', pid: 102, startedAt: 9900 });
  old.register({ kind: 'edge', pid: 103, startedAt: 9900, processStart: 9950 });
  old.register({ kind: 'edge', pid: 104, startedAt: 9900, processStart: 9950 });
  old.shutdownSync();
  assert.deepEqual(killed, []);
  const next = createChildLifecycle({ ...opts, hubPid: 901,
    probeStarts: async () => new Map([[101, 9950], [102, 10001], [103, 9950], [104, 9951]]) });
  const result = await next.reclaimOrphans();
  assert.deepEqual(killed, [101, 103]);
  assert.deepEqual([result.checked, result.killed], [4, 2]);
  assert.equal(fs.existsSync(old.file), false);
});

test('审查 P2-2：A/B 两个 Hub 共用数据目录交替登记，互不覆盖；B 崩掉后 A 重启能按登记收回 B 的 Edge', async t => {
  const dataDir = tmpDir(t);
  const hubA = process.pid, hubB = 2147480001; // B 用不存在的进程号，代表「之后崩掉的那个 Hub」
  const A = createChildLifecycle({ dataDir, watchMs: 0, ...plenty, hubPid: hubA, killTree: () => true });
  const B = createChildLifecycle({ dataDir, watchMs: 0, ...plenty, hubPid: hubB, killTree: () => true });
  A.register({ pid: process.pid, kind: 'edge', purpose: 'A1', startedAt: 1000 });
  B.register({ pid: process.ppid, kind: 'edge', purpose: 'B1', startedAt: 2000 });
  A.register({ pid: process.pid, kind: 'edge', purpose: 'A2', startedAt: 3000 });
  const all = () => fs.readdirSync(A.dir).filter(n => n.endsWith('.json')).flatMap(n => JSON.parse(fs.readFileSync(path.join(A.dir, n), 'utf8')).entries.map(e => e.purpose)).sort();
  assert.deepEqual(all(), ['A1', 'A2', 'B1'], '三条登记都在（修前只剩 A1/A2）');
  assert.notEqual(A.file, B.file);
  // B 崩掉（不走 shutdown），A 侧另起一个新实例做启动清理：B 的那份被找到，PID+启动时间对得上就结束。
  const killed = [];
  const C = createChildLifecycle({ dataDir, watchMs: 0, ...plenty, hubPid: 999997, killTree: pid => { killed.push(pid); return true; },
    probeStarts: async pids => new Map(pids.map(p => [p, p === process.ppid ? 2000 : 1])) });
  const r = await C.reclaimOrphans();
  assert.deepEqual(killed, [process.ppid], '只结束 B 登记的那个');
  assert.equal(r.checked, 1, 'A 还活着，它那份原样不动');
  assert.equal(fs.existsSync(B.file), false, 'B 的登记收完即删');
  assert.deepEqual(JSON.parse(fs.readFileSync(A.file, 'utf8')).entries.map(e => e.purpose), ['A1', 'A2']);
});

test('审查 P2-2：新 Hub 复用了已崩 Hub 的 PID，不覆盖它留下的登记，启动清理照样收', async t => {
  const dataDir = tmpDir(t);
  const dir = path.join(dataDir, 'runtime', 'child-registry'); fs.mkdirSync(dir, { recursive: true });
  const me = 999996;
  fs.writeFileSync(path.join(dir, `hub-${me}.json`), JSON.stringify({ hubPid: me, entries: [{ id: 'old', hubPid: me, pid: process.pid, startedAt: 50000, kind: 'edge', userDataDir: '' }] }));
  const killed = [];
  const lc = createChildLifecycle({ dataDir, watchMs: 0, ...plenty, hubPid: me, killTree: pid => { killed.push(pid); return true; }, probeStarts: async () => new Map([[process.pid, 50000]]) });
  lc.register({ pid: process.ppid, kind: 'edge', purpose: '新的' });
  const r = await lc.reclaimOrphans();
  assert.equal(r.killed, 1);
  assert.deepEqual(killed, [process.pid]);
  assert.deepEqual(JSON.parse(fs.readFileSync(lc.file, 'utf8')).entries.map(e => e.purpose), ['新的']);
});

test('分身：旧会话关不掉时不另开新会话', async () => {
  const { AgentSessions } = require('../core/avatar/agent-session');
  const live = new Set(['old']); let created = 0;
  const s = new AgentSessions({ getSession: id => (live.has(id) ? { status: 'running' } : null), closeSession: async () => { throw new Error('busy'); },
    createSession: async () => { created += 1; return { ok: true }; } });
  await assert.rejects(s.ensure({ id: 'av1' }, { id: 'old', questions: 999 }, os.tmpdir()), /还没关掉/);
  assert.equal(created, 0);
  live.clear();
  const fresh = await s.ensure({ id: 'av1' }, { id: 'old', questions: 999 }, os.tmpdir());
  assert.equal(created, 1);
  assert.ok(fresh.id);
});

test('后台 CodeAgent 会话关闭补杀：只对 CodeAgent 会话、快照里有整棵树时才安排', async () => {
  const { prepareCloseSweep } = require('../core/session-close-sweep');
  const procs = [{ pid: 100, ppid: 1, startedAt: 10, name: 'cmd.exe' }, { pid: 101, ppid: 100, startedAt: 11, name: 'node.exe' }, { pid: 102, ppid: 101, startedAt: 12, name: 'msedge.exe' }];
  const inspect = () => ({ snapshot: async () => ({ processes: procs }), getCached: () => null });
  const mgr = kind => ({ sessions: new Map([['s1', { info: { kind }, pty: { pid: 100 } }]]), listLivePtyPids: () => [100] });
  assert.equal(await prepareCloseSweep(mgr('powershell'), 's1', { inspect, platform: 'win32' }), null);
  assert.equal(await prepareCloseSweep(mgr('codeagent'), 's1', { inspect, platform: 'linux' }), null);
  const r = await prepareCloseSweep(mgr('codeagent'), 's1', { inspect, platform: 'win32', log: () => {} });
  assert.deepEqual(r.before.map(p => p.pid).sort(), [100, 101, 102]);
  assert.equal(typeof r.schedule, 'function');
});

test('审查 #3：启动清理之前先有新登记，也不会冲掉上次遗留的条目', async t => {
  const dataDir = tmpDir(t);
  const file = path.join(dataDir, 'runtime', 'child-registry.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ entries: [{ id: 'old', hubPid: 2147480000, pid: process.pid, startedAt: 50000, kind: 'edge', userDataDir: '' }] }));
  const killed = [];
  const lc = createChildLifecycle({ dataDir, watchMs: 0, ...plenty, hubPid: 999999, killTree: pid => { killed.push(pid); return true; }, probeStarts: async () => new Map([[process.pid, 50000]]) });
  lc.register({ pid: process.pid, kind: 'edge', purpose: '新的' });
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).entries.some(e => e.id === 'old'));
  const r = await lc.reclaimOrphans();
  assert.equal(r.killed, 1);
  assert.deepEqual(killed, [process.pid]);
});

test('审查 #2：结束失败时保留登记；查不到启动时间时遗留条目留到下次', async t => {
  const dataDir = tmpDir(t);
  const lc = createChildLifecycle({ dataDir, watchMs: 0, ...plenty, probeSync: () => 1234, killTree: () => false });
  const id = lc.register({ pid: process.pid, kind: 'edge', purpose: 'x', processStart: 1234 });
  assert.equal(lc.reclaim(id, '用完已关'), false);
  assert.equal(lc.status().active.length, 1);
  assert.match(lc.status().recent[0].reason, /结束失败/);
  const file = path.join(dataDir, 'runtime', 'child-registry.json');
  fs.writeFileSync(file, JSON.stringify({ entries: [{ id: 'old', hubPid: 2147480000, pid: process.pid, startedAt: 50000, kind: 'edge', userDataDir: '' }] }));
  const lc2 = createChildLifecycle({ dataDir, watchMs: 0, ...plenty, hubPid: 999998, killTree: () => true, probeStarts: async () => new Map() });
  const r = await lc2.reclaimOrphans();
  assert.equal(r.killed, 0);
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).entries.some(e => e.id === 'old'));
});

// 审查 P2-3：Edge 结束失败（进程还活着）时不交还名额，等它真正退出再交还；否则同时开着的 Edge 会越积越多。
function fakeEdgeEnv({ reclaimOk }) {
  const { EventEmitter } = require('events');
  const proc = Object.assign(new EventEmitter(), { pid: 424242, exitCode: null, signalCode: null });
  const calls = { released: 0, reclaim: 0 };
  const lifecycle = { acquire: async () => () => { calls.released += 1; }, register: () => 'edge-1', unregister: () => true,
    reclaim: () => { calls.reclaim += 1; return reclaimOk(); } };
  const opts = { purpose: 't', edgePath: 'fake-msedge.exe', spawnFn: () => proc, lifecycle, startWaitMs: 30, logger: { warn() {}, info() {} } };
  return { proc, calls, opts };
}
test('审查 P2-3：Edge 结束失败时名额不交还，进程退出后才交还并删临时目录', async t => {
  holdEventLoop(t);
  const { launchHeadlessEdge } = require('../main/edge-headless');
  const { proc, calls, opts } = fakeEdgeEnv({ reclaimOk: () => false });
  let tmp = '';
  await assert.rejects(launchHeadlessEdge({ ...opts, prepare: async d => { tmp = d; } }), /没有启动/);
  assert.equal(calls.reclaim, 1);
  assert.equal(calls.released, 0, '进程还活着，名额不交还（修前这里是 1）');
  assert.ok(fs.existsSync(tmp), '目录留给退出后再删');
  proc.exitCode = 1; proc.emit('exit', 1);
  assert.equal(calls.released, 1, '真正退出后交还一次');
  for (let i = 0; i < 200 && fs.existsSync(tmp); i++) await new Promise(resolve => setTimeout(resolve, 5)); // 目录异步删，不卡主线程
  assert.equal(fs.existsSync(tmp), false);
  proc.emit('exit', 1);
  assert.equal(calls.released, 1, '不重复交还');
});
test('审查 P2-3：结束成功、或进程本来就已退出，照常立即交还名额', async t => {
  holdEventLoop(t);
  const { launchHeadlessEdge } = require('../main/edge-headless');
  for (const env of [fakeEdgeEnv({ reclaimOk: () => true }), (() => { const e = fakeEdgeEnv({ reclaimOk: () => false }); e.proc.exitCode = 0; return e; })()]) {
    await assert.rejects(launchHeadlessEdge(env.opts));
    assert.equal(env.calls.released, 1);
  }
});

test('孤儿巡检：登记它的 Hub 已不在、运行超过 30 分钟才收；刚起不久的留到下一轮；每收一个写日志并回调提示', async t => {
  const dataDir = tmpDir(t);
  const dir = path.join(dataDir, 'runtime', 'child-registry'); fs.mkdirSync(dir, { recursive: true });
  const deadHub = 999995, T = 10 * 24 * 3600 * 1000;
  // process.pid 当作挂了 10 天的孤儿，process.ppid 当作刚起 5 分钟的（两者都活着，启动时间按登记值核对）。
  fs.writeFileSync(path.join(dir, `hub-${deadHub}.json`), JSON.stringify({ hubPid: deadHub, entries: [
    { id: 'old', hubPid: deadHub, pid: process.pid, startedAt: 1000, kind: 'codeagent-print', purpose: 'ask-aside' },
    { id: 'young', hubPid: deadHub, pid: process.ppid, startedAt: T - 5 * 60000, kind: 'codeagent-print', purpose: 'auto-title' },
  ] }));
  const killed = [];
  const lc = createChildLifecycle({ dataDir, watchMs: 0, ...plenty, hubPid: 999994, now: () => T, killTree: pid => { killed.push(pid); return true; },
    probeStarts: async pids => new Map(pids.map(p => [p, p === process.pid ? 1000 : T - 5 * 60000])) });
  const r = await lc.reclaimOrphans({ minAgeMs: 30 * 60000, reason: '按孤儿回收' });
  assert.deepEqual(killed, [process.pid], '只收运行超过 30 分钟的那个');
  assert.deepEqual(r.reclaimed.map(x => [x.pid, x.purpose, x.ageMin]), [[process.pid, 'ask-aside', Math.round((T - 1000) / 60000)]]);
  const left = JSON.parse(fs.readFileSync(path.join(dir, `hub-${deadHub}.json`), 'utf8')).entries.map(e => e.id);
  assert.deepEqual(left, ['young'], '没到时间的留着下一轮再看');
  const log = fs.readFileSync(path.join(dataDir, 'logs', 'child-lifecycle.log'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(log.length, 1);
  assert.equal(log[0].event, 'orphan-reclaimed'); assert.equal(log[0].pid, process.pid); assert.equal(log[0].ownerHubPid, deadHub);
});

test('孤儿巡检：启动时间对不上（PID 被复用）不结束，登记它的 Hub 还活着也不动', async t => {
  const dataDir = tmpDir(t);
  const dir = path.join(dataDir, 'runtime', 'child-registry'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'hub-999993.json'), JSON.stringify({ hubPid: 999993, entries: [{ id: 'reused', hubPid: 999993, pid: process.pid, startedAt: 1000, kind: 'codeagent-print' }] }));
  fs.writeFileSync(path.join(dir, `hub-${process.ppid}.json`), JSON.stringify({ hubPid: process.ppid, entries: [{ id: 'livehub', hubPid: process.ppid, pid: process.pid, startedAt: 1000, kind: 'codeagent-print' }] }));
  const killed = [];
  const lc = createChildLifecycle({ dataDir, watchMs: 0, ...plenty, hubPid: 999992, now: () => 10 * 24 * 3600 * 1000, killTree: pid => { killed.push(pid); return true; },
    probeStarts: async () => new Map([[process.pid, 9_000_000]]) });
  const r = await lc.reclaimOrphans({ minAgeMs: 30 * 60000 });
  assert.deepEqual(killed, []);
  assert.equal(r.reclaimed.length, 0);
  assert.ok(fs.existsSync(path.join(dir, `hub-${process.ppid}.json`)), '活着的 Hub 那份原样保留');
});

test('接线：Hub 启动后每 10 分钟巡检孤儿并给界面一行提示；问一下、进展代写的单次问答都登记 PID', () => {
  const root = path.join(__dirname, '..');
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /childLifecycle\.startOrphanSweep\(\{ onReclaimed: notifyOrphansReclaimed \}\)/);
  assert.match(main, /sendToRenderer\('session-notice', \{ level: 'info', message: `已结束 \$\{list\.length\} 个遗留的后台进程/);
  const ask = fs.readFileSync(path.join(root, 'main/ask-aside/service.js'), 'utf8');
  assert.match(ask, /lifecycle: 'ask-aside', lifecycleMaxMs:/);
  assert.match(ask, /registry\.register\(\{ pid: child\.pid, kind: 'codeagent-print', purpose: String\(lifecycle\)/);
  assert.match(fs.readFileSync(path.join(root, 'main/progress-card-service.js'), 'utf8'), /purpose: 'progress-ghost'/);
});

test('问一下：给了用途名就登记子进程，进程退出后注销', async () => {
  const { EventEmitter } = require('node:events');
  const { runAsk } = require('../main/ask-aside/service');
  const calls = [];
  const registry = { register: e => { calls.push(['reg', e.purpose, e.kind]); return 'id1'; }, unregister: id => calls.push(['unreg', id]) };
  const child = new EventEmitter();
  child.pid = 2147483000; // 不存在的 PID：pidAlive 为假，退出后即可注销
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stderr.setEncoding = () => {};
  child.stdin = Object.assign(new EventEmitter(), { end: () => setTimeout(() => { child.stdout.emit('data', '答案'); child.emit('exit', 0); child.emit('close', 0); }, 5) });
  const r = await runAsk({ config: { flavor: 'codeagent', command: 'codeagent' }, cwd: os.tmpdir(), fresh: true, question: '问', spawnFn: () => child,
    lifecycle: 'ask-aside', childLifecycle: registry }).catch(e => e);
  await new Promise(res => setTimeout(res, 20));
  assert.deepEqual(calls[0], ['reg', 'ask-aside', 'codeagent-print']);
  assert.ok(calls.some(c => c[0] === 'unreg'), '退出后注销：' + JSON.stringify(calls) + ' ' + (r && r.message));
});

test('用户点的登录（priority）排到后台取数前面；优先的之间按先来后到；超时文案不写「0 分钟」', async () => {
  const lc = createChildLifecycle({ watchMs: 0, ...plenty, env: {} });
  const r0 = await lc.acquire('edge', { purpose: '帖子取数' });
  const order = [];
  const take = (purpose, priority) => lc.acquire('edge', { purpose, priority, waitMs: 5000 }).then(rel => { order.push(purpose); return rel; });
  const pA = take('考勤取数', false), pB = take('内源下载记录', false), pL1 = take('w3 登录 1', true), pL2 = take('w3 登录 2', true);
  await new Promise(r => setTimeout(r, 10));
  r0();
  for (const p of [pL1, pL2, pA, pB]) (await p)();
  assert.deepEqual(order, ['w3 登录 1', 'w3 登录 2', '考勤取数', '内源下载记录']);
  const hold = await lc.acquire('edge');
  await assert.rejects(lc.acquire('edge', { waitMs: 30 }), e => e.code === 'CHILD_QUEUE_TIMEOUT' && /1 秒/.test(e.message) && !/0 分钟/.test(e.message));
  hold();
});
