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

test('pipe startup handoff unregisters launcher and sweeps only matched profile roots', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-pipe-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const proc = processStub(), killed = [], unregistered = [];
  let released = 0;
  proc.stdio[3].on('data', () => { proc.exit(); proc.stdio[4].end(); });
  await assert.rejects(launchPipeEdge({ userDataDir: profile, edgePath: 'fake', spawnFn: () => proc,
    lifecycle: {
      acquire: async () => () => { released += 1; },
      register: () => 'launcher',
      unregister: id => unregistered.push(id),
      reclaimAsync: () => assert.fail('launcher was already unregistered'),
    },
    findByDir: dir => { assert.equal(dir, profile); return killed.length ? [] : [{ pid: 45, ppid: 44 }, { pid: 46, ppid: 45 }]; },
    killTree: pid => killed.push(pid), holds: () => false,
  }), { code: 'W3_PIPE_UNSUPPORTED' });
  assert.deepEqual([unregistered, killed, released], [['launcher'], [45], 1]);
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
