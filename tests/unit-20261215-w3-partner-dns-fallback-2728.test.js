'use strict';
// #2728：合作方邮箱账号的 w3 站点解析不到时，回退主域名的检查只在启动时做一次。
//   ① 启动时还没采到合作方邮箱（判为 n/a），运行中才采到 → 打开门户前要补查一次并记下回退；
//   ② 登录中心打开合作方 w3 站点报 ERR_NAME_NOT_RESOLVED → 改用主域名重开一次，不停在错误页占着后台 Edge。
// 夹具：通用示例邮箱，不对应任何真人；域名取产品常量，不写字面量。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const D = require('../core/company-domain');
const { portalUrl } = require('../core/company-w3/service');
const { createW3LoginCenter } = require('../main/w3-login-center');

const NO_ENV = {};
const PW3 = D.PARTNER_W3_DOMAIN;
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-2728-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const put = (dir, rel, obj) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), JSON.stringify(obj)); };
const partnerMail = () => ['someone', [...D.PARTNER_W3_MAIL][0]].join('@');
// 合作方站点解析不到、主域名能解析（提单现场）。
const lookup = async host => { if (host.includes(PW3)) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return {}; };
const autoOf = dir => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'company-w3', 'settings.json'), 'utf8')); } catch { return {}; } };

test('① 启动时无合作方邮箱 → 运行中采到 → 打开前补查，记下可撤销的 dns-fallback', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', {});
  assert.equal((await D.checkW3Fallback(dir, { env: NO_ENV, lookup })).state, 'n/a', '启动时还没有邮箱');
  put(dir, 'company-assistant/settings.json', { email: partnerMail() }); // 运行中采到合作方邮箱
  assert.equal(D.knownW3Domain(dir, { env: NO_ENV }).domain, PW3);
  assert.equal(typeof D.ensureW3Domain, 'function', '要有打开门户前的补查入口');
  await D.ensureW3Domain(dir, { env: NO_ENV, lookup });
  assert.equal(D.knownW3Domain(dir, { env: NO_ENV }).domain, D.DEFAULT_DOMAIN);
  assert.equal(autoOf(dir).autoFrom, 'dns-fallback');
  // 同一身份不重复查
  let asked = 0;
  await D.ensureW3Domain(dir, { env: NO_ENV, lookup: async h => { asked += 1; return lookup(h); } });
  assert.equal(asked, 0);
  // 回退可撤销：合作方站点恢复后照旧回到合作方站点
  assert.equal((await D.checkW3Fallback(dir, { env: NO_ENV, lookup: async () => ({}) })).state, 'partner-ok');
  assert.equal(D.knownW3Domain(dir, { env: NO_ENV }).domain, PW3);
});

test('① 合作方站点能解析的合作方员工、主域名员工：补查不改任何东西', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: partnerMail() });
  await D.ensureW3Domain?.(dir, { env: NO_ENV, lookup: async () => ({}) });
  assert.equal(D.knownW3Domain(dir, { env: NO_ENV }).domain, PW3);
  const main = tmp(t);
  put(main, 'company-assistant/settings.json', { email: ['someone', D.DEFAULT_DOMAIN].join('@') });
  assert.equal(await D.ensureW3Domain?.(main, { env: NO_ENV, lookup: async () => assert.fail('主域名员工不查') }) ?? null, null);
  assert.equal(D.knownW3Domain(main, { env: NO_ENV }).domain, D.DEFAULT_DOMAIN);
});

// 最小假浏览器：合作方站点导航报解析不到；主域名门户直接已登录。
function fakeEdge(rec, { needLogin = false, jar = [], setCookies = [] } = {}) {
  return async () => {
    const listeners = new Set();
    let href = 'about:blank';
    const conn = {
      closed: false, on: f => listeners.add(f), off: f => listeners.delete(f), close() { conn.closed = true; },
      async send(method, params = {}) {
        if (method === 'Target.getTargets') return { result: { targetInfos: [{ targetId: 'T1', type: 'page', attached: false, browserContextId: 'D' }] } };
        if (method === 'Target.attachToTarget') return { result: { sessionId: 'S1' } };
        // 功能页（withPage）：临时上下文、读持久资料 Cookie、写进临时上下文、建页并附着。
        if (method === 'Target.createBrowserContext') return { result: { browserContextId: 'C1' } };
        if (method === 'Storage.getCookies') return { result: { cookies: jar } };
        if (method === 'Storage.setCookies') { setCookies.push(...params.cookies); return { result: {} }; }
        if (method === 'Target.createTarget') {
          setTimeout(() => { for (const f of listeners) f({ method: 'Target.attachedToTarget', params: { sessionId: 'S2', targetInfo: { targetId: 'T2', type: 'page', browserContextId: 'C1' } } }); }, 0);
          return { result: { targetId: 'T2' } };
        }
        if (method === 'Page.navigate') {
          if (/^https?:/.test(params.url)) rec.push(new URL(params.url).hostname); // 登录后清回空白页的那次不计
          if (params.url.includes(PW3)) { href = 'chrome-error://chromewebdata/'; return { result: { errorText: 'net::ERR_NAME_NOT_RESOLVED' } }; }
          href = params.url + 'next/index.html'; return { result: {} };
        }
        if (method === 'Runtime.evaluate') {
          if (params.awaitPromise) return { result: { result: { value: true } } };
          return { result: { result: { value: JSON.stringify({ pwd: needLogin, textLen: 400, href }) } } };
        }
        return { result: {} };
      },
    };
    const browser = { conn, closedFlag: false, mode: 'pipe', async close() { browser.closedFlag = true; conn.closed = true; return true; }, get closed() { return browser.closedFlag; } };
    return browser;
  };
}
function centerOf(dir, extra = {}) {
  const navs = [];
  const center = createW3LoginCenter({
    dataDir: dir, env: NO_ENV, logger: { info() {}, warn() {} }, launchBrowser: fakeEdge(navs, extra), edgePrecheck: () => '', detectDefaultBrowser: async () => null, probeXgate: async () => 'running',
    browserHolds: () => false, lifecycle: {}, pollMs: 5, judgeOpts: { pwdMs: 60, okMs: 30, strayMs: 200, budgetMs: 300 },
    portalUrl: () => portalUrl(D.knownW3Domain(dir, { env: NO_ENV }).domain, {}),
    // 与 main.js 同样的接线
    beforeVisit: () => D.ensureW3Domain?.(dir, { env: NO_ENV, lookup }),
    onUnresolved: host => D.fallbackOnUnresolved?.(dir, host, { env: NO_ENV, lookup }),
    ...extra,
  });
  return { center, navs };
}

test('② 登录窗打开合作方站点解析不到 → 记下回退、改用主域名重开一次并登上', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: partnerMail() });
  // 不经打开前补查，直接撞上解析失败（例如补查时合作方站点还能解析、之后才解析不到）
  const { center, navs } = centerOf(dir, { beforeVisit: null, loginMaxMs: 1500, loginAutomaticMs: 1500 });
  try {
    center.login({ via: 'edge' });
    const r = await center._loginPromise();
    assert.deepEqual(navs, ['w3.' + PW3, 'w3.' + D.DEFAULT_DOMAIN]);
    assert.equal(r.state, 'ok');
    assert.equal(autoOf(dir).autoFrom, 'dns-fallback');
  } finally { await center.stop(); }
});

test('② 后台确认同样回退，不报「网络不通」', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: partnerMail() });
  const { center, navs } = centerOf(dir, { beforeVisit: null, loginMaxMs: 1500, loginAutomaticMs: 1500 });
  try {
    const s = await center.check({ reason: 'user' });
    assert.notDeepEqual([s.state, s.reason], ['error', 'network']);
    assert.deepEqual(navs, ['w3.' + PW3, 'w3.' + D.DEFAULT_DOMAIN]);
  } finally { await center.stop(); }
});

test('①+② 运行中采到合作方邮箱：打开门户前补查，直接走主域名，不先撞错误页', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', {});
  await D.checkW3Fallback(dir, { env: NO_ENV, lookup }); // 启动：n/a
  put(dir, 'company-assistant/settings.json', { email: partnerMail() });
  const { center, navs } = centerOf(dir);
  try {
    await center.check({ reason: 'user' });
    assert.deepEqual(navs, ['w3.' + D.DEFAULT_DOMAIN]);
  } finally { await center.stop(); }
});

// 默认浏览器登录两条路径（第 3 轮审查 P1）：浏览器步启动前也要等同一次补查，按最新门户地址取回调域名。
function browserCenter(dir, extra = {}) {
  const asked = [];
  const { center, navs } = centerOf(dir, {
    openExternal: async () => {}, loginMaxMs: 1500, loginAutomaticMs: 1500,
    browserLogin: async o => { asked.push(o.domain); return { ok: false, reason: 'cancelled' }; },
    ...extra,
  });
  return { center, navs, asked };
}
const collectedAtRuntime = async dir => {
  put(dir, 'company-assistant/settings.json', {});
  await D.checkW3Fallback(dir, { env: NO_ENV, lookup }); // 启动：n/a
  put(dir, 'company-assistant/settings.json', { email: partnerMail() });
};

test('③ 新手链：免密需手登 → 转默认浏览器，回调域名用补查后的主域名', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  await collectedAtRuntime(dir);
  const { center, navs, asked } = browserCenter(dir, { needLogin: true });
  try {
    center.login({ source: 'onboarding' });
    await center._loginPromise();
    assert.deepEqual(navs, ['w3.' + D.DEFAULT_DOMAIN], '免密步已按主域名访问');
    assert.deepEqual(asked, [D.DEFAULT_DOMAIN]);
  } finally { await center.stop(); }
});

test('③ 直接点「用浏览器登录」：先等补查，再按主域名取回调域名', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  await collectedAtRuntime(dir);
  const { center, asked } = browserCenter(dir);
  try {
    center.login({ via: 'browser' });
    await center._loginPromise();
    assert.deepEqual(asked, [D.DEFAULT_DOMAIN]);
    assert.equal(autoOf(dir).autoFrom, 'dns-fallback');
  } finally { await center.stop(); }
});

test('③ 合作方站点能解析：浏览器步照旧用合作方域名', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  put(dir, 'company-assistant/settings.json', { email: partnerMail() });
  const { center, asked } = browserCenter(dir, { beforeVisit: () => D.ensureW3Domain(dir, { env: NO_ENV, lookup: async () => ({}) }) });
  try {
    center.login({ via: 'browser' });
    await center._loginPromise();
    assert.deepEqual(asked, [PW3]);
  } finally { await center.stop(); }
});

test('③ 一键配齐（跳过免密、直接默认浏览器）：先等补查，再按主域名取回调域名', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  await collectedAtRuntime(dir);
  const { center, asked } = browserCenter(dir);
  try {
    // 与 api-gateway:login-and-claim 同样的参数
    const r = await center.loginAndContinue('claim', async () => ({ ok: true }), { forceLogin: true, userInitiated: true, source: 'onboarding', skipSilent: true });
    assert.equal(r.ok, false);
    assert.deepEqual(asked, [D.DEFAULT_DOMAIN]);
  } finally { await center.stop(); }
});

test('④ 已登录后运行中才采到合作方邮箱：功能页先补查，照旧搬主域名单点 Cookie', { skip: !D.DEFAULT_DOMAIN }, async t => {
  const dir = tmp(t);
  await collectedAtRuntime(dir);
  const jar = [{ name: 'sso', value: 'v', domain: '.' + D.DEFAULT_DOMAIN, path: '/', secure: true, httpOnly: true, session: true }];
  const setCookies = [];
  const { center } = centerOf(dir, { jar, setCookies });
  try {
    const r = await center.withPage({ feature: 'x' }, async () => ({ ok: true }));
    assert.equal(r.ok, true);
    assert.deepEqual(setCookies.map(c => [c.name, c.domain]), [['sso', '.' + D.DEFAULT_DOMAIN]]);
  } finally { await center.stop(); }
});
