'use strict';

// 只追加的诊断日志按大小轮转（2026-12-03 Hub 轻量化）。
//
// 规则：写入前看一眼大小，超过上限就把当前文件改名为 <名>.1（覆盖旧的 .1），
// 再写进一个新文件。所以每份日志最多占「上限 × 2」，最近一段历史始终都在。
// 读日志的代码要看更早的记录时，用 readRotatedTail 把 .1 和当前文件拼起来读。
//
// 「谁放谁淘汰」：写日志的模块自己调用 appendRotating，不另起清理定时器。

const fs = require('fs');
const path = require('path');

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

function rotateIfLarge(file, maxBytes = DEFAULT_MAX_BYTES, fsRef = fs) {
  try {
    if (fsRef.statSync(file).size < maxBytes) return false;
    fsRef.renameSync(file, `${file}.1`);
    return true;
  } catch {
    return false; // 还没有这个文件，或别的进程刚转走
  }
}

function appendRotating(file, text, options = {}) {
  const fsRef = options.fsRef || fs;
  fsRef.mkdirSync(path.dirname(file), { recursive: true });
  rotateIfLarge(file, options.maxBytes || DEFAULT_MAX_BYTES, fsRef);
  fsRef.appendFileSync(file, text, 'utf8');
}

async function appendRotatingAsync(file, text, options = {}) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  // 异步核对大小与改名，不在主线程上做同步文件操作（审查 r1 P2-2）。
  try {
    if ((await fs.promises.stat(file)).size >= (options.maxBytes || DEFAULT_MAX_BYTES)) await fs.promises.rename(file, `${file}.1`);
  } catch { /* 还没有这个文件，或别的进程刚转走 */ }
  await fs.promises.appendFile(file, text, 'utf8');
}

function readTailBytes(file, maxBytes) {
  let fd = null;
  try {
    const size = fs.statSync(file).size;
    if (size <= 0) return '';
    const length = Math.min(maxBytes, size);
    const buffer = Buffer.alloc(length);
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buffer, 0, length, size - length);
    let text = buffer.toString('utf8');
    if (length < size) text = text.slice(text.indexOf('\n') + 1); // 丢掉被截断的半行
    return text;
  } catch {
    return '';
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

// 读最近 maxBytes 字节：当前文件不够时，从 .1 的尾部补齐。按时间先后返回文本。
function readRotatedTail(file, maxBytes) {
  const current = readTailBytes(file, maxBytes);
  const used = Buffer.byteLength(current, 'utf8');
  if (used >= maxBytes) return current;
  const older = readTailBytes(`${file}.1`, maxBytes - used);
  if (!older) return current;
  return older.endsWith('\n') || !current ? older + current : `${older}\n${current}`;
}

// 进程生命周期日志按 PID 一个文件（process-lifecycle-<pid>.jsonl / .heartbeat.json），
// 进程退出后永远留着：现网 322 对、读心跳一次 31 ms。只淘汰心跳早于 maxAgeMs、且 PID 已不在的那一对。
function pruneStaleLifecycleFiles(diagnosticsDir, options = {}) {
  const fsRef = options.fsRef || fs;
  const now = options.now ? options.now() : Date.now();
  const maxAgeMs = options.maxAgeMs || 14 * 24 * 60 * 60 * 1000;
  const isAlive = options.isAlive || ((pid) => {
    try { process.kill(pid, 0); return true; } catch (error) { return !!error && error.code === 'EPERM'; }
  });
  const selfPid = options.selfPid || process.pid;
  let entries;
  try { entries = fsRef.readdirSync(diagnosticsDir); } catch { return { removed: 0 }; }
  let removed = 0;
  for (const entry of entries) {
    const match = /^process-lifecycle-(\d+)\.heartbeat\.json$/.exec(entry);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === selfPid) continue;
    const heartbeat = path.join(diagnosticsDir, entry);
    let mtime;
    try { mtime = fsRef.statSync(heartbeat).mtimeMs; } catch { continue; }
    if (now - mtime < maxAgeMs || isAlive(pid)) continue;
    for (const file of [heartbeat, path.join(diagnosticsDir, `process-lifecycle-${pid}.jsonl`)]) {
      try { fsRef.unlinkSync(file); removed += 1; } catch { /* 已不在 */ }
    }
  }
  return { removed };
}

module.exports = {
  DEFAULT_MAX_BYTES,
  appendRotating,
  appendRotatingAsync,
  pruneStaleLifecycleFiles,
  readRotatedTail,
  rotateIfLarge,
};
