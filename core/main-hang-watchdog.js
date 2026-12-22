'use strict';
// 主进程卡死看门狗（2026-12-07）。
//
// 做法：主线程每 250 毫秒在共享内存里记一次心跳，一个独立的 worker 线程每 250 毫秒看一眼（主线程卡住不影响它）：
//   - 心跳停满 6 秒（Windows 约 5 秒判「没有响应」）：记 main-hang-start；
//   - 同时经 inspector 连到主线程抓现场：先取一份精确到行的调用栈（主线程只停约 20 毫秒），再采 3 秒 CPU 剖面；
//     写进 diagnostics/main-hang-*.json，日志记 main-hang-capture；卡满 1 分钟再抓一次。
//     主线程卡在同步系统调用里（读写文件、数据库、等子进程）时命令发不进去，记成 nativeBlocked，这本身就说明不是 JS 在空转；
//     取到栈时主线程已经有过心跳，说明那一刻它已恢复、栈不是卡死现场，记 recoveredBeforeCapture、不留栈；
//     取栈后不久才恢复的，栈照留并记 stackCertain=false 和取栈后多久恢复；
//   - 一直不恢复：每分钟记一行 main-hang-still，被强制关掉也知道卡了多久；恢复后记 main-hang-end（总毫秒数，没有 2 分钟上限）。
//     still / end 带 cpuPct（整个进程占一个核的百分比）：接近 100 是代码在空转或垃圾回收，接近 0 是在等文件、锁或子进程；
//   - 看门狗自己两拍之间隔了 5 秒以上，说明整个进程被挂起（电脑睡眠、休眠），不算卡死。时长一律用单调时钟，改系统时间不影响。
//   - 有调试器前端挂在主进程上（inspector 在监听，或主线程已被别人停在断点上）时只记时长、不抓现场；看门狗从不发 resume，
//     不会放开开发者的断点。
// 开销：平时只有一个每秒醒四次的线程；只在卡死时剖析，每天约 12 次现场为限（多个 Hub 共用数据目录时是软上限）。
// worker 里写盘全走异步，磁盘卡住也不耽误它判断。AI_HUB_MAIN_HANG_WATCHDOG=0 关掉。
// worker 用 eval 起：代码不从文件加载，打包进 app.asar 后照样能起。
const path = require('path');

const DEFAULTS = {
  beatMs: 250,
  tickMs: 250,
  hangMs: 6000,
  stillEveryMs: 60_000,
  captureAt: [6000, 60_000],
  dailyCaptures: 12,
  profileMs: 3000,
  sampleUs: 1000,
  replyMs: 8000,
  keepSummaries: 40,
  sleepGapMs: 5000,
};

// 卡死状态机（纯函数，worker 与单测共用）：每次 tick 传入单调时钟与心跳计数，返回要做的事。
// done(at)：本拍处理完的时刻；下一拍的间隔从这里算，看门狗自己处理慢了不会被当成整机睡眠。
function createHangTracker(cfg, now0, beat0) {
  let last = beat0, changedAt = now0, tickAt = now0, ep = null, seq = 0;
  return {
    get episode() { return ep; },
    done(at) { if (at > tickAt) tickAt = at; },
    // 上一次现场还没抓完、这次没法抓：把机会还回去，下一拍再试（不丢卡满 1 分钟那次）。
    retryCapture() { if (ep && ep.captures > 0) ep.captures -= 1; },
    tick(now, beat) {
      const out = [];
      const gap = now - tickAt;
      tickAt = now;
      if (gap > cfg.sleepGapMs) {
        if (ep) { out.push({ type: 'end', ms: Math.max(0, now - ep.since), captures: ep.captures, suspended: true }); ep = null; }
        last = beat; changedAt = now;
        return out;
      }
      if (beat !== last) {
        last = beat;
        if (ep) { out.push({ type: 'end', ms: Math.max(0, now - ep.since), captures: ep.captures }); ep = null; }
        changedAt = now;
        return out;
      }
      const stuck = now - changedAt;
      if (stuck < cfg.hangMs) return out;
      if (!ep) {
        seq += 1;
        ep = { id: seq, since: changedAt, captures: 0, nextStill: now + cfg.stillEveryMs };
        out.push({ type: 'start', stuckMs: stuck });
      } else if (now >= ep.nextStill) {
        ep.nextStill = now + cfg.stillEveryMs;
        out.push({ type: 'still', stuckMs: stuck });
      }
      if (ep.captures < cfg.captureAt.length && stuck >= cfg.captureAt[ep.captures]) {
        ep.captures += 1;
        out.push({ type: 'capture', stuckMs: stuck, episode: ep.id });
      }
      return out;
    },
  };
}

// 卡死现场剖面汇总（纯函数）：忙碌占比、最常出现的完整调用链（最内层在前）、含子调用最多的函数（略去 node 内部帧）。
function summarizeHangProfile(profile) {
  if (!profile || !Array.isArray(profile.nodes) || !Array.isArray(profile.samples)) return { samples: 0, busyPct: 0, top: [], topTotal: [], topSelf: [] };
  const nodes = new Map(profile.nodes.map(n => [n.id, n]));
  const parent = new Map();
  for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id);
  const frame = cf => `${cf.functionName || '(anon)'} ${String(cf.url || '').split(/[\\/]/).pop() || '-'}:${(cf.lineNumber || 0) + 1}`;
  const internal = cf => String(cf.url || '').startsWith('node:') || (!cf.url && cf.functionName !== '(garbage collector)');
  const quiet = new Set(['(idle)', '(program)', '(root)']);
  const chains = new Map(), self = new Map(), total = new Map();
  let all = 0, busy = 0;
  for (const id of profile.samples) {
    all += 1;
    const n = nodes.get(id);
    if (!n || quiet.has(n.callFrame.functionName)) continue;
    busy += 1;
    const k = frame(n.callFrame);
    self.set(k, (self.get(k) || 0) + 1);
    const frames = [], seen = new Set();
    for (let j = id; j != null; j = parent.get(j)) {
      const x = nodes.get(j);
      if (!x || x.callFrame.functionName === '(root)') break;
      const name = frame(x.callFrame);
      if (frames.length < 14) frames.push(name);
      if (!internal(x.callFrame) && !seen.has(name)) { seen.add(name); total.set(name, (total.get(name) || 0) + 1); }
    }
    const key = frames.join(' < ');
    chains.set(key, (chains.get(key) || 0) + 1);
  }
  const ranked = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n);
  return {
    samples: all,
    busyPct: all ? Math.round(100 * busy / all) : 0,
    top: ranked(chains, 3).map(([chain, count]) => ({ samples: count, share: busy ? Math.round(100 * count / busy) / 100 : 0, chain })),
    topTotal: ranked(total, 10),
    topSelf: ranked(self, 8),
  };
}

// worker 线程主体：只用参数和内置模块（toString 后在 worker 里执行，不能引用本文件的其他变量）。
// 共享内存：[0] 主线程心跳计数，[1] 主进程是否挂着调试器前端（1 = 是）。
function hangWatchdogWorker(data, summarize, createTracker) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { performance } = require('node:perf_hooks');
  const { sab, pid, dir, logFile, cfg } = data;
  const hb = new Int32Array(sab);
  const mono = () => performance.now();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const p2 = n => String(n).padStart(2, '0');
  const stamp = d => `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  // 写盘全走异步、按顺序排队：磁盘卡住时 worker 照常计时判断，不会把自己的迟到当成整机睡眠。
  let disk = Promise.resolve();
  const queue = job => { disk = disk.then(job).catch(() => {}); return disk; };
  const log = (event, detail) => queue(async () => {
    await fs.promises.mkdir(path.dirname(logFile), { recursive: true });
    await fs.promises.appendFile(logFile, `${new Date().toISOString()} ${event} ${JSON.stringify(detail)}\n`, 'utf8');
  });
  const prune = async (re, keep) => {
    const files = (await fs.promises.readdir(dir)).filter(f => re.test(f)).sort();
    for (const f of files.slice(0, Math.max(0, files.length - keep))) { try { await fs.promises.unlink(path.join(dir, f)); } catch {} }
  };
  const capturedToday = async () => {
    try { const key = 'main-hang-' + stamp(new Date()).slice(0, 8); return (await fs.promises.readdir(dir)).filter(f => f.startsWith(key) && f.endsWith('.json')).length; }
    catch { return 0; }
  };
  const cpuMs = () => { try { const u = process.cpuUsage(); return (u.user + u.system) / 1000; } catch { return null; } };
  const rssMB = () => { try { return Math.round(process.memoryUsage.rss() / 1048576); } catch { return null; } };
  const tracker = createTracker(cfg, mono(), Atomics.load(hb, 0));
  let cpu = null, capturing = false, debuggerNoted = 0;
  const cpuPct = now => {
    const used = cpuMs();
    return cpu && cpu.ms != null && used != null ? Math.round(100 * (used - cpu.ms) / Math.max(1, now - cpu.at)) : null;
  };
  const timed = (promise, ms) => Promise.race([promise, new Promise((_, reject) => {
    setTimeout(() => reject(Object.assign(new Error(`主线程 ${ms} 毫秒没接剖析命令`), { code: 'TIMEOUT' })), ms);
  })]);

  async function capture(stuckMs, episodeId) {
    const at = new Date();
    const base = `main-hang-${stamp(at)}-${pid}`;
    const result = { at: at.toISOString(), pid, stuckMs, rssMB: rssMB() };
    const beat0 = Atomics.load(hb, 0);
    const recovered = () => Atomics.load(hb, 0) !== beat0;
    let session = null, profile = null;
    try {
      session = new (require('node:inspector').Session)();
      session.connectToMainThread();
      const post = (method, params) => new Promise((resolve, reject) => session.post(method, params || {}, (err, res) => (err ? reject(err) : resolve(res))));
      await (async () => {
      // ① 精确调用栈：让主线程在下一条 JS 语句停一下取栈。剖析器认不出「开剖析前就已在热循环里」的优化代码，
      //    会把那一层记到调用者头上（12-07 真机自测实测）；调试器按源码位置还原，精确到函数和行，含被内联的函数。
      //    先 enable 成功（说明主线程在跑 JS、收得到命令）才发 pause；收不到就是卡在同步系统调用里，不发 pause、直接断开。
      //    不会把主线程停住不放：进程内（含 worker）的 inspector 会话不算「前端」，没有调试器前端时 Node 在断点上不等恢复命令，
      //    取完栈就继续跑（12-07 实测：不发 resume 就断开 / worker 退出 / worker 崩溃，主线程都只停约 20 毫秒）。
      //    挂着调试器前端时整个现场都不抓（见开头），也从不发 resume（见下）。
      const scripts = new Map(); // 调用栈里只有脚本编号，文件名靠 enable 时逐个送来的 scriptParsed 对上
      const onScript = message => { const p = message?.params; if (p?.scriptId) scripts.set(p.scriptId, p.url || ''); };
      let pauseSent = false, alreadyPaused = false;
      // 主线程已被别人（调试器前端）停在断点上时，V8 在 enable 时就补发一次 paused：认出来就整份不抓、不发 pause。
      const onPaused = () => { if (!pauseSent) alreadyPaused = true; };
      session.on('Debugger.scriptParsed', onScript);
      session.on('Debugger.paused', onPaused);
      let stack = null;
      try {
        await timed(post('Debugger.enable'), cfg.replyMs);
        await sleep(20);
        if (alreadyPaused) { result.skipped = 'debugger-paused'; return; }
        if (recovered()) { result.recoveredBeforeCapture = true; return; }
        pauseSent = true;
        const paused = new Promise(resolve => session.once('Debugger.paused', message => resolve(message?.params || {})));
        await timed(post('Debugger.pause'), cfg.replyMs);
        const { callFrames = [] } = await timed(paused, cfg.replyMs);
        const fileOf = f => String(f.url || scripts.get(f.location?.scriptId) || '').split(/[\\/]/).pop() || '-';
        stack = callFrames.slice(0, 24).map(f => `${f.functionName || '(anon)'} ${fileOf(f)}:${(f.location?.lineNumber || 0) + 1}`);
      } finally {
        // 从不发 resume：没有调试器前端时主线程取完栈自己就走了；有前端时 resume 会抢先放开开发者的断点（复审 r2 实测）。
        // disable / 断开也不会放开别人的断点：V8 只在没有别的调试会话接管暂停时才退出暂停。
        session.off('Debugger.scriptParsed', onScript);
        session.off('Debugger.paused', onPaused);
        await timed(post('Debugger.disable'), cfg.replyMs).catch(() => {});
      }
      if (recovered()) { result.recoveredBeforeCapture = true; return; } // 取到栈时主线程已经有过心跳：栈是恢复后的正常活动，不留
      result.stack = stack;
      // 再等一拍心跳：期间恢复了就记下取栈后多久恢复（栈照留，标 stackCertain=false 由读的人判断），也不必再采剖面。
      const t1 = mono();
      while (mono() - t1 < cfg.beatMs + 150 && !recovered()) await sleep(10);
      if (recovered()) { result.stackCertain = false; result.beatAfterStackMs = Math.round(mono() - t1); return; }
      result.stackCertain = true;
      // ② 统计剖面：采几秒，看时间主要花在哪些调用链上。
      await timed(post('Profiler.enable'), cfg.replyMs);
      await timed(post('Profiler.setSamplingInterval', { interval: cfg.sampleUs }), cfg.replyMs);
      await timed(post('Profiler.start'), cfg.replyMs);
      await sleep(cfg.profileMs);
      ({ profile } = await timed(post('Profiler.stop'), cfg.replyMs));
      Object.assign(result, summarize(profile));
      if (recovered() || tracker.episode?.id !== episodeId) result.partial = true; // 采样途中主线程已恢复，剖面里混有恢复后的正常活动
      })();
    } catch (error) {
      if (error?.code === 'TIMEOUT') result.nativeBlocked = true;
      result.error = String(error?.message || error).slice(0, 200);
    } finally {
      try { session?.disconnect(); } catch {}
    }
    await queue(async () => {
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(path.join(dir, base + '.json'), JSON.stringify(result, null, 1));
      await prune(/^main-hang-.*\.json$/, cfg.keepSummaries);
    });
    log('main-hang-capture', { stuckMs, file: base + '.json', ...(result.nativeBlocked ? { nativeBlocked: true } : {}),
      ...(result.skipped ? { skipped: result.skipped } : {}), ...(result.recoveredBeforeCapture ? { recoveredBeforeCapture: true } : {}),
      ...(result.stackCertain === false ? { stackCertain: false, beatAfterStackMs: result.beatAfterStackMs } : {}), ...(result.partial ? { partial: true } : {}),
      ...(result.error ? { error: result.error } : {}), stack: (result.stack || []).slice(0, 8), busyPct: result.busyPct ?? null,
      top: (result.topTotal || []).slice(0, 5).map(([name]) => name) });
  }

  async function maybeCapture(stuckMs, episodeId) {
    capturing = true;
    try {
      if (Atomics.load(hb, 1) === 1) {
        if (debuggerNoted !== episodeId) { debuggerNoted = episodeId; log('main-hang-capture', { stuckMs, skipped: 'debugger-attached' }); }
        return;
      }
      if (await capturedToday() >= cfg.dailyCaptures) return;
      await capture(stuckMs, episodeId);
    } finally { capturing = false; }
  }

  setInterval(() => {
    const now = mono();
    for (const a of tracker.tick(now, Atomics.load(hb, 0))) {
      if (a.type === 'start') {
        cpu = { at: now, ms: cpuMs() };
        log('main-hang-start', { stuckMs: Math.round(a.stuckMs), rssMB: rssMB() });
      } else if (a.type === 'still') {
        log('main-hang-still', { stuckMs: Math.round(a.stuckMs), cpuPct: cpuPct(now), rssMB: rssMB() });
      } else if (a.type === 'end') {
        log('main-hang-end', { ms: Math.round(a.ms), cpuPct: cpuPct(now), captures: a.captures, ...(a.suspended ? { suspended: true } : {}) });
        cpu = null;
      } else if (a.type === 'capture') {
        if (capturing) tracker.retryCapture();
        else void maybeCapture(Math.round(a.stuckMs), a.episode).catch(() => {});
      }
    }
    tracker.done(mono());
  }, cfg.tickMs);
}

function workerSource() {
  return `'use strict';\nconst summarize = ${summarizeHangProfile.toString()};\nconst createTracker = ${createHangTracker.toString()};\n`
    + `(${hangWatchdogWorker.toString()})(require('node:worker_threads').workerData, summarize, createTracker);\n`;
}

// 启动看门狗：返回 { worker, stop }；关掉或起不来返回 null（绝不影响 Hub 启动）。
function startMainHangWatchdog({ dataDir, env = process.env, options = {}, log = null, WorkerImpl = null } = {}) {
  if (!dataDir || String(env.AI_HUB_MAIN_HANG_WATCHDOG || '').trim() === '0') return null;
  const cfg = { ...DEFAULTS, ...options };
  const sab = new SharedArrayBuffer(8);
  const hb = new Int32Array(sab);
  let worker;
  try {
    const W = WorkerImpl || require('worker_threads').Worker;
    worker = new W(workerSource(), { eval: true, workerData: { sab, pid: process.pid, cfg,
      dir: path.join(dataDir, 'diagnostics'), logFile: path.join(dataDir, 'logs', 'window-events.log') } });
  } catch (error) {
    try { log?.('main-hang-watchdog-off', { error: String(error?.message || error).slice(0, 200) }); } catch {}
    return null;
  }
  try { worker.unref(); } catch {}
  worker.on?.('error', error => { try { log?.('main-hang-watchdog-error', { error: String(error?.message || error).slice(0, 200) }); } catch {} });
  const inspectorUrl = (() => { try { const inspector = require('inspector'); return () => inspector.url(); } catch { return () => undefined; } })();
  const timer = setInterval(() => {
    Atomics.add(hb, 0, 1);
    Atomics.store(hb, 1, inspectorUrl() ? 1 : 0);
  }, cfg.beatMs);
  timer.unref?.();
  worker.once?.('exit', () => clearInterval(timer));
  return { worker, stop() { clearInterval(timer); try { worker.terminate(); } catch {} } };
}

module.exports = { startMainHangWatchdog, createHangTracker, summarizeHangProfile, workerSource, DEFAULTS };
