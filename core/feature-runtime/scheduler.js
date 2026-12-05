'use strict';
// 接口调用的并发名额：Hub 进程内全局 4 个（和代理上游的并发同量级），按优先级排队。
//   字幕（caption）最高，可用全部 4 个名额，且永远留 1 个给它：其他功能合计最多占 3 个；
//   批量（batch，如 PPT 库地图）最低，同时最多 1 个，让出名额给交互功能。
// 排队超过 maxWaitMs（默认 10 秒，批量 120 秒，字幕 2 秒）就放弃，按「繁忙」失败（可降级）。
const failure = require('./failure');
const PRIORITY = { caption: 0, interactive: 1, normal: 2, batch: 3 };
const DEFAULT_WAIT = { caption: 2000, interactive: 10000, normal: 10000, batch: 120000 };

const cfg = { slots: 4, reserveForCaption: 1, batchMax: 1 };
let running = { total: 0, nonCaption: 0, batch: 0 };
let queue = []; // { rank, seq, priority, grant, reject }
let seq = 0;

function configure(next = {}) { Object.assign(cfg, next); pump(); }
function reset() { for (const w of queue) w.reject(new Error('reset')); queue = []; running = { total: 0, nonCaption: 0, batch: 0 }; }
function stats() { return { ...running, queued: queue.length, slots: cfg.slots }; }

function fits(priority) {
  if (running.total >= cfg.slots) return false;
  if (priority === 'caption') return true;
  if (running.nonCaption >= cfg.slots - cfg.reserveForCaption) return false;
  if (priority === 'batch' && running.batch >= cfg.batchMax) return false;
  return true;
}
function take(priority) {
  running.total++;
  if (priority !== 'caption') running.nonCaption++;
  if (priority === 'batch') running.batch++;
  let released = false;
  return () => {
    if (released) return; released = true;
    running.total--;
    if (priority !== 'caption') running.nonCaption--;
    if (priority === 'batch') running.batch--;
    pump();
  };
}
function pump() {
  queue.sort((a, b) => a.rank - b.rank || a.seq - b.seq);
  for (let i = 0; i < queue.length;) {
    const w = queue[i];
    if (fits(w.priority)) { queue.splice(i, 1); w.grant(take(w.priority)); }
    else i++;
  }
}

/**
 * 拿一个名额，返回 release()。排队超时抛 rate 类失败，取消抛 aborted。
 * @param {{priority?:string, signal?:AbortSignal, maxWaitMs?:number}} o
 */
function acquire({ priority = 'normal', signal, maxWaitMs } = {}) {
  if (!(priority in PRIORITY)) priority = 'normal';
  if (signal?.aborted) return Promise.reject(Object.assign(failure.fail('aborted', '已取消'), { userAbort: true }));
  const higherWaiting = queue.some(w => PRIORITY[w.priority] <= PRIORITY[priority]);
  if (!higherWaiting && fits(priority)) return Promise.resolve(take(priority));
  const wait = Number.isFinite(maxWaitMs) ? maxWaitMs : DEFAULT_WAIT[priority];
  return new Promise((resolve, reject) => {
    const entry = { rank: PRIORITY[priority], seq: seq++, priority };
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); queue = queue.filter(w => w !== entry); };
    const timer = setTimeout(() => { cleanup(); reject(failure.fail('rate', `排队超过 ${Math.round(wait / 1000)} 秒`, { code: 'QUEUE_TIMEOUT' })); }, wait);
    const onAbort = () => { cleanup(); reject(Object.assign(failure.fail('aborted', '已取消'), { userAbort: true })); };
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.grant = release => { cleanup(); resolve(release); };
    entry.reject = e => { cleanup(); reject(e); };
    queue.push(entry);
    pump();
  });
}

module.exports = { PRIORITY, acquire, configure, reset, stats };
