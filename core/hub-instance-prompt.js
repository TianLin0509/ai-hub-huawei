'use strict';

// 多开 Hub 提示（体验 7，2026-11-20）。
// 多开是产品约定（main-bootstrap.js 顶部注释：不加单实例锁），这里不禁止，只在「已经有一个 Hub 在跑」时
// 问一句「已在运行，切过去？」：点「切过去」就让那个 Hub 把窗口拉到最前，本实例退出；点「再开一个」照常用。
//
// 怎么知道有别的 Hub 在跑：每个 Hub 启动后都在 <dataDir>/control/<pid>.json 写自己的 hookPort 和令牌
// （core/hub-control.js，救援脚本也靠它）。进程还活着只是第一关——更新重启、远程重启时老进程可能还在收尾，
// 所以再经它的本机 hook 端口问一声（/api/instance-focus，带它自己的令牌）：答得上、且没在退出，才算「在运行」。
// 任何一步出错都按「没有别的 Hub」处理：这个提示是锦上添花，不能挡住 Hub 打开。

const fs = require('fs');
const path = require('path');
const http = require('http');
const hubControl = require('./hub-control');

const ROUTE = '/api/instance-focus';
const STARTUP_CLAIM_LOCK = 'startup-claim.lock';
const RETRYABLE_CONTROL_WRITE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 首次登记写控制文件遇 Windows 瞬时文件占用（EBUSY/EPERM/EACCES 等）时，在持启动锁期间有限短重试，
// 避免首次登记失败被吞掉后释放锁导致并发连续启动双漏（#2968 Codex R2 P1）。
async function writeControlFileWithRetry({
  writeControlFile,
  maxAttempts = 4,
  retryDelayMs = 40,
  sleepFn = sleep,
  logger = console,
} = {}) {
  const limit = Math.max(1, Number(maxAttempts) || 1);
  const baseDelay = Math.max(0, Number(retryDelayMs) || 0);
  let lastError = null;
  let attempts = 0;
  for (let attempt = 1; attempt <= limit; attempt++) {
    attempts = attempt;
    try {
      const value = await writeControlFile();
      return { ok: true, attempts, value };
    } catch (error) {
      lastError = error;
      const code = String(error && error.code || '');
      if (attempt >= limit || !RETRYABLE_CONTROL_WRITE_CODES.has(code)) {
        break;
      }
      logger?.warn?.(`[hub-control] early write retry ${attempt}/${limit - 1} after ${code}`);
      if (baseDelay > 0) await sleepFn(baseDelay * attempt);
    }
  }
  return { ok: false, attempts, error: lastError };
}

function parseClaimLock(raw) {
  try {
    const obj = JSON.parse(String(raw || ''));
    return {
      pid: Number(obj?.pid) || 0,
      startedAt: Number(obj?.startedAt) || 0,
      at: Number(obj?.at) || 0,
      token: String(obj?.token || ''),
    };
  } catch (_) {
    return null;
  }
}

// 统一进程启动时间戳口径（#2968）：控制文件、/api/instance-focus 响应与 listOtherInstances
// 均以进程启动时刻（而非数秒后的控制文件写入时刻）作比，避免 2 秒内连点漏判。
function getProcessStartedAt(now = Date.now(), uptimeSec = process.uptime()) {
  const started = Math.round(Number(now) - Math.max(0, Number(uptimeSec) || 0) * 1000);
  return Number.isFinite(started) && started > 0 ? started : Math.round(Number(now) || Date.now());
}

// 启动判定与首次登记阶段的短时原子锁（#2968 P1-1）：仅覆盖「探测已有实例 → 无则监听并写控制文件」，
// 弹框前立即释放，绝不阻塞多开选择；死进程或超时残留锁自动回收，任何目录异常均降级放行不卡死启动。
async function acquireStartupClaim({
  dataDir,
  selfPid = process.pid,
  selfStartedAt = getProcessStartedAt(),
  isAlive = hubControl._isPidAlive,
  timeoutMs = 4000,
  staleMs = 15000,
  pollMs = 25,
  now = () => Date.now(),
} = {}) {
  const dir = hubControl.controlDir(dataDir);
  const lockPath = path.join(dir, STARTUP_CLAIM_LOCK);
  const token = `${selfPid}-${now()}-${Math.random().toString(16).slice(2, 10)}`;
  const deadline = now() + Math.max(0, Number(timeoutMs) || 0);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* 交给 openSync 处理 */ }

  let acquired = false;
  let corruptSince = 0;

  while (true) {
    try {
      const payload = JSON.stringify({ pid: selfPid, startedAt: selfStartedAt, at: now(), token });
      const fd = fs.openSync(lockPath, 'wx');
      try { fs.writeFileSync(fd, payload, 'utf8'); }
      finally { try { fs.closeSync(fd); } catch (_) {} }
      acquired = true;
      break;
    } catch (error) {
      if (!error || error.code !== 'EEXIST') {
        return { acquired: false, lockPath, token, error: error && error.message, release() {} };
      }
      let broken = false;
      try {
        const raw = fs.readFileSync(lockPath, 'utf8');
        const holder = parseClaimLock(raw);
        if (holder && holder.pid) {
          corruptSince = 0;
          const age = now() - (holder.at || 0);
          const stale = (holder.at > 0 && age > staleMs) || !isAlive(holder.pid);
          if (stale) {
            try { fs.unlinkSync(lockPath); broken = true; }
            catch (uErr) { if (uErr && uErr.code === 'ENOENT') broken = true; }
          }
        } else {
          // 可能是另一进程刚 openSync('wx') 尚未写入 JSON；给短暂宽限后再清理半写/损坏锁。
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(lockPath).mtimeMs || 0; } catch (_) {}
          if (!corruptSince) corruptSince = now();
          const blankAge = mtimeMs > 0 ? Math.max(now() - mtimeMs, now() - corruptSince) : (now() - corruptSince);
          if (blankAge > Math.min(staleMs, 1000)) {
            try { fs.unlinkSync(lockPath); broken = true; }
            catch (uErr) { if (uErr && uErr.code === 'ENOENT') broken = true; }
          }
        }
      } catch (readErr) {
        if (readErr && readErr.code === 'ENOENT') broken = true;
      }
      if (broken) continue;
      if (now() >= deadline) break;
      await sleep(Math.max(5, Math.min(Number(pollMs) || 25, Math.max(5, deadline - now()))));
    }
  }

  let released = false;
  const release = () => {
    if (!acquired || released) return;
    released = true;
    try {
      const current = parseClaimLock(fs.readFileSync(lockPath, 'utf8'));
      if (current && current.token === token) fs.unlinkSync(lockPath);
    } catch (_) { /* 已被清理或无权限 */ }
  };
  return { acquired, lockPath, token, release };
}

// 默认只列比自己先启动的实例：两个 Hub 几乎同时打开时不会互相弹窗、两边都点「切过去」后都退出（复审补点）。
// 同一毫秒启动时按 PID 破平局（较小 PID 保留，较大 PID 提示），避免既不互弹也不双漏。
// 持有启动判定锁（ignoreStartOrder=true）时，盘上已存在的活实例一定是已先拿到启动权并承诺留下的那一个，
// 即使它进程启动时刻比自己晚几百毫秒也必须识别出来，避免「后启动先登记」双双放行（#2968 P1-1）。
function listOtherInstances({
  dataDir,
  selfPid = process.pid,
  isAlive = hubControl._isPidAlive,
  selfStartedAt = getProcessStartedAt(),
  ignoreStartOrder = false,
} = {}) {
  const dir = hubControl.controlDir(dataDir);
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return []; }
  const out = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    try {
      const info = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      const pid = Number(info.pid);
      if (!pid || pid === selfPid || !info.hookPort || !info.token) continue;
      if (!isAlive(pid)) continue;
      const startedAt = Number(info.startedAt) || 0;
      if (!ignoreStartOrder && startedAt && selfStartedAt) {
        if (startedAt > selfStartedAt) continue;
        if (startedAt === selfStartedAt && pid > selfPid) continue;
      }
      out.push({ pid, hookPort: Number(info.hookPort), token: String(info.token), startedAt });
    } catch (_) { /* 半写或坏文件：跳过 */ }
  }
  // 先开的排前面：用户说的「已经在运行的那个」通常是最早打开的。
  return out.sort((a, b) => (a.startedAt - b.startedAt) || (a.pid - b.pid));
}

function callInstance(instance, action, { timeoutMs = 1500, request = http.request } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => { if (!done) { done = true; resolve(value); } };
    const body = JSON.stringify({ token: instance.token, action });
    let req;
    try {
      req = request({ host: '127.0.0.1', port: instance.hookPort, path: ROUTE, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout: timeoutMs }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (text.length < 4096) text += c; });
        // 对方回到一半断开（进程正好在退出）：按没回应处理，不让启动时的检查一直挂着。
        res.on('aborted', () => finish({ ok: false, error: 'aborted' }));
        res.on('error', (error) => finish({ ok: false, error: error.message }));
        res.on('close', () => finish({ ok: false, error: 'closed' }));
        res.on('end', () => {
          let parsed = {};
          try { parsed = JSON.parse(text || '{}'); } catch (_) { parsed = {}; }
          finish({ ok: res.statusCode === 200 && parsed.ok === true, status: res.statusCode, ...parsed });
        });
      });
    } catch (error) { finish({ ok: false, error: error.message }); return; }
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (error) => finish({ ok: false, error: error.message }));
    req.end(body);
  });
}

// 找一个「真在运行、没在退出」的别的 Hub；没有返回 null。
async function findRunningOther({ dataDir, selfPid = process.pid, selfStartedAt, ignoreStartOrder = false, isAlive, request, timeoutMs } = {}) {
  for (const instance of listOtherInstances({ dataDir, selfPid, selfStartedAt, ignoreStartOrder, isAlive })) {
    const reply = await callInstance(instance, 'ping', { request, timeoutMs });
    if (reply.ok && reply.shuttingDown !== true) return { ...instance, startedAt: Number(reply.startedAt) || instance.startedAt };
  }
  return null;
}

function describeAge(startedAt, now = Date.now()) {
  const min = Math.floor((now - Number(startedAt || 0)) / 60000);
  if (!startedAt || !Number.isFinite(min) || min < 0) return '';
  if (min < 1) return '刚刚打开';
  if (min < 60) return `${min} 分钟前打开`;
  const hours = Math.floor(min / 60);
  if (hours < 48) return `${hours} 小时前打开`;
  return `${Math.floor(hours / 24)} 天前打开`;
}

function dialogOptions(other, { now = Date.now() } = {}) {
  const age = describeAge(other && other.startedAt, now);
  return {
    type: 'question',
    title: 'AI Hub 已在运行',
    message: 'AI Hub 已在运行，切过去？',
    detail: `这台电脑上已经开着一个 AI Hub${age ? `（${age}）` : ''}。\n`
      + '「切过去」：把已开的窗口拉到最前，关掉这个刚打开的。\n'
      + '「再开一个」：两个窗口都能用，共用同一份会话记录和设置。',
    buttons: ['切过去', '再开一个'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
    checkboxLabel: '以后不再提示（可在「可选功能」里打开）',
    checkboxChecked: false,
  };
}

// 主流程：找 → 问 → 切。依赖全部注入，方便单测；main.js 只负责传 Electron 的 dialog 和退出动作。
// 传入 registerSelf 时，在短时原子锁（startup-claim.lock）内完成「探测 → 无其他实例则监听并写控制文件」，
// 弹框前立即释放锁，既杜绝 2 秒内连续启动双漏，又不阻塞用户点击「再开一个」。
// 返回 { action: 'none' | 'stay' | 'switched' | 'switch-failed', suppress, registered }。
async function promptIfAnotherHubRunning({
  dataDir,
  enabled = () => true,
  showMessageBox,
  quit,
  setSuppressed,
  registerSelf,
  useStartupClaim = typeof registerSelf === 'function',
  claimTimeoutMs = 4000,
  claimStaleMs = 15000,
  claimPollMs = 25,
  claimNow,
  selfPid = process.pid,
  selfStartedAt,
  isAlive,
  request,
  timeoutMs,
  logger = console,
  now,
} = {}) {
  try {
    if (!enabled()) return { action: 'none' };
    let other = null;
    const claim = useStartupClaim
      ? await acquireStartupClaim({
          dataDir,
          selfPid,
          selfStartedAt,
          isAlive,
          timeoutMs: claimTimeoutMs,
          staleMs: claimStaleMs,
          pollMs: claimPollMs,
          ...(typeof claimNow === 'function' ? { now: claimNow } : {}),
        })
      : { acquired: false, release() {} };
    try {
      other = await findRunningOther({
        dataDir,
        selfPid,
        selfStartedAt,
        ignoreStartOrder: claim.acquired,
        isAlive,
        request,
        timeoutMs,
      });
      if (!other) {
        let registered = false;
        if (typeof registerSelf === 'function') {
          const regResult = await registerSelf();
          registered = regResult !== false;
        }
        return { action: 'none', registered };
      }
    } finally {
      claim.release();
    }
    const { response, checkboxChecked } = await showMessageBox(dialogOptions(other, { now }));
    if (checkboxChecked && typeof setSuppressed === 'function') {
      try { setSuppressed(); } catch (error) { logger.warn?.('[multi-open] 记住「不再提示」失败：' + error.message); }
    }
    if (response !== 0) return { action: 'stay', suppress: !!checkboxChecked };
    const reply = await callInstance(other, 'focus', { request, timeoutMs });
    if (!reply.ok) {
      logger.warn?.(`[multi-open] 已开的 Hub（pid ${other.pid}）没能切到前台：${reply.error || reply.status || '无回应'}，保留本窗口`);
      return { action: 'switch-failed', suppress: !!checkboxChecked, error: reply.error || String(reply.status || '') };
    }
    logger.log?.(`[multi-open] 已切到先开的 Hub（pid ${other.pid}），本实例退出`);
    if (typeof quit === 'function') quit();
    return { action: 'switched', suppress: !!checkboxChecked };
  } catch (error) {
    logger.warn?.('[multi-open] 检查别的 Hub 出错，照常打开：' + (error && error.message));
    return { action: 'none', error: error && error.message };
  }
}

module.exports = {
  ROUTE,
  STARTUP_CLAIM_LOCK,
  getProcessStartedAt,
  acquireStartupClaim,
  writeControlFileWithRetry,
  listOtherInstances,
  callInstance,
  findRunningOther,
  describeAge,
  dialogOptions,
  promptIfAnotherHubRunning,
};
