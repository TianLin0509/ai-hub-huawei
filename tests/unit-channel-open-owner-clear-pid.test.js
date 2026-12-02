'use strict';
// 跨 Hub 打开锁（v2.1 R4-4）：写入方换成没有独占进程的一方时清掉旧进程号；打开租约本身仍占着会话。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SessionOpenOwnership } = require('../core/session-open-ownership');

test('clearPid drops the stale writer pid but keeps the Hub lease', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-owner-'));
  const aliveSet = new Set([1000, 2000]);
  const mine = new SessionOpenOwnership({ directory: dir, pid: 1000, isAlive: pid => aliveSet.has(pid) });
  t.after(() => { mine.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const lease = mine.claim('sess-1', ['claude:x:abc']);
  mine.bindPid(lease, 2000);
  const row = () => mine.db.prepare('SELECT server_pid FROM open_owners WHERE key=?').get('hub:sess-1');
  assert.equal(row().server_pid, 2000);
  mine.clearPid(lease);
  assert.equal(row().server_pid, null);
  assert.equal(lease.serverPid, null);
  // Hub 进程仍活着：会话仍被本 Hub 占着。
  assert.ok(mine.owner('sess-1'));
  // Hub 退出（pid 不再存活）后：没有遗留的旧写入方进程号让会话看起来仍被占用。
  aliveSet.delete(1000);
  aliveSet.add(2000); // 旧写入方进程号被别的进程复用
  assert.equal(mine.owner('sess-1'), null);
  // 再绑新进程号照常生效；没绑过时 clearPid 是空操作。
  mine.bindPid(lease, 3000);
  assert.equal(row().server_pid, 3000);
  const other = mine.claim('sess-2');
  mine.clearPid(other);
  assert.equal(mine.db.prepare('SELECT server_pid FROM open_owners WHERE key=?').get('hub:sess-2').server_pid, null);
});
