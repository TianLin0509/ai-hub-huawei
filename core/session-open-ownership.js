'use strict';

// One local Hub owns an open session. No subscribers, heartbeat or handoff.
// The database is shared by Hub instances using the same session library.
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { getHubDataDir } = require('./data-dir');

const IOERR_RETRY_DELAYS_MS = [20, 40, 80, 120, 200];

function quarantineDatabaseFiles(filename, error) {
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15);
  let moved = false;
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(filename + suffix)) {
        fs.renameSync(filename + suffix, `${filename}${suffix}.corrupt-${stamp}`);
        moved = true;
      }
    }
  } catch { throw error; }
  return moved;
}

function openOwnershipDatabase(filename) {
  // Concurrent first opens can return SQLITE_BUSY immediately while changing
  // journal mode, even with busy_timeout set. Retry only this idempotent setup;
  // ownership transactions must still fail normally when their lock is busy.
  let deadline;
  let quarantined = false;
  let ioRetries = 0;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    let db;
    try {
      db = new DatabaseSync(filename);
      // Fail setup locks promptly so a losing opener releases its connection;
      // waiting here can prevent the winning opener from completing setup.
      db.exec('PRAGMA busy_timeout=0');
      db.exec('PRAGMA journal_mode=WAL');
      db.exec('BEGIN IMMEDIATE');
      db.exec('CREATE TABLE IF NOT EXISTS open_owners (key TEXT PRIMARY KEY, session TEXT NOT NULL, pid INTEGER NOT NULL, version TEXT, nonce TEXT NOT NULL, server_pid INTEGER, observed_at INTEGER)');
      if (!db.prepare('PRAGMA table_info(open_owners)').all().some(c=>c.name==='observed_at')) db.exec('ALTER TABLE open_owners ADD COLUMN observed_at INTEGER');
      db.exec('COMMIT');
      // 登记只对活着的进程有意义：断电或系统崩溃后进程都没了，最后几条丢了或回到旧值不会让两个 Hub 同时拿到同一会话。
      // 已知限制：断电恰好丢掉一次释放、旧进程号又被别的进程占用时，只按进程号判断的入口（改名、删除等）会误报占用；打开会话会再核对启动时间。
      // 所以提交不等硬盘；进程被强杀时内容仍在系统缓存里，别的 Hub 照样看得到，互斥不变。WAL 下这一档断电也不会损坏库文件。
      // 默认的 FULL 每登记、绑定、释放一次就强制落盘，慢盘上打开有休眠成员的群、建会话会卡主进程。
      db.exec('PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=1000');
      return db;
    }
    catch (error) {
      // Close also rolls back incomplete setup and releases the old journal
      // mode's locks before another initializer can finish switching to WAL.
      try { db?.close(); } catch (closeError) { error.closeError = closeError; throw error; }
      const baseCode = error?.code === 'ERR_SQLITE_ERROR' && Number.isFinite(Number(error.errcode)) ? (Number(error.errcode) & 255) : -1;
      // 库文件损坏（CORRUPT 11 / NOTADB 26）：协调库只存「哪个 Hub 打开了哪个会话」，随时可重建。
      // 改名隔离后重来一次，避免启动时直接抛出、双击没反应。
      if (!quarantined && (baseCode === 11 || baseCode === 26)) {
        quarantined = true;
        quarantineDatabaseFiles(filename, error);
        continue;
      }
      // 强杀重启后偶发 SQLITE_IOERR（errcode & 255 === 10）：先做有限次短退避重试（共用 deadline 上限），
      // 仍失败且未隔离过时隔离旧库（含 -wal / -shm）重建一次；若仍失败照常抛出，不吞真正不可写错误。
      if (baseCode === 10) {
        deadline ??= performance.now() + 3000;
        const remaining = deadline - performance.now();
        if (!quarantined && ioRetries < IOERR_RETRY_DELAYS_MS.length && remaining > 0) {
          const delay = Math.min(IOERR_RETRY_DELAYS_MS[ioRetries++], Math.ceil(remaining));
          if (delay > 0) Atomics.wait(pause, 0, 0, delay);
          continue;
        }
        if (!quarantined) {
          quarantined = true;
          if (quarantineDatabaseFiles(filename, error)) continue;
        }
        throw error;
      }
      if (baseCode !== 5) throw error;
      // 1 秒在机器满载时不够：32 路并发压测里 11/32 次初始化报 database is locked
      // （2026-09-26，合并闸门也因此失败过）。每次尝试都立即失败并释放连接，放宽窗口不会造成
      // 互等；正常情况下几毫秒内就会完成。
      deadline ??= performance.now() + 3000;
      if (performance.now() >= deadline) throw error;
      Atomics.wait(pause, 0, 0, 10);
    }
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; if (error.code === 'EPERM') return true; throw error; }
}
function occupied(owner) {
  const message = `此会话已在 AI HUB（PID ${owner.pid}${owner.version ? '，v' + owner.version : ''}）打开，请去该 AI HUB 操作。关闭原会话或退出原 Hub 后，可在这里恢复。`;
  return Object.assign(new Error(message), { code:'SESSION_OCCUPIED', owner });
}
class SessionOpenOwnership {
  constructor({directory = getHubDataDir(), pid = process.pid, version = require('../package.json').version, isAlive = alive} = {}) {
    fs.mkdirSync(directory, {recursive:true});
    this.db = openOwnershipDatabase(path.join(directory, 'session-open-owners.sqlite'));
    this.pid = pid; this.version = version; this.isAlive = isAlive;
  }
  live(row, verify = false) {
    if(!row)return false;
    const check = verify && this.isAlive === alive ? pid=>require('./owned-process').matches(pid,row.observed_at) : this.isAlive;
    return check(row.pid) || check(row.server_pid);
  }
  // 把登记表里别的进程（另一个 Hub、会话的服务进程）的启动时间在后台查好，之后 owner(…, true) / 登记时的同步核对
  // 直接命中缓存，主线程不同步等 powershell（2026-12-04）。表很小；只查还活着、不是本进程的 PID。查不到也不抛。
  async prefetchBirths() {
    let rows = [];
    try { rows = this.db.prepare('SELECT pid, server_pid FROM open_owners').all(); } catch { return; }
    const pids = [];
    for (const row of rows) for (const pid of [row.pid, row.server_pid]) if (Number.isInteger(pid) && pid > 0 && pid !== this.pid) pids.push(pid);
    if (pids.length) await require('./owned-process').prefetch(pids);
  }
  // 有没有要核对进程启动时间的占用行：登记行里的进程（或其服务进程）按 PID 还活着，且不是本 Hub 自己的纯预约。只读表、不查启动时间。
  needsBirthCheck(sessionId) {
    const row = this.db.prepare('SELECT * FROM open_owners WHERE key=?').get('hub:' + sessionId);
    if (!row || (row.pid === this.pid && row.server_pid == null)) return false;
    try { return !!(this.isAlive(row.pid) || this.isAlive(row.server_pid)); } catch { return true; }
  }
  owner(sessionId, verify = false) {
    const row = this.db.prepare('SELECT * FROM open_owners WHERE key=?').get('hub:' + sessionId);
    return this.live(row,verify) ? row : null;
  }
  claim(sessionId, keys = []) {
    if(typeof sessionId!=='string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(sessionId))throw Error('会话 ID 无效');
    const lease = {sessionId, nonce:randomUUID()};
    this.add(lease, ['hub:' + sessionId, ...keys]);
    return lease;
  }
  add(lease, keys) {
    const pending=[...new Set(keys)].filter(key=>!lease.keys?.has(key));
    if(!pending.length)return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Native identity can arrive after the Hub card already bound its writer.
      // Copy the existing PID observation: bindPid's unchanged-PID fast path
      // will not revisit this new alias, and a fresh timestamp could mask reuse.
      const bound = this.db.prepare('SELECT server_pid, observed_at FROM open_owners WHERE nonce=? AND server_pid IS NOT NULL LIMIT 1').get(lease.nonce);
      for (const key of pending) {
        const old = this.db.prepare('SELECT * FROM open_owners WHERE key=?').get(key);
        if (old?.nonce === lease.nonce) continue;
        if (this.live(old,true)) throw occupied(old);
        this.db.prepare('INSERT OR REPLACE INTO open_owners VALUES (?,?,?,?,?,?,?)').run(key, lease.sessionId, this.pid, this.version, lease.nonce,
          bound?.server_pid ?? null, bound?.observed_at ?? Date.now());
      }
      this.db.exec('COMMIT');
      lease.keys ||= new Set();for(const key of pending)lease.keys.add(key);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  bindPid(lease, pid) {
    if (Number.isInteger(pid) && pid > 0 && lease.serverPid!==pid) {
      this.db.prepare('UPDATE open_owners SET server_pid=?, observed_at=? WHERE nonce=?').run(pid, Date.now(), lease.nonce);
      lease.serverPid=pid;
    }
  }
  // 打开租约本身（Hub 进程号）不变，同一 Hub 内照旧占着这个会话。
  clearPid(lease) {
    if (!lease || lease.serverPid == null) return;
    this.db.prepare('UPDATE open_owners SET server_pid=NULL, observed_at=? WHERE nonce=?').run(Date.now(), lease.nonce);
    lease.serverPid = null;
  }
  editClosed(sessionId, edit) {
    return this.editSessions([sessionId], edit);
  }
  editSessions(sessionIds, edit, { allowOwn = false } = {}) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const sessionId of sessionIds) {
        const owner=this.owner(sessionId);
        if(owner && !(allowOwn && owner.pid === this.pid))throw occupied(owner);
      }
      const result=edit();
      this.db.exec('COMMIT');return result;
    } catch(error) {this.db.exec('ROLLBACK');throw error;}
  }
  release(lease) { if (lease) this.db.prepare('DELETE FROM open_owners WHERE nonce=?').run(lease.nonce); }
  close() { this.db.close(); }
}
function nativeKeys(kind, opts, env = process.env) {
  const home = value => path.resolve(value).toLowerCase();
  const os = require('os');
  const keys = [];
  if (opts.codexSid && !opts.codexForkSid) keys.push('codex:' + home(opts.codexHistoryHome || (opts.codexSessionsRoot && path.dirname(opts.codexSessionsRoot)) || env.CODEX_HOME || path.join(os.homedir(), '.codex')) + ':' + opts.codexSid);
  if (opts.resumeCCSessionId && !opts.forkCCSessionId) keys.push('claude:' + home(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')) + ':' + opts.resumeCCSessionId);
  for (const field of ['acpSid','kimiSid','geminiChatId']) if (opts[field]) keys.push(kind.replace(/-resume$/, '') + ':' + field + ':' + opts[field]);
  return keys;
}
// 协调库被另一个 Hub 进程占着写锁（SQLITE_BUSY，errcode 5）。2026-11-22 傍晚升级后旧 Hub 没退出，
// 新旧两个 Hub 共用这一个库约 7 小时，新建会话 10 次报 ERR_SQLITE_ERROR（每次约 1.2 秒 = 1 秒忙等 + 检查）。
function isOwnershipBusy(error) {
  return error?.code === 'ERR_SQLITE_ERROR' && (Number(error.errcode) & 255) === 5;
}
// 登记打开会话时库忙：主线程上不能长时间同步等锁，改成异步隔一会儿再试（共约 2 秒），仍忙再报一句人话。
// 只重试同步抛出的那一下（会话登记是建会话的第一步，之前没有任何副作用）。
const BUSY_RETRY_DELAYS_MS = [200, 600, 1200];
// 进程身份核对中（core/owned-process.js：同步核对只读缓存，没缓存时后台查、这一次抛 BIRTH_PENDING）：等后台查完再试，
// 最多 2 次；仍核对不了再报一句人话。新建、分支、回退、群聊成员、唤醒的登记都经这里（审查 P1-4）。
const BIRTH_RETRIES = 2;
function retryWhenOwnershipBusy(run, { delays = BUSY_RETRY_DELAYS_MS, wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  settleBirths = () => require('./owned-process').settle() } = {}) {
  let birthTries = 0;
  const attempt = index => {
    try { return run(); }
    catch (error) {
      if (error?.code === 'BIRTH_PENDING') {
        if (birthTries >= BIRTH_RETRIES) throw Object.assign(new Error('正在核对会话占用进程的身份，请稍后重试'), { code: 'BIRTH_PENDING', cause: error.message });
        birthTries += 1;
        return Promise.resolve(settleBirths()).catch(() => {}).then(() => attempt(index));
      }
      if (!isOwnershipBusy(error)) throw error;
      if (index >= delays.length) {
        throw Object.assign(new Error('会话登记库正被另一个 AI HUB 进程占用，稍后再试；若刚升级过，请确认旧版 Hub 已退出'),
          { code: 'SESSION_OPEN_BUSY', errcode: error.errcode, cause: error.message });
      }
      return wait(delays[index]).then(() => attempt(index + 1));
    }
  };
  return attempt(0);
}
module.exports = {SessionOpenOwnership, nativeKeys, occupied, alive, isOwnershipBusy, retryWhenOwnershipBusy, BUSY_RETRY_DELAYS_MS};
