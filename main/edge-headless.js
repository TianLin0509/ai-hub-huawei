'use strict';
//   - 先向 core/child-lifecycle.js 申请 edge 名额（默认同时 1 个，CLAUDE_HUB_EDGE_MAX 可调），多出的排队；内存紧张时先等、等不到这次不开；
//   - 起来就登记 PID、启动时间、用途和临时目录，带最长运行时间：超时由登记层按 PID 结束整棵树并删目录，调用方卡住也收得掉；
//   - 调试端口用 --remote-debugging-port=0 + DevToolsActivePort 文件，不再随机挑端口撞车；
//   - 不弹窗（--headless=new + windowsHide），不改用户自己的 Edge 资料。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { getChildLifecycle, pidAlive } = require('../core/child-lifecycle');

const delay = ms => new Promise(r => { const t = setTimeout(r, ms); t.unref?.(); });
const OWNER_FILE = 'hub-owner.json';

// 找 Edge：先看默认安装位置（与原来一样）；都没有时再看当前用户安装位置（%LOCALAPPDATA%，不用管理员装的 Edge 在这里）
// 和注册表 App Paths 登记的位置（2026-12-10 用户反馈「一直提示没找到 Edge」）。注册表只在默认位置都没有时才查，结果记住，不反复起 reg.exe。
function findEdge(env = process.env, { exists = fs.existsSync, appPath = registryEdgePath } = {}) {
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
  let reg = '';
  try { reg = appPath({ env, isFile: exists === fs.existsSync ? undefined : exists }) || ''; } catch { reg = ''; }
  return reg && exists(reg) ? reg : '';
}
// 注册表兜底（复审 r1）：HKCU、HKLM 逐项核对文件在不在才采纳；找到的缓存每次也核对，没了就重查；
// 「没找到」缓存 10 分钟，用户点检查 / 登录 / 修兼容时 forgetEdgeMiss() 跳过它；中文 Windows 的 reg 输出是 GBK，按字节解码。
let regCache = null; // { path, at }
function queryAppPath(hive) {
  return require('child_process').execFileSync('reg', ['query', `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe`, '/ve'],
    { windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
}
function decodeReg(buf) {
  if (typeof buf === 'string') return buf;
  const utf8 = Buffer.from(buf).toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try { return new TextDecoder('gbk').decode(buf); } catch { return utf8; }
}
// 只认本机真实的 Edge（稳定性复审 P1）：本地盘符绝对路径（不认 UNC 远端、相对路径）、文件名正好是 msedge.exe、是普通文件。
const realIsFile = f => { try { return fs.statSync(f).isFile(); } catch { return false; } };
function trustedEdge(p, isFile) {
  if (!/^[A-Za-z]:[\\/]/.test(p)) return false;
  if (path.win32.basename(p).toLowerCase() !== 'msedge.exe') return false;
  return !!isFile(p);
}
function registryEdgePath({ query = queryAppPath, isFile = realIsFile, env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32') return '';
  if (regCache) {
    if (regCache.path && trustedEdge(regCache.path, isFile)) return regCache.path;
    if (!regCache.path && Date.now() - regCache.at < 10 * 60000) return '';
  }
  let found = '';
  // 先认 HKLM（管理员装的整机 Edge），再看 HKCU；每项都核对，失效的跳过。
  for (const hive of ['HKLM', 'HKCU']) {
    let out = '';
    try { out = decodeReg(query(hive)); } catch { continue; /* 没有这一项 */ }
    const m = /REG_(EXPAND_)?SZ[ \t]+([^\r\n]+)/i.exec(out); // 取整行，后面再严格核对文件名
    if (!m) continue;
    let p = m[2].trim().replace(/^"|"$/g, '');
    if (m[1]) p = p.replace(/%([^%]+)%/g, (x, k) => env[k] || x);
    if (trustedEdge(p, isFile)) { found = p; break; }
  }
  regCache = { path: found, at: Date.now() };
  return found;
}
function forgetEdgeMiss() { if (regCache && !regCache.path) regCache = null; }
function markOwner(tmp, pid = process.pid) {
  try { fs.writeFileSync(path.join(tmp, OWNER_FILE), JSON.stringify({ pid, at: Date.now() })); } catch { /* 少一层保护：回收前还有改名探测 */ }
}

// 等 DevToolsActivePort 出现并能连上。启动进程自己先退出不算失败（2026-11-20 同事真机：5.6.64/65 上门户取数全在 1.4–1.6 秒报
// 「无头 Edge 没有启动」——拉起的 msedge.exe 一秒左右就退出、由它交给另一个进程接着跑浏览器；5.6.61 以前只看端口不看进程，所以没事）。
// 只有拉起本身出错（找不到文件、拒绝访问）才立刻放弃；其余等到期限。launcher 记下启动进程何时、以什么退出码退出，写进失败原因。
// 尽早失败：启动进程以非 0 码退出、过了 EXIT_GRACE_MS 还没有端口，并且问 anyRunning() 确认本次专用目录下已没有 Edge 进程，就不再占满 20 秒名额。
const EXIT_GRACE_MS = 5000;
async function readPort(tmp, proc, waitMs, launcher = {}, anyRunning = null, signal = null) {
  const until = Date.now() + waitMs;
  let probed = false;
  while (Date.now() < until) {
    if (signal?.aborted) throw Object.assign(new Error('后台读取稍后继续'), { code: 'EDGE_YIELDED' });
    if (proc.spawnError) return 0;
    if (proc.exitCode !== null && !launcher.exitedAt) { launcher.exitedAt = Date.now(); launcher.code = proc.exitCode; }
    if (!probed && anyRunning && launcher.exitedAt && launcher.code !== 0 && Date.now() - launcher.exitedAt >= EXIT_GRACE_MS) {
      probed = true;
      try { if (!(await anyRunning())) { launcher.nobody = true; return 0; } } catch { /* 查不到就照常等到期限 */ }
    }
    try {
      const port = Number(fs.readFileSync(path.join(tmp, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]);
      if (port > 0) { await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) })).json(); return port; }
    } catch { /* 还没起来 */ }
    await delay(300);
  }
  return 0;
}

// 真正在跑浏览器的进程号：问调试协议（SystemInfo.getProcessInfo 里 type=browser 的那个）。查不到返回 0。
async function browserPidOf(port) {
  let cdp = null;
  try {
    const v = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) })).json();
    cdp = await connectCdp(v.webSocketDebuggerUrl, { openMs: 5000, sendMs: 5000 });
    const r = await cdp.send('SystemInfo.getProcessInfo');
    const b = (r?.result?.processInfo || []).find(p => p.type === 'browser');
    return Number.isInteger(b?.id) && b.id > 0 ? b.id : 0;
  } catch { return 0; } finally { cdp?.close(); }
}
// 只匹配完整的 --user-data-dir 参数。查询失败返回 null，与没有匹配进程区分。
// image 只是缩小查询范围（默认 msedge.exe）；查询失败返回 null（和「一个都没有」区分开）。
function findByUserDataDir(dir, { image = 'msedge.exe', timeoutMs = 15000 } = {}) {
  if (process.platform !== 'win32' || !dir) return Promise.resolve(null);
  const want = path.resolve(dir);
  const script = `$ErrorActionPreference = 'Stop'; $w = $env:HUB_EDGE_DIR_ARG; Get-CimInstance Win32_Process -Filter "Name='${image.replace(/'/g, '')}'" | Where-Object {
    $_.CommandLine -match '(?i)(?:^|\\s)(?:"--user-data-dir=([^"]+)"|--user-data-dir="([^"]+)"|--user-data-dir=([^"\\s]+))(?=\\s|$)' -and
    ($Matches[1] -eq $w -or $Matches[2] -eq $w -or $Matches[3] -eq $w)
  } | ForEach-Object { '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), [int]($_.CommandLine -match '(?:^|\\s)--type=') }`;
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: timeoutMs, encoding: 'utf8', env: { ...process.env, HUB_EDGE_DIR_ARG: want } }, (error, stdout) => {
      if (error) return resolve(null);
      const out = [];
      for (const line of String(stdout).split(/\r?\n/)) { const [pid, ppid, processStart, helper] = line.trim().split(/\s+/).map(Number); if (pid > 0) out.push({ pid, ppid: ppid || 0, processStart, helper: !!helper }); }
      resolve(out);
    });
  });
}

// 认不出进程号时的兜底：经调试协议让浏览器自己整个关掉，不留一个按 PID 收不掉的 Edge。
async function closeBrowserViaCdp(port) {
  let cdp = null;
  try {
    const v = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) })).json();
    cdp = await connectCdp(v.webSocketDebuggerUrl, { openMs: 5000, sendMs: 3000 });
    await cdp.send('Browser.close');
    return true;
  } catch { return false; } finally { cdp?.close(); }
}

// 返回 { proc, port, tmp, close(), closeSync() }；失败抛错（名额、内存、启动失败）。
// prepare(tmp) 在启动前调用（复制登录状态等），抛错即放弃且已收尾。
// w3 登录中心（2026-12-06）用到的可选参数，不传时行为与以前完全一样：
//   userDataDir：持久资料目录——不建临时目录、关闭后不删，登记时也不带目录（回收时不会被删）；
//   headless:false + appUrl + windowSize：起一个可见的 Edge 小窗（只在用户点「登录 w3」时用）；
//   gracefulMs：close() 先经调试协议让浏览器正常退出（会话 Cookie 只在正常退出时存盘），等这么久还没退再按 PID 树强杀。
async function launchHeadlessEdge({ purpose, owner = '', tag = 'hub-edge', env = process.env, prepare = null, extraArgs = [], maxLifeMs = 10 * 60000,
  startWaitMs = 20000, waitMs, memWaitMs, signal = null, logger = console, userDataDir = '', headless = true, appUrl = '', windowSize = '', gracefulMs = 0, lifecycle = getChildLifecycle(), edgePath = '', spawnFn = spawn,
  findBrowserPid = browserPidOf, closeViaCdp = closeBrowserViaCdp, isAlive = pidAlive, findByDir = findByUserDataDir, readOnly = ['帖子取数', '门户待办取数', '考勤取数', '园区门禁取数'].includes(purpose) } = {}) {
  const edge = edgePath || findEdge(env);
  if (!edge) throw new Error('本机没有找到 Edge');
  // memWaitMs：拿到名额后内存紧张时最多等多久（不传按 child-lifecycle 默认 2 分钟）；用户点着按钮在等的调用方会传得短一些。
  let yielded = false, snapshot = null;
  const onYield = !headless || !readOnly ? null : async () => {
    if (snapshot) await Promise.race([Promise.resolve().then(snapshot).catch(() => {}), delay(500)]);
    yielded = true;
    if (browserPid) void close();
    else preparing.abort();
  };
  const preparing = new AbortController();
  const release = await lifecycle.acquire('edge', { purpose, owner, onYield, maxLifeMs: 60000 + startWaitMs + 30000, waitMs, ...(memWaitMs != null ? { memWaitMs } : {}), signal });
  // browserPid：真正在跑浏览器的进程（启动进程交给别的进程接着跑时与 proc.pid 不同），登记、结束、判活都认它。
  let tmp = '', proc = null, regId = '', closed = false, released = false, waitingExit = false, browserPid = 0, livePort = 0;
  const persistent = !!userDataDir;
  let launchedAt = 0, auxiliary = '', requestedClose = false;
  const requestClose = port => {
    if (requestedClose) return;
    requestedClose = true;
    return closeViaCdp(port);
  };
  const cleanupDir = () => { if (tmp && !persistent) { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch (e) { logger.warn?.(`[${tag}] Edge 临时目录未删净，下次启动时再清`, e.code || e.message); } } };
  const releaseOnce = () => { if (!released) { released = true; release(); } };
  const launcherAlive = () => !!(proc && proc.pid && !proc.spawnError && proc.exitCode === null && proc.signalCode == null);
  const procAlive = () => (browserPid && browserPid !== proc?.pid ? isAlive(browserPid) : launcherAlive());
  const cleanupDirAsync = async () => {
    if (!tmp || persistent) return;
    try { await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); }
    catch (e) { logger.warn?.(`[${tag}] Edge 临时目录未删净，下次启动时再清`, e.code || e.message); }
  };
  // 结束进程之后的收尾（两种关闭共用）：reclaimed＝登记的进程树已结束并删了目录。
  function afterReclaim(reclaimed) {
    if (!reclaimed && procAlive()) {
      // 结束失败保留登记。交接后无法核验身份时，登记层单独控制归还名额的期限和数量。
      if (!waitingExit) {
        waitingExit = true;
        const done = () => { void cleanupDirAsync(); releaseOnce(); };
        if (browserPid && browserPid !== proc.pid) {
          // 登记层会通知退出或 PID 复用，只在旧接口没有退出通知时自行轮询。
          if (!release.track) { const t = setInterval(() => { if (!isAlive(browserPid)) { clearInterval(t); done(); } }, 1000); t.unref?.(); }
        } else proc.once('exit', done);
      }
      logger.warn?.(`[${tag}] 无头 Edge 尚未退出，保留登记继续收尾（pid=${browserPid || proc.pid}）`);
      return false;
    }
    return true;
  }
  // 同步关闭只留给 Hub 退出这类必须当场收完的收尾。
  function closeSync() {
    if (released) return;
    release.closing?.();
    closed = true;
    // 按 PID 结束整棵树 + 删目录 + 注销；进程已自己退出并注销过时只删目录。
    const reclaimed = !!regId && lifecycle.reclaim(regId, '用完已关');
    if (!afterReclaim(reclaimed)) return;
    if (auxiliary) lifecycle.reclaim(auxiliary, '启动器收尾');
    if (!reclaimed) cleanupDir();
    releaseOnce();
  }
  // 运行中用完关闭走异步（2026-12-06 压测）：同步版要在主线程上起 PowerShell 取两次进程快照、再同步 taskkill、同步删资料副本，
  // 每关一次无头 Edge（帖子、门户待办、考勤、内网取数）整个 Hub 就停 1–6 秒。
  async function close() {
    if (released) return;
    release.closing?.();
    closed = true;
    if (gracefulMs > 0 && livePort && procAlive()) {
      await requestClose(livePort);
      const until = Date.now() + gracefulMs;
      while (!released && procAlive() && Date.now() < until) await delay(200);
    }
    if (released) return;
    let reclaimed = false;
    if (regId) {
      try { reclaimed = lifecycle.reclaimAsync ? !!(await lifecycle.reclaimAsync(regId, '用完已关')) : !!lifecycle.reclaim(regId, '用完已关'); }
      catch { reclaimed = false; }
    }
    if (released) return; // 等待期间 Hub 退出时已同步收完
    if (!afterReclaim(reclaimed)) return;
    if (auxiliary) await lifecycle.reclaimAsync(auxiliary, '启动器收尾');
    if (!reclaimed) await cleanupDirAsync();
    releaseOnce();
    await delay(300);
    if (!persistent && tmp && fs.existsSync(tmp)) { await delay(800); await cleanupDirAsync(); }
  }
  try {
    if (persistent) { tmp = userDataDir; fs.mkdirSync(tmp, { recursive: true }); } else { tmp = fs.mkdtempSync(path.join(os.tmpdir(), tag + '-')); markOwner(tmp); }
    const regDir = persistent ? '' : tmp;
    if (prepare) {
      const stop = AbortSignal.any([signal, preparing.signal, release.signal].filter(Boolean));
      const timeout = setTimeout(() => { release.prepareTimeout?.(); preparing.abort(); }, 60000);
      let abort;
      try {
        const interrupted = new Promise((_, reject) => {
          abort = () => reject(Object.assign(new Error('准备浏览器已中止'), {
            code: signal?.aborted ? 'ABORT_ERR' : yielded ? 'EDGE_YIELDED' : 'EDGE_PREPARE_TIMEOUT' }));
          stop.addEventListener('abort', abort, { once: true });
        });
        if (stop.aborted) abort();
        await Promise.race([interrupted, stop.aborted ? null : prepare(tmp)]);
      } finally { clearTimeout(timeout); stop.removeEventListener('abort', abort); }
    }
    if (release.signal?.aborted || yielded) throw Object.assign(new Error('准备浏览器已中止'), { code: yielded ? 'EDGE_YIELDED' : 'EDGE_PREPARE_TIMEOUT' });
    if (signal?.aborted) throw Object.assign(new Error('已取消'), { code: 'ABORT_ERR' });
    if (persistent) fs.rmSync(path.join(tmp, 'DevToolsActivePort'), { force: true });
    const startedAt = launchedAt = Date.now();
    const modeArgs = headless ? ['--headless=new'] : (windowSize ? [`--window-size=${windowSize}`] : []);
    proc = spawnFn(edge, [...modeArgs, '--remote-debugging-port=0', `--user-data-dir=${tmp}`, '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--disable-background-mode', ...extraArgs, appUrl ? `--app=${appUrl}` : 'about:blank'], { windowsHide: headless, stdio: 'ignore' });
    proc.on('error', e => { proc.spawnError = e; });
    const launcherRegId = proc.pid ? lifecycle.register({ pid: proc.pid, child: proc, kind: 'edge', purpose, owner, userDataDir: regDir, maxLifeMs, startedAt }) : '';
    regId = launcherRegId;
    release.launching?.(regId);
    // Edge 自己退出就立刻注销：之后这个 PID 被别的进程复用，也不会再按它去结束（审查 #1）。只注销启动进程那条，改认的浏览器进程不受影响。
    proc.once('exit', () => { if (launcherRegId) lifecycle.unregister(launcherRegId, '进程已退出'); });
    const launcher = {};
    const port = await readPort(tmp, proc, startWaitMs, launcher, async () => { const l = await findByDir(tmp); return l === null ? true : l.length > 0; }, preparing.signal);
    if (!launcher.exitedAt && proc.exitCode !== null) { launcher.exitedAt = Date.now(); launcher.code = proc.exitCode; }
    if (!port) {
      if (proc.spawnError) throw new Error(require('../core/browser-elevation').isElevationError(proc.spawnError)
        ? '无头 Edge 启动失败：Edge 被设了兼容性选项（例如「以管理员身份运行」），HUB-H 打不开它（右上角 w3 登录面板里可一键取消）'
        : `无头 Edge 启动失败（${proc.spawnError.code || proc.spawnError.message}）`);
      throw new Error(launcher.exitedAt ? `无头 Edge 没有启动（启动进程 ${((launcher.exitedAt - startedAt) / 1000).toFixed(1)} 秒后退出，退出码 ${launcher.code}${launcher.nobody ? '，没有进程接手' : ''}）` : '无头 Edge 没有启动');
    }
    // 认准真正跑浏览器的进程：启动进程已退出或很快会退出时，名额、超时强收、Hub 退出收尾都要落在它身上，否则就是一个没人管的 Edge。
    const real = await findBrowserPid(port);
    if (real && real !== proc.pid) {
      if (!isAlive(real)) throw new Error('无头 Edge 没有启动（浏览器进程已退出）');
      browserPid = real;
      if (launcherAlive() && release.hold) {
        auxiliary = launcherRegId;
        release.hold(auxiliary);
      } else if (launcherRegId && lifecycle.unregister) lifecycle.unregister(launcherRegId, '改认浏览器进程');
      regId = lifecycle.register({ pid: real, kind: 'edge', purpose, owner, userDataDir: regDir, maxLifeMs,
        startedAt: Math.min(Date.now(), launcher.exitedAt || startedAt), requestClose: () => requestClose(port) });
      logger.info?.(`[${tag}] 无头 Edge 由启动进程 ${proc.pid} 交给 ${real} 运行，已改按 ${real} 管理`);
    } else if (!real && !launcherAlive()) {
      // 启动进程已退出、又认不出接手的进程号：让浏览器自己关掉，宁可这次失败也不留收不掉的 Edge。
      const shut = await closeViaCdp(port);
      throw new Error(`无头 Edge 没有启动（启动进程已退出，认不出接手的进程${shut ? '，已让它自行关闭' : ''}）`);
    } else browserPid = proc.pid;
    // 交接完成后再把名额绑定到最终进程，启动器提前退出不交还。
    if (release.track && !release.track(regId, () => {
      if (!closed || waitingExit) {
        closed = true;
        if (auxiliary) void lifecycle.reclaimAsync(auxiliary, '启动器收尾');
        void cleanupDirAsync();
      }
    })) throw new Error('浏览器进程已退出');
    if (yielded) throw Object.assign(new Error('后台取数稍后继续'), { code: 'EDGE_YIELDED' });
    livePort = port;
    return { proc, port, tmp, close, closeSync, get yielded() { return yielded; }, beforeYield: fn => { snapshot = fn; }, get pid() { return browserPid; }, get closed() { return closed || !regId || !procAlive(); } };
  } catch (error) {
    // 启动进程已退出、又没认准接手的浏览器进程时，按 PID 的回收落不到它身上：交还名额之前先把本次专用目录下可能还在跑的 Edge 收掉。
    if (proc && !launcherAlive() && !(browserPid && browserPid !== proc.pid)) await sweepLeftover();
    if (regId && procAlive()) release.track?.(regId, () => { void cleanupDirAsync(); });
    await close();
    throw error;
  }
  // 接手未完成时，先请浏览器自行关闭，再核对这次临时目录内的进程。
  async function sweepLeftover() {
    try {
      let port = 0;
      try { port = Number(fs.readFileSync(path.join(tmp, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]) || 0; } catch { /* 没写端口 */ }
      if (port > 0 && await closeViaCdp(port)) { for (let i = 0; i < 5; i += 1) { const l = await findByDir(tmp); if (l && !l.length) return; await delay(300); } }
      const left = await findByDir(tmp);
      if (!left || !left.length) return;
      // 仅接管这次启动之后、本次独立目录的进程。登记后在回收层再次核对创建时间。
      const pids = new Set(left.map(x => x.pid));
      const ids = [];
      for (const row of left.filter(x => !pids.has(x.ppid))) {
        if (persistent || !row.processStart || row.processStart < launchedAt) continue;
        const id = lifecycle.register({ ...row, startedAt: row.processStart, kind: 'edge', purpose, owner, maxLifeMs: 10000 });
        release.hold?.(id);
        ids.push(id);
      }
      for (const id of ids) await lifecycle.reclaimAsync(id, '启动交接失败');
    } catch (e) { logger.warn?.(`[${tag}] 无头 Edge 残留收尾出错`, e.message); }
  }
}

// 连上一个页面的调试协议：带打开超时；send 每个请求都有上限，连接断了在等的请求立刻收尾。
async function connectCdp(wsUrl, { openMs = 10000, sendMs = 15000, onEvent = null } = {}) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => { try { ws.close(); } catch { /* 已关 */ } reject(new Error('连接无头 Edge 超时')); }, openMs);
    ws.onopen = () => { clearTimeout(t); resolve(); };
    ws.onerror = () => { clearTimeout(t); reject(new Error('连接无头 Edge 失败')); };
  });
  let id = 0, closed = false;
  const pending = new Map();
  ws.onclose = () => { closed = true; for (const r of pending.values()) r({ closed: true }); pending.clear(); };
  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && pending.has(m.id)) { const r = pending.get(m.id); pending.delete(m.id); r(m); return; }
    if (onEvent) { try { onEvent(m); } catch { /* 事件处理出错不影响连接 */ } }
  };
  // sessionId：浏览器级连接上按「扁平会话」给某个标签页发命令（w3 登录中心用）；不传时与以前一样。
  function send(method, params = {}, ms = sendMs, sessionId = '') {
    if (closed) return Promise.resolve({ closed: true });
    id += 1; const n = id;
    return new Promise(resolve => {
      const t = setTimeout(() => { pending.delete(n); resolve({ timeout: true }); }, ms);
      pending.set(n, m => { clearTimeout(t); resolve(m); });
      try { ws.send(JSON.stringify(sessionId ? { id: n, method, params, sessionId } : { id: n, method, params })); } catch { clearTimeout(t); pending.delete(n); resolve({ closed: true }); }
    });
  }
  return { ws, send, get closed() { return closed; }, close() { try { ws.close(); } catch { /* 已关 */ } } };
}

// 需要过公司统一登录页（并靠 xGate 免密）的调用方自己传进 extraArgs（2026-12-09）：登录页向本机 18080 要免密票据，
// 新版 Edge 把登录站当公网时会拦下（LocalNetworkAccessPermissionDenied，无头时没人点允许）。登录中心 2026-12-08 起已带同一参数。
// 不放进默认参数：其余调用方（下载、打包检查等）不走登录页，启动参数保持不变。
const LOGIN_PAGE_ARGS = Object.freeze(['--disable-features=LocalNetworkAccessChecks']);

module.exports = { LOGIN_PAGE_ARGS, launchHeadlessEdge, connectCdp, findEdge, registryEdgePath, forgetEdgeMiss, _resetEdgeRegCache: () => { regCache = null; }, markOwner, browserPidOf, findByUserDataDir, OWNER_FILE };
