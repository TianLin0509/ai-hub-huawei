'use strict';
// C4（2026-12-10）：Hub 被强行结束（测试脚本超时强杀、任务管理器、崩溃）时退出清理来不及跑，
// 它拉起的 codeagentcli serve（含首次准备读模型清单的临时探测）留在后台，还占住数据目录（F1 测试电脑真机复现）。
// 修法：起 serve 时在数据目录登记 token；下次启动清扫「登记它的 Hub 已不在」的条目。
// 这里用真进程：一个子进程扮演 Hub，起 serve 后直接退出（不跑任何退出清理），留下孤儿；再清扫，断言整棵树都结束了。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const registry = require('../core/codeagent-serve-registry');
const FAKE = path.join(__dirname, 'fixtures/codeagent-serve-fake/codeagent-serve-fake.js');
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
async function deadWithin(pids, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pids.every(p => !alive(p))) return true; await new Promise(r => setTimeout(r, 200)); }
  return pids.every(p => !alive(p));
}
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-c4sweep-'));
  const log = path.join(dir, 'serve.log');
  const command = path.join(dir, 'codeagent.cmd');
  fs.writeFileSync(command, `@echo off\r\n"${process.execPath}" "${FAKE}" %*\r\n`);
  const recs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)) : []);
  t.after(async () => {
    const pids = recs().flatMap(r => [r.pid, r.child]);
    for (const p of pids) { try { process.kill(p); } catch {} }
    await deadWithin(pids, 10000); // 刚结束的进程可能还占着目录，等它们真退了再删
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* 系统临时目录，删不掉留给系统 */ }
  });
  return { dir, log, command, recs };
}
// 扮演 Hub 的子进程：起一个共享 serve 或临时 serve，就绪后直接 process.exit（退出清理一步也不跑）。
function crashingHub(s, mode) {
  const script = `
    const serve = require(${JSON.stringify(path.join(__dirname, '../core/codeagent-serve'))});
    const host = require(${JSON.stringify(path.join(__dirname, '../core/codeagent-serve-host'))});
    const opts = { command: ${JSON.stringify(s.command)}, configDir: ${JSON.stringify(s.dir)}, configDirEnv: 'CODEAGENT3_CONFIG_DIR', cwd: ${JSON.stringify(s.dir)}, readyTimeoutMs: 60000 };
    (async () => {
      if (${JSON.stringify(mode)} === 'host') { await host.acquireHost({ ...opts, jobQos: () => null }).ensure(); process.exit(0); }
      await serve.withTempServe({ ...opts, dataDir: ${JSON.stringify(s.dir)} }, async () => { process.exit(0); });
    })();`;
  const env = { ...process.env, SERVE_FAKE_LOG: s.log, AI_HUB_SERVE_REGISTRY_DIR: s.dir };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['-e', script], { env, windowsHide: true, timeout: 90000 });
}

for (const mode of ['host', 'temp']) {
  test(`Hub 被强行结束后留下的${mode === 'host' ? '共享' : '临时（探测）'} serve：下次启动清扫，按登记的 token 结束整棵进程树`, { skip: process.platform !== 'win32' }, async t => {
    const s = setup(t);
    const r = crashingHub(s, mode);
    assert.equal(r.status, 0, String(r.stderr || ''));
    const [rec] = s.recs();
    assert.ok(rec && alive(rec.pid) && alive(rec.child), 'Hub 退了，serve 和它的子进程还在（孤儿）');
    const file = registry.registryFile(s.dir);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).length, 1, '启动时登记了一条');
    const swept = registry.sweepLeftovers({ dataDir: s.dir });
    assert.equal(swept, 1);
    assert.equal(await deadWithin([rec.pid, rec.child], 20000), true, `清扫后 serve(${rec.pid}) 与子进程(${rec.child}) 应已结束`);
    assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).every(r => r.sweptAt), '清扫后先打 sweptAt 标记、不立即撤（撤登记漏洞 2）');
    assert.equal(await registry.confirmSwept({ dataDir: s.dir }), 1, '按 token 确认没了再撤');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [], '确认后撤掉登记');
  });
}

test('清扫只动「登记它的 Hub 已不在」的：同一数据目录里还活着的 Hub（含自己）登记的不碰', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-c4reg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
  t.after(() => { try { other.kill(); } catch {} });
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8', windowsHide: true }).stdout;
  const tok = c => c.repeat(64);
  registry.record(tok('a'), { pid: 1, dataDir: dir, hubPid: Number(dead) });
  registry.record(tok('b'), { pid: 2, dataDir: dir, hubPid: other.pid });
  registry.record(tok('c'), { pid: 3, dataDir: dir });
  const killed = [];
  assert.equal(registry.sweepLeftovers({ dataDir: dir, killByTokens: tokens => killed.push(...tokens) }), 1);
  assert.deepEqual(killed, [tok('a')]);
  assert.deepEqual(JSON.parse(fs.readFileSync(registry.registryFile(dir), 'utf8')).filter(r => !r.sweptAt).map(r => r.token), [tok('b'), tok('c')]);
  registry.forget(tok('c'), { dataDir: dir });
  registry.forget(tok('a'), { dataDir: dir });
  assert.deepEqual(JSON.parse(fs.readFileSync(registry.registryFile(dir), 'utf8')).map(r => r.token), [tok('b')]);
  assert.equal(registry.record('not-a-token', { dataDir: dir }), false, '只登记 Hub 自己生成的随机 token');
});

test('正常用完的 serve 撤掉登记；单测进程没指定目录时不往本机真实数据目录写', async t => {
  const s = setup(t);
  process.env.AI_HUB_SERVE_REGISTRY_DIR = s.dir;
  t.after(() => { delete process.env.AI_HUB_SERVE_REGISTRY_DIR; });
  const serve = require('../core/codeagent-serve');
  const r = await serve.withTempServe({ command: s.command, configDir: s.dir, configDirEnv: 'CODEAGENT3_CONFIG_DIR', cwd: s.dir, dataDir: s.dir, readyTimeoutMs: 60000,
    env: { ...process.env, SERVE_FAKE_LOG: s.log } }, async () => ({ ok: true }));
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(registry.registryFile(s.dir), 'utf8')), []);
  assert.equal(registry.registryFile('', { NODE_TEST_CONTEXT: 'child-v8' }), '');
});

test('退出一开始就结束只读的临时 serve；退出被取消时恢复（main.js 接线）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const begin = src.slice(src.indexOf('function beginGracefulHubShutdown('), src.indexOf('shutdownDrainPromise = flushRendererWorkscene()'));
  assert.match(begin, /shutdownDrainState = 'draining';[\s\S]*require\('\.\/core\/codeagent-serve'\)\.shutdownTempServes\(\)/);
  assert.equal((src.match(/require\('\.\/core\/codeagent-serve'\)\.resumeTempServes\(\)/g) || []).length, 2, '两处退出取消都恢复');
});

test('撤登记漏洞 2：清扫只打标记；确认时查到还在的留着，查询失败一条不撤，连续 5 次收不掉的不再追', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-c4confirm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tok = c => c.repeat(64);
  const dead = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8', windowsHide: true }).stdout);
  registry.record(tok('a'), { pid: 1, dataDir: dir, hubPid: dead });
  registry.record(tok('d'), { pid: 2, dataDir: dir, hubPid: dead });
  const rows = () => JSON.parse(fs.readFileSync(registry.registryFile(dir), 'utf8'));
  assert.equal(registry.sweepLeftovers({ dataDir: dir, killByTokens: () => {} }), 2);
  assert.deepEqual(rows().map(r => [r.token, r.sweeps]), [[tok('a'), 1], [tok('d'), 1]]);
  assert.equal(await registry.confirmSwept({ dataDir: dir, liveTokens: async () => null }), 0, '查询失败一条不撤');
  assert.equal(rows().length, 2);
  assert.equal(await registry.confirmSwept({ dataDir: dir, liveTokens: async () => new Set([tok('d')]) }), 1);
  assert.deepEqual(rows().map(r => r.token), [tok('d')], '还在的留到下次启动');
  for (let i = 2; i <= registry.MAX_SWEEPS; i += 1) registry.sweepLeftovers({ dataDir: dir, killByTokens: () => {} });
  assert.equal(rows()[0].sweeps, registry.MAX_SWEEPS);
  registry.sweepLeftovers({ dataDir: dir, killByTokens: () => {} });
  assert.deepEqual(rows(), [], '连续收不掉的不再追');
});
