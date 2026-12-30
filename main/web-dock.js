'use strict';
// AI 网页的「真浏览器停靠」（2026-11-27 起，2026-12-07 安全加固）：
// 用系统默认 Chromium 系浏览器（Chrome、Edge 等；默认浏览器非 Chromium 时回退 Edge → Chrome）以独立资料目录打开网站应用窗口，
// 把该窗口设为 Hub 窗口拥有的窗口，对齐 Hub 预留的网页槽位，并用窗口区域裁掉浏览器自身的标题栏和边框。
// 同一身份共用一份浏览器资料目录：谷歌账号登录一次（如在 ChatGPT 登录），Gemini 等其他站点自动共享同一谷歌登录态。
// 安全原则（P1-4）：平时正常停靠浏览时绝不开 --remote-debugging-port，杜绝本机其他进程读取浏览器 Cookie；
// 仅在圆桌群聊临时接入停靠成员网页时按需开启 127.0.0.1 临时端口，未展示的窗口用完即清理，用户打开过的资料目录须先确认连续隐藏且全部空闲。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { Cdp, freePort } = require('./web-google-login');

const SOURCE = path.join(__dirname, '..', 'tools', 'web-dock', 'WebDockHelper.cs');
const DOCK_PORT_FILE = 'HubDockPort';
const TARGET_WAIT_MS = 10000;
const CHROMIUM = Object.freeze({
  'chrome.exe': ['chrome', 'Chrome'], 'msedge.exe': ['edge', 'Edge'], 'brave.exe': ['brave', 'Brave'],
  'vivaldi.exe': ['vivaldi', 'Vivaldi'], 'chromium.exe': ['chromium', 'Chromium'],
});
const NAMES = Object.freeze(Object.fromEntries(Object.values(CHROMIUM)));

function isFile(p) { try { return !!p && fs.statSync(p).isFile(); } catch { return false; } }
function knownPath(key, env = process.env) {
  const pf = env.PROGRAMFILES || 'C:\\Program Files', pf86 = env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', local = env.LOCALAPPDATA || '';
  const list = key === 'edge'
    ? [path.join(pf86, 'Microsoft/Edge/Application/msedge.exe'), path.join(pf, 'Microsoft/Edge/Application/msedge.exe')]
    : key === 'chrome'
      ? [path.join(pf, 'Google/Chrome/Application/chrome.exe'), path.join(pf86, 'Google/Chrome/Application/chrome.exe'), path.join(local, 'Google/Chrome/Application/chrome.exe')]
      : [];
  return list.find(isFile) || '';
}
function describeBrowser(exe) {
  const k = CHROMIUM[path.basename(String(exe || '')).toLowerCase()];
  return k && isFile(exe) ? { key: k[0], name: k[1], exe } : null;
}
function cscPath(env = process.env) {
  const win = env.WINDIR || env.SystemRoot || 'C:\\Windows';
  return [path.join(win, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), path.join(win, 'Microsoft.NET/Framework/v4.0.30319/csc.exe')].find(isFile) || '';
}
function hwndOf(win) {
  const b = win.getNativeWindowHandle();
  return b.length >= 8 ? b.readBigUInt64LE(0).toString() : String(b.readUInt32LE(0));
}
function originOf(url) {
  try { return new URL(url).origin; } catch { return ''; }
}

const INTERMEDIATE_AUTH_PATH_RE = /(^|\/)(sign_?in|log_?in|oauth\d*|auth(?:orize|[-_]callback)?|sso)(?:\/|$|\?)/i;
function isIntermediateAuthUrl(u) {
  try { return INTERMEDIATE_AUTH_PATH_RE.test(new URL(u).pathname); } catch { return false; }
}

// 解析 Chromium SNSS 会话指令流：
// - Session_* (SessionService)：UpdateTabNavigation = 6, SetSelectedNavigationIndex = 7
// - Tabs_* (TabRestoreService，关窗时最新刷盘)：UpdateTabNavigation = 1, SetSelectedNavigationIndex = 2
// 两者 Pickle 头部均为 [uint32 pickleLen][int32 tabId][int32 navIndex][uint32 urlLen][virtual_url...]，
// 直接取 virtual_url 即可避开同一记录末尾的 original_request_url（如 302 登录跳转前的 /auth-callback）。
function parseSnssLatestOriginUrl(buf, siteOrigin, { isTabs = false } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 12 || !siteOrigin) return '';
  if (buf.subarray(0, 4).toString('ascii') !== 'SNSS') return '';
  const navCmd = isTabs ? 1 : 6;
  const selCmd = isTabs ? 2 : 7;
  const tabs = new Map();
  let seq = 0;
  let offset = 8;
  while (offset + 3 <= buf.length) {
    const recSize = buf.readUInt16LE(offset);
    if (recSize === 0 || offset + 2 + recSize > buf.length) break;
    const cmdId = buf[offset + 2];
    const p = offset + 3;
    if (cmdId === navCmd && recSize >= 17 && p + 16 <= buf.length) {
      const tabId = buf.readInt32LE(p + 4);
      const navIdx = buf.readInt32LE(p + 8);
      const urlLen = buf.readUInt32LE(p + 12);
      if (urlLen > 0 && urlLen <= 4096 && p + 16 + urlLen <= offset + 2 + recSize) {
        const rawUrl = buf.subarray(p + 16, p + 16 + urlLen).toString('utf8');
        try {
          const u = new URL(rawUrl);
          if (u.origin === siteOrigin && !isIntermediateAuthUrl(u.href)) {
            if (!tabs.has(tabId)) tabs.set(tabId, { navs: new Map(), selected: -1, lastIndex: -1, touchedAt: 0 });
            const t = tabs.get(tabId);
            t.navs.set(navIdx, u.href);
            t.lastIndex = navIdx;
            t.selected = navIdx;
            t.touchedAt = ++seq;
          }
        } catch {}
      }
    } else if (cmdId === selCmd && recSize >= 13 && p + 12 <= buf.length) {
      const tabId = buf.readInt32LE(p + 4);
      const selIdx = buf.readInt32LE(p + 8);
      const t = tabs.get(tabId);
      if (t) {
        t.selected = selIdx;
        if (t.navs.has(selIdx)) t.touchedAt = ++seq;
      }
    }
    offset += 2 + recSize;
  }
  let bestUrl = '', bestSeq = -1;
  for (const t of tabs.values()) {
    const chosen = (t.selected >= 0 && t.navs.get(t.selected)) || t.navs.get(t.lastIndex) || '';
    if (chosen && t.touchedAt > bestSeq) {
      bestSeq = t.touchedAt;
      bestUrl = chosen;
    }
  }
  return bestUrl;
}

// 兜底：从任意二进制缓冲提取同源非登录中间态 URL
function extractLatestOriginUrlFromBuffer(buf, siteOrigin, opts = {}) {
  if (!Buffer.isBuffer(buf) || !siteOrigin) return '';
  const snssHit = parseSnssLatestOriginUrl(buf, siteOrigin, opts);
  if (snssHit) return snssHit;
  const needle = Buffer.from(siteOrigin, 'utf8');
  let latest = '';
  for (let pos = buf.indexOf(needle); pos >= 0; pos = buf.indexOf(needle, pos + 1)) {
    let candidate = '';
    if (pos >= 4) {
      const len = buf.readUInt32LE(pos - 4);
      if (len >= needle.length && len <= 2048 && pos + len <= buf.length) {
        const sliced = buf.subarray(pos, pos + len).toString('utf8');
        if (!/[\x00-\x20"'<>\\]/.test(sliced)) candidate = sliced;
      }
    }
    if (!candidate) {
      let end = pos;
      const limit = Math.min(buf.length, pos + 1024);
      while (end < limit && buf[end] >= 0x21 && buf[end] <= 0x7e && ![0x22, 0x27, 0x3c, 0x3e, 0x5c].includes(buf[end])) end++;
      candidate = buf.subarray(pos, end).toString('utf8');
    }
    try {
      const u = new URL(candidate);
      if (u.origin === siteOrigin && !isIntermediateAuthUrl(u.href)) latest = u.href;
    } catch {}
  }
  return latest;
}

// 独立窗口（--app）的会话记在 Apps_* 里：每个窗口一个标签页，编号按打开先后递增，关掉后记录还在。
// 实测 Chrome 159 / Edge 147：浏览器开着时这个文件被独占、读不到，退出后才是完整的（2026-12-24）。
// 返回按打开先后排好的 [{ first: 打开时的网址, last: 最后停在的本站网址 }]。
function parseAppTabs(buf, siteOrigins) {
  if (!Buffer.isBuffer(buf) || buf.length < 12 || buf.subarray(0, 4).toString('ascii') !== 'SNSS') return [];
  const tabs = new Map();
  const tabOf = id => { if (!tabs.has(id)) tabs.set(id, { navs: new Map(), selected: -1 }); return tabs.get(id); };
  for (let offset = 8; offset + 3 <= buf.length;) {
    const recSize = buf.readUInt16LE(offset), end = offset + 2 + recSize, p = offset + 3;
    if (recSize === 0 || end > buf.length) break;
    if (buf[offset + 2] === 6 && recSize >= 17) {
      const urlLen = buf.readUInt32LE(p + 12);
      if (urlLen <= 4096 && p + 16 + urlLen <= end) tabOf(buf.readInt32LE(p + 4)).navs.set(buf.readInt32LE(p + 8), buf.subarray(p + 16, p + 16 + urlLen).toString('utf8'));
    } else if (buf[offset + 2] === 7 && recSize === 9) tabOf(buf.readInt32LE(p)).selected = buf.readInt32LE(p + 4);
    else if (buf[offset + 2] === 7 && recSize >= 13) tabOf(buf.readInt32LE(p + 4)).selected = buf.readInt32LE(p + 8);
    offset = end;
  }
  return [...tabs].filter(([, t]) => t.navs.size).sort((a, b) => a[0] - b[0]).map(([, t]) => {
    const index = [...t.navs.keys()].sort((a, b) => a - b), at = t.selected >= 0 ? t.selected : index.at(-1);
    const usable = u => siteOrigins.includes(originOf(u)) && !isIntermediateAuthUrl(u);
    const last = index.filter(i => i <= at && usable(t.navs.get(i))).at(-1);
    return { first: index[0] === 0 ? t.navs.get(0) : '', last: last === undefined ? '' : t.navs.get(last) };
  });
}
const pageKey = u => { try { const x = new URL(u); return x.origin + x.pathname; } catch { return ''; } };
// 这一次浏览器里先后开过的窗口（opened，按打开先后）各自最后停在哪。认不准的不给，调用方保留原来记的。
function matchAppTabs(opened, tabs, complete = true) {
  const hit = new Array(opened.length).fill('');
  const fits = (o, t) => !!t.last && originOf(t.last) === o.siteOrigin && !!t.first && pageKey(t.first) === pageKey(o.url);
  if (complete && opened.length === tabs.length) opened.forEach((o, i) => { if (fits(o, tabs[i])) hit[i] = tabs[i].last; });
  // 数目对不上（弹过小窗、记录被浏览器精简过），或这一轮不是从头记的：打开时的网址独一无二才认。
  else opened.forEach((o, i) => {
    const same = tabs.filter(t => t.first && pageKey(t.first) === pageKey(o.url));
    if (same.length === 1 && fits(o, same[0]) && opened.filter(x => pageKey(x.url) === pageKey(o.url)).length === 1) hit[i] = same[0].last;
  });
  return hit;
}
function readAppTabs(profileDir, siteOrigins, since) {
  const dir = path.join(profileDir, 'Default', 'Sessions');
  const files = fs.readdirSync(dir).filter(n => /^Apps_/i.test(n)).map(n => ({ full: path.join(dir, n), st: fs.statSync(path.join(dir, n)) }))
    .filter(f => f.st.mtimeMs >= since && f.st.size <= 4 * 1024 * 1024).sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
  return files.length ? parseAppTabs(fs.readFileSync(files[0].full), siteOrigins) : [];
}

function readLatestProfileUrl(profileDir, siteOrigin, since = 0) {
  if (!profileDir || !siteOrigin) return '';
  const sessionsDir = path.join(profileDir, 'Default', 'Sessions');
  try {
    const files = fs.readdirSync(sessionsDir)
      .filter(name => /^(?:Session|Tabs)_/i.test(name))
      .map(name => {
        const full = path.join(sessionsDir, name);
        let mtimeMs = 0, size = 0;
        try {
          const st = fs.statSync(full);
          mtimeMs = st.mtimeMs;
          size = st.size;
        } catch {}
        return { name, full, mtimeMs, size, isTabs: /^Tabs_/i.test(name) };
      })
      .filter(f => f.size > 0 && f.size <= 4 * 1024 * 1024 && f.mtimeMs >= since)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const f of files.slice(0, 3)) {
      const buf = fs.readFileSync(f.full);
      const hit = extractLatestOriginUrlFromBuffer(buf, siteOrigin, { isTabs: f.isTabs });
      if (hit) return hit;
    }
  } catch {}
  return '';
}

function toCdpCookieParam(c) {
  if (!c || !c.name || typeof c.value !== 'string') return null;
  const domain = String(c.domain || '').trim();
  if (!domain) return null;
  const cleanHost = domain.replace(/^\./, '');
  const secure = c.secure !== false;
  const param = {
    name: String(c.name),
    value: c.value,
    domain,
    path: c.path || '/',
    secure,
    httpOnly: !!c.httpOnly,
    url: `${secure ? 'https' : 'http'}://${cleanHost}${c.path || '/'}`,
  };
  const exp = Number(c.expirationDate);
  if (Number.isFinite(exp) && exp > 0 && !c.session) param.expires = exp;
  const ss = String(c.sameSite || '').toLowerCase();
  if (ss === 'no_restriction' || ss === 'none') param.sameSite = 'None';
  else if (ss === 'strict') param.sameSite = 'Strict';
  else if (ss === 'lax') param.sameSite = 'Lax';
  return param;
}

function createWebDock({ dataDir, getWindow, logger = console, env = process.env, getLaunchArgs = () => [], onClosed = () => {}, onTitle = () => {}, onUrl = () => {}, onLoaded = () => {}, isMember = () => true, isLoginPage = () => false, canReleasePage = () => false, now = Date.now, spawnImpl = spawn }) {
  const root = path.join(dataDir, 'web-dock');
  const profileRoot = env.HUB_WEB_DOCK_PROFILE_ROOT ? path.resolve(env.HUB_WEB_DOCK_PROFILE_ROOT) : path.join(root, 'profiles');
  const logFile = path.join(root, 'dock-log.jsonl');
  const docks = new Map();            // id → { hwnd, pid, browser, profile, identity, siteOrigin, shown, popped, title, url, debugPort }
  const browserPids = new Map();      // profile → pid
  const runs = new Map();             // profile → { since, partial, opened: [{ id, url, siteOrigin }] }，浏览器这一轮开过的窗口
  const profilePorts = new Map();     // profile → port (only non-zero during active Roundtable lease!)
  const activePlacements = new Map(); // id → { id, css, zoom }
  const cdpClients = new Map();       // profile → Promise<Cdp>
  const cdpHandles = new Map();       // id → { targetId }
  const cdpLeases = new Map();        // profile → active lease count
  const cdpReleaseTimers = new Map(); // profile → timeout
  const hiddenGrace = 10 * 60000;
  const hiddenSince = new Map(); // absent = never shown, Infinity = visible
  const pending = new Map();
  const latestTitle = new Map();
  const closedEarly = new Map();
  let orphans = [];
  let lastAutoRestart = 0;
  const launching = new Set();
  const closing = new Map();
  function remember(hwnd, pid) {
    if (!hwnd) return;
    const t = now();
    for (const [h, c] of closing) if (t - c.at > 600000) closing.delete(h);
    closing.set(hwnd, { hwnd, pid, at: t });
  }
  let helper = null, starting = null, rid = 0, chain = Promise.resolve(), browser = null, boundWin = null, disposed = false;

  function log(event, detail = {}) {
    try {
      fs.mkdirSync(root, { recursive: true });
      try { if (fs.statSync(logFile).size > 2 * 1024 * 1024) fs.renameSync(logFile, logFile + '.old'); } catch {}
      fs.appendFileSync(logFile, JSON.stringify({ t: new Date(now()).toISOString(), event, ...detail }) + '\n', 'utf8');
    } catch {}
  }

  function run(file, args) {
    return new Promise((resolve, reject) => execFile(file, args, { windowsHide: true, timeout: 60000 },
      (e, stdout, stderr) => (e ? reject(Object.assign(e, { stdout, stderr })) : resolve({ stdout, stderr }))));
  }

  let building = null;
  function helperExe() {
    if (!building) building = buildHelperExe().finally(() => { building = null; });
    return building;
  }
  async function buildHelperExe() {
    const srcText = fs.readFileSync(SOURCE, 'utf8');
    const hash = crypto.createHash('sha256').update(Buffer.from(srcText, 'utf8')).digest('hex').slice(0, 12);
    const binDir = path.join(root, 'bin');
    const exe = path.join(binDir, `WebDockHelper-${hash}.exe`);
    if (isFile(exe)) return exe;
    const csc = cscPath(env);
    if (!csc) throw new Error('这台电脑上没找到系统自带的 .NET 编译器（csc.exe），真浏览器停靠用不了');
    fs.mkdirSync(binDir, { recursive: true });
    const srcOnDisk = path.join(binDir, `WebDockHelper-${hash}.cs`);
    if (!isFile(srcOnDisk)) fs.writeFileSync(srcOnDisk, srcText, 'utf8');
    const tmp = `${exe}.${process.pid}.tmp.exe`;
    const t0 = now();
    try { await run(csc, ['-nologo', '-optimize+', '-target:exe', '-out:' + tmp, '-r:System.Web.Extensions.dll', '-r:System.Drawing.dll', srcOnDisk]); }
    catch (e) { throw new Error('停靠助手编译失败：' + String(e.stdout || e.message).replace(/\s+/g, ' ').slice(0, 300)); }
    try { fs.renameSync(tmp, exe); } catch (e) { if (!isFile(exe)) throw e; try { fs.unlinkSync(tmp); } catch {} }
    log('helper-built', { ms: now() - t0, exe: path.basename(exe) });
    return exe;
  }

  function startHelper() {
    if (helper) return Promise.resolve(helper);
    if (starting) return starting;
    starting = (async () => {
      const exe = await helperExe();
      if (disposed) throw new Error('Hub 正在关闭');
      const child = spawnImpl(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        buf += chunk;
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line) onLine(line);
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', d => log('helper-stderr', { text: String(d).slice(0, 400) }));
      child.stdin.on('error', () => {});
      child.once('error', e => log('helper-error', { error: e.message }));
      child.once('exit', code => {
        if (helper === child) helper = null;
        for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('停靠助手退出了')); }
        pending.clear();
        log('helper-exit', { code });
        if (disposed) return;
        for (const [id, d] of [...docks]) {
          orphans.push({ hwnd: d.hwnd, pid: d.pid });
          docks.delete(id);
          activePlacements.delete(id);
          cdpHandles.delete(id);
          onClosed(id, { reason: 'helper' });
        }
        for (const c of closing.values()) orphans.push({ hwnd: c.hwnd, pid: c.pid });
        closing.clear();
        browserPids.clear();
        if (orphans.length && now() - lastAutoRestart > 30000) {
          lastAutoRestart = now();
          setTimeout(() => { if (!disposed) startHelper().catch(e => log('helper-error', { error: e.message })); }, 300);
        }
      });
      helper = child;
      await send('hello', {}, 8000);
      if (disposed) { try { child.stdin.end(); } catch {} throw new Error('Hub 正在关闭'); }
      for (const o of orphans.splice(0)) fire('close', { hwnd: o.hwnd, pid: o.pid });
      return child;
    })();
    starting.then(() => { starting = null; }, () => { starting = null; });
    return starting;
  }

  function send(cmd, payload = {}, timeoutMs = 10000) {
    if (!helper) return Promise.reject(new Error('停靠助手没在运行'));
    const id = ++rid;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`停靠助手 ${Math.round(timeoutMs / 1000)} 秒没有回应（${cmd}）`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { helper.stdin.write(JSON.stringify({ rid: id, cmd, ...payload }) + '\n'); }
      catch (e) { clearTimeout(timer); pending.delete(id); reject(e); }
    });
  }
  async function call(cmd, payload, timeoutMs) { await startHelper(); return send(cmd, payload, timeoutMs); }
  function fire(cmd, payload) { if (helper) send(cmd, payload, 5000).catch(e => log('helper-error', { cmd, error: e.message })); }
  function discard(hwnd, pid) {
    if (!hwnd) return;
    remember(hwnd, pid);
    if (helper) { fire('close', { hwnd, pid }); return; }
    orphans.push({ hwnd, pid });
    if (!disposed) startHelper().catch(e => log('helper-error', { error: e.message }));
  }

  // 每次浏览器从启动到退出算一轮，记下这一轮先后开过哪些窗口。只在浏览器退出后读它留下的会话文件，
  // 逐个窗口对号入座：开着时读到的只会是上一轮的旧文件，按「最近一个」取又分不清同一家的两个窗口（2026-12-24，追问发进别的对话）。
  function settleRun(profile, goingHome = '') {
    const run = runs.get(profile), found = new Map();
    if (!run || fs.existsSync(path.join(profile, 'lockfile'))) return found;
    runs.delete(profile);
    let urls = [];
    try { urls = matchAppTabs(run.opened, readAppTabs(profile, [...new Set(run.opened.map(o => o.siteOrigin))], run.since), !run.partial); } catch { /* 没有会话文件 */ }
    // 只开过一个窗口就不会认错人：老版本浏览器没有 Apps_ 文件时，照旧从别的会话文件里取。
    if (!urls.some(Boolean) && run.opened.length === 1 && !run.partial) urls = [readLatestProfileUrl(profile, run.opened[0].siteOrigin, run.since)];
    run.opened.forEach((o, i) => { found.set(o.id, urls[i] || ''); });   // 同一会话开过几次，以最后一次为准
    for (const [id, url] of found) {
      if (!url) found.delete(id);
      else if (!docks.has(id) && id !== goingHome) onUrl(id, url);
    }
    log('run-settled', { profile: path.basename(profile), windows: run.opened.length, matched: found.size });
    return found;
  }
  // 这份资料的窗口全关了：等浏览器退干净就去读；还有窗口开着、或又开了新的，就留到下一次。
  // 认准是哪一轮：等的时候可能已经重新打开、开始了新的一轮，那一轮不归这里管。
  function settleSoon(profile, run = runs.get(profile), tries = 40) {
    if (disposed || !run || runs.get(profile) !== run || [...docks.values()].some(d => d.profile === profile)) return;
    if (!fs.existsSync(path.join(profile, 'lockfile'))) { settleRun(profile); return; }
    if (tries > 0) setTimeout(() => {
      // 重开若正在等同一把锁，先让它取走上一轮的对话地址。否则后台收尾会先读完并删掉记录。
      // 轮到后台时仍由上面的 run 身份检查隔开新旧窗口。
      void chain.then(() => settleSoon(profile, run, tries - 1));
    }, 250).unref?.();
  }

  function onLine(line) {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.event) { onEvent(m); return; }
    const p = pending.get(m.rid);
    if (!p) return;
    pending.delete(m.rid);
    clearTimeout(p.timer);
    if (m.ok === false) p.reject(new Error(m.error || '停靠助手报错')); else p.resolve(m);
  }
  function onEvent(m) {
    const d = m.key && docks.get(m.key);
    if (m.event === 'closed') {
      if (!d || (m.hwnd && m.hwnd !== d.hwnd)) {
        if (m.hwnd) {
          const t = now();
          for (const [h, e] of closedEarly) if (t - e.at > 60000) closedEarly.delete(h);
          closedEarly.set(m.hwnd, { at: t, m });
        }
        return;
      }
      closeRegistration(m.key, m);
    } else if (m.event === 'title') {
      latestTitle.set(m.key, m.title || '');
      if (d) d.title = m.title || '';
      onTitle(m.key, m.title || '');
    } else if (m.event === 'realigned') log('realigned', { id: m.key, off: m.off, frame: m.frame, frameBefore: m.frameBefore });
  }

  function clearPortFiles(profile) {
    for (const f of [DOCK_PORT_FILE, 'DevToolsActivePort']) {
      try { fs.unlinkSync(path.join(profile, f)); } catch {}
    }
  }

  function closeRegistration(id, m = {}) {
    const d = docks.get(id);
    if (!d) return;
    docks.delete(id);
    settleSoon(d.profile);
    noteHidden(d.profile);
    activePlacements.delete(id);
    cdpHandles.delete(id);
    if (m.pidAlive === false && browserPids.get(d.profile) === d.pid) {
      browserPids.delete(d.profile);
      profilePorts.delete(d.profile);
      cdpClients.delete(d.profile);
      clearPortFiles(d.profile);
    }
    log('closed', { id, browserAlive: m.pidAlive, exitCode: m.exitCode, early: !!m.early });
    onClosed(id, { reason: m.crashed ? 'browser' : 'window' });
  }

  async function resolveBrowser(prefKey = '', prefExe = '') {
    if (prefKey && browser && browser.key === prefKey) return browser;
    const same = describeBrowser(prefExe);
    if (same && (!prefKey || same.key === prefKey)) return same;
    if (prefKey && (prefKey === 'chrome' || prefKey === 'edge')) { const exe = knownPath(prefKey, env); if (exe) return { key: prefKey, name: NAMES[prefKey], exe }; }
    if (browser) return browser;
    const forced = String(env.HUB_WEB_DOCK_BROWSER || '').trim();
    let found = null, reason = '';
    if (forced) { found = describeBrowser(/[\\/]/.test(forced) ? forced : knownPath(forced, env)); reason = found ? '按设置指定' : '指定的浏览器没找到：' + forced; }
    if (!found) {
      try {
        const r = await call('defaultBrowser', {}, 8000);
        found = describeBrowser(r.exe);
        reason = found ? '系统默认浏览器' : `系统默认浏览器（${path.basename(String(r.exe || '')) || '未知'}）不是 Chrome、Edge 一类，改用 Edge`;
      } catch (e) { reason = '读不到系统默认浏览器：' + e.message; }
    }
    if (!found) {
      const edge = knownPath('edge', env), chrome = knownPath('chrome', env);
      found = edge ? { key: 'edge', name: 'Edge', exe: edge } : chrome ? { key: 'chrome', name: 'Chrome', exe: chrome } : null;
    }
    if (!found) throw new Error('没找到 Chrome 或 Edge，真浏览器打不开网页');
    browser = { ...found, reason };
    log('browser', { key: browser.key, exe: browser.exe, reason });
    return browser;
  }

  function launchBounds(win, css, zoom, background = false) {
    if (background) return ['--window-position=-16000,0', '--window-size=1120,780'];
    try {
      const cb = win.getContentBounds(), z = zoom || 1;
      const r = css || { x: 0, y: 0, width: cb.width / z, height: cb.height / z };
      const x = Math.round(cb.x + r.x * z) - 6, y = Math.round(cb.y + r.y * z) - 29;
      const w = Math.round(r.width * z) + 12, h = Math.round(r.height * z) + 34;
      return ['--window-position=' + x + ',' + y, '--window-size=' + Math.max(240, w) + ',' + Math.max(200, h)];
    } catch { return []; }
  }

  async function allocateTemporaryDebugPort(profile, hasRunningProcess) {
    if (env.HUB_WEB_DOCK_CDP === '0') return 0;
    const cached = profilePorts.get(profile);
    if (cached && hasRunningProcess) return cached;
    try {
      const port = await freePort();
      profilePorts.set(profile, port);
      fs.writeFileSync(path.join(profile, DOCK_PORT_FILE), String(port) + '\n', 'utf8');
      return port;
    } catch { return 0; }
  }

  // 首次停靠时一次性将旧内嵌分区的 Cookie 导入真浏览器资料目录（短生命周期无头进程写完即关，不留调试端口）
  async function importCookiesToProfile({ identity = 'main', cookies = [], browserKey = '', browserExe = '' } = {}) {
    const valid = (cookies || []).map(toCdpCookieParam).filter(Boolean);
    const b = await resolveBrowser(browserKey, browserExe);
    const profile = path.join(profileRoot, `${b.key}-${identity}`);
    fs.mkdirSync(profile, { recursive: true });
    if (!valid.length) return { imported: 0, profileKey: `${b.key}-${identity}` };
    const hasRunning = [...docks.values()].some(d => d.profile === profile) || fs.existsSync(path.join(profile, 'lockfile'));
    if (hasRunning) return { imported: 0, profileKey: `${b.key}-${identity}`, busy: true };

    const port = await freePort();
    const args = ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--user-data-dir=' + profile, '--remote-debugging-port=' + port, '--remote-debugging-address=127.0.0.1', 'about:blank'];
    const child = spawnImpl(b.exe, args, { detached: false, stdio: 'ignore', windowsHide: true });
    let cdp = null, imported = 0;
    try {
      let wsUrl = '';
      const t0 = Date.now();
      while (Date.now() - t0 < 10000) {
        if (child.exitCode !== null && child.exitCode !== undefined) break;
        const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
        if (r?.ok) {
          const data = await r.json().catch(() => null);
          if (data?.webSocketDebuggerUrl) {
            wsUrl = `ws://127.0.0.1:${port}${new URL(data.webSocketDebuggerUrl).pathname}`;
            break;
          }
        }
        await new Promise(res => setTimeout(res, 150));
      }
      if (wsUrl) {
        cdp = await Cdp.connect(wsUrl);
        await cdp.send('Storage.setCookies', { cookies: valid });
        imported = valid.length;
        await cdp.send('Browser.close').catch(() => {});
      }
    } catch (e) {
      log('cookie-import-warn', { identity, error: e.message });
    } finally {
      cdp?.close();
      try { if (child.exitCode === null || child.exitCode === undefined) child.kill(); } catch {}
      const t1 = Date.now();
      const lockFile = path.join(profile, 'lockfile');
      while (fs.existsSync(lockFile) && Date.now() - t1 < 5000) await new Promise(r => setTimeout(r, 100));
      clearPortFiles(profile);
    }
    log('cookie-imported', { profileKey: `${b.key}-${identity}`, imported });
    return { imported, profileKey: `${b.key}-${identity}` };
  }

  function open(id, opts) {
    const job = chain.then(() => doOpen(id, opts));
    chain = job.catch(() => {});
    return job;
  }
  async function doOpen(id, { identity = 'main', url, siteOrigin = '', browserKey = '', browserExe = '', css = null, zoom = 1, background = false, enableCdp = false, fromHome = false } = {}) {
    if (disposed) throw new Error('Hub 正在关闭');
    const t0 = now();
    const win = getWindow();
    if (!win || win.isDestroyed()) throw new Error('Hub 窗口还没准备好');
    await startHelper();
    if (disposed) throw new Error('Hub 正在关闭');
    const b = await resolveBrowser(browserKey, browserExe);
    if (disposed) throw new Error('Hub 正在关闭');
    const profile = path.join(profileRoot, `${b.key}-${identity}`);
    fs.mkdirSync(profile, { recursive: true });
    const lockFile = path.join(profile, 'lockfile');
    const waitLock = async timeoutMs => {
      const t = now();
      while (fs.existsSync(lockFile) && now() - t < timeoutMs && !disposed) await new Promise(r => setTimeout(r, 100));
      log('wait-profile-lock', { id, released: !fs.existsSync(lockFile), ms: now() - t });
    };
    const waitFor = (pids, exclude, timeoutMs) => send('waitWindow', { pids, exe: b.exe, userDataDir: profile, exclude, timeoutMs, hidden: !!background }, timeoutMs + 10000)
      .catch(e => ({ ok: false, error: e.message }));
    const profileBrowsers = async () => ((await send('profilePids', { exe: b.exe, userDataDir: profile }).catch(() => null))?.pids || []);

    const prev = browserPids.get(profile);
    let hasRunning = [...docks.values()].some(d => d.profile === profile);
    if (!hasRunning && fs.existsSync(lockFile)) {
      const owners = await profileBrowsers();
      const serving = owners.length ? ((await send('windows', { pids: owners }).catch(() => ({ windows: [] }))).windows || []).length > 0 : false;
      if (!serving) await waitLock(20000);
      else hasRunning = true;
    }
    if (!hasRunning) {
      // 刚关掉就重开：上一轮停在哪这时才读得到，别用旧网址打开。
      const last = settleRun(profile, fromHome ? id : '').get(id);
      if (last && !fromHome) url = last;
      runs.set(profile, { since: Date.now(), partial: false, opened: [] });
    } else if (!runs.has(profile)) runs.set(profile, { since: 0, partial: true, opened: [] });

    // 平时绝不开 --remote-debugging-port；仅当打开的是圆桌成员（enableCdp=true）或该 profile 正持有活跃圆桌租约才开启；用完由 scheduleProfileRelease 关掉
    const wantCdp = !!enableCdp || (cdpLeases.get(profile) || 0) > 0;
    let debugPort = 0;
    if (wantCdp && (!hasRunning || profilePorts.has(profile))) {
      debugPort = await allocateTemporaryDebugPort(profile, hasRunning);
    } else if (!hasRunning) {
      profilePorts.delete(profile);
      clearPortFiles(profile);
    }
    const debugArgs = debugPort ? ['--remote-debugging-port=' + debugPort, '--remote-debugging-address=127.0.0.1'] : [];
    const args = [...[].concat(getLaunchArgs() || []), '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
      '--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--hide-crash-restore-bubble',
      '--disk-cache-size=314572800', ...debugArgs,
      ...launchBounds(win, css, zoom, background), '--app=' + url];

    const launchOnce = async timeoutMs => {
      if (disposed) throw new Error('Hub 正在关闭');
      const before = await send('windows', { exe: b.exe, hidden: !!background });
      const exclude = (before.windows || []).map(w => w.hwnd);
      const known = browserPids.get(profile) || 0;
      const child = spawnImpl(b.exe, args, { detached: true, stdio: 'ignore', windowsHide: !!background });
      child.once?.('error', e => log('browser-spawn-error', { error: e.message }));
      const spawnedAt = now();
      let exitCode = null, launcherFailed = null;
      const failed = new Promise(resolve => { launcherFailed = resolve; });
      launching.add(child);
      child.once?.('exit', code => {
        exitCode = code; launching.delete(child);
        log('browser-launcher-exit', { id, code, ms: now() - spawnedAt });
        if (code !== 0 && code !== null) launcherFailed({ ok: false, error: `浏览器启动后退出了（退出码 ${code}）` });
      });
      child.unref?.();
      const pids = [...new Set([child.pid, known].filter(Boolean))];
      const r = await Promise.race([waitFor(pids, exclude, timeoutMs), failed]);
      return { ...r, child, pids, exclude, exited: () => exitCode !== null, code: () => exitCode,
        error: r.ok ? '' : exitCode === 21 ? '浏览器说这份资料还被占用（上一个浏览器还没完全退出），稍等几秒再点重试' : r.error };
    };
    const giveUp = f => {
      if (f?.child && !f.exited()) { try { f.child.kill(); log('browser-launch-abandoned', { id, pid: f.child.pid }); } catch {} }
      if (f?.child) launching.delete(f.child);
      throw new Error(f?.error || '浏览器窗口没有出现');
    };

    if (hasRunning) await bindTarget(profile);   // 上一个窗口刚开时端口可能还没好，趁新窗口出来前补上
    let found = await launchOnce(15000);
    if (!found.ok && (!found.exited() || (found.code() === 0 && (await profileBrowsers()).length > 0))) {
      log('open-wait-more', { id, error: found.error, launcherExit: found.code() });
      const more = await waitFor(found.pids, found.exclude, 20000);
      found = more.ok ? { ...found, ...more, error: '' } : { ...found, error: more.error || found.error };
      if (!found.ok) giveUp(found);
    }
    if (!found.ok) {
      log('open-retry', { id, error: found.error, prev, launcherExit: found.code() });
      await waitLock(15000);
      if (disposed) throw new Error('Hub 正在关闭');
      found = await launchOnce(20000);
      if (!found.ok) giveUp(found);
    }
    launching.delete(found.child);
    const child = found.child;
    browserPids.set(profile, found.pid);
    if (disposed) { discard(found.hwnd, found.pid); throw new Error('Hub 正在关闭'); }
    latestTitle.delete(id);
    let ad;
    try { ad = await send('adopt', { key: id, hwnd: found.hwnd, pid: found.pid, owner: hwndOf(win), tool: true }); }
    catch (e) { discard(found.hwnd, found.pid); throw e; }
    const old = docks.get(id);
    const title = latestTitle.has(id) ? latestTitle.get(id) : (ad.title || found.title || '');
    docks.set(id, {
      hwnd: found.hwnd, pid: found.pid, browser: b, profile, identity,
      siteOrigin: siteOrigin || originOf(url), shown: false, popped: false, title, url, debugPort,
    });
    runs.get(profile)?.opened.push({ id, url, siteOrigin: siteOrigin || originOf(url) });
    cdpHandles.delete(id);
    if (background) {
      fire('place', { key: id, x: -16000, y: 0, w: 1120, h: 780, show: true, nudge: false, activate: false });
    }
    if (old && old.hwnd !== found.hwnd) { remember(old.hwnd, old.pid); fire('close', { hwnd: old.hwnd, pid: old.pid }); }
    const early = closedEarly.get(found.hwnd);
    if (early && (early.m.key !== id || now() - early.at > 60000)) closedEarly.delete(found.hwnd);
    else if (early) { closedEarly.delete(found.hwnd); setImmediate(() => { if (docks.get(id)?.hwnd === found.hwnd) closeRegistration(id, { ...early.m, early: true }); }); }
    activePlacements.delete(id);
    if (debugPort && !cdpLeases.has(profile) && !cdpReleaseTimers.has(profile)) scheduleProfileRelease(profile, 60000);
    bindWindow(win);
    await bindTarget(profile);
    log('open', { id, browser: b.key, identity, ms: now() - t0, windowMs: found.ms, frame: ad.frame, reusedProcess: found.pid !== child.pid, replaced: !!old, background, startedVisible: found.visible, cdp: !!debugPort });
    return { browserKey: b.key, browserName: b.name, browserExe: b.exe, title, foreground: background ? false : !!ad.foreground };
  }

  function place(id, css, { show = true, activate = false, zoom = 1, nudge: force = false } = {}) {
    const d = docks.get(id);
    if (!d || d.popped || d.moving || !css) return false;
    const nudge = force || (show && !d.shown);
    if (show) {
      d.shown = d.seen = true; d.parked = false;
      noteShown(d.profile);
      activePlacements.set(id, { id, css, zoom });
    }
    fire('placeCss', { key: id, cx: css.x, cy: css.y, cw: css.width, ch: css.height, scale: Number(css.dpr) || 0, zoom, show, nudge, activate });
    return true;
  }
  function placeOffscreen(id) {
    const d = docks.get(id);
    if (!d || d.popped || d.moving) return false;
    activePlacements.delete(id);
    d.shown = false;
    noteHidden(d.profile);
    fire('place', { key: id, x: -16000, y: 0, w: 1120, h: 780, show: true, nudge: false, activate: false });
    return true;
  }
  // 弹层要盖在网页上时：窗口原尺寸挪到屏幕外，网页不重排、照常运行，收起弹层再挪回来。
  function park(id, { keepOffscreen = false } = {}) {
    const d = docks.get(id), css = activePlacements.get(id);
    if (d?.parked) return;
    if (!d || !d.shown || d.popped || d.moving || !css) return hide(id, { keepOffscreen, force: true });
    d.shown = false; d.parked = true;
    activePlacements.delete(id);
    fire('placeCss', { key: id, cx: css.css.x - 20000, cy: css.css.y, cw: css.css.width, ch: css.css.height, scale: Number(css.css.dpr) || 0, zoom: css.zoom, show: true, nudge: false, activate: false });
  }
  function hide(id, { keepOffscreen = false, force = false } = {}) {
    const d = docks.get(id);
    activePlacements.delete(id);
    if (!d || d.popped || d.moving) return;
    if (keepOffscreen) { placeOffscreen(id); return; }
    if (!force && !d.shown && !d.parked) return;
    d.shown = false; d.parked = false;
    noteHidden(d.profile);
    fire('hide', { key: id });
  }
  function hideAll(exceptIds = null) {
    const keep = exceptIds instanceof Set ? exceptIds : exceptIds ? new Set([exceptIds]) : new Set();
    for (const id of [...docks.keys()]) if (!keep.has(id)) hide(id);
  }
  function follow({ async = false, nudge = false } = {}) {
    for (const cur of activePlacements.values()) {
      const d = docks.get(cur.id);
      if (!d || !d.shown || d.popped) continue;
      const c = cur.css;
      fire('placeCss', { key: cur.id, cx: c.x, cy: c.y, cw: c.width, ch: c.height, scale: Number(c.dpr) || 0, zoom: cur.zoom, show: nudge, nudge, async });
    }
  }
  function bindWindow(win) {
    if (boundWin === win) return;
    boundWin = win;
    win.on('move', () => follow({ async: true }));
    win.on('resize', () => follow());
    for (const ev of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) win.on(ev, () => follow());
    win.on('restore', () => follow({ nudge: true }));
    win.once('closed', () => { if (boundWin === win) boundWin = null; });
  }

  function activate(id) { if (docks.has(id)) fire('activate', { key: id }); }
  function appCommand(id, command) { if (!docks.has(id)) return false; fire('appCommand', { key: id, command }); return true; }
  async function popOut(id) {
    const d = docks.get(id);
    if (!d || d.popped || d.moving) return false;
    activePlacements.delete(id);
    d.moving = true;
    try { await call('release', { key: id }, 8000); } finally { d.moving = false; }
    d.popped = true; d.shown = d.seen = true; d.parked = false;
    noteShown(d.profile);
    log('pop-out', { id });
    return true;
  }
  async function popIn(id, css, zoom = 1) {
    const d = docks.get(id);
    if (!d || !d.popped || d.moving) return false;
    const win = getWindow();
    if (!win || win.isDestroyed()) throw new Error('Hub 窗口还没准备好');
    d.moving = true;
    try { await call('adopt', { key: id, hwnd: d.hwnd, pid: d.pid, owner: hwndOf(win), tool: true }, 8000); } finally { d.moving = false; }
    d.popped = false; d.shown = false;
    log('pop-in', { id });
    if (css) place(id, css, { show: true, activate: true, zoom });
    else noteHidden(d.profile);
    return true;
  }
  function close(id) {
    const d = docks.get(id);
    activePlacements.delete(id);
    cdpHandles.delete(id);
    if (!d) return;
    docks.delete(id);
    noteHidden(d.profile);
    remember(d.hwnd, d.pid);
    fire('close', { key: id });
    settleSoon(d.profile);
    log('close', { id });
  }
  async function info(id) {
    const d = docks.get(id);
    if (!d) return null;
    const r = await call('info', { key: id }, 5000);
    return { ...r, popped: d.popped, shownByHub: d.shown, browser: d.browser.key, browserName: d.browser.name, debugPort: d.debugPort || 0 };
  }
  function state(id) { const d = docks.get(id); return d ? { popped: d.popped, shown: d.shown, browserName: d.browser.name, debugPort: d.debugPort || 0 } : null; }

  // ── 圆桌群聊按需临时开启调试端口（用完即关，恢复零调试端口） ──
  async function probeDebugPort(port) {
    if (!port) return null;
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (!r || !r.ok) return null;
    return r.json().catch(() => null);
  }

  const keepError = message => Object.assign(new Error(message), { code: 'DOCK_IN_USE', notSent: true });

  // 窗口一打开就把它和自己的网页绑上：没对上号的窗口和网页各剩一个时才绑。
  // 等到提问时再按网址、标题认，同一家都停在首页就分不清了。
  async function bindTarget(profile) {
    const port = profilePorts.get(profile);
    if (!port) return;
    const list = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) }).then(r => (r.ok ? r.json() : [])).catch(() => []);
    const claimed = new Set([...cdpHandles.values()].map(h => h.targetId));
    const pages = (Array.isArray(list) ? list : []).filter(t => t?.type === 'page' && t.id && !claimed.has(t.id));   // 绑不上只是回到按网址、标题认，不能拦住开窗口
    const waiting = [...docks].filter(([id, d]) => d.profile === profile && !cdpHandles.has(id));
    if (pages.length === 1 && waiting.length === 1) cdpHandles.set(waiting[0][0], { targetId: pages[0].id });
  }

  function profileInUse(profile) {
    for (const d of docks.values()) {
      if (d.profile === profile && (d.shown || d.popped || d.moving)) return true;
    }
    return false;
  }

  function noteShown(profile) {
    if (profilePorts.has(profile) || cdpLeases.has(profile)) hiddenSince.set(profile,Infinity);
  }
  function noteHidden(profile) {
    if (!hiddenSince.has(profile) || profileInUse(profile)) return;
    if (![...docks.values()].some(d=>d.profile === profile)) hiddenSince.delete(profile);
    else if (hiddenSince.get(profile) === Infinity) hiddenSince.set(profile,now());
    else return; // repeated hide/offscreen notifications do not restart the clock
    if (cdpReleaseTimers.has(profile)) scheduleProfileRelease(profile, Math.max(300,releaseDue(profile)-now()));
  }

  // 隐藏后留 10 分钟是给圆桌接着用的；没有圆桌在用就不留，查过全部空闲就关。每次现查，不记状态。
  function releaseDue(profile) {
    if (!hiddenSince.has(profile)) return 0;
    const used = [...docks].some(([id,d]) => d.profile === profile && isMember(id));
    return hiddenSince.get(profile) + (used ? hiddenGrace : 0);
  }
  function releaseUnused() {
    for (const profile of hiddenSince.keys()) if (cdpReleaseTimers.has(profile) && releaseDue(profile) <= now()) scheduleProfileRelease(profile);
  }

  // Browser.close affects every tab. Inspect live targets, including sibling
  // windows that never held a lease. An unknown page or a failed probe vetoes it.
  async function allPagesIdle(c, entries) {
    if (!c || c.closed || !entries.length) return false;
    const targets = async () => (await c.send('Target.getTargets')).targetInfos.filter(t=>t.type==='page');
    const pages = await targets();
    if (pages.length !== entries.length) return false;
    const remaining = new Set(pages);
    for (const [id,d] of entries) {
      const saved = cdpHandles.get(id)?.targetId;
      const page = pages.find(p=>remaining.has(p) && (saved ? p.targetId === saved : originOf(p.url) === d.siteOrigin));
      if (!page || originOf(page.url) !== d.siteOrigin) return false;
      remaining.delete(page);
      const {sessionId} = await c.send('Target.attachToTarget',{targetId:page.targetId,flatten:true});
      try {
        const {frameTree} = await c.send('Page.getFrameTree',{},sessionId);
        if (frameTree.frame.url !== page.url) return false;
        const {executionContextId} = await c.send('Page.createIsolatedWorld',
          {frameId:frameTree.frame.id,worldName:'hub-web-roundtable'},sessionId);
        if (!executionContextId) return false;
        const safe = await canReleasePage(id,{
          getURL:()=>page.url,
          async executeJavaScriptInIsolatedWorld(_world,[{code}]) {
            const res = await c.send('Runtime.evaluate',
              {expression:code,contextId:executionContextId,returnByValue:true,awaitPromise:true},sessionId);
            if (res.exceptionDetails) throw new Error('无法确认网页空闲');
            return res.result?.value;
          },
        });
        if (!safe) return false;
      } finally { await c.send('Target.detachFromTarget',{sessionId}); }
    }
    const latest = await targets();
    return latest.length === pages.length && latest.every(t=>pages.some(p=>p.targetId===t.targetId && p.url===t.url));
  }

  async function shutdownProfileWindows(profile, idleOnly = false) {
    const existingCdp = cdpClients.get(profile);
    let c = existingCdp && await existingCdp.catch(() => null);
    if (idleOnly && (!c || c.closed) && profilePorts.has(profile)) c = await connectProfileCdp(profile, true).catch(() => null);
    const protectedNow = () => disposed || cdpLeases.has(profile) || profileInUse(profile) ||
      releaseDue(profile) > now();
    if (idleOnly && protectedNow()) return null;
    const entries = [...docks.entries()].filter(([, d]) => d.profile === profile);
    if (idleOnly && hiddenSince.has(profile)) {
      if (!await allPagesIdle(c,entries).catch(()=>false)) return null;
      // Showing even briefly during a probe must start a new grace period.
      if (protectedNow() || c.closed || entries.some(([id,d])=>docks.get(id)!==d)) return null;
    }
    // 收口也只关归 Hub 管的：浏览器里还有别的网页（弹出的小窗之类），就先留着。
    else if (idleOnly && c && !c.closed) {
      const pages = await c.send('Target.getTargets').then(r => r.targetInfos.filter(t => t.type === 'page').length).catch(() => Infinity);
      if (pages > entries.length || protectedNow()) return null;
    }
    hiddenSince.delete(profile);
    const snapshots = entries.map(([eid, ed]) => {
      return {
        id: eid,
        identity: ed.identity || 'main',
        url: ed.url,
        siteOrigin: ed.siteOrigin,
        browserKey: ed.browser.key,
        browserExe: ed.browser.exe,
        shown: ed.shown,
        popped: ed.popped,
        placement: activePlacements.get(eid) || null,
        pid: ed.pid,
        hwnd: ed.hwnd,
      };
    });
    cdpClients.delete(profile);
    if (c && !c.closed) {
      await c.send('Browser.close').catch(() => {});
      c.close();
    }
    for (const s of snapshots) {
      docks.delete(s.id);
      activePlacements.delete(s.id);
      cdpHandles.delete(s.id);
      remember(s.hwnd, s.pid);
      fire('close', { hwnd: s.hwnd, pid: s.pid });
    }
    if (snapshots[0]?.pid) {
      await call('waitTreeExit', { pid: snapshots[0].pid, timeoutMs: 6000 }, 8000).catch(() => {});
    }
    const lockFile = path.join(profile, 'lockfile');
    const t0 = Date.now();
    while (fs.existsSync(lockFile) && Date.now() - t0 < 5000 && !disposed) {
      await new Promise(r => setTimeout(r, 100));
    }
    browserPids.delete(profile);
    profilePorts.delete(profile);
    clearPortFiles(profile);
    const settled = settleRun(profile);
    for (const s of snapshots) s.url = settled.get(s.id) || s.url;
    return snapshots;
  }

  // （用户自己开的停靠网页、点开看过的成员网页、不归 Hub 管的窗口），就不关不重开。
  async function windowsToKeep(profile) {
    const mine = [...docks].filter(([, d]) => d.profile === profile);
    const keep = mine.filter(([id, d]) => !isMember(id) || d.seen).map(([, d]) => d.title);
    const exe = mine[0]?.[1].browser.exe;
    if (exe) {
      const { pids = [] } = await call('profilePids', { exe, userDataDir: profile });
      const { windows = [] } = pids.length ? await call('windows', { pids }) : {};
      const known = new Set([...[...docks.values()].map(d => d.hwnd), ...closing.keys()]);
      keep.push(...windows.filter(w => !known.has(w.hwnd)).map(w => w.title));
    }
    return keep;
  }
  async function ensureTemporaryProfileCdp(profile) {
    const curPort = profilePorts.get(profile) || 0;
    if (curPort && await probeDebugPort(curPort)) return curPort;

    const job = chain.then(async () => {
      const p2 = profilePorts.get(profile) || 0;
      if (p2 && await probeDebugPort(p2)) return p2;
      const keep = await windowsToKeep(profile).catch(e => { throw keepError(`查不出这份登录里还开着哪些网页（${e.message}），没有重开浏览器，本轮未发送。请稍后再试。`); });
      if (keep.length) {
        log('cdp-keep-windows', { profile: path.basename(profile), windows: keep.length });
        const names = [...new Set(keep.map(t => String(t || '').trim().slice(0, 24)).filter(Boolean))].slice(0, 2).map(t => `「${t}」`).join('、');
        throw keepError(`同一份登录里还开着你自己的网页${names}，圆桌要用就得重开它，可能丢掉没发出的字。没有动它，本轮未发送。请先在侧栏休眠或关闭它，再重新发送。`);
      }
      const snapshots = await shutdownProfileWindows(profile);
      for (const s of snapshots) {
        await doOpen(s.id, {
          identity: s.identity,
          url: s.url,
          siteOrigin: s.siteOrigin,
          browserKey: s.browserKey,
          browserExe: s.browserExe,
          css: s.placement?.css || null,
          zoom: s.placement?.zoom || 1,
          background: !s.shown && !s.popped,
          enableCdp: true,
        });
        if (s.shown && s.placement?.css) {
          place(s.id, s.placement.css, { show: true, activate: false, zoom: s.placement.zoom });
        }
      }
      return profilePorts.get(profile) || 0;
    });
    chain = job.catch(() => {});
    return job;
  }

  async function releaseProfileCdpLease(profile) {
    const next = Math.max(0, (cdpLeases.get(profile) || 1) - 1);
    if (next > 0) {
      cdpLeases.set(profile, next);
      return;
    }
    cdpLeases.delete(profile);
    scheduleProfileRelease(profile);
  }

  function scheduleProfileRelease(profile, delay = 300) {
    clearTimeout(cdpReleaseTimers.get(profile));
    const timer = setTimeout(() => {
      cdpReleaseTimers.delete(profile);
      if (disposed || cdpLeases.has(profile)) return;
      const job = chain.then(async () => {
        if (disposed || cdpLeases.has(profile)) return;
        const snapshots = await shutdownProfileWindows(profile, true);
        if (!snapshots) {
          if (!disposed && !cdpLeases.has(profile)) {
            const due = releaseDue(profile);
            const delay = due === Infinity ? hiddenGrace : due > now() ? due - now() : 60000;
            scheduleProfileRelease(profile, delay);
          }
          return;
        }
        for (const s of snapshots) onClosed(s.id, { reason: 'window' });
        log('cdp-closed', { profile: path.basename(profile) });
      });
      chain = job.catch(() => {});
    }, delay);
    timer.unref?.();
    cdpReleaseTimers.set(profile, timer);
  }

  async function connectProfileCdp(profile, existingOnly = false) {
    const existing = cdpClients.get(profile);
    if (existing) {
      try {
        const c = await existing;
        if (!c.closed) return c;
      } catch {}
      cdpClients.delete(profile);
    }
    const port = existingOnly ? profilePorts.get(profile) : await ensureTemporaryProfileCdp(profile);
    if (!port) throw new Error('临时开启真浏览器圆桌通道失败（可切回内嵌页参与圆桌讨论）');
    const task = (async () => {
      const data = await probeDebugPort(port);
      if (!data?.webSocketDebuggerUrl) throw new Error('未能连接真浏览器的临时圆桌通道，可切回内嵌页或单独在该网页内对话');
      const wsPath = new URL(data.webSocketDebuggerUrl).pathname;
      const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${wsPath}`);
      cdp.on(m => { if (m.method === 'Hub.closed') cdpClients.delete(profile); });
      return cdp;
    })();
    cdpClients.set(profile, task);
    return task;
  }

  async function cdpPageFor(id, { siteUrl = '', existingOnly = false, cancelled = () => false } = {}) {
    const d0 = docks.get(id);
    if (!d0) throw new Error('浏览器停靠窗口尚未就绪');
    const profile = d0.profile;
    // 窗口出现时调试端口可能还没就绪（慢电脑更明显）：带着端口启动的，等一会儿再判。
    const portFrom = now();
    let ready = await probeDebugPort(profilePorts.get(profile)), tries = 1;
    while (!ready && profilePorts.get(profile) && now() - portFrom < TARGET_WAIT_MS && !cancelled() && !disposed && docks.get(id) === d0) {
      await new Promise(r => setTimeout(r, 250));
      ready = await probeDebugPort(profilePorts.get(profile)); tries++;
    }
    if (tries > 1) log('cdp-port-wait', { id, ready: !!ready, ms: now() - portFrom, tries });
    // 等端口时用户点了停止或关了窗口：到此为止，不能再往下走到重开浏览器。
    if (cancelled() || disposed || docks.get(id) !== d0) throw new Error('已停止');
    if (existingOnly && !ready)
      throw new Error('已有浏览器未启用临时圆桌通道，请打开原网页查看。');
    clearTimeout(cdpReleaseTimers.get(profile));
    cdpReleaseTimers.delete(profile);
    cdpLeases.set(profile, (cdpLeases.get(profile) || 0) + 1);
    let released = false;
    let detach;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      detach?.();
      void releaseProfileCdpLease(profile);
    };

    try {
      const cdp = await connectProfileCdp(profile,existingOnly);
      const d = docks.get(id);
      if (!d) throw new Error('浏览器停靠窗口已关闭');
      const { isProxyWarning } = require('./web-session-load-error');
      const { portalTarget } = require('../core/web-roundtable/site-gate');
      // 几家窗口同时在开时，网页地址可能还没出来、一时分不清哪页是哪家：等一会儿再认，认不准绝不乱选。
      const lookFrom = now(), seen = [];
      const findTarget = async () => {
        const { targetInfos = [] } = await cdp.send('Target.getTargets');
        const claimed = new Set([...cdpHandles.entries()].filter(([k]) => k !== id).map(([, v]) => v.targetId));
        const saved = cdpHandles.get(id);
        const known = saved && targetInfos.find(t => t.type === 'page' && t.targetId === saved.targetId);
        if (known) return known;
        let target = null;
        const pages = targetInfos.filter(t => t.type === 'page' && !claimed.has(t.targetId));
        const exact = pages.filter(t => {
          try { return new URL(t.url).origin === d.siteOrigin; } catch { return false; }
        });
        const gates = pages.filter(t => isProxyWarning(t.url) &&
          portalTarget(new URL(t.url))?.origin === d.siteOrigin);
        const candidates = [...exact,...gates];
        if (candidates.length === 1) target = candidates[0];
        // 还没出地址或停在登录页时认不出网站：同一份资料里其他网页都已对上号、又只剩这一页，才认它。
        // 剩下的是别的网站就不认：那是用户自己另外打开的，接管会把它导走。
        else if (!candidates.length && pages.length === 1 && (!pages[0].url || pages[0].url === 'about:blank' || isLoginPage(pages[0].url)) &&
          [...docks].every(([k, v]) => k === id || v.profile !== profile || claimed.has(cdpHandles.get(k)?.targetId))) target = pages[0];
        else if (!gates.length) {
          const named = exact.filter(t=>d.title && t.title === d.title);
          if (named.length === 1) target = named[0];   // 两页同名就不认：可能是用户自己的那页
        }
        if (!target) seen.push([pages.length, exact.length, gates.length].join('/'));
        return target;
      };
      const wanted = () => !cancelled() && !cdp.closed && !disposed && docks.get(id) === d;
      let target = await findTarget();
      while (!target && now() - lookFrom < TARGET_WAIT_MS && wanted()) {
        await new Promise(r => setTimeout(r, 250));
        if (wanted()) target = await findTarget();
      }
      if (!wanted()) throw new Error('已停止');
      if (seen.length) log('cdp-target-wait', { id, found: !!target, ms: now() - lookFrom, tries: seen.length, pagesExactGates: [...new Set(seen)] });
      if (!target) throw new Error('未找到对应的真浏览器页面，请点开该成员网页检查');
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      // 并排、单页间来回切换时，同一浏览器还有其他成员在用，只释放本次会话。
      detach = () => { void cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {}); };
      await cdp.send('Page.enable', {}, sessionId);
      let currentUrl = target.url || d.url || siteUrl;
      if (currentUrl) { d.url = currentUrl; onUrl(id, currentUrl); }
      let loading = false;
      const contexts = { contextId: 0, frameId: '' };
      const refreshWorld = async () => {
        const tree = await cdp.send('Page.getFrameTree', {}, sessionId);
        const frameId = tree?.frameTree?.frame?.id;
        currentUrl = tree?.frameTree?.frame?.url || currentUrl;
        if (currentUrl) { d.url = currentUrl; onUrl(id, currentUrl); }
        const w = await cdp.send('Page.createIsolatedWorld', { frameId, worldName: 'hub-web-roundtable', grantUniveralAccess: false }, sessionId);
        contexts.frameId = frameId;
        contexts.contextId = w.executionContextId;
        return contexts.contextId;
      };
      await refreshWorld();
      if (!wanted()) throw new Error('已停止');
      cdpHandles.set(id, { targetId: target.targetId });
      const off = cdp.on(m => {
        if (m.sessionId !== sessionId) return;
        if (m.method === 'Page.navigatedWithinDocument' && m.params?.frameId === contexts.frameId) {
          currentUrl = m.params.url || currentUrl;
          if (docks.get(id) === d) { d.url = currentUrl; onUrl(id,currentUrl); }
        }
        if (m.method === 'Page.frameStartedLoading' && m.params?.frameId === contexts.frameId) { loading = true; contexts.contextId = 0; }
        if (m.method === 'Page.frameStoppedLoading' && m.params?.frameId === contexts.frameId) {
          loading = false;
          if (!released && docks.get(id) === d) onLoaded(id);
        }
        if (m.method === 'Page.frameNavigated' && m.params?.frame?.id === contexts.frameId) {
          currentUrl = m.params.frame.url || currentUrl;
          contexts.contextId = 0;
          const cur = docks.get(id);
          if (cur && currentUrl) { cur.url = currentUrl; onUrl(id, currentUrl); }
        }
      });
      return {
        isDestroyed: () => released || docks.get(id) !== d || cdp.closed,
        profileInUse: () => profileInUse(profile),
        isLoading: () => loading,
        getURL: () => currentUrl,
        async loadURL(nextUrl) {
          loading = true;
          contexts.contextId = 0;
          await cdp.send('Page.navigate', { url: nextUrl }, sessionId);
          currentUrl = nextUrl;
          const cur = docks.get(id);
          if (cur) { cur.url = nextUrl; onUrl(id, nextUrl); }
          loading = false;
        },
        sendGateMouse: params => cdp.send('Input.dispatchMouseEvent',params,sessionId),
        async evaluateGate(expression) {
          // A click may destroy its own context. Never repeat it after a protocol error.
          const result = await cdp.send('Runtime.evaluate',
            {expression, includeCommandLineAPI:true, returnByValue:true}, sessionId);
          return result.result?.value;
        },
        // 并排时缩小显示：按缩放后的尺寸排版、再整体缩回格子大小（网页按电脑版布局，不是截图缩放）。clear 后回到原样。
        async setZoom(zoom, width, height) {
          if (zoom === 1) await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
          else await cdp.send('Emulation.setDeviceMetricsOverride', { width: Math.max(1, Math.round(width / zoom)), height: Math.max(1, Math.round(height / zoom)), deviceScaleFactor: 0, mobile: false, scale: zoom }, sessionId);
        },
        async capture() {
          // 只是临时垫底图：按 1 倍多一点的清晰度拍，大窗口高分屏上也快。
          const m = await cdp.send('Runtime.evaluate', { expression: '[innerWidth,innerHeight,devicePixelRatio]', returnByValue: true }, sessionId).catch(() => null);
          const [w, h, dpr] = m?.result?.value || [];
          const clip = w && h ? { clip: { x: 0, y: 0, width: w, height: h, scale: Math.min(1, 1.25 / (dpr || 1)) } } : {};
          const r = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 78, optimizeForSpeed: true, ...clip }, sessionId);
          return r?.data ? 'data:image/jpeg;base64,' + r.data : '';
        },
        async executeJavaScriptInIsolatedWorld(_worldId, scripts) {
          const code = Array.isArray(scripts) ? scripts.map(s => s.code).join('\n;\n') : String(scripts || '');
          let cid = contexts.contextId || await refreshWorld();
          const res = await cdp.send('Runtime.evaluate', { expression: code, contextId: cid, returnByValue: true, awaitPromise: true }, sessionId)
            .catch(async () => {
              cid = await refreshWorld();
              return cdp.send('Runtime.evaluate', { expression: code, contextId: cid, returnByValue: true, awaitPromise: true }, sessionId);
            });
          if (res?.exceptionDetails) {
            throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || '网页脚本执行失败');
          }
          return res?.result?.value;
        },
        release: () => { off(); releaseOnce(); },
      };
    } catch (e) {
      releaseOnce();
      throw e;
    }
  }

  function dispose() {
    disposed = true;
    for (const timer of cdpReleaseTimers.values()) clearTimeout(timer);
    cdpReleaseTimers.clear();
    cdpLeases.clear();
    hiddenSince.clear();
    for (const c of launching) { try { if (c.exitCode === null || c.exitCode === undefined) c.kill(); } catch {} }
    launching.clear();
    for (const [profile, p] of cdpClients.entries()) {
      Promise.resolve(p).then(c => c.close()).catch(() => {});
      clearPortFiles(profile);
    }
    cdpClients.clear();
    for (const profile of profilePorts.keys()) clearPortFiles(profile);
    profilePorts.clear();
    const h = helper;
    if (!h) return;
    send('shutdown', {}, 3000).catch(() => {}).finally(() => { try { h.stdin.end(); } catch {} });
    setTimeout(() => { try { if (h.exitCode === null) h.kill(); } catch {} }, 4000).unref?.();
  }
  function prepare() { return helperExe().then(() => true, e => { log('helper-error', { error: e.message }); return false; }); }
  return {
    open, place, placeOffscreen, park, hide, hideAll, follow, activate, appCommand, popOut, popIn, close, info, state, dispose, prepare, cdpPageFor, releaseUnused,
    importCookiesToProfile,
    has: id => docks.has(id), browserName: () => browser?.name || '', helperCall: call, logFile: () => logFile, profileRoot: () => profileRoot,
    activeDebugPorts: () => [...profilePorts.values()].filter(Boolean),
  };
}

module.exports = { createWebDock, parseAppTabs, matchAppTabs, describeBrowser, knownPath, cscPath, CHROMIUM, readLatestProfileUrl, extractLatestOriginUrlFromBuffer };
