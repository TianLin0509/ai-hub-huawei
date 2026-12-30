'use strict';
// 2026-12-30：门户账号接口在登录过期时回 HTTP 421「No login user found.」，以前当成断网，静默登录因此被跳过；
// 免密登录成功后保活又不跑，登录态过期了也没人续。用真实本机 HTTP 服务复现，不含任何真实凭据。
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { nodeRequest, ACCOUNT_PATH } = require('../core/w3-login/http');
const { createW3LoginCenter } = require('../main/w3-login-center');

const DOMAIN = 'corp.example';
const PORTAL_URL = `https://w3.${DOMAIN}/`;
const ACCOUNT_PATHNAME = ACCOUNT_PATH.split('?')[0];

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hub-w3-421-reg-'));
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

function makeFakeElectron({ onNavigate = null, onEval = null } = {}) {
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
        async remove(url, cookieName) {
          let targetHost = '';
          try { targetHost = new URL(url).hostname.toLowerCase(); } catch { targetHost = ''; }
          for (const [k, v] of [...jar.entries()]) {
            if (v.name !== cookieName) continue;
            const dom = String(v.domain || '').toLowerCase().replace(/^\./, '');
            if (!targetHost || dom === targetHost || targetHost.endsWith('.' + dom)) {
              jar.delete(k);
            }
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
      this._url = 'about:blank';
      this._ses = makeSession(opts.webPreferences?.partition || 'default');
      const dbgEvents = new EventEmitter();
      const dbg = {
        isAttached: () => false,
        attach() {},
        detach() {},
        on: (ev, fn) => dbgEvents.on(ev, fn),
        removeListener: (ev, fn) => dbgEvents.removeListener(ev, fn),
        emitMsg: (method, params) => dbgEvents.emit('message', {}, method, params),
        sendCommand: async (method, params = {}) => {
          if (method === 'Page.navigate') {
            this._url = params.url || this._url;
            if (onNavigate) await onNavigate({ win: this, ses: this._ses, dbg, url: this._url });
            return { frameId: 'F1' };
          }
          if (method === 'Runtime.evaluate') {
            if (onEval) {
              const custom = await onEval({ win: this, ses: this._ses, dbg, url: this._url, expression: String(params.expression || '') });
              if (custom !== undefined) return { result: { value: custom } };
            }
            return { result: { value: null } };
          }
          return {};
        },
      };
      this.webContents = {
        debugger: dbg,
        setAudioMuted() {},
        setWindowOpenHandler() {},
        on() {},
        getURL: () => this._url,
      };
    }
    async loadURL(u) { this._url = u; }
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

// 启动真实本地 HTTP 门户账号服务，并通过真实 nodeRequest 转发请求（保留真实 TCP 套接字、HTTP 状态行与正文解析）。
async function startRealPortalAccountServer() {
  const validTokens = new Map(); // token -> uid
  let mode = 'normal'; // 'normal' | '502' | '503' | 'hang'
  const hits = [];
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const cookie = String(req.headers.cookie || '');
    hits.push({ pathname: u.pathname, hasCookie: Boolean(cookie) });

    if (mode === 'hang') return; // 模拟服务端卡死触发客户端 ETIMEDOUT
    if (mode === '502' || mode === '503') {
      const code = Number(mode);
      res.writeHead(code, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Set-Cookie': 'hwsso_login=; Domain=.corp.example; Path=/; Max-Age=0',
      });
      res.end('Service Unavailable');
      return;
    }

    if (u.pathname === ACCOUNT_PATHNAME) {
      let matchedUid = '';
      for (const [tok, uid] of validTokens.entries()) {
        if (cookie.includes(`hwsso_login=${tok}`)) {
          matchedUid = uid;
          break;
        }
      }
      if (matchedUid) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          uid: matchedUid,
          email: `${matchedUid}@${DOMAIN}`,
          employeeNumber: '00123456',
          profile: { lname: '测试员工', userName: 'tester' },
        }));
        return;
      }
      // 真实办公网实测：未登录或 Cookie 失效时返回 HTTP 421 + "No login user found."
      res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('No login user found.');
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  server.on('connection', s => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const requestToLocalServer = opts => {
    const parsed = new URL(opts.url);
    return nodeRequest({
      ...opts,
      url: `http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`,
      headers: { ...(opts.headers || {}), Host: parsed.host },
    });
  };

  const close = () => new Promise(resolve => {
    for (const s of sockets) {
      try { s.destroy(); } catch {}
    }
    try { server.close(() => resolve()); } catch { resolve(); }
  });

  return {
    port,
    hits,
    validTokens,
    setMode(next) { mode = next; },
    request: requestToLocalServer,
    close,
  };
}

async function waitUntil(pred, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await new Promise(r => setTimeout(r, 15));
  }
  return Boolean(await pred());
}

function createIsolatedCenter(opts = {}) {
  const { env: extraEnv, ...rest } = opts;
  return createW3LoginCenter({
    portalUrl: () => PORTAL_URL,
    safeStorage: makeFakeSafeStorage(),
    builtinElectron: makeFakeElectron(),
    packagedNonElectron: true,
    openExternal: async () => {},
    probeXgate: async () => 'running',
    logger: { info() {}, warn() {}, error() {} },
    testHooks: true,
    codeAgentAuth: async () => '',
    detectDefaultBrowser: async () => '',
    env: { AI_HUB_W3_CODEAGENT_SSO: '0', CLAUDE_HUB_DATA_DIR: opts.dataDir || '', ...(extraEnv || {}) },
    ...rest,
  });
}

const cookie = v => ['hwsso_login', 'hwssot3', 'login_sid'].map(name => ({ name, value: v, domain: `.${DOMAIN}`, path: '/', secure: false, httpOnly: true, session: true, expires: -1 }));

describe('登录过期后后台静默续登', () => {
  const cleanups = [];
  afterEach(async () => { while (cleanups.length) { try { await cleanups.pop()(); } catch { /* 清理尽力 */ } } });

  // 先用浏览器登录拿到旧凭据，再让服务端作废它。silent 决定静默登录能不能成。
  async function signedIn({ silent = true, keepaliveMs = 0, extra = {} } = {}) {
    const dataDir = makeTmpDir(); cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const srv = await startRealPortalAccountServer(); cleanups.push(() => srv.close());
    srv.validTokens.set('OLD', 'u1');
    const n = { silent: 0, external: 0 };
    const center = createIsolatedCenter({ dataDir, httpVerify: srv.request, keepaliveMs, ...extra,
      openExternal: async () => { n.external += 1; },
      browserLogin: async () => ({ ok: true, outcome: 'ok', cookies: cookie('OLD') }),
      headlessSilentLogin: async () => {
        n.silent += 1;
        if (silent === 'net') return { ok: false, outcome: 'net-error', reason: 'net', ms: 1 };
        if (!silent) return { ok: false, outcome: 'need-login', reason: 'no-browser', ms: 1 };
        srv.validTokens.set('NEW' + n.silent, 'u1');
        return { ok: true, outcome: 'ok', cookies: cookie('NEW' + n.silent), browser: 'edge', ms: 1 };
      } });
    cleanups.push(() => center.stop());
    await center.manualLogin(); await center._loginPromise();
    assert.equal(center.status().state, 'ok');
    n.external = 0;
    return { center, srv, n, has: v => center.peekSsoCookiesForHost(`w3.${DOMAIN}`).includes(`hwsso_login=${v}`) };
  }

  it('接口回 421：判为登录过期，后台静默登录接上，不弹浏览器', async () => {
    const { center, srv, n, has } = await signedIn();
    srv.validTokens.clear();
    const s = await center.check({ reason: 'silent' });
    assert.equal(n.silent, 1);
    assert.equal(s.state, 'ok');
    assert.ok(has('NEW1'));
    assert.equal(n.external, 0);
  });

  it('免密登录后保活继续跑，过期了自动续上，不只续一次', async () => {
    const { center, srv, n, has } = await signedIn({ keepaliveMs: 60 });
    for (const round of [1, 2]) {
      srv.validTokens.clear();
      assert.ok(await waitUntil(() => n.silent >= round && has('NEW' + round)), `第 ${round} 次应续上`);
      assert.ok(await waitUntil(() => center.status().state === 'ok'));
    }
    assert.equal(n.external, 0);
  });

  it('续登没跑成（后台浏览器连不上、内存不足）：不能凭据已清还显示已登录', async () => {
    for (const low of [false, true]) {
      let tight = false;
      const { center, srv, n } = await signedIn({ silent: 'net', keepaliveMs: 60, extra: { lifecycle: { lowMemoryError: () => (tight ? Object.assign(new Error('low'), { code: 'CHILD_LOW_MEMORY', freeMB: 100 }) : null) } } });
      tight = low;
      srv.validTokens.clear();
      assert.ok(await waitUntil(() => center.status().state === 'need-login'), low ? '内存不足' : '网络错误');
      assert.equal(center.status().reason, 'expired');
      assert.equal(n.silent, low ? 0 : 1);
      assert.equal(n.external, 0);
    }
  });

  it('静默登录不成才落到未登录', async () => {
    const { center, srv, n } = await signedIn({ silent: false });
    srv.validTokens.clear();
    const s = await center.check({ reason: 'silent' });
    assert.equal(n.silent, 1);
    assert.equal(s.state, 'need-login');
  });

  it('门户 503 仍算网络问题：不清凭据，不触发静默登录', async () => {
    const { center, srv, n, has } = await signedIn();
    srv.setMode('503');
    await center.check({ reason: 'silent' });
    assert.equal(n.silent, 0);
    assert.ok(has('OLD'), '错误页带的清除头不能删掉凭据');
    srv.setMode('normal');
    assert.equal((await center.check({ reason: 'silent' })).state, 'ok');
    assert.equal(n.silent, 0, '网关恢复后原凭据照常可用');
  });

  it('判过期的凭据不再从内置分区读回来', async () => {
    const { center, srv, has } = await signedIn({ silent: 'net', keepaliveMs: 60 });
    // 过期后紧接着门户又抖一下：旧凭据若被读回，就会一直显示已登录。
    srv.validTokens.clear();
    const before = srv.hits.length;
    assert.ok(await waitUntil(() => srv.hits.length > before));
    srv.setMode('503');
    assert.ok(await waitUntil(() => center.status().state === 'need-login'));
    assert.equal(has('OLD'), false);
    assert.equal(srv.hits.length, before + 1, '不拿同一份过期凭据再问一次');
  });

  it('关掉再打开自动确认，保活会恢复', async () => {
    const { center, srv, n } = await signedIn({ keepaliveMs: 60 });
    center.setSilent(false);
    await new Promise(r => setTimeout(r, 150));
    srv.validTokens.clear();
    center.setSilent(true);
    assert.ok(await waitUntil(() => n.silent === 1));
  });
});
