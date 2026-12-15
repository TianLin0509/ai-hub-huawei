'use strict';
// 2026-12-15（公司要求：后台不再连内源，免得产生虚假的浏览量和下载量）：没有用户操作时，这些入口一律不发请求。
//   - 社区广场精选目录：打开页面只用缓存 / 随包精选，点「刷新」才取；
//   - 收件地址：后台调用（background）只用本机缓存，不读版本索引与发布附件、不借登录；
//   - 一键更新控制器：startBackgroundChecks 不再定时查更新；
//   - 下载记账：启动补记只清空队列。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));

test('社区广场精选目录：refresh=false 不连网，refresh=true 才取', async () => {
  const { loadCatalog } = require('../core/community-plaza/catalog');
  const calls = [];
  const fetchImpl = async url => { calls.push(String(url)); return { ok: true, status: 200, headers: { get: () => '' }, text: async () => JSON.stringify({ items: [] }) }; };
  const dataDir = tmp('plaza-1215-');
  const env = { AI_HUB_PLAZA_CATALOG_URL: 'https://pages.example.invalid/community-plaza.json' };
  try {
    const r = await loadCatalog({ dataDir, fetchImpl, env });
    assert.equal(calls.length, 0, '打开页面不连网');
    assert.ok(Array.isArray(r.items) && r.items.length > 0, '照常给随包精选');
    await loadCatalog({ dataDir, fetchImpl, env, refresh: true });
    assert.equal(calls.length, 1, '点「刷新」才取');
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('收件地址：后台调用只用本机缓存，不读内源；前台调用照常去取', async () => {
  const { createReceiverAddress } = require('../core/feedback-receiver-address');
  const calls = [];
  const fetchImpl = async url => { calls.push(String(url)); throw new Error('offline'); };
  const dataDir = tmp('recv-1215-');
  let logins = 0;
  try {
    const ra = createReceiverAddress({ dataDir, fetchImpl, readViaLogin: async () => { logins += 1; return { ok: false }; },
      config: { api: 'https://openx.example.invalid/openxApi/project/version/release/query/', projectId: 7938, fileSite: 'https://openx.example.invalid/' } });
    const bg = await ra.resolve({ background: true });
    assert.equal(calls.length, 0, '后台不连内源');
    assert.equal(logins, 0, '后台不借登录');
    assert.deepEqual(bg.urls, []);
    assert.equal(bg.from, 'none');
    await ra.resolve({ force: true });
    assert.ok(calls.length > 0, '用户操作（force）照常去取');
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('一键更新：startBackgroundChecks 之后不连更新源（启动、定时都不查）', async () => {
  const { createAppUpdateController } = require('../main/app-update-controller');
  const calls = [];
  const c = createAppUpdateController({ app: { quit() {}, on() {}, removeListener() {} }, dataDir: tmp('au-1215-'), currentVersion: '5.6.338',
    config: { sources: [{ id: 'a', name: 'A', manifest: 'https://example.invalid/latest.json', files: 'https://example.invalid/v{version}/' }] },
    fetchImpl: async url => { calls.push(String(url)); throw new Error('offline'); },
    env: { AI_HUB_UPDATE_STARTUP_DELAY_MS: '1' }, isPackaged: true, resourcesPath: tmp('au-1215-res-'), logger: { warn() {}, info() {} }, prepareLaunch: () => null,
    manualPackageDirectories: [] });
  try {
    c.startBackgroundChecks();
    await new Promise(r => setTimeout(r, 200));
    assert.equal(calls.length, 0);
    assert.equal(c.getState().phase, 'idle');
    assert.equal(c.getState().quietFeature, false);
  } finally { c.dispose(); }
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'app-update-controller.js'), 'utf8');
  assert.doesNotMatch(src, /PERIODIC_CHECK_MS|OFFLINE_RECHECK_MS|STARTUP_CHECK_DELAY_MS/);
});

test('main.js：启动后不再排首次安装 / 历史版本 / 历史组件三项补记', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.doesNotMatch(main, /checkFirstInstall\(/);
  assert.doesNotMatch(main, /backfillHistory\(/);
  assert.doesNotMatch(main, /backfillComponents\(/);
});
