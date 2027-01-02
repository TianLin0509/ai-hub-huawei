'use strict';
// W3 登录中心内置受控浏览器引擎（取代外部 msedge.exe --remote-debugging-pipe）：
//   1. 登录与免密确认运行在独立持久分区 persist:w3-login 上：
//      - 后台静默免密窗口挂在 1×1 隐藏 BaseWindow 宿主下（不闪屏、不进任务栏、不抢焦点），确认完立即销毁（怠速 0 MB）；
//   2. 业务功能页（withPage）运行在按需新建的纯内存临时分区 w3-ephem-<id>（cache: false）上，
//      用完立即销毁窗口并 clearStorageData，站点写进 localStorage 的令牌永不落盘；
//   3. 完整适配原 CDP 连接契约（Target / Page / Runtime / Network / Storage / Fetch / Browser.download*），
//      彻底消除外部 Edge 缺失、管理员兼容层拦截、启动进程交接断管、单名额排队饥饿与残留进程占锁这五类故障。
const crypto = require('node:crypto');
const C = require('../core/w3-login/cookies');

const PERSIST_PARTITION = 'persist:w3-login';
const FORUM_PARTITION = 'persist:company-forum';
const SPES_PORTS = new Set([18080, 63735]);
const ALL_NET_URLS = ['*://*/*', 'ws://*/*', 'wss://*/*'];
const NET_PERM_RE = /local|loopback|private/i;
const EPHEM_POOL_CAP = 4;

const guardedSessions = new WeakSet();
const sessionConfigs = new WeakMap();
const freeEphemPartitions = [];
const allEphemPartitions = new Set();
let ephemSlotSeq = 0;
let hiddenOwner = null;
const liveBuiltinWindows = new Set();

function trackBuiltinWindow(win) {
  if (!win) return;
  liveBuiltinWindows.add(win);
  // 门户与内网单页应用常挂 beforeunload：阻止其拦截关窗导致用户点关闭或 Hub 退出被取消
  win.webContents?.on?.('will-prevent-unload', ev => { try { ev.preventDefault(); } catch {} });
  win.once?.('closed', () => {
    liveBuiltinWindows.delete(win);
    if (liveBuiltinWindows.size === 0) destroyHiddenOwner();
  });
}

function getBuiltinWindows() {
  for (const w of [...liveBuiltinWindows]) {
    if (w.isDestroyed?.()) liveBuiltinWindows.delete(w);
  }
  return [...liveBuiltinWindows];
}

function destroyHiddenOwner() {
  if (!hiddenOwner) return;
  const cur = hiddenOwner;
  hiddenOwner = null;
  try { if (!cur.isDestroyed?.()) cur.destroy?.(); } catch { /* 已销毁 */ }
}

function acquireEphemPartition() {
  if (freeEphemPartitions.length) return freeEphemPartitions.pop();
  const name = `w3-ephem-slot-${ephemSlotSeq++}`;
  allEphemPartitions.add(name);
  return name;
}

function releaseEphemPartition(name) {
  if (!name || !name.startsWith('w3-ephem-slot-')) return;
  if (freeEphemPartitions.length < EPHEM_POOL_CAP && !freeEphemPartitions.includes(name)) {
    freeEphemPartitions.push(name);
  }
}

function _ephemPoolStats() {
  return { totalAllocated: allEphemPartitions.size, freeCount: freeEphemPartitions.length };
}

function defaultElectron() {
  try {
    const el = require('electron');
    if (el && el.BrowserWindow && el.session) return el;
  } catch { /* 纯 Node 测试环境 */ }
  return null;
}

function cleanHostname(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

// 严格回环主机（供本机 SPES5 自签证书放行：只认本机字面回环地址，绝不放行 localhost.<公司域> 或任何远端域名）
function isStrictLoopbackCertHost(hostname) {
  const h = cleanHostname(hostname);
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

// 全覆盖回环地址识别（复审 Claude P1-3）：覆盖 localhost、*.localhost、localhost.<公司域>、127.0.0.0/8、0.0.0.0、
// 单段整数/十六进制 IPv4、[::1]、[::]、完整展开 IPv6 回环与 IPv4 映射回环（::ffff:127.* / ::ffff:7f*）。
function isLoopbackHost(hostname) {
  const h = cleanHostname(hostname);
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost') || h.startsWith('localhost.')) return true;
  if (h === '0.0.0.0' || h === '::1' || h === '::') return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(h) || /^0(?:\.\d{1,3}){3}$/.test(h)) return true;
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(h)) return true;
  if (/^(?:0+:){7}0*[01]$/i.test(h)) return true;
  if (/^::ffff:(?:127\.|0\.0\.0\.0$|7f[0-9a-f]{2}:|0+:0+$)/i.test(h)) return true;
  return false;
}

// 合并开关：Chromium 只认最后一个 --disable-features，若已有其他特性开关则逗号合并，绝不覆盖。
function configureW3AppSwitches(app, { domains = [] } = {}) {
  if (!app?.commandLine) return;
  const existing = String(app.commandLine.getSwitchValue('disable-features') || '').trim();
  const feats = new Set(existing ? existing.split(',').map(s => s.trim()).filter(Boolean) : []);
  feats.add('LocalNetworkAccessChecks');
  app.commandLine.appendSwitch('disable-features', [...feats].join(','));

  const allow = new Set();
  for (const raw of domains) {
    const d = String(raw || '').trim().toLowerCase().replace(/^\*\./, '').replace(/^\./, '');
    if (d && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) allow.add(`*.${d}`);
  }
  if (allow.size) {
    const cur = String(app.commandLine.getSwitchValue('auth-server-allowlist') || '').trim();
    for (const item of cur ? cur.split(',').map(s => s.trim()).filter(Boolean) : []) allow.add(item);
    const list = [...allow].join(',');
    app.commandLine.appendSwitch('auth-server-allowlist', list);
  }
}

function allowedLoopbackPort(port, cfg) {
  if (cfg.blockXgate && SPES_PORTS.has(port)) return false;
  if (SPES_PORTS.has(port)) return true;
  if (cfg.testLoopbackPort && port === cfg.testLoopbackPort) return true;
  return false;
}

function extractTestLoopbackPort(urlStr, testHooks) {
  if (!testHooks || !urlStr) return 0;
  try {
    const u = new URL(urlStr);
    if (isLoopbackHost(u.hostname) && Number(u.port) > 0) return Number(u.port);
  } catch { /* 非 URL */ }
  return 0;
}

function allowedLoginOrigin(urlStr, portalUrlStr, testHooks, { requireHttps = false } = {}) {
  try {
    const u = new URL(String(urlStr || ''));
    if (!requireHttps && u.protocol === 'about:') return true;
    if (isLoopbackHost(u.hostname)) {
      const p = Number(u.port) || 0;
      if (SPES_PORTS.has(p)) return true;
      if (testHooks && p === extractTestLoopbackPort(portalUrlStr, testHooks)) return true;
      return false;
    }
    // 真机内网门户（https://w3.<公司域>/）未登录时会经同域 http://w3.<公司域>/... 302 跳转至 https://login.<公司域>/；
    // 导航围栏对同公司域放行 http/https 跳转并严拦一切外部域名，而本机回环网络权限（requireHttps:true）仍严限 https 源。
    if (requireHttps ? u.protocol !== 'https:' : (u.protocol !== 'https:' && u.protocol !== 'http:')) return false;
    const scope = C.scopeForPortal(portalUrlStr);
    if (!scope || !scope.parent) return !requireHttps || u.protocol === 'https:';
    const h = u.hostname.toLowerCase();
    return h === scope.parent || h.endsWith('.' + scope.parent) || scope.hosts.has(h);
  } catch {
    return false;
  }
}

function guardW3Session(ses, { portalUrl = () => '', testHooks = false, blockXgate = false, readerHome = null } = {}) {
  if (!ses) return;
  const pUrl = typeof portalUrl === 'function' ? (portalUrl() || '') : String(portalUrl || '');
  const cfg = {
    portalUrlFn: typeof portalUrl === 'function' ? portalUrl : () => pUrl,
    testHooks: !!testHooks,
    blockXgate: !!blockXgate,
    readerHome,
    get testLoopbackPort() {
      return extractTestLoopbackPort(this.portalUrlFn(), this.testHooks);
    },
  };
  sessionConfigs.set(ses, cfg);
  if (guardedSessions.has(ses)) return;
  guardedSessions.add(ses);

  ses.setPermissionRequestHandler?.((_wc, perm, cb, details) => {
    const c = sessionConfigs.get(ses) || cfg;
    const reqUrl = String(details?.requestingUrl || '');
    const ok = NET_PERM_RE.test(String(perm || '')) && allowedLoginOrigin(reqUrl, c.portalUrlFn(), c.testHooks, { requireHttps: true });
    cb(ok);
  });
  ses.setPermissionCheckHandler?.((_wc, perm, origin) => {
    const c = sessionConfigs.get(ses) || cfg;
    return NET_PERM_RE.test(String(perm || '')) && allowedLoginOrigin(origin, c.portalUrlFn(), c.testHooks, { requireHttps: true });
  });
  // 只对字面本机回环（localhost / 127.0.0.1 / ::1）放行 SPES5 自签证书；所有远端域名及 localhost.<域> 一律走系统与 Chromium 默认严格校验（-3）。
  // 全量 URL 的 onBeforeRequest 对一切回环变体（含 [::1]、127.0.0.0/8、localhost.<公司域>）拦截非 SPES5 端口。
  ses.setCertificateVerifyProc?.((req, cb) => {
    cb(isStrictLoopbackCertHost(req?.hostname) ? 0 : -3);
  });
  ses.webRequest?.onBeforeRequest?.({ urls: ALL_NET_URLS }, (details, cb) => {
    let u;
    try { u = new URL(details.url); } catch { cb({ cancel: false }); return; }
    const c = sessionConfigs.get(ses) || cfg;
    if (!isLoopbackHost(u.hostname)) {
      if (u.protocol === 'http:' && details.resourceType === 'mainFrame' && c.readerHome) {
        cb(c.readerHome(u, details.method, !!details.uploadData?.length));
      } else cb({ cancel: false });
      return;
    }
    const isTls = u.protocol === 'https:' || u.protocol === 'wss:';
    const port = Number(u.port) || (isTls ? 443 : 80);
    cb({ cancel: !allowedLoopbackPort(port, c) });
  });
}

function toElectronCookieDetails(c) {
  if (!c || typeof c.name !== 'string' || !c.name || typeof c.value !== 'string') return null;
  let url = typeof c.url === 'string' && /^https?:\/\//i.test(c.url) ? c.url : '';
  const rawDomain = typeof c.domain === 'string' ? c.domain.trim().toLowerCase() : '';
  const host = rawDomain.replace(/^\./, '');
  const cookiePath = typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/';
  const secure = !!c.secure;
  if (!url) {
    if (!host) return null;
    url = `${secure ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}${cookiePath}`;
  }
  const details = {
    url,
    name: c.name,
    value: c.value,
    path: cookiePath,
    secure,
    httpOnly: !!c.httpOnly,
  };
  if (rawDomain.startsWith('.')) details.domain = rawDomain;
  if (typeof c.sameSite === 'string') {
    const ss = c.sameSite.toLowerCase();
    if (ss === 'strict') details.sameSite = 'strict';
    else if (ss === 'lax') details.sameSite = 'lax';
    else if (ss === 'none') details.sameSite = 'no_restriction';
  }
  const exp = Number(c.expires ?? c.expirationDate);
  if (!c.session && Number.isFinite(exp) && exp > 0) details.expirationDate = exp;
  return details;
}

function fromElectronCookie(c) {
  const exp = Number(c.expirationDate);
  const session = !!c.session || !(Number.isFinite(exp) && exp > 0);
  const ssMap = { strict: 'Strict', lax: 'Lax', no_restriction: 'None' };
  return {
    name: c.name,
    value: c.value,
    domain: c.hostOnly ? String(c.domain || '').replace(/^\./, '') : (String(c.domain || '').startsWith('.') ? c.domain : `.${c.domain}`),
    path: c.path || '/',
    secure: !!c.secure,
    httpOnly: !!c.httpOnly,
    ...(ssMap[c.sameSite] ? { sameSite: ssMap[c.sameSite] } : {}),
    session,
    expires: session ? -1 : exp,
  };
}

async function writeSessionCookies(ses, list = []) {
  if (!ses?.cookies || !Array.isArray(list) || !list.length) return 0;
  let failed = 0;
  for (const raw of list) {
    const d = toElectronCookieDetails(raw);
    if (!d) { failed += 1; continue; }
    try { await ses.cookies.set(d); } catch { failed += 1; }
  }
  try { await ses.cookies.flushStore?.(); } catch { /* 内存分区无需落盘 */ }
  return failed;
}

async function readSessionCookies(ses) {
  if (!ses?.cookies) return [];
  try {
    const list = await ses.cookies.get({});
    return Array.isArray(list) ? list.map(fromElectronCookie) : [];
  } catch {
    return [];
  }
}

async function seedPersistCookies(cookies, { electron = defaultElectron(), portalUrl = () => '', testHooks = false, blockXgate = false } = {}) {
  if (!electron?.session) return 0;
  const ses = electron.session.fromPartition(PERSIST_PARTITION);
  guardW3Session(ses, { portalUrl, testHooks, blockXgate });
  const pUrl = typeof portalUrl === 'function' ? (portalUrl() || '') : String(portalUrl || '');
  const { params } = C.prepareCookies(cookies, { portalUrl: pUrl });
  const failed = await writeSessionCookies(ses, params);
  // 同步把同公司域单点 Cookie 种入帖子分区（persist:company-forum），让本机无 Edge 或走登录中心登录后帖子直接免登可用。
  try {
    const forumSes = electron.session.fromPartition(FORUM_PARTITION);
    guardW3Session(forumSes, { portalUrl, testHooks, blockXgate });
    await writeSessionCookies(forumSes, params);
  } catch { /* 帖子分区同步失败不影响主登录分区 */ }
  return failed;
}

async function readPersistCookies({ electron = defaultElectron(), portalUrl = () => '', testHooks = false, blockXgate = false } = {}) {
  if (!electron?.session) return [];
  const ses = electron.session.fromPartition(PERSIST_PARTITION);
  guardW3Session(ses, { portalUrl, testHooks, blockXgate });
  return readSessionCookies(ses);
}

async function clearPersistPartition({ electron = defaultElectron(), portalUrl = () => '' } = {}) {
  if (!electron?.session) return true;
  // 主登录分区与帖子分区各自尽力清理（互不短路），最后合并核验结果；主分区或帖子分区刷盘/删除异常均返回 false。
  let mainClean = true;
  try {
    const ses = electron.session.fromPartition(PERSIST_PARTITION);
    await ses.clearStorageData();
    await ses.clearAuthCache?.();
    await ses.cookies?.flushStore?.();
    const left = await ses.cookies?.get?.({});
    mainClean = Array.isArray(left) && left.length === 0;
  } catch {
    mainClean = false;
  }
  let forumClean = true;
  try {
    const pUrl = typeof portalUrl === 'function' ? (portalUrl() || '') : String(portalUrl || '');
    const scope = C.scopeForPortal(pUrl);
    const forumSes = electron.session.fromPartition(FORUM_PARTITION);
    if (scope?.parent && forumSes?.cookies) {
      const inScope = c => {
        const dom = String(c?.domain || '').toLowerCase().replace(/^\./, '');
        return !!dom && (dom === scope.parent || dom.endsWith('.' + scope.parent) || scope.hosts.has(dom));
      };
      let removeFailed = false;
      const all = await forumSes.cookies.get({}) || [];
      for (const c of all) {
        if (!inScope(c)) continue;
        const dom = String(c.domain || '').toLowerCase().replace(/^\./, '');
        const url = `${c.secure ? 'https' : 'http'}://${dom}${c.path || '/'}`;
        try {
          if (typeof forumSes.cookies.remove !== 'function') { removeFailed = true; continue; }
          await forumSes.cookies.remove(url, c.name);
        } catch {
          removeFailed = true;
        }
      }
      try { await forumSes.cookies.flushStore?.(); } catch { removeFailed = true; }
      const forumLeft = await forumSes.cookies.get({});
      forumClean = !removeFailed && Array.isArray(forumLeft) && !forumLeft.some(inScope);
    }
  } catch {
    forumClean = false;
  }
  return mainClean && forumClean;
}

function ensureHiddenOwner(BaseWindow) {
  if (!BaseWindow) return null;
  if (hiddenOwner && !hiddenOwner.isDestroyed?.()) return hiddenOwner;
  try {
    hiddenOwner = new BaseWindow({
      show: false,
      width: 1,
      height: 1,
      frame: false,
      thickFrame: false,
      skipTaskbar: true,
      focusable: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: false,
      title: 'AI Hub W3 Host',
    });
    hiddenOwner.on?.('closed', () => { hiddenOwner = null; });
  } catch {
    hiddenOwner = null;
  }
  return hiddenOwner;
}

// #3550 / #3602：Windows 10/11 下无 skipTaskbar/focusable:false/frame:false 的隐藏 BrowserWindow
// 会以普通顶层窗口样式进入 DWM/Alt+Tab 列表，销毁后残留无法关闭的幽灵卡片。
// 所有后台隐藏窗口统一走本函数，显式关闭任务栏、聚焦与窗口边框；可见的手动登录窗不受影响。
function hiddenBrowserWindowOptions({ parent = null, width = 1280, height = 840, title = 'AI HUB-H W3 Background Task', webPreferences = {} } = {}) {
  return {
    ...(parent ? { parent } : {}),
    show: false,
    skipTaskbar: true,
    focusable: false,
    frame: false,
    thickFrame: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    width,
    height,
    autoHideMenuBar: true,
    title,
    webPreferences,
  };
}

function safeDestroyWindow(win, { hidden = false } = {}) {
  if (!win || win.isDestroyed?.()) return;
  if (hidden) {
    try { win.setSkipTaskbar?.(true); } catch {}
    try { win.hide?.(); } catch {}
  }
  try { win.destroy(); } catch {}
}

function parseWindowSize(spec = '520,760') {
  const m = /^(\d{3,4})\s*,\s*(\d{3,4})$/.exec(String(spec || '').trim());
  return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 520, height: 760 };
}

async function launchBuiltinW3Browser({
  visible = false,
  windowSize = '520,760',
  signal = null,
  portalUrl = () => '',
  testHooks = false,
  blockXgate = false,
  electron = defaultElectron(),
} = {}) {
  if (!electron?.BrowserWindow || !electron?.session) {
    throw Object.assign(new Error('内置浏览器分区不可用'), { code: 'W3_BUILTIN_UNAVAILABLE' });
  }
  if (signal?.aborted) throw Object.assign(new Error('已取消'), { code: 'ABORT_ERR' });

  const { BrowserWindow, BaseWindow, session } = electron;
  const persistSes = session.fromPartition(PERSIST_PARTITION);
  guardW3Session(persistSes, { portalUrl, testHooks, blockXgate });

  const listeners = new Set();
  const emit = msg => { for (const fn of [...listeners]) { try { fn(msg); } catch { /* 单个监听器异常不影响通道 */ } } };

  let closed = false;
  let resolveClosed;
  const whenClosed = new Promise(resolve => { resolveClosed = resolve; });
  let seq = 1;
  const contexts = new Map(); // contextId -> { partition, ses, downloadPolicy, downloadPath, activeDownloads: Map }
  const targets = new Map();  // targetId -> { targetId, sessionId, contextId, win, attached, isPrimary }
  const bySession = new Map(); // sessionId -> target entry

  // 默认上下文禁止任何文件下载
  const installDownloadHandler = ctxEntry => {
    const { ses } = ctxEntry;
    if (ctxEntry._dlHandlerInstalled || !ses?.on) return;
    ctxEntry._dlHandlerInstalled = true;
    const handler = (_event, item) => {
      const policy = ctxEntry.downloadPolicy || 'deny';
      const guid = crypto.randomUUID();
      if (policy !== 'allow') {
        try { item.cancel(); } catch { /* 已取消 */ }
        return;
      }
      if (ctxEntry.downloadPath) {
        const path = require('node:path');
        try { item.setSavePath(path.join(ctxEntry.downloadPath, item.getFilename() || guid)); } catch { /* 沿用默认 */ }
      }
      ctxEntry.activeDownloads.set(guid, item);
      emit({ method: 'Browser.downloadWillBegin', params: { guid, url: item.getURL?.() || '', suggestedFilename: item.getFilename?.() || '' } });
      item.on?.('updated', (_e, state) => {
        emit({ method: 'Browser.downloadProgress', params: { guid, state: state === 'interrupted' ? 'canceled' : 'inProgress', receivedBytes: item.getReceivedBytes?.() || 0, totalBytes: item.getTotalBytes?.() || 0 } });
      });
      item.once?.('done', (_e, state) => {
        ctxEntry.activeDownloads.delete(guid);
        emit({ method: 'Browser.downloadProgress', params: { guid, state: state === 'completed' ? 'completed' : 'canceled', receivedBytes: item.getReceivedBytes?.() || 0, totalBytes: item.getTotalBytes?.() || 0 } });
      });
    };
    ctxEntry._dlHandler = handler;
    ses.on('will-download', handler);
  };

  const defaultCtx = { partition: PERSIST_PARTITION, ses: persistSes, downloadPolicy: 'deny', downloadPath: '', activeDownloads: new Map() };
  contexts.set('D', defaultCtx);
  installDownloadHandler(defaultCtx);

  async function createTargetWindow({ contextId = 'D', show = false }) {
    const ctxEntry = contexts.get(contextId) || defaultCtx;
    const effectiveShow = !!show && process.env.CLAUDE_HUB_E2E_WINDOW_MODE !== 'hidden';
    const dims = effectiveShow ? parseWindowSize(windowSize) : { width: 1280, height: 840 };
    const parent = effectiveShow ? null : ensureHiddenOwner(BaseWindow);
    const webPreferences = {
      partition: ctxEntry.partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
      devTools: false,
    };
    const win = new BrowserWindow(effectiveShow ? {
      show: true,
      width: dims.width,
      height: dims.height,
      autoHideMenuBar: true,
      title: 'W3 单点登录 — AI HUB-H',
      webPreferences,
    } : hiddenBrowserWindowOptions({
      parent,
      width: dims.width,
      height: dims.height,
      title: 'AI HUB-H W3 Background Task',
      webPreferences,
    }));
    if (!effectiveShow) { try { win.setSkipTaskbar?.(true); } catch {} }
    win._isHiddenBuiltinWindow = !effectiveShow;
    win.webContents.setAudioMuted?.(true);
    trackBuiltinWindow(win);
    // 同窗口内接管新开页（登录站只放行同公司域 HTTPS，业务临时页放行正常 HTTPS）
    win.webContents.setWindowOpenHandler?.(({ url }) => {
      const pUrl = typeof portalUrl === 'function' ? (portalUrl() || '') : String(portalUrl || '');
      const ok = contextId === 'D' ? allowedLoginOrigin(url, pUrl, testHooks) : /^https?:/i.test(url);
      if (ok && !win.isDestroyed()) void win.loadURL(url).catch(() => {});
      return { action: 'deny' };
    });
    if (contextId === 'D') {
      const guardNav = (ev, url) => {
        const pUrl = typeof portalUrl === 'function' ? (portalUrl() || '') : String(portalUrl || '');
        if (!allowedLoginOrigin(url, pUrl, testHooks)) ev.preventDefault();
      };
      win.webContents.on?.('will-navigate', guardNav);
      win.webContents.on?.('will-redirect', guardNav);
    }

    const n = seq++;
    const targetId = `T${n}`;
    const sessionId = `S${n}`;
    const entry = { targetId, sessionId, contextId, win, attached: false, isPrimary: contextId === 'D' && n === 1 };
    targets.set(targetId, entry);
    bySession.set(sessionId, entry);

    await win.loadURL('about:blank').catch(() => {});
    if (signal?.aborted || closed) {
      if (!win.isDestroyed()) win.destroy();
      throw Object.assign(new Error('已取消'), { code: 'ABORT_ERR' });
    }

    const dbg = win.webContents.debugger;
    const ownsDebugger = !dbg.isAttached();
    try { if (ownsDebugger) dbg.attach('1.3'); } catch (e) {
      if (!win.isDestroyed()) win.destroy();
      throw Object.assign(new Error('内置调试通道连接失败：' + (e?.message || e)), { code: 'W3_BUILTIN_DEBUGGER_FAILED' });
    }

    const onMessage = (_ev, method, params) => {
      if (closed) return;
      emit({ method, params, sessionId });
    };
    dbg.on('message', onMessage);
    entry._detach = () => {
      try { dbg.removeListener('message', onMessage); } catch { /* 已移除 */ }
      try { if (ownsDebugger && dbg.isAttached()) dbg.detach(); } catch { /* 已断开 */ }
    };

    win.once('closed', () => {
      entry._detach?.();
      targets.delete(targetId);
      bySession.delete(sessionId);
      if (entry.attached && !closed) {
        emit({ method: 'Target.detachedFromTarget', params: { sessionId, targetId } });
      }
      // 主窗口被用户手动关闭：整个登录连接立即标记关闭（monitorPortal 据此落「已取消」）
      if (entry.isPrimary && !closed) {
        void closeBrowser();
      }
    });

    if (effectiveShow && !win.isDestroyed()) {
      win.show();
      win.focus();
    }
    return entry;
  }

  let autoAttach = false;
  let primary;
  try {
    primary = await createTargetWindow({ contextId: 'D', show: !!visible });
  } catch (e) {
    if (defaultCtx._dlHandler) {
      try { defaultCtx.ses.removeListener?.('will-download', defaultCtx._dlHandler); } catch {}
    }
    throw e;
  }

  async function send(method, params = {}, ms = 15000, sid = '') {
    if (closed) return { closed: true };
    try {
      if (method === 'Browser.getVersion') {
        return { result: { product: `Electron/${process.versions.electron || ''}`, protocolVersion: '1.3' } };
      }
      if (method === 'Browser.close') {
        await closeBrowser();
        return { result: {} };
      }
      if (method === 'Target.setAutoAttach') {
        autoAttach = !!params.autoAttach;
        return { result: {} };
      }
      if (method === 'Target.getTargets') {
        const targetInfos = [...targets.values()].map(t => ({
          targetId: t.targetId,
          type: 'page',
          title: '',
          url: t.win.isDestroyed() ? '' : t.win.webContents.getURL(),
          attached: t.attached,
          browserContextId: t.contextId,
        }));
        return { result: { targetInfos } };
      }
      if (method === 'Target.attachToTarget') {
        const t = targets.get(params.targetId);
        if (!t) return { error: { message: 'target not found' } };
        t.attached = true;
        return { result: { sessionId: t.sessionId } };
      }
      if (method === 'Target.closeTarget') {
        const t = targets.get(params.targetId);
        if (t) safeDestroyWindow(t.win, { hidden: !!t.win?._isHiddenBuiltinWindow });
        return { result: { success: !!t } };
      }
      if (method === 'Target.createBrowserContext') {
        const contextId = `C${seq++}`;
        const partition = acquireEphemPartition();
        const ses = session.fromPartition(partition, { cache: false });
        await ses.clearStorageData().catch(() => {});
        await ses.clearAuthCache?.().catch(() => {});
        guardW3Session(ses, { portalUrl, testHooks, blockXgate });
        const ctxEntry = { partition, ses, downloadPolicy: 'deny', downloadPath: '', activeDownloads: new Map() };
        contexts.set(contextId, ctxEntry);
        installDownloadHandler(ctxEntry);
        return { result: { browserContextId: contextId } };
      }
      if (method === 'Target.disposeBrowserContext') {
        const contextId = params.browserContextId;
        const ctxEntry = contexts.get(contextId);
        if (ctxEntry && contextId !== 'D') {
          for (const t of [...targets.values()]) {
            if (t.contextId === contextId) safeDestroyWindow(t.win, { hidden: !!t.win?._isHiddenBuiltinWindow });
          }
          if (ctxEntry._dlHandler) { try { ctxEntry.ses.removeListener?.('will-download', ctxEntry._dlHandler); } catch {} }
          await ctxEntry.ses.clearStorageData().catch(() => {});
          await ctxEntry.ses.clearAuthCache?.().catch(() => {});
          releaseEphemPartition(ctxEntry.partition);
          contexts.delete(contextId);
        }
        return { result: {} };
      }
      if (method === 'Target.createTarget') {
        const contextId = params.browserContextId || 'D';
        const t = await createTargetWindow({ contextId, show: false });
        if (params.url && params.url !== 'about:blank' && !t.win.isDestroyed()) {
          void t.win.loadURL(params.url).catch(() => {});
        }
        if (autoAttach) {
          t.attached = true;
          queueMicrotask(() => {
            if (!closed) {
              emit({
                method: 'Target.attachedToTarget',
                params: {
                  sessionId: t.sessionId,
                  targetInfo: { targetId: t.targetId, type: 'page', browserContextId: t.contextId },
                  waitingForDebugger: false,
                },
              });
            }
          });
        }
        return { result: { targetId: t.targetId } };
      }
      if (method === 'Browser.setDownloadBehavior') {
        const ctxEntry = contexts.get(params.browserContextId || 'D') || defaultCtx;
        ctxEntry.downloadPolicy = params.behavior === 'allow' || params.behavior === 'allowAndName' ? 'allow' : 'deny';
        ctxEntry.downloadPath = String(params.downloadPath || '');
        return { result: {} };
      }
      if (method === 'Browser.cancelDownload') {
        const ctxEntry = contexts.get(params.browserContextId || 'D') || defaultCtx;
        const item = ctxEntry.activeDownloads.get(params.guid);
        if (item) { try { item.cancel(); } catch {} ctxEntry.activeDownloads.delete(params.guid); }
        return { result: {} };
      }
      if (method === 'Storage.getCookies') {
        const ctxEntry = contexts.get(params.browserContextId || 'D') || defaultCtx;
        const cookies = await readSessionCookies(ctxEntry.ses);
        return { result: { cookies } };
      }
      if (method === 'Storage.setCookies') {
        const ctxEntry = contexts.get(params.browserContextId || 'D') || defaultCtx;
        await writeSessionCookies(ctxEntry.ses, params.cookies || []);
        return { result: {} };
      }
      if (method === 'Runtime.runIfWaitingForDebugger') {
        return { result: {} };
      }

      const target = (sid && bySession.get(sid)) || primary;
      if (!target || target.win.isDestroyed()) return { closed: true };
      const limitMs = Math.max(500, Number(ms) || 15000);
      let timer = null;
      let onWinClosed = null;
      const cmdPromise = target.win.webContents.debugger.sendCommand(method, params);
      const timeoutPromise = new Promise(resolve => {
        timer = setTimeout(() => resolve({ __hubTimeout: true }), limitMs);
        timer.unref?.();
      });
      const closePromise = new Promise(resolve => {
        onWinClosed = () => resolve({ __hubClosed: true });
        target.win.once('closed', onWinClosed);
      });
      try {
        const res = await Promise.race([cmdPromise, timeoutPromise, closePromise]);
        if (res && res.__hubTimeout) return { timeout: true };
        if (res && res.__hubClosed) return { closed: true };
        return { result: res ?? {} };
      } finally {
        if (timer) clearTimeout(timer);
        if (onWinClosed) { try { target.win.removeListener('closed', onWinClosed); } catch {} }
      }
    } catch (e) {
      if (closed) return { closed: true };
      return { error: { message: String(e?.message || e) } };
    }
  }

  async function closeBrowser() {
    if (closed) return true;
    closed = true;
    for (const t of [...targets.values()]) {
      t._detach?.();
      safeDestroyWindow(t.win, { hidden: !!t.win?._isHiddenBuiltinWindow });
    }
    targets.clear();
    bySession.clear();
    if (defaultCtx._dlHandler) {
      try { defaultCtx.ses.removeListener?.('will-download', defaultCtx._dlHandler); } catch { /* 已摘 */ }
    }
    for (const [cid, ctxEntry] of [...contexts.entries()]) {
      if (cid === 'D') continue;
      if (ctxEntry._dlHandler) { try { ctxEntry.ses.removeListener?.('will-download', ctxEntry._dlHandler); } catch {} }
      await ctxEntry.ses.clearStorageData().catch(() => {});
      await ctxEntry.ses.clearAuthCache?.().catch(() => {});
      releaseEphemPartition(ctxEntry.partition);
    }
    contexts.clear();
    // 清理持久登录分区中的非 Cookie 站点存储（防个别站点把 JWT 写进 localStorage 残留，保留单点 Cookie）
    try { await persistSes.clearStorageData?.({ storages: ['localstorage', 'indexdb', 'serviceworkers'] }); } catch { /* 忽略 */ }
    try { await persistSes.cookies?.flushStore?.(); } catch { /* 忽略 */ }
    if (getBuiltinWindows().length === 0) destroyHiddenOwner();
    resolveClosed?.({ closed: true });
    return true;
  }

  const conn = {
    send,
    on: fn => listeners.add(fn),
    off: fn => listeners.delete(fn),
    get closed() { return closed; },
    close: () => { void closeBrowser(); },
  };

  return {
    conn,
    close: closeBrowser,
    whenClosed,
    extend() {},
    get cleanupPending() { return false; },
    get pid() { return process.pid; },
    get closed() { return closed; },
    mode: 'builtin',
  };
}

async function openBuiltinEphemeralPage({
  portalUrl = () => '',
  readerHome = null,
  cookies = [],
  cookieFilter = null,
  testHooks = false,
  blockXgate = false,
  signal = null,
  electron = defaultElectron(),
} = {}) {
  if (!electron?.BrowserWindow || !electron?.session) {
    throw Object.assign(new Error('内置浏览器分区不可用'), { code: 'W3_BUILTIN_UNAVAILABLE' });
  }
  if (signal?.aborted) throw Object.assign(new Error('已取消'), { code: 'ABORT_ERR' });

  const { BrowserWindow, BaseWindow, session } = electron;
  const contextId = `E-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const partition = acquireEphemPartition();
  const ses = session.fromPartition(partition, { cache: false });
  await ses.clearStorageData().catch(() => {});
  await ses.clearAuthCache?.().catch(() => {});
  guardW3Session(ses, { portalUrl, testHooks, blockXgate, readerHome });

  const pUrl = typeof portalUrl === 'function' ? (portalUrl() || '') : String(portalUrl || '');
  const { params, skipped } = C.prepareCookies(cookies, { portalUrl: pUrl, filter: cookieFilter });
  const failedCookies = await writeSessionCookies(ses, params);

  const listeners = new Set();
  const emit = msg => { for (const fn of [...listeners]) { try { fn(msg); } catch { /* 隔离单个监听器异常 */ } } };

  let downloadPolicy = 'deny';
  let downloadPath = '';
  const activeDownloads = new Map();
  const onWillDownload = (_event, item) => {
    const guid = crypto.randomUUID();
    if (downloadPolicy !== 'allow') {
      try { item.cancel(); } catch { /* 已取消 */ }
      return;
    }
    if (downloadPath) {
      const path = require('node:path');
      try { item.setSavePath(path.join(downloadPath, item.getFilename() || guid)); } catch { /* 沿用默认 */ }
    }
    activeDownloads.set(guid, item);
    emit({ method: 'Browser.downloadWillBegin', params: { guid, url: item.getURL?.() || '', suggestedFilename: item.getFilename?.() || '' } });
    item.on?.('updated', (_e, state) => {
      emit({ method: 'Browser.downloadProgress', params: { guid, state: state === 'interrupted' ? 'canceled' : 'inProgress', receivedBytes: item.getReceivedBytes?.() || 0, totalBytes: item.getTotalBytes?.() || 0 } });
    });
    item.once?.('done', (_e, state) => {
      activeDownloads.delete(guid);
      emit({ method: 'Browser.downloadProgress', params: { guid, state: state === 'completed' ? 'completed' : 'canceled', receivedBytes: item.getReceivedBytes?.() || 0, totalBytes: item.getTotalBytes?.() || 0 } });
    });
  };
  ses.on?.('will-download', onWillDownload);

  const parent = ensureHiddenOwner(BaseWindow);
  const win = new BrowserWindow(hiddenBrowserWindowOptions({
    parent,
    width: 1280,
    height: 840,
    title: 'AI HUB-H W3 Background Task',
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
      devTools: false,
    },
  }));
  try { win.setSkipTaskbar?.(true); } catch {}
  win._isHiddenBuiltinWindow = true;
  win.webContents.setAudioMuted?.(true);
  trackBuiltinWindow(win);
  win.webContents.setWindowOpenHandler?.(({ url }) => {
    if (/^https?:/i.test(url) && !win.isDestroyed()) void win.loadURL(url).catch(() => {});
    return { action: 'deny' };
  });

  const sessionId = `S-${contextId}`;
  let closed = false;
  let dbgAttached = false;
  const dbg = win.webContents.debugger;
  const onMessage = (_ev, method, msgParams) => {
    if (!closed) emit({ method, params: msgParams, sessionId });
  };

  async function close() {
    if (closed) return;
    closed = true;
    for (const item of activeDownloads.values()) { try { item.cancel(); } catch {} }
    activeDownloads.clear();
    try { ses.removeListener?.('will-download', onWillDownload); } catch {}
    try { dbg.removeListener('message', onMessage); } catch {}
    try { if (dbgAttached && dbg.isAttached()) dbg.detach(); } catch {}
    safeDestroyWindow(win, { hidden: true });
    await ses.clearStorageData().catch(() => {});
    await ses.clearAuthCache?.().catch(() => {});
    const guard = sessionConfigs.get(ses);
    if (guard) guard.readerHome = null;
    releaseEphemPartition(partition);
    if (getBuiltinWindows().length === 0) destroyHiddenOwner();
  }

  try {
    await win.loadURL('about:blank').catch(() => {});
    if (signal?.aborted) {
      await close();
      throw Object.assign(new Error('已取消'), { code: 'ABORT_ERR' });
    }
    if (!dbg.isAttached()) {
      dbg.attach('1.3');
      dbgAttached = true;
    }
    dbg.on('message', onMessage);
    win.once('closed', () => { void close(); });
    if (blockXgate) {
      const patterns = ['*://localhost:18080/*', '*://127.0.0.1:18080/*', '*://[::1]:18080/*', '*://localhost:63735/*', '*://127.0.0.1:63735/*', '*://[::1]:63735/*']
        .map(urlPattern => ({ urlPattern }));
      await dbg.sendCommand('Fetch.enable', { patterns }).catch(() => {});
      listeners.add(m => {
        if (m.method === 'Fetch.requestPaused') {
          void dbg.sendCommand('Fetch.failRequest', { requestId: m.params.requestId, errorReason: 'ConnectionRefused' }).catch(() => {});
        }
      });
    }
  } catch (e) {
    await close();
    throw e;
  }

  return {
    sessionId,
    contextId,
    cookiesSet: params.length - failedCookies,
    cookiesFailed: failedCookies,
    cookiesSkipped: skipped,
    async send(method, cmdParams = {}, ms = 15000) {
      if (closed || win.isDestroyed()) return { closed: true };
      const limitMs = Math.max(500, Number(ms) || 15000);
      let timer = null;
      let onWinClosed = null;
      try {
        const res = await Promise.race([
          dbg.sendCommand(method, cmdParams),
          new Promise(resolve => { timer = setTimeout(() => resolve({ __hubTimeout: true }), limitMs); timer.unref?.(); }),
          new Promise(resolve => { onWinClosed = () => resolve({ __hubClosed: true }); win.once('closed', onWinClosed); }),
        ]);
        if (res && res.__hubTimeout) return { timeout: true };
        if (res && res.__hubClosed) return { closed: true };
        return { result: res ?? {} };
      } catch (e) {
        if (closed || win.isDestroyed()) return { closed: true };
        return { error: { message: String(e?.message || e) } };
      } finally {
        if (timer) clearTimeout(timer);
        if (onWinClosed) { try { win.removeListener('closed', onWinClosed); } catch {} }
      }
    },
    async browserSend(method, cmdParams = {}) {
      if (closed) return { closed: true };
      if (method === 'Browser.setDownloadBehavior') {
        downloadPolicy = cmdParams.behavior === 'allow' || cmdParams.behavior === 'allowAndName' ? 'allow' : 'deny';
        downloadPath = String(cmdParams.downloadPath || '');
        return { result: {} };
      }
      if (method === 'Browser.cancelDownload') {
        const item = activeDownloads.get(cmdParams.guid);
        if (item) { try { item.cancel(); } catch {} activeDownloads.delete(cmdParams.guid); }
        return { result: {} };
      }
      return { error: { message: 'not allowed' } };
    },
    on: fn => listeners.add(fn),
    off: fn => listeners.delete(fn),
    readCookies: () => readSessionCookies(ses),
    get closed() { return closed || win.isDestroyed(); },
    close,
  };
}

module.exports = {
  PERSIST_PARTITION,
  FORUM_PARTITION,
  SPES_PORTS,
  configureW3AppSwitches,
  guardW3Session,
  isLoopbackHost,
  isStrictLoopbackCertHost,
  allowedLoginOrigin,
  toElectronCookieDetails,
  fromElectronCookie,
  seedPersistCookies,
  readPersistCookies,
  clearPersistPartition,
  openBuiltinEphemeralPage,
  launchBuiltinW3Browser,
  getBuiltinWindows,
  destroyHiddenOwner,
  hiddenBrowserWindowOptions,
  _ephemPoolStats,
};
