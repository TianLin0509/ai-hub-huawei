'use strict';
// 2026-12-25 W3 登录一步到位去外部 Edge（路线 C）回归单测：
// 覆盖旧版 v5.6.400 会失败的 6 类核心真实故障场景：
//   1. 本机无外部 Edge / Edge 被设管理员兼容层时，日常浏览器回调（manualLogin）0 外部进程直接落账 ok（旧版落 error/parked）；
//   2. 真实 W3 会话型单点 Cookie（expires=-1）经 safeStorage（DPAPI）加密落盘，重启后 start() 零窗口秒级恢复 ok + 纯 HTTP 核验 + 滑动刷新 + 保活过期检测 + 退出彻底抹除；
//   3. 冷启动无历史 Cookie 时只读复用 CodeAgent 有效期内的白名单单点 Cookie，0 窗口纯 HTTP 确认（严拒非白名单 Cookie，已退出暂停绝不越权复用）；
//   4. xGate 双回环端口（18080 关闭、63735 开启）探测 + 内置分区 Chromium 开关无损合并与回环端口/证书安全边界；
//   5. 内置分区静默免密（:63735）与并发临时内存分区 withPage：慢速后台写页面绝不阻塞手动登录与状态确认（消除旧版单名额排队死锁）；
//   6. 下游门户待办纯 HTTP 零浏览器直取、内源凭证纯 HTTP W3 SSO 换 JWT 快路，以及无外部 Edge 机器上内源取票/免费模型领 Key/一键反馈/云文档/下载记账走内置分区全部畅通。
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { EventEmitter } = require('node:events');

const { probeXgate, XGATE_PORTS } = require('../core/company-xgate');
const { createW3CookieJar } = require('../core/w3-login/cookie-jar');
const { collectPortalViaHttp } = require('../core/company-w3/http-collect');
const portalModel = require('../core/company-w3/model');
const builtin = require('../main/w3-builtin-browser');
const { createW3LoginCenter, ACCOUNT_PATH } = require('../main/w3-login-center');
const route = require('../main/w3-login-route');
const { createOpenxCredential } = require('../main/openx-credential');
const tokenCache = require('../main/openx-token-cache');
const ascendFreeKey = require('../main/ascend-free-key');
const { createOpenxIssueSubmitter } = require('../main/openx-issue-submitter');
const { createCloudDocsTransport } = require('../main/community-clouddocs-transport');
const { createOpenxDownloadRecorder } = require('../main/openx-download-recorder');

const PORTAL_URL = 'https://w3.corp.example/';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hub-w3-builtin-test-'));
}

function makeFakeSafeStorage({ available = true } = {}) {
  const prefix = Buffer.from('DPAPI_ENC_V1:', 'utf8');
  return {
    isEncryptionAvailable: () => available,
    encryptString: plain => Buffer.concat([prefix, Buffer.from(String(plain), 'utf8')]),
    decryptString: buf => {
      const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      assert.equal(b.subarray(0, prefix.length).equals(prefix), true, 'cipher must carry DPAPI header');
      return b.subarray(prefix.length).toString('utf8');
    },
  };
}

function makeFakeElectron({ onNavigate = null } = {}) {
  const partitions = new Map();
  let createdWindows = 0;
  let liveWindows = 0;

  function makeSession(name) {
    if (partitions.has(name)) return partitions.get(name);
    const jar = new Map();
    const events = new EventEmitter();
    const ses = {
      name,
      permReqHandler: null,
      permCheckHandler: null,
      certProc: null,
      beforeReqFilter: null,
      beforeReqHandler: null,
      on: (ev, fn) => events.on(ev, fn),
      removeListener: (ev, fn) => events.removeListener(ev, fn),
      emit: (ev, ...args) => events.emit(ev, ...args),
      setPermissionRequestHandler(fn) { this.permReqHandler = fn; },
      setPermissionCheckHandler(fn) { this.permCheckHandler = fn; },
      setCertificateVerifyProc(fn) { this.certProc = fn; },
      webRequest: {
        onBeforeRequest(filter, fn) {
          ses.beforeReqFilter = filter;
          ses.beforeReqHandler = fn;
        },
      },
      cookies: {
        async set(d) {
          const dom = d.domain || new URL(d.url).hostname;
          const key = `${dom}|${d.path || '/'}|${d.name}`;
          jar.set(key, {
            name: d.name,
            value: d.value,
            domain: dom,
            hostOnly: !d.domain,
            path: d.path || '/',
            secure: !!d.secure,
            httpOnly: !!d.httpOnly,
            sameSite: d.sameSite || 'unspecified',
            session: !d.expirationDate,
            expirationDate: d.expirationDate,
          });
        },
        async get() { return [...jar.values()]; },
        async remove(_url, cookieName) {
          for (const [k, v] of [...jar.entries()]) {
            if (v.name === cookieName) jar.delete(k);
          }
        },
        async flushStore() {},
      },
      async clearStorageData() { jar.clear(); },
      async clearAuthCache() {},
    };
    partitions.set(name, ses);
    return ses;
  }

  class FakeBaseWindow extends EventEmitter {
    constructor() { super(); this._destroyed = false; }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this.emit('closed'); }
  }

  class FakeBrowserWindow extends EventEmitter {
    constructor(opts = {}) {
      super();
      createdWindows += 1;
      liveWindows += 1;
      this.opts = opts;
      this._destroyed = false;
      this._url = '';
      this._ses = makeSession(opts.webPreferences?.partition || 'default');
      let attached = false;
      const dbgEvents = new EventEmitter();
      const dbg = {
        isAttached: () => attached,
        attach: () => { attached = true; },
        detach: () => { attached = false; },
        on: (ev, fn) => dbgEvents.on(ev, fn),
        removeListener: (ev, fn) => dbgEvents.removeListener(ev, fn),
        emitMsg: (method, params) => dbgEvents.emit('message', {}, method, params),
        sendCommand: async (method, params = {}) => {
          if (method === 'Page.navigate') {
            this._url = params.url;
            if (onNavigate) {
              await onNavigate({ win: this, ses: this._ses, dbg, url: params.url });
            }
            return { frameId: 'F1' };
          }
          if (method === 'Runtime.evaluate') {
            const expr = String(params.expression || '');
            if (onNavigate && this._evalHook) {
              return this._evalHook(expr, params);
            }
            if (expr.includes('input[type=password]')) {
              return { result: { type: 'string', value: JSON.stringify({ pwd: false, xgateTrying: false, textLen: 200, href: this._url }) } };
            }
            if (expr.includes(ACCOUNT_PATH)) {
              return { result: { type: 'boolean', value: true } };
            }
            return { result: { type: 'undefined' } };
          }
          if (method === 'Page.getNavigationHistory') {
            return { currentIndex: 0, entries: [{ url: this._url || 'about:blank' }] };
          }
          return {};
        },
      };
      const wcEvents = new EventEmitter();
      this.webContents = {
        debugger: dbg,
        setAudioMuted() {},
        setWindowOpenHandler() {},
        on: (ev, fn) => wcEvents.on(ev, fn),
        emit: (ev, ...args) => wcEvents.emit(ev, ...args),
        getURL: () => this._url,
      };
    }
    async loadURL(u) { this._url = u; }
    show() {}
    focus() {}
    isDestroyed() { return this._destroyed; }
    destroy() {
      if (this._destroyed) return;
      this._destroyed = true;
      liveWindows = Math.max(0, liveWindows - 1);
      this.emit('closed');
    }
  }

  return {
    BrowserWindow: FakeBrowserWindow,
    BaseWindow: FakeBaseWindow,
    session: {
      fromPartition: name => makeSession(name),
    },
    stats: () => ({ createdWindows, liveWindows, partitions }),
  };
}

describe('2026-12-25 W3 内置登录分区与纯 HTTP 凭据罐（零外部 Edge）', () => {
  const cleanups = [];
  afterEach(async () => {
    route.setCenter(null);
    tokenCache.clear();
    while (cleanups.length) {
      const fn = cleanups.pop();
      try { await fn(); } catch { /* 清理不阻断 */ }
    }
  });

  it('1) 本机无外部 Edge 或 Edge 带管理员兼容层时，日常浏览器回调（manualLogin）0 外部进程直接落账 ok 并加密持久化', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron();
    let httpChecks = 0;

    // 真实 W3 单点 Cookie 是会话型（expires = -1）
    const sessionSsoCookies = [
      { name: 'hwsso_login', value: 'V_HWSSO_SESSION_1', domain: '.corp.example', path: '/', secure: true, httpOnly: true, session: true, expires: -1 },
      { name: 'hwssot3', value: 'V_HWSSOT3_1', domain: '.corp.example', path: '/', secure: true, httpOnly: true, session: true, expires: -1 },
      { name: 'login_uid', value: 'u00123456', domain: '.corp.example', path: '/', secure: true, httpOnly: false, session: true, expires: -1 },
    ];

    const center = createW3LoginCenter({
      dataDir,
      // 模拟本机完全不存在外部 msedge.exe 的真实生产环境（不注入 launchBrowser，走默认内置分区引擎）
      env: { CLAUDE_HUB_DATA_DIR: dataDir, AI_HUB_TEST_NO_EDGE: '1', PATH: '' },
      portalUrl: () => PORTAL_URL,
      safeStorage,
      builtinElectron: fakeEl,
      openExternal: async () => {},
      probeXgate: async () => 'absent',
      browserLogin: async ({ onWaiting }) => {
        onWaiting?.();
        return { ok: true, outcome: 'ok', cookies: sessionSsoCookies };
      },
      httpVerify: async ({ headers }) => {
        httpChecks += 1;
        assert.match(String(headers.Cookie || ''), /hwsso_login=V_HWSSO_SESSION_1/);
        return { status: 200, headers: {}, text: JSON.stringify({ uid: 'u00123456' }), setCookie: [] };
      },
    });
    cleanups.push(() => center.stop());

    await center.manualLogin();
    const result = await center._loginPromise();
    assert.equal(result.state, 'ok', '无外部 Edge / 兼容层受限时手动登录必须直接成功而非 parked/error');
    assert.equal(result.parked, false);
    assert.equal(fakeEl.stats().createdWindows, 0, '回传落账全程 0 BrowserWindow、0 外部 Edge');

    // 验证加密落盘文件存在且绝无明文 Cookie 值
    const encFile = path.join(dataDir, 'w3-login', 'sso-cookies.enc');
    assert.equal(fs.existsSync(encFile), true);
    const rawDisk = fs.readFileSync(encFile, 'utf8');
    assert.equal(rawDisk.includes('V_HWSSO_SESSION_1'), false, '磁盘文件严禁出现任何 Cookie 明文');

    // 验证内置 persist:w3-login 分区已同步种入单点 Cookie
    const persistCookies = await fakeEl.session.fromPartition(builtin.PERSIST_PARTITION).cookies.get();
    assert.equal(persistCookies.some(c => c.name === 'hwsso_login' && c.value === 'V_HWSSO_SESSION_1'), true);
    assert.equal(httpChecks, 0);
  });

  it('2) 会话型 SSO Cookie（expires=-1）跨重启 0 窗口秒级恢复 + 纯 HTTP 滑动续期 + 保活过期检测 + 退出彻底抹除', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron();
    let clock = 1_700_000_000_000;
    let accountValid = true;
    let verifyCount = 0;

    // 第一次运行：写入会话型 SSO Cookie
    const first = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      now: () => clock,
      safeStorage,
      builtinElectron: fakeEl,
      openExternal: async () => {},
      probeXgate: async () => 'absent',
      browserLogin: async () => ({
        ok: true,
        outcome: 'ok',
        cookies: [
          { name: 'hwsso_login', value: 'SESS_A', domain: '.corp.example', path: '/', secure: true, httpOnly: true, session: true, expires: -1 },
          { name: 'hwssot3', value: 'T3_OLD', domain: '.corp.example', path: '/', secure: true, httpOnly: true, session: true, expires: -1 },
        ],
      }),
    });
    await first.manualLogin();
    await first._loginPromise();
    assert.equal(first.status().state, 'ok');
    assert.equal(first.status().ssoExpiresAt > clock, true, '会话型 Cookie 也应生成受控预估有效期供跨重启恢复');
    await first.stop();

    // 模拟软件重启（前进 10 分钟，开新实例）：start() 零窗口直接恢复 ok，check() 走纯 HTTP <50ms 核验并合并 Set-Cookie
    clock += 10 * 60_000;
    const second = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      now: () => clock,
      safeStorage,
      builtinElectron: fakeEl,
      keepaliveMs: 60,
      probeXgate: async () => 'absent',
      httpVerify: async ({ headers }) => {
        verifyCount += 1;
        if (!accountValid) return { status: 401, headers: {}, text: '', setCookie: [] };
        assert.match(String(headers.Cookie || ''), /hwsso_login=SESS_A/);
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({ uid: 'u00123456' }),
          setCookie: ['hwssot3=T3_SLIDING_NEW; Domain=.corp.example; Path=/; Secure; HttpOnly'],
        };
      },
    });
    cleanups.push(() => second.stop());

    second.start();
    assert.equal(second.status().state, 'ok', '重启后 start() 应从 DPAPI 加密罐直接恢复已登录态');
    assert.equal(fakeEl.stats().createdWindows, 0);

    const checked = await second.check({ reason: 'user' });
    assert.equal(checked.state, 'ok');
    assert.equal(verifyCount >= 1, true);
    assert.equal(fakeEl.stats().createdWindows, 0, '纯 HTTP 确认通过时绝不拉起任何 BrowserWindow');
    assert.match(second.peekSsoCookiesForHost('w3.corp.example'), /hwssot3=T3_SLIDING_NEW/, '应自动合并服务端滑动刷新的 Set-Cookie');

    // 模拟服务端单点会话失效：轻量纯 HTTP 保活自动感知并切为 need-login/expired
    accountValid = false;
    await new Promise(r => setTimeout(r, 140));
    assert.equal(second.status().state, 'need-login');
    assert.equal(second.status().reason, 'expired');

    // 重新写回后执行 logout()：加密罐、内存缓存、persist:w3-login 分区必须全部清零
    accountValid = true;
    await second.logout();
    assert.equal(second.status().paused, true);
    assert.equal(second.peekSsoCookiesForHost('w3.corp.example'), '');
    assert.equal(fs.existsSync(path.join(dataDir, 'w3-login', 'sso-cookies.enc')), false);
    const leftCookies = await fakeEl.session.fromPartition(builtin.PERSIST_PARTITION).cookies.get();
    assert.equal(leftCookies.length, 0);
  });

  it('3) Layer 0B：冷启动无历史 Cookie 时，只读复用 CodeAgent 有效期白名单单点 Cookie 0 窗口确认（严滤杂项 Cookie）', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron();
    const nowMs = 1_700_000_000_000;
    const credFile = path.join(dataDir, 'fake-cac-credentials.json');
    fs.writeFileSync(credFile, JSON.stringify({
      idaasOAuth: {
        cookieExpires: nowMs + 25 * 60_000,
        cookies: 'hwsso_login=CA_SSO_OK; hwssot3=CA_T3_OK; login_uid=u888; evil_non_allowlist=SHOULD_DROP; x_csrf=DROP_ME',
      },
    }), 'utf8');

    let receivedCookieHeader = '';
    const center = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      now: () => nowMs,
      safeStorage,
      builtinElectron: fakeEl,
      probeXgate: async () => 'absent',
      codeAgentAuth: { credFile },
      httpVerify: async ({ headers }) => {
        receivedCookieHeader = String(headers.Cookie || '');
        return { status: 200, headers: {}, text: JSON.stringify({ uid: 'u888' }), setCookie: [] };
      },
    });
    cleanups.push(() => center.stop());

    const st = await center.check({ reason: 'user' });
    assert.equal(st.state, 'ok');
    assert.equal(fakeEl.stats().createdWindows, 0, 'CodeAgent 单点 Cookie 有效时 0 窗口直通');
    assert.match(receivedCookieHeader, /hwsso_login=CA_SSO_OK/);
    assert.equal(receivedCookieHeader.includes('evil_non_allowlist'), false, '非白名单 Cookie 必须被严格剥离');
    assert.equal(receivedCookieHeader.includes('x_csrf'), false);
  });

  it('4) xGate 双端口（18080 关闭、63735 开启）探测 + Chromium 开关无损合并 + 回环端口与证书防火墙边界', async () => {
    assert.deepEqual(XGATE_PORTS, [18080, 63735]);
    const srv = net.createServer(sock => sock.end());
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise(r => srv.close(() => r())));
    const openPort = srv.address().port;
    const closedPort = openPort === 18081 ? 18082 : 18081;

    const state = await probeXgate({ ports: [closedPort, openPort], timeoutMs: 300 });
    assert.equal(state, 'running', '第一端口未监听、第二端口监听时应识别为 xGate 在运行');
    const absent = await probeXgate({ ports: [closedPort], timeoutMs: 200 });
    assert.equal(absent, 'absent');

    // 验证 configureW3AppSwitches 逗号合并已有 --disable-features，绝不覆盖
    const switches = new Map([['disable-features', 'HardwareMediaKeyHandling']]);
    const fakeApp = {
      commandLine: {
        getSwitchValue: k => switches.get(k) || '',
        appendSwitch: (k, v) => switches.set(k, v),
      },
    };
    builtin.configureW3AppSwitches(fakeApp, { domains: ['corp.example', 'partner.example'] });
    assert.equal(switches.get('disable-features'), 'HardwareMediaKeyHandling,LocalNetworkAccessChecks');
    assert.equal(switches.get('auth-server-allowlist'), '*.corp.example,*.partner.example');

    // 验证 guardW3Session 只对 localhost/127.0.0.1 放行证书且拦截非 18080/63735 回环端口
    const fakeEl = makeFakeElectron();
    const ses = fakeEl.session.fromPartition('test-guard');
    builtin.guardW3Session(ses, { portalUrl: () => PORTAL_URL });

    let certLocal = null, certRemote = null;
    ses.certProc({ hostname: 'localhost' }, code => { certLocal = code; });
    ses.certProc({ hostname: 'login.corp.example' }, code => { certRemote = code; });
    assert.equal(certLocal, 0, '回环主机放行本机 SPES 自签证书');
    assert.equal(certRemote, -3, '远端主机一律走系统与 Chromium 默认严格校验证书');

    const checkPort = url => {
      let cancelled = null;
      ses.beforeReqHandler({ url }, res => { cancelled = res.cancel; });
      return cancelled;
    };
    assert.equal(checkPort('https://localhost:18080/spes'), false);
    assert.equal(checkPort('https://127.0.0.1:63735/spes'), false);
    assert.equal(checkPort('https://localhost:9222/json'), true, '严禁访问本机其他任意端口');
    assert.equal(checkPort('http://127.0.0.1:8443/api'), true);
  });

  it('5) 内置分区 :63735 静默免密 + 并发临时内存分区 withPage：慢速后台写任务绝不阻塞手动登录', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();

    const fakeEl = makeFakeElectron({
      onNavigate: async ({ ses, dbg, url }) => {
        if (url === PORTAL_URL) {
          // 模拟内置分区里登录站页面经 63735 端口完成 SPES5 免密并种下 SSO Cookie
          dbg.emitMsg('Network.requestWillBeSent', {
            requestId: 'r1',
            type: 'XHR',
            documentURL: 'https://login.corp.example/login/',
            request: { method: 'POST', url: 'https://localhost:63735/spes/auth' },
          });
          dbg.emitMsg('Network.responseReceived', {
            requestId: 'r1',
            response: { url: 'https://localhost:63735/spes/auth', status: 200 },
          });
          dbg.emitMsg('Network.loadingFinished', { requestId: 'r1' });
          await ses.cookies.set({ url: 'https://corp.example/', domain: '.corp.example', name: 'hwsso_login', value: 'XGATE_63735_OK', secure: true, httpOnly: true });
        }
      },
    });

    const center = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      safeStorage,
      builtinElectron: fakeEl,
      openExternal: async () => {},
      pollMs: 20,
      probeXgate: async () => 'running',
      // 首次纯 HTTP 未命中，迫使走内置隐藏分区完成 63735 免密
      httpVerify: async ({ headers }) => (String(headers.Cookie || '').includes('XGATE_63735_OK') || String(headers.Cookie || '').includes('MANUAL_FAST')
        ? { status: 200, headers: {}, text: JSON.stringify({ uid: 'u999' }), setCookie: [] }
        : { status: 401, headers: {}, text: '', setCookie: [] }),
      browserLogin: async () => ({
        ok: true,
        outcome: 'ok',
        cookies: [{ name: 'hwsso_login', value: 'MANUAL_FAST', domain: '.corp.example', path: '/', secure: true, httpOnly: true }],
      }),
    });
    cleanups.push(() => center.stop());

    const st = await center.check({ reason: 'user' });
    assert.equal(st.state, 'ok');
    assert.equal(st.xgate, 'on', '63735 端口 200 应答且无人工输入应识别为免密已开启');

    // 启动一个耗时较长的后台 withPage 写任务，验证此刻发起 manualLogin 零排队立即完成！
    let releaseSlowPage;
    const slowPageGate = new Promise(r => { releaseSlowPage = r; });
    let slowPageEntered = false;
    const bgTask = center.withPage({ feature: 'slow-write', writes: true }, async page => {
      slowPageEntered = true;
      await page.send('Page.navigate', { url: 'https://codehub.corp.example/' });
      await slowPageGate;
      return { ok: true };
    });

    while (!slowPageEntered) await new Promise(r => setTimeout(r, 10));
    const t0 = Date.now();
    await center.manualLogin();
    const manualDone = await center._loginPromise();
    const elapsed = Date.now() - t0;
    assert.equal(manualDone.state, 'ok');
    assert.equal(elapsed < 1000, true, `后台慢速 withPage 运行时，手动登录应毫秒级完成而非排队死锁（实测 ${elapsed} ms）`);

    releaseSlowPage();
    const bgRes = await bgTask;
    assert.equal(bgRes.ok, true);
    await center.closeIdle();
    assert.equal(fakeEl.stats().liveWindows, 0, '所有临时窗口与静默窗口结束后必须 0 残留');
  });

  it('6) 下游纯 HTTP 快路（门户待办 + 内源换 JWT）与无外部 Edge 机器五大下游（内源取票/免费模型领 Key/一键反馈/云文档/下载记账）全通', async () => {
    // 6A. 门户待办纯 HTTP 采集快路
    const portalRes = await collectPortalViaHttp({
      portalUrl: PORTAL_URL,
      cookieHeader: 'hwsso_login=PORTAL_OK',
      request: async ({ url }) => {
        const u = new URL(url);
        if (u.pathname === ACCOUNT_PATH.split('?')[0]) {
          return { status: 200, text: JSON.stringify({ uid: 'u100', email: 'u100@corp.example', employeeNumber: '00100', profile: { lname: '测试员', userName: 'tester' } }), setCookie: ['hwssot3=NEW_T3; Domain=.corp.example; Path=/; Secure'] };
        }
        if (u.pathname.includes('/getappinfocount')) {
          return { status: 200, text: JSON.stringify({ serverTime: '2026-12-25 12:00:00', todoCount: 1, todoData: [{ appName: 'Flow', appNum: 1 }] }), setCookie: [] };
        }
        if (u.pathname.includes('/tasklists/')) {
          return { status: 200, text: JSON.stringify({ count: 1, data: [{ taskUUID: 'T-1', taskDesc: '审批单', taskURL: 'https://w3.corp.example/t/1', time: '2026-12-25 11:00:00', applicant: '甲' }] }), setCookie: [] };
        }
        if (u.pathname.includes('/appinfo')) return { status: 200, text: JSON.stringify([]), setCookie: [] };
        if (u.pathname.includes('/tasks/find/count')) return { status: 200, text: JSON.stringify({ data: { count: 2 } }), setCookie: [] };
        if (u.pathname.includes('/common/docs')) return { status: 200, text: JSON.stringify({ bulletins: [{ documents: [{ title: '通知', publishdate: '2026-12-25 09:00:00', url: 'https://w3.corp.example/doc/1' }] }] }), setCookie: [] };
        return { status: 404, text: '', setCookie: [] };
      },
    });
    assert.equal(portalRes.ok, true);
    assert.equal(portalRes.loginCopy.shared, true);
    assert.equal(portalRes.setCookies.length, 1);
    const norm = portalModel.normalize(portalRes.value, '2026-12-25T04:00:00.000Z');
    assert.equal(norm.ok, true);
    assert.equal(norm.todo.length, 1);
    assert.equal(norm.counts.task, 2);

    // 构造一个无外部 Edge 环境的假 W3 登录中心，检验 5 个下游模块
    const validJwt = 'eyJhbGciOiJIUzI1NiJ9.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 7200 })).toString('base64url') + '.sig';
    let withPageFeatures = [];
    const fakeCenter = {
      enabled: () => true,
      isPaused: () => false,
      status: () => ({ state: 'ok', paused: false }),
      closeIdle: async () => true,
      peekSsoCookiesForHost: host => (host.endsWith('corp.example') ? 'hwsso_login=CENTER_SSO' : ''),
      withPage: async ({ feature }, fn) => {
        withPageFeatures.push(feature);
        const listeners = new Set();
        let lastUrl = 'about:blank';
        const fakePage = {
          sessionId: 'S1',
          contextId: 'C1',
          closed: false,
          on: f => listeners.add(f),
          off: f => listeners.delete(f),
          browserSend: async () => ({ result: {} }),
          send: async (method, params = {}) => {
            if (method === 'Page.navigate') {
              lastUrl = params.url || lastUrl;
              queueMicrotask(() => {
                for (const f of listeners) f({ method: 'Page.loadEventFired', params: {} });
              });
              return { result: { frameId: 'F1' } };
            }
            if (method === 'Page.getNavigationHistory') {
              return { result: { currentIndex: 0, entries: [{ url: lastUrl }] } };
            }
            if (method === 'Runtime.evaluate') {
              const ex = String(params.expression || '');
              if (ex.includes('location.href') && ex.includes('readyState')) {
                let host = '';
                try { host = new URL(lastUrl).host; } catch { host = ''; }
                return { result: { result: { type: 'object', value: { href: lastUrl, host, ready: 'complete', pwd: 0, text: 'ok', errorPage: false } } } };
              }
              if (feature === 'openx-token') return { result: { result: { type: 'object', value: { token: validJwt } } } };
              if (feature === 'ascend-free-key') return { result: { result: { type: 'object', value: { stage: 'done', ok: true, key: 'sk-test-ascend', tokenId: 1, name: 'hub' } } } };
              if (feature === 'issue') {
                if (ex.includes('/api/v4/user')) return { result: { result: { type: 'object', value: { stage: 'ready', ok: true } } } };
                return { result: { result: { type: 'object', value: { stage: 'done', ok: true, iid: 42, webUrl: 'https://codehub.corp.example/issues/42' } } } };
              }
              if (feature === 'clouddocs') return { result: { result: { type: 'object', value: { ready: true, ok: true, userId: 'u1', token: validJwt } } } };
              if (feature === 'openx-record') {
                if (ex.includes('localStorage')) return { result: { result: { type: 'string', value: validJwt } } };
                return { result: { result: { type: 'object', value: { loggedIn: true, ok: true, status: 302, via: 'direct-api' } } } };
              }
            }
            return { result: {} };
          },
        };
        return fn(fakePage);
      },
    };
    route.setCenter(fakeCenter);

    // 6B. openx-credential 纯 HTTP W3 SSO 换 JWT（0 浏览器，本机无 Edge）
    tokenCache.clear();
    const credHttp = createOpenxCredential({
      enabled: () => true,
      pageUrl: () => 'https://openx.corp.example/',
      findEdgeFn: () => '', // 本机无外部 Edge！
      w3Center: () => fakeCenter,
      silentAuth: null,
      fetchImpl: async url => {
        assert.match(url, /\/openxApi\/index\/admin\/login\?redirectUrl=/);
        return {
          status: 302,
          headers: { get: k => (k.toLowerCase() === 'location' ? `https://openx.corp.example/callback.html?token=${validJwt}` : '') },
        };
      },
    });
    const tok1 = await credHttp.getToken({ reason: 'unit-http', interactive: true });
    assert.equal(tok1, validJwt);
    assert.equal(credHttp.diagnostics().last.via, 'w3-sso-http');
    assert.equal(withPageFeatures.includes('openx-token'), false, '纯 HTTP 换票命中时不拉起 withPage');

    // 6C. openx-credential 当纯 HTTP 未命中且本机无外部 Edge 时，自动落入 center.withPage 成功取票
    tokenCache.clear();
    const credCenter = createOpenxCredential({
      enabled: () => true,
      pageUrl: () => 'https://openx.corp.example/',
      findEdgeFn: () => '', // 本机无外部 Edge！
      w3Center: () => ({ ...fakeCenter, peekSsoCookiesForHost: () => '' }),
      silentAuth: null,
      runInEdge: async opts => {
        assert.ok(opts.page, '无外部 Edge 时应走 center.withPage 传入临时 page');
        return { ok: true, value: { token: validJwt } };
      },
    });
    const tok2 = await credCenter.getToken({ reason: 'unit-center', interactive: true });
    assert.equal(tok2, validJwt);
    assert.equal(credCenter.diagnostics().last.via, 'w3-center');

    // 6D. openx-issue-submitter 在无外部 Edge 机器上 state().canDirectSubmit 为 true 且可经登录中心提单
    const submitter = createOpenxIssueSubmitter({
      env: { AI_HUB_OPENX_ISSUE: '1' },
      versions: { electron: '41.2.0' },
      config: { origin: 'https://codehub.corp.example', projectId: 123, repoUrl: 'https://codehub.corp.example/p/repo', issuesUrl: 'https://codehub.corp.example/p/repo/issues', newIssueUrl: 'https://codehub.corp.example/p/repo/issues/new' },
      findEdgeFn: () => '', // 本机无外部 Edge！
      silentAuth: null,
      fetchImpl: async () => ({ status: 200, headers: { get: () => 'application/json' }, text: async () => '{}' }),
    });
    const subState = await submitter.state({ force: true });
    assert.equal(subState.hasEdge, false);
    assert.equal(subState.canDirectSubmit, true, '无外部 Edge 但 W3 登录中心可用时应允许直提反馈');

    // 6E. community-clouddocs-transport 在无外部 Edge 机器上不再前置阻断为 no-edge
    const clouddocs = createCloudDocsTransport({
      allowedHost: 'clouddocs.corp.example',
      findEdgeFn: () => '', // 本机无外部 Edge！
      edgeTimeoutMs: 2500,
      httpsGet: async () => ({ status: 200, headers: {}, body: JSON.stringify({ data: { cells: {} } }) }),
    });
    const sheetRes = await clouddocs.readSheet({
      host: 'clouddocs.corp.example',
      docId: '11111111-2222-3333-4444-555555555555',
      sheetId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      code: 'TestCode9',
      appId: 'app-id-test-0001',
    });
    assert.notEqual(sheetRes.reason, 'no-edge', 'W3 登录中心启用时云文档不应因缺少外部 Edge 而报 no-edge');
    assert.equal(withPageFeatures.includes('clouddocs'), true);

    // 6F. openx-download-recorder 在无外部 Edge 机器上 viaCenter 自动注入 pe.find 顺利进入临时页
    const recDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(recDir, { recursive: true, force: true }));
    const recorder = createOpenxDownloadRecorder({
      dataDir: recDir,
      env: { CLAUDE_HUB_DATA_DIR: recDir, AI_HUB_TEST_NO_EDGE: '1', AI_HUB_OPENX: '1', PATH: '' },
      timeoutMs: 1500,
      loginGraceMs: 800,
      getToken: () => '',
      credential: { peek: () => '', getToken: async () => null, onToken: () => () => {} },
    });
    cleanups.push(() => recorder.dispose?.());
    const viewRes = await recorder.recordView({ pageUrl: 'https://openx.corp.example/p/hub/download', projectId: 1 });
    assert.equal(withPageFeatures.includes('openx-record'), true, '无外部 Edge 时下载/浏览记账应经登录中心临时页执行而不被 findEdge 拦截');
    assert.notEqual(viewRes?.reason, '本机没有找到 Edge');
  });

  it('7) [复审 P1-1] 会议室组件桥接：内置登录绝不新建空 edge-profile；未同步 Edge 资料时 shared-profile.json 置 enabled=false 让组件走自身登录兜底', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const roomHome = path.join(dataDir, 'meeting-room');
    fs.mkdirSync(roomHome, { recursive: true });
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron();
    const { createRoomBridge } = require('../main/w3-room-bridge');

    const center = createW3LoginCenter({
      dataDir,
      env: { CLAUDE_HUB_DATA_DIR: dataDir, AI_HUB_TEST_NO_EDGE: '1', PATH: '' },
      portalUrl: () => PORTAL_URL,
      safeStorage,
      builtinElectron: fakeEl,
      openExternal: async () => {},
      probeXgate: async () => 'absent',
      browserLogin: async () => ({
        ok: true,
        outcome: 'ok',
        cookies: [{ name: 'hwsso_login', value: 'ROOM_TEST_1', domain: '.corp.example', path: '/', secure: false, httpOnly: true }],
      }),
    });
    cleanups.push(() => center.stop());

    const bridge = createRoomBridge({
      center,
      rooms: { home: () => roomHome, helper: () => null },
      dataDir,
      timers: { setInterval: () => ({ unref() {} }), clearInterval() {} },
    });
    cleanups.push(() => bridge.stop());
    bridge.start();

    await center.manualLogin();
    await center._loginPromise();
    assert.equal(center.status().state, 'ok');
    assert.equal(fs.existsSync(center.paths.profile), false, '未完成 Edge 资料同步时绝不能新建空 edge-profile');
    assert.equal(center.roomSharedReady(), false);

    const sharedJson = JSON.parse(fs.readFileSync(bridge.file(), 'utf8'));
    assert.equal(sharedJson.enabled, false, '本机无 Edge 未同步共享资料时必须置 enabled=false，让会议室组件走自身多浏览器登录兜底');

    // 一旦后台同步完成（edge-profile 与 room-profile-synced.json 就位），roomSharedReady 翻为 true 且 shared-profile.json 启用并递增代际
    fs.mkdirSync(center.paths.profile, { recursive: true });
    fs.writeFileSync(path.join(center.paths.root, 'room-profile-synced.json'), JSON.stringify({ at: Date.now() }), 'utf8');
    assert.equal(center.roomSharedReady(), true);
    const syncedJson = bridge.write();
    assert.equal(syncedJson.enabled, true);
    assert.equal(syncedJson.generation, sharedJson.generation + 1);
  });

  it('8) [复审 P1-2/P2-1] 退出登录竞态：后台确认窗口与只读 withPage 在途退出时先关窗再串行清分区，旧代次迟到 Cookie 严禁写回', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    let releaseReadPage;
    const readPageGate = new Promise(r => { releaseReadPage = r; });
    const fakeEl = makeFakeElectron({
      onNavigate: async ({ ses }) => {
        await ses.cookies.set({ url: 'https://corp.example/', domain: '.corp.example', name: 'hwsso_login', value: 'INFLIGHT_COOKIE', secure: true, httpOnly: true });
      },
    });

    const center = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      safeStorage,
      builtinElectron: fakeEl,
      openExternal: async () => {},
      probeXgate: async () => 'absent',
      browserLogin: async () => ({
        ok: true,
        outcome: 'ok',
        cookies: [{ name: 'hwsso_login', value: 'INITIAL_OK', domain: '.corp.example', path: '/', secure: true, httpOnly: true }],
      }),
    });
    cleanups.push(() => center.stop());

    await center.manualLogin();
    await center._loginPromise();

    let enteredRead = false;
    const inflightRead = center.withPage({ feature: 'portal', writes: false }, async page => {
      enteredRead = true;
      await page.send('Page.navigate', { url: PORTAL_URL });
      await readPageGate;
      return { ok: true };
    });
    while (!enteredRead) await new Promise(r => setTimeout(r, 10));

    const outPromise = center.logout();
    releaseReadPage();
    await inflightRead.catch(() => {});
    const out = await outPromise;

    assert.equal(out.removed, true, '退出必须确认分区与文件彻底清空后返回 removed=true');
    assert.equal(out.logoutIncomplete, false);
    const persistLeft = await fakeEl.session.fromPartition(builtin.PERSIST_PARTITION).cookies.get({});
    assert.equal(persistLeft.length, 0, '退出后内置持久分区必须 0 残留 Cookie');
    assert.equal(fs.existsSync(path.join(dataDir, 'w3-login', 'sso-cookies.enc')), false, '退出后加密文件必须不存在');
    assert.equal(center.peekSsoCookiesForHost('w3.corp.example'), '');
  });

  it('9) [复审 P1-3/P2-7] 全覆盖回环端口防火墙：[::1]、127.0.0.2、*.localhost、localhost.<公司域>、0.0.0.0、IPv4 映射地址非 SPES 端口全部拦截', () => {
    const fakeEl = makeFakeElectron();
    const ses = fakeEl.session.fromPartition('test-full-loopback');
    builtin.guardW3Session(ses, { portalUrl: () => PORTAL_URL });

    const isBlocked = url => {
      let cancelled = null;
      ses.beforeReqHandler({ url }, res => { cancelled = res.cancel; });
      return cancelled;
    };

    // 合法的本机 SPES5 免密端口放行
    assert.equal(isBlocked('https://localhost:18080/spes'), false);
    assert.equal(isBlocked('https://127.0.0.1:63735/spes'), false);
    assert.equal(isBlocked('https://[::1]:18080/spes'), false);
    // 远端正常业务域名放行
    assert.equal(isBlocked('https://w3.corp.example/next/'), false);
    assert.equal(isBlocked('https://login.corp.example/login/'), false);

    // 各类回环变体的非 18080/63735 端口一律拦截
    for (const bypassUrl of [
      'http://[::1]:9222/json',
      'https://[::1]:8443/api',
      'http://127.0.0.2:8080/test',
      'http://127.255.255.254:80/',
      'http://sub.localhost:3000/',
      'http://localhost.corp.example:8080/w3-login',
      'https://localhost.corp.example:443/',
      'http://0.0.0.0:9222/',
      'http://[::ffff:127.0.0.1]:9222/',
      'http://2130706433:9222/',
      'http://0x7f000001:9222/',
      'ws://[::1]:9222/devtools/browser',
      'wss://127.0.0.1:9229/ws',
    ]) {
      assert.equal(isBlocked(bypassUrl), true, `回环绕过地址必须被拦截：${bypassUrl}`);
    }

    // 证书自签放行严限于字面本机回环，绝不放行 localhost.<公司域>
    let certCompanyAlias = null;
    ses.certProc({ hostname: 'localhost.corp.example' }, code => { certCompanyAlias = code; });
    assert.equal(certCompanyAlias, -3, 'localhost.<公司域> 必须走严格系统证书校验（-3）');
  });

  it('10) [复审 P1-4] 本机无外部 Edge 且 W3 未登录时，claimFreeKey 返回 needs_login 而非 no_edge，保留一键登录入口', async () => {
    const tmp = makeTmpDir();
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    route.setCenter({
      enabled: () => true,
      isPaused: () => false,
      status: () => ({ state: 'need-login', paused: false }),
      closeIdle: async () => true,
      withPage: async () => ({ ok: false, needsLogin: true, writePhaseEntered: false, error: '还没有登录 w3' }),
    });

    const res = await ascendFreeKey.claimFreeKey({
      env: { CLAUDE_HUB_DATA_DIR: tmp, AI_HUB_TEST_NO_EDGE: '1', PATH: '' },
      logger: { info() {}, warn() {} },
      budgetMs: 15000,
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'needs_login', '无外部 Edge 且 W3 未登录时必须报 needs_login 以展示登录按钮，绝不能被覆盖为 no_edge');
    assert.doesNotMatch(res.message, /先用 Edge 打开/);
  });

  it('11) [复审 P1-5] 临时内存分区固定池复用：连续与并发开关 15 次功能页最多分配 <= 3 个分区且零跨次 Cookie 残留', async () => {
    const fakeEl = makeFakeElectron();
    for (let round = 0; round < 5; round += 1) {
      const pages = await Promise.all([1, 2, 3].map(i => builtin.openBuiltinEphemeralPage({
        portalUrl: () => PORTAL_URL,
        cookies: [{ name: 'hwsso_login', value: `ROUND_${round}_${i}`, domain: '.corp.example', path: '/', secure: true, httpOnly: true }],
        electron: fakeEl,
      })));
      await Promise.all(pages.map(p => p.close()));
    }
    const pool = builtin._ephemPoolStats();
    assert.equal(pool.totalAllocated <= 3, true, `15 次临时页后总分区数应封顶 <= 3（实际 ${pool.totalAllocated}）`);

    // 再开一个空 Cookie 临时页，确认复用的槽位已彻底清空上一轮 Cookie
    const cleanPage = await builtin.openBuiltinEphemeralPage({
      portalUrl: () => PORTAL_URL,
      cookies: [],
      electron: fakeEl,
    });
    const left = await cleanPage.readCookies();
    await cleanPage.close();
    assert.equal(left.length, 0, '复用池槽位前后必须彻底清空 Cookie 与存储');
  });

  it('12) [真机回归] 未登录门户同公司域 HTTP->HTTPS 单点跳转放行，外部域名与明文 HTTP 本机网络权限严格拦截', () => {
    // 真机内网 https://w3.<公司域>/ 未登录时会经 http://w3.<公司域>/... 302 跳转至 https://login.<公司域>/
    assert.equal(builtin.allowedLoginOrigin('http://w3.corp.example/portal/sso', PORTAL_URL, false), true);
    assert.equal(builtin.allowedLoginOrigin('https://login.corp.example/login/', PORTAL_URL, false), true);
    // 外部域名无论 http/https 一律拦截
    assert.equal(builtin.allowedLoginOrigin('http://evil.outside.example/', PORTAL_URL, false), false);
    assert.equal(builtin.allowedLoginOrigin('https://evil.outside.example/', PORTAL_URL, false), false);
    // 本机回环网络访问权限（LocalNetworkAccess）严限 https 公司域，明文 http 不授予权限
    assert.equal(builtin.allowedLoginOrigin('http://login.corp.example/login/', PORTAL_URL, false, { requireHttps: true }), false);
    assert.equal(builtin.allowedLoginOrigin('https://login.corp.example/login/', PORTAL_URL, false, { requireHttps: true }), true);
  });

  it('13) [真机根因回归] 统一认证完成后回跳至明文 http://w3.<公司域>/next/indexa.html 时，不再因 https origin 不等卡满 45 秒超时', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron({
      onNavigate: async ({ win, ses, dbg, url }) => {
        if (url === PORTAL_URL) {
          // 完整复刻真机内网链路：https://w3 -> http://w3/next/index.html -> https://login/login1/ (xGate :18080) -> http://w3/next/indexa.html
          dbg.emitMsg('Network.requestWillBeSent', {
            requestId: 'xg-real-1',
            type: 'XHR',
            documentURL: 'https://login.corp.example/login1/',
            request: { url: 'https://localhost:18080/spes/auth', method: 'GET' },
          });
          dbg.emitMsg('Network.responseReceived', {
            requestId: 'xg-real-1',
            response: { url: 'https://localhost:18080/spes/auth', status: 200, fromDiskCache: false, fromServiceWorker: false },
          });
          dbg.emitMsg('Network.loadingFinished', { requestId: 'xg-real-1' });
          await ses.cookies.set({
            url: 'https://corp.example/',
            domain: '.corp.example',
            name: 'hwsso_login',
            value: 'HTTP_RETURN_BOUNCE_SSO',
            path: '/',
            secure: false,
            httpOnly: true,
          });
          // 关键差异：回跳停在 http:// 而非 https://（旧版 v5.6.400 因 originOf !== portalOrigin 白等 45s check-timeout）
          win._url = 'http://w3.corp.example/next/indexa.html';
        }
      },
    });

    const center = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      safeStorage,
      builtinElectron: fakeEl,
      pollMs: 30,
      probeXgate: async () => 'running',
      httpVerify: async ({ headers }) => {
        assert.match(String(headers.Cookie || ''), /hwsso_login=HTTP_RETURN_BOUNCE_SSO/);
        return { status: 200, headers: {}, text: JSON.stringify({ uid: 'u998877' }), setCookie: [] };
      },
    });
    cleanups.push(() => center.stop());

    const st = await center.check({ reason: 'user' });
    assert.equal(st.state, 'ok', '回跳停在 http://w3.<公司域> 时应立即通过 HTTPS 门户账号核验确认 ok');
    assert.equal(st.xgate, 'on', 'xGate 免密三态证据应正常记为 on');
    assert.equal(fs.existsSync(path.join(dataDir, 'w3-login', 'sso-cookies.enc')), true);
  });

  it('14) [400->404 升级不掉线 + 同进程免重启恢复] 老版本 edge-profile 已登录用户首次升上新版保持 ok、会议室与帖子同步就绪，故障后同进程直接恢复', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron();
    const nowMs = 1_700_000_500_000;

    // 模拟正式 5.6.400 已登录（未开免密、手输密码）的老目录结构：state.json + edge-profile/hub-signed-in.json，尚无 sso-cookies.enc
    const w3Root = path.join(dataDir, 'w3-login');
    const oldProfile = path.join(w3Root, 'edge-profile');
    fs.mkdirSync(oldProfile, { recursive: true });
    fs.writeFileSync(path.join(w3Root, 'state.json'), JSON.stringify({
      paused: false,
      logoutIncomplete: false,
      lastConfirmedAt: nowMs - 20 * 60_000,
      xgate: 'off',
      xgateAt: nowMs - 20 * 60_000,
      ssoExpiresAt: 0,
    }), 'utf8');
    fs.writeFileSync(path.join(oldProfile, 'hub-signed-in.json'), JSON.stringify({ at: nowMs - 20 * 60_000 }), 'utf8');

    // 同时给帖子分区预置一条外部合作域 Cookie，验证退出时只清同公司域单点 Cookie 而不误删合作域
    await fakeEl.session.fromPartition(builtin.FORUM_PARTITION).cookies.set({
      url: 'https://partner.other.example/',
      name: 'partner_sid',
      value: 'KEEP_ME',
      secure: true,
    });

    let legacyReadCalls = 0;
    let netBroken = false;
    const center = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      now: () => nowMs,
      safeStorage,
      builtinElectron: fakeEl,
      openExternal: async () => {},
      probeXgate: async () => 'absent',
      legacyEdgeReader: async () => {
        legacyReadCalls += 1;
        return [
          { name: 'hwsso_login', value: 'FROM_400_PROFILE', domain: '.corp.example', path: '/', secure: true, httpOnly: true, session: true, expires: -1 },
        ];
      },
      httpVerify: async ({ headers }) => {
        if (netBroken) throw Object.assign(new Error('network unreachable'), { code: 'ECONNRESET' });
        if (/hwsso_login=(FROM_400_PROFILE|RECOVERED_IN_PLACE)/.test(String(headers.Cookie || ''))) {
          return { status: 200, headers: {}, text: JSON.stringify({ uid: 'u400' }), setCookie: [] };
        }
        return { status: 401, headers: {}, text: '', setCookie: [] };
      },
      browserLogin: async () => (netBroken
        ? { ok: false, reason: 'timeout' }
        : { ok: true, outcome: 'ok', cookies: [{ name: 'hwsso_login', value: 'RECOVERED_IN_PLACE', domain: '.corp.example', path: '/', secure: true, httpOnly: true }] }),
    });
    cleanups.push(() => center.stop());
    route.setCenter(center);

    // 1. start() 升级首启：胶囊立即保持 ok 不掉线，且无外部 Edge 时考勤/帖子 edgeReady() 仍返回 ok；验证完成前不乐观预写会议室同步文件
    const started = center.start();
    assert.equal(started.state, 'ok', '400 已登录老用户升上新版首启必须直接保持 ok，不掉线');
    const attEdge = require('../main/company-attendance-edge');
    assert.equal(attEdge.edgeReady({ CLAUDE_HUB_DATA_DIR: dataDir, AI_HUB_TEST_NO_EDGE: '1' }).ok, true);

    // 2. 下游首次调用 withPage 自动等待一次性迁移完成并拿到老会话 Cookie，同时会议室共享标记和帖子分区就绪
    let pageSawCookie = false;
    await center.withPage({ feature: 'attendance' }, async () => {
      pageSawCookie = /hwsso_login=FROM_400_PROFILE/.test(center.peekSsoCookiesForHost('w3.corp.example'));
      return { ok: true };
    });
    assert.equal(legacyReadCalls, 1, '老目录平滑迁移只应执行一次');
    assert.equal(pageSawCookie, true);
    assert.equal(center.roomSharedReady(), true, '迁移验证通过后会议室共享标记应立即就绪');
    assert.equal(center.status().lastConfirmedAt, nowMs, '迁移验证通过后应刷新 lastConfirmedAt');
    const forumCookies = await fakeEl.session.fromPartition(builtin.FORUM_PARTITION).cookies.get();
    assert.equal(forumCookies.some(c => c.name === 'hwsso_login' && c.value === 'FROM_400_PROFILE'), true, '帖子分区应同步种入单点 Cookie');

    // 3. 模拟同进程内登录失败（退出后网络故障导致手动登录失败落 need-login），网络恢复后不重启 Hub 直接同进程重试立即恢复 ok
    await center.logout();
    const forumAfterLogout = await fakeEl.session.fromPartition(builtin.FORUM_PARTITION).cookies.get();
    assert.equal(forumAfterLogout.some(c => c.name === 'hwsso_login'), false, '退出应清掉帖子分区的同公司域单点 Cookie');
    assert.equal(forumAfterLogout.some(c => c.name === 'partner_sid'), true, '退出不应误删帖子分区的外部合作站点 Cookie');

    netBroken = true;
    await center.manualLogin();
    const failedLogin = await center._loginPromise();
    assert.notEqual(failedLogin.state, 'ok', '故障期间登录应如实失败');

    netBroken = false;
    await center.manualLogin();
    const recovered = await center._loginPromise();
    assert.equal(recovered.state, 'ok', '不重启 Hub、同一进程内重试应直接恢复 ok');
  });

  it('15) 内置 W3 窗口登记退出豁免、拦截 beforeunload 并在全关后销毁隐藏 BaseWindow 宿主（防阻塞 Hub 退出）', async () => {
    const builtin = require('../main/w3-builtin-browser');
    const fakeEl = makeFakeElectron();
    let ownerDestroyed = 0;
    class FakeBaseWindow {
      constructor() { this._destroyed = false; this._handlers = new Map(); }
      on(ev, fn) { this._handlers.set(ev, fn); }
      isDestroyed() { return this._destroyed; }
      destroy() { this._destroyed = true; ownerDestroyed += 1; this._handlers.get('closed')?.(); }
    }
    fakeEl.BaseWindow = FakeBaseWindow;

    const b = await builtin.launchBuiltinW3Browser({
      visible: false,
      portalUrl: () => 'https://w3.corp.example/',
      electron: fakeEl,
    });
    assert.equal(builtin.getBuiltinWindows().length, 1, '活动内置窗口应登记进退出豁免集合');
    const win = builtin.getBuiltinWindows()[0];

    let preventedDefault = false;
    win.webContents.emit('will-prevent-unload', { preventDefault() { preventedDefault = true; } });
    assert.equal(preventedDefault, true, '门户 beforeunload 必须被 preventDefault 放行，不得拦住关窗');

    await b.close();
    assert.equal(builtin.getBuiltinWindows().length, 0, '关闭后活动窗口集合应清空');
    assert.equal(ownerDestroyed >= 1, true, '最后一个内置窗口关闭后必须同步销毁隐藏 BaseWindow 宿主，防阻塞 app.quit()');
  });

  it('16) [迁移失败回落] 老版本 edge-profile 迁移失败或凭据失效时当没登录处理，撤掉会议室同步标记，完整保留老目录可换回旧版', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron();
    const nowMs = 1_700_000_500_000;

    const w3Root = path.join(dataDir, 'w3-login');
    const oldProfile = path.join(w3Root, 'edge-profile');
    fs.mkdirSync(oldProfile, { recursive: true });
    fs.writeFileSync(path.join(w3Root, 'state.json'), JSON.stringify({
      paused: false,
      logoutIncomplete: false,
      lastConfirmedAt: nowMs - 20 * 60_000,
      xgate: 'off',
      xgateAt: nowMs - 20 * 60_000,
      ssoExpiresAt: 0,
    }), 'utf8');
    const oldMarker = path.join(oldProfile, 'hub-signed-in.json');
    fs.writeFileSync(oldMarker, JSON.stringify({ at: nowMs - 20 * 60_000 }), 'utf8');

    const center = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      now: () => nowMs,
      safeStorage,
      builtinElectron: fakeEl,
      openExternal: async () => {},
      probeXgate: async () => 'absent',
      legacyEdgeReader: async ({ profileDir }) => {
        assert.equal(profileDir, oldProfile, '只读迁移必须严限于 Hub 自己的 w3-login/edge-profile，绝不碰用户日常 Edge 目录');
        return [
          { name: 'hwsso_login', value: 'EXPIRED_400_TOKEN', domain: '.corp.example', path: '/', secure: true, httpOnly: true },
        ];
      },
      httpVerify: async () => ({ status: 401, headers: {}, text: '', setCookie: [] }),
    });
    cleanups.push(() => center.stop());

    center.start();
    // 等后台迁移失败收尾
    for (let i = 0; i < 40 && center.status().state === 'ok'; i += 1) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(center.status().state, 'need-login', '迁移验证未通过时必须回落为未登录（need-login），不得挂着假 ok');
    assert.equal(center.status().reason, 'expired', '迁移失败回落应带 expired 原因，避免胶囊退成未登录灰态');
    assert.equal(center.status().ssoExpiresAt, 0, '迁移失败回落必须清零旧 ssoExpiresAt');
    assert.equal(center.roomSharedReady(), false, '迁移失败时必须撤掉预写的会议室同步标记');
    assert.equal(fs.existsSync(oldMarker), true, '老目录 w3-login/edge-profile 必须完整保留，随时可换回旧版');
    assert.equal(fs.existsSync(path.join(w3Root, 'sso-cookies.enc')), false, '迁移失败不得落盘加密 Cookie 罐');
    const pageRes = await center.withPage({ feature: 'attendance' }, async () => ({ ok: true }));
    assert.equal(pageRes.needsLogin, true, '迁移失败后下游 withPage 应立即短路返回 needsLogin');
  });

  it('17) [审查 P0-1/P0-2 回归] 后台迁移未完成时用户主动登录新账号，旧迁移滞后返回/401 绝不得清空或覆盖新凭据', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron();
    const nowMs = 1_700_000_500_000;

    const w3Root = path.join(dataDir, 'w3-login');
    const oldProfile = path.join(w3Root, 'edge-profile');
    fs.mkdirSync(oldProfile, { recursive: true });
    fs.writeFileSync(path.join(w3Root, 'state.json'), JSON.stringify({
      paused: false, logoutIncomplete: false, lastConfirmedAt: nowMs - 60_000, xgate: 'off', xgateAt: nowMs - 60_000, ssoExpiresAt: 0,
    }), 'utf8');
    fs.writeFileSync(path.join(oldProfile, 'hub-signed-in.json'), JSON.stringify({ at: nowMs - 60_000 }), 'utf8');

    let releaseOldRead;
    const oldReadGate = new Promise(r => { releaseOldRead = r; });
    const center = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      now: () => nowMs,
      safeStorage,
      builtinElectron: fakeEl,
      openExternal: async () => {},
      probeXgate: async () => 'absent',
      legacyEdgeReader: async () => {
        await oldReadGate;
        return [{ name: 'hwsso_login', value: 'STALE_OLD_USER', domain: '.corp.example', path: '/', secure: true, httpOnly: true }];
      },
      httpVerify: async ({ headers }) => {
        if (/NEW_ACTIVE_USER/.test(String(headers.Cookie || ''))) return { status: 200, headers: {}, text: JSON.stringify({ uid: 'new_u' }), setCookie: [] };
        return { status: 401, headers: {}, text: '', setCookie: [] };
      },
      browserLogin: async () => ({
        ok: true,
        outcome: 'ok',
        cookies: [{ name: 'hwsso_login', value: 'NEW_ACTIVE_USER', domain: '.corp.example', path: '/', secure: true, httpOnly: true }],
      }),
    });
    cleanups.push(() => center.stop());

    center.start();
    // 迁移尚未完成时，不应提前把未验证老 Cookie 写入全局 cookieJar
    assert.equal(center.peekSsoCookiesForHost('w3.corp.example'), '');

    // 用户立刻发起新登录并成功
    await center.manualLogin();
    const loginRes = await center._loginPromise();
    assert.equal(loginRes.state, 'ok');
    assert.match(center.peekSsoCookiesForHost('w3.corp.example'), /NEW_ACTIVE_USER/);

    // 此时放行滞后的旧迁移读数：绝不能清空或覆盖刚登录的新账号凭据
    releaseOldRead();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(center.status().state, 'ok');
    assert.match(center.peekSsoCookiesForHost('w3.corp.example'), /NEW_ACTIVE_USER/);
    assert.equal(fs.existsSync(path.join(w3Root, 'sso-cookies.enc')), true);
  });

  it('18) [审查 P1-2/P1-3 回归] 迁移未完成时关机 stop() 不残留未验证 room-profile-synced.json 且保留老目录可换回旧版', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron();
    const nowMs = 1_700_000_500_000;

    const w3Root = path.join(dataDir, 'w3-login');
    const oldProfile = path.join(w3Root, 'edge-profile');
    fs.mkdirSync(oldProfile, { recursive: true });
    fs.writeFileSync(path.join(w3Root, 'state.json'), JSON.stringify({
      paused: false, logoutIncomplete: false, lastConfirmedAt: nowMs - 60_000, xgate: 'off', xgateAt: nowMs - 60_000, ssoExpiresAt: 0,
    }), 'utf8');
    fs.writeFileSync(path.join(oldProfile, 'hub-signed-in.json'), JSON.stringify({ at: nowMs - 60_000 }), 'utf8');

    const center = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      now: () => nowMs,
      safeStorage,
      builtinElectron: fakeEl,
      openExternal: async () => {},
      probeXgate: async () => 'absent',
      legacyEdgeReader: async ({ signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })), { once: true });
      }),
    });

    center.start();
    await center.stop();
    assert.equal(fs.existsSync(path.join(w3Root, 'room-profile-synced.json')), false, '迁移未验证通过就关机，绝不残留未验证的会议室同步标记');
    assert.equal(fs.existsSync(path.join(w3Root, 'legacy-profile-migrated.json')), false, '关机中断迁移不写永久跳过标记，下次启动可重试');
    assert.equal(fs.existsSync(path.join(oldProfile, 'hub-signed-in.json')), true, '老目录完整保留');
  });

  it('19) [方案 A2] 内置架构默认开启默认浏览器同父域回调：打包版 login() 跳过无效内置 xgate 步直走浏览器回调，失败时自动回落内置登录小窗', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron();
    let cbCalls = 0;
    let shouldFallback = false;

    const center = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      safeStorage,
      builtinElectron: fakeEl,
      packagedNonElectron: true,
      openExternal: async () => {},
      probeXgate: async () => 'running',
      httpVerify: async () => ({ status: 401, headers: {}, text: '', setCookie: [] }),
      browserLogin: async opts => {
        cbCalls += 1;
        assert.equal(opts.userInitiated, true);
        if (shouldFallback) return { ok: false, outcome: 'error', reason: 'cb-dns', fallback: true };
        return {
          ok: true,
          outcome: 'ok',
          cookies: [{ name: 'hwsso_login', value: 'A2_BROWSER_SSO', domain: '.corp.example', path: '/', secure: false, httpOnly: true }],
        };
      },
    });
    cleanups.push(() => center.stop());

    assert.equal(center.status().browserLogin, true, '方案 A2 下默认浏览器回调必须默认开启');

    // 1. 新手/胶囊登录直走默认浏览器回调，不拉起任何内置隐藏窗口
    center.login({ source: 'onboarding' });
    const st1 = await center._loginPromise();
    assert.equal(st1.state, 'ok');
    assert.equal(cbCalls, 1);
    assert.equal(fakeEl.stats().createdWindows, 0, 'A2 浏览器回调成功时不得起任何内置窗口');
    assert.match(center.peekSsoCookiesForHost('w3.corp.example'), /A2_BROWSER_SSO/);

    // 2. 退出后再登录，模拟 DNS 不通（fallback:true）自动回落内置登录小窗
    await center.logout();
    shouldFallback = true;
    center.login({ source: 'pill' });
    for (let i = 0; i < 40 && fakeEl.stats().createdWindows === 0; i += 1) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(cbCalls, 2);
    assert.equal(fakeEl.stats().createdWindows >= 1, true, '浏览器回调走不通时必须自动回落软件内登录窗口');
    center.cancel();
    await center._loginPromise();
  });

  it('20) [方案 A2] 打包版 check() 纯 HTTP 无有效凭据时秒落 need-login：不后台弹默认浏览器、不白等内置窗口、不误判 xgate=off', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron();
    let cbCalls = 0;

    const center = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      safeStorage,
      builtinElectron: fakeEl,
      packagedNonElectron: true,
      openExternal: async () => {},
      probeXgate: async () => 'running',
      httpVerify: async () => ({ status: 401, headers: {}, text: '', setCookie: [] }),
      browserLogin: async () => { cbCalls += 1; return { ok: false, outcome: 'error', reason: 'cb-not-user', fallback: false }; },
    });
    cleanups.push(() => center.stop());

    const st = await center.check({ reason: 'user' });
    assert.equal(st.state, 'need-login');
    assert.equal(st.reason, 'not-logged-in');
    assert.equal(st.xgate, 'unknown', '打包版快速落 need-login 不得将本机正常免密误判为 xgate=off');
    assert.equal(cbCalls, 0, 'check() 绝不得在后台自动弹出默认浏览器');
    assert.equal(fakeEl.stats().createdWindows, 0, '打包版 check() 不得拉起注定被 SPES5 拒绝的内置窗口');
  });

  it('21) [方案 A2] 已有有效加密罐时点击 login() 先走纯 HTTP 秒过，不重复弹出默认浏览器', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron();
    let cbCalls = 0;

    const center = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      safeStorage,
      builtinElectron: fakeEl,
      packagedNonElectron: true,
      openExternal: async () => {},
      probeXgate: async () => 'running',
      httpVerify: async ({ headers }) => {
        if (/VALID_JAR_TOKEN/.test(String(headers.Cookie || ''))) return { status: 200, headers: {}, text: JSON.stringify({ uid: 'u_jar' }), setCookie: [] };
        return { status: 401, headers: {}, text: '', setCookie: [] };
      },
      browserLogin: async () => {
        cbCalls += 1;
        return { ok: true, outcome: 'ok', cookies: [{ name: 'hwsso_login', value: 'VALID_JAR_TOKEN', domain: '.corp.example', path: '/', secure: false, httpOnly: true }] };
      },
    });
    cleanups.push(() => center.stop());

    center.login({ source: 'pill' });
    assert.equal((await center._loginPromise()).state, 'ok');
    assert.equal(cbCalls, 1);

    // 再次触发 login()：纯 HTTP 快路直接命中有效加密罐，无需再弹默认浏览器
    center.login({ source: 'pill' });
    assert.equal((await center._loginPromise()).state, 'ok');
    assert.equal(cbCalls, 1, '已有有效加密罐时不应重复弹出默认浏览器');
  });

  it('22) [方案 A2 体验死红线] 防重入 + 默认浏览器最多自动弹 2 次：并发点击合并为 1 次，连续 2 次失败后第 3 次严禁再弹默认浏览器', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron();
    let cbCalls = 0;
    let releaseFirst;
    const firstGate = new Promise(r => { releaseFirst = r; });

    const center = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      safeStorage,
      builtinElectron: fakeEl,
      packagedNonElectron: true,
      openExternal: async () => {},
      probeXgate: async () => 'running',
      httpVerify: async () => ({ status: 401, headers: {}, text: '', setCookie: [] }),
      browserLogin: async () => {
        cbCalls += 1;
        if (cbCalls === 1) await firstGate;
        return { ok: false, outcome: 'need-login', reason: 'browser-cancelled', fallback: false };
      },
    });
    cleanups.push(() => center.stop());

    // 1. 并发连点 3 次 login() 必须合并防重入，只弹 1 次默认浏览器
    center.login({ source: 'pill' });
    center.login({ source: 'pill' });
    center.login({ source: 'feature' });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(cbCalls, 1, '并发点击必须防重入，只弹 1 次默认浏览器');
    releaseFirst();
    await center._loginPromise();

    // 2. 第 2 次失败
    center.login({ source: 'pill' });
    await center._loginPromise();
    assert.equal(cbCalls, 2);
    assert.equal(center.status().browserAutoOpenCapped, true, '2 次失败后必须触发自动弹窗次数死闸门');

    // 3. 第 3 次自动入口调用：严禁再弹默认浏览器，直接回落软件内安全登录窗口
    center.login({ source: 'pill' });
    for (let i = 0; i < 40 && fakeEl.stats().createdWindows === 0; i += 1) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(cbCalls, 2, '超限后第 3 次严禁再弹默认浏览器');
    assert.equal(fakeEl.stats().createdWindows >= 1, true, '超限后应改由软件内窗口等用户主动操作');
    center.cancel();
    await center._loginPromise();
  });

  it('23) [审查中危-1 R1 回归] 打包版后台 check() 碰单次网络故障必须保持 ok 不假掉线，用户手动检查报 network 而非 need-login', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron();
    let netBlip = false;

    const center = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      safeStorage,
      builtinElectron: fakeEl,
      packagedNonElectron: true,
      openExternal: async () => {},
      probeXgate: async () => 'running',
      httpVerify: async ({ headers }) => {
        if (netBlip) throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
        if (/R1_ACTIVE_SSO/.test(String(headers.Cookie || ''))) return { status: 200, headers: {}, text: JSON.stringify({ uid: 'u_r1' }), setCookie: [] };
        return { status: 401, headers: {}, text: '', setCookie: [] };
      },
      browserLogin: async () => ({
        ok: true,
        outcome: 'ok',
        cookies: [{ name: 'hwsso_login', value: 'R1_ACTIVE_SSO', domain: '.corp.example', path: '/', secure: false, httpOnly: true }],
      }),
    });
    cleanups.push(() => center.stop());

    center.login({ source: 'pill' });
    assert.equal((await center._loginPromise()).state, 'ok');

    // 单次网络抖动：后台静默 check 必须保持 ok，不假掉线
    netBlip = true;
    const stSilent = await center.check({ reason: 'silent' });
    assert.equal(stSilent.state, 'ok', `后台单次网络故障不应把已登录用户判掉线（实际 ${stSilent.state}/${stSilent.reason}）`);

    // 用户主动点「检查」：应如实报网络错误并给重试，不得落 need-login
    const stUser = await center.check({ reason: 'user' });
    assert.equal(stUser.state, 'error', `用户检查遇网络故障应报 error 而非 ${stUser.state}`);
    assert.equal(stUser.reason, 'network');
    assert.equal(stUser.retryAction, 'check');
  });

  it('24) [审查中危-2 R2 回归] manualLogin() 连点合并防重开标签，且受 2 次默认浏览器上限约束，达上限后切软件内登录窗口', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron();
    let cbCalls = 0;
    let releaseWait = null;

    const center = createW3LoginCenter({
      dataDir,
      portalUrl: () => PORTAL_URL,
      safeStorage,
      builtinElectron: fakeEl,
      packagedNonElectron: true,
      openExternal: async () => {},
      probeXgate: async () => 'running',
      httpVerify: async () => ({ status: 401, headers: {}, text: '', setCookie: [] }),
      browserLogin: async ({ signal }) => {
        cbCalls += 1;
        if (cbCalls === 1) {
          await new Promise(resolve => {
            releaseWait = resolve;
            signal?.addEventListener?.('abort', resolve, { once: true });
          });
        }
        return { ok: false, outcome: 'need-login', reason: 'browser-cancelled', fallback: false };
      },
    });
    cleanups.push(() => center.stop());

    // 1. 修法 B：正在 browser-waiting 等回调时连点 manualLogin，不接管、不关端口、不重开新标签
    const p1 = center.manualLogin();
    for (let i = 0; i < 40 && cbCalls < 1; i += 1) await new Promise(r => setTimeout(r, 10));
    await center.manualLogin();
    await center.manualLogin();
    assert.equal(cbCalls, 1, 'browser-waiting 期间连点 manualLogin 必须合并等待，不得重开默认浏览器标签');
    releaseWait?.();
    await p1;
    await center._loginPromise();

    // 2. 修法 A：第 2 次 manualLogin 失败后触发 2 次死红线，第 3、4 次 manualLogin 严禁再开默认浏览器，改走软件内登录窗口
    await center.manualLogin();
    await center._loginPromise();
    assert.equal(cbCalls, 2);
    assert.equal(center.status().browserAutoOpenCapped, true);
    assert.equal(center.status().browserPrimary, false);

    await center.manualLogin();
    for (let i = 0; i < 40 && fakeEl.stats().createdWindows === 0; i += 1) await new Promise(r => setTimeout(r, 15));
    assert.equal(cbCalls, 2, 'manualLogin 达 2 次上限后严禁第 3 次打开默认浏览器');
    assert.equal(fakeEl.stats().createdWindows >= 1, true, 'manualLogin 达上限后必须自动切到软件内安全登录窗口');
    center.cancel();
    await center._loginPromise();
  });
});
