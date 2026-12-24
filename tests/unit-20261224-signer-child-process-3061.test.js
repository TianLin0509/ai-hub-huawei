'use strict';
// 内源 #3061、#3110（CodeAgent 1.2616.02）：「签名信息已取得，但未能保留 CodeAgent 的签名运行库」。
// 没有 1.2616.02 的真机目录，根因未证实。这里守住两件已确认的缺口：运行库加载在 CodeAgent 自己再起的工作进程里、
// 或挪到安装目录里别的位置时，以前都找不到；并且失败时要留下「实际加载了哪些文件」的线索。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process'), { pathToFileURL } = require('node:url');
const load = name => import(pathToFileURL(path.join(__dirname, '..', 'core', 'company-proxy', name)).href);
const ROOT = 'C:\\测试安装', EXE = ROOT + '\\versions\\1.2616.02\\bin\\codeagentcli.exe';
const mod = file => `[PSCustomObject]@{ModuleName='${file.split('\\').pop()}';FileName='${file}'}`;
// 真实 PowerShell 跑真实查询脚本，只把「查进程」换成假数据：pid → { exe, ppid, modules }。
function query(queryLoadedRuntime, procs, { brokenCim = false, ...extra } = {}) {
  const getProcess = Object.entries(procs).map(([pid, p]) => `if($Id -eq ${pid}){[PSCustomObject]@{Id=${pid};Path='${p.exe}';Modules=@(${p.modules.map(mod).join(',')})}}`).join(';');
  const cim = Object.entries(procs).map(([pid, p]) => `[PSCustomObject]@{ProcessId=${pid};ParentProcessId=${p.ppid || 0};ExecutablePath='${p.exe}';CreationDate=${p.at || 1}}`).join(',');
  const prefix = `function Get-Process { param($Id,$ErrorAction) ${getProcess} };function Get-CimInstance { param($ClassName,$Property) ${brokenCim ? "throw 'WMI'" : `@(${cim})`} }`;
  return queryLoadedRuntime({ pid: 777, cliExe: EXE, ...extra,
    spawnImpl: (command, args, options) => spawn(command, [...args.slice(0, -1), prefix + ';' + args.at(-1)], options) });
}
const pairIn = dir => [dir + '\\libsnap_engine.dll', dir + '\\koffi.node'];

test('运行库加载在 CodeAgent 自己起的工作进程（含隔代）里：找得到；安装目录以外的子进程不认', { skip: process.platform !== 'win32' }, async () => {
  const { queryLoadedRuntime } = await load('native-stamp.mjs');
  const live = ROOT + '\\versions\\1.2616.02\\runtime\\signer';
  const [child, deep, foreign] = await Promise.all([
    query(queryLoadedRuntime, { 777: { exe: EXE, modules: [] }, 888: { exe: EXE, ppid: 777, at: 2, modules: pairIn(live) } }),
    query(queryLoadedRuntime, { 777: { exe: EXE, modules: [] }, 800: { exe: 'C:\\Windows\\cmd.exe', ppid: 777, at: 2, modules: [] }, 888: { exe: EXE, ppid: 800, at: 3, modules: pairIn(live) } }),
    query(queryLoadedRuntime, { 777: { exe: EXE, modules: [] }, 888: { exe: 'C:\\other\\x.exe', ppid: 777, at: 2, modules: pairIn('C:\\other') }, 889: { exe: EXE, ppid: 1, at: 2, modules: pairIn(live) } }),
  ]);
  assert.deepEqual(child, { dll: live + '\\libsnap_engine.dll', ffi: live + '\\koffi.node' });
  assert.deepEqual(deep, child);
  assert.equal(foreign, null);
});
test('文件改名认不出时：回报实际加载了哪些文件，只留位置类别、上一级目录名和文件名', { skip: process.platform !== 'win32' }, async () => {
  const { queryLoadedRuntime, loadedFileShape } = await load('native-stamp.mjs');
  let seen = [];
  const value = await query(queryLoadedRuntime, { 777: { exe: EXE, modules: ['C:\\Windows\\ntdll.dll'] }, 888: { exe: EXE, ppid: 777, at: 2, modules: [ROOT + '\\native\\snap_engine_v2.dll', 'C:\\Users\\alice\\koffi-2.node'] } }, { onSeen: files => { seen = files; } });
  assert.equal(value, null);
  assert.deepEqual(seen.map(file => loadedFileShape(file, { root: ROOT, temp: 'C:\\Users\\t', env: { USERPROFILE: 'C:\\Users\\alice' } })), [
    { where: 'install', dir: 'native', name: 'snap_engine_v2.dll' }, { where: 'user-home', dir: '', name: 'koffi-2.node' }]);
  assert.equal(loadedFileShape('D:\\z00123456\\koffi.node', { root: 'D:\\z00123456', env: {} }).dir, '', '安装根目录名可能是工号，不记');
  // 系统进程查询坏了：外层进程里看到的照样带回来。
  seen = [];
  await query(queryLoadedRuntime, { 777: { exe: EXE, modules: [ROOT + '\\native\\snap_engine_v2.dll'] } }, { onSeen: files => { seen = files; }, brokenCim: true });
  assert.equal(seen.length, 1);
});
test('文件名对、但位置被拒收的一对：失败记录里也看得到它在哪', { skip: process.platform !== 'win32' }, async () => {
  const { queryLoadedRuntime } = await load('native-stamp.mjs');
  for (const files of [pairIn('C:\\elsewhere'), [ROOT + '\\a\\libsnap_engine.dll', ROOT + '\\b\\koffi.node']]) {
    let seen = [];
    await query(queryLoadedRuntime, { 777: { exe: EXE, modules: files } }, { onSeen: value => { seen = value; } });
    assert.deepEqual(seen, files);
  }
});
test('CodeAgent 加载的那一对挪到当前安装目录的别处：能保留；别的版本目录、安装目录以外、两个文件不在一起的不收', async t => {
  const { retainNativeRuntime } = await load('native-signer.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'signer-3061-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'CodeAgentCLI'), put = (file, body = 'x') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); };
  const home = path.join(dir, 'versions', '1.2616.02');
  put(path.join(home, 'bin', 'codeagentcli.exe')); put(path.join(home, 'bin', 'app', 'manifest.json'), '{}');
  put(path.join(dir, 'current.json'), JSON.stringify({ version: '1.2616.02', path: 'versions/1.2616.02' }));
  const pairAt = base => { const files = { dll: path.join(base, 'libsnap_engine.dll'), ffi: path.join(base, 'koffi.node') }; put(files.dll, 'live'); put(files.ffi, 'live'); return files; };
  const moved = pairAt(path.join(home, 'runtime', 'signer')), stale = pairAt(path.join(dir, 'versions', '1.2616.01', 'runtime', 'signer')), outside = pairAt(path.join(root, 'elsewhere'));
  const saved = path.join(root, 'saved');
  await retainNativeRuntime('', saved, { codeagentDir: dir, loadRuntime: async () => moved });
  assert.equal(fs.readFileSync(path.join(saved, 'koffi.node'), 'utf8'), 'live');
  await retainNativeRuntime('', path.join(root, 'saved-top'), { codeagentDir: dir, loadRuntime: async () => pairAt(home) });
  for (const files of [stale, outside, { dll: moved.dll, ffi: stale.ffi }]) {
    await assert.rejects(retainNativeRuntime('', path.join(root, 'no-' + Math.random()), { codeagentDir: dir, loadRuntime: async () => files }), { code: 'SIGNER_NATIVE_FILES_MISSING' });
  }
});
