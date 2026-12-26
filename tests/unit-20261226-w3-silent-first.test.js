'use strict';
// 2026-12-26 W3 登录「先无感登录，无感不了再手动登录」三层接力与跨工具审查 9 项返工全覆盖单测：
// 严格遵守隔离测试零真实凭据铁律：统一工厂强制禁用 CodeAgent 凭据复用与外部默认浏览器注册表探测。
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createW3LoginCenter } = require('../main/w3-login-center');
const {
  runHeadlessSilentLogin,
  pickSilentBrowsers,
  buildSafeProxyConfig,
  cleanupHeadlessAttempt,
} = require('../main/w3-headless-callback');
const { startLocalCallbackLogin, isActive } = require('../core/w3-login/local-callback');
const builtin = require('../main/w3-builtin-browser');

const PORTAL_URL = 'https://w3.corp.example/';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hub-w3-silent-first-'));
}

function makeFakeSafeStorage() {
  const prefix = Buffer.from('DPAPI_ENC_V1:', 'utf8');
  return {
    isEncryptionAvailable: () => true,
    encryptString: plain => Buffer.concat([prefix, Buffer.from(String(plain), 'utf8')]),
    decryptString: buf => {
      const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      return b.subarray(prefix.length).toString('utf8');
    },
  };
}

function makeFakeElectron() {
  const partitions = new Map();
  let createdWindows = 0;

  function makeSession(name) {
    if (partitions.has(name)) return partitions.get(name);
    const jar = new Map();
    const ses = {
      name,
      setPermissionRequestHandler() {},
      setPermissionCheckHandler() {},
      setCertificateVerifyProc() {},
      webRequest: { onBeforeRequest() {} },
      cookies: {
        async set(d) {
          const dom = d.domain || new URL(d.url).hostname;
          jar.set(`${dom}|${d.path || '/'}|${d.name}`, {
            name: d.name,
            value: d.value,
            domain: dom,
            hostOnly: !d.domain,
            path: d.path || '/',
            secure: !!d.secure,
            httpOnly: !!d.httpOnly,
            session: !d.expirationDate,
            expirationDate: d.expirationDate,
          });
        },
        async get() { return [...jar.values()]; },
        async remove(_url, name2) {
          for (const [k, v] of [...jar.entries()]) {
            if (v.name === name2) jar.delete(k);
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
      this._destroyed = false;
      this._ses = makeSession(opts.webPreferences?.partition || 'default');
      this.webContents = {
        debugger: {
          isAttached: () => false,
          attach() {},
          detach() {},
          on() {},
          removeListener() {},
          sendCommand: async () => ({}),
        },
        setAudioMuted() {},
        setWindowOpenHandler() {},
        on() {},
        getURL: () => '',
      };
    }
    async loadURL() {}
    show() {}
    focus() {}
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this.emit('closed'); }
  }

  return {
    BrowserWindow: FakeBrowserWindow,
    BaseWindow: FakeBaseWindow,
    session: { fromPartition: name => makeSession(name) },
    stats: () => ({ createdWindows, partitions }),
  };
}

// 统一隔离工厂（P0-3）：强制禁用真实 CodeAgent 凭据复用与默认浏览器注册表探测，严守零真实凭据铁律。
function createIsolatedCenter(opts = {}) {
  const { env: extraEnv, ...rest } = opts;
  return createW3LoginCenter({
    portalUrl: () => PORTAL_URL,
    safeStorage: makeFakeSafeStorage(),
    builtinElectron: makeFakeElectron(),
    packagedNonElectron: true,
    openExternal: async () => {},
    probeXgate: async () => 'running',
    httpVerify: async () => ({ status: 401, headers: {}, text: '', setCookie: [] }),
    logger: { info() {}, warn() {}, error() {} },
    testHooks: true,
    codeAgentAuth: async () => '',
    detectDefaultBrowser: async () => '',
    env: { AI_HUB_W3_CODEAGENT_SSO: '0', CLAUDE_HUB_DATA_DIR: opts.dataDir || '', ...(extraEnv || {}) },
    ...rest,
  });
}

async function waitUntil(pred, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise(r => setTimeout(r, 15));
  }
  return pred();
}

describe('2026-12-26 W3 三层接力（无感优先 + 老版迁移修复 + 手动兜底 + 审查返工回归）', () => {
  const cleanups = [];
  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop();
      try { await fn(); } catch { /* 忽略 */ }
    }
  });

  it('1) 打包版冷启动无票：start() 自动触发第 2 层无头无感登录变绿 ok 并加密落盘；重启后第 1 层 0 浏览器续登；绝不读外部真实凭据', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const safeStorage = makeFakeSafeStorage();
    const fakeEl = makeFakeElectron();
    let silentCalls = 0;
    let manualBrowserCalls = 0;
    let outsideCredRead = false;

    const origRead = fs.readFileSync;
    fs.readFileSync = function guardedRead(p, ...args) {
      const s = String(p || '');
      if (s.endsWith('.credentials.json') && !path.resolve(s).startsWith(path.resolve(dataDir))) {
        outsideCredRead = true;
      }
      return origRead.call(this, p, ...args);
    };
    cleanups.push(() => { fs.readFileSync = origRead; });

    const first = createIsolatedCenter({
      dataDir,
      safeStorage,
      builtinElectron: fakeEl,
      openExternal: async () => { manualBrowserCalls += 1; },
      httpVerify: async ({ headers }) => {
        if (/SILENT_SSO_OK/.test(String(headers.Cookie || ''))) {
          return { status: 200, headers: {}, text: JSON.stringify({ uid: 'u_silent' }), setCookie: [] };
        }
        return { status: 401, headers: {}, text: '', setCookie: [] };
      },
      headlessSilentLogin: async ({ domain }) => {
        silentCalls += 1;
        assert.equal(domain, 'corp.example');
        return {
          ok: true,
          outcome: 'ok',
          browser: 'edge',
          ms: 120,
          cookies: [
            { name: 'hwsso_login', value: 'SILENT_SSO_OK', domain: '.corp.example', path: '/', secure: false, httpOnly: true, session: true, expires: -1 },
            { name: 'hwssot3', value: 'SILENT_T3', domain: '.corp.example', path: '/', secure: false, httpOnly: true, session: true, expires: -1 },
          ],
        };
      },
    });
    cleanups.push(() => first.stop());

    first.start();
    const becameOk = await waitUntil(() => first.status().state === 'ok');
    assert.equal(becameOk, true, '打包版冷启动无票应自动经第 2 层无感登录变绿 ok');
    assert.equal(outsideCredRead, false, '隔离单测严禁读取测试目录外的真实 .credentials.json');
    assert.equal(silentCalls, 1);
    assert.equal(manualBrowserCalls, 0, '无感登录成功全程绝不得弹出默认浏览器');
    assert.equal(fakeEl.stats().createdWindows, 0, '无感登录成功全程 0 内置窗口');
    assert.equal(first.status().xgate, 'on', '空白无头免密通过应记录 xgate=on');
    assert.equal(fs.existsSync(path.join(dataDir, 'w3-login', 'sso-cookies.enc')), true);
    const persistCookies = await fakeEl.session.fromPartition(builtin.PERSIST_PARTITION).cookies.get();
    assert.equal(persistCookies.some(c => c.name === 'hwsso_login' && c.value === 'SILENT_SSO_OK'), true);
    await first.stop();

    const second = createIsolatedCenter({
      dataDir,
      safeStorage,
      builtinElectron: fakeEl,
      openExternal: async () => { manualBrowserCalls += 1; },
      httpVerify: async ({ headers }) => {
        assert.match(String(headers.Cookie || ''), /SILENT_SSO_OK/);
        return { status: 200, headers: {}, text: JSON.stringify({ uid: 'u_silent' }), setCookie: [] };
      },
      headlessSilentLogin: async () => {
        silentCalls += 1;
        throw new Error('重启已有有效加密罐时不应再起无头浏览器');
      },
    });
    cleanups.push(() => second.stop());

    second.start();
    assert.equal(second.status().state, 'ok', '重启后第 1 层应直接恢复 ok');
    const checked = await second.check({ reason: 'user' });
    assert.equal(checked.state, 'ok');
    assert.equal(silentCalls, 1, '第 1 层纯 HTTP 命中后不得再拉起第 2 层无头浏览器');
  });

  it('2) 无 Edge 切 Chrome + 无任何浏览器时静默落第 3 层手动登录，不弹错框且清理干净', async () => {
    const pickedChrome = pickSilentBrowsers({}, {
      findEdgeFn: () => '',
      findChromeFn: () => 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      hasCompatFn: () => false,
    });
    assert.deepEqual(pickedChrome.candidates.map(x => x.kind), ['chrome']);

    const pickedBypassCompat = pickSilentBrowsers({}, {
      findEdgeFn: () => 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      findChromeFn: () => 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      hasCompatFn: exe => exe.includes('msedge.exe'),
    });
    assert.deepEqual(pickedBypassCompat.candidates.map(x => x.kind), ['chrome']);

    const noBrowserRes = await runHeadlessSilentLogin({
      domain: 'corp.example',
      findEdgeFn: () => '',
      findChromeFn: () => '',
      lookup: async () => [{ address: '127.0.0.1' }],
    });
    assert.equal(noBrowserRes.ok, false);
    assert.equal(noBrowserRes.reason, 'no-browser');

    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const center = createIsolatedCenter({
      dataDir,
      headlessSilentLogin: async () => ({ ok: false, outcome: 'need-login', reason: 'no-browser', ms: 5 }),
      browserLogin: async () => ({
        ok: true,
        outcome: 'ok',
        cookies: [{ name: 'hwsso_login', value: 'MANUAL_FALLBACK_SSO', domain: '.corp.example', path: '/', secure: false, httpOnly: true }],
      }),
    });
    cleanups.push(() => center.stop());

    const st = await center.check({ reason: 'silent' });
    assert.equal(st.state, 'need-login', '无浏览器时应静默落 need-login 而非弹 error');
    await center.manualLogin();
    const manualSt = await center._loginPromise();
    assert.equal(manualSt.state, 'ok', '无感失败后用户手动登录兜底必须正常成功');
  });

  it('3) 无头回调硬超时立刻清理进程与临时目录并进冷却期（后台不反复拉起，用户手动点检查可破冷却重试）', async () => {
    let capturedDir = '';
    const reclaimedIds = [];
    const fakeLife = {
      register: opts => `edge-fake-${opts.pid}`,
      reclaimAsync: async id => {
        reclaimedIds.push(id);
        return true;
      },
      unregister: () => { throw new Error('使用 reclaimAsync 时不得抢先调 unregister'); },
    };
    const timeoutRes = await runHeadlessSilentLogin({
      domain: 'corp.example',
      timeoutMs: 320,
      lifecycle: fakeLife,
      findEdgeFn: () => 'C:\\fake\\msedge.exe',
      findChromeFn: () => '',
      hasCompatFn: () => false,
      lookup: async () => [{ address: '127.0.0.1' }],
      findByDirFn: async () => [],
      spawnFn: (_exe, args) => {
        const dirArg = args.find(a => a.startsWith('--user-data-dir='));
        capturedDir = dirArg ? dirArg.slice('--user-data-dir='.length) : '';
        assert.equal(args.includes('--headless=new'), true);
        assert.equal(args.some(a => a.includes('remote-debugging')), false, '严禁启用 CDP 调试端口或管道');
        const ee = new EventEmitter();
        ee.pid = 424242;
        ee.exitCode = null;
        return ee;
      },
      startCallbackFn: async opts => {
        await opts.openHeadless('http://localhost.corp.example:45678/w3-login/0123456789abcdef0123456789abcdef');
        await new Promise(resolve => {
          opts.signal?.addEventListener('abort', resolve, { once: true });
        });
        return { ok: false, outcome: 'need-login', reason: 'timeout', ms: 320 };
      },
    });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.reason, 'timeout');
    assert.equal(Boolean(capturedDir), true);
    await waitUntil(() => reclaimedIds.length === 1 && !fs.existsSync(capturedDir), 1500);
    assert.deepEqual(reclaimedIds, ['edge-fake-424242'], '超时必须经 child-lifecycle.reclaimAsync 回收');
    assert.equal(fs.existsSync(capturedDir), false, '超时退出后临时 --user-data-dir 必须被彻底清理');

    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    let clock = 1_700_000_000_000;
    let calls = 0;
    let succeedNow = false;
    const center = createIsolatedCenter({
      dataDir,
      now: () => clock,
      silentHeadlessCooldownMs: 5 * 60_000,
      headlessSilentLogin: async () => {
        calls += 1;
        if (!succeedNow) return { ok: false, outcome: 'need-login', reason: 'timeout', ms: 10000 };
        return {
          ok: true,
          outcome: 'ok',
          browser: 'edge',
          ms: 800,
          cookies: [{ name: 'hwsso_login', value: 'RETRY_OK', domain: '.corp.example', path: '/', secure: false, httpOnly: true }],
        };
      },
    });
    cleanups.push(() => center.stop());

    const r1 = await center.check({ reason: 'silent' });
    assert.equal(r1.state, 'need-login');
    assert.equal(calls, 1);

    clock += 2 * 60_000;
    const r2 = await center.check({ reason: 'silent' });
    assert.equal(r2.state, 'need-login');
    assert.equal(calls, 1, '失败冷却期内后台不得反复起无头浏览器');

    succeedNow = true;
    const r3 = await center.check({ reason: 'user' });
    assert.equal(r3.state, 'ok');
    assert.equal(calls, 2, '用户主动点击检查应允许打破冷却重试');
  });

  it('4) 用户主动退出登录后绝不自动复登；在途无感免密遇到 logout 立即中止且滞后 Cookie 不回写', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    let calls = 0;
    let releaseInFlight;
    let abortedObserved = false;

    const center = createIsolatedCenter({
      dataDir,
      headlessSilentLogin: async ({ signal }) => {
        calls += 1;
        if (calls === 1) {
          signal?.addEventListener('abort', () => { abortedObserved = true; }, { once: true });
          await new Promise(r => { releaseInFlight = r; });
          return {
            ok: true,
            outcome: 'ok',
            cookies: [{ name: 'hwsso_login', value: 'STALE_AFTER_LOGOUT', domain: '.corp.example', path: '/', secure: false, httpOnly: true }],
          };
        }
        return {
          ok: true,
          outcome: 'ok',
          cookies: [{ name: 'hwsso_login', value: 'MUST_NOT_RELOGIN', domain: '.corp.example', path: '/', secure: false, httpOnly: true }],
        };
      },
    });
    cleanups.push(() => center.stop());

    const checkP = center.check({ reason: 'silent' });
    await waitUntil(() => calls === 1);
    const logoutP = center.logout();
    assert.equal(abortedObserved, true, 'logout 必须立即中止在途无感回调');
    releaseInFlight();
    await Promise.all([checkP, logoutP]);

    assert.equal(center.status().paused, true);
    assert.equal(center.status().state, 'need-login');
    assert.equal(center.status().reason, 'signed-out');
    assert.equal(center.peekSsoCookiesForHost('w3.corp.example'), '', '登出后滞后返回的 Cookie 严禁写入');
    assert.equal(fs.existsSync(path.join(dataDir, 'w3-login', 'sso-cookies.enc')), false);

    center.start();
    await center.ensureFresh({ reason: 'w3' });
    await center.check({ reason: 'silent' });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(calls, 1, '用户主动退出后严禁再次触发无感自动登录');
  });

  it('5) [黄区 403->405 隔夜跳过根因回归] lastConfirmedAt 超过 4.5 小时（13h）仍触发一次性老版迁移：有效则直登 ok，401 则无缝接力第 2 层无感变绿', async () => {
    const nowMs = 1_798_247_325_909;
    const staleConfirmedAt = nowMs - 13 * 3600 * 1000;

    const dirA = makeTmpDir();
    cleanups.push(() => fs.rmSync(dirA, { recursive: true, force: true }));
    const oldProfA = path.join(dirA, 'w3-login', 'edge-profile');
    fs.mkdirSync(oldProfA, { recursive: true });
    fs.writeFileSync(path.join(dirA, 'w3-login', 'state.json'), JSON.stringify({
      paused: false, logoutIncomplete: false, lastConfirmedAt: staleConfirmedAt, xgate: 'on', xgateVerified: true, xgateAt: staleConfirmedAt, ssoExpiresAt: 0,
    }), 'utf8');
    fs.writeFileSync(path.join(oldProfA, 'hub-signed-in.json'), JSON.stringify({ at: staleConfirmedAt }), 'utf8');

    let legacyCallsA = 0;
    const centerA = createIsolatedCenter({
      dataDir: dirA,
      now: () => nowMs,
      legacyEdgeReader: async () => {
        legacyCallsA += 1;
        return [{ name: 'hwsso_login', value: 'STILL_VALID_403', domain: '.corp.example', path: '/', secure: true, httpOnly: true }];
      },
      httpVerify: async ({ headers }) => (/STILL_VALID_403/.test(String(headers.Cookie || ''))
        ? { status: 200, headers: {}, text: JSON.stringify({ uid: 'u403' }), setCookie: [] }
        : { status: 401, headers: {}, text: '', setCookie: [] }),
      headlessSilentLogin: async () => { throw new Error('老票已迁通时无需起无头浏览器'); },
    });
    cleanups.push(() => centerA.stop());

    const initA = centerA.start();
    assert.equal(initA.state, 'unknown', '隔夜超过 4.5h 升级首启不得虚报假 ok');
    assert.equal(await waitUntil(() => centerA.status().state === 'ok'), true);
    assert.equal(legacyCallsA, 1);

    const dirB = makeTmpDir();
    cleanups.push(() => fs.rmSync(dirB, { recursive: true, force: true }));
    const oldProfB = path.join(dirB, 'w3-login', 'edge-profile');
    fs.mkdirSync(oldProfB, { recursive: true });
    fs.writeFileSync(path.join(dirB, 'w3-login', 'state.json'), JSON.stringify({
      paused: false, logoutIncomplete: false, lastConfirmedAt: staleConfirmedAt, xgate: 'on', xgateVerified: true, xgateAt: staleConfirmedAt, ssoExpiresAt: 0,
    }), 'utf8');
    fs.writeFileSync(path.join(oldProfB, 'hub-signed-in.json'), JSON.stringify({ at: staleConfirmedAt }), 'utf8');

    let legacyCallsB = 0;
    let silentCallsB = 0;
    const centerB = createIsolatedCenter({
      dataDir: dirB,
      now: () => nowMs,
      legacyEdgeReader: async () => {
        legacyCallsB += 1;
        return [{ name: 'hwsso_login', value: 'EXPIRED_OVERNIGHT_403', domain: '.corp.example', path: '/', secure: true, httpOnly: true }];
      },
      headlessSilentLogin: async () => {
        silentCallsB += 1;
        return {
          ok: true,
          outcome: 'ok',
          browser: 'edge',
          ms: 3500,
          cookies: [{ name: 'hwsso_login', value: 'FRESH_SILENT_406', domain: '.corp.example', path: '/', secure: false, httpOnly: true }],
        };
      },
    });
    cleanups.push(() => centerB.stop());

    centerB.start();
    assert.equal(await waitUntil(() => centerB.status().state === 'ok'), true);
    assert.equal(legacyCallsB, 1);
    assert.equal(silentCallsB, 1);
    assert.equal(fs.existsSync(path.join(dirB, 'w3-login', 'legacy-profile-migrated.json')), true);
  });

  it('6) 后台无感免密进行中，用户主动点击 manualLogin 立即抢占中止无头回调并无缝进入第 3 层手动登录', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    let silentStarted = false;
    let silentAborted = false;
    let manualCalls = 0;

    const center = createIsolatedCenter({
      dataDir,
      headlessSilentLogin: async ({ signal }) => {
        silentStarted = true;
        return new Promise(resolve => {
          signal.addEventListener('abort', () => {
            silentAborted = true;
            resolve({ ok: false, outcome: 'need-login', reason: 'cancelled', ms: 20 });
          }, { once: true });
        });
      },
      browserLogin: async () => {
        manualCalls += 1;
        return {
          ok: true,
          outcome: 'ok',
          cookies: [{ name: 'hwsso_login', value: 'MANUAL_TAKEOVER', domain: '.corp.example', path: '/', secure: false, httpOnly: true }],
        };
      },
    });
    cleanups.push(() => center.stop());

    const bgCheck = center.check({ reason: 'silent' });
    await waitUntil(() => silentStarted);
    await center.manualLogin();
    const res = await center._loginPromise();
    await bgCheck;

    assert.equal(silentAborted, true);
    assert.equal(manualCalls, 1);
    assert.equal(res.state, 'ok');
  });

  it('7) local-callback 物理隔离红线：headlessSilent 绝不调用 openExternal；未声明用户点击且非无头仍拒 cb-not-user', async () => {
    let externalCalled = false;
    const rejected = await startLocalCallbackLogin({
      domain: 'corp.example',
      openExternal: async () => { externalCalled = true; },
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, 'cb-not-user');
    assert.equal(externalCalled, false);

    const isolated = await startLocalCallbackLogin({
      headlessSilent: true,
      domain: 'corp.example',
      openExternal: async () => { externalCalled = true; },
      lookup: async () => [{ address: '127.0.0.1' }],
    });
    assert.equal(isolated.ok, false);
    assert.equal(isolated.reason, 'cb-open-failed');
    assert.equal(externalCalled, false);
  });

  it('8) [登出清盘回归] 帖子分区 remove/主分区 flushStore 抛错时 clearPersistPartition 必须返回 false；全部清净返回 true 且保留外部域 Cookie', async () => {
    const fakeEl = makeFakeElectron();
    const forumSes = fakeEl.session.fromPartition(builtin.FORUM_PARTITION);
    const mainSes = fakeEl.session.fromPartition(builtin.PERSIST_PARTITION);
    await forumSes.cookies.set({ url: 'https://w3.corp.example/', domain: '.corp.example', name: 'hwsso_login', value: 'FORUM_SSO_1', secure: true, httpOnly: true });
    await forumSes.cookies.set({ url: 'https://forum.corp.example/', domain: 'forum.corp.example', name: 'hwssot3', value: 'FORUM_T3_2', secure: true, httpOnly: true });
    await forumSes.cookies.set({ url: 'https://partner.other.example/', domain: 'partner.other.example', name: 'partner_keep', value: 'KEEP_OUTSIDE', secure: true });

    const origRemove = forumSes.cookies.remove.bind(forumSes.cookies);
    let failTarget = 'hwsso_login';
    forumSes.cookies.remove = async (url, name) => {
      if (name === failTarget) throw new Error('disk busy remove failed');
      return origRemove(url, name);
    };
    const partialOk = await builtin.clearPersistPartition({ electron: fakeEl, portalUrl: () => PORTAL_URL });
    assert.equal(partialOk, false);

    // 恢复帖子分区删除，测试主登录分区 flushStore 异常也必须返回 false（P1-8）
    failTarget = '';
    const origMainFlush = mainSes.cookies.flushStore.bind(mainSes.cookies);
    mainSes.cookies.flushStore = async () => { throw new Error('main flush EBUSY'); };
    assert.equal(await builtin.clearPersistPartition({ electron: fakeEl, portalUrl: () => PORTAL_URL }), false, '主分区 flushStore 异常必须返回 false');

    mainSes.cookies.flushStore = origMainFlush;
    assert.equal(await builtin.clearPersistPartition({ electron: fakeEl, portalUrl: () => PORTAL_URL }), true);
    const afterClean = await forumSes.cookies.get({});
    assert.equal(afterClean.some(c => c.name === 'hwsso_login' || c.name === 'hwssot3'), false);
    assert.equal(afterClean.some(c => c.name === 'partner_keep' && c.value === 'KEEP_OUTSIDE'), true);
  });

  it('9) [P0-1 回归] 状态文件读取损坏或退出持久化失败时绝不重启误复登，独立 signed-out.flag 仅由用户主动登录解除', async () => {
    // 9a: 重启时 state.json 损坏（非 ENOENT 读取失败），即使磁盘存在有效加密 Cookie 罐，也不得加载/自动恢复 ok 或无头复登
    const dirA = makeTmpDir();
    cleanups.push(() => fs.rmSync(dirA, { recursive: true, force: true }));
    const sharedSafeA = makeFakeSafeStorage();
    const seedA = createIsolatedCenter({
      dataDir: dirA,
      safeStorage: sharedSafeA,
      browserLogin: async () => ({ ok: true, outcome: 'ok', cookies: [{ name: 'hwsso_login', value: 'OLD_ENC_COOKIE', domain: '.corp.example', path: '/', secure: false, httpOnly: true }] }),
    });
    cleanups.push(() => seedA.stop());
    await seedA.manualLogin();
    await seedA._loginPromise();
    await seedA.stop();
    assert.equal(fs.existsSync(path.join(dirA, 'w3-login', 'sso-cookies.enc')), true);
    // 损坏 state.json 模拟重启读错
    fs.writeFileSync(path.join(dirA, 'w3-login', 'state.json'), '{broken-json', 'utf8');
    let silentCallsA = 0;
    const cA = createIsolatedCenter({
      dataDir: dirA,
      safeStorage: sharedSafeA,
      httpVerify: async () => ({ status: 200, headers: {}, text: JSON.stringify({ uid: 'u_should_not_restore' }), setCookie: [] }),
      headlessSilentLogin: async () => {
        silentCallsA += 1;
        return { ok: true, outcome: 'ok', cookies: [{ name: 'hwsso_login', value: 'SHOULD_NOT', domain: '.corp.example', path: '/', secure: false, httpOnly: true }] };
      },
    });
    cleanups.push(() => cA.stop());
    cA.start();
    assert.notEqual(cA.status().state, 'ok', 'state.json 读坏时 start() 不得加载旧 Cookie 罐自动恢复 ok');
    await cA.ensureFresh({ reason: 'w3' });
    await cA.check({ reason: 'silent' });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(silentCallsA, 0, 'state.json 读取异常时严禁后台自动复登');
    assert.notEqual(cA.status().state, 'ok', 'state.json 读取异常时 tryFastHttpConfirm 不得凭旧 Cookie 自动恢复 ok');

    // 9b: 退出时 state.json 持久化失败 → 返回 removed=false / logoutIncomplete=true，但独立 signed-out.flag 保护重启仍 paused=true 且 0 复登
    const dirB = makeTmpDir();
    cleanups.push(() => fs.rmSync(dirB, { recursive: true, force: true }));
    const stateFileB = path.join(dirB, 'w3-login', 'state.json');
    const cB1 = createIsolatedCenter({
      dataDir: dirB,
      browserLogin: async () => ({ ok: true, outcome: 'ok', cookies: [{ name: 'hwsso_login', value: 'OK_B', domain: '.corp.example', path: '/', secure: false, httpOnly: true }] }),
    });
    cleanups.push(() => cB1.stop());
    await cB1.manualLogin();
    await cB1._loginPromise();

    // 模拟 state.json 被独占占用导致写入失败
    const origRename = fs.renameSync;
    fs.renameSync = function blockedStateRename(from, to) {
      if (path.resolve(String(to)) === path.resolve(stateFileB)) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
      return origRename.call(this, from, to);
    };
    let logoutRes;
    try {
      logoutRes = await cB1.logout();
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(logoutRes.removed, false, 'state.json 写失败时 logout 必须返回 removed=false');
    assert.equal(logoutRes.logoutIncomplete, true);
    assert.equal(fs.existsSync(path.join(dirB, 'w3-login', 'signed-out.flag')), true, '独立退出标记文件必须已落盘');
    await cB1.stop();

    // 重启新实例：即使 state.json 里没有 paused=true，仍凭 signed-out.flag 保持 paused=true、0 次自动复登
    let silentCallsB = 0;
    const cB2 = createIsolatedCenter({
      dataDir: dirB,
      headlessSilentLogin: async () => { silentCallsB += 1; return { ok: true, outcome: 'ok', cookies: [] }; },
      browserLogin: async () => ({ ok: true, outcome: 'ok', cookies: [{ name: 'hwsso_login', value: 'RELOGIN_OK', domain: '.corp.example', path: '/', secure: false, httpOnly: true }] }),
    });
    cleanups.push(() => cB2.stop());
    cB2.start();
    await cB2.ensureFresh({ reason: 'w3' });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(cB2.status().paused, true, '独立退出标记必须保证重启后仍为 paused');
    assert.equal(silentCallsB, 0, '独立退出标记存在时严禁自动复登');

    // 仅当用户主动点击登录时才解除独立退出标记
    await cB2.manualLogin();
    assert.equal((await cB2._loginPromise()).state, 'ok');
    assert.equal(fs.existsSync(path.join(dirB, 'w3-login', 'signed-out.flag')), false, '用户主动登录后应清除独立退出标记');
  });

  it('10) [P0-2 回归] cleanupHeadlessAttempt 必须先走 reclaimAsync 再决定是否注销；回收失败保留登记并记脱敏日志', async () => {
    const tmpDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const order = [];
    const logs = [];
    const fakeLifeWithReclaim = {
      reclaimAsync: async id => {
        order.push(`reclaim:${id}`);
        return false; // 模拟进程拒杀，应保留登记
      },
      unregister: id => {
        order.push(`unregister:${id}`);
      },
    };
    const fakeChild = new EventEmitter();
    fakeChild.pid = process.pid; // 模拟仍存活
    fakeChild.exitCode = null;
    const res = await cleanupHeadlessAttempt({
      child: fakeChild,
      regId: 'edge-keep-1',
      lifecycle: fakeLifeWithReclaim,
      tmpDir,
      image: 'msedge.exe',
      findByDirFn: async () => [],
      killTreeFn: async () => false,
      log: s => logs.push(s),
    });
    assert.deepEqual(order, ['reclaim:edge-keep-1'], '必须先调 reclaimAsync 且回收失败绝不调 unregister');
    assert.equal(res.ok, false);
    assert.equal(logs.some(l => /cleanup pending/.test(l)), true, '回收失败应记脱敏日志');
    assert.equal(logs.some(l => l.includes(tmpDir)), false, '日志不得泄露完整路径');
  });

  it('11) [P1-4 回归] 慢 DNS 期间用户点击手动登录立即中止 DNS 并释放单实例锁，不报 browser-busy，迟到 DNS 不重听端口', async () => {
    let releaseSlowDns;
    let slowOpenCalled = false;
    const slowAc = new AbortController();
    const slowP = startLocalCallbackLogin({
      headlessSilent: true,
      domain: 'corp.example',
      signal: slowAc.signal,
      lookup: () => new Promise(resolve => { releaseSlowDns = () => resolve([{ address: '127.0.0.1' }]); }),
      openHeadless: async () => { slowOpenCalled = true; },
    });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(isActive(), true, '慢 DNS 期间已占单实例锁');

    // 用户抢占中止慢 DNS
    slowAc.abort('login');
    const slowRes = await slowP;
    assert.equal(slowRes.reason, 'cancelled');
    assert.equal(isActive(), false, 'DNS 阶段被中止必须 0ms 释放单实例锁');

    // 紧接着手动登录立刻可拿到锁，不报 cb-busy；此时放行迟到 DNS 也不得影响新会话或重听端口
    let manualOpened = false;
    const manualAc = new AbortController();
    const manualP = startLocalCallbackLogin({
      userInitiated: true,
      domain: 'corp.example',
      signal: manualAc.signal,
      lookup: async () => [{ address: '127.0.0.1' }],
      openExternal: async () => { manualOpened = true; manualAc.abort('done'); },
    });
    releaseSlowDns?.();
    const manualRes = await manualP;
    assert.equal(manualOpened, true, '手动登录必须抢占成功而不报 cb-busy');
    assert.notEqual(manualRes.reason, 'cb-busy');
    assert.equal(slowOpenCalled, false, '迟到 DNS 绝不得重新监听端口或打开浏览器');
  });

  it('12) [P1-5 回归] 旧版迁移遇 HTTP 503 临时错误进入本实例 5 分钟冷却，启动接力与开面板不重复拉起迁移 Edge', async () => {
    const dir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const nowMs = 1_798_247_325_909;
    const staleAt = nowMs - 13 * 3600 * 1000;
    const oldProf = path.join(dir, 'w3-login', 'edge-profile');
    fs.mkdirSync(oldProf, { recursive: true });
    fs.writeFileSync(path.join(dir, 'w3-login', 'state.json'), JSON.stringify({
      paused: false, lastConfirmedAt: staleAt, xgate: 'on', xgateVerified: true, xgateAt: staleAt, ssoExpiresAt: 0,
    }), 'utf8');
    fs.writeFileSync(path.join(oldProf, 'hub-signed-in.json'), JSON.stringify({ at: staleAt }), 'utf8');

    let legacyCalls = 0;
    let silentCalls = 0;
    const center = createIsolatedCenter({
      dataDir: dir,
      now: () => nowMs,
      silentHeadlessCooldownMs: 5 * 60_000,
      legacyEdgeReader: async () => {
        legacyCalls += 1;
        return [{ name: 'hwsso_login', value: 'TEMP_503_COOKIE', domain: '.corp.example', path: '/', secure: true, httpOnly: true }];
      },
      httpVerify: async () => ({ status: 503, headers: {}, text: 'service unavailable', setCookie: [] }),
      headlessSilentLogin: async () => {
        silentCalls += 1;
        return { ok: false, outcome: 'need-login', reason: 'timeout', ms: 100 };
      },
    });
    cleanups.push(() => center.stop());

    center.start();
    await waitUntil(() => silentCalls >= 1, 1500);
    await center.check({ reason: 'panel' });
    await center.ensureFresh({ reason: 'w3' });
    assert.equal(legacyCalls, 1, '遇 503 临时错误后本实例冷却期内老版迁移只应执行 1 次，不得反复拉起 Edge');
    assert.equal(fs.existsSync(path.join(dir, 'w3-login', 'legacy-profile-migrated.json')), false, '临时 503 不应写永久跳过标记');
  });

  it('13) [P1-6 回归] 统一硬截止预算覆盖全程（慢 DNS + 多候选不重置预算），总耗时严守硬超时上限', async () => {
    const t0 = Date.now();
    const res = await runHeadlessSilentLogin({
      domain: 'corp.example',
      timeoutMs: 450,
      findEdgeFn: () => 'C:\\fake\\msedge.exe',
      findChromeFn: () => 'C:\\fake\\chrome.exe',
      hasCompatFn: () => false,
      findByDirFn: async () => [],
      lookup: () => new Promise(resolve => setTimeout(() => resolve([{ address: '127.0.0.1' }]), 180)),
      spawnFn: () => {
        const ee = new EventEmitter();
        ee.pid = 515151;
        ee.exitCode = null;
        return ee;
      },
      lifecycle: { register: () => 'r-budget', reclaimAsync: () => new Promise(r => { const t = setTimeout(() => r(true), 2000); t.unref?.(); }) },
      startCallbackFn: async opts => {
        await opts.openHeadless('http://localhost.corp.example:45678/w3-login/0123456789abcdef0123456789abcdef');
        await new Promise(resolve => opts.signal?.addEventListener('abort', resolve, { once: true }));
        return { ok: false, outcome: 'need-login', reason: 'timeout', ms: opts.timeoutMs };
      },
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'timeout');
    assert.equal(elapsed < 750, true, `全流程含慢回收耗时 ${elapsed}ms 应严守 450ms 统一预算而不被清理阻塞`);
  });

  it('14) [P1-7 回归] Edge 启动拿到 PID 后立即非 0 退出码秒退时，主动终止当前回调并在剩余预算内自动切 Chrome 成功', async () => {
    const launched = [];
    const res = await runHeadlessSilentLogin({
      domain: 'corp.example',
      timeoutMs: 3000,
      earlyExitCheckMs: 10,
      findEdgeFn: () => 'C:\\fake\\msedge.exe',
      findChromeFn: () => 'C:\\fake\\chrome.exe',
      hasCompatFn: () => false,
      findByDirFn: async () => [],
      lookup: async () => [{ address: '127.0.0.1' }],
      lifecycle: { register: o => `r-${o.pid}`, reclaimAsync: async () => true },
      spawnFn: exe => {
        launched.push(path.win32.basename(exe).toLowerCase());
        const ee = new EventEmitter();
        ee.pid = launched.length === 1 ? 61001 : 61002;
        ee.exitCode = null;
        if (launched.length === 1) {
          setTimeout(() => { ee.exitCode = 1; ee.emit('exit', 1, null); }, 15);
        }
        return ee;
      },
      startCallbackFn: async opts => {
        await opts.openHeadless('http://localhost.corp.example:45678/w3-login/0123456789abcdef0123456789abcdef');
        if (launched.length === 1) {
          await new Promise(resolve => opts.signal?.addEventListener('abort', resolve, { once: true }));
          return { ok: false, outcome: 'error', reason: 'cancelled', ms: 30 };
        }
        return {
          ok: true,
          outcome: 'ok',
          cookies: [{ name: 'hwsso_login', value: 'CHROME_FALLBACK_OK', domain: '.corp.example', path: '/', secure: false, httpOnly: true }],
          ms: 50,
        };
      },
    });
    assert.deepEqual(launched, ['msedge.exe', 'chrome.exe'], 'Edge 秒退后必须在剩余预算内自动切 Chrome');
    assert.equal(res.ok, true);
    assert.equal(res.browser, 'chrome');
  });

  it('15) [P1-8 回归] 退出时帖子分区清理失败不得短路跳过旧 edge-profile 目录清理', async () => {
    const dir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const oldProf = path.join(dir, 'w3-login', 'edge-profile');
    fs.mkdirSync(oldProf, { recursive: true });
    fs.writeFileSync(path.join(oldProf, 'hub-signed-in.json'), JSON.stringify({ at: Date.now() }), 'utf8');

    const fakeEl = makeFakeElectron();
    const forumSes = fakeEl.session.fromPartition(builtin.FORUM_PARTITION);
    await forumSes.cookies.set({ url: 'https://w3.corp.example/', domain: '.corp.example', name: 'hwsso_login', value: 'STUCK', secure: true, httpOnly: true });
    forumSes.cookies.remove = async () => { throw new Error('forum remove fail'); };

    const center = createIsolatedCenter({ dataDir: dir, builtinElectron: fakeEl });
    cleanups.push(() => center.stop());
    const out = await center.logout();
    assert.equal(out.removed, false, '帖子分区失败必须准确上报 removed=false');
    assert.equal(out.logoutIncomplete, true);
    assert.equal(fs.existsSync(oldProf), false, '帖子分区失败绝不得短路跳过旧 edge-profile 目录清理');
  });

  it('16) [P1-9 回归] 代理绕过保护：无头浏览器必将 localhost.<domain> 合并入 bypass-list 与 NO_PROXY；遇 PAC/自动检测放弃静默', async () => {
    const cfg = buildSafeProxyConfig(
      ['app.exe', '--proxy-server=http://proxy.corp:8080', '--proxy-bypass-list=localhost;127.0.0.1'],
      { HTTP_PROXY: 'http://proxy.corp:8080', NO_PROXY: 'intranet.local' },
      'localhost.corp.example'
    );
    assert.equal(cfg.safe, true);
    assert.equal(cfg.proxyArgs.includes('--proxy-server=http://proxy.corp:8080'), true, '保留原有业务代理');
    const bypassArg = cfg.proxyArgs.find(a => a.startsWith('--proxy-bypass-list=')) || '';
    assert.equal(bypassArg.includes('localhost.corp.example'), true, '必须将本次回调主机加入 --proxy-bypass-list');
    assert.equal(cfg.spawnEnv.NO_PROXY.includes('localhost.corp.example'), true, '必须将本次回调主机加入 NO_PROXY');

    const pacCfg = buildSafeProxyConfig(['app.exe', '--proxy-pac-url=http://pac.corp/proxy.pac'], {}, 'localhost.corp.example');
    assert.equal(pacCfg.safe, false);
    assert.equal(pacCfg.reason, 'proxy-unsafe');

    const pacRun = await runHeadlessSilentLogin({
      domain: 'corp.example',
      argv: ['app.exe', '--proxy-pac-url=http://pac.corp/proxy.pac'],
      findEdgeFn: () => 'C:\\fake\\msedge.exe',
      hasCompatFn: () => false,
    });
    assert.equal(pacRun.ok, false);
    assert.equal(pacRun.reason, 'proxy-unsafe');
  });

  it('17) [Astra P1-5 回归] 低内存时已有有效登录仍走零窗口纯 HTTP 返回 ok；无有效票需开浏览器时仍拦低内存', async () => {
    const dataDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const fakeEl = makeFakeElectron();
    let lowMem = false;
    let validToken = true;
    const lowMemErr = Object.assign(new Error('low memory'), { code: 'CHILD_LOW_MEMORY', freeMB: 512 });
    const fakeLife = {
      lowMemoryError: () => (lowMem ? lowMemErr : null),
      onIdleClose: () => () => {},
    };

    const center = createIsolatedCenter({
      dataDir,
      builtinElectron: fakeEl,
      lifecycle: fakeLife,
      httpVerify: async ({ headers }) => {
        if (validToken && /LOWMEM_OK_SSO/.test(String(headers.Cookie || ''))) {
          return { status: 200, headers: {}, text: JSON.stringify({ uid: 'u_lowmem' }), setCookie: [] };
        }
        return { status: 401, headers: {}, text: '', setCookie: [] };
      },
      browserLogin: async () => ({
        ok: true,
        outcome: 'ok',
        cookies: [{ name: 'hwsso_login', value: 'LOWMEM_OK_SSO', domain: '.corp.example', path: '/', secure: false, httpOnly: true }],
      }),
      headlessSilentLogin: async () => { throw new Error('低内存下绝不应起无头浏览器'); },
    });
    cleanups.push(() => center.stop());

    // 先完成一次正常登录，落盘有效加密罐
    await center.manualLogin();
    assert.equal((await center._loginPromise()).state, 'ok');

    // 进入低内存：已有有效登录时点「检查」必须 0 开窗走纯 HTTP 返回 ok
    lowMem = true;
    const stOk = await center.check({ reason: 'user' });
    assert.equal(stOk.state, 'ok', '低内存下已有有效登录必须走零窗口纯 HTTP 返回 ok');
    assert.equal(fakeEl.stats().createdWindows, 0);

    // 若服务端返回 401（已无有效票，真需开浏览器）：必须按低内存门禁拦截报 low-memory
    validToken = false;
    const stLow = await center.check({ reason: 'user' });
    assert.equal(stLow.state, 'error', '无有效票且低内存时必须拦截为 error/low-memory');
    assert.equal(stLow.reason, 'low-memory');
    assert.equal(fakeEl.stats().createdWindows, 0);
  });
});
