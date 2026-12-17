'use strict';
// 2026-12-04 内源跨版升级批量记账与历史分批补偿单测：
// 覆盖：
//   1. 单次无头 Edge 批量记账（recordBatch）：10 个版本只开 1 次 Edge、顺序去重、已记过跳过；
//   2. 跨版升级区间补齐（5.6.190 -> 5.6.200 精准 10 次）：下载时批量记账、秒重启后新版续补、覆盖安装自动识别跨度、回退不触发；
//   3. 历史全量分批补偿 + v1 状态无缝迁移（已记过的老版本不重记）；
//   6. 启动积压补记（resumePending）与组件补记（backfillComponents）均合并为单次 Edge 会话；
//   7. 页面脚本 buildApiRecordScript 的 skipLoginCheck 与 429 限流判定。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const CONFIG = require('../core/app-update/openx-config');
const openxSource = require('../core/app-update/openx-source');
const signing = require('../core/app-update/manifest-signing');
const manifestLib = require('../core/app-update/manifest');
manifestLib.currentRuntime = () => ({ electron: '41.2.0', native: {} });
const { packPayload } = require('../core/app-update/payload');
const tokenCache = require('../main/openx-token-cache');
const {
  createOpenxDownloadRecorder,
  buildApiRecordScript,
  RECORD_FILE,
  EDGE_RETRY_AFTER_MS,
  EDGE_NO_ACCOUNT_COOLDOWN_MS,
  EDGE_LOGIN_FAIL_LONG_THRESHOLD,
} = require('../main/openx-download-recorder');
const {
  backfillHistory,
  noteUpgradeSpan,
  collectUpgradeBatch,
  rangeReleases,
  STATE_FILE,
} = require('../main/openx-history-backfill');
const { backfillComponents } = require('../main/openx-component-backfill');
const { createAppUpdateController } = require('../main/app-update-controller');

const ENV = { AI_HUB_OPENX: '1' };
const SITE = new URL(CONFIG.fileSite);
const PAGE_URL = SITE.origin + '/Demo-Project/download';
const T0 = Date.UTC(2026, 11, 1);
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p || 'hub-batch-'));
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

function makePages(fromPatch, toPatch, { skip = [], member = [] } = {}) {
  const records = [], details = new Map();
  let id = 2000;
  for (let p = fromPatch; p <= toPatch; p += 1) {
    const v = `5.6.${p}`;
    if (skip.includes(v)) continue;
    id += 1;
    records.push({ id, version: `v${v}`, releaseTime: new Date(T0 + (p - fromPatch) * HOUR).toISOString() });
    details.set(String(id), [
      { id: id * 10 + 1, originalFileName: `AIHubHuawei-${v}-update.gz`, url: `https://file.${SITE.hostname}/openx-file/AIHubHuawei-${v}-update.gz` },
      { id: id * 10 + 2, originalFileName: `AIHubHuawei-Setup-${v}.exe`, url: `https://file.${SITE.hostname}/openx-file/AIHubHuawei-Setup-${v}.exe` },
    ]);
  }
  for (const v of member) {
    id += 1;
    records.push({ id, version: `member-v${v}`, releaseTime: new Date(T0).toISOString() });
    details.set(String(id), [{ id: id * 10 + 1, originalFileName: `AIHubHuawei-${v}-update.gz`, url: `https://file.${SITE.hostname}/openx-file/m.gz` }]);
  }
  return { records, details };
}

function mkItem(v, rid) {
  return {
    version: v,
    releaseVersion: `v${v}`,
    releaseId: rid,
    packageId: rid * 10 + 1,
    file: `AIHubHuawei-${v}-update.gz`,
    pageUrl: PAGE_URL,
    kind: 'upgrade-span',
  };
}

test('单会话批量记账：10 个版本只拉起 1 次无头 Edge，全部入账且再次调用 0 次 Edge', async t => {
  const dir = tmp('ox-b1-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let batchCalls = 0;
  const seenInBatch = [];
  const recorder = createOpenxDownloadRecorder({
    dataDir: dir,
    env: ENV,
    logger: {},
    batchSpacingMs: 0,
    runBatchSession: async (items, opts) => {
      batchCalls += 1;
      const results = [];
      for (const it of items) {
        seenInBatch.push(it.version);
        const rec = { key: it.version, version: it.version, ok: true, method: 'api-download1', apiPaths: ['/openxApi/project/release_id/download1'] };
        results.push(rec);
        opts.onItemResult?.(it, rec);
      }
      return { ok: true, succeeded: results.length, total: items.length, results, tookMs: 120 };
    },
  });
  const items = Array.from({ length: 10 }, (_, i) => mkItem(`5.6.${191 + i}`, 300 + i));
  const r1 = await recorder.recordBatch(items);
  assert.equal(r1.status, 'recorded');
  assert.equal(r1.recorded, 10);
  assert.equal(r1.failed, 0);
  assert.equal(batchCalls, 1, '10 个版本必须只开 1 次 Edge');
  assert.equal(seenInBatch.length, 10);
  assert.equal(recorder.diagnostics().pendingCount, 0);
  assert.equal(recorder.diagnostics().recordedCount, 10);
  // 重复再记同一批：全部命中去重缓存，0 次 Edge
  const r2 = await recorder.recordBatch(items);
  assert.equal(r2.status, 'recorded');
  assert.equal(r2.recorded, 0);
  assert.equal(r2.cached, 10);
  assert.equal(batchCalls, 1);
  recorder.dispose();
});

test('跨版升级 5.6.190 -> 5.6.200：精准补齐中间 10 个版本（5.6.191..5.6.200），只开 1 次 Edge；回退不触发', async t => {
  const dir = tmp('ox-span-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pages = makePages(185, 200, { member: ['5.6.195'] });
  const span = rangeReleases(pages, '5.6.190', '5.6.200');
  assert.equal(span.length, 10);
  assert.equal(span[0].version, '5.6.200');
  assert.equal(span[9].version, '5.6.191');
  assert.deepEqual(rangeReleases(pages, '5.6.200', '5.6.195'), [], '版本回退不生成补记区间');

  // 模拟用户从 5.6.190 覆盖安装 / 静默重启升到 5.6.200（历史已补完的场景）
  let edgeOpens = 0;
  const recorded = [];
  const recorder = createOpenxDownloadRecorder({
    dataDir: dir,
    env: ENV,
    logger: {},
    batchSpacingMs: 0,
    runBatchSession: async (items, opts) => {
      edgeOpens += 1;
      const results = [];
      for (const it of items) {
        recorded.push(it.version);
        const rec = { key: it.version, version: it.version, ok: true, method: 'api-download1' };
        results.push(rec);
        opts.onItemResult?.(it, rec);
      }
      return { ok: true, succeeded: results.length, total: items.length, results };
    },
  });
  // 先设状态为：老版本 5.6.190 且历史已补完
  fs.writeFileSync(path.join(dir, STATE_FILE), JSON.stringify({
    schema: 2, lastVersion: '5.6.190', maxSeenVersion: '5.6.190',
    pendingSpans: [], upgradeTodo: [], historyDone: true, lastHistoryBatchAt: T0,
  }));
  const src = { loadPages: async () => pages, projectName: () => 'Demo-Project' };
  const r = await backfillHistory({ version: '5.6.200', recorder, openxSource: src, dataDir: dir, now: () => T0 + HOUR, logger: {} });
  assert.equal(r.status, 'finished');
  assert.equal(r.recorded, 10);
  assert.equal(r.upgradeCount, 10);
  assert.equal(edgeOpens, 1, '10 个跳版版本只开 1 次 Edge');
  assert.deepEqual(recorded, ['5.6.200', '5.6.199', '5.6.198', '5.6.197', '5.6.196', '5.6.195', '5.6.194', '5.6.193', '5.6.192', '5.6.191']);

  // 回退到 5.6.195 再升回 5.6.200：不重复触发，0 次 Edge
  const rBack = await backfillHistory({ version: '5.6.195', recorder, openxSource: src, dataDir: dir, now: () => T0 + 2 * HOUR, logger: {} });
  assert.equal(rBack.status, 'skipped');
  assert.equal(edgeOpens, 1);
  recorder.dispose();
});

// 2026-12-15（公司要求）：跨版升级只记真正下载的这一版（1 次下载 + 1 次浏览），不再把跨过的中间版本一并补记、也不落盘跨度。
// 2026-12-17（产品口径 12-17）：下载一次记 N 次下载量，N = 跨过的已发布版本数（191..200 共 10 个），各 1 次；仍不落盘跨度、不重启补记。
test('下载控制器跨版升级（5.6.190 -> 5.6.200）：12-17 起跨过的 10 个已发布版本各记 1 次（单次批量），不落盘跨度', async t => {
  openxSource._reset();
  const res = tmp('ox-ctrl-res-');
  const dataDir = tmp('ox-ctrl-data-');
  t.after(() => {
    openxSource._reset();
    fs.rmSync(res, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(res, 'app.asar'), crypto.randomBytes(1024));
  fs.mkdirSync(path.join(res, 'app.asar.unpacked'), { recursive: true });
  fs.writeFileSync(path.join(res, 'app.asar.unpacked', 'icon.ico'), 'icon');
  const gzPath = path.join(tmp('ox-ctrl-gz-'), 'pkg.gz');
  packPayload(res, gzPath);
  const gz = fs.readFileSync(gzPath);
  const sha = crypto.createHash('sha256').update(gz).digest('hex');
  const keys = crypto.generateKeyPairSync('ed25519');
  const pub = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const pem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const file200 = 'AIHubHuawei-5.6.200-update.gz';
  const inst200 = 'AIHubHuawei-Setup-5.6.200.exe';
  const manifestObj = {
    schema: 1, product: 'demo-app', version: '5.6.200', notes: ['n'],
    runtime: { electron: '41.2.0', native: {} },
    incremental: { file: file200, bytes: gz.length, sha256: sha },
    installer: { file: inst200, bytes: 4096, sha256: crypto.createHash('sha256').update(Buffer.alloc(4096)).digest('hex') },
  };
  const rawManifest = JSON.stringify(manifestObj, null, 2) + '\n';
  const sigManifest = signing.signManifest(rawManifest, pem);
  const fileHost = `https://file.${SITE.hostname}/openx-file/`;
  const pagesUrl = `https://${SITE.hostname}/gitbook/project/7938/test/_book/hub-index.json`;
  const releases = [];
  for (let p = 200; p >= 190; p -= 1) {
    const v = `5.6.${p}`;
    const rid = 5000 + p;
    const pkgs = [
      { id: rid * 10 + 1, originalFileName: `AIHubHuawei-${v}-update.gz`, url: `${fileHost}AIHubHuawei-${v}-update.gz`, tag: '更新包' },
    ];
    if (p === 200) {
      pkgs.push(
        { id: rid * 10 + 2, originalFileName: 'latest.json', url: `${fileHost}latest.json`, tag: '' },
        { id: rid * 10 + 3, originalFileName: 'latest.json.sig', url: `${fileHost}latest.json.sig`, tag: '' },
      );
    }
    releases.push({ id: rid, version: `v${v}`, time: new Date(T0 + p * HOUR).toISOString(), binaryPackages: pkgs });
  }
  openxSource._reset({ pagesUrl });
  const fetchImpl = async u => {
    u = String(u);
    if (u === pagesUrl) return json({ schema: 1, projectId: 7938, releases });
    if (u === `${fileHost}latest.json`) return new Response(rawManifest, { status: 200 });
    if (u === `${fileHost}latest.json.sig`) return new Response(sigManifest, { status: 200 });
    if (u === `${fileHost}${file200}`) return new Response(gz, { status: 200, headers: { 'content-length': String(gz.length) } });
    return new Response('404', { status: 404 });
  };

  let batchSessions = 0;
  const batchedVersions = [];
  const singles = [];
  const recorder = createOpenxDownloadRecorder({
    dataDir,
    env: ENV,
    fetchImpl,
    logger: {},
    batchSpacingMs: 0,
    runSession: async target => { singles.push(target.version); return { ok: true, method: 'api-download1' }; },
    runBatchSession: async (items, opts) => {
      batchSessions += 1;
      const results = [];
      for (const it of items) {
        batchedVersions.push(it.version);
        const r = { key: it.version, version: it.version, ok: true, method: 'api-download1' };
        results.push(r);
        opts.onItemResult?.(it, r);
      }
      return { ok: true, succeeded: results.length, total: items.length, results };
    },
  });
  const ctrl = createAppUpdateController({
    app: { quit() {} },
    config: { sources: [] },
    dataDir,
    currentVersion: '5.6.190',
    fetchImpl,
    isPackaged: true,
    resourcesPath: res,
    manifestPublicKey: pub,
    env: { ...ENV, AI_HUB_UPDATE_RESOURCES: res, AI_HUB_OPENX_PAGES_URL: pagesUrl },
    logger: {},
    openxRecorder: recorder,
  });

  await ctrl.check({ silent: false, quietAllowed: false });
  await ctrl.download();
  assert.equal(ctrl.getState().phase, 'ready');
  for (let i = 0; i < 60 && ctrl.getState().openxRecord?.status !== 'recorded'; i += 1) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(ctrl.getState().openxRecord?.status, 'recorded');
  assert.equal(batchSessions, 1, '跨过的版本在 1 次批量会话里记完');
  assert.deepEqual([...batchedVersions].sort(), Array.from({ length: 10 }, (_, i) => `5.6.${191 + i}`).sort());
  assert.deepEqual(singles, [], '不再只记目标版');
  // 不再落盘跨度（重启后也不会补记中间版本）
  const stFile = path.join(dataDir, STATE_FILE);
  const st = fs.existsSync(stFile) ? JSON.parse(fs.readFileSync(stFile, 'utf8')) : {};
  assert.ok(!(st.pendingSpans || []).some(x => x.from === '5.6.190' && x.to === '5.6.200'));
  ctrl.dispose();
});

test('v1 状态无缝迁移到 v2：旧版 done=true 的老用户自动补齐剩余历史版本，已记账老版绝不重记', async t => {
  const dir = tmp('ox-mig-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 模拟 v1 已完成前 5 版的旧状态文件 + recorder 里已记过 195..199
  fs.writeFileSync(path.join(dir, STATE_FILE), JSON.stringify({
    done: true, at: T0, finishedAt: T0, from: '5.6.200',
    todo: [], results: ['5.6.199', '5.6.198', '5.6.197', '5.6.196', '5.6.195'].map(v => ({ version: v, status: 'recorded' })),
  }));
  const pages = makePages(190, 200);
  const done = new Set(['5.6.199', '5.6.198', '5.6.197', '5.6.196', '5.6.195']);
  const calls = [];
  const recorder = {
    isEnabled: () => true,
    isInEdgeCooldown: () => false,
    diagnostics: () => ({ pendingCount: 0 }),
    statusFor: v => (done.has(v) ? { status: 'recorded' } : null),
    recordBatch: async items => {
      for (const it of items) { calls.push(it.version); done.add(it.version); }
      return { status: 'recorded', recorded: items.length, results: items.map(it => ({ version: it.version, status: 'recorded' })) };
    },
  };
  const r = await backfillHistory({ version: '5.6.200', recorder, openxSource: { loadPages: async () => pages, projectName: () => 'p' }, dataDir: dir, logger: {} });
  assert.equal(r.status, 'finished');
  assert.deepEqual(calls, ['5.6.194', '5.6.193', '5.6.192', '5.6.191', '5.6.190'], '自动跳过 v1 已记的 5 版，只补剩下 5 版');
});

test('无账号长冷却：连续 3 次确认未登录内源进入 7 天长冷却；普通失败 6 小时退避；拿回口令立即清零', async t => {
  const dir = tmp('ox-cool-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let nowTs = T0;
  let onTokenCb = null;
  const fakeCred = { onToken: fn => { onTokenCb = fn; return () => {}; } };
  let edgeRuns = 0;
  const recorder = createOpenxDownloadRecorder({
    dataDir: dir,
    env: ENV,
    logger: {},
    now: () => nowTs,
    credential: fakeCred,
    batchSpacingMs: 0,
    runBatchSession: async () => {
      edgeRuns += 1;
      return { ok: false, needsLogin: true, transient: true, reason: '需要登录（停在 login）', results: [] };
    },
  });
  const items = [mkItem('5.6.191', 1), mkItem('5.6.192', 2)];
  for (let i = 0; i < EDGE_LOGIN_FAIL_LONG_THRESHOLD; i += 1) {
    await recorder.recordBatch(items);
    nowTs += EDGE_RETRY_AFTER_MS + 1000;
  }
  assert.equal(edgeRuns, EDGE_LOGIN_FAIL_LONG_THRESHOLD);
  assert.equal(recorder.diagnostics().edgeLoginFails, EDGE_LOGIN_FAIL_LONG_THRESHOLD);
  // 2 天后仍在 7 天长冷却中：resumePending 与 backfillHistory 均不开 Edge
  nowTs = T0 + EDGE_LOGIN_FAIL_LONG_THRESHOLD * (EDGE_RETRY_AFTER_MS + 1000) + 2 * DAY;
  assert.equal(recorder.isInEdgeCooldown(), true);
  await recorder.resumePending({ delayMs: 0 });
  assert.equal(edgeRuns, EDGE_LOGIN_FAIL_LONG_THRESHOLD, '7 天长冷却期间不开 Edge');
  const hb = await backfillHistory({
    version: '5.6.200', recorder, dataDir: dir,
    openxSource: { loadPages: async () => { throw new Error('冷却期内不该读 Pages'); } },
    now: () => nowTs, logger: {},
  });
  assert.equal(hb.status, 'skipped');
  // 过 7 天后解除冷却
  nowTs += EDGE_NO_ACCOUNT_COOLDOWN_MS;
  assert.equal(recorder.isInEdgeCooldown(), false);
  onTokenCb();
  assert.equal(recorder.diagnostics().edgeLoginFails, 0);
  recorder.dispose();
});

// 2026-12-15：批量记账只被已删除的历史 / 组件补记调用，正式运行已不可达；这里如实锁住当前行为：
// 撞 429 的那条按「记账失败一律移出队列」丢掉，还没轮到的 2 条留在队列，但 resumePending 只清队列，不会再发出。
test('429 限流熔断 + 实时落盘：前 3 条成功、第 4 条撞 429 立即停手并移出队列，前 3 条永久落盘，剩余不扣尝试次数', async t => {
  const dir = tmp('ox-429-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const items = Array.from({ length: 6 }, (_, i) => mkItem(`5.6.${191 + i}`, 400 + i));
  const recorder = createOpenxDownloadRecorder({
    dataDir: dir,
    env: ENV,
    logger: {},
    batchSpacingMs: 0,
    runBatchSession: async (list, opts) => {
      const results = [];
      for (let i = 0; i < list.length; i += 1) {
        const it = list[i];
        if (i < 3) {
          const r = { key: it.version, version: it.version, ok: true, method: 'api-download1' };
          results.push(r);
          opts.onItemResult?.(it, r);
        } else {
          const r = { key: it.version, version: it.version, ok: false, rateLimited: true, transient: true, status: 429, reason: 'api-download1-http-429' };
          results.push(r);
          opts.onItemResult?.(it, r);
          break;
        }
      }
      return { ok: true, succeeded: 3, rateLimited: true, stoppedReason: 'rate-limited', results };
    },
  });
  const r = await recorder.recordBatch(items);
  assert.equal(r.recorded, 3);
  assert.equal(r.rateLimited, true);
  assert.equal(recorder.isRecorded('5.6.191'), true);
  assert.equal(recorder.isRecorded('5.6.193'), true);
  assert.equal(recorder.isRecorded('5.6.194'), false);
  // 2026-12-17（审查 P1-4）：本批跑完后没发出的也出队，不留残余误报「待补记」；后台不补记它们。
  assert.equal(recorder.diagnostics().pendingCount, 0, '撞 429 的那条和没轮到的 2 条都出队');
  assert.equal(r.unsent, 2);
  assert.equal(recorder.statusFor('5.6.194')?.status === 'pending', false, '失败那条不留待补记');
  assert.equal(recorder.diagnostics().edgeLoginFails, 0, '429 不算无账号登录失败');
  assert.equal(recorder.isInEdgeCooldown(), true, '撞限流进入 6 小时冷却');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'app-update', RECORD_FILE), 'utf8'));
  assert.equal(onDisk.pendingQueue.every(x => x.attempts === 0), true, '限流不扣尝试次数');
  assert.equal(recorder.resumePending({ delayMs: 0 }), null);
  assert.equal(recorder.diagnostics().pendingCount, 0, '启动时只清空，不再补发');
  recorder.dispose();
});

test('内存口令直调批量 + 遇 401 即时转单次 Edge 批量；12-15 起启动积压只清空不补记', async t => {
  tokenCache.clear();
  const dir = tmp('ox-tok-');
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); tokenCache.clear(); });
  let tokenHits = 0;
  let edgeSessions = 0;
  const edgeVersions = [];
  const recorder = createOpenxDownloadRecorder({
    dataDir: dir,
    env: ENV,
    logger: {},
    batchSpacingMs: 0,
    getToken: () => 'MEM-TKN',
    clearToken: () => {},
    tokenFetchImpl: async url => {
      tokenHits += 1;
      // 第 1 条成功、第 2 条遇 401
      if (tokenHits <= 2) return /is_login_w3/.test(url) ? json({ code: '0', data: true }) : new Response(null, { status: 302 });
      return json({ code: '401', message: '未认证的请求' });
    },
    runBatchSession: async (list, opts) => {
      edgeSessions += 1;
      const results = [];
      for (const it of list) {
        edgeVersions.push(it.version);
        const r = { key: it.version, version: it.version, ok: true, method: 'api-download1' };
        results.push(r);
        opts.onItemResult?.(it, r);
      }
      return { ok: true, succeeded: results.length, total: list.length, results };
    },
  });
  const items = [mkItem('5.6.191', 1), mkItem('5.6.192', 2), mkItem('5.6.193', 3), mkItem('5.6.194', 4)];
  const r = await recorder.recordBatch(items);
  assert.equal(r.recorded, 4);
  assert.equal(edgeSessions, 1, '剩余 3 条只开 1 次 Edge 批量完成');
  assert.deepEqual(edgeVersions, ['5.6.192', '5.6.193', '5.6.194']);
  recorder.dispose();

  // 2026-12-15（总负责人 #1713）：启动时 resumePending 只清空积压、不开 Edge、不记账
  const dir2 = tmp('ox-res-');
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir2, 'app-update'), { recursive: true });
  fs.writeFileSync(path.join(dir2, 'app-update', RECORD_FILE), JSON.stringify({
    version: 1, recorded: {},
    pendingQueue: [mkItem('5.6.181', 11), mkItem('5.6.182', 12), mkItem('5.6.183', 13), mkItem('5.6.184', 14)].map(x => ({ ...x, queuedAt: Date.now(), attempts: 0 })),
  }));
  let resumeSessions = 0;
  const rec2 = createOpenxDownloadRecorder({
    dataDir: dir2,
    env: ENV,
    logger: {},
    batchSpacingMs: 0,
    runBatchSession: async (list, opts) => {
      resumeSessions += 1;
      const results = [];
      for (const it of list) {
        const x = { key: it.version, version: it.version, ok: true, method: 'api-download1' };
        results.push(x);
        opts.onItemResult?.(it, x);
      }
      return { ok: true, succeeded: results.length, total: list.length, results };
    },
  });
  const res = await rec2.resumePending({ delayMs: 0 });
  assert.equal(res, null);
  assert.equal(resumeSessions, 0, '启动不再补记');
  assert.equal(rec2.diagnostics().pendingCount, 0);
  rec2.dispose();
});

test('组件历史补记：多组件合并进单次 recordBatch，只开 1 次 Edge', async t => {
  const dir = tmp('ox-comp-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pages = {
    records: [
      { id: 1, version: 'cli-claude-2.1.0', releaseTime: new Date(T0).toISOString() },
      { id: 2, version: 'cli-codex-0.120.0', releaseTime: new Date(T0).toISOString() },
      { id: 3, version: 'ppt-doctor-2.1.23', releaseTime: new Date(T0).toISOString() },
    ],
    details: new Map([
      ['1', [{ id: 11, originalFileName: 'claude.tgz' }]],
      ['2', [{ id: 21, originalFileName: 'codex.tgz' }]],
      ['3', [{ id: 31, originalFileName: 'doctor.zip.000' }]],
    ]),
  };
  let batchCalls = 0;
  const batched = [];
  const recorder = {
    isEnabled: () => true,
    isInEdgeCooldown: () => false,
    diagnostics: () => ({ pendingCount: 0 }),
    statusFor: () => null,
    recordBatch: async list => {
      batchCalls += 1;
      batched.push(...list.map(x => x.releaseVersion));
      return {
        status: 'recorded',
        recorded: list.length,
        results: list.map(x => ({ key: `rel:${x.releaseVersion.toLowerCase()}`, status: 'recorded' })),
      };
    },
  };
  const r = await backfillComponents({
    recorder,
    openxSource: { loadPages: async () => pages, projectName: () => 'Demo-Project' },
    dataDir: dir,
    scan: () => [
      { release: 'cli-claude-2.1.0', at: T0 + HOUR },
      { release: 'cli-codex-0.120.0', at: T0 + HOUR },
      { release: 'ppt-doctor-2.1.23', at: T0 + HOUR },
    ],
    env: {},
    logger: {},
  });
  assert.equal(r.status, 'finished');
  assert.equal(batchCalls, 1, '3 个组件只调 1 次批量会话');
  assert.equal(batched.length, 3);
});

test('页面脚本 buildApiRecordScript：skipLoginCheck 跳过重复 is_login_w3；429 明确标 rateLimited 且不标 sent', async () => {
  const urls = [];
  const ctx = {
    localStorage: { getItem: () => 'TOK' },
    sessionStorage: { getItem: () => null },
    AbortController,
    fetch: async url => {
      urls.push(String(url));
      return { ok: false, status: 429, type: 'basic', headers: { get: () => '' } };
    },
  };
  const res = await vm.runInNewContext(buildApiRecordScript({ releaseId: 10, packageId: 20 }, { skipLoginCheck: true }), ctx);
  assert.equal(urls.some(u => /is_login_w3/.test(u)), false, 'skipLoginCheck 不应再调 is_login_w3');
  assert.equal(res.ok, false);
  assert.equal(res.rateLimited, true);
  assert.equal(res.sent, undefined, '429 被拒收不算 sent');
});

test('collectUpgradeBatch 与 noteUpgradeSpan：去重并保留目标版排最前', async t => {
  const dir = tmp('ox-span-note-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(noteUpgradeSpan({ dataDir: dir, fromVersion: '5.6.200', toVersion: '5.6.190' }), false, '降级不记录');
  assert.equal(noteUpgradeSpan({ dataDir: dir, fromVersion: '5.6.190', toVersion: '5.6.200' }), true);
  const pages = makePages(190, 200);
  const items = collectUpgradeBatch({
    pages,
    fromVersion: '5.6.190',
    toVersion: '5.6.200',
    targetItem: { version: '5.6.200', file: 'AIHubHuawei-5.6.200-update.gz', kind: 'manual-update' },
    projectName: 'Demo-Project',
    recorder: { statusFor: v => (v === '5.6.195' ? { status: 'recorded' } : null) },
  });
  assert.equal(items.length, 9, '10 版里 195 已记过 → 剩 9 版');
  assert.equal(items[0].version, '5.6.200');
  assert.ok(items[0].releaseId && items[0].packageId, '缺附件编号自动从 Pages 补齐');
  assert.ok(!items.some(x => x.version === '5.6.195'));
});

// —— 2026-12-04 异构双审（Claude + Codex）P1/P2 回归用例 ——
test('审查回归 1：批量成功逐条落盘 + dispose 同步落盘，记成 4/10 后秒退；12-15 起重启只清空剩下 6 条不补记', async t => {
  const dir = tmp('ox-rev1-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const items = Array.from({ length: 10 }, (_, i) => mkItem(`5.6.${181 + i}`, 600 + i));
  let releaseHang;
  const rec1 = createOpenxDownloadRecorder({
    dataDir: dir, env: ENV, logger: {}, batchSpacingMs: 0,
    runBatchSession: (list, opts) => new Promise(resolve => {
      for (let i = 0; i < 4; i += 1) {
        opts.onItemResult?.(list[i], { key: list[i].version, version: list[i].version, ok: true, method: 'api-download1' });
      }
      releaseHang = () => resolve({ ok: true, succeeded: 4, results: [] });
    }),
  });
  const p = rec1.recordBatch(items);
  await new Promise(r => setTimeout(r, 30));
  rec1.dispose();
  // 在 batchSession promise 甚至尚未 resolve 时，磁盘必须已有 4 条 recorded、6 条 pending
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'app-update', RECORD_FILE), 'utf8'));
  assert.equal(Object.keys(onDisk.recorded || {}).length, 4, '成功 4 条必须已落盘');
  assert.equal((onDisk.pendingQueue || []).length, 6, '剩余 6 条留在队列');
  releaseHang();
  await p;
  // 新进程重启 resumePending（2026-12-15 起）：不补记，只清空剩下 6 条；前 4 条照旧算已记
  const resumed = [];
  const rec2 = createOpenxDownloadRecorder({
    dataDir: dir, env: ENV, logger: {}, batchSpacingMs: 0,
    runBatchSession: async (list, opts) => {
      for (const it of list) {
        resumed.push(it.version);
        opts.onItemResult?.(it, { key: it.version, version: it.version, ok: true, method: 'api-download1' });
      }
      return { ok: true, succeeded: list.length, results: [] };
    },
  });
  await rec2.resumePending({ delayMs: 0 });
  assert.equal(resumed.length, 0, '不再后台补记');
  assert.equal(rec2.diagnostics().pendingCount, 0);
  assert.equal(rec2.isRecorded('5.6.181'), true);
  rec2.dispose();
});

// 2026-12-17（审查 P1-4）：退出 w3 时这次不记，没发出的不留待补记（与 12-15 单条口径一致）。
test('w3 sign-out stops a running token batch and drops unsent items from the pending queue', async t => {
  const route = require('../main/w3-login-route');
  for (const stopDuring of ['login probe', 'first write']) {
    const dir = tmp('ox-batch-signout-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const session = new AbortController();
    route.setCenter({ enabled: () => true, isPaused: () => session.signal.aborted, signOutSignal: () => session.signal });
    const items = [mkItem('5.6.191', 2002), mkItem('5.6.192', 2003)];
    let probes = 0, writes = 0;
    const rec = createOpenxDownloadRecorder({
      dataDir: dir, env: ENV, logger: {}, batchSpacingMs: 0, getToken: () => 'fixture',
      runBatchSession: () => assert.fail('sign-out must not launch a fallback browser'),
      tokenFetchImpl: async (url, opts) => {
        if (/is_login_w3/.test(url)) {
          probes += 1;
          if (stopDuring === 'login probe') session.abort();
          return json({ code: '0', data: true });
        }
        writes += 1;
        session.abort();
        assert.ok(opts.signal.aborted, 'in-flight token request receives cancellation');
        return new Response(null, { status: 302 });
      },
    });
    try {
      const result = await rec.recordBatch(items);
      const recorded = stopDuring === 'first write' ? 1 : 0;
      assert.equal(probes, 1);
      assert.equal(writes, recorded);
      assert.equal(result.recorded, recorded);
      assert.equal(rec.diagnostics().pendingCount, 0);
      assert.equal(rec.statusFor(items[1]), null);
    } finally { rec.dispose(); route.setCenter(null); }
  }
});

test('审查回归 2：Edge 与内存口令的 sent(5xx) 项写入 ambiguous，跨启动历史补记绝不重发', async t => {
  const dir = tmp('ox-rev2-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pages = makePages(191, 195);
  // 1) Edge 路径 5.6.193 回 502(sent)
  const rec1 = createOpenxDownloadRecorder({
    dataDir: dir, env: ENV, logger: {}, batchSpacingMs: 0,
    runBatchSession: async (list, opts) => {
      for (const it of list) {
        const res = it.version === '5.6.193'
          ? { key: it.version, version: it.version, ok: false, sent: true, transient: false, status: 502, reason: 'api-download1-http-502' }
          : { key: it.version, version: it.version, ok: true, method: 'api-download1' };
        opts.onItemResult?.(it, res);
      }
      return { ok: true, succeeded: list.length - 1, results: [] };
    },
  });
  await rec1.recordBatch([mkItem('5.6.194', 2004), mkItem('5.6.193', 2003)]);
  assert.equal(rec1.statusFor('5.6.193').status, 'ambiguous');
  assert.equal(rec1.diagnostics().pendingCount, 0);
  rec1.dispose();

  const rec2 = createOpenxDownloadRecorder({
    dataDir: dir, env: ENV, logger: {}, batchSpacingMs: 0,
    getToken: () => 'TKN', clearToken: () => {},
    tokenFetchImpl: async url => (/is_login_w3/.test(url) ? json({ code: '0', data: true }) : new Response('err', { status: 503 })),
    runBatchSession: async () => { throw new Error('口令 sent 后不应退回 Edge'); },
  });
  await rec2.recordBatch([mkItem('5.6.192', 2002)]);
  assert.equal(rec2.statusFor('5.6.192').status, 'ambiguous');
  assert.equal(rec2.diagnostics().pendingCount, 0);
  rec2.dispose();

  // 3) 跨启动 backfillHistory：跳过 194(recorded) 与 193/192(ambiguous)，只补 191
  const called = [];
  const rec3 = createOpenxDownloadRecorder({
    dataDir: dir, env: ENV, logger: {}, batchSpacingMs: 0,
    runBatchSession: async (list, opts) => {
      for (const it of list) {
        called.push(it.version);
        opts.onItemResult?.(it, { key: it.version, version: it.version, ok: true, method: 'api-download1' });
      }
      return { ok: true, succeeded: list.length, results: [] };
    },
  });
  const hb = await backfillHistory({ version: '5.6.195', recorder: rec3, openxSource: { loadPages: async () => pages, projectName: () => 'p' }, dataDir: dir, logger: {} });
  assert.equal(hb.status, 'finished');
  assert.deepEqual(called, ['5.6.191'], '193 和 192 已标 ambiguous，跨启动绝不重发');
  rec3.dispose();
});

test('审查回归 3：批量执行中途关闭记账开关，立刻停止且不再塞回 pendingQueue', async t => {
  const dir = tmp('ox-rev3-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let calls = 0;
  let rec;
  rec = createOpenxDownloadRecorder({
    dataDir: dir, env: ENV, logger: {}, batchSpacingMs: 0,
    getToken: () => 'TKN', clearToken: () => {},
    tokenFetchImpl: async url => {
      if (/is_login_w3/.test(url)) return json({ code: '0', data: true });
      calls += 1;
      if (calls === 1) rec.setEnabled(false);
      return new Response(null, { status: 302 });
    },
    runBatchSession: async () => { throw new Error('关闭后不应开 Edge'); },
  });
  await rec.recordBatch([mkItem('5.6.191', 1), mkItem('5.6.192', 2), mkItem('5.6.193', 3)]);
  assert.equal(calls, 1, '关闭后立刻停止发后续请求');
  assert.equal(rec.diagnostics().pendingCount, 0, '关闭后绝不重新塞回 pendingQueue');
  rec.dispose();
});

test('审查回归 4：排队期间复查冷却防连续开 2 次 Edge；口令 429 触发冷却；7 天无账号长冷却拦住直接升级', async t => {
  const dir = tmp('ox-rev4-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let nowTs = T0;
  let edgeRuns = 0;
  const rec = createOpenxDownloadRecorder({
    dataDir: dir, env: ENV, logger: {}, now: () => nowTs, batchSpacingMs: 0,
    runBatchSession: async () => {
      edgeRuns += 1;
      await new Promise(r => setTimeout(r, 20));
      return { ok: false, needsLogin: true, transient: true, reason: '需要登录', results: [] };
    },
  });
  // 两批同时排队（均设 respectCooldown: true）：第 1 批失败进入冷却后，第 2 批执行前复查不再开 Edge
  const [a, b] = await Promise.all([
    rec.recordBatch([mkItem('5.6.191', 1)], { respectCooldown: true }),
    rec.recordBatch([mkItem('5.6.192', 2)], { respectCooldown: true }),
  ]);
  assert.equal(edgeRuns, 1, '排队中第二批必须复查冷却，只开 1 次 Edge');
  assert.equal(a.ranEdge, true);
  assert.equal(b.ranEdge, false);
  // 再经历 2 次过期后登录失败 → 满 3 次进入 7 天长冷却
  for (let i = 0; i < 2; i += 1) {
    nowTs += EDGE_RETRY_AFTER_MS + 1000;
    await rec.recordBatch([mkItem('5.6.193', 3)]);
  }
  assert.equal(edgeRuns, 3);
  assert.equal(rec.isInLongCooldown(), true);
  // 7 天长冷却期内，即使直接升级调用 recordBatch（未传 respectCooldown）也不再开 Edge 扰民
  nowTs += DAY;
  const direct = await rec.recordBatch([mkItem('5.6.194', 4)]);
  assert.equal(direct.ranEdge, false);
  assert.equal(edgeRuns, 3);
  rec.dispose();

  const dir2 = tmp('ox-rev4b-');
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  let tokCalls = 0;
  const rec2 = createOpenxDownloadRecorder({
    dataDir: dir2, env: ENV, logger: {}, batchSpacingMs: 0,
    getToken: () => 'TKN', clearToken: () => {},
    tokenFetchImpl: async url => {
      tokCalls += 1;
      return /is_login_w3/.test(url) ? json({ code: '0', data: true }) : new Response('too many', { status: 429 });
    },
  });
  const r429 = await rec2.recordBatch([mkItem('5.6.191', 1)], { respectCooldown: true });
  assert.equal(r429.rateLimited, true);
  assert.equal(rec2.isInEdgeCooldown(), true, '口令 429 必须触发冷却');
  const prevTok = tokCalls;
  await rec2.recordBatch([mkItem('5.6.192', 2)], { respectCooldown: true });
  assert.equal(tokCalls, prevTok, '429 冷却期内下一批不再打口令接口');
  rec2.dispose();
});

test('审查回归 5：pending 不被误判 historyDone；异步写盘合并并发 noteUpgradeSpan；缺主文件时 v1 已记版不重发', async t => {
  const dir = tmp('ox-rev5-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pages = makePages(191, 195);
  // 1) 所有历史版都在 pending 中：绝不能把 historyDone 标 true
  const recPending = {
    isEnabled: () => true,
    isInEdgeCooldown: () => false,
    diagnostics: () => ({ pendingCount: 4 }),
    statusFor: () => ({ status: 'pending' }),
  };
  const r1 = await backfillHistory({ version: '5.6.195', recorder: recPending, openxSource: { loadPages: async () => pages, projectName: () => 'p' }, dataDir: dir, logger: {} });
  assert.equal(r1.status, 'skipped');
  const st1 = JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8'));
  assert.equal(st1.historyDone, false, 'pending 不是终态，绝不能打 historyDone');

  // 2) backfillHistory 异步期间并发 noteUpgradeSpan：写盘必须合并保留新跨度
  const dir2 = tmp('ox-rev5b-');
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  const recSlow = {
    isEnabled: () => true,
    isInEdgeCooldown: () => false,
    diagnostics: () => ({ pendingCount: 0 }),
    statusFor: () => null,
    recordBatch: async list => {
      // 模拟批量执行期间用户触发了新一轮 5.6.195 -> 5.6.200 升级下载
      noteUpgradeSpan({ dataDir: dir2, fromVersion: '5.6.195', toVersion: '5.6.200' });
      return { status: 'recorded', recorded: list.length, results: list.map(x => ({ version: x.version, status: 'recorded' })) };
    },
  };
  await backfillHistory({ version: '5.6.195', recorder: recSlow, openxSource: { loadPages: async () => pages, projectName: () => 'p' }, dataDir: dir2, logger: {} });
  const st2 = JSON.parse(fs.readFileSync(path.join(dir2, STATE_FILE), 'utf8'));
  assert.ok(st2.pendingSpans.some(s => s.from === '5.6.195' && s.to === '5.6.200'), '并发写入的新跨度绝不能被覆盖丢失');

  // 3) 缺少 openx-download-record.json 时，v1 迁移的 legacyRecorded 仍保护不重发
  const dir3 = tmp('ox-rev5c-');
  t.after(() => fs.rmSync(dir3, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir3, STATE_FILE), JSON.stringify({
    done: true, at: T0, from: '5.6.195', todo: [],
    results: [{ version: '5.6.194', status: 'recorded' }, { version: '5.6.193', status: 'recorded' }],
  }));
  const sentVers = [];
  const recEmpty = {
    isEnabled: () => true, isInEdgeCooldown: () => false, diagnostics: () => ({ pendingCount: 0 }), statusFor: () => null,
    recordBatch: async list => {
      sentVers.push(...list.map(x => x.version));
      return { status: 'recorded', recorded: list.length, results: list.map(x => ({ version: x.version, status: 'recorded' })) };
    },
  };
  await backfillHistory({ version: '5.6.195', recorder: recEmpty, openxSource: { loadPages: async () => pages, projectName: () => 'p' }, dataDir: dir3, logger: {} });
  assert.deepEqual(sentVers, ['5.6.192', '5.6.191'], '即使记账主文件丢失，v1 已记的 194/193 仍绝不重发');
});
