'use strict';
// 2026-12-17（产品口径 12-17）：「检查更新」与下载的内源计数。
//   - 每点一次「检查更新」：真连一次内源 + 记 1 次浏览量（不去重、不冷却合并）；
//   - 每次下载：记 N 次下载量，N = 本机版本之后到最新版之间内源上实际发布过的版本数，各记 1 次（342→351、346 未发布 → 8 次）；
//     下载不再顺带计浏览，同一版本再次下载照样记（不按「记过」去重）。
// 旧代码：检查不记浏览；下载只给最新版记 1 次（且同一版只记一次、顺带计 1 次浏览）。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const crypto = require('node:crypto');
const manifestLib = require('../core/app-update/manifest.js');
manifestLib.currentRuntime = () => ({ electron: '41.2.0', native: {} });
const openxSource = require('../core/app-update/openx-source');
const { createAppUpdateController } = require('../main/app-update-controller.js');
const { createOpenxDownloadRecorder, buildApiRecordScript, buildViewRecordScript } = require('../main/openx-download-recorder');
const { packPayload } = require('../core/app-update/payload.js');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const SRC = { id: 'a', name: '源A', manifest: 'https://example.invalid/latest.json', files: 'https://example.invalid/v{version}/' };
const respJson = obj => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(obj) });
const respFile = buf => ({ ok: true, status: 200, headers: { get: k => (k === 'content-length' ? String(buf.length) : 'application/octet-stream') },
  body: { getReader() { let sent = false; return { read: async () => (sent ? { done: true } : (sent = true, { done: false, value: buf })), cancel: async () => {} }; } } });
const settle = async (pred, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await new Promise(r => setTimeout(r, 20)); } return false; };

function makePayload(version) {
  const src = tmp('cnt-src-');
  fs.writeFileSync(path.join(src, 'app.asar'), Buffer.concat([Buffer.from('asar-' + version + '-'), crypto.randomBytes(2048)]));
  fs.mkdirSync(path.join(src, 'app.asar.unpacked'), { recursive: true });
  fs.writeFileSync(path.join(src, 'app.asar.unpacked', 'icon.ico'), 'icon');
  const gzPath = path.join(tmp('cnt-gz-'), 'pkg.gz'); packPayload(src, gzPath);
  return fs.readFileSync(gzPath);
}

// 内源 Pages 版本索引（hub-index.json）：from..to，skip 里的版本没发布。
function pagesIndex(from, to, skip = []) {
  const releases = [];
  for (let p = from; p <= to; p += 1) {
    const v = `5.6.${p}`;
    if (skip.includes(v)) continue;
    releases.push({ id: 9000 + p, version: `v${v}`, time: '2026-12-1' + (p % 7) + 'T00:00:00Z',
      binaryPackages: [{ id: (9000 + p) * 10 + 1, originalFileName: `AIHubHuawei-${v}-update.gz` }] });
  }
  return { schema: 1, releases };
}

function fakeRecorder() {
  const calls = { view: 0, record: [], batch: [], order: [], batchResult: null };
  const recorder = {
    isEnabled: () => true, isActive: () => true, statusFor: () => null, setEnabled: () => true, diagnostics: () => ({}), resumePending: () => null,
    recordView: async () => { calls.view += 1; calls.order.push('view'); return { status: 'recorded' }; },
    record: async t => { calls.record.push({ ...t }); calls.order.push('record'); return { version: String(t.version).replace(/^v/, ''), status: 'recorded' }; },
    recordBatch: async items => { calls.batch.push(items.map(x => ({ ...x }))); calls.order.push('batch');
      return calls.batchResult ? calls.batchResult(items) : { status: 'recorded', results: items.map(x => ({ version: x.version, status: 'recorded' })) }; },
  };
  return { recorder, calls };
}

let pagesSeq = 0;
function setup({ current, latest, pages = null }) {
  openxSource._reset({});
  const res = tmp('cnt-res-');
  fs.writeFileSync(path.join(res, 'app.asar'), crypto.randomBytes(1024));
  fs.mkdirSync(path.join(res, 'app.asar.unpacked'), { recursive: true });
  fs.writeFileSync(path.join(res, 'app.asar.unpacked', 'icon.ico'), 'icon');
  const gz = makePayload(latest);
  const file = `H-${latest}-update.gz`;
  const manifest = { schema: 1, version: latest, notes: ['n'], runtime: { electron: '41.2.0', native: {} },
    incremental: { file, bytes: gz.length, sha256: sha(gz) }, installer: { file: `H-Setup-${latest}.exe`, bytes: 4096, sha256: sha(Buffer.alloc(4096)) } };
  const pagesUrl = `https://pages.example.invalid/idx-${++pagesSeq}/hub-index.json`;
  const ctx = { requests: [] };
  const fetchImpl = async url => {
    url = String(url); ctx.requests.push(url);
    if (url.endsWith('latest.json')) { if (ctx.manifestDown) throw new TypeError('fetch failed'); return respJson(manifest); }
    if (ctx.fileGate && url.endsWith('/' + file)) await ctx.fileGate;
    if (url === pagesUrl && pages) return respJson(pages);
    if (url.endsWith('/' + file)) return respFile(gz);
    return { ok: false, status: 404, headers: { get: () => '' }, text: async () => '' };
  };
  const { recorder, calls } = fakeRecorder();
  const dataDir = tmp('cnt-data-');
  ctx.c = createAppUpdateController({ quietDelivery: false, app: { quit() {} }, config: { sources: [SRC], releasePage: '' }, dataDir, currentVersion: current, fetchImpl,
    isPackaged: true, resourcesPath: res, env: { AI_HUB_UPDATE_RESOURCES: res, AI_HUB_UPDATE_PROGRESS_UI: '0', AI_HUB_OPENX_PAGES_URL: pagesUrl },
    logger: { warn() {}, info() {} }, prepareLaunch: () => null, spawnImpl: () => ({ unref() {}, on() {} }), helperStartWaitMs: 200, openxRecorder: recorder });
  ctx.calls = calls;
  ctx.manifestRequests = () => ctx.requests.filter(u => u.endsWith('latest.json')).length;
  return ctx;
}

test('连点两次「检查更新」（已是最新）：2 次真实查询 + 2 次浏览记账', async () => {
  const ctx = setup({ current: '5.6.351', latest: '5.6.351' });
  const s1 = await ctx.c.checkByUser();
  assert.equal(s1.phase, 'none');
  const s2 = await ctx.c.checkByUser();
  assert.equal(s2.phase, 'none');
  assert.equal(ctx.manifestRequests(), 2, '每点一次都真连一次');
  await settle(() => ctx.calls.view >= 2, 1000);
  assert.equal(ctx.calls.view, 2, '每点一次记 1 次浏览，不去重');
  assert.equal(ctx.calls.record.length + ctx.calls.batch.length, 0, '没下载就不记下载');
});

test('342 → 351（索引里 346 没发布）下载一次：8 次下载记账，版本 343…351 去掉 346，各 1 次、不带浏览', async () => {
  const ctx = setup({ current: '5.6.342', latest: '5.6.351', pages: pagesIndex(330, 351, ['5.6.346']) });
  await ctx.c.checkByUser();
  assert.ok(await settle(() => ctx.c.getState().phase === 'ready'), '应下载就绪，实际 ' + ctx.c.getState().phase + ' ' + (ctx.c.getState().error || ''));
  assert.ok(await settle(() => ctx.calls.batch.length + ctx.calls.record.length > 0));
  assert.equal(ctx.calls.view, 1, '这一次点击记 1 次浏览');
  assert.equal(ctx.calls.record.length, 0, '应走批量，不是只记最新版');
  assert.equal(ctx.calls.batch.length, 1);
  const items = ctx.calls.batch[0];
  const versions = items.map(x => x.version).sort((a, b) => Number(a.split('.')[2]) - Number(b.split('.')[2]));
  assert.deepEqual(versions, ['5.6.343', '5.6.344', '5.6.345', '5.6.347', '5.6.348', '5.6.349', '5.6.350', '5.6.351']);
  assert.equal(items.length, 8);
  for (const it of items) {
    assert.equal(it.force, true, it.version + ' 不按记过去重');
    assert.equal(it.noView, true, it.version + ' 下载不顺带计浏览');
    assert.ok(it.releaseId != null && it.packageId != null, it.version + ' 带附件编号');
  }
});

// 记账器本身：force 不去重、noView 不计浏览、recordView 每次都记。
const ENV = { AI_HUB_OPENX: '1' };
const PAGE_URL = 'https://openx.example.invalid/Demo-Project/download';
const mkItem = p => ({ version: `5.6.${p}`, releaseVersion: `v5.6.${p}`, releaseId: 9000 + p, packageId: (9000 + p) * 10 + 1, file: `AIHubHuawei-5.6.${p}-update.gz`, pageUrl: PAGE_URL, force: true, noView: true });

test('记账器：同一批版本再次下载照样记（force），下载记账页面脚本不调浏览接口（noView）', async t => {
  const dir = tmp('cnt-rec-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sent = [];
  const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, batchSpacingMs: 0, getToken: () => '', credential: null,
    runSession: async () => { throw new Error('不该走单条'); },
    runBatchSession: async (items, opts) => {
      for (const it of items) { sent.push(it); opts.onItemResult?.(it, { key: it.version, version: it.version, ok: true, method: 'api-download1' }); }
      return { ok: true, results: [] };
    } });
  const items = [343, 344, 345, 347, 348, 349, 350, 351].map(mkItem);
  const r1 = await recorder.recordBatch(items);
  assert.equal(r1.recorded, 8);
  const r2 = await recorder.recordBatch(items);
  assert.equal(r2.recorded, 8, '第二次下载同样 8 次');
  assert.equal(sent.length, 16);
  assert.ok(sent.every(x => x.noView === true));
  const script = buildApiRecordScript(mkItem(351));
  assert.match(script, /"viewPath":""/, 'noView 时页面脚本里没有浏览接口地址');
  assert.doesNotMatch(buildApiRecordScript({ ...mkItem(351), noView: false }), /"viewPath":""/);
  recorder.dispose();
});

test('记账器 recordView：每次都记；有口令先直调，口令被拒才开 1 次无头 Edge 只计浏览', async t => {
  const dir = tmp('cnt-view-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let token = '';
  let tokenStatus = 200;
  const tokenCalls = [];
  const sessions = [];
  const recorder = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: null,
    getToken: () => token, clearToken: () => { token = ''; },
    tokenFetchImpl: async url => { tokenCalls.push(String(url)); return { ok: tokenStatus === 200, status: tokenStatus, text: async () => JSON.stringify({ code: tokenStatus === 200 ? '0' : String(tokenStatus) }) }; },
    runSession: async (target, opts) => { sessions.push({ target, opts }); return { ok: true, method: 'edge-view' }; } });
  const a = await recorder.recordView({ pageUrl: PAGE_URL });
  const b = await recorder.recordView({ pageUrl: PAGE_URL });
  assert.equal(a.status, 'recorded');
  assert.equal(b.status, 'recorded');
  assert.equal(sessions.length, 2);
  assert.ok(sessions.every(s => s.opts.viewOnly === true && s.target.releaseId == null && s.target.packageId == null), '只计浏览，不碰下载接口');
  token = 'tok-ok';
  const c = await recorder.recordView({ pageUrl: PAGE_URL });
  assert.equal(c.method, 'token-view');
  assert.equal(sessions.length, 2);
  assert.match(tokenCalls[0], /\/openxApi\/project\/query\/project-name\/Demo-Project\?type=1$/);
  tokenStatus = 401;
  const d = await recorder.recordView({ pageUrl: PAGE_URL });
  assert.equal(d.status, 'recorded');
  assert.equal(sessions.length, 3);
  assert.equal(recorder.diagnostics().viewStats.attempted, 4);
  assert.equal(recorder.diagnostics().viewStats.succeeded, 4);
  recorder.dispose();
});

// ---------------- 返工 r1（两家首审）回归 ----------------
const vm = require('node:vm');
const tokenCache = require('../main/openx-token-cache');
const { createOpenxCredential } = require('../main/openx-credential');
const runViewScript = async (script, fetchImpl) => vm.runInNewContext(script, {
  fetch: fetchImpl, localStorage: { getItem: () => '' }, sessionStorage: { getItem: () => '' }, AbortController, setTimeout, clearTimeout,
});

test('r1-1 借登录取口令开内源站点首页，不开项目下载页（避免检查时多计 1 次浏览）', async () => {
  tokenCache.clear();
  const urls = [];
  const cred = createOpenxCredential({ env: ENV, enabled: () => true, findEdgeFn: () => true, silentAuth: null, w3Center: () => null,
    runInEdge: async opts => { urls.push(opts.url); return { ok: true, value: { token: 'r1-token-' + Date.now() } }; } });
  const t = await cred.getToken({ reason: 'list', interactive: true });
  tokenCache.clear();
  assert.ok(t);
  assert.equal(urls.length, 1);
  const u = new URL(urls[0]);
  assert.equal(u.pathname, '/', '开的是站点首页：' + urls[0]);
});

// 必修 2：浏览只在真发生查询时记。
test('r1-2a 并发连点 5 次（并入同一次在途检查）：1 次真实查询 → 1 次浏览', async () => {
  const ctx = setup({ current: '5.6.351', latest: '5.6.351' });
  await Promise.all([1, 2, 3, 4, 5].map(() => ctx.c.checkByUser()));
  await settle(() => ctx.calls.view >= 1, 300);
  assert.equal(ctx.manifestRequests(), 1);
  assert.equal(ctx.calls.view, 1);
});

test('r1-2b 离线没连上内源：不记浏览', async () => {
  const ctx = setup({ current: '5.6.351', latest: '5.6.351' });
  ctx.manifestDown = true;
  const s = await ctx.c.checkByUser();
  assert.notEqual(s.phase, 'none');
  await new Promise(r => setTimeout(r, 100));
  assert.equal(ctx.calls.view, 0);
});

test('r1-2c 下载中再点「检查更新」：直接返回、没查 → 不另记浏览（整次只记 1 次）', async () => {
  const ctx = setup({ current: '5.6.342', latest: '5.6.351', pages: pagesIndex(340, 351) });
  let open; ctx.fileGate = new Promise(r => { open = r; });
  await ctx.c.checkByUser();
  assert.ok(await settle(() => ctx.c.getState().phase === 'downloading'));
  const before = ctx.manifestRequests();
  await ctx.c.checkByUser();
  assert.equal(ctx.manifestRequests(), before, '下载中不另查');
  open();
  assert.ok(await settle(() => ctx.c.getState().phase === 'ready'));
  await settle(() => ctx.calls.view >= 1, 2000);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(ctx.calls.view, 1);
});

test('r1-2d 记账器：排队中的多次浏览合并进同一趟会话，5 次点击最多开 2 次 Edge、共记 5 次', async t => {
  const dir = tmp('cnt-r1-merge-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessions = [];
  let release; const gate = new Promise(r => { release = r; });
  const rec = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: null, getToken: () => '',
    runSession: async (target, opts) => { sessions.push(opts.viewCount); await gate; return { ok: true, method: 'edge-view', count: opts.viewCount }; } });
  const ps = [1, 2, 3, 4, 5].map(() => rec.recordView({ pageUrl: PAGE_URL }));
  release();
  await Promise.all(ps);
  assert.ok(sessions.length <= 2, '会话数 ' + sessions.length);
  assert.equal(sessions.reduce((a, b) => a + b, 0), 5);
  assert.equal(rec.diagnostics().viewStats.succeeded, 5);
  rec.dispose();
});

// 必修 3：下载记账优先于浏览；立即重启没发出的下载记账下次启动补这一批。
test('r1-3a 查到新版自动下载：下载记账先排进队列，浏览排在后面', async () => {
  const ctx = setup({ current: '5.6.342', latest: '5.6.351', pages: pagesIndex(340, 351, ['5.6.346']) });
  await ctx.c.checkByUser();
  assert.ok(await settle(() => ctx.calls.view >= 1 && ctx.calls.batch.length >= 1));
  assert.deepEqual(ctx.calls.order, ['batch', 'view']);
});

test('r1-3b 立即重启打断批量记账：没发出的留在待补记，下次启动只补这批用户下载（旧条目清掉）', async t => {
  const dir = tmp('cnt-r1-resume-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rec1 = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: null, getToken: () => '', batchSpacingMs: 0,
    runSession: async () => ({ ok: false, reason: 'x' }),
    runBatchSession: (items, opts) => new Promise(resolve => opts.signal.addEventListener('abort', () => resolve({ ok: false, results: [], transient: true, reason: '已取消' }), { once: true })) });
  rec1.enqueuePending({ version: '5.6.100', releaseId: 1, packageId: 11, pageUrl: PAGE_URL });
  const items = [343, 344, 345].map(mkItem);
  const p = rec1.recordBatch(items);
  await new Promise(r => setTimeout(r, 30));
  rec1.dispose();
  await p;
  const sent = [];
  const rec2 = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: null, getToken: () => '', batchSpacingMs: 0,
    runSession: async () => ({ ok: false, reason: 'x' }),
    runBatchSession: async (list, opts) => { for (const it of list) { sent.push(it.version); opts.onItemResult?.(it, { key: it.version, version: it.version, ok: true, method: 'api-download1' }); } return { ok: true, results: [] }; } });
  await rec2.resumePending({ delayMs: 0 });
  assert.deepEqual(sent.sort(), ['5.6.343', '5.6.344', '5.6.345'], '只补用户亲手下载的那批，旧条目 5.6.100 不补');
  assert.equal(rec2.diagnostics().pendingCount, 0);
  rec2.dispose();
});

// 必修 4：部分成功不报全成功；批量没发出的不残留待补记。
test('r1-4a 8 条只记上 1 条：界面不显示「已计入」，如实显示记了 1 版', async () => {
  const ctx = setup({ current: '5.6.342', latest: '5.6.351', pages: pagesIndex(340, 351, ['5.6.346']) });
  ctx.calls.batchResult = items => ({ status: 'recorded', results: items.map((x, i) => ({ version: x.version, status: i === 0 ? 'recorded' : 'failed' })) });
  await ctx.c.checkByUser();
  assert.ok(await settle(() => ctx.c.getState().openxRecord && ctx.c.getState().openxRecord.status !== 'pending'));
  assert.equal(ctx.c.getState().openxRecord.status, 'partial');
  assert.equal(ctx.c.getState().openxRecord.count, 1);
});

// 第 2 轮核对 P1-2：索引读不到、不全或落后时，不能把记上的几版说成「已全部计入」。
for (const [name, pages, want] of [
  ['完整索引（346 没发布）', pagesIndex(340, 351, ['5.6.346']), { status: 'recorded', n: 8 }],
  ['索引 404', null, { status: 'partial', n: 1 }],
  ['索引只含 348–351（没覆盖回本机 342）', pagesIndex(348, 351), { status: 'partial', n: 4 }],
  ['索引落后两版只到 349', pagesIndex(340, 349, ['5.6.346']), { status: 'partial', n: 7 }],
]) {
  test(`r2-2 342 → 351，${name}：状态 ${want.status}、记 ${want.n} 版`, async () => {
    const ctx = setup({ current: '5.6.342', latest: '5.6.351', pages });
    await ctx.c.checkByUser();
    assert.ok(await settle(() => ctx.c.getState().openxRecord && ['recorded', 'partial', 'failed'].includes(ctx.c.getState().openxRecord.status)));
    const sent = [...ctx.calls.batch.flat(), ...ctx.calls.record];
    assert.equal(sent.length, want.n);
    assert.equal(ctx.c.getState().openxRecord.status, want.status);
  });
}

test('r2-4 321 → 351 跨 30 版：第一批遇限流就不再派第二批', async () => {
  const ctx = setup({ current: '5.6.321', latest: '5.6.351', pages: pagesIndex(300, 351) });
  ctx.calls.batchResult = items => ({ status: 'failed', rateLimited: true, results: items.map((x, i) => ({ version: x.version, status: i < 3 ? 'recorded' : 'failed' })) });
  await ctx.c.checkByUser();
  assert.ok(await settle(() => ctx.c.getState().openxRecord && ctx.c.getState().openxRecord.status === 'partial'));
  await new Promise(r => setTimeout(r, 80));
  assert.equal(ctx.calls.batch.length, 1);
  assert.equal(ctx.c.getState().openxRecord.count, 3);
});

test('r1-4b 整场没登上：本批没发出的条目出队，不残留误报「待补记」', async t => {
  const dir = tmp('cnt-r1-residue-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rec = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: null, getToken: () => '', batchSpacingMs: 0,
    runSession: async () => ({ ok: false, reason: 'x' }),
    runBatchSession: async () => ({ ok: false, needsLogin: true, results: [], reason: '需要登录' }) });
  const r = await rec.recordBatch([343, 344, 345, 347, 348, 349, 350, 351].map(mkItem));
  assert.equal(r.recorded, 0);
  assert.equal(rec.diagnostics().pendingCount, 0);
  rec.dispose();
});

// 必修 5：跨度超过 25 版分批记全。
test('r1-5 321 → 351 连发 30 版：分两批（25 + 5）记全 30 个版本', async () => {
  const ctx = setup({ current: '5.6.321', latest: '5.6.351', pages: pagesIndex(300, 351) });
  await ctx.c.checkByUser();
  assert.ok(await settle(() => ctx.calls.batch.length >= 2));
  await new Promise(r => setTimeout(r, 50));
  const all = ctx.calls.batch.flat().map(x => x.version);
  assert.deepEqual(ctx.calls.batch.map(b => b.length), [25, 5]);
  assert.equal(new Set(all).size, 30);
  assert.ok(all.includes('5.6.322') && all.includes('5.6.351') && !all.includes('5.6.321'));
});

// 必修 7：只计浏览时识别 401/未登录，不误报成功；一趟可记多次。
test('r1-7 浏览脚本：HTTP 401 或业务码 401 按未登录返回、不算记上；count=3 发 3 次', async () => {
  const s401 = await runViewScript(buildViewRecordScript({ projectName: 'Demo-Project' }), async () => ({ ok: false, status: 401, json: async () => ({}) }));
  assert.equal(s401.ok, false);
  assert.equal(s401.needsLogin, true);
  const c401 = await runViewScript(buildViewRecordScript({ projectName: 'Demo-Project' }), async () => ({ ok: true, status: 200, json: async () => ({ code: '401' }) }));
  assert.equal(c401.ok, false);
  assert.equal(c401.needsLogin, true);
  let n = 0;
  const ok3 = await runViewScript(buildViewRecordScript({ projectName: 'Demo-Project' }, { count: 3 }), async () => { n += 1; return { ok: true, status: 200, json: async () => ({ code: '0' }) }; });
  assert.equal(ok3.count, 3);
  assert.equal(n, 3);
});

// 约定（12-17）：手动「下载完整安装包」也是下载本体，同样按跨过的已发布版本各记 1 次，每次都记。
test('r3 手动完整包 342 → 351（346 没发布）：记 8 个版本，每条 force、不带浏览；再点一次再记 8 个', async () => {
  const ctx = setup({ current: '5.6.342', latest: '5.6.351', pages: pagesIndex(340, 351, ['5.6.346']) });
  const meta = { version: '5.6.351', releaseId: 9351, packageId: 93519, file: 'AIHubHuawei-Setup-5.6.351.exe', projectName: 'demo-project' };
  const r1 = await ctx.c.recordManualDownload(meta);
  assert.equal(r1.status, 'recorded');
  assert.equal(r1.count, 8);
  const items = ctx.calls.batch.flat();
  assert.deepEqual(items.map(x => x.version).sort(), ['5.6.343', '5.6.344', '5.6.345', '5.6.347', '5.6.348', '5.6.349', '5.6.350', '5.6.351']);
  assert.ok(items.every(x => x.force === true && x.noView === true));
  const primary = items.find(x => x.version === '5.6.351');
  assert.equal(primary.kind, 'manual-full');
  assert.equal(primary.packageId, 93519);
  const r2 = await ctx.c.recordManualDownload(meta);
  assert.equal(r2.count, 8);
  assert.equal(ctx.calls.batch.flat().length, 16);
  assert.equal(ctx.calls.view, 0, '下载完整包不记浏览');
});

// 第二家审查 P1：免安装版要完整包时，界面拿到的 plan 要带实际原因（planView 曾漏转 fullReason，提示里永远没有原因）。
test('r4-1 planView 转发 fullReason', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'app-update-controller.js'), 'utf8');
  const m = src.match(/const planView = p => \(\{[\s\S]*?\}\);/);
  assert.ok(m, '找到 planView');
  assert.match(m[0], /fullReason/);
});

test('r4-2 已排的重启补记不被「拿到口令」取消', async t => {
  const dir = tmp('cnt-r4-token-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rec1 = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: null, getToken: () => '', batchSpacingMs: 0,
    runSession: async () => ({ ok: false, reason: 'x' }),
    runBatchSession: (items, opts) => new Promise(resolve => opts.signal.addEventListener('abort', () => resolve({ ok: false, results: [], transient: true, reason: '已取消' }), { once: true })) });
  const p = rec1.recordBatch([343, 344].map(mkItem));
  await new Promise(r => setTimeout(r, 30));
  rec1.dispose();
  await p;
  const sent = [];
  const rec2 = createOpenxDownloadRecorder({ dataDir: dir, env: ENV, logger: {}, credential: null, getToken: () => '', batchSpacingMs: 0,
    runSession: async () => ({ ok: false, reason: 'x' }),
    runBatchSession: async (list, opts) => { for (const it of list) { sent.push(it.version); opts.onItemResult?.(it, { key: it.version, version: it.version, ok: true, method: 'api-download1' }); } return { ok: true, results: [] }; } });
  const scheduled = rec2.resumePending({ delayMs: 50 });
  assert.equal(rec2.resumePending({ delayMs: 0, acquire: false }), null);
  await Promise.race([scheduled, new Promise(r => setTimeout(r, 1000).unref())]);
  assert.deepEqual(sent.sort(), ['5.6.343', '5.6.344'], '已排的补记照常发出');
  rec2.dispose();
});
