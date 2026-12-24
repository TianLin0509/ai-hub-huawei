'use strict';
// 内源 #3061、#3110（CodeAgent 1.2616.02）：签名代码从 5.6.354 到 5.6.394 没变，同一版 CodeAgent 上有的机器成功（#2913）、有的失败，差别在机器状态。
// 这里复现一种和 #3110 提示逐字相同的情形：运行库就在本版本目录里，但 CLI 已退出或加载在查不到的进程里，Hub 不认。没有真机证实用户就是这种。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events'), { PassThrough } = require('node:stream'), { pathToFileURL } = require('node:url');
const load = name => import(pathToFileURL(path.join(__dirname, '..', 'core', 'company-proxy', name)).href);
const put = (file, body = 'x') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); };
// 最小的 PE 文件：一个段，内容放标记；half=true 时截掉一半。
function binary(mark, half = false) {
  const b = Buffer.alloc(1024); b.write('MZ', 0, 'latin1'); b.writeUInt32LE(0x40, 0x3c); b.write('PE\0\0', 0x40, 'latin1');
  b.writeUInt16LE(1, 0x46); b.writeUInt16LE(0, 0x54); b.writeUInt32LE(512, 0x58 + 16); b.writeUInt32LE(512, 0x58 + 20); b.write(mark, 512, 'latin1');
  return half ? b.subarray(0, 700) : b;
}
function install(t, { version = '1.2616.02', flat = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'signer-3110-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'CodeAgentCLI'), home = flat ? dir : path.join(dir, 'versions', version);
  put(path.join(home, 'bin', 'codeagentcli.exe'));
  if (!flat) { put(path.join(home, 'bin', 'app', 'manifest.json'), '{}'); put(path.join(dir, 'current.json'), JSON.stringify({ version, path: 'versions/' + version })); }
  const pairAt = (base, name, body = binary('live')) => { for (const f of ['libsnap_engine.dll', 'koffi.node']) put(path.join(base, 'temp', 'codeagent', name, f), body); };
  return { root, dir, home, pairAt, saved: path.join(root, 'saved'), cli: path.join(home, 'bin', 'codeagentcli.exe'), version };
}
// 假 CLI：写出签名日志；查询已加载运行库时总是查不到（进程已退出，或加载在别处）。
async function probe(f) {
  const { probeNativeStamp } = await load('native-stamp.mjs');
  return probeNativeStamp({ cliExe: f.cli, expectedVersion: f.version, workRoot: path.join(f.root, 'work'), nativeRuntimeDir: f.saved, env: {}, pollMs: 10, timeoutMs: 3000,
    spawnImpl: (command, args, options) => {
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.kill = () => {};
      if (options.env?.HUB_STAMP_QUERY_PID || /taskkill/i.test(command)) { setImmediate(() => child.emit('close', 1)); return child; }
      setImmediate(() => {
        fs.writeFileSync(path.join(options.env.TEMP, 'codeagent_signer.log'), `SnapEngineSigner created: ${f.version}-win32-x64-123456\n`);
        child.stdout.write('CLI_MODE=private-desktop\r\nCLI_PID=777\r\n');
        setTimeout(() => { child.stdout.write('CLI_EXIT=0\r\n'); setImmediate(() => child.emit('close', 0)); }, 60);
      });
      return child;
    } });
}
test('运行库就在本版本目录里、CLI 已退出：能保留，签名初始化成功', async t => {
  const f = install(t); fs.mkdirSync(path.join(f.root, 'work')); f.pairAt(f.home, 'signer-x64-win32-aa-1');
  const result = await probe(f);
  assert.equal(result.ok, true, JSON.stringify(result.report));
  assert.equal(fs.readFileSync(path.join(f.saved, 'koffi.node')).toString('latin1', 512, 516), 'live');
});
test('几对逐字节相同就用；不相同、别的版本目录、旧布局、经过目录联接的都不收', async t => {
  const { retainNativeRuntime } = await load('native-signer.mjs');
  const keep = f => retainNativeRuntime('', f.saved, { codeagentDir: f.dir, versionOwn: f.cli }), miss = { code: 'SIGNER_NATIVE_FILES_MISSING' };
  const same = install(t); same.pairAt(same.home, 'signer-x64-win32-a'); same.pairAt(same.home, 'signer-x64-win32-b'); await keep(same);
  const mixed = install(t); mixed.pairAt(mixed.home, 'signer-x64-win32-a'); mixed.pairAt(mixed.home, 'signer-x64-win32-b', binary('other')); await assert.rejects(keep(mixed), miss);
  const stale = install(t); stale.pairAt(path.join(stale.dir, 'versions', '1.2616.01'), 'signer-x64-win32-a'); stale.pairAt(stale.dir, 'signer-x64-win32-b'); await assert.rejects(keep(stale), miss);
  const flat = install(t, { flat: true }); flat.pairAt(flat.dir, 'signer-x64-win32-a'); await assert.rejects(keep(flat), miss);
  const link = install(t), outside = path.join(link.root, 'outside'); link.pairAt(outside, 'signer-x64-win32-a');
  fs.symlinkSync(path.join(outside, 'temp'), path.join(link.home, 'temp'), 'junction');
  try { await assert.rejects(keep(link), miss); } finally { fs.unlinkSync(path.join(link.home, 'temp')); }
  const normal = install(t); normal.pairAt(normal.home, 'signer-x64-win32-a');
  await assert.rejects(retainNativeRuntime('', normal.saved, { codeagentDir: normal.dir }), miss, '没到最后一次不用');
});
test('没解完的半个文件不收，旁边有完整的一对就用完整的；探测途中 current.json 换成新版，仍只取启动的那一版', async t => {
  const { retainNativeRuntime } = await load('native-signer.mjs'), miss = { code: 'SIGNER_NATIVE_FILES_MISSING' };
  const keep = f => retainNativeRuntime('', f.saved, { codeagentDir: f.dir, versionOwn: f.cli });
  const half = install(t); half.pairAt(half.home, 'signer-x64-win32-a', binary('live', true)); await assert.rejects(keep(half), miss);
  half.pairAt(half.home, 'signer-x64-win32-b'); await keep(half);
  const moved = install(t), next = path.join(moved.dir, 'versions', '1.2616.03');
  put(path.join(next, 'bin', 'codeagentcli.exe')); put(path.join(next, 'bin', 'app', 'manifest.json'), '{}'); moved.pairAt(next, 'signer-x64-win32-c');
  fs.writeFileSync(path.join(moved.dir, 'current.json'), JSON.stringify({ version: '1.2616.03', path: 'versions/1.2616.03' }));
  await assert.rejects(keep(moved), miss);
});
