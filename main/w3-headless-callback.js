'use strict';
// W3 第 2 层无感免密登录：一次性后台无头系统浏览器（Edge 优先，其次 Chrome）走同父域本地回调。
// 边界与原则：
//   - 全程全新空白临时 --user-data-dir，绝不读取、复制或触碰用户日常浏览器的资料或 Cookie 文件；
//   - 不启 CDP 调试端口/管道（无 --remote-debugging-port / --remote-debugging-pipe），不常驻；
//   - 严格 --headless=new + windowsHide:true，不弹窗、不抢焦点，全流程统一硬超时（默认 10 秒）；
//   - 优先经 child-lifecycle.reclaimAsync 回收，确认进程退出且目录清净后才注销，失败保留登记兜底；
//   - 显式将本次回调主机 localhost.<域> 加入代理绕过列表（PAC/自动检测无法保证直连时放弃静默）；
//   - 仅用系统原生已装浏览器（msedge.exe / chrome.exe），绝不伪装进程名。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { startLocalCallbackLogin, isCallbackUrl } = require('../core/w3-login/local-callback');

const DEFAULT_SILENT_TIMEOUT_MS = 10000;
const delay = ms => new Promise(r => { const t = setTimeout(r, ms); t.unref?.(); });

let chromeRegCache = null; // { path, at }

function trustedExe(p, expectedName, isFile) {
  if (!/^[A-Za-z]:[\\/]/.test(String(p || ''))) return false;
  if (path.win32.basename(p).toLowerCase() !== expectedName) return false;
  return !!isFile(p);
}

function realIsFile(f) {
  try { return fs.statSync(f).isFile(); } catch { return false; }
}

function decodeReg(buf) {
  if (typeof buf === 'string') return buf;
  const utf8 = Buffer.from(buf).toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try { return new TextDecoder('gbk').decode(buf); } catch { return utf8; }
}

function queryChromeAppPathAsync(hive, { timeoutMs = 1500, signal = null } = {}) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve('');
    let settled = false;
    let child = null;
    const done = val => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      resolve(val);
    };
    const onAbort = () => {
      try { child?.kill(); } catch { /* 已退 */ }
      done('');
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      child = execFile(
        'reg',
        ['query', `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe`, '/ve'],
        { windowsHide: true, timeout: Math.max(200, Math.min(timeoutMs, 2000)), encoding: 'buffer' },
        (err, stdout) => done(err ? '' : decodeReg(stdout || ''))
      );
    } catch {
      done('');
    }
  });
}

async function registryChromePathAsync({ query = queryChromeAppPathAsync, isFile = realIsFile, env = process.env, platform = process.platform, timeoutMs = 1500, signal = null } = {}) {
  if (platform !== 'win32' || signal?.aborted) return '';
  if (chromeRegCache) {
    if (chromeRegCache.path && trustedExe(chromeRegCache.path, 'chrome.exe', isFile)) return chromeRegCache.path;
    if (!chromeRegCache.path && Date.now() - chromeRegCache.at < 10 * 60000) return '';
  }
  let found = '';
  for (const hive of ['HKLM', 'HKCU']) {
    if (signal?.aborted) return '';
    let out = '';
    try { out = await query(hive, { timeoutMs, signal }); } catch { continue; }
    const m = /REG_(EXPAND_)?SZ[ \t]+([^\r\n]+)/i.exec(String(out || ''));
    if (!m) continue;
    let p = m[2].trim().replace(/^"|"$/g, '');
    if (m[1]) p = p.replace(/%([^%]+)%/g, (x, k) => env[k] || x);
    if (trustedExe(p, 'chrome.exe', isFile)) { found = p; break; }
  }
  if (!signal?.aborted) chromeRegCache = { path: found, at: Date.now() };
  return found;
}

function findChromeLocalPaths(env = process.env, exists = fs.existsSync) {
  if (env && env.AI_HUB_TEST_NO_CHROME === '1' && env.CLAUDE_HUB_DATA_DIR) return '';
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], 'C:/Program Files', 'C:/Program Files (x86)', env.LOCALAPPDATA].filter(Boolean);
  for (const r of roots) {
    const p = path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe');
    if (exists(p)) return p;
  }
  return '';
}

async function findChromeAsync(env = process.env, { exists = fs.existsSync, appPath = registryChromePathAsync, timeoutMs = 1500, signal = null } = {}) {
  const local = findChromeLocalPaths(env, exists);
  if (local) return local;
  if (env && env.AI_HUB_TEST_NO_CHROME === '1' && env.CLAUDE_HUB_DATA_DIR) return '';
  let reg = '';
  try { reg = (await appPath({ env, isFile: exists === fs.existsSync ? undefined : exists, timeoutMs, signal })) || ''; } catch { reg = ''; }
  return reg && exists(reg) ? reg : '';
}

function findChrome(env = process.env, { exists = fs.existsSync } = {}) {
  return findChromeLocalPaths(env, exists);
}

function findEdgeLocalPaths(env = process.env, exists = fs.existsSync) {
  if (env && env.AI_HUB_TEST_NO_EDGE === '1' && env.CLAUDE_HUB_DATA_DIR) return '';
  const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, 'C:/Program Files (x86)', 'C:/Program Files'].filter(Boolean);
  for (const r of roots) {
    const p = path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    if (exists(p)) return p;
  }
  if (env.LOCALAPPDATA) {
    const p = path.join(env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    if (exists(p)) return p;
  }
  return '';
}

function queryAppCompatAsync(hive, exeName, { timeoutMs = 1000, signal = null } = {}) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve('');
    let settled = false;
    let child = null;
    const done = val => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      resolve(val);
    };
    const onAbort = () => {
      try { child?.kill(); } catch { /* 已退 */ }
      done('');
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      child = execFile(
        'reg.exe',
        ['query', `${hive}\\Software\\Microsoft\\Windows NT\\CurrentVersion\\AppCompatFlags\\Layers`, '/v', exeName],
        { windowsHide: true, timeout: Math.max(200, Math.min(timeoutMs, 1500)), encoding: 'utf8' },
        (err, stdout) => done(err ? '' : String(stdout || ''))
      );
    } catch {
      done('');
    }
  });
}

async function hasCompatAsync(exe, { timeoutMs = 1000, signal = null } = {}) {
  if (process.platform !== 'win32' || !exe || signal?.aborted) return false;
  const norm = path.win32.normalize(String(exe));
  for (const hive of ['HKCU', 'HKLM']) {
    if (signal?.aborted) return false;
    const out = await queryAppCompatAsync(hive, norm, { timeoutMs, signal });
    const m = /REG_SZ\s+(.*)$/m.exec(out);
    if (!m) continue;
    const layers = String(m[1] || '').trim().split(/\s+/).filter(t => t && !/^[~$*]$/.test(t));
    if (layers.length > 0) return true;
  }
  return false;
}

function pickSilentBrowsers(env = process.env, { findEdgeFn = null, findChromeFn = null, hasCompatFn = null } = {}) {
  const edgeFinder = findEdgeFn || (e => findEdgeLocalPaths(e) || require('./edge-headless').findEdge(e));
  const chromeFinder = findChromeFn || findChrome;
  const compatChecker = hasCompatFn || (exe => {
    try { return require('../core/browser-elevation').hasCompat(exe); } catch { return false; }
  });
  const candidates = [];
  let sawCompatBlocked = false;
  const tryAdd = (kind, image, exe) => {
    if (!exe) return;
    if (compatChecker(exe)) {
      sawCompatBlocked = true;
      return;
    }
    candidates.push({ kind, image, exe });
  };
  try { tryAdd('edge', 'msedge.exe', edgeFinder(env)); } catch { /* 探测失败跳过 */ }
  try { tryAdd('chrome', 'chrome.exe', chromeFinder(env)); } catch { /* 探测失败跳过 */ }
  return { candidates, sawCompatBlocked };
}

async function pickSilentBrowsersAsync(env = process.env, { findEdgeFn = null, findChromeFn = null, hasCompatFn = null, remainingMs = () => 1500, signal = null } = {}) {
  const candidates = [];
  let sawCompatBlocked = false;
  const checkCompat = async exe => {
    if (typeof hasCompatFn === 'function') return !!(await hasCompatFn(exe));
    return hasCompatAsync(exe, { timeoutMs: Math.min(1000, Math.max(200, remainingMs())), signal });
  };
  const tryAdd = async (kind, image, exe) => {
    if (!exe || signal?.aborted) return;
    if (await checkCompat(exe)) {
      sawCompatBlocked = true;
      return;
    }
    candidates.push({ kind, image, exe });
  };
  try {
    const edgeExe = typeof findEdgeFn === 'function'
      ? await findEdgeFn(env)
      : (findEdgeLocalPaths(env) || require('./edge-headless').findEdge(env));
    await tryAdd('edge', 'msedge.exe', edgeExe);
  } catch { /* 探测失败跳过 */ }
  if (signal?.aborted) return { candidates, sawCompatBlocked };
  try {
    const chromeExe = typeof findChromeFn === 'function'
      ? await findChromeFn(env)
      : await findChromeAsync(env, { timeoutMs: Math.min(1200, Math.max(200, remainingMs())), signal });
    await tryAdd('chrome', 'chrome.exe', chromeExe);
  } catch { /* 探测失败跳过 */ }
  return { candidates, sawCompatBlocked };
}

// 代理安全绕过构造：强制将 localhost.<domain> 与本机回环加入绕过列表，保留其它业务代理配置；
// 若主进程显式带 --proxy-pac-url / --proxy-auto-detect 等无法确保绕过回调主机的参数，直接放弃静默回调。
function buildSafeProxyConfig(argv = process.argv, env = process.env, callbackHost = '') {
  const list = Array.isArray(argv) ? argv.filter(a => typeof a === 'string') : [];
  if (list.some(a => /^--proxy-pac-url(=|$)/i.test(a) || /^--proxy-auto-detect$/i.test(a))) {
    return { safe: false, reason: 'proxy-unsafe', proxyArgs: [], spawnEnv: { ...env } };
  }
  const host = String(callbackHost || '').trim().toLowerCase();
  const mustBypass = [host, '127.0.0.1', '[::1]', 'localhost'].filter(Boolean);
  const proxyServerArgs = list.filter(a => /^--proxy-server=/i.test(a));
  const existingBypass = [];
  for (const a of list) {
    const m = /^--proxy-bypass-list=(.*)$/i.exec(a);
    if (!m) continue;
    for (const part of m[1].split(/[;,]/)) {
      const s = part.trim();
      if (s) existingBypass.push(s);
    }
  }
  const mergedBypass = [];
  const seen = new Set();
  for (const item of [...existingBypass, ...mustBypass]) {
    const k = item.toLowerCase();
    if (!seen.has(k)) { seen.add(k); mergedBypass.push(item); }
  }
  const proxyArgs = [...proxyServerArgs, `--proxy-bypass-list=${mergedBypass.join(';')}`];

  const existingNoProxy = String(env?.NO_PROXY || env?.no_proxy || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const noProxyMerged = [];
  const npSeen = new Set();
  for (const item of [...existingNoProxy, host, '127.0.0.1', 'localhost'].filter(Boolean)) {
    const k = item.toLowerCase();
    if (!npSeen.has(k)) { npSeen.add(k); noProxyMerged.push(item); }
  }
  const noProxyVal = noProxyMerged.join(',');
  const spawnEnv = { ...env, NO_PROXY: noProxyVal, no_proxy: noProxyVal };
  return { safe: true, reason: '', proxyArgs, spawnEnv };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

function killPidTree(pid) {
  if (!pid || !(Number(pid) > 0)) return Promise.resolve(true);
  if (process.platform === 'win32') {
    return new Promise(resolve => {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, err => {
        resolve(!err || !isPidAlive(pid));
      });
    });
  }
  try { process.kill(pid, 'SIGKILL'); return Promise.resolve(true); }
  catch (e) { return Promise.resolve(e?.code === 'ESRCH' || !isPidAlive(pid)); }
}

async function removeDirOnceAsync(dir) {
  if (!dir) return true;
  try { await fs.promises.rm(dir, { recursive: true, force: true }); } catch { /* 句柄尚未释放 */ }
  return !fs.existsSync(dir);
}

// 严格回收顺序：优先走 child-lifecycle.reclaimAsync（结束失败时保留登记供看门狗/退出继续兜底），绝不先注销再杀进程；
// 核验同 --user-data-dir 无残留孤儿进程且临时目录删净，失败时保留登记并记脱敏日志。
async function cleanupHeadlessAttempt({ child, regId, lifecycle, tmpDir, image, findByDirFn, killTreeFn = killPidTree, log = () => {} }) {
  let reclaimed = false;
  let usedReclaim = false;
  if (regId && lifecycle && typeof lifecycle.reclaimAsync === 'function') {
    usedReclaim = true;
    try { reclaimed = !!(await lifecycle.reclaimAsync(regId, 'w3 无感登录结束')); } catch { reclaimed = false; }
  }
  const childStillAlive = () => !!(child && child.exitCode === null && child.signalCode == null && (child.pid ? isPidAlive(child.pid) : false));
  let killedOk = reclaimed || !childStillAlive();
  if (!usedReclaim && child?.pid && child.exitCode === null) {
    try { killedOk = !!(await killTreeFn(child.pid)); } catch { killedOk = false; }
    if (childStillAlive()) killedOk = false;
  }

  const finder = findByDirFn || (process.platform === 'win32'
    ? (dir, opts) => require('./edge-headless').findByUserDataDir(dir, opts)
    : async () => []);

  let dirCleaned = await removeDirOnceAsync(tmpDir);
  let orphanLeft = 0;
  if (!dirCleaned) {
    try {
      const left = await finder(tmpDir, { image, timeoutMs: 3000 });
      if (Array.isArray(left) && left.length) {
        await Promise.all(left.map(p => killTreeFn(p.pid)));
        const after = await finder(tmpDir, { image, timeoutMs: 2000 }).catch(() => left);
        orphanLeft = Array.isArray(after) ? after.length : 0;
      }
    } catch { /* 查不到则走重试删除 */ }
    for (const waitMs of [200, 400, 600]) {
      dirCleaned = await removeDirOnceAsync(tmpDir);
      if (dirCleaned) break;
      await delay(waitMs);
    }
  }

  const allClean = killedOk && dirCleaned && orphanLeft === 0;
  if (!usedReclaim && regId && lifecycle && typeof lifecycle.unregister === 'function') {
    if (allClean) {
      try { lifecycle.unregister(regId, '无感登录已结束'); } catch { /* 忽略 */ }
    } else {
      log(`silent-headless cleanup incomplete keptReg=1 killed=${killedOk ? 1 : 0} dirClean=${dirCleaned ? 1 : 0} orphans=${orphanLeft}`);
    }
  } else if (!allClean) {
    log(`silent-headless cleanup pending reclaimed=${reclaimed ? 1 : 0} dirClean=${dirCleaned ? 1 : 0} orphans=${orphanLeft}`);
  }
  return { ok: allClean, killedOk, dirCleaned, orphanLeft };
}

async function runHeadlessSilentLogin({
  domain = '',
  env = process.env,
  argv = process.argv,
  signal = null,
  timeoutMs = DEFAULT_SILENT_TIMEOUT_MS,
  log = () => {},
  lookup = undefined,
  request = undefined,
  lifecycle = null,
  spawnFn = spawn,
  findEdgeFn = null,
  findChromeFn = null,
  hasCompatFn = null,
  findByDirFn = null,
  killTreeFn = killPidTree,
  earlyExitCheckMs = 120,
  startCallbackFn = startLocalCallbackLogin,
} = {}) {
  const t0 = Date.now();
  const cleanDomain = String(domain || '').trim().toLowerCase();
  if (!cleanDomain) return { ok: false, outcome: 'need-login', reason: 'cb-dns', ms: 0, silent: true };
  if (signal?.aborted) return { ok: false, outcome: 'need-login', reason: 'cancelled', ms: 0, silent: true };

  const budgetMs = Math.max(300, Math.min(Number(timeoutMs) || DEFAULT_SILENT_TIMEOUT_MS, 20000));
  const deadline = t0 + budgetMs;
  const remainingMs = () => Math.max(0, deadline - Date.now());
  const deadlineAc = new AbortController();
  const deadlineTimer = setTimeout(() => deadlineAc.abort('timeout'), budgetMs);
  deadlineTimer.unref?.();
  const runSignal = AbortSignal.any([signal, deadlineAc.signal].filter(Boolean));

  try {
    const callbackHost = `localhost.${cleanDomain}`;
    const proxyCfg = buildSafeProxyConfig(argv, env, callbackHost);
    if (!proxyCfg.safe) {
      log(`silent-headless skipped reason=${proxyCfg.reason}`);
      return { ok: false, outcome: 'need-login', reason: proxyCfg.reason, ms: Date.now() - t0, silent: true };
    }

    const { candidates, sawCompatBlocked } = await pickSilentBrowsersAsync(env, {
      findEdgeFn, findChromeFn, hasCompatFn, remainingMs, signal: runSignal,
    });
    if (signal?.aborted) return { ok: false, outcome: 'need-login', reason: 'cancelled', ms: Date.now() - t0, silent: true };
    if (deadlineAc.signal.aborted) return { ok: false, outcome: 'need-login', reason: 'timeout', ms: Date.now() - t0, silent: true };
    if (!candidates.length) {
      const reason = sawCompatBlocked ? 'browser-compat' : 'no-browser';
      log(`silent-headless skipped reason=${reason}`);
      return { ok: false, outcome: 'need-login', reason, ms: Date.now() - t0, silent: true };
    }

    const life = lifecycle || (() => {
      try { return require('../core/child-lifecycle').getChildLifecycle(); } catch { return null; }
    })();

    let lastRes = { ok: false, outcome: 'need-login', reason: 'no-browser', silent: true, ms: Date.now() - t0 };
    for (const chosen of candidates) {
      const left = remainingMs();
      if (signal?.aborted) return { ok: false, outcome: 'need-login', reason: 'cancelled', silent: true, ms: Date.now() - t0 };
      if (deadlineAc.signal.aborted || left < 150) return { ok: false, outcome: 'need-login', reason: 'timeout', silent: true, ms: Date.now() - t0 };

      let tmpDir = '';
      let child = null;
      let regId = '';
      let cleaned = false;
      let cleanupPromise = null;
      let attemptSettled = false;
      let earlyExitFailed = false;
      const attemptAc = new AbortController();
      const attemptSignal = AbortSignal.any([runSignal, attemptAc.signal]);

      const startCleanup = () => {
        if (cleaned) return cleanupPromise || Promise.resolve({ ok: true });
        cleaned = true;
        cleanupPromise = cleanupHeadlessAttempt({
          child, regId, lifecycle: life, tmpDir, image: chosen.image, findByDirFn, killTreeFn, log,
        });
        return cleanupPromise;
      };
      const awaitCleanupWithinBudget = async () => {
        const p = startCleanup();
        const leftMs = remainingMs();
        if (deadlineAc.signal.aborted || leftMs <= 0) return;
        let tid = null;
        await Promise.race([
          p,
          new Promise(r => { tid = setTimeout(r, leftMs); tid.unref?.(); }),
        ]);
        if (tid) clearTimeout(tid);
      };

      try {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-w3-silent-'));
        const res = await startCallbackFn({
          headlessSilent: true,
          domain: cleanDomain,
          timeoutMs: remainingMs(),
          dnsTimeoutMs: Math.min(1500, remainingMs()),
          signal: attemptSignal,
          lookup,
          request,
          log,
          openHeadless: async url => {
            if (!isCallbackUrl(url, cleanDomain)) throw new Error('invalid silent callback url');
            if (attemptSignal.aborted) throw Object.assign(new Error('已取消'), { code: 'ABORT_ERR' });
            const args = [
              '--headless=new',
              `--user-data-dir=${tmpDir}`,
              '--disable-gpu',
              '--no-first-run',
              '--no-default-browser-check',
              '--disable-background-networking',
              '--disable-sync',
              '--disable-extensions',
              '--disable-features=LocalNetworkAccessChecks',
              ...proxyCfg.proxyArgs,
              url,
            ];
            child = spawnFn(chosen.exe, args, { windowsHide: true, stdio: 'ignore', env: proxyCfg.spawnEnv });
            await new Promise((resolve, reject) => {
              let settled = false;
              let timer = null;
              const cleanupListeners = () => {
                if (timer) { clearTimeout(timer); timer = null; }
                attemptSignal.removeEventListener('abort', onAbort);
              };
              const ok = () => { if (!settled) { settled = true; cleanupListeners(); resolve(); } };
              const fail = err => { if (!settled) { settled = true; cleanupListeners(); reject(err); } };
              const onAbort = () => fail(Object.assign(new Error('已取消'), { code: 'ABORT_ERR' }));
              child?.on?.('error', err => { fail(err); });
              if (attemptSignal.aborted) { onAbort(); return; }
              attemptSignal.addEventListener('abort', onAbort, { once: true });
              if (child?.pid) ok();
              else if (typeof child?.once === 'function') {
                timer = setTimeout(() => fail(Object.assign(new Error('browser spawn timeout'), { code: 'SPAWN_TIMEOUT' })), Math.min(3000, Math.max(100, remainingMs())));
                timer.unref?.();
                child.once('spawn', ok);
              } else ok();
            });
            if (child?.pid && life) {
              try {
                regId = life.register({
                  pid: child.pid,
                  child,
                  kind: 'edge',
                  purpose: `w3 后台无感免密 (${chosen.kind})`,
                  owner: 'w3-silent',
                  userDataDir: tmpDir,
                  maxLifeMs: Math.max(remainingMs(), 1000) + 5000,
                  startedAt: Date.now(),
                });
              } catch { regId = ''; }
            }
            // 监听浏览器提前异常退出（非 0 退出码或信号终止）：核实无交接后的同目录进程后主动终止本轮回调并切换下一个候选浏览器。
            const handleEarlyExit = (code, exitSig) => {
              if (attemptSettled || cleaned || runSignal.aborted) return;
              if (code === 0 && !exitSig) return;
              void (async () => {
                if (earlyExitCheckMs > 0) await delay(Math.min(earlyExitCheckMs, Math.max(0, remainingMs())));
                if (attemptSettled || cleaned || runSignal.aborted) return;
                let stillRunning = false;
                try {
                  const finder = findByDirFn || (process.platform === 'win32'
                    ? (dir, opts) => require('./edge-headless').findByUserDataDir(dir, opts)
                    : async () => []);
                  const procs = await finder(tmpDir, { image: chosen.image, timeoutMs: Math.min(800, Math.max(150, remainingMs())) });
                  stillRunning = Array.isArray(procs) && procs.length > 0;
                } catch { stillRunning = false; }
                if (!stillRunning && !attemptSettled && !cleaned && !runSignal.aborted) {
                  earlyExitFailed = true;
                  log(`silent-headless early-exit browser=${chosen.kind} code=${code ?? '-'}`);
                  attemptAc.abort('browser-exited');
                }
              })();
            };
            if (child && (child.exitCode !== null || child.signalCode != null)) {
              handleEarlyExit(child.exitCode, child.signalCode);
            } else {
              child?.once?.('exit', handleEarlyExit);
            }
          },
        });
        attemptSettled = true;
        if (deadlineAc.signal.aborted) {
          void startCleanup();
          return { ok: false, outcome: 'need-login', reason: 'timeout', browser: chosen.kind, silent: true, ms: Date.now() - t0 };
        }
        await awaitCleanupWithinBudget();
        if (earlyExitFailed && !signal?.aborted && !deadlineAc.signal.aborted) {
          lastRes = { ok: false, outcome: 'need-login', reason: 'browser-exited', browser: chosen.kind, silent: true, ms: Date.now() - t0 };
          continue;
        }
        lastRes = { ...res, browser: chosen.kind, silent: true, ms: Date.now() - t0 };
        if (lastRes.ok || lastRes.reason !== 'cb-open-failed') return lastRes;
      } catch (e) {
        attemptSettled = true;
        if (deadlineAc.signal.aborted) {
          void startCleanup();
          return { ok: false, outcome: 'need-login', reason: 'timeout', browser: chosen.kind, silent: true, ms: Date.now() - t0 };
        }
        await awaitCleanupWithinBudget();
        if (earlyExitFailed && !signal?.aborted) {
          lastRes = { ok: false, outcome: 'need-login', reason: 'browser-exited', browser: chosen.kind, silent: true, ms: Date.now() - t0 };
          continue;
        }
        lastRes = {
          ok: false,
          outcome: 'need-login',
          reason: signal?.aborted ? 'cancelled' : (e?.code || 'headless-failed'),
          browser: chosen.kind,
          silent: true,
          ms: Date.now() - t0,
        };
        if (signal?.aborted) return lastRes;
      }
    }
    return lastRes;
  } finally {
    clearTimeout(deadlineTimer);
  }
}

module.exports = {
  runHeadlessSilentLogin,
  findChrome,
  findChromeAsync,
  pickSilentBrowsers,
  pickSilentBrowsersAsync,
  buildSafeProxyConfig,
  cleanupHeadlessAttempt,
  DEFAULT_SILENT_TIMEOUT_MS,
};
