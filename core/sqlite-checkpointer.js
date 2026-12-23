'use strict';
// 会话记录库（SQLite WAL）的日志整理时机（2026-12-23）。
// SQLite 默认日志攒到约 4 MB 就在提交时把内容搬回主库，日志和主库各强制落盘一次；流式输出时正好卡住界面，慢盘上一次几百毫秒到几秒。
// 这里改成停笔后再搬：攒过 IDLE_BYTES，且所有会话库都停写 IDLE_MS，才由写库的这一个连接自己搬；几个库都到点时隔开做。
// 一直停不下来时，日志到 MAX_PAGES 仍由 SQLite 在提交时搬，不会无限涨。
// 只能用写库的这个连接，不要另开连接或线程来整理：Electron 41 自带 SQLite 3.51.2，3.7.0–3.51.2 在两个连接同时
// 写和整理时可能损坏库（sqlite.org/wal.html 第 11 节 WAL-Reset Bug，3.51.3 修复）。
// AI_HUB_SQLITE_IDLE_CHECKPOINT=0 退回 SQLite 默认做法。
const IDLE_BYTES = 4 * 1024 * 1024;
const IDLE_MS = 10_000;
const GAP_MS = 1000;
const MAX_PAGES = 4096; // 16 MB
const COMMIT_OVERHEAD = 16 * 1024;

let lastWrite = 0, lastRun = 0;

// 每个库连接一个。wrote(字节估计) 在每次提交后调用，close() 在关库前调用（关库时 SQLite 自己会把剩下的搬完）。
function trackCheckpoints(db, file, { idleBytes = IDLE_BYTES, idleMs = IDLE_MS, gapMs = GAP_MS } = {}) {
  if (file === ':memory:' || process.env.AI_HUB_SQLITE_IDLE_CHECKPOINT === '0') return { wrote() {}, close() {} };
  db.exec('PRAGMA wal_autocheckpoint=' + MAX_PAGES);
  let bytes = 0, timer = null;
  const arm = ms => { timer = setTimeout(fire, ms); timer.unref?.(); };
  function fire() {
    const now = performance.now(), wait = Math.max(lastWrite + idleMs, lastRun + gapMs) - now;
    if (wait > 0) return arm(wait);
    timer = null;
    // 整理失败不影响已存内容：留在日志里，下次写入后或关库时再搬。
    try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); bytes = 0; }
    catch (error) { console.warn('[sqlite] 会话记录日志整理失败，稍后再试：', error.message); }
    lastRun = performance.now();
  }
  return {
    wrote(size) {
      lastWrite = performance.now();
      bytes += size + COMMIT_OVERHEAD;
      if (bytes >= idleBytes && !timer) arm(idleMs);
    },
    close() { clearTimeout(timer); timer = null; },
  };
}
module.exports = { trackCheckpoints, IDLE_BYTES, IDLE_MS, MAX_PAGES };
