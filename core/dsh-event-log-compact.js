'use strict';
// DSH 终端会话的 Hub 事件日志（<会话 home>/.dsh/hub-events/<uuid>.jsonl）瘦身（RSI r1-a，2026-12-06）。
// 起因：同事反馈「用 DSH，回答一直写到 C 盘，会不会把 C 盘写满」。实测一份日志 105 MB，其中 96 MB（92%）
// 是逐字流式帧（type: 'stream'）——它们只给运行中的卡片逐字显示用，读一遍就没用了：休眠会话回放
// （dsh-cli-session readDshCliRecords）只认 bound / event 行，Token 用量统计（token-usage/scanner）只读 bound 行。
// 做法：日志不再被写入后（会话结束，或下次启动时扫到的旧日志）删掉 stream 行；其余行原样保留，回放与统计不受影响。
// 正在写的日志一律不动：本进程登记的活日志跳过；最近仍有写入的跳过；压缩期间文件变了就放弃这次。
// 替换后还原原文件的修改时间：DSH 卡片会话（dsh-card-session.js）用终端日志的 mtime 判断哪些卡片轮次已被终端历史覆盖，
// mtime 变成「现在」会把之后的卡片轮次误藏。
// 多实例：只认本进程的活日志登记；Hub 各实例数据目录不同，不共用 hub-events。旧日志不会再被 JsonlTail 追读
// （每次启动 DSH 都新建一份 <uuid>.jsonl），只被休眠回放与用量统计整份读取，二者都不读 stream 行。
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { randomUUID } = require('node:crypto');

// 小于这个大小不值得重写（一轮短对话的日志只有几十 KB）。
const MIN_BYTES = 1024 * 1024;
// 扫旧日志时，最近这么久内有写入的视为可能仍在用（别的会话共用同一 home 时）。
const IDLE_MS = 10 * 60 * 1000;
const active = new Set();
// 本进程已瘦身过（或查过不用瘦身）的日志：大小与修改时间没变就不再整份重读。
const done = new Map();
// 崩溃留下的临时文件（<日志>.compact-<pid>-<时间>）超过这么久就删。
const STALE_TMP_MS = 60 * 60 * 1000;
const STREAM_PREFIX = '{"type":"stream"';
// 同一文件同时只压一次（card-<scope> 目录被多个会话共用，结束收尾和启动扫描可能撞上同一份日志）。
const inFlight = new Map();
const TMP_RE = /\.jsonl\.compact-[0-9a-f-]{36}$/i;
const key = file => path.resolve(String(file)).toLowerCase();

function markActive(file) { active.add(key(file)); }
function markInactive(file) { active.delete(key(file)); }
function isActive(file) { return active.has(key(file)); }

function isStreamLine(line) {
  // 快速判断，避免对每行 JSON.parse（日志里流式帧有几十万行）。
  if (!line.startsWith('{"type":"stream"')) return false;
  try { return JSON.parse(line).type === 'stream'; } catch { return false; }
}

// 返回 { compacted, before, after, reason }。不抛错：失败只返回原因，日志保持原样。
function compactEventLog(file, options = {}) {
  const k = key(file);
  if (inFlight.has(k)) return inFlight.get(k).then(() => ({ compacted: false, reason: 'in_flight' }));
  const job = compactOnce(file, options).finally(() => inFlight.delete(k));
  inFlight.set(k, job);
  return job;
}

async function compactOnce(file, { minBytes = MIN_BYTES, fsModule = fs } = {}) {
  let before;
  try { before = fsModule.statSync(file); } catch (error) { return { compacted: false, reason: error.code || 'stat_failed' }; }
  if (!before.isFile()) return { compacted: false, reason: 'not_file' };
  if (before.size < minBytes) return { compacted: false, before: before.size, reason: 'small' };
  if (isActive(file)) return { compacted: false, before: before.size, reason: 'active' };
  const memo = done.get(key(file));
  if (memo && memo.size === before.size && memo.mtimeMs === before.mtimeMs) return { compacted: false, before: before.size, reason: 'already' };
  // 先只读扫一遍，碰到第一条流式帧就停；没有就不写临时文件（重启后对已瘦身过的日志只读不写）。
  if (!(await hasStreamLine(file, before.size, fsModule))) {
    done.set(key(file), { size: before.size, mtimeMs: before.mtimeMs });
    return { compacted: false, before: before.size, reason: 'nothing_to_drop' };
  }
  const tmp = `${file}.compact-${randomUUID()}`;
  let dropped = 0, output;
  try {
    const input = fsModule.createReadStream(file, { encoding: 'utf8', end: before.size - 1 });
    output = fsModule.createWriteStream(tmp, { encoding: 'utf8' });
    // 写盘出错（盘满 ENOSPC 等）转成这里的失败，不让未处理的 error 事件打崩主进程；drain 等待同时听 error / close。
    let writeError = null;
    output.on('error', error => { writeError = writeError || error; });
    const waitDrain = () => new Promise((resolve, reject) => {
      const off = () => { output.off('drain', onDrain); output.off('error', onError); output.off('close', onClose); };
      const onDrain = () => { off(); resolve(); };
      const onError = error => { off(); reject(error); };
      const onClose = () => { off(); reject(writeError || new Error('写入流已关闭')); };
      output.on('drain', onDrain); output.on('error', onError); output.on('close', onClose);
    });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (writeError) throw writeError;
        if (!line) continue;
        if (isStreamLine(line)) { dropped++; continue; }
        if (!output.write(line + '\n')) await waitDrain();
      }
    } finally { lines.close(); input.destroy(); }
    if (writeError) throw writeError;
    // 收尾那次写盘出错时 end 的回调会带着错误先于 'error' 事件到：回调里的错误必须当失败处理，否则会拿截短的临时文件换掉原日志。
    await new Promise((resolve, reject) => output.end(error => (error ? reject(error) : resolve())));
    if (writeError) throw writeError;
    if (output.errored) throw output.errored;
    // 读的过程中又有人写了（会话被重新接上等）：放弃这次，下次再说，不丢新写的行。
    const now = fsModule.statSync(file);
    if (now.size !== before.size || now.mtimeMs !== before.mtimeMs || isActive(file)) {
      fsModule.rmSync(tmp, { force: true });
      return { compacted: false, before: before.size, reason: 'changed' };
    }
    // 换名前先给临时文件还原原时间（同盘改名保留 mtime）；还原不了就放弃这次，不让卡片会话据新 mtime 藏掉轮次。
    fsModule.utimesSync(tmp, before.atimeMs / 1000, before.mtimeMs / 1000);
    if (Math.abs(fsModule.statSync(tmp).mtimeMs - before.mtimeMs) >= 1) throw Object.assign(new Error('临时文件时间没能还原'), { code: 'MTIME_NOT_RESTORED' });
    fsModule.renameSync(tmp, file);
    const afterStat = fsModule.statSync(file), after = afterStat.size;
    done.set(key(file), { size: after, mtimeMs: afterStat.mtimeMs });
    return { compacted: true, before: before.size, after, dropped };
  } catch (error) {
    try { output?.destroy(); } catch { /* 已关 */ }
    try { fsModule.rmSync(tmp, { force: true }); } catch { /* 临时文件可能没建出来 */ }
    return { compacted: false, before: before.size, reason: error.code || error.message || 'failed' };
  }
}

// 只读扫描：有没有流式帧，碰到第一条就停。读不了当没有（不动文件）。
async function hasStreamLine(file, size, fsModule) {
  const input = fsModule.createReadStream(file, { encoding: 'utf8', end: size - 1 });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) if (line.startsWith(STREAM_PREFIX) && isStreamLine(line)) return true;
    return false;
  } catch { return false; }
  finally { lines.close(); input.destroy(); }
}

// 扫一个 hub-events 目录里已经不再写的旧日志，逐个瘦身。skip 为当前会话自己的日志。
async function sweepEventLogs(dir, { skip = null, idleMs = IDLE_MS, minBytes = MIN_BYTES, now = Date.now(), fsModule = fs } = {}) {
  const results = [];
  let names = [];
  try { names = fsModule.readdirSync(dir); } catch { return results; }
  for (const name of names) {
    if (TMP_RE.test(name)) {
      try { const tmp = path.join(dir, name); if (now - fsModule.statSync(tmp).mtimeMs > STALE_TMP_MS) fsModule.rmSync(tmp, { force: true }); } catch { /* 别处正在用或已删 */ }
      continue;
    }
    if (!name.endsWith('.jsonl')) continue;
    const file = path.join(dir, name);
    if (skip && key(skip) === key(file)) continue;
    if (isActive(file)) continue;
    let stat; try { stat = fsModule.statSync(file); } catch { continue; }
    if (!stat.isFile() || stat.size < minBytes || now - stat.mtimeMs < idleMs) continue;
    const result = await compactEventLog(file, { minBytes, fsModule });
    if (result.reason !== 'already' && result.reason !== 'nothing_to_drop') results.push({ file, ...result });
  }
  return results;
}

module.exports = { compactEventLog, sweepEventLogs, markActive, markInactive, isActive, MIN_BYTES, IDLE_MS, STALE_TMP_MS };
