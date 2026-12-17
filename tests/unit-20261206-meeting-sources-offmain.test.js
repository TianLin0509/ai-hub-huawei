'use strict';
// 压测（2026-12-06）：打开「会议」页时 desktopCapturer.getSources 在主进程同步卡住整个 Hub 1.1–5.7 秒（3 次跑 3 次）。
// 改为 Hub 用自己的程序起一个隐藏的小进程取列表；失败、超时、输出读不懂时退回原来的进程内取法。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const ds = require('../core/company-assistant/desktop-sources');

function fakeSpawn(behavior) {
  const calls = [];
  const spawn = (file, args, opts) => {
    calls.push({ file, args, opts });
    const child = new EventEmitter();
    child.pid = 4242; child.killed = false; child.kill = () => { child.killed = true; };
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
    setImmediate(() => behavior(child));
    return child;
  };
  return { spawn, calls };
}
const okSources = [{ id: 'screen:0:0', name: '整个屏幕', thumbnail: 'data:image/png;base64,AA==' }, { id: 'window:123:0', name: '会议', thumbnail: '' }];
const base = extra => ({ execPath: 'C:/Hub/HUB-H.exe', sourceMode: false, appPath: () => 'C:/src/hub', removeDir: () => {}, sweep: () => {}, onQuit: () => {}, kill: c => { c.killed = true; }, env: { PATH: 'x', ELECTRON_RUN_AS_NODE: '1' }, ...extra });

test('小进程给出列表：用它的结果，参数与环境正确（安装版不带应用目录、去掉 ELECTRON_RUN_AS_NODE、隐藏窗口）', async () => {
  const { spawn, calls } = fakeSpawn(child => { child.stdout.emit('data', 'noise\n' + JSON.stringify({ ok: true, sources: okSources }) + '\n'); child.emit('close', 0); });
  let inProcessCalls = 0;
  const reader = ds.createDesktopSourcesReader(base({ spawn, inProcess: async () => { inProcessCalls++; return []; } }));
  const r = await reader.read();
  assert.equal(r.via, 'helper');
  assert.deepEqual(r.sources, okSources);
  assert.equal(inProcessCalls, 0);
  assert.equal(calls[0].file, 'C:/Hub/HUB-H.exe');
  assert.equal(calls[0].args.length, 1);
  assert.match(calls[0].args[0], /^--hub-desktop-sources=/);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal('ELECTRON_RUN_AS_NODE' in calls[0].opts.env, false);
  assert.deepEqual(ds.decodeOptions(calls[0].args), ds.DEFAULT_OPTIONS);
});

test('源码方式运行时先带应用目录', async () => {
  const { spawn, calls } = fakeSpawn(child => { child.stdout.emit('data', JSON.stringify({ ok: true, sources: [] })); child.emit('close', 0); });
  await ds.createDesktopSourcesReader(base({ spawn, sourceMode: true })).read();
  assert.equal(calls[0].args[0], 'C:/src/hub');
  assert.match(calls[0].args[1], /^--hub-desktop-sources=/);
});

test('只认 close：exit 之后才到的输出也读完整（大缩略图不截断）', async () => {
  const big = [{ id: 'screen:0:0', name: 'S', thumbnail: 'data:image/png;base64,' + 'A'.repeat(4 * 1024 * 1024) }];
  const json = JSON.stringify({ ok: true, sources: big });
  const { spawn } = fakeSpawn(child => { child.stdout.emit('data', json.slice(0, 1000)); child.emit('exit', 0); setImmediate(() => { child.stdout.emit('data', json.slice(1000) + '\n'); child.emit('close', 0); }); });
  const r = await ds.createDesktopSourcesReader(base({ spawn, inProcess: async () => { throw new Error('不该走到这里'); } })).read();
  assert.equal(r.via, 'helper'); assert.equal(r.sources[0].thumbnail.length, big[0].thumbnail.length);
});

test('小进程连续失败 2 次才暂停 5 分钟；暂停期间走原来的取法，过后再试、成功就恢复', async () => {
  let t = 0; let fail = true;
  const sp = fakeSpawn(child => { if (fail) { child.stdout.emit('data', 'not json'); child.emit('close', 1); } else { child.stdout.emit('data', JSON.stringify({ ok: true, sources: okSources })); child.emit('close', 0); } });
  const reader = ds.createDesktopSourcesReader(base({ spawn: sp.spawn, inProcess: async () => [], now: () => t }));
  assert.equal((await reader.read()).via, 'in-process'); assert.equal(sp.calls.length, 1);
  assert.equal((await reader.read()).via, 'in-process'); assert.equal(sp.calls.length, 2, '第 2 次失败前仍会试小进程');
  const paused = await reader.read();
  assert.equal(paused.via, 'in-process'); assert.equal(sp.calls.length, 2, '连续 2 次失败后暂停'); assert.match(paused.helperError, /退出（1）/);
  t += 5 * 60 * 1000; fail = false;
  assert.equal((await reader.read()).via, 'helper'); assert.equal(sp.calls.length, 3, '5 分钟后再试，成功恢复');
  fail = true; await reader.read(); fail = false;
  assert.equal((await reader.read()).via, 'helper', '成功后计数清零，单次失败不暂停');
});

test('默认超时 8 秒；Hub 退出时结束还在跑的小进程；启动时清旧临时目录', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'company-assistant', 'desktop-sources.js'), 'utf8');
  assert.match(src, /timeoutMs = 8000,/);
  let quit = null; const killed = []; let swept = 0;
  const hung = fakeSpawn(() => {});
  const reader = ds.createDesktopSourcesReader(base({ spawn: hung.spawn, inProcess: async () => [], timeoutMs: 60000, onQuit: h => { quit = h; }, kill: c => killed.push(c.pid), sweep: () => { swept++; } }));
  assert.equal(swept, 1);
  const pending = reader.read();
  await new Promise(r => setImmediate(r));
  assert.equal(reader.liveCount(), 1);
  quit();
  assert.deepEqual(killed, [4242]);
  void pending;
});

test('清旧临时目录：只删超过 10 分钟、名字对得上的', () => {
  const now = 1_000_000_000_000; const removed = [];
  const files = { 'hub-desktop-sources-111': now - 11 * 60000, 'hub-desktop-sources-222': now - 60000, 'hub-desktop-sources-x': now - 99 * 60000, 'other-333': now - 99 * 60000 };
  const fsModule = { readdirSync: () => Object.keys(files), statSync: f => ({ mtimeMs: files[path.basename(f)] }) };
  assert.equal(ds.sweepStaleTemp({ dir: 'T', now, fsModule, remove: f => removed.push(path.basename(f)) }), 1);
  assert.deepEqual(removed, ['hub-desktop-sources-111']);
});

test('结束小进程按自己的 PID 结束整棵树，已退出的不动', () => {
  const calls = [];
  ds.killTree({ pid: 77, exitCode: null }, { platform: 'win32', execFile: (f, a, o) => calls.push([f, a, o.windowsHide]) });
  ds.killTree({ pid: 78, exitCode: 0 }, { platform: 'win32', execFile: (f, a) => calls.push([f, a]) });
  assert.deepEqual(calls, [['taskkill', ['/PID', '77', '/T', '/F'], true]]);
});

test('小进程失败 / 输出读不懂 / 超时：退回进程内取法，并带上原因', async () => {
  const fallback = async () => [{ id: 'screen:0:0', name: 'S', thumbnail: '' }];
  const bad = fakeSpawn(child => { child.stdout.emit('data', 'not json'); child.emit('close', 1); });
  let r = await ds.createDesktopSourcesReader(base({ spawn: bad.spawn, inProcess: fallback })).read();
  assert.equal(r.via, 'in-process'); assert.equal(r.sources.length, 1); assert.match(r.helperError, /退出（1）/);
  const reported = fakeSpawn(child => { child.stdout.emit('data', JSON.stringify({ ok: false, error: 'timeout' })); child.emit('close', 1); });
  r = await ds.createDesktopSourcesReader(base({ spawn: reported.spawn, inProcess: fallback })).read();
  assert.equal(r.via, 'in-process'); assert.equal(r.helperError, 'timeout');
  let hungChild = null;
  const hung = fakeSpawn(child => { hungChild = child; });
  r = await ds.createDesktopSourcesReader(base({ spawn: hung.spawn, inProcess: fallback, timeoutMs: 30 })).read();
  assert.equal(r.via, 'in-process'); assert.match(r.helperError, /没有结果/); assert.equal(hungChild.killed, true, '超时的小进程被结束');
  const throws = { spawn: () => { throw new Error('spawn EACCES'); } };
  r = await ds.createDesktopSourcesReader(base({ ...throws, inProcess: fallback })).read();
  assert.equal(r.via, 'in-process'); assert.match(r.helperError, /EACCES/);
});

test('同时来的两次请求只起一个小进程；结束后临时资料目录被清理', async () => {
  const removed = [];
  const { spawn, calls } = fakeSpawn(child => setTimeout(() => { child.stdout.emit('data', JSON.stringify({ ok: true, sources: okSources })); child.emit('close', 0); }, 10));
  const reader = ds.createDesktopSourcesReader(base({ spawn, removeDir: dir => removed.push(dir) }));
  const [a, b] = await Promise.all([reader.read(), reader.read()]);
  assert.equal(calls.length, 1); assert.deepEqual(a, b);
  assert.equal(removed.length, 1); assert.match(removed[0], /hub-desktop-sources-4242$/);
  await reader.read(); assert.equal(calls.length, 2, '上一次结束后再请求会重新取');
});

test('参数解码只认窗口 / 屏幕两种、缩略图尺寸有上限，坏参数用默认', () => {
  const enc = o => [`--hub-desktop-sources=${ds.encodeOptions(o)}`];
  assert.deepEqual(ds.decodeOptions(enc({ types: ['screen', 'evil'], thumbnailSize: { width: 99999, height: -5 } })), { types: ['screen'], thumbnailSize: { width: 1920, height: 0 } });
  assert.deepEqual(ds.decodeOptions(['--hub-desktop-sources=@@@']), ds.DEFAULT_OPTIONS);
  assert.equal(ds.decodeOptions(['--other']), null);
  assert.equal(ds.isHelperInvocation(enc({})), true);
  assert.equal(ds.isHelperInvocation(['electron.exe', '.']), false);
});

test('小进程入口：取完写一行 JSON 并退出；出错也写明原因', async () => {
  const failing = { setPath: () => { throw new Error('denied'); }, disableHardwareAcceleration: () => {}, whenReady: () => { throw new Error('不该继续'); }, exit: c => { exitCode = c; } };
  const lines = []; let exitCode = null; const paths = {};
  const app = { setPath: (k, v) => { paths[k] = v; }, disableHardwareAcceleration: () => {}, whenReady: () => Promise.resolve(), exit: c => { exitCode = c; } };
  const stdout = { write: (s, cb) => { lines.push(s); cb && cb(); } };
  ds.runHelper({ app, desktopCapturer: { getSources: async () => [{ id: 'screen:0:0', name: 'S', thumbnail: { toDataURL: () => 'data:image/png;base64,AA==' } }] }, argv: [`--hub-desktop-sources=${ds.encodeOptions({ types: ['screen'] })}`], stdout });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(JSON.parse(lines[0]), { ok: true, sources: [{ id: 'screen:0:0', name: 'S', thumbnail: 'data:image/png;base64,AA==' }] });
  assert.equal(exitCode, 0); assert.match(paths.userData, /hub-desktop-sources-\d+$/);
  lines.length = 0;
  ds.runHelper({ app, desktopCapturer: { getSources: async () => { throw new Error('no capturer'); } }, argv: [], stdout });
  await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
  assert.deepEqual(JSON.parse(lines[0]), { ok: false, error: 'no capturer' }); assert.equal(exitCode, 1);
  lines.length = 0; exitCode = null;
  ds.runHelper({ app: failing, desktopCapturer: {}, argv: [], stdout });
  assert.match(JSON.parse(lines[0]).error, /临时资料目录设置失败：denied/); assert.equal(exitCode, 1, '换不了资料目录就直接失败退回');
});

test('接线：启动入口最先分流到小进程；会议取列表走小进程；会议页首次加载有进行中提示', () => {
  const root = path.join(__dirname, '..');
  const boot = fs.readFileSync(path.join(root, 'main-bootstrap.js'), 'utf8');
  const branch = boot.indexOf("arg.startsWith('--hub-desktop-sources=')");
  assert.ok(branch > 0 && branch < boot.indexOf('configuredDataDir'), '分流在任何 Hub 初始化之前');
  assert.match(boot, /runHelper\(\);\s*\n\s*return;/);
  const ipc = fs.readFileSync(path.join(root, 'core', 'company-assistant', 'meeting-ipc.js'), 'utf8');
  // 12-17 起同一个处理里先并行起防录屏识别（capture-protection.js），再取列表。
  assert.match(ipc, /'meeting-sources': async \(\) => \{\s*\n(?:\s*const protection = require\('\.\/capture-protection'\)\.readProtectedWindows\(\);\s*\n)?\s*const \{ sources, via, helperError \} = await desktopSources\(\)\.read\(/);
  assert.doesNotMatch(ipc, /desktopCapturer.getSources/);
  const page = fs.readFileSync(path.join(root, 'renderer', 'company-meeting-page.js'), 'utf8');
  assert.match(page, /正在列出可共享的窗口…/);
});
