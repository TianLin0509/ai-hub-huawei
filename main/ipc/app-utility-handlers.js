'use strict';

const systemOs = require('os');
const { registerPreviewImmersiveIpc } = require('./preview-immersive-handlers.js');
const { createSystemTelemetry } = require('../../core/system-telemetry.js');
const { createLiveResourceTelemetry } = require('../../core/live-resource-telemetry.js');
const { createCpuUtilitySampler } = require('../../core/cpu-utility-sampler.js');
const { createClashVergeDelayReader } = require('../../core/clash-verge-delay.js');
const { createVpnTrafficRecorder } = require('../../core/vpn-traffic-recorder.js');

function readCpuTotals(osApi) {
  const cpus = osApi.cpus();
  if (!Array.isArray(cpus) || cpus.length === 0) return null;

  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const times = cpu && cpu.times;
    if (!times) continue;
    const values = Object.values(times).filter(Number.isFinite);
    idle += Number.isFinite(times.idle) ? times.idle : 0;
    total += values.reduce((sum, value) => sum + value, 0);
  }
  return total > 0 ? { idle, total } : null;
}

function clampPercent(value) {
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

// 底栏 CPU / 内存口径（2026-11-28，与任务管理器对照后定）：
// - CPU：整机，口径跟本机任务管理器走（见 core/cpu-utility-sampler.js）：新版 Windows 是忙碌时间
//   （os.cpus()，cpuSource=processor-time-taskmgr），旧版是处理器利用率（cpuSource=processor-utility）；
//   旧版读不到计数器时回落忙碌时间（cpuSource=processor-time，睿频机器上偏低）。
// - 内存：整机物理内存，已用 = 总量 − 可用（可用含备用缓存），与任务管理器「内存」百分比同源。
function createSystemResourceSampler(osApi = systemOs, options = {}) {
  let previousCpu = readCpuTotals(osApi);
  let previousAt = Date.now();
  const cpuUtility = options.cpuUtility || null;

  let lastCpuScale = null;
  let lastCpuMode = null;
  let lastCpu = null;
  function sampleSystemResourceUsage() {
    const currentCpu = readCpuTotals(osApi);
    const at = Date.now();
    let cpuPct = null;
    let cpuSource = null;
    if (previousCpu && currentCpu) {
      const totalDelta = currentCpu.total - previousCpu.total;
      const idleDelta = currentCpu.idle - previousCpu.idle;
      if (totalDelta > 0) { cpuPct = clampPercent((1 - Math.max(0, idleDelta) / totalDelta) * 100); cpuSource = 'processor-time'; }
    }
    // 强制刷新紧跟定时刷新时间隔可能只有 1 秒，窗口至少取 3 秒，免得读数跳。
    const windowMs = Math.max(3_000, Math.min(10_000, at - previousAt));
    // 两次调用挨得太近（不到系统时钟一格，约 16 ms）时忙碌时间没有增量：不推进基准，沿用上一次读数，免得底栏闪「—」。
    const cpuAdvanced = cpuPct != null || !previousCpu || !currentCpu;
    if (cpuAdvanced) { previousCpu = currentCpu; previousAt = at; }
    let utility = null;
    try { utility = cpuUtility ? cpuUtility.read(windowMs) : null; } catch { utility = null; }
    if (utility && utility.mode === 'time' && cpuSource) cpuSource = 'processor-time-taskmgr';
    if (utility && Number.isFinite(utility.pct)) { cpuPct = clampPercent(utility.pct); cpuSource = 'processor-utility'; }
    lastCpuScale = utility && utility.mode === 'utility' && Number.isFinite(utility.scale) ? utility.scale : null;
    if (cpuPct == null && !cpuAdvanced && lastCpu) ({ cpuPct, cpuSource } = lastCpu);
    if (cpuPct != null) lastCpu = { cpuPct, cpuSource };
    lastCpuMode = utility ? utility.mode : null;

    // 左下角「内存 X%」：和内存提示、自动休眠同一个函数算（core/physical-memory.js；截断取整，同任务管理器）。
    const mem = require('../../core/physical-memory').readPhysicalMemory(osApi);
    const totalMemory = mem.totalBytes || 0;
    const freeMemory = mem.freeBytes;
    const memoryPct = mem.usagePct;

    return {
      cpuPct, cpuSource, cpuWindowMs: windowMs, memoryPct,
      memoryTotalBytes: totalMemory > 0 ? totalMemory : null,
      memoryAvailableBytes: Number.isFinite(freeMemory) ? freeMemory : null,
      sampledAt: at,
    };
  }
  // 旧版任务管理器「进程」页的单进程 CPU 也按利用率折算；Top 3 浮层用这个系数把 CPU 时间换算过去。
  sampleSystemResourceUsage.cpuScale = () => lastCpuScale;
  sampleSystemResourceUsage.cpuMode = () => lastCpuMode;
  return sampleSystemResourceUsage;
}

// Top 3 浮层的单进程 CPU：按 CPU 时间采样，旧版任务管理器口径下再乘利用率系数（封顶 100）。
// cpuBasis：utility 已折算；time-taskmgr 新版任务管理器本来就按 CPU 时间；time 读不到系数没折算。
function scaleTopProcesses(result, scale, mode) {
  if (!result || result.status !== 'ok' || !Array.isArray(result.cpu)) return result;
  if (mode === 'time') return { ...result, cpuBasis: 'time-taskmgr' };
  if (!Number.isFinite(scale) || scale <= 0) return { ...result, cpuBasis: 'time' };
  return {
    ...result, cpuBasis: 'utility',
    cpu: result.cpu.map(row => ({ ...row, cpuPct: Number.isFinite(row.cpuPct) ? Math.min(100, row.cpuPct * scale) : row.cpuPct })),
  };
}

// 粘进会话的图片长边上限（2026-11-22）：Claude 接口在一轮里图多时要求每张 ≤2000×2000，超了 CLI 自己缩，
// 缩不动就整轮报「dimensions exceed the 2000x2000px limit」（同事 v5.6.76 实遇，全屏截图 2560/3840 宽必中）。
// 保存时就按比例缩到长边 2000，模型端本来也会降到约 1568，看图效果不变。
const PASTE_IMAGE_MAX_EDGE = 2000;
function fitImageToMaxEdge(image, maxEdge = PASTE_IMAGE_MAX_EDGE) {
  const from = image.getSize();
  const edge = Math.max(from.width, from.height);
  if (!(edge > maxEdge)) return { image, resized: false, from, to: from };
  const ratio = maxEdge / edge;
  const target = { width: Math.max(1, Math.round(from.width * ratio)), height: Math.max(1, Math.round(from.height * ratio)) };
  const scaled = image.resize({ ...target, quality: 'best' });
  return { image: scaled, resized: true, from, to: scaled.getSize() };
}

// withInfo=true 时返回 { path, resized, from, to }（输入框据此提示「已缩小」）；不带参数仍只返回路径，兼容旧调用。
function saveClipboardImage(deps, { withInfo = false } = {}) {
  const {
    clipboard,
    crypto,
    fs,
    imageDir,
    logger = console,
    path,
  } = deps;

  try {
    const image = clipboard.readImage();
    if (image.isEmpty()) return null;

    fs.mkdirSync(imageDir, { recursive: true });

    const now = new Date();
    const timestamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const id = crypto.randomBytes(3).toString('hex');
    const filename = `${timestamp}-${id}.png`;
    const filePath = path.join(imageDir, filename);

    const fitted = fitImageToMaxEdge(image);
    fs.writeFileSync(filePath, fitted.image.toPNG());
    if (fitted.resized) logger.info?.(`[paste-image] 图片 ${fitted.from.width}×${fitted.from.height} 超过 ${PASTE_IMAGE_MAX_EDGE}px，已缩到 ${fitted.to.width}×${fitted.to.height}`);
    return withInfo ? { path: filePath, resized: fitted.resized, from: fitted.from, to: fitted.to, maxEdge: PASTE_IMAGE_MAX_EDGE } : filePath;
  } catch (err) {
    logger.warn('[群聊] save-clipboard-image failed:', err.message);
    return null;
  }
}

// 文件入口只读原图；超限时沿用位图保存流程，在 Hub 图片目录写缩小副本。
function prepareImageFile(deps, filePath) {
  if (typeof filePath !== 'string' || !deps.path.isAbsolute(filePath)) throw new Error('Invalid attachment path');
  allowThumbnail(deps, filePath); // 用户亲手附上的图，输入框里的图片块可以给它做缩略图
  // 只缩放能可靠解码的静态图；GIF 动图、WebP/BMP/TIFF 等解不出来的照原样附上（以前就能附，不能因缩放变成附不上）。
  if (!/\.(png|jpe?g)$/i.test(filePath)) return { path: filePath, resized: false };
  let image;
  try {
    // Buffer decoding fixes the representation at 1 pixel per DIP; @2x names
    // must not halve the dimensions used by the attachment limit.
    image = require('../../core/image-file-orientation').decodeImageFile(
      deps.nativeImage || require('electron').nativeImage, deps.fs.readFileSync(filePath));
  } catch { return { path: filePath, resized: false }; }
  if (!image || image.isEmpty()) return { path: filePath, resized: false };
  if (Math.max(...Object.values(image.getSize())) <= PASTE_IMAGE_MAX_EDGE) return { path: filePath, resized: false };
  const saved = saveClipboardImage({ ...deps, clipboard: { readImage: () => image } }, { withInfo: true });
  if (!saved) throw new Error('Cannot prepare image: ' + deps.path.basename(filePath));
  return { ...saved, originalPath: filePath };
}

// 输入框图片块的悬停缩略图（2026-12-05）：按本地文件现做一张最长边 THUMB_MAX_EDGE 的小图（JPEG 82），
// 回 data: 地址和原图尺寸、字节数；大图本身不进渲染进程 DOM。
// 只放行两类路径：Hub 图片目录（剪贴板贴图、缩小副本都存在这里），以及本次运行中经 prepare-image-file
// 登记过的用户附件；拒绝 UNC / 设备路径（\\server\share、\\.\pipe）与非普通文件。读文件走异步，不卡主进程。
const THUMB_MAX_EDGE = 360;
const THUMB_MAX_BYTES = 30 * 1024 * 1024;
const THUMB_ALLOWED_MAX = 500;
const thumbAllowed = new Set();
function thumbKey(deps, filePath) { return deps.path.resolve(filePath).toLowerCase(); }
function allowThumbnail(deps, filePath) {
  if (typeof filePath !== 'string' || !filePath || /^[\\/]{2}/.test(filePath)) return;
  const key = thumbKey(deps, filePath);
  thumbAllowed.delete(key);
  thumbAllowed.add(key);
  while (thumbAllowed.size > THUMB_ALLOWED_MAX) thumbAllowed.delete(thumbAllowed.values().next().value);
}
function thumbnailPathAllowed(deps, filePath) {
  if (typeof filePath !== 'string' || /^[\\/]{2}/.test(filePath) || !/^[A-Za-z]:[\\/]/.test(filePath)) return false;
  if (!/\.(png|jpe?g|gif|webp|bmp|ico|tiff?)$/i.test(filePath)) return false;
  const key = thumbKey(deps, filePath);
  if (thumbAllowed.has(key)) return true;
  if (!deps.imageDir) return false;
  const dir = thumbKey(deps, deps.imageDir);
  return key.startsWith(dir.endsWith(deps.path.sep) ? dir : dir + deps.path.sep);
}
async function imageThumbnail(deps, filePath) {
  try {
    if (!thumbnailPathAllowed(deps, filePath)) return { ok: false, error: 'Invalid image path' };
    const fsp = deps.fs.promises;
    // lstat：不跟随软链 / 联接，避免白名单目录里的链接把读取引到别处。
    const stat = await fsp.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false, error: 'Not a regular file' };
    const bytes = stat.size;
    // 超大文件不解码（悬停不能卡住窗口）；发送照旧按路径附上。
    if (bytes > THUMB_MAX_BYTES) return { ok: false, error: 'Image too large for preview', bytes };
    const image = require('../../core/image-file-orientation').decodeImageFile(
      deps.nativeImage || require('electron').nativeImage, await fsp.readFile(filePath));
    if (!image || image.isEmpty()) return { ok: false, error: 'Cannot decode image', bytes };
    const size = image.getSize();
    const scale = Math.min(1, THUMB_MAX_EDGE / Math.max(size.width, size.height, 1));
    const thumb = scale < 1
      ? image.resize({ width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)), quality: 'good' })
      : image;
    return { ok: true, dataUrl: 'data:image/jpeg;base64,' + thumb.toJPEG(82).toString('base64'), width: size.width, height: size.height, bytes };
  } catch (error) { return { ok: false, error: error.message }; }
}

// 底栏「分享」（2026-12-09）：读分享配置（内源 Pages 远端 → 缓存 → 默认值），并把分享内容一次写成多种格式进剪贴板。
// 与文字复制、截图共用同一个复制顺序号：期间用户又复制了别的，就让位新内容。
function registerHubShareIpc(ipcMain, deps, writeClipboardText) {
  const share = require('../../core/hub-share/share-config.js');
  const opts = deps.hubShare || {};
  // cachedOnly：只读磁盘缓存（点击时远端慢于 1.5 秒的兜底），不联网。
  ipcMain.handle('hub-share:get-config', async (_event, args) => {
    try {
      const { refresh = false, cachedOnly = false } = args && typeof args === 'object' ? args : {};
      return { ok: true, ...(await share.loadShareConfig({ dataDir: opts.dataDir || '', fetchImpl: opts.fetchImpl || null, refresh: refresh === true, cachedOnly: cachedOnly === true })) };
    } catch (error) { return { ok: true, config: share.defaultShareConfig(), source: 'default', fetchedAt: 0, warning: error.message }; }
  });
  const humanReason = reason => reason === 'superseded' ? '期间有新的复制操作，已保留新内容'
    : /clipboard-unavailable/.test(String(reason)) ? '剪贴板暂不可用' : '剪贴板被其他程序占用，写入后读回不一致';
  // 读回的图片与要写的是否同一张：先比 PNG 字节（同文件截图、复制为图片的做法）；剪贴板经 DIB 转换后 PNG 重编码不同时，再比尺寸和像素。
  const sameImage = (copied, image, expectedPng) => {
    if (!copied || copied.isEmpty()) return false;
    if (copied.toPNG().equals(expectedPng)) return true;
    try {
      const a = copied.getSize(); const b = image.getSize();
      return a.width === b.width && a.height === b.height && copied.toBitmap().equals(image.toBitmap());
    } catch { return false; }
  };
  ipcMain.handle('hub-share:copy', async (_event, payload) => {
    const data = payload && typeof payload === 'object' ? payload : {};
    const mode = ['all', 'link', 'image'].includes(data.mode) ? data.mode : 'all';
    try {
      const text = String(data.text || '');
      const html = String(data.html || '');
      const clipboard = deps.clipboard;
      if (!clipboard) throw new Error('剪贴板暂不可用');
      if (mode === 'link') {
        if (!text) throw new Error('没有可复制的链接');
        const result = await writeClipboardText(text);
        return result.ok ? { ok: true, mode, formats: ['text/plain'] } : { ok: false, mode, reason: result.reason, error: humanReason(result.reason) };
      }
      const nativeImage = deps.nativeImage || require('electron').nativeImage;
      const image = nativeImage.createFromBuffer(Buffer.from(data.png || []));
      if (image.isEmpty()) throw new Error('分享卡片图片生成失败');
      if (mode === 'all' && !text) throw new Error('没有可复制的分享文字');
      const expectedPng = image.toPNG();
      const isCurrent = writeClipboardText.beginExternalWrite();
      const normalize = value => String(value ?? '').replace(/\r\n?/g, '\n');
      const written = await writeClipboardText.retry(() => {
        if (mode === 'image') clipboard.writeImage(image);
        else clipboard.write({ text, html, image });
        if (!sameImage(clipboard.readImage(), image, expectedPng)) return false;
        if (mode === 'image') return true;
        if (normalize(clipboard.readText()) !== normalize(text)) return false;
        return !html || clipboard.availableFormats().includes('text/html');
      }, isCurrent);
      if (!written.ok) return { ok: false, mode, reason: written.reason, error: humanReason(written.reason) };
      let formats = [];
      try { formats = clipboard.availableFormats(); } catch {}
      return { ok: true, mode, formats };
    } catch (error) { return { ok: false, mode, error: error.message }; }
  });
}

function registerAppUtilityIpc(ipcMain, deps) {
  const writeClipboardText = require('../../core/verified-clipboard.js').createVerifiedClipboardWriter({ clipboard: deps.clipboard,
    onRevertRepaired: info => console.info('[clipboard] 复制后被其他程序改回旧内容，已写回', info) });
  ipcMain.handle('clipboard:write-text', (_event, text, formats) => writeClipboardText(text, formats));
  ipcMain.handle('touch-tools:paste', event => { event.sender.paste(); return { ok: true }; });
  ipcMain.handle('touch-tools:screenshot', async event => {
    const isCurrent = writeClipboardText.beginExternalWrite();
    try {
      const { desktopCapturer, screen, BrowserWindow } = require('electron');
      const owner = BrowserWindow.fromWebContents(event.sender);
      const display = owner ? screen.getDisplayMatching(owner.getBounds()) : screen.getPrimaryDisplay();
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: {
        width: Math.round(display.size.width * display.scaleFactor),
        height: Math.round(display.size.height * display.scaleFactor),
      } });
      const source = sources.find(item => item.display_id === String(display.id));
      if (!source || source.thumbnail.isEmpty()) throw new Error('未能截取当前屏幕，请重试');
      if (!isCurrent()) throw new Error('期间有新的复制操作，已保留新内容，请重新截图');
      const expected = source.thumbnail.toPNG();
      let copied = null;
      // 剪贴板被占用时与文字复制同样持续重试；期间有新复制就让位。
      const written = await writeClipboardText.retry(() => {
        deps.clipboard.writeImage(source.thumbnail);
        copied = deps.clipboard.readImage();
        return !copied.isEmpty() && copied.toPNG().equals(expected);
      }, isCurrent);
      if (written.reason === 'superseded') throw new Error('期间有新的复制操作，已保留新内容，请重新截图');
      if (!written.ok) throw new Error('截图写入剪贴板失败，请重试');
      return { ok: true, size: copied.getSize() };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  // 「复制为图片」（2026-11-28）：渲染进程按界面上的实际像素逐屏截取消息区域，拼好后交这里写剪贴板。
  // 一次「复制为图片」从第一屏截图起就占住剪贴板顺序号：截图、拼图期间用户又复制了别的，就让位新内容。
  let imageIsCurrent = null;
  ipcMain.handle('message-image:capture', async (event, rect) => {
    try {
      const r = rect || {};
      // clipboard:false（如考勤分享卡「保存 PNG」）：只截图、不进剪贴板顺序，既不占用也不校验 imageIsCurrent。
      const forClipboard = r.clipboard !== false;
      if (forClipboard && r.first) imageIsCurrent = writeClipboardText.beginExternalWrite();
      if (![r.x, r.y, r.width, r.height].every(Number.isFinite) || r.width <= 0 || r.height <= 0) throw new Error('截图区域无效');
      const x = Math.max(0, Math.floor(r.x)), y = Math.max(0, Math.floor(r.y));
      const box = { x, y, width: Math.ceil(r.x + r.width) - x, height: Math.ceil(r.y + r.height) - y };
      const image = await event.sender.capturePage(box);
      if (!image || image.isEmpty()) throw new Error('窗口当前不可见，未能截到画面');
      if (forClipboard && imageIsCurrent && !imageIsCurrent()) { imageIsCurrent = null; return { ok: false, reason: 'superseded', error: '期间有新的复制操作，已保留新内容' }; }
      // box：实际截取的窗口区域（向外取整后），渲染侧据此按宽、高分别换算像素比例（Issue #2388）。
      return { ok: true, png: image.toPNG(), box };
    } catch (error) {
      // 截图失败这次复制就结束了，不再走 write 清零；这里清掉，免得残留的顺序号让之后的截图一直被判「让位」。
      if ((rect || {}).clipboard !== false) imageIsCurrent = null;
      return { ok: false, error: error.message };
    }
  });
  ipcMain.handle('message-image:write', async (_event, png) => {
    const isCurrent = imageIsCurrent || writeClipboardText.beginExternalWrite();
    imageIsCurrent = null;
    try {
      const nativeImage = deps.nativeImage || require('electron').nativeImage;
      const image = nativeImage.createFromBuffer(Buffer.from(png || []));
      if (image.isEmpty()) throw new Error('生成的图片为空');
      const expected = image.toPNG();
      const written = await writeClipboardText.retry(() => {
        deps.clipboard.writeImage(image);
        const copied = deps.clipboard.readImage();
        return !copied.isEmpty() && copied.toPNG().equals(expected);
      }, isCurrent);
      if (written.reason === 'superseded') return { ok: false, reason: 'superseded', error: '期间有新的复制操作，已保留新内容' };
      if (!written.ok) throw new Error('图片写入剪贴板失败');
      return { ok: true, size: image.getSize() };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  registerHubShareIpc(ipcMain, deps, writeClipboardText);
  registerPreviewImmersiveIpc(ipcMain, deps);
  const cpuUtility = deps.cpuUtility !== undefined ? deps.cpuUtility
    // 只在正式运行（带 app）时起真实采样器；单测注册 IPC 不起 typeperf，免得进程挂 30 秒才退。
    : (deps.app && !deps.os ? createCpuUtilitySampler() : null);
  if (cpuUtility && !deps.cpuUtility) {
    deps.app?.on?.('will-quit', () => cpuUtility.dispose());
    process.once('exit', () => cpuUtility.dispose());
  }
  const sampleSystemResourceUsage = createSystemResourceSampler(deps.os || systemOs, { cpuUtility });
  const systemTelemetry = deps.systemTelemetry || createSystemTelemetry();
  const clashDelay = deps.clashDelay || createClashVergeDelayReader();
  const liveTelemetry = deps.liveTelemetry || createLiveResourceTelemetry();
  // 低开销模式（2026-11-23）：「底栏网速与显卡读数」关着时不问网速——常驻的读网卡 PowerShell 随之停掉（约 150 MB），
  // 只回本机 IP（读系统接口，不起进程）；显卡读数同样跳过，不再每 10 秒跑 nvidia-smi。
  const liveMeterOn = () => require('../../core/optional-features').backgroundOn('liveMeter');
  ipcMain.handle('get-network-transfer-usage', () => {
    if (liveMeterOn()) return liveTelemetry.sampleNetwork();
    try { liveTelemetry.dispose?.(); } catch {}
    let ips = [];
    try { ips = require('../../core/live-resource-telemetry.js').localAddresses(systemOs.networkInterfaces()); } catch {}
    return { status: 'off', ips };
  });
  ipcMain.handle('get-resource-top-processes', async () => scaleTopProcesses(await liveTelemetry.sampleProcesses(), sampleSystemResourceUsage.cpuScale?.(), sampleSystemResourceUsage.cpuMode?.()));

  ipcMain.handle('is-window-focused', () => {
    const mainWindow = deps.getMainWindow();
    return mainWindow ? mainWindow.isFocused() : false;
  });

  // 会话卡片里用户点了「显示网络图片」：主进程取回图片转 data: 地址（core/remote-image-fetch.js）。
  ipcMain.handle('card-media:fetch-remote-image', (_event, url) => {
    const remote = require('../../core/remote-image-fetch.js');
    return remote.fetchRemoteImage(url, { fetch: remote.createElectronSingleHopFetch(require('electron').net) });
  });

  ipcMain.handle('save-clipboard-image', (_event, options) => {
    return saveClipboardImage(deps, { withInfo: !!(options && options.withInfo) });
  });
  ipcMain.handle('prepare-image-file', (_event, filePath) => prepareImageFile(deps, filePath));
  ipcMain.handle('composer-image-thumbnail', (_event, filePath) => imageThumbnail(deps, filePath));

  ipcMain.handle('get-hook-status', () => ({
    up: deps.getHookPort() !== null,
    port: deps.getHookPort(),
    message: deps.portDiagnosis?.() || '',
  }));

  ipcMain.handle('get-system-resource-usage', async (_event, options = {}) => {
    const coreUsage = sampleSystemResourceUsage();
    // 底栏（compact）只要 CPU / 内存 / 硬盘（2026-11-27 底栏 B 版）：不再采 GPU，不跑 nvidia-smi；硬盘复用 60 秒缓存。
    if (options.extended === false) {
      let disk = null;
      try { disk = await systemTelemetry.sampleDisk?.() || null; } catch { disk = null; }
      return { ...coreUsage, disk };
    }
    try {
      const extended = await systemTelemetry.sample({ force: options && options.force === true });
      return { ...coreUsage, ...extended };
    } catch {
      return coreUsage;
    }
  });

  ipcMain.handle('get-clash-proxy-delay', () => clashDelay.sample());

  // VPN 流量账本：只有传入数据目录时才启动（单测注册 IPC 时不起后台轮询）。
  const vpnTraffic = deps.vpnTraffic
    || (deps.vpnTrafficDir ? createVpnTrafficRecorder({ dir: deps.vpnTrafficDir }) : null);
  if (vpnTraffic && !deps.vpnTraffic) {
    vpnTraffic.start();
    deps.app?.on?.('will-quit', () => vpnTraffic.stop());
  }
  ipcMain.handle('get-vpn-traffic-report', (_event, options = {}) => {
    if (!vpnTraffic) return { status: { recording: false, holder: 'none', error: 'recorder-disabled' } };
    return vpnTraffic.report(options && options.range);
  });

  ipcMain.handle('get-network-egress-status', (_event, options = {}) => {
    if (typeof deps.getNetworkEgressStatus !== 'function') {
      return {
        checkedAt: Date.now(),
        foreign: { ok: false, route: 'proxy', errorCode: 'monitor_unavailable', error: '出口监测未启用' },
        domestic: { ok: false, route: 'direct', errorCode: 'monitor_unavailable', error: '出口监测未启用' },
        alert: { type: 'monitor_unavailable', severity: 'critical', title: '出口监测未启用' },
      };
    }
    return deps.getNetworkEgressStatus({ force: options && options.force === true });
  });

  ipcMain.handle('acknowledge-network-egress-change', () => {
    if (typeof deps.acknowledgeNetworkEgressChange !== 'function') {
      return { ok: false, error: 'monitor_unavailable' };
    }
    return deps.acknowledgeNetworkEgressChange();
  });

  return { cpuUtility };
}

module.exports = {
  createSystemResourceSampler,
  scaleTopProcesses,
  registerAppUtilityIpc,
  registerHubShareIpc,
  saveClipboardImage,
  prepareImageFile,
  imageThumbnail,
  allowThumbnail,
  fitImageToMaxEdge,
  PASTE_IMAGE_MAX_EDGE,
};
