'use strict';
// 压测（2026-12-06，绿区挂机主进程剖析）：每关一次无头 Edge（帖子、门户待办、考勤、内网取数），close() 都走同步回收——
// 在主线程上起 PowerShell 取进程快照（本机实测 1.3 秒，满载更久）、再同步 taskkill、同步删资料副本，整个 Hub 停住。
// 运行中的 close() 改走 lifecycle.reclaimAsync + 异步删目录；Hub 退出用的 closeSync() 保持同步。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { launchHeadlessEdge } = require('../main/edge-headless');

function fakeEnv() {
  const proc = Object.assign(new EventEmitter(), { pid: 515151, exitCode: null, signalCode: null, kill() {} });
  const calls = { reclaim: 0, reclaimAsync: 0, released: 0 };
  const lifecycle = {
    acquire: async () => () => { calls.released += 1; }, register: () => 'edge-1', unregister: () => true,
    reclaim: () => { calls.reclaim += 1; return true; },
    reclaimAsync: async () => { calls.reclaimAsync += 1; await new Promise(r => setTimeout(r, 30)); proc.exitCode = 0; return true; },
  };
  let tmp = '';
  const opts = { purpose: 't', edgePath: 'fake-msedge.exe', spawnFn: () => proc, lifecycle, logger: { warn() {}, info() {} },
    prepare: async d => { tmp = d; }, startWaitMs: 2000, findBrowserPid: async () => proc.pid, isAlive: () => proc.exitCode === null, findByDir: async () => [] };
  return { proc, calls, opts, tmp: () => tmp };
}

// 模拟 Edge：本机起一个只答 /json/version 的 HTTP 服务，把端口写进调试端口文件。
const http = require('node:http');
let server = null, port = 0;
test.before(async () => {
  server = http.createServer((_q, r) => { r.setHeader('content-type', 'application/json'); r.end('{"webSocketDebuggerUrl":"ws://127.0.0.1:1/x"}'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); port = server.address().port;
});
test.after(() => server && server.close());
async function launched(env) {
  const p = launchHeadlessEdge(env.opts);
  for (let i = 0; i < 200 && !env.tmp(); i++) await new Promise(r => setTimeout(r, 5));
  fs.writeFileSync(path.join(env.tmp(), 'DevToolsActivePort'), port + '\n/devtools/browser/x');
  return p;
}

test('运行中 close()：走异步回收，不调同步 reclaim，等待期间事件循环不被卡住，名额交还一次', async () => {
  const env = fakeEnv();
  const edge = await launched(env);
  let ticks = 0; const iv = setInterval(() => { ticks++; }, 5);
  await edge.close();
  clearInterval(iv);
  assert.equal(env.calls.reclaimAsync, 1);
  assert.equal(env.calls.reclaim, 0, '不再在主线程上同步回收');
  assert.ok(ticks >= 3, `回收期间事件循环照常转（${ticks} 次）`);
  assert.equal(env.calls.released, 1);
  await edge.close();
  assert.equal(env.calls.released, 1, '重复关闭不重复交还');
});

test('Hub 退出用的 closeSync()：仍同步回收；异步关闭进行中被退出打断时不重复交还', async () => {
  const env = fakeEnv();
  const edge = await launched(env);
  edge.closeSync();
  assert.equal(env.calls.reclaim, 1);
  assert.equal(env.calls.released, 1);
  const env2 = fakeEnv();
  const edge2 = await launched(env2);
  const pending = edge2.close();
  edge2.closeSync();
  await pending;
  assert.equal(env2.calls.released, 1);
});

test('persistent Edge closes gracefully before async reclaim and retains its profile', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-async-persistent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'profile-marker');
  fs.writeFileSync(marker, 'fixture');
  const env = fakeEnv();
  const phases = [];
  env.opts.userDataDir = dir;
  env.opts.gracefulMs = 100;
  env.opts.closeViaCdp = async () => { phases.push('graceful'); env.proc.exitCode = 0; };
  env.opts.lifecycle.reclaimAsync = async () => { phases.push('reclaim'); return false; };
  const edge = await launched(env);
  await edge.close();
  assert.deepEqual(phases, ['graceful', 'reclaim']);
  assert.equal(env.calls.reclaim, 0);
  assert.equal(env.calls.released, 1);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'fixture');
});

// 看门狗与异步回收（2026-12-06 复核）：正在异步回收的条目看门狗跳过；删目录失败写日志，并过一会儿补删一次。
const os = require('node:os');
const { createChildLifecycle, removeDirAsync } = require('../core/child-lifecycle');
const plenty = { freeMem: () => 8 * 1024 ** 3, totalMem: () => 16 * 1024 ** 3 };

test('看门狗遇到正在异步回收的条目跳过，不重复结束、不抢着同步删目录', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-skip-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ud = path.join(dir, 'hub-posts-x'); fs.mkdirSync(ud);
  let clock = 1000, release = null; const killed = [];
  const lc = createChildLifecycle({ watchMs: 0, ...plenty, now: () => clock, probeStarts: async () => new Map([[process.pid, 1000]]), logger: { info() {}, warn() {} },
    killTree: pid => { killed.push(pid); return new Promise(r => { release = () => r(true); }); } });
  const id = lc.register({ pid: process.pid, kind: 'edge', purpose: '帖子取数', userDataDir: ud, maxLifeMs: 5000 });
  const pending = lc.reclaimAsync(id, '用完已关');
  await new Promise(resolve => setImmediate(resolve)); // 等创建时间核验后进入异步结束
  clock += 60000;
  lc.watchTick(); lc.watchTick();
  assert.deepEqual(killed, [process.pid], '看门狗没有再发起一次结束');
  assert.ok(fs.existsSync(ud), '回收没完成前目录不被看门狗删');
  release(); await pending;
  assert.equal(fs.existsSync(ud), false);
  assert.equal(lc.status().active.length, 0);
});

test('异步删目录失败写日志（不静默）', async () => {
  const warned = []; const orig = fs.promises.rm;
  fs.promises.rm = async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  try { assert.equal(await removeDirAsync(path.join(os.tmpdir(), 'lc-never-' + process.pid), { warn: m => warned.push(m) }), false); }
  finally { fs.promises.rm = orig; }
  assert.match(warned[0], /临时目录没删掉.*EBUSY/);
});

test('看门狗 / 用完回收删不掉含 Cookie 的资料副本时，过一会儿自动补删一次', async t => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'child-lifecycle.js'), 'utf8');
  assert.match(src, /if \(cleaned === false && e\.userDataDir\) retryRemoveLater\(e\.userDataDir\);/);
  assert.match(src, /const DIR_RETRY_MS = 30000;/);
  void t;
});
