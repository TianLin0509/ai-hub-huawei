'use strict';
// 下载源标识的 IPC（r58，2026-11-19）：download-source:status({ point }) → 这个下载点现在能不能从公司内源下。
// 每个下载点在这里登记「内源上找什么」（文件名 + 内源版本名），和真正下载时传给 downloadWithFallback 的完全一致，
// 所以界面显示「内源可用」时，点下去确实先从内源下。没登记的下载点返回 missing（界面会显示「内源缺包」，不会假装可用）。
const sourceStatus = require('../core/app-update/source-status');

// 各下载点的 spec 由组件模块自己登记到 core/app-update/download-points.js（编号或以「:」结尾的前缀）。
// recordAppInstaller：HUB-H 本体「下载完整安装包」的记账（主进程 app-update-controller.recordManualDownload，按跨过的已发布版本各记 1 次）。
// 2026-12-17 负责人定：本体手动完整包与普通下载同口径（N 个版本各 +1）；PPT Doctor 等组件下载点不在这里记，照旧由组件补记各记 1。
function registerDownloadSourceIpc(ipcMain, { fetchImpl, env = process.env, openxRecorder = null, getOpenxRecorder = null, recordAppInstaller = null } = {}) {
  const resolveRecorder = () => openxRecorder || (typeof getOpenxRecorder === 'function' ? getOpenxRecorder() : null);
  const lookup = point => require('../core/app-update/download-points').lookup(point);
  // r59：进度总线 → 所有窗口（界面按 point 认领自己的进度条）。
  require('../core/app-update/progress-bus').on(progress => {
    let windows = [];
    try { windows = require('electron').BrowserWindow.getAllWindows(); } catch (_) { return; }
    for (const w of windows) { try { if (!w.isDestroyed()) w.webContents.send('download-progress:update', progress); } catch (_) {} }
  });
  // 「内源上找什么」按下载点缓存 3 分钟（读失败缓存 1 分钟），同一时刻同一个点只解析一次：
  // 有的点要先读外网清单（PPT Doctor、识别组件、素材包），界面刷新很频繁，不能每次都去读。
  const specs = new Map();   // point → { at, ttl, promise }
  function specOf(point, fresh) {
    const hit = specs.get(point);
    if (!fresh && hit && Date.now() - hit.at < hit.ttl) return hit.promise;
    const resolve = lookup(point);
    if (!resolve) return null;
    const entry = { at: Date.now(), ttl: 3 * 60 * 1000, promise: null };
    entry.promise = Promise.resolve().then(() => resolve(point)).catch(error => { entry.ttl = 60 * 1000; throw error; });
    specs.set(point, entry);
    return entry.promise;
  }
  // 2026-12-15（公司要求，后台不连内源）：打开页面时界面自动来问（fresh=false）只回上次用户点「检查」的结果，
  // 没查过就回 idle，不连网；用户点「检查 / 重测」（fresh=true）才真的去内源查。
  const lastByPoint = new Map();
  async function status(point, { fresh = false } = {}) {
    if (!fresh) {
      const last = lastByPoint.get(String(point || ''));
      return last || { ...sourceStatus.view('idle'), point: String(point || '') };
    }
    const value = await statusNow(point, { fresh });
    if (value && value.status) lastByPoint.set(String(point || ''), value);
    return value;
  }
  async function statusNow(point, { fresh = false } = {}) {
    const pending = specOf(String(point || ''), fresh);
    if (!pending) return sourceStatus.view('missing', { reason: '这个下载点还没登记内源' });
    let spec;
    try { spec = await pending; }
    // 清单读不到和内源连不上是两回事，分开显示，免得误以为内源坏了。
    catch (error) { return { ...sourceStatus.view('nolist', { reason: error && error.message ? error.message : String(error) }), point: String(point) }; }
    if (!spec) return sourceStatus.view('missing', { reason: '组件清单里没有这一项' });
    const fetch = typeof fetchImpl === 'function' ? fetchImpl : (...args) => require('electron').net.fetch(...args);
    const value = await sourceStatus.check(spec, { fetchImpl: fetch, env, fresh, ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}) });
    return { ...value, point: String(point) };
  }
  // 浏览器手动下载（r58）：内源上有这个文件（且不是分片）就在浏览器里打开内源地址，返回 { ok:true, via:'openx' }；
  // 没有就返回 { ok:false, reason }（写成人话）。地址只取内源接口给的、白名单域名内的 https 地址。
  async function openInternal(point) {
    const pending = specOf(String(point || ''), true);
    if (!pending) return { ok: false, reason: '这个下载点还没登记内源' };
    let spec;
    try { spec = await pending; } catch (error) { return { ok: false, reason: error.message }; }
    const item = spec && Array.isArray(spec.items) ? spec.items[0] : null;
    if (!item) return { ok: false, reason: '清单里没有安装包' };
    const openxSource = require('../core/app-update/openx-source');
    const fetch = typeof fetchImpl === 'function' ? fetchImpl : (...args) => require('electron').net.fetch(...args);
    // 用户点了就真的再连一次，失败原因写成人话（连不上 → 检查公司网络）。
    openxSource.clearDown();
    const hit = await openxSource.find({ file: item.file, version: item.version, release: item.release, strict: !!spec.strict, fetchImpl: fetch, env });
    if (!hit || hit.urls) return { ok: false, reason: hit ? '内源上是分片包，请用一键更新' : openxSource.userReason(openxSource.lastReason(), { file: item.file }) };
    await require('electron').shell.openExternal(hit.url);
    const recorder = resolveRecorder();
    if (point === 'app-installer' && recorder && typeof recorder.record === 'function' && recorder.isEnabled?.()) {
      const meta = {
        version: item.version,
        releaseId: hit.releaseId != null ? hit.releaseId : null,
        releaseVersion: hit.releaseVersion || '',
        packageId: hit.packageId != null ? hit.packageId : null,
        packageTag: hit.packageTag || '',
        projectName: hit.projectName || '',
        file: item.file,
        kind: 'manual-installer',
      };
      // 有本体记账就按跨版记（N 版各 +1）；没接上（单测、旧装配）才退回只记这一版。
      const spanned = typeof recordAppInstaller === 'function' ? recordAppInstaller(meta) : null;
      const recorded = spanned || recorder.record(meta);
      void Promise.resolve(recorded).catch(() => {});
    }
    return { ok: true, via: 'openx', url: hit.url };
  }
  // r60：「复制排错信息」——这个下载点的状态、原因、内源最近一次失败的原因和时间。不含地址与凭据。
  async function diagnostics(point) {
    const s = await status(point, { fresh: false });
    const o = require('../core/app-update/openx-source').diagnostics();
    let version = '';
    try { version = require('electron').app.getVersion(); } catch (_) {}
    const at = ms => (ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '');
    const recorder = resolveRecorder();
    const recDiag = recorder && typeof recorder.diagnostics === 'function' ? recorder.diagnostics() : null;
    const recLine = recDiag && recDiag.active
      ? `内源下载记录：${recDiag.enabled ? '已开启' : '已关闭'} · 成功 ${recDiag.stats.succeeded}/${recDiag.stats.attempted}${recDiag.stats.lastStatus ? ` · 最近 v${recDiag.stats.lastVersion} ${recDiag.stats.lastStatus === 'recorded' ? '已计入' : '未计入'}${recDiag.stats.lastReason ? `（${recDiag.stats.lastReason}）` : ''}` : ''}`
      : '';
    return [
      `AI Hub ${version} · 下载点 ${point} · ${new Date().toLocaleString('zh-CN', { hour12: false })}`,
      `状态：${s.status} · ${s.text || ''}`,
      s.reason ? `原因：${s.reason}` : '',
      `公司内源：${o.reachability === 'up' ? '连得上' : o.reachability === 'down' ? (o.down && o.down.auth ? '连得上，但版本查询接口要求登录' : '连不上') : '还没探测'}${o.listAgeSec != null ? `（${o.listAgeSec} 秒前读到过版本列表）` : ''}`,
      o.down ? `内源最近一次失败：${o.down.reason}（${at(o.down.at)}）` : '',
      o.lastReason ? `内源最近一次查找：${o.lastReason}` : '',
      recLine,
    ].filter(Boolean).join('\n');
  }
  ipcMain.handle('download-source:diagnostics', (_event, request = {}) => diagnostics(String(request.point || '')));
  ipcMain.handle('download-source:open', (_event, request = {}) => openInternal(request.point));
  ipcMain.handle('download-source:status', (_event, request = {}) => status(request.point, { fresh: request.fresh === true }));
  return { status, openInternal, diagnostics };
}

module.exports = { registerDownloadSourceIpc };
