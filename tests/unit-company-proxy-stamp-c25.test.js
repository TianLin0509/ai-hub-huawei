'use strict';
// C25（2026-12-12）：首次签名探测的两类收尾问题。
// 1. 中文 Windows 上私有启动重试的 PowerShell 5.1 把「正在准备首次使用模块。」等进度/错误流按 GBK 写进 host-stderr.txt，
//    读取侧按 UTF-8 解成乱码，进了 report.hostStderrPreview 与 company-model-proxy.log。
// 2. C21 r2 异构复审的 4 条 P2（reviews/20261212-c21-14e2a872-agy.md）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { pathToFileURL } = require('node:url');
const load = () => import(pathToFileURL(path.join(__dirname, '../core/company-proxy/native-stamp.mjs')).href);

const line = (stamp, ver = '1.2616.01') => `2026-12-12 10:00:00 SnapEngineSigner created: ${ver}-win32-x64-${stamp} ok\n`;
// 「正在准备首次使用模块。」的 GBK 字节（PowerShell 5.1 中文系统按活动代码页 936 写出）。
const GBK_PREPARING = Buffer.from('d5fdd4dad7bcb1b8cad7b4cecab9d3c3c4a3bfe9a1a3', 'hex');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c25-stamp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = path.join(root, 'CodeAgentCLI');
  const cliExe = path.join(install, 'versions', '1.2616.01', 'bin', 'codeagentcli.exe');
  const sharedDir = path.join(install, 'temp', 'codeagent', 'aimarket-sdk-tmp');
  const verDir = path.join(install, 'versions', '1.2616.01', 'temp', 'codeagent', 'aimarket-sdk-tmp');
  fs.mkdirSync(path.dirname(cliExe), { recursive: true }); fs.mkdirSync(sharedDir, { recursive: true }); fs.mkdirSync(verDir, { recursive: true });
  const work = path.join(root, 'work'); fs.mkdirSync(work);
  return { root, install, cliExe, work, sharedLog: path.join(sharedDir, 'codeagent_signer.log'), verLog: path.join(verDir, 'codeagent_signer.log') };
}

function makeRuntime(install) {
  const dir = path.join(install, 'temp', 'codeagent', 'signer-x64-win32-live');
  fs.mkdirSync(dir, { recursive: true });
  const runtime = { dll: path.join(dir, 'libsnap_engine.dll'), ffi: path.join(dir, 'koffi.node') };
  fs.writeFileSync(runtime.dll, 'dll'); fs.writeFileSync(runtime.ffi, 'ffi');
  return runtime;
}

// 假启动器：记下被结束的进程号与「查 CLI 已加载运行库」的调用；runtimeReady(pid) 决定查询是否返回运行库。
function fakeSpawn({ onLaunch, runtime = null, runtimeReady = () => false, onQuery }) {
  const launches = [], killed = [], queries = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter(); child.stdout = new PassThrough();
    child.kill = () => child.emit('close', null);
    if (/taskkill/i.test(command)) {
      const pid = Number(args[1]); killed.push(pid);
      queueMicrotask(() => { for (const l of launches) if (l.cliPid === pid || l.hostPid === pid) l.close(); child.emit('close', 0); });
      return child;
    }
    if (options.env.HUB_STAMP_QUERY_PID) {
      const pid = Number(options.env.HUB_STAMP_QUERY_PID);
      queries.push(pid); onQuery?.(pid);
      const ready = runtime && runtimeReady(pid);
      queueMicrotask(() => { if (ready) child.stdout.write(JSON.stringify(runtime)); child.emit('close', ready ? 0 : 1); });
      return child;
    }
    const rec = { child, cliPid: 700 + launches.length, hostPid: null, env: options.env, closed: false,
      retry: options.env.HUB_STAMP_PRIVATE_RETRY === '1' };
    rec.close = () => { if (!rec.closed) { rec.closed = true; child.emit('close', 0); } };
    rec.start = () => child.stdout.write(`CLI_MODE=private-desktop\r\nCLI_PID=${rec.cliPid}\r\n`);
    rec.exit = (code = 0) => { child.stdout.write(`CLI_EXIT=${code}\r\n`); rec.close(); };
    launches.push(rec);
    onLaunch(rec, launches.length - 1);
    return child;
  };
  return { spawn, launches, killed, queries };
}

// ---------- 1. GBK 乱码 ----------

test('C25-1：私有启动重试的 PowerShell 脚本先关进度流、把输出编码设成 UTF-8', async t => {
  const { probeNativeStamp } = await load();
  const f = setup(t);
  let script = '';
  const fake = fakeSpawn({ onLaunch: (rec, i) => queueMicrotask(() => {
    if (i === 0) { rec.start(); rec.exit(0); return; }
    const args = rec.env.HUB_STAMP_HOST_ARGS;
    script = Buffer.from(args.split(' ').at(-1).replace(/"/g, ''), 'base64').toString('utf16le');
    rec.child.stdout.write('CLI_MODE=private-desktop-start-process\r\nHOST_EXIT=0\r\n'); rec.close();
  }) });
  await probeNativeStamp({ cliExe: f.cliExe, expectedVersion: '1.2616.01', workRoot: f.work, env: {}, spawnImpl: fake.spawn, pollMs: 5, timeoutMs: 300 });
  assert.equal(fake.launches.length, 2, '走了重试');
  assert.ok(script.startsWith("$ProgressPreference='SilentlyContinue'"), '第一句关进度流：' + script.slice(0, 80));
  assert.match(script, /\[Console\]::OutputEncoding=\[Text\.UTF8Encoding\]::new\(\$false\)/);
});

async function retryWithHostStderr(t, bytes) {
  const { probeNativeStamp } = await load();
  const f = setup(t);
  const fake = fakeSpawn({ onLaunch: (rec, i) => queueMicrotask(() => {
    if (i === 0) { rec.start(); rec.exit(0); return; }
    fs.writeFileSync(rec.env.HUB_STAMP_HOST_ERR, bytes);
    rec.child.stdout.write('CLI_MODE=private-desktop-start-process\r\nHOST_PID=901\r\n');
    fs.writeFileSync(rec.env.HUB_STAMP_PROTOCOL, JSON.stringify({ started: true, pid: 701, exitCode: 0 }));
    rec.child.stdout.write('HOST_EXIT=0\r\n'); rec.close();
  }) });
  const result = await probeNativeStamp({ cliExe: f.cliExe, expectedVersion: '1.2616.01', workRoot: f.work, env: {}, spawnImpl: fake.spawn, pollMs: 5, timeoutMs: 300 });
  assert.equal(result.ok, false); assert.equal(result.report.retried, true);
  return result.report.hostStderrPreview;
}

test('C25-1：host-stderr.txt 是 GBK 字节 → 预览是正确中文，不是乱码', async t => {
  const preview = await retryWithHostStderr(t, Buffer.concat([GBK_PREPARING, Buffer.from('\r\n')]));
  assert.deepEqual(preview, ['正在准备首次使用模块。']);
});

test('C25-1：host-stderr.txt 是 UTF-8（含截断在多字节中间的尾巴）→ 照旧按 UTF-8 解，不误判成 GBK', async t => {
  const utf8 = Buffer.from('正在准备首次使用模块。\r\n启动失败\r\n', 'utf8');
  const preview = await retryWithHostStderr(t, Buffer.concat([utf8, Buffer.from('模', 'utf8').subarray(0, 2)]));
  assert.equal(preview[0], '正在准备首次使用模块。');
  assert.equal(preview[1], '启动失败');
});

// ---------- 2. C21 r2 复审 P2 ----------

test('C25 P2-1：别的同版本先写签名行、自己的 CLI 250–800 ms 加载运行库后很快退出 → 节流不错过存活窗口', async t => {
  const { probeNativeStamp } = await load();
  const f = setup(t);
  const runtime = makeRuntime(f.install);
  let loaded = false;
  const fake = fakeSpawn({ runtime, runtimeReady: () => loaded, onLaunch: rec => {
    setTimeout(() => fs.appendFileSync(f.sharedLog, line('2222222222222')), 5);
    setTimeout(() => rec.start(), 30);
    setTimeout(() => { loaded = true; }, 250);
    setTimeout(() => { loaded = false; rec.exit(0); }, 800);
  } });
  const result = await probeNativeStamp({ cliExe: f.cliExe, expectedVersion: '1.2616.01', workRoot: f.work, env: {}, spawnImpl: fake.spawn,
    pollMs: 20, timeoutMs: 3000, nativeRuntimeDir: path.join(f.root, 'rt') });
  assert.equal(result.ok, true, JSON.stringify(result.report));
  assert.equal(result.report.nativeRuntimeRetained, true);
});

test('C25 P2-1：等运行库超时 → 跳出循环后不再多查一次运行库', async t => {
  const { probeNativeStamp } = await load();
  const f = setup(t);
  let clock = 1000;
  const at = [];
  const fake = fakeSpawn({ runtime: makeRuntime(f.install), runtimeReady: () => false, onQuery: () => at.push(clock),
    onLaunch: rec => queueMicrotask(() => { rec.start(); fs.appendFileSync(f.sharedLog, line('2222222222222')); }) });
  const result = await probeNativeStamp({ cliExe: f.cliExe, expectedVersion: '1.2616.01', workRoot: f.work, env: {}, spawnImpl: fake.spawn,
    pollMs: 250, timeoutMs: 4000, nativeRuntimeDir: path.join(f.root, 'rt'), now: () => clock,
    waitFor: async (closed, ms) => { let exited = false; closed.then(() => { exited = true; }); await Promise.resolve(); if (!exited) clock += ms; } });
  assert.equal(result.ok, false);
  assert.equal(result.report.stoppedBy, 'timeout');
  assert.ok(at.length >= 1, '循环里查过');
  assert.ok(at.every(time => time < 1000 + 4000), '超时之后还查了运行库：' + JSON.stringify(at));
  assert.ok(fake.killed.includes(700), '自己的 CLI 被结束');
});

test('C25 P2-1：查运行库的超时按剩余预算截断', async t => {
  const { probeNativeStamp } = await load();
  const f = setup(t);
  const seen = [];
  const orig = global.setTimeout;
  global.setTimeout = (fn, ms, ...rest) => { seen.push(ms); return orig(fn, ms, ...rest); };
  t.after(() => { global.setTimeout = orig; });
  let clock = 1000;
  const fake = fakeSpawn({ runtime: makeRuntime(f.install), runtimeReady: () => false,
    onLaunch: rec => queueMicrotask(() => { rec.start(); fs.appendFileSync(f.sharedLog, line('2222222222222')); }) });
  await probeNativeStamp({ cliExe: f.cliExe, expectedVersion: '1.2616.01', workRoot: f.work, env: {}, spawnImpl: fake.spawn,
    pollMs: 250, timeoutMs: 1500, nativeRuntimeDir: path.join(f.root, 'rt'), now: () => clock,
    waitFor: async (closed, ms) => { let exited = false; closed.then(() => { exited = true; }); await Promise.resolve(); if (!exited) clock += ms; } });
  global.setTimeout = orig;
  assert.ok(fake.queries.length >= 1);
  assert.ok(!seen.includes(8000), '查询仍用默认 8 秒：' + JSON.stringify(seen.filter(ms => ms >= 1000)));
});

test('C25 P2-2：私有启动重试模式，CLI 进程号在收尾等待期间才写进协议文件 → 也按进程号结束', async t => {
  const { probeNativeStamp } = await load();
  const f = setup(t);
  const fake = fakeSpawn({ onLaunch: (rec, i) => {
    if (i === 0) { queueMicrotask(() => { rec.start(); rec.exit(0); }); return; }
    rec.cliPid = 701;
    queueMicrotask(() => fs.appendFileSync(f.sharedLog, line('2222222222222')));
    setTimeout(() => fs.writeFileSync(rec.env.HUB_STAMP_PROTOCOL, JSON.stringify({ started: true, pid: 701, exitCode: null })), 30);
  } });
  const result = await probeNativeStamp({ cliExe: f.cliExe, expectedVersion: '1.2616.01', workRoot: f.work, env: {}, spawnImpl: fake.spawn,
    pollMs: 5, timeoutMs: 300, waitFor: (closed, ms) => new Promise(r => setTimeout(r, Math.min(ms, 80))) });
  assert.equal(result.report.retried, true);
  assert.equal(result.stamp, '2222222222222');
  assert.ok(fake.killed.includes(701), '晚到的 CLI 进程号被结束：' + JSON.stringify(fake.killed));
  assert.equal(result.report.cleanupConfirmed, true);
});

test('C25 P2-3：versions\\<版本> 这一层本身是目录联接 → 公共日志不跟随', { skip: process.platform !== 'win32' }, async t => {
  const { probeNativeStamp } = await load();
  const f = setup(t);
  const outside = path.join(f.root, 'outside-ver');
  fs.mkdirSync(path.join(outside, 'temp', 'codeagent', 'aimarket-sdk-tmp'), { recursive: true });
  fs.mkdirSync(path.join(outside, 'bin'), { recursive: true });
  const verDir = path.join(f.install, 'versions', '1.2616.01');
  fs.rmSync(verDir, { recursive: true, force: true }); fs.symlinkSync(outside, verDir, 'junction');
  t.after(() => { try { fs.unlinkSync(verDir); } catch {} });
  const fake = fakeSpawn({ onLaunch: rec => queueMicrotask(() => { rec.start();
    fs.writeFileSync(path.join(outside, 'temp', 'codeagent', 'aimarket-sdk-tmp', 'codeagent_signer.log'), line('1010101010101'));
    setTimeout(() => rec.exit(0), 30); }) });
  const result = await probeNativeStamp({ cliExe: f.cliExe, expectedVersion: '1.2616.01', workRoot: f.work, env: {}, spawnImpl: fake.spawn,
    pollMs: 5, timeoutMs: 300, privateDesktop: false });
  assert.equal(result.ok, false, JSON.stringify(result.report));
  assert.equal(result.stamp, undefined);
});

test('C25 P2-3：真目录的版本目录日志照常读到（不误伤）', async t => {
  const { probeNativeStamp } = await load();
  const f = setup(t);
  const fake = fakeSpawn({ onLaunch: rec => queueMicrotask(() => { rec.start(); fs.appendFileSync(f.verLog, line('3030303030303')); setTimeout(() => rec.exit(0), 30); }) });
  const result = await probeNativeStamp({ cliExe: f.cliExe, expectedVersion: '1.2616.01', workRoot: f.work, env: {}, spawnImpl: fake.spawn, pollMs: 5, timeoutMs: 300 });
  assert.equal(result.stamp, '3030303030303', JSON.stringify(result.report));
});

test('C25 P2-4：公共日志命中时 report.logBytes 记本次读到的字节数，不恒为 0', async t => {
  const { probeNativeStamp } = await load();
  const f = setup(t);
  fs.writeFileSync(f.sharedLog, 'old line\n');
  const added = 'noise\n' + line('2222222222222');
  const fake = fakeSpawn({ onLaunch: rec => queueMicrotask(() => { rec.start(); fs.appendFileSync(f.sharedLog, added); }) });
  const result = await probeNativeStamp({ cliExe: f.cliExe, expectedVersion: '1.2616.01', workRoot: f.work, env: {}, spawnImpl: fake.spawn, pollMs: 5, timeoutMs: 300 });
  assert.equal(result.report.logSource, 'install-temp');
  assert.equal(result.report.logBytes, Buffer.byteLength(added));
});
