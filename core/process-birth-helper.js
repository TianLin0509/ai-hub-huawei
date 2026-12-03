'use strict';
// 进程出生时间的快速同步查询（2026-12-03 主进程卡顿修复）。
//
// 会话占用核对（core/owned-process.js）要在 Electron 主进程里同步问「这个 PID 是哪一刻启动的」，Windows 上只能靠
// PowerShell。原来每问一次就同步拉起一个新的 powershell.exe：空闲时 0.3–0.7 秒，电脑忙时 3.9 秒以上，
// 超过 5 秒就 ETIMEDOUT（12-01 02:52 一次交接因此失败，主进程整整卡住 5 秒多，界面「没有响应」）。
//
// 现在改成：一个后台线程（worker_threads）里常驻一个 PowerShell，按行读 PID、按行回出生时间；主进程发出查询后用
// Atomics.wait 同步等结果（Node 主线程允许）。PowerShell 已经热了，一次查询几到十几毫秒；空闲 10 分钟自动退出，
// 下次用时再拉起。后台线程起不来时返回 null，调用方退回原来的一次性 powershell。
const path = require('node:path');

const IDLE_EXIT_MS = 10 * 60_000;
const DEFAULT_WAIT_MS = 4000;
// 冷启动（PowerShell 还没起或空闲 10 分钟已退出）的那一次：忙机器上拉起 PowerShell 本身就要 4 秒以上，
// 按 4 秒等会报「身份暂时核对不了」、会话打不开（2026-12-03 普查）。冷的那一次放宽到 15 秒。
const COLD_WAIT_MS = 15000;
// 主线程同步等待的上限（复审 r2 P1-2）：任何路径都不在主线程上同步等超过这个数，加上旧的一次性 powershell（5 秒）也不叠加。
// 冷的时候同步查询不等，直接回「不可用」走旧的 5 秒路径，同时在后台异步把常驻 PowerShell 热起来；冷启动的 15 秒只在异步预热里等。
const MAX_SYNC_WAIT_MS = 4500;

const WORKER_SOURCE = `
const { parentPort } = require('node:worker_threads');
const { spawn } = require('node:child_process');
const SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "while ($true) {",
  "  $line = [Console]::In.ReadLine(); if ($null -eq $line) { break }",
  "  $id = 0; [void][int]::TryParse($line, [ref]$id); $r = 'NaN'",
  "  try { $p = Get-Process -Id $id; $r = ([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() }",
  "  catch { try { $c = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $id); if ($c) { $r = ([DateTimeOffset]$c.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds() } } catch {} }",
  "  [Console]::Out.WriteLine([string]$id + ' ' + [string]$r); [Console]::Out.Flush()",
  "}",
].join('\\n');
let ps = null, buf = '', waiting = new Map(), idleTimer = null, idleMs = 0;
function stopPs() { if (ps) { try { ps.stdin.end(); } catch {} try { ps.kill(); } catch {} ps = null; } }
function armIdle() { clearTimeout(idleTimer); if (idleMs > 0) idleTimer = setTimeout(stopPs, idleMs); }
function failAll() { for (const [, list] of waiting) for (const job of list) finish(job, NaN, 2); waiting = new Map(); }
function ensurePs() {
  if (ps) return ps;
  const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');
  const testArgs = process.env.AI_HUB_BIRTH_HELPER_SHELL && process.env.AI_HUB_BIRTH_HELPER_ARGS ? JSON.parse(process.env.AI_HUB_BIRTH_HELPER_ARGS) : null;
  ps = spawn(process.env.AI_HUB_BIRTH_HELPER_SHELL || 'powershell.exe', testArgs || ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const me = ps;
  ps.stdout.setEncoding('utf8');
  // PowerShell 刚退出时写 stdin 会 EPIPE：接住，别让整个后台线程挂掉（审查 #2）。
  ps.stdin.on('error', () => {}); ps.stdout.on('error', () => {});
  ps.stdout.on('data', chunk => {
    buf += chunk; let i;
    while ((i = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      const [pidText, value] = line.split(' ');
      const list = waiting.get(Number(pidText));
      const job = list && list.shift();
      if (list && !list.length) waiting.delete(Number(pidText));
      if (job) finish(job, Number(value));
    }
  });
  const gone = () => { if (ps === me) { ps = null; buf = ''; failAll(); } };
  ps.on('exit', gone); ps.on('error', gone);
  return ps;
}
// state：1 = PowerShell 回答了（进程不存在时 value 为 NaN）；2 = 没查成（PowerShell 起不来、退出、写不进去）。
function finish(job, value, state = 1) {
  const f = new Float64Array(job.sab, 8, 1), flag = new Int32Array(job.sab, 0, 1);
  f[0] = Number.isFinite(value) ? value : NaN;
  Atomics.store(flag, 0, state); Atomics.notify(flag, 0);
}
parentPort.on('message', msg => {
  if (msg.type === 'config') { idleMs = msg.idleMs; return; }
  if (msg.type === 'warm') { try { ensurePs(); armIdle(); } catch {} return; }
  if (msg.type === 'stop') { stopPs(); process.exit(0); }
  if (msg.type !== 'query') return;
  try {
    const p = ensurePs();
    const list = waiting.get(msg.pid) || []; list.push({ sab: msg.sab }); waiting.set(msg.pid, list);
    p.stdin.write(String(msg.pid) + '\\n');
    armIdle();
  } catch { finish({ sab: msg.sab }, NaN, 2); }
});
`;

let worker = null, brokenUntil = 0, timeouts = 0;
// 在途的异步查询（birthAsync）：后台线程退出、被 stop() / terminate() 时立即把它们标成「没查成」并叫醒，不白等到超时（审查 P2-2）。
const inflight = new Set();
function wakeInflight() {
  for (const flag of inflight) { if (Atomics.load(flag, 0) === 0) { Atomics.store(flag, 0, 2); Atomics.notify(flag, 0); } }
  inflight.clear();
}
// 热到什么时候：每次查到结果都顺延（后台 PowerShell 按最后一次查询计空闲 10 分钟后退出），留 30 秒余量。
let warmUntil = 0, warming = null;
const { EventEmitter } = require('node:events');
const events = new EventEmitter();
const isWarm = () => !!worker && Date.now() < warmUntil;
const markWarm = () => { warmUntil = Date.now() + IDLE_EXIT_MS - 30_000; };
const BROKEN_MS = 5 * 60_000;

function getWorker() {
  if (process.platform !== 'win32' || Date.now() < brokenUntil) return null;
  if (worker) return worker;
  try {
    const { Worker } = require('node:worker_threads');
    const w = new Worker(WORKER_SOURCE, { eval: true });
    worker = w;
    w.unref();
    w.postMessage({ type: 'config', idleMs: IDLE_EXIT_MS });
    w.on('error', () => { if (worker === w) worker = null; brokenUntil = Date.now() + BROKEN_MS; wakeInflight(); });
    w.on('exit', () => { if (worker === w) { worker = null; warmUntil = 0; } wakeInflight(); });
    return w;
  } catch { brokenUntil = Date.now() + BROKEN_MS; return null; }
}

// 预热：Hub 启动后在后台先把 PowerShell 拉起来，第一次真正查询就不用等冷启动。
function warm() { try { getWorker()?.postMessage({ type: 'warm' }); } catch {} }

// 同步查询。{ ok: true, birth }（进程不存在或读不到时 birth 为 NaN）；{ ok: false, reason: 'unavailable' }＝后台 PowerShell 还没热或起不来，
// 调用方退回原来的一次性 powershell（≤5 秒）；{ ok: false, reason: 'timeout' }＝热着却等超时（电脑极忙），调用方按「核对不了」处理，不再叠加一次 5 秒的旧探测。
function birthSync(pid, { waitMs } = {}) {
  // 非法 PID 不进队列（PowerShell 解析失败会回 0，永远对不上，白等 4 秒，审查 #3）。
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return { ok: true, birth: NaN };
  // 还没热（刚启动、空闲退出、上次卡住被结束）：不在主线程上等冷启动，走旧路径；后台顺手热起来，下一次就快（复审 r2 P1-2）。
  if (!isWarm()) { try { void warmAsync({ background: true }).catch(() => {}); } catch {} return { ok: false, reason: 'unavailable' }; }
  const w = getWorker();
  if (!w) return { ok: false, reason: 'unavailable' };
  const sab = new SharedArrayBuffer(16);
  const flag = new Int32Array(sab, 0, 1);
  waitMs = Math.min(Number.isFinite(waitMs) && waitMs > 0 ? waitMs : DEFAULT_WAIT_MS, MAX_SYNC_WAIT_MS);
  try { w.postMessage({ type: 'query', pid: Number(pid), sab }); } catch { return { ok: false, reason: 'unavailable' }; }
  Atomics.wait(flag, 0, 0, waitMs);
  if (Atomics.load(flag, 0) === 0) {
    // 超时：PowerShell 卡住或后台线程已崩（崩溃事件要等主线程空闲才派发）。结束它、不再算热，
    // 下一次同步查询直接走旧路径，不会在新线程上再等一次冷启动（复审 r2 P1-2）；5 分钟后再试常驻。
    try { w.terminate(); } catch {}
    if (worker === w) { worker = null; warmUntil = 0; }
    brokenUntil = Date.now() + BROKEN_MS; timeouts = 0;
    return { ok: false, reason: 'timeout' };
  }
  // 后台 PowerShell 没查成（被策略拦、起不来、刚好空闲退出）：按不可用处理，调用方退回旧的一次性 powershell；不算热。
  if (Atomics.load(flag, 0) !== 1) return { ok: false, reason: 'unavailable' };
  timeouts = 0; markWarm();
  return { ok: true, birth: new Float64Array(sab, 8, 1)[0] };
}

// 异步预热：打开、唤醒会话前调用，等 PowerShell 真正能回答再往下走，期间主进程不卡（Atomics.waitAsync）。
// 已经热着就立刻返回 true；同时多处调用共用一次。开始等待时发 'warming'，结束发 'warm'（{ ok, ms }），界面据此显示「正在核对…」。
// background：调用方不等结果（同步查询冷时顺手预热），等待计时器不拖住进程退出。
function warmAsync({ timeoutMs = COLD_WAIT_MS + 5000, background = false } = {}) {
  if (process.platform !== 'win32') return Promise.resolve(true);
  if (isWarm()) return Promise.resolve(true);
  if (warming) return warming;
  const w = getWorker();
  if (!w) return Promise.resolve(false);
  const sab = new SharedArrayBuffer(16), flag = new Int32Array(sab, 0, 1), started = Date.now();
  try { w.postMessage({ type: 'query', pid: process.pid, sab }); } catch { return Promise.resolve(false); }
  events.emit('warming');
  warming = (async () => {
    // 后台线程 unref 了，waitAsync 也不占事件循环：等待期间挂一个计时器，免得进程以为没事可做先退出。
    const keep = setTimeout(() => {}, timeoutMs);
    if (background) keep.unref?.();
    const r = Atomics.waitAsync(flag, 0, 0, timeoutMs);
    if (r.async) await r.value;
    clearTimeout(keep);
    const state = Atomics.load(flag, 0);
    // 只有 PowerShell 真的答出了本进程的启动时间才算热（审查 r1 P1-1）。
    const ok = state === 1 && Number.isFinite(new Float64Array(sab, 8, 1)[0]) && worker === w;
    if (ok) { markWarm(); timeouts = 0; }
    else if (state === 0 && worker === w) {
      // 等到超时还没回：后台线程或 PowerShell 卡住了。结束它，并且 5 分钟内不再拉起（复审 r2 P1-2：一次就停，
      // 免得下一次打开会话又白等一轮冷启动）；这期间同步核对走旧的一次性 powershell。
      try { w.terminate(); } catch {}
      worker = null; warmUntil = 0;
      brokenUntil = Date.now() + BROKEN_MS; timeouts = 0;
    }
    return ok;
  })().then(ok => { warming = null; events.emit('warm', { ok, ms: Date.now() - started }); return ok; });
  return warming;
}

// 异步查询（2026-12-04）：主线程不等，用 Atomics.waitAsync。冷着也可以问——等 PowerShell 拉起的这段只在后台等。
// { ok: true, birth }（进程不存在时 birth 为 NaN）；{ ok: false } = 后台线程起不来或没查成，调用方改用一次性异步 powershell。
async function birthAsync(pid, { timeoutMs, background = false } = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return { ok: true, birth: NaN };
  const w = getWorker();
  if (!w) return { ok: false };
  const sab = new SharedArrayBuffer(16), flag = new Int32Array(sab, 0, 1);
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : (isWarm() ? DEFAULT_WAIT_MS : COLD_WAIT_MS);
  try { w.postMessage({ type: 'query', pid, sab }); } catch { return { ok: false }; }
  inflight.add(flag);
  // 后台线程 unref 了，waitAsync 也不占事件循环：等待期间挂一个计时器，免得进程以为没事可做先退出（同 warmAsync）；
  // 不等结果的后台调用（background）计时器 unref，不拖住进程退出；owned-process 的预查要等结果，用默认。
  const keep = setTimeout(() => {}, limit);
  if (background) keep.unref?.();
  const r = Atomics.waitAsync(flag, 0, 0, limit);
  if (r.async) await r.value;
  clearTimeout(keep);
  inflight.delete(flag);
  const state = Atomics.load(flag, 0);
  if (state === 0 && worker === w) {
    // 等到超时：后台线程或 PowerShell 卡住了，结束它、5 分钟内不再拉起（与 warmAsync 同一规则）。
    try { w.terminate(); } catch {}
    worker = null; warmUntil = 0; brokenUntil = Date.now() + BROKEN_MS;
  }
  if (state !== 1) return { ok: false };
  markWarm();
  return { ok: true, birth: new Float64Array(sab, 8, 1)[0] };
}

function stop() { const w = worker; worker = null; warmUntil = 0; try { w?.postMessage({ type: 'stop' }); } catch {} wakeInflight(); }

// 单测用：看后台线程在不在、是否处在「退回旧办法」的冷却期。AI_HUB_BIRTH_HELPER_SHELL 只给单测换掉后台 shell（模拟起不来、卡住）。
function _state() { return { hasWorker: !!worker, broken: Date.now() < brokenUntil, warm: isWarm() }; }

module.exports = { _state, birthSync, birthAsync, warm, warmAsync, isWarm, events, stop, IDLE_EXIT_MS, COLD_WAIT_MS, DEFAULT_WAIT_MS, MAX_SYNC_WAIT_MS, _workerSource: WORKER_SOURCE, _dir: path.dirname(__filename) };
