'use strict';
// 「本会话改动」：自动扫描在途时点手动刷新，扫描结束后补发一次强制扫描，不被吞（Issue #2342）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSessionChangesTracker } = require('../renderer/file-manager-session-changes.js');

function setup() {
  const calls = [];
  const ipcRenderer = { invoke: () => new Promise(resolve => calls.push(resolve)) };
  const tracker = createSessionChangesTracker({ ipcRenderer, getRoot: () => 'C:/work/demo', getSince: () => 1000, now: () => 5000 });
  const entries = name => ({ ok: true, entries: [{ path: name, type: 'file', mtimeMs: 2000, size: 1 }] });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  return { calls, tracker, entries, tick };
}

test('自动扫描在途时手动刷新：旧扫描结束后补发第二次扫描，最终是第二次的结果', async () => {
  const { calls, tracker, entries, tick } = setup();
  const auto = tracker.refresh();
  const manual = tracker.refresh({ force: true });
  const manual2 = tracker.refresh({ force: true }); // 连点只补一次
  assert.equal(calls.length, 1);
  calls[0](entries('old.txt'));
  await auto;
  await tick();
  assert.equal(calls.length, 2, '手动刷新发起了第二次扫描');
  calls[1](entries('new.txt'));
  await manual;
  await manual2;
  assert.equal(calls.length, 2);
  assert.deepEqual(tracker.get().entries.map(e => e.path), ['new.txt']);
});

test('对照：非强制刷新仍复用在途扫描；clear 后不再补发', async () => {
  const { calls, tracker, entries, tick } = setup();
  tracker.refresh();
  tracker.refresh();
  assert.equal(calls.length, 1);
  const forced = tracker.refresh({ force: true });
  tracker.clear();
  calls[0](entries('old.txt'));
  await forced;
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(tracker.get(), null);
});
