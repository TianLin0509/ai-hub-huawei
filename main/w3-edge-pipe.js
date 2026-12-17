'use strict';
// 不开本机调试端口、不写 DevToolsActivePort，别的程序无法连上这个带登录态的浏览器（设计审 Codex ⑦、Antigravity P1-10）。
//   - 先向 child-lifecycle 申请 edge 名额（全局同时 1 个），登记真正跑浏览器的进程号（不登记目录，回收时不会删持久资料）；
//   - 关闭：先经管道 Browser.close 让 Edge 正常退出（会话 Cookie 才会存盘），等资料锁释放、进程退出，超时再按进程树强杀；
//   - 管道在启动阶段就断了（个别机器上启动进程会把浏览器交给另一个进程）时，抛 code=W3_PIPE_UNSUPPORTED；
//     调用方短暂冷却后可重试，连续失败才停用登录中心。各功能可走旧路，中心不退回调试端口。
// 管道协议：每条消息是一段 JSON，以 \0 结尾；fd3 写给浏览器，fd4 读浏览器的回复和事件。
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const delay = ms => new Promise(r => { const t = setTimeout(r, ms); t.unref?.(); });

const MAX_BUF = 32 * 1024 * 1024;

function pipeConnection(proc, { sendMs = 15000, onEvent = null } = {}) {
  let id = 0, closed = false, buf = '';
  const pending = new Map();
  const listeners = new Set(onEvent ? [onEvent] : []);
  const finish = () => { if (closed) return; closed = true; for (const r of pending.values()) r({ closed: true }); pending.clear(); };
  proc.stdio[4].setEncoding?.('utf8');
  proc.stdio[4].on('data', chunk => {
    if (closed) return;
    buf += chunk;
    if (buf.length > MAX_BUF) { buf = ''; finish(); return; }
    let i;
    while ((i = buf.indexOf('\0')) >= 0) {
      const raw = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(raw); } catch { continue; }
      if (m.id && pending.has(m.id)) { const r = pending.get(m.id); pending.delete(m.id); r(m); continue; }
      for (const fn of listeners) { try { fn(m); } catch { /* 事件处理出错不影响连接 */ } }
    }
  });
  // 以读端 fd4 关闭为准判断连接断开：进程 exit 时管道里可能还有没读完的回复（复审 agy V2-P0-1）。
  proc.stdio[4].on('end', finish);
  proc.stdio[4].on('close', finish);
  proc.stdio[4].on('error', finish);
  proc.stdio[3].on('error', () => { /* 写端出错由 send 的 try 兜住；连接状态以读端为准 */ });
  function send(method, params = {}, ms = sendMs, sessionId = '') {
    if (closed) return Promise.resolve({ closed: true });
    id += 1; const n = id;
    return new Promise(resolve => {
      const t = setTimeout(() => { pending.delete(n); resolve({ timeout: true }); }, ms);
      t.unref?.();
      pending.set(n, m => { clearTimeout(t); resolve(m); });
      try { proc.stdio[3].write(JSON.stringify(sessionId ? { id: n, method, params, sessionId } : { id: n, method, params }) + '\0'); } catch { clearTimeout(t); pending.delete(n); resolve({ closed: true }); }
    });
  }
  return { send, on: fn => listeners.add(fn), off: fn => listeners.delete(fn), get closed() { return closed; }, close() { /* 管道随进程结束 */ } };
}

async function launchPipeEdge({ userDataDir, visible = false, appWindow = true, windowSize = '520,760', purpose = 'w3 登录', owner = '', env = process.env, logger = console,
  startWaitMs = 45000, maxLifeMs = 15 * 60000, gracefulMs = 8000, extraArgs = [], signal = null, slotWaitMs, slotPriority = false,
  lifecycle = null, spawnFn = spawn, edgePath = '', holds = null, findByDir = null, killTree = null, isAlive = null } = {}) {
  const eh = require('./edge-headless');
  const cl = require('../core/child-lifecycle');
  const life = lifecycle || cl.getChildLifecycle();
  const edge = edgePath || eh.findEdge(env);
  if (!edge) throw new Error('本机没有找到 Edge');
  const browserHolds = holds || (dir => require('../core/w3-login/profile-lock').defaultBrowserHolds(dir));
  const findLeft = findByDir || (process.platform === 'win32' ? eh.findByUserDataDir : async () => []);
  const release = await life.acquire('edge', { purpose, signal, waitMs: slotWaitMs, memWaitMs: 0, priority: !!slotPriority });
  let proc = null, regId = '', pid = 0, released = false, conn = null;
  let resolveClosed, retryTimer, closeJob;
  const whenClosed = new Promise(resolve => { resolveClosed = resolve; });
  const releaseOnce = () => {
    if (released) return;
    released = true;
    clearTimeout(retryTimer);
    try { release(); } finally { resolveClosed(); }
  };
  const launcherAlive = () => !!(proc?.pid && proc.exitCode === null && proc.signalCode == null && !proc.spawnError);
  const alive = () => pid && pid !== proc?.pid ? (isAlive || cl.pidAlive)(pid) : launcherAlive();
  const checkAbort = () => { if (signal?.aborted) throw Object.assign(new Error('已取消'), { code: 'ABORT_ERR' }); };
  try {
    checkAbort();
    fs.mkdirSync(userDataDir, { recursive: true });
    // Edge 带兼容性设置（如「以管理员身份运行」）：管道必断或起不来，先说清原因（登录面板给「一键取消」），不去硬起（core/browser-elevation.js）。
    { const c = require('../core/browser-elevation').compatOf(edge, { fresh: true }); if (c.where) throw Object.assign(new Error(`Edge 带兼容性设置（${c.layers.join(' ')}）`), { code: 'W3_EDGE_COMPAT', compatWhere: c.where }); }
    const mode = visible ? [`--window-size=${windowSize}`, appWindow ? '--app=about:blank' : 'about:blank'] : ['--headless=new', 'about:blank'];
    const args = ['--remote-debugging-pipe', `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--disable-background-mode', ...extraArgs, ...mode];
    try {
      proc = spawnFn(edge, args, { windowsHide: !visible, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    } catch (se) { // 同步报错（如 EFTYPE）与异步报错同一套日志码
      const code = require('../core/browser-elevation').isElevationError(se) ? 'W3_EDGE_COMPAT' : `W3_EDGE_SPAWN_${String(se.code || se.errno || 'ERR').replace(/[^\w-]/g, '')}`;
      throw Object.assign(new Error(`Edge 启动失败（${se.code || se.message}）`), { code });
    }
    proc.on('error', e => { proc.spawnError = e; });
    if (proc.pid) regId = life.register({ pid: proc.pid, kind: 'edge', purpose, owner, userDataDir: '', maxLifeMs });
    // 启动进程自己退出就立刻注销它那一条：之后这个进程号被复用也不会按它去结束（与 edge-headless 同做法，复审 agy V2-P0-1）。
    const launcherReg = regId;
    proc.once('exit', () => { if (launcherReg && regId === launcherReg && (!pid || pid === proc.pid)) { try { life.unregister(launcherReg, '进程已退出'); } catch { /* 已注销 */ } regId = ''; } });
    conn = pipeConnection(proc);
    // 等浏览器经管道应答。应答前断开由调用方记录为一次管道启动失败。
    const until = Date.now() + startWaitMs;
    let ver = null;
    while (Date.now() < until && !conn.closed) {
      checkAbort();
      ver = await conn.send('Browser.getVersion', {}, 3000);
      if (ver?.result) break;
      if (proc.spawnError) break;
      await delay(200);
    }
    checkAbort();
    if (!ver?.result) {
      if (proc.spawnError) {
        // 错误码进 w3-login.log（login failed / check failed 后那一段），一键反馈能分清是哪种起不来。
        const se = proc.spawnError;
        const code = require('../core/browser-elevation').isElevationError(se) ? 'W3_EDGE_COMPAT' : `W3_EDGE_SPAWN_${String(se.code || se.errno || 'ERR').replace(/[^\w-]/g, '')}`;
        throw Object.assign(new Error(`Edge 启动失败（${se.code || se.message}）`), { code });
      }
      throw Object.assign(new Error(conn.closed ? 'Edge 管道调试通道在启动时断开' : 'Edge 没有启动'), { code: conn.closed ? 'W3_PIPE_UNSUPPORTED' : 'W3_EDGE_START_TIMEOUT' });
    }
    const info = await conn.send('SystemInfo.getProcessInfo', {}, 5000);
    const b = (info?.result?.processInfo || []).find(p => p.type === 'browser');
    pid = Number.isInteger(b?.id) && b.id > 0 ? b.id : proc.pid;
    if (pid !== proc.pid) {
      if (regId) life.unregister(regId, '改认浏览器进程');
      regId = life.register({ pid, kind: 'edge', purpose, owner, userDataDir: '', maxLifeMs });
    }
  } catch (e) {
    if (proc?.pid) {
      await forceClose();
      if (!released) e.edgeClosed = whenClosed;
    } else releaseOnce();
    throw e;
  }

  // 强杀：按登记的进程树结束；结束失败不交还 edge 名额（复审 agy V2-P0-1：还活着的 Edge 不能让出名额给下一个）。
  // 之后按命令行含本资料目录再扫一遍（启动进程早退、浏览器交给别的进程时，按进程号的回收落不到它身上）。
  async function forceClose() {
    if (regId) {
      const id = regId;
      try { if (await (life.reclaimAsync ? life.reclaimAsync(id, '用完已关') : life.reclaim(id, '用完已关'))) regId = ''; } catch { /* 保留登记供重试 */ }
    } else if (launcherAlive()) { try { proc.kill(); } catch { /* 可能已退 */ } }
    const empty = await sweepLeftover();
    if (empty && !alive() && !launcherAlive() && !browserHolds(userDataDir)) {
      if (regId) life.unregister(regId, '已结束');
      regId = '';
      releaseOnce();
      return true;
    }
    if (!retryTimer) {
      retryTimer = setTimeout(() => { retryTimer = null; void close(); }, 5000);
      retryTimer.unref?.();
    }
    return false;
  }
  async function sweepLeftover() {
    try {
      const left = await findLeft(userDataDir);
      if (!left) return false;
      if (!left.length) return true;
      const pids = new Set(left.map(x => x.pid));
      const roots = left.filter(x => !pids.has(x.ppid)).map(x => x.pid);
      await Promise.all(roots.map(p => (killTree || cl.defaultKillTree)(p)));
      return (await findLeft(userDataDir))?.length === 0;
    } catch { return false; }
  }
  // 正常关：Browser.close → 等资料里 Edge 的 lockfile 释放、浏览器进程退出 → 超时再强杀。返回是否正常退出。
  async function closeBrowser() {
    if (released) return true;
    const until = Date.now() + gracefulMs;
    if (conn && !conn.closed) await conn.send('Browser.close', {}, Math.min(3000, gracefulMs));
    while (Date.now() < until && (alive() || launcherAlive() || browserHolds(userDataDir))) {
      await delay(250);
    }
    if (pid && !alive() && !launcherAlive() && !browserHolds(userDataDir)) {
      if (regId) life.unregister(regId, '已正常退出');
      regId = '';
      releaseOnce();
      return true;
    }
    logger.warn?.('[w3-login] Edge 没在期限内正常退出，按进程树结束');
    await forceClose();
    return false;
  }
  function close() {
    if (!closeJob) closeJob = closeBrowser().finally(() => { closeJob = null; });
    return closeJob;
  }
  return { conn, close, whenClosed, get cleanupPending() { return !released; }, get pid() { return pid; }, get closed() { return released || conn.closed || !alive(); }, mode: 'pipe' };
}

module.exports = { launchPipeEdge, pipeConnection };
