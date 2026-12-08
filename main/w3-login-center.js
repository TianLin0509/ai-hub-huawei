'use strict';
// w3 登录中心（2026-12-06，设计 v2）：HUB-H 自己的一份持久 Edge 资料，登录一次，门户、会议室、考勤、内源等功能共用。
// 依据：12-05 黄区实测——门户 w3 登录一次后会议室、内源直接复用；资料开「继续上次浏览」后跨重启仍是登录态；
// w3 单点登录寿命约 4–5 小时（用不用都一样）；开了 xGate 免密的空白资料约 10 秒自动登上。
// 原则：
//   - 不复制、不读用户自己的 Edge 资料；不读密码、不往页面注入任何输入；日志只记状态类别与时间；
//   - 持久资料的默认上下文只用来「登录 / 确认 w3」；各功能页面一律在同一浏览器新建的临时上下文里打开，
//     只在内存里把单点 Cookie 搬进去，用完销毁——内源等站点写进 localStorage 的令牌不会落到磁盘（设计审 Codex P0）；
//   - Edge 只按需启动（全局 edge 名额同时 1 个），用完先正常关闭（会话 Cookie 才会存盘）再兜底强杀；不常驻；
//   - 后台静默确认只更新状态、不转圈、不弹窗；用户点「登录 w3」才起可见的 Edge 小窗；
//   - 不向渲染进程、插件、Agent 暴露在资料里执行脚本或取令牌的能力：IPC 只有状态与登录、退出类动作。
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const W = require('../core/w3-login/state');
const P = require('../core/w3-login/profile');
const C = require('../core/w3-login/cookies');
const { acquireProfileLock, sweepStaleLocks, defaultBrowserHolds } = require('../core/w3-login/profile-lock');

const delay = ms => new Promise(r => { const t = setTimeout(r, ms); t.unref?.(); });
const LOGIN_MAX_MS = 5 * 60000;
const LOGIN_AUTOMATIC_MS = 60000;
const FIRST_CHECK_MS = 25000;
const SILENT_EVERY_MS = 60 * 60000;
const LOW_MEMORY_RETRY_MS = 60000;
const PANEL_CHECK_COOLDOWN_MS = 60000;
const IDLE_CLOSE_MS = 10000;
const FEATURE_LOCK_WAIT_MS = 4000;
const PIPE_RETRY_MS = 60000;
const FEATURE_RECHECK_DELAY_MS = 5000;
const LOG_FILE = 'w3-login.log';
const XGATE_PATTERNS = ['*://localhost:18080/*', '*://127.0.0.1:18080/*', '*://[::1]:18080/*'];
// xGate 免密成功的证据：页面向本机 18080 发的请求拿到 2xx 应答（只看地址与状态码，不读内容）。
const XGATE_URL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]):18080\//i;
// 免密请求在途最多算「尝试中」这么久（见 monitorPortal）。
const XGATE_PENDING_MS = 20000;
const INPUT_WORLD = 'hubW3LoginObservation';
const INPUT_BINDING = 'hubW3UserInteraction';
const WATCH_INPUT_JS = `(() => {
  let seen = false;
  for (const type of ['keydown', 'input', 'pointerdown']) addEventListener(type, event => {
    if (seen || !event.isTrusted) return;
    seen = true;
    globalThis.${INPUT_BINDING}('');
  }, { capture: true, passive: true });
})()`;
const ACCOUNT_PATH = '/next/service/rest/my/w3account/v1/account/zh?profile=1&version=1&usergroup=1';
// 页面状态采样：只读「有没有可交互密码框、是否在 xGate 免密尝试态、正文长度、当前地址」，不读页面内容，也不读密码框的值（复审 agy V2-P1-3）。
const SAMPLE_JS = `(() => { const pws = [...document.querySelectorAll('input[type=password]')].filter(e => e.offsetWidth > 0 && e.offsetHeight > 0 && !e.disabled);
  const t = (document.body && document.body.innerText || '');
  return JSON.stringify({ pwd: pws.length > 0, xgateTrying: /xGate/i.test(t.slice(0, 2000)) && /尝试|trying/i.test(t.slice(0, 2000)),
    textLen: t.length, href: location.href }); })()`;
const ACCOUNT_JS = `fetch(${JSON.stringify(ACCOUNT_PATH)}, { headers: { 'X-Requested-With': 'XMLHttpRequest' }, credentials: 'include', redirect: 'error' })
  .then(r => r.ok ? r.json() : null).then(a => !!(a && a.uid)).catch(() => false)`;
const JWT_RE = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/;

function hostOf(u) { try { return new URL(u).host.toLowerCase(); } catch { return ''; } }
// 一次确认的判定证据（只有类别、域名与计数）：最后停在哪个站、见没见过密码框、免密请求发了几次、成没成、失败类别码。
function evidenceOf(o) {
  return `host=${o.lastHost || '-'} pwbox=${o.sawPwd ? 1 : 0} xreq=${o.attempts}${o.xgateOk ? ' xok=1' : ''}${o.failures.length ? ` xfail=${o.failures.join(',')}` : ''}`;
}
function originOf(u) { try { return new URL(u).origin; } catch { return ''; } }
const abortError = () => Object.assign(new Error('已取消'), { code: 'ABORT_ERR' });
async function untilAbort(signal, run) {
  if (signal.aborted) throw abortError();
  let abort;
  const cancelled = new Promise((_, reject) => { abort = () => reject(abortError()); });
  signal.addEventListener('abort', abort, { once: true });
  try { return await Promise.race([cancelled, run()]); }
  finally { signal.removeEventListener('abort', abort); }
}

function createW3LoginCenter({
  dataDir, env = process.env, sendToRenderer = () => {}, logger = console,
  portalUrl = () => '', testHooks = false, useAccount = true,
  launchBrowser = null, probeXgate = null, lifecycle = null, browserHolds = defaultBrowserHolds,
  now = Date.now, timers = { setTimeout, clearTimeout, setInterval, clearInterval },
  openxPending = () => null, pollMs = 500, judgeOpts = {}, lockOpts = {},
  loginMaxMs = LOGIN_MAX_MS, loginAutomaticMs = LOGIN_AUTOMATIC_MS,
} = {}) {
  const files = P.paths(dataDir);
  const bus = new EventEmitter();
  const probe = probeXgate || (() => {
    if (testHooks && env.AI_HUB_W3_TEST_XGATE === 'absent') return Promise.resolve('absent');
    return require('../core/company-xgate').probeXgate();
  });
  const blockXgate = !!testHooks && env.AI_HUB_W3_TEST_BLOCK_XGATE === '1';
  const loginHeadless = !!testHooks && env.AI_HUB_W3_TEST_LOGIN_HEADLESS === '1';
  const edgeLifecycle = () => lifecycle || require('../core/child-lifecycle').getChildLifecycle();
  let pipeBroken = false, pipeFailures = 0, retryPipeAt = 0;
  const startBrowser = async opts => {
    if (pipeBroken || now() < retryPipeAt) throw Object.assign(new Error('管道调试通道不可用'), { code: pipeBroken ? 'W3_PIPE_UNSUPPORTED' : 'W3_PIPE_RETRY' });
    try {
      const browser = await (launchBrowser || (o => require('./w3-edge-pipe').launchPipeEdge({ ...o, lifecycle })))(opts);
      pipeFailures = retryPipeAt = 0;
      return browser;
    } catch (e) {
      if (e.code === 'W3_PIPE_UNSUPPORTED') {
        pipeFailures += 1;
        retryPipeAt = now() + PIPE_RETRY_MS;
        if (pipeFailures < 2) e.code = 'W3_PIPE_RETRY';
        else {
          pipeBroken = true;
          log('pipe unsupported, center disabled for this run (no port fallback)');
          try { writeRoomFlag?.(); } catch { /* 下一次续租会写入 */ }
        }
      } else if (e.code !== 'ABORT_ERR') {
        pipeFailures = retryPipeAt = 0;
      }
      throw e;
    }
  };

  let status = { ...W.initialStatus(P.readJson(files.state, {})), bgChecking: false };
  let settings = { silentCheck: true, enabled: true, ...(P.readJson(path.join(files.root, 'settings.json'), {}) || {}) };
  let queue = Promise.resolve();
  let live = null;            // 当前开着的 Edge：{ browser, conn, lock, visible, sessions, idleTimer, defaultContext }
  let pendingClose = null;
  let logoutJob = null;
  let stopJob = null;
  let stopping = false;
  const stopSignal = new AbortController();
  let signOut = new AbortController();
  if (status.paused) signOut.abort();
  let loginJob = null;        // 进行中的登录：{ promise, abort }
  let checkAbort = null;      // 进行中的确认（登录时抢占它）
  let silentTimers = [];
  let lowMemoryRetry = null;
  let lastPanelCheckAt = 0;
  let lastErrorAt = -Infinity;
  let recoveryTimer = null, lastRecoveryAt = -Infinity;
  let writeRoomFlag = null, roomAck = null, roomQuiet = null;

  function enabled() {
    if (stopping || env.AI_HUB_W3_CENTER === '0' || pipeBroken) return false;
    if (env.AI_HUB_W3_CENTER === '1') return true;
    return settings.enabled !== false;
  }

  function log(line) {
    try {
      const { redact } = require('../core/hub-feedback');
      require('../core/log-rotate').appendRotating(path.join(dataDir, 'logs', LOG_FILE), `${new Date(now()).toISOString()} ${redact(line)}\n`, { maxBytes: 256 * 1024 });
    } catch { /* 日志失败不影响功能 */ }
  }
  if (testHooks && (blockXgate || loginHeadless || env.AI_HUB_W3_TEST_XGATE)) log('TEST HOOKS ACTIVE');
  else if (env.AI_HUB_W3_TEST_BLOCK_XGATE || env.AI_HUB_W3_TEST_LOGIN_HEADLESS || env.AI_HUB_W3_TEST_XGATE) log('test hooks refused (not an isolated test instance)');

  function publicStatus() {
    let pending = null;
    try { pending = openxPending(); } catch { pending = null; }
    const p = pending && typeof pending === 'object' ? pending : { count: pending };
    return { ...status, enabled: enabled(), silentCheck: settings.silentCheck !== false, testHooks: !!(testHooks && (blockXgate || loginHeadless)),
      openxPending: Number.isFinite(p.count) ? p.count : null, openxReconciling: !!p.reconciling, tone: W.pillTone(status, now()) };
  }
  function setStatus(next) {
    const prev = status;
    status = next;
    try { P.writeJsonAtomic(files.state, W.persistable(status)); } catch { /* 下次再存 */ }
    if (prev.state !== next.state || prev.reason !== next.reason || prev.xgate !== next.xgate) log(`state ${prev.state}->${next.state} reason=${next.reason || '-'} xgate=${next.xgate}`);
    const pub = publicStatus();
    try { sendToRenderer('w3-login:state', pub); } catch { /* 窗口未就绪 */ }
    bus.emit('state', pub);
    if (prev.state !== 'ok' && next.state === 'ok') { try { writeRoomFlag?.(); } catch { /* 组件目录未就绪 */ } bus.emit('login-ok', pub); }
  }
  const apply = action => {
    const at = now();
    if (action.type === 'result') lastErrorAt = action.outcome === 'error' && !['pipe-retry', 'low-memory'].includes(action.reason) ? at : -Infinity;
    if (action.type === 'result' && action.outcome === 'ok') clearLowMemoryRetry();
    setStatus({ ...W.reduce(status, { at, ...action }), bgChecking: action.type === 'result' ? false : status.bgChecking });
  };

  // 同一时刻只有一件事用这份资料：排队执行。
  function exclusive(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  }

  // ---------- Edge 实例 ----------
  function reusableEdge(visible) {
    return live && live.visible === visible && !live.browser.closed ? live : null;
  }
  function memoryErrorForOpen(visible) {
    return reusableEdge(visible) ? null : edgeLifecycle().lowMemoryError?.();
  }
  async function openEdge({ visible, signal = null, waitMs = 60000 }) {
    if (signal?.aborted || stopping) throw Object.assign(new Error('已取消'), { code: 'ABORT_ERR' });
    if (pendingClose) throw Object.assign(new Error('Edge 仍占用登录资料'), { code: 'W3_CLOSE_INCOMPLETE' });
    const reusable = reusableEdge(visible);
    if (reusable) { if (reusable.idleTimer) { timers.clearTimeout(reusable.idleTimer); reusable.idleTimer = null; } return reusable; }
    const memoryError = memoryErrorForOpen(visible);
    if (memoryError) throw memoryError;
    if (!await closeEdge()) throw Object.assign(new Error('Edge 仍占用登录资料'), { code: 'W3_CLOSE_INCOMPLETE' });
    sweepStaleLocks(files.lock);
    const lock = await acquireProfileLock(files.lock, { owner: 'hub', waitMs, profileDir: files.profile, browserHolds, signal, ...lockOpts });
    let browser = null;
    try {
      if (browserHolds(files.profile)) throw Object.assign(new Error('登录资料正被占用'), { code: 'W3_PROFILE_BUSY' });
      P.sweepBroken(dataDir);
      // 只有明确损坏证据才重建（负责人决定 ②）；重建前确认没有浏览器占着这份资料，改名失败就报占用、不硬删。
      const broken = fs.existsSync(files.profile) ? P.corruptionEvidence(dataDir) : '';
      if (broken) {
        try { P.resetProfile(dataDir, now()); } catch { throw Object.assign(new Error('登录资料正被占用'), { code: 'W3_PROFILE_BUSY' }); }
        log(`profile reset: ${broken} unreadable`);
        throw Object.assign(new Error('登录资料损坏，已重置'), { code: 'W3_PROFILE_RESET' });
      }
      P.prepareProfile(dataDir);
      log(`edge open ${visible ? 'visible' : 'headless'}`);
      try {
        browser = await startBrowser({ purpose: visible ? 'w3 登录窗口' : 'w3 登录确认', env, logger, userDataDir: files.profile,
          // 关掉「本机网络访问」限制（2026-12-08）：登录页向本机 18080 要免密票据，新版 Edge 在登录站地址被当成公网时拦下
          // （原因码 LocalNetworkAccessPermissionDenied，无头无人点允许；调试协议预先授权也放不开）。受管电脑的 Edge 策略
          // LocalNetworkAccessRestrictionsEnabled=0 做的是同一件事，这里让自己这份 Edge 与之一致，不依赖策略是否下发到位。
          visible: visible && !loginHeadless, windowSize: '520,760', extraArgs: ['--restore-last-session', '--disable-features=LocalNetworkAccessChecks'], startWaitMs: 45000,
          maxLifeMs: visible ? LOGIN_MAX_MS + 120000 : 15 * 60000, slotWaitMs: visible ? undefined : waitMs, signal });
      } catch (e) {
        // 一般启动失败只报错、下次再试，不重建资料（负责人决定 ②）。
        log(`edge start failed code=${e.code || '-'}`);
        throw e;
      }
      const conn = browser.conn;
      const sessions = new Map();
      const temporaryContexts = new Set();
      function attach(sid, targetInfo, waiting) {
        const s = { targetId: targetInfo.targetId, contextId: targetInfo.browserContextId || '' };
        sessions.set(sid, s);
        s.ready = setupSession(conn, sid, waiting, visible, temporaryContexts.has(s.contextId));
      }
      const onEvent = m => {
        if (m.method === 'Target.attachedToTarget') {
          const { sessionId, targetInfo, waitingForDebugger } = m.params;
          if (targetInfo.type === 'page') attach(sessionId, targetInfo, waitingForDebugger);
          else if (waitingForDebugger) void conn.send('Runtime.runIfWaitingForDebugger', {}, 3000, sessionId);
        } else if (m.method === 'Target.detachedFromTarget') sessions.delete(m.params?.sessionId);
        else if (m.method === 'Fetch.requestPaused' && m.sessionId) void conn.send('Fetch.failRequest', { requestId: m.params.requestId, errorReason: 'ConnectionRefused' }, 3000, m.sessionId);
        else {
          const s = sessions.get(m.sessionId);
          const obs = live?.lock === lock && live.observation;
          if (s && obs && s.contextId === live.defaultContext) recordLoginEvent(obs, m);
        }
      };
      conn.on(onEvent);
      live = { browser, conn, lock, visible, sessions, temporaryContexts, idleTimer: null, defaultContext: null };
      const send = (m, p, ms) => signal ? untilAbort(signal, () => conn.send(m, p, ms)) : conn.send(m, p, ms);
      // 先装观察与测试拦截，再放行新页面，避免漏掉首个免密请求。
      await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      const targets = (await send('Target.getTargets'))?.result?.targetInfos || [];
      for (const ti of targets.filter(x => x.type === 'page' && !x.attached)) {
        if ([...sessions.values()].some(s => s.targetId === ti.targetId)) continue;
        const r = await send('Target.attachToTarget', { targetId: ti.targetId, flatten: true });
        const sid = r?.result?.sessionId;
        if (sid && !sessions.has(sid)) attach(sid, ti, false);
      }
      // 「继续上次浏览」会把上次的标签也恢复出来（可能停在旧页面）：只留一个，其余关掉。
      // 自动附着与手动附着可能交叠。同一标签的两个会话只算一个标签，按 targetId 决定关闭对象。
      const [, ...extraTargets] = new Set([...sessions.values()].map(s => s.targetId));
      for (const targetId of extraTargets) {
        await send('Target.closeTarget', { targetId }, 3000);
        for (const [sid, s] of sessions) if (s.targetId === targetId) sessions.delete(sid);
      }
      live.defaultContext = [...sessions.values()][0]?.contextId ?? null;
      log(`edge ready mode=${browser.mode || 'pipe'} pages=${new Set([...sessions.values()].map(s => s.targetId)).size} trimmed=${extraTargets.length}`);
      return live;
    } catch (e) {
      if (live && live.lock === lock) await closeEdge();
      else if (e.edgeClosed) finishClose(lock, e.edgeClosed);
      else lock.release();
      throw e;
    }
  }
  function recordLoginEvent(obs, m) {
    const p = m.params;
    if (!p) return;
    if (m.method === 'Runtime.bindingCalled' && p.name === INPUT_BINDING) { obs.manualInput = true; return; }
    const key = `${m.sessionId}:${p.requestId}`;
    if (m.method === 'Network.requestWillBeSent') {
      obs.requests.delete(key);
      let host = '';
      try { host = new URL(p.documentURL).hostname; } catch { /* no login document */ }
      if (['Fetch', 'XHR'].includes(p.type) && p.request?.method !== 'OPTIONS' && XGATE_URL.test(p.request?.url || '') && obs.loginHosts.includes(host)) {
        obs.requests.set(key, false);
        obs.pendingSince.set(key, now());
        obs.attempts += 1;
      }
    } else if (m.method === 'Network.responseReceived' && obs.requests.has(key)) {
      const r = p.response;
      obs.requests.set(key, !!r && XGATE_URL.test(r.url) && r.status >= 200 && r.status < 300 && !r.fromDiskCache && !r.fromServiceWorker);
      if (r && !(r.status >= 200 && r.status < 300)) noteXgateFailure(obs, `http-${Number(r.status) || 0}`);
    } else if (m.method === 'Network.loadingFinished' || m.method === 'Network.loadingFailed') {
      if (m.method === 'Network.loadingFinished' && obs.requests.get(key)) obs.xgateOk = true;
      // 请求没到 xGate 就被浏览器拦下（本机网络访问、跨域、混合内容等）：记原因码，免密结论改判「未确认」而不是「没打开」。
      if (m.method === 'Network.loadingFailed' && obs.requests.has(key)) {
        const why = p.corsErrorStatus?.corsError || p.blockedReason || '';
        if (why) obs.browserBlocked = true;
        noteXgateFailure(obs, why || p.errorText || 'failed');
      }
      obs.requests.delete(key);
      obs.pendingSince.delete(key);
    }
  }
  // 免密请求失败原因只留短类别码（不含地址与内容），最多 3 种，写进确认日志供一键反馈定位。
  function noteXgateFailure(obs, why) {
    const code = String(why).replace(/[^\w:.-]/g, '').slice(0, 48);
    if (code && !obs.failures.includes(code) && obs.failures.length < 3) obs.failures.push(code);
  }
  async function setupSession(conn, sid, waiting, observeInput, temporary) {
    try {
      if (blockXgate) await conn.send('Fetch.enable', { patterns: XGATE_PATTERNS.map(urlPattern => ({ urlPattern })) }, 3000, sid);
      // 业务页自己启用 Network，保留响应体缓冲给考勤、帖子等读取。
      if (temporary) return true;
      await conn.send('Page.enable', {}, 3000, sid);
      await conn.send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }, 3000, sid);
      if (!observeInput) return true;
      const binding = await conn.send('Runtime.addBinding', { name: INPUT_BINDING, executionContextName: INPUT_WORLD }, 3000, sid);
      const script = await conn.send('Page.addScriptToEvaluateOnNewDocument', { source: WATCH_INPUT_JS, worldName: INPUT_WORLD }, 3000, sid);
      return !!(binding?.result && script?.result);
    } catch { return false; }
    finally { if (waiting) await conn.send('Runtime.runIfWaitingForDebugger', {}, 3000, sid); }
  }
  async function closeEdge() {
    const cur = live;
    if (!cur) return !pendingClose;
    live = null;
    log('edge close');
    if (cur.idleTimer) timers.clearTimeout(cur.idleTimer);
    try {
      // 下次「继续上次浏览」只恢复空白页。
      await Promise.all([...cur.sessions.entries()].filter(([, s]) => !s.contextId || s.contextId === cur.defaultContext)
        .map(([sid]) => cur.conn.send('Page.navigate', { url: 'about:blank' }, 2000, sid)));
    } catch { /* 浏览器已关 */ }
    let graceful = false;
    try { graceful = await cur.browser.close(); } catch (e) { log(`close error ${e.code || ''}`); }
    const closed = finishClose(cur.lock, cur.browser.cleanupPending ? cur.browser.whenClosed : null);
    log(`edge close complete=${closed} graceful=${!!graceful}`);
    return closed;
  }
  function finishClose(lock, browserExit = null) {
    const inspect = () => {
      if (browserHolds(files.profile)) return false;
      try { scrubStorage(); } finally { lock.release(); pendingClose = null; }
      return true;
    };
    if (!browserExit && inspect()) return true;
    pendingClose = lock;
    const retry = () => {
      if (inspect()) return;
      const t = timers.setTimeout(retry, 5000);
      t.unref?.();
    };
    if (browserExit) void browserExit.then(retry);
    else {
      const t = timers.setTimeout(retry, 5000);
      t.unref?.();
    }
    return false;
  }
  // 关闭后磁盘令牌自检：默认上下文的站点存储里若出现 JWT 形态字符串，删掉这几个存储目录（Cookie 不动）。只记命中与否，不记内容。
  function scrubStorage() {
    const base = path.join(files.profile, 'Default');
    const dirs = ['Local Storage', 'Session Storage', 'IndexedDB'];
    let hit = false;
    const scan = dir => {
      let names = [];
      try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const d of names) {
        if (hit) return;
        const f = path.join(dir, d.name);
        if (d.isDirectory()) scan(f);
        else { try { const st = fs.statSync(f); if (st.size < 8 * 1024 * 1024 && JWT_RE.test(fs.readFileSync(f).toString('latin1'))) hit = true; } catch { /* 读不到跳过 */ } }
      }
    };
    for (const d of dirs) scan(path.join(base, d));
    if (!hit) return false;
    for (const d of dirs) { try { fs.rmSync(path.join(base, d), { recursive: true, force: true }); } catch { /* 下次再清 */ } }
    log('storage scrubbed (token-like data found)');
    return true;
  }
  function scheduleIdleClose() {
    if (!live || live.visible) return;
    if (live.idleTimer) timers.clearTimeout(live.idleTimer);
    live.idleTimer = timers.setTimeout(() => exclusive(() => closeEdge()), IDLE_CLOSE_MS);
    live.idleTimer.unref?.();
  }
  function releaseIdle() {
    if (!live || live.visible || !live.idleTimer) return Promise.resolve(false);
    return exclusive(() => live && !live.visible && live.idleTimer ? closeEdge() : false);
  }
  // 别的功能要 edge 名额时，先让出空闲的中心 Edge（设计审 Antigravity P0-2.3）。
  let unregisterIdleClose;
  try { unregisterIdleClose = edgeLifecycle().onIdleClose?.(releaseIdle); } catch { /* 测试环境 */ }

  async function primarySession(ctx, send) {
    for (const [sid, s] of ctx.sessions) {
      if (ctx.defaultContext === null || !s.contextId || s.contextId === ctx.defaultContext) {
        ctx.defaultContext = s.contextId;
        return sid;
      }
    }
    const r = await send('Target.createTarget', { url: 'about:blank' });
    const targetId = r?.result?.targetId;
    for (let i = 0; targetId && i < 20; i += 1) {
      for (const [sid, s] of ctx.sessions) {
        if (s.targetId === targetId) {
          // 冷启动时浏览器可能还没创建标签。这个标签由中心建在默认上下文，后续要按实际 ID 观察它。
          ctx.defaultContext = s.contextId;
          return sid;
        }
      }
      await delay(100);
    }
    throw new Error('Edge 没有页面');
  }
  async function sample(send, sid, portalOrigin) {
    const r = await send('Runtime.evaluate', { expression: SAMPLE_JS, returnByValue: true }, 4000, sid);
    if (r?.closed) return { closed: true };
    let v = {};
    try { v = JSON.parse(r?.result?.result?.value || '{}'); } catch { return {}; }
    const out = { pwd: !!v.pwd, xgateTrying: !!v.xgateTrying, textLen: Number(v.textLen) || 0, host: hostOf(v.href), netError: /^chrome-error:/.test(String(v.href || '')) };
    if (useAccount && originOf(v.href) === portalOrigin && !out.pwd) {
      const a = await send('Runtime.evaluate', { expression: ACCOUNT_JS, returnByValue: true, awaitPromise: true }, 8000, sid);
      out.account = a?.result?.result?.value === true;
    }
    return out;
  }

  // 在默认上下文里打开门户并判定。anyTab=true（登录小窗）时监视默认上下文的所有标签，等用户在官方页完成。
  async function visitPortal(ctx, { budgetMs, signal, anyTab, automaticUntil = Infinity }) {
    const url = portalUrl();
    if (!url) return { outcome: 'error', reason: 'network' };
    const observation = { loginHosts: C.scopeForPortal(url)?.loginHosts || [], requests: new Map(), xgateOk: false, manualInput: false,
      attempts: 0, failures: [], browserBlocked: false, lastHost: '', sawPwd: false, pendingSince: new Map() };
    ctx.observation = observation;
    try { return await monitorPortal(ctx, { url, budgetMs, signal, anyTab, observation, automaticUntil }); }
    finally { ctx.observation = null; }
  }
  async function monitorPortal(ctx, { url, budgetMs, signal, anyTab, observation, automaticUntil }) {
    const send = (...args) => untilAbort(signal, () => ctx.conn.send(...args));
    const portalHost = hostOf(url);
    const portalOrigin = originOf(url);
    const startedAt = now();
    const judges = new Map();
    const mergedSeen = () => {
      const all = [...judges.values()].map(j => j.seen);
      return { viaLoginHost: all.some(x => x.viaLoginHost), manualInput: observation.manualInput, xgateOk: observation.xgateOk,
        xgateBlocked: observation.browserBlocked && !observation.xgateOk, evidence: evidenceOf(observation) };
    };
    const sid = await primarySession(ctx, send);
    const observed = await untilAbort(signal, () => ctx.sessions.get(sid)?.ready);
    const nav = await send('Page.navigate', { url }, 8000, sid);
    let needsWindow = false;
    let sampled = false;
    const showNetworkProblem = () => {
      needsWindow = true;
      if (status.state === 'logging-in' && status.reason !== 'network') setStatus({ ...status, reason: 'network' });
    };
    if (nav?.result?.errorText && /ERR_(NAME|CONNECTION|ADDRESS|INTERNET|TIMED_OUT|NETWORK|PROXY|TUNNEL)/.test(nav.result.errorText)) {
      if (!anyTab) return { outcome: 'error', reason: 'network' };
      showNetworkProblem();
    }
    for (;;) {
      if (signal?.aborted) return { outcome: 'need-login', reason: signal.reason === 'timeout' ? 'timeout' : 'cancelled', ...mergedSeen(), aborted: true };
      if (ctx.browser.closed || ctx.conn.closed) return { outcome: anyTab ? 'need-login' : 'error', reason: anyTab ? 'cancelled' : 'edge-failed', ...mergedSeen(), closed: true };
      const elapsed = now() - startedAt;
      if (elapsed >= budgetMs) return { outcome: anyTab ? 'need-login' : 'error', reason: anyTab ? 'timeout' : 'check-timeout', ...mergedSeen() };
      if (anyTab && sampled && !needsWindow && now() >= automaticUntil) return { outcome: 'error', reason: 'login-no-progress', ...mergedSeen() };
      const sids = anyTab ? [...ctx.sessions.entries()].filter(([, s]) => !s.contextId || s.contextId === ctx.defaultContext).map(([k]) => k) : [sid];
      let verdict = null;
      for (const s of sids) {
        if (anyTab && !await untilAbort(signal, () => ctx.sessions.get(s)?.ready)) observation.manualInput = true; // observation unavailable
        const smp = await sample(send, s, portalOrigin);
        if (smp.closed || (anyTab && !smp.host && !smp.netError)) continue; // 空白页不参与判定
        if (smp.host) observation.lastHost = smp.host;
        if (smp.pwd) observation.sawPwd = true;
        // 后台确认：登录页向 xGate 要票据的请求发出不到 20 秒还没回来，算免密尝试中，不开始「密码框持续即未登录」的计时
        // （页面提示文字换了说法也不误判）。请求挂死最多多等 20 秒，20+15 秒仍在 45 秒预算内落「未登录」。
        // 登录小窗不套用：那里密码框是给用户输的，要照常弹出窗口。
        if (!anyTab && smp.pwd && !smp.xgateTrying && [...observation.pendingSince].some(([k, t]) => k.startsWith(`${s}:`) && now() - t < XGATE_PENDING_MS)) smp.xgateTrying = true;
        if (anyTab && smp.netError) showNetworkProblem();
        if (anyTab && !smp.netError && (smp.pwd && !smp.xgateTrying || W.LOGIN_HOST.test(smp.host) && !smp.xgateTrying && smp.textLen > 50)) {
          needsWindow = true;
          if (status.state === 'logging-in' && status.reason === 'network') setStatus({ ...status, reason: '' });
        }
        // 每个标签各自判定（一个标签停在登录页不打断另一个标签的「已登上」）；经过登录站、输过密码合并记。
        if (!judges.has(s)) judges.set(s, W.createPageJudge({ portalHost, startedAt, budgetMs, useAccount, pwdMs: anyTab ? budgetMs + 1 : 15000, ...judgeOpts }));
        const v = judges.get(s).feed(smp, now());
        if (v) {
          verdict = { ...v, ...mergedSeen() };
          if (!observed) verdict.xgateOk = false;
          if (v.outcome === 'ok' || !anyTab) break;
        }
      }
      sampled = true;
      if (verdict) {
        if (!anyTab || verdict.outcome === 'ok') return verdict;
        // 登录小窗里停在密码页是正常的（用户在输密码）：只认登录成功或超时。
        if (verdict.reason === 'check-timeout') return { ...verdict, outcome: 'need-login', reason: 'timeout' };
      }
      await delay(pollMs);
    }
  }

  async function judgeXgate(result) {
    let port = 'unknown';
    try { port = await probe(); } catch { port = 'unknown'; }
    const xgate = W.xgateVerdict({ outcome: result.outcome, manualInput: result.manualInput, xgateOk: result.xgateOk, xgateBlocked: result.xgateBlocked, xgatePort: port }, status.xgate);
    log(`verdict outcome=${result.outcome} reason=${result.reason || '-'} xgate=${xgate} port=${port} ${result.evidence || ''}`.trim());
    return xgate;
  }
  function errorReason(e) {
    if (e?.code === 'W3_EDGE_ELEVATED') return 'edge-elevated';
    if (e?.code === 'W3_PIPE_UNSUPPORTED') return 'pipe-unsupported';
    if (e?.code === 'W3_PIPE_RETRY') return 'pipe-retry';
    if (e?.code === 'W3_CLOSE_INCOMPLETE') return 'close-incomplete';
    if (e?.code === 'W3_PROFILE_BUSY') return 'busy';
    if (e?.code === 'W3_PROFILE_RESET') return 'profile-reset';
    if (/没有找到 Edge/.test(String(e?.message || ''))) return 'no-edge';
    return 'edge-failed';
  }

  function showLowMemory(error, retryAction) {
    apply({ type: 'result', outcome: 'error', reason: 'low-memory', freeMB: error.freeMB, retryAction });
  }
  function deferLowMemoryCheck() {
    if (status.bgChecking) setStatus({ ...status, bgChecking: false });
    if (lowMemoryRetry || status.paused || !enabled() || settings.silentCheck === false) return;
    lowMemoryRetry = timers.setTimeout(() => { lowMemoryRetry = null; silentTick(true); }, LOW_MEMORY_RETRY_MS);
    lowMemoryRetry?.unref?.();
  }
  function clearLowMemoryRetry() {
    if (lowMemoryRetry) timers.clearTimeout(lowMemoryRetry);
    lowMemoryRetry = null;
  }

  // ---------- 对外动作 ----------
  // reason：user（用户点「检查」，胶囊转圈）、panel（打开面板自检，60 秒冷却）、silent（后台，不转圈）、feature（功能报未登录后复核，不转圈）。
  function check({ reason = 'user' } = {}) {
    if (!enabled() || logoutJob || loginJob || status.paused || status.state === 'logging-in') return Promise.resolve(publicStatus());
    const quiet = reason === 'silent' || reason === 'feature' || reason === 'panel';
    if (reason === 'panel') { if (now() - lastPanelCheckAt < PANEL_CHECK_COOLDOWN_MS) return Promise.resolve(publicStatus()); lastPanelCheckAt = now(); }
    if (!quiet && status.state !== 'checking') apply({ type: 'start', kind: 'check' });
    const memoryError = memoryErrorForOpen(false);
    if (memoryError) {
      if (quiet) deferLowMemoryCheck();
      else showLowMemory(memoryError, 'check');
      return Promise.resolve(publicStatus());
    }
    if (quiet) { if (!status.bgChecking && status.state !== 'checking') setStatus({ ...status, bgChecking: true }); }
    const ac = new AbortController();
    const settleAborted = () => {
      if (status.state === 'checking') setStatus({ ...status, state: status.lastConfirmedAt ? 'ok' : 'unknown', busySince: 0, bgChecking: false });
      else if (status.bgChecking) setStatus({ ...status, bgChecking: false });
    };
    return exclusive(async () => {
      if (stopping || status.paused || loginJob) { settleAborted(); return publicStatus(); }
      checkAbort = ac;
      log(`check start (${reason})`);
      try {
        const ctx = await openEdge({ visible: false, signal: ac.signal, waitMs: FEATURE_LOCK_WAIT_MS });
        const r = await visitPortal(ctx, { budgetMs: 45000, anyTab: false, signal: ac.signal });
        if (r.aborted || ac.signal.aborted) { settleAborted(); return publicStatus(); }
        const xgate = await judgeXgate(r);
        if (ac.signal.aborted) { settleAborted(); return publicStatus(); }
        if (r.outcome === 'error' && r.reason === 'edge-failed') await closeEdge();
        // 关闭旧 Edge 期间可能已经点了登录，此时确认结果已失效。
        if (ac.signal.aborted) { settleAborted(); return publicStatus(); }
        apply({ type: 'result', outcome: r.outcome, reason: r.outcome === 'ok' ? '' : r.reason, xgate });
      } catch (e) {
        if (ac.signal.aborted || e.code === 'ABORT_ERR') { settleAborted(); return publicStatus(); }
        log(`check failed ${e.code || ''}`);
        if (e.code === 'CHILD_LOW_MEMORY') {
          if (quiet) deferLowMemoryCheck();
          else showLowMemory(e, 'check');
          return publicStatus();
        }
        const why = errorReason(e);
        apply({ type: 'result', outcome: why === 'profile-reset' ? 'need-login' : 'error', reason: why });
      } finally {
        scheduleIdleClose();
        if (checkAbort === ac) checkAbort = null;
      }
      return publicStatus();
    });
  }

  // 可见小窗登录：立即返回；结果经 w3-login:state 推送。重复点返回同一个进行中的登录；在跑的确认被立即中止让路。
  function login() {
    if (!enabled()) return publicStatus();
    if (loginJob || logoutJob) return publicStatus();
    const ac = new AbortController();
    if (signOut.signal.aborted) signOut = new AbortController();
    setStatus({ ...W.reduce(status, { type: 'start', kind: 'login', at: now() }), reason: 'opening-edge', bgChecking: false });
    try { writeRoomFlag?.(); } catch { /* 组件目录未就绪 */ }
    if (checkAbort) checkAbort.abort('login');
    const memoryError = memoryErrorForOpen(true);
    if (memoryError) {
      showLowMemory(memoryError, 'login');
      bus.emit('login-failed', publicStatus());
      return publicStatus();
    }
    const promise = exclusive(async () => {
      log('login start');
      const automaticUntil = now() + loginAutomaticMs;
      const opening = timers.setTimeout(() => ac.abort('no-progress'), loginAutomaticMs);
      const timer = timers.setTimeout(() => ac.abort('timeout'), loginMaxMs + 90000);
      try {
        const ctx = await openEdge({ visible: true, signal: ac.signal });
        timers.clearTimeout(opening);
        if (ac.signal.aborted) throw Object.assign(new Error('已取消'), { code: 'ABORT_ERR' });
        setStatus({ ...status, reason: '' });
        const r = await visitPortal(ctx, { budgetMs: loginMaxMs, signal: ac.signal, anyTab: true, automaticUntil });
        const xgate = r.outcome === 'ok' ? await judgeXgate(r) : undefined; // 没登上：不改免密结论，也不刷新它的时间
        const closed = await closeEdge();
        if (stopping || status.paused) return publicStatus();
        if (!closed) {
          apply({ type: 'result', outcome: 'error', reason: 'close-incomplete' });
          return publicStatus();
        }
        if (ac.signal.aborted && r.outcome === 'ok') throw abortError();
        apply({ type: 'result', outcome: r.outcome, reason: r.outcome === 'ok' ? '' : (r.reason || 'cancelled'), xgate });
      } catch (e) {
        if (e.code === 'CHILD_LOW_MEMORY') {
          if (!stopping && !status.paused) showLowMemory(e, 'login');
          return publicStatus();
        }
        const closed = await closeEdge();
        if (stopping || status.paused) return publicStatus();
        if (!closed && !pipeBroken) { apply({ type: 'result', outcome: 'error', reason: 'close-incomplete' }); return publicStatus(); }
        if (e.code === 'ABORT_ERR') {
          const why = ac.signal.reason;
          apply({ type: 'result', outcome: why === 'no-progress' ? 'error' : 'need-login',
            reason: why === 'no-progress' ? 'login-no-progress' : why === 'timeout' ? 'timeout' : 'cancelled' });
        }
        else { log(`login failed ${e.code || ''}`); const why = errorReason(e); apply({ type: 'result', outcome: why === 'profile-reset' ? 'need-login' : 'error', reason: why }); }
      } finally {
        timers.clearTimeout(opening);
        timers.clearTimeout(timer);
        loginJob = null;
        if (status.state !== 'ok') bus.emit('login-failed', publicStatus());
      }
      return publicStatus();
    });
    loginJob = { promise, abort: () => ac.abort('cancel') };
    return publicStatus();
  }
  function cancel() {
    if (loginJob) loginJob.abort();
    return publicStatus();
  }

  // 退出：暂停自动登录 → 通知会议室组件停用共享资料并等它确认 → 关 Edge → 删资料目录（先改名再删）。
  // 不调用服务端注销，不影响用户自己的浏览器。
  function logout() {
    if (logoutJob) return logoutJob;
    if (stopping) return Promise.resolve({ ...publicStatus(), removed: false });
    cancel();
    if (checkAbort) checkAbort.abort('logout');
    clearLowMemoryRetry();
    apply({ type: 'logout' });
    signOut.abort();
    try { writeRoomFlag?.(); } catch { /* 组件目录未就绪 */ }
    bus.emit('logout');
    logoutJob = exclusive(async () => {
      if (stopping) return { ...publicStatus(), removed: false };
      let removed = false;
      try {
        if (!await closeEdge()) log('logout blocked: browser cleanup pending');
        else if (roomAck && await untilAbort(stopSignal.signal, () => roomAck(stopSignal.signal)) === false) log('logout blocked: room component still active');
        else {
          const lock = await acquireProfileLock(files.lock, { owner: 'hub', waitMs: 30000, profileDir: files.profile, browserHolds, ...lockOpts, signal: stopSignal.signal });
          try {
            if (browserHolds(files.profile)) log('logout blocked: browser still holds profile');
            else removed = wipeProfile();
          } finally { lock.release(); }
        }
      } catch (e) { log(`logout remove failed ${e.code || ''}`); }
      setStatus({ ...status, logoutIncomplete: !removed });
      log(`logout removed=${removed}`);
      return { ...publicStatus(), removed };
    }).finally(() => { logoutJob = null; });
    return logoutJob;
  }
  function wipeProfile() {
    const wipe = P.assertOwned(dataDir, path.join(files.root, `${P.PROFILE_NAME}.broken-wipe${now()}`));
    // 改名失败说明还有程序占着资料：不硬删（删一半会留下残缺资料），报「没删成」（复审 Antigravity V2-P0-2）。
    try { fs.renameSync(files.profile, wipe); } catch (e) {
      if (e.code !== 'ENOENT') { log(`logout profile rename failed code=${e.code || '-'}`); return false; }
    }
    // 上次可能只改名成功。退出重试仍须删完这些含旧登录态的目录。
    return P.sweepBroken(dataDir);
  }

  function saveSettings() { try { P.writeJsonAtomic(path.join(files.root, 'settings.json'), settings); } catch { /* 下次再存 */ } }
  function setSilent(on) {
    settings = { ...settings, silentCheck: !!on };
    saveSettings();
    scheduleSilent();
    setStatus(status);
    return publicStatus();
  }
  // 关总开关：停定时器、关空闲 Edge、通知会议室停用共享资料；资料目录与旧路数据都保留（设计审 Antigravity P1-11）。
  function setEnabled(on) {
    settings = { ...settings, enabled: !!on };
    saveSettings();
    scheduleSilent();
    try { writeRoomFlag?.(); } catch { /* 组件目录未就绪 */ }
    if (!on) exclusive(() => closeEdge());
    setStatus(status);
    return publicStatus();
  }

  // 静默确认：首查启动后 25 秒，之后每 60 分钟；任一功能刚确认成功则顺延；
  // 已判未登录且「没有 xGate」时只探 18080，探到由不通变通才做一次真检查（Antigravity §12 补充）。
  // 「没打开免密」不走这条捷径（2026-12-08）：那时 18080 本来就通，用户之后在 xGate 里打开免密，端口不会由不通变通，
  // 只探端口就永远不再真查，胶囊一直停在未登录；所以距上次得出这个结论满 3 小时就真查一次（不每小时起 Edge）。
  let lastPort = '';
  const OFF_RECHECK_MS = 3 * 3600000;
  function silentTick(retry = false) {
    if (status.paused || !enabled() || settings.silentCheck === false) return;
    try { if (roomQuiet?.()) { log('silent check skipped (room booking window)'); return; } } catch { /* 判断不了就照常 */ }
    if (!retry && status.state === 'ok' && now() - status.lastConfirmedAt < SILENT_EVERY_MS - 60000) return;
    if (!retry && status.state === 'need-login' && status.xgate === 'no-xgate') {
      Promise.resolve(probe()).then(port => { const was = lastPort; lastPort = port; if (was === 'absent' && port === 'running') check({ reason: 'silent' }).catch(() => {}); }).catch(() => {});
      return;
    }
    if (!retry && status.state === 'need-login' && status.xgate === 'off' && now() - (status.xgateAt || 0) < OFF_RECHECK_MS - 5 * 60000) return;
    check({ reason: 'silent' }).catch(() => {});
  }
  function scheduleSilent() {
    clearLowMemoryRetry();
    for (const t of silentTimers) { timers.clearTimeout(t); timers.clearInterval(t); }
    silentTimers = [];
    if (!enabled() || settings.silentCheck === false) return;
    const first = timers.setTimeout(silentTick, FIRST_CHECK_MS);
    const every = timers.setInterval(silentTick, SILENT_EVERY_MS);
    first.unref?.(); every.unref?.();
    silentTimers = [first, every];
  }

  // 功能报「w3 未登录」：胶囊闪一下，并（没暂停时）在后台复核一次，免得把功能自己的问题误当成 w3 失效。
  function reportNeedLogin(feature = '') {
    log(`feature needs login (${String(feature).slice(0, 20)})`);
    try { sendToRenderer('w3-login:attention', { feature }); } catch { /* 窗口未就绪 */ }
    if (!status.paused && status.state === 'ok') return check({ reason: 'feature' });
    if (!recoveryTimer && enabled() && !status.paused && settings.silentCheck !== false && status.state === 'need-login'
      && now() - lastRecoveryAt >= PANEL_CHECK_COOLDOWN_MS) {
      lastRecoveryAt = now();
      recoveryTimer = timers.setTimeout(async () => {
        recoveryTimer = null;
        try {
          if (await probe() === 'running' && enabled() && !status.paused && status.state === 'need-login' && !roomQuiet?.()) {
            await check({ reason: 'feature' });
          }
        } catch { /* 下次静默检查还可再试 */ }
      }, FEATURE_RECHECK_DELAY_MS);
      recoveryTimer.unref?.();
    }
    return Promise.resolve(publicStatus());
  }

  // ---------- 功能页：临时上下文（设计 v2 §2） ----------
  // fn(page) 里拿到的 page：{ send(method, params, ms), on(fn), off(fn), closed, sessionId, contextId }，只作用于这个临时页面。
  // 返回 fn 的结果；中心按结果里的 ok / needsLogin 顺带更新登录状态（写结果未知 uncertain 时不算确认）。
  async function withPage({ feature = '', signal = null, cookieFilter = null, writes = false } = {}, fn) {
    const opSignal = signal ? AbortSignal.any([signal, stopSignal.signal]) : stopSignal.signal;
    const aborted = () => ({ ok: false, aborted: true, paused: status.paused, writePhaseEntered: false, error: '已取消' });
    const lowMemoryResult = error => ({ ok: false, unavailable: true, writePhaseEntered: false, error: W.reasonText('low-memory', error) });
    if (opSignal.aborted) return aborted();
    const earlyResult = () => {
      if (status.paused) return { ok: false, needsLogin: true, paused: true, writePhaseEntered: false, error: W.reasonText('signed-out') };
      const memoryError = memoryErrorForOpen(false);
      if (memoryError) return lowMemoryResult(memoryError);
      if (!writes && loginJob && status.state === 'logging-in') return { ok: false, busy: true, writePhaseEntered: false, error: '正在登录 w3，请完成登录后重试' };
      if (status.state === 'need-login') {
        void reportNeedLogin(feature);
        return { ok: false, needsLogin: true, writePhaseEntered: false, error: W.reasonText(status.reason) };
      }
      if (status.state === 'error' && (now() - lastErrorAt < PANEL_CHECK_COOLDOWN_MS || now() < retryPipeAt)) {
        return { ok: false, launchFailed: status.reason !== 'close-incomplete', writePhaseEntered: false, error: W.reasonText(status.reason) };
      }
      return null;
    };
    if (!enabled() && !status.paused) return { ok: false, unavailable: true, launchFailed: pipeBroken, writePhaseEntered: false, error: W.reasonText(pipeBroken ? 'pipe-unsupported' : '') || 'w3 登录中心已关闭' };
    const early = earlyResult();
    if (early) return early;
    const queued = new AbortController();
    const cancelQueued = () => queued.abort();
    opSignal.addEventListener('abort', cancelQueued, { once: true });
    const run = exclusive(async () => {
      opSignal.removeEventListener('abort', cancelQueued);
      if (pipeBroken) return { ok: false, unavailable: true, launchFailed: true, writePhaseEntered: false, error: W.reasonText('pipe-unsupported') };
      if (!enabled() || logoutJob || opSignal.aborted) return aborted();
      const beforeOpen = earlyResult();
      if (beforeOpen) return beforeOpen;
      let ctx, contextId = '', r, pageStarted = false;
      try { ctx = await openEdge({ visible: false, signal: opSignal, waitMs: FEATURE_LOCK_WAIT_MS }); } catch (e) {
        if (opSignal.aborted || e.code === 'ABORT_ERR') return aborted();
        if (e.code === 'CHILD_LOW_MEMORY') return lowMemoryResult(e);
        log(`page open failed ${String(feature).slice(0, 20)} ${e.code || ''}`);
        const why = errorReason(e);
        if (why === 'pipe-unsupported' || why === 'pipe-retry') apply({ type: 'result', outcome: 'error', reason: why });
        return { ok: false, unavailable: true, launchFailed: why !== 'close-incomplete', writePhaseEntered: false, error: W.reasonText(why) };
      }
      const conn = ctx.conn;
      const setupSend = (m, p, ms) => untilAbort(opSignal, () => conn.send(m, p, ms));
      try {
        const c = await setupSend('Target.createBrowserContext', { disposeOnDetach: true }, 8000);
        contextId = c?.result?.browserContextId;
        if (!contextId) throw new Error('临时页面没建起来');
        ctx.temporaryContexts.add(contextId);
        const policy = await setupSend('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId: contextId }, 5000);
        if (!policy?.result) throw new Error('临时页面未能禁用下载');
        // 只在内存里搬 Cookie：从持久资料的默认上下文读出，写进临时上下文。
        // 只搬门户和单点白名单里的 Cookie，保留原有作用域、会话属性与分区。
        const all = (await setupSend('Storage.getCookies', {}, 8000))?.result?.cookies || [];
        let pUrl = ''; try { pUrl = portalUrl() || ''; } catch { pUrl = ''; }
        const { params, skipped } = C.prepareCookies(all, { portalUrl: pUrl, filter: cookieFilter });
        const failedCookies = await C.setCookies(setupSend, params, contextId);
        if (failedCookies || !params.length) log(`page cookies ${String(feature).slice(0, 20)} set=${params.length - failedCookies} failed=${failedCookies} skipped=${skipped}`);
        const t = await setupSend('Target.createTarget', { url: 'about:blank', browserContextId: contextId }, 8000);
        const targetId = t?.result?.targetId;
        let sid = '';
        for (let i = 0; i < 50 && !sid; i += 1) { for (const [s, v] of ctx.sessions) if (v.targetId === targetId) sid = s; if (!sid) await untilAbort(opSignal, () => delay(100)); }
        if (!sid) throw new Error('临时页面没附着上');
        if (!await untilAbort(opSignal, () => ctx.sessions.get(sid).ready)) throw new Error('临时页面未准备好');
        const listeners = new Set();
        // 本页会话的事件；下载事件（Browser.download*）是浏览器级的，按本临时上下文转给本页（记账要据此取消大文件）。
        const relay = m => {
          if (m.sessionId === sid) { for (const f of listeners) f(m); return; }
          if (!m.sessionId && /^Browser\.download/.test(String(m.method || ''))) for (const f of listeners) f(m);
        };
        conn.on(relay);
        const page = {
          sessionId: sid, contextId, signal: opSignal,
          send: (method, params = {}, ms = 15000) => untilAbort(opSignal, () => conn.send(method, params, ms, sid)).catch(() => ({ closed: true })),
          // 浏览器级命令（只开放下载相关的两条，并固定作用于本临时上下文）。
          browserSend: (method, params = {}, ms = 15000) => (/^Browser\.(setDownloadBehavior|cancelDownload)$/.test(method)
            ? setupSend(method, { ...params, browserContextId: contextId }, ms).catch(() => ({ closed: true })) : Promise.resolve({ error: { message: 'not allowed' } })),
          on: f => listeners.add(f), off: f => listeners.delete(f),
          get closed() { return opSignal.aborted || conn.closed || !ctx.sessions.has(sid); },
        };
        try { r = await untilAbort(stopSignal.signal, () => { pageStarted = true; return fn(page); }); }
        finally { conn.off?.(relay); }
      } catch {
        log(`page failed ${String(feature).slice(0, 20)} started=${pageStarted}`);
        if (pageStarted && writes) r = { ok: false, uncertain: true, error: '提交结果尚未确认' };
        else if (opSignal.aborted) r = aborted();
        else r = { ok: false, unavailable: !pageStarted, launchFailed: !pageStarted, writePhaseEntered: false, error: '临时页面未能完成操作' };
      } finally {
        if (stopping) await closeEdge();
        else if (contextId) {
          // 停机可跳过逐页销毁，Browser.close 会清理临时上下文并保存默认资料。
          const disposed = await untilAbort(stopSignal.signal,
            () => conn.send('Target.disposeBrowserContext', { browserContextId: contextId }, 5000)).catch(() => null);
          if (!disposed?.result) await closeEdge();
          ctx.temporaryContexts.delete(contextId);
        } else await closeEdge(); // 创建请求可能超时后仍被浏览器执行。
        if (live === ctx) scheduleIdleClose();
      }
      // 功能成功不顺延登录有效期、也不直接改成已登录：有效期只认门户账号接口（负责人决定 ⑤）。没在已登录态时排一次后台确认。
      if (stopping || status.paused) return r;
      if (r?.ok && !r?.uncertain) {
        if (status.state !== 'ok' && !['logging-in', 'checking'].includes(status.state)) timers.setTimeout(() => { check({ reason: 'silent' }).catch(() => {}); }, 0);
      } else if (r?.needsLogin && !['logging-in', 'checking'].includes(status.state)) {
        apply({ type: 'result', outcome: 'need-login' });
        try { sendToRenderer('w3-login:attention', { feature }); } catch { /* 窗口未就绪 */ }
      }
      log(`page run ${String(feature).slice(0, 20)} ok=${!!r?.ok} needsLogin=${!!r?.needsLogin}`);
      return r;
    });
    try { return await untilAbort(queued.signal, () => run); }
    catch (e) { if (queued.signal.aborted) return aborted(); throw e; }
    finally { opSignal.removeEventListener('abort', cancelQueued); }
  }

  // 会议室组件的共享资料开关文件（设计 v2 §4，由会议室接线时注入实现）。
  function setRoomBridge(bridge) { writeRoomFlag = bridge?.write || null; roomAck = bridge?.ack || null; roomQuiet = bridge?.quiet || null; try { writeRoomFlag?.(); } catch { /* 组件目录未就绪 */ } }

  function start() {
    scheduleSilent();
    if (status.paused && status.logoutIncomplete) void logout();
    return publicStatus();
  }
  // Hub 退出链里调用：先正常关 Edge（会话 Cookie 落盘），再交给原来的强杀兜底。
  function stop() {
    if (stopJob) return stopJob;
    stopping = true;
    stopSignal.abort('stop');
    try { writeRoomFlag?.(); } catch { /* 租约仍会过期 */ }
    if (recoveryTimer) timers.clearTimeout(recoveryTimer);
    clearLowMemoryRetry();
    unregisterIdleClose?.();
    for (const t of silentTimers) { timers.clearTimeout(t); timers.clearInterval(t); }
    silentTimers = [];
    cancel();
    if (checkAbort) checkAbort.abort('stop');
    stopJob = exclusive(() => closeEdge());
    return stopJob;
  }

  function registerIpc(ipcMain) {
    ipcMain.handle('w3-login:status', () => publicStatus());
    ipcMain.handle('w3-login:check', (_e, req) => check({ reason: req?.reason === 'panel' ? 'panel' : 'user' }));
    ipcMain.handle('w3-login:login', () => login());
    ipcMain.handle('w3-login:cancel', () => cancel());
    ipcMain.handle('w3-login:logout', () => logout());
    ipcMain.handle('w3-login:set-silent', (_e, req) => setSilent(!!req?.on));
    ipcMain.handle('w3-login:set-enabled', (_e, req) => setEnabled(!!req?.on));
  }

  return {
    status: publicStatus, check, login, cancel, logout, setSilent, setEnabled, reportNeedLogin, withPage, setRoomBridge, start, stop, registerIpc,
    enabled, isPaused: () => status.paused, signOutSignal: () => signOut.signal, paths: files, testBlockXgate: () => blockXgate, on: (ev, fn) => bus.on(ev, fn), off: (ev, fn) => bus.off(ev, fn),
    closeIdle: () => loginJob ? Promise.resolve(false) : exclusive(() => closeEdge()), releaseIdle,
    _loginPromise: () => loginJob?.promise || null,
    _scrubStorage: scrubStorage,
  };
}

module.exports = { createW3LoginCenter, LOGIN_MAX_MS, SILENT_EVERY_MS, FIRST_CHECK_MS, SAMPLE_JS, ACCOUNT_PATH };
