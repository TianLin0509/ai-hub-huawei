'use strict';

const fs = require('fs');
const { acquireLock, acquireLockAsync, releaseLock, releaseLockAsync } = require('./file-lock');
const { titleRevision } = require('./title-metadata');
const { parseRecord, setAsideCorrupt } = require('./safe-read');

// Only versioned titles join this lock. Keep the final disk comparison and
// replacement together: a prepared payload can be stale by the time it writes.
// 2026-12-30：盘上那份内容坏了（断电留下的空文件、半截 JSON）就没有更新的名字可保护，另存后放行这次写入，
// 不然它永远盖不掉。schemaVersion：本程序认得的最高记录版本，盘上是更高版本写的就不覆盖。
function keepOnDisk(text, revision, schemaVersion) {
  const disk = parseRecord(text);
  return titleRevision(disk) > revision || (Number.isFinite(schemaVersion) && disk.schemaVersion > schemaVersion);
}
function corruptOrThrow(file, error) {
  if (error.code === 'ENOENT') return false;
  if (error instanceof SyntaxError) { setAsideCorrupt(file); return false; }
  throw error;
}
function newerTitleOnDisk(file, revision, schemaVersion) {
  try { return keepOnDisk(fs.readFileSync(file, 'utf8'), revision, schemaVersion); }
  catch (error) { return corruptOrThrow(file, error); }
}
// 异步保存路径用：读盘不占主线程（会话很多、保存很频繁时，同步读会让界面一阵阵卡住）。
async function newerTitleOnDiskAsync(file, revision, schemaVersion) {
  try { return keepOnDisk(await fs.promises.readFile(file, 'utf8'), revision, schemaVersion); }
  catch (error) { return corruptOrThrow(file, error); }
}
function createTitleLockReaper() {
  // Birth lookup may spawn PowerShell. Reuse this acquisition's identity
  // verdict, but still check liveness on every retry so exited owners recover.
  const identities = new Map();
  return owner => {
    if (!Number.isInteger(owner?.pid) || owner.pid <= 0) return false;
    try { process.kill(owner.pid, 0); }
    catch (error) { return error.code === 'ESRCH'; }
    if (!Number.isFinite(owner.mtime) || owner.mtime <= 0) return false;
    const key = owner.pid + ':' + owner.mtime;
    if (!identities.has(key)) {
      try { identities.set(key, !require('./owned-process').matches(owner.pid, owner.mtime)); }
      catch (error) {
        // 身份还在后台核对（同步核对只读缓存）：这一次不收，也不记住结论，异步加锁的下一轮重试就能拿到结果。
        if (error?.code === 'BIRTH_PENDING') return false;
        identities.set(key, false); // Unknown birth is not proof to steal.
      }
    }
    return identities.get(key);
  };
}

// 本进程的异步写此刻正拿着的锁（锁路径 → 拿着的个数）。退出落盘时（ownAsyncOk）若锁正被本进程一个已作废的异步写拿着，
// 不必等它：那个写不会再发布，或发布后会补写回退出快照（core/session-store.js 的代次）。别的进程拿着的锁照旧等。
const heldByOwnAsync = new Map();
function withTitleBackupWrite(file, revision, write, { ownAsyncOk = false, schemaVersion } = {}) {
  if (!Number.isFinite(revision)) return write();
  const lock = file + '.title.lock', fd = acquireLock(lock, { canReap: createTitleLockReaper() });
  if (fd == null) {
    if (ownAsyncOk && heldByOwnAsync.get(lock) > 0) return newerTitleOnDisk(file, revision, schemaVersion) ? false : write();
    throw new Error('标题备份锁被占用，名称未保存，请重试');
  }
  try { return newerTitleOnDisk(file, revision, schemaVersion) ? false : write(); }
  finally { releaseLock(fd, lock); }
}
async function withTitleBackupWriteAsync(file, revision, write, { schemaVersion } = {}) {
  if (!Number.isFinite(revision)) return write();
  const lock = file + '.title.lock', handle = await acquireLockAsync(lock, { retries: 1200, canReap: createTitleLockReaper() });
  if (!handle) throw new Error('标题备份锁被占用，名称未保存，请重试');
  heldByOwnAsync.set(lock, (heldByOwnAsync.get(lock) || 0) + 1);
  try { return (await newerTitleOnDiskAsync(file, revision, schemaVersion)) ? false : await write(); }
  finally {
    const n = (heldByOwnAsync.get(lock) || 1) - 1;
    if (n > 0) heldByOwnAsync.set(lock, n); else heldByOwnAsync.delete(lock);
    await releaseLockAsync(handle, lock);
  }
}
module.exports = { withTitleBackupWrite, withTitleBackupWriteAsync };
