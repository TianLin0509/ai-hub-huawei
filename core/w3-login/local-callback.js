'use strict';
// w3 登录：默认浏览器同父域回传（2026-12-09，P0；安全审查返工同日）：无免密员工零密码、免 Edge 子进程。
// 做法（复刻内源 WePunch 的同父域回调）：公司 DNS 把 localhost.<公司域> 解析到 127.0.0.1；
// Hub 在本机起一次性回调端口，用户点「登录」时用默认浏览器打开 http://localhost.<域>:<端口>/w3-login/<nonce>，
// 浏览器会把 .<域> 的单点 Cookie 一起带过来——已登录的秒过；没登录就跳公司登录页，用户在自己日常的浏览器里
// 输密码 / 扫码 / MFA，登录站跳回本端口时 Hub 收下 Cookie，再用门户账号接口核验一次。
// 边界：
//   - 只在用户点击时触发（start 必须带 userInitiated:true），从不在后台自动弹浏览器；
//   - 端口随机、只绑 127.0.0.1；路径带 128 位一次性 nonce；校验 Host 头防 DNS 重绑；只收一次，成功、超时、取消都立刻关端口；
//   - 只收名字在白名单里的单点 Cookie（ACCEPT 表，按绿区真机 Set-Cookie 属性定）：浏览器的 Cookie 请求头不带属性，
//     也不按端口隔离，会混进本机其它端口的 Cookie；白名单外的一律丢弃、不外发；同名出现两次（来源不明）整次作废；
//     交出去的属性（整域、路径、HttpOnly）按表恢复，不把服务端的 HttpOnly Cookie 降级；
//   - 不读、不存、不注入密码；页面与日志都不回显任何 Cookie 值；
//   - 已知限制：带 Secure 属性的 Cookie 不会经 http 回传；浏览器若给 localhost.<域> 走了代理，Cookie 会经过该代理（灰度说明里写明）。
const http = require('http');
const crypto = require('crypto');
const dns = require('dns');
const { nodeRequest, ACCOUNT_PATH } = require('./http');

const LOGIN_MAX_MS = 5 * 60000;
const SILENT_HEADLESS_MAX_MS = 10000;
const MAX_ENTRY_HITS = 4; // 同一 nonce 最多进来几次（防登录站与回调互相跳成死循环）

// 回传白名单：名字 → 交给登录资料时恢复的属性（整域 .<域>、路径 /、非 Secure——Secure 的本来就带不回来）。
// 依据：绿区真机 12-09（tests/real-w3-cookie-attrs-probe.js，xGate 免密登录后读全部 Cookie 属性）：
//   登录站在 .<域> 上种的单点 Cookie 共 7 个，属性全部是「整域、路径 /、HttpOnly、会话」——即下表；
//   门户账号接口：这 7 个里 hwsso_login + hwssot3 + login_sid 三个一起即可认出，单独任一个都不行，留一法只有 hwsso_login 不可少；
//   其余 4 个（hwssot、login_uid、suid、login_logFlag）原 Edge 路线一直带着，考勤 / 会议室等站点可能要看，一并收、同样恢复 HttpOnly。
//   不收：lang、idss_cid、env_token（非 HttpOnly、页面脚本自己写的，不是单点凭据）；x_login_csrf_token（Secure，http 带不回）。
const ACCEPT = {
  hwsso_login: { httpOnly: true },
  hwssot3: { httpOnly: true },
  login_sid: { httpOnly: true },
  hwssot: { httpOnly: true },
  login_uid: { httpOnly: true },
  suid: { httpOnly: true },
  login_logFlag: { httpOnly: true },
};

const REASONS = {
  'cb-dns': '这台电脑解析不到 localhost.<域>（不在公司网络或 DNS），改用软件内登录窗口',
  'cb-port': '本机回调端口没起来',
  'cb-not-user': '只能由用户点击「登录」触发',
  'cb-busy': '已有一个浏览器登录在进行中',
  'cb-open-failed': '没能打开默认浏览器',
  'cb-no-cookie': '浏览器回来了，但没带回 w3 单点登录（可能被浏览器的安全设置拦下）',
  'cb-loop': '登录页与回调来回跳转，没能完成登录',
  timeout: '5 分钟没完成登录，已超时',
  cancelled: '登录已取消',
};

const isLoopback4 = a => a === '127.0.0.1'; // 只认 127.0.0.1：本端口只听它（127.0.0.2 之类连不通）
const DOMAIN_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

// 前置检查：localhost.<域> 的全部解析结果都必须是 127.0.0.1（允许同时有 ::1），支持 AbortSignal 即时取消。
async function checkLocalhostDns({ domain = '', lookup = dns.promises.lookup, timeoutMs = 1500, signal = null } = {}) {
  const host = `localhost.${domain}`;
  if (!DOMAIN_RE.test(String(domain))) return { ok: false, host };
  if (signal?.aborted) return { ok: false, host, aborted: true };
  let timer = null;
  let onAbort = null;
  try {
    const budget = Math.max(50, Number(timeoutMs) || 1500);
    const list = await Promise.race([
      Promise.resolve().then(() => lookup(host, { all: true })),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error('dns timeout')), budget);
        timer.unref?.();
      }),
      ...(signal ? [new Promise((_, rej) => {
        onAbort = () => rej(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }));
        signal.addEventListener('abort', onAbort, { once: true });
      })] : []),
    ]);
    if (signal?.aborted) return { ok: false, host, aborted: true };
    const addrs = (Array.isArray(list) ? list : [list]).map(x => (typeof x === 'string' ? x : x && x.address)).filter(Boolean);
    const ok = addrs.length > 0 && addrs.every(a => isLoopback4(a) || a === '::1') && addrs.some(isLoopback4);
    return { ok, host };
  } catch (e) {
    return { ok: false, host, ...(signal?.aborted || e?.code === 'ABORT_ERR' ? { aborted: true } : {}) };
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

// 门户地址 → 公司域（门户在 w3.<域> 上才有意义）；登录中心与主进程的 openExternal 守卫共用。
function portalDomain(portalUrl) {
  let host = '';
  try { host = new URL(String(portalUrl || '')).hostname.toLowerCase(); } catch { return ''; }
  const m = /^w3\.(.+)$/.exec(host);
  return m && DOMAIN_RE.test(m[1]) ? m[1] : '';
}

// 主进程 openExternal 守卫：只放行本次回调地址的形状（审查 P1-2）。
function isCallbackUrl(url, domain) {
  if (!DOMAIN_RE.test(String(domain || ''))) return false;
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  const port = Number(u.port);
  // 规范化后必须与原串一字不差（复审 P2-1）：拒绝大小写、反斜杠、多余点、默认端口省略等「解析后才合法」的变体。
  return u.href === String(url) && u.protocol === 'http:' && !u.username && !u.password && !u.search && !u.hash
    && u.hostname === `localhost.${domain}` && Number.isInteger(port) && port >= 1024 && port <= 65535
    && /^\/w3-login\/[0-9a-f]{32}$/.test(u.pathname);
}

// 浏览器带来的 Cookie 请求头 → 白名单内的 { name: value }；同名重复（来源不明）返回 null。
function pickAccepted(cookieHeader, accept = ACCEPT) {
  const out = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const p = part.trim();
    const i = p.indexOf('=');
    if (i <= 0) continue;
    const name = p.slice(0, i).trim();
    if (!Object.prototype.hasOwnProperty.call(accept, name)) continue;
    if (Object.prototype.hasOwnProperty.call(out, name)) return null;
    out[name] = p.slice(i + 1).trim();
  }
  return out;
}

// 交给登录资料的 CDP 形 Cookie：整域、路径 /、按白名单表恢复 HttpOnly、会话 Cookie。
function toCdpCookies(picked, domain, accept = ACCEPT) {
  return Object.entries(picked).map(([name, value]) => ({ name, value, domain: '.' + domain, path: '/', secure: false,
    httpOnly: !!accept[name].httpOnly, session: true, expires: -1 }));
}

function page(title, text) {
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>
<body style="font:15px/1.7 'Microsoft YaHei',sans-serif;background:#f4f6f9;color:#1f2733;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<div style="background:#fff;padding:28px 36px;border-radius:8px;max-width:460px"><h2 style="margin:0 0 8px;font-size:18px">${esc(title)}</h2><p style="margin:0">${esc(text)}</p></div>
<script>setTimeout(function(){try{window.close()}catch(e){}},600)</script></body>`;
}

let active = null; // 同一时间只允许一个回调登录

// 发起一次本地回调登录。opts：
//   - 手动默认浏览器模式：userInitiated:true + openExternal(url)（绝不在后台自动弹默认浏览器）；
//   - 后台无头静默免密模式：headlessSilent:true + openHeadless(url)（仅由无头空白浏览器模块调用，物理隔离 openExternal）；
//   domain（必填，公司域）、timeoutMs（默认 5 分钟 / 无头模式 10 秒）、request（核验用传输，测试注入）、lookup（DNS，测试注入）、
//   listenHost（默认 127.0.0.1）、log、signal、onOpened(info)。
// 返回 Promise<{ layer:2, ok, outcome:'ok'|'need-login'|'error', reason, ms, cookies?, fallback, xgate:'unknown', silent? }>。
async function startLocalCallbackLogin(opts = {}) {
  const t0 = Date.now();
  const domain = String(opts.domain || '').toLowerCase(); // 公司域由调用方传入（登录中心从门户地址推出），不写死
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const request = opts.request || nodeRequest;
  const signal = opts.signal || null;
  const headlessSilent = opts.headlessSilent === true;
  const portalOrigin = `https://w3.${domain}`;
  const loginOrigin = `https://login.${domain}`;
  const finish = (outcome, reason, extra = {}) => {
    const r = { layer: 2, ok: outcome === 'ok', outcome, reason, fallback: outcome !== 'ok' && !['cancelled', 'timeout', 'cb-busy', 'cb-not-user'].includes(reason), ms: Date.now() - t0, xgate: 'unknown', ...(headlessSilent ? { silent: true } : {}), ...extra };
    log(`${headlessSilent ? 'silent-callback' : 'callback'} ${outcome} ${reason || ''} ${r.ms}ms`.trim());
    return r;
  };
  if (!headlessSilent && opts.userInitiated !== true) return finish('error', 'cb-not-user');
  if (signal?.aborted) return finish('error', 'cancelled');
  if (active) return finish('error', 'cb-busy');
  const openUrl = headlessSilent ? opts.openHeadless : opts.openExternal;
  if (typeof openUrl !== 'function') return finish('error', 'cb-open-failed');

  // 先占住单实例锁再做异步 DNS（审查 P1-4：否则两次并发都能越过上面的 active 检查）；
  // DNS 阶段同步响应取消信号并立即释放单实例锁，避免慢 DNS 期间手动登录抢占误报 cb-busy。
  const session = { done: false };
  active = session;
  const release = () => { if (active === session) active = null; };
  const onPreAbort = () => { if (!session.done) { session.done = true; release(); } };
  signal?.addEventListener('abort', onPreAbort, { once: true });
  const dnsTimeoutMs = opts.dnsTimeoutMs ? Math.min(1500, Math.max(50, Number(opts.dnsTimeoutMs))) : (opts.timeoutMs ? Math.min(1500, Math.max(50, Number(opts.timeoutMs))) : 1500);
  const dnsCheck = await checkLocalhostDns({ domain, lookup: opts.lookup, timeoutMs: dnsTimeoutMs, signal });
  signal?.removeEventListener('abort', onPreAbort);
  if (session.done || active !== session || signal?.aborted || dnsCheck.aborted) {
    session.done = true;
    release();
    return finish('error', 'cancelled');
  }
  if (!dnsCheck.ok) { session.done = true; release(); return finish('error', 'cb-dns'); }

  const nonce = crypto.randomBytes(16).toString('hex');
  const base = `/w3-login/${nonce}`;

  return new Promise(resolve => {
    let port = 0, entryHits = 0, timer = null, verifying = false;
    const verifyAbort = new AbortController(); // 取消 / 结束时中止在途的核验请求
    const server = http.createServer();
    const sockets = new Set();
    server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    const close = () => {
      try { server.close(); } catch { /* 已关 */ }
      setTimeout(() => { for (const s of sockets) { try { s.destroy(); } catch { /* 已关 */ } } }, 300).unref?.();
    };
    const settle = r => {
      if (session.done) return;
      session.done = true;
      release();
      timer?.cancel();
      if (signal) signal.removeEventListener?.('abort', onAbort);
      try { verifyAbort.abort(); } catch { /* 已中止 */ }
      close();
      resolve(r);
    };
    const onAbort = () => settle(finish('error', 'cancelled'));
    const send = (res, code, html, headers = {}) => {
      res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', Connection: 'close', ...headers });
      res.end(html || '');
    };

    // 只用白名单 Cookie 核验门户账号接口；交出去的 Cookie 也只来自白名单。
    async function verifyCookies(cookieHeader) {
      const picked = pickAccepted(cookieHeader);
      if (!picked || !Object.keys(picked).length) return { ok: false, empty: true };
      try {
        const res = await request({ url: `${portalOrigin}${ACCOUNT_PATH}`, method: 'GET', timeoutMs: 8000, signal: verifyAbort.signal,
          headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest', Cookie: Object.entries(picked).map(([k, v]) => `${k}=${v}`).join('; ') } });
        let a = null; try { a = JSON.parse(res.text); } catch { a = null; }
        return { ok: res.status === 200 && !!(a && a.uid), picked };
      } catch (e) { return { ok: false, netError: e && e.code ? String(e.code) : 'ERR' }; }
    }

    server.on('request', async (req, res) => {
      if (session.done) { send(res, 410, page('这次登录已结束', '请回到 HUB-H 重新点「登录」。')); return; }
      const expectHost = `localhost.${domain}:${port}`;
      const hostHdr = String(req.headers.host || '').toLowerCase();
      if (hostHdr !== expectHost && hostHdr !== `127.0.0.1:${port}`) { send(res, 421, ''); return; }
      if (req.method !== 'GET') { send(res, 405, ''); return; }
      const path = String(req.url || '').split('?')[0];
      if (path !== base && path !== `${base}/back`) { send(res, 404, ''); return; }
      if (hostHdr !== expectHost) { send(res, 400, page('地址不对', '请从 HUB-H 里点「登录」重新打开。')); return; }
      if (verifying) { send(res, 409, page('正在确认登录', '请稍候，HUB-H 正在确认……')); return; }
      entryHits += 1;
      verifying = true;
      let v;
      try { v = await verifyCookies(req.headers.cookie); } finally { verifying = false; }
      if (session.done) { send(res, 410, page('这次登录已结束', '请回到 HUB-H 重新点「登录」。')); return; }
      if (v.ok) {
        send(res, 200, page('w3 登录完成', '已把登录状态交给 HUB-H，页面将自动关闭；如浏览器未自动关闭，直接关掉此标签页即可。'));
        settle(finish('ok', '', { cookies: toCdpCookies(v.picked, domain), hits: entryHits }));
        return;
      }
      if (v.netError) {
        send(res, 502, page('连不上 w3 门户', 'HUB-H 会改用软件内登录窗口再试一次；这个页面可以关掉了。'));
        settle(finish('error', 'network', { hits: entryHits }));
        return;
      }
      if (path === `${base}/back` || entryHits >= MAX_ENTRY_HITS) {
        // 登录站已经跳回来了还是核验不过：多半是 Secure Cookie 不经 http 回传，交给下一层。
        send(res, 200, page('没能把登录交给 HUB-H', '浏览器里已登录，但登录状态没能带回 HUB-H。HUB-H 会改用软件内登录窗口；这个页面可以关掉了。'));
        settle(finish('error', entryHits >= MAX_ENTRY_HITS && path !== `${base}/back` ? 'cb-loop' : 'cb-no-cookie', { hits: entryHits }));
        return;
      }
      const back = `http://${expectHost}${base}/back`;
      send(res, 302, '', { Location: `${loginOrigin}/login1/?redirect=${encodeURIComponent(back)}` });
    });

    const portFailed = () => { if (!session.done) settle(finish('error', 'cb-port')); };
    server.on('error', portFailed);
    timer = require('./awake-time').after(() => settle(finish('need-login', 'timeout')), opts.timeoutMs || (headlessSilent ? SILENT_HEADLESS_MAX_MS : LOGIN_MAX_MS));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    const listening = async () => {
      if (session.done) { close(); return; }
      try { port = server.address().port; } catch { portFailed(); return; }
      const url = `http://localhost.${domain}:${port}${base}`;
      try {
        await openUrl(url);
        if (session.done) return;
        log(`${headlessSilent ? 'silent-callback' : 'callback'} opened port=${port}`);
        try { opts.onOpened?.({ port }); } catch { /* 界面回调失败不影响登录 */ }
      } catch { settle(finish('error', 'cb-open-failed')); }
    };
    try { server.listen({ host: opts.listenHost || '127.0.0.1', port: 0, exclusive: true }, listening); }
    catch { portFailed(); }
  }).catch(() => finish('error', 'cb-port')).finally(release);
}

function isActive() { return !!active; }
function reasonText(key) { return REASONS[key] || ''; }

module.exports = { startLocalCallbackLogin, checkLocalhostDns, portalDomain, isCallbackUrl, pickAccepted, toCdpCookies, isActive, reasonText, ACCEPT, REASONS, LOGIN_MAX_MS };
