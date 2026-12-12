'use strict';
// 2026-11-29（任务书 A）：内源 /openxApi/* 匿名全锁之后的三件事——
//   L1 Pages 主路：检查更新、组件、回退、找完整包、收件机地址先读 Pages 全量索引 hub-index.json，读不到再降级；
// 全部用假 fetch，不连真内源、不拉起 Edge。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const openx = require('../core/app-update/openx-source');
const signing = require('../core/app-update/manifest-signing.js');
const CONFIG = require('../core/app-update/openx-config');
const tokenCache = require('../main/openx-token-cache');
const loginList = require('../main/openx-login-list');
const { createOpenxDownloadRecorder, buildApiRecordScript, recordWithToken } = require('../main/openx-download-recorder');
const { createReceiverAddress } = require('../core/feedback-receiver-address');

const ENV = { AI_HUB_OPENX: '1' };
const API = openx.DEFAULT_API;
const SITE = new URL(CONFIG.fileSite);
const FILE = new URL('openx-file/file/', 'https://file.' + SITE.hostname + '/').href;
const PAGES = new URL('gitbook/project/7938/ai-hub-index/_book/hub-index.json', CONFIG.fileSite).href;
const KEYS = crypto.generateKeyPairSync('ed25519');
const PUB = KEYS.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const PEM = KEYS.privateKey.export({ type: 'pkcs8', format: 'pem' });
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const UNAUTH = () => json({ code: '401', message: '未认证的请求', data: null });
const manifest = version => ({ schema: 1, product: 'x', version, notes: ['pages'], runtime: { electron: '41.2.0', native: {} },
  incremental: { file: `AIHubX-${version}-update.gz`, bytes: 14000, sha256: 'a'.repeat(64) } });
const RAW = {};
for (const v of ['5.6.151', '5.6.150']) RAW[v] = JSON.stringify(manifest(v), null, 2) + '\n';
const pkgs = (v, base) => [
  { id: base + 1, originalFileName: 'latest.json', url: `${FILE}${v}-latest.json`, tag: '' },
  { id: base + 2, originalFileName: 'latest.json.sig', url: `${FILE}${v}-latest.json.sig`, tag: '' },
  { id: base + 3, originalFileName: `AIHubX-${v}-update.gz`, url: `${FILE}AIHubX-${v}-update.gz`, tag: '增量' },
];
const INDEX = {
  schema: 1, product: 'AI HUB-Huawei', projectId: 7938, generatedAt: '2026-11-29T01:00:00+08:00',
  releases: [
    { id: 12892, version: 'v5.6.151', time: '2026-11-28T23:35:00+08:00', description: '…', binaryPackages: pkgs('5.6.151', 34810) },
    { id: 12880, version: 'ppt-doctor-2.0.7', time: '2026-11-28T20:00:00+08:00', binaryPackages: [{ id: 34700, originalFileName: 'PPTDoctor-2.0.7.zip', url: `${FILE}PPTDoctor-2.0.7.zip` }] },
    { id: 12870, version: 'feedback-receiver', time: '2026-11-28T10:00:00+08:00', binaryPackages: [{ id: 34600, originalFileName: 'feedback-receiver.json', url: `${FILE}feedback-receiver.json` }] },
    { id: 12860, version: 'v5.6.150', time: '2026-11-27T23:00:00+08:00', binaryPackages: [...pkgs('5.6.150', 34500),
      { id: 34599, originalFileName: 'AIHubX-Setup-5.6.150.exe', url: `${FILE}AIHubX-Setup-5.6.150.exe` }] },
  ],
};
// 内源：/openxApi/* 一律 401（11-28 的真实情况）；Pages 按 pages 参数回；附件匿名可下。
function site({ pages = 'ok', calls = [], index = 'unauth', byId = null } = {}) {
  return async (url, init = {}) => {
    url = String(url); calls.push({ url, auth: (init.headers && init.headers.Authorization) || '' });
    if (url === PAGES) {
      if (pages === 'ok') return json(INDEX);
      if (pages === '404') return new Response('<html>404 Not Found</html>', { status: 404 });
      if (pages === 'bad') return new Response('{"schema":1,"releases":[', { status: 200 });
      if (pages === 'html') return new Response('<!DOCTYPE html><title>确认</title>', { status: 200 });
      if (pages === 'offline') { const e = new TypeError('fetch failed'); e.cause = { code: 'ENOTFOUND' }; throw e; }
    }
    if (url === `${API}by_id?id=${CONFIG.indexReleaseId}` && index === 'ok') {
      return json({ code: '0', data: { version: 'hub-index', description: ['x', openx.INDEX_MARK, '12892 v5.6.151 2026-11-28T23:35:00+08:00'].join('\n') } });
    }
    if (url.startsWith(API + 'by_id') && byId) return byId(url, init);
    if (url.startsWith(API)) return UNAUTH();
    const m = /\/(5\.6\.\d+)-latest\.json(\.sig)?$/.exec(url);
    if (m) return new Response(m[2] ? signing.signManifest(RAW[m[1]], PEM) : RAW[m[1]], { status: 200 });
    if (url === `${FILE}feedback-receiver.json`) return json({ urls: ['http://10.1.2.3:18767'] });
    throw new Error('意外的请求 ' + url);
  };
}
const fresh = (extra = {}) => { openx._reset({ pagesUrl: PAGES, localVersion: '5.6.140', ...extra }); tokenCache.clear(); };
const fetchManifest = (fetchImpl, extra = {}) => openx.fetchManifest({ fetchImpl, validate: x => x, env: ENV, currentVersion: '5.6.140', publicKey: PUB, timeoutMs: 8000, ...extra });
const jwt = expSec => ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify({ sub: 'u', exp: expSec, n: crypto.randomBytes(6).toString('hex') })).toString('base64url'), 'sig'].join('.');

// —— L1 Pages 主路 ——
test('Pages 正常：检查更新读到新版清单，只读一次 Pages；手动检查只多查一次发布列表（by_project_id），不碰别的 /openxApi', async () => {
  fresh();
  const calls = [];
  const f = site({ calls });
  const r = await fetchManifest(f);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.manifest.version, '5.6.151');
  const hit = await openx.find({ file: 'AIHubX-5.6.151-update.gz', version: '5.6.151', fetchImpl: f, env: ENV });
  assert.equal(hit.releaseId, 12892);
  assert.equal(hit.packageId, 34813);               // 下载记账用的 releaseId / packageId 来自 Pages 索引
  assert.equal(calls.filter(c => c.url === PAGES).length, 1);
  // #579：手动检查（默认 allowLogin）会再兜底查一次发布列表（这里 401，回落 Pages）；除此之外不碰 /openxApi。
  assert.deepEqual(calls.filter(c => c.url.startsWith(API)).map(c => c.url.split('?')[0]), [API + 'by_project_id']);
  assert.equal(openx.diagnostics().pages.used, true);
});

test('Pages 正常：组件（PPT Doctor）、回退列表、完整安装包都走 Pages', async () => {
  fresh();
  const calls = [];
  const f = site({ calls });
  const comp = await openx.find({ file: 'PPTDoctor-2.0.7.zip', version: '2.0.7', release: 'ppt-doctor-2.0.7', fetchImpl: f, env: ENV });
  assert.equal(comp && comp.url, `${FILE}PPTDoctor-2.0.7.zip`);
  const list = await openx.listAppReleases({ fetchImpl: f, validate: x => x, publicKey: PUB, env: ENV });
  assert.equal(list.ok, true, list.reason);
  assert.deepEqual(list.versions.map(v => v.version), ['5.6.151', '5.6.150']);
  const full = await openx.findLatestFull({ fetchImpl: f, currentVersion: '5.6.140', env: ENV });
  assert.equal(full.ok, true, full.reason);
  assert.equal(full.file, 'AIHubX-Setup-5.6.150.exe');
  assert.equal(calls.filter(c => c.url.startsWith(API)).length, 0);
});

for (const [kind, why] of [['404', 'HTTP 404'], ['bad', '不是合法 JSON'], ['html', '网页']]) {
  test(`Pages ${kind} → 降到 by_id 版本索引（索引匿名可读时照常查到）`, async () => {
    fresh();
    const calls = [];
    const f = site({ pages: kind, index: 'ok', calls, byId: url => (url.endsWith('id=12892') ? json({ code: '0', data: { version: 'v5.6.151', binaryPackages: pkgs('5.6.151', 34810) } }) : UNAUTH()) });
    const r = await fetchManifest(f);
    assert.equal(r.ok, true, r.reason);
    assert.ok(calls.some(c => c.url === `${API}by_id?id=${CONFIG.indexReleaseId}`));
    assert.match(openx.diagnostics().pages.reason, new RegExp(why));
  });
}

test('正式地址写进配置且通过域名白名单', () => {
  openx._reset();
  assert.match(CONFIG.pagesIndexUrl, /\/gitbook\/project\/7938\/.+\/_book\/hub-index\.json$/);
  assert.equal(openx.pagesUrlFor(7938, {}, CONFIG), CONFIG.pagesIndexUrl);
});

test('Pages releases 为空 → 不报错，降到 by_id 版本索引', async () => {
  fresh();
  const f0 = site({ index: 'ok', byId: url => (url.endsWith('id=12892') ? json({ code: '0', data: { version: 'v5.6.151', binaryPackages: pkgs('5.6.151', 34810) } }) : UNAUTH()) });
  const f = async (url, init) => (String(url) === PAGES ? json({ ...INDEX, releases: [] }) : f0(url, init));
  const r = await fetchManifest(f);
  assert.equal(r.ok, true, r.reason);
  assert.match(openx.diagnostics().pages.reason, /空的/);
});

test('Pages 里没有比本机新的程序版本 → 后台检查：试老路但不开 Edge，以 Pages 为准、平静返回', async () => {
  fresh({ localVersion: '5.6.151' });
  let edge = 0;
  openx.setLoginLister(async () => { edge += 1; return { ok: false, reason: 'x' }; });
  const calls = [];
  const r = await fetchManifest(site({ calls }), { currentVersion: '5.6.151', allowLogin: false });
  assert.equal(edge, 0);
  assert.ok(calls.some(c => c.url.startsWith(API)));   // 试过老路
  assert.equal(r.ok, true, r.reason);                   // 以 Pages 为准：读到本机同版清单
  assert.equal(r.manifest.version, '5.6.151');
  assert.equal(openx.diagnostics().pages.used, true);
});

test('Pages 没跟上发版、老路查到更新的程序版本 → 用老路', async () => {
  fresh({ localVersion: '5.6.151' });
  const f0 = site({ byId: url => (url.endsWith(`id=${CONFIG.indexReleaseId}`)
    ? json({ code: '0', data: { version: 'hub-index', description: ['x', openx.INDEX_MARK, '12900 v5.6.152 2026-11-29T00:30:00+08:00'].join('\n') } }) : UNAUTH()) });
  const hit = await openx.find({ file: 'AIHubX-5.6.152-update.gz', version: '5.6.152', fetchImpl: f0, env: ENV }).catch(() => null);
  assert.equal(hit, null);                              // 老路的 by_id 详情 401，但列表来自老路
  assert.equal(openx.diagnostics().pages.used, false);
});

test('Pages 读不到且 /openxApi 全锁、没有登录兜底 → 如实报「要求登录」', async () => {
  fresh();
  const r = await fetchManifest(site({ pages: '404' }));
  assert.equal(r.ok, false);
  assert.equal(r.auth, true);
});

test('不在公司网络（Pages 域名解析不到）→ 直接按离线报，不再请求 /openxApi', async () => {
  fresh();
  const calls = [];
  const r = await fetchManifest(site({ pages: 'offline', calls }));
  assert.equal(r.ok, false);
  assert.equal(r.offline, true);
  assert.equal(calls.filter(c => c.url.startsWith(API)).length, 0);
});

test('Pages 索引是别的项目的 → 不采用', () => {
  assert.throws(() => openx.parsePagesIndex({ ...INDEX, projectId: 8214 }, 7938), /不是本项目/);
  assert.throws(() => openx.parsePagesIndex({ schema: 2, releases: [] }, 7938), /格式不对/);
  assert.throws(() => openx.parsePagesIndex({ schema: 1, releases: [{ id: 'x', version: 'v1' }] }, 7938), /空的/);
});

test('地址：配置为空时不走 Pages；环境变量可覆盖，写 0 关掉', () => {
  openx._reset();
  assert.equal(openx.pagesUrlFor(7938, {}, { ...CONFIG, pagesIndexUrl: '' }), '');
  assert.equal(openx.pagesUrlFor(7938, {}, { ...CONFIG, pagesIndexUrl: PAGES }), PAGES);
  assert.equal(openx.pagesUrlFor(7938, {}, { ...CONFIG, pagesIndexUrl: 'https://evil.example.com/x.json' }), '');   // 只认内源域名
  assert.equal(openx.pagesUrlFor(8214, {}, { ...CONFIG, pagesIndexUrlByProject: { 8214: PAGES } }), PAGES);
  assert.equal(openx.pagesUrlFor(7938, { AI_HUB_OPENX_PAGES_URL: 'http://127.0.0.1:9/i.json' }, CONFIG), 'http://127.0.0.1:9/i.json');
  assert.equal(openx.pagesUrlFor(7938, { AI_HUB_OPENX_PAGES_URL: '0' }, { ...CONFIG, pagesIndexUrl: PAGES }), '');
});

test('收件机地址：先读 Pages 索引里的 feedback-receiver 附件，不调 by_id', async () => {
  fresh();
  const calls = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-pages-recv-'));
  try {
    const ra = createReceiverAddress({ dataDir: dir, fetchImpl: site({ calls }), config: { ...CONFIG } });
    const r = await ra.resolve();
    assert.deepEqual(r.urls, ['http://10.1.2.3:18767']);
    assert.equal(r.from, 'openx');
    assert.equal(calls.filter(c => c.url.startsWith(API)).length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('口令缓存：按 JWT exp 到期；到期前 1 分钟就不用；不认形状不对的', () => {
  tokenCache.clear();
  const now = Date.now();
  assert.equal(tokenCache.remember(jwt(Math.floor(now / 1000) + 3600), now), true);
  assert.ok(tokenCache.get(now));
  assert.equal(tokenCache.get(now + 3600 * 1000 - 30 * 1000), '');
  assert.equal(tokenCache.remember(jwt(Math.floor(now / 1000) + 30), now), false);   // 30 秒后就到期，不收
  assert.equal(tokenCache.remember('a b', now), false);
  tokenCache.clear();
});

test('有口令：匿名 by_id 要求登录时带 Bearer 取组件详情（不开 Edge）；口令被拒作废缓存', async () => {
  fresh({ pagesUrl: '' });
  const calls = [];
  const tok = jwt(Math.floor(Date.now() / 1000) + 3600);
  const f = async (url, init = {}) => {
    url = String(url); const auth = (init.headers && init.headers.Authorization) || '';
    calls.push({ url, auth });
    if (url === `${API}by_id?id=${CONFIG.indexReleaseId}`) return json({ code: '0', data: { version: 'hub-index', description: ['x', openx.INDEX_MARK, '12892 v5.6.151 2026-11-28', '12880 ppt-doctor-2.0.7 2026-11-28'].join('\n') } });
    if (url === `${API}by_id?id=12880`) return auth === 'Bearer ' + tok ? json({ code: '0', data: { version: 'ppt-doctor-2.0.7', binaryPackages: INDEX.releases[1].binaryPackages } }) : UNAUTH();
    return UNAUTH();
  };
  openx.setAuthJson(loginList.createOpenxAuthJson({ fetchImpl: f }));
  let edgeRuns = 0;
  openx.setLoginLister(async () => { edgeRuns += 1; return { ok: false, reason: '不该开 Edge' }; });
  tokenCache.remember(tok);
  const hit = await openx.find({ file: 'PPTDoctor-2.0.7.zip', version: '2.0.7', release: 'ppt-doctor-2.0.7', fetchImpl: f, env: ENV });
  assert.equal(hit && hit.releaseId, 12880);
  assert.equal(edgeRuns, 0);
  const authJson = loginList.createOpenxAuthJson({ fetchImpl: async () => UNAUTH() });
  assert.equal(await authJson(`${API}by_id?id=1`), null);
  assert.equal(tokenCache.has(), false);
});

test('借登录预算放宽到 45 秒', () => {
  assert.equal(openx.LOGIN_BUDGET_MS, 45000);
});

// —— 下载记账 ——
test('记账：有内存口令 → 带 Bearer 调 is_login_w3 + download1（不跟随跳转），不开 Edge', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-token-'));
  const seen = [];
  let edge = 0;
  try {
    const recorder = createOpenxDownloadRecorder({
      dataDir: dir, env: ENV, logger: {}, getToken: () => 'TKN', clearToken: () => {},
      tokenFetchImpl: async (url, init = {}) => {
        seen.push({ url: String(url), auth: init.headers && init.headers.Authorization, redirect: init.redirect });
        if (/is_login_w3/.test(url)) return json({ code: '0', data: true });
        if (/download1/.test(url)) return new Response(null, { status: 302, headers: { location: FILE + 'x.gz' } });
        throw new Error('意外 ' + url);
      },
      runSession: async () => { edge += 1; return { ok: false, reason: '不该开 Edge' }; },
    });
    const r = await recorder.record({ version: '5.6.151', releaseId: 12892, packageId: 34813, pageUrl: SITE.origin + '/demo-project/download', file: 'AIHubX-5.6.151-update.gz' });
    assert.equal(r.status, 'recorded');
    assert.equal(r.method, 'token-download1');
    assert.equal(edge, 0);
    assert.ok(seen.every(s => s.auth === 'Bearer TKN'));
    assert.equal(seen.find(s => /download1/.test(s.url)).redirect, 'manual');
    assert.match(seen.find(s => /download1/.test(s.url)).url, /releaseId=12892&packageId=34813/);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, 'app-update', 'openx-download-record.json'), 'utf8'), /TKN/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('记账：口令被拒 → 作废口令、照旧开无头 Edge 记', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-token-'));
  let cleared = 0, edge = 0;
  try {
    const recorder = createOpenxDownloadRecorder({
      dataDir: dir, env: ENV, logger: {}, getToken: () => 'OLD', clearToken: () => { cleared += 1; },
      tokenFetchImpl: async () => UNAUTH(),
      runSession: async () => { edge += 1; return { ok: true, method: 'api-download1' }; },
    });
    const r = await recorder.record({ version: '5.6.151', releaseId: 12892, packageId: 34813, pageUrl: SITE.origin + '/demo-project/download' });
    assert.equal(r.status, 'recorded');
    assert.equal(cleared, 1);
    assert.equal(edge, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('记账：外链包（urlSource=0）带 Bearer POST log1', async () => {
  const seen = [];
  const r = await recordWithToken({ releaseId: 1, packageId: 2, projectId: 7938, urlSource: 0, releaseVersion: 'v5.6.151' }, {
    token: 'TKN',
    fetchImpl: async (url, init = {}) => {
      seen.push({ url: String(url), method: init.method || 'GET', auth: init.headers.Authorization, body: init.body });
      return /is_login_w3/.test(url) ? json({ code: '0', data: true }) : json({ code: '0', data: null });
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.method, 'token-log1');
  const post = seen.find(s => /log1/.test(s.url));
  assert.equal(post.method, 'POST');
  assert.equal(post.auth, 'Bearer TKN');
  assert.deepEqual(JSON.parse(post.body), { version: 'v5.6.151', releaseId: 1, packageId: 2, projectId: 7938 });
});

test('记账页面脚本：is_login_w3 / download1 带 localStorage 里的 Bearer，口令随结果带回给主进程', async () => {
  const seen = [];
  const ctx = {
    localStorage: { getItem: k => (k === 'token' ? 'PAGE-TKN' : null) }, sessionStorage: { getItem: () => null },
    AbortController,
    fetch: async (url, init = {}) => {
      seen.push({ url, auth: init.headers && init.headers.Authorization });
      if (/is_login_w3/.test(url)) return { ok: true, status: 200, json: async () => ({ code: '0', data: true }) };
      return { ok: false, status: 0, type: 'opaqueredirect', headers: { get: () => '' } };
    },
  };
  const value = await vm.runInNewContext(buildApiRecordScript({ releaseId: 12892, packageId: 34813 }), ctx);
  assert.equal(value.ok, true);
  assert.equal(value.token, 'PAGE-TKN');
  assert.ok(seen.length >= 2 && seen.every(s => s.auth === 'Bearer PAGE-TKN'));
});

// —— 2026-11-29 Antigravity 审查修复（#1 #2 #3 #5）——
const fakeAuth = (map, state = { token: true }) => {
  const fn = async url => (state.token && map[String(url)] ? map[String(url)] : null);
  fn.hasToken = () => state.token;
  return fn;
};

test('审查 #1：Pages 没有比本机新的版本、匿名老路也 401 → 带内存口令查列表（不开 Edge），查到更新的就用它', async () => {
  fresh({ localVersion: '5.6.151' });
  const seen = [];
  openx.setAuthJson(fakeAuth({}));
  openx.setLoginLister(async args => {
    seen.push(args);
    return { ok: true, records: [{ id: 12900, version: 'v5.6.152', releaseTime: '2026-11-29T00:30:00+08:00' }],
      details: [{ id: 12900, version: 'v5.6.152', binaryPackages: [{ id: 35001, originalFileName: 'AIHubX-5.6.152-update.gz', url: `${FILE}AIHubX-5.6.152-update.gz` }] }] };
  });
  const hit = await openx.find({ file: 'AIHubX-5.6.152-update.gz', version: '5.6.152', fetchImpl: site(), env: ENV });
  assert.equal(hit && hit.releaseId, 12900);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].tokenOnly, true);
  assert.equal(openx.diagnostics().pages.used, false);
});

test('三方评审 P1：Pages 陈旧 + 手动检查 → 继续借登录；登录查到更新的就用，没查到才回落 Pages', async () => {
  // 登录也没有更新的：借过一次登录（不是 tokenOnly），回落 Pages、平静返回
  fresh({ localVersion: '5.6.151' });
  const seen = [];
  openx.setLoginLister(async args => { seen.push(args); return { ok: false, reason: 'Edge 里还没登录内源' }; });
  const r = await fetchManifest(site(), { currentVersion: '5.6.151' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(seen.length, 1);
  assert.notEqual(seen[0].tokenOnly, true);
  assert.equal(openx.diagnostics().pages.used, true);
  // 登录查到 5.6.152：用登录的结果（Pages 没跟上发版时不误报「已是最新」）
  fresh({ localVersion: '5.6.151' });
  openx.setLoginLister(async () => ({ ok: true, records: [{ id: 12900, version: 'v5.6.152', releaseTime: '2026-11-29T00:30:00+08:00' }], details: [] }));
  await fetchManifest(site(), { currentVersion: '5.6.151' }).catch(() => null);
  assert.equal(openx.diagnostics().pages.used, false);
  // 后台检查（allowLogin:false）：不借登录
  fresh({ localVersion: '5.6.151' });
  let bg = 0;
  openx.setLoginLister(async () => { bg += 1; return { ok: false, reason: 'x' }; });
  await fetchManifest(site(), { currentVersion: '5.6.151', allowLogin: false });
  assert.equal(bg, 0);
});

test('审查 #2：口令作废后，10 分钟内的登录结果不再复用，真的重新登录拿口令', async () => {
  fresh({ pagesUrl: '' });
  const st = { token: false };
  let logins = 0;
  const detail = id => ({ version: `v5.6.${id}`, binaryPackages: [{ id: id * 10, originalFileName: `f${id}.gz`, url: `${FILE}f${id}.gz` }] });
  openx.setAuthJson(fakeAuth({ [`${API}by_id?id=1`]: detail(1), [`${API}by_id?id=2`]: detail(2) }, st));
  openx.setLoginLister(async () => { logins += 1; st.token = true; return { ok: true, records: [{ id: 9, version: 'v5.6.1', releaseTime: '' }], details: [] }; });
  const f = async () => UNAUTH();
  assert.equal((await openx.detailOf({ id: 1, version: 'v5.6.1' }, { fetchImpl: f, api: API, timeoutMs: 3000 }))[0].id, 10);
  assert.equal(logins, 1);
  st.token = false;
  assert.equal((await openx.detailOf({ id: 2, version: 'v5.6.2' }, { fetchImpl: f, api: API, timeoutMs: 3000 }))[0].id, 20);
  assert.equal(logins, 2);
});

test('审查 #3：版本索引（loadIndex）与收件机地址的 by_id 要求登录时用内存口令，不开 Edge', async () => {
  fresh({ pagesUrl: '' });
  let edge = 0;
  openx.setLoginLister(async () => { edge += 1; return { ok: false, reason: 'x' }; });
  const indexUrl = `${API}by_id?id=${CONFIG.indexReleaseId}`;
  openx.setAuthJson(fakeAuth({
    [indexUrl]: { version: 'hub-index', description: ['x', openx.INDEX_MARK, '12892 v5.6.151 2026-11-28', '12870 feedback-receiver 2026-11-28'].join('\n') },
    [`${API}by_id?id=12870`]: { version: 'feedback-receiver', binaryPackages: INDEX.releases[2].binaryPackages },
  }));
  const f = async url => (String(url) === `${FILE}feedback-receiver.json` ? json({ urls: ['http://10.1.2.3:18767'] }) : UNAUTH());
  const recs = await openx.loadIndex({ fetchImpl: f, api: API, timeoutMs: 3000, indexId: CONFIG.indexReleaseId });
  assert.equal(recs.length, 2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-recv-token-'));
  try {
    const r = await createReceiverAddress({ dataDir: dir, fetchImpl: f, config: { ...CONFIG } }).resolve();
    assert.deepEqual(r.urls, ['http://10.1.2.3:18767']);
    assert.equal(edge, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('审查 #5：is_login_w3 回网关确认页（200 HTML）→ 不算记上，退回 Edge', async () => {
  const r = await recordWithToken({ releaseId: 1, packageId: 2 }, { token: 'TKN', fetchImpl: async url => (
    /is_login_w3/.test(url) ? new Response('<html>确认访问</html>', { status: 200, headers: { 'content-type': 'text/html' } })
      : new Response(null, { status: 302, headers: { location: 'https://gw/confirm' } })) });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'token-login-check-failed');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-gw-'));
  let edge = 0;
  try {
    const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, getToken: () => 'TKN', clearToken: () => {},
      tokenFetchImpl: async () => new Response('<html></html>', { status: 200 }),
      runSession: async () => { edge += 1; return { ok: true, method: 'api-download1' }; } });
    const out = await recorder.record({ version: '5.6.151', releaseId: 1, packageId: 2, pageUrl: SITE.origin + '/demo-project/download' });
    assert.equal(out.method, 'api-download1');
    assert.equal(edge, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// —— 2026-11-29 负责人 #33：复制 Edge 登录态没登上 → 全新空白配置再试一次 ——
test('记账补记：第二次起用全新空白配置', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-blank-'));
  const blanks = [];
  try {
    const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, getToken: () => '', resumeDelayMs: 0,
      runSession: async (_t, opts) => { blanks.push(!!opts.blankProfile); return blanks.length === 1 ? { ok: false, transient: true, reason: '需要登录' } : { ok: true, method: 'api-download1' }; } });
    await recorder.record({ version: '5.6.151', releaseId: 1, packageId: 2, pageUrl: SITE.origin + '/demo-project/download' });
    await recorder.resumePending({ delayMs: 0 });
    assert.deepEqual(blanks, [false, true]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// —— 任务书 A2：全局内源凭证 ——
const { createOpenxCredential } = require('../main/openx-credential');
const { downloadWithFallback, onOpenxDownloadSuccess } = require('../core/app-update/downloader');
const fakeEdge = ({ copyOk = false, blankOk = true, delayMs = 0, token = () => jwt(Math.floor(Date.now() / 1000) + 3600), error = '' } = {}) => {
  const runs = [];
  const fn = async opts => {
    runs.push(opts.copyLoginState);
    if (delayMs) await new Promise(r => setTimeout(r, delayMs));
    if (error) return { ok: false, error };
    const ok = opts.copyLoginState ? copyOk : blankOk;
    return ok ? { ok: true, value: { token: token() } } : { ok: false, needsLogin: true, error: '需要登录（停在 login）' };
  };
  fn.runs = runs;
  return fn;
};
const mkCred = (edge, extra = {}) => createOpenxCredential({ env: ENV, logger: {}, runInEdge: edge, findEdgeFn: () => 'edge.exe',
  pageUrl: () => SITE.origin + '/demo-project/download', enabled: () => true, ...extra });

test('凭证：并发 10 个 getToken 只开一次 Edge，之后有缓存不再开', async () => {
  tokenCache.clear();
  const edge = fakeEdge({ copyOk: true, delayMs: 30 });
  const c = mkCred(edge);
  const toks = await Promise.all(Array.from({ length: 10 }, () => c.getToken({ reason: 'test' })));
  assert.equal(new Set(toks).size, 1);
  assert.ok(toks[0]);
  assert.deepEqual(edge.runs, [true]);
  await c.getToken();
  assert.deepEqual(edge.runs, [true]);
  tokenCache.clear();
});

test('凭证：复制登录态拿不到 → 全新空白配置；网络错误页不再试空白配置', async () => {
  tokenCache.clear();
  const edge = fakeEdge({ copyOk: false, blankOk: true });
  assert.ok(await mkCred(edge).getToken());
  assert.deepEqual(edge.runs, [true, false]);
  tokenCache.clear();
  const bad = fakeEdge({ error: '页面没有打开（停在 Edge 的错误页，ERR_NAME_NOT_RESOLVED）' });
  assert.equal(await mkCred(bad).getToken(), null);
  assert.deepEqual(bad.runs, [true]);
});

test('凭证：都失败 → null + 人话原因，5 分钟冷却；手动操作不受冷却', async () => {
  tokenCache.clear();
  let t = Date.now();
  const edge = fakeEdge({ copyOk: false, blankOk: false });
  const c = mkCred(edge, { now: () => t });
  assert.equal(await c.getToken(), null);
  assert.match(c.failure().reason, /复制登录态.*空白配置/);
  assert.equal(edge.runs.length, 2);
  assert.equal(await c.getToken(), null);                 // 冷却中：不开 Edge
  assert.equal(edge.runs.length, 2);
  await c.getToken({ interactive: true });                // 手动：照开
  assert.equal(edge.runs.length, 4);
  t += 5 * 60 * 1000 + 1;
  await c.getToken();
  assert.equal(edge.runs.length, 6);
});

test('凭证：过期（离 exp 不到 5 分钟）或遇 401 → 作废重取', async () => {
  tokenCache.clear();
  let n = 0;
  const edge = fakeEdge({ copyOk: true, token: () => jwt(Math.floor(Date.now() / 1000) + 3600 + (n += 1)) });
  const c = mkCred(edge);
  assert.equal(tokenCache.remember(jwt(Math.floor(Date.now() / 1000) + 200)), false);   // 只剩 200 秒：当作已过期
  await c.getToken();
  assert.equal(edge.runs.length, 1);
  const first = tokenCache.get();
  const seen = [];
  const f = async (url, init) => { seen.push(init.headers.Authorization); return seen.length === 1 ? UNAUTH() : json({ code: '0', data: { ok: 1 } }); };
  const r = await c.fetchJson(f, `${API}by_id?id=1`, { reason: 'test' });
  assert.equal(r.ok, true);
  assert.equal(edge.runs.length, 2);
  assert.equal(seen[0], 'Bearer ' + first);
  assert.notEqual(seen[0], seen[1]);
  tokenCache.clear();
});

test('借登录查列表：口令统一向凭证要，带 Bearer 在主进程查；tokenOnly 不开 Edge；结果里没有口令', async () => {
  tokenCache.clear();
  const edge = fakeEdge({ copyOk: true });
  const c = mkCred(edge);
  const fetchImpl = async (url, init = {}) => {
    if (!/^Bearer eyJ/.test((init.headers && init.headers.Authorization) || '')) return UNAUTH();
    if (/by_project_id/.test(url)) return json({ code: '0', data: { total: 1, name: 'demo-project', records: [{ id: 12892, version: 'v5.6.151', releaseTime: '2026-11-28' }] } });
    if (/by_id\?id=12892/.test(url)) return json({ code: '0', data: { version: 'v5.6.151', binaryPackages: pkgs('5.6.151', 34810) } });
    return UNAUTH();
  };
  const lister = loginList.createOpenxLoginLister({ env: ENV, logger: {}, credential: c, fetchImpl });
  assert.equal((await lister({ projectId: 7938, tokenOnly: true })).ok, false);
  assert.equal(edge.runs.length, 0);
  const r = await lister({ projectId: 7938 });
  assert.equal(r.ok, true);
  assert.equal(r.details.length, 1);
  assert.doesNotMatch(JSON.stringify(r), /eyJ/);
  assert.equal(edge.runs.length, 1);
  await lister({ projectId: 7938 });
  assert.equal(edge.runs.length, 1);                      // 全局复用
  tokenCache.clear();
});

test('按需：「别处拿到口令」触发的补记和后台静默检查都不开 Edge；拿不到口令的待补记留在队列、不算失败次数', async () => {
  tokenCache.clear();
  const edge = fakeEdge({ copyOk: true });
  const c = mkCred(edge);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cred-start-'));
  try {
    fs.mkdirSync(path.join(dir, 'app-update'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'app-update', 'openx-download-record.json'), JSON.stringify({ version: 1, recorded: {},
      pendingQueue: [{ version: '5.6.151', releaseVersion: 'v5.6.151', releaseId: 1, packageId: 2, pageUrl: SITE.origin + '/x/download', queuedAt: Date.now(), attempts: 0 }] }));
    const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: c, tokenFetchImpl: async () => UNAUTH() });
    const r = await recorder.resumePending({ delayMs: 0, acquire: false });
    assert.equal(r.status, 'failed');
    assert.equal(recorder.statusFor('5.6.151').status, 'pending');
    assert.equal(recorder.diagnostics().pending.attempts, 0);
    recorder.dispose();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  fresh({ pagesUrl: '' });
  openx.setLoginLister(loginList.createOpenxLoginLister({ env: ENV, logger: {}, credential: c, fetchImpl: async () => UNAUTH() }));
  const m = await fetchManifest(site(), { allowLogin: false });
  assert.equal(m.ok, false);
  assert.equal(edge.runs.length, 0);
});

test('PPT Doctor 下载：Pages 拿地址 → 匿名下载 → 后台记账（拿不到口令先进队列，之后别处拿到口令就补记）', async () => {
  fresh();
  tokenCache.clear();
  const zip = Buffer.from('ppt-doctor-zip-content');
  const expectFile = { file: 'PPTDoctor-2.0.7.zip', bytes: zip.length, sha256: crypto.createHash('sha256').update(zip).digest('hex') };
  const calls = [];
  const base = site({ calls });
  const fetchImpl = async (url, init = {}) => {
    if (String(url) !== `${FILE}PPTDoctor-2.0.7.zip`) return base(url, init);
    calls.push({ url: String(url), auth: (init.headers && init.headers.Authorization) || '' });
    return new Response(zip, { status: 200, headers: { 'content-length': String(zip.length) } });
  };
  const events = [];
  const off = onOpenxDownloadSuccess(e => events.push(e));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ppt-pages-'));
  try {
    const r = await downloadWithFallback({ sources: [], version: '2.0.7', expect: expectFile, dest: path.join(dir, expectFile.file), fetchImpl,
      openx: { env: ENV, release: 'ppt-doctor-2.0.7' } });
    assert.equal(r.ok, true, JSON.stringify(r.attempts));
    assert.equal(calls.filter(c => c.url.startsWith(API)).length, 0);                       // 没碰要登录的接口
    assert.equal(calls.find(c => c.url.endsWith('PPTDoctor-2.0.7.zip')).auth, '');           // 匿名下载
    assert.equal(events.length, 1);
    assert.equal(events[0].releaseId, 12880);
    assert.equal(events[0].packageId, 34700);
    const edge = fakeEdge({ copyOk: false, blankOk: false });
    const c = mkCred(edge);
    const recorded = [];
    let sessions = 0;
    const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: c,
      runSession: async () => { sessions += 1; return { ok: false, transient: true, reason: '需要登录（停在 login）' }; },
      tokenFetchImpl: async (url, init) => {
        recorded.push({ url: String(url), auth: init.headers.Authorization });
        return /is_login_w3/.test(url) ? json({ code: '0', data: true }) : new Response(null, { status: 302 });
      } });
    const item = { ...events[0], kind: 'component' };
    const first = await recorder.record(item);
    assert.equal(first.status, 'failed');
    assert.equal(sessions, 1);                                                               // 当次在 Edge 下载页记，没登上
    assert.equal(recorder.statusFor(item).status, 'pending');
    await mkCred(fakeEdge({ copyOk: true })).getToken();
    const later = await recorder.resumePending({ delayMs: 0 });
    assert.equal(later.status, 'recorded');
    assert.ok(recorded.some(x => /download1\?releaseId=12880&packageId=34700/.test(x.url) && /^Bearer /.test(x.auth)));
    recorder.dispose();
  } finally { off(); fs.rmSync(dir, { recursive: true, force: true }); tokenCache.clear(); }
});

test('拿到口令时通知订阅者（记账器据此补记）', async () => {
  tokenCache.clear();
  const c = mkCred(fakeEdge({ copyOk: true }));
  let hits = 0;
  c.onToken(() => { hits += 1; });
  await c.getToken();
  assert.equal(hits, 1);
  tokenCache.clear();
});

test('按需：只读的下载源状态（find login:false）不为它开 Edge', async () => {
  fresh({ pagesUrl: '' });
  let calls = 0;
  openx.setLoginLister(async () => { calls += 1; return { ok: false, reason: 'x' }; });
  const hit = await openx.find({ file: 'PPTDoctor-2.0.7.zip', version: '2.0.7', release: 'ppt-doctor-2.0.7', fetchImpl: site(), env: ENV, login: false });
  assert.equal(hit, null);
  assert.equal(calls, 0);
});

// 根因（本机 Electron 41 探针实测）：net.fetch 在 redirect:'manual' 下遇 302 抛「Redirect was cancelled」，请求其实已到内源、已记上。
const electronManualFetch = counter => async (url, init = {}) => {
  if (/is_login_w3/.test(url)) return json({ code: '0', data: true });
  if (/download1/.test(url)) { counter.d1 += 1; if (init.redirect === 'manual') throw new TypeError('Redirect was cancelled'); return new Response('x', { status: 200 }); }
  throw new Error('意外 ' + url);
};
test('记账：有口令 → download1 只调 1 次、Edge 启动 0 次（Electron manual 跳转抛「Redirect was cancelled」也算记上）', async () => {
  for (const withCred of [false, true]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-dup-'));
    const counter = { d1: 0 };
    let edge = 0;
    const edgeRun = fakeEdge({ copyOk: true });
    try {
      const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, getToken: () => 'TKN', clearToken: () => {},
        tokenFetchImpl: electronManualFetch(counter),
        ...(withCred ? { credential: mkCred(edgeRun) } : { runSession: async () => { edge += 1; return { ok: true, method: 'api-download1' }; } }) });
      const r = await recorder.record({ version: '5.6.151', releaseId: 12892, packageId: 34813, pageUrl: SITE.origin + '/demo-project/download' });
      assert.equal(r.status, 'recorded');
      assert.equal(r.method, 'token-download1');
      assert.equal(counter.d1, 1);
      assert.equal(edge + edgeRun.runs.length, 0);
      // 再触发一次补记 / 再记同一版：不再调 download1
      await recorder.resumePending({ delayMs: 0 });
      await recorder.record({ version: '5.6.151', releaseId: 12892, packageId: 34813, pageUrl: SITE.origin + '/demo-project/download' });
      assert.equal(counter.d1, 1);
      recorder.dispose();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

// —— 2026-11-29 三方评审第二轮（负责人 #72 清单）——
test('评审 #2：401 后重取——复制配置带回刚被拒的旧口令不算拿到，接着试空白配置', async () => {
  tokenCache.clear();
  const OLD = jwt(Math.floor(Date.now() / 1000) + 3600), NEW = jwt(Math.floor(Date.now() / 1000) + 3600);
  const runs = [];
  const edge = async opts => { runs.push(opts.copyLoginState); return { ok: true, value: { token: opts.copyLoginState ? OLD : NEW } }; };
  const c = mkCred(edge);
  tokenCache.remember(OLD);
  const f = async (url, init) => (init.headers.Authorization === 'Bearer ' + NEW ? json({ code: '0', data: { ok: 1 } }) : UNAUTH());
  const r = await c.fetchJson(f, `${API}by_id?id=1`, { reason: 'test' });
  assert.equal(r.ok, true);
  assert.deepEqual(runs, [true, false]);
  assert.equal(tokenCache.get(), NEW);
  tokenCache.clear();
});

test('评审 #3：列表成功但详情被拒 → 向外传播、统一重取一次口令', async () => {
  tokenCache.clear();
  const A = jwt(Math.floor(Date.now() / 1000) + 3600);
  const edge = fakeEdge({ copyOk: true });
  const c = mkCred(edge);
  tokenCache.remember(A);
  const fetchImpl = async (url, init = {}) => {
    const auth = (init.headers && init.headers.Authorization) || '';
    if (/by_project_id/.test(url)) return auth ? json({ code: '0', data: { total: 1, records: [{ id: 12892, version: 'v5.6.151', releaseTime: '' }] } }) : UNAUTH();
    if (/by_id/.test(url)) return auth && auth !== 'Bearer ' + A ? json({ code: '0', data: { version: 'v5.6.151', binaryPackages: pkgs('5.6.151', 34810) } }) : UNAUTH();
    return UNAUTH();
  };
  const r = await loginList.createOpenxLoginLister({ env: ENV, logger: {}, credential: c, fetchImpl })({ projectId: 7938 });
  assert.equal(r.ok, true);
  assert.equal(r.details.length, 1);
  assert.equal(edge.runs.length, 1);
  tokenCache.clear();
});

test('评审 #4：force 重取只清自己用过的旧口令，别人刚取到的新口令照用、不再开 Edge', async () => {
  tokenCache.clear();
  const edge = fakeEdge({ copyOk: true });
  const c = mkCred(edge);
  const NEW = jwt(Math.floor(Date.now() / 1000) + 3600);
  tokenCache.remember(NEW);
  assert.equal(await c.getToken({ force: true, exclude: jwt(Math.floor(Date.now() / 1000) + 3600) }), NEW);
  assert.equal(edge.runs.length, 0);
  tokenCache.clear();
});

test('评审 #5：启动补记里没有附件 id 的待补记项，没有口令就留队、不走旧 Edge 会话；手动完整包记账并上附件编号', async () => {
  tokenCache.clear();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-noid-'));
  let edge = 0;
  try {
    fs.mkdirSync(path.join(dir, 'app-update'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'app-update', 'openx-download-record.json'), JSON.stringify({ version: 1, recorded: {},
      pendingQueue: [{ version: '5.6.150', releaseVersion: 'v5.6.150', pageUrl: SITE.origin + '/x/download', queuedAt: Date.now(), attempts: 0 }] }));
    const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: mkCred(fakeEdge({ copyOk: true })),
      runSession: async () => { edge += 1; return { ok: true }; } });
    await recorder.resumePending({ delayMs: 0 });
    assert.equal(edge, 0);
    assert.equal(recorder.statusFor('5.6.150').status, 'pending');
    recorder.dispose();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const { mergeManualMeta } = require('../main/app-update-controller');
  const full = { version: '5.6.150', file: 'AIHubX-Setup-5.6.150.exe', releaseId: 12860, packageId: 34599, projectId: 7938 };
  const m = mergeManualMeta({ version: '5.6.150', file: 'AIHubX-Setup-5.6.150.exe', packageId: undefined }, full, null);
  assert.equal(m.packageId, 34599);
  assert.equal(m.releaseId, 12860);
  assert.equal(mergeManualMeta({ version: '5.6.149', file: 'x' }, full, null).packageId, undefined);   // 版本不同不乱并
});

test('评审 #6（11-30 改）：内存口令没发出去就失败（登录确认页）→ 当次就走 Edge 下载页记；已发出去的失败不退回 Edge（防重复记）', async () => {
  for (const kind of ['login-check', 'sent']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-fb-'));
    const counter = { d1: 0 };
    let edge = 0;
    try {
      const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, getToken: () => 'TKN', clearToken: () => {},
        credential: mkCred(fakeEdge({ copyOk: true })),
        tokenFetchImpl: async url => {
          if (/is_login_w3/.test(url)) return kind === 'login-check' ? new Response('<html>确认</html>', { status: 200 }) : json({ code: '0', data: true });
          counter.d1 += 1;
          return new Response('err', { status: 500 });
        },
        runSession: async () => { edge += 1; return { ok: true, method: 'api-download1' }; } });
      const item = { version: '5.6.151', releaseId: 12892, packageId: 34813, pageUrl: SITE.origin + '/x/download' };
      const first = await recorder.record(item);
      if (kind === 'login-check') { assert.equal(first.status, 'recorded'); assert.equal(edge, 1); assert.equal(counter.d1, 0); }
      else {
        assert.equal(first.status, 'failed');
        await recorder.resumePending({ delayMs: 0 });
        assert.equal(edge, 0);
        assert.equal(counter.d1, 1, '写入后收到 500 时，启动补记也不能重发');
        assert.equal(recorder.statusFor(item).status, 'ambiguous');
      }
      recorder.dispose();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('评审 #7：补记队列在真正开始时才取快照（用最新的尝试次数）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rec-snap-'));
  const profiles = [];
  const firstStarted = Promise.withResolvers();
  const finishFirst = Promise.withResolvers();
  try {
    const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {},
      runSession: async (_target, { blankProfile }) => {
        profiles.push(blankProfile);
        if (profiles.length === 1) {
          firstStarted.resolve();
          await finishFirst.promise;
        }
        // 浏览器在发送写请求前失败，可以留在待补队列。写入后收到 500 的待核验分支由上一用例覆盖。
        return { ok: false, sent: false, transient: true, reason: 'Edge 启动超时' };
      } });
    const item = { version: '5.6.151', releaseId: 12892, packageId: 34813, pageUrl: SITE.origin + '/x/download' };
    const p1 = recorder.record(item);
    await firstStarted.promise;
    const p2 = recorder.resumePending({ delayMs: 0 });
    await new Promise(resolve => setTimeout(resolve, 0)); // 补记已排队，首次尝试还未结算。
    finishFirst.resolve();
    await p1; await p2;
    // 第一次失败后 attempts=1；补记读到最新的 1，再失败到 2（11-30 起上限 3 次，仍留队）。旧做法用快照里的 0 重跑，会停在 1。
    assert.deepEqual(profiles, [false, true], '补记读到第一次失败后的次数，改用空白资料重试');
    assert.equal(recorder.diagnostics().pending.attempts, 2);
    recorder.dispose();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('评审 #8：回退列表的 20 秒从列表取完后起算；loadList 在途去重区分是否允许登录', async () => {
  fresh({ pagesUrl: '' });
  const details = [{ id: 12892, version: 'v5.6.151', binaryPackages: pkgs('5.6.151', 34810).concat([]) }];
  RAW['5.6.151'] = JSON.stringify({ ...manifest('5.6.151') }, null, 2) + '\n';
  let logins = 0;
  openx.setLoginLister(async () => { logins += 1; await new Promise(r => setTimeout(r, 120)); return { ok: true, records: [{ id: 12892, version: 'v5.6.151', releaseTime: '' }], details }; });
  const f = site();
  // 后台找完整包（不登录）在途时打开回退列表（要登录）：后者自己借登录
  const bg = openx.findLatestFull({ fetchImpl: f, currentVersion: '5.6.140', env: ENV, login: false });
  const list = await openx.listAppReleases({ fetchImpl: f, validate: x => x, publicKey: PUB, env: ENV, timeoutMs: 60 });
  await bg;
  assert.equal(logins, 1);
  assert.equal(list.ok, true, list.reason);             // 借登录花了 120 ms，仍有 60 ms 核验预算
  assert.deepEqual(list.versions.map(v => v.version), ['5.6.151']);
});

test('评审 #9：第一趟（复制登录态）页面阶段最多约 20 秒，第二趟（空白配置）用满预算', async () => {
  tokenCache.clear();
  const opts = [];
  const edge = async o => { opts.push(o); return o.copyLoginState ? { ok: false, needsLogin: true, error: '需要登录' } : { ok: true, value: { token: jwt(Math.floor(Date.now() / 1000) + 3600) } }; };
  await mkCred(edge).getToken();
  assert.ok(opts[0].timeoutMs <= 20000 && opts[0].loginGraceMs <= 20000);
  assert.ok(opts[1].timeoutMs > 20000);
  tokenCache.clear();
});

test('评审 #10：社区看板——后台读取不取口令；用户打开 / 刷新按需取，刷新不受冷却；发布器用全局凭证在主进程带口令发布', async () => {
  tokenCache.clear();
  const { createOpenxBoardReader } = require('../main/openx-login-board');
  const edge = fakeEdge({ copyOk: true });
  const c = mkCred(edge);
  const boardFetch = async (url, init = {}) => (init.headers && /^Bearer /.test(init.headers.Authorization || '')
    ? json({ code: '0', data: { version: 'community-board', description: 'BOARD' } }) : UNAUTH());
  const reader = createOpenxBoardReader({ env: ENV, logger: {}, credential: c, fetchImpl: boardFetch });
  const bg = await reader({ releaseId: 12887 });
  assert.equal(bg.ok, false);
  assert.equal(edge.runs.length, 0);
  const open = await reader({ releaseId: 12887, acquire: true });
  assert.equal(open.ok, true);
  assert.equal(open.description, 'BOARD');
  assert.equal(edge.runs.length, 1);
  tokenCache.clear();

  const { createBoardPublisher } = require('../main/community-board-publisher');
  const mock = require('./fixtures/community-board-mock');
  let desc = 'OLD';
  const seen = [];
  const pubFetch = async (url, init = {}) => {
    seen.push({ url: String(url), auth: init.headers && init.headers.Authorization, method: init.method || 'GET' });
    if (!/^Bearer /.test((init.headers && init.headers.Authorization) || '')) return UNAUTH();
    if (/release\/edit$/.test(url)) { desc = JSON.parse(init.body).description; return json({ code: '0', data: true }); }
    if (/by_id/.test(url)) return json({ code: '0', data: { version: 'community-board', description: desc, binaryPackages: [] } });
    return UNAUTH();
  };
  const edge2 = fakeEdge({ copyOk: true });
  const pub = createBoardPublisher({ host: { isHost: () => true, store: { readSettings: () => ({ paused: false }), board: () => ({ ...mock.board(), at: Date.now(), online: 3 }) } },
    receiverAddress: { resolve: async () => ({ boardReleaseId: 12887 }) }, credential: mkCred(edge2), fetchImpl: pubFetch, logger: {} });
  const r = await pub.publishOnce();
  assert.equal(r.ok, true, r.reason);
  assert.equal(edge2.runs.length, 1);
  assert.ok(seen.some(x => x.method === 'POST' && /release\/edit$/.test(x.url) && /^Bearer /.test(x.auth)));
  assert.ok(seen.every(x => x.url.startsWith(SITE.origin)));
  assert.notEqual(desc, 'OLD');
  tokenCache.clear();
});

test('评审 #11：PPT Doctor（8214）的 Pages 索引地址已写进配置', () => {
  openx._reset();
  assert.equal(openx.pagesUrlFor(8214, {}, CONFIG), CONFIG.pagesIndexUrlByProject[8214]);
  assert.match(String(CONFIG.pagesIndexUrlByProject[8214]), /\/gitbook\/project\/8214\/.+\/_book\/hub-index\.json$/);
});
