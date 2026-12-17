'use strict';
// 内源无感下载记录器单测（2026-11-25）：
// 覆盖：检查更新永不触发记录；大版本与小版本/静默更新均触发；版本去重；秒点立即重启后启动补记；
// 后台失败静默降级不影响 phase=ready；开关关闭停止记录；手动下载完整包也后台补记并进诊断；
// 浏览器定位脚本语法有效且能按 packageTag / 文件名 / 兜底匹配。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');

const manifestLib = require('../core/app-update/manifest.js');
manifestLib.currentRuntime = () => ({ electron: '41.2.0', native: {} });
const openxConfig = require('../core/app-update/openx-config.js');
const openxSource = require('../core/app-update/openx-source.js');
const signing = require('../core/app-update/manifest-signing.js');
const { packPayload } = require('../core/app-update/payload.js');
const { createAppUpdateController, registerAppUpdateIpc } = require('../main/app-update-controller.js');
const { registerDownloadSourceIpc } = require('../main/download-source-ipc.js');
const {
  createOpenxDownloadRecorder,
  defaultRunSession,
  buildApiRecordScript,
  buildLocateScript,
  sanitizeApiPath,
  isDownloadLikeUrl,
  RECORD_FILE,
} = require('../main/openx-download-recorder.js');

const API = openxSource.DEFAULT_API;
const SITE = new URL(openxConfig.fileSite).hostname;
const FILE_HOST = `https://file.${SITE}/openx-file/`;
const ENV = { AI_HUB_OPENX: '1' };
const KEYS = crypto.generateKeyPairSync('ed25519');
const PUB = KEYS.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const PEM = KEYS.privateKey.export({ type: 'pkcs8', format: 'pem' });

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const jsonResp = obj => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });
const settle = async (fn, ms = 3000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (fn()) return true;
    await new Promise(r => setTimeout(r, 15));
  }
  return false;
};

function makeFixture({ currentVersion = '5.6.106', targetVersion = '5.6.107', projectName = 'Demo-Hub-Project', releaseVersion, packageTag } = {}) {
  const res = tmp('oxrec-res-');
  fs.writeFileSync(path.join(res, 'app.asar'), crypto.randomBytes(2048));
  fs.mkdirSync(path.join(res, 'app.asar.unpacked'), { recursive: true });
  fs.writeFileSync(path.join(res, 'app.asar.unpacked', 'icon.ico'), 'icon');
  const gzPath = path.join(tmp('oxrec-gz-'), 'pkg.gz');
  packPayload(res, gzPath);
  const gz = fs.readFileSync(gzPath);
  const file = `DemoHub-${targetVersion}-update.gz`;
  const instFile = `DemoHub-Setup-${targetVersion}.exe`;
  const m = {
    schema: 1,
    product: 'DemoHub',
    version: targetVersion,
    notes: ['note-1'],
    runtime: { electron: '41.2.0', native: {} },
    incremental: { file, bytes: gz.length, sha256: sha(gz) },
    installer: { file: instFile, bytes: 4096, sha256: sha(Buffer.alloc(4096)) },
  };
  const rawManifest = JSON.stringify(m, null, 2) + '\n';
  const relVer = releaseVersion || `v${targetVersion}`;
  const tag = packageTag || `${file}（Hub 自动更新用的完整更新包）`;
  const fetchImpl = async u => {
    u = String(u);
    if (u.startsWith(API + 'by_project_id')) {
      return jsonResp({ code: '0', data: { name: projectName, records: [{ id: 12536, version: relVer, releaseTime: '2026-11-25 16:00:00' }] } });
    }
    if (u.startsWith(API + 'by_id')) {
      return jsonResp({
        code: '0',
        data: {
          binaryPackages: [
            { id: 101, originalFileName: 'latest.json', tag: 'latest.json', url: FILE_HOST + 'latest.json' },
            { id: 102, originalFileName: 'latest.json.sig', tag: 'latest.json.sig', url: FILE_HOST + 'latest.json.sig' },
            { id: 103, originalFileName: file, tag, url: FILE_HOST + file },
            { id: 104, originalFileName: instFile, tag: '安装版（推荐）：双击安装，也可直接覆盖安装旧版', url: FILE_HOST + instFile },
          ],
        },
      });
    }
    if (u === FILE_HOST + 'latest.json') return new Response(rawManifest, { status: 200 });
    if (u === FILE_HOST + 'latest.json.sig') return new Response(signing.signManifest(rawManifest, PEM), { status: 200 });
    if (u === FILE_HOST + file) return new Response(gz, { status: 200, headers: { 'content-length': String(gz.length) } });
    return new Response('not found', { status: 404 });
  };
  return { res, dataDir: tmp('oxrec-data-'), fetchImpl, currentVersion, targetVersion, file, instFile, tag, projectName, relVer };
}

test.beforeEach(() => openxSource._reset());

test('openx-source：从 by_project_id 动态读取项目名并透传 packageId / packageTag', async () => {
  const fx = makeFixture();
  const hit = await openxSource.find({ file: fx.file, version: fx.targetVersion, fetchImpl: fx.fetchImpl, env: ENV });
  assert.ok(hit);
  assert.equal(hit.releaseId, 12536);
  assert.equal(hit.releaseVersion, fx.relVer);
  assert.equal(hit.packageId, 103);
  assert.equal(hit.packageTag, fx.tag);
  assert.equal(hit.projectName, fx.projectName);
  assert.equal(openxSource.projectName(), fx.projectName);
  assert.equal(openxSource.downloadPageUrl(), `https://${SITE}/${fx.projectName}/download`);
});

test('检查更新永不触发内源下载记录；真正下载大版本（5.7.0）才触发并推送感谢状态', async () => {
  const fx = makeFixture({ currentVersion: '5.6.106', targetVersion: '5.7.0' });
  const calls = [];
  const sent = [];
  const recorder = createOpenxDownloadRecorder({
    dataDir: fx.dataDir,
    env: ENV,
    fetchImpl: fx.fetchImpl,
    logger: { info() {}, warn() {} },
    runSession: async target => {
      calls.push(target);
      return { ok: true, method: 'dom-click', tookMs: 120, apiPaths: ['/openxApi/project/version/release/download'] };
    },
  });
  const c = createAppUpdateController({
    app: { quit() {} },
    config: { sources: [] },
    dataDir: fx.dataDir,
    currentVersion: fx.currentVersion,
    fetchImpl: fx.fetchImpl,
    isPackaged: true,
    resourcesPath: fx.res,
    manifestPublicKey: PUB,
    env: { ...ENV, AI_HUB_UPDATE_RESOURCES: fx.res },
    logger: { info() {}, warn() {} },
    sendToRenderer: (_ch, s) => sent.push(s),
    openxRecorder: recorder,
  });

  await c.check({ silent: false, quietAllowed: false });
  assert.equal(c.getState().phase, 'available');
  await new Promise(r => setTimeout(r, 80));
  assert.equal(calls.length, 0, '检查更新绝不能触发下载记录');

  await c.download();
  assert.equal(c.getState().phase, 'ready');
  // 2026-12-17：本夹具没有版本索引，5.6.106 → 5.7.0 之间发布过几版核不了，只记目标版并如实显示「记了 1 版」，不说全部计入。
  assert.equal(await settle(() => c.getState().openxRecord?.status === 'partial'), true);
  assert.equal(c.getState().openxRecord.count, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].version, '5.7.0');
  assert.equal(calls[0].packageId, 103);
  assert.equal(calls[0].packageTag, fx.tag);
  assert.equal(calls[0].pageUrl, `https://${SITE}/${fx.projectName}/download`);
  assert.equal(calls[0].kind, 'manual-update');
  assert.ok(sent.some(s => s.openxRecord && s.openxRecord.status === 'partial' && s.openxRecord.version === '5.7.0'));
  const diag = c.openxRecordDiagnostics();
  assert.equal(diag.stats.attempted, 1);
  assert.equal(diag.stats.succeeded, 1);
  assert.equal(diag.stats.failed, 0);
  c.dispose();
});

// 2026-12-15：后台静默下载已去掉；小版本由用户点「检查更新」下载，同样计 1 次（manual-update）。
// 2026-12-17：这次点击另记 1 次浏览（viewOnly 会话）；不带 force 的调用方（组件、手动完整包）仍按版本去重。
test('小版本（5.6.106 → 5.6.107）用户点检查更新下载：计入内源下载一次 + 浏览一次，不带 force 的同版本不重复计数', async () => {
  const fx = makeFixture({ currentVersion: '5.6.106', targetVersion: '5.6.107' });
  const calls = [];
  const views = [];
  const recorder = createOpenxDownloadRecorder({
    dataDir: fx.dataDir,
    env: ENV,
    fetchImpl: fx.fetchImpl,
    logger: { info() {}, warn() {} },
    runSession: async (target, opts) => {
      if (opts && opts.viewOnly) { views.push(target); return { ok: true, method: 'edge-view' }; }
      calls.push(target);
      return { ok: true, method: 'dom-click', tookMs: 90 };
    },
  });
  const c = createAppUpdateController({
    app: { quit() {} },
    config: { sources: [] },
    dataDir: fx.dataDir,
    currentVersion: fx.currentVersion,
    fetchImpl: fx.fetchImpl,
    isPackaged: true,
    resourcesPath: fx.res,
    manifestPublicKey: PUB,
    env: { ...ENV, AI_HUB_UPDATE_RESOURCES: fx.res },
    logger: { info() {}, warn() {} },
    openxRecorder: recorder,
  });

  await c.check({ silent: true, quietAllowed: true });
  assert.notEqual(c.getState().phase, 'ready', '后台检查不再下载');
  assert.equal(calls.length, 0);
  await c.checkByUser();
  assert.equal(await settle(() => c.getState().phase === 'ready'), true);
  assert.notEqual(c.getState().quiet, true);
  assert.equal(await settle(() => c.getState().openxRecord?.status === 'recorded'), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].version, '5.6.107');
  assert.equal(calls[0].kind, 'manual-update');
  assert.equal(await settle(() => views.length === 1), true, '这次点击记 1 次浏览');

  // 同一版本再次调用 record（不带 force）：命中去重缓存，不再拉起无头浏览器。
  const dup = await recorder.record({ version: '5.6.107', file: fx.file });
  assert.equal(dup.status, 'recorded');
  assert.equal(dup.cached, true);
  assert.equal(calls.length, 1);
  c.dispose();
});

// 2026-12-15（总负责人 #1713）：取消后台补记——新版启动时 resumePending 只清空队列、不连网。
test('秒点立即重启中断后台记录：pending 落盘；12-15 起新版启动不再补记，只清空队列', async () => {
  const dataDir = tmp('oxrec-resume-');
  let started = false;
  let releaseFirst;
  const firstRun = createOpenxDownloadRecorder({
    dataDir,
    env: ENV,
    logger: { info() {}, warn() {} },
    runSession: () => new Promise(resolve => {
      started = true;
      releaseFirst = () => resolve({ ok: false, transient: true, reason: '已取消' });
    }),
  });
  const p1 = firstRun.record({
    version: '5.6.108',
    releaseVersion: 'v5.6.108',
    packageTag: 'DemoHub-5.6.108-update-delta.gz（增量小包）',
    file: 'DemoHub-5.6.108-update-delta.gz',
    pageUrl: `https://${SITE}/Demo-Hub-Project/download`,
  });
  assert.equal(await settle(() => started), true);
  // 模拟用户立刻点「立即重启」：旧进程 dispose 中断在途会话后，即使会话收尾返回取消，也绝不能抹掉磁盘上的 pending。
  firstRun.dispose();
  releaseFirst();
  await p1;
  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'app-update', RECORD_FILE), 'utf8'));
  assert.equal(onDisk.pending.version, '5.6.108', '退出中断后 pending 必须保留在磁盘供新版补记');
  assert.equal(onDisk.stats.failed, 0, '退出中断不计入失败');

  // 新版本启动：resumePending 只清空 pending，不调用记账会话。
  const resumedCalls = [];
  const secondRun = createOpenxDownloadRecorder({
    dataDir,
    env: ENV,
    logger: { info() {}, warn() {} },
    resumeDelayMs: 20,
    runSession: async target => {
      resumedCalls.push(target);
      return { ok: true, method: 'dom-click', tookMs: 55 };
    },
  });
  const res = await secondRun.resumePending({ delayMs: 20 });
  assert.equal(res, null);
  assert.equal(resumedCalls.length, 0);
  assert.equal(secondRun.diagnostics().pending, null);
  assert.equal(secondRun.diagnostics().pendingCount, 0);
  assert.equal(secondRun.isRecorded('5.6.108'), false);
  secondRun.dispose();
});

test('后台无头记录失败（未登录 / Edge 缺失 / 超时）：静默降级，不报错也不影响 phase=ready', async () => {
  const fx = makeFixture({ currentVersion: '5.6.106', targetVersion: '5.6.109' });
  const recorder = createOpenxDownloadRecorder({
    dataDir: fx.dataDir,
    env: ENV,
    fetchImpl: fx.fetchImpl,
    logger: { info() {}, warn() {} },
    runSession: async () => ({ ok: false, needsLogin: true, transient: true, reason: '需要登录' }),
  });
  const c = createAppUpdateController({
    app: { quit() {} },
    config: { sources: [] },
    dataDir: fx.dataDir,
    currentVersion: fx.currentVersion,
    fetchImpl: fx.fetchImpl,
    isPackaged: true,
    resourcesPath: fx.res,
    manifestPublicKey: PUB,
    env: { ...ENV, AI_HUB_UPDATE_RESOURCES: fx.res },
    logger: { info() {}, warn() {} },
    openxRecorder: recorder,
  });

  await c.check({ silent: false, quietAllowed: false });
  await c.download();
  assert.equal(c.getState().phase, 'ready');
  assert.equal(c.getState().error, null);
  assert.equal(await settle(() => c.getState().openxRecord?.status === 'failed'), true);
  assert.equal(c.getState().phase, 'ready', '记录失败绝不改变更新就绪状态');
  assert.equal(c.getState().error, null, '记录失败绝不向用户报错');
  const diag = c.openxRecordDiagnostics();
  assert.equal(diag.stats.attempted, 1);
  assert.equal(diag.stats.succeeded, 0);
  assert.equal(diag.stats.failed, 1);
  assert.equal(diag.stats.lastReason, '需要登录');
  // 2026-12-15（总负责人 #1713）：没记成就算了，不留待补记、不再重试。
  assert.equal(diag.pending, null, '临时失败也不留待补记');
  assert.equal(diag.pendingCount, 0);
  c.dispose();
});

test('用户关闭开关后停止记录，且 IPC 通道已注册', async () => {
  const fx = makeFixture({ currentVersion: '5.6.106', targetVersion: '5.6.110' });
  let count = 0;
  const recorder = createOpenxDownloadRecorder({
    dataDir: fx.dataDir,
    env: ENV,
    fetchImpl: fx.fetchImpl,
    logger: { info() {}, warn() {} },
    runSession: async () => { count += 1; return { ok: true }; },
  });
  const c = createAppUpdateController({
    app: { quit() {} },
    config: { sources: [] },
    dataDir: fx.dataDir,
    currentVersion: fx.currentVersion,
    fetchImpl: fx.fetchImpl,
    isPackaged: true,
    resourcesPath: fx.res,
    manifestPublicKey: PUB,
    env: { ...ENV, AI_HUB_UPDATE_RESOURCES: fx.res },
    logger: { info() {}, warn() {} },
    openxRecorder: recorder,
  });
  const handles = [];
  registerAppUpdateIpc({ handle: name => handles.push(name) }, c);
  assert.ok(handles.includes('app-update:set-openx-record'));
  assert.ok(handles.includes('app-update:record-manual'));
  assert.ok(handles.includes('app-update:openx-record-diagnostics'));

  c.setOpenxRecordEnabled(false);
  assert.equal(c.getState().openxRecordEnabled, false);
  await c.check({ silent: false, quietAllowed: false });
  await c.download();
  await new Promise(r => setTimeout(r, 80));
  assert.equal(count, 0, '关闭开关后不再拉起记录');
  c.dispose();
});

test('download-source-ipc 诊断信息包含脱敏后的内源下载记录统计', async () => {
  const dataDir = tmp('oxrec-diag-');
  const recorder = createOpenxDownloadRecorder({
    dataDir,
    env: ENV,
    logger: { info() {}, warn() {} },
    runSession: async () => ({ ok: true, tookMs: 100 }),
  });
  await recorder.record({ version: '5.6.107', file: 'a.gz', pageUrl: `https://${SITE}/Demo/download` });
  const ipc = registerDownloadSourceIpc({ handle() {} }, { env: ENV, openxRecorder: recorder });
  const text = await ipc.diagnostics('app-update');
  assert.match(text, /内源下载记录：已开启 · 成功 1\/1 · 最近 v5\.6\.107 已计入/);
  assert.doesNotMatch(text, /token|cookie|password/i);
  recorder.dispose();
});

test('工具函数与脚本：同源 API 记录脚本与 DOM 定位兜底脚本均无语法错误、排除复制链接按钮、路径脱敏准确', () => {
  const apiDl1 = buildApiRecordScript({ projectId: 7938, releaseId: 12569, releaseVersion: 'v5.6.107', packageId: 33876, urlSource: 1 });
  const apiLog1 = buildApiRecordScript({ projectId: 7938, releaseId: 12569, releaseVersion: 'v5.6.107', packageId: 33876, urlSource: 0 });
  assert.doesNotThrow(() => new vm.Script(apiDl1), 'download1 API 记录脚本必须无语法错误');
  assert.doesNotThrow(() => new vm.Script(apiLog1), 'log1 API 记录脚本必须无语法错误');
  assert.match(apiDl1, /\/openxApi\/project\/release_id\/download1/);
  assert.match(apiDl1, /redirect:\s*'manual'/);
  assert.match(apiLog1, /\/openxApi\/report\/project_version_download\/log1/);

  const script = buildLocateScript({
    releaseVersion: 'v5.6.104 完整安装包',
    version: '5.6.104',
    packageTag: '安装版（推荐）：双击安装，也可直接覆盖安装旧版',
    file: 'DemoHub-Setup-5.6.104.exe',
  }, { clickDirect: true });
  assert.doesNotThrow(() => new vm.Script(script), '注入页面的定位脚本必须无语法错误');
  assert.match(script, /copy-link/, '定位兜底脚本必须排除复制链接按钮');
  assert.equal(sanitizeApiPath(`https://${SITE}/openxApi/project/version/12536/download?token=secret`), '/openxApi/project/version/:id/download');
  assert.equal(sanitizeApiPath('https://example.invalid/other'), '');
  assert.equal(isDownloadLikeUrl(`https://file.${SITE}/openx-file/a.gz`, 'a.gz'), true);
  assert.equal(isDownloadLikeUrl(`https://${SITE}/openxApi/visitOpenXRecord/saveRecord?visitUrl=x`, 'a.gz'), false);
  assert.equal(isDownloadLikeUrl(`https://${SITE}/openxApi/project/release_id/download1?releaseId=1&packageId=2`, 'a.gz'), true);
});

test('openx-source 分片大组件包（.000/.001）也透传 projectId / releaseId / packageId / urlSource', async () => {
  const fetchImpl = async u => {
    u = String(u);
    if (u.startsWith(API + 'by_project_id')) {
      return jsonResp({ code: '0', data: { name: 'Demo-Hub-Project', records: [{ id: 501, version: 'ppt-doctor-2.1.18', releaseTime: '2026-11-25 18:00:00' }] } });
    }
    if (u.startsWith(API + 'by_id')) {
      return jsonResp({
        code: '0',
        data: {
          binaryPackages: [
            { id: 9001, originalFileName: 'PPT-Doctor-2.1.18.zip.000', tag: '分片 0', urlSource: 1, url: FILE_HOST + 'PPT-Doctor-2.1.18.zip.000' },
            { id: 9002, originalFileName: 'PPT-Doctor-2.1.18.zip.001', tag: '分片 1', urlSource: 1, url: FILE_HOST + 'PPT-Doctor-2.1.18.zip.001' },
          ],
        },
      });
    }
    return new Response('404', { status: 404 });
  };
  const hit = await openxSource.find({ file: 'PPT-Doctor-2.1.18.zip', release: 'ppt-doctor-2.1.18', fetchImpl, env: ENV });
  assert.ok(hit);
  assert.equal(hit.urls.length, 2);
  assert.equal(hit.projectId, openxSource.PROJECT_ID);
  assert.equal(hit.releaseId, 501);
  assert.equal(hit.packageId, 9001);
  assert.equal(hit.packageTag, '分片 0');
  assert.equal(hit.urlSource, 1);
});

test('界面渲染源码守卫：仅 recorded 显示感谢文案，失败静默，不破坏原有完整安装包直链逻辑', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app-update.js'), 'utf8');
  assert.match(src, /rec && rec\.status === 'recorded'/);
  assert.match(src, /data-au-openx-recorded/);
  // 2026-12-15（#1738）：「下载后自动计入内源下载量」勾选项已从更新窗删掉，不再给用户可开关的后台行为。
  assert.doesNotMatch(src, /<input type="checkbox" data-au="openx-record"/);
  assert.doesNotMatch(src, /<input type="checkbox" data-au="quiet"/);
  assert.doesNotMatch(src, /补回了/);
});

test('组件推广：downloadWithFallback 校验通过后触发组件记账钩子，校验失败或钩子抛错绝不影响下载', async () => {
  const { downloadWithFallback, onOpenxDownloadSuccess } = require('../core/app-update/downloader.js');
  const body = Buffer.from('component-pack-bytes-ok');
  const expectOk = { file: 'pet-pack-1.0.0.zip', bytes: body.length, sha256: sha(body) };
  const fetchImpl = async u => {
    u = String(u);
    if (u.startsWith(API + 'by_project_id')) {
      return jsonResp({ code: '0', data: { name: 'Demo-Hub-Project', records: [{ id: 88, version: 'pet-role-1.0.0', releaseTime: '2026-11-25 12:00:00' }] } });
    }
    if (u.startsWith(API + 'by_id')) {
      return jsonResp({ code: '0', data: { binaryPackages: [{ id: 881, originalFileName: expectOk.file, tag: '桌宠包 1.0.0', url: FILE_HOST + expectOk.file }] } });
    }
    if (u === FILE_HOST + expectOk.file) return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } });
    return new Response('nope', { status: 404 });
  };
  const seen = [];
  const off1 = onOpenxDownloadSuccess(evt => { seen.push(evt); });
  const off2 = onOpenxDownloadSuccess(() => { throw new Error('listener boom'); });
  try {
    // 1. 哈希校验失败绝不触发钩子
    const bad = await downloadWithFallback({
      sources: [],
      version: '1.0.0',
      expect: { ...expectOk, sha256: '0'.repeat(64) },
      dest: path.join(tmp('oxcomp-bad-'), expectOk.file),
      fetchImpl,
      openx: { env: ENV, release: 'pet-role-1.0.0' },
    });
    assert.equal(bad.ok, false);
    assert.equal(seen.length, 0);

    // 2. 下载校验通过触发钩子，且另一监听抛错不影响返回 ok=true
    const ok = await downloadWithFallback({
      sources: [],
      version: '1.0.0',
      expect: expectOk,
      dest: path.join(tmp('oxcomp-ok-'), expectOk.file),
      fetchImpl,
      openx: { env: ENV, release: 'pet-role-1.0.0' },
    });
    assert.equal(ok.ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].releaseVersion, 'pet-role-1.0.0');
    assert.equal(seen[0].packageTag, '桌宠包 1.0.0');
    assert.equal(seen[0].projectName, 'Demo-Hub-Project');

    // 3. skipRecordHook=true（Hub 自身更新已单独记账）不重复触发组件钩子
    const skipped = await downloadWithFallback({
      sources: [],
      version: '1.0.0',
      expect: expectOk,
      dest: path.join(tmp('oxcomp-skip-'), expectOk.file),
      fetchImpl,
      openx: { env: ENV, release: 'pet-role-1.0.0', skipRecordHook: true },
    });
    assert.equal(skipped.ok, true);
    assert.equal(seen.length, 1);
  } finally {
    off1();
    off2();
  }
});

test('组件去重与多条待补记队列：同版本号不同组件互不冲突，同组件多文件去重，退出中断后两条进队；12-15 起重启只清空不补记', async () => {
  const dataDir = tmp('oxcomp-queue-');
  const seen = [];
  const rec = createOpenxDownloadRecorder({
    dataDir,
    env: ENV,
    logger: { info() {}, warn() {} },
    runSession: async target => {
      seen.push(target.releaseVersion);
      return { ok: true, method: 'dom-click', tookMs: 40, apiRequests: ['POST /openxApi/project/version/download'] };
    },
  });
  const pageUrl = `https://${SITE}/Demo-Hub-Project/download`;
  // 两个组件都是 1.0.0：各自计一次
  await rec.record({ kind: 'component', version: '1.0.0', releaseVersion: 'meeting-asr-1.0.0', file: 'asr-part1.bin', pageUrl });
  await rec.record({ kind: 'component', version: '1.0.0', releaseVersion: 'meeting-asr-1.0.0', file: 'asr-part2.bin', pageUrl });
  await rec.record({ kind: 'component', version: '1.0.0', releaseVersion: 'boot-splash-1.0.0', file: 'splash.zip', pageUrl });
  assert.deepEqual(seen, ['meeting-asr-1.0.0', 'boot-splash-1.0.0'], '同组件多文件去重、不同组件同版本号互不覆盖');
  assert.deepEqual(rec.diagnostics().stats.lastApiRequests, ['POST /openxApi/project/version/download']);
  rec.dispose();

  // 两条组件连下中途退出：两条都进 pendingQueue，重启后全部补记成功
  let releaseHang;
  const blocked = createOpenxDownloadRecorder({
    dataDir,
    env: ENV,
    logger: { info() {}, warn() {} },
    runSession: () => new Promise(r => { releaseHang = () => r({ ok: false, transient: true, reason: '已取消' }); }),
  });
  const p1 = blocked.record({ kind: 'component', version: '1.2.3', releaseVersion: 'cli-dsh-1.2.3', file: 'dsh.zip', pageUrl });
  const p2 = blocked.record({ kind: 'component', version: '22.0.0', releaseVersion: 'cli-node-22.0.0', file: 'node.zip', pageUrl });
  await new Promise(r => setTimeout(r, 30));
  blocked.dispose();
  releaseHang?.();
  await Promise.all([p1, p2]);

  const resumed = [];
  const next = createOpenxDownloadRecorder({
    dataDir,
    env: ENV,
    logger: { info() {}, warn() {} },
    resumeDelayMs: 15,
    runSession: async target => { resumed.push(target.releaseVersion); return { ok: true, tookMs: 30 }; },
  });
  assert.equal(next.diagnostics().pendingCount, 2);
  await next.resumePending({ delayMs: 15 });
  assert.deepEqual(resumed, [], '不再后台补记');
  assert.equal(next.diagnostics().pendingCount, 0);
  next.dispose();
});

test('legacy Edge does not issue a single record after sign-out during the login probe', async t => {
  const dir = tmp('oxrec-edge-signout-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const signOut = new AbortController();
  let completeProbe, writes = 0, closed = false;
  const result = defaultRunSession({ releaseId: 123, packageId: 456, pageUrl: `https://${SITE}/Demo-Hub-Project/download` }, {
    signal: signOut.signal, pollMs: 1, findEdgeFn: () => 'fixture-edge',
    launchEdge: async () => ({ tmp: dir, close: async () => { closed = true; } }),
    listPages: async () => [{ type: 'page', webSocketDebuggerUrl: 'fixture' }],
    connect: async () => ({
      close() {},
      async send(method, params) {
        if (method !== 'Runtime.evaluate') return { result: {} };
        if (params.expression.includes('/openxApi/index/admin/info')) {
          return new Promise(resolve => { completeProbe = resolve; });
        }
        writes += 1;
        return { result: { result: { value: { ok: true } } } };
      },
    }),
  });
  assert.ok(await settle(() => completeProbe), 'reached the login probe');
  signOut.abort();
  completeProbe({ result: { result: { value: { host: SITE, ready: 'complete', authOk: true } } } });
  const outcome = await result;
  assert.equal(writes, 0);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, '已取消');
  assert.ok(closed);
});

test('单条记账已发出但无回执：关闭后仍可识别待核验，既不切 Edge 也不重记', async t => {
  const dataDir = tmp('oxrec-uncertain-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const target = { kind: 'component', version: '1.2.3', releaseVersion: 'test-1.2.3', file: 'test.zip',
    releaseId: 123, packageId: 456, pageUrl: `https://${SITE}/Demo-Hub-Project/download` };
  const logger = { info() {}, warn() {} };
  let writes = 0;
  const recorder = createOpenxDownloadRecorder({
    dataDir, env: ENV, logger, getToken: () => 'fixture', runSession: () => assert.fail('fallback after write'),
    tokenFetchImpl: async url => {
      if (url.endsWith('/is_login_w3')) return jsonResp({ code: '0', data: true });
      writes += 1;
      recorder.dispose();
      throw new Error('disconnected after write');
    },
  });
  const result = await recorder.record(target);
  assert.equal(result.sent, true);
  assert.equal(writes, 1);
  const restarted = createOpenxDownloadRecorder({ dataDir, env: ENV, logger, runSession: () => assert.fail('replay after restart') });
  try {
    assert.equal(restarted.statusFor(target).status, 'ambiguous');
    assert.equal((await restarted.record(target)).status, 'ambiguous');
    assert.equal(restarted.diagnostics().pendingCount, 0);
  } finally { restarted.dispose(); }
});

test('two queued single requests with the same unresolved key send one write', async t => {
  const dataDir = tmp('oxrec-queued-uncertain-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let writes = 0;
  const recorder = createOpenxDownloadRecorder({ dataDir, env: ENV, logger: { info() {}, warn() {} },
    runSession: async () => { writes += 1; return { ok: false, sent: true, transient: false, reason: 'response lost' }; } });
  const target = { version: '5.6.900', file: 'fixture.zip', pageUrl: `https://${SITE}/Demo-Hub-Project/download` };
  try {
    const [first, second] = await Promise.all([recorder.record(target), recorder.record(target)]);
    assert.equal(first.sent, true);
    assert.equal(second.status, 'ambiguous');
    assert.equal((await recorder.record(target)).status, 'ambiguous');
    assert.equal(writes, 1);
    assert.equal(recorder.diagnostics().pendingCount, 0);
  } finally { recorder.dispose(); }
});

test('single endpoint throttling never falls through to Edge or spends a pending attempt', async t => {
  const dataDir = tmp('oxrec-single-429-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const target = { version: '5.6.901', releaseId: 234, packageId: 567, pageUrl: `https://${SITE}/Demo-Hub-Project/download` };
  let limited = 0;
  const recorder = createOpenxDownloadRecorder({ dataDir, env: ENV, logger: { info() {}, warn() {} }, getToken: () => 'fixture',
    runSession: () => assert.fail('HTTP 429 must not switch to browser'), tokenFetchImpl: async url => {
      if (url.endsWith('/is_login_w3')) return jsonResp({ code: '0', data: true });
      limited += 1;
      return new Response('', { status: 429 });
    } });
  try {
    for (let i = 0; i < 3; i += 1) assert.equal((await recorder.record(target)).rateLimited, true);
    assert.equal(limited, 3);
    // 2026-12-15：限流也不留待补记（不再有后台补记）。
    assert.equal(recorder.diagnostics().pendingCount, 0);
    assert.notEqual(recorder.statusFor(target)?.status, 'pending');
  } finally { recorder.dispose(); }
});

test('PPT 团队素材包（teamPackFromOpenx）校验通过后触发组件记账钩子', async () => {
  const { onOpenxDownloadSuccess } = require('../core/app-update/downloader.js');
  const { teamPackFromOpenx } = require('../core/company-assistant/ppt-materials.js');
  const buf = Buffer.from('ppt-materials-zip-bytes');
  const manifest = { version: '2.3.0', archive: { size: buf.length, hash: sha(buf) } };
  const file = 'pptutor-materials-2.3.0.zip';
  const fetchImpl = async u => {
    u = String(u);
    if (u.startsWith(API + 'by_project_id')) {
      return jsonResp({ code: '0', data: { name: 'Demo-Hub-Project', records: [{ id: 99, version: 'ppt-materials-2.3.0', releaseTime: '2026-11-25 12:00:00' }] } });
    }
    if (u.startsWith(API + 'by_id')) {
      return jsonResp({ code: '0', data: { binaryPackages: [{ id: 991, originalFileName: file, tag: '素材包 2.3.0', url: FILE_HOST + file }] } });
    }
    if (u === FILE_HOST + file) return new Response(buf, { status: 200, headers: { 'content-length': String(buf.length) } });
    return new Response('nope', { status: 404 });
  };
  const seen = [];
  const off = onOpenxDownloadSuccess(evt => seen.push(evt));
  try {
    const out = await teamPackFromOpenx(fetchImpl, manifest, { env: ENV });
    assert.ok(Buffer.isBuffer(out));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].releaseVersion, 'ppt-materials-2.3.0');
    assert.equal(seen[0].file, file);
  } finally {
    off();
  }
});
