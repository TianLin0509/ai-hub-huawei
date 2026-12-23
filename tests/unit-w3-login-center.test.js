'use strict';
// w3 登录中心（主进程，设计 v2）：用假浏览器、假调试协议跑完整流程（2026-12-06）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createW3LoginCenter } = require('../main/w3-login-center');
const W3 = require('../main/w3-login-center');
const { reasonText } = require('../core/w3-login/state');

const PORTAL = 'https://portal.example/';
const delay = ms => new Promise(r => setTimeout(r, ms));

// 页面剧本：按调用次数返回采样；超出后停在最后一个。账号接口按剧本项的 account 字段回答。
function harness({ script = [], xgate = 'running', launchFail = 0, failIf = null, failWhen = null, failCode = '', failExtra = {}, env = {}, testHooks = false, cookies = [], navError = '', noInitialTarget = false, attachRace = false, beforeSend, beforeClose, centerOpts = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3center-'));
  const rec = { launches: [], sent: [], sendTo: [], navigations: [], browsers: [], contexts: [], disposed: [], setCookies: [] };
  let failLeft = launchFail, step = 0, last = null, ctxN = 0, tgtN = 1;
  const launchBrowser = async opts => {
    rec.launches.push(opts);
    if (failLeft > 0) { failLeft -= 1; throw Object.assign(new Error('Edge 启动失败（EFAKE）'), failCode ? { code: failCode } : {}, failExtra); }
    if (failIf?.()) throw Object.assign(new Error('Edge 启动失败（EFAKE）'), failCode ? { code: failCode } : {}, failExtra);
    const whenCode = failWhen?.(rec.launches.length);
    if (whenCode) throw Object.assign(new Error('Edge 启动失败（EFAKE）'), { code: whenCode });
    const listeners = new Set();
    const emit = m => { for (const f of listeners) f(m); };
    const conn = {
      closed: false,
      on: f => listeners.add(f), off: f => listeners.delete(f),
      async send(method, params = {}, _ms, sid) {
        rec.sent.push(method);
        if (sid) rec.sendTo.push({ method, sid, params });
        await beforeSend?.(method, params, sid);
        if (method === 'Target.getTargets') return { result: { targetInfos: noInitialTarget ? [] : [{ targetId: 'T1', type: 'page', attached: false, browserContextId: 'D' }] } };
        if (method === 'Target.attachToTarget') {
          if (attachRace) emit({ method: 'Target.attachedToTarget', params: {
            sessionId: 'auto', targetInfo: { targetId: 'T1', type: 'page', browserContextId: 'D' }, waitingForDebugger: true,
          } });
          return { result: { sessionId: 'S1' } };
        }
        if (method === 'Target.closeTarget' && params.targetId === 'T1') conn.closed = true;
        if (method === 'Target.createBrowserContext') { ctxN += 1; rec.contexts.push('C' + ctxN); return { result: { browserContextId: 'C' + ctxN } }; }
        if (method === 'Target.disposeBrowserContext') { rec.disposed.push(params.browserContextId); return { result: {} }; }
        if (method === 'Storage.getCookies') return { result: { cookies } };
        if (method === 'Storage.setCookies') { rec.setCookies.push(params); return { result: {} }; }
        if (method === 'Target.createTarget') {
          tgtN += 1; const targetId = 'T' + tgtN;
          setTimeout(() => emit({ method: 'Target.attachedToTarget', params: { sessionId: 'S' + tgtN, targetInfo: { targetId, type: 'page', browserContextId: params.browserContextId || 'D' }, waitingForDebugger: !!params.browserContextId } }), 5);
          return { result: { targetId } };
        }
        if (method === 'Page.navigate') { rec.navigations.push(params.url); return { result: { errorText: navError } }; }
        if (method === 'Runtime.evaluate') {
          if (params.awaitPromise) return { result: { result: { value: !!(last && last.account) } } };
          const s = script[Math.min(step, script.length - 1)] || { href: 'about:blank' };
          step += 1; last = s;
          s.onSample?.();
          if (s.input) emit({ method: 'Runtime.bindingCalled', sessionId: sid, params: { name: 'hubW3UserInteraction' } });
          if (s.xgateResult) {
            const url = 'http://127.0.0.1:18080/ticket', requestId = 'test';
            emit({ method: 'Network.requestWillBeSent', sessionId: sid, params: { requestId, type: 'Fetch', request: { url, method: 'GET' }, documentURL: s.xgateOrigin || 'https://login.example/sso' } });
            emit({ method: 'Network.responseReceived', sessionId: sid, params: { requestId, response: { url, status: s.xgateResult } } });
            emit({ method: 'Network.loadingFinished', sessionId: sid, params: { requestId } });
          }
          // 免密请求被浏览器拦下（没到 xGate）/ 发出后迟迟不回 / 迟到的应答（2026-12-08）。
          const xg = { url: 'http://127.0.0.1:18080/ticket', documentURL: 'https://login.example/sso' };
          if (s.xgateBlocked || s.xgateBlockedReason) {
            const rid = s.xgateRid || 'blk';
            emit({ method: 'Network.requestWillBeSent', sessionId: sid, params: { requestId: rid, type: 'Fetch', request: { url: xg.url, method: 'GET' }, documentURL: xg.documentURL } });
            if (s.xgateRespondFirst) emit({ method: 'Network.responseReceived', sessionId: sid, params: { requestId: rid, response: { url: xg.url, status: 200 } } });
            emit({ method: 'Network.loadingFailed', sessionId: sid, params: { requestId: rid, errorText: 'net::ERR_FAILED',
              ...(s.xgateBlocked ? { corsErrorStatus: { corsError: s.xgateBlocked } } : { blockedReason: s.xgateBlockedReason }) } });
          }
          if (s.xgateHalf) { // 发出并收到应答、但没结束（随后同一编号又发出新请求）
            emit({ method: 'Network.requestWillBeSent', sessionId: sid, params: { requestId: s.xgateHalf, type: 'Fetch', request: { url: xg.url, method: 'GET' }, documentURL: xg.documentURL } });
            emit({ method: 'Network.responseReceived', sessionId: sid, params: { requestId: s.xgateHalf, response: { url: xg.url, status: 200 } } });
          }
          if (s.xgatePending) emit({ method: 'Network.requestWillBeSent', sessionId: sid, params: { requestId: 'slow', type: 'XHR', request: { url: xg.url, method: 'GET' }, documentURL: xg.documentURL } });
          if (s.xgateLate) {
            emit({ method: 'Network.responseReceived', sessionId: sid, params: { requestId: 'slow', response: { url: xg.url, status: s.xgateLate } } });
            emit({ method: 'Network.loadingFinished', sessionId: sid, params: { requestId: 'slow' } });
          }
          return { result: { result: { value: JSON.stringify({ pwd: !!s.pwd, xgateTrying: !!s.xgateTrying, textLen: s.textLen || 0, href: s.href }) } } };
        }
        return { result: {} };
      },
      close() { conn.closed = true; },
    };
    const browser = { conn, closedFlag: false, mode: 'pipe',
      async close() { await beforeClose?.(opts); browser.closedFlag = true; conn.closed = true; return true; },
      get closed() { return browser.closedFlag; } };
    rec.browsers.push(browser);
    return browser;
  };
  const sent = [];
  const center = createW3LoginCenter({
    dataDir, env, testHooks, sendToRenderer: (ch, data) => sent.push({ ch, data }), logger: { info() {}, warn() {} },
    portalUrl: () => PORTAL, launchBrowser, probeXgate: async () => xgate, browserHolds: () => false, lifecycle: {},
    pollMs: 5, judgeOpts: { pwdMs: 60, okMs: 30, strayMs: 200, budgetMs: 300 }, ...centerOpts,
  });
  return { center, rec, sent, dataDir, cleanup: () => fs.rmSync(dataDir, { recursive: true, force: true }) };
}
const LOGIN_PAGE = { href: 'https://login.example/sso', pwd: true };
const LOGIN_TYPED = { href: 'https://login.example/sso', pwd: true, input: true };
const XGATE_PAGE = { href: 'https://login.example/sso', pwd: false, xgateTrying: true, textLen: 20 };
const PORTAL_PAGE = { href: 'https://portal.example/next/index.html', textLen: 400, account: true };
const PORTAL_SHELL = { href: 'https://portal.example/next/index.html', textLen: 400, account: false };

const lowMemory = () => Object.assign(new Error('low memory'), { code: 'CHILD_LOW_MEMORY', freeMB: 3584 });

test('cold login keeps the only Edge tab when auto and manual attachment overlap', async () => {
  const h = harness({ script: [PORTAL_PAGE], attachRace: true });
  try {
    h.center.login();
    const result = await h.center._loginPromise();
    assert.deepEqual([result.state, result.reason], ['ok', '']);
    assert.ok(!h.rec.sent.includes('Target.closeTarget'), 'two sessions on a single tab are not two tabs');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('a late silent-check failure cannot replace sign-in while the old Edge closes', { timeout: 2000 }, async () => {
  let startedClosing, finishClose;
  const closing = new Promise(resolve => { startedClosing = resolve; });
  const closed = new Promise(resolve => { finishClose = resolve; });
  let h;
  h = harness({
    script: [{ ...PORTAL_PAGE, account: false, onSample() { h.rec.browsers[0].conn.closed = true; } }, PORTAL_PAGE],
    beforeClose: ({ visible }) => { if (!visible) { startedClosing(); return closed; } },
  });
  try {
    const check = h.center.check({ reason: 'silent' });
    await closing;
    assert.equal(h.center.login().state, 'logging-in');
    finishClose();
    assert.equal((await check).state, 'logging-in');
    assert.equal((await h.center._loginPromise()).state, 'ok');
    assert.deepStrictEqual(h.sent.map(x => x.data.state).filter(s => s === 'error' || s === 'need-login'), []);
  } finally { finishClose(); await h.center.stop(); h.cleanup(); }
});

test('登录进行中又点登录：只开一个登录窗口，第二次照样回当前状态', async () => {
  const h = harness({ script: [PORTAL_PAGE] });
  try {
    assert.equal(h.center.login().state, 'logging-in');
    assert.equal(h.center.login().state, 'logging-in'); assert.equal(h.center.login().state, 'logging-in');
    assert.equal((await h.center._loginPromise()).state, 'ok');
    assert.equal(h.rec.launches.length, 1);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('内存不足时手动登录和确认立即进入可重试终态，释放内存后可重试', async () => {
  let low = true;
  const h = harness({ script: [PORTAL_PAGE], centerOpts: { lifecycle: { lowMemoryError: () => low ? lowMemory() : null } } });
  let failed = 0;
  h.center.on('login-failed', () => { failed += 1; });
  try {
    for (const [retryAction, run] of [['login', () => h.center.login()], ['check', () => h.center.check()]]) {
      const s = await run();
      assert.deepStrictEqual([s.state, s.reason, s.freeMB, s.retryAction, s.busySince, s.bgChecking],
        ['error', 'low-memory', 3584, retryAction, 0, false]);
      assert.notEqual(s.tone, 'busy');
      assert.match(reasonText(s.reason, s), /3\.5 GB.*关掉占内存的程序后点重试/);
    }
    assert.equal(failed, 1);
    assert.equal(h.rec.launches.length, 0);
    low = false;
    const s = await h.center.check();
    assert.deepStrictEqual([s.state, s.freeMB, s.retryAction], ['ok', undefined, undefined]);
    assert.equal(h.rec.launches.length, 1);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('Edge 启动时才检测到内存不足，登录、确认和功能仍得到具体原因', async () => {
  const h = harness({ centerOpts: { launchBrowser: async () => { throw lowMemory(); } } });
  try {
    assert.equal(h.center.login().reason, 'opening-edge');
    const login = await h.center._loginPromise();
    assert.deepStrictEqual([login.state, login.reason, login.retryAction], ['error', 'low-memory', 'login']);
    const check = await h.center.check();
    assert.deepStrictEqual([check.state, check.reason, check.retryAction], ['error', 'low-memory', 'check']);
    const { routeW3 } = require('../main/w3-login-route');
    const page = await routeW3({ center: h.center, feature: 'attendance', readOnly: true,
      shared: () => h.center.withPage({}, () => assert.fail('没有浏览器就不能进入页面')),
      legacy: () => assert.fail('低内存时不应再等旧浏览器启动'),
    });
    assert.deepStrictEqual(page, { ok: false, unavailable: true, writePhaseEntered: false, error: reasonText('low-memory', lowMemory()) });
  } finally { await h.center.stop(); h.cleanup(); }
});

test('后台类确认遇到低内存安静作罢：不改状态、不排重试定时器（包3#4 第二版：不定时巡检，下次用到 w3 再确认）', async () => {
  let low = false;
  const retryTimers = new Map();
  const timers = { setTimeout(fn, ms) {
    if (ms !== 60000) return setTimeout(fn, ms);
    const id = {};
    retryTimers.set(id, fn);
    return id;
  }, clearTimeout(id) { if (!retryTimers.delete(id)) clearTimeout(id); }, setInterval, clearInterval };
  const h = harness({ script: [PORTAL_PAGE], centerOpts: { timers, lifecycle: { lowMemoryError: () => low ? lowMemory() : null } } });
  try {
    await h.center.check();
    await h.center.closeIdle();
    const updates = h.sent.length;
    low = true;
    for (const reason of ['silent', 'panel']) {
      const s = await h.center.check({ reason });
      assert.deepStrictEqual([s.state, s.bgChecking], ['ok', false]);
    }
    assert.equal(h.sent.length, updates);
    assert.equal(h.rec.launches.length, 1);
    assert.equal(retryTimers.size, 0, '后台类确认不再排 1 分钟重试（功能触发的复核另见复审 P1-5 用例）');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('静默确认启动 Edge 时才检测到低内存，后台状态会收尾且不切换为错误', async () => {
  const h = harness({ centerOpts: { launchBrowser: async () => { throw lowMemory(); } } });
  try {
    const check = h.center.check({ reason: 'silent' });
    assert.equal(h.center.status().bgChecking, true);
    const s = await check;
    assert.deepStrictEqual([s.state, s.reason, s.bgChecking], ['unknown', '', false]);
    assert.ok(h.sent.every(({ data }) => data.state === 'unknown'));
  } finally { await h.center.stop(); h.cleanup(); }
});

test('first sign-in reaches a retryable terminal state even if Edge stays blank', async () => {
  const h = harness({ centerOpts: { loginAutomaticMs: 25 } });
  try {
    h.center.login();
    await h.center._loginPromise();
    assert.deepStrictEqual([h.center.status().state, h.center.status().reason], ['error', 'login-no-progress']);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('first sign-in includes browser startup in its deadline', async () => {
  const h = harness({ centerOpts: {
    loginAutomaticMs: 25,
    launchBrowser: ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })), { once: true });
    }),
  } });
  try {
    assert.equal(h.center.login().reason, 'opening-edge');
    await h.center._loginPromise();
    assert.deepStrictEqual([h.center.status().state, h.center.status().reason], ['error', 'login-no-progress']);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('cold Edge with no initial tab observes the newly created default-context tab', async () => {
  const h = harness({ noInitialTarget: true, script: [{ ...XGATE_PAGE, xgateResult: 200 }, PORTAL_PAGE], centerOpts: { loginAutomaticMs: 400 } });
  try {
    h.center.login();
    await h.center._loginPromise();
    assert.deepStrictEqual([h.center.status().state, h.center.status().xgate], ['ok', 'on']);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('visible sign-in keeps a navigation error open for refresh and reports expiry as timeout', async () => {
  const h = harness({ navError: 'net::ERR_CONNECTION_RESET', centerOpts: { loginMaxMs: 100, loginAutomaticMs: 20 } });
  try {
    h.center.login();
    const pending = h.center._loginPromise();
    await delay(35);
    assert.deepStrictEqual([h.center.status().state, h.center.status().reason], ['logging-in', 'network']);
    assert.strictEqual(h.rec.browsers[0].closed, false);
    await pending;
    assert.deepStrictEqual([h.center.status().state, h.center.status().reason], ['need-login', 'timeout']);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('免密用户：后台确认经过登录站自动登上 → 已登录、免密已开启；资料在数据目录且开「继续上次浏览」', async () => {
  const h = harness({ script: [XGATE_PAGE, { ...XGATE_PAGE, xgateResult: 200 }, PORTAL_PAGE] });
  const s = await h.center.check({ reason: 'user' });
  assert.strictEqual(s.state, 'ok');
  assert.strictEqual(s.xgate, 'on');
  const opts = h.rec.launches[0];
  assert.strictEqual(opts.visible, false);
  assert.strictEqual(opts.userDataDir, path.join(h.dataDir, 'w3-login', 'edge-profile'));
  assert.ok(opts.extraArgs.includes('--restore-last-session'));
  assert.strictEqual(opts.startWaitMs, 45000, '冷启动按真机 36 秒留余量');
  const pref = JSON.parse(fs.readFileSync(path.join(opts.userDataDir, 'Default', 'Preferences'), 'utf8'));
  assert.strictEqual(pref.session.restore_on_startup, 1);
  const persisted = fs.readFileSync(path.join(h.dataDir, 'w3-login', 'state.json'), 'utf8');
  assert.ok(!/cookie|token|ticket/i.test(persisted));
  await h.center.stop();
  assert.ok(h.rec.browsers[0].closed, '停止时关掉 Edge');
  assert.ok(!fs.existsSync(path.join(h.dataDir, 'w3-login', 'profile.lock')), '关掉之后才解锁');
  h.cleanup();
});

test('门户壳页有正文但账号接口没返回账号：不算已登录（不再靠正文长度误判）', async () => {
  const h = harness({ script: [PORTAL_SHELL] });
  h.center; // eslint
  const s = await h.center.check({ reason: 'user' });
  assert.notStrictEqual(s.state, 'ok');
  await h.center.stop(); h.cleanup();
});

test('没开免密：可交互密码框持续 → 未登录；18080 通判「没打开免密」，不通判「没有 xGate」；xGate 尝试态不计时', async () => {
  for (const [port, want] of [['running', 'off'], ['absent', 'no-xgate']]) {
    const h = harness({ script: [LOGIN_PAGE], xgate: port });
    const s = await h.center.check({ reason: 'user' });
    assert.deepStrictEqual([s.state, s.reason, s.xgate], ['need-login', 'not-logged-in', want]);
    await h.center.stop(); h.cleanup();
  }
  let clock = Date.now();
  const attempting = { ...XGATE_PAGE, pwd: true, onSample: () => { clock += 80; } };
  const k = harness({ script: [attempting, attempting, PORTAL_PAGE], centerOpts: { now: () => clock } });
  assert.strictEqual((await k.center.check({ reason: 'user' })).state, 'ok', '免密跳转慢也不误判未登录');
  await k.center.stop(); k.cleanup();
});

test('免密请求被浏览器拦下：判未登录但免密「未确认」而不是「没打开」；确认日志记下原因码与停在哪个站', async () => {
  const h = harness({ script: [{ ...LOGIN_PAGE, xgateBlocked: 'LocalNetworkAccessPermissionDenied' }, LOGIN_PAGE], xgate: 'running' });
  const s = await h.center.check({ reason: 'user' });
  assert.deepStrictEqual([s.state, s.xgate], ['need-login', 'unknown']);
  const log = fs.readFileSync(path.join(h.dataDir, 'logs', 'w3-login.log'), 'utf8');
  assert.match(log, /verdict outcome=need-login .*xgate=unknown port=running host=login\.example pwbox=1 xreq=1 xfail=LocalNetworkAccessPermissionDenied/);
  assert.ok(!/18080|ticket/.test(log), '日志不记免密请求地址');
  await h.center.stop(); h.cleanup();
});

test('免密请求只是缺跨域头（已到过 xGate）：照旧判「没打开免密」，真没开的人能看到 4 步指引', async () => {
  for (const code of ['MissingAllowOriginHeader', 'PreflightMissingAllowOriginHeader']) {
    const h = harness({ script: [{ ...LOGIN_PAGE, xgateBlocked: code }, LOGIN_PAGE], xgate: 'running' });
    const s = await h.center.check({ reason: 'user' });
    assert.deepStrictEqual([s.state, s.xgate], ['need-login', 'off'], code);
    await h.center.stop(); h.cleanup();
  }
  const k = harness({ script: [{ ...LOGIN_PAGE, xgateBlocked: 'PrivateNetworkAccessPermissionDenied' }, LOGIN_PAGE], xgate: 'running' });
  assert.strictEqual((await k.center.check({ reason: 'user' })).xgate, 'unknown', '私有网络访问拦截仍判未确认');
  await k.center.stop(); k.cleanup();
});

test('浏览器拦截原因码：新旧两套名字、blockedReason 都判未确认；已收到应答的不算拦截；同一 requestId 复用不串状态', async () => {
  const verdict = async script => { const h = harness({ script, xgate: 'running' }); const s = await h.center.check({ reason: 'user' }); await h.center.stop(); h.cleanup(); return s.xgate; };
  for (const code of ['InsecureLocalNetwork', 'InvalidLocalNetworkAccess', 'LocalNetworkAccessPermissionDenied', 'InsecurePrivateNetwork']) {
    assert.strictEqual(await verdict([{ ...LOGIN_PAGE, xgateBlocked: code }, LOGIN_PAGE]), 'unknown', code);
  }
  for (const reason of ['mixed-content', 'csp']) assert.strictEqual(await verdict([{ ...LOGIN_PAGE, xgateBlockedReason: reason }, LOGIN_PAGE]), 'unknown', reason);
  assert.strictEqual(await verdict([{ ...LOGIN_PAGE, xgateBlockedReason: 'inspector' }, LOGIN_PAGE]), 'off', '与拦截无关的 blockedReason 不算');
  assert.strictEqual(await verdict([{ ...LOGIN_PAGE, xgateBlocked: 'PrivateNetworkAccessPermissionDenied', xgateRespondFirst: true }, LOGIN_PAGE]), 'off', '收到过应答说明到过 xGate');
  // 同一 requestId：第一段收到应答还没结束，第二段复用同一编号被拦——不能沿用上一段的「已应答」
  assert.strictEqual(await verdict([{ ...LOGIN_PAGE, xgateHalf: 'r1' }, { ...LOGIN_PAGE, xgateBlocked: 'InsecureLocalNetwork', xgateRid: 'r1' }, LOGIN_PAGE]), 'unknown');
});

test('自己的 Edge 关掉本机网络访问限制（与受管电脑的 Edge 策略一致），免密请求才能到 xGate', async () => {
  const h = harness({ script: [PORTAL_PAGE] });
  await h.center.check({ reason: 'user' });
  assert.ok(h.rec.launches[0].extraArgs.includes('--disable-features=LocalNetworkAccessChecks'));
  await h.center.stop(); h.cleanup();
});

test('免密请求发出后还没回来：密码框不开始计时，应答迟到也能登上并判免密已开启', async () => {
  let clock = Date.now();
  const tick = s => ({ ...s, onSample: () => { clock += 50; } }); // 不修时第 3 次采样（+100ms）就满 pwdMs=60 判未登录
  const h = harness({ script: [tick({ ...LOGIN_PAGE, xgatePending: true }), tick(LOGIN_PAGE), tick(LOGIN_PAGE), tick({ ...LOGIN_PAGE, xgateLate: 200 }), PORTAL_PAGE],
    centerOpts: { now: () => clock } });
  const s = await h.center.check({ reason: 'user' });
  assert.deepStrictEqual([s.state, s.xgate], ['ok', 'on']);
  await h.center.stop(); h.cleanup();
});

test('免密请求挂死：后台确认最多多等 20 秒，仍在 45 秒预算内落「未登录」，不卡在「待确认」', async () => {
  let clock = Date.now();
  const step = s => ({ ...s, onSample: () => { clock += 3000; } });
  const h = harness({ script: [step({ ...LOGIN_PAGE, xgatePending: true }), step(LOGIN_PAGE)], xgate: 'running',
    centerOpts: { now: () => clock, judgeOpts: { pwdMs: 15000, okMs: 3000, strayMs: 15000, budgetMs: 45000 } } });
  const s = await h.center.check({ reason: 'user' });
  assert.deepStrictEqual([s.state, s.xgate], ['need-login', 'off']);
  await h.center.stop(); h.cleanup();
});

test('免密结论：xGate 没在跑优先判「没有 xGate」；出错沿用旧结论时不刷新结论时间', () => {
  const W = require('../core/w3-login/state');
  assert.strictEqual(W.xgateVerdict({ outcome: 'need-login', xgateBlocked: true, xgatePort: 'absent' }), 'no-xgate');
  assert.strictEqual(W.xgateVerdict({ outcome: 'need-login', xgateBlocked: true, xgatePort: 'running' }), 'unknown');
  const base = { ...W.initialStatus({}), state: 'need-login', xgate: 'off', xgateAt: 1000 };
  assert.strictEqual(W.reduce(base, { type: 'result', outcome: 'error', reason: 'edge-failed', xgate: 'off', at: 9000 }).xgateAt, 1000);
  assert.strictEqual(W.reduce(base, { type: 'result', outcome: 'need-login', xgate: 'off', at: 9000 }).xgateAt, 9000);
});

test('判过「没打开免密」后，按需确认不只探端口：满 3 小时再真查一次，用户后来打开免密能自动恢复', async () => {
  let clock = Date.now();
  const h = harness({ script: [{ ...LOGIN_PAGE, onSample: () => { clock += 80; } }], xgate: 'running', centerOpts: { now: () => clock } });
  assert.strictEqual((await h.center.check({ reason: 'user' })).xgate, 'off');
  const launches = () => h.rec.navigations.length; // 每次真查都会打开一次门户（Edge 可能还开着复用）
  const before = launches();
  h.center.start();
  clock += 3600000; await h.center.ensureFresh({ reason: 'panel' });
  assert.strictEqual(launches(), before, '1 小时内不重复真查');
  clock += 2 * 3600000 + 1000; await h.center.ensureFresh({ reason: 'panel' });
  assert.ok(launches() > before, '满 3 小时真查一次');
  await h.center.stop(); h.cleanup();
});

test('Edge 带兼容性设置（如以管理员身份运行）：原因是 edge-compat（面板给一键取消），日志记 W3_EDGE_COMPAT', async () => {
  const h = harness({ launchFail: 1, failCode: 'W3_EDGE_COMPAT' });
  const s = await h.center.check({ reason: 'user' });
  assert.deepStrictEqual([s.state, s.reason], ['error', 'edge-compat']);
  assert.match(reasonText('edge-compat'), /以管理员身份运行.*一键取消/);
  assert.match(fs.readFileSync(path.join(h.dataDir, 'logs', 'w3-login.log'), 'utf8'), /check failed W3_EDGE_COMPAT/);
  await h.center.stop(); h.cleanup();
});

test('一键取消：注册表里没有可清的设置（提权失败另有原因）时说清原因，不空跑一次登录（实测 m5 P2-3）', async () => {
  const E = require('../core/browser-elevation');
  E._setReg({ query: () => '', del: () => assert.fail('不应删任何值') });
  const h = harness({ script: [PORTAL_PAGE] });
  const handlers = {};
  h.center.registerIpc({ handle: (ch, fn) => { handlers[ch] = fn; } });
  const before = h.rec.launches.length;
  const r = await handlers['w3-login:fix-edge-compat']();
  assert.equal(r.ok, false);
  assert.match(r.error, /没找到 Edge 的兼容性设置|本机没有找到 Edge/);
  await delay(50);
  assert.equal(h.rec.launches.length, before, '不应再起 Edge 登录');
  E._setReg({ query: () => '', del: () => {} });
  await h.center.stop(); h.cleanup();
});

test('一键取消：之前检测到过设置、用户已在 Edge 属性里手动取消，点一键取消照常登录，不卡在「没找到设置」（复核 m5 P1）', async () => {
  const E = require('../core/browser-elevation');
  const h = harness({ launchFail: 1, failCode: 'W3_EDGE_COMPAT', failExtra: { compatWhere: 'hkcu' }, script: [PORTAL_PAGE] });
  const handlers = {};
  h.center.registerIpc({ handle: (ch, fn) => { handlers[ch] = fn; } });
  await h.center.check({ reason: 'user' });
  assert.deepEqual([h.center.status().reason, h.center.status().compatWhere], ['edge-compat', 'hkcu']);
  E._setReg({ query: () => '', del: () => assert.fail('不应删任何值') }); // 用户已手动取消：注册表空
  const before = h.rec.launches.length;
  const r = await handlers['w3-login:fix-edge-compat']();
  assert.equal(r.noSetting, undefined, '不报「没找到设置」');
  assert.equal(r.ok, true);
  await delay(100);
  assert.ok(h.rec.launches.length > before, '照常起 Edge 登录');
  await h.center.stop();
  E._setReg({ query: () => '', del: () => {} });
  h.cleanup();
});

test('静默确认不转圈：检查期间状态不变、只带 bgChecking；结果出来再更新', async () => {
  const h = harness({ script: [PORTAL_PAGE] });
  const p = h.center.check({ reason: 'silent' });
  assert.strictEqual(h.center.status().state, 'unknown');
  assert.strictEqual(h.center.status().bgChecking, true);
  assert.notStrictEqual(h.center.status().tone, 'busy');
  const s = await p;
  assert.deepStrictEqual([s.state, s.bgChecking], ['ok', false]);
  await h.center.stop(); h.cleanup();
});

test('并发 5 次确认只起 1 次 Edge（排队复用）；面板自检 60 秒冷却', async () => {
  const h = harness({ script: [PORTAL_PAGE] });
  const all = await Promise.all([1, 2, 3, 4, 5].map(() => h.center.check({ reason: 'user' })));
  assert.ok(all.every(s => s.state === 'ok'));
  assert.strictEqual(h.rec.launches.length, 1);
  await h.center.check({ reason: 'panel' });
  const n = h.rec.sent.filter(m => m === 'Page.navigate').length;
  await h.center.check({ reason: 'panel' });
  assert.strictEqual(h.rec.sent.filter(m => m === 'Page.navigate').length, n, '60 秒内第二次面板自检不跑');
  await h.center.stop(); h.cleanup();
});

test('点登录：出现用户输入时即使 xGate 请求成功也保持未确认，窗口自动关；点登录会中止在跑的确认', async () => {
  const h = harness({ script: [LOGIN_PAGE, { ...LOGIN_TYPED, xgateResult: 200 }, PORTAL_PAGE] });
  const first = h.center.login();
  assert.strictEqual(first.state, 'logging-in', '点下立刻进入登录中');
  assert.strictEqual(h.center.login().state, 'logging-in', '重复点不另起');
  await h.center._loginPromise();
  const s = h.center.status();
  assert.deepStrictEqual([s.state, s.xgate], ['ok', 'unknown']);
  assert.strictEqual(h.rec.launches[0].visible, true);
  assert.ok(h.rec.browsers[0].closed);
  h.cleanup();

  const k = harness({ script: [XGATE_PAGE] });
  const checking = k.center.check({ reason: 'user' });
  await delay(30);
  k.center.login();
  await checking;
  assert.strictEqual(k.center.status().state, 'logging-in', '确认让路给登录');
  k.center.cancel();
  await k.center._loginPromise?.();
  k.cleanup();
});

test('直接登录、未成功的 xGate 请求和无关站点的 xGate 请求均保持未确认', async () => {
  for (const script of [[PORTAL_PAGE], [{ ...XGATE_PAGE, xgateResult: 403 }, PORTAL_PAGE], [{ ...XGATE_PAGE, xgateResult: 200, xgateOrigin: 'https://login.other/' }, PORTAL_PAGE]]) {
    const h = harness({ script });
    assert.deepStrictEqual([(await h.center.check()).state, h.center.status().xgate], ['ok', 'unknown']);
    await h.center.stop(); h.cleanup();
  }
});

test('功能页成功不会顺延门户账号接口的验证时间', async () => {
  let clock = Date.now();
  const h = harness({ script: [PORTAL_PAGE], centerOpts: { now: () => clock } });
  try {
    const first = await h.center.check();
    clock += 1000;
    await h.center.withPage({}, async () => ({ ok: true }));
    assert.equal(h.center.status().lastConfirmedAt, first.lastConfirmedAt);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('登录终态：取消、用户关窗都落「已取消」', async () => {
  const h = harness({ script: [LOGIN_PAGE] });
  h.center.login();
  await delay(40);
  h.center.cancel();
  await h.center._loginPromise();
  assert.deepStrictEqual([h.center.status().state, h.center.status().reason], ['need-login', 'cancelled']);
  h.cleanup();

  const k = harness({ script: [LOGIN_PAGE] });
  k.center.login();
  await delay(40);
  k.rec.browsers[0].closedFlag = true; // 用户关掉了小窗
  await k.center._loginPromise();
  assert.deepStrictEqual([k.center.status().state, k.center.status().reason], ['need-login', 'cancelled']);
  k.cleanup();
});

test('退出：暂停自动登录、通知会议室并等确认、删资料；暂停期间确认与功能页都不起 Edge', async () => {
  const h = harness({ script: [PORTAL_PAGE] });
  const room = [];
  h.center.setRoomBridge({ write: () => room.push(h.center.status().paused), ack: async () => room.push('ack') });
  await h.center.check({ reason: 'user' });
  const profile = h.center.paths.profile;
  const previousSignOut = h.center.signOutSignal();
  assert.equal(previousSignOut.aborted, false);
  const s = await h.center.logout();
  assert.equal(previousSignOut.aborted, true);
  assert.strictEqual(s.removed, true);
  assert.ok(!fs.existsSync(profile));
  assert.deepStrictEqual([s.state, s.paused, s.reason], ['need-login', true, 'signed-out']);
  assert.ok(room.includes(true) && room.includes('ack'), '先写 paused 再等组件确认');
  const n = h.rec.launches.length;
  await h.center.check({ reason: 'user' });
  const r = await h.center.withPage({ feature: 'openx' }, async () => ({ ok: true }));
  assert.deepStrictEqual([r.needsLogin, r.paused, h.rec.launches.length], [true, true, n]);
  h.center.login();
  assert.strictEqual(h.center.status().paused, false);
  assert.equal(h.center.signOutSignal().aborted, false);
  assert.equal(previousSignOut.aborted, true, 'an in-flight task remains cancelled after another sign-in');
  await h.center._loginPromise();
  assert.strictEqual(h.center.status().state, 'ok');
  h.cleanup();
});

test('资料损坏：只认损坏的 JSON，连续启动超时只重建通道，不重置资料', async () => {
  const slow = harness({ script: [PORTAL_PAGE], launchFail: 5, failCode: 'W3_EDGE_START_TIMEOUT' });
  for (let i = 0; i < 3; i += 1) assert.strictEqual((await slow.center.check({ reason: 'user' })).reason, 'edge-failed');
  assert.equal(slow.rec.launches.length, 4);
  assert.equal((await slow.center.check()).state, 'ok');
  assert.equal(slow.rec.launches.length, 6);
  await slow.center.stop(); slow.cleanup();
  const h = harness({ script: [PORTAL_PAGE], launchFail: 3 });
  for (let i = 0; i < 3; i += 1) assert.strictEqual((await h.center.check({ reason: 'user' })).reason, 'edge-failed');
  fs.writeFileSync(path.join(h.center.paths.profile, 'Local State'), '{truncated');
  const c = await h.center.check({ reason: 'user' });
  assert.deepStrictEqual([c.state, c.reason], ['need-login', 'profile-reset']);
  assert.strictEqual((await h.center.check({ reason: 'user' })).state, 'ok');
  await h.center.stop(); h.cleanup();
});

test('logout keeps profile and lock while Edge still holds them, then permits retry', async () => {
  let held = false;
  const callbacks = [];
  const h = harness({ script: [PORTAL_PAGE], centerOpts: {
    browserHolds: () => held,
    timers: { setTimeout(fn, ms) { if (ms === 5000) { callbacks.push(fn); return null; } return setTimeout(fn, ms); }, clearTimeout, setInterval, clearInterval },
  } });
  try {
    await h.center.check();
    held = true;
    const r = await h.center.logout();
    assert.deepStrictEqual([r.removed, r.paused, r.logoutIncomplete], [false, true, true]);
    assert.ok(fs.existsSync(h.center.paths.profile));
    assert.ok(fs.existsSync(h.center.paths.lock));
    held = false;
    callbacks.shift()();
    assert.strictEqual((await h.center.logout()).removed, true);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('logout waits for room acknowledgement and leaves a failed wipe retryable', async () => {
  const h = harness({ script: [PORTAL_PAGE] });
  try {
    await h.center.check();
    h.center.setRoomBridge({ ack: async () => false });
    assert.strictEqual((await h.center.logout()).removed, false);
    assert.ok(fs.existsSync(h.center.paths.profile));
    h.center.setRoomBridge({ ack: async () => true });
    assert.strictEqual((await h.center.logout()).removed, true);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('logout reports incomplete when a renamed profile cannot be removed, and retries the renamed directory', async t => {
  const { PROFILE_NAME } = require('../core/w3-login/profile');
  const h = harness({ script: [PORTAL_PAGE] });
  const rm = fs.rmSync;
  let refuse = true;
  t.mock.method(fs, 'rmSync', (file, options) => {
    if (refuse && String(file).startsWith(path.join(h.center.paths.root, `${PROFILE_NAME}.broken-wipe`))) {
      throw Object.assign(Error('fixture denies removal'), { code: 'EPERM' });
    }
    return rm(file, options);
  });
  try {
    await h.center.check();
    const first = await h.center.logout();
    assert.deepEqual([first.removed, first.logoutIncomplete], [false, true]);
    assert.equal(fs.existsSync(h.center.paths.profile), false);
    assert.ok(fs.readdirSync(h.center.paths.root).some(n => n.startsWith(`${PROFILE_NAME}.broken-wipe`)));
    refuse = false;
    const second = await h.center.logout();
    assert.deepEqual([second.removed, second.logoutIncomplete], [true, false]);
    assert.ok(!fs.readdirSync(h.center.paths.root).some(n => n.startsWith(`${PROFILE_NAME}.broken-`)));
  } finally { refuse = false; await h.center.stop(); h.cleanup(); }
});

test('stop aborts queued and active work and closes Edge before waiting for an unresponsive feature', { timeout: 2000 }, async () => {
  const h = harness({ script: [PORTAL_PAGE] });
  let running, finish;
  const started = new Promise(resolve => { running = resolve; });
  const work = new Promise(resolve => { finish = resolve; });
  try {
    let page;
    const active = h.center.withPage({ writes: true }, p => { page = p; running(); return work; });
    await started;
    const queued = h.center.withPage({}, () => assert.fail('queued work ran'));
    const stopping = h.center.stop();
    const late = await h.center.withPage({}, () => assert.fail('new work ran'));
    assert.strictEqual(late.ok, false);
    assert.strictEqual((await active).uncertain, true, 'a started write is held for confirmation');
    assert.strictEqual((await queued).aborted, true);
    assert.strictEqual(page.signal.aborted, true);
    assert.strictEqual(await stopping, true);
    assert.ok(h.rec.browsers[0].closed);
    assert.deepStrictEqual(await page.send('Runtime.evaluate'), { closed: true });
  } finally { finish({ ok: true }); await h.center.stop(); h.cleanup(); }
});

test('queued feature cancellation settles before the page ahead of it finishes', { timeout: 2000 }, async () => {
  const h = harness();
  let running, finish;
  const started = new Promise(resolve => { running = resolve; });
  const work = new Promise(resolve => { finish = resolve; });
  const ac = new AbortController();
  try {
    const active = h.center.withPage({}, () => { running(); return work; });
    await started;
    const queued = h.center.withPage({ signal: ac.signal }, () => assert.fail('cancelled page started'));
    ac.abort();
    assert.equal((await queued).aborted, true);
    assert.equal(h.rec.contexts.length, 1);
    finish({ ok: false });
    await active;
    await h.center.withPage({}, async () => ({ ok: false }));
    assert.equal(h.rec.contexts.length, 2, 'the cancelled queue item is skipped');
  } finally { finish({ ok: false }); await h.center.stop(); h.cleanup(); }
});

test('shutdown starts graceful Edge close while temporary context disposal is still unanswered', { timeout: 1800 }, async () => {
  let startDispose, finishDispose;
  const disposing = new Promise(resolve => { startDispose = resolve; });
  const pending = new Promise(resolve => { finishDispose = resolve; });
  const h = harness({ beforeSend: async method => {
    if (method === 'Target.disposeBrowserContext') { startDispose(); await pending; }
  } });
  try {
    const result = h.center.withPage({ writes: true }, async () => ({ ok: true }));
    await disposing;
    assert.equal(await h.center.stop(), true);
    assert.equal((await result).ok, true, 'confirmed result survives shutdown');
    assert.equal(h.rec.browsers[0].closed, true);
    assert.deepEqual(h.rec.disposed, [], 'graceful browser close did not wait for the disposal reply');
    assert.equal(fs.existsSync(h.center.paths.lock), false);
  } finally { finishDispose(); await h.center.stop(); h.cleanup(); }
});

test('a read during sign-in reaches the bounded original route before the login completes', { timeout: 2000 }, async () => {
  const { routeW3 } = require('../main/w3-login-route');
  const h = harness({ script: [LOGIN_PAGE] });
  try {
    h.center.login();
    const login = h.center._loginPromise();
    const result = await routeW3({ center: h.center, feature: 'portal', readOnly: true,
      shared: () => h.center.withPage({}, () => assert.fail('read entered active login queue')),
      legacy: async opts => { assert.deepEqual(opts, { edgeWaitMs: 4000 }); return { ok: false }; } });
    assert.equal(result.busy, true);
    assert.equal(h.center._loginPromise(), login);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('known login expiry and recent check errors bypass shared feature pages, and only expiry signals attention', async () => {
  const { routeW3 } = require('../main/w3-login-route');
  for (const [script, navError, state] of [[[LOGIN_PAGE], '', 'need-login'], [[], 'net::ERR_NAME_NOT_RESOLVED', 'error']]) {
    const h = harness({ script, navError });
    try {
      assert.equal((await h.center.check()).state, state);
      const result = await routeW3({ center: h.center, feature: 'portal', readOnly: true,
        shared: () => h.center.withPage({}, () => assert.fail('known failure started another feature page')),
        legacy: async () => ({ ok: true, via: 'legacy' }) });
      assert.equal(result.via, 'legacy');
      assert.equal(h.rec.contexts.length, 0);
      assert.equal(h.rec.launches.length, 1);
      assert.equal(h.sent.some(x => x.ch === 'w3-login:attention'), state === 'need-login');
    } finally { await h.center.stop(); h.cleanup(); }
  }
});

test('a feature falls back immediately while a quiet confirmation can recover expired sign-in', async () => {
  const hScript = [LOGIN_PAGE];
  let ready;
  const h = harness({ script: hScript, centerOpts: { timers: { clearTimeout, setInterval, clearInterval,
    setTimeout(fn, ms) { if (ms === 5000) { ready = fn; return {}; } return setTimeout(fn, ms); },
  } } });
  try {
    assert.equal((await h.center.check()).state, 'need-login');
    const r = await h.center.withPage({}, () => assert.fail('expired feature waited for recovery'));
    assert.equal(r.needsLogin, true);
    assert.equal(h.rec.contexts.length, 0);
    hScript.push(PORTAL_PAGE);
    await ready();
    assert.equal(h.center.status().state, 'ok');
    assert.equal((await h.center.withPage({}, async () => ({ ok: true }))).ok, true);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('shutdown interrupts an in-flight sign-out waiting for the room helper', { timeout: 2000 }, async () => {
  const h = harness({ script: [PORTAL_PAGE] });
  let waiting;
  const inAck = new Promise(resolve => { waiting = resolve; });
  h.center.setRoomBridge({ ack: () => { waiting(); return new Promise(() => {}); } });
  try {
    await h.center.check();
    const logout = h.center.logout();
    await inAck;
    assert.equal(await h.center.stop(), true);
    assert.equal((await logout).removed, false);
    assert.ok(fs.existsSync(h.center.paths.profile));
  } finally { await h.center.stop(); h.cleanup(); }
});

test('business pages wait for debugger release and leave response buffering to the caller', { timeout: 2000 }, async () => {
  let finish, ready, called = false;
  const wait = new Promise(resolve => { finish = resolve; });
  const blocked = new Promise(resolve => { ready = resolve; });
  const h = harness({ beforeSend: async (method, _params, sid) => {
    if (method === 'Runtime.runIfWaitingForDebugger' && sid !== 'S1') { ready(); await wait; }
  } });
  try {
    const res = h.center.withPage({}, async page => { called = true; await page.send('Network.enable'); return { ok: true }; });
    await blocked;
    assert.equal(called, false);
    finish();
    assert.equal((await res).ok, true);
    const enablers = h.rec.sendTo.filter(x => x.method === 'Network.enable' && x.sid !== 'S1');
    assert.equal(enablers.length, 1);
    assert.deepEqual(enablers[0].params, {});
  } finally { finish(); await h.center.stop(); h.cleanup(); }
});

test('a check exception schedules graceful idle close and unlocks the profile', async () => {
  let idleClose;
  const h = harness({ centerOpts: { portalUrl() { throw Error('probe failed'); }, timers: {
    setInterval, clearInterval, clearTimeout,
    setTimeout(fn, ms) { if (ms === 10000) { idleClose = fn; return {}; } return setTimeout(fn, ms); },
  } } });
  try {
    assert.equal((await h.center.check()).state, 'error');
    assert.ok(fs.existsSync(h.center.paths.lock));
    await idleClose();
    assert.equal(h.rec.browsers[0].closed, true);
    assert.equal(fs.existsSync(h.center.paths.lock), false);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('room booking can reclaim an idle center immediately without closing a login window', async () => {
  const h = harness({ script: [LOGIN_PAGE] });
  try {
    assert.equal((await h.center.check()).state, 'need-login');
    assert.equal(await h.center.releaseIdle(), true);
    assert.equal(h.rec.browsers[0].closed, true);
    assert.equal(fs.existsSync(h.center.paths.lock), false);
    h.center.login();
    assert.equal(await h.center.releaseIdle(), false);
    assert.ok(h.center._loginPromise());
  } finally { await h.center.stop(); h.cleanup(); }
});
test('网络不通不误判未登录', async () => {
  const h = harness({ script: [{ href: 'chrome-error://chromewebdata/' }] });
  const s = await h.center.check({ reason: 'user' });
  assert.deepStrictEqual([s.state, s.reason], ['error', 'network']);
  await h.center.stop(); h.cleanup();
});

test('功能页走临时上下文：只在内存搬 Cookie，用完销毁；功能报未登录只排一次门户复核，不直接判失效', async () => {
  const cookies = [{ name: 'sso', value: 'v', domain: '.portal.example', path: '/', secure: true, httpOnly: true, expires: -1 }];
  const h = harness({ script: [PORTAL_PAGE], cookies });
  await h.center.check();
  let pageSeen = null;
  const r = await h.center.withPage({ feature: 'openx' }, async page => { pageSeen = page; await page.send('Page.navigate', { url: 'https://src.example/' }); return { ok: true, value: 1 }; });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(h.rec.contexts.length, 1);
  assert.deepStrictEqual(h.rec.disposed, h.rec.contexts, '临时上下文已销毁');
  assert.strictEqual(h.rec.setCookies[0].browserContextId, pageSeen.contextId);
  assert.ok(h.rec.sent.includes('Browser.setDownloadBehavior'));
  assert.strictEqual(h.rec.setCookies[0].cookies[0].expires, undefined, '会话 Cookie 不加过期时间');
  assert.ok(h.rec.sendTo.some(x => x.method === 'Page.navigate' && x.sid === pageSeen.sessionId), '命令只发到临时页面');
  assert.strictEqual(h.center.status().state, 'ok');
  const confirmedAt = h.center.status().lastConfirmedAt;
  const r3 = await h.center.withPage({ feature: 'x' }, async () => ({ ok: true, uncertain: true }));
  assert.ok(r3.uncertain);
  assert.strictEqual(h.center.status().lastConfirmedAt, confirmedAt, '写结果未知不算确认');
  const r2 = await h.center.withPage({ feature: 'room' }, async () => ({ ok: false, needsLogin: true }));
  assert.strictEqual(r2.needsLogin, true);
  // 2026-12-09：单站停在登录页（如帖子的稼先在外部合作域）不把登录中心打成已过期；门户复核仍是已登录就保持绿。
  assert.deepStrictEqual([h.center.status().state, h.center.status().reason], ['ok', '']);
  assert.ok(!h.sent.some(x => x.ch === 'w3-login:attention'), '已登录时不闪胶囊');
  await until(() => h.center.status().lastConfirmedAt > confirmedAt && !h.center.status().bgChecking);
  assert.strictEqual(h.center.status().state, 'ok', '门户复核过一次，仍已登录');
  // 1 分钟内再报不再复核
  const again = h.center.status().lastConfirmedAt;
  await h.center.withPage({ feature: 'room' }, async () => ({ ok: false, needsLogin: true }));
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(h.center.status().lastConfirmedAt, again);
  await h.center.stop();
  assert.ok(!fs.existsSync(path.join(h.dataDir, 'w3-login', 'profile.lock')));
  h.cleanup();
});

async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('等待超时'); await new Promise(r => setTimeout(r, 10)); }
}

test('功能报未登录后门户复核确实已失效：照常判已过期（2026-12-09）', async () => {
  const h = harness({ script: [PORTAL_PAGE, LOGIN_PAGE] });
  try {
    await h.center.check();
    assert.strictEqual(h.center.status().state, 'ok');
    await h.center.withPage({ feature: 'forum' }, async () => ({ ok: false, needsLogin: true }));
    assert.strictEqual(h.center.status().state, 'ok', '功能结果本身不改总状态');
    await until(() => h.center.status().state === 'need-login');
    assert.strictEqual(h.center.status().reason, 'expired');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('后台浏览器名额排队超时：后台确认保持上次结论，用户检查给 edge-busy、1 分钟后自动再查且不挡功能（2026-12-09）', async () => {
  let busyLaunch = false;
  const retries = [];
  const timers = { clearTimeout, setInterval, clearInterval,
    setTimeout(fn, ms) { if (ms === 60000) { retries.push(fn); return { unref() {} }; } return setTimeout(fn, ms); } };
  const h = harness({ script: [PORTAL_PAGE], failWhen: () => (busyLaunch ? 'CHILD_QUEUE_TIMEOUT' : ''), centerOpts: { timers } });
  try {
    await h.center.check();
    assert.strictEqual(h.center.status().state, 'ok');
    await h.center.releaseIdle();
    busyLaunch = true;
    const s = await h.center.check({ reason: 'silent' });
    assert.deepStrictEqual([s.state, s.reason, s.bgChecking], ['ok', '', false], '后台确认没查成：保持已登录');
    assert.strictEqual(retries.length, 0, '后台类确认不排重试（包3#4 第二版不定时巡检）');
    const f = await h.center.check({ reason: 'feature' });
    assert.strictEqual(f.state, 'ok');
    assert.strictEqual(retries.length, 1, '功能报未登录后的复核撞上排队仍补查一次');
    await h.center.check({ reason: 'feature' });
    assert.strictEqual(retries.length, 1, '已排着的重试不重复排');
    const u = await h.center.check({ reason: 'user' });
    assert.deepStrictEqual([u.state, u.reason], ['error', 'edge-busy']);
    assert.match(require('../core/w3-login/state').reasonText('edge-busy'), /1 分钟后会自动再查.*重试/);
    busyLaunch = false;
    const r = await h.center.withPage({ feature: 'x' }, async () => ({ ok: true }));
    assert.strictEqual(r.ok, true, 'edge-busy 不在 1 分钟内挡住功能');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('用户检查撞上名额排队：关了后台静默确认也在 1 分钟后补查一次并恢复（审查 P1）', async () => {
  let busyLaunch = false;
  const retries = [];
  const timers = { clearTimeout, setInterval, clearInterval,
    setTimeout(fn, ms) { if (ms === 60000) { retries.push(fn); return { unref() {} }; } return setTimeout(fn, ms); } };
  const h = harness({ script: [PORTAL_PAGE], failWhen: () => (busyLaunch ? 'CHILD_QUEUE_TIMEOUT' : ''), centerOpts: { timers } });
  try {
    h.center.setSilent(false);
    await h.center.check();
    await h.center.releaseIdle();
    busyLaunch = true;
    const u = await h.center.check({ reason: 'user' });
    assert.deepStrictEqual([u.state, u.reason], ['error', 'edge-busy']);
    assert.strictEqual(retries.length, 1);
    busyLaunch = false;
    retries.shift()();
    await until(() => h.center.status().state === 'ok');
    // 补查本身再撞上排队：按静默开关（已关）不再无限重排
    await h.center.releaseIdle();
    busyLaunch = true;
    await h.center.check({ reason: 'retry' });
    assert.strictEqual(retries.length, 0);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('功能报未登录后的复核撞上名额排队：关了静默确认仍补查，真过期最终判已过期（审查 P2-1）', async () => {
  let busyLaunch = false;
  const retries = [];
  const timers = { clearTimeout, setInterval, clearInterval,
    setTimeout(fn, ms) { if (ms === 60000) { retries.push(fn); return { unref() {} }; } return setTimeout(fn, ms); } };
  const h = harness({ script: [PORTAL_PAGE, LOGIN_PAGE], failWhen: () => (busyLaunch ? 'CHILD_QUEUE_TIMEOUT' : ''), centerOpts: { timers } });
  try {
    h.center.setSilent(false);
    await h.center.check();
    assert.strictEqual(h.center.status().state, 'ok');
    await h.center.withPage({ feature: 'forum' }, async () => { busyLaunch = true; return { ok: false, needsLogin: true }; });
    await h.center.releaseIdle();
    await until(() => retries.length === 1);
    assert.strictEqual(h.center.status().state, 'ok', '复核没查成：先保持');
    busyLaunch = false;
    retries.shift()();
    await until(() => h.center.status().state === 'need-login');
    assert.strictEqual(h.center.status().reason, 'expired');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('功能页开 Edge 撞上名额排队：报 edge-busy 而不是「Edge 没能启动」（审查 P2-2）', async () => {
  const h = harness({ script: [PORTAL_PAGE], failWhen: n => (n >= 2 ? 'CHILD_QUEUE_TIMEOUT' : '') });
  try {
    await h.center.check();
    await h.center.releaseIdle();
    const r = await h.center.withPage({ feature: 'reader' }, async () => ({ ok: true }));
    assert.strictEqual(r.launchFailed, true, '仍可走兜底');
    assert.strictEqual(r.error, require('../core/w3-login/state').reasonText('edge-busy'));
  } finally { await h.center.stop(); h.cleanup(); }
});

test('关闭后磁盘令牌自检：站点存储里出现令牌形态就删掉存储目录，Cookie 不动', () => {
  const h = harness({});
  const base = path.join(h.center.paths.profile, 'Default');
  fs.mkdirSync(path.join(base, 'Local Storage', 'leveldb'), { recursive: true });
  fs.mkdirSync(path.join(base, 'Network'), { recursive: true });
  fs.writeFileSync(path.join(base, 'Network', 'Cookies'), 'c');
  fs.writeFileSync(path.join(base, 'Local Storage', 'leveldb', '000003.log'), 'xx token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk yy');
  assert.strictEqual(h.center._scrubStorage(), true);
  assert.ok(!fs.existsSync(path.join(base, 'Local Storage')));
  assert.ok(fs.existsSync(path.join(base, 'Network', 'Cookies')));
  assert.strictEqual(h.center._scrubStorage(), false);
  h.cleanup();
});

test('测试钩子：只有测试实例才拦 18080（含 ::1）；生产实例设了环境变量也拒绝并记日志', async () => {
  const on = harness({ script: [PORTAL_PAGE], env: { AI_HUB_W3_TEST_BLOCK_XGATE: '1' }, testHooks: true });
  await on.center.check({ reason: 'user' });
  const fe = on.rec.sendTo.find(x => x.method === 'Fetch.enable');
  assert.ok(fe && fe.params.patterns.some(p => p.urlPattern.includes('[::1]:18080')));
  await on.center.stop(); on.cleanup();
  const off = harness({ script: [PORTAL_PAGE], env: { AI_HUB_W3_TEST_BLOCK_XGATE: '1' }, testHooks: false });
  await off.center.check({ reason: 'user' });
  assert.ok(!off.rec.sent.includes('Fetch.enable'));
  assert.match(fs.readFileSync(path.join(off.dataDir, 'logs', 'w3-login.log'), 'utf8'), /refused/);
  await off.center.stop(); off.cleanup();
});

test('test hooks require an explicit isolated instance with a canonical temp directory', t => {
  const { w3TestHooksEnabled } = require('../core/w3-login/test-isolation');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-hooks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tempDir = path.join(root, 'temp'), home = path.join(root, 'home'), dataDir = path.join(tempDir, 'run'), prod = path.join(home, '.ai-hub-community');
  for (const dir of [dataDir, prod]) fs.mkdirSync(dir, { recursive: true });
  const env = { CLAUDE_HUB_E2E: '1', CLAUDE_HUB_E2E_WINDOW_MODE: 'hidden' };
  const opts = { env, dataDir, home, tempDir };
  assert.equal(w3TestHooksEnabled(opts), true);
  assert.equal(w3TestHooksEnabled({ ...opts, env: { AI_HUB_W3_TEST_BLOCK_XGATE: '1' } }), false);
  assert.equal(w3TestHooksEnabled({ ...opts, dataDir: prod }), false);
  assert.equal(w3TestHooksEnabled({ ...opts, dataDir: tempDir }), false);
  const alias = path.join(tempDir, 'production-alias');
  fs.symlinkSync(prod, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(w3TestHooksEnabled({ ...opts, dataDir: alias }), false);
});

test('one broken pipe uses the original path during cooldown and recovers on the next attempt', async () => {
  const { routeW3 } = require('../main/w3-login-route');
  let now = Date.now();
  const h = harness({ launchFail: 1, failCode: 'W3_PIPE_UNSUPPORTED', centerOpts: { now: () => now } });
  let fallback = 0;
  try {
    const run = () => routeW3({ center: h.center, feature: 'test', shared: () => h.center.withPage({}, async () => ({ ok: true, via: 'center' })),
      legacy: async () => { fallback += 1; return { ok: true }; } });
    assert.equal((await run()).ok, true);
    assert.deepEqual([h.center.status().enabled, h.center.status().reason], [true, 'pipe-retry']);
    assert.equal((await run()).ok, true);
    assert.equal(h.rec.launches.length, 1);
    assert.equal(fallback, 2);
    now += 60000;
    assert.equal((await run()).via, 'center');
    assert.equal(h.rec.launches.length, 2);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('two consecutive broken pipe launches rebuild once during the user check', async () => {
  let now = Date.now();
  const h = harness({ script: [PORTAL_PAGE], launchFail: 2, failCode: 'W3_PIPE_UNSUPPORTED', centerOpts: { now: () => now } });
  try {
    assert.equal((await h.center.check()).reason, 'pipe-retry');
    now += 59999;
    assert.equal((await h.center.check()).enabled, true);
    assert.equal(h.rec.launches.length, 1, 'a second failure cannot occur within one minute');
    now += 1;
    const recovered = await h.center.check();
    assert.deepEqual([recovered.enabled, recovered.state, recovered.reason], [true, 'ok', '']);
    assert.equal(h.rec.launches.length, 3, 'two failures and one successful rebuild');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('总开关与静默确认开关；功能报未登录时胶囊闪', async () => {
  const h = harness({ script: [PORTAL_PAGE], env: { AI_HUB_W3_CENTER: '0' } });
  const s = await h.center.check({ reason: 'user' });
  assert.strictEqual(s.enabled, false);
  assert.strictEqual(h.rec.launches.length, 0);
  h.cleanup();
  const k = harness({ script: [PORTAL_PAGE] });
  assert.strictEqual(k.center.setSilent(false).silentCheck, false);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(k.dataDir, 'w3-login', 'settings.json'), 'utf8')).silentCheck, false);
  await k.center.reportNeedLogin('room');
  assert.ok(k.sent.some(x => x.ch === 'w3-login:attention'));
  await k.center.stop(); k.cleanup();
});

test('路由：首选登录中心，失败静默走旧路；都失败返回需要登录；退出后不走旧路；计数只记次数', async () => {
  const { routeW3 } = require('../main/w3-login-route');
  const h = harness({ script: [PORTAL_PAGE] });
  const calls = [];
  const shared = ok => async () => { calls.push('shared'); return ok ? { ok: true, via: 'center' } : { ok: false, needsLogin: true, writePhaseEntered: false }; };
  const legacy = ok => async () => { calls.push('legacy'); return ok ? { ok: true, via: 'legacy' } : { ok: false, error: 'x' }; };
  assert.strictEqual((await routeW3({ center: h.center, feature: 'w3', shared: shared(true), legacy: legacy(true) })).via, 'center');
  assert.strictEqual((await routeW3({ center: h.center, feature: 'w3', shared: shared(false), legacy: legacy(true) })).via, 'legacy');
  const both = await routeW3({ center: h.center, feature: 'w3', shared: shared(false), legacy: legacy(false) });
  assert.strictEqual(both.needsLogin, true);
  const stats = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'w3-login', 'route-stats.json'), 'utf8'));
  assert.deepStrictEqual([stats.w3.center, stats.w3.legacy, stats.w3.failed], [1, 1, 1]);
  // 写结果未知、写阶段已进入、网络错误：不兜底重发
  calls.length = 0;
  for (const bad of [{ ok: false, writePhaseEntered: true }, { ok: false, evalInterrupted: true, needsLogin: true },
    { ok: false, needsLogin: true }, { ok: false, unavailable: true }, { ok: false, needsLogin: true, writePhaseEntered: false, netError: 'ERR_X' }]) {
    const r = await routeW3({ center: h.center, feature: 'issue', shared: async () => bad, legacy: legacy(true) });
    assert.notStrictEqual(r.via, 'legacy');
  }
  const threw = await routeW3({ center: h.center, feature: 'issue', shared: async () => { throw Error('interrupted'); }, legacy: legacy(true) });
  assert.strictEqual(threw.uncertain, true);
  assert.ok(!calls.includes('legacy'));
  await h.center.logout();
  calls.length = 0;
  const p = await routeW3({ center: h.center, feature: 'w3', shared: shared(true), legacy: legacy(true) });
  assert.deepStrictEqual([p.paused, calls.length], [true, 0]);
  assert.strictEqual((await routeW3({ center: null, feature: 'w3', shared: shared(true), legacy: legacy(true) })).via, 'legacy', '没有登录中心只走旧路');
  h.cleanup();
});

test('内源口令：有登录中心时先在临时页面里取，取不到再复制登录态；退出（暂停）时不取', async () => {
  const { createOpenxCredential } = require('../main/openx-credential');
  const calls = [];
  const center = { enabled: () => true, status: () => ({ paused: false }), closeIdle: async () => calls.push('closeIdle'),
    withPage: async (_o, fn) => { calls.push('center'); return fn({ send: async () => ({}), closed: false }); } };
  const runInEdge = async o => { calls.push(o.page ? 'run-page' : o.copyLoginState ? 'run-copy' : 'run-blank'); return o.page ? { ok: true, value: { token: 'eyJmake.token.value1' } } : { ok: false }; };
  const cred = createOpenxCredential({ env: {}, logger: { info() {} }, runInEdge, findEdgeFn: () => 'msedge.exe', pageUrl: () => 'https://src.example/x', enabled: () => true, w3Center: () => center });
  const tok = await cred.getToken({ reason: 't' });
  assert.ok(tok);
  assert.deepStrictEqual(calls, ['center', 'run-page']);
  assert.strictEqual(cred.diagnostics().last.via, 'w3-center');
  cred.invalidate();
  const paused = { ...center, status: () => ({ paused: true }) };
  calls.length = 0;
  const cred2 = createOpenxCredential({ env: {}, logger: { info() {} }, runInEdge, findEdgeFn: () => 'msedge.exe', pageUrl: () => 'https://src.example/x', enabled: () => true, w3Center: () => paused });
  assert.strictEqual(await cred2.getToken({ reason: 't', interactive: true }), null);
  assert.deepStrictEqual(calls, []);
  const fail = { ...center, withPage: async () => { calls.push('center'); return { ok: false, needsLogin: true }; } };
  const cred3 = createOpenxCredential({ env: {}, logger: { info() {} }, runInEdge, findEdgeFn: () => 'msedge.exe', pageUrl: () => 'https://src.example/y', enabled: () => true, w3Center: () => fail });
  await cred3.getToken({ reason: 't', interactive: true });
  assert.deepStrictEqual(calls, ['center', 'closeIdle', 'run-copy'], '中心没取到 → 让出名额 → 复制登录态兜底，不再叠加空白一趟');
});

test('sign-out blocks original browser paths even with the center disabled or sign-out during fallback', async () => {
  const route = require('../main/w3-login-route');
  let paused = true;
  const center = { enabled: () => !paused, status: () => ({ paused }), closeIdle: async () => { paused = true; return true; } };
  const legacy = async () => assert.fail('launched an original browser after sign-out');
  const shared = async () => ({ ok: false, needsLogin: true, writePhaseEntered: false });
  assert.equal((await route.routeW3({ center, shared, legacy })).paused, true);
  paused = false;
  assert.equal((await route.routeW3({ center, shared, legacy })).paused, true);
  const capture = require('../main/company-edge-capture');
  const original = capture.runInEdge;
  capture.runInEdge = legacy;
  route.setCenter(center);
  try {
    assert.equal((await route.centerRunInEdge('issue')({ copyLoginState: true, writeScript: 'x' })).paused, true);
    paused = false;
    assert.equal((await route.centerRunInEdge('issue')({ copyLoginState: true, writeScript: 'x' })).paused, true);
  } finally { capture.runInEdge = original; route.setCenter(null); }
});

test('sign-out clears and gates the shared credential cache and blocks a concurrent fallback', async () => {
  const { createOpenxCredential, setW3Center } = require('../main/openx-credential');
  const cache = require('../main/openx-token-cache');
  const h = harness();
  const opts = { env: {}, logger: { info() {} }, findEdgeFn: () => 'msedge.exe', pageUrl: () => 'https://src.example/x', enabled: () => true };
  setW3Center(h.center);
  try {
    assert.equal(cache.remember('fixture'), true);
    const cred = createOpenxCredential(opts);
    assert.equal(await cred.getToken(), 'fixture');
    await h.center.logout();
    h.center.setEnabled(false);
    assert.equal(cred.peek(), '');
    assert.equal(await cred.getToken({ interactive: true }), null);
    assert.equal(cache.remember('new-fixture'), false);
    await cache.getJsonWithToken(() => assert.fail('signed-out cache used over network'), 'https://src.example/x');
  } finally { setW3Center(null); cache.clear(); await h.center.stop(); h.cleanup(); }
  let paused = false;
  const racing = { enabled: () => true, status: () => ({ paused }), withPage: async () => ({ needsLogin: true }),
    closeIdle: async () => { paused = true; return true; } };
  const cred = createOpenxCredential({ ...opts, w3Center: () => racing, runInEdge: () => assert.fail('signed-out fallback started') });
  assert.equal(await cred.getToken({ interactive: true }), null);
  assert.equal(paused, true);
});

test('老模块替身：空白配置那一趟进登录中心临时页面，复制登录态那一趟照旧；中心关着时完全照旧', async () => {
  const route = require('../main/w3-login-route');
  const capture = require('../main/company-edge-capture');
  const orig = capture.runInEdge;
  const seen = [];
  capture.runInEdge = async o => { seen.push(o.page ? 'page' : o.copyLoginState ? 'copy' : 'blank'); return { ok: true, writePhaseTracked: !!o.writeScript }; };
  try {
    const center = { enabled: () => true, closeIdle: async () => seen.push('closeIdle'), withPage: async (_o, fn) => fn({ send: async () => ({}) }) };
    route.setCenter(center);
    const run = route.centerRunInEdge('issue');
    const r = await run({ copyLoginState: false, writeScript: 'x' });
    assert.strictEqual(r.writePhaseTracked, true, '两阶段字段原样返回');
    await run({ copyLoginState: true });
    assert.deepStrictEqual(seen, ['page', 'closeIdle', 'copy']);
    route.setCenter({ enabled: () => false });
    seen.length = 0;
    await run({ copyLoginState: false });
    assert.deepStrictEqual(seen, ['blank']);
  } finally { capture.runInEdge = orig; route.setCenter(null); }
});

test('考勤专用通道经 pageAsEdge 在临时页面里跑：截到打卡接口即成功，不起自己的 Edge', async () => {
  const route = require('../main/w3-login-route');
  const { captureWithEdge } = require('../main/company-attendance-edge');
  const listeners = new Set();
  let evalN = 0;
  const page = {
    closed: false, on: f => listeners.add(f), off: f => listeners.delete(f),
    send: async (method) => {
      if (method === 'Page.navigate') {
        setTimeout(() => { for (const f of listeners) { f({ method: 'Network.responseReceived', params: { requestId: 'r1', response: { url: 'https://hr.example/attendanceCompanion/queryCardRecord', mimeType: 'application/json' } } }); f({ method: 'Network.loadingFinished', params: { requestId: 'r1' } }); } }, 5);
        return { result: {} };
      }
      if (method === 'Network.getResponseBody') return { result: { body: JSON.stringify({ data: [{ t: 1 }] }), base64Encoded: false } };
      if (method === 'Runtime.evaluate') { evalN += 1; return { result: { result: { value: { host: 'hr.example', hasCardTab: false } } } }; }
      return { result: {} };
    },
  };
  const r = await captureWithEdge({ url: 'https://hr.example/x', pollMs: 10, timeoutMs: 3000, env: {}, ...route.pageAsEdge(page) });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.records, [{ t: 1 }]);
  assert.strictEqual(listeners.size, 0, '用完摘掉事件监听');
});

// ---- 体验改进（2026-12-08）：xGate 推广条、登录方式统计、--app 开关、就地登录后自动继续 ----
const promoScripts = h => h.rec.sendTo.filter(x => x.method === 'Page.addScriptToEvaluateOnNewDocument' && /hub-w3-xgate-tip/.test(x.params.source || ''));
const methodStats = h => { try { return JSON.parse(fs.readFileSync(path.join(h.dataDir, 'w3-login', 'login-methods.json'), 'utf8')); } catch { return null; } };

test('登录小窗：免密没确认时注入推广条（隔离环境、只显示不挡点击）；xGate 登上后计入 xgate、下次登录不再显示', async () => {
  const h = harness({ script: [{ ...XGATE_PAGE, xgateResult: 200 }, PORTAL_PAGE], centerOpts: { loginAutomaticMs: 400 } });
  try {
    h.center.login();
    await h.center._loginPromise();
    assert.deepStrictEqual([h.center.status().state, h.center.status().xgate], ['ok', 'on']);
    const first = promoScripts(h);
    assert.strictEqual(first.length, 1);
    assert.strictEqual(first[0].params.worldName, 'hubW3LoginObservation');
    assert.match(first[0].params.source, /pointer-events:none/);
    assert.match(first[0].params.source, /开启 xGate 免密：以后不用再输密码，Hub 自动保持登录/);
    assert.deepStrictEqual(Object.values(methodStats(h).days), [{ xgate: 1 }]);
    assert.strictEqual(h.center.status().lastMethod, 'xgate');
    h.center.login();
    await h.center._loginPromise();
    assert.strictEqual(promoScripts(h).length, 1, '免密已开启：第二次登录不再注入');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('登录方式统计：用户在小窗里输入过记为 manual；登录态本来就在（没输入、没走 xGate）不记', async () => {
  const h = harness({ script: [{ ...LOGIN_PAGE, input: true }, PORTAL_PAGE], centerOpts: { loginAutomaticMs: 400 } });
  try {
    h.center.login();
    await h.center._loginPromise();
    assert.strictEqual(h.center.status().state, 'ok');
    assert.deepStrictEqual(Object.values(methodStats(h).days), [{ manual: 1 }]);
    assert.strictEqual(h.center.status().lastMethod, 'manual', '胶囊成功卡片据此推免密（审查 m6 P0-2）');
    await h.center.check({ reason: 'user' }); // 停在门户：登录态还在
    assert.deepStrictEqual(Object.values(methodStats(h).days), [{ manual: 1 }]);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('--app 开关：默认应用窗口；setAppWindow(false) 后下次登录用普通窗口；环境变量优先', async () => {
  const h = harness({ script: [PORTAL_PAGE] });
  try {
    h.center.login(); await h.center._loginPromise();
    assert.strictEqual(h.rec.launches[0].appWindow, true);
    h.center.setAppWindow(false);
    h.center.login(); await h.center._loginPromise();
    assert.strictEqual(h.rec.launches.at(-1).appWindow, false);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(h.dataDir, 'w3-login', 'settings.json'), 'utf8')).appWindow, false);
  } finally { await h.center.stop(); h.cleanup(); }
  const k = harness({ script: [PORTAL_PAGE], env: { AI_HUB_W3_APP_WINDOW: '0' } });
  try {
    k.center.login(); await k.center._loginPromise();
    assert.strictEqual(k.rec.launches[0].appWindow, false);
  } finally { await k.center.stop(); k.cleanup(); }
});

test('就地登录后自动继续：没登录时拉起登录小窗，登上后把功能跑一次；已登录直接跑、不起 Edge', async () => {
  const h = harness({ script: [PORTAL_PAGE] });
  try {
    let runs = 0;
    const r = await h.center.loginAndContinue('forum', () => { runs += 1; return 'reread'; });
    assert.deepStrictEqual(r, { ok: true, value: 'reread' });
    assert.strictEqual(runs, 1);
    assert.strictEqual(h.rec.launches.length, 1);
    assert.strictEqual(h.rec.launches[0].visible, true);
    const again = await h.center.loginAndContinue('forum', () => { runs += 1; return 'direct'; });
    assert.deepStrictEqual(again, { ok: true, value: 'direct' });
    assert.strictEqual(h.rec.launches.length, 1, '已登录不再起 Edge');
    assert.match(fs.readFileSync(path.join(h.dataDir, 'logs', 'w3-login.log'), 'utf8'), /continue forum armed[\s\S]*continue forum ran/);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('就地登录后自动继续：登录失败就放弃、不跑功能；退出 w3 登录时直接说明', async () => {
  const h = harness({ launchFail: 1 });
  try {
    let runs = 0;
    const r = await h.center.loginAndContinue('forum', () => { runs += 1; });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.needsLogin, true);
    assert.ok(r.error);
    assert.strictEqual(runs, 0);
    await h.center.logout();
    const p = await h.center.loginAndContinue('forum', () => { runs += 1; });
    assert.deepStrictEqual([p.ok, p.paused, runs], [false, true, 0]);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('就地登录后自动继续：功能跑得比剩余超时还久也不误报；再来一次 login-ok 不跑第二遍；在 login-ok 回调里调用直接跑（审查 m6 P1-1）', async () => {
  const h = harness({ script: [PORTAL_PAGE] });
  try {
    let runs = 0;
    const r = await h.center.loginAndContinue('forum', async () => { runs += 1; await delay(250); return 'slow'; }, { timeoutMs: 200 });
    assert.deepStrictEqual(r, { ok: true, value: 'slow' });
    assert.strictEqual(runs, 1);
    let inner = null;
    const k = harness({ script: [PORTAL_PAGE] });
    try {
      k.center.on('login-ok', () => { inner = k.center.loginAndContinue('portal', () => 'direct', { timeoutMs: 60000 }); });
      k.center.login();
      await k.center._loginPromise();
      assert.ok(inner, 'login-ok 回调里发起了');
      const v = await Promise.race([inner, delay(1000).then(() => 'hung')]);
      assert.deepStrictEqual(v, { ok: true, value: 'direct' });
    } finally { await k.center.stop(); k.cleanup(); }
  } finally { await h.center.stop(); h.cleanup(); }
});

// ---------- 默认浏览器回传（2026-12-09，w3 登录三层改造）----------
const W3URL = 'https://w3.example.com/';
const W3_PAGE = { href: 'https://w3.example.com/next/index.html', textLen: 400, account: true };
const W3_LOGIN = { href: 'https://login.example.com/login1/', pwd: true };
const SSO = { name: 'hwsso_login', value: 'v+1/=', domain: '.example.com', path: '/', secure: false, httpOnly: true, session: true, expires: -1 };
function browserHarness(browserLogin, opts = {}) {
  const calls = [];
  const h = harness({ ...opts, centerOpts: { portalUrl: () => W3URL, openExternal: async () => {}, browserLogin: async o => { calls.push(o); return browserLogin(o); }, ...(opts.centerOpts || {}) } });
  if (opts.enable !== false) h.center.setBrowserLogin(true); // 首版默认关（#77），这组用例先打开开关
  return { ...h, calls };
}

test('浏览器回传：日常浏览器登好 → Cookie 写进登录中心资料默认上下文、后台确认后变绿，不弹 Edge 小窗、不改免密结论', async () => {
  const h = browserHarness(async () => ({ ok: true, outcome: 'ok', cookies: [SSO] }), { script: [W3_PAGE] });
  try {
    const st0 = h.center.login();
    assert.equal(st0.state, 'logging-in');
    const r = await h.center._loginPromise();
    assert.deepEqual([r.state, r.reason, r.lastMethod, r.xgate], ['ok', '', 'browser', 'unknown']);
    assert.equal(h.calls.length, 1);
    assert.deepEqual([h.calls[0].userInitiated, h.calls[0].domain], [true, 'example.com']);
    assert.ok(h.rec.launches.every(l => l.visible === false), '只起后台 Edge，不弹小窗');
    assert.ok(h.rec.browsers.every(b => b.closedFlag), '写完 Cookie 立刻正常关掉后台 Edge（会话 Cookie 落盘、让出登录资料，审查 P1-3）');
    const set = h.rec.setCookies[0];
    assert.equal(set.browserContextId, undefined, '写进默认上下文（持久资料）');
    assert.ok(set.cookies.some(c => c.name === 'hwsso_login' && c.domain === '.example.com' && c.value === 'v+1/='));
  } finally { await h.center.stop(); h.cleanup(); }
});

test('浏览器回传：等待中显示「请在浏览器里完成」；走不通（fallback）时自动改开 Edge 小窗', async () => {
  let seen = '';
  let h;
  h = browserHarness(async () => { seen = h.center.status().reason; return { ok: false, outcome: 'error', reason: 'cb-dns', fallback: true }; }, { script: [W3_PAGE] });
  try {
    h.center.login();
    const r = await h.center._loginPromise();
    assert.equal(seen, 'browser-waiting');
    assert.equal(r.state, 'ok');
    assert.equal(h.rec.launches[0].visible, true, '交回 Edge 小窗');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('浏览器回传：浏览器已登但门户不认带回的 Cookie → 交回 Edge 小窗', async () => {
  // 剧本一直停在登录页：后台确认判未登录 → 交回 Edge 小窗（小窗里同样停在登录页，最终未登录）。
  const h = browserHarness(async () => ({ ok: true, cookies: [SSO] }), { script: [W3_LOGIN], centerOpts: { loginMaxMs: 400, loginAutomaticMs: 300 } });
  try {
    h.center.login();
    const r = await h.center._loginPromise();
    assert.equal(h.rec.launches[0].visible, false);
    assert.ok(h.rec.launches.some(l => l.visible === true), `后台确认不过后打开 Edge 小窗 ${JSON.stringify([r.state, r.reason, h.rec.launches.map(l => l.visible)])}`);
    assert.equal(r.state, 'need-login');
    assert.notEqual(r.lastMethod, 'browser', '没确认上不记浏览器登录');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('浏览器回传：超时 / 取消直接出结论，不再开 Edge；关掉开关后只用 Edge 小窗', async () => {
  const t = browserHarness(async () => ({ ok: false, reason: 'timeout', fallback: false }));
  try {
    t.center.login();
    const r = await t.center._loginPromise();
    assert.deepEqual([r.state, r.reason], ['need-login', 'timeout']);
    assert.equal(t.rec.launches.length, 0);
  } finally { await t.center.stop(); t.cleanup(); }
  const c = browserHarness(o => new Promise(resolve => o.signal.addEventListener('abort', () => resolve({ ok: false, reason: 'cancelled', fallback: false }))));
  try {
    c.center.login();
    await until(() => c.calls.length === 1);
    c.center.cancel();
    const r = await c.center._loginPromise();
    assert.deepEqual([r.state, r.reason], ['need-login', 'browser-cancelled']);
    assert.equal(c.rec.launches.length, 0);
  } finally { await c.center.stop(); c.cleanup(); }
  const off = browserHarness(async () => ({ ok: true, cookies: [SSO] }), { script: [W3_PAGE] });
  try {
    assert.equal(off.center.status().browserLoginAvailable, true);
    off.center.setBrowserLogin(false);
    assert.equal(off.center.status().browserLogin, false);
    off.center.login();
    await off.center._loginPromise();
    assert.equal(off.calls.length, 0);
    assert.equal(off.rec.launches[0].visible, true);
  } finally { await off.center.stop(); off.cleanup(); }
});

test('浏览器回传：门户不在 w3.<域>（测试假门户等）或没有打开浏览器的能力时不启用，行为与原来一致', async () => {
  const h = harness({ script: [PORTAL_PAGE], centerOpts: { openExternal: async () => {}, browserLogin: async () => { throw new Error('不该调用'); } } });
  try {
    assert.equal(h.center.status().browserLoginAvailable, false);
    assert.equal(h.center.login().reason, 'opening-edge');
    const r = await h.center._loginPromise();
    assert.equal(r.state, 'ok');
  } finally { await h.center.stop(); h.cleanup(); }
  const n = harness({ script: [W3_PAGE], centerOpts: { portalUrl: () => W3URL, browserLogin: async () => { throw new Error('不该调用'); } } });
  try {
    assert.equal(n.center.status().browserLoginAvailable, false);
    n.center.login();
    assert.equal((await n.center._loginPromise()).state, 'ok');
  } finally { await n.center.stop(); n.cleanup(); }
});

test('浏览器回传：首版默认关——没打开开关时点登录照旧开 Edge 小窗，面板显示开关但未勾选；环境变量可强制隐藏（#77）', async () => {
  const h = browserHarness(async () => { throw new Error('默认关时不该调用'); }, { script: [W3_PAGE], enable: false });
  try {
    const st = h.center.status();
    assert.deepEqual([st.browserLogin, st.browserLoginAvailable], [false, true]);
    assert.equal(h.center.login().reason, 'opening-edge');
    const r = await h.center._loginPromise();
    assert.equal(r.state, 'ok');
    assert.equal(h.calls.length, 0);
    assert.equal(h.rec.launches[0].visible, true);
    assert.equal(h.center.setBrowserLogin(true).browserLogin, true, '打开后状态如实回报');
  } finally { await h.center.stop(); h.cleanup(); }
  const forced = browserHarness(async () => { throw new Error('不该调用'); }, { script: [W3_PAGE], env: { AI_HUB_W3_BROWSER_LOGIN: '0' } });
  try {
    assert.deepEqual([forced.center.status().browserLogin, forced.center.status().browserLoginAvailable], [false, false], '强制关时如实显示为关');
    forced.center.login();
    await forced.center._loginPromise();
    assert.equal(forced.calls.length, 0, '环境变量强制关优先于开关');
  } finally { await forced.center.stop(); forced.cleanup(); }
});

test('浏览器回传（审查 P1-1/P1-3/P2-2）：点登录立刻显示「请在浏览器里完成」不闪「正在打开 Edge」；环境变量 =1 强制开；开关切换立即推送状态', async () => {
  const h = browserHarness(async () => ({ ok: true, cookies: [SSO] }), { script: [W3_PAGE] });
  try {
    assert.equal(h.center.login().reason, 'browser-waiting');
    await h.center._loginPromise();
  } finally { await h.center.stop(); h.cleanup(); }
  const e = browserHarness(async () => ({ ok: true, cookies: [SSO] }), { script: [W3_PAGE], enable: false, env: { AI_HUB_W3_BROWSER_LOGIN: '1' } });
  try {
    assert.deepEqual([e.center.status().browserLogin, e.center.status().browserLoginAvailable], [true, true]);
    e.center.login();
    assert.equal((await e.center._loginPromise()).lastMethod, 'browser');
    assert.equal(e.calls.length, 1);
  } finally { await e.center.stop(); e.cleanup(); }
  const p = browserHarness(async () => ({ ok: true, cookies: [SSO] }), { script: [W3_PAGE], enable: false });
  try {
    const before = p.sent.length;
    p.center.setBrowserLogin(true);
    const pushed = p.sent.slice(before).filter(m => m.ch === 'w3-login:state');
    assert.ok(pushed.length >= 1 && pushed[pushed.length - 1].data.browserLogin === true, '切换后立即推送新状态');
  } finally { await p.center.stop(); p.cleanup(); }
});

test('浏览器回传（审查 P1-3）：Cookie 写完时用户已点取消 → 不报登录成功', async () => {
  let h;
  h = browserHarness(async () => ({ ok: true, cookies: [SSO] }), { script: [{ ...W3_PAGE, onSample() { h.center.cancel(); } }] });
  try {
    h.center.login();
    const r = await h.center._loginPromise();
    assert.notEqual(r.state, 'ok');
    assert.notEqual(r.lastMethod, 'browser');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('浏览器回传（审查 P2-2）：已有浏览器登录在进行中 → 显示「已有一个浏览器登录在进行中」，不说「窗口被关闭」', async () => {
  const h = browserHarness(async () => ({ ok: false, reason: 'cb-busy', fallback: false }));
  try {
    h.center.login();
    const r = await h.center._loginPromise();
    assert.deepEqual([r.state, r.reason], ['error', 'browser-busy']);
    assert.match(reasonText('browser-busy'), /浏览器登录在进行中/);
    assert.equal(h.rec.launches.length, 0);
  } finally { await h.center.stop(); h.cleanup(); }
});

// ---------- 新手兜底链（2026-12-09，设计稿 B v2）----------
const waitFor = async (pred, ms = 2000) => { const end = Date.now() + ms; while (!pred()) { if (Date.now() > end) throw new Error('waitFor timeout'); await delay(5); } };
const hangBrowser = o => new Promise(res => o.signal.addEventListener('abort', () => res({ ok: false, outcome: 'need-login', reason: 'cancelled' })));
const chainDiag = require('../core/w3-login/chain-diag');

test('兜底链 §2：第 ② 步开关三级优先——环境变量 > 用户显式设置 > 新手来源默认开、右上角默认关', async () => {
  const steps = async (h, opts) => { const s = h.center.login(opts).chain.steps; await delay(40); h.center.cancel(); await h.center._loginPromise(); return s; };
  const a = browserHarness(hangBrowser, { enable: false, script: [W3_PAGE] });
  try {
    assert.deepEqual(await steps(a, { source: 'pill' }), ['edge'], '右上角未设置：关（#77）');
    assert.deepEqual(await steps(a, { source: 'onboarding', skipSilent: true }), ['browser', 'edge'], '一道题 / 首页卡片未设置：开');
    a.center.setBrowserLogin(false);
    assert.deepEqual(await steps(a, { source: 'onboarding', skipSilent: true }), ['edge'], '用户显式关掉：新手来源也关');
  } finally { await a.center.stop(); a.cleanup(); }
  const b = browserHarness(hangBrowser, { enable: false, script: [W3_PAGE], env: { AI_HUB_W3_BROWSER_LOGIN: '1' } });
  try {
    b.center.setBrowserLogin(false);
    assert.deepEqual(await steps(b, { source: 'pill' }), ['browser', 'edge'], '环境变量强制开压过显式关');
  } finally { await b.center.stop(); b.cleanup(); }
});

test('兜底链 §1：免密已开时新手来源先走第 ① 步；调用方刚判过没登录（skipSilent）跳过；chain=0 只跑首步', async () => {
  const XG = { ...XGATE_PAGE, href: 'https://login.example.com/sso', xgateOrigin: 'https://login.example.com/sso' };
  const h = browserHarness(hangBrowser, { enable: false, script: [XG, { ...XG, xgateResult: 200 }, W3_PAGE] });
  try {
    const s0 = await h.center.check({ reason: 'user' });
    assert.equal(s0.xgate, 'on');
    let st = h.center.login({ source: 'onboarding' });
    assert.deepEqual([st.chain.steps, st.reason], [['xgate', 'browser', 'edge'], 'xgate-trying']);
    await delay(40); h.center.cancel(); await h.center._loginPromise();
    st = h.center.login({ source: 'onboarding', skipSilent: true });
    assert.deepEqual(st.chain.steps, ['browser', 'edge']);
    await delay(40); h.center.cancel(); await h.center._loginPromise();
    st = h.center.login({ source: 'pill' });
    assert.deepEqual(st.chain.steps, ['edge'], '右上角不走免密静默步');
    await delay(40); h.center.cancel(); await h.center._loginPromise();
  } finally { await h.center.stop(); h.cleanup(); }
  const k = browserHarness(hangBrowser, { enable: false, script: [W3_PAGE], env: { AI_HUB_W3_CHAIN: '0' } });
  try {
    const st = k.center.login({ source: 'onboarding', skipSilent: true });
    assert.deepStrictEqual([st.chain.steps, st.chain.nextStep], [['browser'], null], '只跑这一步：运行中没有下一步（不出「改用小窗」）');
    await delay(40); k.center.cancel();
    const r = await k.center._loginPromise();
    assert.equal(r.chain.nextStep, 'edge', '停下后才给「换一种方式」的下一步');
  } finally { await k.center.stop(); k.cleanup(); }
});

test('兜底链：浏览器那步「改用小窗」在同一个登录任务里切到 Edge，不发 login-failed，登录并继续照常领取一次', async () => {
  const h = browserHarness(hangBrowser, { enable: false, script: [W3_PAGE] });
  try {
    let failed = 0, runs = 0;
    h.center.on('login-failed', () => { failed += 1; });
    const p = h.center.loginAndContinue('ascend-free-key', () => { runs += 1; return 'key'; }, { forceLogin: true, userInitiated: true, source: 'onboarding', skipSilent: true });
    await waitFor(() => h.center.status().reason === 'browser-waiting');
    const s1 = h.center.status();
    assert.deepEqual([s1.chain.step, s1.chain.nextStep, s1.chain.index, s1.chain.active], ['browser', 'edge', 0, true]);
    h.center.advance();
    const r = await p;
    assert.deepEqual(r, { ok: true, value: 'key' });
    assert.deepEqual([runs, failed], [1, 0]);
    assert.equal(h.rec.launches.filter(l => l.visible === true).length, 1, '切到登录小窗');
    const s = h.center.status();
    assert.deepEqual([s.state, s.chain.active, s.chain.lastStep, s.chain.nextStep], ['ok', false, 'edge', null]);
    const last = chainDiag.read(h.dataDir).pop();
    assert.deepEqual([last.source, last.outcome, last.steps.map(x => x.step + ':' + x.outcome + ':' + x.reason)], ['onboarding', 'ok', ['browser:next:advance', 'edge:ok:']]);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('兜底链：取消停整条链，保留 nextStep；「换一种方式」从下一步起，不重跑已取消的浏览器步', async () => {
  const h = browserHarness(hangBrowser, { enable: false, script: [W3_PAGE] });
  try {
    h.center.login({ source: 'onboarding', skipSilent: true });
    await waitFor(() => h.center.status().reason === 'browser-waiting');
    h.center.cancel();
    const r = await h.center._loginPromise();
    assert.deepEqual([r.state, r.reason, r.chain.active, r.chain.nextStep], ['need-login', 'browser-cancelled', false, 'edge']);
    assert.equal(h.rec.launches.filter(l => l.visible === true).length, 0, '取消后不自动开小窗');
    const st = h.center.login({ source: 'onboarding', startStep: 'edge' });
    assert.deepEqual(st.chain.steps, ['edge']);
    const r2 = await h.center._loginPromise();
    assert.equal(r2.state, 'ok');
    assert.equal(h.calls.length, 1, '浏览器步只跑过一次');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('兜底链 §3：Edge 不可用（没装）时新手来源就地出结论，不让用户白登一趟浏览器', async () => {
  // 每次登录现查（复审 P0-1 后不再沿用上一次的结论）：进浏览器步前的前置检查报「没有 Edge」。
  const h = browserHarness(async () => ({ ok: true, cookies: [SSO] }), { enable: false, script: [W3_PAGE], centerOpts: { edgePrecheck: () => 'no-edge' } });
  try {
    h.center.login({ source: 'onboarding', skipSilent: true });
    const r = await h.center._loginPromise();
    assert.deepEqual([r.state, r.reason, r.chain.nextStep], ['error', 'no-edge', null]);
    assert.equal(h.calls.length, 0, '没打开日常浏览器');
    const last = chainDiag.read(h.dataDir).pop();
    assert.deepEqual(last.steps, [{ step: 'browser', outcome: 'blocked', reason: 'no-edge', ms: 0 }]);
    assert.match(chainDiag.feedbackSummary({ dataDir: h.dataDir }), /日常浏览器（Edge 不可用） no-edge/);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('兜底链 §4：loginAndContinue forceLogin 在「已登录」时也真正拉起登录；不带时直接跑', async () => {
  const h = harness({ script: [PORTAL_PAGE] });
  try {
    h.center.login();
    await h.center._loginPromise();
    assert.equal(h.center.status().state, 'ok');
    const n = h.rec.launches.length;
    assert.deepEqual(await h.center.loginAndContinue('f', () => 1), { ok: true, value: 1 });
    assert.equal(h.rec.launches.length, n, '不带 forceLogin 不起 Edge');
    assert.deepEqual(await h.center.loginAndContinue('f', () => 2, { forceLogin: true, userInitiated: true }), { ok: true, value: 2 });
    assert.ok(h.rec.launches.length > n, 'forceLogin 真正拉起了登录');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('兜底链 §1：全新用户免密状态未知也先试第 ① 步（免密登上即结束）；xGate 端口探活不通就跳过、不白起无头 Edge', async () => {
  const XG = { ...XGATE_PAGE, href: 'https://login.example.com/sso', xgateOrigin: 'https://login.example.com/sso' };
  const h = browserHarness(hangBrowser, { enable: false, script: [XG, { ...XG, xgateResult: 200 }, W3_PAGE] });
  try {
    const st = h.center.login({ source: 'onboarding' });
    assert.deepEqual([st.xgate, st.chain.steps], ['unknown', ['xgate', 'browser', 'edge']]);
    const r = await h.center._loginPromise();
    assert.deepEqual([r.state, r.xgate, r.chain.lastStep], ['ok', 'on', 'xgate']);
    assert.equal(h.calls.length, 0, '免密登上了，不再打开日常浏览器');
    assert.ok(h.rec.launches.every(l => l.visible === false), '全程无头');
  } finally { await h.center.stop(); h.cleanup(); }
  const k = browserHarness(async () => ({ ok: true, cookies: [SSO] }), { enable: false, script: [W3_PAGE], centerOpts: { probeXgate: async () => 'absent' } });
  try {
    k.center.login({ source: 'onboarding' });
    const r = await k.center._loginPromise();
    assert.deepEqual([r.state, r.chain.lastStep], ['ok', 'browser']);
    const last = chainDiag.read(k.dataDir).pop();
    assert.deepEqual(last.steps.map(x => x.step + ':' + x.outcome + ':' + x.reason), ['xgate:next:no-xgate', 'browser:done:']);
    assert.ok(k.rec.launches.every(l => l.visible === false), '跳过第 ① 步：只有导入 Cookie 用的后台 Edge');
  } finally { await k.center.stop(); k.cleanup(); }
});

test('兜底链 §3：第 ① 步被跳过、没有近期 Edge 报错时，进浏览器步前先查本机 Edge——没有就直接出结论，不让用户白登', async () => {
  const h = browserHarness(async () => ({ ok: true, cookies: [SSO] }), { enable: false, script: [W3_PAGE], centerOpts: { probeXgate: async () => 'absent', edgePrecheck: () => 'no-edge' } });
  try {
    h.center.login({ source: 'onboarding' });
    const r = await h.center._loginPromise();
    assert.deepEqual([r.state, r.reason], ['error', 'no-edge']);
    assert.equal(h.calls.length, 0, '没打开日常浏览器');
    assert.deepEqual(chainDiag.read(h.dataDir).pop().steps.map(x => x.step + ':' + x.outcome + ':' + x.reason), ['xgate:next:no-xgate', 'browser:blocked:no-edge']);
  } finally { await h.center.stop(); h.cleanup(); }
  const k = browserHarness(async () => ({ ok: true, cookies: [SSO] }), { enable: false, script: [W3_PAGE], centerOpts: { edgePrecheck: () => '' } });
  try {
    k.center.login({ source: 'onboarding', skipSilent: true });
    const r = await k.center._loginPromise();
    assert.deepEqual([r.state, r.chain.lastStep], ['ok', 'browser'], 'Edge 在：照常走浏览器');
  } finally { await k.center.stop(); k.cleanup(); }
});

// ---------- 返工（复审 m32，2026-12-09）----------
test('复审 P0-1：Edge 不可用只挡本次登录——清完内存、装好 Edge、取消兼容设置后立刻能重试（含老用户右上角）', async () => {
  let low = true;
  const h = harness({ script: [PORTAL_PAGE], centerOpts: { lifecycle: { lowMemoryError: () => low ? lowMemory() : null } } });
  try {
    const s1 = h.center.login({ source: 'pill' });
    assert.equal(s1.reason, 'low-memory');
    low = false;
    h.center.login({ source: 'pill' });
    const r = await h.center._loginPromise();
    assert.equal(r.state, 'ok', '释放内存后右上角立即可登');
  } finally { await h.center.stop(); h.cleanup(); }
  let compat = 'edge-compat';
  const k = browserHarness(async () => ({ ok: true, cookies: [SSO] }), { enable: false, script: [W3_PAGE], centerOpts: { edgePrecheck: () => compat } });
  try {
    k.center.login({ source: 'onboarding', skipSilent: true });
    assert.equal((await k.center._loginPromise()).reason, 'edge-compat');
    compat = '';
    k.center.login({ source: 'onboarding', skipSilent: true });
    const r = await k.center._loginPromise();
    assert.deepEqual([r.state, r.chain.lastStep], ['ok', 'browser'], '手动取消兼容设置后重新实测、照常走浏览器');
  } finally { await k.center.stop(); k.cleanup(); }
  const n = harness({ script: [PORTAL_PAGE], launchFail: 1, failExtra: { message: '本机没有找到 Edge' } });
  try {
    n.center.login({ source: 'pill' });
    assert.equal((await n.center._loginPromise()).reason, 'no-edge');
    n.center.login({ source: 'pill' });
    assert.equal((await n.center._loginPromise()).state, 'ok', '装好 Edge 后立即可登');
  } finally { await n.center.stop(); n.cleanup(); }
});

test('复审 P1-1：低内存时新手链不先去浏览器白登；首步小窗低内存早退也落定链状态并写诊断、领 key 结果不改上一条记录', async () => {
  const h = browserHarness(async () => ({ ok: true, cookies: [SSO] }), { enable: false, script: [W3_PAGE], centerOpts: { lifecycle: { lowMemoryError: () => lowMemory() }, edgePrecheck: () => '' } });
  try {
    h.center.login({ source: 'onboarding', skipSilent: true });
    const r = await h.center._loginPromise();
    assert.deepEqual([r.state, r.reason], ['error', 'low-memory']);
    assert.equal(h.calls.length, 0, '没打开日常浏览器');
  } finally { await h.center.stop(); h.cleanup(); }
  const k = harness({ script: [PORTAL_PAGE], centerOpts: { lifecycle: { lowMemoryError: () => lowMemory() } } });
  try {
    chainDiag.record(k.dataDir, { at: 1, source: 'onboarding', outcome: 'ok', steps: [{ step: 'edge', outcome: 'ok', ms: 1 }] });
    chainDiag.noteClaim(k.dataDir, 'ok');
    const since = Date.now();
    const s = k.center.login({ source: 'onboarding', skipSilent: true, startStep: 'edge' });
    assert.deepEqual([s.reason, s.chain.active], ['low-memory', false], '链状态落定');
    const list = chainDiag.read(k.dataDir);
    assert.equal(list.length, 2, '早退也写一条诊断');
    assert.deepEqual(list[1].steps, [{ step: 'edge', outcome: 'blocked', reason: 'low-memory', ms: 0 }]);
    chainDiag.noteClaim(k.dataDir, 'needs_login', { since });
    assert.deepEqual(chainDiag.read(k.dataDir).map(e => e.claimCode), ['ok', 'needs_login'], '领 key 结果记在这一次上');
    assert.equal(chainDiag.noteClaim(k.dataDir, 'ok', { since: Date.now() + 60000 }), false, '本次没留记录时不改历史');
  } finally { await k.center.stop(); k.cleanup(); }
});

test('复审 P1-2：浏览器已登好、正在写登录资料时点「改用小窗」→ 切到第 ③ 步，不判整链取消、不发 login-failed', async () => {
  const h = browserHarness(async () => ({ ok: true, cookies: [SSO] }), { enable: false, script: [W3_PAGE] });
  try {
    let failed = 0, advanced = false;
    h.center.on('login-failed', () => { failed += 1; });
    h.center.on('state', s => { if (!advanced && s.reason === 'browser-importing') { advanced = true; h.center.advance(); } });
    const r = await h.center.loginAndContinue('ascend-free-key', () => 'key', { forceLogin: true, userInitiated: true, source: 'onboarding', skipSilent: true });
    assert.ok(advanced, '在写资料阶段点了改用小窗');
    assert.deepEqual(r, { ok: true, value: 'key' });
    assert.equal(failed, 0);
    assert.equal(h.center.status().chain.lastStep, 'edge', '切到了第 ③ 步');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('复审 P1-3：关了自动往下走时免密探活不通直接出结论、不越界拉起小窗；免密步撞 Edge 不可用给就地结论', async () => {
  const h = browserHarness(hangBrowser, { enable: false, script: [W3_PAGE], env: { AI_HUB_W3_CHAIN: '0' }, centerOpts: { probeXgate: async () => 'absent' } });
  try {
    const s = h.center.login({ source: 'onboarding' });
    assert.deepEqual(s.chain.steps, ['xgate']);
    const r = await h.center._loginPromise();
    assert.deepEqual([r.state, r.reason, r.chain.nextStep], ['need-login', 'chain-exhausted', 'browser'], '给「换一种方式」留下一步');
    assert.equal(h.rec.launches.length, 0, '没拉起小窗');
  } finally { await h.center.stop(); h.cleanup(); }
  const k = browserHarness(hangBrowser, { enable: false, script: [W3_PAGE], env: { AI_HUB_W3_CHAIN: '0' }, launchFail: 1, failExtra: { message: '本机没有找到 Edge' } });
  try {
    k.center.login({ source: 'onboarding' });
    const r = await k.center._loginPromise();
    assert.deepEqual([r.state, r.reason], ['error', 'no-edge'], '不吞成「都没成功」');
  } finally { await k.center.stop(); k.cleanup(); }
});

test('复审 P2-2：浏览器步被取消记 aborted 并带原因', async () => {
  const h = browserHarness(hangBrowser, { enable: false, script: [W3_PAGE] });
  try {
    h.center.login({ source: 'onboarding', skipSilent: true });
    await waitFor(() => h.center.status().reason === 'browser-waiting');
    h.center.cancel();
    await h.center._loginPromise();
    assert.deepEqual(chainDiag.read(h.dataDir).pop().steps.map(x => x.step + ':' + x.outcome + ':' + x.reason), ['browser:aborted:browser-cancelled']);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('复审 P2-4：在 login-ok 回调里用 forceLogin 发起「登录并继续」——等旧任务收尾后真正登录，不挂到兜底超时', async () => {
  const h = harness({ script: [PORTAL_PAGE] });
  try {
    let inner = null;
    h.center.on('login-ok', () => { if (!inner) inner = h.center.loginAndContinue('f', () => 'again', { forceLogin: true, userInitiated: true, timeoutMs: 60000 }); });
    h.center.login();
    await h.center._loginPromise();
    const v = await Promise.race([inner, delay(3000).then(() => 'hung')]);
    assert.deepStrictEqual(v, { ok: true, value: 'again' });
  } finally { await h.center.stop(); h.cleanup(); }
});

test('怠速开销（全队红线 12-09）：建好登录中心、读状态不起定时器、不加载兜底链模块；未调用登录不打开端口和子进程', () => {
  const { spawnSync } = require('child_process');
  const src = `
    const os = require('os'), fs = require('fs'), path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3idle-'));
    let timersMade = 0;
    const t = { setTimeout: (...a) => { timersMade += 1; return setTimeout(...a); }, clearTimeout, setInterval: (...a) => { timersMade += 1; return setInterval(...a); }, clearInterval };
    const { createW3LoginCenter } = require('../main/w3-login-center');
    const c = createW3LoginCenter({ dataDir: dir, timers: t, logger: { info() {}, warn() {} }, portalUrl: () => 'https://w3.example.com/', launchBrowser: async () => { throw new Error('should not launch'); } });
    c.status();
    const loaded = Object.keys(require.cache).filter(f => /chain-diag|local-callback|browser-elevation|edge-headless|ascend-free-key/.test(f)).map(f => path.basename(f));
    require('../renderer/onboarding');
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(JSON.stringify({ timersMade, loaded }));`;
  const r = spawnSync(process.execPath, ['-e', src], { cwd: __dirname, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const out = JSON.parse(String(r.stdout).trim().split('\n').pop());
  assert.deepEqual(out, { timersMade: 0, loaded: [] }, r.stderr);
});

// ---------- 新手链 3 分钟上限（2026-12-10：新人 3 分钟跑不起来就给结论）----------
const BUDGET = (o = {}) => ({ newbieBudgetMs: 400, browserSoftMs: 40, browserAdvanceMs: 100000, extendMs: 600, ...o });

test('3 分钟上限：新手链总时长到点落终态 newbie-timeout（人话原因），保留「换一种方式」；浏览器步到软上限先提示「还在等你在浏览器里登录」', async () => {
  const h = browserHarness(hangBrowser, { enable: false, script: [W3_PAGE], centerOpts: BUDGET() });
  try {
    const t0 = Date.now();
    const p = h.center.loginAndContinue('ascend-free-key', () => 'key', { forceLogin: true, userInitiated: true, source: 'onboarding', skipSilent: true });
    await waitFor(() => h.center.status().reason === 'browser-waiting');
    const s0 = h.center.status();
    assert.ok(s0.chain.deadlineAt >= t0 + 400 && s0.chain.deadlineAt <= Date.now() + 400, '新手链带总期限');
    await waitFor(() => h.center.status().reason === 'browser-still-waiting', 1000);
    assert.match(reasonText('browser-still-waiting'), /还在等你在浏览器里登录/);
    const r = await Promise.race([p, delay(3000).then(() => 'hung')]);
    assert.notEqual(r, 'hung', '到总期限必须落终态');
    assert.ok(Date.now() - t0 < 1500, '不拖到每步 5 分钟的旧上限');
    assert.equal(r.ok, false);
    assert.match(r.error, /3 分钟还没登上 w3/);
    const s = h.center.status();
    assert.deepEqual([s.state, s.reason, s.chain.active, s.chain.nextStep], ['need-login', 'newbie-timeout', false, 'edge']);
    assert.equal(h.rec.launches.filter(l => l.visible === true).length, 0, '没自动切小窗（自动切步时间未到）');
    const last = chainDiag.read(h.dataDir).pop();
    assert.deepEqual(last.steps.map(x => x.step + ':' + x.outcome + ':' + x.reason), ['browser:aborted:newbie-timeout']);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('3 分钟上限：浏览器步到自动切步时间没反应 → 同一任务内切到登录小窗，登上照常领取；诊断记 auto-advance', async () => {
  const h = browserHarness(hangBrowser, { enable: false, script: [W3_PAGE], centerOpts: BUDGET({ newbieBudgetMs: 3000, browserSoftMs: 20, browserAdvanceMs: 80 }) });
  try {
    let failed = 0;
    h.center.on('login-failed', () => { failed += 1; });
    const r = await h.center.loginAndContinue('ascend-free-key', () => 'key', { forceLogin: true, userInitiated: true, source: 'onboarding', skipSilent: true });
    assert.deepEqual(r, { ok: true, value: 'key' });
    assert.equal(failed, 0);
    assert.equal(h.rec.launches.filter(l => l.visible === true).length, 1, '自动切到登录小窗');
    const last = chainDiag.read(h.dataDir).pop();
    assert.deepEqual(last.steps.map(x => x.step + ':' + x.outcome + ':' + x.reason), ['browser:next:auto-advance', 'edge:ok:']);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('3 分钟上限：点「继续等」延长期限、取消自动切步；右上角来源不设期限', async () => {
  const h = browserHarness(hangBrowser, { enable: false, script: [W3_PAGE], centerOpts: BUDGET({ newbieBudgetMs: 300, browserSoftMs: 20, browserAdvanceMs: 150, extendMs: 700 }) });
  try {
    const t0 = Date.now();
    h.center.login({ source: 'onboarding', skipSilent: true });
    await waitFor(() => h.center.status().reason === 'browser-still-waiting', 1000);
    const before = h.center.status().chain.deadlineAt;
    const st = h.center.extendWait();
    assert.ok(st.chain.deadlineAt >= before + 700, '期限延长');
    assert.equal(st.chain.extended, true);
    await delay(350);
    assert.equal(h.center.status().state, 'logging-in', '原期限过了还在等');
    assert.equal(h.rec.launches.filter(l => l.visible === true).length, 0, '点过继续等就不自动切小窗');
    const r = await h.center._loginPromise();
    assert.deepEqual([r.state, r.reason], ['need-login', 'newbie-timeout']);
    assert.ok(Date.now() - t0 >= 900, '按延长后的期限结束');
    // 右上角来源（老用户）不设总期限、不出软提示
    h.center.login({ skipSilent: true });
    await delay(60);
    assert.equal(h.center.status().chain.deadlineAt || 0, 0);
    assert.equal(h.center.extendWait().chain.deadlineAt || 0, 0, '没期限时继续等不起作用');
    h.center.cancel();
    await h.center._loginPromise();
  } finally { await h.center.stop(); h.cleanup(); }
});

test('3 分钟上限：小窗那步到总期限也落 newbie-timeout；登录并继续的失联兜底 = 期限 + 60 秒', async () => {
  const made = [];
  const timers = { setTimeout: (f, ms) => { made.push(ms); return setTimeout(f, ms); }, clearTimeout, setInterval, clearInterval };
  const h = harness({ script: [LOGIN_PAGE], centerOpts: { ...BUDGET({ newbieBudgetMs: 300 }), timers } });
  try {
    const r = await h.center.loginAndContinue('ascend-free-key', () => 'key', { forceLogin: true, userInitiated: true, source: 'onboarding', skipSilent: true });
    assert.equal(r.ok, false);
    assert.match(r.error, /3 分钟还没登上 w3/);
    assert.equal(h.center.status().reason, 'newbie-timeout');
    assert.ok(made.includes(300 + 60000), `登录并继续兜底 = 期限 + 60 秒：${made.join(',')}`);
  } finally { await h.center.stop(); h.cleanup(); }
});

// ---------- 3 分钟上限 复审 r1（m32 P1×3 P2×3）----------
test('复审 r1 P1-1：「继续等」有封顶（最多 2 次）；新手链内层超时（浏览器回传 / 单步）都长过封顶，点满 2 次也按期限落 newbie-timeout、不被 5 分钟掐断', async () => {
  // 按比例缩：3 分钟=180、5 分钟=300、继续等=120；封顶 = 180 + 2×120 = 420 > 300。
  const honor = o => new Promise(res => {
    const t = setTimeout(() => res({ ok: false, outcome: 'need-login', reason: 'timeout' }), o.timeoutMs);
    o.signal.addEventListener('abort', () => { clearTimeout(t); res({ ok: false, outcome: 'need-login', reason: 'cancelled' }); });
  });
  const h = browserHarness(honor, { enable: false, script: [W3_PAGE], centerOpts: { ...BUDGET({ newbieBudgetMs: 180, browserSoftMs: 10, browserAdvanceMs: 100000, extendMs: 120 }), loginMaxMs: 300 } });
  try {
    const t0 = Date.now();
    h.center.login({ source: 'onboarding', skipSilent: true });
    await waitFor(() => h.center.status().reason === 'browser-still-waiting', 1000);
    assert.equal(h.center.status().chain.extendsLeft, 2);
    h.center.extendWait();
    const s2 = h.center.extendWait();
    assert.equal(s2.chain.extendsLeft, 0);
    const dl = s2.chain.deadlineAt;
    assert.equal(h.center.extendWait().chain.deadlineAt, dl, '第 3 次不再延长');
    assert.ok(h.calls[0].timeoutMs >= 420, `浏览器回传内层超时长过封顶：${h.calls[0].timeoutMs}`);
    const r = await h.center._loginPromise();
    assert.deepEqual([r.state, r.reason, r.chain.nextStep], ['need-login', 'newbie-timeout', 'edge']);
    assert.ok(Date.now() - t0 >= 400, `按延长后的期限结束（${Date.now() - t0} ms）`);
    const ui = require('../renderer/onboarding');
    assert.deepEqual(ui.chainFixes({ ...s2, chain: { ...s2.chain } }, Date.now()).map(f => f.act).includes('w3-extend'), false, '封顶后收起「继续等」');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('复审 r1 P1-2 / P2-1：小窗那步到 3 分钟时 Edge 还没退完——照样落 newbie-timeout（不吞成 close-incomplete）；诊断记 aborted:newbie-timeout', async () => {
  let holds = false;
  const h = harness({ script: [LOGIN_PAGE], centerOpts: { ...BUDGET({ newbieBudgetMs: 300 }), browserHolds: () => holds } });
  try {
    setTimeout(() => { holds = true; }, 200);
    h.center.login({ source: 'onboarding', skipSilent: true });
    const r = await h.center._loginPromise();
    holds = false;
    assert.deepEqual([r.state, r.reason], ['need-login', 'newbie-timeout']);
    const last = chainDiag.read(h.dataDir).pop();
    assert.deepEqual(last.steps.map(x => x.step + ':' + x.outcome + ':' + x.reason), ['edge:aborted:newbie-timeout']);
  } finally { holds = false; await h.center.stop(); h.cleanup(); }
});

test('复审 r1 P1-3：右上角胶囊在「还在等你在浏览器里登录」时仍说去浏览器完成，不误说 Edge 窗口', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/w3-login-pill.js'), 'utf8');
  assert.match(src, /browser-still-waiting/);
  // 点「继续等」立刻有反馈：按钮变「正在延长…」并禁用，直到主进程推回新期限。
  const hint = require('../renderer/home-connect-hint');
  const busy = hint.hintHtml({ mode: 'api-key' }, { collapsed: true, claim: { available: true, busy: true, line: 'x', chainExtend: true, extending: true } });
  assert.ok(busy.includes('data-home-connect="w3-extend" disabled>正在延长…<'));
});

test('复审 r1 P2-3：新手「登录并继续」接上一个没有期限的登录任务（如一键修兼容先拉起的）——兜底按老时长，不在 4 分钟提前放弃', async () => {
  const made = [];
  const timers = { setTimeout: (f, ms) => { made.push(ms); return setTimeout(f, ms); }, clearTimeout, setInterval, clearInterval };
  const h = harness({ script: [LOGIN_PAGE], centerOpts: { ...BUDGET({ newbieBudgetMs: 300 }), timers } });
  try {
    h.center.login();
    made.length = 0;
    const p = h.center.loginAndContinue('ascend-free-key', () => 'key', { userInitiated: true, source: 'onboarding', skipSilent: true });
    assert.ok(!made.includes(300 + 60000), `不按新手期限：${made.join(',')}`);
    h.center.cancel();
    await p;
  } finally { await h.center.stop(); h.cleanup(); }
});

// ---------- 「没找到 Edge」与已登录互相矛盾（2026-12-10 用户原话：一直提醒本机没有找到 edge，但是有退出登录按钮，到底登上没有）----------
const NO_EDGE = { message: '本机没有找到 Edge' };

test('没找到 Edge ①：已登录后，后台静默确认起不来 Edge——不推翻真实登录态，不在右上角反复报「没找到 Edge」', async () => {
  let fail = false;
  const h = harness({ script: [PORTAL_PAGE], failIf: () => fail, failExtra: NO_EDGE });
  try {
    h.center.login();
    const ok = await h.center._loginPromise();
    assert.equal(ok.state, 'ok');
    fail = true;
    for (const reason of ['silent', 'panel', 'feature']) {
      const s = await h.center.check({ reason });
      assert.deepEqual([s.state, s.reason, s.lastConfirmedAt], ['ok', '', ok.lastConfirmedAt], `${reason}：起不来 Edge 不改登录态`);
    }
  } finally { await h.center.stop(); h.cleanup(); }
});

test('没找到 Edge ②：用户自己点「检查」/「登录」才说没找到 Edge，并写清下一步；上次确认的时间保留，界面据此说清「上次已登录、这次没能确认」', async () => {
  let fail = false;
  const h = harness({ script: [PORTAL_PAGE], failIf: () => fail, failExtra: NO_EDGE });
  try {
    h.center.login();
    const ok = await h.center._loginPromise();
    fail = true;
    const s = await h.center.check({ reason: 'user' });
    assert.deepEqual([s.state, s.reason, s.lastConfirmedAt], ['error', 'no-edge', ok.lastConfirmedAt]);
    assert.match(reasonText('no-edge'), /安装或修复.*Edge.*重试/);
    const W = require('../core/w3-login/state');
    assert.match(W.errorDetail(s, reasonText('no-edge'), () => '21:05'), /^上次 21:05 已确认登录；这次没能确认：本机没有找到 Edge/);
    assert.equal(W.errorDetail({ ...s, lastConfirmedAt: 0 }, reasonText('no-edge'), () => ''), reasonText('no-edge'));
  } finally { await h.center.stop(); h.cleanup(); }
});

test('没找到 Edge ③：从没登上过、只是出错时不给「退出 w3 登录」按钮（没有可退出的登录）；登过、已登录、退出没完成时照常给', () => {
  const W = require('../core/w3-login/state');
  assert.equal(W.canLogout({ state: 'error', reason: 'no-edge', lastConfirmedAt: 0 }), false);
  assert.equal(W.canLogout({ state: 'unknown', lastConfirmedAt: 0 }), false);
  assert.equal(W.canLogout({ state: 'need-login', reason: 'not-logged-in', lastConfirmedAt: 0 }), false);
  assert.equal(W.canLogout({ state: 'error', reason: 'no-edge', lastConfirmedAt: 5 }), true);
  assert.equal(W.canLogout({ state: 'ok', lastConfirmedAt: 5 }), true);
  assert.equal(W.canLogout({ state: 'need-login', paused: true, logoutIncomplete: true, lastConfirmedAt: 0 }), true);
  assert.equal(W.canLogout({ state: 'need-login', paused: true, lastConfirmedAt: 0 }), false);
  assert.equal(W.canLogout({ state: 'logging-in', lastConfirmedAt: 5 }), false);
  const src = fs.readFileSync(path.join(__dirname, '../renderer/w3-login-pill.js'), 'utf8');
  assert.match(src, /W\.canLogout\(status\)/, '胶囊用同一条规则');
  assert.match(src, /W\.errorDetail\(/, '胶囊出错行说清上次登录状态');
});

test('没找到 Edge ④：找 Edge 先看默认安装位置；找不到再看当前用户安装位置、注册表登记的位置；默认位置找到时不查注册表', () => {
  const { findEdge } = require('../main/edge-headless');
  const env = { 'ProgramFiles(x86)': 'X:/pf86', ProgramFiles: 'X:/pf', LOCALAPPDATA: 'X:/local' };
  let asked = 0;
  const appPath = () => { asked += 1; return 'Y:/Edge/msedge.exe'; };
  const only = p => f => path.normalize(f) === path.normalize(p);
  assert.equal(path.normalize(findEdge(env, { exists: only('X:/pf86/Microsoft/Edge/Application/msedge.exe'), appPath })), path.normalize('X:/pf86/Microsoft/Edge/Application/msedge.exe'));
  assert.equal(asked, 0, '默认位置找到就不查注册表');
  assert.equal(path.normalize(findEdge(env, { exists: only('X:/local/Microsoft/Edge/Application/msedge.exe'), appPath })), path.normalize('X:/local/Microsoft/Edge/Application/msedge.exe'));
  assert.equal(path.normalize(findEdge(env, { exists: only('Y:/Edge/msedge.exe'), appPath })), path.normalize('Y:/Edge/msedge.exe'));
  assert.equal(findEdge(env, { exists: () => false, appPath }), '', '注册表登记的文件不在也算没找到');
});

// ---------- 「没找到 Edge」复审 r1（Antigravity：P1×3 + P2×1）----------
test('没找到 Edge 复审 P1 竞态：后台复核撞上没 Edge 时只收起后台标记，不把排队中的用户检查（转圈中）翻成「已登录」、不误发 login-ok', async () => {
  let fail = false;
  const h = harness({ script: [PORTAL_PAGE], failIf: () => fail, failExtra: NO_EDGE });
  try {
    h.center.login();
    await h.center._loginPromise();
    fail = true;
    await h.center.check({ reason: 'user' }); // 落 error/no-edge，上次确认时间保留
    let oks = 0;
    const seen = [];
    h.center.on('login-ok', () => { oks += 1; });
    h.center.on('state', s => seen.push(s.state));
    const quiet = h.center.check({ reason: 'silent' });
    const user = h.center.check({ reason: 'user' });
    await Promise.all([quiet, user]);
    assert.equal(oks, 0, '不误发 login-ok');
    assert.ok(!seen.includes('ok'), `状态不应翻成 ok：${seen.join(' > ')}`);
    assert.deepEqual([h.center.status().state, h.center.status().reason], ['error', 'no-edge']);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('没找到 Edge 复审 P1 假绿：后台一直起不来 Edge、上次确认已超过 4 小时——不再一直显示绿色已登录，落「上次几点已确认；这次没能确认：没找到 Edge」', async () => {
  let fail = false, offset = 0;
  const h = harness({ script: [PORTAL_PAGE], failIf: () => fail, failExtra: NO_EDGE, centerOpts: { now: () => Date.now() + offset } });
  try {
    h.center.login();
    const ok = await h.center._loginPromise();
    fail = true;
    offset = 3 * 3600000;
    assert.equal((await h.center.check({ reason: 'silent' })).state, 'ok', '4 小时内保留已登录');
    offset = 5 * 3600000;
    const s = await h.center.check({ reason: 'silent' });
    assert.deepEqual([s.state, s.reason, s.lastConfirmedAt], ['error', 'no-edge', ok.lastConfirmedAt]);
    assert.notEqual(require('../core/w3-login/state').pillTone(s, Date.now() + offset), 'ok');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('没找到 Edge 复审 P2：状态文件丢了、但登录资料里还有会话 Cookie——照样给「退出 w3 登录」', async () => {
  const W = require('../core/w3-login/state');
  assert.equal(W.canLogout({ state: 'unknown', lastConfirmedAt: 0, hasSession: true }), true);
  const h = harness({ script: [PORTAL_PAGE] });
  try {
    assert.equal(h.center.status().hasSession, false, '空资料没有会话');
    // 复审 r2 P1（真机 100% 复现）：Edge 无头访问任何页面关掉后都会落一个空的 Cookies 文件——它不算「登上过」。
    const prof = require('../core/w3-login/profile').paths(h.dataDir).profile;
    fs.mkdirSync(path.join(prof, 'Default', 'Network'), { recursive: true });
    fs.writeFileSync(path.join(prof, 'Default', 'Network', 'Cookies'), Buffer.alloc(20480));
    assert.equal(h.center.status().hasSession, false, 'Edge 自动建的空 Cookies 文件不算会话');
    // 登录中心确认登上时写一个不含凭据的标记；状态文件丢了也凭它给「退出」，退出时随资料目录一起删。
    h.center.login();
    assert.equal((await h.center._loginPromise()).state, 'ok');
    fs.rmSync(require('../core/w3-login/profile').paths(h.dataDir).state, { force: true });
    assert.equal(h.center.status().hasSession, true);
    await h.center.logout();
    assert.equal(h.center.status().hasSession, false, '退出后标记随资料目录删掉');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('没找到 Edge 复审 P1 注册表兜底：逐项核对文件在不在（HKCU 失效看 HKLM）、缓存也核对、用户点重试可跳过「没找到」的缓存、GBK 中文路径能解出来', () => {
  const eh = require('../main/edge-headless');
  const line = p => `\r\nHKEY\\x\r\n    (默认)    REG_SZ    ${p}\r\n`;
  const files = new Set(['D:/new/msedge.exe']);
  let calls = 0;
  const reg = { HKCU: line('D:/old/msedge.exe'), HKLM: line('D:/new/msedge.exe') };
  const opts = { query: hive => { calls += 1; return Buffer.from(reg[hive] || '', 'utf8'); }, isFile: f => files.has(f.replace(/\\/g, '/')), env: {}, platform: 'win32' };
  eh._resetEdgeRegCache();
  assert.equal(eh.registryEdgePath(opts), 'D:/new/msedge.exe', 'HKCU 登记的文件不在，接着看 HKLM');
  files.delete('D:/new/msedge.exe'); files.add('D:/old/msedge.exe');
  assert.equal(eh.registryEdgePath(opts), 'D:/old/msedge.exe', '缓存的路径没了就重查');
  files.clear();
  assert.equal(eh.registryEdgePath(opts), '');
  const n = calls;
  files.add('D:/new/msedge.exe');
  assert.equal(eh.registryEdgePath(opts), '', '10 分钟内不反复起 reg');
  assert.equal(calls, n);
  eh.forgetEdgeMiss();
  assert.equal(eh.registryEdgePath(opts), 'D:/new/msedge.exe', '用户点重试后跳过「没找到」的缓存');
  // 中文 Windows 的 reg 输出是 GBK：「中文」= D6 D0 CE C4
  eh._resetEdgeRegCache();
  const gbk = Buffer.concat([Buffer.from('\r\n    (x)    REG_SZ    C:\\'), Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]), Buffer.from('\\msedge.exe\r\n')]);
  const want = 'C:\\中文\\msedge.exe';
  assert.equal(eh.registryEdgePath({ query: () => gbk, isFile: f => f === want, env: {}, platform: 'win32' }), want);
  // 只有 REG_EXPAND_SZ 才按传入的环境变量展开
  eh._resetEdgeRegCache();
  const exp = Buffer.from('\r\n    (x)    REG_EXPAND_SZ    %LOCALAPPDATA%\\E\\msedge.exe\r\n');
  assert.equal(eh.registryEdgePath({ query: () => exp, isFile: f => f === 'L:\\E\\msedge.exe', env: { LOCALAPPDATA: 'L:' }, platform: 'win32' }), 'L:\\E\\msedge.exe');
  eh._resetEdgeRegCache();
});

test('没找到 Edge 稳定性复审 P1：注册表兜底只认本机绝对路径、文件名正好是 msedge.exe、且是普通文件；先认 HKLM（管理员装的）', () => {
  const eh = require('../main/edge-headless');
  const line = p => `\r\nHKEY\\x\r\n    (默认)    REG_SZ    ${p}\r\n`;
  const pick = (p, isFile = () => true) => { eh._resetEdgeRegCache(); return eh.registryEdgePath({ query: h => Buffer.from(h === 'HKLM' ? line(p) : ''), isFile, env: {}, platform: 'win32' }); };
  for (const bad of ['C:\\x\\evil_msedge.exe', '\\\\attacker\\share\\msedge.exe', '//attacker/share/msedge.exe', 'msedge.exe', '.\\Edge\\msedge.exe', 'C:\\x\\calc.exe', 'C:\\x\\msedge.exe.bak']) {
    assert.equal(pick(bad), '', `不认 ${bad}`);
  }
  assert.equal(pick('C:\\x\\msedge.exe', () => false), '', '同名目录 / 不存在的不认');
  assert.equal(pick('D:\\Apps\\Edge\\Application\\msedge.exe'), 'D:\\Apps\\Edge\\Application\\msedge.exe');
  assert.equal(pick('"D:\\Apps\\Edge\\Application\\msedge.exe"'), 'D:\\Apps\\Edge\\Application\\msedge.exe', '带引号的照样认');
  eh._resetEdgeRegCache();
  const both = { HKCU: line('C:\\cu\\msedge.exe'), HKLM: line('C:\\lm\\msedge.exe') };
  assert.equal(eh.registryEdgePath({ query: h => Buffer.from(both[h]), isFile: () => true, env: {}, platform: 'win32' }), 'C:\\lm\\msedge.exe', 'HKLM 优先');
  eh._resetEdgeRegCache();
  const W = require('../core/w3-login/state');
  assert.equal(W.errorDetail({ lastConfirmedAt: 1 }, '含 $& 与 $1 的原因', () => '09:00'), '上次 09:00 已确认登录；这次没能确认：含 $& 与 $1 的原因', '默认替换不解释 $ 序列');
});

test('包3#4 第二版：启动后 0 个 w3 复核定时器，空闲 1 小时 0 次 Edge', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-optin-'));
  const activeTimers = new Set();
  const created = [];
  const fakeTimers = {
    setTimeout(fn, ms) { const t = { kind: 'timeout', fn, ms, unref() {} }; activeTimers.add(t); created.push(t); return t; },
    clearTimeout(t) { activeTimers.delete(t); },
    setInterval(fn, ms) { const t = { kind: 'interval', fn, ms, unref() {} }; activeTimers.add(t); created.push(t); return t; },
    clearInterval(t) { activeTimers.delete(t); },
  };
  let clock = Date.now();
  let edgeLaunches = 0;
  const center = W3.createW3LoginCenter({
    dataDir, timers: fakeTimers, now: () => clock,
    logger: { info() {}, warn() {} },
    portalUrl: () => 'https://w3.example.com/',
    launchBrowser: async () => { edgeLaunches += 1; throw new Error('idle must not launch edge'); },
  });
  try {
    center.start();
    assert.strictEqual(activeTimers.size, 0, '启动后 0 个定时器');
    assert.strictEqual(created.length, 0);
    // 空闲 1 小时：把所有排过的定时回调都跑一遍（应当一个也没有），时钟推进 1 小时
    clock += 3600000;
    for (const t of created.splice(0)) t.fn();
    await delay(50);
    assert.strictEqual(edgeLaunches, 0, '空闲 1 小时 0 次 Edge');
    assert.strictEqual(created.length, 0, '空闲期间不新增定时器');
    // 打开开关（setSilent / setEnabled）也不排定时器
    center.setSilent(true); center.setEnabled(true);
    assert.strictEqual(activeTimers.size, 0);
  } finally {
    await center.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('包3#4 第二版：Cookie 读得到过期时间且未过期——重启后直接恢复已登录、打开页面按需确认不开 Edge；过期或读不到才真查', async () => {
  let clock = Date.now();
  const expSec = Math.floor(clock / 1000) + 8 * 3600; // 8 小时后过期
  const h = harness({
    script: [{ href: 'https://w3.corp.example/next/', textLen: 400, account: true }],
    cookies: [{ name: 'hwsso_login', value: 'sso-val', domain: '.corp.example', path: '/', secure: true, httpOnly: true, expires: expSec }],
    centerOpts: { now: () => clock, portalUrl: () => 'https://w3.corp.example/next/' },
  });
  try {
    const s = await h.center.check({ reason: 'user' });
    assert.strictEqual(s.state, 'ok');
    const persisted = JSON.parse(fs.readFileSync(h.center.paths.state, 'utf8'));
    assert.strictEqual(persisted.ssoExpiresAt, expSec * 1000, '只落过期时刻');
    assert.ok(!JSON.stringify(persisted).includes('sso-val'), '状态文件不含 Cookie 值');
    await h.center.stop();
    // 「重启」：同一数据目录新建登录中心，启动后状态应直接恢复为已登录，且不起 Edge
    clock += 2 * 3600000;
    let c2Launches = 0;
    const c2 = W3.createW3LoginCenter({ dataDir: h.dataDir, now: () => clock, logger: { info() {}, warn() {} },
      portalUrl: () => 'https://w3.corp.example/next/', launchBrowser: async () => { c2Launches += 1; throw new Error('fresh cookie must not launch edge'); } });
    try {
      let loginOk = 0;
      c2.on('login-ok', () => { loginOk += 1; });
      c2.start();
      assert.strictEqual(c2.status().state, 'ok', '重启后凭 Cookie 过期时间恢复已登录');
      assert.strictEqual(loginOk, 0, '凭 Cookie 恢复不发 login-ok，不触发补记等联动');
      const e = await c2.ensureFresh({ reason: 'panel' });
      assert.strictEqual(e.state, 'ok');
      assert.strictEqual(c2Launches, 0, '未过期不开 Edge（数的是新实例自己的启动次数）');
    } finally { await c2.stop(); }
    // 超过 4 小时信任上限（Cookie 本身还剩 1 小时也不再凭它免查）：打开页面按需确认会真查一次，60 秒内不重复起
    clock += 5 * 3600000;
    let launches = 0;
    const c3 = W3.createW3LoginCenter({ dataDir: h.dataDir, now: () => clock, logger: { info() {}, warn() {} },
      portalUrl: () => 'https://w3.corp.example/next/', launchBrowser: async () => { launches += 1; throw Object.assign(new Error('没有找到 Edge'), { code: 'NO_EDGE' }); } });
    try {
      c3.start();
      assert.strictEqual(c3.status().state, 'unknown', '超过信任上限不凭 Cookie 恢复');
      await c3.ensureFresh({ reason: 'panel' });
      assert.strictEqual(launches, 1, '不再可信才真查一次');
      await c3.ensureFresh({ reason: 'w3' });
      assert.strictEqual(launches, 1, '60 秒内不重复起 Edge');
      // 起不来 Edge（出错）后退避：2 分钟、4 分钟后再打开页面都不起；退避 5 分钟满了才再查
      clock += 120000; await c3.ensureFresh({ reason: 'w3' });
      clock += 120000; await c3.ensureFresh({ reason: 'w3' });
      assert.strictEqual(launches, 1, '出错后 5 分钟退避内不起 Edge');
      clock += 120000; await c3.ensureFresh({ reason: 'w3' });
      assert.strictEqual(launches, 2, '退避期满再查一次');
      clock += 6 * 60000; await c3.ensureFresh({ reason: 'w3' });
      assert.strictEqual(launches, 2, '再次出错退避升到 15 分钟');
    } finally { await c3.stop(); }
  } finally { h.cleanup(); }
});

const AUTH = (name, extra = {}) => ({ name, value: name + '-v', domain: '.corp.example', path: '/', secure: true, httpOnly: true, ...extra });
const CORP_PAGE = { href: 'https://w3.corp.example/next/', textLen: 400, account: true };
const CORP_OPTS = clock => ({ now: () => clock(), portalUrl: () => 'https://w3.corp.example/next/' });

test('复审 P0-1：真机混合 Cookie（会话型 hwsso_login 等 + 30 天 lang）——不把 lang 当登录过期时间，记 0 走原确认路径', async () => {
  let clock = Date.now();
  const lang = { name: 'lang', value: 'zh', domain: '.corp.example', path: '/', expires: Math.floor(clock / 1000) + 30 * 86400 };
  const h = harness({ script: [CORP_PAGE], cookies: [AUTH('hwsso_login', { session: true, expires: -1 }), AUTH('hwssot3', { session: true, expires: -1 }), AUTH('login_sid', { session: true, expires: -1 }), lang],
    centerOpts: CORP_OPTS(() => clock) });
  try {
    assert.strictEqual((await h.center.check({ reason: 'user' })).state, 'ok');
    assert.strictEqual(JSON.parse(fs.readFileSync(h.center.paths.state, 'utf8')).ssoExpiresAt, 0, '认证 Cookie 全是会话型 → 读不到过期时间');
    await h.center.stop();
    clock += 30 * 60000;
    let launches = 0;
    const c2 = W3.createW3LoginCenter({ dataDir: h.dataDir, logger: { info() {}, warn() {} }, ...CORP_OPTS(() => clock),
      launchBrowser: async () => { launches += 1; throw Object.assign(new Error('没有找到 Edge'), { code: 'NO_EDGE' }); } });
    try {
      c2.start();
      assert.strictEqual(c2.status().state, 'unknown', '纯会话 Cookie 重启后不凭 Cookie 恢复');
      await c2.ensureFresh({ reason: 'panel' });
      assert.strictEqual(launches, 1, '纯会话 Cookie：打开页面走原确认路径真查一次');
    } finally { await c2.stop(); }
  } finally { h.cleanup(); }
});

test('复审 P0-1：持久认证 Cookie 里混一个会话型、或缺 hwsso_login，都记 0；只有非认证 Cookie 持久也记 0', async () => {
  const exp = Math.floor(Date.now() / 1000) + 8 * 3600;
  for (const cookies of [
    [AUTH('hwsso_login', { expires: exp }), AUTH('login_sid', { session: true, expires: -1 })],
    [AUTH('hwssot3', { expires: exp }), AUTH('login_sid', { expires: exp })],
    [{ name: 'lang', value: 'zh', domain: '.corp.example', path: '/', expires: exp }],
  ]) {
    const h = harness({ script: [CORP_PAGE], cookies, centerOpts: { portalUrl: () => 'https://w3.corp.example/next/' } });
    try {
      assert.strictEqual((await h.center.check({ reason: 'user' })).state, 'ok');
      assert.strictEqual(JSON.parse(fs.readFileSync(h.center.paths.state, 'utf8')).ssoExpiresAt, 0, cookies.map(c => c.name).join(','));
    } finally { await h.center.stop(); h.cleanup(); }
  }
});

test('复审 P0-1：功能临时页（未经门户确认）不改写过期时刻；时钟回拨不凭 Cookie 免查', async () => {
  let clock = Date.now();
  const exp = Math.floor(clock / 1000) + 8 * 3600;
  const h = harness({ script: [CORP_PAGE], cookies: [AUTH('hwsso_login', { expires: exp })], centerOpts: CORP_OPTS(() => clock) });
  try {
    await h.center.withPage({ feature: 'x' }, async () => ({ ok: false, needsLogin: true }));
    const pre = fs.existsSync(h.center.paths.state) ? JSON.parse(fs.readFileSync(h.center.paths.state, 'utf8')) : {};
    assert.strictEqual(pre.ssoExpiresAt || 0, 0, '验前不写盘');
    await until(() => h.center.status().state === 'ok' || h.center.status().state === 'need-login');
    await h.center.check({ reason: 'user' });
    assert.strictEqual(JSON.parse(fs.readFileSync(h.center.paths.state, 'utf8')).ssoExpiresAt, exp * 1000, '门户确认登上后才写');
    await h.center.stop();
    clock -= 24 * 3600000; // 系统时钟回拨 24 小时
    let launches = 0;
    const c2 = W3.createW3LoginCenter({ dataDir: h.dataDir, logger: { info() {}, warn() {} }, ...CORP_OPTS(() => clock),
      launchBrowser: async () => { launches += 1; throw Object.assign(new Error('没有找到 Edge'), { code: 'NO_EDGE' }); } });
    try {
      c2.start();
      assert.strictEqual(c2.status().state, 'unknown', '时钟回拨不凭 Cookie 恢复已登录');
      await c2.ensureFresh({ reason: 'panel' });
      assert.strictEqual(launches, 1, '时钟回拨时按需确认真查');
    } finally { await c2.stop(); }
  } finally { h.cleanup(); }
});

test('复审 P1-4：判过「没有 xGate」后用户启动 xGate，打开页面按需确认能恢复真查', async () => {
  let clock = Date.now();
  let port = 'absent';
  const h = harness({ script: [{ ...LOGIN_PAGE, onSample: () => { clock += 80; } }], centerOpts: { now: () => clock, probeXgate: async () => port } });
  try {
    const s = await h.center.check({ reason: 'user' });
    assert.deepStrictEqual([s.state, s.xgate], ['need-login', 'no-xgate']);
    const before = h.rec.navigations.length;
    clock += 120000; await h.center.ensureFresh({ reason: 'panel' });
    assert.strictEqual(h.rec.navigations.length, before, '端口仍不通只探端口不真查');
    port = 'running';
    clock += 120000; await h.center.ensureFresh({ reason: 'panel' });
    assert.ok(h.rec.navigations.length > before, '端口由不通变通 → 真查');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('复审 P1-5：状态「未知」时功能报未登录也复核一次（1 分钟内最多一次）', async () => {
  let clock = Date.now();
  const h = harness({ script: [PORTAL_PAGE], centerOpts: { now: () => clock } });
  try {
    assert.strictEqual(h.center.status().state, 'unknown');
    await h.center.reportNeedLogin('rooms');
    assert.strictEqual(h.rec.launches.length, 1, 'unknown 态复核');
    assert.strictEqual(h.center.status().state, 'ok');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('复审 P1-5：功能报未登录后的复核撞上低内存，仍排 1 分钟补查', async () => {
  let low = false;
  const retries = [];
  const timers = { clearTimeout, setInterval, clearInterval, setTimeout(fn, ms) { if (ms === 60000) { retries.push(fn); return { unref() {} }; } return setTimeout(fn, ms); } };
  const h = harness({ script: [PORTAL_PAGE], centerOpts: { timers, lifecycle: { lowMemoryError: () => low ? lowMemory() : null } } });
  try {
    await h.center.check();
    await h.center.closeIdle();
    low = true;
    await h.center.check({ reason: 'feature' });
    assert.strictEqual(retries.length, 1, 'feature 复核撞低内存仍补查一次');
    await h.center.check({ reason: 'silent' });
    assert.strictEqual(retries.length, 1, '后台类不补查');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('复审 P0-2/P1-3：门户待办所在的助理页只在打开时按需确认一次（不在轮询 load 里）；帖子页打开时也确认', () => {
  // 2026-12-10 门户页已删，门户待办并入助理页「待办」。
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-assistant-page.js'), 'utf8').replace(/\r\n/g, '\n');
  const body = name => { const i = src.indexOf(`async function ${name}(`); assert.ok(i >= 0, name); return src.slice(i, src.indexOf('\n  }\n', i)); };
  assert.ok(!/w3-login:ensure/.test(body('load')), 'load() 不调 ensure');
  assert.ok(/w3-login:ensure/.test(body('startData')), 'startData() 调一次 ensure');
  const forum = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-forum-page.js'), 'utf8').replace(/\r\n/g, '\n');
  const fi = forum.indexOf('async function startData(');
  assert.ok(/w3-login:ensure/.test(forum.slice(fi, forum.indexOf('\n  }\n', fi))), '帖子页打开时确认');
});

test('包3#4 第二版：「用到 w3 时自动确认」关掉时按需确认一律不查；退出登录清掉过期时刻', async () => {
  let clock = Date.now();
  const h = harness({ script: [PORTAL_PAGE], centerOpts: { now: () => clock } });
  try {
    h.center.setSilent(false);
    const before = h.rec.launches.length;
    await h.center.ensureFresh({ reason: 'panel' });
    assert.strictEqual(h.rec.launches.length, before, '开关关掉不查');
    const W = require('../core/w3-login/state');
    const s = W.reduce({ ...W.initialStatus({}), state: 'ok', lastConfirmedAt: 1, ssoExpiresAt: 9e15 }, { type: 'logout' });
    assert.strictEqual(s.ssoExpiresAt, 0);
    const n = W.reduce({ ...W.initialStatus({}), state: 'ok', lastConfirmedAt: 1, ssoExpiresAt: 9e15 }, { type: 'result', outcome: 'need-login' });
    assert.strictEqual(n.ssoExpiresAt, 0);
    assert.strictEqual(W.initialStatus({ paused: true, ssoExpiresAt: 9e15 }).ssoExpiresAt, 0, '已退出时不认旧过期时刻');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('包3#3 返工：w3 登录中心确认登录后仅在内存提供同根域 SSO Cookie，拒绝外域且登出立刻清空', async () => {
  const h = harness({
    script: [{ href: 'https://w3.corp.example/next/', textLen: 400, account: true }],
    cookies: [
      { name: 'hwsso_login', value: 'sso-val', domain: '.corp.example', path: '/', secure: true, httpOnly: true },
      { name: 'other', value: 'ext', domain: '.evil.test', path: '/', secure: true },
    ],
    centerOpts: { portalUrl: () => 'https://w3.corp.example/next/' },
  });
  try {
    assert.strictEqual(h.center.peekSsoCookiesForHost('clouddocs.corp.example'), '');
    await h.center.check({ reason: 'user' });
    assert.strictEqual(h.center.status().state, 'ok');
    const borrowed = h.center.peekSsoCookiesForHost('clouddocs.corp.example');
    assert.ok(borrowed.includes('hwsso_login=sso-val'), '同公司根域可借内存 SSO Cookie');
    assert.ok(!borrowed.includes('other=ext'));
    assert.strictEqual(h.center.peekSsoCookiesForHost('evil.test'), '', '外部域名必须拒绝');
    assert.strictEqual(h.center.peekSsoCookiesForHost('corp.example.evil.com'), '', '伪造后缀域名必须拒绝');
    await h.center.logout();
    assert.strictEqual(h.center.peekSsoCookiesForHost('clouddocs.corp.example'), '', '登出后内存 SSO Cookie 必须立即清空');
  } finally {
    await h.center.stop();
    h.cleanup();
  }
});

// ---------- 「用 Chrome 登录」按钮（2026-12-14 mock v2） ----------
test('Chrome 按钮：开关没打开也走默认浏览器；成功后自动打开开关、不再显示说明、仍是主按钮', async () => {
  const h = browserHarness(async () => ({ ok: true, outcome: 'ok', cookies: [SSO] }), { script: [W3_PAGE], enable: false });
  try {
    const st0 = h.center.status();
    assert.deepEqual([st0.browserLogin, st0.browserPrimary, st0.browserUsed], [false, true, false]);
    h.center.login({ via: 'browser' });
    const r = await h.center._loginPromise();
    assert.deepEqual([r.state, r.lastMethod], ['ok', 'browser']);
    assert.equal(h.calls.length, 1, '点了 Chrome 按钮就走默认浏览器，不看开关');
    const st = h.center.status();
    assert.deepEqual([st.browserLogin, st.browserPrimary, st.browserUsed], [true, true, true]);
    const saved = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'w3-login', 'settings.json'), 'utf8'));
    assert.deepEqual([saved.browserLogin, saved.browserLoginAuto, saved.browserFails], [true, true, 0]);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('Chrome 按钮：「浏览器登录」直接开 Edge 窗口，开关打开着也不先走默认浏览器', async () => {
  const h = browserHarness(async () => { throw new Error('不该调用'); }, { script: [W3_PAGE] });
  try {
    assert.equal(h.center.login({ via: 'edge' }).reason, 'opening-edge');
    const r = await h.center._loginPromise();
    assert.equal(r.state, 'ok');
    assert.equal(h.calls.length, 0);
    assert.equal(h.rec.launches[0].visible, true);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('Chrome 按钮：环境原因连续失败 2 次不再当主按钮，自动打开的开关关回；超时不算失败', async () => {
  let mode = 'ok';
  const h = browserHarness(async () => (mode === 'ok' ? { ok: true, outcome: 'ok', cookies: [SSO] }
    : mode === 'timeout' ? { ok: false, reason: 'timeout', fallback: false } : { ok: false, outcome: 'error', reason: 'cb-no-cookie', fallback: true }),
  { script: [W3_PAGE, W3_PAGE, W3_PAGE, W3_PAGE, W3_PAGE], enable: false });
  try {
    h.center.login({ via: 'browser' }); await h.center._loginPromise();
    assert.equal(h.center.status().browserLogin, true, '成功一次后自动打开');
    await h.center.logout();
    mode = 'timeout';
    h.center.login({ via: 'browser' }); await h.center._loginPromise();
    assert.equal(h.center.status().browserPrimary, true, '超时不算环境失败');
    mode = 'fail';
    h.center.login({ via: 'browser' }); await h.center._loginPromise();
    await h.center.logout();
    assert.deepEqual([h.center.status().browserPrimary, h.center.status().browserLogin], [true, true], '失败 1 次仍是主按钮');
    h.center.login({ via: 'browser' }); await h.center._loginPromise();
    const st = h.center.status();
    assert.deepEqual([st.browserPrimary, st.browserLogin, st.browserLoginAvailable], [false, false, true], '失败 2 次：降为次按钮、自动打开的开关关回，按钮仍在');
    assert.deepEqual([h.center.setBrowserLogin(true).browserPrimary, h.center.status().browserLogin], [true, true], '用户自己打开开关：计数清零');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('Chrome 按钮：用户自己打开的开关，失败 2 次也不替他关；显式关掉的，成功后也不替他打开', async () => {
  const f = browserHarness(async () => ({ ok: false, outcome: 'error', reason: 'cb-dns', fallback: true }), { script: [W3_PAGE, W3_PAGE, W3_PAGE] });
  try {
    for (let i = 0; i < 2; i++) { f.center.login({ via: 'browser' }); await f.center._loginPromise(); await f.center.logout(); }
    assert.deepEqual([f.center.status().browserPrimary, f.center.status().browserLogin], [false, true]);
  } finally { await f.center.stop(); f.cleanup(); }
  const o = browserHarness(async () => ({ ok: true, outcome: 'ok', cookies: [SSO] }), { script: [W3_PAGE] });
  try {
    o.center.setBrowserLogin(false);
    o.center.login({ via: 'browser' }); await o.center._loginPromise();
    assert.deepEqual([o.center.status().state, o.center.status().browserLogin, o.center.status().browserUsed], ['ok', false, true]);
  } finally { await o.center.stop(); o.cleanup(); }
});

test('Chrome 按钮：按默认浏览器起名字——启动后读一次，读到推状态；读不出用通用说法', async () => {
  const h = browserHarness(async () => ({ ok: true, cookies: [SSO] }), { script: [W3_PAGE], centerOpts: { detectDefaultBrowser: async () => 'chrome' } });
  try {
    assert.equal(h.center.status().defaultBrowser, '');
    h.center.start();
    await until(() => h.center.status().defaultBrowser === 'chrome');
  } finally { await h.center.stop(); h.cleanup(); }
  const u = browserHarness(async () => ({ ok: true, cookies: [SSO] }), { script: [W3_PAGE], centerOpts: { detectDefaultBrowser: async () => '360SE' } });
  try {
    u.center.start();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(u.center.status().defaultBrowser, '');
  } finally { await u.center.stop(); u.cleanup(); }
});

// ---------- 复审 Codex r1 回归（2026-12-14）：每条在 7019c1c86 上都会失败 ----------
test('Chrome 按钮 r1 P0-1：没点新按钮的首启登录用浏览器登上，不改开关；下次普通登录照旧开 Edge 窗口', async () => {
  const h = browserHarness(async () => ({ ok: true, outcome: 'ok', cookies: [SSO] }), { script: [W3_PAGE, W3_PAGE], enable: false });
  try {
    h.center.login({ source: 'onboarding', skipSilent: true });
    const r = await h.center._loginPromise();
    assert.deepEqual([r.state, r.lastMethod], ['ok', 'browser'], '首启来源默认走浏览器（原有行为）');
    const saved = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'w3-login', 'settings.json'), 'utf8'));
    assert.equal(saved.browserLogin, undefined, '原有入口登成功不写开关');
    assert.equal(h.center.status().browserUsed, true, '仍记下用成功过（只影响说明小字）');
    await h.center.logout();
    assert.equal(h.center.login().reason, 'opening-edge', '下次普通登录与基线一致：直接开 Edge 窗口');
    await h.center._loginPromise();
    assert.equal(h.calls.length, 1);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('Chrome 按钮 r1 P1-2：自动打开 → 失败 2 次退回「没设置过」→ 修好后点按钮成功，再次自动打开；手动关的成功后仍关', async () => {
  let mode = 'ok';
  const h = browserHarness(async () => (mode === 'ok' ? { ok: true, outcome: 'ok', cookies: [SSO] } : { ok: false, outcome: 'error', reason: 'cb-no-cookie', fallback: true }),
    { script: [W3_PAGE, W3_PAGE, W3_PAGE, W3_PAGE], enable: false });
  try {
    h.center.login({ via: 'browser' }); await h.center._loginPromise(); await h.center.logout();
    mode = 'fail';
    for (let i = 0; i < 2; i++) { h.center.login({ via: 'browser' }); await h.center._loginPromise(); await h.center.logout(); }
    let saved = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'w3-login', 'settings.json'), 'utf8'));
    assert.deepEqual([saved.browserLogin, saved.browserLoginAuto], [undefined, false], '自动关不写成 false');
    mode = 'ok';
    h.center.login({ via: 'browser' }); await h.center._loginPromise();
    saved = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'w3-login', 'settings.json'), 'utf8'));
    assert.deepEqual([saved.browserLogin, saved.browserLoginAuto, h.center.status().browserPrimary], [true, true, true], '修好后成功一次：恢复自动打开、主按钮');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('Chrome 按钮 r1：没点新按钮、开关也不是自动打开的，原有入口走浏览器失败不计数', async () => {
  const h = browserHarness(async () => ({ ok: false, outcome: 'error', reason: 'cb-dns', fallback: true }), { script: [W3_PAGE, W3_PAGE, W3_PAGE] });
  try {
    for (let i = 0; i < 2; i++) { h.center.login(); await h.center._loginPromise(); await h.center.logout(); }
    assert.equal(h.center.status().browserPrimary, true, '用户自己开的开关、原有入口失败不降级按钮');
  } finally { await h.center.stop(); h.cleanup(); }
});

// ---------- 复审 Codex r2 回归（2026-12-14）：在 47e758692 上会失败 ----------
test('Chrome 按钮 r2 P1-3：登录还在排队就点「浏览器登录」，出队后跳过浏览器步、直接开 Edge 窗口', async () => {
  const h = browserHarness(async () => ({ ok: true, outcome: 'ok', cookies: [SSO] }), { script: [W3_PAGE], enable: false });
  try {
    const st = h.center.login({ via: 'browser' });
    assert.equal(st.chain?.nextStep, 'edge');
    h.center.advance(); // 浏览器步还没开始（链控制尚未建立）
    const r = await h.center._loginPromise();
    assert.equal(r.state, 'ok');
    assert.equal(h.calls.length, 0, '切换请求没丢：默认浏览器一次都没打开');
    assert.equal(h.rec.launches[0].visible, true, '直接开 Edge 窗口');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('Chrome 按钮 r2 P1-1：点按钮时先等一次新的默认浏览器结果，再打开浏览器', async () => {
  let name = 'chrome';
  const detect = () => new Promise(r => setTimeout(() => r(name), 60));
  let seenAtOpen = '';
  let h;
  h = browserHarness(async () => { seenAtOpen = h.center.status().defaultBrowser; return { ok: true, outcome: 'ok', cookies: [SSO] }; },
    { script: [W3_PAGE], enable: false, centerOpts: { detectDefaultBrowser: detect } });
  try {
    h.center.start();
    await until(() => h.center.status().defaultBrowser === 'chrome');
    name = 'edge'; // 运行中改了默认浏览器
    h.center.login({ via: 'browser' });
    await h.center._loginPromise();
    assert.equal(seenAtOpen, 'edge', '打开浏览器时已按新结果更新名字');
  } finally { await h.center.stop(); h.cleanup(); }
});

// ---------- 复审 Antigravity r2 回归（2026-12-14）：在 f03851458 上会失败 ----------
test('Chrome 按钮 r2-agy P1-4：已降级后用户关掉开关，不把 Chrome 重新提回主按钮；再打开才清零', async () => {
  const h = browserHarness(async () => ({ ok: false, outcome: 'error', reason: 'cb-no-cookie', fallback: true }), { script: [W3_PAGE, W3_PAGE, W3_PAGE] });
  try {
    for (let i = 0; i < 2; i++) { h.center.login({ via: 'browser' }); await h.center._loginPromise(); await h.center.logout(); }
    assert.equal(h.center.status().browserPrimary, false);
    assert.equal(h.center.setBrowserLogin(false).browserPrimary, false, '关开关保留失败计数');
    assert.equal(h.center.setBrowserLogin(true).browserPrimary, true, '用户重新打开：清零');
  } finally { await h.center.stop(); h.cleanup(); }
});

// ---------- 复审 Antigravity r3 回归（2026-12-14）：在 c6668c65f 上会失败 ----------
test('Chrome 按钮 r3-agy P1：等默认浏览器识别期间点取消，立刻结束、不打开浏览器（不干等 3.5 秒）', async () => {
  const h = browserHarness(async () => { throw new Error('不该打开浏览器'); },
    { script: [W3_PAGE], enable: false, centerOpts: { detectDefaultBrowser: () => new Promise(() => {}) } });
  try {
    h.center.login({ via: 'browser' });
    await new Promise(r => setTimeout(r, 50));
    const t0 = Date.now();
    h.center.cancel();
    const r = await h.center._loginPromise();
    assert.ok(Date.now() - t0 < 1500, `取消后 ${Date.now() - t0} ms 才结束`);
    assert.equal(r.state, 'need-login');
    assert.equal(h.calls.length, 0);
  } finally { await h.center.stop(); h.cleanup(); }
});

// ---------- 「手动登录」按钮（2026-12-17：w3 那一行永远在、永远能点） ----------
test('手动登录：已登录也能点，直接用默认浏览器重登并回到已登录；IPC 有 w3-login:manual', async () => {
  const h = browserHarness(async () => ({ ok: true, outcome: 'ok', cookies: [SSO] }), { script: [W3_PAGE, W3_PAGE], enable: false });
  try {
    h.center.login({ via: 'edge' }); await h.center._loginPromise();
    assert.equal(h.center.status().state, 'ok');
    const st = await h.center.manualLogin();
    assert.deepEqual([st.state, st.reason], ['logging-in', 'browser-waiting'], '点了立刻显示当前步骤');
    const r = await h.center._loginPromise();
    assert.deepEqual([r.state, r.lastMethod], ['ok', 'browser']);
    assert.equal(h.calls.length, 1, '开关没打开也走默认浏览器');
    const imp = h.rec.launches[h.rec.launches.length - 1];
    assert.deepEqual([imp.visible, imp.slotPriority, imp.slotWaitMs], [false, true, 180000], '写资料时排到后台取数前面、多等到 3 分钟');
    const handlers = {};
    h.center.registerIpc({ handle: (ch, fn) => { handlers[ch] = fn; } });
    assert.equal(typeof handlers['w3-login:manual'], 'function');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('手动登录：正在登录时点，先停掉旧的一次再重开；不报失败，「登录并继续」等到新一次的结果', async () => {
  let n = 0;
  const h = browserHarness(o => {
    n += 1;
    if (n === 1) return new Promise(res => o.signal.addEventListener('abort', () => res({ ok: false, outcome: 'cancelled', reason: 'cancelled', fallback: false }), { once: true }));
    return Promise.resolve({ ok: true, outcome: 'ok', cookies: [SSO] });
  }, { script: [W3_PAGE] });
  const fails = [], states = [];
  h.center.on('login-failed', s => fails.push(s.reason));
  h.center.on('state', s => states.push(s.state));
  try {
    const waiter = h.center.loginAndContinue('考勤', () => 'ran', { userInitiated: true });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(h.center.status().reason, 'browser-waiting');
    states.length = 0;
    const st = await h.center.manualLogin();
    assert.equal(st.state, 'logging-in');
    const r = await h.center._loginPromise();
    assert.equal(r.state, 'ok');
    assert.equal(h.calls.length, 2, '重新打开了一次默认浏览器');
    assert.deepEqual(fails, [], '接管不算失败');
    assert.ok(!states.includes('need-login'), '中间不闪「已取消」');
    assert.deepEqual(await waiter, { ok: true, value: 'ran' });
  } finally { await h.center.stop(); h.cleanup(); }
});

test('手动登录：这台电脑用不了默认浏览器回传时改开 Edge 登录窗口，点击不落空', async () => {
  const h = browserHarness(async () => { throw new Error('不该调用'); }, { script: [W3_PAGE], centerOpts: { openExternal: undefined } });
  try {
    const st = await h.center.manualLogin();
    assert.deepEqual([st.state, st.reason], ['logging-in', 'opening-edge']);
    const r = await h.center._loginPromise();
    assert.equal(r.state, 'ok');
    assert.equal(h.calls.length, 0);
    assert.equal(h.rec.launches[0].visible, true);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('手动登录：Edge 不可用（兼容性设置）时照样开默认浏览器，就地给原因；凭据只暂存内存，修好后「重新确认」直接写进资料不用再登', async () => {
  let block = 'edge-compat';
  const h = browserHarness(async () => ({ ok: true, outcome: 'ok', cookies: [SSO] }), { script: [W3_PAGE], centerOpts: { edgePrecheck: () => block } });
  const fails = [];
  h.center.on('login-failed', s => fails.push(s.reason));
  try {
    await h.center.manualLogin();
    await h.center._loginPromise();
    let r = h.center.status();
    assert.equal(h.calls.length, 1, '照样打开了默认浏览器');
    assert.deepEqual([r.state, r.reason, r.parked, r.edgeBlock], ['error', 'edge-compat', true, ''], '就地给原因，凭据已暂存');
    assert.equal(h.rec.setCookies.length, 0, 'Edge 不可用时不写资料');
    assert.ok(!fs.existsSync(path.join(h.dataDir, 'w3-login', 'parked.json')));
    block = '';
    await h.center.check({ reason: 'user' });
    r = await (h.center._loginPromise() || Promise.resolve(h.center.status()));
    assert.deepEqual([r.state, r.lastMethod, r.parked], ['ok', 'browser', false], '修好后重新确认：用暂存凭据登上');
    assert.equal(h.calls.length, 1, '不用再开浏览器登一次');
    assert.equal(fails.length, 1, '只有 Edge 不可用那次算失败');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('手动登录：等浏览器时已经修好 Edge（一键取消），带回后直接写进资料登上', async () => {
  let block = 'edge-compat';
  const h = browserHarness(async () => { block = ''; return { ok: true, outcome: 'ok', cookies: [SSO] }; }, { script: [W3_PAGE], centerOpts: { edgePrecheck: () => block } });
  try {
    await h.center.manualLogin();
    const r = await h.center._loginPromise();
    assert.deepEqual([r.state, r.lastMethod, r.parked], ['ok', 'browser', false]);
    assert.equal(h.calls.length, 1);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('手动登录：Edge 不可用时暂存的凭据，退出登录立即清掉', async () => {
  const h = browserHarness(async () => ({ ok: true, outcome: 'ok', cookies: [SSO] }), { script: [W3_PAGE], centerOpts: { edgePrecheck: () => 'no-edge' } });
  try {
    await h.center.manualLogin(); await h.center._loginPromise();
    assert.equal(h.center.status().parked, true);
    await h.center.logout();
    assert.equal(h.center.status().parked, false);
  } finally { await h.center.stop(); h.cleanup(); }
});

// ---------- 「手动登录」复审修复（Codex r1 P0-2、P0-3、P1-1） ----------
test('手动登录 r1 P0-3：免密收尾（关后台 Edge）期间被接管，旧的成功不触发等待者，结果由新的一次裁决', async () => {
  let release = null, closing = null;
  const gate = new Promise(r => { release = r; });
  const startedClose = new Promise(r => { closing = r; });
  const h = browserHarness(async o => new Promise(res => o.signal.addEventListener('abort', () => res({ ok: false, reason: 'cancelled', fallback: false }), { once: true })),
    { script: [W3_PAGE, W3_PAGE], enable: false, beforeClose: ({ visible }) => { if (!visible && closing) { const c = closing; closing = null; c(); return gate; } } });
  let ran = 0;
  try {
    const waiter = h.center.loginAndContinue('领取', () => { ran += 1; return 'ran'; }, { userInitiated: true, source: 'onboarding' });
    await startedClose;
    const pm = h.center.manualLogin();
    await new Promise(r => setTimeout(r, 20));
    release();
    await pm;
    assert.equal(h.center.status().state, 'logging-in', '新的一次在等浏览器');
    assert.equal(ran, 0, '旧的免密成功不能触发后续业务');
    h.center.cancel();
    await h.center._loginPromise();
    const w = await waiter;
    assert.equal(w.ok, false);
    assert.equal(ran, 0);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('手动登录 r1 P1-1：正在停旧的那次时点「取消」，不再拉起新的一次，只落一次「已取消」', async () => {
  let release = null, closing = null;
  const gate = new Promise(r => { release = r; });
  const startedClose = new Promise(r => { closing = r; });
  const h = browserHarness(async () => { throw new Error('不该调用'); },
    { script: [W3_PAGE], beforeClose: () => { if (closing) { const c = closing; closing = null; c(); return gate; } } });
  const fails = [];
  h.center.on('login-failed', s => fails.push(s.reason));
  try {
    h.center.login({ via: 'edge' });
    await new Promise(r => setTimeout(r, 30));
    const pm = h.center.manualLogin();
    assert.equal(h.center.status().reason, 'manual-switching');
    h.center.cancel();
    await startedClose.catch(() => {});
    release();
    const st = await pm;
    assert.deepEqual([st.state, st.reason], ['need-login', 'cancelled']);
    assert.equal(h.center._loginPromise(), null, '没有拉起新的登录');
    assert.deepEqual(fails, ['cancelled'], '只通知一次失败');
  } finally { release?.(); await h.center.stop(); h.cleanup(); }
});

test('手动登录 r1 P0-2：新手「登录并继续」被接管后按普通登录时长重排，不在旧期限到点时放弃', async () => {
  const long = [];
  const fake = { setTimeout(fn, ms) { if (ms >= 60000 + 300) { const id = { fn, ms, cleared: false, unref() {} }; long.push(id); return id; } return setTimeout(fn, ms); },
    clearTimeout(id) { if (id && id.fn) { id.cleared = true; return; } clearTimeout(id); }, setInterval, clearInterval };
  const h = browserHarness(o => new Promise(res => o.signal.addEventListener('abort', () => res({ ok: false, reason: 'cancelled', fallback: false }), { once: true })),
    { script: [W3_PAGE], centerOpts: { newbieBudgetMs: 300, probeXgate: async () => 'absent', timers: fake } });
  try {
    let settled = null;
    h.center.loginAndContinue('领取', () => 'ran', { userInitiated: true, source: 'onboarding', skipSilent: true }).then(r => { settled = r; });
    await new Promise(r => setTimeout(r, 30));
    const old = long.find(x => x.ms === 60000 + 300);
    assert.ok(old, '新手等待者的兜底 = 期限 + 60 秒');
    await h.center.manualLogin();
    assert.equal(old.cleared, true, '接管时撤掉旧兜底');
    const fresh = long.filter(x => !x.cleared && x.ms > 60000 + 300);
    assert.ok(fresh.length >= 1, '按普通登录时长重排');
    assert.equal(settled, null);
    h.center.cancel();
    await h.center._loginPromise();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(settled && settled.ok, false, '新的一次取消后等待者收到失败');
  } finally { await h.center.stop(); h.cleanup(); }
});

// ---------- 「手动登录」复审 r2（Codex 2612170345）：暂存凭据只给「重新确认」用 ----------
test('手动登录 r2 P0-1：暂存后再点「手动登录」作废旧暂存、重新开浏览器；暂存不被普通登录顺手用掉', async () => {
  let block = 'edge-compat';
  const h = browserHarness(async () => ({ ok: true, outcome: 'ok', cookies: [SSO] }), { script: [W3_PAGE, W3_PAGE], centerOpts: { edgePrecheck: () => block } });
  try {
    await h.center.manualLogin(); await h.center._loginPromise();
    assert.equal(h.center.status().parked, true);
    block = '';
    await h.center.manualLogin(); await h.center._loginPromise();
    assert.equal(h.calls.length, 2, '新的一次手动登录重新开浏览器（可能换账号），不导入旧暂存');
    assert.deepEqual([h.center.status().state, h.center.status().parked], ['ok', false]);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('手动登录 r2 P0-1：暂存期间用 Edge 窗口登上，旧暂存作废；之后「重新确认」不再导入它', async () => {
  let block = 'no-edge';
  const h = browserHarness(async () => ({ ok: true, outcome: 'ok', cookies: [SSO] }), { script: [W3_PAGE, W3_PAGE, W3_PAGE], centerOpts: { edgePrecheck: () => block } });
  try {
    await h.center.manualLogin(); await h.center._loginPromise();
    assert.equal(h.center.status().parked, true);
    block = '';
    h.center.login({ via: 'edge' }); await h.center._loginPromise();
    assert.deepEqual([h.center.status().state, h.center.status().parked], ['ok', false]);
    const sets = h.rec.setCookies.length;
    await h.center.check({ reason: 'user' });
    await (h.center._loginPromise() || Promise.resolve());
    assert.equal(h.rec.setCookies.length, sets, '没有再导入旧暂存');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('手动登录 r2 P1-1/P1-5：暂存期间后台确认不覆盖「待重新确认」；首次暂存也能退出撤销', async () => {
  const h = browserHarness(async () => ({ ok: true, outcome: 'ok', cookies: [SSO] }), { script: [W3_PAGE], centerOpts: { edgePrecheck: () => 'no-edge' } });
  try {
    await h.center.manualLogin(); await h.center._loginPromise();
    const before = h.center.status();
    assert.deepEqual([before.state, before.reason, before.parked], ['error', 'no-edge', true]);
    const launches = h.rec.launches.length;
    await h.center.check({ reason: 'panel' });
    await h.center.check({ reason: 'silent' });
    const after = h.center.status();
    assert.deepEqual([after.state, after.reason, after.parked], ['error', 'no-edge', true], '后台确认不改');
    assert.equal(h.rec.launches.length, launches);
    assert.equal(require('../core/w3-login/state').canLogout(after), true, '首次暂存也给「退出 w3 登录」');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('手动登录 r2 P1-2：重新确认时写资料排队超时，暂存保留，再点一次就能登上', async () => {
  let block = 'edge-compat', failQueue = false;
  const h = browserHarness(async () => ({ ok: true, outcome: 'ok', cookies: [SSO] }), { script: [W3_PAGE, W3_PAGE], centerOpts: { edgePrecheck: () => block },
    failIf: () => failQueue, failCode: 'CHILD_QUEUE_TIMEOUT' });
  try {
    await h.center.manualLogin(); await h.center._loginPromise();
    block = ''; failQueue = true;
    await h.center.check({ reason: 'user' }); await h.center._loginPromise();
    assert.equal(h.center.status().parked, true, '排队超时：暂存还在');
    failQueue = false;
    await h.center.check({ reason: 'user' }); await h.center._loginPromise();
    assert.deepEqual([h.center.status().state, h.center.status().parked], ['ok', false]);
    assert.equal(h.calls.length, 1, '始终只开过一次浏览器');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('手动登录 r2 P1-3：等浏览器期间已修好 Edge、但浏览器那边超时：报实际的超时，不再说 Edge 兼容性', async () => {
  let block = 'edge-compat';
  const h = browserHarness(async () => { block = ''; return { ok: false, reason: 'timeout', fallback: false }; }, { script: [W3_PAGE], centerOpts: { edgePrecheck: () => block } });
  try {
    await h.center.manualLogin(); await h.center._loginPromise();
    const st = h.center.status();
    assert.deepEqual([st.state, st.reason, st.parked], ['need-login', 'timeout', false]);
  } finally { await h.center.stop(); h.cleanup(); }
});

test('手动登录 r3 P0-1：暂存 A 后业务登录换成 B、写资料失败，「重试」不会导入 A', async () => {
  let block = 'no-edge', failImport = false;
  const A = { ...SSO, value: 'A' }, B = { ...SSO, value: 'B' };
  let who = A;
  const h = browserHarness(async () => ({ ok: true, outcome: 'ok', cookies: [who] }), { script: [W3_PAGE, W3_PAGE], centerOpts: { edgePrecheck: () => block },
    failIf: () => failImport, failCode: 'CHILD_QUEUE_TIMEOUT' });
  try {
    await h.center.manualLogin(); await h.center._loginPromise();
    assert.equal(h.center.status().parked, true);
    block = ''; who = B; failImport = true;
    h.center.login({ via: 'browser' }); await h.center._loginPromise();
    assert.equal(h.center.status().parked, true, '排队超时只暂存这一次回传的 B');
    failImport = false;
    await h.center.check({ reason: 'user' });
    await (h.center._loginPromise() || Promise.resolve());
    assert.ok(!h.rec.setCookies.some(c => c.cookies.some(x => x.value === 'A')), '从没把 A 写进资料');
    assert.ok(h.rec.setCookies.some(c => c.cookies.some(x => x.value === 'B')), '只导入最后一次回传的 B');
  } finally { await h.center.stop(); h.cleanup(); }
});

test('手动登录 r3 P1-3：Edge 已修好但浏览器那边失败（没带回凭据），照实说浏览器没登成，不说「已取消」', async () => {
  let block = 'edge-compat';
  const h = browserHarness(async () => { block = ''; return { ok: false, reason: 'cb-no-cookie', fallback: true }; }, { script: [W3_PAGE], centerOpts: { edgePrecheck: () => block } });
  try {
    await h.center.manualLogin(); await h.center._loginPromise();
    assert.deepEqual([h.center.status().state, h.center.status().reason], ['error', 'browser-failed']);
  } finally { await h.center.stop(); h.cleanup(); }
});

// 2026-12-17 总负责人抽查：Edge 管道不可用的电脑上「手动登录」也要能用（照开默认浏览器，凭据暂存内存，修好后点「重新确认」写进）。
async function breakPipe(h, clock) {
  await h.center.check();
  clock.now += 60000;
  const st = await h.center.check();
  assert.deepEqual([st.enabled, st.reason], [false, 'pipe-unsupported']);
}
test('手动登录：Edge 管道不可用时照样开默认浏览器，凭据暂存；修好后「重新确认」重试管道并直接写进资料', async () => {
  const clock = { now: Date.now() };
  let release = null;
  const h = browserHarness(() => new Promise(r => { release = () => r({ ok: true, outcome: 'ok', cookies: [SSO] }); }), { script: [W3_PAGE], launchFail: 4, failCode: 'W3_PIPE_UNSUPPORTED', centerOpts: { now: () => clock.now, detectDefaultBrowser: async () => 'chrome' } });
  try {
    await breakPipe(h, clock);
    const st = await h.center.manualLogin();
    assert.deepEqual([st.state, st.reason], ['logging-in', 'browser-waiting'], '点了立刻有变化');
    for (let i = 0; i < 1000 && !release; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(h.center.status().edgeBlock, 'pipe-unsupported', '等浏览器时同时说明 Edge 不支持');
    release();
    await h.center._loginPromise();
    let r = h.center.status();
    assert.equal(h.calls.length, 1, '照样打开了默认浏览器');
    assert.deepEqual([r.state, r.reason, r.parked, r.enabled], ['error', 'pipe-unsupported', true, false], '就地给原因，凭据已暂存');
    assert.equal(h.rec.setCookies.length, 0, '管道不可用时不写资料');
    const during = await h.center.check({ reason: 'user' });
    assert.deepEqual([during.state, during.enabled], ['logging-in', false], '试管道期间对外仍算停用（会议室、功能页不误判）');
    r = await (h.center._loginPromise() || Promise.resolve(h.center.status()));
    assert.deepEqual([r.state, r.lastMethod, r.parked, r.enabled], ['ok', 'browser', false, true], '修好后重新确认：管道重试成功，用暂存凭据登上');
    assert.equal(h.calls.length, 1, '不用再开浏览器登一次');
  } finally { await h.center.stop(); h.cleanup(); }
});
test('手动登录：管道仍不可用时「重新确认」照旧给原因，暂存凭据保留；后台确认不重试管道', async () => {
  const clock = { now: Date.now() };
  const h = browserHarness(async () => ({ ok: true, outcome: 'ok', cookies: [SSO] }), { script: [W3_PAGE], launchFail: 5, failCode: 'W3_PIPE_UNSUPPORTED', centerOpts: { now: () => clock.now } });
  try {
    await breakPipe(h, clock);
    await h.center.manualLogin();
    await h.center._loginPromise();
    const launches = h.rec.launches.length;
    await h.center.check({ reason: 'silent' });
    assert.equal(h.rec.launches.length, launches, '后台确认不重试管道');
    await h.center.check({ reason: 'user' });
    const r = await (h.center._loginPromise() || Promise.resolve(h.center.status()));
    assert.equal(h.rec.launches.length, launches + 1, '用户点重新确认：重试了一次管道');
    assert.deepEqual([r.state, r.reason, r.parked, h.center.status().enabled], ['error', 'pipe-unsupported', true, false]);
  } finally { await h.center.stop(); h.cleanup(); }
});
test('手动登录：管道不可用时「重新确认」后马上取消，登录中心仍停用、暂存保留、管道试运行权限收回', async () => {
  const clock = { now: Date.now() };
  const h = browserHarness(async () => ({ ok: true, outcome: 'ok', cookies: [SSO] }), { script: [W3_PAGE], launchFail: 4, failCode: 'W3_PIPE_UNSUPPORTED', centerOpts: { now: () => clock.now } });
  try {
    await breakPipe(h, clock);
    await h.center.manualLogin();
    await h.center._loginPromise();
    const launches = h.rec.launches.length;
    await h.center.check({ reason: 'user' });
    h.center.cancel();
    const r = await (h.center._loginPromise() || Promise.resolve(h.center.status()));
    assert.deepEqual([r.state, r.reason, r.parked, r.enabled, r.pipeUnsupported], ['need-login', 'cancelled', true, false, true]);
    const page = await h.center.withPage({}, async () => ({ ok: true }));
    assert.equal(page.unavailable, true, '功能页仍按管道不可用处理');
    assert.equal(h.rec.launches.length, launches, '取消后没有再试管道');
  } finally { await h.center.stop(); h.cleanup(); }
});
