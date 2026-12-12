'use strict';
// #579（2026-12-12）：内源已发 316，Hub「检查更新」仍显示 314，要重启两次。
//   ① 内源 Pages 索引停在 314（比本机 312 新、但不是最新）时，原先直接以索引为准，不再查发布列表；
//      用户手动检查（wantNewest）时也要再兜底查一次发布列表，查到更新的程序版本就用它。后台静默检查行为不变（不多发请求）。
//   ② 兜底那一步失败（网络错、要求登录）不能把整次检查拖成失败：回落用 Pages 索引，照常给出结果。
// 全部用假 fetch，不连真内源、不拉起 Edge。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const openx = require('../core/app-update/openx-source');
const signing = require('../core/app-update/manifest-signing.js');
const CONFIG = require('../core/app-update/openx-config');
const tokenCache = require('../main/openx-token-cache');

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
const manifest = version => ({ schema: 1, product: 'x', version, notes: ['n'], runtime: { electron: '41.2.0', native: {} },
  incremental: { file: `AIHubX-${version}-update.gz`, bytes: 14000, sha256: 'a'.repeat(64) } });
const RAW = {};
for (const v of ['5.6.314', '5.6.316']) RAW[v] = JSON.stringify(manifest(v), null, 2) + '\n';
const pkgs = (v, base) => [
  { id: base + 1, originalFileName: 'latest.json', url: `${FILE}${v}-latest.json`, tag: '' },
  { id: base + 2, originalFileName: 'latest.json.sig', url: `${FILE}${v}-latest.json.sig`, tag: '' },
  { id: base + 3, originalFileName: `AIHubX-${v}-update.gz`, url: `${FILE}AIHubX-${v}-update.gz`, tag: '增量' },
];
// Pages 索引停在 314（流水线没把 315、316 写进去）。
const INDEX = { schema: 1, product: 'AI HUB-Huawei', projectId: 7938, generatedAt: '2026-12-07T10:00:00+08:00',
  releases: [{ id: 14314, version: 'v5.6.314', time: '2026-12-07T09:00:00+08:00', binaryPackages: pkgs('5.6.314', 50000) }] };
// 发布列表（匿名 by_project_id）已有 316。
const LIST = { records: [
  { id: 14316, version: 'v5.6.316', releaseTime: '2026-12-07T16:00:00+08:00' },
  { id: 14314, version: 'v5.6.314', releaseTime: '2026-12-07T09:00:00+08:00' },
], total: 2, name: 'ai-hub' };
function site({ list = 'ok', calls = [] } = {}) {
  return async (url, init = {}) => {
    url = String(url); calls.push(url);
    if (url === PAGES) return json(INDEX);
    if (url.startsWith(API + 'by_project_id')) {
      if (list === 'ok') return json({ code: '0', data: LIST });
      if (list === 'unauth') return UNAUTH();
      // #579 复审 P1-2：服务器一直不回（连取消也不理），模拟内源接口挂住。
      if (list === 'hang') return new Promise(() => {});
      if (list === 'down') { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNRESET' }; throw e; }
    }
    if (url === `${API}by_id?id=14316`) return json({ code: '0', data: { version: 'v5.6.316', binaryPackages: pkgs('5.6.316', 50100) } });
    if (url.startsWith(API)) return UNAUTH();
    const m = /\/(5\.6\.\d+)-latest\.json(\.sig)?$/.exec(url);
    if (m) return new Response(m[2] ? signing.signManifest(RAW[m[1]], PEM) : RAW[m[1]], { status: 200 });
    throw new Error('意外的请求 ' + url);
  };
}
const fresh = () => { openx._reset({ pagesUrl: PAGES, localVersion: '5.6.312' }); tokenCache.clear(); openx.setLoginLister(null); };
const fetchManifest = (fetchImpl, extra = {}) => openx.fetchManifest({ fetchImpl, validate: x => x, env: ENV, currentVersion: '5.6.312', publicKey: PUB, timeoutMs: 8000, ...extra });

test('#579 手动检查：Pages 索引停在 314、发布列表已有 316 → 拿到 316', async () => {
  fresh();
  const r = await fetchManifest(site());
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.manifest.version, '5.6.316');
});

test('#579 后台静默检查：行为不变，仍以 Pages 索引为准，不额外请求发布列表', async () => {
  fresh();
  const calls = [];
  const r = await fetchManifest(site({ calls }), { allowLogin: false });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.manifest.version, '5.6.314');
  assert.equal(calls.filter(u => u.startsWith(API)).length, 0);
});

test('#579 手动检查兜底失败（发布列表要求登录 / 网络断）：回落 Pages 的 314，有结果、不报错，也不开 Edge', async () => {
  for (const list of ['unauth', 'down']) {
    fresh();
    let logins = 0;
    openx.setLoginLister(async () => { logins += 1; return { ok: false, reason: 'x' }; });
    const r = await fetchManifest(site({ list }));
    assert.equal(r.ok, true, `${list}: ${r.reason}`);
    assert.equal(r.manifest.version, '5.6.314', list);
    assert.equal(logins, 0, `${list}: Pages 里已有比本机新的版本时不为兜底开 Edge`);
  }
});

test('#579 复审 P1-2：发布列表挂住不回 → 4 秒左右就按 Pages 给出 314，不拖到整次检查的预算', async () => {
  fresh();
  const t0 = Date.now();
  const r = await fetchManifest(site({ list: 'hang' }), { timeoutMs: 20000 });
  const took = Date.now() - t0;
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.manifest.version, '5.6.314');
  assert.ok(took < 6000, `用了 ${took} ms，应在 6 秒内`);
  assert.match(openx.diagnostics().pages.reason || '', /秒内没查完/);
});

test('#579 复审 P1-2：发布列表要求登录、带口令查询又挂住 → 仍在 6 秒内按 Pages 给出 314', async () => {
  fresh();
  openx.setAuthJson(Object.assign(async () => null, { hasToken: () => true }));
  let tokenCalls = 0;
  openx.setLoginLister(opts => { if (opts && opts.tokenOnly) tokenCalls += 1; return new Promise(() => {}); });
  const t0 = Date.now();
  const r = await fetchManifest(site({ list: 'unauth' }), { timeoutMs: 20000 });
  const took = Date.now() - t0;
  openx.setAuthJson(null);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.manifest.version, '5.6.314');
  assert.equal(tokenCalls, 1);
  assert.ok(took < 6000, `用了 ${took} ms，应在 6 秒内`);
});

test('#579 复审遗留：带口令兜底到 4 秒放弃时，把取消信号和短超时交给底层查询，后台请求一并停掉', async () => {
  fresh();
  openx.setAuthJson(Object.assign(async () => null, { hasToken: () => true }));
  let seen = null;
  openx.setLoginLister(opts => { if (opts && opts.tokenOnly) seen = opts; return new Promise(() => {}); });
  const r = await fetchManifest(site({ list: 'unauth' }), { timeoutMs: 20000 });
  openx.setAuthJson(null);
  assert.equal(r.manifest.version, '5.6.314');
  assert.ok(seen && seen.signal, '带口令查询要拿到取消信号');
  assert.equal(seen.signal.aborted, true, '4 秒放弃后信号应已取消');
  assert.ok(Number(seen.timeoutMs) > 0 && Number(seen.timeoutMs) <= 4000, `单次请求超时应 ≤4 秒，实际 ${seen.timeoutMs}`);
});

test('#579 复审遗留：带口令查列表时外层取消 → 挂住的请求立刻停，不等 8 秒自身超时', async () => {
  const { createOpenxLoginLister } = require('../main/openx-login-list');
  let aborted = 0;
  const fetchImpl = (url, init = {}) => new Promise((_, reject) => {
    init.signal && init.signal.addEventListener('abort', () => { aborted += 1; reject(new Error('aborted')); }, { once: true });
  });
  tokenCache.clear(); tokenCache._resetRejected();
  tokenCache.remember('tok-579-abc');
  const credential = { peek: () => tokenCache.get(), getToken: async () => tokenCache.get(), failure: () => ({}) };
  const lister = createOpenxLoginLister({ env: ENV, logger: {}, credential, apiUrl: API, fetchImpl });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const t0 = Date.now();
  const r = await lister({ projectId: 7938, tokenOnly: true, signal: ac.signal, timeoutMs: 4000 });
  const took = Date.now() - t0;
  tokenCache.clear();
  assert.equal(r.ok, false);
  assert.ok(aborted >= 1, '底层请求要收到取消');
  assert.ok(took < 1500, `用了 ${took} ms，应在取消后立即返回`);
});

test('#579：诊断页「源状态」只读探测（probeSources）不按手动检查处理——不多查发布列表、不借登录', async () => {
  const os = require('node:os'); const fs = require('node:fs'); const path = require('node:path');
  const { createAppUpdateController } = require('../main/app-update-controller.js');
  fresh();
  let logins = 0;
  openx.setLoginLister(async () => { logins += 1; return { ok: false, reason: 'x' }; });
  const calls = [];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-579-probe-'));
  try {
    const c = createAppUpdateController({ app: { quit() {} }, config: { sources: [], releasePage: '' }, dataDir, currentVersion: '5.6.312', fetchImpl: site({ calls }),
      isPackaged: false, logger: { warn() {}, info() {} }, manifestPublicKey: PUB, env: { AI_HUB_OPENX: '1', AI_HUB_UPDATE_RESOURCES: os.tmpdir() } });
    openx._reset({ pagesUrl: PAGES, localVersion: '5.6.312' });
    const r = await c.probeSources({ timeoutMs: 5000 });
    assert.ok(r.sources.some(x => x.id === 'openx-manifest'), '体检里有内源清单这一行');
    assert.equal(calls.filter(u => u.startsWith(API)).length, 0, '不碰 /openxApi');
    assert.equal(logins, 0);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('合 C20 复审 P2-2：带口令查列表时分页途中被取消 → 不再接着按 id 取详情', async () => {
  const { listWithToken } = require('../main/openx-login-list.js');
  const now = Date.now();
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify({ sub: 'u', exp: Math.floor(now / 1000) + 3600, n: crypto.randomBytes(6).toString('hex') })).toString('base64url'), 'sig'].join('.');
  tokenCache.clear();
  assert.equal(tokenCache.remember(jwt, now), true);
  const ac = new AbortController();
  const calls = [];
  const fetchImpl = async url => {
    url = String(url); calls.push(url);
    if (url.includes('currentPage=1')) return json({ code: '0', data: { records: [{ id: 1, version: 'v5.6.316' }], total: 40 } });
    if (url.includes('currentPage=2')) { ac.abort(); return json({ code: '0', data: { records: [{ id: 2, version: 'v5.6.315' }], total: 40 } }); }
    return json({ code: '0', data: { version: 'v5.6.316', binaryPackages: [] } });
  };
  const r = await listWithToken({ fetchImpl, apiUrl: API, projectId: 7938, signal: ac.signal, pageSize: 20 });
  tokenCache.clear();
  assert.equal(r.ok, false);
  assert.equal(calls.filter(u => u.includes('by_id')).length, 0, '取消后没有再发 by_id');
});

test('合 C20 复审 P2-2：Pages 过时那条老路带口令查列表时，也把外层取消信号交下去', async () => {
  openx._reset({ pagesUrl: PAGES, localVersion: '5.6.314' });
  tokenCache.clear();
  openx.setAuthJson(Object.assign(async () => null, { hasToken: () => true }));
  let seen = null;
  openx.setLoginLister(async opts => { if (opts && opts.tokenOnly) seen = opts; return { ok: false, reason: 'x' }; });
  try {
    await openx.fetchManifest({ fetchImpl: site({ list: 'unauth' }), validate: x => x, env: ENV, currentVersion: '5.6.314', publicKey: PUB, timeoutMs: 8000, allowLogin: false });
  } finally { openx.setAuthJson(null); openx.setLoginLister(null); }
  assert.ok(seen, '走到了带口令查列表');
  assert.ok(seen.signal, '带口令查询拿到了取消信号');
});
