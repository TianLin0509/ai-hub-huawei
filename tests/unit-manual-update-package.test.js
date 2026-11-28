'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { pack, inspect, copyPayload, eligibility } = require('../core/app-update/manual-package');
const { signManifest } = require('../core/app-update/manifest-signing');
const { discoverDirectories, createManualPackageWatcher } = require('../core/app-update/manual-package-watch');
const { createAppUpdateController, registerAppUpdateIpc } = require('../main/app-update-controller');
const { packPayload } = require('../core/app-update/payload');
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const pem = privateKey.export({ format: 'pem', type: 'pkcs8' });
const runtime = { electron: '41.2.0', native: {} };
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const wait = ms => new Promise(r => setTimeout(r, ms));
function root(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubup-unit-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
async function fixture(dir, { version = '5.6.154', product = 'AI HUB-Huawei', rt = runtime, payload } = {}) {
  payload ||= crypto.randomBytes(4096);
  const manifest = { schema: 1, product, version, runtime: rt,
    incremental: { file: `AIHubHuawei-${version}-update.gz`, bytes: payload.length, sha256: sha(payload) },
    installer: { file: `AIHubHuawei-Setup-${version}.exe`, bytes: 2048, sha256: 'a'.repeat(64) } };
  const manifestBuf = Buffer.from(JSON.stringify(manifest));
  const sigBuf = Buffer.from(signManifest(manifestBuf, pem));
  const payloadPath = path.join(dir, `${version}-${crypto.randomUUID()}.gz`);
  fs.writeFileSync(payloadPath, payload);
  const outPath = path.join(dir, `${version}-${crypto.randomUUID()}.hubup`);
  await pack({ manifestBuf, sigBuf, payloadPath, outPath, publicKey });
  return { outPath, payload, manifestBuf, sigBuf, payloadPath, manifest };
}
const context = () => ({ product: 'AI HUB-Huawei', version: '5.6.152', runtime });

test('流式打包、验签、偏移、长度、sha256 和暂存载荷往返；改名也可认', async t => {
  const dir = root(t), f = await fixture(dir);
  const renamed = path.join(dir, 'uuid (1)'); fs.renameSync(f.outPath, renamed);
  const info = await inspect(renamed, { publicKey });
  assert.equal(info.signatureValid, true); assert.equal(info.payloadValid, true);
  assert.equal(info.payloadOffset, 16 + f.manifestBuf.length + f.sigBuf.length);
  assert.equal(info.payloadLength, f.payload.length); assert.equal(info.payloadSha256, sha(f.payload));
  const dest = path.join(dir, 'stage', 'payload.gz');
  await copyPayload(renamed, dest, { publicKey });
  assert.deepEqual(fs.readFileSync(dest), f.payload); assert.ok(fs.existsSync(renamed));
  await assert.rejects(copyPayload(renamed, dest, { publicKey }), { code: 'EEXIST' });
  assert.deepEqual(fs.readFileSync(dest), f.payload);
});

test('篡改清单、签名、payload、截断及伪造超长头均被拒绝', async t => {
  const dir = root(t), f = await fixture(dir), original = fs.readFileSync(f.outPath);
  for (const [name, mutate] of [
    ['manifest', b => { b[15] ^= 1; return b; }],
    ['signature', b => { b[16 + f.manifestBuf.length] ^= 1; return b; }],
    ['payload', b => { b[b.length - 1] ^= 1; return b; }],
    ['truncated', b => b.subarray(0, b.length - 1)],
    ['length', b => { b.writeUInt32BE(0xffffffff, 8); return b; }],
    ['header', b => b.subarray(0, 10)],
  ]) {
    const file = path.join(dir, name); fs.writeFileSync(file, mutate(Buffer.from(original)));
    await assert.rejects(inspect(file, { publicKey }), undefined, name);
  }
  await assert.rejects(inspect(f.outPath), /签名/);
});

test('旧版本、同版本、产品不符不采用；运行时不符保留完整安装包提示', async t => {
  const dir = root(t);
  for (const [opts, ok, kind] of [[{ version: '5.6.151' }, false], [{ version: '5.6.152' }, false], [{ product: 'Other' }, false],
    [{ rt: { electron: '99.0.0', native: {} } }, true, 'full'], [{ rt: { ...runtime, native: { pty: '2.0.0' } } }, true, 'full'], [{}, true, 'incremental']]) {
    const f = await fixture(dir, opts), info = await inspect(f.outPath, { publicKey });
    const result = eligibility(info, context()); assert.equal(result.ok, ok); if (kind) assert.equal(result.kind, kind);
  }
});

test('目录发现涵盖系统下载、桌面、Edge/Chrome 所有用户和 Firefox 自定义配置并去重', async t => {
  const dir = root(t), local = path.join(dir, 'Local'), roaming = path.join(dir, 'Roaming');
  const downloads = path.join(dir, 'Downloads'), desktop = path.join(dir, 'Desktop');
  const edge = path.join(dir, 'EdgeDownloads'), chrome = path.join(dir, 'ChromeDownloads'), firefox = path.join(dir, 'FirefoxDownloads');
  for (const [browser, profile, download] of [['Microsoft/Edge', 'Default', downloads], ['Microsoft/Edge', 'Profile 1', edge], ['Google/Chrome', 'Profile 2', chrome]]) {
    const file = path.join(local, browser, 'User Data', profile, 'Preferences');
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ download: { default_directory: download } }));
  }
  const ffRoot = path.join(roaming, 'Mozilla', 'Firefox'), custom = path.join(dir, 'CustomFirefox');
  fs.mkdirSync(ffRoot, { recursive: true }); fs.mkdirSync(custom);
  fs.writeFileSync(path.join(ffRoot, 'profiles.ini'), `[Profile0]\nIsRelative=0\nPath=${custom}\n`);
  fs.writeFileSync(path.join(custom, 'prefs.js'), `user_pref("browser.download.dir", ${JSON.stringify(firefox)});`);
  const result = await discoverDirectories({ app: { getPath: n => n === 'downloads' ? downloads : desktop }, env: { LOCALAPPDATA: local, APPDATA: roaming } });
  assert.deepEqual(new Set(result), new Set([downloads, desktop, edge, chrome, firefox]));
});

test('启动单次扫描等稳定再读，跳过半包、旧包、子目录、72 小时外文件，取最高新版本', async t => {
  const dir = root(t); let detected = null;
  const watcher = createManualPackageWatcher({ directories: [dir], context, publicKey, stableMs: 30, onCandidate: c => { detected = c; }, logger: { warn() {} } });
  t.after(() => watcher.dispose());
  const newest = await fixture(dir, { version: '5.6.158' }); fs.renameSync(newest.outPath, path.join(dir, 'uuid'));
  await fixture(dir, { version: '5.6.154' }); await fixture(dir, { version: '5.6.151' });
  const partial = await fixture(dir, { version: '5.6.190' }); fs.renameSync(partial.outPath, partial.outPath + '.crdownload');
  const old = await fixture(dir, { version: '5.6.180' }); fs.utimesSync(old.outPath, new Date(0), new Date(0));
  const subdir = path.join(dir, 'nested'); fs.mkdirSync(subdir); await fixture(subdir, { version: '5.6.200' });
  await watcher.scan(); assert.equal(detected, null);
  await wait(100); await watcher.scan(); assert.equal(detected.version, '5.6.158');
  assert.equal(path.basename(detected.path), 'uuid');
});

test('监视期间下载完成可被发现，改写后拒绝、删除后清除，30 分钟窗口可停止', async t => {
  const dir = root(t), f = await fixture(dir); fs.renameSync(f.outPath, f.outPath + '.part');
  const watcher = createManualPackageWatcher({ directories: [dir], context, publicKey, stableMs: 15, intervalMs: 20, durationMs: 250, logger: { warn() {} } });
  t.after(() => watcher.dispose()); await watcher.start();
  fs.renameSync(f.outPath + '.part', f.outPath); await wait(100); await watcher.scan();
  assert.equal(watcher.getCandidate()?.version, '5.6.154');
  fs.writeFileSync(f.outPath, 'corrupted'); await watcher.scan(); await wait(50); await watcher.scan(); assert.equal(watcher.getCandidate(), null);
  fs.rmSync(f.outPath); await watcher.scan(); assert.equal(watcher.getCandidate(), null);
  await wait(170); assert.equal(watcher.isWatching(), false);
});

test('真实控制器识别后交原 stageIncremental 暂存，保留下载原件，IPC 只提供动作不接受任意文件路径', async t => {
  const dir = root(t), downloads = path.join(dir, 'downloads'), res = path.join(dir, 'resources'); fs.mkdirSync(downloads); fs.mkdirSync(res);
  fs.writeFileSync(path.join(res, 'app.asar'), crypto.randomBytes(8192));
  const gz = path.join(dir, 'update.gz'); packPayload(res, gz);
  const f = await fixture(downloads, { payload: fs.readFileSync(gz) });
  const app = new EventEmitter(); app.isPackaged = true; app.getName = () => 'AI Hub Community';
  const emitted = [];
  const c = createAppUpdateController({ app, config: {}, dataDir: path.join(dir, 'data'), currentVersion: '5.6.152', manifestPublicKey: publicKey,
    sendToRenderer: (_channel, state) => emitted.push(state),
    resourcesPath: res, manualPackageRuntime: runtime, manualPackageDirectories: [downloads], logger: { warn() {} }, openxLoginLister: null,
    env: { AI_HUB_OPENX: '0', AI_HUB_QUIET_UPDATE: '0', AI_HUB_UPDATE_RESOURCES: res, AI_HUB_UPDATE_PROGRESS_UI: '0' } });
  t.after(() => c.dispose());
  await c.scanManualPackages(); await wait(2100); await c.scanManualPackages();
  assert.equal(c.getState().manualPackage.version, '5.6.154');
  const ready = await c.prepareManualPackage(); assert.equal(ready.phase, 'ready'); assert.equal(ready.plan.variant, 'complete');
  assert.equal(emitted.find(s => s.phase === 'downloading' && s.manualPreparing)?.latest?.version, '5.6.154');
  assert.ok(fs.existsSync(f.outPath)); assert.deepEqual(fs.readFileSync(path.join(dir, 'data', 'app-update', 'new', 'app.asar')), fs.readFileSync(path.join(res, 'app.asar')));
  const handlers = new Map(); registerAppUpdateIpc({ handle: (name, fn) => handlers.set(name, fn) }, c);
  assert.ok(handlers.has('app-update:watch-manual')); assert.ok(handlers.has('app-update:prepare-manual'));
  c.dispose(); assert.equal(app.listenerCount('browser-window-focus'), 0);
});

test('焦点扫描进行中收到新请求时补扫，找得到首次目录快照之后才落盘的包', async t => {
  const dir = root(t);
  let entered, release;
  const began = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const readdir = fs.promises.readdir.bind(fs.promises);
  let scans = 0;
  t.mock.method(fs.promises, 'readdir', async (target, options) => {
    const entries = await readdir(target, options);
    if (target === dir && ++scans === 1) { entered(); await gate; }
    return entries;
  });
  const watcher = createManualPackageWatcher({ directories: [dir], context, publicKey, stableMs: 0, logger: { warn() {} } });
  t.after(() => { release(); watcher.dispose(); });
  const first = watcher.scan();
  await began;
  await fixture(dir);
  const second = watcher.scan();
  release(); await Promise.all([first, second]);
  for (let i = 0; i < 100 && !watcher.getCandidate(); i++) await wait(10);
  assert.equal(watcher.getCandidate()?.version, '5.6.154');
  assert.equal(scans, 2);
});

test('已认出包在安装前被删除：失败后立即清除候选和安装按钮的状态', async t => {
  const dir = root(t), f = await fixture(dir);
  const c = createAppUpdateController({ app: {}, config: { productName: 'AI HUB-Huawei' }, dataDir: path.join(dir, 'data'),
    currentVersion: '5.6.152', manifestPublicKey: publicKey, manualPackageRuntime: runtime, manualPackageDirectories: [dir],
    logger: { warn() {} }, openxLoginLister: null, env: { AI_HUB_OPENX: '0', AI_HUB_QUIET_UPDATE: '0', AI_HUB_UPDATE_FORCE_APPLY: '1' } });
  t.after(() => c.dispose());
  await c.scanManualPackages(); await wait(2100); await c.scanManualPackages();
  assert.equal(c.getState().manualPackage?.version, '5.6.154');
  fs.rmSync(f.outPath);
  const failed = await c.prepareManualPackage();
  assert.equal(failed.phase, 'idle'); assert.equal(failed.manualPackage, null); assert.ok(failed.manualError);
});

test('监视期间轮询和焦点扫描复用目录列表，下次开启监视才重读浏览器配置', async t => {
  const dir = root(t), downloads = path.join(dir, 'downloads'); fs.mkdirSync(downloads);
  const prefs = path.join(dir, 'local', 'Microsoft', 'Edge', 'User Data', 'Default', 'Preferences');
  fs.mkdirSync(path.dirname(prefs), { recursive: true }); fs.writeFileSync(prefs, JSON.stringify({ download: { default_directory: downloads } }));
  const readFile = fs.promises.readFile.bind(fs.promises); let reads = 0;
  t.mock.method(fs.promises, 'readFile', (file, ...args) => { if (file === prefs) reads++; return readFile(file, ...args); });
  const watcher = createManualPackageWatcher({ app: { getPath: () => downloads }, home: dir,
    env: { LOCALAPPDATA: path.join(dir, 'local'), APPDATA: path.join(dir, 'roaming') }, context, publicKey,
    stableMs: 0, intervalMs: 10, durationMs: 120, logger: { warn() {} } });
  t.after(() => watcher.dispose()); await watcher.start();
  await wait(70); await watcher.scan(); await watcher.scan(); assert.equal(reads, 1);
  await wait(100); assert.equal(watcher.isWatching(), false);
  await watcher.start(); assert.equal(reads, 2);
});
