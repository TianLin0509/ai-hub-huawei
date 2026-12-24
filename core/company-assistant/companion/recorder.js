'use strict';
// 全天伴侣（2026-12-21）：开关打开且 Hub 在运行时，云会议一入会就在后台纯录音，离会自动保存。
//  - 开关关：不检测、不建窗口、不挂定时器（零开销）；
//  - 开关开、没开会：detect.js 每 5 秒一次 reg query，外加每 5 秒看一眼开关文件有没有被另一个 HUB-H 改过（只读文件时间）；
//  - 在会中：才起一个隐藏的录音窗口（系统声音 + 麦克风 → Opus），每 10 秒交一块给这里追加落盘；离会收尾后窗口销毁。
// 全程不启动 Agent、不转写、不调模型、不外发；录音只落本机磁盘（会议材料文件夹在网络盘上时不录并说明）。
// 同一份数据同时开着几个 HUB-H 时，只有一个（拿到 meeting-companion.json.lock 的）负责录音，其余只显示状态、改开关。
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { CompanionStore, freeBytes: realFreeBytes, pidAlive, MIN_FREE_BYTES } = require('./store');

// 码率（2026-12-21 实测定）：同一 SenseVoice、404 秒 6 人会议，带噪对方声音（SNR 10 dB + 电话带宽）下字错率：
// 原始 WAV 6.61%，Opus 单声道 16k 8.56%、24k 7.73%、32k 6.83%；干净录音三档都不差于原始。32k 约 11–14 MB/小时。
// 双声道（左对方、右自己）同为 32k 时对方声道带噪字错率 14.98%（40k 13.53%），等体积明显更差，所以混成单声道。
const BITRATE = 32000;
const TICK_MS = 5000;
const DISK_EVERY_MS = 60000;
const RETRY_EVERY_MS = 60000;
const STOP_WAIT_MS = 8000;
const MAX_ATTEMPTS = 3;
const STABLE_MS = 5 * 60000;

const gb = n => (n / 1024 ** 3).toFixed(1);
const keyOf = m => m ? `${m.exe}|${m.startedAt}` : '';

// 会议材料文件夹是不是在网络上：true 网络盘（\\服务器\共享，或映射成盘符的网络盘）/ false 本机 / null 查不出来（调用方先不录）。
// 映射盘用系统自带的 net use 列表判断（不用 PowerShell：公司电脑可能限制它）。
function isNetworkPath(dir, { run = execFile } = {}) {
  const p = path.resolve(String(dir || ''));
  if (/^\\\\/.test(p)) return Promise.resolve(true);
  const drive = (p.match(/^([A-Za-z]):/) || [])[1];
  if (!drive) return Promise.resolve(null);
  return new Promise(resolve => {
    try {
      run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'net.exe'), ['use'], { windowsHide: true, timeout: 8000, encoding: 'utf8' }, (error, stdout) => {
        // 没有任何映射盘时 net use 也正常退出；只要出错（含超时后的半截输出）就算查不出来，不拿不完整的列表证明是本机。
        if (error) return resolve(null);
        resolve(new RegExp(`(^|\\s)${drive}:(\\s|$)`, 'im').test(String(stdout || '')));
      });
    } catch { resolve(null); }
  });
}

function createCompanionRecorder({ settingsFile, lockFile = settingsFile + '.lock', root, openWindow, createDetector = opts => require('./detect').createMeetingDetector(opts),
  store = null, freeBytes = realFreeBytes, networkPath = isNetworkPath, isAlive = pidAlive, now = () => Date.now(), setTimer = setInterval, clearTimer = clearInterval,
  logger = console, bitrate = BITRATE, stereo = false, pid = process.pid } = {}) {
  const st = store || new CompanionStore({ root, now });
  let enabled = false, owner = false, phase = 'off', message = '', warn = '';
  let meeting = null, rec = null, recKey = '', win = null, timer = null;
  let attempts = 0, attemptsKey = '', stableSince = 0, lastDisk = 0, lastRetry = 0, settingsMtime = 0, seq = 0;
  let queue = Promise.resolve(), lockless = false, heldBy = null;
  const serial = fn => (queue = queue.then(fn).catch(error => { logger.warn?.('[全天伴侣] 处理失败：', error?.message); }));
  const detector = createDetector({ onChange: m => { serial(() => onMeeting(m)); } });

  // ---------- 开关文件（读不出来一律当关）与负责录音的锁 ----------
  function readOn() { try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')).on === true; } catch { return false; } }
  function mtime() { try { return fs.statSync(settingsFile).mtimeMs; } catch { return 0; } }
  function writeOn(on) {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    const tmp = `${settingsFile}.${pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ on }), 'utf8'); fs.renameSync(tmp, settingsFile);
    if (readOn() !== on) throw new Error('写进去读出来不一致');
    settingsMtime = mtime();
  }
  function tryOwn() {
    if (owner) return true;
    try { fs.mkdirSync(path.dirname(lockFile), { recursive: true }); } catch { /* 下面会失败 */ }
    for (let i = 0; i < 2; i++) {
      try { const fd = fs.openSync(lockFile, 'wx'); fs.writeSync(fd, JSON.stringify({ pid, at: now() })); fs.closeSync(fd); owner = true; return true; }
      catch (error) {
        // 锁文件根本建不了（目录只读等）：多半只开了一个 HUB-H，照常负责录音，只是没有多开保护。
        if (error.code !== 'EEXIST') { logger.warn?.('[全天伴侣] 建不了录音锁，按单实例运行：', error.message); owner = true; lockless = true; return true; }
        // 只有「读出来了、确认那个进程已经不在」才清旧锁；读不出来（被占用、刚写一半）一律当有人在负责，下一轮再看。
        let raw; try { raw = fs.readFileSync(lockFile, 'utf8'); } catch { return false; }
        let other = 0; try { other = Number(JSON.parse(raw).pid) || 0; } catch { /* 写到一半 */ }
        if (!other) { let age = 0; try { age = now() - fs.statSync(lockFile).mtimeMs; } catch { return false; } if (age < 30000) return false; }
        else if (other !== pid && isAlive(other)) return false;
        try { fs.unlinkSync(lockFile); } catch { return false; } // 上一个负责的 HUB-H 已经不在了
      }
    }
    return false;
  }
  function releaseOwn() {
    if (!owner) return;
    owner = false;
    if (lockless) { lockless = false; return; }
    try { if (Number(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid) === pid) fs.unlinkSync(lockFile); } catch { /* 已不在 */ }
  }

  // ---------- 定时器：每 5 秒；只在开关开着时存在 ----------
  function armTimer() { if (!timer) timer = setTimer(() => { serial(tick); }, TICK_MS); }
  function disarmTimer() { if (timer) clearTimer(timer); timer = null; }
  async function tick() {
    if (!enabled) { disarmTimer(); return; }
    // 另一个 HUB-H 改了开关（关掉了）：跟着关。
    const m = mtime();
    if (m !== settingsMtime) { settingsMtime = m; if (!readOn()) { await turnOff('另一个 HUB-H 关闭了全天伴侣'); return; } }
    if (!owner) { if (tryOwn()) await becomeOwner(); return; }
    if (heldBy && !heldBy()) { heldBy = null; if (meeting && !rec) await startRecording(); }
    if (rec && phase === 'recording') {
      if (stableSince && now() - stableSince >= STABLE_MS) attempts = 0; // 稳定录满 5 分钟，之前的失败清零
      if (now() - lastDisk >= DISK_EVERY_MS) {
        lastDisk = now();
        const free = await freeBytes(st.root);
        if (free != null && free < MIN_FREE_BYTES) { await stopRecording(`磁盘只剩 ${gb(free)} GB，自动停录`); phase = 'disk'; message = `已停录：磁盘只剩 ${gb(free)} GB（低于 5 GB），清出空间后自动恢复`; }
      }
      return;
    }
    if (meeting && !rec && ['disk', 'error'].includes(phase) && now() - lastRetry >= RETRY_EVERY_MS) await startRecording();
  }

  async function becomeOwner() {
    const my = ++seq;
    try { await st.recover({ isAlive }); } catch (error) { logger.warn?.('[全天伴侣] 上次未收尾的录音没补好：', error?.message); }
    if (my !== seq || !enabled || !owner) return; // 补录期间开关又被关了
    phase = 'idle'; message = ''; detector.start();
  }

  // ---------- 会议进出 ----------
  async function onMeeting(m) {
    if (!enabled || !owner) return;
    meeting = m;
    if (rec && keyOf(m) !== recKey) await stopRecording(); // 离会，或紧接着进了下一场：先把上一场收好
    if (m && !rec) await startRecording();
    if (!m && ['disk', 'error'].includes(phase)) { phase = 'idle'; message = ''; }
  }

  async function startRecording() {
    if (!enabled || !owner || !meeting || rec || heldBy?.()) return;
    lastRetry = now();
    const k = keyOf(meeting);
    if (attemptsKey !== k) { attemptsKey = k; attempts = 0; }
    if (attempts >= MAX_ATTEMPTS) { phase = 'error'; message = message || '这场会议录音连续失败 3 次，不再自动重试'; return; }
    attempts++;
    const free = await freeBytes(st.root);
    if (free != null && free < MIN_FREE_BYTES) { attempts--; phase = 'disk'; message = `已停录：磁盘只剩 ${gb(free)} GB（低于 5 GB），清出空间后自动恢复`; return; }
    const net = await networkPath(st.root);
    if (net === true) { attempts = MAX_ATTEMPTS; phase = 'error'; message = `会议材料文件夹在网络盘上（${st.root}），全天伴侣只录到本机，这次没有录：请把工作文件夹改到本机磁盘`; return; }
    if (net !== false) { attempts--; phase = 'error'; message = '没能确认会议材料文件夹在本机磁盘上，这次先不录，1 分钟后再试'; return; }
    if (!enabled || !meeting || rec || keyOf(meeting) !== k) return;
    let r;
    try { r = st.open({ startedAt: meeting.startedAt || now(), app: meeting.exe }); }
    catch (error) { phase = 'error'; message = `录音文件夹建不了：${error.message}` + (attempts >= MAX_ATTEMPTS ? '；这场会议已连续失败 3 次，不再自动重试' : '，1 分钟后再试'); return; }
    rec = r; recKey = k; phase = 'starting'; message = ''; warn = ''; stableSince = 0; lastDisk = now();
    try {
      win = openWindow({
        // 离会收尾时 rec 已换走，最后一块仍写进这一场；写失败记在这一场上，收尾时标成不完整。
        onChunk: buffer => {
          if (r.closed) return;
          try { st.append(r, Buffer.from(buffer)); }
          catch (error) { r.writeError = error; if (rec === r) serial(() => abort(r, /ENOSPC/.test(error?.code || error?.message) ? '磁盘写满了，已停录' : `录音写不进文件：${error.message}`)); }
        },
        onEvent: event => handleEvent(r, event),
      });
      await win.start({ bitrate, stereo });
    } catch (error) {
      await abort(r, `录音没开起来：${error?.message || error}，1 分钟后再试`);
    }
  }

  function handleEvent(r, event = {}) {
    if (event.type === 'chunk-failed') { r.incomplete = true; return; }
    if (rec !== r) return;
    // 真正开始出声音的时刻才算录音起点（建窗口、取设备可能要几秒），时长索引才对得上。
    if (event.type === 'started') { phase = 'recording'; stableSince = now(); warn = event.warn || ''; r.recordStartedAt = r.info.recordStartedAt = now(); }
    if (event.type === 'warn') warn = event.message || '';
    if (event.type === 'error' || event.type === 'gone') serial(() => abort(r, `${event.message || '录音窗口意外退出'}，1 分钟后再试`));
  }

  // 出错收尾：已录的照常保存；仍在会中就等下一次重试（同一场最多 3 次）。
  async function abort(r, reason) {
    if (rec !== r) return;
    await stopRecording(reason);
    phase = 'error'; message = attempts >= MAX_ATTEMPTS ? reason.replace(/，1 分钟后再试$/, '') + '；这场会议已连续失败 3 次，不再自动重试' : reason;
  }

  async function stopRecording(reason = '') {
    const r = rec, w = win;
    if (!r) return null;
    rec = null; recKey = ''; win = null;
    let info = null;
    try {
      if (w) { try { await Promise.race([w.stop(), new Promise(res => setTimeout(res, STOP_WAIT_MS))]); } catch { /* 窗口已没了 */ } try { w.destroy(); } catch { /* 已销毁 */ } }
      info = await st.close(r, { reason, incomplete: !!(r.incomplete || r.writeError) });
      if (!info?.bytes) st.discardEmpty(r);
      else if (r.writeError || r.incomplete || info.infoError) warn = `上一场录音已保存，但${r.writeError ? '有一段没写进去' : info.infoError ? '记录文件没写好' : '中间缺了一段'}：${r.dir}`;
    } finally {
      phase = enabled && owner ? 'idle' : enabled ? 'remote' : 'off'; message = '';
    }
    return info;
  }

  // keepLock：开关还没存成「关」之前先不放录音锁，免得另一个 HUB-H 读到旧的「开」又接着录。
  async function turnOff(reason, { keepLock = false } = {}) {
    ++seq; enabled = false; detector.stop(); disarmTimer(); meeting = null;
    await stopRecording(reason);
    if (!keepLock) releaseOwn();
    phase = 'off'; message = ''; warn = '';
  }

  // 会议页正在录同一场（用户在桌宠上点了「开始录制」）：这边先停、已录的照常保存，只留一份；那边停了、人还在会里就接着录。
  // check：会议页此刻还在不在录；它一停，下一次巡视（5 秒内）自动恢复，不靠谁来通知。
  function hold(check) {
    heldBy = typeof check === 'function' ? check : null;
    return serial(async () => { if (heldBy?.()) await stopRecording('改由会议页录制'); else if (!heldBy && meeting && !rec) await startRecording(); });
  }

  // ---------- 对外 ----------
  function setEnabled(on) {
    on = on === true;
    return serial(async () => {
      if (on) {
        if (enabled) return status();
        try { writeOn(true); } catch (error) { return { ...status(), ok: false, error: `开关没存上（${error.message}），没有打开` }; }
        enabled = true; armTimer();
        if (tryOwn()) await becomeOwner(); else { phase = 'remote'; message = '另一个 HUB-H 窗口在负责录音'; }
        return status();
      }
      const wasOwner = owner;
      await turnOff('关闭了全天伴侣', { keepLock: true }); // 先停录，再存开关，存好了才放锁
      try { writeOn(false); }
      catch (error) {
        return { ...status(), ok: false, error: wasOwner
          ? `已停止录音，但开关状态没存上（${error.message}）：重启 HUB-H 后可能重新开启，请再关一次`
          : `开关状态没存上（${error.message}）：另一个 HUB-H 窗口可能还在录音，请再关一次，或到那个窗口里关` };
      }
      releaseOwn();
      return status();
    }).then(r => r || status());
  }

  function status() {
    const recording = !!rec && phase === 'recording';
    return { ok: true, enabled, owner, phase, recording, message, warn, inMeeting: !!meeting, app: meeting?.exe || '',
      meetingStartedAt: meeting?.startedAt || 0, recordStartedAt: rec?.recordStartedAt || 0, elapsedMs: rec ? now() - rec.recordStartedAt : 0,
      dir: rec?.dir || '', rendererPid: (() => { try { return win?.pid?.() || 0; } catch { return 0; } })() };
  }

  return {
    // Hub 启动时按上次的开关状态恢复（开着就开始检测；顺带把上次没收尾的录音补好）。
    async init() {
      if (!readOn()) return status();
      settingsMtime = mtime(); enabled = true; armTimer();
      await serial(async () => { if (tryOwn()) await becomeOwner(); else { phase = 'remote'; message = '另一个 HUB-H 窗口在负责录音'; } });
      return status();
    },
    setEnabled, status, hold,
    list: opts => st.list(opts),
    root: () => st.root,
    // 退出流程不要把录音窗口当普通窗口关掉（main.js closeWindowsForShutdown 排除它），由 shutdown() 收尾。
    windows: () => { try { const w = win?.window; return w && !w.isDestroyed() ? [w] : []; } catch { return []; } },
    // 正常退出（窗口都同意关闭之后）：停检测、等最后一块写完、补好时长，最多等约 4 秒。
    async shutdown() {
      ++seq; detector.stop(); disarmTimer();
      const done = queue.then(() => stopRecording('HUB-H 退出')).catch(() => {});
      await Promise.race([done, new Promise(res => setTimeout(res, 4000))]);
      releaseOwn();
    },
    // 最后兜底（will-quit 同步阶段）：不等编码器，直接关文件（已写部分可播）；info 留 recording，下次启动由 recover() 收成「中断」并补索引。
    dispose() {
      detector.stop(); disarmTimer();
      const r = rec, w = win; rec = null; win = null;
      try { w?.destroy(); } catch { /* 已销毁 */ }
      if (r?.fd != null && !r.closed) { try { fs.fsyncSync(r.fd); fs.closeSync(r.fd); } catch { /* 已关 */ } r.fd = null; }
      releaseOwn();
    },
    _detector: detector,
  };
}

module.exports = { createCompanionRecorder, isNetworkPath, BITRATE, TICK_MS, MAX_ATTEMPTS };
