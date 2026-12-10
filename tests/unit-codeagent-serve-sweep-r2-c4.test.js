'use strict';
// C4 复审 3deedb67（P1-1 / P1-2 / P2）：启动清扫合并成一次查询、只认回环 serve 与 64 位 token、正常退出也撤登记；
// 启动失败或超时时也按 token 补杀并撤登记，退出清理不再落回按端口查找。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const registry = require('../core/codeagent-serve-registry');
const serve = require('../core/codeagent-serve');
const hostMod = require('../core/codeagent-serve-host');
const tok = c => c.repeat(64);
function regDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-c4r2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const read = dir => JSON.parse(fs.readFileSync(registry.registryFile(dir), 'utf8'));

test('P1-1：多条待清记录合并成一次后台查询（不再每条起一个 PowerShell）', t => {
  const dir = regDir(t);
  for (const c of 'abcde') registry.record(tok(c), { pid: 1, dataDir: dir, hubPid: 999999 });
  const calls = [];
  const n = registry.sweepLeftovers({ dataDir: dir, isAlive: () => false, killByTokens: tokens => calls.push(tokens) });
  assert.equal(n, 5);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].sort(), ['a', 'b', 'c', 'd', 'e'].map(tok));
});

test('P1-1：批量结束的脚本只认回环 serve（serve --host 127.0.0.1）和登记的 token，只起一个 PowerShell', { skip: process.platform !== 'win32' }, () => {
  const spawned = [];
  const spawnImpl = (file, args) => { spawned.push(args.join(' ')); return { unref() {} }; };
  assert.equal(serve.killByTokensInBackground([tok('a'), tok('b'), 'bad'], { spawnImpl }), true);
  assert.equal(spawned.length, 1);
  assert.match(spawned[0], /serve --host 127\.0\.0\.1/);
  assert.ok(spawned[0].includes(tok('a')) && spawned[0].includes(tok('b')));
  assert.equal(spawned[0].includes('bad'), false);
  assert.equal(serve.killByTokensInBackground(['x'.repeat(64)], { spawnImpl }), false, '没有合格 token 不起进程');
});

test('P1-1：单个 token 的查找同样只认回环 serve；token 必须正好 64 位十六进制', { skip: process.platform !== 'win32' }, async () => {
  const queries = [];
  const runner = async (file, args) => { queries.push(args.join(' ')); return { stdout: '' }; };
  await serve.killByToken(tok('a'), { runner, kill: async () => {} });
  assert.match(queries[0], /serve --host 127\.0\.0\.1/);
  assert.deepEqual(await serve.killByToken('a'.repeat(40), { runner }), []);
  assert.equal(queries.length, 1, '40 位 token 不查');
  const spawned = [];
  serve.killByTokenInBackground(tok('b'), { spawnImpl: (f, a) => { spawned.push(a.join(' ')); return { unref() {} }; } });
  assert.match(spawned[0], /serve --host 127\.0\.0\.1/);
});

test('P1-1：登记只收 64 位 token；登记文件超过 64 KB 不读', t => {
  const dir = regDir(t);
  assert.equal(registry.record('a'.repeat(40), { dataDir: dir }), false);
  assert.equal(registry.record(tok('a'), { dataDir: dir }), true);
  fs.writeFileSync(registry.registryFile(dir), JSON.stringify([{ token: tok('b'), hubPid: 1, pad: 'x'.repeat(70 * 1024) }]));
  const calls = [];
  assert.equal(registry.sweepLeftovers({ dataDir: dir, isAlive: () => false, killByTokens: x => calls.push(x) }), 0);
  assert.deepEqual(calls, []);
});

test('P1-1：正常退出（stopSync / shutdownTempServes）同步结束后撤掉登记，下次启动不白扫', t => {
  const dir = regDir(t);
  process.env.AI_HUB_SERVE_REGISTRY_DIR = dir;
  t.after(() => { delete process.env.AI_HUB_SERVE_REGISTRY_DIR; });
  const host = new hostMod.ServeHost({ configDir: dir, jobQos: () => null });
  const origKill = serve.killServeSync, origBg = serve.killByTokenInBackground;
  serve.killServeSync = () => {}; serve.killByTokenInBackground = () => true;
  t.after(() => { serve.killServeSync = origKill; serve.killByTokenInBackground = origBg; });
  Object.assign(host, { proc: { pid: 4242 }, port: 1, token: tok('c') });
  registry.record(tok('c'), { pid: 4242 });
  host.stopSync();
  assert.deepEqual(read(dir), []);
});

test('P2-1：新 Hub 恰好复用了崩溃旧 Hub 的进程号：旧 Hub 启动前的登记照样清', t => {
  const dir = regDir(t);
  registry.record(tok('d'), { dataDir: dir, hubPid: process.pid });
  const rows = read(dir); rows[0].at = Date.now() - Math.floor(process.uptime() * 1000) - 60_000;
  fs.writeFileSync(registry.registryFile(dir), JSON.stringify(rows));
  const calls = [];
  assert.equal(registry.sweepLeftovers({ dataDir: dir, killByTokens: x => calls.push(...x) }), 1);
  assert.deepEqual(calls, [tok('d')]);
});

// 假的 cmd 外壳：可控地「已退出」或「一直不就绪」。
function fakeProc(pid, { exitAfterMs = null } = {}) {
  const p = new EventEmitter(); p.pid = pid;
  if (exitAfterMs !== null) setTimeout(() => p.emit('exit', 1), exitAfterMs);
  return p;
}
for (const mode of ['外层 cmd 早退', '启动超时']) {
  test(`P1-2：${mode}时也按 token 补杀脱离的 serve、撤掉登记；收尾途中退出不按端口找`, async t => {
    const dir = regDir(t);
    process.env.AI_HUB_SERVE_REGISTRY_DIR = dir;
    t.after(() => { delete process.env.AI_HUB_SERVE_REGISTRY_DIR; });
    const killedTokens = [], syncKills = [];
    const orig = { kbt: serve.killByToken, kt: serve.killTree, kss: serve.killServeSync, req: serve.request, fp: serve.freePort, bg: serve.killByTokenInBackground };
    serve.killByTokenInBackground = () => true;
    let release;
    const gate = new Promise(r => { release = r; });
    serve.killByToken = async token => { killedTokens.push(token); await gate; return []; };
    serve.killTree = async () => {};
    serve.killServeSync = (pid, port, opts) => syncKills.push({ pid, port, token: opts && opts.token });
    serve.request = async () => ({ status: 0 });
    serve.freePort = async () => 45678;
    t.after(() => { Object.assign(serve, { killByToken: orig.kbt, killTree: orig.kt, killServeSync: orig.kss, request: orig.req, freePort: orig.fp, killByTokenInBackground: orig.bg }); });
    const early = mode === '外层 cmd 早退';
    const host = new hostMod.ServeHost({ configDir: dir, cwd: dir, jobQos: () => null, readyTimeoutMs: early ? 5000 : 300,
      spawnImpl: () => fakeProc(early ? 5150 : 5151, { exitAfterMs: early ? 10 : null }) });
    const starting = host.ensure().catch(e => e);
    // 等它进入收尾（killByToken 被调用、卡在 gate 上），这时 Hub 退出。
    const end = Date.now() + 8000;
    while (!killedTokens.length && Date.now() < end) await new Promise(r => setTimeout(r, 20));
    assert.equal(killedTokens.length, 1, '失败收尾按本次 token 补杀');
    assert.match(killedTokens[0], /^[a-f0-9]{64}$/);
    hostMod.shutdownHosts();
    assert.ok(syncKills.every(k => k.token === killedTokens[0]), '收尾途中退出：同步结束带上 token，不落回按端口找');
    if (early) assert.equal(syncKills.length, 0, '外壳已退：不按进程号或端口结束，只按 token');
    release();
    await starting;
    assert.deepEqual(read(dir), [], '收尾后撤掉登记');
  });
}
