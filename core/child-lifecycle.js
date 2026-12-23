'use strict';
// Hub 子进程生命周期登记（2026-11-19，同事反馈 5.6.53 后台开出大量 Edge 进程、内存被撑满）。
// 起因（隔离压测实测）：无头 Edge 每个实例约 14 个进程、700+ MB；帖子、门户待办、考勤各开各的、没有总上限，
// 4 个同时跑就是 56 个 Edge 进程约 3 GB；考勤页卡死时调试协议请求没有超时，那个 Edge 一直挂到 Hub 退出。
// 这里统一做五件事：
//   1. 登记：每个后台子进程起来就记下 PID、启动时间、用途、归属、临时目录、最晚结束时间，写到数据目录 runtime/child-registry/hub-<Hub PID>.json（每个 Hub 只写自己那份，多开不互相覆盖）；
//   2. 名额：同一类（如 edge）同时最多 N 个，多出的排队，先到先得；
//   3. 超时强收：过了最晚结束时间还没结束的，按 PID 结束整棵进程树（taskkill /PID /T /F）并删临时目录；
//   4. 遗留清理：Hub 启动时只看自己登记过、且登记它的 Hub 进程已经不在的条目，PID 和启动时间都对得上才结束；
//   5. 内存保护：系统可用内存低于阈值时新的后台浏览器先等、等不到就这次不开（功能稍后自动重试），并先收掉闲着的实例。
// 本次直接启动的进程认子进程句柄，交接和遗留进程强收前核对创建时间。窗口一律隐藏（windowsHide）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFile } = require('child_process');

const awake = require('./w3-login/awake-time');
const START_TOLERANCE_MS = 5000;
const SYNC_PROBE_TIMEOUT_MS = 5000;
const wallNow = () => Date.now();
const UNVERIFIED_EDGE_WAIT_MS = 10000; // 从请求收尾起算，不能让系统查询的超时拖住名额
const RECENT_KEEP = 30;
// codeagent-print：后台 CodeAgent 单次问答（起名等，2026-11-23）。同时最多 2 个，超时按 PID 结束整棵树，Hub 重启按 PID + 启动时间清遗留。
const DEFAULT_LIMITS = { edge: 1, 'codeagent-print': 2 };
const DEFAULT_WATCH_MS = 15000;
const LOW_MEM_BYTES = 1.2 * 1024 ** 3;
const LOW_MEM_RATIO = 0.08;
// Windows 分层 Job Object 第 3 层（2026-11-23 P2，core/win32-job-qos.js）：这些类的子进程起来就各自装进一个盒子（task:<登记号>:<代>），
// 结束时连脱离父进程的孙进程一起收；原来按 PID 结束进程树照旧兜底。
// 无头 Edge 不进盒：嵌套盒里 Edge 本身工作正常（tests/unit-win32-job-qos.test.js 实测 15 个进程、调试端口正常），但 main/edge-headless.js
// 会在启动进程退出后改认接手的浏览器进程（先注销启动进程那条再登记新的），浏览器进程就在启动进程的盒子里，注销时结束盒子会把正在用的浏览器一起结束。
const DEFAULT_JOB_KINDS = ['codeagent-print'];
const JOB_EXIT_POLL_MS = 2000;
const JOB_EXIT_WAIT_MS = 10 * 60000;

function envLimit(env, kind, fallback) {
  const n = Number(env[`CLAUDE_HUB_${String(kind).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_MAX`]);
  return Number.isInteger(n) && n > 0 && n <= 8 ? n : fallback;
}

// 按 PID 结束整棵树。默认异步（2026-12-04）：原来 spawnSync taskkill 在主线程上同步等它结束（超时 10 秒），
// 内存紧张换页时一次就能把主进程卡住好几秒。返回 Promise<boolean>（taskkill 退出码 0 才算结束成功）。
const KILL_TREE_TIMEOUT_MS = 10000;
function killTreeNonWin(pid) {
  try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { return false; } }
  return true;
}
// Office／WPS 在跑时改走 office-safe-kill（跳过 Office 及其子树）：AI 打开的 PowerPoint 可能就在这棵树里（2026-12-05）。
async function defaultKillTree(pid, { spawnFn = spawn, timeoutMs = KILL_TREE_TIMEOUT_MS, sparing = require('./office-safe-kill').killTreeSparingOffice, isCurrent = null } = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (process.platform !== 'win32') return killTreeNonWin(pid);
  // 调用方换了 spawnFn（测试注入）就照它的来，只在默认实现下先走跳过 Office 的结束。
  if (spawnFn === spawn) {
    // 等 Office 保护快照期间也可能收到 exit。此时不再按旧 PID 做逐个结束或 taskkill。
    const spared = await sparing(pid, isCurrent ? { snapshot: async options => {
      const rows = await require('./office-safe-kill').snapshot(options);
      return isCurrent() ? rows : [];
    } } : undefined);
    if (isCurrent && !isCurrent()) return false;
    if (spared !== null) return spared;
  }
  return new Promise(resolve => {
    let child, settled = false;
    const done = ok => { if (settled) return; settled = true; clearTimeout(timer); resolve(ok); };
    const timer = setTimeout(() => { try { child?.kill(); } catch { /* 已退 */ } done(false); }, timeoutMs);
    timer.unref?.();
    try { child = spawnFn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); }
    catch { done(false); return; }
    child.on('error', () => done(false));
    child.on('exit', code => done(code === 0));
  });
}
// 同步版只留给「Hub 退出」这类必须当场收完的收尾（界面此时已不再响应用户）与同步 API（无头 Edge 的 closeSync）。
function defaultKillTreeSync(pid, { run = spawnSync } = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (process.platform !== 'win32') return killTreeNonWin(pid);
  const office = require('./office-safe-kill');
  const spared = office.killTreeSparingOfficeSync(pid, { snapshot: opts => office.snapshotSync({ ...opts, run }) });
  if (spared !== null) return spared;
  try {
    const r = run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: KILL_TREE_TIMEOUT_MS, stdio: 'ignore' });
    return r.status === 0;
  } catch { return false; }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// 从系统读进程创建时间，首次取样和强收复核使用相同精度。
function defaultProbeStarts(pids) {
  if (process.platform !== 'win32' || !pids.length) return Promise.resolve(new Map());
  const filter = pids.map(p => `ProcessId=${Number(p)}`).join(' OR ');
  const script = `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { '{0} {1}' -f $_.ProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }`;
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15000, encoding: 'utf8' }, (error, stdout) => {
      const out = new Map();
      if (!error) for (const line of String(stdout).split(/\r?\n/)) { const [pid, at] = line.trim().split(/\s+/).map(Number); if (pid > 0 && at > 0) out.set(pid, at); }
      resolve(out);
    });
  });
}

function probeStartSync(pid, timeout = SYNC_PROBE_TIMEOUT_MS) {
  if (process.platform !== 'win32') return 0;
  const script = "([DateTimeOffset](Get-CimInstance Win32_Process -Filter 'ProcessId=" + pid + "').CreationDate).ToUnixTimeMilliseconds()";
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout, encoding: 'utf8' });
  return r.status === 0 ? Number(r.stdout) || 0 : 0;
}

function removeDir(dir) {
  if (!dir) return true;
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }); return !fs.existsSync(dir); } catch { return false; }
}
// 运行中回收用异步删（2026-12-06 压测）：无头 Edge 的资料副本有几百个文件，rmSync 加重试会在主线程上同步等。
async function removeDirAsync(dir, logger = console) {
  if (!dir) return true;
  try { await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }); }
  catch (error) { logger.warn?.(`[child-lifecycle] 临时目录没删掉：${dir}（${error && (error.code || error.message)}）`); return false; }
  try { await fs.promises.access(dir); logger.warn?.(`[child-lifecycle] 临时目录删后仍在：${dir}`); return false; } catch { return true; }
}
// 资料副本里有登录 Cookie：第一次没删掉（Edge 刚退、文件还被占着）时过一会儿再删一次，不等 6 小时后的孤儿清理。
const DIR_RETRY_MS = 30000;

function createChildLifecycle({ dataDir = '', env = process.env, limits = {}, now = wallNow, killTree = defaultKillTree, killTreeSync = null, probeStarts = defaultProbeStarts, probeSync = probeStartSync, runSync = spawnSync,
  freeMem = () => os.freemem(), totalMem = () => os.totalmem(), watchMs = DEFAULT_WATCH_MS, logger = console, hubPid = process.pid,
  jobQos = () => require('./win32-job-qos').getWin32JobQos(), jobKinds = DEFAULT_JOB_KINDS } = {}) {
  // 测试注入的 killTree 同时用于同步收尾；默认时同步收尾用 defaultKillTreeSync。
  if (!killTreeSync) killTreeSync = killTree === defaultKillTree ? defaultKillTreeSync : killTree;
  const jobKindSet = new Set(jobKinds || []);
  const jobWatchTimers = new Set();
  const qos = () => { try { return (typeof jobQos === 'function' ? jobQos() : jobQos) || null; } catch { return null; } };
  // 结束盒子：根进程已退出立刻结束；还活着（调用方拿到结果先注销）就等它自己退出再结束，最多等 JOB_EXIT_WAIT_MS。
  function endJob(e, { now: immediate = false } = {}) {
    const key = e && e.jobKey;
    if (!key) return;
    e.jobKey = '';
    const q = qos();
    if (!q) return;
    if (immediate || !alive(e)) { q.terminate(key).catch(() => null); return; }
    const until = now() + JOB_EXIT_WAIT_MS;
    const timer = setInterval(() => {
      if (alive(e) && now() < until) return;
      clearInterval(timer);
      jobWatchTimers.delete(timer);
      q.terminate(key).catch(() => null);
    }, JOB_EXIT_POLL_MS);
    timer.unref?.();
    jobWatchTimers.add(timer);
  }
  // 每个 Hub 实例只写自己名下的一份（审查 P2-2：原来共用一个文件、各拿旧快照整份覆盖，A/B 双开会稳定丢掉对方的 Edge 登记）。
  // 启动清理时扫目录里所有份，外加旧版的单文件 runtime/child-registry.json。
  const dir = dataDir ? path.join(dataDir, 'runtime', 'child-registry') : '';
  const file = dir ? path.join(dir, `hub-${hubPid}.json`) : '';
  const legacyFile = dataDir ? path.join(dataDir, 'runtime', 'child-registry.json') : '';
  const lim = {};
  for (const [k, v] of Object.entries({ ...DEFAULT_LIMITS, ...limits })) lim[k] = envLimit(env, k, v);
  const entries = new Map(); // id → entry
  // 退出只累计同步子进程用时。默认用单调时钟，注入时钟时与其同步。
  const probeNow = now === wallNow ? () => performance.now() : now;
  let shutdown = null;
  const slots = new Map(); // kind → { used, queue: [] }
  const tickets = new Map(), recentSlots = [];
  // 管道启动失败时还没有接手者 PID。只计入核验限额，不构造可被回收的进程登记。
  const unverifiedScans = new Set();
  const recovery = (reason, ticket) => require('./w3-login/recovery').record(dataDir, reason, ticket.purpose, now() - ticket.since);
  const idleClosers = new Set();
  const recent = [];
  let lastTick = now(), lastSleep = awake.elapsedSleep();
  let seq = 0, watchTimer = null;
  // 同名文件已存在 = 上一个用过这个 PID 的 Hub 留下的（它已经不在了，PID 被我复用）：改名留给启动清理去收，不被我覆盖（审查 #3）。
  if (file && fs.existsSync(file)) { try { fs.renameSync(file, path.join(dir, `hub-${hubPid}-prev-${now()}.json`)); } catch { /* 改不了名就留着，启动清理照样会读 */ } }

  function writeEntries(target, list) {
    if (!list.length) { try { fs.unlinkSync(target); } catch { /* 本来就没有 */ } return; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: now(), hubPid, entries: list }), 'utf8');
    fs.renameSync(tmp, target);
  }
  function persist() {
    if (!file) return;
    try {
      writeEntries(file, [...entries.values()].map(e => ({ id: e.id, hubPid, pid: e.pid, startedAt: e.startedAt, registeredAt: e.registeredAt, processStart: e.processStart, kind: e.kind, purpose: e.purpose, owner: e.owner, userDataDir: e.userDataDir || '' })));
    } catch (e) { logger.warn?.('[child-lifecycle] 登记文件写不进去', e.code || e.message); }
  }
  // 目录里不属于我的登记文件（别的 Hub、上次崩掉的 Hub、PID 被我复用前的那个 Hub、旧版单文件）。
  function otherFiles() {
    const out = [];
    if (legacyFile && fs.existsSync(legacyFile)) out.push(legacyFile);
    let names = [];
    try { names = fs.readdirSync(dir); } catch { names = []; }
    for (const n of names) if (/^hub-\d+(?:-prev-\d+)?\.json$/.test(n) && path.join(dir, n) !== file) out.push(path.join(dir, n));
    return out;
  }
  function note(entry, reason, extra = {}) {
    recent.unshift({ at: now(), pid: entry.pid, kind: entry.kind, purpose: entry.purpose, reason, ...extra });
    recent.length = Math.min(recent.length, RECENT_KEEP);
  }

  function alive(e) {
    if (e.child && (e.exited || e.child.exitCode != null || e.child.signalCode != null)) return false;
    return pidAlive(e.pid);
  }
  function runDuringShutdown(exe, args, opts) {
    const budget = shutdown;
    const timeout = Math.floor(Math.min(opts.timeout, SYNC_PROBE_TIMEOUT_MS - budget.usedMs));
    if (timeout <= 0) return { status: null }; // 不能把 0 传给 spawnSync
    const start = probeNow();
    try { return runSync(exe, args, { ...opts, timeout, windowsHide: true }); }
    finally { budget.usedMs += Math.max(0, probeNow() - start); }
  }
  function stopEntry(e, sync) {
    if (!alive(e)) return false;
    // 已交接的启动器只关句柄。结束它的整棵树会绕过接手者自己的身份核验。
    if (e.child && e.hold) {
      try { return e.child.kill(); } catch { return false; }
    }
    if (sync) {
      if (!shutdown || killTreeSync !== defaultKillTreeSync) return killTreeSync(e.pid);
      // 不能截短 Office 快照：提前超时会写入全局失败缓存，影响后续服务的安全收尾。
      // 剩余时间不够完整核验时保留登记，只通过自启 Edge 的原句柄关闭。
      const canVerify = () => SYNC_PROBE_TIMEOUT_MS - shutdown.usedMs >= require('./office-safe-kill').SNAP_SYNC_TIMEOUT_MS;
      const killed = canVerify() && killTreeSync(e.pid, { run: runDuringShutdown });
      if (!killed && e.kind === 'edge' && e.child && !canVerify()) {
        try { return e.child.kill(); } catch { return false; }
      }
      return killed;
    }
    if (e.child && killTree === defaultKillTree) return killTree(e.pid, { isCurrent: () => entries.get(e.id) === e && alive(e) });
    return killTree(e.pid);
  }
  function register({ pid, child = null, kind = 'process', purpose = '', owner = '', userDataDir = '', maxLifeMs = 0, startedAt = now(), processStart = 0, requestClose = null } = {}) {
    if (!Number.isInteger(pid) || pid <= 0) return '';
    if (child && child.pid !== pid) throw new Error('子进程句柄与登记进程号不符');
    const id = `${kind}-${hubPid}-${++seq}`;
    const entry = { id, pid, child, kind, purpose, owner, userDataDir, startedAt, deadlineAt: maxLifeMs > 0 ? startedAt + maxLifeMs : 0, jobKey: '' };
    if (jobKindSet.has(kind)) { try { entry.jobKey = qos()?.assign(`task:${id}`, pid, { expectedStartMs: startedAt, maxStartMs: now() + 2000, layer: 'task' }) || ''; } catch { entry.jobKey = ''; } }
    entries.set(id, entry);
    if (child) {
      // exit 是本轮进程退出的凭据。启动器交接完成前尚未 track，不会提前还名额。
      child.once?.('exit', () => {
        entry.exited = true;
        unregister(id, '进程已退出');
      });
    } else if (kind === 'edge') {
      entry.registeredAt = now();
      entry.processStart = processStart;
      entry.requestClose = requestClose;
    }
    persist();
    ensureWatch();
    return id;
  }
  async function readStart(pid) {
    try { return (await probeStarts([pid])).get(pid) || 0; } catch { return 0; }
  }
  function rememberStart(e, at) {
    if (!(at > 0 && at <= e.registeredAt && Math.abs(at - e.startedAt) <= START_TOLERANCE_MS)) return false;
    e.processStart = at;
    if (e.ticket) e.ticket.processStart = at;
    persist();
    return true;
  }
  // 查询可能比关窗还慢。只让一个无法确认身份的进程在名额之外继续等待；
  // 保留原登记、退出通知和资料锁，直到真退出或核实 PID 已被复用。
  async function requestExit(close) {
    try { await close(); } catch { logger.warn?.('[child-lifecycle] 无法请求 Edge 正常退出'); }
  }
  function beginVerification(e) {
    if (e.verifyUntil || e.slotReturned || !(e.ticket || e.hold)) return;
    e.verifyUntil = now() + UNVERIFIED_EDGE_WAIT_MS;
    e.verifyTimer = setTimeout(() => {
      if (!entries.has(e.id)) return;
      if (!alive(e)) {
        unregister(e.id, '进程已自行退出');
        void removeDirAsync(e.userDataDir, logger);
      } else settleUnverified();
    }, UNVERIFIED_EDGE_WAIT_MS);
    e.verifyTimer.unref?.();
    if (e.requestClose) {
      void requestExit(e.requestClose);
      e.requestClose = null;
    }
    for (const launcher of e.ticket?.holds || []) {
      if (launcher.child) void reclaimAsync(launcher.id, '启动器收尾');
    }
  }
  function endVerification(e) {
    clearTimeout(e.verifyTimer);
    e.verifyUntil = 0;
  }
  function unverifiedLimitError() {
    return Object.assign(new Error(require('./w3-login/state').reasonText('edge-unverified')), { code: 'CHILD_EDGE_UNVERIFIED' });
  }
  function overdue() {
    return [...entries.values()].filter(e => (e.slotReturned || (e.verifyUntil && now() >= e.verifyUntil)) && alive(e))
      .concat([...unverifiedScans]);
  }
  function settleUnverified() {
    const waiting = overdue();
    if (waiting.length > 1) {
      for (const waiter of [...slot('edge').queue]) waiter.reject(unverifiedLimitError());
    }
    if (waiting.some(e => e.slotReturned)) return;
    for (const e of waiting) {
      const ticket = e.ticket || e.hold;
      if (!tickets.has(ticket.id) || (ticket.entry && ticket.entry !== e) || ticket.holds.size > (e.hold ? 1 : 0)) continue;
      e.slotReturned = true;
      endVerification(e);
      ticket.returnSlot();
      if (!unverifiedScans.has(e)) appendLog({ at: new Date(now()).toISOString(), event: 'edge-slot-returned', reason: '未能核实创建时间，保留登记继续核验', pid: e.pid, purpose: e.purpose });
      break;
    }
  }
  function gone(e, reason) {
    endVerification(e);
    if (e.hold) {
      e.hold.holds.delete(e);
      if (e.hold.requested) e.hold.release();
    }
    settleUnverified();
    const ticket = e.ticket;
    if (!ticket || ticket.entry !== e) return;
    ticket.entry = null;
    if (!ticket.closing) recovery(reason, ticket);
    // 资料可能仍被占用，调用方继续等锁；自己的子进程已退出就不再占浏览器名额。
    if (ticket.onGone?.() === false && !e.child) { ticket.pending = true; return; }
    ticket.release();
  }
  function unregister(id, reason = '用完已关') {
    const e = entries.get(id);
    if (!e) return false;
    entries.delete(id);
    endJob(e);
    note(e, reason);
    persist();
    gone(e, '进程退出');
    return true;
  }
  // 按 PID 结束整棵树并删临时目录，然后注销。
  // 结束失败（拒绝访问、taskkill 超时）时保留登记并标记，下一轮看门狗和下次启动还会再收（审查 #2）。
  // reclaim：同步（Hub 退出、无头 Edge 的 closeSync）；reclaimAsync：运行中的回收（看门狗超时），不在主线程上同步等 taskkill。
  function reclaim(id, reason = '回收') {
    const e = entries.get(id);
    if (!e) return false;
    if (!e.child && e.kind === 'edge' && alive(e)) {
      const budget = shutdown;
      if (budget?.attempted.has(e.pid)) return false;
      if (probeStarts !== defaultProbeStarts && probeSync === probeStartSync) {
        // 异步探针无法同步核对。交给异步回收，期间保留名额。
        void reclaimAsync(id, reason);
        return false;
      }
      // 每个 PID 只核验一轮；缺创建时间时仍需先取样再复核，防止进程号复用。
      budget?.attempted.add(e.pid);
      const until = budget ? null : now() + SYNC_PROBE_TIMEOUT_MS;
      const probe = () => {
        const remaining = budget ? SYNC_PROBE_TIMEOUT_MS - budget.usedMs : until - now();
        const timeout = Math.floor(Math.min(SYNC_PROBE_TIMEOUT_MS, remaining));
        if (timeout <= 0) return 0; // spawnSync 的 timeout=0 会无限等。
        if (!budget) return probeSync(e.pid, timeout);
        const start = probeNow();
        try { return probeSync(e.pid, timeout); }
        finally { budget.usedMs += Math.max(0, probeNow() - start); }
      };
      let at = probe();
      if (!e.processStart && rememberStart(e, at)) at = probe();
      if (!at || !e.processStart || e.processStart !== at) {
        e.failedAt = now();
        if (!at || !e.processStart) {
          budget?.unverified.add(e.pid);
          if (!budget || budget.usedMs < SYNC_PROBE_TIMEOUT_MS) beginVerification(e);
        }
        return false;
      }
      endVerification(e);
    }
    endJob(e, { now: true });
    const killed = stopEntry(e, true);
    return entries.get(id) !== e || afterKill(id, e, reason, killed);
  }
  async function reclaimAsync(id, reason = '回收') {
    const e = entries.get(id);
    if (!e) return false;
    // 退出已向接手者请求关窗。未退出的交给 shutdownSync 在同一时限内核验，
    // 不再串行等待运行期的 PowerShell 查询（每次最多 15 秒），也不提前注销。
    if (shutdown && !e.child && e.kind === 'edge' && alive(e)) return false;
    if (e.reclaiming) return e.reclaiming;
    // 管道关窗和巡检共用退避，避免两路分别启动系统查询。
    if (!e.child && e.kind === 'edge' && e.failedAt != null && alive(e)) {
      if (now() - e.failedAt < (e.retryMs || 30000)) return false;
      e.retryMs = Math.min(300000, (e.retryMs || 30000) * 3);
    }
    endJob(e, { now: true });
    e.reclaiming = (async () => {
      if (!e.child && e.kind === 'edge' && alive(e)) {
        beginVerification(e);
        let at = await readStart(e.pid);
        if (entries.get(id) !== e) return true;
        if (!e.processStart && rememberStart(e, at)) {
          at = await readStart(e.pid);
          if (entries.get(id) !== e) return true;
        }
        if (alive(e)) {
          if (at && (e.processStart ? e.processStart !== at : at > e.registeredAt)) {
            return unregister(id, '进程号已复用');
          }
          if (!at || !e.processStart) {
            e.failedAt = now();
            return false;
          }
        }
        endVerification(e);
      }
      let killed = false;
      try { killed = !!(await stopEntry(e, false)); } catch { killed = false; }
      if ((e.ticket || e.hold) && alive(e)) killed = false;
      const cleaned = alive(e) && !killed ? undefined : await removeDirAsync(e.userDataDir, logger);
      if (cleaned === false && e.userDataDir) retryRemoveLater(e.userDataDir);
      return entries.get(id) === e ? afterKill(id, e, reason, killed, cleaned) : true;
    })().finally(() => { delete e.reclaiming; });
    return e.reclaiming;
  }
  function afterKill(id, e, reason, killed, cleanedAlready) {
    if (alive(e) && (!killed || e.ticket || e.hold)) {
      e.failedAt = now(); e.deadlineAt = e.deadlineAt || now();
      note(e, reason + '（结束失败，稍后再试）', { killed: false });
      persist();
      return false;
    }
    const cleaned = cleanedAlready === undefined ? removeDir(e.userDataDir) : cleanedAlready;
    entries.delete(id);
    note(e, reason, { killed, cleaned });
    gone(e, '超期回收');
    persist();
    logger.info?.(`[child-lifecycle] ${reason}：${e.purpose || e.kind} pid=${e.pid}${killed ? ' 已结束进程树' : ''}`);
    return true;
  }
  function retryRemoveLater(dir) {
    const timer = setTimeout(() => { void removeDirAsync(dir, logger).then(ok => { if (ok) logger.info?.(`[child-lifecycle] 补删临时目录成功：${dir}`); }); }, DIR_RETRY_MS);
    timer.unref?.();
  }
  function watchTick() {
    const t = now();
    // 经过长时间无巡检的挂起，先查存活，再顺延原来的剩余时间。
    const gap = t - lastTick;
    const sleep = awake.elapsedSleep();
    const slept = sleep - lastSleep || (watchMs && gap > Math.max(120000, 4 * watchMs) ? gap : 0);
    lastSleep = sleep;
    lastTick = t;
    for (const ticket of tickets.values()) {
      if (slept) ticket.until += Math.min(slept, Math.max(0, t - ticket.since));
      if (!ticket.entry && !ticket.pending && !ticket.holds.size && !entries.has(ticket.launcher) && t >= ticket.until) {
        recovery('准备超时', ticket);
        ticket.expire.abort();
        ticket.release();
      }
    }
    for (const e of [...entries.values()]) {
      if (e.reclaiming) continue; // 正在异步回收：别和它抢着删目录、重复结束
      if (!alive(e)) { removeDir(e.userDataDir); unregister(e.id, '进程已自行退出'); continue; }
      if (slept && e.deadlineAt) { e.deadlineAt += Math.min(slept, Math.max(0, t - e.startedAt)); continue; }
      if (e.failedAt != null || (e.deadlineAt && t > e.deadlineAt)) void reclaimAsync(e.id, '超过最长运行时间，强制回收');
    }
    settleUnverified();
    if (memoryLow()) closeIdle('内存紧张');
    if (!entries.size && !tickets.size && watchTimer) { clearInterval(watchTimer); watchTimer = null; }
  }
  function ensureWatch() {
    if (watchTimer || !watchMs) return;
    lastTick = now();
    lastSleep = awake.elapsedSleep();
    watchTimer = setInterval(watchTick, watchMs);
    watchTimer.unref?.();
  }

  function memory() {
    const free = Number(freeMem()) || 0, total = Number(totalMem()) || 0;
    const threshold = Math.max(LOW_MEM_BYTES, total * LOW_MEM_RATIO);
    return { freeMB: Math.round(free / 1048576), totalMB: Math.round(total / 1048576), thresholdMB: Math.round(threshold / 1048576), low: total > 0 && free < threshold };
  }
  function memoryLow() { return memory().low; }
  function lowMemoryError() {
    const { low, freeMB } = memory();
    return low ? Object.assign(
      new Error(`电脑可用内存只剩 ${(freeMB / 1024).toFixed(1)} GB，这次先不开后台浏览器，稍后自动重试`),
      { code: 'CHILD_LOW_MEMORY', freeMB },
    ) : null;
  }
  function onIdleClose(fn) { idleClosers.add(fn); return () => idleClosers.delete(fn); }
  function closeIdle(reason) { for (const fn of idleClosers) { try { fn(reason); } catch { /* 下一轮再收 */ } } }

  function slot(kind) { if (!slots.has(kind)) slots.set(kind, { used: 0, queue: [] }); return slots.get(kind); }
  // 申请一个名额：拿到返回 release()；排队超过 waitMs 或内存一直紧张时抛错（带 code，功能侧照常记一次失败、稍后自动重试）。
  // priority：用户亲手点的登录（2026-12-17，日志里后台 Edge 排队超时最多）：排到所有后台等待者前面（同为优先的按先来后到），
  // 优先登录等满 15 秒后只请求已声明可重试的后台读取让出。
  async function acquire(kind, { purpose = '', owner = '', maxLifeMs = 60000, onYield = null, onWait = null, yieldAfterMs = 15000, waitMs = 10 * 60000, memWaitMs = 120000, signal = null, priority = false } = {}) {
    const s = slot(kind), limit = lim[kind] || Infinity;
    const rejectLowMemory = error => {
      note({ pid: 0, kind, purpose }, '内存紧张，这次没开', { freeMB: error.freeMB });
      throw error;
    };
    if (kind === 'edge' && memWaitMs === 0) {
      const error = lowMemoryError();
      if (error) rejectLowMemory(error);
    }
    if (signal?.aborted) throw Object.assign(new Error('已取消'), { code: 'ABORT_ERR' }); // 入队前已取消：不占队位（复审 Codex 限制）
    if (kind === 'edge' && overdue().length > 1) throw unverifiedLimitError();
    if (s.used >= limit) {
      const queued = new Promise((resolve, reject) => {
        const waiter = { resolve, purpose, at: now(), priority: !!priority };
        const waited = waitMs >= 60000 ? `${Math.round(waitMs / 60000)} 分钟` : `${Math.max(1, Math.round(waitMs / 1000))} 秒`;
        let yieldTimer;
        const finish = error => {
          const i = s.queue.indexOf(waiter);
          if (i >= 0) s.queue.splice(i, 1);
          clearTimeout(timer);
          yieldTimer?.cancel();
          signal?.removeEventListener?.('abort', abort);
          if (error) reject(error); else resolve();
        };
        const abort = () => finish(Object.assign(new Error('已取消'), { code: 'ABORT_ERR' }));
        const timer = setTimeout(() => finish(Object.assign(new Error('后台浏览器正被别的功能占用，排队超过' + waited + '，稍后自动重试'), { code: 'CHILD_QUEUE_TIMEOUT' })), waitMs);
        waiter.resolve = () => finish();
        waiter.reject = finish;
        signal?.addEventListener?.('abort', abort, { once: true });
        if (priority && kind === 'edge') {
          const current = () => [...tickets.values()].filter(t => t.kind === kind && !t.closing);
          const readers = current().filter(t => t.onYield);
          onWait?.(readers.length ? 'read' : 'protected');
          yieldTimer = awake.after(() => {
            if (s.queue[0] !== waiter) return;
            const ticket = current().find(t => t.onYield);
            if (!ticket) return;
            recovery('让出名额', ticket);
            ticket.onYield();
          }, Math.max(0, yieldAfterMs));
        }
        if (priority) { let i = 0; while (i < s.queue.length && s.queue[i].priority) i += 1; s.queue.splice(i, 0, waiter); } else s.queue.push(waiter);
      });
      // 先排上队再请闲着的实例收掉：它一交还名额，排在第一个的就拿到。
      closeIdle(`${purpose || kind} 在排队`);
      await queued;
    } else s.used += 1;
    // 拿到名额后再看内存：紧张就先收闲着的实例、等一会儿；一直紧张就放弃这次。
    if (kind === 'edge' && memoryLow()) {
      closeIdle('内存紧张');
      const until = now() + memWaitMs;
      while (memoryLow() && now() < until && !signal?.aborted) await new Promise(r => { const t = setTimeout(r, 5000); t.unref?.(); });
      const error = lowMemoryError();
      if (error) {
        release(kind);
        rejectLowMemory(error);
      }
    }
    if (signal?.aborted) { release(kind); throw Object.assign(new Error('已取消'), { code: 'ABORT_ERR' }); }
    if (kind !== 'edge') {
      let released = false;
      return () => { if (!released) { released = true; release(kind); } };
    }
    const id = 'slot-' + hubPid + '-' + (++seq);
    const since = now();
    const ticket = { id, kind, owner: owner || purpose || kind, purpose, since, until: since + maxLifeMs,
      pid: 0, processStart: 0, holds: new Set(), expire: new AbortController(), onYield };
    ticket.returnSlot = () => {
      if (!tickets.delete(id)) return;
      ticket.endedAt = now();
      recentSlots.unshift({ id, owner: ticket.owner, purpose, since, until: ticket.until, endedAt: ticket.endedAt,
        pid: ticket.pid, processStart: ticket.processStart });
      if (recentSlots.length > 10) recentSlots.pop();
      release(kind);
    };
    let scan;
    const giveBack = () => {
      if (ticket.entry || ticket.holds.size) { ticket.requested = true; return; }
      if (unverifiedScans.delete(scan)) settleUnverified();
      ticket.returnSlot();
    };
    ticket.release = giveBack;
    tickets.set(id, ticket);
    ensureWatch();
    giveBack.id = id;
    giveBack.launching = entryId => { ticket.launcher = entryId; };
    // 一份名额可能关联多个进程；提前归还只允许剩一个且身份核验超时的接手者。
    giveBack.hold = entryId => {
      const e = entries.get(entryId);
      if (!e || !tickets.has(id)) return;
      ticket.holds.add(e);
      e.hold = ticket;
      e.userDataDir = '';
      persist();
    };
    giveBack.pending = () => { ticket.pending = true; };
    giveBack.unverifiedScan = (timedOut = false) => {
      if (!scan && tickets.has(id) && !ticket.entry && !ticket.holds.size && !entries.has(ticket.launcher)) {
        scan = { ticket, purpose };
        unverifiedScans.add(scan);
        settleUnverified();
      }
      if (timedOut && scan && !scan.logged) {
        scan.logged = true;
        appendLog({ at: new Date(now()).toISOString(), event: 'edge-scan-unverified', purpose,
          slotReturned: !!scan.slotReturned, reason: '未能确认登录资料空闲，保留资料锁继续核验' });
      }
    };
    giveBack.hasHolds = () => ticket.holds.size > 0;
    giveBack.signal = ticket.expire.signal;
    giveBack.prepareTimeout = () => { if (tickets.has(id)) recovery('准备超时', ticket); };
    giveBack.closing = () => { ticket.closing = true; };
    giveBack.track = (entryId, onGone) => {
      const e = entries.get(entryId);
      if (!e || !tickets.has(id)) return false;
      e.ticket = ticket;
      Object.assign(ticket, { entry: e, pid: e.pid, processStart: e.processStart || 0, until: e.deadlineAt || ticket.until, onGone });
      return true;
    };
    giveBack.extend = ms => {
      if (ticket.entry) ticket.until = ticket.entry.deadlineAt = now() + ms;
    };
    return giveBack;
  }
  function release(kind) {
    const s = slot(kind);
    const next = s.queue.shift();
    if (next) next.resolve(); else s.used = Math.max(0, s.used - 1);
  }

  // 启动时清理遗留：扫所有不属于我的登记文件，只认登记它的 Hub 已不在的条目；PID 活着且启动时间对得上才结束。
  // 别的 Hub 还在运行的那份文件原样不动（它自己维护）。
  // minAgeMs：定期巡检时只收运行超过这么久的（刚起不久的可能是别的 Hub 正要接管的，留给下一轮）；启动清理为 0。
  async function reclaimOrphans({ minAgeMs = 0, reason = '' } = {}) {
    if (!file) return { checked: 0, killed: 0, cleaned: 0, reclaimed: [] };
    const reclaimed = [];
    const groups = [];
    for (const f of otherFiles()) {
      let saved;
      try { saved = JSON.parse(fs.readFileSync(f, 'utf8')).entries || []; } catch { continue; }
      const owner = (path.basename(f).match(/^hub-(\d+)(-prev-)?/) || []);
      const ownerPid = Number(owner[1]);
      if (ownerPid && !owner[2] && ownerPid !== hubPid && pidAlive(ownerPid)) continue; // 活着的别的 Hub 的那份
      const stale = [], alive = [];
      for (const e of saved) {
        if (!e || !Number.isInteger(e.pid)) continue;
        // 同 PID 的条目不可能是我登记的（我只写自己那份），说明是 PID 被我复用前的那个 Hub 留下的。
        if (e.hubPid !== hubPid && pidAlive(e.hubPid)) alive.push(e); else stale.push(e);
      }
      groups.push({ f, stale, alive, keep: [] });
    }
    const allStale = groups.flatMap(g => g.stale);
    const live = allStale.filter(e => pidAlive(e.pid) && !(minAgeMs > 0 && now() - (Number(e.startedAt) || now()) < minAgeMs));
    const starts = live.length ? await probeStarts([...new Set(live.map(e => e.pid))]) : new Map();
    let killed = 0, cleaned = 0;
    for (const g of groups) {
      for (const e of g.stale) {
        if (minAgeMs > 0 && pidAlive(e.pid) && now() - (Number(e.startedAt) || now()) < minAgeMs) { g.keep.push(e); continue; }
        const at = starts.get(e.pid);
        // 进程还活着却没查到启动时间（查询失败）：这次不动，留到下次再核对，不丢记录。
        if (!at && pidAlive(e.pid)) { g.keep.push(e); continue; }
        // 退出前没采到精确时间时，沿用首次取样的登记上界，排除几秒内复用 PID 的新进程。
        const same = at && (e.processStart ? at === e.processStart :
          e.startedAt && (e.registeredAt == null || at <= e.registeredAt) && Math.abs(at - e.startedAt) <= START_TOLERANCE_MS);
        if (same && !(await killTree(e.pid)) && pidAlive(e.pid)) { g.keep.push(e); continue; }
        if (same) { killed += 1; reclaimed.push({ pid: e.pid, kind: e.kind, purpose: e.purpose || '', ageMin: Math.round((now() - e.startedAt) / 60000) }); }
        if (e.userDataDir && removeDir(e.userDataDir)) cleaned += 1;
        note(e, same ? (reason || '上次 Hub 遗留，已结束') : '上次 Hub 遗留（进程已不在或号码被复用，只清目录）', { killed: !!same });
        if (same) appendLog({ at: new Date(now()).toISOString(), event: 'orphan-reclaimed', reason: reason || 'startup', pid: e.pid, startedAt: e.startedAt, kind: e.kind, purpose: e.purpose || '', ownerHubPid: e.hubPid || null });
      }
      try { writeEntries(g.f, [...g.alive, ...g.keep]); } catch (e) { logger.warn?.('[child-lifecycle] 遗留登记写不回去', e.code || e.message); }
    }
    if (killed || cleaned) logger.info?.(`[child-lifecycle] ${reason || '启动清理'}：遗留 ${allStale.length} 条，结束 ${killed} 个进程树，删 ${cleaned} 个临时目录`);
    return { checked: allStale.length, killed, cleaned, reclaimed };
  }

  // 定期巡检孤儿（2026-12-03 黄区真机：一个后台单次问答进程在登记它的 Hub 不在后挂了 10 天、约 1 GB）。
  // 只收「登记过（PID + 启动时间）、登记它的 Hub 已不在、运行超过 minAgeMs」的；没人读它的输出，留着只占内存。
  // 每收一个写一行日志（logs/child-lifecycle.log），并回调给界面一行提示。
  let orphanTimer = null;
  function startOrphanSweep({ intervalMs = 10 * 60000, minAgeMs = 30 * 60000, onReclaimed = null } = {}) {
    if (orphanTimer || !file || !intervalMs) return;
    orphanTimer = setInterval(() => {
      void reclaimOrphans({ minAgeMs, reason: '登记它的 Hub 已不在且运行超过 30 分钟，按孤儿回收' }).then(r => {
        if (r.reclaimed.length && typeof onReclaimed === 'function') { try { onReclaimed(r.reclaimed); } catch { /* 提示失败不影响回收 */ } }
      }).catch(error => logger.warn?.('[child-lifecycle] 孤儿巡检失败', error.message));
    }, intervalMs);
    orphanTimer.unref?.();
  }
  function appendLog(row) {
    if (!dataDir) return;
    try { require('./log-rotate').appendRotating(path.join(dataDir, 'logs', 'child-lifecycle.log'), JSON.stringify(row) + '\n'); } catch { /* 日志写不进不影响回收 */ }
  }

  function beginShutdown() {
    shutdown ??= { usedMs: 0, attempted: new Set(), unverified: new Set() };
    for (const e of entries.values()) {
      if (!e.child && e.kind === 'edge' && e.requestClose && alive(e)) {
        const close = e.requestClose;
        e.requestClose = null;
        void requestExit(close);
      }
    }
  }
  function cancelShutdown() {
    shutdown = null;
  }
  // 核验、Office 保护快照和 taskkill 共用时限，仍遍历全部登记。
  function shutdownSync() {
    beginShutdown();
    const ordered = [...entries.values()].sort((a, b) => Number(a.kind === 'edge') - Number(b.kind === 'edge'));
    for (const { id } of ordered) reclaim(id, 'Hub 退出');
    if (shutdown.unverified.size) appendLog({ at: new Date(now()).toISOString(), event: 'shutdown-unverified',
      count: shutdown.unverified.size, reason: '退出时未核实进程身份，保留登记供下次启动清理' });
    for (const timer of jobWatchTimers) clearInterval(timer);
    jobWatchTimers.clear();
    if (orphanTimer) { clearInterval(orphanTimer); orphanTimer = null; }
    if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
  }

  function status() {
    const t = now();
    const active = [...entries.values()].filter(e => !e.hold || !e.hold.entry).map(e => ({ pid: e.pid, kind: e.kind, purpose: e.purpose, owner: e.owner, jobKey: e.jobKey || '', ageSec: Math.round((t - e.startedAt) / 1000), deadlineInSec: e.deadlineAt ? Math.round((e.deadlineAt - t) / 1000) : null }));
    const queued = {}, used = {};
    for (const [k, s] of slots) { queued[k] = s.queue.length; used[k] = s.used; }
    const leases = [...tickets.values()].map(({ id, kind, owner, purpose, since, until, pid, processStart, onYield, holds }) =>
      ({ id, kind, owner, purpose, since, until, pid, processStart, auxiliaryPids: [...holds].map(e => e.pid), readOnly: !!onYield }));
    return { leases, recentSlots: recentSlots.slice(), ok: true, limits: { ...lim }, used, queued, active, recent: recent.slice(0, 10), memory: memory() };
  }

  return { register, unregister, reclaim, reclaimAsync, acquire, onIdleClose, closeIdle, memory, lowMemoryError, reclaimOrphans, startOrphanSweep, beginShutdown, cancelShutdown, shutdownSync, status, watchTick, file, dir };
}

let shared = null;
function initChildLifecycle(opts = {}) { if (shared) shared.shutdownSync(); shared = createChildLifecycle(opts); return shared; }
function getChildLifecycle() { if (!shared) shared = createChildLifecycle({}); return shared; }

module.exports = { createChildLifecycle, removeDirAsync, initChildLifecycle, getChildLifecycle, defaultKillTree, defaultKillTreeSync, pidAlive, START_TOLERANCE_MS, UNVERIFIED_EDGE_WAIT_MS };
