'use strict';
// Edge 被设成「以管理员身份运行」时 HUB-H 仍能按普通权限起它（2026-12-08 一线报障）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { invokerEnv, isElevationError } = require('../core/browser-invoker-env');
const { launchPipeEdge } = require('../main/w3-edge-pipe');

test('起浏览器的环境带 RunAsInvoker，不改传入对象；已有兼容层时追加、不重复', () => {
  const base = { PATH: 'x' };
  const env = invokerEnv(base);
  assert.equal(env.__COMPAT_LAYER, 'RunAsInvoker');
  assert.equal(env.PATH, 'x');
  assert.equal(base.__COMPAT_LAYER, undefined, '不改调用方的 env');
  assert.equal(invokerEnv({ __COMPAT_LAYER: 'HighDpiAware' }).__COMPAT_LAYER, 'HighDpiAware RunAsInvoker');
  assert.equal(invokerEnv({ __COMPAT_LAYER: 'RunAsInvoker' }).__COMPAT_LAYER, 'RunAsInvoker');
});

test('「需要管理员权限」的识别：EACCES、740、ELEVATION_REQUIRED；其他错误不算', () => {
  assert.ok(isElevationError({ code: 'EACCES', errno: -4092 }));
  assert.ok(isElevationError({ errno: 740 }));
  assert.ok(isElevationError({ message: 'spawn failed: ERROR_ELEVATION_REQUIRED' }));
  assert.ok(!isElevationError({ code: 'ENOENT' }));
  assert.ok(!isElevationError(null));
});

function lifecycle() { return { acquire: async () => () => {}, register: () => 'r', unregister() {}, reclaimAsync: async () => true }; }

test('登录中心起 Edge 时子进程环境带 RunAsInvoker', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-invoker-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  let seen = null;
  const proc = new EventEmitter();
  Object.assign(proc, { pid: 0, exitCode: null, stdio: [null, null, null, new PassThrough(), new PassThrough()] });
  await assert.rejects(launchPipeEdge({ userDataDir: profile, edgePath: 'fake', startWaitMs: 300, lifecycle: lifecycle(), holds: () => false, findByDir: async () => [],
    spawnFn: (exe, args, opts) => { seen = opts; setImmediate(() => { proc.spawnError = Object.assign(new Error('spawn EACCES'), { code: 'EACCES', errno: -4092 }); proc.emit('error', proc.spawnError); }); return proc; },
  }));
  assert.match(seen.env.__COMPAT_LAYER, /RunAsInvoker/);
  assert.ok(seen.env.PATH || seen.env.Path, '保留原有环境变量');
});

test('Edge 仍报需要提权 → 错误码 W3_EDGE_ELEVATED；别的启动错误带上自己的错误码进日志', async t => {
  for (const [err, code] of [[{ code: 'EACCES', errno: -4092 }, 'W3_EDGE_ELEVATED'], [{ code: 'ENOENT', errno: -4058 }, 'W3_EDGE_SPAWN_ENOENT']]) {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-invoker-'));
    t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
    const proc = new EventEmitter();
    Object.assign(proc, { pid: 0, exitCode: null, stdio: [null, null, null, new PassThrough(), new PassThrough()] });
    await assert.rejects(launchPipeEdge({ userDataDir: profile, edgePath: 'fake', startWaitMs: 300, lifecycle: lifecycle(), holds: () => false, findByDir: async () => [],
      spawnFn: () => { setImmediate(() => { proc.spawnError = Object.assign(new Error(`spawn ${err.code}`), err); proc.emit('error', proc.spawnError); }); return proc; },
    }), { code });
  }
});
