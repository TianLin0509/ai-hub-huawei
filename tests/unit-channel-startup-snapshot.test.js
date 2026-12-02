'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { snapshot, killFromSnapshot } = require('../core/channel/process-tree');

test('startup capture retains the original identity when a descendant PID is reused', async () => {
  const killablePids = [81, 82, 83];
  let rows = [{ pid: 81, ppid: 1, birth: 100 }, { pid: 82, ppid: 81, birth: 110 }];
  const listProcesses = async () => rows;
  const startup = await snapshot(81, { killablePids, listProcesses });
  assert.deepEqual(startup, [{ pid: 81, birth: 100, root: 81 }, { pid: 82, birth: 110, root: 81 }]);

  rows = [
    { pid: 81, ppid: 1, birth: 100 },
    { pid: 82, ppid: 81, birth: 120 },
    { pid: 83, ppid: 81, birth: 130 },
  ];
  const killed = [];
  const result = await killFromSnapshot(startup, {
    killablePids, rootPid: 81, listProcesses,
    readBirth: pid => rows.find(row => row.pid === pid)?.birth,
    killPid: pid => { killed.push(pid); return true; },
  });
  assert.deepEqual(killed, [83, 81]);
  assert.deepEqual(result.skipped, [{ pid: 82, reason: 'birth-mismatch' }]);
});
