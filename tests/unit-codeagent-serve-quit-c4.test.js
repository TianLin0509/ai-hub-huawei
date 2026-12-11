'use strict';
// C4（2026-12-10，F1 绿区真机 3 个样本里 1 个复现）：Hub 退出后 codeagentcli serve 留在后台。
// 退出时只有 will-quit 里同步结束的那部分来得及做：异步的结束（进程树查询、按 token 补刀、盒子结束）会被进程退出打断。
// 以前两处在异步结束开始前就把进程从登记里摘掉了——共享 serve 的 stop()/restart()、临时 serve 的收尾——
// 这时 Hub 退出，退出清理在登记里找不到它，进程就留下了。这里用真进程（假 serve + 它的子进程，走产品同一条 cmd 启动路径）复现。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const serve = require('../core/codeagent-serve');
const hostMod = require('../core/codeagent-serve-host');

const FAKE = path.join(__dirname, 'fixtures/codeagent-serve-fake/codeagent-serve-fake.js');
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// 模拟「退出清理之后进程马上没了」：同步等，不让出事件循环（异步的结束动作在这期间一步也走不了）。
function deadWithinSync(pids, ms = 3000) {
  const end = Date.now() + ms, cell = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < end) { if (pids.every(p => !alive(p))) return true; Atomics.wait(cell, 0, 0, 50); }
  return pids.every(p => !alive(p));
}
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-c4-'));
  const log = path.join(dir, 'serve.log');
  const command = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(command, `@echo off\r\n"${process.execPath}" "${FAKE}" %*\r\n`);
  const pids = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)) : []);
  t.after(() => {
    for (const r of pids()) for (const p of [r.pid, r.child]) { try { process.kill(p); } catch {} }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { dir, log, command, pids, env: { ...process.env, SERVE_FAKE_LOG: log } };
}

test('共享 serve 正在停（stop 已开始、进程还没结束）时 Hub 退出：退出清理照样同步结束整棵进程树', { skip: process.platform !== 'win32' }, async t => {
  const s = setup(t);
  const host = hostMod.acquireHost({ command: s.command, configDir: s.dir, configDirEnv: 'CODEAGENT3_CONFIG_DIR', cwd: s.dir, env: s.env, jobQos: () => null, readyTimeoutMs: 60000 });
  await host.ensure();
  const [rec] = s.pids();
  assert.ok(rec && alive(rec.pid) && alive(rec.child), '假 serve 和它的子进程都起来了');
  const stopping = host.stop('idle-close'); // 不等：异步结束才刚开始
  hostMod.shutdownHosts();                  // 此刻 Hub 退出（will-quit 同步清理）
  const dead = deadWithinSync([rec.pid, rec.child]);
  await stopping.catch(() => {});
  assert.equal(dead, true, `退出清理返回后 serve(${rec.pid}) 与子进程(${rec.child}) 应已结束`);
});

test('共享 serve 正在重启（旧进程已摘下、还没结束）时 Hub 退出：旧进程也同步结束', { skip: process.platform !== 'win32' }, async t => {
  const s = setup(t);
  const host = hostMod.acquireHost({ command: s.command, configDir: s.dir, configDirEnv: 'CODEAGENT3_CONFIG_DIR', cwd: s.dir, env: s.env, jobQos: () => null, readyTimeoutMs: 60000 });
  await host.ensure();
  const [old] = s.pids();
  const restarting = host.restart();
  hostMod.shutdownHosts();
  const dead = deadWithinSync([old.pid, old.child]);
  await restarting.catch(() => {});
  host.stopSync();
  for (const r of s.pids()) deadWithinSync([r.pid, r.child], 1000);
  assert.equal(dead, true, `重启中被摘下的旧 serve(${old.pid}) 应在退出清理里结束`);
});

test('退出清理链：前一步出错不跳过后面几步，错误逐个记下', () => {
  const { runQuitSteps } = require('../core/codeagent-quit-cleanup');
  const ran = [];
  const errors = runQuitSteps([
    ['dsh', () => { ran.push('dsh'); throw new Error('boom'); }],
    ['hosts', () => ran.push('hosts')],
    ['remote', () => ran.push('remote')],
    ['temp', () => ran.push('temp')],
  ]);
  assert.deepEqual(ran, ['dsh', 'hosts', 'remote', 'temp']);
  assert.deepEqual(errors.map(e => e.step), ['dsh']);
});

// C4 r3（F1 绿区真机 0789a34d：正常退出 2.5 秒、没强杀，codeagentcli serve 5 秒、60 秒后都还在）：
// 干活的 serve 脱离了 Hub 记下的进程树（启动壳把它起成独立进程后退出），按进程树结束碰不到它；
// 以前退出时只在后台补一刀按 token 查，Hub 进程随即退出，这一刀来不及。现在退出时同步按 token 结束一遍。
test('干活的 serve 脱离了启动壳的进程树：Hub 正常退出时同步按 token 结束它（共享 serve）', { skip: process.platform !== 'win32' }, async t => {
  const s = setup(t);
  const env = { ...s.env, SERVE_FAKE_MODE: 'relaunch', SERVE_FAKE_RELAUNCH_EXIT_MS: '2500' };
  const host = hostMod.acquireHost({ command: s.command, configDir: s.dir, configDirEnv: 'CODEAGENT3_CONFIG_DIR', cwd: s.dir, env, jobQos: () => null, readyTimeoutMs: 60000 });
  await host.ensure();
  const [rec] = s.pids();
  assert.ok(rec && alive(rec.pid), '脱离出来的 serve 在跑');
  const end = Date.now() + 10000;
  while (host.pid && Date.now() < end) await new Promise(r => setTimeout(r, 200)); // 启动壳退了，Hub 记的进程没了
  assert.equal(host.pid, null);
  hostMod.shutdownHosts();
  const dead = deadWithinSync([rec.pid, rec.child], 4000);
  assert.equal(dead, true, `脱离进程树的 serve(${rec.pid}) 应在退出清理里结束`);
});

test('干活的 serve 脱离了启动壳的进程树：临时 serve 在用时 Hub 退出，同样同步按 token 结束', { skip: process.platform !== 'win32' }, async t => {
  const s = setup(t);
  const env = { ...s.env, SERVE_FAKE_MODE: 'relaunch', SERVE_FAKE_RELAUNCH_EXIT_MS: '1500' };
  let rec = null, dead = null;
  await serve.withTempServe({ command: s.command, configDirEnv: 'CODEAGENT3_CONFIG_DIR', configDir: s.dir, cwd: s.dir, readyTimeoutMs: 60000, env }, async () => {
    [rec] = s.pids();
    await new Promise(r => setTimeout(r, 3000)); // 启动壳已退
    serve.shutdownTempServes();
    dead = deadWithinSync([rec.pid, rec.child], 4000);
    return { ok: true };
  });
  serve.resetTempServeShutdownForTest();
  assert.equal(dead, true, `脱离进程树的临时 serve(${rec && rec.pid}) 应在退出清理里结束`);
});
