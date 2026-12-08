'use strict';
// Edge 兼容性设置（如「以管理员身份运行」）：准确识别、一键清除当前用户下 Edge 的兼容性设置；管道 Edge 不加兼容层（2026-12-08）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const E = require('../core/browser-elevation');
const { launchPipeEdge } = require('../main/w3-edge-pipe');

const EXE = 'C:\\Edge\\msedge.exe';
const K = 'c:\\edge\\msedge.exe';
// 假注册表：{ HKCU: { [小写路径]: 值 }, HKLM: {...} }
function fakeReg(store) {
  const hive = key => (key.startsWith('HKCU') ? 'HKCU' : 'HKLM');
  const writes = [];
  E._setReg({
    query: (key, name) => { const v = (store[hive(key)] || {})[name.toLowerCase()]; return v === undefined ? '' : `\r\n${key}\r\n    ${name}    REG_SZ    ${v}\r\n`; },
    del: (key, name) => { writes.push(['del', hive(key)]); delete (store[hive(key)] || {})[name.toLowerCase()]; },
  });
  return writes;
}

test('识别：任何兼容层都算（管理员运行、高 DPI 等）；当前用户优先；路径大小写和斜杠不敏感；只有前缀或没有都不算', () => {
  fakeReg({ HKCU: { [K]: '~ RUNASADMIN' } });
  assert.deepEqual(E.compatOf('c:/edge/MSEDGE.exe'), { where: 'hkcu', layers: ['RUNASADMIN'] });
  fakeReg({ HKCU: { [K]: '~ HIGHDPIAWARE' } });
  assert.equal(E.compatOf(EXE).where, 'hkcu', '只剩高 DPI 也会让管道断开');
  fakeReg({ HKLM: { [K]: '$ ~ RUNASADMIN' } });
  assert.equal(E.compatOf(EXE).where, 'hklm');
  fakeReg({ HKCU: { [K]: '~' } });
  assert.equal(E.hasCompat(EXE), false);
  fakeReg({});
  assert.equal(E.hasCompat(EXE), false);
  assert.equal(E.hasCompat(''), false);
});

test('一键清除：删掉当前用户下 Edge 这一项；只在整台电脑时不改、报需要管理员；没设时什么也不做', () => {
  let w = fakeReg({ HKCU: { [K]: '~ RUNASADMIN HIGHDPIAWARE' } });
  assert.deepEqual(E.clearCompat(EXE), { ok: true, changed: true });
  assert.deepEqual(w, [['del', 'HKCU']]);
  w = fakeReg({ HKLM: { [K]: '~ RUNASADMIN' } });
  assert.deepEqual(E.clearCompat(EXE), { ok: false, changed: false, needsAdmin: true });
  assert.deepEqual(w, [], '不碰 HKLM');
  w = fakeReg({ HKCU: { [K]: '~ RUNASADMIN' }, HKLM: { [K]: '~ RUNASADMIN' } });
  assert.deepEqual(E.clearCompat(EXE), { ok: false, changed: true, needsAdmin: true }, '当前用户清掉后整台电脑仍有');
  w = fakeReg({});
  assert.deepEqual(E.clearCompat(EXE), { ok: true, changed: false });
  assert.deepEqual(w, []);
});

test('提权错误识别：EACCES、740、ELEVATION_REQUIRED；其他错误不算', () => {
  assert.ok(E.isElevationError({ code: 'EACCES', errno: -4092 }));
  assert.ok(E.isElevationError({ errno: 740 }));
  assert.ok(E.isElevationError({ message: 'ERROR_ELEVATION_REQUIRED' }));
  assert.ok(!E.isElevationError({ code: 'ENOENT' }));
});

function lifecycle() { return { acquire: async () => () => {}, register: () => 'r', unregister() {}, reclaimAsync: async () => true }; }
function failingSpawn(err, seen = {}) {
  const proc = new EventEmitter();
  Object.assign(proc, { pid: 0, exitCode: null, stdio: [null, null, null, new PassThrough(), new PassThrough()] });
  return (exe, args, opts) => { seen.opts = opts; setImmediate(() => { proc.spawnError = Object.assign(new Error(`spawn ${err.code}`), err); proc.emit('error', proc.spawnError); }); return proc; };
}

test('登录中心管道 Edge：带兼容性设置时不起 Edge、直接报 W3_EDGE_COMPAT；子进程环境不加任何兼容层（v5.6.273 事故回归）', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-compat-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  fakeReg({ HKCU: { [K]: '~ RUNASADMIN' } });
  await assert.rejects(launchPipeEdge({ userDataDir: profile, edgePath: EXE, startWaitMs: 300, lifecycle: lifecycle(), holds: () => false, findByDir: async () => [],
    spawnFn: () => assert.fail('不应起 Edge') }), { code: 'W3_EDGE_COMPAT' });
  fakeReg({});
  const seen = {};
  await assert.rejects(launchPipeEdge({ userDataDir: profile, edgePath: EXE, startWaitMs: 300, lifecycle: lifecycle(), holds: () => false, findByDir: async () => [],
    spawnFn: failingSpawn({ code: 'ENOENT', errno: -4058 }, seen) }), { code: 'W3_EDGE_SPAWN_ENOENT' });
  assert.ok(!seen.opts.env || !seen.opts.env.__COMPAT_LAYER, '管道模式不带 __COMPAT_LAYER');
});

test('没识别出设置但启动报需要提权 → 仍归为 W3_EDGE_COMPAT', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-compat-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  fakeReg({});
  await assert.rejects(launchPipeEdge({ userDataDir: profile, edgePath: EXE, startWaitMs: 300, lifecycle: lifecycle(), holds: () => false, findByDir: async () => [],
    spawnFn: failingSpawn({ code: 'EACCES', errno: -4092 }) }), { code: 'W3_EDGE_COMPAT' });
});

test('起 Edge 前现查注册表：用户手动清掉设置后马上点重试，不被 60 秒缓存误判（审查 m104）', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-compat-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const store = { HKCU: { [K]: '~ RUNASADMIN' } };
  fakeReg(store);
  assert.equal(E.compatOf(EXE).where, 'hkcu'); // 缓存里记下「设了」
  delete store.HKCU[K]; // 用户在 Edge 属性里手动取消
  await assert.rejects(launchPipeEdge({ userDataDir: profile, edgePath: EXE, startWaitMs: 300, lifecycle: lifecycle(), holds: () => false, findByDir: async () => [],
    spawnFn: failingSpawn({ code: 'ENOENT', errno: -4058 }) }), { code: 'W3_EDGE_SPAWN_ENOENT' }, '应真的去起 Edge，而不是按缓存报 W3_EDGE_COMPAT');
});

test('同步抛出的启动错误也记 W3_EDGE_SPAWN_<码>（实测 m4 P2-2）', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-compat-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  fakeReg({});
  await assert.rejects(launchPipeEdge({ userDataDir: profile, edgePath: EXE, startWaitMs: 300, lifecycle: lifecycle(), holds: () => false, findByDir: async () => [],
    spawnFn: () => { throw Object.assign(new Error('spawn EFTYPE'), { code: 'EFTYPE' }); } }), { code: 'W3_EDGE_SPAWN_EFTYPE' });
});

test('登录小窗窗口类型：默认 --app 应用窗口；appWindow=false 用普通窗口；后台始终无头（2026-12-08 密码预填兜底开关）', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-compat-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  fakeReg({});
  const argsOf = async opts => {
    let seen = null;
    await assert.rejects(launchPipeEdge({ userDataDir: profile, edgePath: EXE, startWaitMs: 300, lifecycle: lifecycle(), holds: () => false, findByDir: async () => [], ...opts,
      spawnFn: (_exe, args) => { seen = args; throw Object.assign(new Error('spawn EFTYPE'), { code: 'EFTYPE' }); } }));
    return seen;
  };
  const app = await argsOf({ visible: true });
  assert.ok(app.includes('--app=about:blank') && !app.includes('--headless=new'));
  const plain = await argsOf({ visible: true, appWindow: false });
  assert.ok(plain.includes('about:blank') && !plain.some(a => a.startsWith('--app')) && !plain.includes('--headless=new'));
  const bg = await argsOf({ visible: false, appWindow: false });
  assert.ok(bg.includes('--headless=new'));
});
