'use strict';
// AI 网页的「真浏览器停靠」（2026-11-27 起，2026-12-07 安全加固）：
// 用系统默认 Chromium 系浏览器（Chrome、Edge 等；默认浏览器非 Chromium 时回退 Edge → Chrome）以独立资料目录打开网站应用窗口，
// 把该窗口设为 Hub 窗口拥有的窗口，对齐 Hub 预留的网页槽位，并用窗口区域裁掉浏览器自身的标题栏和边框。
// 同一身份共用一份浏览器资料目录：谷歌账号登录一次（如在 ChatGPT 登录），Gemini 等其他站点自动共享同一谷歌登录态。
// 安全原则（P1-4）：平时正常停靠浏览时绝不开 --remote-debugging-port，杜绝本机其他进程读取浏览器 Cookie；
// 仅在圆桌群聊临时接入停靠成员网页时按需开启 127.0.0.1 临时端口，本轮提取一结束立即关闭调试端口进程并清理端口文件。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { Cdp, freePort } = require('./web-google-login');

const SOURCE = path.join(__dirname, '..', 'tools', 'web-dock', 'WebDockHelper.cs');
const DOCK_PORT_FILE = 'HubDockPort';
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

function readLatestProfileUrl(profileDir, siteOrigin) {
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
      .filter(f => f.size > 0 && f.size <= 4 * 1024 * 1024)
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

function createWebDock({ dataDir, getWindow, logger = console, env = process.env, getLaunchArgs = () => [], onClosed = () => {}, onTitle = () => {}, onUrl = () => {}, now = Date.now, spawnImpl = spawn }) {
  const root = path.join(dataDir, 'web-dock');
  const profileRoot = env.HUB_WEB_DOCK_PROFILE_ROOT ? path.resolve(env.HUB_WEB_DOCK_PROFILE_ROOT) : path.join(root, 'profiles');
  const logFile = path.join(root, 'dock-log.jsonl');
  const docks = new Map();            // id → { hwnd, pid, browser, profile, identity, siteOrigin, shown, popped, title, url, debugPort }
  const browserPids = new Map();      // profile → pid
  const profilePorts = new Map();     // profile → port (only non-zero during active Roundtable lease!)
  const activePlacements = new Map(); // id → { id, css, zoom }
  const cdpClients = new Map();       // profile → Promise<Cdp>
  const cdpHandles = new Map();       // id → { targetId }
  const cdpLeases = new Map();        // profile → active lease count
  const cdpReleaseTimers = new Map(); // profile → timeout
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

  function syncUrlFromProfile(id, d) {
    if (!d?.profile || !d.siteOrigin) return;
    const hit = readLatestProfileUrl(d.profile, d.siteOrigin);
    if (hit && hit !== d.url) {
      d.url = hit;
      onUrl(id, hit);
    }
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
    syncUrlFromProfile(id, d);
    docks.delete(id);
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
    const child = spawnImpl(b.exe, args, { detached: false, stdio: 'ignore', windowsHide: true, env: require('../core/browser-invoker-env').invokerEnv(env) });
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
  async function doOpen(id, { identity = 'main', url, siteOrigin = '', browserKey = '', browserExe = '', css = null, zoom = 1, background = false, enableCdp = false } = {}) {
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
    const waitFor = (pids, exclude, timeoutMs) => send('waitWindow', { pids, exe: b.exe, userDataDir: profile, exclude, timeoutMs }, timeoutMs + 10000)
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

    // 平时绝不开 --remote-debugging-port；仅当圆桌按需临时接入（enableCdp=true 或该 profile 正持有活跃圆桌租约）才开启
    const wantCdp = !!enableCdp || (cdpLeases.get(profile) || 0) > 0;
    let debugPort = 0;
    if (wantCdp) {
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
      const before = await send('windows', { exe: b.exe });
      const exclude = (before.windows || []).map(w => w.hwnd);
      const known = browserPids.get(profile) || 0;
      const child = spawnImpl(b.exe, args, { detached: true, stdio: 'ignore', windowsHide: !!background, env: require('../core/browser-invoker-env').invokerEnv(env) });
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
    cdpHandles.delete(id);
    if (background) {
      fire('place', { key: id, x: -16000, y: 0, w: 1120, h: 780, show: true, nudge: false, activate: false });
    }
    if (old && old.hwnd !== found.hwnd) { remember(old.hwnd, old.pid); fire('close', { hwnd: old.hwnd, pid: old.pid }); }
    const early = closedEarly.get(found.hwnd);
    if (early && (early.m.key !== id || now() - early.at > 60000)) closedEarly.delete(found.hwnd);
    else if (early) { closedEarly.delete(found.hwnd); setImmediate(() => { if (docks.get(id)?.hwnd === found.hwnd) closeRegistration(id, { ...early.m, early: true }); }); }
    activePlacements.delete(id);
    bindWindow(win);
    log('open', { id, browser: b.key, identity, ms: now() - t0, windowMs: found.ms, frame: ad.frame, reusedProcess: found.pid !== child.pid, replaced: !!old, background, cdp: !!debugPort });
    return { browserKey: b.key, browserName: b.name, browserExe: b.exe, title, foreground: background ? false : !!ad.foreground };
  }

  function place(id, css, { show = true, activate = false, zoom = 1, nudge: force = false } = {}) {
    const d = docks.get(id);
    if (!d || d.popped || d.moving || !css) return false;
    const nudge = force || (show && !d.shown);
    if (show) { d.shown = true; activePlacements.set(id, { id, css, zoom }); }
    fire('placeCss', { key: id, cx: css.x, cy: css.y, cw: css.width, ch: css.height, scale: Number(css.dpr) || 0, zoom, show, nudge, activate });
    return true;
  }
  function placeOffscreen(id) {
    const d = docks.get(id);
    if (!d || d.popped || d.moving) return false;
    activePlacements.delete(id);
    d.shown = false;
    fire('place', { key: id, x: -16000, y: 0, w: 1120, h: 780, show: true, nudge: false, activate: false });
    return true;
  }
  function hide(id, { keepOffscreen = false } = {}) {
    const d = docks.get(id);
    activePlacements.delete(id);
    if (!d || d.popped || d.moving) return;
    if (keepOffscreen) { placeOffscreen(id); return; }
    if (!d.shown) return;
    d.shown = false;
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
    d.popped = true; d.shown = true;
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
    return true;
  }
  function close(id) {
    const d = docks.get(id);
    activePlacements.delete(id);
    cdpHandles.delete(id);
    if (!d) return;
    syncUrlFromProfile(id, d);
    docks.delete(id);
    remember(d.hwnd, d.pid);
    fire('close', { key: id });
    // 窗口关闭后浏览器会把最新会话 URL 刷入 Sessions 文件，延迟再补读一次确保重开回到原对话
    const snap = { profile: d.profile, siteOrigin: d.siteOrigin, prevUrl: d.url };
    const t = setTimeout(() => {
      const hit = readLatestProfileUrl(snap.profile, snap.siteOrigin);
      if (hit && hit !== snap.prevUrl) onUrl(id, hit);
    }, 550);
    t.unref?.();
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

  async function shutdownProfileWindows(profile) {
    const entries = [...docks.entries()].filter(([, d]) => d.profile === profile);
    const snapshots = entries.map(([eid, ed]) => {
      syncUrlFromProfile(eid, ed);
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
    const existingCdp = cdpClients.get(profile);
    cdpClients.delete(profile);
    if (existingCdp) {
      const c = await existingCdp.catch(() => null);
      if (c && !c.closed) {
        await c.send('Browser.close').catch(() => {});
        c.close();
      }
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
    return snapshots;
  }

  async function ensureTemporaryProfileCdp(profile) {
    const curPort = profilePorts.get(profile) || 0;
    if (curPort && await probeDebugPort(curPort)) return curPort;

    const job = chain.then(async () => {
      const p2 = profilePorts.get(profile) || 0;
      if (p2 && await probeDebugPort(p2)) return p2;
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
    clearTimeout(cdpReleaseTimers.get(profile));
    const timer = setTimeout(() => {
      cdpReleaseTimers.delete(profile);
      if (disposed || (cdpLeases.get(profile) || 0) > 0) return;
      const job = chain.then(async () => {
        if (disposed || (cdpLeases.get(profile) || 0) > 0) return;
        const snapshots = await shutdownProfileWindows(profile);
        for (const s of snapshots) {
          if (s.shown || s.popped) {
            await doOpen(s.id, {
              identity: s.identity,
              url: s.url,
              siteOrigin: s.siteOrigin,
              browserKey: s.browserKey,
              browserExe: s.browserExe,
              css: s.placement?.css || null,
              zoom: s.placement?.zoom || 1,
              background: false,
              enableCdp: false,
            });
            if (s.placement?.css) {
              place(s.id, s.placement.css, { show: true, activate: false, zoom: s.placement.zoom });
            }
          } else {
            onClosed(s.id, { reason: 'window' });
          }
        }
        log('cdp-closed', { profile: path.basename(profile) });
      });
      chain = job.catch(() => {});
    }, 300);
    timer.unref?.();
    cdpReleaseTimers.set(profile, timer);
  }

  async function connectProfileCdp(profile) {
    const existing = cdpClients.get(profile);
    if (existing) {
      try {
        const c = await existing;
        if (!c.closed) return c;
      } catch {}
      cdpClients.delete(profile);
    }
    const port = await ensureTemporaryProfileCdp(profile);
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

  async function cdpPageFor(id, { siteUrl = '' } = {}) {
    const d0 = docks.get(id);
    if (!d0) throw new Error('浏览器停靠窗口尚未就绪');
    const profile = d0.profile;
    clearTimeout(cdpReleaseTimers.get(profile));
    cdpReleaseTimers.delete(profile);
    cdpLeases.set(profile, (cdpLeases.get(profile) || 0) + 1);
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      void releaseProfileCdpLease(profile);
    };

    try {
      const cdp = await connectProfileCdp(profile);
      const d = docks.get(id);
      if (!d) throw new Error('浏览器停靠窗口已关闭');
      const { targetInfos = [] } = await cdp.send('Target.getTargets');
      const claimed = new Set([...cdpHandles.entries()].filter(([k]) => k !== id).map(([, v]) => v.targetId));
      const saved = cdpHandles.get(id);
      let target = saved && targetInfos.find(t => t.type === 'page' && t.targetId === saved.targetId);
      if (!target) {
        let siteHost = '';
        try { siteHost = new URL(siteUrl || d.url || '').hostname.replace(/^www\./, ''); } catch {}
        const pages = targetInfos.filter(t => t.type === 'page' && !claimed.has(t.targetId));
        target = pages.find(t => siteHost && String(t.url || '').includes(siteHost))
          || pages.find(t => d.title && t.title === d.title)
          || pages[0];
      }
      if (!target) throw new Error('未找到对应的真浏览器页面，请点开该成员网页检查');
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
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
      cdpHandles.set(id, { targetId: target.targetId });
      const off = cdp.on(m => {
        if (m.sessionId !== sessionId) return;
        if (m.method === 'Page.frameStartedLoading' && m.params?.frameId === contexts.frameId) { loading = true; contexts.contextId = 0; }
        if (m.method === 'Page.frameStoppedLoading' && m.params?.frameId === contexts.frameId) { loading = false; }
        if (m.method === 'Page.frameNavigated' && m.params?.frame?.id === contexts.frameId) {
          currentUrl = m.params.frame.url || currentUrl;
          contexts.contextId = 0;
          const cur = docks.get(id);
          if (cur && currentUrl) { cur.url = currentUrl; onUrl(id, currentUrl); }
        }
      });
      return {
        isDestroyed: () => !docks.has(id) || cdp.closed,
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
    open, place, placeOffscreen, hide, hideAll, follow, activate, appCommand, popOut, popIn, close, info, state, dispose, prepare, cdpPageFor,
    importCookiesToProfile,
    has: id => docks.has(id), browserName: () => browser?.name || '', helperCall: call, logFile: () => logFile, profileRoot: () => profileRoot,
    activeDebugPorts: () => [...profilePorts.values()].filter(Boolean),
  };
}

module.exports = { createWebDock, describeBrowser, knownPath, cscPath, CHROMIUM, readLatestProfileUrl, extractLatestOriginUrlFromBuffer };
