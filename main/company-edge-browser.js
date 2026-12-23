'use strict';
const CENTER_OK = Symbol('centerOk'); // 只给登录中心看的取数成功标记（见 withPage）
// 起因：Hub 自己的浏览器窗口是全新的浏览器资料，公司的安全终端免密登录在里面常常不生效，同事要反复手动登录；
// 而把 Edge 默认用户的登录状态（Local State + Cookies + Preferences）复制到临时目录后，经公司统一登录入口进站，
// 三个站点（门户首页、稼先、心声）都能自动登录并跳回（考勤从 2026-11-07 起就这么取，见 company-attendance-edge.js）。
//   - 不改用户自己的 Edge 资料，不弹窗（--headless=new + windowsHide）；
//   - 一次同步要开十来个页面：Edge 进程留着复用，闲置一会儿再结束并删掉临时目录。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { collectScript, clickScript, DETAIL_SCRIPT } = require('./company-forum-browser');
const { copyProfile, OWNER_FILE } = require('./company-attendance-edge');
const { launchHeadlessEdge, LOGIN_PAGE_ARGS } = require('./edge-headless');
const { getChildLifecycle } = require('../core/child-lifecycle');

const LOGIN_WORDS = /账号登录|扫码登录|密码登录|统一身份认证|统一认证|请输入(?:账号|密码|工号)|忘记密码/;
const delay = ms => new Promise(r => setTimeout(r, ms));
const within = (p, ms, fallback) => Promise.race([p, delay(ms).then(() => fallback)]);
const hostOf = u => { try { return new URL(u).host; } catch { return ''; } };
// 临时目录里是 Edge 登录状态的副本（含 Cookie）。Hub 被强退、崩溃或退出时来不及删，会一直留在 %TEMP%
// （2026-11-17 用户反馈：陈旧 user-data-dir 累积）。下次启动无头 Edge 前，把超过 STALE_MS 的旧副本删掉。
// 在用的目录一个文件也不能删（r38b 审查：递归删在碰到被锁文件前，已经把没锁的 Preferences 删掉了），所以删之前两道确认：
//   1. 建它的 Hub 进程（hub-owner.json 里的 pid）还活着：不动；
//   2. 先把整个目录改名：Windows 上目录里有文件被别的进程打开时改名会失败，说明还在用，跳过、一个文件都不碰；
//      改名成功才递归删改名后的目录（新路径没有进程认识，不会被删到一半时又被用起来）。
// 考勤（company-attendance-edge.js）的副本同样处理。
const STALE_PREFIXES = ['hub-posts-', 'hub-attendance-', 'hub-w3-', 'hub-edge-']; // 门户待办（hub-w3）的副本以前没人回收（2026-11-19 补）
const STALE_MS = 6 * 3600000; // 一次同步或考勤只要几分钟；留足余量，不碰还在用的副本
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function ownerAlive(full) {
  try { return pidAlive(Number(JSON.parse(fs.readFileSync(path.join(full, OWNER_FILE), 'utf8')).pid)); } catch { return false; }
}
function sweepStale({ dir = os.tmpdir(), now = Date.now(), staleMs = STALE_MS, keep = '', logger = console } = {}) {
  let removed = 0, names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (!STALE_PREFIXES.some(prefix => name.startsWith(prefix))) continue;
    const full = path.join(dir, name);
    if (keep && path.resolve(full) === path.resolve(keep)) continue;
    try {
      const st = fs.statSync(full);
      if (!st.isDirectory() || now - st.mtimeMs < staleMs) continue;
      if (ownerAlive(full)) continue;
      const moved = `${full}-sweep${process.pid}x${Math.random().toString(36).slice(2, 8)}`;
      fs.renameSync(full, moved); // 失败（EBUSY/EPERM/EACCES）= 还有文件被占着：整个目录原样留着
      fs.rmSync(moved, { recursive: true, force: true });
      removed += 1;
    } catch { /* 正被占用或没权限：下次再试 */ }
  }
  if (removed) logger.info?.(`[company-forum] 清掉 ${removed} 个陈旧的 Edge 临时目录`);
  return removed;
}

function createEdgeBrowser({ logger = console, env = process.env, idleMs = 20000, maxLifeMs = 20 * 60000, lifecycle = getChildLifecycle() } = {}) {
  let inst = null, idleTimer = null, busy = Promise.resolve(), inPage = 0, starting = null;

  // 起 Edge 走统一层：先拿名额（和门户待办、考勤共用，默认同时 1 个），登记 PID，最长 20 分钟后强收。
  async function start(waitMs) {
    sweepStale({ logger });
    // 帖子三站都要过公司登录页拿免密票据：带上放行本机网络访问的参数（2026-12-09，280 用户报心声/稼先免密一直不成）。
    return launchHeadlessEdge({ purpose: '帖子取数', tag: 'hub-posts', env, logger, lifecycle, maxLifeMs, waitMs, extraArgs: [...LOGIN_PAGE_ARGS],
      prepare: tmp => { copyProfile(tmp, env); } }); // 拷不到就用空白资料，靠单点登录与免密（2026-12-06 修：以前直接放弃）
  }
  // 按进程号结束整棵 Edge 进程树（只动自己启动的这一个），再删临时目录（登录状态副本），交还名额。
  async function kill(cur) { if (cur) await cur.close(); }
  // Hub 退出时同步收尾：before-quit 不等异步任务，异步删目录会被进程退出打断（临时目录就是这样留下的）。
  function stopSync() {
    clearTimeout(idleTimer); idleTimer = null;
    const cur = inst; inst = null;
    if (cur) cur.closeSync();
  }
  async function stop() { clearTimeout(idleTimer); idleTimer = null; const cur = inst; inst = null; if (cur) await kill(cur); }
  // 别的功能在排队、或内存紧张时：闲着（没有页面在用）就立刻收掉，不等 20 秒闲置。
  lifecycle.onIdleClose?.(() => { if (inst && !inPage) void stop(); });

  // 2026-12-06 w3 登录中心：开着时先在它的临时页面里跑（带 w3 单点登录、令牌不落盘）；它起不来就用自己的 Edge；
  // 它判「需要登录」时再用自己的 Edge（复制本机登录态）试一次；用户已退出 w3 登录（暂停）时不再自动登录。
  async function withPage(api, fn) {
    const { getCenter, canFallback, pausedResult, BUSY_EDGE_WAIT_MS } = require('./w3-login-route');
    const center = getCenter();
    if (!center) return withOwnPage(api, fn);
    // 登录中心只认结果里的 ok 来判断「取数成功、该确认登录」（复审 P1-3）：这里补上，返回给调用方前再去掉，不改原结果形状。
    const r = await center.withPage({ feature: 'edge-page' }, async page => {
      const x = await onCenterPage(page, api, fn);
      return x && typeof x === 'object' && !('ok' in x) ? { ...x, ok: !x.needsLogin, [CENTER_OK]: true } : x;
    });
    if (r && r[CENTER_OK]) { delete r.ok; delete r[CENTER_OK]; }
    const closed = canFallback(r, { readOnly: true }) && (r.busy || await center.closeIdle() !== false);
    if (r?.paused || pausedResult(center)) return { finalUrl: '', textLength: 0, text: '', links: [], sections: [], needsLogin: true, paused: true, json: [], via: 'edge' };
    if (closed) {
      return withOwnPage(api, fn, r.busy ? BUSY_EDGE_WAIT_MS : undefined);
    }
    if (r?.unavailable || r?.launchFailed || r?.aborted || r?.busy) throw new Error(r.error || 'Edge 没有打开页面');
    return r;
  }
  async function onCenterPage(page, api, fn) {
    const watch = new Map(), out = [];
    const send = (method, params = {}) => within(page.send(method, params, 8000), 8000, null);
    const onEv = async m => {
      if (m.method === 'Network.responseReceived') {
        const r = m.params.response || {};
        if (/json/i.test(r.mimeType || '') && (!api || api.test(r.url || ''))) watch.set(m.params.requestId, { url: r.url, status: r.status });
      } else if (m.method === 'Network.loadingFinished' && watch.has(m.params.requestId)) {
        const meta = watch.get(m.params.requestId); watch.delete(m.params.requestId);
        if (m.params.encodedDataLength > 3e6) return;
        const b = await send('Network.getResponseBody', { requestId: m.params.requestId });
        try {
          const text = b.result.base64Encoded ? Buffer.from(b.result.body, 'base64').toString('utf8') : b.result.body;
          out.push({ ...meta, json: JSON.parse(text) });
        } catch { /* 不是 JSON */ }
      }
    };
    page.on(onEv);
    try {
      const run = async script => {
        if (page.closed) throw new Error('读取页面已关闭');
        return (await send('Runtime.evaluate', { expression: script, returnByValue: true }))?.result?.result?.value ?? null;
      };
      await send('Network.enable'); await send('Page.enable');
      return await fn({ send, run, out, beforeYield: page.beforeYield });
    } finally { page.off(onEv); }
  }
  // 开一个新标签页，接上调试协议；api 匹配的 JSON 响应收进 out。
  async function withOwnPage(api, fn, waitMs) {
    for (;;) {
      try { return await ownAttempt(api, fn, waitMs); }
      catch (e) {
        if (e.code !== 'EDGE_YIELDED') throw e;
        if (require('./w3-login-route').pausedResult(require('./w3-login-route').getCenter())) throw new Error('已退出登录');
        waitMs = undefined;
      }
    }
  }
  async function ownAttempt(api, fn, waitMs) {
    clearTimeout(idleTimer); idleTimer = null;
    inPage += 1;
    let target = null, ws = null, port = 0, edge;
    try {
      if (inst && inst.closed) { await kill(inst); inst = null; }
      if (!inst) { starting = starting || start(waitMs); try { inst = await starting; } finally { starting = null; } }
      edge = inst;
      port = edge.port;
      target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT', signal: AbortSignal.timeout(10000) })).json();
      ws = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('连接无头 Edge 超时')), 10000);
        ws.onopen = () => { clearTimeout(t); resolve(); }; ws.onerror = () => { clearTimeout(t); reject(new Error('连接无头 Edge 失败')); };
      });
      let id = 0;
      const pending = new Map(), watch = new Map(), out = [];
      const send = (method, params = {}) => within(new Promise(resolve => { id += 1; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); }), 8000, null);
      ws.onmessage = async ev => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
        if (m.method === 'Network.responseReceived') {
          const r = m.params.response || {};
          if (/json/i.test(r.mimeType || '') && (!api || api.test(r.url || ''))) watch.set(m.params.requestId, { url: r.url, status: r.status });
        } else if (m.method === 'Network.loadingFinished' && watch.has(m.params.requestId)) {
          const meta = watch.get(m.params.requestId); watch.delete(m.params.requestId);
          if (m.params.encodedDataLength > 3e6) return;
          const b = await send('Network.getResponseBody', { requestId: m.params.requestId });
          try {
            const text = b.result.base64Encoded ? Buffer.from(b.result.body, 'base64').toString('utf8') : b.result.body;
            out.push({ ...meta, json: JSON.parse(text) });
          } catch { /* 不是 JSON */ }
        }
      };
      const run = async script => {
        if (edge.closed) throw new Error('读取页面已关闭');
        return (await send('Runtime.evaluate', { expression: script, returnByValue: true }))?.result?.result?.value ?? null;
      };
      await send('Network.enable'); await send('Page.enable');
      const result = await fn({ send, run, out, beforeYield: edge.beforeYield });
      if (edge.yielded && (result?.needsLogin || result?.ok === false)) throw new Error('稍后继续');
      return result;
    } catch (e) {
      if (edge?.yielded) throw Object.assign(new Error('后台读取稍后继续'), { code: 'EDGE_YIELDED' });
      throw e;
    } finally {
      try { ws?.close(); } catch { /* 已关 */ }
      if (target?.id && port) { try { await within(fetch(`http://127.0.0.1:${port}/json/close/${target.id}`), 3000, null); } catch { /* 进程已退 */ } }
      inPage -= 1;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { void stop(); }, idleMs);
      idleTimer.unref?.();
    }
  }
  // 等页面安定：正文长度连续两次（间隔 1.5 秒）不变且不为空，最多 maxMs；until 给了且对应接口已截到时提前结束。
  async function settle({ run, out }, { minMs = 2500, maxMs = 25000, until = null } = {}) {
    const start = Date.now();
    let last = -1, same = 0;
    await delay(minMs);
    while (Date.now() - start < maxMs) {
      if (until && out.some(r => until.test(String(r.url)))) { await delay(500); return; }
      const n = await run('document.body ? document.body.innerText.length : 0');
      if (typeof n === 'number' && n > 0 && n === last) { same += 1; if (same >= 2) return; } else same = 0;
      last = n;
      await delay(1500);
    }
  }
  // 还停在登录页：不在目标站点上（统一登录入口），或页面是登录表单的字样。
  const onLogin = (p, base) => !p || (!!hostOf(base) && hostOf(p.finalUrl) !== hostOf(base)) || (LOGIN_WORDS.test(String(p.text).slice(0, 3000)) && p.textLength < 4000);
  function serial(fn) { const p = busy.then(fn, fn); busy = p.catch(() => {}); return p; }

  // 参数与返回同 company-forum-browser.js 的 capture；多一个 until（见 settle）。
  // 免密登录要先到登录页、验证、再跳回（公司真机 9–40 秒），登录页上至少等 40 秒才判「需要登录」。
  function capture({ url, base = '', clickText = '', clickUnless = null, sections = [], api = null, maxMs = 25000, loginGraceMs = 0, until = null }) {
    return serial(() => withPage(api, async page => {
      const grace = Math.max(loginGraceMs, 40000);
      // 打不开时 Page.navigate 带回网络错误码（如 net::ERR_PROXY_CONNECTION_FAILED），写进本机诊断，区分网络/代理与登录问题（2026-12-09）。
      const nav = await page.send('Page.navigate', { url });
      const navError = String(nav?.result?.errorText || '').slice(0, 60);
      await settle(page, { maxMs, until });
      let p = await page.run(collectScript(sections));
      const since = Date.now();
      while (onLogin(p, base) && Date.now() - since < grace) { await delay(2000); p = await page.run(collectScript(sections)); }
      if (onLogin(p, base)) return { ...(p || { finalUrl: url, textLength: 0, text: '', links: [], sections: [] }), needsLogin: true, json: [], via: 'edge', ...(navError ? { navError } : {}) };
      if (Date.now() - since > 1500) { await settle(page, { minMs: 1500, maxMs, until }); p = await page.run(collectScript(sections)) || p; }
      const haveData = clickUnless && page.out.some(r => clickUnless.test(String(r.url)));
      if (clickText && !haveData && await page.run(clickScript(clickText))) { await settle(page, { minMs: 2000, maxMs: 15000 }); p = await page.run(collectScript(sections)) || p; }
      await delay(300);
      return { ...p, needsLogin: false, json: page.out.slice(0, 80), via: 'edge' };
    }));
  }
  function detail({ url, base = '', api = null, maxMs = 20000 }) {
    return serial(() => withPage(api, async page => {
      await page.send('Page.navigate', { url });
      await settle(page, { maxMs });
      let p = await page.run(DETAIL_SCRIPT);
      // 详情页偶尔也要过一次登录入口：停在别的域名时再等一会儿。
      const since = Date.now();
      while (p && base && hostOf(p.finalUrl) !== hostOf(base) && Date.now() - since < 30000) { await delay(2000); p = await page.run(DETAIL_SCRIPT); }
      p = p || { finalUrl: url, text: '', textLength: 0 };
      return { ...p, needsLogin: onLogin(p, base), json: page.out.slice(0, 20), via: 'edge' };
    }));
  }
  // 在已登录的站点页面里跑一段异步脚本（头版第 2 期取跟帖，2026-12-12）：脚本自己串行调站点接口、在页面里脱敏，只回精简结果。
  // 单条调试命令 8 秒就超时，所以脚本放到页面里后台跑，结果写进 window 变量，这里每 2 秒看一次，最多 maxMs。
  // 返回 { ok, value, needsLogin, error, via:'edge' }。
  function query({ url, base = '', script, maxMs = 240000 }) {
    let saved = null;
    const combine = value => {
      if (!saved) return value;
      const merged = { ...saved, ...value };
      for (const key of ['posts', 'docs']) {
        if (saved[key]) merged[key] = { ...saved[key], ...value?.[key] };
      }
      return merged;
    };
    return serial(() => withPage(/(?!)/, async page => {
      await page.send('Page.navigate', { url });
      await settle(page, { maxMs: 20000 });
      let p = await page.run(DETAIL_SCRIPT);
      const since = Date.now();
      while (onLogin(p, base) && Date.now() - since < 40000) { await delay(2000); p = await page.run(DETAIL_SCRIPT); }
      if (onLogin(p, base)) return { ok: false, value: null, needsLogin: true, error: '需要登录', via: 'edge' };
      await page.run(`window.__hubQ=null;window.__hubPart=null;Promise.resolve(${script}).then(v=>{window.__hubQ={v}},e=>{window.__hubQ={e:String(e&&e.message||e)}});0`);
      page.beforeYield?.(async () => {
        const part = await page.run('window.__hubPart');
        if (part && typeof part === 'object') saved = combine(part);
      });
      const t0 = Date.now();
      while (Date.now() - t0 < maxMs) {
        await delay(2000);
        const r = await page.run('window.__hubQ');
        if (r && 'v' in r) return { ok: true, value: combine(r.v), needsLogin: false, error: '', via: 'edge' };
        if (r && r.e) return { ok: false, value: null, needsLogin: false, error: String(r.e).slice(0, 120), via: 'edge' };
      }
      // 超时：脚本边取边把已脱敏的结果放在 window.__hubPart，拿回已取到的部分，不整批丢掉（复审 P1-5）。
      const part = combine(await page.run('window.__hubPart'));
      if (part && typeof part === 'object') return { ok: true, partial: true, value: part, needsLogin: false, error: '页面里的查询超时，只取到一部分', via: 'edge' };
      return { ok: false, value: null, needsLogin: false, error: '页面里的查询超时', via: 'edge' };
    }));
  }
  function close() { return stop(); }
  return { capture, detail, query, close, closeSync: stopSync };
}

module.exports = { createEdgeBrowser, sweepStale, STALE_PREFIXES };
