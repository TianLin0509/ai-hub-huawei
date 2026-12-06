'use strict';
// w3 登录资料的跨进程锁 v2（2026-12-06，按设计审 Codex ①、Antigravity P0-4 重做）：
// HUB-H 主进程与会议室组件（Python，engine.py 按同一协议实现）共用同一份 Edge 资料，同一时刻只许一方打开。
//   - 锁文件 <数据目录>/w3-login/profile.lock，内容 {owner, token, pid, since}，用「不存在才创建」抢；
//   - 续租只改文件修改时间（utimes），不重写内容，没有半写；持有者每 30 秒续一次（Python 用守护线程）；
//   - 修改时间超过 90 秒才算可能残留；此时还要确认资料里 Edge 自己的 lockfile 没被系统占用（占用 = 有浏览器活着，
//     哪怕持锁方的时钟、心跳出了问题，比如休眠唤醒），才允许接管；
//   - 接管与释放都在一把极短的守卫锁 profile.lock.guard（同样「不存在才创建」）里做：拿到守卫后重读锁文件，
//     确认还是当初判定过期的那一份（token 相同、仍超时、浏览器仍没占用）才删掉并新建（复审 Codex ①：两方先后判定同一旧锁过期时，
//     后一方不会再把前一方刚建的新锁当旧锁接管）；守卫只持有几毫秒，超过 15 秒还在视为持有方崩溃、可清掉；
//   - 读不到修改时间（被占用、权限）一律当「刚续过」，不接管（复审 Antigravity V2-P0-2）；
//   - 释放先核对 token 是自己的才删；调用方须在确认浏览器进程已退出之后再释放。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BEAT_MS = 30000;
const STALE_MS = 90000;
const delay = ms => new Promise(r => { const t = setTimeout(r, ms); t.unref?.(); });

function readLock(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
// 读不到返回 null（调用方当作「刚续过」）；文件不存在返回 -1。
function mtimeOf(file) {
  try { return fs.statSync(file).mtimeMs; } catch (e) { return e.code === 'ENOENT' ? -1 : null; }
}
const GUARD_STALE_MS = 15000;
// 守卫锁：拿到返回释放函数，拿不到返回 null（不等待，由外层轮询）。
function takeGuard(file, now) {
  const guard = file + '.guard';
  try {
    const fd = fs.openSync(guard, 'wx');
    try { fs.writeSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
    return () => { try { fs.rmSync(guard, { force: true }); } catch { /* 15 秒后可被清 */ } };
  } catch {
    const m = mtimeOf(guard);
    if (m !== null && m >= 0 && now() - m > GUARD_STALE_MS) { try { fs.rmSync(guard, { force: true }); } catch { /* 下次 */ } }
    return null;
  }
}

function tryCreate(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let fd;
  try { fd = fs.openSync(file, 'wx'); } catch (e) { if (e.code === 'EEXIST' || e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES') return false; throw e; }
  try { fs.writeSync(fd, JSON.stringify(body)); } finally { fs.closeSync(fd); }
  return true;
}

// 资料里的 Edge 单实例锁是否被系统占用（有 Edge 正在用这份资料）。默认实现：尝试以追加方式打开 lockfile，
// 打不开（EBUSY/EPERM/EACCES）即占用；文件不存在视为没人用。可注入便于测试。
function defaultBrowserHolds(profileDir) {
  if (!profileDir) return false;
  const f = path.join(profileDir, 'lockfile');
  try { const fd = fs.openSync(f, 'r+'); fs.closeSync(fd); return false; } catch (e) { return e.code !== 'ENOENT'; }
}

// 抢锁：拿到返回 { token, release() }；waitMs 内拿不到抛 code=W3_PROFILE_BUSY（holder 为持有方名字）。
async function acquireProfileLock(file, { owner = 'hub', waitMs = 60000, pollMs = 500, now = Date.now, staleMs = STALE_MS, beatMs = BEAT_MS,
  signal = null, profileDir = '', browserHolds = defaultBrowserHolds } = {}) {
  const token = crypto.randomBytes(12).toString('hex');
  const body = () => ({ owner, token, pid: process.pid, since: now() });
  const until = now() + waitMs;
  for (;;) {
    if (signal?.aborted) throw Object.assign(new Error('已取消'), { code: 'ABORT_ERR' });
    if (tryCreate(file, body())) break;
    const seen = readLock(file), m = mtimeOf(file);
    if (m !== null && m >= 0 && now() - m > staleMs && !browserHolds(profileDir)) {
      const unguard = takeGuard(file, now);
      if (unguard) {
        let ok = false;
        try {
          const cur = readLock(file), m2 = mtimeOf(file);
          const same = m2 === -1 || (m2 !== null && now() - m2 > staleMs && (cur?.token || '') === (seen?.token || '') && !browserHolds(profileDir));
          if (same) { if (m2 !== -1) fs.rmSync(file, { force: true }); ok = tryCreate(file, body()); }
        } catch { ok = false; } finally { unguard(); }
        if (ok) break;
      }
    }
    if (now() >= until) {
      const cur = readLock(file);
      throw Object.assign(new Error('登录资料正被占用'), { code: 'W3_PROFILE_BUSY', holder: cur ? String(cur.owner || '') : '' });
    }
    await delay(pollMs);
  }
  let released = false;
  const mine = () => { const c = readLock(file); return !!c && c.token === token; };
  const timer = setInterval(() => {
    if (released) return;
    try { if (mine()) { const t = new Date(now()); fs.utimesSync(file, t, t); } } catch { /* 下次再续 */ }
  }, beatMs);
  timer.unref?.();
  return {
    owner, token,
    held: () => !released && mine(),
    release() {
      if (released) return;
      released = true;
      clearInterval(timer);
      // 守卫内同时核对和删除，避免误删接管方刚建立的锁。
      const remove = retries => {
        const unguard = takeGuard(file, now);
        if (unguard) {
          try { if (mine()) fs.rmSync(file, { force: true }); } catch { /* 残留可在过期后接管 */ } finally { unguard(); }
        } else if (retries > 0 && mine()) {
          const retry = setTimeout(() => remove(retries - 1), 40);
          retry.unref?.();
        }
      };
      remove(5);
    },
  };
}

// 清掉接管留下的 stale 文件（启动时调用一次）。
function sweepStaleLocks(file) {
  const dir = path.dirname(file), base = path.basename(file) + '.stale.';
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) if (n.startsWith(base)) { try { fs.rmSync(path.join(dir, n), { force: true }); } catch { /* 下次 */ } }
}

module.exports = { GUARD_STALE_MS, acquireProfileLock, readLock, sweepStaleLocks, defaultBrowserHolds, BEAT_MS, STALE_MS };
