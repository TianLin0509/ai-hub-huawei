'use strict';
// 社区 › 我的团队 点开不卡死（2026-12-04）：
// 根因之一是主进程对「最近会话的工作目录」逐个同步 existsSync，目录在已断开的网络共享上时每个卡约 21 秒，整窗无响应。
// 改成异步后还要防线程池被占满：异步 stat 跑在 libuv 线程池（默认 4 个线程），超时后底层请求仍占着线程约 21 秒。
// 这里用一个 4 线程的模拟线程池：断开共享上的 stat 会占住一个线程 HOLD_MS 后才报错（按比例缩短的「21 秒」），
// 验证：探测最多同时占 2 个线程、同一共享只敲一次门、Hub 其它文件读写不被饿死、事件循环不被锁；
// 以及用户亲手选目录时强制重探、历史会话检索遇到核对不了的目录按私密处理。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPathProbe, rootOf } = require('../core/community-crew/path-probe');
const { createCrewTaskRunner } = require('../main/community-crew-task-runner');
const { isPrivateSessionRow, isUserLevelMemory, resolveRealDirs } = require('../core/community-crew/local-knowledge');

const HOLD_MS = 1200;        // 断开共享上一次 stat 占线程多久（真实约 21 秒）
const PROBE_TIMEOUT = 150;   // 单次探测时限（真实 1.5 秒）
const DEAD_HOSTS = new Set();
const UNC = (host, i) => { DEAD_HOSTS.add(host); return `\\\\${host}\\dev\\proj${i}`; };
const isDead = p => { const r = rootOf(p); return [...DEAD_HOSTS].some(h => r.startsWith(`\\\\${h}\\`.toLowerCase())); };

// 模拟 libuv 线程池：同时最多 4 个任务，其余排队。
function threadPool(size = 4) {
  let busy = 0; const q = [];
  const pump = () => { while (busy < size && q.length) { const job = q.shift(); busy++; job().finally(() => { busy--; pump(); }); } };
  return { run: fn => new Promise((res, rej) => { q.push(() => Promise.resolve().then(fn).then(res, rej)); pump(); }), get busy() { return busy; } };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function fakeFs(pool, calls) {
  return {
    stat: p => pool.run(async () => {
      calls.push(p);
      if (isDead(p)) { await sleep(HOLD_MS); const e = new Error('ETIMEDOUT'); e.code = 'ETIMEDOUT'; throw e; }
      return fs.promises.stat(p);
    }),
    realpath: p => pool.run(() => fs.promises.realpath(p)),
  };
}
// Hub 其它文件读写：每 30ms 往同一个线程池丢一个 2ms 的小任务，记录排队 + 执行的最长耗时。
function otherFsLoad(pool) {
  let max = 0, stop = false;
  (async () => { while (!stop) { const s = Date.now(); await pool.run(() => sleep(2)); max = Math.max(max, Date.now() - s); await sleep(30); } })();
  return () => { stop = true; return max; };
}
function heartbeat() {
  let last = Date.now(), max = 0;
  const t = setInterval(() => { const n = Date.now(); max = Math.max(max, n - last); last = n; }, 20);
  return () => { clearInterval(t); return max; };
}

test('根的识别：UNC 取 \\\\主机\\共享，盘符取 X:\\', () => {
  assert.equal(rootOf('\\\\10.1.2.3\\dev\\a\\b'), '\\\\10.1.2.3\\dev');
  assert.equal(rootOf('//10.1.2.3/dev/a'), '\\\\10.1.2.3\\dev');
  assert.equal(rootOf('Z:\\work\\x'), 'z:\\');
});

test('同一断开共享下的多个目录只敲一次门；超时后底层请求仍占线程，但探测最多同时占 2 个线程', async () => {
  const pool = threadPool(4), calls = [];
  const probe = createPathProbe({ ...fakeFs(pool, calls), timeoutMs: PROBE_TIMEOUT, networkDrives: () => new Set() });
  const dirs = Array.from({ length: 10 }, (_, i) => UNC('10.255.1.1', i)).concat(Array.from({ length: 10 }, (_, i) => UNC('10.255.1.2', i)));
  const stopOther = otherFsLoad(pool);
  const res = await Promise.all(dirs.map(d => probe.probe(d)));
  assert.ok(res.every(r => !r.ok && r.reason === 'unknown'), '断开共享上的目录判「没法确定」，不判「不存在」');
  await sleep(HOLD_MS + 200);
  const otherMax = stopOther();
  assert.ok(probe._stats.maxBusy <= 2, `探测同时占用线程应 ≤2，实际 ${probe._stats.maxBusy}`);
  assert.equal(calls.filter(isDead).length, 2, `两个断开的共享各只敲一次门，实际 ${calls.filter(isDead).length}`);
  assert.ok(otherMax < 300, `Hub 其它文件读写最长等待应 < 300ms（没被饿死），实际 ${otherMax}ms`);
  // 10 分钟内再问：直接用「根不可达」的记录，不再发请求
  const n = calls.length;
  const again = await probe.probe(UNC('10.255.1.1', 99));
  assert.equal(again.reason, 'unknown');
  assert.equal(calls.length, n);
});

test('真实规模：1400 个会话、40 个在 2 个断开的共享上，候选工作区 3 秒内收尾，不锁事件循环、不饿死其它读写', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-nofreeze-'));
  try {
    const sessions = [];
    for (let i = 0; i < 1400; i++) {
      let cwd;
      if (i % 35 === 0) cwd = UNC(i % 2 ? '10.255.2.1' : '10.255.2.2', i);       // 40 个目录在 2 台断开的远端开发机共享上
      else if (i % 7 === 0) { cwd = path.join(root, 'live' + i); fs.mkdirSync(cwd); } // 还在的本机目录
      else cwd = path.join(root, 'gone', 'wt' + i);                                 // 已删掉的 worktree
      sessions.push({ hubId: 's' + i, cwd, lastActiveAt: 10_000_000 - i });
    }
    const pool = threadPool(4), calls = [];
    const probe = createPathProbe({ ...fakeFs(pool, calls), timeoutMs: PROBE_TIMEOUT, networkDrives: () => new Set() });
    const runner = createCrewTaskRunner({ dataDir: path.join(root, 'data'), getRecentSessions: () => sessions, pathProbe: probe });
    const stopBeat = heartbeat(), stopOther = otherFsLoad(pool);
    const t0 = Date.now();
    const r = await runner.listWorkspaces();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 3600, `应在 3 秒截止附近收尾，实际 ${elapsed}ms`);
    assert.ok(r.workspaces.length > 0 && r.workspaces.length <= 12);
    assert.ok(r.workspaces.every(w => w.path.startsWith(path.join(root, 'live'))), '只返回还在的本机目录');
    const order = r.workspaces.map(w => Number(path.basename(w.path).slice(4)));
    assert.deepEqual(order, order.slice().sort((a, b) => a - b), '保持最近使用在前');
    await sleep(HOLD_MS);
    assert.ok(stopBeat() < 200, '事件循环心跳最大间隔应 < 200ms');
    assert.ok(stopOther() < 300, 'Hub 其它文件读写没被饿死');
    assert.ok(probe._stats.maxBusy <= 2);
    assert.ok(calls.filter(isDead).length <= 2, `每个断开的共享最多敲一次门，实际 ${calls.filter(isDead).length}`);
    const t1 = Date.now();
    const r2 = await runner.listWorkspaces();
    assert.ok(Date.now() - t1 < 1000, '第二次直接用缓存');
    assert.ok(r2.workspaces.length >= r.workspaces.length);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('最坏情况：最近会话全在不同的断开共享上，名额被占满时本机目录照样立刻能查到（本机盘不进名额）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-nofreeze-'));
  try {
    const sessions = [];
    for (let i = 0; i < 6; i++) sessions.push({ cwd: UNC('10.255.3.' + i, i), lastActiveAt: 100 - i });
    for (let i = 0; i < 3; i++) { const cwd = path.join(root, 'live' + i); fs.mkdirSync(cwd); sessions.push({ cwd, lastActiveAt: 50 - i }); }
    const pool = threadPool(4), calls = [];
    const probe = createPathProbe({ ...fakeFs(pool, calls), timeoutMs: PROBE_TIMEOUT, networkDrives: () => new Set() });
    const runner = createCrewTaskRunner({ dataDir: path.join(root, 'data'), getRecentSessions: () => sessions, pathProbe: probe });
    const r = await runner.listWorkspaces();
    assert.equal(r.workspaces.length, 3, '3 个本机目录第一次就拿到');
    assert.ok(r.slowSkipped > 0, '断开共享上的没法确定，如实报出来，界面据此过几秒再取');
    assert.ok(probe._stats.netCalls <= 6 && probe._stats.maxBusy <= 2);
    // 本机目录在名额占满期间强制重探（用户亲手选目录启动委托的路径）：立刻成功，不报「忙」
    const forced = await probe.probe(path.join(root, 'live1'), { force: true, timeoutMs: 4000 });
    assert.equal(forced.ok, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// 可控的网络共享：dead 时 stat 占 holdMs 后报错；活着时 stat 用 delayMs 返回目录。
function controllableShare({ holdMs = 400, delayMs = 0 } = {}) {
  const st = { dead: true, calls: 0 };
  st.stat = async () => { st.calls++; if (st.dead) { await sleep(holdMs); throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }); } if (delayMs) await sleep(delayMs); return { isDirectory: () => true }; };
  st.realpath = async p => p;
  return st;
}

test('用户亲手选的目录：强制重探，不吃 10 分钟的「不可达」记录', async () => {
  const sh = controllableShare();
  const probe = createPathProbe({ stat: sh.stat, realpath: sh.realpath, timeoutMs: 100, networkDrives: () => new Set() });
  const dir = `//10.66.0.1/dev/proj`; // 不可达的网络共享（UNC）
  assert.equal((await probe.probe(dir)).reason, 'unknown');
  await sleep(450);
  sh.dead = false;
  assert.equal((await probe.probe(dir)).reason, 'unknown', '平时走「根不可达」记录，不再去敲门');
  const forced = await probe.probe(dir, { force: true, timeoutMs: 1000 });
  assert.equal(forced.ok, true, '强制重探能认出恢复的共享');
});

test('时限被截短（调用方余量不够）时不写「不可达」记录；正常时限超时的，底层后来成功会自动改回可达', async () => {
  const sh = controllableShare({ delayMs: 120 });
  sh.dead = false; // 共享是通的，只是慢（120ms）
  const probe = createPathProbe({ stat: sh.stat, realpath: sh.realpath, timeoutMs: 400, networkDrives: () => new Set() });
  const dir = `//10.66.0.2/dev/proj`; // 不可达的网络共享（UNC）
  const cut = await probe.probe(dir, { timeoutMs: 50 });       // 余量只剩 50ms
  assert.equal(cut.reason, 'unknown');
  assert.equal(probe._roots.get(rootOf(dir))?.ok, undefined, '截短的超时不写根记录');
  await sleep(150);
  assert.equal((await probe.probe(dir)).ok, true, '下一次给足时限就能查到');

  const sh2 = controllableShare({ delayMs: 300 });
  sh2.dead = false; // 根第一次很慢（300ms > 时限 150ms），之后恢复正常
  const p2 = createPathProbe({ stat: sh2.stat, realpath: sh2.realpath, timeoutMs: 150, networkDrives: () => new Set() });
  const dir2 = `//10.66.0.3/dev/proj`; // 不可达的网络共享（UNC）
  assert.equal((await p2.probe(dir2)).reason, 'unknown');
  assert.equal(p2._roots.get(rootOf(dir2)).ok, false, '用满时限仍超时，记为不可达');
  await sleep(250);
  assert.equal(p2._roots.get(rootOf(dir2)).ok, true, '底层请求后来成功，自动改回可达');
});

test('本机盘不进名额、不记负缓存：两个断开共享占满名额时，本机目录照常；历史会话检索把「没法确定」当私密', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-nofreeze-'));
  try {
    const pool = threadPool(4), calls = [];
    const probe = createPathProbe({ ...fakeFs(pool, calls), timeoutMs: PROBE_TIMEOUT, networkDrives: () => new Set() });
    const deadA = UNC('10.255.7.1', 1), deadB = UNC('10.255.7.2', 1);
    void probe.probe(deadA); void probe.probe(deadB);
    await sleep(20);
    const local = path.join(root, 'proj'); fs.mkdirSync(local);
    const t0 = Date.now();
    const r = await probe.probe(local);
    assert.equal(r.ok, true);
    assert.ok(Date.now() - t0 < 100, '本机目录不排队');
    const missing = await probe.probe(path.join(root, 'nope'));
    assert.equal(missing.reason, 'missing');
    const realOf = await resolveRealDirs([UNC('10.255.7.9', 2), local, path.join(root, 'nope')], probe, 100);
    assert.equal(realOf(UNC('10.255.7.9', 2)), null, '名额被占、没法确定 → null（按私密处理）');
    assert.ok(realOf(local));
    assert.equal(realOf(path.join(root, 'nope')), path.resolve(path.join(root, 'nope')), '确定不存在才退回 path.resolve');
    await sleep(HOLD_MS + 100);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('历史会话隐私过滤：工作目录核对不了（超时）就按私密处理；用户级记忆不拿来作答', () => {
  assert.equal(isPrivateSessionRow({ title: '排查 scheduler 丢包', cwd: '\\\\10.255.9.9\\dev\\p' }, '', '', () => null), true);
  assert.equal(isPrivateSessionRow({ title: '排查 scheduler 丢包', cwd: 'D:/proj' }, '', '', () => path.resolve('D:/proj')), false);
  // 虚构主目录（不写真实用户路径）：编码后的项目目录名为 E--home-demo
  const home = path.win32.normalize('E:/home/demo');
  const mem = proj => path.win32.join(home, '.claude', 'projects', proj, 'memory');
  assert.equal(isUserLevelMemory(path.win32.join(mem('E--home-demo'), 'MEMORY.md'), home), true);
  assert.equal(isUserLevelMemory(mem('E--home-demo').split('\\').join('/') + '/notes.md', home), true);
  assert.equal(isUserLevelMemory(path.win32.join(mem('D--AIWork-sched'), 'MEMORY.md'), home), false);
});

test('添加资料目录：只校验新加的目录，已授权的旧目录（可能在断开的网络盘上）不再同步重验', async t => {
  const { createCrewService } = require('../core/community-crew/service');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-nofreeze-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const oldDir = UNC('10.255.8.1', 1);
  fs.mkdirSync(path.join(dataDir, 'community', 'crew'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'community', 'crew', 'state.json'), JSON.stringify({ answerDirs: [oldDir] }));
  const svc = createCrewService({ dataDir, transport: 'http', httpHost: '127.0.0.1', httpPort: 0, ipCandidates: () => ['127.0.0.1'],
    timers: { setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} },
    legacyShareTools: { detectLegacyShare: async () => ({ exists: false }) }, logger: { warn() {} } });
  t.after(() => svc.stop());
  const touched = [];
  for (const name of ['existsSync', 'statSync', 'realpathSync']) {
    const orig = fs[name];
    t.mock.method(fs, name, (p, ...a) => { if (String(p).includes('10.255.8.1')) touched.push(name); return orig.call(fs, p, ...a); });
  }
  const newDir = path.join(root, 'docs'); fs.mkdirSync(newDir);
  const r = await svc.handlers['set-settings']({ addAnswerDir: newDir });
  assert.notEqual(r && r.ok, false);
  assert.deepEqual(touched, [], '旧目录不应被同步 existsSync / statSync / realpathSync');
  assert.deepEqual(svc._state().answerDirs, [oldDir, newDir]);
});
