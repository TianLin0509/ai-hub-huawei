'use strict';
// w3 登录中心（2026-12-06，设计 v2）：HUB-H 自己的一份持久 Edge 资料，登录一次，门户、会议室、考勤、内源等功能共用。
// 依据：12-05 黄区实测——门户 w3 登录一次后会议室、内源直接复用；资料开「继续上次浏览」后跨重启仍是登录态；
// w3 单点登录寿命约 4–5 小时（用不用都一样）；开了 xGate 免密的空白资料约 10 秒自动登上。
// 原则：
//   - 不复制、不读用户自己的 Edge 资料；不读密码、不往页面注入任何输入；日志只记状态类别与时间；
//   - 持久资料的默认上下文只用来「登录 / 确认 w3」；各功能页面一律在同一浏览器新建的临时上下文里打开，
//     只在内存里把单点 Cookie 搬进去，用完销毁——内源等站点写进 localStorage 的令牌不会落到磁盘（设计审 Codex P0）；
//   - Edge 只按需启动（全局 edge 名额同时 1 个），用完先正常关闭（会话 Cookie 才会存盘）再兜底强杀；不常驻；
//   - 不定时巡检（2026-12-10）：只在打开相关页面或功能取数时按需确认，Cookie 未过期不开 Edge；后台确认只更新状态、不转圈、不弹窗；用户点「登录 w3」才起可见的 Edge 小窗；
//   - 不向渲染进程、插件、Agent 暴露在资料里执行脚本或取令牌的能力：IPC 只有状态与登录、退出类动作。
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const W = require('../core/w3-login/state');
const P = require('../core/w3-login/profile');
const C = require('../core/w3-login/cookies');
const { acquireProfileLock, sweepStaleLocks, defaultBrowserHolds } = require('../core/w3-login/profile-lock');

const delay = ms => new Promise(r => { const t = setTimeout(r, ms); t.unref?.(); });
const awake = require('../core/w3-login/awake-time');
const LOGIN_MAX_MS = 5 * 60000;
const LOGIN_AUTOMATIC_MS = 60000;
const CLOSE_WAIT_MS = 30000; // 等上一个 Edge 真正关完的上限，从开始关窗算起
const NO_EDGE_STALE_MS = 4 * 3600000; // 与胶囊「可能快失效」同一口径（core/w3-login/state.js pillTone）
// 新手链总时长（2026-12-10 定：新人 3 分钟跑不起来就给结论）：一道题 / 首启准备页 / 首页卡片来源（source=onboarding）
// 整条链最多 3 分钟；浏览器那步 60 秒提示「还在等你在浏览器里登录」，90 秒没反应自动切登录小窗；点「继续等」每次再给 2 分钟。
const NEWBIE_BUDGET_MS = 3 * 60000;
const BROWSER_SOFT_MS = 60000;
const BROWSER_ADVANCE_MS = 90000;
const EXTEND_MS = 2 * 60000;
// 「用 Chrome 登录」连续失败几次后不再当主按钮（自动打开的开关也一并关回），2026-12-14 mock v2。
const BROWSER_FAIL_LIMIT = 2;
const EXTEND_MAX = 2; // 「继续等」最多点 2 次：新手链最长 3 + 2×2 = 7 分钟（复审 r1 P1-1）
const SILENT_EVERY_MS = 60 * 60000;
const LOW_MEMORY_RETRY_MS = 60000;
const PANEL_CHECK_COOLDOWN_MS = 60000;
const IDLE_CLOSE_MS = 10000;
const FEATURE_LOCK_WAIT_MS = 4000;
const IMPORT_SLOT_WAIT_MS = 3 * 60000; // 浏览器登好后写资料时等后台 Edge 名额的上限
const PIPE_RETRY_MS = 60000;
const FEATURE_RECHECK_DELAY_MS = 5000;
const LOG_FILE = 'w3-login.log';
const XGATE_PATTERNS = [
  '*://localhost:18080/*', '*://127.0.0.1:18080/*', '*://[::1]:18080/*',
  '*://localhost:63735/*', '*://127.0.0.1:63735/*', '*://[::1]:63735/*',
];
// xGate / SPES5 免密成功的证据：页面向本机 18080 或 63735 发的请求（Fetch / XHR / Script / WebSocket）拿到成功应答（只看地址与状态码，不读内容）。
const XGATE_URL = /^(?:https?|wss?):\/\/(localhost(?:\.[a-z0-9.-]+)?|127\.0\.0\.1|\[::1\]):(18080|63735)(?:\/|$)/i;
// 免密请求在途最多算「尝试中」这么久（见 monitorPortal）。
const XGATE_PENDING_MS = 20000;
// 浏览器自己拦下免密请求的原因码（CDP corsError / blockedReason）：本机网络访问、私有网络访问、混合内容。
// 新版 Chromium 把部分码改名为 InsecureLocalNetwork / InvalidLocalNetworkAccess（复审 P1），两套名字都认；csp 是页面自身策略拦下、请求没发出。
const XGATE_BLOCK_CODE = /^(?:LocalNetworkAccess|PrivateNetworkAccess|Insecure(?:Local|Private)Network|Invalid(?:Local|Private)NetworkAccess|UnexpectedPrivateNetworkAccess|mixed-?content$|csp$)/i;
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
// 登录小窗顶部一条 xGate 免密推广（2026-12-08 定）：只在免密还没确认开启时显示；纯展示、不挡点击（pointer-events:none），
// 只放在最上层页面，不读也不改页面内容。和输入观察同在隔离环境里，页面脚本碰不到它的代码。
const PROMO_TEXT = '开启 xGate 免密：以后不用再输密码，Hub 自动保持登录'; // 一行放得下（520 宽小窗），开启步骤在 Hub 右上角 w3 面板
const PROMO_JS = `(() => {
  if (window.top !== window) return;
  const show = () => {
    if (!document.documentElement || document.getElementById('hub-w3-xgate-tip')) return;
    const d = document.createElement('div');
    d.id = 'hub-w3-xgate-tip';
    d.textContent = ${JSON.stringify(PROMO_TEXT)};
    d.setAttribute('style', 'all:initial;position:fixed;left:0;right:0;top:0;z-index:2147483647;pointer-events:none;padding:5px 10px;background:rgba(255,244,214,.96);color:#5a3d00;font:12px/1.5 "Microsoft YaHei",sans-serif;text-align:center;border-bottom:1px solid #f0d58a;');
    document.documentElement.appendChild(d);
  };
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', show, { once: true }); else show();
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
  openExternal = null, openEdgePortal = null, browserLogin = null, edgePrecheck = null, detectDefaultBrowser = null,
  // #2728：打开门户前补做一次 w3 站点回退检查（beforeVisit）；门户主机解析不到时问一次能否回退（onUnresolved(host) → 是否已改地址）。
  beforeVisit = null, onUnresolved = null,
  newbieBudgetMs = NEWBIE_BUDGET_MS, browserSoftMs = BROWSER_SOFT_MS, browserAdvanceMs = BROWSER_ADVANCE_MS, extendMs = EXTEND_MS,
  safeStorage = undefined, httpVerify = undefined, codeAgentAuth = undefined, builtinElectron = undefined, legacyEdgeReader = null,
  packagedNonElectron = undefined,
  headlessSilentLogin = null, silentHeadlessTimeoutMs = 10000, silentHeadlessCooldownMs = 5 * 60000,
  keepaliveMs = 25 * 60000, maxConcurrentPages = 3,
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
  // 隔离测试实例可用 AI_HUB_W3_TEST_PIPE=broken 模拟「管道连续启动失败」（#1870 真机验收用：读页、搜索应退回原来的登录方式）。
  let pipeBroken = !!testHooks && env.AI_HUB_W3_TEST_PIPE === 'broken', pipeFailures = 0, retryPipeAt = 0;
  // 默认走内置受控浏览器分区（persist:w3-login + 临时内存分区 + 纯 HTTP Cookie 罐），彻底摆脱外部 msedge.exe 管道与单名额争抢；
  // 仅当单测显式注入 launchBrowser 替身（或隔离模拟管道损坏）时走注入启动器以保持既有状态机单测 100% 兼容。
  const useBuiltin = !launchBrowser && !pipeBroken;
  // 2026-12-26 绿区真机安装版实证（方案 A2）：公司终端 SPES5 校验发起进程名，正式打包后的 AI Hub Community.exe 内置窗口会被拒（resCode=-1），
  // 因此打包安装版在默认浏览器同父域回调可用时，不再用内置隐藏窗口空等 18 秒做 SPES5 免密（避免误判 xgate=off），而是由默认浏览器回调 3–4 秒完成免密。
  function isPackagedNonElectronExe() {
    if (typeof packagedNonElectron === 'boolean') return packagedNonElectron;
    try {
      const el = builtinElectron || require('electron');
      const base = path.basename(String(process.execPath || '')).toLowerCase();
      return !!(el?.app?.isPackaged && base && base !== 'electron.exe');
    } catch {
      return false;
    }
  }
  const cookieJar = require('../core/w3-login/cookie-jar').createW3CookieJar({
    dataDir, portalUrl, now, safeStorage, request: httpVerify, env, testHooks, codeAgentAuth,
  });
  // 只在连续断管后排三次静默试探。启动器已把浏览器交出去时，匿名管道不会随之转移。
  const retryMinutes = [1, 5, 15];
  let retryIndex = 0, pipeRetryAt = 0, pipeTimer = null, pipeHandoff = false;
  function cancelPipeTimer() {
    pipeTimer?.cancel();
    pipeTimer = null;
  }
  function schedulePipeRetry() {
    if (pipeTimer || pipeHandoff || !pipeOnlyOff() || status.paused || retryIndex >= retryMinutes.length) return;
    const delayMs = retryMinutes[retryIndex] * 60000;
    const refreshRetry = () => {
      try { sendToRenderer('w3-login:state', publicStatus()); } catch { /* 窗口未就绪 */ }
    };
    pipeRetryAt = now() + delayMs;
    pipeTimer = awake.after(async () => {
      pipeTimer = null;
      if (!pipeOnlyOff() || pipeHandoff || status.paused) return;
      retryIndex++;
      try {
        if (!activeOp && !loginJob && !logoutJob && !roomQuiet?.() && !pendingClose) {
          await check({ reason: 'pipe-recovery' });
        }
      } catch (e) { log(`pipe recovery failed ${e.code || '-'}`); }
      finally {
        schedulePipeRetry();
        if (pipeBroken && !stopping) refreshRetry();
      }
    }, delayMs, timers, gap => { pipeRetryAt += gap; refreshRetry(); });
  }
  const startBrowser = async opts => {
    const op = scope.getStore();
    const trial = pipeBroken && op.pipeTrial;
    if ((pipeBroken && !trial) || (!pipeBroken && !opts.slotPriority && now() < retryPipeAt))
      throw Object.assign(new Error('管道调试通道不可用'), { code: pipeBroken ? 'W3_PIPE_UNSUPPORTED' : 'W3_PIPE_RETRY' });
    op.pipeTrial = false;
    try {
      const launcher = launchBrowser || (o => require('./w3-builtin-browser').launchBuiltinW3Browser({
        ...o, portalUrl, testHooks, blockXgate, electron: builtinElectron,
      }));
      const browser = await launcher(opts);
      if (expired() || opts.signal?.aborted) { await browser.close(); throw abortError(); }
      if (trial) {
        if (pipeHandoff) op.rebuilt = true; // 这次点击已试过一次，即使随后页面超时也不再重开。
        cancelPipeTimer();
        pipeBroken = pipeHandoff = false;
        retryIndex = 0;
        log('pipe trial ok, center enabled again');
        heal('管道恢复', op);
        try { writeRoomFlag?.(); } catch { /* 下一次续租会写入 */ }
      }
      pipeFailures = retryPipeAt = 0;
      return browser;
    } catch (e) {
      if (expired() || opts.signal?.aborted) throw Object.assign(abortError(), { edgeClosed: e.edgeClosed });
      if (e.code === 'W3_PIPE_UNSUPPORTED') {
        e.actualFailure = true;
        pipeFailures += 1;
        retryPipeAt = now() + PIPE_RETRY_MS;
        heal(e.pipeHandoff ? '启动进程交接' : '其他原因断开', op);
        if (e.pipeHandoff) { pipeHandoff = true; parked = null; cancelPipeTimer(); }
        if (!pipeBroken && !pipeHandoff && pipeFailures < 2) e.code = 'W3_PIPE_RETRY';
        else {
          pipeBroken = true;
          schedulePipeRetry();
          try { writeRoomFlag?.(); } catch { /* 下一次续租会写入 */ }
        }
      } else if (e.code !== 'ABORT_ERR') {
        pipeFailures = retryPipeAt = 0;
      }
      throw e;
    }
  };

  const SIGNED_OUT_MARK = 'signed-out.flag';
  const signedOutMarkFile = () => path.join(files.root, SIGNED_OUT_MARK);
  const stateRead = P.readJsonResult(files.state);
  const signedOutRead = P.readJsonResult(signedOutMarkFile());
  // 区分状态文件 ENOENT 与读错误：读取异常或存在独立退出标记时严禁后台自动复登，只有用户主动登录才解除。
  let stateReadUnsafe = stateRead.status === 'error' || signedOutRead.status === 'error';
  const initialPersisted = stateRead.status === 'ok' && stateRead.value && typeof stateRead.value === 'object' ? { ...stateRead.value } : {};
  if (signedOutRead.status === 'ok') {
    initialPersisted.paused = true;
    initialPersisted.logoutIncomplete = !!initialPersisted.logoutIncomplete;
  }
  let status = { ...W.initialStatus(initialPersisted), bgChecking: false };
  // 隔离开关模拟的管道已坏：状态与真机两次启动失败后一致（胶囊显示「已改用原来的登录方式」而不是消失）；state/reason 不落盘。
  if (pipeBroken && !status.paused) status = { ...status, state: 'error', reason: 'pipe-unsupported' };
  let settings = { silentCheck: true, enabled: true, ...(P.readJson(path.join(files.root, 'settings.json'), {}) || {}) };
  let defaultBrowser = '';     // 默认浏览器类别（chrome / edge / firefox / ''），只用来给按钮起名字
  let queue = Promise.resolve();
  let activeOp = null, serial = 0, stalls = 0;
  const scope = new (require('node:async_hooks').AsyncLocalStorage)();
  const expired = () => !!scope.getStore()?.expired;
  const heal = (reason, op) => require('../core/w3-login/recovery').record(dataDir, reason, op.feature || op.kind, now() - op.start, op.kind);
  const canRetryRead = feature => ['edge-page', '帖子取数', 'forum', 'portal', 'attendance'].includes(feature);
  const WRITE_MS = 10 * 60000;
  const READ_MS = 6 * 60000;
  const YIELD_MS = 15000;
  let live = null;            // 当前开着的 Edge：{ browser, conn, lock, visible, sessions, idleTimer, defaultContext }
  let pendingClose = null, pendingSince = 0;
  let closing = null; // 有界的关窗流程，和等待残留进程消失的资料锁分开。
  let logoutJob = null;
  let stopJob = null;
  let stopping = false;
  const stopSignal = new AbortController();
  let signOut = new AbortController();
  if (status.paused) signOut.abort();
  let loginJob = null;        // 进行中的登录：{ promise, abort }
  // Edge 不可用时「手动登录」照样开默认浏览器（2026-12-17 总负责人定）：带回的登录凭据先只放内存（不落盘，10 分钟有效，
  // 退出 / 关 HUB-H 即清），修好 Edge 后点「重新确认」或「一键取消」成功时直接写进 HUB-H 的 Edge 资料，不用再登一次。
  let parked = null;          // { cookies, at }
  const PARKED_MS = 10 * 60000;
  // 只给「重新确认」和本次一键取消成功后的登录用（复审 r2 P0-1）：新的手动登录、任何一次登上、退出都作废，不会被别的登录顺手用掉。
  const parkedFresh = () => { if (parked && now() - parked.at >= PARKED_MS) parked = null; return !!parked; };
  const peekParked = () => (parkedFresh() ? parked.cookies : null);
  let checkAbort = null;      // 进行中的确认（登录时抢占它）
  let lastDemandCheckAt = -Infinity; // 按需确认（ensureFresh）真起 Edge 的时刻，60 秒内不重复起
  let lowMemoryRetry = null;
  let lastPanelCheckAt = 0;
  let lastErrorAt = -Infinity;
  let recoveryTimer = null, lastRecoveryAt = -Infinity, lastFeatureCheckAt = -Infinity;
  let writeRoomFlag = null, roomAck = null, roomQuiet = null, roomInstalled = null;
  let roomSyncInFlight = null;
  // 主进程内存态 SSO Cookie 快照 + 加密落盘 Cookie 罐（useBuiltin 下经系统 safeStorage 加密保存，登出立刻彻底抹除）。
  let cachedSsoCookies = [];
  let keepaliveTimer = null;
  let signOutEpoch = 0;
  let persistOpQueue = Promise.resolve();
  const CORE_SSO_NAMES = new Set(['hwsso_login', 'hwssot', 'hwssot3', 'login_uid', 'login_sid', 'login_logFlag', 'suid']);
  const ROOM_SYNC_MARK = 'room-profile-synced.json';
  const LEGACY_MIGRATE_MARK = 'legacy-profile-migrated.json';
  const ROOM_SYNC_MIN_INTERVAL_MS = 30 * 60000;
  let lastRoomSyncSig = '';
  let legacyMigrateInFlight = null;
  let migrateEpoch = 0;
  let legacyMigrateAbort = new AbortController();
  // 方案 A2 体验死红线（2026-12-26 定）：默认浏览器回调只允许用户点击触发、严禁后台或失败重试反复弹窗；
  // 连续未成功打开默认浏览器封顶最多 2 次，超限自动停在软件内安全登录窗口 / 明确按钮等用户手动决定，成功后清零。
  const MAX_AUTO_BROWSER_OPENS = 2;
  let browserOpenAttempts = 0;
  let browserCallbackActive = false;
  // 第 2 层后台无感免密（无头系统浏览器同父域回调）：单实例互斥、失败冷却、可随时被用户手动登录/登出/停机抢占中止。
  let silentHeadlessInFlight = null;
  let silentHeadlessAbort = new AbortController();
  let silentHeadlessCooldownUntil = 0;
  let legacyMigrateCooldownUntil = 0;
  let startupSilentScheduled = false;

  function abortSilentHeadless(reason = 'superseded') {
    try { silentHeadlessAbort.abort(reason); } catch {}
    silentHeadlessAbort = new AbortController();
  }

  function abortLegacyMigrate(reason = 'superseded') {
    migrateEpoch += 1;
    try { legacyMigrateAbort.abort(reason); } catch {}
    legacyMigrateAbort = new AbortController();
  }

  function buildTemporaryVerifyHeader(all) {
    let pUrl = '';
    try { pUrl = portalUrl() || ''; } catch { pUrl = ''; }
    if (!pUrl || !Array.isArray(all) || !all.length) return { header: '', hasCore: false };
    let host = '', isHttps = true;
    try {
      const parsed = new URL(pUrl);
      host = parsed.hostname.toLowerCase();
      isHttps = parsed.protocol === 'https:';
    } catch { return { header: '', hasCore: false }; }
    const scope = C.scopeForPortal(pUrl);
    if (!scope || !scope.parent) return { header: '', hasCore: false };
    const { params } = C.prepareCookies(all, { portalUrl: pUrl });
    const tSec = now() / 1000;
    const matched = [];
    for (const c of params) {
      if (!c || !c.name || typeof c.value !== 'string') continue;
      if (c.secure && !isHttps) continue;
      const dom = String(c.domain || '').toLowerCase();
      let cHost = dom ? dom.replace(/^\./, '') : '';
      if (!cHost && c.url) { try { cHost = new URL(c.url).hostname.toLowerCase(); } catch { cHost = ''; } }
      if (!cHost) continue;
      if (cHost !== scope.parent && !cHost.endsWith('.' + scope.parent)) continue;
      const hostOnly = !dom.startsWith('.');
      if (hostOnly ? host !== cHost : (host !== cHost && !host.endsWith('.' + cHost))) continue;
      if (Number.isFinite(c.expires) && c.expires > 0 && c.expires <= tSec) continue;
      matched.push({ name: c.name, value: c.value, hostOnly, domain: cHost });
    }
    matched.sort((a, b) => Number(a.hostOnly) - Number(b.hostOnly) || a.domain.length - b.domain.length);
    const byName = new Map();
    for (const c of matched) byName.set(c.name, c.value);
    const hasCore = [...byName.keys()].some(k => CORE_SSO_NAMES.has(k));
    const header = [...byName.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    return { header, hasCore };
  }

  async function waitBgEdgeReleased(browser, launchErr) {
    if (browser) {
      let closed = false;
      try { closed = await browser.close(); } catch { closed = false; }
      if (!closed && browser.whenClosed) {
        await Promise.race([browser.whenClosed.catch(() => {}), delay(12000)]);
      }
    } else if (launchErr?.edgeClosed && typeof launchErr.edgeClosed.then === 'function') {
      await Promise.race([launchErr.edgeClosed.catch(() => {}), delay(12000)]);
    }
  }

  function legacyMigrateMarkFile() {
    return path.join(files.root, LEGACY_MIGRATE_MARK);
  }

  function isLegacySessionFresh() {
    const confirmed = Number(status.lastConfirmedAt) || 0;
    return confirmed > 0 && now() >= confirmed && now() - confirmed <= cookieJar.MAX_TRUST_MS;
  }

  function hasLegacyEdgeSession() {
    if (!useBuiltin || stopping || status.paused || !enabled() || stateReadUnsafe) return false;
    if (now() < legacyMigrateCooldownUntil) return false;
    try {
      return !fs.existsSync(path.join(files.root, SIGNED_MARK))
        && !fs.existsSync(legacyMigrateMarkFile())
        && fs.existsSync(path.join(files.profile, SIGNED_MARK));
    } catch {
      return false;
    }
  }

  // 从 5.6.400 及以前版本升级上来的平滑迁移（只跑一次）：老版本已登录用户的单点会话存在 Hub 自己的 w3-login/edge-profile 中；
  // 首次启动时一次性只读提取其中的同公司域单点 Cookie，先用独立请求头核验通过后再原子写入 DPAPI 加密罐与内置分区，并标记会议室共享目录可用；
  // 任何验证前阶段绝不污染全局 cookieJar，新登录/登出立即中止旧迁移，迁移失败当没登录并完整保留老目录。
  function migrateLegacyEdgeProfileOnce(epoch = signOutEpoch) {
    if (legacyMigrateInFlight) {
      return legacyMigrateInFlight._migrateEpoch === migrateEpoch ? legacyMigrateInFlight : Promise.resolve(false);
    }
    if (!hasLegacyEdgeSession()) return Promise.resolve(false);
    const myMigrateEpoch = migrateEpoch;
    const migSignal = AbortSignal.any([stopSignal.signal, signOut.signal, legacyMigrateAbort.signal]);
    const isStale = () => epoch !== signOutEpoch || myMigrateEpoch !== migrateEpoch || stopping || status.paused;
    const p = (async () => {
      let lock = null;
      let browser = null;
      let launchErr = null;
      let migrated = false;
      let permanentSkip = false;
      try {
        if (beforeVisit) {
          try { await untilAbort(migSignal, () => beforeVisit()); }
          catch (e) { if (e?.code === 'ABORT_ERR' || migSignal.aborted) return false; }
        }
        if (isStale()) return false;
        let all = null;
        if (typeof legacyEdgeReader === 'function') {
          all = await untilAbort(migSignal, () => legacyEdgeReader({ profileDir: files.profile, signal: migSignal }));
        } else {
          let edgeExe = '';
          try { edgeExe = require('./edge-headless').findEdge(env); } catch { edgeExe = ''; }
          if (!edgeExe) { permanentSkip = true; return false; }
          try { if (require('../core/browser-elevation').hasCompat(edgeExe)) { permanentSkip = true; return false; } } catch { /* 探测异常不阻断尝试 */ }
          sweepStaleLocks(files.lock);
          lock = await acquireProfileLock(files.lock, {
            owner: 'hub', waitMs: 4000, profileDir: files.profile, browserHolds, signal: migSignal, ...lockOpts,
          });
          if (isStale() || browserHolds(files.profile)) return false;
          try {
            browser = await require('./w3-edge-pipe').launchPipeEdge({
              userDataDir: files.profile,
              edgePath: edgeExe,
              visible: false,
              purpose: 'w3 升级登录态平滑迁移',
              env,
              logger,
              extraArgs: ['--restore-last-session', '--disable-features=LocalNetworkAccessChecks'],
              startWaitMs: 20000,
              maxLifeMs: 45000,
              slotWaitMs: 4000,
              lockHeld: () => lock.held(),
              signal: migSignal,
            });
          } catch (e) {
            launchErr = e;
            throw e;
          }
          const cdpRes = await untilAbort(migSignal, () => browser.conn.send('Storage.getCookies', {}, 5000));
          const bToClose = browser;
          browser = null;
          await waitBgEdgeReleased(bToClose, null);
          if (!cdpRes || cdpRes.timeout || cdpRes.closed || cdpRes.error || !Array.isArray(cdpRes.result?.cookies)) {
            return false;
          }
          all = cdpRes.result.cookies;
        }
        if (isStale()) return false;
        if (!Array.isArray(all) || !all.length) { permanentSkip = true; return false; }
        const { header: verifyHdr, hasCore } = buildTemporaryVerifyHeader(all);
        if (!hasCore || !verifyHdr) { permanentSkip = true; return false; }
        const v = await cookieJar.verifyPortalAccount({ cookieHeader: verifyHdr, signal: migSignal });
        if (isStale()) return false;
        if (!v.ok) {
          if (v.unauth) permanentSkip = true;
          return false;
        }
        const confirmedAt = now();
        rememberSsoCookies(all, { confirmed: false, epoch });
        const fresh = cookieJar.toCdpCookies();
        cookieJar.storeCookies(fresh, { confirmed: true });
        noteSsoExpiry(cachedSsoCookies);
        P.writeJsonAtomic(path.join(files.root, SIGNED_MARK), { at: confirmedAt });
        P.writeJsonAtomic(roomSyncMarkFile(), { at: confirmedAt });
        P.writeJsonAtomic(legacyMigrateMarkFile(), { at: confirmedAt, ok: true });
        setStatus({ ...status, state: 'ok', reason: '', lastConfirmedAt: confirmedAt });
        try { writeRoomFlag?.(); } catch { /* 组件目录未就绪 */ }
        await safeSeedPersist(fresh, epoch);
        if (!isStale()) syncKeepalive();
        migrated = true;
        log('legacy 400 edge-profile migrated to builtin jar');
        return true;
      } catch (e) {
        log(`legacy edge-profile migrate skipped code=${e?.code || '-'}`);
        return false;
      } finally {
        const bLeft = browser;
        browser = null;
        await waitBgEdgeReleased(bLeft, launchErr);
        if (lock) { try { lock.release(); } catch { /* 已放 */ } }
        if (!migrated && !isStale()) {
          if (permanentSkip) {
            try { P.writeJsonAtomic(legacyMigrateMarkFile(), { at: now(), ok: false }); } catch {}
          } else {
            legacyMigrateCooldownUntil = now() + silentHeadlessCooldownMs;
          }
          if (!cookieJar.hasCoreSso() && !fs.existsSync(path.join(files.root, SIGNED_MARK))) {
            try { fs.rmSync(roomSyncMarkFile(), { force: true }); } catch {}
            try { writeRoomFlag?.(); } catch {}
            if (status.state === 'ok' || status.ssoExpiresAt) {
              setStatus({ ...status, state: 'need-login', reason: 'expired', ssoExpiresAt: 0 });
            }
          }
        }
        if (legacyMigrateInFlight === p) legacyMigrateInFlight = null;
      }
    })();
    p._migrateEpoch = myMigrateEpoch;
    legacyMigrateInFlight = p;
    return p;
  }

  function enqueuePersistOp(fn) {
    const run = persistOpQueue.then(fn, fn);
    persistOpQueue = run.catch(() => {});
    return run;
  }

  function safeSeedPersist(cookies, epoch = signOutEpoch) {
    return enqueuePersistOp(async () => {
      if (epoch !== signOutEpoch || stopping || status.paused) return 0;
      return require('./w3-builtin-browser').seedPersistCookies(cookies, {
        electron: builtinElectron, portalUrl, testHooks, blockXgate,
      }).catch(() => 0);
    });
  }

  function roomSyncMarkFile() {
    return path.join(files.root, ROOM_SYNC_MARK);
  }

  function roomSharedReady() {
    if (!useBuiltin) return true;
    if (stopping || status.paused || !enabled()) return false;
    if (!fs.existsSync(files.profile)) return false;
    const synced = P.readJson(roomSyncMarkFile(), null);
    const at = Number(synced?.at) || 0;
    return at > 0 && now() - at < cookieJar.MAX_TRUST_MS;
  }

  // 当已安装会议室组件且本机装有外部 Edge 时，登录成功后在后台非阻塞地将单点 Cookie 同步写进共享 edge-profile，
  // 供签名版会议室组件（engine.py）直接免密码复用；本机无 Edge 或同步失败时置 roomSharedReady=false，让组件干净走自身多浏览器登录兜底（复审 Claude P1-1）。
  function syncRoomEdgeProfile(epoch = signOutEpoch) {
    if (!useBuiltin || stopping || status.paused || !enabled()) return Promise.resolve(false);
    if (!roomInstalled?.()) return Promise.resolve(false);
    if (roomSyncInFlight) return roomSyncInFlight;
    const cookies = cookieJar.toCdpCookies();
    if (!cookies.length) return Promise.resolve(false);
    const sig = cookies.filter(c => CORE_SSO_NAMES.has(c.name)).map(c => `${c.name}=${c.value}`).sort().join('&');
    const prevSynced = P.readJson(roomSyncMarkFile(), null);
    if (fs.existsSync(files.profile) && Number(prevSynced?.at) > 0 && now() - Number(prevSynced.at) < ROOM_SYNC_MIN_INTERVAL_MS && sig && sig === lastRoomSyncSig) {
      return Promise.resolve(true);
    }
    roomSyncInFlight = (async () => {
      let lock = null;
      let browser = null;
      let launchErr = null;
      const syncSignal = AbortSignal.any([stopSignal.signal, signOut.signal]);
      try {
        if (roomQuiet?.() || epoch !== signOutEpoch || stopping || status.paused) return false;
        let edgeExe = '';
        try { edgeExe = require('./edge-headless').findEdge(env); } catch { edgeExe = ''; }
        if (!edgeExe) return false;
        try { if (require('../core/browser-elevation').hasCompat(edgeExe)) return false; } catch { /* 探测异常不阻断尝试 */ }
        sweepStaleLocks(files.lock);
        lock = await acquireProfileLock(files.lock, {
          owner: 'hub', waitMs: 4000, profileDir: files.profile, browserHolds, signal: syncSignal, ...lockOpts,
        });
        if (epoch !== signOutEpoch || stopping || status.paused || browserHolds(files.profile)) return false;
        P.prepareProfile(dataDir);
        try {
          browser = await require('./w3-edge-pipe').launchPipeEdge({
            userDataDir: files.profile,
            edgePath: edgeExe,
            visible: false,
            purpose: 'w3 会议室登录同步',
            env,
            logger,
            extraArgs: ['--restore-last-session', '--disable-features=LocalNetworkAccessChecks'],
            startWaitMs: 25000,
            maxLifeMs: 60000,
            slotWaitMs: 5000,
            lockHeld: () => lock.held(),
            signal: syncSignal,
          });
        } catch (e) {
          launchErr = e;
          throw e;
        }
        let pUrl = '';
        try { pUrl = portalUrl() || ''; } catch { pUrl = ''; }
        const { params } = C.prepareCookies(cookies, { portalUrl: pUrl });
        if (!params.length) return false;
        const failed = await untilAbort(syncSignal, () => C.setCookies((m, p, ms) => browser.conn.send(m, p, ms), params, undefined));
        const closed = await browser.close();
        if (!closed && browser.whenClosed) {
          await Promise.race([browser.whenClosed.catch(() => {}), delay(12000)]);
        }
        browser = null;
        if (failed > 0 || !closed || epoch !== signOutEpoch || stopping || status.paused) return false;
        lastRoomSyncSig = sig;
        P.writeJsonAtomic(roomSyncMarkFile(), { at: now() });
        try { writeRoomFlag?.(); } catch { /* 下次续租会补写 */ }
        log('room edge-profile synced');
        return true;
      } catch (e) {
        log(`room edge-profile sync skipped code=${e?.code || '-'}`);
        return false;
      } finally {
        const bLeft = browser;
        browser = null;
        await waitBgEdgeReleased(bLeft, launchErr);
        if (lock) { try { lock.release(); } catch { /* 已放 */ } }
        roomSyncInFlight = null;
      }
    })();
    return roomSyncInFlight;
  }

  // 服务端判了过期的那份凭据：清掉，并记住它，免得又从内置分区读回来冒充有效登录。
  let expiredSso = '';
  const ssoValue = list => (list || []).find(c => c?.name === 'hwsso_login')?.value || '';
  function dropExpiredSso() {
    expiredSso = ssoValue(cookieJar.toCdpCookies()) || expiredSso;
    cookieJar.clear();
    cachedSsoCookies = [];
  }
  const withoutExpiredSso = list => (expiredSso && ssoValue(list) === expiredSso ? [] : list);

  function cancelKeepalive() {
    keepaliveTimer?.cancel?.();
    keepaliveTimer = null;
  }

  function syncKeepalive() {
    cancelKeepalive();
    if (!useBuiltin || !useAccount || !(keepaliveMs > 0) || settings.silentCheck === false) return;
    if (stopping || status.paused || !enabled() || status.state !== 'ok' || !cookieJar.hasCoreSso()) return;
    keepaliveTimer = awake.after(async () => {
      keepaliveTimer = null;
      const myEpoch = signOutEpoch;
      if (stopping || status.paused || !enabled() || settings.silentCheck === false || loginJob || logoutJob || status.state !== 'ok') return;
      try {
        const v = await cookieJar.verifyPortalAccount({ signal: AbortSignal.any([stopSignal.signal, signOut.signal]) });
        if (myEpoch !== signOutEpoch || stopping || status.paused || !enabled() || loginJob || logoutJob) return;
        if (v.ok) {
          const fresh = cookieJar.toCdpCookies();
          if (fresh.length) {
            rememberSsoCookies(fresh, { confirmed: true, epoch: myEpoch });
            void safeSeedPersist(fresh, myEpoch);
          }
          log('keepalive ok');
        } else if (v.unauth) {
          log(`keepalive detected expired session status=${v.status || 0}`);
          dropExpiredSso();
          // 能静默登录就先在后台续上，续不上再由 check 判未登录；不先把界面翻成「已过期」。
          if (silentCallbackDomain() && (isPackagedNonElectronExe() || typeof headlessSilentLogin === 'function')) {
            void check({ reason: 'silent' }).catch(() => {}).then(() => {
              // 内存不足、后台浏览器连不上时 check 不改状态：凭据已清，不能还显示已登录，下次用到 w3 时会再试。
              if (myEpoch !== signOutEpoch || stopping || status.paused || !enabled() || loginJob || logoutJob || status.state !== 'ok') return;
              if (!cookieJar.hasCoreSso()) apply({ type: 'result', outcome: 'need-login', reason: 'expired' });
              else if (!keepaliveTimer) syncKeepalive();
            });
            return;
          }
          apply({ type: 'result', outcome: 'need-login', reason: 'expired' });
          return;
        }
      } catch { /* 网络波动保留现有状态，下一拍再验 */ }
      syncKeepalive();
    }, keepaliveMs, timers);
  }

  function rememberSsoCookies(all, { confirmed = false, epoch = signOutEpoch } = {}) {
    if (epoch !== signOutEpoch || stopping || status.paused || !enabled()) return;
    let pUrl = '';
    try { pUrl = portalUrl() || ''; } catch { pUrl = ''; }
    const scope = C.scopeForPortal(pUrl);
    if (!scope || !scope.parent) return;
    const { params } = C.prepareCookies(all, { portalUrl: pUrl });
    const next = [];
    for (const c of params) {
      if (!c || !c.name || typeof c.value !== 'string') continue;
      const dom = String(c.domain || '').toLowerCase();
      let host = '';
      if (dom) host = dom.replace(/^\./, '');
      else if (c.url) { try { host = new URL(c.url).hostname.toLowerCase(); } catch { host = ''; } }
      if (!host) continue;
      if (host !== scope.parent && !host.endsWith('.' + scope.parent)) continue;
      next.push({
        name: c.name,
        value: c.value,
        domain: host,
        hostOnly: !dom.startsWith('.'),
        expires: Number.isFinite(c.expires) && c.expires > 0 ? c.expires : 0,
      });
    }
    if (next.length) {
      cachedSsoCookies = next;
      cookieJar.storeCookies(all, { confirmed });
    }
    if (confirmed) {
      noteSsoExpiry(next);
      if (next.length) void syncRoomEdgeProfile(epoch);
    }
  }
  // 包3#4 第二版：记下单点认证 Cookie 的最早过期时刻（毫秒，只是时间、不含任何凭据），落进状态文件；
  // 按需确认时据此判断「登录还没过期」就不开浏览器。只在门户账号接口确认登上之后记（复审 P0-1）。
  function noteSsoExpiry(list) {
    const authList = list.filter(c => CORE_SSO_NAMES.has(c.name));
    let min = 0;
    if (authList.some(c => c.name === 'hwsso_login') && authList.every(c => c.expires > 0)) {
      for (const c of authList) if (!min || c.expires < min) min = c.expires;
    }
    let at = min ? Math.round(min * 1000) : 0;
    if (!at && useBuiltin) at = cookieJar.estimatedExpiresAt();
    if (at !== (status.ssoExpiresAt || 0)) {
      status = { ...status, ssoExpiresAt: at };
      try { P.writeJsonAtomic(files.state, W.persistable(status)); } catch { /* 下次再存 */ }
    }
  }

  async function captureSsoCookies(ctx) {
    const myEpoch = signOutEpoch;
    if (!ctx || !ctx.conn || ctx.conn.closed || ctx.browser?.closed || stopping || status.paused) return;
    try {
      const res = await ctx.conn.send('Storage.getCookies', {}, 3000);
      const all = res?.result?.cookies || [];
      if (myEpoch === signOutEpoch && !expired() && live === ctx && all.length) rememberSsoCookies(all, { confirmed: true, epoch: myEpoch });
    } catch { /* 顺手采样失败不影响登录确认 */ }
  }

  function ingestPortalSetCookies(setCookies = [], defaultHost = '') {
    if (stopping || status.paused || !enabled() || !Array.isArray(setCookies) || !setCookies.length) return;
    let host = String(defaultHost || '').trim().toLowerCase();
    if (!host) {
      try { host = new URL(portalUrl() || '').hostname.toLowerCase(); } catch { host = ''; }
    }
    if (host) cookieJar.mergeSetCookies(`https://${host}/`, setCookies);
  }

  function peekSsoCookiesForHost(targetHost) {
    if (stopping || status.paused || !enabled()) return '';
    const fromJar = cookieJar.headerForHost(targetHost);
    if (fromJar) return fromJar;
    if (!cachedSsoCookies.length) return '';
    const h = String(targetHost || '').trim().toLowerCase().replace(/^\./, '');
    if (!h) return '';
    let pUrl = '';
    try { pUrl = portalUrl() || ''; } catch { pUrl = ''; }
    const scope = C.scopeForPortal(pUrl);
    if (!scope || !scope.parent) return '';
    if (h !== scope.parent && !h.endsWith('.' + scope.parent)) return '';
    const tSec = now() / 1000;
    const byName = new Map();
    const matched = cachedSsoCookies.filter(c => {
      if (c.expires && c.expires <= tSec) return false;
      return c.hostOnly ? h === c.domain : (h === c.domain || h.endsWith('.' + c.domain));
    });
    matched.sort((a, b) => Number(a.hostOnly) - Number(b.hostOnly) || a.domain.length - b.domain.length);
    for (const c of matched) byName.set(c.name, c.value);
    return [...byName.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  // Layer 0（纯 HTTP 零窗口核验 + CodeAgent 有效期单点 Cookie 只读复用）：成功时 <300 ms 直接确认，无需拉起任何 BrowserWindow。
  async function tryFastHttpConfirm(signal, { allowLegacyMigrate = true } = {}) {
    const myEpoch = signOutEpoch;
    if (!useBuiltin || !useAccount || stopping || status.paused || stateReadUnsafe) return null;
    if (beforeVisit) {
      try { await untilAbort(signal, () => beforeVisit()); }
      catch (e) { if (e?.code === 'ABORT_ERR') throw e; }
    }
    if (myEpoch !== signOutEpoch || stopping || status.paused) return null;
    if (allowLegacyMigrate && !cookieJar.hasCoreSso() && !memoryErrorForOpen(false)) {
      await untilAbort(signal, () => migrateLegacyEdgeProfileOnce(myEpoch));
      if (myEpoch !== signOutEpoch || stopping || status.paused) return null;
    }
    if (!cookieJar.hasCoreSso()) {
      const partCookies = withoutExpiredSso(await require('./w3-builtin-browser').readPersistCookies({
        electron: builtinElectron, portalUrl, testHooks, blockXgate,
      }).catch(() => []));
      if (myEpoch === signOutEpoch && !status.paused && partCookies.length) {
        cookieJar.storeCookies(partCookies, { confirmed: false, persistDisk: false });
      }
    }
    let clearedExpiredSso = false;
    if (cookieJar.hasCoreSso()) {
      const v = await cookieJar.verifyPortalAccount({ signal });
      if (myEpoch !== signOutEpoch || stopping || status.paused) return null;
      if (v.ok) {
        const fresh = cookieJar.toCdpCookies();
        rememberSsoCookies(fresh, { confirmed: true, epoch: myEpoch });
        await safeSeedPersist(fresh, myEpoch);
        log('fast http confirm ok (cookie-jar)');
        return { outcome: 'ok', via: 'http-jar' };
      }
      if (v.unauth) {
        dropExpiredSso();
        clearedExpiredSso = true;
      } else if (v.netError) {
        const code = v.code || (v.status ? `http-${v.status}` : 'network');
        log(`fast http confirm net-error ${code}`);
        return { outcome: 'net-error', code };
      }
    }
    if (!blockXgate && !status.paused && myEpoch === signOutEpoch) {
      const adopted = await cookieJar.tryAdoptCodeAgentSso({ signal });
      if (myEpoch !== signOutEpoch || stopping || status.paused) return null;
      if (adopted?.length) {
        rememberSsoCookies(adopted, { confirmed: true, epoch: myEpoch });
        await safeSeedPersist(adopted, myEpoch);
        log('fast http confirm ok (codeagent-sso)');
        return { outcome: 'ok', via: 'codeagent-sso' };
      }
    }
    return clearedExpiredSso ? { outcome: 'expired' } : null;
  }

  function silentCallbackDomain() {
    if (env.AI_HUB_W3_BROWSER_LOGIN === '0') return '';
    return require('../core/w3-login/local-callback').portalDomain(portalUrl());
  }

  // 第 2 层后台无感免密：使用一次性无头系统浏览器（Edge 优先，其次 Chrome）+ 空临时目录走同父域本地回调，
  // 0 弹窗、0 调试管道、0 常驻、8–12 秒硬超时，用完立即销毁进程树与临时目录；失败静默冷却并落第 3 层手动登录。
  async function trySilentHeadlessLogin(signal, { reason = 'silent' } = {}) {
    const myEpoch = signOutEpoch;
    if (!useBuiltin || !useAccount || stopping || status.paused || !enabled() || loginJob || logoutJob) return null;
    if (stateReadUnsafe && reason !== 'user') {
      log(`silent headless skipped (state-read-unsafe reason=${reason})`);
      return { outcome: 'skipped', reason: 'state-read-unsafe' };
    }
    if (blockXgate) return null;
    const domain = silentCallbackDomain();
    if (!domain || (!isPackagedNonElectronExe() && typeof headlessSilentLogin !== 'function')) return null;
    const isUser = reason === 'user';
    if (!isUser && settings.silentCheck === false) return null;
    if (!isUser && now() < silentHeadlessCooldownUntil) {
      log(`silent headless skipped (cooldown reason=${reason})`);
      return { outcome: 'skipped', reason: 'cooldown' };
    }
    if (!isUser) {
      try { if (roomQuiet?.()) return { outcome: 'skipped', reason: 'room-quiet' }; } catch { /* 查不到照常 */ }
    }
    if (memoryErrorForOpen(false)) return { outcome: 'skipped', reason: 'low-memory' };
    if (silentHeadlessInFlight) {
      try { return await untilAbort(signal, () => silentHeadlessInFlight); }
      catch (e) { if (e?.code === 'ABORT_ERR') throw e; return null; }
    }
    // 前置 1.5s 探测本机 xGate 端口：端口明确不在时无需起无头浏览器，直接跳过落第 3 层。
    let probeTid = null;
    const port = await Promise.race([
      Promise.resolve().then(() => probe()).catch(() => 'unknown'),
      new Promise(r => { probeTid = timers.setTimeout(() => r('unknown'), 1500); probeTid?.unref?.(); }),
    ]);
    timers.clearTimeout(probeTid);
    if (signal?.aborted) throw abortError();
    if (myEpoch !== signOutEpoch || stopping || status.paused || !enabled() || loginJob || logoutJob) return null;
    if (port === 'absent') {
      silentHeadlessCooldownUntil = now() + silentHeadlessCooldownMs;
      log('silent headless skipped (no-xgate)');
      return { outcome: 'skipped', reason: 'no-xgate' };
    }

    const myAbort = silentHeadlessAbort;
    const combinedSignal = AbortSignal.any([stopSignal.signal, signOut.signal, myAbort.signal, signal].filter(Boolean));
    const runner = typeof headlessSilentLogin === 'function'
      ? headlessSilentLogin
      : (o => require('./w3-headless-callback').runHeadlessSilentLogin(o));

    const run = (async () => {
      try {
        log(`silent headless start (${reason}) domain=${domain}`);
        const res = await runner({
          domain,
          env,
          signal: combinedSignal,
          timeoutMs: silentHeadlessTimeoutMs,
          request: httpVerify,
          lifecycle: edgeLifecycle(),
          log: line => log(line),
        });
        if (combinedSignal.aborted || myEpoch !== signOutEpoch || stopping || status.paused || !enabled()) {
          return { outcome: 'aborted', reason: 'cancelled' };
        }
        if (res?.ok && Array.isArray(res.cookies) && res.cookies.length) {
          rememberSsoCookies(res.cookies, { confirmed: true, epoch: myEpoch });
          await safeSeedPersist(res.cookies, myEpoch);
          if (myEpoch !== signOutEpoch || stopping || status.paused) {
            return { outcome: 'aborted', reason: 'cancelled' };
          }
          silentHeadlessCooldownUntil = 0;
          lastMethod = 'xgate';
          try { require('../core/w3-login/method-stats').bump(dataDir, 'xgate', { now: now() }); } catch { /* 统计失败不影响登录 */ }
          log(`silent headless ok browser=${res.browser || '-'} ms=${res.ms || 0}`);
          return { outcome: 'ok', via: 'silent-headless', xgate: 'on' };
        }
        const failReason = res?.reason || 'timeout';
        if (failReason !== 'cancelled') {
          silentHeadlessCooldownUntil = now() + silentHeadlessCooldownMs;
        }
        log(`silent headless fallback reason=${failReason} browser=${res?.browser || '-'} ms=${res?.ms || 0}`);
        if (failReason === 'network') return { outcome: 'net-error', code: 'network' };
        return { outcome: 'need-login', reason: failReason };
      } catch (e) {
        if (combinedSignal.aborted || e?.code === 'ABORT_ERR') return { outcome: 'aborted', reason: 'cancelled' };
        silentHeadlessCooldownUntil = now() + silentHeadlessCooldownMs;
        log(`silent headless error code=${e?.code || '-'}`);
        return { outcome: 'need-login', reason: e?.code || 'headless-failed' };
      }
    })();
    silentHeadlessInFlight = run;
    try {
      return await run;
    } finally {
      if (silentHeadlessInFlight === run) silentHeadlessInFlight = null;
    }
  }

  function scheduleStartupSilentCheck() {
    if (startupSilentScheduled || !useBuiltin || !useAccount || stopping || status.paused || !enabled() || stateReadUnsafe) return;
    if (settings.silentCheck === false || status.state === 'ok' || loginJob || logoutJob) return;
    if (!silentCallbackDomain() || (!isPackagedNonElectronExe() && typeof headlessSilentLogin !== 'function')) return;
    startupSilentScheduled = true;
    Promise.resolve().then(() => {
      if (stopping || status.paused || !enabled() || settings.silentCheck === false || loginJob || logoutJob || status.state === 'ok') return;
      void ensureFresh({ reason: 'startup' }).catch(() => {});
    });
  }

  function enabled() {
    if (stopping || env.AI_HUB_W3_CENTER === '0' || pipeBroken) return false;
    if (env.AI_HUB_W3_CENTER === '1') return true;
    return settings.enabled !== false;
  }
  // 只因「Edge 管道不可用」才停用（没被关掉、没在退出）：「手动登录」照样开默认浏览器，凭据暂存内存（2026-12-17 总负责人抽查定）。
  function pipeOnlyOff() {
    if (!pipeBroken || stopping || env.AI_HUB_W3_CENTER === '0') return false;
    return env.AI_HUB_W3_CENTER === '1' || settings.enabled !== false;
  }

  function log(line) {
    try {
      const { redact } = require('../core/hub-feedback');
      require('../core/log-rotate').appendRotating(path.join(dataDir, 'logs', LOG_FILE), `${new Date(now()).toISOString()} ${redact(line)}\n`, { maxBytes: 256 * 1024 });
    } catch { /* 日志失败不影响功能 */ }
  }
  if (testHooks && (blockXgate || loginHeadless || env.AI_HUB_W3_TEST_XGATE || env.AI_HUB_W3_TEST_PIPE)) log('TEST HOOKS ACTIVE');
  else if (env.AI_HUB_W3_TEST_BLOCK_XGATE || env.AI_HUB_W3_TEST_LOGIN_HEADLESS || env.AI_HUB_W3_TEST_XGATE || env.AI_HUB_W3_TEST_PIPE) log('test hooks refused (not an isolated test instance)');

  // 登录方式统计（只存本机，core/w3-login/method-stats.js）：xGate 自动登上 / 用户手动输入，其余不记。
  let lastMethod = ''; // 最近一次登上的方式（xgate / manual / ''），胶囊成功卡片据此决定要不要推免密（审查 m6 P0-2）
  function countMethod(r) {
    if (r?.outcome !== 'ok') return;
    try { const M = require('../core/w3-login/method-stats'); lastMethod = M.kindOf(r); if (lastMethod) M.bump(dataDir, lastMethod, { now: now() }); } catch { /* 统计失败不影响登录 */ }
  }
  // 登上过的标记（复审 r2 P1）：Edge 无头访问任何页面关掉后都会自动落一个空的 Cookies 文件，不能拿它判「登上过」。
  // 改为登录中心确认登上时在登录资料目录里写一个不含凭据的小标记（只有时间），退出删资料目录时随之删掉；状态文件丢了也凭它给「退出」。
  const SIGNED_MARK = 'hub-signed-in.json';
  function markSignedIn(at) {
    try {
      // 内置分区模式下将标记写入 w3-login 根目录，绝不新建空白的 edge-profile 目录以免误导签名版会议室组件（复审 Claude P1-1）。
      if (useBuiltin) P.writeJsonAtomic(path.join(files.root, SIGNED_MARK), { at });
      else if (fs.existsSync(files.profile)) fs.writeFileSync(path.join(files.profile, SIGNED_MARK), JSON.stringify({ at }));
    } catch { /* 少一个标记只影响状态文件丢失时的退出按钮 */ }
  }
  function hasSession() {
    try {
      return (useBuiltin && (cookieJar.hasCoreSso() || fs.existsSync(path.join(files.root, SIGNED_MARK))))
        || fs.existsSync(path.join(files.profile, SIGNED_MARK));
    } catch { return false; }
  }
  let compatWhere = ''; // Edge 兼容性设置在哪：hkcu / hklm（只在 reason=edge-compat 时有意义）
  function publicStatus() {
    let pending = null;
    try { pending = openxPending(); } catch { pending = null; }
    const p = pending && typeof pending === 'object' ? pending : { count: pending };
    const browserLoginAvailable = !!browserLoginSupportedDomain();
    const browserAutoOpenCapped = useBuiltin && browserOpenAttempts >= MAX_AUTO_BROWSER_OPENS;
    return { ...status, pipeHandoff, pipeRetryAt: pipeTimer ? pipeRetryAt : 0, edgeClosing: !!pendingClose, hasSession: hasSession(), lastMethod, compatWhere: status.reason === 'edge-compat' || status.edgeBlock === 'edge-compat' ? compatWhere : '', parked: parkedFresh(), enabled: enabled(), pipeUnsupported: pipeBroken, silentCheck: settings.silentCheck !== false, browserLogin: browserLoginOn(), browserLoginAvailable,
      // 「用 Chrome 登录」按钮（2026-12-14 mock v2）：能用时给按钮；连续失败 2 次或达默认浏览器上限后不再当主按钮；用成功过就不再显示说明小字。
      browserPrimary: !browserAutoOpenCapped && browserLoginAvailable && (Number(settings.browserFails) || 0) < BROWSER_FAIL_LIMIT, browserUsed: (Number(settings.browserOkAt) || 0) > 0, browserAutoOpenCapped, defaultBrowser,
      testHooks: !!(testHooks && (blockXgate || loginHeadless || env.AI_HUB_W3_TEST_PIPE === 'broken')),
      openxPending: Number.isFinite(p.count) ? p.count : null, openxReconciling: !!p.reconciling, tone: W.pillTone(status, now()) };
  }
  function persistStateStrict(st) {
    try { P.writeJsonAtomic(files.state, W.persistable(st)); return true; } catch { return false; }
  }
  function setStatus(next, { restored = false } = {}) {
    if (expired()) return false;
    const prev = status;
    status = next;
    const saved = persistStateStrict(status);
    if (prev.state !== next.state || prev.reason !== next.reason || prev.xgate !== next.xgate) log(`state ${prev.state}->${next.state} reason=${next.reason || '-'} xgate=${next.xgate}`);
    const pub = publicStatus();
    try { sendToRenderer('w3-login:state', pub); } catch { /* 窗口未就绪 */ }
    bus.emit('state', pub);
    // restored：重启后凭 Cookie 过期时间恢复的已登录不是「刚登上」，不发 login-ok（免得触发补记等联动在空闲时开 Edge）。
    if (prev.state !== 'ok' && next.state === 'ok') { try { writeRoomFlag?.(); } catch { /* 组件目录未就绪 */ } if (!restored) bus.emit('login-ok', pub); }
    return saved;
  }
  const apply = action => {
    if (expired()) return;
    if (action.type === 'result') {
      if (['check-timeout', 'login-no-progress', 'close-incomplete'].includes(action.reason)) stalls++;
      else if (action.reason === 'cancelled' || action.reason === 'browser-cancelled') { stalls = pipeFailures = 0; }
      else if (!['pipe-unsupported', 'pipe-retry', 'edge-failed', 'edge-busy'].includes(action.reason)) stalls = 0;
    }
    if (action?.type === 'result' && action.outcome === 'ok') parked = null; // 已登上：暂存的旧凭据作废
    const at = now();
    if (action.type === 'result') lastErrorAt = action.outcome === 'error' && !['pipe-retry', 'low-memory', 'edge-busy'].includes(action.reason) ? at : -Infinity;
    if (action.type === 'result' && action.outcome === 'ok') { clearLowMemoryRetry(); lastEdgeBlock = null; demandFails = 0; demandBackoffUntil = 0; browserOpenAttempts = 0; silentHeadlessCooldownUntil = 0; markSignedIn(at); }
    setStatus({ ...W.reduce(status, { at, ...action }), bgChecking: action.type === 'result' ? false : status.bgChecking });
  };

  // 同一时刻只有一件事用这份资料：排队执行。
  // 每个操作有自己的取消域和编号。期限到了先作废，再放行队列，迟到的回调仍在原取消域里。
  function exclusive(fn, options = {}) {
    const { kind = '关闭', feature, limit = 90000, ac = new AbortController(), onTimeout, skip } = options;
    const execute = async () => {
      if (skip?.()) return publicStatus();
      const op = activeOp = { id: ++serial, kind, feature, ac, start: now(), expired: false, rebuilt: false };
      let timer, cancelTimer, onCancel;
      const timeout = new Promise(resolve => {
        const expire = () => scope.exit(() => {
          if (activeOp !== op || op.expired) return;
          op.expired = true;
          ac.abort('operation-timeout');
          if (['operation-timeout', 'timeout', 'no-progress', 'budget'].includes(ac.signal.reason)) heal('操作超时', op);
          if (op.lock && live?.lock !== op.lock && pendingClose !== op.lock) finishClose(op.lock);
          const finish = () => resolve(onTimeout ? onTimeout() : false);
          // 让下一位看到关窗后的实际状态，不能在关窗进行中就把它放出去。
          void closeEdge().then(finish, finish);
        });
        timer = awake.after(expire, limit);
        // 正常取消先让窗口自己收尾。底层不响应时仍须解除串行阻塞，写操作只认独立期限。
        if (kind === '登录' || kind === '检查' || kind === '读取') {
          onCancel = () => { if (!op.expired) cancelTimer = awake.after(expire, 1000); };
          ac.signal.addEventListener('abort', onCancel, { once: true });
        }
      });
      try {
        const running = Promise.resolve(scope.run(op, () => fn(op))).then(
          value => op.expired ? timeout : value,
          error => { if (op.expired) return timeout; throw error; });
        return await Promise.race([running, timeout]);
      }
      finally {
        timer.cancel();
        cancelTimer?.cancel();
        if (onCancel) ac.signal.removeEventListener('abort', onCancel);
        if (activeOp === op) activeOp = null;
      }
    };
    const run = queue.then(execute, execute);
    queue = run.catch(() => {});
    return run;
  }

  function waitHint(kind) {
    if (status.state !== 'logging-in' || expired()) return;
    const reason = ['read', 'other-read', 'room'].includes(kind) ? 'waiting-' + kind : 'waiting-write';
    if (status.reason !== reason) setStatus({ ...status, reason });
  }
  async function yieldRead() {
    const op = activeOp;
    if (op?.kind !== '读取' || !canRetryRead(op.feature) || op.ac.signal.aborted) return;
    if (op.snapshot) await Promise.race([Promise.resolve().then(op.snapshot).catch(() => {}), delay(500)]);
    if (activeOp !== op || !loginJob) return;
    heal('让出名额', op);
    op.ac.abort('yield');
  }

  // ---------- Edge 实例 ----------
  function reusableEdge(visible) {
    return live && live.visible === visible && !live.browser.closed ? live : null;
  }
  function memoryErrorForOpen(visible) {
    return reusableEdge(visible) ? null : edgeLifecycle().lowMemoryError?.();
  }
  // 只重开浏览器和管道，不清除持久资料，不重放任何业务回调。
  async function rebuild(signal) {
    const op = scope.getStore();
    if (!op || op.rebuilt || op.expired || pipeHandoff || op.kind === '提交' || signal?.aborted || pendingClose || roomQuiet?.()) return false;
    op.rebuilt = true;
    if (!await closeEdge() || op.expired || signal?.aborted) return false;
    heal('重建通道', op);
    stalls = pipeFailures = retryPipeAt = 0;
    lastEdgeBlock = null;
    if (pipeBroken) op.pipeTrial = true;
    op.resetOpening?.();
    return true;
  }
  async function openEdge(opts) {
    const op = scope.getStore();
    if ((opts.priority || op?.userCheck) && (stalls >= 2 || pipeBroken)) await rebuild(opts.signal);
    try { return await openOnce(opts); }
    catch (e) {
      if (expired() || opts.signal?.aborted) throw e;
      if (['W3_PIPE_RETRY', 'W3_PIPE_UNSUPPORTED', 'W3_EDGE_START_TIMEOUT'].includes(e.code)) {
        if (e.code !== 'W3_PIPE_RETRY' || e.actualFailure) stalls++;
        if ((stalls >= 2 || pipeBroken) && (opts.priority || op?.userCheck) && await rebuild(opts.signal)) return openOnce(opts);
      } else if (e.code !== 'W3_CLOSE_INCOMPLETE') stalls = 0;
      throw e;
    }
  }
  async function confirmPortal(open, visit) {
    let ctx = await openEdge(open);
    const ready = () => {
      if (open.signal.aborted || expired()) throw abortError();
      if (open.visible) {
        scope.getStore().opened();
        setStatus({ ...status, reason: '' });
      }
    };
    ready();
    let result = await visitPortal(ctx, visit);
    if (stalls >= 1 && ['check-timeout', 'login-no-progress'].includes(result.reason) && await rebuild(open.signal)) {
      ctx = await openOnce(open);
      ready();
      result = await visitPortal(ctx, { ...visit, automaticUntil: now() + loginAutomaticMs });
    }
    if (result.outcome === 'ok') await captureSsoCookies(ctx);
    return result;
  }
  async function openOnce({ visible, signal = null, waitMs = 60000, priority = false }) {
    const op = scope.getStore();
    if (op?.expired) throw abortError();
    if (signal?.aborted || stopping) throw Object.assign(new Error('已取消'), { code: 'ABORT_ERR' });
    if (!await profileFree(signal)) throw closeError(signal);
    const reusable = reusableEdge(visible);
    if (reusable) { if (reusable.idleTimer) { timers.clearTimeout(reusable.idleTimer); reusable.idleTimer = null; } return reusable; }
    const memoryError = memoryErrorForOpen(visible);
    if (memoryError) throw memoryError;
    if (!await closeEdge() && !await profileFree(signal)) throw closeError(signal);
    if (signal?.aborted || expired()) throw abortError();
    const beforeRoom = status.reason;
    let lock;
    if (useBuiltin) {
      let released = false;
      lock = { held: () => !released, release() { released = true; } };
    } else {
      if (priority && fs.existsSync(files.lock)) waitHint('room');
      sweepStaleLocks(files.lock);
      lock = await acquireProfileLock(files.lock, { owner: 'hub', waitMs, profileDir: files.profile, browserHolds, signal, ...lockOpts });
    }
    if (op) op.lock = lock;
    let browser = null;
    try {
      if (expired() || signal?.aborted) throw abortError();
      if (!useBuiltin) {
        if (priority && status.reason === 'waiting-room') setStatus({ ...status, reason: beforeRoom });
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
      }
      log(`edge open ${visible ? 'visible' : 'headless'}`);
      try {
        browser = await startBrowser({ lockHeld: () => lock.held() && !op?.expired,
          onWait: priority ? waitHint : null, yieldAfterMs: priority ? YIELD_MS - (now() - (status.chain?.startedAt ?? now())) : undefined,
          purpose: visible ? 'w3 登录窗口' : 'w3 登录确认', env, logger, userDataDir: files.profile,
          // 关掉「本机网络访问」限制（2026-12-08）：登录页向本机 18080 要免密票据，新版 Edge 在登录站地址被当成公网时拦下
          // （原因码 LocalNetworkAccessPermissionDenied，无头无人点允许；调试协议预先授权也放不开）。受管电脑的 Edge 策略
          // LocalNetworkAccessRestrictionsEnabled=0 做的是同一件事，这里让自己这份 Edge 与之一致，不依赖策略是否下发到位。
          visible: visible && !loginHeadless, appWindow: appWindow(), windowSize: '520,760', extraArgs: ['--restore-last-session', '--disable-features=LocalNetworkAccessChecks'], startWaitMs: 45000,
          maxLifeMs: visible ? LOGIN_MAX_MS + 120000 : 15 * 60000, slotWaitMs: visible ? undefined : waitMs, slotPriority: priority, signal });
      } catch (e) {
        // 一般启动失败只报错、下次再试，不重建资料（负责人决定 ②）。
        log(`edge start failed code=${e.code || '-'}`);
        throw e;
      }
      if (expired() || !lock.held()) {
        await browser.close();
        throw abortError();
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
      if (expired() || live?.lock !== lock) throw abortError();
      live.defaultContext = [...sessions.values()][0]?.contextId ?? null;
      log(`edge ready mode=${browser.mode || 'pipe'} pages=${new Set([...sessions.values()].map(s => s.targetId)).size} trimmed=${extraTargets.length}`);
      return live;
    } catch (e) {
      if (e.code === 'W3_PROFILE_BUSY' && !lock.held() && op) heal('锁已易主', op);
      if (live && live.lock === lock) await closeEdge();
      else if (e.edgeClosed && !expired()) finishClose(lock, e.edgeClosed);
      else if (pendingClose !== lock) lock.release();
      throw e;
    }
  }
  function recordLoginEvent(obs, m) {
    const p = m.params;
    if (!p) return;
    if (m.method === 'Runtime.bindingCalled' && p.name === INPUT_BINDING) { obs.manualInput = true; return; }
    const key = `${m.sessionId}:${p.requestId}`;
    if (m.method === 'Network.requestWillBeSent') {
      // 同一 requestId 复用或重定向：先清掉上一段的状态；从 xGate 发出的重定向说明 xGate 已经应答过（复审 P1）。
      const redirectedFromXgate = !!p.redirectResponse && XGATE_URL.test(p.redirectResponse.url || '') && obs.requests.has(key);
      obs.requests.delete(key);
      obs.pendingSince.delete(key);
      obs.responded.delete(key);
      let host = '';
      try { host = new URL(p.documentURL).hostname; } catch { /* no login document */ }
      if (['Fetch', 'XHR', 'Script'].includes(p.type) && p.request?.method !== 'OPTIONS' && XGATE_URL.test(p.request?.url || '') && obs.loginHosts.includes(host)) {
        obs.requests.set(key, false);
        obs.pendingSince.set(key, now());
        if (redirectedFromXgate) obs.responded.add(key);
        obs.attempts += 1;
      }
    } else if (m.method === 'Network.webSocketCreated') {
      if (XGATE_URL.test(p.url || '')) {
        obs.requests.set(key, false);
        obs.pendingSince.set(key, now());
        obs.attempts += 1;
      }
    } else if (m.method === 'Network.webSocketHandshakeResponseReceived' && obs.requests.has(key)) {
      if (Number(p.response?.status) === 101) obs.xgateOk = true;
      obs.requests.delete(key);
      obs.pendingSince.delete(key);
    } else if (m.method === 'Network.responseReceived' && obs.requests.has(key)) {
      const r = p.response;
      obs.requests.set(key, !!r && XGATE_URL.test(r.url) && r.status >= 200 && r.status < 300 && !r.fromDiskCache && !r.fromServiceWorker);
      if (r && !(r.status >= 200 && r.status < 300)) noteXgateFailure(obs, `http-${Number(r.status) || 0}`);
      if (r) obs.responded.add(key);
    } else if (m.method === 'Network.loadingFinished' || m.method === 'Network.loadingFailed') {
      if (m.method === 'Network.loadingFinished' && obs.requests.get(key)) obs.xgateOk = true;
      // 请求没到 xGate 就被浏览器拦下（本机网络访问、私有网络访问、混合内容等）：记原因码，免密结论改判「未确认」而不是「没打开」。
      // 只认这几类拦截原因码，且这条请求没收到过应答（2026-12-08 复审 P1）：xGate 已经应答、只是应答缺跨域头这类
      // 普通跨域错误，说明请求到过 xGate，照旧按「没打开免密」处理，真没开免密的人才看得到 4 步指引。
      if (m.method === 'Network.loadingFailed' && obs.requests.has(key)) {
        const why = p.corsErrorStatus?.corsError || p.blockedReason || '';
        if (why && !obs.responded.has(key) && XGATE_BLOCK_CODE.test(why)) obs.browserBlocked = true;
        noteXgateFailure(obs, why || p.errorText || 'failed');
      }
      obs.requests.delete(key);
      obs.pendingSince.delete(key);
      obs.responded.delete(key);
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
      // 推广条失败不影响登录与输入观察。
      if (status.xgate !== 'on') await conn.send('Page.addScriptToEvaluateOnNewDocument', { source: PROMO_JS, worldName: INPUT_WORLD }, 3000, sid).catch(() => null);
      return !!(binding?.result && script?.result);
    } catch { return false; }
    finally { if (waiting) await conn.send('Runtime.runIfWaitingForDebugger', {}, 3000, sid); }
  }
  async function closeEdge() {
    if (expired()) return false;
    if (closing) return closing;
    const cur = live;
    if (!cur) return !pendingClose;
    live = null;
    pendingClose = cur.lock;
    pendingSince = now();
    closing = closeWindow(cur).finally(() => { closing = null; });
    return closing;
  }
  // 登录已确认时，给强制回收留出时间。沿用 finishClose 对 whenClosed 和资料锁的核验。
  async function closeAfterLogin(result, signal) {
    if (result.outcome !== 'ok' || signal.aborted || stopping || status.paused) return closeEdge();
    scope.getStore()?.confirmed?.(); // 已经登上，只剩收尾，3 分钟总期限不再打断
    setStatus({ ...status, reason: 'waiting-close' });
    return await closeEdge() || profileFree(signal);
  }
  const closeError = signal => signal?.aborted || expired() || status.paused ? abortError()
    : Object.assign(new Error('Edge 仍占用登录资料'), { code: 'W3_CLOSE_INCOMPLETE' });
  // 上一个 Edge 还在关：从开始关窗算起最多等 30 秒，关完立刻继续。早已超过的不再等，避免每次都白等。
  async function profileFree(signal) {
    if (!pendingClose) return true;
    const left = pendingSince + CLOSE_WAIT_MS - now();
    if (left <= 0 || signal?.aborted || expired() || stopping || status.paused) return false;
    let timer, done;
    try {
      await new Promise(resolve => {
        done = resolve;
        bus.once('profile-free', done);
        bus.once('logout', done);
        signal?.addEventListener('abort', done, { once: true });
        timer = timers.setTimeout(done, left);
        timer.unref?.();
      });
      return !pendingClose && !status.paused;
    } finally {
      timers.clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      bus.off('profile-free', done);
      bus.off('logout', done);
    }
  }
  async function closeWindow(cur) {
    log('edge close');
    if (cur.idleTimer) timers.clearTimeout(cur.idleTimer);
    // 防止底层关闭回调丢失后整个队列一直停在这里。仍有进程时由登记层继续收尾。
    let guard;
    const limit = new Promise(resolve => {
      guard = setTimeout(() => resolve(false), 12000);
      guard.unref?.();
    });
    const close = async () => {
      try {
        // 下次「继续上次浏览」只恢复空白页。
        await Promise.all([...cur.sessions.entries()].filter(([, s]) => !s.contextId || s.contextId === cur.defaultContext)
          .map(([sid]) => cur.conn.send('Page.navigate', { url: 'about:blank' }, 2000, sid)));
      } catch { /* 浏览器已关 */ }
      let graceful = false;
      try { graceful = await cur.browser.close(); } catch (e) { log(`close error ${e.code || ''}`); }
      return graceful;
    };
    const graceful = await Promise.race([close(), limit]).finally(() => clearTimeout(guard));
    const closed = finishClose(cur.lock, cur.browser.cleanupPending ? cur.browser.whenClosed : null);
    log(`edge close complete=${closed} graceful=${!!graceful}`);
    return closed;
  }
  function finishClose(lock, browserExit = null) {
    const since = now();
    const inspect = () => {
      if (pendingClose && pendingClose !== lock) return false;
      if (!useBuiltin && browserHolds(files.profile)) return false;
      try { if (!useBuiltin && lock.held()) scrubStorage(); } finally { lock.release(); if (pendingClose === lock) pendingClose = null; }
      bus.emit('profile-free');
      return true;
    };
    if (!browserExit && inspect()) return true;
    if (!pendingClose) pendingSince = since;
    pendingClose = lock;
    const retry = () => {
      if (pendingClose !== lock) return;
      if (inspect()) {
        heal('关闭恢复', { kind: '关闭', start: since });
        if (pipeHandoff && !stopping) scope.exit(() => setStatus(status));
        return;
      }
      const t = timers.setTimeout(retry, 5000);
      t.unref?.();
    };
    if (browserExit) void browserExit.then(result => {
      // 进程扫描超时不能当作资料已空闲；由管道按退避复查，确认后再验一次文件锁。
      if (result?.onProfileFree) result.onProfileFree(retry);
      else retry();
    });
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
    if (expired() || !live || live.visible) return;
    if (live.idleTimer) timers.clearTimeout(live.idleTimer);
    const idle = live;
    live.idleTimer = timers.setTimeout(() => exclusive(() => live === idle && idle.idleTimer ? closeEdge() : false), IDLE_CLOSE_MS);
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
  async function sample(send, sid, portalOrigin, portalHost = '', ctx = null, signal = null) {
    const r = await send('Runtime.evaluate', { expression: SAMPLE_JS, returnByValue: true }, 4000, sid);
    if (r?.closed) return { closed: true };
    let v = {};
    try { v = JSON.parse(r?.result?.result?.value || '{}'); } catch { return {}; }
    const host = hostOf(v.href);
    const origin = originOf(v.href);
    const out = { pwd: !!v.pwd, xgateTrying: !!v.xgateTrying, textLen: Number(v.textLen) || 0, host, netError: /^chrome-error:/.test(String(v.href || '')) };
    if (useAccount && origin === portalOrigin && !out.pwd) {
      const a = await send('Runtime.evaluate', { expression: ACCOUNT_JS, returnByValue: true, awaitPromise: true }, 8000, sid);
      out.account = a?.result?.result?.value === true;
    } else if (useAccount && portalHost && host === portalHost && /^http:/i.test(origin) && /^https:/i.test(portalOrigin) && !out.pwd) {
      // 真机内网门户（https://w3.<公司域>/）在统一认证完成后会回跳到同域 http://w3.<公司域>/next/indexa.html；
      // 旧版因 origin ('http://...') !== portalOrigin ('https://...') 永不触发账号接口校验而白等 45 秒超时（重启软件后才生效）。
      // 此处一旦检测到分区已获单点核心 Cookie，优先以纯 HTTPS 直验门户账号接口秒级落账，或将页面升级回 https:// 门户源继续判定。
      const all = (await ctx?.conn?.send?.('Storage.getCookies', {}, 3000))?.result?.cookies || [];
      if (all.some(c => CORE_SSO_NAMES.has(c.name))) {
        if (useBuiltin) {
          cookieJar.storeCookies(all, { confirmed: false, persistDisk: false });
          const vAcc = await cookieJar.verifyPortalAccount({ signal }).catch(() => ({ ok: false }));
          out.account = !!vAcc?.ok;
        }
        if (!out.account) {
          await send('Page.navigate', { url: `${portalOrigin}/` }, 8000, sid).catch(() => {});
        }
      }
    }
    return out;
  }

  // 在默认上下文里打开门户并判定。anyTab=true（登录小窗）时监视默认上下文的所有标签，等用户在官方页完成。
  async function visitPortal(ctx, { budgetMs, signal, anyTab, automaticUntil = Infinity }, retried = false) {
    if (!retried && beforeVisit) { try { await untilAbort(signal, () => beforeVisit()); } catch (e) { if (e?.code === 'ABORT_ERR') throw e; } }
    const url = portalUrl();
    if (!url) return { outcome: 'error', reason: 'network' };
    const observation = { loginHosts: C.scopeForPortal(url)?.loginHosts || [], requests: new Map(), xgateOk: false, manualInput: false,
      attempts: 0, failures: [], browserBlocked: false, lastHost: '', sawPwd: false, pendingSince: new Map(), responded: new Set() };
    ctx.observation = observation;
    let r;
    try { r = await monitorPortal(ctx, { url, budgetMs, signal, anyTab, observation, automaticUntil, retried }); }
    finally { ctx.observation = null; }
    // #2728：门户主机解析不到、已改用回退地址 → 换新地址重开一次（只一次），不停在错误页占着后台 Edge。
    return r?.retryFallback ? visitPortal(ctx, { budgetMs, signal, anyTab, automaticUntil }, true) : r;
  }
  async function monitorPortal(ctx, { url, budgetMs, signal, anyTab, observation, automaticUntil, retried = false }) {
    const send = (...args) => untilAbort(signal, () => ctx.conn.send(...args));
    const portalHost = hostOf(url);
    const portalOrigin = originOf(url);
    const startedAt = now();
    let lastPoll = startedAt, sleepMs = 0, lastSleep = awake.elapsedSleep();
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
    if (!retried && onUnresolved && /ERR_NAME_NOT_RESOLVED/.test(nav?.result?.errorText || '')) {
      let moved = false;
      try { moved = await untilAbort(signal, () => onUnresolved(portalHost)); } catch (e) { if (e?.code === 'ABORT_ERR') throw e; }
      let next = ''; try { next = portalUrl() || ''; } catch { next = ''; }
      if (moved && next && next !== url) { log(`portal unresolved host=${portalHost}, retry fallback`); return { retryFallback: true }; }
    }
    if (nav?.result?.errorText && /ERR_(NAME|CONNECTION|ADDRESS|INTERNET|TIMED_OUT|NETWORK|PROXY|TUNNEL)/.test(nav.result.errorText)) {
      if (!anyTab) return { outcome: 'error', reason: 'network' };
      showNetworkProblem();
    }
    for (;;) {
      if (signal?.aborted) return { outcome: 'need-login', reason: signal.reason === 'timeout' ? 'timeout' : 'cancelled', ...mergedSeen(), aborted: true };
      if (ctx.browser.closed || ctx.conn.closed) return { outcome: anyTab ? 'need-login' : 'error', reason: anyTab ? 'cancelled' : 'edge-failed', ...mergedSeen(), closed: true };
      // 进程/管道先判活。长时间未运行轮询时，把挂起时间从窗口和页面判定的预算一起扣除。
      const wall = now();
      const slept = awake.elapsedSleep();
      sleepMs += slept - lastSleep || (wall - lastPoll > 90000 ? wall - lastPoll : 0);
      lastSleep = slept;
      lastPoll = wall;
      const elapsed = wall - sleepMs - startedAt;
      if (elapsed >= budgetMs) return { outcome: anyTab ? 'need-login' : 'error', reason: anyTab ? 'timeout' : 'check-timeout', ...mergedSeen() };
      if (anyTab && sampled && !needsWindow && wall - sleepMs >= automaticUntil) return { outcome: 'error', reason: 'login-no-progress', ...mergedSeen() };
      const sids = anyTab ? [...ctx.sessions.entries()].filter(([, s]) => !s.contextId || s.contextId === ctx.defaultContext).map(([k]) => k) : [sid];
      let verdict = null;
      for (const s of sids) {
        if (anyTab && !await untilAbort(signal, () => ctx.sessions.get(s)?.ready)) observation.manualInput = true; // observation unavailable
        const smp = await sample(send, s, portalOrigin, portalHost, ctx, signal);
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
        const v = judges.get(s).feed(smp, now() - sleepMs);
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
    if (expired()) throw abortError();
    if (port === 'running' || port === 'absent') lastPort = port; // 按需确认据此判断端口是否由不通变通（复审 P1-4）
    const obs = { outcome: result.outcome, manualInput: result.manualInput, xgateOk: result.xgateOk, xgateBlocked: result.xgateBlocked, xgatePort: port };
    const xgate = W.xgateVerdict(obs, status.xgate);
    const kept = W.xgateKept(obs, status.xgate);
    log(`verdict outcome=${result.outcome} reason=${result.reason || '-'} xgate=${xgate}${kept ? '(kept)' : ''} port=${port} ${result.evidence || ''}`.trim());
    return { xgate, kept };
  }
  // Edge 不可用类原因（兜底链 §3）：本次登录里撞到过就不再让用户去日常浏览器 / Edge 小窗白登一趟。
  // 只在一次登录任务内有效（login() 开头清空）：用户清完内存、装好 Edge、手动取消兼容设置后再点，立即重新实测（复审 P0-1）；
  // 跨次真正要挡的「管道不可用」由 pipeBroken 负责。
  const EDGE_BLOCK = new Set(['no-edge', 'pipe-unsupported', 'low-memory', 'edge-compat']);
  let lastEdgeBlock = null; // { reason, at, error }
  function noteEdgeBlock(reason, error = null) { if (!expired() && EDGE_BLOCK.has(reason)) lastEdgeBlock = { reason, at: now(), error }; }
  function edgeBlocked() {
    if (pipeBroken && !scope.getStore()?.pipeTrial) return 'pipe-unsupported';
    return lastEdgeBlock ? lastEdgeBlock.reason : '';
  }
  // 只在已加载过 edge-headless 时清它的「没找到」缓存：不为这一步多加载模块（怠速红线）。
  function forgetEdgeMiss() {
    try { const m = require.cache[require.resolve('./edge-headless')]; if (m) m.exports.forgetEdgeMiss?.(); } catch { /* 没加载过就没有缓存 */ }
  }
  function errorReason(e) {
    const why = errorReasonOf(e);
    noteEdgeBlock(why, e);
    return why;
  }
  function errorReasonOf(e) {
    if (e?.code === 'W3_EDGE_COMPAT') { compatWhere = e.compatWhere || ''; return 'edge-compat'; }
    if (e?.code === 'W3_PIPE_UNSUPPORTED') return 'pipe-unsupported';
    if (e?.code === 'W3_PIPE_RETRY') return 'pipe-retry';
    if (e?.code === 'W3_CLOSE_INCOMPLETE') return 'close-incomplete';
    if (e?.code === 'CHILD_EDGE_UNVERIFIED') return 'edge-unverified';
    if (e?.code === 'W3_PROFILE_BUSY') return 'busy';
    if (e?.code === 'CHILD_QUEUE_TIMEOUT') return 'edge-busy';
    if (e?.code === 'W3_PROFILE_RESET') return 'profile-reset';
    if (/没有找到 Edge/.test(String(e?.message || ''))) return 'no-edge';
    return 'edge-failed';
  }

  function showLowMemory(error, retryAction) {
    apply({ type: 'result', outcome: 'error', reason: 'low-memory', freeMB: error.freeMB, retryAction });
  }
  // force：用户点的检查、功能报未登录后的复核撞上名额排队（2026-12-09 审查 P1/P2-1）——这类复核不该因关了「后台静默确认」就丢掉，
  // 1 分钟后补查一次（reason=retry，再撞上就按静默开关走，不无限重排）。
  // 包3#4 第二版：后台不再定时复核，后台类确认撞上低内存/名额就作罢，等下次真用到 w3 时再确认（不为它排定时器）。
  function deferLowMemoryCheck({ force = false } = {}) {
    if (status.bgChecking) setStatus({ ...status, bgChecking: false });
    if (lowMemoryRetry || status.paused || !enabled() || !force) return;
    lowMemoryRetry = timers.setTimeout(() => { lowMemoryRetry = null; let quietRoom = false; try { quietRoom = !!roomQuiet?.(); } catch { /* 判断不了就照常 */ } if (!quietRoom) check({ reason: 'retry' }).catch(() => {}); }, LOW_MEMORY_RETRY_MS);
    lowMemoryRetry?.unref?.();
  }
  function clearLowMemoryRetry() {
    if (lowMemoryRetry) timers.clearTimeout(lowMemoryRetry);
    lowMemoryRetry = null;
  }

  // ---------- 对外动作 ----------
  // reason：user（用户点「检查」，胶囊转圈）、panel（打开面板自检，60 秒冷却）、silent（后台，不转圈）、feature（功能报未登录后复核，不转圈）。
  function check({ reason = 'user' } = {}) {
    lastCheckRan = false;
    const recovery = reason === 'pipe-recovery' && pipeOnlyOff() && !pipeHandoff;
    // 管道不可用时浏览器里已登好（凭据暂存）：用户修好后点「重新确认」= 重新试一次管道；再失败一次就照旧判不可用（凭据仍暂存）。
    if (reason === 'user' && pipeOnlyOff() && parkedFresh() && !logoutJob && !loginJob && !status.paused) {
      log('check: retry pipe for parked');
      return Promise.resolve(login({ source: 'pill', via: 'browser', useParked: true }));
    }
    if ((!enabled() && !recovery && !(reason === 'user' && pipeOnlyOff())) || logoutJob || loginJob || status.paused || status.state === 'logging-in') return Promise.resolve(publicStatus());
    if (reason === 'user') { forgetEdgeMiss(); lastEdgeBlock = null; demandFails = 0; demandBackoffUntil = 0; legacyMigrateCooldownUntil = 0; }
    // 浏览器里已登好、凭据还暂存着（当时 Edge 不可用）：「重新确认」= 把它写进 HUB-H 的 Edge 资料（Edge 仍不可用就照旧就地给原因）。
    if (reason === 'user' && parkedFresh()) { log('check -> import parked'); login({ source: 'pill', via: 'browser', useParked: true }); return Promise.resolve(publicStatus()); }
    if (parkedFresh() && !recovery) return Promise.resolve(publicStatus());
    const quiet = recovery || reason === 'silent' || reason === 'feature' || reason === 'panel' || reason === 'retry';
    if (reason === 'panel') { if (now() - lastPanelCheckAt < PANEL_CHECK_COOLDOWN_MS) return Promise.resolve(publicStatus()); lastPanelCheckAt = now(); }
    if (!quiet && status.state !== 'checking') apply({ type: 'start', kind: 'check' });
    // 已有可核验登录态时优先尝试零窗口纯 HTTP 快速核验，不在入口处因低内存提前误挡；真需要开浏览器或老资料迁移时再按低内存门禁拦截。
    const canTryZeroWindowHttp = useBuiltin && useAccount && !recovery
      && (cookieJar.hasCoreSso() || (() => { try { return fs.existsSync(path.join(files.root, SIGNED_MARK)); } catch { return false; } })());
    const memoryError = canTryZeroWindowHttp ? null : memoryErrorForOpen(false);
    if (memoryError) {
      if (quiet) deferLowMemoryCheck({ force: reason === 'feature' });
      else showLowMemory(memoryError, 'check');
      return Promise.resolve(publicStatus());
    }
    if (quiet) { if (!status.bgChecking && status.state !== 'checking') setStatus({ ...status, bgChecking: true }); }
    const ac = new AbortController();
    const settleAborted = () => {
      if (status.state === 'checking') setStatus({ ...status, state: status.lastConfirmedAt ? 'ok' : 'unknown', busySince: 0, bgChecking: false });
      else if (status.bgChecking) setStatus({ ...status, bgChecking: false });
    };
    return exclusive(async op => {
      op.userCheck = reason === 'user';
      op.pipeTrial = recovery || op.userCheck;
      if (stopping || status.paused || loginJob) { settleAborted(); return publicStatus(); }
      checkAbort = ac;
      log(`check start (${reason})`);
      try {
        if (recovery && (parkedFresh() || settings.silentCheck === false)) {
          // 仅确认管道可用，不替用户导入暂存凭据，也不在关闭静默检查时访问门户。
          await openEdge({ visible: false, signal: ac.signal, waitMs: FEATURE_LOCK_WAIT_MS });
          await closeEdge();
          if (!ac.signal.aborted) setStatus({ ...status, state: 'unknown', reason: '', bgChecking: false });
          return publicStatus();
        }
        if (useBuiltin && useAccount) {
          const fast = await tryFastHttpConfirm(ac.signal, { allowLegacyMigrate: !memoryErrorForOpen(false) });
          if (ac.signal.aborted) { settleAborted(); return publicStatus(); }
          if (fast?.outcome === 'ok') {
            lastCheckRan = true;
            apply({ type: 'result', outcome: 'ok', reason: '' });
            syncKeepalive();
            return publicStatus();
          }
          if (fast?.outcome === 'net-error' && isPackagedNonElectronExe() && browserLoginSupportedDomain()) {
            lastCheckRan = true;
            log(`check fast net-error (${reason})`);
            if (quiet) settleAborted();
            else apply({ type: 'result', outcome: 'error', reason: 'network', retryAction: 'check' });
            return publicStatus();
          }
          const hadExpiredSso = fast?.outcome === 'expired';
          const memAfterFast = memoryErrorForOpen(false);
          if (memAfterFast) {
            if (quiet) {
              if (hadExpiredSso && status.state === 'ok' && !cookieJar.hasCoreSso()) {
                apply({ type: 'result', outcome: 'need-login', reason: 'expired' });
              }
              deferLowMemoryCheck({ force: reason === 'feature' });
            } else showLowMemory(memAfterFast, 'check');
            return publicStatus();
          }
          // 三层接力第 2 层：无有效加密罐时，先用无头系统浏览器（Edge/Chrome）走同父域本地回调静默免密（0 弹窗、8–12 秒硬超时）；
          // 无感不了（无浏览器/无免密/策略拦截/超时）再静默落第 3 层 need-login 交由手动登录兜底，绝不后台弹默认浏览器、不误判 xgate=off。
          if ((!fast || hadExpiredSso) && (isPackagedNonElectronExe() || typeof headlessSilentLogin === 'function') && silentCallbackDomain()) {
            const silentRes = await trySilentHeadlessLogin(ac.signal, { reason });
            if (ac.signal.aborted || silentRes?.outcome === 'aborted') { settleAborted(); return publicStatus(); }
            if (silentRes?.outcome === 'ok') {
              lastCheckRan = true;
              apply({ type: 'result', outcome: 'ok', reason: '', xgate: 'on' });
              syncKeepalive();
              return publicStatus();
            }
            if (silentRes?.outcome === 'net-error') {
              lastCheckRan = true;
              if (quiet) {
                if (hadExpiredSso && status.state === 'ok' && !cookieJar.hasCoreSso()) {
                  apply({ type: 'result', outcome: 'need-login', reason: 'expired' });
                } else settleAborted();
              } else apply({ type: 'result', outcome: 'error', reason: 'network', retryAction: 'check' });
              return publicStatus();
            }
            if (isPackagedNonElectronExe()) {
              lastCheckRan = true;
              log('check fallback need-login (silent headless unavailable, ready for manual login)');
              apply({ type: 'result', outcome: 'need-login', reason: status.lastConfirmedAt ? 'expired' : 'not-logged-in' });
              return publicStatus();
            }
          }
        }
        const r = await confirmPortal({ visible: false, signal: ac.signal, waitMs: FEATURE_LOCK_WAIT_MS },
          { budgetMs: 45000, anyTab: false, signal: ac.signal });
        if (r.aborted || ac.signal.aborted) { settleAborted(); return publicStatus(); }
        lastCheckRan = true;
        const { xgate, kept: xgateKept } = await judgeXgate(r);
        if (ac.signal.aborted) { settleAborted(); return publicStatus(); }
        if (useBuiltin || (r.outcome === 'error' && r.reason === 'edge-failed')) await closeEdge();
        // 关闭旧窗口期间可能已经点了登录，此时确认结果已失效。
        if (ac.signal.aborted) { settleAborted(); return publicStatus(); }
        countMethod(r);
        apply({ type: 'result', outcome: r.outcome, reason: r.outcome === 'ok' ? '' : r.reason, xgate, xgateKept });
        if (r.outcome === 'ok') syncKeepalive();
      } catch (e) {
        if (ac.signal.aborted || e.code === 'ABORT_ERR') { settleAborted(); return publicStatus(); }
        log(`check failed ${e.code || ''}`);
        if (e.code === 'CHILD_LOW_MEMORY') {
          if (quiet) deferLowMemoryCheck({ force: reason === 'feature' });
          else showLowMemory(e, 'check');
          return publicStatus();
        }
        // 后台浏览器名额被别的功能（如帖子同步）占着、排队超时（2026-12-09，280 上一晚 8 次）：这只说明这次没查成，
        // 不是 w3 的结论。后台确认保持上次状态、1 分钟后再试；用户点的「检查」给一句人话结论，不挡后续功能。
        if (e.code === 'CHILD_QUEUE_TIMEOUT') {
          if (quiet) settleAborted();
          else apply({ type: 'result', outcome: 'error', reason: 'edge-busy' });
          deferLowMemoryCheck({ force: reason === 'user' || reason === 'feature' });
          return publicStatus();
        }
        const why = errorReason(e);
        lastCheckRan = true; // 真去起过 Edge（起不来也算一次），按需确认据此退避
        // 后台复核起不来 Edge（本机没找到 Edge）：说明不了登没登上，保留原结论只记日志，不在右上角反复报错（2026-12-10 用户反馈）；
        // 用户自己点「检查」「登录」时才报出来，并给下一步。
        // 只收起后台标记，不动 state：别把排队中的用户检查（转圈中）翻成「已登录」（复审 r1 P1 竞态）。
        // 上次确认已超过 4 小时还一直起不来 Edge：不再一直显示绿色，落「上次几点已确认；这次没能确认：没找到 Edge」（复审 r1 P1 假绿）。
        if (quiet && why === 'no-edge') {
          const stale = status.state === 'ok' && (!status.lastConfirmedAt || now() - status.lastConfirmedAt > NO_EDGE_STALE_MS);
          log(`check skipped: no edge${stale ? ' (stale)' : ''}`);
          if (stale) apply({ type: 'result', outcome: 'error', reason: 'no-edge' });
          else if (status.bgChecking) setStatus({ ...status, bgChecking: false });
          return publicStatus();
        }
        apply({ type: 'result', outcome: why === 'profile-reset' ? 'need-login' : 'error', reason: why });
      } finally {
        scheduleIdleClose();
        if (checkAbort === ac) checkAbort = null;
      }
      return publicStatus();
    }, { kind: '检查', ac, limit: 120000, onTimeout() {
      if (checkAbort === ac) checkAbort = null;
      if (!loginJob && !status.paused) apply({ type: 'result', outcome: 'error', reason: 'check-timeout' });
      return publicStatus();
    } });
  }

  // 可见小窗登录：立即返回；结果经 w3-login:state 推送。重复点返回同一个进行中的登录；在跑的确认被立即中止让路。
  // 默认浏览器回传（2026-12-09，P0）：用户点「登录」时先用日常浏览器登（已登秒过，没登在日常浏览器里输密码/扫码），
  // 带回的 Cookie 写进登录中心自己的 Edge 资料（Hub 既有加密存储），再按原逻辑确认一次。门户在 w3.<域> 上才启用；
  // 首版默认关（负责人 12-09 #77：只实测了 xGate 免密场景，「浏览器已登录」「手输密码」待真人验证）：面板开关「用日常浏览器登录」
  // 打开（settings.browserLogin === true）才走；环境变量 AI_HUB_W3_BROWSER_LOGIN=1 强制开、=0 强制关。走不通的交回 Edge 小窗。
  // 兜底链 v2 §2：环境变量 > 面板显式设置 > 新手来源（一道题 / 首启准备页 / 首页「先连上 AI」卡片，source==='onboarding'）默认开；
  // 其余未设置的（老用户点右上角胶囊）默认关（#77）。
  function browserLoginOn(source = 'pill') {
    if (env.AI_HUB_W3_BROWSER_LOGIN === '1') return true;
    if (env.AI_HUB_W3_BROWSER_LOGIN === '0') return false;
    if (typeof settings.browserLogin === 'boolean') return settings.browserLogin;
    return useBuiltin || source === 'onboarding';
  }
  function browserLoginDomain(source = 'pill') {
    return browserLoginOn(source) ? browserLoginSupportedDomain() : '';
  }
  // 这台电脑能不能用（与开关无关，决定面板上显不显示开关）：门户在 w3.<域>、主进程给了打开浏览器的能力、没被环境变量强制关。
  function browserLoginSupportedDomain() {
    if (env.AI_HUB_W3_BROWSER_LOGIN === '0' || typeof openExternal !== 'function') return '';
    return require('../core/w3-login/local-callback').portalDomain(portalUrl());
  }
  // 用户已在默认浏览器登好，只差写进 HUB-H 的 Edge 资料：后台 Edge 名额被帖子同步、考勤等占着时排到它们前面，
  // 并多等一会儿（3 分钟，后台取数一次最长约 3 分钟），不让用户登好了却因排队 1 分钟超时白登（2026-12-17 日志里排队超时最多）。
  async function importBrowserCookies(cookies, signal) {
    const ctx = await openEdge({ visible: false, signal, waitMs: IMPORT_SLOT_WAIT_MS, priority: true });
    const { params } = C.prepareCookies(cookies, { portalUrl: portalUrl() });
    const failed = await C.setCookies((m, p, ms) => untilAbort(signal, () => ctx.conn.send(m, p, ms)), params, undefined);
    log(`browser cookies set=${params.length - failed} failed=${failed}`);
    const r = await visitPortal(ctx, { budgetMs: 30000, signal, anyTab: false });
    if (r.outcome === 'ok') await captureSsoCookies(ctx);
    return r;
  }
  // 记下这台电脑「用默认浏览器登录」走不走得通（2026-12-14 mock v2；复审 Codex P0-1、P1-2 返工）：
  //   只有用户点了「用 Chrome 登录」（explicit）才可能改登录路径：成功且开关从没设置过 → 自动打开，以后「登录」先走浏览器。
  //   原有入口（首启、各功能、环境变量强制开）登成功只清失败计数、记成功时间，不碰开关——不改变没点新按钮的用户的下次登录。
  //   环境原因失败（解析不到本机回调地址、凭据没带回、写不进登录资料等，不含取消和超时）：用户点的、或开关是自动打开的才计数；
  //   连续 BROWSER_FAIL_LIMIT 次后不再当主按钮；自动打开的开关退回「没设置过」（不写成 false，免得和用户手动关混同，
  //   修好后点按钮成功可再自动打开）。用户显式设置（面板开关）一律不动。
  function noteBrowserResult(ok, { explicit = false } = {}) {
    const fails = Number(settings.browserFails) || 0;
    const unset = settings.browserLogin !== true && settings.browserLogin !== false;
    if (ok) {
      settings = { ...settings, browserFails: 0, browserOkAt: now() };
      if (explicit && unset) settings = { ...settings, browserLogin: true, browserLoginAuto: true };
    } else {
      if (!explicit && settings.browserLoginAuto !== true) return;
      const next = fails + 1;
      settings = { ...settings, browserFails: next };
      if (next >= BROWSER_FAIL_LIMIT && settings.browserLoginAuto === true) {
        const { browserLogin: _drop, ...rest } = settings;
        settings = { ...rest, browserLoginAuto: false };
      }
    }
    saveSettings();
    log(`browser result ${ok ? 'ok' : 'fail'}${explicit ? ' explicit' : ''} fails=${Number(settings.browserFails) || 0} on=${settings.browserLogin === true}`);
  }
  // 返回 { done:true }：已出结论（成功、取消、超时）；{ done:false, reason }：交给链的下一步（走不通，或用户点了「改用小窗」）。
  async function loginViaBrowser(domain, signal, advanced = () => false, timeoutMs = loginMaxMs, explicit = false, { parkOnly = false, useParked = false } = {}) {
    if (explicit && !signal.aborted) {
      let tid = null, onAbort = null;
      await Promise.race([refreshDefaultBrowser(true), new Promise(r => { tid = timers.setTimeout(r, 3500); }),
        new Promise(r => { onAbort = r; signal.addEventListener('abort', r, { once: true }); })]).catch(() => {});
      timers.clearTimeout(tid);
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) { if (advanced()) return { done: false, reason: 'advance' }; throw abortError(); }
    }
    if (useBuiltin && useAccount && !parkOnly && !useParked && !explicit && cookieJar.hasCoreSso() && !signal.aborted) {
      const fast = await tryFastHttpConfirm(signal);
      if (expired() || stopping || status.paused) return { done: true };
      if (signal.aborted) {
        if (signal.reason === 'handoff') throw abortError();
        if (advanced()) return { done: false, reason: 'advance' };
        throw abortError();
      }
      if (fast?.outcome === 'ok') {
        apply({ type: 'result', outcome: 'ok', reason: '' });
        syncKeepalive();
        return { done: true };
      }
    }
    setStatus({ ...status, reason: 'browser-waiting' });
    // #2728：浏览器步启动前等同一次访问前补查（运行中才采到合作方邮箱时可能刚回退主域名），再按最新门户地址取回调域名；
    // 回调地址的校验（main.js openExternal）仍按当前门户域，不放宽。
    if (beforeVisit) {
      try { await untilAbort(signal, () => beforeVisit()); }
      catch (e) { if (e?.code === 'ABORT_ERR') { if (advanced()) return { done: false, reason: 'advance' }; throw e; } }
      domain = browserLoginSupportedDomain() || domain;
    }
    const run = browserLogin || (o => require('../core/w3-login/local-callback').startLocalCallbackLogin(o));
    const kept = !parkOnly && useParked ? peekParked() : null; // 导入成功才清（排队超时等可恢复故障保留，复审 r2 P1-2）
    if (kept) log('browser cookies from parked');
    if (!kept) browserOpenAttempts += 1;
    let b;
    if (kept) {
      b = { ok: true, outcome: 'ok', cookies: kept };
    } else {
      browserCallbackActive = true;
      try {
        b = await run({ userInitiated: true, domain, openExternal, signal, timeoutMs, log: line => log(line) });
      } finally {
        browserCallbackActive = false;
      }
    }
    if (expired()) throw abortError();
    if (stopping || status.paused) return { done: true };
    if (parkOnly) {
      // Edge 不可用：只把凭据暂存在内存，不写资料、不改浏览器登录计数；结论由调用方按 Edge 不可用就地给出。
      if (signal.aborted) throw abortError();
      if (b.ok) { parked = { cookies: b.cookies, at: now() }; log(`browser cookies parked n=${(b.cookies || []).length}`); return { done: false, reason: 'parked' }; }
      return { done: false, reason: b.reason || 'failed' };
    }
    if (!b.ok) {
      if (advanced()) return { done: false, reason: 'advance' };
      if (signal.aborted && signal.reason === 'budget') { apply({ type: 'result', outcome: 'need-login', reason: 'newbie-timeout' }); return { done: true }; }
      if (b.fallback) { log(`browser login fallback ${b.reason}`); noteBrowserResult(false, { explicit }); return { done: false, reason: b.reason || 'fallback' }; }
      if (signal.aborted && signal.reason === 'handoff') throw abortError(); // 「手动登录」接管：不落终态，交给新的一次
      if (b.reason === 'cb-busy') apply({ type: 'result', outcome: 'error', reason: 'browser-busy' });
      else apply({ type: 'result', outcome: 'need-login', reason: b.reason === 'timeout' ? 'timeout' : 'browser-cancelled' });
      return { done: true };
    }
    setStatus({ ...status, reason: 'browser-importing' });
    if (useBuiltin) {
      const myEpoch = signOutEpoch;
      // 彻底解耦外部 Edge：local-callback 已通过纯 Node HTTPS 核验 200+uid，直接写入内存/加密罐与内置持久分区即刻生效，零子进程、零关窗卡死。
      rememberSsoCookies(b.cookies, { confirmed: true, epoch: myEpoch });
      await safeSeedPersist(b.cookies, myEpoch);
      if (myEpoch !== signOutEpoch || expired() || stopping || status.paused) return { done: true };
      if (signal.aborted && signal.reason !== 'budget') { if (advanced()) return { done: false, reason: 'advance' }; throw abortError(); }
      lastMethod = 'browser';
      if (kept) parked = null;
      noteBrowserResult(true, { explicit });
      try { require('../core/w3-login/method-stats').bump(dataDir, 'browser', { now: now() }); } catch { /* 统计失败不影响登录 */ }
      apply({ type: 'result', outcome: 'ok', reason: '' });
      syncKeepalive();
      return { done: true };
    }
    let r;
    try { r = await importBrowserCookies(b.cookies, signal); }
    catch (e) {
      if (!pipeHandoff && !kept && !expired() && !signal.aborted && !status.paused && !stopping &&
          ['W3_PIPE_UNSUPPORTED', 'W3_PIPE_RETRY', 'CHILD_QUEUE_TIMEOUT', 'CHILD_EDGE_UNVERIFIED', 'W3_CLOSE_INCOMPLETE'].includes(e.code)) {
        parked = { cookies: b.cookies, at: now() };
        log('browser import deferred');
      }
      // 写登录资料途中用户点了「改用小窗」：关掉后台 Edge，切到第 ③ 步，不把整条链判成取消（复审 P1-2）。
      if (advanced()) { await closeEdge(); return { done: false, reason: 'advance' }; }
      throw e;
    }
    // 写完立刻正常关掉后台 Edge：会话 Cookie 要正常关闭才落盘，也尽快把登录资料让给会议室等组件（审查 P1-3）。
    const closed = await closeAfterLogin(r, signal);
    if (expired() || stopping || status.paused) return { done: true };
    // 刚好在总期限到点时登好了：照常算登上，不白丢（只有 3 分钟到点这一种中止例外）。
    if (signal.aborted && !(signal.reason === 'budget' && r.outcome === 'ok')) { if (advanced()) return { done: false, reason: 'advance' }; throw abortError(); }
    if (!closed) {
      if (r.outcome === 'ok' && !pipeHandoff && !kept && !signal.aborted) parked = { cookies: b.cookies, at: now() };
      apply({ type: 'result', outcome: 'error', reason: 'close-incomplete' });
      return { done: true };
    }
    if (r.outcome !== 'ok') { log(`browser cookies not accepted ${r.reason || ''}`); noteBrowserResult(false, { explicit }); return { done: false, reason: 'not-accepted' }; }
    lastMethod = 'browser';
    if (kept) parked = null;
    noteBrowserResult(true, { explicit });
    try { require('../core/w3-login/method-stats').bump(dataDir, 'browser', { now: now() }); } catch { /* 统计失败不影响登录 */ }
    // 浏览器回传说明不了免密开没开：不传 xgate，保留原结论。
    apply({ type: 'result', outcome: 'ok', reason: '' });
    return { done: true };
  }
  // 兜底链第 ① 步（仅一道题来源、没要求跳过、免密已确认开着且端口在）：免密确认，点击路径预算 25 秒。
  async function loginViaXgate(signal) {
    if (useBuiltin && useAccount) {
      const fast = await tryFastHttpConfirm(signal);
      if (fast?.outcome === 'ok') {
        if (signal.aborted && signal.reason === 'handoff') throw abortError();
        apply({ type: 'result', outcome: 'ok', reason: '' });
        syncKeepalive();
        return { done: true };
      }
    }
    const ctx = await openEdge({ visible: false, signal, priority: true });
    const r = await visitPortal(ctx, { budgetMs: 25000, signal, anyTab: false });
    if (r.outcome === 'ok') await captureSsoCookies(ctx);
    const closed = await closeAfterLogin(r, signal);
    if (r.outcome !== 'ok') return { done: false, reason: r.reason || r.outcome };
    if (expired() || stopping || status.paused) return { done: true };
    if (!closed) {
      if (signal.aborted) return { done: false, reason: signal.reason === 'advance' ? 'advance' : 'close-incomplete' };
      // 已经登上，只差 Edge 没关完：如实报占用，不再往下走让用户重登一遍。
      apply({ type: 'result', outcome: 'error', reason: 'close-incomplete' });
      return { done: true };
    }
    const { xgate, kept: xgateKept } = await judgeXgate(r);
    // 收尾期间被「手动登录」接管：这次的结果交给新的一次裁决，不写成功、不触发等待者（复审 Codex P0-3）。
    if (signal.aborted && signal.reason === 'handoff') throw abortError();
    countMethod(r);
    apply({ type: 'result', outcome: 'ok', reason: '', xgate, xgateKept });
    syncKeepalive();
    return { done: true };
  }
  // 内置分区模式下不再依赖外部 msedge.exe 或其兼容性注册表（即使未装 Edge 或 Edge 设了管理员运行也能正常登录）；
  // 仅检查实时低内存或单测显式注入的 edgePrecheck。
  function precheckEdge() {
    let why = '';
    let mem = null;
    try { mem = memoryErrorForOpen(false); } catch { mem = null; }
    if (mem) { noteEdgeBlock('low-memory', mem); log('edge precheck low-memory'); return 'low-memory'; }
    try {
      if (edgePrecheck) why = edgePrecheck();
    } catch { why = ''; }
    if (EDGE_BLOCK.has(why)) { noteEdgeBlock(why, null); log(`edge precheck ${why}`); return why; }
    return '';
  }
  function finishEdgeBlocked(block) {
    if (block === 'low-memory') { showLowMemory(lastEdgeBlock?.error || {}, 'login'); return; }
    apply({ type: 'result', outcome: 'error', reason: block });
  }
  let chainCtl = null; // 进行中的链：{ stepAc, hasNext }
  let pendingAdvance = false; // 登录还在排队、浏览器步没开始时用户点了「浏览器登录」：出队后直接跳过浏览器步（复审 Codex r2 P1-3）
  // 链内切步（v2 §1）：中止当前步，进入下一步；同一个登录任务内完成，不发 login-failed，不打断「登录并继续」的等待者。
  function advance() {
    if (loginJob && !chainCtl && status.chain?.nextStep) { pendingAdvance = true; log('chain advance (queued)'); return publicStatus(); }
    if (!loginJob || !chainCtl || !chainCtl.hasNext) return publicStatus();
    log('chain advance');
    chainCtl.stepAc.abort('advance');
    return publicStatus();
  }

  // opts：source（'pill' | 'onboarding' | 'feature'）、startStep（从哪一步起，「换一种方式」用）、skipSilent（调用方刚判过没登录，跳过第 ① 步）。
  function login(opts = {}) {
    const pipeOpen = pipeOnlyOff();
    // 已知交接机器仅按点击试一次管道，跳过免密、回传和自动重建。
    if (pipeOpen && pipeHandoff) opts = { ...opts, via: 'edge', useParked: false, startStep: 'edge' };
    if (!enabled() && !pipeOpen) return publicStatus();
    forgetEdgeMiss(); // 用户点登录：刚装好 Edge 的不用等 10 分钟缓存
    if (loginJob || logoutJob) {
      // 已取消但窗口仍在退出：保留一次新的点击，连点合并，再次取消可撤销。
      const old = loginJob;
      if (!logoutJob && old?.cancelled && !old.restart) {
        old.restart = true;
        old.promise.then(() => {
          if (old.restart && !loginJob && !logoutJob && !stopping && !status.paused) login(opts);
        }, () => log('cancel cleanup failed'));
      }
      return publicStatus();
    }
    const source = ['onboarding', 'feature'].includes(opts?.source) ? opts.source : 'pill';
    const ac = new AbortController();
    if (signOut.signal.aborted) signOut = new AbortController();
    stateReadUnsafe = false;
    try { fs.rmSync(signedOutMarkFile(), { force: true }); } catch { /* 不存在 */ }
    abortLegacyMigrate('login');
    abortSilentHeadless('login');
    // via：'browser' = 用户点了「用 Chrome 登录」（不看开关，这台电脑能用就走浏览器，走不通照旧交回 Edge 窗口）；
    //      'edge' = 点了「浏览器登录」（HUB-H 打开的 Edge 窗口），直接开窗口，不先走默认浏览器（2026-12-14 mock v2）。
    const via = ['browser', 'edge'].includes(opts?.via) ? opts.via : '';
    pendingAdvance = false;
    const manual = !!opts?.manual;
    let useParked = !!opts?.useParked && parkedFresh() && via !== 'edge'; // 只有「重新确认」和一键取消成功后的登录用暂存
    // 其他任何一次新登录（手动登录、业务登录、Edge 窗口……）开始即作废旧暂存：用户可能在换账号（复审 r2/r3 P0-1）。
    if (!useParked) parked = null;
    // 次数死红线：内置架构下默认浏览器打开次数封顶最多 2 次（含手动登录 via=browser），超限转由软件内安全登录窗口处理。
    const browserCapped = useBuiltin && !useParked && browserOpenAttempts >= MAX_AUTO_BROWSER_OPENS;
    if (browserCapped) log(`browser auto-open cap reached (${browserOpenAttempts}/${MAX_AUTO_BROWSER_OPENS})`);
    const viaBrowser = (via === 'edge' || browserCapped) ? '' : via === 'browser' || useParked ? browserLoginSupportedDomain() : browserLoginDomain(source);
    const chainOn = settings.chain !== false && env.AI_HUB_W3_CHAIN !== '0';
    let steps = [];
    // 第 ① 步跳过条件（v2 §1）：调用方刚判过没登录（skipSilent）、免密确认过没开 / 没有 xGate；状态未知照样先试（全新用户就是未知）。
    // 方案 A2：打包安装版内置窗口不在 SPES5 白名单内，默认浏览器回调可用时直接跳过内置 xgate 步，减少 18 秒无效等待。
    const skipBuiltinXgate = useBuiltin && !!viaBrowser && isPackagedNonElectronExe();
    if (!skipBuiltinXgate && source === 'onboarding' && !via && !useParked && !opts?.skipSilent && !['off', 'no-xgate'].includes(status.xgate)) steps.push('xgate');
    if (viaBrowser) steps.push('browser');
    steps.push('edge');
    if (opts?.startStep && steps.includes(opts.startStep)) steps = steps.slice(steps.indexOf(opts.startStep));
    // 关了「自动往下走」时也记下完整步骤表：停下后「换一种方式登录」照样能给出下一步（复审 P1-3）。
    const allSteps = steps.slice();
    const nextOf = s => allSteps[allSteps.indexOf(s) + 1] || null;
    if (!chainOn) steps = steps.slice(0, 1);
    lastEdgeBlock = null; compatWhere = ''; // 每次登录都重新实测 Edge 能不能用（复审 P0-1；兼容层位置也一起现查）
    const firstReason = steps[0] === 'browser' ? 'browser-waiting' : steps[0] === 'xgate' ? 'xgate-trying' : 'opening-edge';
    // 运行中的 nextStep 只看本次要跑的步（决定能不能「改用小窗」）；停下后再按完整步骤表给「换一种方式」（复审 r3 P1）。
    const chain = { source, steps: steps.slice(), index: 0, step: steps[0], nextStep: steps[1] || null, startedAt: now(), stepStartedAt: now(), active: true, lastStep: '', lastReason: '',
      deadlineAt: source === 'onboarding' ? now() + newbieBudgetMs : 0, extended: false, extendsLeft: source === 'onboarding' ? EXTEND_MAX : 0 };
    // 新手链由总期限统一裁决：各内层超时（浏览器回传、单步、小窗）都放长到封顶之外，不抢在倒计时前把链掐断（复审 r1 P1-1）。
    const innerMax = chain.deadlineAt ? Math.max(loginMaxMs, newbieBudgetMs + EXTEND_MAX * extendMs + 30000) : loginMaxMs;
    setStatus({ ...W.reduce(status, { type: 'start', kind: 'login', at: now() }), reason: firstReason, bgChecking: false, chain: { ...chain } });
    try { writeRoomFlag?.(); } catch { /* 组件目录未就绪 */ }
    if (checkAbort) checkAbort.abort('login');
    const memoryError = steps[0] === 'edge' ? memoryErrorForOpen(true) : null;
    if (memoryError) {
      showLowMemory(memoryError, 'login');
      // 早退也照常收尾：链状态落定、诊断记一条（不然「登录并继续」会把领 key 结果记到上一条记录上，复审 P1-1）。
      Object.assign(chain, { active: false, lastStep: 'edge', lastReason: 'low-memory', nextStep: null });
      setStatus({ ...status, chain: { ...chain } });
      try { require('../core/w3-login/chain-diag').record(dataDir, { at: chain.startedAt, source, steps: [{ step: 'edge', outcome: 'blocked', reason: 'low-memory', ms: 0 }], outcome: status.state, xgate: status.xgate, edgeCompat: compatWhere || 'none', freeMB: status.freeMB }, { now: now() }); } catch { /* 诊断失败不影响登录 */ }
      bus.emit('login-failed', publicStatus());
      return publicStatus();
    }
    const stepLog = [];
    // 新手链总期限：到点中止整条链，落「3 分钟还没登上」终态（不是每步 5 分钟累加）。从点击起算。
    let budgetTimer = null;
    const armBudget = () => {
      budgetTimer?.cancel();
      if (chain.deadlineAt) budgetTimer = awake.after(() => {
        log('chain budget reached');
        ac.abort('budget');
      }, Math.max(0, chain.deadlineAt - now()), timers, gap => {
        chain.deadlineAt += gap;
        if (chain.active && !ac.signal.aborted) setStatus({ ...status, chain: { ...chain } });
      });
    };
    armBudget();
    const abortReason = () => ({ 'no-progress': 'login-no-progress', timeout: 'timeout', budget: 'newbie-timeout' })[ac.signal.reason] || 'cancelled';
    let started = false, finished = false, settleQueued;
    const cancelled = new Promise(resolve => { settleQueued = resolve; });
    const abandon = () => {
      if (finished) return;
      finished = true;
      budgetTimer?.cancel();
      yieldTimer.cancel();
      chainCtl = null;
      loginJob = null;
      if (ac.signal.reason !== 'handoff' && !status.paused && !stopping) {
        const timedOut = ac.signal.reason === 'operation-timeout';
        apply({ type: 'result', outcome: timedOut ? 'error' : 'need-login', reason: timedOut ? 'login-no-progress' : abortReason() });
        setStatus({ ...status, chain: { ...chain, active: false, nextStep: null } });
        bus.emit('login-failed', publicStatus());
      }
      settleQueued();
    };
    const yieldTimer = awake.after(yieldRead, YIELD_MS);
    if (activeOp?.kind === '提交') waitHint('protected');
    else if (activeOp?.kind === '读取') waitHint(canRetryRead(activeOp.feature) ? 'read' : 'other-read');
    ac.signal.addEventListener('abort', () => { if (!started) abandon(); }, { once: true });
    const work = exclusive(async op => {
      op.confirmed = () => budgetTimer?.cancel();
      started = true;
      op.pipeTrial = pipeOpen && !(manual && viaBrowser && !useParked);
      yieldTimer.cancel();
      if (/^waiting-/.test(status.reason)) setStatus({ ...status, reason: firstReason });
      log(`login start source=${source} steps=${steps.join('>')}`);
      let automaticUntil = now() + loginAutomaticMs;
      let opening = null;
      let timer = awake.after(() => ac.abort('timeout'), innerMax + 90000, timers);
      let stepAt = now();
      const enterStep = (i, reason) => {
        Object.assign(chain, { index: i, step: steps[i], nextStep: steps[i + 1] || null, stepStartedAt: now() });
        stepAt = now();
        setStatus({ ...status, reason, busySince: now(), chain: { ...chain } });
        // 每一步重新给满登录时间（前一步可能已用掉几分钟，审查 P2-2）。
        timer.cancel();
        timer = awake.after(() => ac.abort('timeout'), innerMax + 90000, timers);
      };
      let parkedTried = false;
      try {
        // 还在排队就被「手动登录」接管：出队后不再跑任何一步（不多闪一次「请在浏览器里完成」，复审 Antigravity P2-2）；走 catch/finally 正常收尾。
        if (ac.signal.aborted && ac.signal.reason === 'handoff') throw abortError();
        // 旧窗口还占着资料时先等它关完，不让用户先在默认浏览器白登一遍。
        if (pendingClose) {
          const since = now();
          setStatus({ ...status, reason: 'waiting-profile' });
          if (!await profileFree(ac.signal)) throw closeError(ac.signal);
          // 等旧窗口的时间不算进新手登录的 3 分钟。
          if (chain.deadlineAt) { chain.deadlineAt += Math.min(now() - since, CLOSE_WAIT_MS); armBudget(); }
          setStatus({ ...status, reason: firstReason, chain: { ...chain } });
        }
        for (let i = 0; i < steps.length - 1 || (i === steps.length - 1 && steps[i] !== 'edge'); i += 1) {
          const step = steps[i];
          if (step === 'browser' && pendingAdvance && i < steps.length - 1) { pendingAdvance = false; stepLog.push({ step, outcome: 'next', reason: 'advance', ms: 0 }); continue; }
          const block = edgeBlocked() || (step === 'browser' ? precheckEdge() : '');
          // 「手动登录」遇到 Edge 不可用（2026-12-17 总负责人定）：照样打开默认浏览器，这一行同时显示原因和修复按钮；
          // 带回的凭据暂存内存。等待期间已修好（一键取消成功）就接着把凭据写进资料；没修好就就地给原因，修好后点「重新确认」。
          if (block && step === 'browser' && manual && !parkedTried) {
            parkedTried = true;
            setStatus({ ...status, reason: 'browser-waiting', edgeBlock: block, busySince: now() });
            const pr = await loginViaBrowser(viaBrowser, ac.signal, () => false, innerMax, true, { parkOnly: true });
            stepLog.push({ step, outcome: 'blocked', reason: `${block}:${pr.reason}`, ms: now() - stepAt });
            if (op.expired || ac.signal.aborted) throw abortError();
            lastEdgeBlock = null;
            if (pr.reason === 'parked' && pipeBroken && !pipeHandoff) op.pipeTrial = true;
            if (pr.reason === 'parked' && !precheckEdge() && !edgeBlocked()) { setStatus({ ...status, edgeBlock: '' }); useParked = true; i -= 1; continue; }
            setStatus({ ...status, edgeBlock: '' });
            chain.nextStep = null;
            const still = precheckEdge();
            // 浏览器那边没登成（超时、取消、回传失败）：报实际的登录结果；Edge 仍不可用时由出错行一起说明（复审 r2 P1-3）。
            if (pr.reason === 'parked' || still) finishEdgeBlocked(still || block);
            // 失败原因照实说（复审 r3 P1-3）：超时、取消、已有一个浏览器登录在进行，其余（打不开浏览器、没带回凭据、网络）都算浏览器那边没登成。
            else if (pr.reason === 'timeout') apply({ type: 'result', outcome: 'need-login', reason: 'timeout' });
            else if (pr.reason === 'cancelled') apply({ type: 'result', outcome: 'need-login', reason: 'browser-cancelled' });
            else if (pr.reason === 'cb-busy') apply({ type: 'result', outcome: 'error', reason: 'browser-busy' });
            else apply({ type: 'result', outcome: 'error', reason: 'browser-failed' });
            return publicStatus();
          }
          if (block) { stepLog.push({ step, outcome: 'blocked', reason: block, ms: 0 }); chain.nextStep = null; finishEdgeBlocked(block); return publicStatus(); }
          if (i > 0) enterStep(i, step === 'browser' ? 'browser-waiting' : 'xgate-trying');
          if (step === 'xgate' && status.xgate !== 'on') {
            // 免密没确认过：先 1.5 s 探一下 xGate 端口，不通就不白起一趟无头 Edge（v2 §1 跳过条件）。
            let tid = null;
            const port = await Promise.race([Promise.resolve().then(() => probe()).catch(() => 'unknown'), new Promise(r => { tid = timers.setTimeout(() => r('unknown'), 1500); })]);
            timers.clearTimeout(tid);
            if (ac.signal.aborted) throw abortError();
            if (port === 'absent') {
              stepLog.push({ step, outcome: 'next', reason: 'no-xgate', ms: now() - stepAt });
              // 本次只跑这一步（关了自动往下走）：直接出结论，不越界拉起小窗（复审 P1-3）。
              if (i === steps.length - 1) { chain.nextStep = nextOf(step); apply({ type: 'result', outcome: 'need-login', reason: 'chain-exhausted' }); return publicStatus(); }
              continue;
            }
          }
          const stepAc = new AbortController();
          chainCtl = { stepAc, hasNext: i < steps.length - 1 };
          const sig = AbortSignal.any([ac.signal, stepAc.signal]);
          // 新手链的浏览器步：60 秒还没回来先提示「还在等你在浏览器里登录」（可点继续等）；90 秒没点继续等就自动切登录小窗。
          let soft = null, auto = null, autoAdvanced = false;
          const waiting = () => ['browser-waiting', 'browser-still-waiting'].includes(status.reason);
          if (step === 'browser' && chain.deadlineAt) {
            soft = timers.setTimeout(() => { if (status.reason === 'browser-waiting') setStatus({ ...status, reason: 'browser-still-waiting' }); }, browserSoftMs);
            soft?.unref?.();
            if (i < steps.length - 1) { auto = timers.setTimeout(() => { if (!chain.extended && waiting() && !stepAc.signal.aborted) { autoAdvanced = true; log('chain auto-advance'); stepAc.abort('advance'); } }, browserAdvanceMs); auto?.unref?.(); }
          }
          let res;
          try {
            res = step === 'browser' ? await loginViaBrowser(viaBrowser, sig, () => stepAc.signal.aborted && !ac.signal.aborted, innerMax, via === 'browser', { useParked })
              : await loginViaXgate(sig).catch(e => { if (ac.signal.aborted) throw e; return { done: false, reason: e?.code === 'CHILD_LOW_MEMORY' ? (noteEdgeBlock('low-memory', e), 'low-memory') : errorReason(e) }; });
          } finally { timers.clearTimeout(soft); timers.clearTimeout(auto); }
          if (!res.done && autoAdvanced && res.reason === 'advance') res = { ...res, reason: 'auto-advance' };
          if (op.expired) return publicStatus();
          chainCtl = null;
          // 本步结束原因写清楚：登上 / 取消·超时 / 出错 / 走下一步（复审 P2-2）。
          const ended = !res.done ? 'next' : status.state === 'ok' ? 'done' : status.state === 'need-login' ? 'aborted' : 'error';
          stepLog.push({ step, outcome: ended, reason: res.reason || (ended === 'aborted' || ended === 'error' ? status.reason || '' : ''), ms: now() - stepAt });
          if (res.done) return publicStatus();
          if (ac.signal.aborted) throw abortError();
          if (i === steps.length - 1) {
            // 本步撞上「Edge 不可用」：按 §3 出就地结论（一键修复 / 清内存），不吞成「都没成功」（复审 P1-3）。
            const hit = edgeBlocked();
            if (hit) { chain.nextStep = null; finishEdgeBlocked(hit); return publicStatus(); }
            chain.nextStep = chainOn ? null : nextOf(step);
            apply({ type: 'result', outcome: 'need-login', reason: 'chain-exhausted' });
            return publicStatus();
          }
        }
        if (steps[steps.length - 1] !== 'edge') return publicStatus(); // 防御：只有最后一步是小窗才往下开小窗
        const edgeIndex = steps.length - 1;
        const block = edgeBlocked();
        if (block) { stepLog.push({ step: 'edge', outcome: 'blocked', reason: block, ms: 0 }); chain.nextStep = null; finishEdgeBlocked(block); return publicStatus(); }
        if (edgeIndex > 0) { enterStep(edgeIndex, 'opening-edge'); automaticUntil = now() + loginAutomaticMs; }
        op.opened = () => opening?.cancel();
        op.resetOpening = () => {
          opening?.cancel();
          opening = awake.after(() => ac.abort('no-progress'), loginAutomaticMs, timers);
        };
        op.resetOpening();
        const r = await confirmPortal({ visible: true, signal: ac.signal, priority: true },
          { budgetMs: innerMax, signal: ac.signal, anyTab: true, automaticUntil });
        const { xgate, kept: xgateKept } = r.outcome === 'ok' ? await judgeXgate(r) : {}; // 没登上：不改免密结论，也不刷新它的时间
        const closed = await closeAfterLogin(r, ac.signal);
        if (op.expired || stopping || status.paused) return publicStatus();
        if (ac.signal.aborted && r.outcome === 'ok' && ac.signal.reason !== 'budget') throw abortError();
        // 取消或 3 分钟到点时 Edge 后台还在退出：只记日志，照实落「已取消 / 3 分钟还没登上」，不吞成「Edge 仍在占用」（复审 r1 P1-2）。
        const stoppedByUs = ac.signal.aborted && ['cancel', 'budget', 'handoff'].includes(ac.signal.reason) && r.outcome !== 'ok';
        if (!closed && stoppedByUs) log(`${ac.signal.reason}: edge still closing`);
        if (!closed && !stoppedByUs) {
          apply({ type: 'result', outcome: 'error', reason: 'close-incomplete' });
          return publicStatus();
        }
        if (ac.signal.reason === 'handoff') throw abortError(); // 「手动登录」接管：Edge 窗口这次不落终态
        countMethod(r);
        const budgetHit = r.outcome !== 'ok' && ac.signal.reason === 'budget';
        stepLog.push({ step: 'edge', outcome: budgetHit ? 'aborted' : r.outcome, reason: budgetHit ? 'newbie-timeout' : r.reason || '', ms: now() - stepAt });
        apply({ type: 'result', outcome: r.outcome, reason: r.outcome === 'ok' ? '' : ac.signal.reason === 'budget' ? 'newbie-timeout' : (r.reason || 'cancelled'), xgate, xgateKept });
        if (r.outcome === 'ok') syncKeepalive();
      } catch (e) {
        if (op.expired) return publicStatus();
        if (e.code === 'CHILD_LOW_MEMORY') {
          noteEdgeBlock('low-memory', e);
          stepLog.push({ step: chain.step, outcome: 'blocked', reason: 'low-memory', ms: now() - stepAt });
          if (!stopping && !status.paused) showLowMemory(e, 'login');
          return publicStatus();
        }
        const closed = await closeEdge();
        if (op.expired || stopping || status.paused) return publicStatus();
        // 用户点了取消：照实落「已取消」（Edge 后台还在退出时只记日志；紧接着再点登录会得到「请稍后重试」），不把取消说成出错（e2e 实测）。
        const userCancelled = e.code === 'ABORT_ERR' && ['cancel', 'budget', 'handoff'].includes(ac.signal.reason); // 到点同取消：Edge 还在退也照实落终态
        if (!closed && !pipeBroken && !userCancelled) { apply({ type: 'result', outcome: 'error', reason: 'close-incomplete' }); return publicStatus(); }
        if (!closed && userCancelled) log('cancel: edge still closing');
        if (e.code === 'ABORT_ERR' && ac.signal.reason === 'handoff') log('login handed off');
        else if (e.code === 'ABORT_ERR') {
          apply({ type: 'result', outcome: ac.signal.reason === 'no-progress' ? 'error' : 'need-login', reason: abortReason() });
        }
        else { log(`login failed ${e.code || ''}`); const why = errorReason(e); if (EDGE_BLOCK.has(why)) chain.nextStep = null; apply({ type: 'result', outcome: why === 'profile-reset' ? 'need-login' : 'error', reason: why }); }
        if (!stepLog.length || stepLog[stepLog.length - 1].step !== chain.step) stepLog.push({ step: chain.step, outcome: e.code === 'ABORT_ERR' ? 'aborted' : 'error', reason: status.reason || '', ms: now() - stepAt });
      } finally {
        opening?.cancel();
        timer.cancel();
        if (op.expired) return publicStatus();
        finished = true;
        budgetTimer?.cancel();
        chainCtl = null;
        loginJob = null;
        // 链收尾：成功后没有「下一步」；取消 / 失败时保留 nextStep 给「换一种方式登录」（v2 §1）。
        Object.assign(chain, { active: false, lastStep: chain.step, lastReason: status.reason || '',
          nextStep: status.state === 'ok' || EDGE_BLOCK.has(status.reason) ? null : chainOn ? chain.nextStep : nextOf(chain.step) });
        setStatus({ ...status, edgeBlock: '', chain: { ...chain } });
        try { require('../core/w3-login/chain-diag').record(dataDir, { at: chain.startedAt, source, steps: stepLog, outcome: status.state, xgate: status.xgate, edgeCompat: compatWhere || 'none', freeMB: status.freeMB }, { now: now() }); } catch { /* 诊断失败不影响登录 */ }
        if (status.state !== 'ok' && ac.signal.reason !== 'handoff') bus.emit('login-failed', publicStatus());
      }
      return publicStatus();
    }, { kind: '登录', ac, skip: () => finished, limit: steps.length * (innerMax + 90000) + 30000, onTimeout: abandon });
    const promise = Promise.race([work, cancelled]).then(() => publicStatus()); // 返回链收尾之后的最终状态（chain.active=false、nextStep 已定）
    // 「继续等」：期限再延 extendMs（从现在和原期限里取晚的起算），并且不再自动切小窗。只对有期限的新手链有效。
    const extend = () => {
      if (!chain.deadlineAt || !chain.active || ac.signal.aborted || !(chain.extendsLeft > 0) || chain.step !== 'browser') return;
      chain.deadlineAt = Math.max(chain.deadlineAt, now()) + extendMs;
      chain.extendsLeft -= 1;
      chain.extended = true;
      armBudget();
      log('chain extend');
      setStatus({ ...status, chain: { ...chain } });
    };
    loginJob = { promise, abort: () => ac.abort('cancel'), extend, handoff: () => { log('login handoff (manual)'); ac.abort('handoff'); } };
    return publicStatus();
  }
  // 「手动登录」（2026-12-17 产品负责人：w3 那一行永远在、永远能点）：用默认浏览器打开 w3 登录页让用户自己登。
  // 任何状态都可点：正在登录（免密、Edge 窗口、上一次浏览器登录）就先停掉那次再重开——不发 login-failed，
  // 「登录并继续」的等待者接着等新一次的结果；已登录也照样重登（门户说已登录但功能打不开时用）。
  // 这台电脑用不了默认浏览器回传（门户不在 w3.<域>、环境变量关了）：改开 HUB-H 的 Edge 登录窗口，不让点击落空。
  // Edge 不可用（EDGE_BLOCK）时浏览器步的前置检查会就地给原因和修复按钮，不让用户白登一趟（现有逻辑）。
  // 「手动登录」等旧的一次收尾时的待启动请求：期间点「取消」就不再拉起新的一次（复审 Codex P1-1）。
  let manualPending = null;
  async function manualLogin() {
    if ((!enabled() && !pipeOnlyOff()) || logoutJob) return publicStatus();
    if (pipeHandoff && !loginJob && !status.paused) {
      // 旧路只用本机 Edge 资料。打开门户，不发起回传，不把打开网页当成登录成功。
      if (openEdgePortal && !pendingClose) {
        let reason = 'pipe-unsupported';
        try { await openEdgePortal(); }
        catch { log('edge portal open failed'); reason = 'edge-open-failed'; }
        if (status.reason !== reason && pipeHandoff && !loginJob && !logoutJob && !stopping && !status.paused)
          apply({ type: 'result', outcome: 'error', reason });
      }
      return publicStatus();
    }
    if (manualPending) return publicStatus(); // 正在停旧的那次：连点只算一次
    if (loginJob) {
      // 修法 B：默认浏览器回调正在等待中时，连点「手动登录」直接合并返回等待态，不接管、不关端口、不重开新标签。
      if (['browser-waiting', 'browser-still-waiting'].includes(status.reason)
          && (require('../core/w3-login/local-callback').isActive() || (useBuiltin && browserCallbackActive))) {
        log('manual login merged into active browser-waiting');
        return publicStatus();
      }
      const old = loginJob;
      const pend = manualPending = { cancelled: false };
      setStatus({ ...status, reason: 'manual-switching', busySince: now() }); // 点了立刻有变化：旧的那次收尾（关 Edge）可能要几秒
      bus.emit('login-handoff'); // 「登录并继续」的等待者按新的一次重排兜底时间（复审 Codex P0-2）
      if (old.handoff) old.handoff(); else old.abort();
      try { await Promise.resolve(old.promise).catch(() => {}); } finally { manualPending = null; }
      if (pend.cancelled) {
        log('manual login cancelled while switching');
        if (status.state === 'logging-in') apply({ type: 'result', outcome: 'need-login', reason: 'cancelled' });
        bus.emit('login-failed', publicStatus());
        return publicStatus();
      }
      if (loginJob && loginJob !== old) return publicStatus(); // 等的时候别处已拉起新的登录：不抢，界面显示它的进度
    }
    const capped = useBuiltin && browserOpenAttempts >= MAX_AUTO_BROWSER_OPENS;
    const via = (!capped && browserLoginSupportedDomain()) ? 'browser' : 'edge';
    log(`manual login via=${via}`);
    const r = login({ source: 'pill', via, manual: true });
    // 新的一次没能起来（期间被关掉、正在退出）：旧的那次停在「正在登录」，这里补「已取消」终态并通知等待者，不让界面一直转圈。
    if (!loginJob && status.state === 'logging-in') { apply({ type: 'result', outcome: 'need-login', reason: 'cancelled' }); bus.emit('login-failed', publicStatus()); }
    return loginJob ? r : publicStatus();
  }
  function extendWait() {
    if (loginJob && loginJob.extend) loginJob.extend();
    return publicStatus();
  }
  // 就地登录 + 登上后自动继续（2026-12-08 定，各功能共用）：功能发现没登录时调用。已登录直接跑 fn；
  // 否则拉起登录小窗（已在登录就等同一次），登上后把 fn 跑一次；登录失败、取消、退出或超时就放弃，不重试。
  // 返回 { ok:true, value } 或 { ok:false, error, needsLogin?, paused? }。
  // 兜底链 v2 §4：forceLogin 忽略旧的「已登录」真正拉起登录（防「门户 ok 但功能仍说没登录」死循环）；userInitiated 是用户点击，
  // 已退出（暂停）也照常开跑；source / skipSilent 交给 login()。超时挂在登录任务终态（login-ok / login-failed / logout）上，
  // 固定上限只作失联兜底：各步预算之和 + 5 分钟，不在用户还在第 ③ 步输密码时截断。
  function loginAndContinue(feature, fn, { timeoutMs = 0, forceLogin = false, userInitiated = false, source = 'feature', skipSilent = false, startStep = '' } = {}) {
    const runFn = () => Promise.resolve().then(fn).then(value => ({ ok: true, value }), e => ({ ok: false, error: String(e?.message || e) }));
    if (status.paused && !userInitiated) return Promise.resolve({ ok: false, paused: true, error: '已退出 w3 登录：在右上角 w3 里重新登录后再试' });
    if (!enabled() && !(userInitiated && pipeOnlyOff())) return Promise.resolve({ ok: false, error: 'w3 登录中心没有启用' });
    // 只看状态：login() 在 login-ok 回调同步触发时 loginJob 还没清（审查 m6 P1-1）。
    if (status.state === 'ok' && !forceLogin) return runFn();
    return new Promise(resolve => {
      let timer = null, settled = false, running = false;
      const done = r => {
        if (settled) return;
        settled = true;
        detach();
        log(`continue ${feature} ${r.ok ? 'ran' : 'dropped'}`);
        resolve(r);
      };
      const detach = () => { bus.off('login-ok', onOk); bus.off('login-failed', onFail); bus.off('logout', onLogout); bus.off('login-handoff', onHandoff); if (timer) { timers.clearTimeout(timer); timer = null; } };
      // 登上后先摘监听、停计时再跑功能：功能慢也不会误报超时，再来一次 login-ok 也不会跑第二遍（审查 m6 P1-1）。
      const onOk = () => { if (settled || running) return; running = true; detach(); runFn().then(done); };
      const onFail = s => running || done({ ok: false, needsLogin: true, error: W.reasonText(s?.reason, s) || 'w3 这次没有登录上' });
      const onLogout = () => running || done({ ok: false, paused: true, error: '已退出 w3 登录' });
      // 被「手动登录」接管：新的一次没有新手期限，按普通登录的兜底时长从现在重排（调用方给了明确上限的照旧）。
      const onHandoff = () => { if (settled || running || timeoutMs) return; if (timer) timers.clearTimeout(timer); timer = timers.setTimeout(fallback, 3 * (LOGIN_MAX_MS + 90000) + 5 * 60000); timer?.unref?.(); };
      bus.on('login-ok', onOk); bus.on('login-failed', onFail); bus.on('logout', onLogout); bus.on('login-handoff', onHandoff);
      // 新手链：失联兜底 = 总期限 + 60 秒；到点时若用户点过「继续等」、期限还没到，就按新期限重排（2026-12-10）。
      // 接上一个没有期限的登录任务（如一键修兼容先以右上角来源拉起的）：按老兜底时长，不在 4 分钟提前放弃（复审 r1 P2-3）。
      const reuseOld = !!loginJob && status.state !== 'ok' && !(status.chain && status.chain.deadlineAt);
      const limit = timeoutMs || (source === 'onboarding' && !reuseOld ? newbieBudgetMs + 60000 : 3 * (LOGIN_MAX_MS + 90000) + 5 * 60000);
      const fallback = () => {
        const dl = loginJob && status.chain && status.chain.active ? status.chain.deadlineAt || 0 : 0;
        if (!timeoutMs && dl && dl + 60000 > now()) { timer = timers.setTimeout(fallback, dl + 60000 - now()); timer?.unref?.(); return; }
        if (!running) done({ ok: false, needsLogin: true, error: '等 w3 登录超时' });
      };
      timer = timers.setTimeout(fallback, limit);
      timer?.unref?.();
      log(`continue ${feature} armed`);
      const begin = () => {
        if (settled) return;
        login({ source, skipSilent, startStep });
        // 登录没能开始（正在退出等）：立即放弃，不干等到超时。
        if (!settled && !loginJob && status.state !== 'ok') onFail(publicStatus());
      };
      // forceLogin 撞上一个已登上、正在收尾的旧任务（在 login-ok 回调里同步调用）：等它收完再真正拉起，
      // 不挂在即将结束的旧任务上等到兜底超时（复审 P2-4）。
      if (forceLogin && loginJob && status.state === 'ok') loginJob.promise.then(begin, begin);
      else begin();
    });
  }
  function cancel() {
    if (manualPending) manualPending.cancelled = true;
    if (loginJob) { loginJob.cancelled = true; loginJob.restart = false; loginJob.abort(); }
    return publicStatus();
  }

  // 退出：暂停自动登录 → 通知会议室组件停用共享资料并等它确认 → 关 Edge → 删资料目录（先改名再删）。
  // 不调用服务端注销，不影响用户自己的浏览器。
  // 一键清掉当前用户下 Edge 的兼容性设置（如「以管理员身份运行」，只影响 Edge），成功就接着登录；设置在整台电脑时返回 needsAdmin。
  function fixCompat() {
    forgetEdgeMiss();
    let edge = '';
    try { edge = require('./edge-headless').findEdge(env); } catch { edge = ''; }
    const r = require('../core/browser-elevation').clearCompat(edge);
    log(`fix compat ok=${r.ok ? 1 : 0} changed=${r.changed ? 1 : 0}${r.needsAdmin ? ' needsAdmin=1' : ''}`);
    if (r.ok) lastEdgeBlock = null; // 兼容层清掉了：不再按「Edge 不可用」短路兜底链
    // 注册表里已没有 Edge 的兼容设置：
    //   - 之前检测到过（compatWhere 有值）= 用户已在 Edge 属性里手动取消，照常登录（复核 m5 P1）；
    //   - 从没检测到（启动报需要提权另有原因，如安全软件或文件权限）：清不了，说清原因，不空跑登录；面板的「重试」改为重新登录。
    if (r.ok && !r.changed && !compatWhere) {
      return { ok: false, changed: false, noSetting: true, error: '没找到 Edge 的兼容性设置，可能是安全软件或文件权限拦着 Edge 启动；请重启电脑后点重试，仍不行点一键反馈', status: publicStatus() };
    }
    if (r.ok) { compatWhere = ''; login({ useParked: parkedFresh() }); } else if (r.needsAdmin) compatWhere = 'hklm';
    return { ...r, status: publicStatus() };
  }

  function logout() {
    cancelPipeTimer();
    cancelKeepalive();
    if (logoutJob) return logoutJob;
    if (stopping) return Promise.resolve({ ...publicStatus(), removed: false });
    signOutEpoch += 1;
    abortLegacyMigrate('logout');
    abortSilentHeadless('logout');
    cancel();
    if (checkAbort) checkAbort.abort('logout');
    clearLowMemoryRetry();
    cookieJar.clear();
    cachedSsoCookies = [];
    lastRoomSyncSig = '';
    parked = null;
    try { fs.rmSync(path.join(files.root, SIGNED_MARK), { force: true }); } catch {}
    try { fs.rmSync(roomSyncMarkFile(), { force: true }); } catch {}
    let signedOutMarkSaved = false;
    try { P.writeJsonAtomic(signedOutMarkFile(), { at: now(), paused: true }); signedOutMarkSaved = true; } catch { signedOutMarkSaved = false; }
    apply({ type: 'logout' });
    signOut.abort();
    try { writeRoomFlag?.(); } catch { /* 组件目录未就绪 */ }
    bus.emit('logout');
    logoutJob = exclusive(async op => {
      const signal = AbortSignal.any([stopSignal.signal, op.ac.signal]);
      if (stopping) return { ...publicStatus(), removed: false };
      let removed = false;
      let stateSaved = false;
      try {
        // 先等待后台迁移/无感登录/同步任务退出并放锁，再关闭在途只读临时页与后台窗口，最后串行清空分区与老目录（复审 P0-3 / P1-2）。
        await untilAbort(signal, () => Promise.all([
          legacyMigrateInFlight ? legacyMigrateInFlight.catch(() => {}) : null,
          silentHeadlessInFlight ? silentHeadlessInFlight.catch(() => {}) : null,
          roomSyncInFlight ? roomSyncInFlight.catch(() => {}) : null,
        ])).catch(() => {});
        await Promise.all([...liveBuiltinPages].filter(p => !p._hubWrites).map(p => p.close().catch(() => {})));
        const edgeClosed = await closeEdge();
        cookieJar.clear();
        cachedSsoCookies = [];
        try { fs.rmSync(path.join(files.root, SIGNED_MARK), { force: true }); } catch {}
        try { fs.rmSync(roomSyncMarkFile(), { force: true }); } catch {}
        if (!signedOutMarkSaved) {
          try { P.writeJsonAtomic(signedOutMarkFile(), { at: now(), paused: true }); signedOutMarkSaved = true; } catch { signedOutMarkSaved = false; }
        }
        let partCleared = true;
        if (useBuiltin) {
          partCleared = await enqueuePersistOp(() => require('./w3-builtin-browser').clearPersistPartition({ electron: builtinElectron, portalUrl }));
        }
        // 分区与旧目录分别尽力清理（不因帖子分区失败而短路跳过旧目录清理），最后合并全部结果。
        let dirCleaned = false;
        if (!edgeClosed) log('logout blocked: browser cleanup pending');
        else if (roomAck && await untilAbort(signal, () => roomAck(signal)) === false) log('logout blocked: room component still active');
        else if (!fs.existsSync(files.profile)) dirCleaned = P.sweepBroken(dataDir);
        else {
          const lock = await acquireProfileLock(files.lock, { owner: 'hub', waitMs: 30000, profileDir: files.profile, browserHolds, ...lockOpts, signal });
          try {
            if (browserHolds(files.profile)) log('logout blocked: browser still holds profile');
            else if (!expired()) dirCleaned = wipeProfile();
          } finally { lock.release(); }
        }
        const preRemoved = partCleared && dirCleaned && signedOutMarkSaved;
        stateSaved = persistStateStrict({ ...status, logoutIncomplete: !preRemoved });
        removed = preRemoved && stateSaved;
      } catch (e) { log(`logout remove failed ${e.code || ''}`); }
      const finalSaved = setStatus({ ...status, logoutIncomplete: !removed });
      if (!finalSaved && removed) {
        removed = false;
        status = { ...status, logoutIncomplete: true };
      }
      log(`logout removed=${removed}`);
      return { ...publicStatus(), removed };
    }, { kind: '退出', onTimeout() {
      setStatus({ ...status, logoutIncomplete: true });
      return { ...publicStatus(), removed: false };
    } }).finally(() => { logoutJob = null; });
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

  // 登录小窗是否用应用窗口（--app，无地址栏）。普通窗口里 Edge 一定会提示「保存密码」，--app 窗口不一定；
  // 默认保持 --app，实测 --app 不弹保存密码时把 appWindow 关掉即可（2026-12-08 定：密码完全交给 Edge，Hub 不读写）。
  function appWindow() { return env.AI_HUB_W3_APP_WINDOW === '0' ? false : env.AI_HUB_W3_APP_WINDOW === '1' ? true : settings.appWindow !== false; }
  // 面板开关是用户的显式选择：清掉「自动打开」标记；打开时清失败计数，关掉时保留（复审 Antigravity r2 P1-4）。
  function setBrowserLogin(on) { settings = { ...settings, browserLogin: !!on, browserLoginAuto: false, ...(on ? { browserFails: 0 } : {}) }; saveSettings(); log(`browser login ${on ? 'on' : 'off'}`); setStatus(status); return publicStatus(); }
  function setAppWindow(on) { settings = { ...settings, appWindow: !!on }; saveSettings(); log(`app window ${on ? 'on' : 'off'}`); return publicStatus(); }
  function saveSettings() { try { P.writeJsonAtomic(path.join(files.root, 'settings.json'), settings); } catch { /* 下次再存 */ } }
  function setSilent(on) {
    settings = { ...settings, silentCheck: !!on };
    saveSettings();
    if (on) syncKeepalive(); else cancelKeepalive();
    setStatus(status);
    return publicStatus();
  }
  // 关总开关：停定时器、关空闲 Edge、通知会议室停用共享资料；资料目录与旧路数据都保留（设计审 Antigravity P1-11）。
  function setEnabled(on) {
    settings = { ...settings, enabled: !!on };
    saveSettings();
    if (!on) { clearLowMemoryRetry(); cancelPipeTimer(); cancelKeepalive(); }
    else { schedulePipeRetry(); syncKeepalive(); }
    try { writeRoomFlag?.(); } catch { /* 组件目录未就绪 */ }
    if (!on) { cachedSsoCookies = []; exclusive(() => closeEdge()); }
    setStatus(status);
    return publicStatus();
  }

  // 按需确认（包3#4 第二版，2026-12-10）：不再定时（原来启动 25 秒首查、之后每 60 分钟起一次无头 Edge）。
  // 只在用户打开 w3 相关页面（胶囊面板、门户待办、考勤）或功能取数成功后需要确认时调用；按下面顺序能不开 Edge 就不开：
  //   ① 门户/单点 Cookie 读得到过期时间且还没过期 → 直接认为登录有效（重启后的「未知」也据此恢复为已登录，不刷新确认时刻）；
  //   ② 1 小时内刚确认过已登录 → 不重查；
  //   ③ 已判未登录且「没有 xGate」时只探 18080，端口由不通变通才真查；「没打开免密」满 3 小时才真查；
  //   ④ 其余才起一次无头 Edge 真查，60 秒内不重复起。
  // 「用到 w3 时自动确认」开关（settings.silentCheck）关掉时，这里一律不查，面板打开时由胶囊走原来的 panel 检查。
  let lastPort = '';
  const OFF_RECHECK_MS = 3 * 3600000;
  const SSO_EXPIRY_MARGIN_MS = 5 * 60000;
  // 凭 Cookie 免查最多信任 4 小时（与胶囊「可能快失效」、无 Edge 保留已登录同一口径），防异常超长 Cookie 长期假绿（复审 P0-1）。
  const COOKIE_TRUST_MAX_MS = NO_EDGE_STALE_MS;
  // 按需确认出错退避（复审 P0-2）：真查完仍没结论（出错、没找到 Edge、仍未知）时 5 → 15 → 60 分钟，确认出结论即清零。
  const DEMAND_BACKOFF_MS = [5 * 60000, 15 * 60000, 60 * 60000];
  let demandFails = 0, demandBackoffUntil = 0;
  let lastCheckRan = false;
  function cookieFresh() {
    const at = Number(status.ssoExpiresAt) || 0;
    const t = now(), confirmed = Number(status.lastConfirmedAt) || 0;
    // 时钟回拨（现在早于上次确认）或超出信任上限：不凭 Cookie 免查。
    if (!at || !confirmed || t < confirmed || t - confirmed >= COOKIE_TRUST_MAX_MS) return false;
    return at - SSO_EXPIRY_MARGIN_MS > t;
  }
  // 零成本恢复：重启后状态是「未知」，Cookie 仍有效时直接恢复成已登录（不起 Edge、不排定时器、不发 login-ok）。
  function promoteFromCookie() {
    if (status.paused || stateReadUnsafe || !enabled() || status.state !== 'unknown' || !cookieFresh()) return false;
    log('state restored from cookie expiry (no edge)');
    setStatus({ ...status, state: 'ok', reason: '' }, { restored: true });
    return true;
  }
  function ensureFresh({ reason = 'demand' } = {}) {
    const done = () => Promise.resolve(publicStatus());
    if (status.paused || !enabled() || settings.silentCheck === false || loginJob || logoutJob) return done();
    if (['checking', 'logging-in'].includes(status.state) || status.bgChecking) return done();
    if (promoteFromCookie()) return done();
    const t = now(), confirmed = Number(status.lastConfirmedAt) || 0;
    if (status.state === 'ok' && (cookieFresh() || (t >= confirmed && t - confirmed < SILENT_EVERY_MS - 60000))) return done();
    try { if (roomQuiet?.()) { log('demand check skipped (room booking window)'); return done(); } } catch { /* 判断不了就照常 */ }
    if (t - lastDemandCheckAt < PANEL_CHECK_COOLDOWN_MS && t >= lastDemandCheckAt) return done();
    if (status.state === 'need-login' && status.xgate === 'no-xgate') {
      // 只探端口（不开 Edge）；端口由不通变通才真查（之前没探过也算不通，复审 P1-4）。
      return Promise.resolve(probe()).then(port => {
        const was = lastPort; lastPort = port;
        if (was !== 'running' && port === 'running') { lastDemandCheckAt = now(); return check({ reason: 'silent' }); }
        return publicStatus();
      }).catch(() => publicStatus());
    }
    if (status.state === 'need-login' && status.xgate === 'off' && t - (status.xgateAt || 0) < OFF_RECHECK_MS - 5 * 60000) return done();
    // 功能刚取数成功说明 Edge 好用，不受出错退避限制；其余按需确认在退避期内不起 Edge。
    if (reason !== 'feature-ok' && t < demandBackoffUntil) return done();
    lastDemandCheckAt = t;
    log(`demand check (${String(reason).slice(0, 20)})`);
    return check({ reason: 'silent' }).then(res => {
      if (!lastCheckRan) { lastDemandCheckAt = -Infinity; return res; } // 没真查（排队、低内存）：不占 60 秒冷却
      if (['ok', 'need-login'].includes(status.state)) { demandFails = 0; demandBackoffUntil = 0; }
      else { demandBackoffUntil = now() + DEMAND_BACKOFF_MS[Math.min(demandFails, DEMAND_BACKOFF_MS.length - 1)]; demandFails += 1; }
      return res;
    });
  }

  // 功能报「w3 未登录」：胶囊闪一下，并（没暂停时）在后台复核一次，免得把功能自己的问题误当成 w3 失效。
  function reportNeedLogin(feature = '') {
    log(`feature needs login (${String(feature).slice(0, 20)})`);
    try { sendToRenderer('w3-login:attention', { feature }); } catch { /* 窗口未就绪 */ }
    if (!status.paused && status.state === 'ok') {
      if (status.bgChecking || status.state === 'checking') return Promise.resolve(publicStatus());
      return check({ reason: 'feature' });
    }
    // 不定时巡检后，重启后常停在「未知」：功能报未登录时也复核一次（1 分钟内最多一次，复审 P1-5）。
    if (!status.paused && enabled() && ['unknown', 'error'].includes(status.state) && now() - lastFeatureCheckAt >= PANEL_CHECK_COOLDOWN_MS) {
      lastFeatureCheckAt = now();
      return check({ reason: 'feature' });
    }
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

  // ---------- 功能页：临时上下文（设计 v2 §2；内置分区下并发独立内存分区，零阻塞登录与确认） ----------
  const pageCap = Math.max(1, Number(maxConcurrentPages) || 3);
  let activeBuiltinPages = 0;
  const builtinPageWaiters = [];
  const liveBuiltinPages = new Set();

  function acquireBuiltinPageSlot(signal) {
    if (signal?.aborted) return Promise.reject(abortError());
    if (activeBuiltinPages < pageCap) {
      activeBuiltinPages += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        grant() {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        const idx = builtinPageWaiters.indexOf(waiter);
        if (idx >= 0) builtinPageWaiters.splice(idx, 1);
        reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      builtinPageWaiters.push(waiter);
    });
  }

  function releaseBuiltinPageSlot() {
    while (builtinPageWaiters.length) {
      const next = builtinPageWaiters.shift();
      if (next) { next.grant(); return; }
    }
    activeBuiltinPages = Math.max(0, activeBuiltinPages - 1);
  }

  async function runBuiltinPage({ feature = '', signal = null, cookieFilter = null, writes = false, readerHome = null }, fn) {
    const myEpoch = signOutEpoch;
    const ac = new AbortController();
    const signals = [signal, stopSignal.signal, ac.signal, ...(!writes ? [signOut.signal] : [])].filter(Boolean);
    const opSignal = AbortSignal.any(signals);
    const aborted = () => ({ ok: false, aborted: true, paused: status.paused, writePhaseEntered: false, error: '已取消' });
    const lowMemoryResult = error => ({ ok: false, unavailable: true, writePhaseEntered: false, error: W.reasonText('low-memory', error) });
    if (opSignal.aborted) return aborted();
    if (status.paused) return { ok: false, needsLogin: true, paused: true, writePhaseEntered: false, error: W.reasonText('signed-out') };
    if (!enabled()) return { ok: false, unavailable: true, launchFailed: false, writePhaseEntered: false, error: 'w3 登录中心已关闭' };
    const memErr = memoryErrorForOpen(false);
    if (memErr) return lowMemoryResult(memErr);
    if (status.state === 'need-login') {
      void reportNeedLogin(feature);
      return { ok: false, needsLogin: true, writePhaseEntered: false, error: W.reasonText(status.reason) };
    }

    try { await acquireBuiltinPageSlot(opSignal); }
    catch { return status.paused ? { ok: false, needsLogin: true, paused: true, writePhaseEntered: false, error: W.reasonText('signed-out') } : aborted(); }

    let ephem = null;
    let pageStarted = false;
    const limitTimer = awake.after(() => ac.abort('operation-timeout'), writes ? WRITE_MS : READ_MS, timers);
    try {
      if (!enabled() || logoutJob || opSignal.aborted) return aborted();
      if (status.paused) return { ok: false, needsLogin: true, paused: true, writePhaseEntered: false, error: W.reasonText('signed-out') };
      if (beforeVisit) {
        try { await untilAbort(opSignal, () => beforeVisit()); }
        catch (e) { if (e?.code === 'ABORT_ERR') return aborted(); }
      }
      const builtin = require('./w3-builtin-browser');
      if (!cookieJar.hasCoreSso()) {
        try { await untilAbort(opSignal, () => migrateLegacyEdgeProfileOnce(myEpoch)); }
        catch (e) { if (e?.code === 'ABORT_ERR' || opSignal.aborted) return aborted(); }
        if (!enabled() || logoutJob || opSignal.aborted) return aborted();
        if (status.paused) return { ok: false, needsLogin: true, paused: true, writePhaseEntered: false, error: W.reasonText('signed-out') };
        if (status.state === 'need-login') {
          void reportNeedLogin(feature);
          return { ok: false, needsLogin: true, writePhaseEntered: false, error: W.reasonText(status.reason) };
        }
      }
      const partCookies = withoutExpiredSso(await builtin.readPersistCookies({
        electron: builtinElectron, portalUrl, testHooks, blockXgate,
      }).catch(() => []));
      if (myEpoch === signOutEpoch && !status.paused && partCookies.length) rememberSsoCookies(partCookies, { epoch: myEpoch });
      const mergedCookies = [...partCookies, ...cookieJar.toCdpCookies()];

      ephem = await builtin.openBuiltinEphemeralPage({
        portalUrl,
        readerHome: !writes && feature === 'w3-reader' && typeof readerHome === 'function' ? readerHome : null,
        cookies: mergedCookies,
        cookieFilter,
        testHooks,
        blockXgate,
        signal: opSignal,
        electron: builtinElectron,
      });
      ephem._hubWrites = !!writes;
      liveBuiltinPages.add(ephem);
      if (ephem.cookiesFailed || !ephem.cookiesSet) {
        log(`builtin page cookies ${String(feature).slice(0, 20)} set=${ephem.cookiesSet} failed=${ephem.cookiesFailed} skipped=${ephem.cookiesSkipped}`);
      }

      const pageAbort = new AbortController();
      const abortPage = () => pageAbort.abort(opSignal.reason);
      if (opSignal.aborted) abortPage();
      else opSignal.addEventListener('abort', abortPage, { once: true });

      const page = {
        sessionId: ephem.sessionId,
        contextId: ephem.contextId,
        signal: pageAbort.signal,
        beforeYield() {},
        send: (method, params = {}, ms = 15000) => untilAbort(opSignal, () => Promise.race([
          ephem.send(method, params),
          delay(ms).then(() => ({ timeout: true })),
        ])).catch(() => ({ closed: true })),
        browserSend: (method, params = {}, ms = 15000) => (/^Browser\.(setDownloadBehavior|cancelDownload)$/.test(method)
          ? untilAbort(opSignal, () => ephem.browserSend(method, params, ms)).catch(() => ({ closed: true }))
          : Promise.resolve({ error: { message: 'not allowed' } })),
        on: f => ephem.on(f),
        off: f => ephem.off(f),
        get closed() { return opSignal.aborted || ephem.closed; },
      };

      let r;
      try {
        const running = writes ? AbortSignal.any([ac.signal, stopSignal.signal]) : opSignal;
        r = await untilAbort(running, () => { pageStarted = true; return fn(page); });
      } finally {
        opSignal.removeEventListener('abort', abortPage);
      }

      if (myEpoch !== signOutEpoch || stopping || status.paused) return r;
      if (r?.ok && !r?.uncertain) {
        stalls = 0;
        const afterCookies = await ephem.readCookies?.().catch(() => []) || [];
        if (myEpoch === signOutEpoch && !stopping && !status.paused && afterCookies.length) {
          rememberSsoCookies(afterCookies, { confirmed: status.state === 'ok', epoch: myEpoch });
          await safeSeedPersist(afterCookies, myEpoch);
        }
        if (myEpoch === signOutEpoch && !stopping && !status.paused && status.state !== 'ok' && !['logging-in', 'checking'].includes(status.state)) {
          timers.setTimeout(() => { ensureFresh({ reason: 'feature-ok' }).catch(() => {}); }, 0);
        }
      } else if (r?.needsLogin && !['logging-in', 'checking'].includes(status.state)) {
        if (status.state === 'need-login') void reportNeedLogin(feature);
        else if (now() - lastFeatureCheckAt >= PANEL_CHECK_COOLDOWN_MS) {
          lastFeatureCheckAt = now();
          log(`feature needs login (${String(feature).slice(0, 20)}), recheck portal`);
          timers.setTimeout(() => { check({ reason: 'feature' }).catch(() => {}); }, 0);
        }
      }
      log(`builtin page run ${String(feature).slice(0, 20)} ok=${!!r?.ok} needsLogin=${!!r?.needsLogin}`);
      return r;
    } catch (e) {
      log(`builtin page failed ${String(feature).slice(0, 20)} started=${pageStarted} code=${e?.code || '-'}`);
      if (ac.signal.reason === 'operation-timeout') {
        return pageStarted && writes
          ? { ok: false, uncertain: true, error: '提交结果尚未确认，请先核对记录' }
          : { ok: false, writePhaseEntered: false, error: '读取超时，请重试' };
      }
      if (pageStarted && writes) return { ok: false, uncertain: true, error: '提交结果尚未确认' };
      if (opSignal.aborted || e?.code === 'ABORT_ERR') {
        return status.paused
          ? { ok: false, needsLogin: true, paused: true, writePhaseEntered: false, error: W.reasonText('signed-out') }
          : aborted();
      }
      return { ok: false, unavailable: !pageStarted, launchFailed: !pageStarted, writePhaseEntered: false, error: '临时页面未能完成操作' };
    } finally {
      limitTimer.cancel();
      if (ephem) {
        liveBuiltinPages.delete(ephem);
        await ephem.close().catch(() => {});
      }
      releaseBuiltinPageSlot();
    }
  }

  // fn(page) 里拿到的 page：{ send(method, params, ms), on(fn), off(fn), closed, sessionId, contextId }，只作用于这个临时页面。
  // 返回 fn 的结果；中心按结果里的 ok / needsLogin 顺带更新登录状态（写结果未知 uncertain 时不算确认）。
  async function withPage(opts = {}, fn) {
    if (useBuiltin) return runBuiltinPage(opts, fn);
    for (;;) {
      const result = await runPage(opts, fn);
      if (!result?.yielded) return result;
      // 等登录真正收尾再重试同一笔只读任务，避免走旧路又去争抢名额。
      const waiting = loginJob?.promise;
      if (waiting) await untilAbort(opts.signal || stopSignal.signal, () => waiting).catch(() => {});
      if (opts.signal?.aborted || stopping || status.paused) return { ok: false, aborted: true, writePhaseEntered: false };
    }
  }
  async function runPage({ feature = '', signal = null, cookieFilter = null, writes = false }, fn) {
    const ac = new AbortController();
    const opSignal = AbortSignal.any([signal, stopSignal.signal, ac.signal].filter(Boolean));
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
    if (!enabled() && !status.paused) return { ok: false, unavailable: true, launchFailed: pipeBroken, writePhaseEntered: false, error: pipeBroken ? W.reasonText('pipe-unsupported', publicStatus()) : 'w3 登录中心已关闭' };
    const early = earlyResult();
    if (early) return early;
    const queued = new AbortController();
    const cancelQueued = () => queued.abort();
    opSignal.addEventListener('abort', cancelQueued, { once: true });
    let pageStarted = false;
    const run = exclusive(async op => {
      opSignal.removeEventListener('abort', cancelQueued);
      if (pipeBroken) return { ok: false, unavailable: true, launchFailed: true, writePhaseEntered: false, error: W.reasonText('pipe-unsupported', publicStatus()) };
      if (!enabled() || logoutJob || opSignal.aborted) return aborted();
      if (!writes && loginJob && canRetryRead(feature)) return { yielded: true };
      const beforeOpen = earlyResult();
      if (beforeOpen) return beforeOpen;
      // #2728：已登录态下运行中才采到合作方邮箱时，先等同一次访问前补查，再按最新门户域名搬 Cookie（不然会漏搬主域名单点 Cookie）。
      if (beforeVisit) { try { await untilAbort(opSignal, () => beforeVisit()); } catch (e) { if (e?.code === 'ABORT_ERR') return aborted(); } }
      let ctx, contextId = '', r;
      try { ctx = await openEdge({ visible: false, signal: opSignal, waitMs: FEATURE_LOCK_WAIT_MS }); } catch (e) {
        if (opSignal.aborted || e.code === 'ABORT_ERR') return aborted();
        if (e.code === 'CHILD_LOW_MEMORY') return lowMemoryResult(e);
        log(`page open failed ${String(feature).slice(0, 20)} ${e.code || ''}`);
        const why = errorReason(e);
        if (why === 'pipe-unsupported' || why === 'pipe-retry') apply({ type: 'result', outcome: 'error', reason: why });
        return { ok: false, unavailable: true, launchFailed: why !== 'close-incomplete', writePhaseEntered: false, error: W.reasonText(why, publicStatus()) };
      }
      const conn = ctx.conn;
      // 复用浏览器也要为本次提交保留完整时间，不能按第一次打开时的期限中途强收。
      ctx.browser.extend?.((writes ? WRITE_MS : READ_MS) + 60000);
      let watching = true;
      ctx.browser.whenClosed?.then(() => {
        if (watching && !op.expired && live === ctx) ac.abort('crash');
      });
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
        rememberSsoCookies(all);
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
        // 页面回调结束后不再向它转发退出事件。旧页面可能仍被调用方持有，
        // 此时登录中心已停用，回调再取中心会抛错。进行中的取消仍传递原始原因。
        const pageAbort = new AbortController();
        const abortPage = () => pageAbort.abort(opSignal.reason);
        if (opSignal.aborted) abortPage();
        else opSignal.addEventListener('abort', abortPage, { once: true });
        const page = {
          sessionId: sid, contextId, signal: pageAbort.signal, beforeYield: fn => { op.snapshot = fn; },
          send: (method, params = {}, ms = 15000) => untilAbort(opSignal, () => conn.send(method, params, ms, sid)).catch(() => ({ closed: true })),
          // 浏览器级命令（只开放下载相关的两条，并固定作用于本临时上下文）。
          browserSend: (method, params = {}, ms = 15000) => (/^Browser\.(setDownloadBehavior|cancelDownload)$/.test(method)
            ? setupSend(method, { ...params, browserContextId: contextId }, ms).catch(() => ({ closed: true })) : Promise.resolve({ error: { message: 'not allowed' } })),
          on: f => listeners.add(f), off: f => listeners.delete(f),
          get closed() { return opSignal.aborted || conn.closed || !ctx.sessions.has(sid); },
        };
        try {
          const running = writes ? AbortSignal.any([ac.signal, stopSignal.signal]) : opSignal;
          r = await untilAbort(running, () => { pageStarted = true; return fn(page); });
        }
        finally {
          opSignal.removeEventListener('abort', abortPage);
          conn.off?.(relay);
        }
      } catch {
        log(`page failed ${String(feature).slice(0, 20)} started=${pageStarted}`);
        if (pageStarted && writes) r = { ok: false, uncertain: true, error: '提交结果尚未确认' };
        else if (opSignal.aborted) r = aborted();
        else r = { ok: false, unavailable: !pageStarted, launchFailed: !pageStarted, writePhaseEntered: false, error: '临时页面未能完成操作' };
      } finally {
        watching = false;
        if (op.expired || live !== ctx) return r;
        if (stopping || ctx.browser.closed || ac.signal.aborted) await closeEdge();
        else if (contextId) {
          // 停机可跳过逐页销毁，Browser.close 会清理临时上下文并保存默认资料。
          const disposed = await untilAbort(stopSignal.signal,
            () => conn.send('Target.disposeBrowserContext', { browserContextId: contextId }, 5000)).catch(() => null);
          if (!disposed?.result && live === ctx) await closeEdge();
          ctx.temporaryContexts.delete(contextId);
        } else await closeEdge(); // 创建请求可能超时后仍被浏览器执行。
        if (live === ctx) scheduleIdleClose();
      }
      // 功能成功不顺延登录有效期、也不直接改成已登录：有效期只认门户账号接口（负责人决定 ⑤）。没在已登录态时排一次后台确认。
      if (op.expired || stopping || status.paused) return r;
      if (r?.ok && !r?.uncertain) {
        stalls = 0;
        if (status.state !== 'ok' && !['logging-in', 'checking'].includes(status.state)) timers.setTimeout(() => { ensureFresh({ reason: 'feature-ok' }).catch(() => {}); }, 0);
      } else if (r?.needsLogin && !['logging-in', 'checking'].includes(status.state)) {
        // 单个功能停在登录页不等于 w3 失效（2026-12-09，280 用户报「登录 1 分钟后变已过期」：帖子的稼先在外部合作域，
        // 临时页只带门户主域的单点 Cookie，必然停在登录页，以前直接把登录中心打成 expired）。
        // 与上面成功时对称：结论只认门户账号接口，这里只排一次后台复核（1 分钟内最多一次），已是未登录时走原来的恢复路径。
        if (status.state === 'need-login') void reportNeedLogin(feature);
        else if (now() - lastFeatureCheckAt >= PANEL_CHECK_COOLDOWN_MS) {
          lastFeatureCheckAt = now();
          log(`feature needs login (${String(feature).slice(0, 20)}), recheck portal`);
          timers.setTimeout(() => { check({ reason: 'feature' }).catch(() => {}); }, 0);
        }
      }
      log(`page run ${String(feature).slice(0, 20)} ok=${!!r?.ok} needsLogin=${!!r?.needsLogin}`);
      return r;
    }, { kind: writes ? '提交' : '读取', feature, ac, limit: writes ? WRITE_MS : READ_MS,
      onTimeout: () => pageStarted && writes ? { ok: false, uncertain: true, error: '提交结果尚未确认，请先核对记录' }
        : { ok: false, writePhaseEntered: false, error: '读取超时，请重试' } });
    try {
      const result = await untilAbort(queued.signal, () => run);
      return ac.signal.reason === 'yield' && !writes && !result?.ok ? { yielded: true } : result;
    }
    catch (e) { if (queued.signal.aborted) return aborted(); throw e; }
    finally { opSignal.removeEventListener('abort', cancelQueued); }
  }

  // 会议室组件的共享资料开关文件（设计 v2 §4，由会议室接线时注入实现）。
  function setRoomBridge(bridge) {
    writeRoomFlag = bridge?.write || null;
    roomAck = bridge?.ack || null;
    roomQuiet = bridge?.quiet || null;
    roomInstalled = bridge?.installed || null;
    try { writeRoomFlag?.(); } catch { /* 组件目录未就绪 */ }
    if (useBuiltin && !status.paused && cookieJar.hasCoreSso() && !roomSharedReady()) {
      void syncRoomEdgeProfile(signOutEpoch);
    }
  }

  // 认默认浏览器只为按钮起名字：后台读注册表，变了才推一次状态；失败就用通用说法。
  // 启动时读一次；面板取状态时按需再读（5 秒节流）；点「用 Chrome 登录」时先等一次新结果再开浏览器，等待提示写的就是实际打开的那个（复审 Codex P1-1、r2 P1-1）。
  let browserDetectAt = -Infinity, browserDetecting = null;
  function refreshDefaultBrowser(force = false) {
    if (stopping) return Promise.resolve(defaultBrowser);
    if (browserDetecting) return browserDetecting;
    if (!force && now() - browserDetectAt < 5000) return Promise.resolve(defaultBrowser);
    browserDetectAt = now();
    browserDetecting = Promise.resolve().then(() => (detectDefaultBrowser || require('../core/w3-login/default-browser').detectDefaultBrowser)())
      .then(name => { const v = ['chrome', 'edge', 'firefox'].includes(name) ? name : ''; if (v !== defaultBrowser && !stopping) { defaultBrowser = v; setStatus(status); } return defaultBrowser; })
      .catch(() => defaultBrowser /* 认不出就沿用上次 */)
      .finally(() => { browserDetecting = null; });
    return browserDetecting;
  }
  function start() {
    let migratingLegacy = false;
    if (useBuiltin && !status.paused && !stateReadUnsafe && cookieJar.load()) {
      const myEpoch = signOutEpoch;
      const loaded = cookieJar.toCdpCookies();
      if (loaded.length) {
        rememberSsoCookies(loaded, { confirmed: false, epoch: myEpoch });
        const est = cookieJar.estimatedExpiresAt();
        if (est && est > (status.ssoExpiresAt || 0)) {
          status = { ...status, ssoExpiresAt: est };
        }
        void safeSeedPersist(loaded, myEpoch);
      }
    } else if (hasLegacyEdgeSession()) {
      migratingLegacy = true;
      if (status.state === 'unknown' && isLegacySessionFresh()) setStatus({ ...status, state: 'ok', reason: '' }, { restored: true });
      void migrateLegacyEdgeProfileOnce(signOutEpoch).then(ok => {
        if (!ok) scheduleStartupSilentCheck();
      });
    }
    promoteFromCookie();
    syncKeepalive();
    refreshDefaultBrowser(true);
    if (status.paused && status.logoutIncomplete) void logout();
    else if (!migratingLegacy && status.state !== 'ok') scheduleStartupSilentCheck();
    return publicStatus();
  }
  function stop() {
    if (stopJob) return stopJob;
    stopping = true;
    abortLegacyMigrate('stop');
    abortSilentHeadless('stop');
    cancelPipeTimer();
    cancelKeepalive();
    cachedSsoCookies = [];
    parked = null;
    stopSignal.abort('stop');
    try { writeRoomFlag?.(); } catch { /* 租约仍会过期 */ }
    if (recoveryTimer) timers.clearTimeout(recoveryTimer);
    clearLowMemoryRetry();
    unregisterIdleClose?.();
    cancel();
    if (checkAbort) checkAbort.abort('stop');
    const destroyBuiltinNow = () => {
      try {
        const b = require('./w3-builtin-browser');
        for (const w of (b.getBuiltinWindows?.() || [])) {
          try { if (!w.isDestroyed?.()) w.destroy(); } catch {}
        }
        b.destroyHiddenOwner?.();
      } catch {}
    };
    const closeEphem = Promise.all([...liveBuiltinPages].map(p => p.close().catch(() => {})));
    const closeBuiltin = Promise.all([closeEphem, exclusive(() => closeEdge())]).then(([, r]) => {
      destroyBuiltinNow();
      return r;
    });
    const closeBg = Promise.all([
      legacyMigrateInFlight ? legacyMigrateInFlight.catch(() => {}) : null,
      silentHeadlessInFlight ? silentHeadlessInFlight.catch(() => {}) : null,
      roomSyncInFlight ? roomSyncInFlight.catch(() => {}) : null,
    ]);
    stopJob = Promise.all([closeBuiltin, closeBg]).then(([r]) => {
      destroyBuiltinNow();
      return r;
    });
    return stopJob;
  }

  function registerIpc(ipcMain) {
    ipcMain.handle('w3-login:status', () => { refreshDefaultBrowser(); return publicStatus(); });
    ipcMain.handle('w3-login:check', (_e, req) => check({ reason: req?.reason === 'panel' ? 'panel' : 'user' }));
    ipcMain.handle('w3-login:ensure', (_e, req) => ensureFresh({ reason: typeof req?.page === 'string' ? req.page.slice(0, 20) : 'page' }));
    ipcMain.handle('w3-login:login', (_e, req) => login({ source: req?.source === 'onboarding' ? 'onboarding' : 'pill', startStep: typeof req?.startStep === 'string' ? req.startStep : '', via: typeof req?.via === 'string' ? req.via : '' }));
    ipcMain.handle('w3-login:manual', () => manualLogin());
    ipcMain.handle('w3-login:advance', () => advance());
    ipcMain.handle('w3-login:extend', () => extendWait());
    ipcMain.handle('w3-login:cancel', () => cancel());
    ipcMain.handle('w3-login:logout', () => logout());
    ipcMain.handle('w3-login:fix-edge-compat', () => fixCompat());
    ipcMain.handle('w3-login:set-silent', (_e, req) => setSilent(!!req?.on));
    ipcMain.handle('w3-login:set-enabled', (_e, req) => setEnabled(!!req?.on));
    ipcMain.handle('w3-login:set-browser-login', (_e, req) => setBrowserLogin(!!req?.on));
    ipcMain.handle('w3-login:set-app-window', (_e, req) => setAppWindow(!!req?.on));
  }

  return {
    status: publicStatus, check, login, manualLogin, loginAndContinue, cancel, advance, extendWait, logout, setSilent, setEnabled, setAppWindow, reportNeedLogin, withPage, setBrowserLogin, xgatePort: () => Promise.resolve(probe()).catch(() => 'unknown'), setRoomBridge, start, stop, ensureFresh, registerIpc,
    enabled, isPaused: () => status.paused, signOutSignal: () => signOut.signal, paths: files, testBlockXgate: () => blockXgate, on: (ev, fn) => bus.on(ev, fn), off: (ev, fn) => bus.off(ev, fn),
    peekSsoCookiesForHost, ingestPortalSetCookies, roomSharedReady,
    closeIdle: () => loginJob ? Promise.resolve(false) : exclusive(() => closeEdge()), releaseIdle,
    _loginPromise: () => loginJob?.promise || null,
    _scrubStorage: scrubStorage,
  };
}

module.exports = { createW3LoginCenter, LOGIN_MAX_MS, SILENT_EVERY_MS, SAMPLE_JS, PROMO_JS, ACCOUNT_PATH };
