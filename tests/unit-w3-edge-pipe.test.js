'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launchPipeEdge, pipeConnection } = require('../main/w3-edge-pipe');

function processStub() {
  const proc = new EventEmitter();
  Object.assign(proc, { pid: 44, exitCode: null, stdio: [null, null, null, new PassThrough(), new PassThrough()] });
  proc.reply = value => proc.stdio[4].write(JSON.stringify(value) + '\0');
  proc.exit = () => { proc.exitCode = 0; proc.emit('exit', 0); };
  return proc;
}

test('w3 pipe declines low memory before spawning Edge', async () => {
  await assert.rejects(launchPipeEdge({ edgePath: 'fake', spawnFn: () => assert.fail('must not spawn Edge'),
    lifecycle: { acquire: async (kind, opts) => {
      assert.equal(kind, 'edge');
      assert.equal(opts.memWaitMs, 0);
      throw Object.assign(new Error('low memory'), { code: 'CHILD_LOW_MEMORY', freeMB: 3584 });
    } },
  }), { code: 'CHILD_LOW_MEMORY', freeMB: 3584 });
});

test('pipe delivers a reply after launcher exit until the read stream drains', async () => {
  const proc = processStub();
  const conn = pipeConnection(proc);
  const result = conn.send('Browser.getVersion');
  proc.exit();
  proc.reply({ id: 1, result: { product: 'test' } });
  assert.deepEqual(await result, { id: 1, result: { product: 'test' } });
  const pending = conn.send('Other');
  proc.stdio[4].end();
  assert.deepEqual(await pending, { closed: true });
});

test('交接只登记本轮直接子进程，旧进程、缺时间、孙进程和其他窗口均不动', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-pipe-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const proc = processStub(), reclaimed = [], unregistered = [];
  let released = 0, rows;
  proc.stdio[3].on('data', () => { proc.exit(); proc.stdio[4].end(); });
  const failure = launchPipeEdge({ userDataDir: profile, edgePath: 'fake', spawnFn: () => proc,
    lifecycle: {
      acquire: async () => () => { released += 1; },
      register: ({ pid, processStart, startedAt }) => {
        if (pid === 44) {
          rows = [{ pid: 45, ppid: 44, processStart: startedAt }, { pid: 46, ppid: 45, processStart: startedAt },
            { pid: 47, ppid: 44 }, { pid: 48, ppid: 44, processStart: startedAt - 1 }, { pid: 49, ppid: 1, processStart: startedAt }];
          return 'launcher';
        }
        assert.equal(processStart, startedAt);
        return 'child-' + pid;
      },
      unregister: id => unregistered.push(id),
      reclaimAsync: id => { reclaimed.push(id); return true; },
    },
    findByDir: dir => { assert.equal(dir, profile); return rows; }, holds: () => false,
  }).catch(e => e);
  const error = await failure;
  assert.equal(error.code, 'W3_PIPE_UNSUPPORTED');
  assert.equal(error.pipeHandoff, true);
  assert.ok(error.edgeClosed);
  assert.deepEqual([unregistered, reclaimed, released], [['launcher'], ['child-45'], 0]);
});

test('启动崩溃只剩辅助进程，清理后归还名额，不误判浏览器交接', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-pipe-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const proc = processStub();
  let rows, released = 0;
  proc.stdio[3].on('data', () => { proc.exit(); proc.stdio[4].end(); });
  const error = await launchPipeEdge({ userDataDir: profile, edgePath: 'fake', spawnFn: () => proc,
    lifecycle: {
      acquire: async () => () => released++,
      register({ pid, startedAt }) { rows = [{ pid: 45, ppid: 44, processStart: startedAt, helper: true }]; return String(pid); },
      unregister() {}, reclaimAsync(id) { assert.equal(id, '45'); rows = []; return true; },
    },
    findByDir: () => rows, holds: () => false,
  }).catch(e => e);
  assert.deepEqual([error.code, !!error.pipeHandoff, released], ['W3_PIPE_UNSUPPORTED', false, 1]);
});

test('冷启动超过五秒才收到浏览器 PID，登记仍用启动器开始时刻', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-pipe-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const proc = processStub(), registrations = [];
  proc.stdio[3].on('data', chunk => {
    const { id, method } = JSON.parse(String(chunk).slice(0, -1));
    if (method === 'Browser.getVersion') { proc.exit(); t.mock.timers.tick(8000); }
    proc.reply({ id, result: { processInfo: [{ id: 45, type: 'browser' }] } });
  });
  const edge = await launchPipeEdge({ userDataDir: profile, edgePath: 'fake', spawnFn: () => proc,
    lifecycle: { acquire: async () => () => {}, register({ pid, startedAt }) { registrations.push([pid, startedAt]); return String(pid); }, unregister() {} },
    holds: () => false, isAlive: () => false,
  });
  assert.deepEqual(registrations, [[44, 10000], [45, 10000]]);
  assert.equal(await edge.close(), true);
});

test('pipe retains the Edge slot when process recovery fails', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-pipe-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const proc = processStub();
  let released = 0, held = true;
  proc.stdio[3].on('data', chunk => { const { id } = JSON.parse(String(chunk).slice(0, -1)); proc.reply({ id, result: {} }); });
  const edge = await launchPipeEdge({ userDataDir: profile, edgePath: 'fake', spawnFn: () => proc,
    gracefulMs: 0, lifecycle: {
      acquire: async () => () => { released += 1; },
      register: () => 'launcher', unregister() {}, reclaimAsync: async () => false,
    },
    findByDir: async () => [], holds: () => held, logger: {},
  });
  assert.equal(await edge.close(), false);
  assert.equal(released, 0);
  assert.equal(edge.cleanupPending, true);
  proc.exit(); held = false;
  assert.equal(await edge.close(), true);
  await edge.whenClosed;
  assert.equal(released, 1);
});
