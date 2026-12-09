'use strict';
// 跨线路切模型走 holdDuringRestart（renderer.js）：休眠后恢复失败时要落到失败终态（restartInPlaceFailed），
// 不能让主区和侧栏一直停在「正在唤醒」（审查 b1339ac5 P1-1）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const start = src.indexOf('async function holdDuringRestart(');
const end = src.indexOf('window.__hubHoldDuringRestart = holdDuringRestart;');
assert.ok(start > 0 && end > start, '找不到 holdDuringRestart');
const body = src.slice(start, end);

function load() {
  const failed = [];
  const keep = new Set();
  const make = new Function('activeSessionId', 'activeMeetingId', '_restartKeepOpen', 'sessionSplit', 'restartInPlaceFailed',
    body + '\nreturn holdDuringRestart;');
  const hold = make('sid', null, keep, null, (id, msg) => failed.push([id, msg]));
  return { hold, failed, keep };
}

test('恢复失败（ok:false）落到失败终态，原样返回结果', async () => {
  const { hold, failed, keep } = load();
  const result = await hold('sid', async () => ({ ok: false, message: '新线路没起来' }));
  assert.equal(result.ok, false);
  assert.deepEqual(failed, [['sid', '新线路没起来']]);
  assert.equal(keep.size, 0);
});

test('抛错也落到失败终态，并把错误继续抛给调用方', async () => {
  const { hold, failed } = load();
  await assert.rejects(hold('sid', async () => { throw new Error('IPC 断了'); }), /IPC 断了/);
  assert.deepEqual(failed, [['sid', 'IPC 断了']]);
});

test('成功不报失败', async () => {
  const { hold, failed } = load();
  assert.deepEqual(await hold('sid', async () => ({ ok: true })), { ok: true });
  assert.deepEqual(failed, []);
});
