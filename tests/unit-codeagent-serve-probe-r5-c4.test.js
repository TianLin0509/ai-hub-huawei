'use strict';
// C4 r5（2026-12-11，F1 绿区真机复测 r4）：Hub 正常退出 2–3 秒，第 5、60 秒各段仍残留 1 个 codeagentcli serve——
// 是能力探测（读模型清单／额度）起的临时 serve：它正常读完，收尾只结束了外层 cmd 的进程树；
// 真正干活的 serve 已脱离启动壳的进程树，「外层 cmd 已退」被当成「serve 已退」，没按 token 收，登记也撤了，退出收尾名单里没有它。
// 这里用真进程（假 serve 的 relaunch 模式，走产品同一条 cmd 启动路径）复现「只有探测 serve、正常读完」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const serve = require('../core/codeagent-serve');

const FAKE = path.join(__dirname, 'fixtures/codeagent-serve-fake/codeagent-serve-fake.js');
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
async function deadWithin(pids, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pids.every(p => !alive(p))) return true; await new Promise(r => setTimeout(r, 100)); }
  return pids.every(p => !alive(p));
}
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-c4r5-'));
  const log = path.join(dir, 'serve.log');
  const command = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(command, `@echo off\r\n"${process.execPath}" "${FAKE}" %*\r\n`);
  const pids = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)) : []);
  t.after(() => {
    for (const r of pids()) for (const p of [r.pid, r.child]) { try { process.kill(p); } catch {} }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { dir, command, pids, env: { ...process.env, SERVE_FAKE_LOG: log, SERVE_FAKE_MODE: 'relaunch', SERVE_FAKE_RELAUNCH_EXIT_MS: '1500' } };
}

test('能力探测的临时 serve 脱离了启动壳、正常读完：用完当场按 token 结束，不留到 Hub 退出之后', { skip: process.platform !== 'win32' }, async t => {
  const s = setup(t);
  let rec = null;
  const res = await serve.withTempServe({ command: s.command, configDirEnv: 'CODEAGENT3_CONFIG_DIR', configDir: s.dir, cwd: s.dir, readyTimeoutMs: 60000, env: s.env }, async () => {
    [rec] = s.pids();
    await new Promise(r => setTimeout(r, 3000)); // 启动壳已退（外层 cmd 随之退出），干活的 serve 还在
    return { ok: true };
  });
  assert.equal(res.ok, true);
  assert.ok(rec && rec.pid, '脱离出来的 serve 起来过');
  assert.equal(await deadWithin([rec.pid, rec.child], 4000), true, `探测用完后 serve(${rec.pid}) 与子进程(${rec.child}) 应已结束`);
  assert.deepEqual(serve.tempServePids(), [], '登记已摘');
});

test('用完时按 token 查询失败：token 留着，Hub 退出时同步再收（并打出收尾行）', async () => {
  const proc = new (require('node:events'))();
  proc.pid = 0; // 不登记进程号，只看 token 这条路
  const spawnImpl = () => { setImmediate(() => proc.emit('exit', 0)); return proc; };
  const seen = [];
  const res = await serve.withTempServe({ command: 'x', configDir: os.tmpdir(), cwd: os.tmpdir(), readyTimeoutMs: 1, spawnImpl, shadowHome: null,
    sweepToken: async (token, opts) => { seen.push(opts && opts.strict); throw new Error('CIM 查询超时'); } }, async () => ({ ok: true }));
  assert.equal(res.ok, false); // 没就绪（假进程不监听）——收尾路径一样
  assert.deepEqual(seen, [true], '收尾按 token 查询用严格模式');
  const logs = [], killed = [];
  const origLog = console.log; console.log = m => logs.push(String(m));
  try { serve.shutdownTempServes({ killSync: () => {}, killTokens: list => { killed.push(...list); return []; } }); }
  finally { console.log = origLog; serve.resetTempServeShutdownForTest(); }
  assert.equal(killed.length, 1, '没收干净的 token 进了退出收尾名单');
  assert.match(killed[0], /^[a-f0-9]{64}$/);
  assert.ok(logs.some(l => /退出收尾\(temp\)：按 token 结束 1 个/.test(l)), logs.join('\n'));
  // 再退出一次：名单已清空，也打一行
  logs.length = 0; console.log = m => logs.push(String(m));
  try { serve.shutdownTempServes({ killSync: () => {}, killTokens: () => [] }); }
  finally { console.log = origLog; serve.resetTempServeShutdownForTest(); }
  assert.ok(logs.some(l => /退出收尾\(temp\)：没有登记中的 serve/.test(l)), logs.join('\n'));
});

test('临时 serve 用完收尾留一行日志：收掉几个；查询失败也说明留到退出时再收', async () => {
  const run = async sweepToken => {
    const proc = new (require('node:events'))();
    proc.pid = 0;
    const spawnImpl = () => { setImmediate(() => proc.emit('exit', 0)); return proc; };
    const logs = [], origLog = console.log;
    console.log = m => logs.push(String(m));
    try { await serve.withTempServe({ command: 'x', configDir: os.tmpdir(), cwd: os.tmpdir(), readyTimeoutMs: 1, spawnImpl, shadowHome: null, sweepToken }, async () => ({ ok: true })); }
    finally { console.log = origLog; }
    return logs;
  };
  const ok = await run(async () => [111, 222]);
  assert.ok(ok.some(l => l === '[codeagent-serve] 临时 serve 用完：按 token 结束 2 个'), ok.join('\n'));
  const failed = await run(async () => { throw new Error('CIM 查询超时'); });
  assert.ok(failed.some(l => /临时 serve 用完：按 token 查询失败，留到退出时再收/.test(l)), failed.join('\n'));
  serve.shutdownTempServes({ killSync: () => {}, killTokens: () => [] }); // 清掉留下的 token，不影响别的用例
  serve.resetTempServeShutdownForTest();
});

test('killByToken 严格模式：查询出错抛出；非严格照旧返回空', { skip: process.platform !== 'win32' }, async () => {
  const TOKEN = 'ab'.repeat(32);
  const runner = async () => ({ error: Object.assign(new Error('timeout'), { killed: true }), stdout: '' });
  await assert.rejects(serve.killByToken(TOKEN, { runner, kill: async () => {}, strict: true }), /查询 serve 失败/);
  assert.deepEqual(await serve.killByToken(TOKEN, { runner, kill: async () => {} }), []);
});
