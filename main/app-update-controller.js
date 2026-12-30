'use strict';
// 一键更新的主进程控制器（2026-10-13，公司版）：查版本 → 从公司内源下载 → 暂存 → 用户点「立即重启」替换。
// 只有发行目标写了 update（community-edition.json）才会创建；主仓库和公开社区版没有这个入口。
// 状态全部推给渲染进程（app-update:state），界面照着画。
const fs = require('fs');
const path = require('path');
// 解包后删已下载的更新包（审查 P2-1）：杀毒软件正扫它时会报 EPERM；删不掉留给下次清，不能把已就绪的更新打成失败。
function dropDownloaded(file) { try { fs.rmSync(file, { force: true, maxRetries: 4, retryDelay: 150 }); } catch (_) {} }
const { spawn } = require('child_process');
const { validateManifest, planUpdate, currentRuntime, compareVersions, isNotableUpdate, shouldNotifyUpdate } = require('../core/app-update/manifest');
const { checkManifests, downloadWithFallback } = require('../core/app-update/downloader');
const { stageIncremental, stagingPaths, launchHelper, takeLastResult, canWriteDir } = require('../core/app-update/apply');
const { verifyLocalFiles } = require('../core/app-update/payload');
const launchGuard = require('../core/app-update/launch-guard');
const manualPackage = require('../core/app-update/manual-package');
const { createManualPackageWatcher } = require('../core/app-update/manual-package-watch');

// 2026-12-15（公司要求，用户定）：取消一切后台自动检查与后台下载——启动、定时、查不成后的再查、静默下载都去掉，
// 免得在内源产生虚假的浏览量和下载量。只有用户亲手点「检查更新」才连内源：点一次 = 查一次 +（有新版时）下载一次，
// 2026-12-17 起（产品口径 12-17）：每点一次「检查更新」计 1 次浏览；每次下载校验通过后计 N 次下载（跨过的每个已发布版本各 1 次）。
// 小版本静默送达：只改末位的版本不打扰用户（不弹窗、不挂红点），但也要真的送到。后台下载校验，用户下次关闭 Hub 时隐藏替换、不重开，
// 下次打开就是新版，并由更新日志告诉用户多了什么。装在受保护目录（要管理员授权）的不静默，仍走设置菜单。用户可以在更新窗口里关掉。
const QUIET_OFF_FILE = 'quiet-updates-off.flag';
// 上一轮升级留下的进度与标记，多久没动过算残留（r43）。
const STALE_UPGRADE_MS = 10 * 60 * 1000;
const openxSource = require('../core/app-update/openx-source');
const catalogLib = require('../core/app-update/version-catalog');
const { createOpenxDownloadRecorder } = require('./openx-download-recorder');
const { rangeReleases, allPublicReleases } = require('./openx-history-backfill');
const { createOpenxLoginLister, createOpenxAuthJson, loginListEnabled } = require('./openx-login-list');

function mergeManualMeta(raw, fullPackageMeta, statePkg) {
  const defined = m => (m ? Object.fromEntries(Object.entries(m).filter(([, v]) => v != null && v !== '')) : {});
  const sameVer = raw && raw.version && fullPackageMeta && openxSource.normVersion(raw.version) === openxSource.normVersion(fullPackageMeta.version);
  if (sameVer) return { ...defined(raw), ...defined(fullPackageMeta) };
  return (raw && raw.version ? raw : null) || fullPackageMeta || (statePkg ? { ...statePkg } : null);
}

function resolveFetch(fetchImpl) {
  if (typeof fetchImpl === 'function') return fetchImpl;
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.fetch === 'function') return (...args) => electron.net.fetch(...args);
  } catch (_) {}
  return globalThis.fetch;
}

// 程序更新包的内源查找参数（r56）：公开版按文件名在公开版版本里找；成员版只精确查 member-v<版本>（strict）。
function appOpenxOptions(version, editionOn = require('../core/app-update/openx-source').EDITION_ON) {
  if (editionOn) return {};
  return { release: require('../core/app-update/openx-source').memberReleaseName(version), strict: true };
}

// 免安装包文件名（package.json build.win.artifactName）：安装包 <名>-Setup-<版本>.exe → <名>-<版本>-win-x64.zip；认不出就仍给安装包。
function portableZipName(installerFile, version) {
  const m = /^(.+)-Setup-(\d+\.\d+\.\d+)\.exe$/i.exec(String(installerFile || ''));
  return m && m[2] === String(version) ? `${m[1]}-${m[2]}-win-x64.zip` : installerFile;
}

// 测试用的更新源（R35）：内源生效时一律不用；单测直接传 config.sources，e2e 用 AI_HUB_UPDATE_SOURCES（JSON 数组）换成本机服务。
function resolveSources(config, env) {
  if (env.AI_HUB_UPDATE_SOURCES) {
    const list = JSON.parse(env.AI_HUB_UPDATE_SOURCES);
    if (!Array.isArray(list) || !list.length) throw new Error('AI_HUB_UPDATE_SOURCES 必须是非空数组');
    return list;
  }
  const list = config && Array.isArray(config.sources) ? config.sources : [];
  return list.filter(s => s && s.id && /^https:\/\//.test(String(s.manifest || '')) && /^https:\/\//.test(String(s.files || '')));
}

function createAppUpdateController({ app, config, dataDir, currentVersion, sendToRenderer = () => {}, logger = console,
  // 内源版本清单验签用的公钥（只给单测换测试密钥；正式运行用 core/app-update/manifest-signing.js 内置公钥）。
  manifestPublicKey,
  env = process.env, fetchImpl, resourcesPath = process.resourcesPath, isPackaged = !!(app && app.isPackaged), spawnImpl = spawn,
  // 拉起新程序用的干净环境与工作目录（core/clean-launch-env.js，2026-10-19）：main.js 传入；没传时按当前环境现算。
  prepareLaunch = () => require('../core/clean-launch-env').prepareHubLaunch({ env, isPackaged, appRoot: app && typeof app.getAppPath === 'function' ? app.getAppPath() : undefined }),
  restartWait = () => null,
  // 点了「立即重启」但 Hub 没退出、回到「已下载好」时通知调用方（main.js 用它放开公司版的等待重启，r43）。
  onApplyCancelled = () => {},
  // 点「立即重启」拉起外部安装程序或替换脚本前先同步保存工作现场（磁盘满、文件占用时当场取消重启，不先起替换进程再退出）。
  beforeApply = null,
  // 点「立即重启」后最多等替换脚本留下「已开始」标记这么久，看不到就不退出（杀软重的电脑上 PowerShell 启动就要好几秒）。
  helperStartWaitMs = Number(env.AI_HUB_UPDATE_HELPER_WAIT_MS) || 15000,
  // 小版本静默送达：11-07 定先不上线；2026-11-20（第三批 K / 第四批 O）改为默认开——只改末位的版本后台下好，
  // 设置图标挂小点、底栏一行「已就绪，重启生效」，关 Hub 时换上、下次打开生效；更新窗里可关。设 AI_HUB_QUIET_UPDATE=0 整体关掉。
  // 2026-12-15 起固定关闭：不再后台下载、不在关闭 Hub 时自动换上；老用户数据目录里的开关状态和 AI_HUB_QUIET_UPDATE 都不再生效。
  quietDelivery = false,
  // 本机是不是免安装版（zip 解压即用，目录里没有卸载程序）：完整安装包会装到另一处，原目录仍是旧版（O②）。测试可注入。
  portableCopy = null,
  // 内源无感下载记录器（2026-11-25）：真正下载并校验通过后在后台同步计入内源社区下载量；测试可注入。
  openxRecorder = null,
  // R63：索引和匿名列表都查不到版本时，借本人 Edge 登录查列表（main/openx-login-list.js）。测试可注入函数；null 表示关掉；
  // 不传时只在 Hub 程序里默认开（纯 Node 单测不拉起 Edge）。
  openxLoginLister, manualPackageDirectories, manualPackageRuntime }) {
  const productName = () => { try { return (config && config.productName) || (isPackaged && app && typeof app.getName === 'function' && app.getName()) || 'AI Hub'; } catch (_) { return 'AI Hub'; } };
  // R29/R35（2026-11-24 用户定）：程序更新只走公司内源，版本清单只从内源读（签名清单，fetchManifest）；
  // 只有测试（纯 Node 单测、AI_HUB_UPDATE_SOURCES 注入本机服务）才用 sources。
  const only = () => openxSource.active(env);
  // R55：告诉内源模块本机版本，读到的版本索引比本机还旧时再试一次列表（防索引没跟上发版）。
  try { openxSource.setLocalVersion(currentVersion); } catch (_) {}
  const effectiveSources = next => (only() ? [] : resolveSources(next, env));
  let sources = effectiveSources(config);
  let allowSame = !!(config && config.switchEdition);
  const sourceEdition = openxSource.EDITION_ON ? '公开版' : '成员版';
  // r56：两个版本都真实探测内源；成员版只看 member-v<版本>（与下载时的 appOpenxOptions 同一口径）。
  const initialInternalSource = () => ({ id: 'openx', name: '内源（公司内网）', informational: true, ok: false, status: 'unknown', reason: '等待检查' });
  const probeInternalSource = async (version, file, timeoutMs) => openxSource.probe({ version, file, fetchImpl: resolveFetch(fetchImpl), env, timeoutMs,
    ...(openxSource.EDITION_ON ? {} : { strict: true, release: version ? openxSource.memberReleaseName(version) : undefined }) });
  let state = { phase: 'idle', current: currentVersion, sourceEdition, internalSource: initialInternalSource(), canApply: isPackaged || env.AI_HUB_UPDATE_FORCE_APPLY === '1' };
  let manifest = null, plan = null, abort = null, checkAbort = null, staged = null, checking = null, checkingSilent = false, lastResult = null;
  // 本次运行用户有没有亲手发起过更新操作（检查、下载、回到最新版）：没有就不在后台替用户找完整安装包（2026-12-15）。
  let userStarted = false;
  const quietTried = new Set();
  let skipQuitApply = false;
  const quietOffFile = () => path.join(stagingPaths(dataDir).root, QUIET_OFF_FILE);
  const quietEnabled = () => { if (!quietDelivery) return false; try { return !fs.existsSync(quietOffFile()); } catch (_) { return true; } };
  // 从公司内源读签名的 latest.json（core/app-update/openx-source.js fetchManifest）；测试源已读到时不走这里。
  // 内源清单要验签、版本不低于当前，总共最多 8 秒（budgetMs 可再收紧，如环境体检只给剩余时间）。
  const withInternalManifest = async (results, signal, budgetMs, allowLogin = true) => {
    if (results.some(r => r.ok) || (signal && signal.aborted)) return results;
    try {
      const r = await openxSource.fetchManifest({ fetchImpl: resolveFetch(fetchImpl), validate: validateManifest, signal, env, currentVersion,
        publicKey: manifestPublicKey, allowLogin, ...(budgetMs != null ? { timeoutMs: budgetMs } : {}) });
      if (!r.ok) logger.warn?.('[app-update] 内源版本清单未采用：' + r.reason);
      return [...results, r];
    }
    catch (error) { logger.warn?.('[app-update] 内源版本清单兜底出错：', error.message); return results; }
  };
  // 查不到清单：说清原因（连不上 → 检查公司网络；内源上还没有 → 稍后再试）。
  const noManifestError = results => {
    const r = (results || []).find(x => x && x.id === 'openx-manifest');
    return '查不到新版本：' + openxSource.userReason(r ? r.reason : '内源连不上', { file: '版本清单' });
  };
  // 下载没成：说清原因和下一步。
  const openxOnlyDownloadError = result => {
    const a = ((result && result.attempts) || []).find(x => x && x.status === 'failed' && x.reason);
    return '更新包下载没有完成：' + (a ? a.reason : openxSource.userReason('内源连不上'));
  };

  try { lastResult = takeLastResult(dataDir); } catch (error) { logger.warn?.('[app-update] 读取上次结果失败：', error.message); }
  // 关 Hub 时顺手替换没成（O）：这一版不再后台反复下、反复试，改由界面挂点提醒用户手动更新。
  if (lastResult && !lastResult.ok && lastResult.quiet && lastResult.version) quietTried.add(String(lastResult.version));
  // 上次升级半路断了、没留下结果（替换脚本还在等旧窗口时电脑重启或被结束，r43）：进度停在「进行中 / 没换成」、
  // （脚本正常结束一定会写成完成 / 放弃 / 已取消 / 最终失败，只有被打断才会停在这两种）
  // 版本比当前新、脚本已不在，就当作一次没成的升级，界面照「没升成」处理（提示原因、这一版重新提醒）。
  if (!lastResult) {
    try {
      const sp = stagingPaths(dataDir);
      const pr = JSON.parse(fs.readFileSync(sp.progress, 'utf8').replace(/^﻿/, ''));
      if (pr && (pr.state === 'running' || (pr.state === 'failed' && pr.need)) && pr.version && compareVersions(pr.version, currentVersion) > 0 && !launchGuard.lockHeld(sp.lock)) {
        lastResult = { ok: false, version: pr.version, from: pr.from || currentVersion, rolledBack: false, quiet: false, interrupted: true,
          reason: pr.reason || '上次升级在「' + (pr.label || '替换') + '」这一步中断了（升级小窗被关掉后电脑重启或程序被结束），没有换上新版本' };
        fs.rmSync(sp.progress, { force: true });
      }
    } catch (_) {}
  }
  // 上一轮升级留下的进度、按钮选择、标记（r43）：替换脚本已不在（没占着 helper.lock）、且 10 分钟没动过的才清掉。
  // 刚升级完重新打开时进度小窗还在读 progress.json（「升级完成」显示几秒后自己关），删早了它读不到状态就关不掉。
  try {
    const sp = stagingPaths(dataDir);
    if (!launchGuard.lockHeld(sp.lock)) {
      for (const x of [sp.progress, sp.decision, sp.focus, sp.started, sp.cancel]) {
        let old = false; try { old = Date.now() - fs.statSync(x).mtimeMs > STALE_UPGRADE_MS; } catch (_) {}
        if (old) fs.rmSync(x, { force: true });
      }
    }
  } catch (_) {}
  if (lastResult) state.lastResult = lastResult;
  state.quietEnabled = quietEnabled();
  state.quietFeature = !!quietDelivery;
  let fullPackageMeta = null;
  const applyOpenxRecordChange = info => {
    if (!info || !info.version) return;
    const curTarget = manifest && manifest.version ? openxSource.normVersion(manifest.version) : '';
    if (curTarget && info.version !== curTarget) return;
    if (state.openxRecord && state.openxRecord.version === info.version && state.openxRecord.status === info.status) return;
    if (info.status === 'recorded') {
      emit({ openxRecord: { version: info.version, status: 'recorded', at: info.at || new Date().toISOString() } });
    } else if (info.status === 'partial') {
      emit({ openxRecord: { version: info.version, status: 'partial', count: info.count || 0, at: new Date().toISOString() } });
    } else if (info.status === 'failed' || info.status === 'skipped') {
      emit({ openxRecord: { version: info.version, status: info.status } });
    }
  };
  const batchingVersions = new Set();
  const recorder = openxRecorder || createOpenxDownloadRecorder({
    dataDir,
    env,
    fetchImpl: resolveFetch(fetchImpl),
    logger,
    // 2026-12-17：跨版批量记账进行中，目标版自己那条的成功不单独点亮「已计入」，等整批汇总（部分成功不报全成功）。
    onChange: info => { if (!(info && batchingVersions.has(info.version))) applyOpenxRecordChange(info); },
  });
  // 只在公司版（内源生效）时挂上；每建一个控制器都重设一次，不留上一个的。
  openxSource.setLoginLister(!only() || openxLoginLister === null ? null
    : typeof openxLoginLister === 'function' ? openxLoginLister
      : loginListEnabled(env) ? createOpenxLoginLister({ env, logger }) : null);
  openxSource.setAuthJson(!only() || openxLoginLister === null ? null
    : typeof openxLoginLister === 'function' || loginListEnabled(env) ? createOpenxAuthJson({ fetchImpl: resolveFetch(fetchImpl) }) : null);
  state.openxRecordFeature = !!recorder.isActive();
  state.openxRecordEnabled = !!recorder.isEnabled();
  state.openxRecord = null;
  const isPortable = () => {
    if (typeof portableCopy === 'boolean') return portableCopy;
    // 测试与隔离模拟：AI_HUB_UPDATE_PORTABLE=1/0 指定；用 AI_HUB_UPDATE_RESOURCES 模拟安装目录时默认按安装版。
    if (env.AI_HUB_UPDATE_PORTABLE === '1' || env.AI_HUB_UPDATE_PORTABLE === '0') return env.AI_HUB_UPDATE_PORTABLE === '1';
    if (!isPackaged || env.AI_HUB_UPDATE_RESOURCES) return false;
    try { return !require('../core/portable-desktop-shortcut').isInstalledCopy(process.execPath); } catch (_) { return false; }
  };
  state.portable = isPortable();
  // 固定版本（回退后，R42 恢复）：自动更新与更新提醒暂停；回退没换上就清掉固定并告诉用户（version-catalog.js）。
  // R35 之前外网时代留下的固定（不带 channel:'openx'）在 settlePin 里清掉，本版起新写的固定保留。
  let pinned = null, versionList = null;
  try { const settled = catalogLib.settlePin(dataDir, currentVersion, lastResult); pinned = settled.pin; if (settled.failed) state.rollbackFailed = { version: settled.failed.version }; }
  catch (error) { logger.warn?.('[app-update] 读取固定版本失败：', error.message); }
  state.pinned = pinned;
  try { const rr = catalogLib.readRestoreResult(dataDir); if (rr && Date.now() - Date.parse(rr.at) < 24 * 3600 * 1000) state.restoreResult = rr; } catch (_) {}

  // 界面看到的 = 控制器状态 + 等待重启的状态（读不到就当没在等）。
  const view = () => { let wait = null; try { wait = restartWait() || null; } catch (_) {} return { ...state, restartWait: wait }; };
  // #579：换阶段（下载、回退、固定、回到最新版、换配置…）时清掉上一次「检查更新」的结果行，不让旧结论挂在新状态上。
  // 待重启复查的代次：固定版本、回到最新版、点「立即重启」时加一，在途的旧复查回来后看到代次变了就什么都不做（合 C20 复审 P2-3）。
  let refreshGen = 0;
  // 2026-12-17：用户手动检查真连上内源的次数（每次 +1 对应 1 次浏览）；最近一次下载记账排进队列的时刻。
  let realQueries = 0;
  let recordEnqueued = null;
  const reachedOpenx = results => (results || []).some(r => r && (r.ok || r.older || r.pending || r.auth));
  const emit = patch => { state = { ...state, ...(patch && 'phase' in patch ? { pending: false, errorKind: null, stagedCheck: null, stagedReplaced: null } : {}), ...patch }; if (needsFullPackage(state)) lookupFullPackage(); try { sendToRenderer('app-update:state', view()); } catch (_) {} return state; };
  // 清单的产品名来自发行标记，可能与 Electron 内部 app.getName() 不同。
  const manualContext = () => ({ version: currentVersion, product: config?.productName || require('../core/distribution').productName || productName(),
    runtime: manualPackageRuntime || currentRuntime({ resourcesPath: env.AI_HUB_UPDATE_RESOURCES || resourcesPath }) });
  const manualWatcher = createManualPackageWatcher({ app, env, context: manualContext, directories: manualPackageDirectories,
    publicKey: manifestPublicKey, logger,
    onCandidate: candidate => emit({ manualPackage: candidate ? { version: candidate.version, kind: candidate.kind, signatureValid: true } : null, manualError: null }) });
  const scanManualPackages = () => manualWatcher.scan();
  const watchManualPackages = () => manualWatcher.start();
  const onManualFocus = () => { void scanManualPackages(); };
  app?.on?.('browser-window-focus', onManualFocus);
  let manualPreparing = null;
  async function prepareManualPackage() {
    if (manualPreparing) return manualPreparing;
    if (['downloading', 'ready', 'applying'].includes(state.phase)) return state;
    manualPreparing = (async () => {
      // 已在查询的请求先收尾，避免覆盖用户接下来的暂存状态。
      if (checking) await checking;
      if (['downloading', 'ready', 'applying'].includes(state.phase)) return state;
      const candidate = manualWatcher.getCandidate();
      if (!candidate) return emit({ manualError: '没有找到可用的手动更新包，请重新下载' });
      if (!state.canApply) return emit({ manualError: '开发运行的 Hub 不能自动替换程序文件，请用安装版' });
      const dest = path.join(stagingPaths(dataDir).downloads, 'manual-' + require('node:crypto').randomUUID() + '.gz');
      emit({ phase: 'downloading', manualPreparing: true, manualStartedAt: Date.now(), quiet: false, manualError: null,
        latest: { version: candidate.version, notes: [] } });
      try {
        const info = await manualPackage.copyPayload(candidate.path, dest, { publicKey: manifestPublicKey });
        const accepted = manualPackage.eligibility(info, manualContext());
        if (!accepted.ok) throw new Error(accepted.reason);
        if (accepted.kind !== 'incremental') throw new Error('这一版要装完整安装包');
        staged = stageIncremental({ dataDir, payloadFile: dest, resourcesDir: env.AI_HUB_UPDATE_RESOURCES || resourcesPath,
          version: info.version, from: currentVersion, exe: process.execPath, args: process.argv.slice(1),
          simulateFailure: env.AI_HUB_UPDATE_SIMULATE_FAILURE || null, elevateMode: env.AI_HUB_UPDATE_ELEVATE_MODE || null,
          progressUi: env.AI_HUB_UPDATE_PROGRESS_UI !== '0', productName: productName(),
          launchWaitSeconds: env.CLAUDE_HUB_E2E_WINDOW_MODE === 'hidden' ? 0 : 15 });
        manifest = info.manifest;
        plan = { kind: 'incremental', variant: 'complete', asset: manifest.incremental };
        return emit({ phase: 'ready', manualPreparing: false, manualPackage: null, manualInstalled: true,
          quiet: false, quietPending: false, error: null, openxRecord: null, readySource: '手动更新包（签名已核对）', needsAdmin: !!staged.needsAdmin,
          latest: { version: info.version, notes: manifest.notes, publishedAt: manifest.publishedAt, notify: true },
          plan: { kind: 'incremental', variant: 'complete', bytes: manifest.incremental.bytes, file: manifest.incremental.file, reason: '手动更新包（签名已核对）' } });
      } catch (error) {
        logger.warn?.('[app-update] 手动更新包未安装：' + error.message);
        await manualWatcher.scan();
        return emit({ phase: 'idle', manualPreparing: false, manualError: error.message });
      } finally { await fs.promises.rm(dest, { force: true, maxRetries: 4, retryDelay: 150 }).catch(() => {}); }
    })().finally(() => { manualPreparing = null; });
    return manualPreparing;
  }
  // r27（2026-11-24，WeLink 2 人：老版本找不到更新途径）：检查或下载失败、上次升级没成时（读到了版本清单、只是要完整包的，原有按钮已能下），
  // 在后台从内源找最近一个比当前新的完整安装包（不依赖版本清单，openx-source.js findLatestFull），找到就放进 state.fullPackage，
  // 更新窗和失败提示据此给「下载完整安装包」按钮。没找到不报错，1 分钟内不重找。
  let fullLookup = null, fullTriedAt = 0;
  // 不在公司网络（errorKind offline）时内源根本连不上，不白找、也不占掉 1 分钟的重找冷却（R44 审查 P2-6）。
  function needsFullPackage(s) { return userStarted && !s.fullPackage && ((s.phase === 'error' && !['offline', 'auth'].includes(s.errorKind)) || (s.phase === 'none' && !!s.pending) || !!(s.lastResult && !s.lastResult.ok)); }
  function lookupFullPackage() {
    // 一次用户操作只找一次（审查 P2-01，第 2 轮：冷却期内也先消费掉）：之后的状态广播不再触发，等用户下一次点。
    userStarted = false;
    if (fullLookup || Date.now() - fullTriedAt < 60 * 1000) return;
    fullTriedAt = Date.now();
    fullLookup = openxSource.findLatestFull({ fetchImpl: resolveFetch(fetchImpl), portable: isPortable(), currentVersion, env, login: false })
      .then(r => {
        if (r && r.ok) {
          fullPackageMeta = {
            version: r.version,
            file: r.file,
            projectId: r.projectId != null ? r.projectId : null,
            releaseId: r.releaseId,
            releaseVersion: r.releaseVersion || '',
            packageId: r.packageId != null ? r.packageId : null,
            packageTag: r.packageTag || '',
            urlSource: r.urlSource != null ? r.urlSource : null,
            projectName: r.projectName || '',
          };
          emit({ fullPackage: { url: r.url, file: r.file, version: r.version, releaseId: r.releaseId } });
        }
        else logger.info?.('[app-update] 内源完整安装包未找到：' + (r && r.reason));
      })
      .catch(error => logger.warn?.('[app-update] 查内源完整安装包出错：', error.message))
      .finally(() => { fullLookup = null; });
  }
  if (needsFullPackage(state)) lookupFullPackage();

  // 2026-12-15：后台不再静默下载，quietAllowed 只留给旧调用方，恒不生效（下面 quietAllowed && willQuiet 恒假）。
  async function check({ silent = false, quietAllowed = false } = {}) {
    if (!silent) userStarted = true;
    // 已下好待重启、正在后台换成更新的版本（upgradeStaged）：手动检查不等整段下载，界面已显示「正在后台下载」（审查 P1-3）。
    if (!silent && state.phase === 'ready' && staged && upgrading) return state;
    // R44 审查 P1-1：后台静默检查（8 秒）还在跑时用户点了「检查更新 / 重试」：中断静默的那次，按手动重查（显示「正在查询」、给 20 秒）。
    if (checking && checkingSilent && !silent) {
      const prev = checking;
      if (checkAbort) checkAbort.abort();
      await prev.catch(() => {});
      if (checking === prev) { checking = null; checkAbort = null; }
    }
    if (checking) return checking;
    // 固定在旧版时：后台不查、不提醒、不静默下载；用户在版本页点「回到最新版」才恢复。
    if (pinned && silent) return state;
    // #579：已就绪时又固定了版本（手动固定，或退回旧版等重启）：用户点「检查更新」不换包，但要明确说为什么，不能没有反应。
    if (pinned && state.phase === 'ready') {
      emit({ stagedCheck: { status: 'pinned', version: pinned.version, rollback: !!(pinned.pending || state.rollback), at: Date.now() } });
      return state;
    }
    // 已下好待重启：再看一眼清单，有更新的版本就直接换成它（refreshStaged）。后台检查等它做完；
    // 用户手动点「检查更新」只等查清单，下载在后台进行，换好后界面自己刷新成新版本。
    if (state.phase === 'ready' && staged) {
      if (upgrading) return state;
      let outcome = null;
      // #579：复查途中意外出错也要落到「没查成」终态，不让结果行停在「正在确认」。
      const run = refreshStaged({ silent }).catch(error => {
        logger.warn?.('[app-update] 复查已下好的更新出错：', error && error.message);
        if (!silent) emit({ stagedCheck: { status: 'failed', reason: '没查到最新版本：' + ((error && error.message) || '未知原因'), at: Date.now() } });
        return null;
      }).then(r => { outcome = r; return state; });
      checking = run; checkingSilent = !!silent;
      try { await run; } finally { if (checking === run) { checking = null; checkAbort = null; checkingSilent = false; } }
      return outcome === 'discarded' ? check({ silent, quietAllowed }) : state;
    }
    // 正在应用（已点「立即重启」）时不另查：否则会把界面改成「有新版本」，盖掉替换进度（r43）。
    if (['downloading', 'ready', 'applying'].includes(state.phase)) return state;
    // 被手动检查接管的静默检查：中断后什么都不改，界面交给手动那次。
    const myAbort = new AbortController();
    const quit = () => (silent ? state : emit({ phase: 'idle', error: null }));
    const run = (async () => {
      if (!silent) emit({ phase: 'checking', error: null, errorKind: null });
      const fetchFn = resolveFetch(fetchImpl);
      const checkAbort = myAbort;
      // 直接读内源上的签名清单；用户点「检查更新」要真的再连一次内源（R63：手动检查时借 Edge 登录那一步也真的再试）。
      if (only()) openxSource.clearDown({ relogin: !silent });
      // 用户手动检查：凭证的 5 分钟冷却也作废，真的再取一次（任务书 A2）。
      if (only() && !silent) { try { require('./openx-credential').sharedCredential().resetCooldown(); } catch (_) {} }
      let results = only() ? [] : await checkManifests({ sources, fetchImpl: fetchFn, validate: validateManifest, signal: checkAbort.signal });
      if (checkAbort.signal.aborted) return quit();
      // R44：用户手动检查给内源 20 秒；后台检查仍按 8 秒。
      results = await withInternalManifest(results, checkAbort.signal, silent ? undefined : openxSource.MANUAL_MANIFEST_BUDGET_MS, !silent);
      if (checkAbort.signal.aborted) return quit();
      if (!silent && reachedOpenx(results)) realQueries += 1;
      const checks = results.map(r => ({ id: r.id, name: r.name, ok: r.ok, version: r.ok ? r.manifest.version : null, reason: r.reason || null }));
      const best = results.filter(r => r.ok).sort((a, b) => compareVersions(b.manifest.version, a.manifest.version))[0];
      // R29 审查 #4：内源上最新的有效清单比本机还旧（本机装了更新的包）——就是已是最新，不报错。
      const olderRow = !best ? results.find(r => r && r.id === 'openx-manifest' && r.older) : null;
      const pendingRow = !best && only() ? results.find(r => r && r.id === 'openx-manifest' && r.pending) : null;
      // 清单都没查成时不再另探一次内源（R44）：结果一样是连不上，只会让用户多等 3 秒、界面再重复一遍同一句话。
      if (!best && !olderRow && !pendingRow) {
        const row = results.find(r => r && r.id === 'openx-manifest');
        // R44：不在公司网络（快判）→ 平静说明；在公司但内源慢 → 一句话 + 旁边一个「重试」。
        // R55：内源连得上、但版本查询接口要求登录（auth）——单独一类：不说连不上、不催查网络。2026-12-15 起都不在后台再查，由用户再点。
        const errorKind = !only() ? 'error' : row && row.auth ? 'auth' : row && row.offline ? 'offline' : row && row.slow ? 'slow' : 'error';
        // 后台静默检查失败时，用户正看着的错误说明不刷回「点检查更新」（R44 审查 P1-1）。
        if (silent && state.phase === 'error') return state;
        const error = errorKind === 'offline' ? (row && row.proxy ? openxSource.OFFLINE_PROXY_TEXT : openxSource.OFFLINE_TEXT)
          : errorKind === 'slow' ? openxSource.slowText(Math.round((silent ? openxSource.MANIFEST_BUDGET_MS : openxSource.MANUAL_MANIFEST_BUDGET_MS) / 1000))
            : only() ? noManifestError(results) : '所有更新源都连不上，暂时查不到新版本';
        return emit({ phase: silent ? 'idle' : 'error', checks, internalSource: row ? { id: 'openx', name: '内源（公司内网）', informational: true, ok: false, status: 'failed', reason: row.reason } : state.internalSource,
          checkedAt: new Date().toISOString(), error, errorKind, silentFailure: silent });
      }
      const internalSource = await probeInternalSource(best?.manifest.version, best && [best.manifest.incremental?.file, best.manifest.incrementalDelta?.file, best.manifest.installer?.file].filter(Boolean));
      if (checkAbort.signal.aborted) return quit();
      checks.unshift(internalSource);
      if (olderRow) {
        manifest = null; plan = null;
        const row = checks.find(c => c.id === 'openx-manifest');
        if (row) Object.assign(row, { ok: true, version: olderRow.version || null, reason: null });
        return emit({ phase: 'none', checks, internalSource, checkedAt: new Date().toISOString(), error: null, latest: null, plan: null });
      }
      // 2026-11-25：内源连得上、只是新版清单还没上来——用户什么也做不了，不报红色错误，按「暂无可装的新版本」显示，
      // 后台照常定时再查；内源上若有更新的完整安装包，仍给下载按钮（needsFullPackage）。
      if (pendingRow) {
        manifest = null; plan = null;
        return emit({ phase: 'none', pending: true, checks, internalSource, checkedAt: new Date().toISOString(), error: null, latest: null, plan: null });
      }
      manifest = best.manifest;
      const planned = planFor(manifest);
      plan = planned.plan;
      const checked = emit({ phase: plan.kind === 'none' ? 'none' : 'available', checks, internalSource, checkedAt: new Date().toISOString(), error: null,
        latest: latestView(manifest, best.name), plan: planView(plan) });
      // quietPending（Codex 审查 P2-4）：这一版会不会由后台送达。2026-12-05 起界面提醒只看 latest.notify（shouldNotifyUpdate），
      // 只改末位的版本送不到也不挂点；唯一例外是关了自动更新的用户（设置按钮一个小点，见 renderer/app-update.js）。
      const willQuiet = shouldQuietDownload(planned.resDir);
      emit({ quietPending: willQuiet });
      if (quietAllowed && willQuiet) void quietDownload();
      return checked;
    })().catch(error => (myAbort.signal.aborted && silent ? state : emit({ phase: silent ? 'idle' : 'error', error: `检查更新失败：${error.message}` })))
      .finally(() => { if (checking === run) { checking = null; checkAbort = null; checkingSilent = false; } });
    checking = run; checkAbort = myAbort; checkingSilent = !!silent;
    return run;
  }

  // 从「当前运行的版本」升到清单 m 这一版，该下哪个包（2026-12-09 从 check 抽出，已暂存待重启时换新版也用它）。
  // 差量包（delta）的基线只认当前运行版本：已暂存还没换上的版本不算，对不上就用完整更新包。
  function planFor(m) {
    // 能核对本机文件时才走小包（开发运行、没打包又没指定 resources 时无从核对）。
    const resDir = isPackaged || env.AI_HUB_UPDATE_RESOURCES ? (env.AI_HUB_UPDATE_RESOURCES || resourcesPath) : null;
    let runtime;
    try { runtime = currentRuntime({ resourcesPath: resDir }); }
    catch (_) { runtime = { electron: process.versions.electron, native: {} }; }
    if (!isPackaged && !env.AI_HUB_UPDATE_RESOURCES) runtime = { ...runtime, native: { ...m.runtime.native } };
    let p = planUpdate(m, { version: currentVersion, runtime, allowSame });
    let variant = null;
    if (p.kind === 'incremental') {
      const delta = m.incrementalDelta;
      if (delta && resDir && (delta.schema !== 3 || delta.baseVersion === currentVersion)
        && verifyLocalFiles(delta.requires, resDir).ok) variant = 'delta';
      else if (m.incremental) {
        variant = 'complete';
        // 小包的前提是本机那些没变的文件确实还是上一版的样子；对不上就退回完整更新包，仍然一步升到最新版。
        if (delta) p = { ...p, reason: '本机有些程序文件和这一版对不上，改为下载完整更新包（仍是一步升到最新版）' };
      } else p = { kind: 'full', reason: '这一版只提供变化的程序文件，本机的程序文件对不上，需要完整安装包' };
    }
    const asset = p.kind === 'incremental' ? (variant === 'delta' ? m.incrementalDelta : m.incremental) : p.kind === 'full' ? m.installer : null;
    // 完整安装包能否无人值守：安装目录不用授权就能写（个人安装，或关了授权提示的管理员）才算（2026-11-15）。
    let unattended = p.kind !== 'full';
    if (p.kind === 'full') { try { unattended = !!(resDir && canWriteDir(resDir)); } catch (_) { unattended = false; } }
    // 免安装版遇到完整安装包（O②）：安装程序会装到「本机程序」另一处，桌面快捷方式指向的免安装目录仍是旧版，
    // 用户看到的就是「下完重启还是旧版」。不走安装程序，就地给「下载新的免安装包」。
    const portableFull = p.kind === 'full' && isPortable();
    if (portableFull) { unattended = false; p = { ...p, fullReason: p.reason, reason: '免安装版不能用安装程序原地升级（会装到另一处，原目录仍是旧版）。请下载新的免安装包，解压覆盖原目录' }; }
    // 装在受保护目录（例如安装时选了「所有用户」→ Program Files，O③）：每次替换都要管理员授权；公司电脑常常没有，就永远升不上。
    let protectedDir = false;
    if (p.kind === 'incremental' && resDir && state.canApply) { try { protectedDir = !canWriteDir(resDir); } catch (_) { protectedDir = false; } }
    return { resDir, plan: { ...p, variant, asset, silent: unattended, ...(portableFull ? { portable: true } : {}), ...(protectedDir ? { protectedDir: true } : {}) } };
  }
  const planView = p => ({ kind: p.kind, variant: p.variant, reason: p.reason, silent: p.silent, bytes: p.asset ? p.asset.bytes : 0, file: p.asset ? p.asset.file : null,
    ...(p.portable ? { portable: true } : {}), ...(p.fullReason ? { fullReason: p.fullReason } : {}), ...(p.protectedDir ? { protectedDir: true } : {}) });
  // 参数沿用 manifest 这个名字：tests/unit-20261205-update-notify-major 按源码核对提醒只经 shouldNotifyUpdate 这一处。
  const latestView = (manifest, sourceName) => ({ version: manifest.version, notes: manifest.notes, publishedAt: manifest.publishedAt, sourceName, installer: manifest.installer,
    notify: shouldNotifyUpdate(currentVersion, manifest.version, { urgent: manifest.urgent === true }), ...(manifest.urgent === true ? { urgent: true } : {}) });

  // 完整安装包静默参数（electron-builder NSIS）：/S 不出向导；--updated 按升级处理、沿用原安装目录；
  // 按原来的安装方式指定 /allusers 或 /currentuser，免得静默时装到另一处；relaunch 时 --force-run 装完重新打开。
  // 程序还开着时安装程序会自动关掉同一用户的实例，关不掉就放弃安装、原版本不受影响。
  function installerArgs({ relaunch }) {
    const norm = p => path.resolve(String(p)).toLowerCase();
    const exe = norm(process.execPath || '');
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432].filter(Boolean).map(norm);
    const perMachine = roots.some(r => exe.startsWith(r + path.sep));
    return ['/S', '--updated', perMachine ? '/allusers' : '/currentuser', ...(relaunch ? ['--force-run'] : [])];
  }

  // 只有后台自动查到的、只改末位、走增量、能直接写安装目录的才静默；同一版本失败一次就不再试，等下一版。
  function shouldQuietDownload(resDir) {
    // 固定版本时不静默下载（R42 审查 P1-2）。
    // 紧急更新（清单 urgent:true）不走静默下载：界面会主动提醒，由用户点「立即更新」（2026-12-05 审查）。
    if (pinned || !quietEnabled() || state.phase !== 'available' || !manifest || manifest.quiet === false || manifest.urgent === true || !plan) return false;
    // 完整安装包（原生组件或运行时变了）也静默：下好后退出时静默安装，不再弹安装向导（2026-11-15）。
    if (plan.kind === 'full') return !!(plan.silent && plan.asset && !isNotableUpdate(currentVersion, manifest.version) && !quietTried.has(manifest.version));
    if (!state.canApply || plan.kind !== 'incremental') return false;
    if (isNotableUpdate(currentVersion, manifest.version) || quietTried.has(manifest.version) || !resDir) return false;
    try { return canWriteDir(resDir); } catch (_) { return false; }
  }
  async function quietDownload() {
    const version = manifest.version;
    quietTried.add(version);
    emit({ quiet: true });
    try {
      const result = await download();
      // 下载途中用户固定了版本：下好的静默包直接丢弃，不留到退出时替换。
      if (pinned) { staged = null; return void emit({ phase: 'idle', quiet: false, error: null }); }
      if (result.phase !== 'ready') { logger.warn?.('[app-update] 静默下载没有完成：', result.error || result.phase); emit({ phase: 'available', quiet: false, quietPending: false, error: null }); }
    } catch (error) {
      logger.warn?.('[app-update] 静默下载出错：', error.message);
      emit({ phase: 'available', quiet: false, quietPending: false, error: null });
    }
  }
  // 已下载好、还没重启的包（静默下的，或用户自己点下载的）：每次检查都再看一眼清单（2026-12-09 起）。
  // - 远程写了 quiet:false：后台静默包丢掉、回到正常检查（用户自己下的不动）。
  // - 内源又发了更新的版本：直接下「当前运行版本 → 最新版」的包，校验通过后替换暂存，重启一次直达最新；
  //   以前用户得先重启到暂存的那一版，再等下一次检查才能升到最新。
  // 查不到清单、或最新版就是暂存的那一版：保持原样。
  // 返回 'discarded'（已丢掉、要重查）、'upgraded'、'started'（手动检查：已开始在后台换，不等下载）或 null。
  // #579：用户手动「检查更新」时（已下好待重启），更新窗里一行写清这次复查的进展和结果（stagedCheck）：
  //   checking 正在确认 → latest 没有更新的 / failed 没查成（原因 + 已下好的版本照常可用）/ later 新版要等重启后再升；开始换包后交给 stagedUpgrade 那一行。
  // 后台静默检查不写这一行。
  async function refreshStaged({ silent }) {
    if (pinned || !staged || !manifest) return null;
    const gen = refreshGen;
    const note = v => { if (!silent) emit({ stagedCheck: v ? { ...v, at: Date.now() } : null }); };
    note({ status: 'checking' });
    let best, results = [];
    try {
      checkAbort = new AbortController();
      // 手动检查和正常的手动检查一样：真的再连一次内源（清掉连不上的缓存与凭证冷却），给 20 秒（审查 P2-1）。
      if (only()) openxSource.clearDown({ relogin: !silent });
      if (only() && !silent) { try { require('./openx-credential').sharedCredential().resetCooldown(); } catch (_) {} }
      results = only() ? await withInternalManifest([], checkAbort.signal, silent ? undefined : openxSource.MANUAL_MANIFEST_BUDGET_MS, !silent)
        : await checkManifests({ sources, fetchImpl: resolveFetch(fetchImpl), validate: validateManifest, signal: checkAbort.signal });
      best = results.filter(r => r.ok).sort((a, b) => compareVersions(b.manifest.version, a.manifest.version))[0];
      if (!silent && reachedOpenx(results)) realQueries += 1;
    } catch (error) {
      logger.warn?.('[app-update] 复查已下好的更新失败：', error.message);
      // 复查途中被固定版本、回到最新版或「立即重启」中止：不写「没查成」，界面交给那个操作。
      if (gen !== refreshGen || pinned || state.phase !== 'ready' || !staged) return null;
      note({ status: 'failed', reason: '没查到最新版本：' + error.message });
      return null;
    }
    // 复查途中被固定了版本（合 C20 复审 P1-1）：不再换包。
    if (gen !== refreshGen) return null;
    if (pinned || state.phase !== 'ready' || !staged) { note(null); return null; }
    if (!best) {
      const olderRow = results.find(r => r && r.id === 'openx-manifest' && r.older);
      if (olderRow) note({ status: 'latest', version: manifest.version });
      else note({ status: 'failed', reason: only() ? noManifestError(results) : '查不到新版本：' + (results.map(r => r && r.reason).filter(Boolean)[0] || '更新源连不上') });
      return null;
    }
    if (silent && state.quiet && best.manifest.quiet === false) {
      stopStagedUpgrade();
      staged = null;
      emit({ phase: 'idle', quiet: false, error: null });
      return 'discarded';
    }
    if (compareVersions(best.manifest.version, manifest.version) <= 0) { note({ status: 'latest', version: manifest.version }); return null; }
    // 后台：用户关了自动更新、或远程关了后台下载，不替用户下；在更新窗里手动点「检查更新」照常换。
    if (silent && (!quietEnabled() || best.manifest.quiet === false)) return null;
    const up = upgradeStaged(best, { manual: !silent });
    if (!silent) {
      if (state.stagedUpgrade) { note(null); return 'started'; }
      if (!upgrading) note({ status: 'later', version: best.manifest.version });
      return null;
    }
    return (await up) ? 'upgraded' : null;
  }

  // 暂存的是 A 版、清单上已有更新的 B 版：下好 B、校验并解包到另一个目录，全部通过才把暂存换成 B。
  // 任一步失败、或用户这时点了「立即重启」，原来的 A 一个字节都不动，照常可以重启换上 A。
  // 同一个目标版本，后台检查本次运行只尝试一次（失败不每次检查都重下完整包）；被取消的不算尝试过，
  // 用户手动点「检查更新」总是再试（审查 P1-4）。
  const upgradeTried = new Set();
  let upgrading = null, upgradeAbort = null;
  function stopStagedUpgrade() {
    if (upgradeAbort) upgradeAbort.abort();
    if (state.stagedUpgrade) emit({ stagedUpgrade: null });
  }
  function upgradeStaged(best, { manual = false } = {}) {
    if (upgrading) return upgrading;
    const m = best.manifest;
    if (pinned || state.phase !== 'ready' || !staged) return Promise.resolve(false);
    if (!manual && upgradeTried.has(m.version)) return Promise.resolve(false);
    const { plan: first } = planFor(m);
    // 只换「重启即可」的包：增量包，或能无人值守安装的完整安装包。要向导、要换免安装包的，等重启到暂存版后照常提醒。
    const usable = first.kind === 'incremental' ? state.canApply && !!first.asset : first.kind === 'full' && first.silent && !first.portable && !!first.asset;
    if (!usable) return Promise.resolve(false);
    upgradeTried.add(m.version);
    const base = staged;
    const p = stagingPaths(dataDir);
    const stillOk = () => state.phase === 'ready' && staged === base && !pinned;
    emit({ stagedUpgrade: { version: m.version, status: 'downloading' }, stagedCheck: null });
    let lastReason = '';
    // #579：用户手动检查触发的换包没成——更新窗里写明原因，已下好的版本照常可用，可再点「检查更新」重试。
    const failNote = () => { if (manual && stillOk()) emit({ stagedCheck: { status: 'failed', version: m.version, reason: `下载 v${m.version} 没有完成${lastReason ? '：' + lastReason : ''}`, at: Date.now() } }); };
    upgrading = (async () => {
      const variants = first.variant === 'delta' && m.incremental ? [first, { ...first, variant: 'complete', asset: m.incremental }] : [first];
      for (const cand of variants) {
        // 单独的子目录：和「回到最新版」等普通下载同名文件互不覆盖、互不删除（审查 P1-1）。
        const dest = path.join(p.downloads, 'staged-upgrade', cand.asset.file);
        try { fs.mkdirSync(path.dirname(dest), { recursive: true }); } catch (_) {}
        upgradeAbort = new AbortController();
        let lastEmit = 0;
        const result = await downloadWithFallback({ sources, version: m.version, expect: cand.asset, dest, fetchImpl: resolveFetch(fetchImpl), signal: upgradeAbort.signal,
          openx: { ...appOpenxOptions(m.version), env, skipRecordHook: true },
          onProgress: progress => { const now = Date.now(); if (now - lastEmit > 1000) { lastEmit = now; if (stillOk()) emit({ stagedUpgrade: { version: m.version, status: 'downloading', progress } }); } } });
        upgradeAbort = null;
        if (!result.ok) {
          lastReason = (result.attempts || []).map(x => x && x.reason).filter(Boolean).pop() || (result.cancelled ? '已取消' : '');
          logger.warn?.('[app-update] 下载更新的版本没成，保留已下好的 ' + manifest.version + '：',
            (result.attempts || []).map(x => x && x.reason).filter(Boolean).join('；') || (result.cancelled ? '已取消' : '未知原因'));
          if (result.cancelled) { upgradeTried.delete(m.version); break; }
          // 差量没成、准备回落去下完整包前：用户已固定版本 / 回到最新版 / 点了「立即重启」就不再续下（合 C20 复审 P1-1）。
          if (!stillOk()) break;
          continue;
        }
        // 用户已点「立即重启」、固定了版本、或暂存被别的操作换掉：不替换，刚下的丢掉。
        if (!stillOk()) { dropDownloaded(dest); break; }
        let nextStaged;
        try {
          // 上一次点「立即重启」被取消、替换脚本还占着锁：它随时可能读计划文件，这时不改。
          if (launchGuard.lockHeld(p.lock)) { lastReason = '上次「立即重启」的替换脚本还在收尾，这次先不换，稍后再点「检查更新」'; dropDownloaded(dest); upgradeTried.delete(m.version); break; }
          if (cand.kind === 'incremental') {
            // 解包、校验、写计划都是同步完成，中间不让出线程，用户这期间点不了「立即重启」。
            nextStaged = stageIncremental({ dataDir, payloadFile: dest, resourcesDir: env.AI_HUB_UPDATE_RESOURCES || resourcesPath, version: m.version, from: currentVersion,
              exe: process.execPath, args: process.argv.slice(1), simulateFailure: env.AI_HUB_UPDATE_SIMULATE_FAILURE || null,
              elevateMode: env.AI_HUB_UPDATE_ELEVATE_MODE || null, expectedAsar: cand.variant === 'delta' ? m.incrementalDelta?.resultAsar : null,
              progressUi: env.AI_HUB_UPDATE_PROGRESS_UI !== '0', productName: productName(),
              launchWaitSeconds: env.CLAUDE_HUB_E2E_WINDOW_MODE === 'hidden' ? 0 : 15,
              keepDir: (base.plan && base.plan.newDir) || (base.paths && base.paths.newDir) || path.join(p.root, 'new') });
            dropDownloaded(dest);
          } else nextStaged = { installer: dest };
        } catch (error) {
          dropDownloaded(dest);
          logger.warn?.('[app-update] 更新的版本解包或校验没过，保留已下好的 ' + manifest.version + '：', error.message);
          lastReason = '更新包解包或校验没通过';
          continue;
        }
        const fromVersion = manifest.version;
        staged = nextStaged; manifest = m; plan = cand;
        // 原来那一版的文件（旧解包目录或安装包）删掉腾地方；删不掉下次解包时顺手清。
        try {
          const oldDir = base.plan && base.plan.newDir;
          if (oldDir && (!nextStaged.plan || path.resolve(oldDir) !== path.resolve(nextStaged.plan.newDir))) fs.rmSync(oldDir, { recursive: true, force: true });
          if (base.installer && base.installer !== nextStaged.installer) dropDownloaded(base.installer);
        } catch (_) {}
        emit({ phase: 'ready', stagedUpgrade: null, stagedCheck: null, stagedReplaced: { from: fromVersion, to: m.version }, applyCancelled: null, attempts: result.attempts,
          readySource: result.source.name, needsAdmin: !!nextStaged.needsAdmin, openxRecord: openxRecordInitFor(m.version),
          latest: latestView(m, best.name), plan: planView(cand) });
        recordDownloaded(m, result, cand.asset, fromVersion);
        return true;
      }
      if (state.stagedUpgrade) emit({ stagedUpgrade: null });
      failNote();
      return false;
    })().catch(error => {
      logger.warn?.('[app-update] 换成更新的版本出错，保留已下好的版本：', error.message);
      if (state.stagedUpgrade) emit({ stagedUpgrade: null });
      lastReason = error.message; failNote();
      return false;
    }).finally(() => {
      upgrading = null; upgradeAbort = null;
      if (state.stagedUpgrade && state.stagedUpgrade.version === m.version) emit({ stagedUpgrade: null });
    });
    return upgrading;
  }
  // 退出时替换：静默下好的包，以及用户自己点了「下载更新」、下好后点了「稍后」或叉掉更新窗的增量包（O①，2026-11-20）——
  // 以前后者在关 Hub 时被丢掉，下次打开这一版已提醒过、红点也已消掉，就再也不提醒（群友：叉掉小窗后不再自动升）。
  // 不重开程序、不弹任何东西；失败时脚本自己回滚，下次打开时设置挂点提醒。受保护目录（要管理员授权）不在退出时换。
  function applyOnQuit() {
    if (pinned || skipQuitApply || state.phase !== 'ready' || !quietEnabled() || !staged || staged.needsAdmin) return false;
    if (!state.quiet && staged.installer) return false;
    // 远程总开关（清单 quiet:false，Codex 审查 P1）：退出时一律不自动换；用户点「立即重启」不受影响。
    if (manifest && manifest.quiet === false) return false;
    // 点过「立即重启」又被取消（applyCancelled）后马上关 Hub：上一个替换脚本可能还在等旧窗口退出（占着 helper.lock），
    // 这时删放弃标记会让它按 relaunch=true 接着换并重开程序（Codex 审查 P2-2）。它还在就不动，下次关 Hub 再换。
    try { if (staged.paths && launchGuard.lockHeld(staged.paths.lock)) return false; } catch (_) {}
    if (staged.installer) {
      // 静默下好的完整安装包：退出时静默安装，不重开程序（和增量包一样，下次打开就是新版）。
      try {
        if (!fs.existsSync(staged.installer)) return false;
        const child = spawnImpl(staged.installer, installerArgs({ relaunch: false }), { detached: true, stdio: 'ignore', windowsHide: true });
        child?.on?.('error', error => logger.warn?.('[app-update] 退出时静默安装没能启动：', error.message));
        child?.unref?.();
        staged = null;
        return true;
      } catch (error) { logger.warn?.('[app-update] 退出时静默安装没能启动：', error.message); return false; }
    }
    try {
      const planFile = staged.paths.plan;
      const written = JSON.parse(fs.readFileSync(planFile, 'utf8'));
      // 多开时计划文件可能是另一个窗口写的：版本对不上就不动；要等退出的进程换成自己。
      if (staged.plan && written.version !== staged.plan.version) return false;
      const next = { ...written, pid: process.pid, relaunch: false, quiet: true };
      require('../core/atomic-write').writeFileAtomic(fs, planFile, JSON.stringify(next, null, 2));
      try { fs.rmSync(staged.paths.started, { force: true }); fs.rmSync(staged.paths.cancel, { force: true }); } catch (_) {}
      launchHelper(staged.paths, { env, spawnImpl });
      staged = null;
      return true;
    } catch (error) {
      logger.warn?.('[app-update] 退出时替换没能启动：', error.message);
      return false;
    }
  }
  function setQuietEnabled(on) {
    try {
      if (on) fs.rmSync(quietOffFile(), { force: true });
      else { fs.mkdirSync(path.dirname(quietOffFile()), { recursive: true }); require('../core/atomic-write').writeFileAtomic(fs, quietOffFile(), new Date().toISOString()); }
    } catch (error) { logger.warn?.('[app-update] 保存自动更新开关失败：', error.message); }
    return emit({ quietEnabled: quietEnabled(), ...(quietEnabled() ? {} : { quietPending: false }) });
  }
  function setOpenxRecordEnabled(on) {
    const enabled = recorder.setEnabled(on !== false);
    return emit({ openxRecordEnabled: !!enabled });
  }
  function recordManualDownload(raw = {}) {
    const meta = mergeManualMeta(raw, fullPackageMeta, state.fullPackage);
    if (!meta || !meta.version || !recorder.isEnabled()) return Promise.resolve({ status: 'skipped' });
    // 2026-12-17 约定：完整安装包也是下载本体，同样按跨过的已发布版本各记 1 次，每次下载都记（force）。
    return recordSpan({ ...meta, kind: 'manual-full', force: true, noView: true }, currentVersion, meta.version).catch(() => ({ status: 'failed', count: 0 }));
  }
  function openxRecordDiagnostics() { return recorder.diagnostics(); }
  // 历史下载量补记的致谢（main/openx-history-backfill.js）：补回了几次，检查更新界面感谢一句。
  function noteOpenxThanks(n) { const k = Math.max(0, Math.floor(Number(n) || 0)); if (k !== (state.openxThanks || 0)) emit({ openxThanks: k }); }

  // 记一次下载：N = fromVersion 之后到 toVersion 之间内源上实际发布过的版本数，各记 1 次；每 25 个一批依次记，遇限流或未登录停。
  // 返回 { status: recorded | partial | failed, count }：索引读不全时如实给 partial + 记上的版本数。
  async function recordSpan(primaryTarget, fromVersion, toVersion, enqueued = () => {}) {
    const key = openxSource.normVersion(toVersion);
    let items = [primaryTarget];
    // 跨版时只有读到的索引既含目标版、又往回覆盖到本机当前版，才算「这一段每个发布过的版本都记上了」；否则如实按记了几版显示。
    const fp = String(fromVersion || '').split('.').map(Number), tp = String(key).split('.').map(Number);
    const adjacent = fp.length === 3 && tp.length === 3 && fp[0] === tp[0] && fp[1] === tp[1] && tp[2] === fp[2] + 1;
    let spanComplete = adjacent || !(compareVersions(toVersion, fromVersion) > 0);
    if (compareVersions(toVersion, fromVersion) > 0 && typeof recorder.recordBatch === 'function') {
      try {
        const pages = await openxSource.loadPages({ fetchImpl: resolveFetch(fetchImpl), env, timeoutMs: 3000 });
        const own = Object.fromEntries(Object.entries(primaryTarget).filter(([, v]) => v != null && v !== ''));
        const span = rangeReleases(pages, fromVersion, toVersion).map(({ releasedAt, ...x }) => (x.version === key ? { ...x, ...own }
          : { ...x, projectName: primaryTarget.projectName, kind: 'upgrade-span', force: true, noView: true }));
        const reachesFrom = allPublicReleases(pages).some(x => compareVersions(x.version, fromVersion) <= 0);
        spanComplete = adjacent || (span.some(x => x.version === key) && reachesFrom);
        if (!span.some(x => x.version === key)) span.unshift(primaryTarget);
        items = span;
      } catch (_) { /* 版本索引读不到：只记这一版 */ }
    }
    const results = [];
    try {
      if (items.length >= 2) {
        // 按批依次记：前一批遇限流或未登录就不再派后续批次（未派的算没记上）。
        for (let i = 0; i < items.length; i += 25) {
          const call = recorder.recordBatch(items.slice(i, i + 25));
          enqueued();
          const r = await call;
          results.push(r);
          if (r && (r.rateLimited || r.needsLogin)) break;
        }
      } else {
        const call = recorder.record(items[0]);
        enqueued();
        results.push(await call);
      }
    } finally { enqueued(); }
    const flat = results.flatMap(r => (r && Array.isArray(r.results) ? r.results : [r]));
    const ok = flat.filter(r => r && r.status === 'recorded').length;
    return { status: ok >= items.length && spanComplete ? 'recorded' : ok > 0 ? 'partial' : 'failed', count: ok };
  }
  // 2026-12-17：每次下载都重新记，不沿用这一版上次的「已计入」。
  const openxRecordInitFor = version => (recorder.isEnabled() ? { version: openxSource.normVersion(version), status: 'pending' } : null);
  // 双轨无感：大版本、小版本、后台静默更新在下载校验通过后异步同步内源下载量，不阻塞就绪状态。
  // 跨多版本升级（如 5.6.190 -> 5.6.200）时落盘跨度，并在同一次无头 Edge 批量会话里一并补记中间公开版本。
  // 已暂存版本换成更新版（2026-12-09）同样只在真实下载校验通过后记。
  // 2026-12-17（产品口径 12-17）：每次下载记 N 次下载量，N = 起点版本之后到这一版之间内源上实际发布过的版本数（各记 1 次）；
  // 起点是本机当前版本（已下好待重启又换成更新版时是原来下好的那版）。不按「记过」去重（force），下载不再顺带计浏览（noView）。
  function recordDownloaded(m, result, asset, fromVersion = currentVersion) {
    if (recorder.isEnabled()) {
      const ox = result.openx || {};
      const primaryTarget = {
        version: m.version,
        projectId: ox.projectId != null ? ox.projectId : null,
        releaseId: ox.releaseId != null ? ox.releaseId : null,
        releaseVersion: ox.releaseVersion || `v${openxSource.normVersion(m.version)}`,
        packageId: ox.packageId != null ? ox.packageId : null,
        packageTag: ox.packageTag || '',
        urlSource: ox.urlSource != null ? ox.urlSource : null,
        projectName: ox.projectName || openxSource.projectName() || '',
        file: ox.file || asset.file,
        kind: state.quiet ? 'quiet-update' : 'manual-update',
        force: true,
        noView: true,
      };
      // 各批排进记账队列即落盘待补记：点「立即重启」时没发出的，下次启动补这一批。
      const key = openxSource.normVersion(m.version);
      let enqueued = null;
      recordEnqueued = new Promise(r => { enqueued = r; });
      batchingVersions.add(key);
      // 全部记上且索引覆盖完整才算「已计入」；记上一部分时如实显示记了几版；一条没记上按失败。
      void recordSpan(primaryTarget, fromVersion, m.version, () => enqueued())
        .then(r => applyOpenxRecordChange({ version: key, status: r.status, count: r.count }))
        .catch(() => {}).finally(() => { batchingVersions.delete(key); enqueued(); });
    }
  }

  async function download(_afterRecheck = false) {
    userStarted = true;
    if (!manifest || !plan || plan.kind === 'none') throw new Error('还没有可下载的新版本，请先检查更新');
    if (state.phase === 'downloading') return state;
    if (plan.portable) return emit({ phase: 'error', attempts: [], error: plan.reason });
    const asset = plan.asset;
    const p = stagingPaths(dataDir);
    const dest = path.join(p.downloads, asset.file);
    abort = new AbortController();
    emit({ phase: 'downloading', attempts: [], progress: { received: 0, total: asset.bytes }, error: null });
    let lastEmit = 0;
    // 程序更新包只从公司内源下（R29/R35），文件名、大小、sha256 都按清单核对；测试时按注入的源下。
    const runDownload = () => downloadWithFallback({ sources, version: manifest.version, expect: asset, dest, fetchImpl: resolveFetch(fetchImpl), signal: abort.signal,
      openx: { ...appOpenxOptions(manifest.version), env, skipRecordHook: true },
      onAttempt: attempts => emit({ attempts }),
      onProgress: progress => { const now = Date.now(); if (now - lastEmit > 200 || progress.received === progress.total) { lastEmit = now; emit({ progress }); } } });
    const result = await runDownload();
    abort = null;
    // 查到新版后又发了一版、旧版附件被删：回 404。重新查一次清单，换到新版本再下一次（只重试一次）。
    if (!result.ok && !result.cancelled && !_afterRecheck && !manifest.rollback && (result.attempts || []).length && result.attempts.every(a => /HTTP 404|没有这个文件|没有该版本/.test(a.raw || a.reason || ''))) {
      const triedFile = asset.file;
      emit({ phase: 'available' });
      await check({ silent: true, quietAllowed: false });
      if (plan && plan.kind !== 'none' && plan.asset && plan.asset.file !== triedFile) return download(true);
      if (plan?.variant === 'delta' && manifest.incremental) return downloadComplete('差量包暂时不可用，正在自动下载完整更新包');
      return emit({ phase: 'error', attempts: result.attempts, error: result.openxOnly ? openxOnlyDownloadError(result) : '更新包下载没有完成，请稍后重试' });
    }
    if (!result.ok && !result.cancelled && plan.variant === 'delta' && manifest.incremental) {
      return downloadComplete('差量包下载或校验失败，正在自动下载完整更新包');
    }
    if (!result.ok) {
      return emit({ phase: result.cancelled ? 'available' : 'error', attempts: result.attempts,
        error: result.cancelled ? null : result.openxOnly ? openxOnlyDownloadError(result) : '更新包下载没有完成，请稍后重试' });
    }
    try {
      if (plan.kind === 'incremental') {
        if (!state.canApply) return emit({ phase: 'error', attempts: result.attempts, error: '开发运行的 Hub 不能自动替换程序文件，请用安装版' });
        staged = stageIncremental({ dataDir, payloadFile: dest, resourcesDir: env.AI_HUB_UPDATE_RESOURCES || resourcesPath, version: manifest.version, from: currentVersion,
          exe: process.execPath, args: process.argv.slice(1), simulateFailure: env.AI_HUB_UPDATE_SIMULATE_FAILURE || null,
          elevateMode: env.AI_HUB_UPDATE_ELEVATE_MODE || null,
          expectedAsar: plan.variant === 'delta' ? manifest.incrementalDelta?.resultAsar : null,
          // 升级进度小窗（core/app-update/progress-ui.js，2026-11-13）：只在用户点「立即重启」的替换里出现；测试可设 AI_HUB_UPDATE_PROGRESS_UI=0 关掉。
          progressUi: env.AI_HUB_UPDATE_PROGRESS_UI !== '0', productName: productName(),
          // R48：换好后等新版窗口出现最多这么久，超时在进度小窗给「手动启动」（冷启动读注册表、杀软扫新文件，留 15 秒）。隐藏窗口跑的测试 Hub 没有可见窗口，不等。
          launchWaitSeconds: env.CLAUDE_HUB_E2E_WINDOW_MODE === 'hidden' ? 0 : 15 });
        dropDownloaded(dest);
      } else {
        staged = { installer: dest };
      }
    } catch (error) {
      if (plan.variant === 'delta' && manifest.incremental) {
        dropDownloaded(dest);
        return downloadComplete('差量重建或校验失败，正在自动下载完整更新包');
      }
      // 下载到解包之间程序文件被改动过（很少见）：让用户再检查一次，下一次会自动改用完整更新包。
      if (error.code === 'stale-local') return emit({ phase: 'error', attempts: result.attempts,
        error: `本机程序文件在下载期间被改动过（${error.stale?.[0]?.path || '未知文件'}），请重新检查更新，这次会自动改用完整更新包` });
      // 文件被占用（#687，v5.6.251 EPERM）：解包前已自动重试并换用新目录，还不行多半是杀毒软件正在扫刚写出的文件。说人话，原文放括号里备查。
      if (['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) return emit({ phase: 'error', attempts: result.attempts,
        error: `更新包解开时文件被占用（常见是杀毒软件正在扫描刚下载的文件，或上一次升级还没收尾），已自动重试仍没成功。请等 1 分钟后点「重试」；还不行就从托盘退出 Hub、重新打开后再更新（原文：${error.code}）` });
      return emit({ phase: 'error', attempts: result.attempts, error: `更新包解开或校验失败：${error.message}` });
    }
    // 装在 Program Files 这类目录时，重启那一步 Windows 会弹一次管理员确认框：界面提前说一声（2026-10-30）。
    const readyState = emit({ phase: 'ready', attempts: result.attempts, readySource: result.source.name, needsAdmin: !!(staged && staged.needsAdmin), openxRecord: openxRecordInitFor(manifest.version) });
    recordDownloaded(manifest, result, asset);
    return readyState;
  }

  function downloadComplete(reason) {
    staged = null;
    plan = { ...plan, variant: 'complete', asset: manifest.incremental, reason };
    emit({ phase: 'available', error: null, plan: { kind: plan.kind, variant: plan.variant,
      reason, bytes: plan.asset.bytes, file: plan.asset.file } });
    // The complete variant cannot recurse back into the delta fallback.
    return download(true);
  }

  // —— 版本选择与回退（2026-11-16；R42 只走公司内源）——
  // 本机运行时；开发运行没有解包目录可读，原生依赖按参照版本算，免得全部被过滤掉。
  function localRuntime(refNative) {
    const resDir = isPackaged || env.AI_HUB_UPDATE_RESOURCES ? (env.AI_HUB_UPDATE_RESOURCES || resourcesPath) : null;
    let rt; try { rt = currentRuntime({ resourcesPath: resDir }); } catch (_) { rt = { electron: process.versions.electron, native: {} }; }
    return !resDir && refNative ? { ...rt, native: { ...refNative } } : rt;
  }
  // 版本列表：只从公司内源读（每版附带的签名清单逐版验签，openx-source.js listAppReleases）；只列与本机运行时一致的版本。
  // 内源连不上或一版都没验过时，返回 ok:false 和人话原因，界面一行说明，不改去外网。
  let listing = null;
  async function listVersions() {
    if (listing) return listing;
    listing = (async () => {
      const backups = () => catalogLib.listBackups(dataDir).slice(0, 5);
      if (!openxSource.enabled(env)) return { ok: false, current: currentVersion, pinned, items: [], hidden: [], skipped: [], backups: backups(),
        error: '版本回退只从公司内源取旧版本，这个 Hub 没有启用公司内源（排查开关 AI_HUB_OPENX=0 或开发运行）' };
      openxSource.clearDown();
      const r = await openxSource.listAppReleases({ fetchImpl: resolveFetch(fetchImpl), validate: validateManifest, publicKey: manifestPublicKey, env });
      if (!r.ok) {
        return { ok: false, current: currentVersion, pinned, items: [], hidden: [], skipped: r.skipped || [], backups: backups(),
          error: '读不到可回退的版本：' + openxSource.userReason(r.reason, { file: '版本清单', what: '可回退的旧版本' }) };
      }
      let history = [];
      try { history = require('../core/app-update/release-history').loadHistory(); } catch (_) {}
      versionList = r.versions;
      const catalog = catalogLib.buildCatalog(r.versions, { current: currentVersion, runtime: localRuntime(r.versions[0].runtime.native), history });
      return { ok: true, current: currentVersion, source: '公司内源', ...catalog, skipped: r.skipped || [], partial: !!r.partial, pinned, backups: backups() };
    })().finally(() => { listing = null; });
    return listing;
  }
  // 回退：先备份小文件，再从公司内源下载目标版的完整更新包（不走差量），按签名清单的大小和 sha256 核对；下载好后由用户点「立即重启」换上。
  async function rollbackTo(version) {
    // 2026-12-15（审查 P1-11）：点「检查更新」后新版自动下好、待重启时，用户仍可改为回退：先丢掉这次下好的新版（用户自己的手动更新包原件不动）。
    if (state.phase === 'ready' && staged && !rollbackPinPending()) {
      // 第 2 轮审查 P1-新01：已安排「等答完再重启」时不换目标，先请用户取消等待。
      let waiting = null; try { waiting = restartWait(); } catch (_) {}
      if (waiting) throw new Error('已安排「等答完再重启」，先在更新窗里取消等待，再回退');
      refreshGen += 1;
      if (checkAbort) checkAbort.abort();
      stopStagedUpgrade();
      if (checking) await checking.catch(() => {});
      if (upgrading) await upgrading.catch(() => {});
      if (state.phase === 'ready') {
        if (staged && staged.installer) dropDownloaded(staged.installer);
        staged = null; manifest = null; plan = null;
        emit({ phase: 'idle', latest: null, plan: null, error: null, stagedCheck: null, stagedReplaced: null });
      }
    }
    if (checking || ['downloading', 'ready', 'applying'].includes(state.phase)) throw new Error('正在检查或下载别的版本，先完成或取消再回退');
    if (!versionList || !versionList.some(v => v.version === version)) await listVersions();
    const entry = (versionList || []).find(v => v.version === version);
    if (!entry) throw new Error(`公司内源上找不到 v${version} 的签名清单`);
    const target = catalogLib.targetManifest(entry);
    const next = planUpdate(target, { version: currentVersion, runtime: localRuntime(entry.runtime.native), allowDowngrade: true });
    if (next.kind !== 'incremental' || !next.downgrade) throw new Error(next.reason || `不能回退到 v${version}`);
    // 另一个 Hub 开着同一份数据时不回退：备份拿不到一致快照、换程序时它也还在写。
    catalogLib.assertNoOtherHub(dataDir);
    const backup = catalogLib.backupForRollback(dataDir, { from: currentVersion, to: version });
    manifest = target;
    plan = { ...next, variant: 'complete', asset: entry.incremental, silent: false };
    pinned = catalogLib.writePin(dataDir, { version, from: currentVersion, at: new Date().toISOString(), pending: true, backup: backup.dir,
      supportsPin: catalogLib.supportsPin(version) });
    emit({ pinned, rollback: { version, backup: { dir: backup.dir, files: backup.files, bytes: backup.bytes } },
      latest: { version, notes: entry.notes, publishedAt: entry.publishedAt, notify: false, rollback: true },
      plan: { kind: plan.kind, variant: plan.variant, reason: plan.reason, silent: false, bytes: plan.asset.bytes, file: plan.asset.file, downgrade: true } });
    const result = await download();
    // 回退取消或失败：清掉固定，界面状态也一并回到「没有待装的包」，失败时保留原因（R42 审查 P1-2）。
    if (result.phase !== 'ready') {
      catalogLib.clearPin(dataDir); pinned = null; manifest = null; plan = null; staged = null;
      emit({ pinned: null, rollback: null, latest: null, plan: null, progress: null, phase: result.phase === 'error' ? 'error' : 'idle', ...(result.phase === 'error' ? {} : { error: null }) });
    }
    return view();
  }
  // 已下好的是回退包（固定版本待重启）时不走上面的「丢掉新版」：回退包要用「取消回退」。
  function rollbackPinPending() { return !!(pinned && pinned.pending); }
  // 回到最新版：清掉固定，照常检查并下载最新版；下载好后用户点「立即重启」。
  async function returnToLatest() {
    userStarted = true;
    if (['downloading', 'applying'].includes(state.phase)) throw new Error('正在下载，先完成或取消');
    // 待重启时的复查还在途：先中止并等它收尾，下面的 check() 才会真的重查，不会复用旧复查的结果停在空闲（合 C20 复审 P1-2）。
    refreshGen += 1;
    if (checking) { if (checkAbort) checkAbort.abort(); await checking.catch(() => {}); }
    stopStagedUpgrade();
    if (state.phase === 'ready') staged = null;
    catalogLib.clearPin(dataDir); pinned = null;
    manifest = null; plan = null;
    emit({ pinned: null, rollback: null, latest: null, plan: null, phase: 'idle', error: null });
    const checked = await check({ silent: false, quietAllowed: false });
    if (checked.phase === 'available' && plan && ['incremental', 'full'].includes(plan.kind)) await download();
    return view();
  }
  // 关掉「跟随最新版」但不回退：固定在当前版本，自动更新与提醒暂停。
  // 后台静默下载在途就取消、已暂存的静默包丢弃；用户自己点的下载不动。
  function pinCurrent() {
    // 待重启时的手动复查还在途：先中止，免得它回来后给已固定的状态换包（合 C20 复审 P1-1）。
    refreshGen += 1;
    if (state.phase === 'ready' && checkAbort) checkAbort.abort();
    pinned = catalogLib.writePin(dataDir, { version: currentVersion, from: currentVersion, at: new Date().toISOString(), manual: true, supportsPin: true });
    stopStagedUpgrade();
    if (state.quiet && state.phase === 'downloading' && abort) abort.abort();
    if (state.quiet && state.phase === 'ready') { staged = null; return emit({ pinned, phase: 'idle', quiet: false, error: null }); }
    return emit({ pinned, stagedCheck: null });
  }
  // 一键还原：数据库可能正开着，登记后重启，下次启动在打开任何数据库前还原。
  function restoreBackup(dir) {
    catalogLib.assertNoOtherHub(dataDir);
    const res = catalogLib.scheduleRestore(dataDir, dir);
    // 还原要重启：这次退出不顺手替换，免得替换脚本和重启后的新进程撞在一起。
    skipQuitApply = true;
    setTimeout(() => { try { app.relaunch(); app.quit(); } catch (error) { logger.warn?.('[app-update] 还原后重启失败：', error.message); } }, 300);
    return res;
  }

  function cancel() { if (abort) abort.abort(); if (checkAbort) checkAbort.abort(); if (upgradeAbort) upgradeAbort.abort(); return state; }

  let applyPrechecking = false;
  // 用户点「立即重启」：增量 → 启动替换脚本后退出；完整安装包 → 打开安装程序后退出。
  function apply() {
    if (applyPrechecking) return state;
    if (state.phase !== 'ready' || !staged) throw new Error('更新还没有下载好');
    // 后台正在换成更新的版本：先停下，按现在已暂存的这一版重启（换版只在校验全部通过后的一瞬间完成，不会换到一半）。
    if (upgradeAbort) upgradeAbort.abort();
    // 待重启复查还在途：作废并中止，免得「立即重启」被取消回到就绪后，旧复查回来又写结果行或换包（合 C20 复审 P2-3）。
    refreshGen += 1;
    if (checkAbort) checkAbort.abort();
    if (state.stagedUpgrade) emit({ stagedUpgrade: null });
    const launchApply = () => {
      if (!staged) return state;
      // 安装程序装完会拉起新程序、替换脚本换完文件也会拉起新程序：都给干净环境（工作目录明显异常时才换成安装目录）。
      let launch = null;
      try { launch = prepareLaunch(); } catch (error) { logger.warn?.('[app-update] 准备干净启动环境失败，按当前环境启动：', error.message); }
      if (staged.installer) {
        // 安装包被杀软隔离或删除：不能让 spawn 的异步 error 变成未捕获异常把 Hub 带崩，报人话、回到可重试状态。
        const failInstall = detail => {
          staged = null;
          logger.warn?.('[app-update] 启动安装程序失败：', detail);
          emit({ phase: 'error', error: '安装程序启动不了（文件可能被安全软件删除或隔离）。Hub 没有退出，请点「重试」重新下载。' });
        };
        let missing = false;
        try { missing = !fs.existsSync(staged.installer); } catch (_) {}
        if (missing) { failInstall('文件不存在'); return state; }
        let child;
        try {
          child = spawnImpl(staged.installer, installerArgs({ relaunch: true }), { detached: true, stdio: 'ignore', windowsHide: true,
            ...(launch ? { env: launch.env, ...(launch.cwd ? { cwd: launch.cwd } : {}) } : {}) });
        } catch (error) { failInstall(error.message); return state; }
        let failed = false;
        child?.on?.('error', error => { failed = true; failInstall(error.message); });
        child?.unref?.();
        emit({ phase: 'applying' });
        setTimeout(() => { if (failed) return; try { app.quit(); } catch (error) { logger.warn?.('[app-update] 退出失败：', error.message); } }, 300);
        return state;
      } else {
        try { fs.rmSync(staged.paths.started, { force: true }); fs.rmSync(staged.paths.cancel, { force: true }); } catch (_) {}
        launchHelper(staged.paths, { env: launch ? launch.env : env, spawnImpl });
        emit({ phase: 'applying', applyCancelled: null });
        // 替换脚本被组策略（AllSigned、AppLocker）或杀软拦住时不会开始执行；先等它留下「已开始」标记再退出，
        // 约 15 秒看不到就不退出，如实告诉用户，仍是当前版本，可重试或改用完整安装包。留一个放弃标记，脚本晚到时看到就退出，不会过后再多开一个 Hub。
        const startedAt = Date.now();
        const poll = () => {
          let seen = false;
          try { seen = fs.existsSync(staged.paths.started); } catch (_) {}
          if (seen) { watchApplying(staged.paths); try { app.quit(); } catch (error) { logger.warn?.('[app-update] 退出失败：', error.message); } return; }
          if (Date.now() - startedAt >= helperStartWaitMs) {
            try { fs.writeFileSync(staged.paths.cancel, new Date().toISOString()); } catch (_) {}
            emit({ phase: 'error', error: '更新程序没能启动（可能被安全软件或组策略拦截），Hub 没有退出，仍是当前版本。可以点「重试」，或改用完整安装包更新。' });
            return;
          }
          setTimeout(poll, 50);
        };
        // R48（2026-11-26）：公司电脑实测替换脚本 0.29–0.45 秒就留下「已开始」标记；以前先等 300 毫秒、之后每 150 毫秒看一次，
        // 平白多出最多 0.3 秒。改成每 50 毫秒看一次（只是查一个文件在不在），看到就立刻关窗口。
        setTimeout(poll, 50);
        return state;
      }
    };
    if (typeof beforeApply === 'function') {
      applyPrechecking = true;
      emit({ phase: 'applying', applyCancelled: null });
      return Promise.resolve().then(() => beforeApply()).then(
        () => {
          applyPrechecking = false;
          if (state.phase !== 'applying' || !staged) return state;
          return launchApply();
        },
        error => {
          applyPrechecking = false;
          const why = `退出前保存数据失败：${error && error.message ? error.message : error}`;
          logger.warn?.('[app-update] ' + why);
          try { onApplyCancelled(why); } catch (_) {}
          return emit({ phase: 'ready', error: null, applyCancelled: { at: new Date().toISOString(),
            reason: `Hub 没有退出，这次没有升级（${why}）。新版本已经下好，请检查磁盘空间或文件占用后再点「立即重启」。` } });
        }
      );
    }
    return launchApply();
  }

  // 退出被取消后回到「已下载好」（r43，2026-11-18）。以前点「立即重启」后 Hub 的退出被拦下（会议有未保存内容、会话没收尾完等），
  // 替换脚本在进度小窗里停在第 1 步干等 90 秒（用户看到的「卡住」），之后放弃；旧 Hub 却一直停在「正在应用」：
  // 弹窗没有按钮，同一版本的提醒已经弹过，后台检查也不会再弹，自动更新就此失效。现在两路兜底，回到「已就绪」并说明原因，可以再点「立即重启」：
  //   1) main.js 退出被取消时直接告诉控制器（applyCancelled）：留下放弃标记，替换脚本立即结束、进度小窗随之关闭；
  //   2) 替换脚本因任何原因先结束了（helper.lock 被放开）而本进程还活着：同样回到「已就绪」。
  let applyWatch = null;
  function watchApplying(paths) {
    clearInterval(applyWatch);
    const since = Date.now();
    applyWatch = setInterval(() => {
      if (state.phase !== 'applying') { clearInterval(applyWatch); applyWatch = null; return; }
      if (Date.now() - since < 3000) return;
      let held = true;
      try { held = launchGuard.lockHeld(paths.lock); } catch (_) {}
      if (!held) applyCancelled('替换程序已经结束，但 Hub 没有退出');
    }, 1000);
    applyWatch.unref?.();
  }
  function applyCancelled(reason = '') {
    if (state.phase !== 'applying' || !staged || staged.installer) return state;
    clearInterval(applyWatch); applyWatch = null;
    try { fs.writeFileSync(staged.paths.cancel, new Date().toISOString()); } catch (_) {}
    // 替换脚本放弃时写的「没有升级」结果是给下次启动看的；本进程已经在界面上说了，不留到下次再报一遍。
    try { takeLastResult(dataDir); } catch (_) {}
    const why = String(reason || '').trim();
    try { onApplyCancelled(why); } catch (_) {}
    return emit({ phase: 'ready', error: null, applyCancelled: { at: new Date().toISOString(),
      reason: `Hub 没有退出，这次没有升级${why ? `（${why}）` : ''}。新版本已经下好，处理完后再点「立即重启」即可。` } });
  }

  function useConfig(next) {
    if (state.phase === 'ready' && state.quiet) stopStagedUpgrade();
    if (state.phase === 'ready' && state.quiet) { staged = null; emit({ phase: 'idle', quiet: false }); }
    if (['downloading', 'ready'].includes(state.phase)) throw new Error('正在下载或已下载好别的版本，先完成或取消再换');
    sources = effectiveSources(next);
    allowSame = !!(next && next.switchEdition);
    manifest = null; plan = null;
    return emit({ phase: 'idle', internalSource: initialInternalSource(), checks: [], attempts: [], latest: null, plan: null, error: null });
  }
  // 启动时只做本机的事（2026-12-15 起不再定时查更新）：看一眼「下载」等目录里有没有用户自己下的手动更新包；
  // 上次用户亲手下载后马上重启、没来得及记上的那一次下载，照常补记（只补用户自己点过的下载，见 openx-download-recorder.js）。
  function startBackgroundChecks() {
    void scanManualPackages();
    // 清掉旧版本留在本机的待补记队列（不连网；关了记账的老用户也清）。
    try { void recorder.resumePending(); } catch (_) {}
  }

  function dismissLastResult() { delete state.lastResult; return state; }

  // 用户点「检查更新」（2026-12-15）：查一次；查到可装的新版就接着下载这一次，不用再点「下载」。
  // 下载在后台进行（界面显示进度），这里查完就返回，不让界面等整段下载。
  // 不自动下载的情形：已是最新 / 没查成 / 免安装版遇到完整安装包（要用户自己去下免安装包）/ 回退后固定在旧版。
  // 2026-12-17（产品口径 12-17）：每点一次记 1 次内源浏览量（不去重、不冷却合并），在记账队列里后台进行，不拖慢检查。
  // 只有这次点击真的连上内源查了（不是并入在途的检查、不是下载中/待重启/固定版本直接返回、不是离线没连上）才记。
  // 这次点击接着下载（或待重启时后台换成更新版）时，等下载记账排进队列后再记浏览，下载记账不被浏览堵住。
  async function checkByUser() {
    const joined = !!checking && !checkingSilent;
    const before = realQueries;
    const checked = await check({ silent: false });
    const counted = !joined && realQueries > before;
    let dl = null;
    // 本机已认出同版（或更新）的手动更新包：不再从网上重下一遍，窗口照旧给「安装并重启」（12-17 审查 P1）。
    const mp = state.manualPackage, hasLocal = !!(mp && mp.signatureValid && mp.kind === 'incremental' && checked?.latest?.version && compareVersions(mp.version, checked.latest.version) >= 0);
    if (checked && checked.phase === 'available' && !pinned && !hasLocal && plan && ['incremental', 'full'].includes(plan.kind) && !plan.portable) {
      dl = download().catch(error => { logger.warn?.('[app-update] 检查后下载出错：', error.message); emit({ phase: 'error', error: `下载更新失败：${error.message}` }); });
    }
    if (counted && typeof recorder.recordView === 'function') {
      const go = () => { try { void recorder.recordView({}).catch(() => {}); } catch (_) {} };
      const waitFor = dl || upgrading;
      if (!waitFor) go();
      else void Promise.resolve(waitFor).catch(() => {}).then(() => Promise.resolve(recordEnqueued).catch(() => {})).then(go);
    }
    return dl ? view() : checked;
  }

  // 环境体检用（5.5.24）：只看内源连不连得上、清单读不读得出，不改更新状态、不触发下载、不弹放行窗口。
  async function probeSources({ timeoutMs = 7000 } = {}) {
    const started = Date.now();
    // R29 审查 #5：体检要真的再连一次内源，不吃 5 分钟「连不上」的缓存。
    if (only()) openxSource.clearDown();
    const external = only() ? [] : await checkManifests({ sources, fetchImpl: resolveFetch(fetchImpl), validate: validateManifest, timeoutMs });
    // 内源清单只用体检剩下的时间，到点就中断，体检总时长不因内源变长（rsi-e 返工）。
    // fetchManifest 自带整体预算（到点归为「内源慢」）；不再另起一个同毫秒到点的取消计时器，免得到点被当成「已取消」（R44 审查 P1-3）。
    const remaining = timeoutMs - (Date.now() - started);
    const results = remaining > 0 ? await withInternalManifest(external, null, remaining, false) : external; // #579：只读探测，显式不借登录、不多查发布列表
    const best = results.filter(r => r.ok).sort((a, b) => compareVersions(b.manifest.version, a.manifest.version))[0];
    // 只走内源、清单没查成（也不是「比本机旧」）时，不再用剩下的一点时间另探内源——结果一样，徒增等待（同 check）。
    const manifestRow = results.find(r => r && r.id === 'openx-manifest');
    if (only() && !best && manifestRow && !manifestRow.older) {
      return { current: currentVersion, sources: [{ id: 'openx', name: '内源（公司内网）', informational: true, ok: false, status: 'failed', reason: manifestRow.reason },
        ...results.map(r => ({ id: r.id, name: r.name, ok: false, version: null, reason: r.reason || null, blocked: !!r.blocked }))] };
    }
    const internalSource = await probeInternalSource(best?.manifest.version, best && [best.manifest.incremental?.file, best.manifest.incrementalDelta?.file, best.manifest.installer?.file].filter(Boolean), Math.max(1, timeoutMs - (Date.now() - started)));
    // 只走内源时内源清单比本机旧 = 已是最新，算连得上（R29 审查 #4）。
    const olderOk = r => !r.ok && r.older;
    return { current: currentVersion, sources: [internalSource, ...results.map(r => ({ id: r.id, name: r.name, ok: r.ok || olderOk(r),
      version: r.ok ? r.manifest.version : olderOk(r) ? r.version || null : null, reason: olderOk(r) ? null : r.reason || null, blocked: !!r.blocked }))] };
  }

  // r58：程序更新的下载源标识，和 download() 查内源的参数一致（appOpenxOptions）。
  // 「app-update」看当前要下的包（还没检查过就看清单里的增量包）。
  {
    const pts = require('../core/app-update/download-points');
    const spec = (version, file) => {
      const o = appOpenxOptions(version);
      return file ? { items: [{ file, release: o.release, version }], strict: !!o.strict } : null;
    };
    pts.register('app-update', async () => {
      if (!manifest) { try { await check({ silent: true, quietAllowed: false }); } catch (_) {} }
      if (!manifest) return null;
      const file = plan && plan.asset ? plan.asset.file : (manifest.incremental && manifest.incremental.file) || (manifest.installer && manifest.installer.file);
      return spec(manifest.version, file);
    });
    // 「下载完整安装包」手动入口：在内源上找这一版的安装包（renderer/app-update.js manualDownload）。
    // 启动时的失败提示里也有这个按钮（O④），那时可能还没检查过：先静默查一次。免安装版找同版本的免安装包（zip）。
    pts.register('app-installer', async () => {
      if (!manifest) { try { await check({ silent: true, quietAllowed: false }); } catch (_) {} }
      if (!manifest || !manifest.installer) return null;
      return spec(manifest.version, isPortable() ? portableZipName(manifest.installer.file, manifest.version) : manifest.installer.file);
    });
    // 「app-version:<版本>」：回退到该版本要下的完整更新包（R42，只在内源上找）。
    pts.register('app-version:', async point => {
      const version = String(point).slice('app-version:'.length);
      if (!versionList) { try { await listVersions(); } catch (_) {} }
      const entry = (versionList || []).find(v => v.version === version);
      return entry && entry.incremental ? spec(version, entry.incremental.file) : null;
    });
  }
  return { scanManualPackages, watchManualPackages, prepareManualPackage, check, checkByUser, probeSources, listVersions, rollbackTo, returnToLatest, restoreBackup, pinCurrent, download, cancel, apply, applyCancelled, applyOnQuit, setQuietEnabled, setOpenxRecordEnabled, recordManualDownload, openxRecordDiagnostics, noteOpenxThanks, openxRecorder: recorder, getState: () => state, view, startBackgroundChecks, useConfig, dismissLastResult, lastResult: () => lastResult,
    dispose: () => { manualWatcher.dispose(); app?.removeListener?.('browser-window-focus', onManualFocus); clearInterval(applyWatch); if (abort) abort.abort(); if (checkAbort) checkAbort.abort(); if (upgradeAbort) upgradeAbort.abort(); recorder.dispose?.(); } };
}

// { mode:'auto' } 有在途问题时回 needsConfirm；'wait' 答完再重启；'now' 立即重启（在途的记下、重启后接着做）；'cancel' 取消等待。
// localGate（Issue #24，main/app-update-local-gate.js）：没有公司关口时，本机先看有没有会话在回答。
function registerAppUpdateIpc(ipcMain, controller, { gate = null, localGate = null } = {}) {
  ipcMain.handle('app-update:get-state', () => (controller.view ? controller.view() : controller.getState()));
  // 2026-12-15：用户点「检查更新」= 查一次 +（有新版时）下载一次（checkByUser）；单测替身没有它时退回只查。
  ipcMain.handle('app-update:check', () => (typeof controller.checkByUser === 'function' ? controller.checkByUser() : controller.check({ silent: false })));
  ipcMain.handle('app-update:download', () => controller.download());
  ipcMain.handle('app-update:cancel', () => controller.cancel());
  ipcMain.handle('app-update:watch-manual', () => controller.watchManualPackages().then(() => controller.view()));
  ipcMain.handle('app-update:prepare-manual', () => controller.prepareManualPackage());
  ipcMain.handle('app-update:apply', (_e, opts) => {
    const mode = opts && ['auto', 'wait', 'now', 'cancel'].includes(opts.mode) ? opts.mode : 'auto';
    const viaGate = gate && typeof gate.apply === 'function' ? gate.apply({ mode }) : null;
    if (viaGate) return viaGate;
    if (localGate) return localGate.apply({ mode });
    if (mode === 'cancel') return controller.view ? controller.view() : controller.getState();
    return controller.apply();
  });
  ipcMain.handle('app-update:dismiss-result', () => controller.dismissLastResult());
  ipcMain.handle('app-update:set-quiet', (_e, on) => controller.setQuietEnabled(on !== false));
  ipcMain.handle('app-update:list-versions', () => controller.listVersions());
  ipcMain.handle('app-update:rollback', (_e, version) => controller.rollbackTo(String(version || '')));
  ipcMain.handle('app-update:return-latest', () => controller.returnToLatest());
  ipcMain.handle('app-update:pin-current', () => controller.pinCurrent());
  ipcMain.handle('app-update:restore-backup', (_e, dir) => controller.restoreBackup(String(dir || '')));
  ipcMain.handle('app-update:set-openx-record', (_e, on) => controller.setOpenxRecordEnabled(on !== false));
  ipcMain.handle('app-update:record-manual', (_e, meta) => controller.recordManualDownload(meta));
  ipcMain.handle('app-update:openx-record-diagnostics', () => controller.openxRecordDiagnostics());
}

module.exports = { createAppUpdateController, registerAppUpdateIpc, resolveSources, appOpenxOptions, portableZipName, mergeManualMeta };
