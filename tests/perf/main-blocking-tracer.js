'use strict';
// 主进程阻塞记录器（只给压测用，产品不加载）：记下主线程上每次同步读写、强制落盘、写库、同步起子进程的耗时和调用位置，
// 并可按需加延迟，模拟数据目录在机械盘上。用 NODE_OPTIONS=--require 预加载，只在 Electron 主进程生效。
//   HUB_BLOCKTRACE_OUT=<文件>        结果 JSON（每 2 秒刷新一次）
//   HUB_BLOCKTRACE_FSYNC_MS=<毫秒>   每次强制落盘多等多久（fsync、FULL 提交；回滚日志模式按 3 次算）
//   HUB_BLOCKTRACE_READ_MS=<毫秒>    数据目录里每个文件第一次同步读多等多久（机械盘寻道，之后按已进系统缓存算）
//   HUB_BLOCKTRACE_DIR=<目录>        只对这个目录加延迟
if (process.type === 'browser' && process.env.HUB_BLOCKTRACE_OUT && !globalThis.__hubBlockTrace) {
  const fs = require('node:fs');
  const path = require('node:path');
  const childProcess = require('node:child_process');
  const { DatabaseSync, StatementSync } = require('node:sqlite');
  const out = process.env.HUB_BLOCKTRACE_OUT;
  const fsyncMs = Number(process.env.HUB_BLOCKTRACE_FSYNC_MS) || 0;
  const readMs = Number(process.env.HUB_BLOCKTRACE_READ_MS) || 0;
  const slowDir = path.resolve(process.env.HUB_BLOCKTRACE_DIR || process.env.CLAUDE_HUB_DATA_DIR || '.').toLowerCase();
  const root = path.resolve(__dirname, '..', '..').toLowerCase();
  const writeFile = fs.promises.writeFile.bind(fs.promises), rename = fs.promises.rename.bind(fs.promises);
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const pause = ms => { if (ms > 0) Atomics.wait(cell, 0, 0, ms); };
  const now = () => performance.now();
  const origin = Date.now() - now();
  const sites = new Map(), events = [], stalls = [], counts = {}, seen = new Set();
  let depth = 0, fsyncs = 0, checkpoints = 0;
  const slowPath = file => { try { return path.resolve(String(file)).toLowerCase().startsWith(slowDir); } catch { return false; } };
  // 调用位置取仓库里最近的两帧，不含本文件。
  function site() {
    const limit = Error.stackTraceLimit; Error.stackTraceLimit = 30;
    const stack = new Error().stack; Error.stackTraceLimit = limit;
    const frames = [];
    for (const line of stack.split('\n').slice(1)) {
      const m = line.match(/(?:at (.*?) \()?((?:[A-Za-z]:|file:)[^()]*?):(\d+):\d+\)?$/);
      if (!m || m[2] === __filename || !m[2].toLowerCase().includes(root) || m[2].includes('node_modules')) continue;
      frames.push(m[2].slice(m[2].toLowerCase().indexOf(root) + root.length + 1).replace(/\\/g, '/') + ':' + m[3] + (m[1] ? ' ' + m[1] : ''));
      if (frames.length === 3) break;
    }
    return frames.join(' < ') || '(外部)';
  }
  function record(op, target, start, bytes, forced) {
    const ms = now() - start;
    const total = counts[op] ||= { n: 0, ms: 0, bytes: 0 };
    total.n++; total.ms += ms; total.bytes += bytes || 0;
    // 小操作只计数；慢的、强制落盘的、每 25 次抽一次的记调用位置。
    const sampled = total.n % 25 === 0;
    if (ms < 1 && !forced && !sampled) return;
    const where = site(), key = op + ' @ ' + where;
    const row = sites.get(key) || { op, where, n: 0, ms: 0, max: 0, bytes: 0, sampled: 0, sample: '' };
    row.n++; row.ms += ms; row.max = Math.max(row.max, ms); row.bytes += bytes || 0; if (sampled && ms < 1 && !forced) row.sampled++;
    row.sample ||= path.basename(String(target || '')).slice(0, 60);
    sites.set(key, row);
    if (ms >= 5 && events.length < 20000) events.push([Math.round(origin + start), Math.round(ms * 10) / 10, op, where.split(' < ')[0]]);
  }
  function wrap(object, name, { delay = () => 0, bytes = () => 0, target = args => args[0], forced = false } = {}) {
    const native = object[name];
    if (typeof native !== 'function') return;
    object[name] = function traced(...args) {
      if (depth) return native.apply(this, args);
      depth++; const start = now();
      let result;
      try { result = native.apply(this, args); pause(delay(args)); return result; }
      finally { depth--; record(name, target(args), start, bytes(args, result), forced); }
    };
    Object.assign(object[name], native);
  }
  const size = value => typeof value === 'string' || Buffer.isBuffer(value) ? value.length : 0;
  const firstRead = args => { if (!readMs || typeof args[0] !== 'string' || !slowPath(args[0]) || seen.has(args[0])) return 0; seen.add(args[0]); return readMs; };
  for (const name of ['readFileSync', 'openSync']) wrap(fs, name, { delay: firstRead, bytes: (args, result) => size(result) });
  for (const name of ['statSync', 'lstatSync', 'existsSync', 'readdirSync', 'mkdirSync', 'unlinkSync', 'rmSync', 'copyFileSync', 'realpathSync', 'readSync', 'accessSync']) wrap(fs, name);
  for (const name of ['writeFileSync', 'appendFileSync', 'writeSync']) wrap(fs, name, { bytes: args => size(args[1]) });
  wrap(fs, 'renameSync', { target: args => args[1] });
  wrap(fs, 'fsyncSync', { forced: true, delay: () => { fsyncs++; return fsyncMs; } });
  for (const name of ['spawnSync', 'execFileSync', 'execSync']) wrap(childProcess, name, { forced: true });
  for (const name of ['spawn', 'execFile', 'exec', 'fork']) wrap(childProcess, name);

  // 写库：事务外的单条写语句和 COMMIT 都会落盘；FULL 才等硬盘，回滚日志模式每次提交约 3 次。
  const modes = new WeakMap(), owners = new WeakMap();
  const nativeExec = DatabaseSync.prototype.exec, nativePrepare = DatabaseSync.prototype.prepare;
  const nativeGet = StatementSync.prototype.get;
  // 日志索引头：总页数在 16 字节处，已搬回主库的页数在 96 字节处。提交前后对比，认出主线程自己做的检查点（日志、库各落盘一次）和日志从头重用（一次）。
  const nativeRead = fs.readSync, nativeOpen = fs.openSync, nativeClose = fs.closeSync;
  function walIndex(db) {
    let fd;
    try { fd = nativeOpen(db.location() + '-shm', 'r'); const head = Buffer.alloc(100); nativeRead(fd, head, 0, 100, 0); return { frames: head.readUInt32LE(16), done: head.readUInt32LE(96) }; }
    catch { return null; } finally { if (fd !== undefined) nativeClose(fd); }
  }
  function walFlushes(before, after) {
    if (!before || !after) return 0;
    const restarted = after.frames < before.frames, own = after.done > (restarted ? 0 : before.done);
    if (own) checkpoints++;
    return (own ? 2 : 0) + (restarted ? 1 : 0);
  }
  function flushes(db, before) {
    let mode = modes.get(db);
    if (!mode) {
      const read = sql => Object.values(nativeGet.call(nativePrepare.call(db, sql)) || {})[0];
      try { mode = { sync: Number(read('PRAGMA synchronous')), wal: String(read('PRAGMA journal_mode')) === 'wal', slow: slowPath(db.location()) }; } catch { return 0; }
      modes.set(db, mode);
    }
    const n = mode.wal ? (mode.sync >= 2 ? 1 : 0) : mode.sync >= 2 ? 3 : mode.sync === 1 ? 2 : 0;
    const total = n + (mode.wal ? walFlushes(before, walIndex(db)) : 0);
    fsyncs += total;
    return mode.slow ? total * fsyncMs : 0;
  }
  const file = db => { try { return db.location(); } catch { return ''; } };
  DatabaseSync.prototype.exec = function exec(sql) {
    if (depth) return nativeExec.call(this, sql);
    depth++; const start = now(), commit = /\b(COMMIT|END)\b/i.test(sql) && this.isTransaction;
    const before = commit ? walIndex(this) : null;
    try { const result = nativeExec.call(this, sql); if (/PRAGMA[^;]*(synchronous|journal_mode)\s*=/i.test(sql)) modes.delete(this); if (commit) pause(flushes(this, before)); return result; }
    finally { depth--; record(commit ? 'sqlite 提交' : 'sqlite exec', file(this), start, 0, commit); }
  };
  DatabaseSync.prototype.prepare = function prepare(sql, ...rest) {
    const statement = nativePrepare.call(this, sql, ...rest); owners.set(statement, { db: this, sql }); return statement;
  };
  for (const name of ['run', 'get', 'all']) {
    const native = StatementSync.prototype[name];
    StatementSync.prototype[name] = function traced(...args) {
      if (depth) return native.apply(this, args);
      depth++; const start = now(), owner = owners.get(this), auto = name === 'run' && owner && !owner.db.isTransaction;
      const before = auto ? walIndex(owner.db) : null;
      try { const result = native.apply(this, args); if (auto && result.changes) pause(flushes(owner.db, before)); return result; }
      finally { depth--; record(auto ? 'sqlite 单条写' : 'sqlite ' + name, owner ? file(owner.db) : '', start, 0, auto); }
    };
  }

  // 事件循环停顿：20 毫秒打一次点，晚到超过 50 毫秒的记下来，看停顿期间有哪些同步操作，剩下的算纯计算。
  // HUB_BLOCKTRACE_PROFILE=1：停顿超过 400 毫秒时，记下那一段花在哪些函数上（采样有开销，只用来定位，不拿来做对照）。
  const profiles = [];
  let profile = null;
  if (process.env.HUB_BLOCKTRACE_PROFILE === '1') {
    const inspector = new (require('node:inspector').Session)();
    inspector.connect();
    inspector.post('Profiler.enable'); inspector.post('Profiler.setSamplingInterval', { interval: 1000 }); inspector.post('Profiler.start');
    profile = lateMs => {
      inspector.post('Profiler.stop', (error, result) => { if (!error) try { profiles.push(summarize(result.profile, lateMs)); } catch { /* 这次没算出来就算了 */ } });
      inspector.post('Profiler.start');
    };
  }
  // 只看停顿那一段的采样：每个函数算它自己加上它调用的时间，取仓库里的前若干个。
  function summarize({ nodes, samples, timeDeltas, startTime, endTime }, lateMs) {
    const byId = new Map(nodes.map(n => [n.id, n])), parent = new Map();
    for (const n of nodes) for (const c of n.children || []) parent.set(c, n.id);
    const total = new Map(), self = new Map(), add = (map, key, ms) => map.set(key, (map.get(key) || 0) + ms);
    const name = n => { const u = decodeURIComponent(n.callFrame.url).replace(/\\/g, '/').replace(/^file:\/+/, ''), at = u.toLowerCase().indexOf(root.replace(/\\/g, '/')); return (n.callFrame.functionName || '(匿名)') + ' @ ' + (at >= 0 ? u.slice(at + root.length + 1) : u.split('/').slice(-2).join('/')) + ':' + (n.callFrame.lineNumber + 1); };
    let t = startTime;
    const from = endTime - (lateMs + 60) * 1000;
    samples.forEach((id, i) => { t += timeDeltas[i]; if (t < from) return; const ms = timeDeltas[i] / 1000, seen = new Set(); add(self, name(byId.get(id)), ms);
      for (let n = id; n; n = parent.get(n)) { const key = name(byId.get(n)); if (!seen.has(key)) { seen.add(key); add(total, key, ms); } } });
    const top = (map, k) => [...map].sort((a, b) => b[1] - a[1]).filter(([key]) => !/^\((root|program|idle)\)/.test(key)).slice(0, k).map(([key, ms]) => Math.round(ms) + ' ' + key);
    return { at: Date.now(), lateMs: Math.round(lateMs), self: top(self, 8), total: top(total, 24) };
  }
  let last = now();
  setInterval(() => {
    const at = now(), late = at - last - 20;
    if (late > 400 && profile) { stalls.push([Math.round(origin + last), Math.round(late)]); profile(late); last = now(); return; }
    if (late > 50 && stalls.length < 20000) stalls.push([Math.round(origin + last), Math.round(late)]);
    last = at;
  }, 20).unref();
  const cpu0 = process.cpuUsage();
  // 先写临时文件再改名：进程退出时正好在写，也留得下上一份完整的。上一次没写完就跳过这次。
  let dumping = null;
  const dump = () => dumping ||= writeFile(out + '.tmp', JSON.stringify({ at: Date.now(), origin, fsyncMs, readMs, fsyncs, checkpoints, cpu: process.cpuUsage(cpu0), rss: process.memoryUsage().rss,
    counts, stalls, events, profiles, sites: [...sites.values()].sort((a, b) => b.ms - a.ms).slice(0, 300) })).then(() => rename(out + '.tmp', out)).catch(() => {}).finally(() => { dumping = null; });
  setInterval(dump, 2000).unref();
  globalThis.__hubBlockTrace = { dump };
}
