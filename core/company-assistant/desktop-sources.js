'use strict';
// 会议「可共享的窗口 / 屏幕」列表改在独立的无窗口小进程里取（2026-12-06 压测）。
//
// 起因：Electron 的 desktopCapturer.getSources 在主进程里同步卡住整个 Hub——本机空闲时 1.1–1.6 秒，机器忙时 5.7 秒
// （去掉缩略图也要 1.2 秒，是枚举屏幕本身的开销）。打开「会议」页、新建或开始会议都要刷新这个列表，
// 这期间所有终端停止输出、点什么都要等。改成用 Hub 自己的程序以「只取列表」模式起一个隐藏的小进程去取，
// 主进程只等它的输出（实测主线程最长停顿 12–17 ms）。取到的编号是系统级的（screen:0:0 / window:<句柄>:0），
// 界面进程拿去 getUserMedia 照常能采（实测屏幕和窗口都能开）。
// 小进程失败、超时（8 秒）或输出读不懂时，退回原来的进程内取法，不会比原来更差；连续失败 2 次后 5 分钟内直接用原来的取法。
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const HELPER_FLAG = '--hub-desktop-sources';
const TEMP_PREFIX = 'hub-desktop-sources-';
const TEMP_NAME = /^hub-desktop-sources-\d+$/;
const STALE_TEMP_MS = 10 * 60 * 1000;
const DEFAULT_OPTIONS = { types: ['window', 'screen'], thumbnailSize: { width: 320, height: 180 } };

function encodeOptions(options) { return Buffer.from(JSON.stringify(options || DEFAULT_OPTIONS), 'utf8').toString('base64'); }
function decodeOptions(argv) {
  const raw = (argv || []).find(a => typeof a === 'string' && a.startsWith(HELPER_FLAG + '='));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw.slice(HELPER_FLAG.length + 1), 'base64').toString('utf8'));
    const types = Array.isArray(parsed?.types) ? parsed.types.filter(t => t === 'window' || t === 'screen') : [];
    const size = parsed?.thumbnailSize || {};
    const dim = v => Math.max(0, Math.min(1920, Math.round(Number(v) || 0)));
    return { types: types.length ? types : DEFAULT_OPTIONS.types, thumbnailSize: { width: dim(size.width), height: dim(size.height) } };
  } catch { return { ...DEFAULT_OPTIONS }; }
}
function isHelperInvocation(argv = process.argv) { return (argv || []).some(a => typeof a === 'string' && a.startsWith(HELPER_FLAG + '=')); }

function toPlain(sources) {
  return (sources || []).map(s => ({ id: s.id, name: s.name, thumbnail: s.thumbnail && typeof s.thumbnail.toDataURL === 'function' ? s.thumbnail.toDataURL() : String(s.thumbnail || '') }));
}

// 结束小进程整棵树（它自己的显卡 / 网络子进程一起），只按自己起的 PID。
function killTree(child, { platform = process.platform, execFile = require('node:child_process').execFile } = {}) {
  if (!child || !child.pid || (child.exitCode !== null && child.exitCode !== undefined)) return;
  try {
    if (platform === 'win32') execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    else child.kill();
  } catch { try { child.kill(); } catch { /* 已退出 */ } }
}

// 清掉以前留下的临时资料目录（小进程被强制结束、Hub 崩溃时没来得及删）。只删超过 10 分钟没动过的，
// 免得删到另一个同时运行的 Hub 正在用的那份。
function sweepStaleTemp({ dir = os.tmpdir(), now = Date.now(), fsModule = fs,
  remove = target => fsModule.rm(target, { recursive: true, force: true, maxRetries: 2 }, () => {}) } = {}) {
  let names = [];
  try { names = fsModule.readdirSync(dir); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    if (!TEMP_NAME.test(name)) continue;
    try { if (now - fsModule.statSync(path.join(dir, name)).mtimeMs < STALE_TEMP_MS) continue; } catch { continue; }
    remove(path.join(dir, name)); n++;
  }
  return n;
}

// 小进程入口（main-bootstrap.js 最开头分流过来）：不建窗口、不加载 Hub，取完列表写到标准输出就退出。
function runHelper({ app = require('electron').app, desktopCapturer = require('electron').desktopCapturer, argv = process.argv, stdout = process.stdout } = {}) {
  const options = decodeOptions(argv) || { ...DEFAULT_OPTIONS };
  const fail = error => { try { stdout.write(JSON.stringify({ ok: false, error: String(error && error.message || error) }) + '\n', () => app.exit(1)); } catch { app.exit(1); } };
  // 独立的临时 Chromium 资料目录：不和正在运行的 Hub 抢同一个资料目录；父进程等它退出后删掉。
  // 换不了就不取（否则会和 Hub 共用资料目录）：直接报失败，主进程退回原来的取法。
  try { app.setPath('userData', path.join(os.tmpdir(), `${TEMP_PREFIX}${process.pid}`)); }
  catch (error) { fail(new Error('临时资料目录设置失败：' + (error && error.message || error))); return; }
  try { app.disableHardwareAcceleration(); } catch { /* 只是省一个显卡进程 */ }
  const guard = setTimeout(() => fail(new Error('timeout')), 20000);
  app.whenReady().then(async () => {
    const sources = await desktopCapturer.getSources(options);
    clearTimeout(guard);
    stdout.write(JSON.stringify({ ok: true, sources: toPlain(sources) }) + '\n', () => app.exit(0));
  }).catch(error => { clearTimeout(guard); fail(error); });
}

// 主进程里调用：起小进程取列表。返回 { sources, via: 'helper' | 'in-process', helperError? }。
function createDesktopSourcesReader({
  spawn = require('node:child_process').spawn,
  execPath = process.execPath,
  sourceMode = !!process.defaultApp,
  appPath = () => require('electron').app.getAppPath(),
  inProcess = async options => toPlain(await require('electron').desktopCapturer.getSources(options)),
  timeoutMs = 8000,
  env = process.env,
  removeDir = dir => fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }, () => {}),
  sweep = () => setTimeout(() => { try { sweepStaleTemp(); } catch { /* 清理失败不影响取列表 */ } }, 0),
  onQuit = handler => { try { require('electron').app.once('will-quit', handler); } catch { /* 单测或非 Electron */ } },
  kill = child => killTree(child),
  failuresBeforePause = 2,
  pauseMs = 5 * 60 * 1000,
  now = () => Date.now(),
} = {}) {
  let inflight = null;
  // 小进程连续失败 2 次（被杀软拦、安装版分流异常等），接下来 5 分钟直接用原来的取法，不每次再等一轮超时；
  // 5 分钟后再试一次小进程，成功就恢复。
  let failures = 0, lastError = null, pausedUntil = 0;
  const live = new Set();
  try { sweep(); } catch { /* 清理失败不影响取列表 */ }
  // Hub 退出（含升级重启）时结束还没退出的小进程，免得它短暂占着程序文件。
  onQuit(() => { for (const child of live) kill(child); live.clear(); });
  function viaHelper(options) {
    return new Promise((resolve, reject) => {
      const childEnv = { ...env }; delete childEnv.ELECTRON_RUN_AS_NODE;
      const args = [...(sourceMode ? [appPath()] : []), `${HELPER_FLAG}=${encodeOptions(options)}`];
      let child;
      try { child = spawn(execPath, args, { windowsHide: true, env: childEnv, stdio: ['ignore', 'pipe', 'ignore'] }); } catch (error) { reject(error); return; }
      live.add(child);
      try { child.unref?.(); } catch { /* 不影响取列表 */ } // 不让还没退出的小进程拖住 Hub 退出
      let out = '', settled = false;
      const done = (error, value) => {
        if (settled) return; settled = true; clearTimeout(timer);
        if (error) { kill(child); reject(error); } else resolve(value);
      };
      const timer = setTimeout(() => done(new Error(`取窗口列表超过 ${Math.round(timeoutMs / 1000)} 秒没有结果`)), timeoutMs);
      timer.unref?.();
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => { out += chunk; if (out.length > 32 * 1024 * 1024) done(new Error('窗口列表输出过大')); });
      child.on('error', error => { live.delete(child); done(error); });
      // 用 close 不用 exit：exit 时标准输出可能还没读完，大缩略图会被截断。
      child.on('close', code => {
        live.delete(child);
        if (child.pid) removeDir(path.join(os.tmpdir(), `${TEMP_PREFIX}${child.pid}`));
        const line = out.trim().split('\n').pop() || '';
        let parsed = null; try { parsed = JSON.parse(line); } catch { /* 下面报错 */ }
        if (parsed && parsed.ok && Array.isArray(parsed.sources)) done(null, parsed.sources.filter(s => s && typeof s.id === 'string'));
        else done(new Error(parsed?.error || `取窗口列表的进程退出（${code}），没有给出列表`));
      });
    });
  }
  async function read(options = DEFAULT_OPTIONS) {
    if (inflight) return inflight;
    inflight = (async () => {
      if (now() < pausedUntil) return { sources: await inProcess(options), via: 'in-process', helperError: lastError };
      try { const sources = await viaHelper(options); failures = 0; return { sources, via: 'helper' }; }
      catch (error) {
        lastError = String(error && error.message || error); failures++;
        if (failures >= failuresBeforePause) { pausedUntil = now() + pauseMs; failures = 0; }
        return { sources: await inProcess(options), via: 'in-process', helperError: lastError };
      }
    })();
    try { return await inflight; } finally { inflight = null; }
  }
  return { read, liveCount: () => live.size };
}

module.exports = { HELPER_FLAG, TEMP_PREFIX, DEFAULT_OPTIONS, encodeOptions, decodeOptions, isHelperInvocation, runHelper, createDesktopSourcesReader, toPlain, killTree, sweepStaleTemp };
