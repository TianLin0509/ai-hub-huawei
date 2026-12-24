'use strict';
// 会话占用登记不等硬盘（398）：提交不强制落盘，但两个真实进程之间的互斥、强杀后仍看得到登记，都不能变。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { SessionOpenOwnership, retryWhenOwnershipBusy } = require('../core/session-open-ownership');

const pragma = (owners, name) => Object.values(owners.db.prepare('PRAGMA ' + name).get())[0];
// 收尾按登记的相反顺序做：先关库、停子进程，最后删目录。
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-owner-flush-')), cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { dir, cleanup: fn => cleanups.push(fn) };
}

test('新建和重新打开的登记库都是 WAL、提交不等硬盘，忙等时间不变', t => {
  const { dir } = tempDir(t);
  for (let i = 0; i < 2; i++) {
    const owners = new SessionOpenOwnership({ directory: dir });
    try {
      assert.equal(pragma(owners, 'journal_mode'), 'wal');
      assert.equal(pragma(owners, 'synchronous'), 1); // 1 = NORMAL；2 = FULL（旧写法）
      assert.equal(pragma(owners, 'busy_timeout'), 1000);
    } finally { owners.close(); }
  }
});

test('另一个进程登记后马上抢不到；它被强杀后登记仍看得到，核对进程已死才放行', async t => {
  const { dir, cleanup } = tempDir(t);
  const child = spawn(process.execPath, ['-e', `
    const { SessionOpenOwnership } = require(${JSON.stringify(path.join(__dirname, '../core/session-open-ownership'))});
    const owners = new SessionOpenOwnership({ directory: ${JSON.stringify(dir)} });
    const lease = owners.claim('sess-1', ['claude:home:abc']);
    owners.bindPid(lease, process.pid);
    process.stdout.write('ready');
    setInterval(() => {}, 1000);`], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise(resolve => child.once('exit', resolve));
  cleanup(async () => { child.kill('SIGKILL'); await exited; });
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', code => reject(new Error('子进程提前退出 ' + code))); });

  const mine = new SessionOpenOwnership({ directory: dir });
  cleanup(() => mine.close());
  await mine.prefetchBirths();
  await assert.rejects(async () => retryWhenOwnershipBusy(() => mine.claim('sess-1')), { code: 'SESSION_OCCUPIED' });
  // 换个会话号、同一个原生会话，也抢不到；失败的那次不留半截登记。
  await assert.rejects(async () => retryWhenOwnershipBusy(() => mine.claim('sess-2', ['claude:home:abc'])), { code: 'SESSION_OCCUPIED' });
  assert.equal(mine.db.prepare("SELECT COUNT(*) AS n FROM open_owners WHERE session='sess-2'").get().n, 0);

  child.kill('SIGKILL');
  await exited;
  const fresh = new SessionOpenOwnership({ directory: dir });
  try {
    const row = fresh.db.prepare("SELECT * FROM open_owners WHERE key='hub:sess-1'").get();
    assert.equal(row.pid, child.pid);
    assert.equal(row.server_pid, child.pid);
    assert.equal(fresh.owner('sess-1'), null);
  } finally { fresh.close(); }
  const lease = await retryWhenOwnershipBusy(() => mine.claim('sess-1', ['claude:home:abc']));
  assert.equal(mine.owner('sess-1').nonce, lease.nonce);
  mine.release(lease);
  assert.equal(mine.owner('sess-1'), null);
});
