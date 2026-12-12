'use strict';
// C21（2026-12-12）：CodeAgent 1.2616 把签名日志追加写到安装目录的公共临时目录
// <安装根>/temp/codeagent/aimarket-sdk-tmp/codeagent_signer.log，不再写进进程的 TEMP；
// 首次签名只看私有 TEMP，CLI 正常答完、退出码 0，却报「签名日志没有生成」（LOG_MISSING）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { pathToFileURL } = require('node:url');
const load = () => import(pathToFileURL(path.join(__dirname, '../core/company-proxy/native-stamp.mjs')).href);

const line = (stamp, ver = '1.2616.01') => `2026-12-12 10:00:00 SnapEngineSigner created: ${ver}-win32-x64-${stamp} ok
`;

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c21-stamp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = path.join(root, 'CodeAgentCLI');
  const cliExe = path.join(install, 'versions', '1.2616.01', 'bin', 'codeagentcli.exe'); // 真实 2616 布局带 bin（审查 P2-4）
  const sharedDir = path.join(install, 'temp', 'codeagent', 'aimarket-sdk-tmp');
  fs.mkdirSync(path.dirname(cliExe), { recursive: true }); fs.mkdirSync(sharedDir, { recursive: true });
  const work = path.join(root, 'work'); fs.mkdirSync(work);
  const verDir = path.join(install, 'versions', '1.2616.01', 'temp', 'codeagent', 'aimarket-sdk-tmp'); fs.mkdirSync(verDir, { recursive: true });
  return { root, install, cliExe, work, sharedLog: path.join(sharedDir, 'codeagent_signer.log'), verLog: path.join(verDir, 'codeagent_signer.log') };
}

// 假启动器：CLI 起来后按场景往公共日志追加、或写私有 TEMP，然后挂着或退出。
function launcher(act) {
  const launches = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.kill = () => child.emit('close', null);
    if (/taskkill/i.test(command)) {
      queueMicrotask(() => { for (const l of launches) l.emit('close', 0); child.emit('close', 0); });
      return child;
    }
    launches.push(child);
    const retry = options.env.HUB_STAMP_PRIVATE_RETRY === '1';
    queueMicrotask(() => {
      if (retry) {
        child.stdout.write('CLI_MODE=private-desktop-start-process\r\nHOST_PID=901\r\n');
        fs.writeFileSync(options.env.HUB_STAMP_PROTOCOL, JSON.stringify({ started: true, pid: 701, exitCode: 0 }));
      } else child.stdout.write('CLI_MODE=private-desktop\r\nCLI_PID=700\r\n');
      const hang = act(options.env);
      if (!hang) queueMicrotask(() => { child.stdout.write(`${retry ? 'HOST_EXIT' : 'CLI_EXIT'}=0\r\n`); child.emit('close', 0); });
    });
    return child;
  };
  return { spawn, launches };
}

test('公共日志的位置：安装根与版本目录下的 temp/codeagent/aimarket-sdk-tmp；空、相对、带引号的路径不落到当前目录（审查 P2-3）', async () => {
  const { sharedStampLogs } = await load();
  const w = (...parts) => path.win32.join('C:\\', ...parts);
  const exe = w('P', 'CodeAgentCLI', 'versions', '1.2616.01', 'bin', 'codeagentcli.exe');
  const want = [w('P', 'CodeAgentCLI', 'temp', 'codeagent', 'aimarket-sdk-tmp', 'codeagent_signer.log'),
    w('P', 'CodeAgentCLI', 'versions', '1.2616.01', 'temp', 'codeagent', 'aimarket-sdk-tmp', 'codeagent_signer.log')];
  assert.deepEqual(sharedStampLogs(exe), want);
  assert.deepEqual(sharedStampLogs(`"${exe}"`), want);
  assert.equal(sharedStampLogs(w('Old', 'bin', 'codeagentcli.exe')).length, 1, '旧布局安装根就是程序目录');
  for (const bad of ['', undefined, 'codeagentcli.exe', path.win32.join('bin', 'codeagentcli.exe')]) assert.deepEqual(sharedStampLogs(bad), [], String(bad));
});

test('C21 复现：私有 TEMP 没有日志、公共日志新追加了签名行 → 取到本次的签名值，不取旧行', async t => {
  const { probeNativeStamp } = await load();
  const f = setup(t);
  fs.writeFileSync(f.sharedLog, line('1111111111111'));
  const fake = launcher(() => { fs.appendFileSync(f.sharedLog, 'noise\n' + line('2222222222222')); return true; });
  const result = await probeNativeStamp({ cliExe: f.cliExe, expectedVersion: '1.2616.01', workRoot: f.work,
    env: {}, spawnImpl: fake.spawn, pollMs: 5, timeoutMs: 300 });
  assert.equal(result.ok, true, JSON.stringify(result.report));
  assert.equal(result.stamp, '2222222222222');
  assert.equal(result.report.logSource, 'install-temp');
  assert.equal(result.report.logVersionStatus, 'matched');
  assert.equal(fake.launches.length, 1, '一次就成，不重试');
});

test('公共日志只有旧内容（本次没追加）→ 不拿旧签名充数，照旧报 LOG_MISSING', async t => {
  const { probeNativeStamp } = await load();
  const f = setup(t);
  fs.writeFileSync(f.sharedLog, line('1111111111111'));
  const fake = launcher(() => false);
  const result = await probeNativeStamp({ cliExe: f.cliExe, expectedVersion: '1.2616.01', workRoot: f.work,
    env: {}, spawnImpl: fake.spawn, pollMs: 5, timeoutMs: 300 });
  assert.equal(result.ok, false);
  assert.equal(result.stamp, undefined);
  assert.equal(result.report.attempts[0].error, 'LOG_MISSING');
});

test('公共日志被换成更短的新文件 → 从头读', async t => {
  const { probeNativeStamp } = await load();
  const f = setup(t);
  fs.writeFileSync(f.sharedLog, 'x'.repeat(4096) + '\n');
  const fake = launcher(() => { fs.writeFileSync(f.sharedLog, line('3333333333333')); return true; });
  const result = await probeNativeStamp({ cliExe: f.cliExe, expectedVersion: '1.2616.01', workRoot: f.work,
    env: {}, spawnImpl: fake.spawn, pollMs: 5, timeoutMs: 300 });
  assert.equal(result.stamp, '3333333333333', JSON.stringify(result.report));
});

test('私有 TEMP 有日志时照旧优先用它（老版本 CodeAgent 不受影响）', async t => {
  const { probeNativeStamp } = await load();
  const f = setup(t);
  const fake = launcher(env => {
    fs.appendFileSync(f.sharedLog, line('9999999999999'));
    fs.writeFileSync(path.join(env.TEMP, 'codeagent_signer.log'), line('4444444444444'));
    return true;
  });
  const result = await probeNativeStamp({ cliExe: f.cliExe, expectedVersion: '1.2616.01', workRoot: f.work,
    env: {}, spawnImpl: fake.spawn, pollMs: 5, timeoutMs: 300 });
  assert.equal(result.stamp, '4444444444444');
  assert.equal(result.report.logSource, 'private-temp');
});

// ---- r2：异构审查 r1 的 4 条 P1 / 4 条 P2 ----
// 更全的假启动器：CLI 进程号可以晚到（模拟 PowerShell 还在编译）；记下被结束的进程号；
// 查询「CLI 已加载的签名运行库」时，CLI 起来之后才回运行库路径。
function launcher2({ onLaunch, runtime = null }) {
  const launches = [], killed = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter(); child.stdout = new PassThrough();
    child.kill = () => child.emit('close', null);
    if (/taskkill/i.test(command)) {
      const pid = Number(args[1]); killed.push(pid);
      queueMicrotask(() => { for (const l of launches) if (l.cliPid === pid) l.child.emit('close', 0); child.emit('close', 0); });
      return child;
    }
    if (options.env.HUB_STAMP_QUERY_PID) {
      const pid = Number(options.env.HUB_STAMP_QUERY_PID);
      const ready = runtime && launches.some(l => l.cliPid === pid && l.started);
      queueMicrotask(() => { if (ready) child.stdout.write(JSON.stringify(runtime)); child.emit('close', ready ? 0 : 1); });
      return child;
    }
    const rec = { child, cliPid: 700 + launches.length, started: false, env: options.env };
    rec.start = () => { rec.started = true; child.stdout.write(`CLI_MODE=private-desktop\r\nCLI_PID=${rec.cliPid}\r\n`); };
    rec.exit = (code = 0) => { child.stdout.write(`CLI_EXIT=${code}\r\n`); child.emit('close', 0); };
    launches.push(rec);
    onLaunch(rec, launches.length - 1);
    return child;
  };
  return { spawn, launches, killed };
}
const probe = async (f, fake, extra = {}) => (await load()).probeNativeStamp({ cliExe: f.cliExe, expectedVersion: '1.2616.01', workRoot: f.work,
  env: {}, spawnImpl: fake.spawn, pollMs: 5, timeoutMs: 400, ...extra });

test('P1-1：别的同版本 CodeAgent 先写了签名行、自己的 CLI 还没起来 → 等自己的 CLI 起来取到运行库再停，并结束它', async t => {
  const f = setup(t);
  const pairDir = path.join(f.install, 'temp', 'codeagent', 'signer-x64-win32-live');
  fs.mkdirSync(pairDir, { recursive: true });
  const runtime = { dll: path.join(pairDir, 'libsnap_engine.dll'), ffi: path.join(pairDir, 'koffi.node') };
  fs.writeFileSync(runtime.dll, 'dll'); fs.writeFileSync(runtime.ffi, 'ffi');
  const fake = launcher2({ runtime, onLaunch: rec => {
    setTimeout(() => fs.appendFileSync(f.sharedLog, line('2222222222222')), 2);
    setTimeout(() => rec.start(), 60);
  } });
  const nativeRuntimeDir = path.join(f.root, 'native-runtime', '1.2616.01');
  const result = await probe(f, fake, { nativeRuntimeDir, timeoutMs: 3000 });
  assert.equal(result.ok, true, JSON.stringify(result.report));
  assert.equal(result.report.nativeRuntimeRetained, true);
  assert.equal(fs.readFileSync(path.join(nativeRuntimeDir, 'libsnap_engine.dll'), 'utf8'), 'dll');
  assert.ok(fake.killed.includes(700), '自己的 CLI 被结束：' + JSON.stringify(fake.killed));
});

test('P1-1：CLI 进程号在收尾等待期间才报上来 → 也按进程号结束，不留孤儿', async t => {
  const f = setup(t);
  // 没有运行库目录要保留：读到签名行就停；此时 CLI 还没报进程号，收尾等待期间才报
  const fake = launcher2({ onLaunch: rec => {
    queueMicrotask(() => fs.appendFileSync(f.sharedLog, line('2222222222222')));
    setTimeout(() => rec.start(), 40);
  } });
  const result = await probe(f, fake, { waitFor: (closed, ms) => new Promise(r => setTimeout(r, Math.min(ms, 100))) });
  assert.equal(result.stamp, '2222222222222');
  assert.ok(fake.killed.includes(700), JSON.stringify(fake.killed));
});

test('P1-2：升级时旧版本会话也在写公共日志 → 跳过旧版本行，取本版本的；带字母段的旧版本也认得出、不放行', async t => {
  const { parseStampLog } = await load();
  assert.equal(parseStampLog(line('9', '1.2616.01.EA.40')).logVersion, '1.2616.01.EA.40', '版本正则与 version-format 一致');
  const f = setup(t);
  const fake = launcher2({ onLaunch: rec => queueMicrotask(() => { rec.start();
    fs.appendFileSync(f.sharedLog, line('1111111111111', '1.2616.01') + line('9999999999999', '1.2616.01.EA.40') + line('3333333333333', '1.2616.02')); }) });
  const result = await probe(f, fake, { expectedVersion: '1.2616.02' });
  assert.equal(result.ok, true, JSON.stringify(result.report));
  assert.equal(result.stamp, '3333333333333');
  const f2 = setup(t);
  const fake2 = launcher2({ onLaunch: rec => queueMicrotask(() => { rec.start(); fs.appendFileSync(f2.sharedLog, line('9999999999999', '1.2616.01.EA.40')); setTimeout(() => rec.exit(0), 30); }) });
  const only = await probe(f2, fake2, { expectedVersion: '1.2616.02' });
  assert.equal(only.ok, false, '只有别的版本的行：不拿来充数');
  assert.equal(only.stamp, undefined);
});

test('P1-3：安装根日志只有别的进程的普通行、签名在版本目录日志里 → 两份都看，取到签名', async t => {
  const f = setup(t);
  const fake = launcher2({ onLaunch: rec => queueMicrotask(() => { rec.start();
    fs.appendFileSync(f.sharedLog, 'info other-process heartbeat\n'); fs.appendFileSync(f.verLog, line('8888888888888')); }) });
  const result = await probe(f, fake);
  assert.equal(result.stamp, '8888888888888', JSON.stringify(result.report));
  assert.equal(result.report.logSource, 'install-temp');
});

test('P1-3：CLI 因模型不可用退出、公共日志只多了别人的普通行 → 仍识别 CLI_MODEL_REJECTED 并走无日志重试', async t => {
  const f = setup(t);
  const fake = launcher2({ onLaunch: rec => queueMicrotask(() => {
    if (rec.env.HUB_STAMP_PRIVATE_RETRY === '1') {
      rec.child.stdout.write('CLI_MODE=private-desktop-start-process\r\nHOST_PID=901\r\n');
      fs.writeFileSync(rec.env.HUB_STAMP_PROTOCOL, JSON.stringify({ started: true, pid: 701, exitCode: 1 }));
      setTimeout(() => { rec.child.stdout.write('HOST_EXIT=0\r\n'); rec.child.emit('close', 0); }, 5);
      return;
    }
    rec.start();
    fs.writeFileSync(rec.env.HUB_STAMP_OUT, 'No available model, please specify with --model\n');
    fs.appendFileSync(f.sharedLog, 'debug sdk init\n');
    setTimeout(() => rec.exit(1), 5);
  }) });
  const result = await probe(f, fake);
  assert.equal(result.ok, false);
  assert.equal(result.report.attempts[0].error, 'CLI_MODEL_REJECTED', JSON.stringify(result.report.attempts[0]));
  assert.equal(result.report.attempts[0].logExists, false);
  assert.equal(fake.launches.length, 2, '无日志重试照旧');
  assert.equal(result.report.logSource, undefined, '没取到就不写来源（审查 P2-4）');
});

test('P1-4：日志轮换——先换成小文件、之后又长过旧长度 → 不回跳，签名行照样读到', async t => {
  const f = setup(t);
  fs.writeFileSync(f.sharedLog, 'o'.repeat(4096) + '\n');
  const fake = launcher2({ onLaunch: rec => queueMicrotask(() => { rec.start();
    fs.writeFileSync(f.sharedLog, 'n'.repeat(100) + '\n');
    setTimeout(() => fs.appendFileSync(f.sharedLog, line('3333333333333') + 'z'.repeat(4500) + '\n'), 30);
  }) });
  const result = await probe(f, fake);
  assert.equal(result.stamp, '3333333333333', JSON.stringify(result.report));
});

test('P1-4：日志轮换——改名后新建的同名文件比旧的还大 → 按文件号认出是新文件，从头读', async t => {
  const f = setup(t);
  fs.writeFileSync(f.sharedLog, 'old-line-'.repeat(20) + '\n');
  const fake = launcher2({ onLaunch: rec => queueMicrotask(() => { rec.start();
    fs.renameSync(f.sharedLog, f.sharedLog + '.1');
    fs.writeFileSync(f.sharedLog, line('4444444444444') + 'tail-'.repeat(60) + '\n');
  }) });
  const result = await probe(f, fake);
  assert.equal(result.stamp, '4444444444444', JSON.stringify(result.report));
});

test('P2-1：探测期间新增超过 1 MiB → 游标往后推，末尾的签名行也读得到', async t => {
  const f = setup(t);
  const fake = launcher2({ onLaunch: rec => queueMicrotask(() => { rec.start();
    fs.writeFileSync(f.sharedLog, 'n'.repeat(1024 * 1024 + 512) + '\n' + line('6666666666666'));
  }) });
  const result = await probe(f, fake);
  assert.equal(result.stamp, '6666666666666', JSON.stringify(result.report));
});

test('P2-4：公共日志所在目录是目录链接 → 不跟随', { skip: process.platform !== 'win32' }, async t => {
  const f = setup(t);
  const outside = path.join(f.root, 'outside'); fs.mkdirSync(outside);
  const dir = path.dirname(f.sharedLog); fs.rmSync(dir, { recursive: true, force: true }); fs.symlinkSync(outside, dir, 'junction');
  const fake = launcher2({ onLaunch: rec => queueMicrotask(() => { rec.start();
    fs.writeFileSync(path.join(outside, 'codeagent_signer.log'), line('1234567890123')); setTimeout(() => rec.exit(0), 30); }) });
  const result = await probe(f, fake);
  assert.equal(result.ok, false);
  assert.equal(result.stamp, undefined);
  fs.unlinkSync(dir);
});
