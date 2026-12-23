'use strict';
// 主线程不再同步等子进程（2026-12-04）：低配实测（可用内存 12 GB、4 核、换页高峰）主进程卡 5.2 秒，
// 头号嫌疑是主线程上同步拉 powershell 查进程启动时间（5 秒超时）与同步 taskkill（10 秒超时）。
// 这里证明：进程身份核对与按进程树结束，在运行期都不再走 child_process 的同步 API，调用立即返回、事件循环不卡。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const ROOT = path.join(__dirname, '..');
const src = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('静态：进程身份核对整个模块不再用同步子进程 API', () => {
  const code = src('core/owned-process.js').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /execFileSync|spawnSync|execSync|birthSync/);
});

test('静态：按进程树结束的默认实现是异步 spawn；同步 taskkill 只留在同步收尾专用的 defaultKillTreeSync', () => {
  const code = src('core/child-lifecycle.js');
  const asyncFn = code.slice(code.indexOf('function defaultKillTree('), code.indexOf('function defaultKillTreeSync('));
  assert.match(asyncFn, /spawnFn\('taskkill\.exe'/);
  assert.doesNotMatch(asyncFn, /spawnSync/);
  // 运行期回收（看门狗超时）走异步回收
  assert.match(code, /void reclaimAsync\(e\.id, '超过最长运行时间，强制回收'\)/);
  for (const rel of ['main/auto-title-manager.js', 'core/hub-assistant/podcast/script.js']) {
    assert.match(src(rel), /defaultKillTree\([^)]*\)\.then\(ok =>/, rel + '：异步结束、结束不了再 child.kill()');
  }
});

test('defaultKillTree 立即返回 Promise，taskkill 退出码决定结果；超时按失败收尾', { skip: process.platform !== 'win32' && '只有 Windows 走 taskkill' }, async () => {
  const { defaultKillTree } = require('../core/child-lifecycle');
  const make = () => { const c = new EventEmitter(); c.kill = () => { c.killed = true; }; return c; };
  let child = make();
  const t0 = Date.now();
  const p = defaultKillTree(424242, { spawnFn: (file, args, opts) => { assert.equal(file, 'taskkill.exe'); assert.deepEqual(args, ['/PID', '424242', '/T', '/F']); assert.equal(opts.windowsHide, true); return child; } });
  assert.ok(p instanceof Promise);
  assert.ok(Date.now() - t0 < 50, '调用立即返回');
  setTimeout(() => child.emit('exit', 0), 30);
  assert.equal(await p, true);

  child = make();
  const failed = defaultKillTree(424242, { spawnFn: () => child });
  setTimeout(() => child.emit('exit', 128), 10);
  assert.equal(await failed, false);

  child = make();
  assert.equal(await defaultKillTree(424242, { spawnFn: () => child, timeoutMs: 50 }), false);
  assert.equal(child.killed, true, '超时把 taskkill 自己也收掉');

  assert.equal(await defaultKillTree(424242, { spawnFn: () => { throw new Error('ENOENT'); } }), false);
  assert.equal(await defaultKillTree(process.pid), false, '不结束自己');
});

test('真实进程：异步结束整棵树，期间事件循环不卡', { skip: process.platform !== 'win32' && '只有 Windows 走 taskkill' }, async t => {
  const { defaultKillTree, pidAlive } = require('../core/child-lifecycle');
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  t.after(() => { try { child.kill(); } catch {} });
  let last = Date.now(), maxGap = 0;
  const timer = setInterval(() => { const n = Date.now(); maxGap = Math.max(maxGap, n - last); last = n; }, 5);
  const t0 = Date.now();
  const p = defaultKillTree(child.pid);
  const syncMs = Date.now() - t0;
  const ok = await p;
  clearInterval(timer);
  assert.equal(ok, true);
  assert.ok(syncMs < 100, '调用本身不等 taskkill：' + syncMs + ' ms');
  assert.ok(maxGap < 200, '等待期间事件循环照常跑，最大间隔 ' + maxGap + ' ms');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(pidAlive(child.pid), false);
});

test('看门狗超时回收：异步结束，同一条目重复触发只结束一次', async t => {
  const os = require('node:os');
  const { createChildLifecycle } = require('../core/child-lifecycle');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-async-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = 1000, release;
  const kills = [];
  const lc = createChildLifecycle({ dataDir: dir, watchMs: 0, now: () => clock, freeMem: () => 8e9, totalMem: () => 16e9,
    killTree: pid => { kills.push(pid); return new Promise(resolve => { release = resolve; }); } });
  // 本次直接启动的进程带子进程句柄，不必先查创建时间；没有句柄的接手进程要先核对身份，见 unit-child-lifecycle。
  lc.register({ pid: process.pid, child: { pid: process.pid, exitCode: null, signalCode: null }, kind: 'edge', purpose: 'x', maxLifeMs: 10 });
  clock += 100;
  lc.watchTick(); lc.watchTick();
  assert.equal(kills.length, 1, '回收进行中不重复结束');
  assert.equal(lc.status().active.length, 1, 'taskkill 还没回来：登记还在');
  release(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lc.status().active.length, 0);
});

test('CodeAgent 命令的 PATH 查找短暂缓存：第二次只确认一下文件还在，不再逐目录 stat', t => {
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'path-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const empties = Array.from({ length: 20 }, (_, i) => { const d = path.join(dir, 'e' + i); fs.mkdirSync(d); return d; });
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const name = 'fake-agent-' + process.pid;
  const exe = path.join(bin, name + (process.platform === 'win32' ? '.cmd' : ''));
  fs.writeFileSync(exe, '');
  const env = { PATH: [...empties, bin].join(path.delimiter) };
  const { commandFile } = require('../core/codeagent-config');
  const stat = t.mock.method(fs, 'statSync');
  assert.equal(commandFile(name, env), exe);
  const first = stat.mock.callCount();
  assert.ok(first >= 20, '第一次逐目录找：' + first);
  assert.equal(commandFile(name, env), exe);
  assert.equal(stat.mock.callCount() - first, 1, '第二次只 stat 缓存的那个文件');
  fs.rmSync(exe);
  assert.equal(commandFile(name, env), '', '缓存的文件没了就重新找');
  const missing = 'no-such-agent-' + process.pid;
  assert.equal(commandFile(missing, env), '');
  const before = stat.mock.callCount();
  assert.equal(commandFile(missing, env), '');
  assert.equal(stat.mock.callCount(), before, '没找到的结果也短暂缓存');
});
