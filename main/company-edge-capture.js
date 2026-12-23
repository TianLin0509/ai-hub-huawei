'use strict';
//   - 公司电脑上的安全客户端会替页面完成单点登录：页面先跳到登录页、几秒后自动跳回，全新的浏览器资料也能登录；
//     仍把本机 Edge 默认用户的登录状态复制进临时目录作双保险，复制不到也照常继续；
//   - 等页面落到 readyUrl 后执行 script（页面内的异步表达式，只发同源查询），把返回值带回来；
//     accept 判定返回值还不算数时（登录跳转途中）留在原页稍后重试；
//   - 不改用户自己的 Edge 资料，不弹窗（--headless=new + windowsHide），结束按进程号收掉整棵进程树并删临时目录。
// 考勤的取数（company-attendance-edge.js）是「旁路截接口」的做法，和这里互不影响。
const fs = require('fs');
const path = require('path');
const { launchHeadlessEdge, findEdge } = require('./edge-headless');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
// 正在跑的无头 Edge（Hub 退出时 killAll 一并收掉，不留进程和临时目录）。起停、名额、超时强收都在 edge-headless.js + core/child-lifecycle.js。
const running = new Set();
function killAll() { for (const h of running) { try { h.closeSync(); } catch { /* 已退 */ } } running.clear(); }
// 登录页常要十几秒才自动跳回（真机见过登录页自身加载 25 秒），连续停留这么久才算真的要登录。
const LOGIN_GRACE_MS = 45000;
const START_WAIT_MS = 45000;
const PROBE_GAP_MS = 5000; // probeOnTarget：两次只读查询至少隔这么久（有密码框且真没登录时 45 秒内最多约 10 次）
const FAST_PROBES = 3; // 刚到目标页、没有密码框时，前几次仍按轮询间隔查（单点登录常在一两秒内补完），之后也隔 PROBE_GAP_MS
const PAGE_STATE = `(() => { const t = document.body ? document.body.innerText : '';
  return { host: location.host, href: location.origin + location.pathname, ready: document.readyState,
    hasPassword: !!document.querySelector('input[type=password]'), hasQr: /扫码登录|二维码/.test(t.slice(0, 3000)),
    errorPage: location.protocol === 'chrome-error:' || location.host === 'chromewebdata',
    netError: (location.protocol === 'chrome-error:' || location.host === 'chromewebdata') ? ((t.match(/(?:^|[^A-Z_])((?:ERR|DNS_PROBE)_[A-Z_]+)/) || [])[1] || '') : '' }; })()`;
// 停在 Edge 自己的「无法访问此页面」错误页（地址是 chrome-error://chromewebdata）：网络、代理、DNS、证书出了问题。
// 先隔几秒重新打开一次（公司 VPN、代理偶尔闪断），还不行就直接报，不再空等到 2 分钟（2026-11-24 同事反馈「停在 chromewebdata」）。
const ERROR_PAGE_MS = 8000;
const ERROR_PAGE_RETRIES = 1;
const netCode = (t) => String(t || '').replace(/^net::/, '').trim();

// 复制本机 Edge 的登录状态。用 Edge 最近用的那个用户资料（Local State 里的 profile.last_used，公司账号常在「Profile 1」），
// 找不到再用 Default；复制进临时目录的 Default。返回复制了哪个资料、Cookies 拿没拿到（Edge 开着时 Cookies 可能被占用），写进诊断。
// Issue #194（2026-12-05：「按流程在浏览器登录后，门户免密登录失败，多次重试失败」）：Edge 有多个用户资料时，
// last_used 不一定是刚登录门户的那个。最近约 10 分钟内写过 Cookies（含 -wal）的资料优先——刚在浏览器里登录，写的就是它；
// 都不是最近写的就仍按 last_used（避免用户在公司资料登录后又切到个人资料浏览，被个人资料抢走），最后 Default。
const PROFILE_DIR = /^(Default|Profile \d{1,4})$/;
function cookiesMtime(dir) {
  let at = 0;
  for (const name of ['Cookies', 'Cookies-wal']) {
    try { at = Math.max(at, fs.statSync(path.join(dir, 'Network', name)).mtimeMs); } catch { /* 没有这个文件 */ }
  }
  return at;
}
const RECENT_LOGIN_MS = 10 * 60 * 1000;
function edgeProfileOf(src, now = Date.now()) {
  let last = '';
  try { last = JSON.parse(fs.readFileSync(path.join(src, 'Local State'), 'utf8'))?.profile?.last_used || ''; } catch { /* 读不到就不参考 */ }
  let names = [];
  try { names = fs.readdirSync(src).filter(name => PROFILE_DIR.test(name)); } catch { /* 读不到目录 */ }
  const ranked = names.map(name => ({ name, at: cookiesMtime(path.join(src, name)) })).filter(p => p.at > 0 && now - p.at <= RECENT_LOGIN_MS)
    .sort((a, b) => b.at - a.at || (b.name === last) - (a.name === last));
  if (ranked.length) return ranked[0].name;
  if (typeof last === 'string' && PROFILE_DIR.test(last) && fs.existsSync(path.join(src, last, 'Network', 'Cookies'))) return last;
  return 'Default';
}
function copyLogin(tmp, env = process.env) {
  const src = path.join(env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'User Data');
  const info = { profile: '', copied: 0, cookies: false };
  if (!fs.existsSync(src)) return info;
  info.profile = edgeProfileOf(src);
  // 只在库用 WAL 模式时带上 -wal（WAL 里存的是还没合并进主库的新页）。不复制 -journal：回滚日志存的是改动前的旧页，
  // 和主库分两次复制、前后不一致时会把副本回滚坏（#194 审查）。
  const pairs = [['Local State', 'Local State'], [info.profile + '/Network/Cookies', 'Default/Network/Cookies'],
    [info.profile + '/Network/Cookies-wal', 'Default/Network/Cookies-wal'], [info.profile + '/Preferences', 'Default/Preferences']];
  for (const [from, to] of pairs) {
    // 主库没复制到（EBUSY 等）就不复制 -wal：孤立的 WAL 没有用，还会把复制计数算多（审查 P1）。
    if (/Cookies-wal$/.test(from) && (!info.cookies || !fs.existsSync(path.join(src, from)))) continue;
    try {
      fs.mkdirSync(path.dirname(path.join(tmp, to)), { recursive: true });
      fs.copyFileSync(path.join(src, from), path.join(tmp, to));
      info.copied += 1;
      if (/Cookies$/.test(to)) info.cookies = true;
    } catch (error) {
      // 复制不到就靠安全客户端登录；记下错误码（EBUSY = Edge 开着占用了文件），反馈里能看出是哪一步没拿到（#194）。
      if (/Cookies$/.test(to)) info.cookiesError = String(error?.code || 'copy-failed').slice(0, 20);
    }
  }
  return info;
}

function looksLikeLogin(st, onTarget) { return !!(st && (st.hasPassword || (st.hasQr && !onTarget))); }

async function getJson(url) { const r = await fetch(url, { signal: AbortSignal.timeout(3000) }); return r.json(); }

/* 返回 { ok, value, needsLogin, error, finalHost, tookMs, via:'edge', evalInterrupted, writePhaseTracked, writePhaseEntered, readPhaseRetries } */
// copyLoginState=false：用全新空白配置（不复制本机 Edge 的任何文件），靠 Windows 域单点登录自动登上（2026-11-29 内源借登录的第二趟）。
// writeScript（两阶段主进程控写）：当传入 writeScript 时，script 只做只读登录检查（绝不发 POST）；
// 只有 accept(value) 确认已登录且剩余预算 >= minWriteWindowMs 后，才由主进程先置 writePhaseEntered=true 再下发 writeScript。
// 从而在物理上杜绝「只读阶段中断误锁 uncertain」以及「绑定缺失/竞态导致漏判重复 POST」。
// allowInteractive：为 true 时页面 readyState 到达 interactive 即可先做只读探测（跳过重型静态资源等待，缩短首检等待）。
// probeOnTarget（#3059）：已经到了目标页、只是页面上有密码框时，照常执行只读 script，由 accept 判定登没登上；
// 不凭一个密码框（可能是隐藏的）就当成没登录。只用于只读取数；真没登录时仍按 loginGraceMs 收尾、报需要登录。
// 第一次立刻查，之后每隔 probeGapMs 查一次，不跟着 pollMs 反复请求账号接口。从登录页到了目标页就重新计时；
// 取消、断开、脚本一直出错都照实报原因，不报需要登录。
async function runInEdge({ url, readyUrl, script, writeScript = '', minWriteWindowMs = 0, accept = null, signal = null, timeoutMs = 120000, loginGraceMs = LOGIN_GRACE_MS, pollMs = 700, firstPollMs = null, tag = 'hub-edge', logger = console, env = process.env, copyLoginState = true, stopOnEvalFailure = false, allowInteractive = false, probeOnTarget = false, probeGapMs = PROBE_GAP_MS, onStage = null, page = null, edgeWaitMs, edgeMemWaitMs, extraArgs = [] } = {}) {
  // 传入时不起 Edge、不复制资料、不连端口，直接在这个页面里跑；其余流程、参数与返回字段完全不变。取消只断开本页，不关浏览器（由登录中心收尾）。
  const started = Date.now();
  const twoPhase = typeof writeScript === 'string' && writeScript.length > 0;
  const result = { ok: false, via: 'edge', value: null, needsLogin: false, error: '', finalHost: '', netError: '', tookMs: 0, loginCopy: null, evalInterrupted: false, writePhaseTracked: twoPhase, writePhaseEntered: false, readPhaseRetries: 0 };
  const emitStage = (stage, detail = null) => { if (typeof onStage === 'function') { try { onStage(stage, detail); } catch { /* 进度通知失败不影响主流程 */ } } };
  const sharedPage = page;
  if (!sharedPage && !findEdge(env)) { result.error = '本机没有找到 Edge'; return result; }
  let edge = null, ws = null, deadline = started + timeoutMs, onAbort = null;
  try {
    if (signal?.aborted) throw new Error('已取消');
    emitStage('launching-edge');
    // 起 Edge 最多等 45 秒（默认 20 秒）：公司真机上全新资料第一次冷启动，调试端口 36 秒才出来（2026-11-24 探针）。
    if (sharedPage) {
      result.loginCopy = { profile: 'w3-login', copied: 0, cookies: false, blank: false, shared: true };
      edge = { get closed() { return !!sharedPage.closed; }, closeSync() {}, async close() {}, shared: true };
    } else {
      edge = await launchHeadlessEdge({ readOnly: !twoPhase && String(tag).startsWith('hub-w3'), startWaitMs: START_WAIT_MS, waitMs: edgeWaitMs, memWaitMs: edgeMemWaitMs, purpose: String(tag).startsWith('hub-w3') ? '门户待办取数' : '内网页面取数', tag, env, logger, signal, maxLifeMs: timeoutMs + 60000, extraArgs,
        prepare: tmp => { result.loginCopy = copyLoginState ? copyLogin(tmp, env) : { profile: '', copied: 0, cookies: false, blank: true }; } });
      running.add(edge);
    }
    deadline = Date.now() + timeoutMs; // 排队等名额的时间不算进取数期限（审查 #4）
    let target = null;
    for (let i = 0; i < 20 && !target && !sharedPage; i += 1) {
      if (signal?.aborted) throw new Error('已取消');
      try { target = (await getJson(`http://127.0.0.1:${edge.port}/json/list`)).find((t) => t.type === 'page'); } catch { /* 还没起来 */ }
      if (!target) await delay(300);
    }
    if (signal?.aborted) throw new Error('已取消');
    if (!target && !sharedPage) throw new Error('无头 Edge 没有启动');
    if (!sharedPage) {
      ws = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('连接无头 Edge 超时')), 10000);
        ws.onopen = () => { clearTimeout(t); resolve(); }; ws.onerror = () => { clearTimeout(t); reject(new Error('连接无头 Edge 失败')); };
      });
    }
    let id = 0;
    const pending = new Map();
    // 每个请求最多等到总期限；连接断开时，所有在等的请求立刻以 closed 收尾。
    let closed = false;
    const send = (method, params = {}) => {
      if (closed || signal?.aborted) return Promise.resolve({ closed: true });
      if (sharedPage) {
        const left = Math.max(1000, deadline - Date.now());
        let stop = null;
        const cut = new Promise(r => { stop = () => r({ closed: true }); sharedWaiters.add(stop); });
        return Promise.race([sharedPage.send(method, params, left), cut]).finally(() => sharedWaiters.delete(stop));
      }
      id += 1; const n = id;
      const p = new Promise((resolve) => { pending.set(n, resolve); try { ws.send(JSON.stringify({ id: n, method, params })); } catch { pending.delete(n); resolve({ closed: true }); } });
      return Promise.race([p, delay(Math.max(1000, deadline - Date.now())).then(() => { pending.delete(n); return { timeout: true }; })]);
    };
    const sharedWaiters = new Set(); // 取消时让在等的共享页命令立刻以 closed 收尾
    if (ws) ws.onclose = () => { closed = true; for (const r of pending.values()) r({ closed: true }); pending.clear(); };
    onAbort = () => {
      closed = true;
      for (const stop of [...sharedWaiters]) stop();
      for (const r of pending.values()) r({ closed: true });
      pending.clear();
      try { ws?.close(); } catch { /* 已关 */ }
      void edge?.close().catch(() => {}); // 运行中取消：异步收，不在主线程上同步等结束进程树
    };
    if (signal) {
      if (signal.aborted) { onAbort(); throw new Error('已取消'); }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (ws) ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    };
    await send('Page.enable');
    if (signal?.aborted) throw new Error('已取消');
    emitStage('navigating');
    const nav = await send('Page.navigate', { url });
    result.netError = netCode(nav?.result?.errorText);
    // accept(value) 返回假表示页面还没准备好（比如单点登录还没跳完），过一会儿在同一页再执行一次。
    let st = {}, loginSince = 0, lastError = '', errorSince = 0, renav = 0, firstTick = true, readPhaseErrors = 0, evalStageSent = false;
    let nextProbeAt = 0, probes = 0, wasOnTarget = false, probeError = false; // 只在 probeOnTarget 时用
    const MAX_READ_PHASE_RETRIES = 2;
    while (Date.now() < deadline && !result.ok) {
      let waitStep = firstTick && firstPollMs != null ? Math.max(50, Number(firstPollMs) || 0) : pollMs;
      if (nextProbeAt > Date.now()) waitStep = Math.min(waitStep, nextProbeAt - Date.now()); // 到点就查，不多等一个轮询间隔
      firstTick = false;
      await delay(waitStep);
      if (signal?.aborted) { lastError = '已取消'; break; }
      if (closed || edge.closed) { lastError = '和无头 Edge 的连接断了'; break; }
      st = (await send('Runtime.evaluate', { expression: PAGE_STATE, returnByValue: true }))?.result?.result?.value || {};
      if (signal?.aborted) { lastError = '已取消'; break; }
      if (closed || edge.closed) { lastError = '和无头 Edge 的连接断了'; break; }
      result.finalHost = st.host || result.finalHost;
      if (st.errorPage) {
        if (st.netError) result.netError = st.netError;
        errorSince = errorSince || Date.now();
        if (Date.now() - errorSince < ERROR_PAGE_MS) continue;
        if (renav < ERROR_PAGE_RETRIES) { renav += 1; errorSince = 0; await send('Page.navigate', { url }); continue; }
        lastError = `页面没有打开（停在 Edge 的错误页${result.netError ? '，' + result.netError : ''}）`;
        break;
      }
      errorSince = 0;
      // 到了目标页就不再按「二维码」字样判登录：门户首页顶栏自己就有二维码入口（真机上因此误判过）。
      const onTarget = readyUrl.test(String(st.href || ''));
      const probing = probeOnTarget && !twoPhase && typeof accept === 'function';
      if (probing) {
        if (onTarget !== wasOnTarget) { loginSince = 0; nextProbeAt = 0; probes = 0; probeError = false; }
        wasOnTarget = result.onTarget = onTarget;
      }
      if (looksLikeLogin(st, onTarget)) {
        loginSince = loginSince || Date.now();
        if (Date.now() - loginSince >= loginGraceMs) break;
        if (!(probing && onTarget)) continue;
      } else loginSince = 0;
      if (Date.now() < nextProbeAt) continue;
      const readyOk = allowInteractive ? (st.ready === 'interactive' || st.ready === 'complete') : st.ready === 'complete';
      if (!onTarget || !readyOk) continue;
      if (signal?.aborted || closed || edge.closed) { lastError = signal?.aborted ? '已取消' : '和无头 Edge 的连接断了'; break; }
      if (!evalStageSent) { evalStageSent = true; emitStage('checking-login'); }
      if (probing) { probes += 1; if (loginSince || probes >= FAST_PROBES) nextProbeAt = Date.now() + probeGapMs; }
      const r = await Promise.race([
        send('Runtime.evaluate', { expression: script, returnByValue: true, awaitPromise: true }),
        delay(Math.max(5000, deadline - Date.now())).then(() => ({ timeout: true })),
      ]);
      probeError = probing && (!!r.timeout || !!r.result?.exceptionDetails || r.result?.result?.value == null); // 没拿到结论
      if (signal?.aborted) { result.evalInterrupted = true; lastError = '已取消'; break; }
      if (r.timeout) { result.evalInterrupted = true; lastError = '页面里的查询超时'; break; }
      if (r.closed) { result.evalInterrupted = true; lastError = '和无头 Edge 的连接断了'; break; }
      if (r.result?.exceptionDetails) {
        const desc = String(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text || '').slice(0, 160);
        // 两阶段模式下 script 严格只读（零 POST）：若只读阶段因 SSO 跳转销毁上下文，允许有限重试，绝不误锁 uncertain。
        if (twoPhase && readPhaseErrors < MAX_READ_PHASE_RETRIES) {
          readPhaseErrors += 1;
          result.readPhaseRetries = readPhaseErrors;
          lastError = '页面里的查询出错：' + desc;
          continue;
        }
        result.evalInterrupted = true;
        lastError = '页面里的查询出错：' + desc;
        if (stopOnEvalFailure) break;
        continue;
      }
      const value = r.result?.result?.value ?? null;
      if (value == null) {
        if (twoPhase && readPhaseErrors < MAX_READ_PHASE_RETRIES) {
          readPhaseErrors += 1;
          result.readPhaseRetries = readPhaseErrors;
          lastError = '页面里的查询没有返回内容';
          continue;
        }
        result.evalInterrupted = true;
        lastError = '页面里的查询没有返回内容';
        if (stopOnEvalFailure) break;
        continue;
      }
      if (typeof accept === 'function' && !accept(value)) { lastError = '页面还没登录好'; continue; }
      if (!twoPhase) { result.value = value; result.ok = true; break; }

      // 两阶段模式：只读登录检查已通过；由主进程核对剩余写窗口并先标记 writePhaseEntered=true，再下发同源写脚本。
      if (minWriteWindowMs > 0 && (deadline - Date.now()) < minWriteWindowMs) {
        result.value = { stage: 'done', ok: false, code: 'timeout', uncertain: false, reason: '等待内源登录耗时较长，未发出提交请求' };
        result.ok = true;
        break;
      }
      if (signal?.aborted || closed || edge.closed) {
        lastError = signal?.aborted ? '已取消' : '和无头 Edge 的连接断了';
        break;
      }
      result.writePhaseEntered = true;
      emitStage('writing');
      const wr = await Promise.race([
        send('Runtime.evaluate', { expression: writeScript, returnByValue: true, awaitPromise: true }),
        delay(Math.max(5000, deadline - Date.now())).then(() => ({ timeout: true })),
      ]);
      if (signal?.aborted) { result.evalInterrupted = true; lastError = '已取消'; break; }
      if (wr.timeout) { result.evalInterrupted = true; lastError = '页面里的查询超时'; break; }
      if (wr.closed) { result.evalInterrupted = true; lastError = '和无头 Edge 的连接断了'; break; }
      if (wr.result?.exceptionDetails) {
        const desc = String(wr.result.exceptionDetails.exception?.description || wr.result.exceptionDetails.text || '').slice(0, 160);
        result.evalInterrupted = true;
        lastError = '页面里的查询出错：' + desc;
        break;
      }
      const wval = wr.result?.result?.value ?? null;
      if (wval == null) {
        result.evalInterrupted = true;
        lastError = '页面里的查询没有返回内容';
        break;
      }
      result.value = wval;
      result.ok = true;
      break;
    }
    if (!result.ok) {
      const keepEvalErr = stopOnEvalFailure && (result.evalInterrupted || result.writePhaseEntered) && !!lastError;
      if (probeOnTarget && lastError && (probeError || signal?.aborted || closed || edge.closed)) loginSince = 0;
      result.needsLogin = keepEvalErr ? false : !!loginSince;
      result.error = (!keepEvalErr && loginSince) ? `需要登录（停在 ${st.host || '登录页'}）` : (lastError || `页面没有打开（停在 ${st.host || '空白页'}）`);
    }
  } catch (e) {
    if (e.code === 'EDGE_YIELDED') result.yielded = true;
    result.error = /^spawn /.test(String(e.message)) ? `无头 Edge 启动失败（${e.code || e.message}）` : e.message;
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    try { ws?.close(); } catch { /* 已关 */ }
    if (edge) { running.delete(edge); await edge.close(); }
  }
  if ((edge?.yielded || result.yielded) && !signal?.aborted && !result.ok && !twoPhase && !sharedPage) {
    // 首次兜底才限等四秒。让出后按普通队列等登录归还名额。
    return runInEdge({ ...arguments[0], edgeWaitMs: undefined });
  }
  result.tookMs = Date.now() - started;
  return result;
}

module.exports = { runInEdge, looksLikeLogin, killAll, copyLogin, edgeProfileOf, LOGIN_GRACE_MS, PROBE_GAP_MS, PAGE_STATE };
