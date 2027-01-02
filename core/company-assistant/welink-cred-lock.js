'use strict';
// WeLink 跨进程凭据续期原子锁与磁盘复用协调（2027-01-02）：
// 根治 ~/.welink-cli/credentials.json 与 company-assistant/welink-home/.welink-cli/credentials.json
// 多进程同秒续期撞车导致互相顶废 token / 掉登录的问题。
//
// 核心机制：
// 1. 跨进程原子文件锁（openSync('wx', 0o600)）：写盘后立即关句柄避免 Windows 假死句柄占锁；
//    持锁期间心跳续租，遇死进程（pid 不存在）或过期/损坏残锁通过原子 guard 目录安全回收（无 ABA 竞态）。
// 2. 刷新前重读磁盘比对：进入临界区后重读目标凭据与同源凭据 + 状态文件；若另一进程刚在窗口内
//    刷出更新且未过期的有效凭据，直接复用最新磁盘凭据，不再发重复 refresh 请求把对方 token 顶废。
// 3. 随机微小退避抖动：初始错峰抖动 + 争锁退避抖动，打散多进程整点/同秒唤醒的惊群撞车。
// 4. 绝不向 %USERPROFILE%\.welink-cli 写入任何锁文件，严格遵守隔离 Hub 零接触真实用户目录底线。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');

const heldLockContext = new AsyncLocalStorage();

const DEFAULT_LOCK_TTL_MS = 30000;
const DEFAULT_WAIT_MS = 25000;
const DEFAULT_POLL_MS = 45;
const DEFAULT_FRESH_WINDOW_MS = 60000;
const DEFAULT_EXPIRY_SKEW_MS = 60000;
const DEFAULT_JITTER_MIN_MS = 10;
const DEFAULT_JITTER_MAX_MS = 60;
const DEFAULT_CORRUPT_GRACE_MS = 3000;
const DEFAULT_GUARD_TTL_MS = 5000;
const MAX_RECLAIM_ATTEMPTS = 4;
const MAX_TRANSIENT_RETRIES = 4;
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

const nonEmptyStr = v => typeof v === 'string' && v.trim().length > 0;
const validTimestamp = v => (typeof v === 'number' && Number.isFinite(v) && v > 0)
  || (typeof v === 'string' && (/^\d{10,16}$/.test(v.trim()) || (v.trim().length >= 8 && Number.isFinite(Date.parse(v.trim())))));

function sha256Hex(data, len = 32) {
  return crypto.createHash('sha256').update(data).digest('hex').slice(0, len);
}

function defaultPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));

function randomJitter(minMs, maxMs, random = Math.random) {
  const lo = Math.max(0, Math.floor(Number(minMs) || 0));
  const hi = Math.max(lo, Math.floor(Number(maxMs) || 0));
  if (hi <= 0) return 0;
  return lo + Math.floor(random() * (hi - lo + 1));
}

function parseTimeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return NaN;
    if (/^\d{10,16}$/.test(trimmed)) {
      const n = Number(trimmed);
      return n < 1e12 ? n * 1000 : n;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

// 轻量凭据结构校验（调用方可注入 welink-home.inspectCredentials 保持同一口径）。
function defaultInspect(credFile, fsModule = fs) {
  try {
    const raw = fsModule.readFileSync(credFile, 'utf8');
    const text = String(raw || '').replace(/^\uFEFF/, '').trim();
    if (!text) return { exists: true, ok: false, reason: 'invalid-json' };
    const obj = JSON.parse(text);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { exists: true, ok: false, reason: 'invalid-json' };
    if (!nonEmptyStr(obj.uid) && !nonEmptyStr(obj.w3Account)) return { exists: true, ok: false, reason: 'incomplete-credentials' };
    const tok = obj.userToken ?? obj.accessToken ?? obj.token ?? obj.user_token ?? obj.access_token;
    if (!nonEmptyStr(tok)) return { exists: true, ok: false, reason: 'incomplete-credentials' };
    if (Object.hasOwn(obj, 'signature') && !nonEmptyStr(obj.signature)) return { exists: true, ok: false, reason: 'incomplete-credentials' };
    return { exists: true, ok: true, reason: 'ok' };
  } catch (e) {
    return { exists: e?.code !== 'ENOENT', ok: false, reason: e?.code === 'ENOENT' ? 'missing' : 'read-error' };
  }
}

// 读取磁盘凭据快照（仅保留哈希与时间元数据，绝不返回明文令牌）。
function readCredentialSnapshot(credFile, { now = Date.now, fsModule = fs, inspect = null, expirySkewMs = DEFAULT_EXPIRY_SKEW_MS } = {}) {
  const empty = {
    file: credFile || '',
    exists: false,
    valid: false,
    hash: '',
    mtimeMs: 0,
    size: 0,
    uid: '',
    userTokenHash: '',
    refreshTokenHash: '',
    tokenFetchedAtMs: NaN,
    expiresInSec: NaN,
    expiresAtMs: NaN,
    expired: null,
    hasSignTriplet: false,
    hasEmptySignTriplet: false,
  };
  if (!credFile) return empty;
  let buf, st;
  try {
    buf = fsModule.readFileSync(credFile);
    st = fsModule.statSync(credFile);
  } catch (e) {
    return { ...empty, exists: e?.code !== 'ENOENT' };
  }
  const check = inspect ? inspect(credFile) : defaultInspect(credFile, fsModule);
  const hash = sha256Hex(buf, 32);
  let obj = null;
  try {
    const parsed = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '').trim());
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed;
  } catch { obj = null; }

  if (!obj) {
    return { ...empty, exists: true, valid: false, hash, mtimeMs: st.mtimeMs, size: st.size };
  }

  const uid = String(obj.uid || obj.w3Account || '').trim();
  const userTok = obj.userToken ?? obj.accessToken ?? obj.token ?? obj.user_token ?? obj.access_token;
  const refreshTok = obj.refreshToken ?? obj.refresh_token;
  const tokenFetchedAtMs = parseTimeMs(obj.tokenFetchedAt ?? obj.token_fetched_at ?? obj.fetchedAt);
  const expiresInSec = Number(obj.expiresIn ?? obj.expires_in);
  let expiresAtMs = parseTimeMs(obj.expiresAt ?? obj.tokenExpiresAt ?? obj.expires_at);
  if (!Number.isFinite(expiresAtMs) && Number.isFinite(tokenFetchedAtMs) && Number.isFinite(expiresInSec) && expiresInSec > 0) {
    expiresAtMs = tokenFetchedAtMs + expiresInSec * 1000;
  }
  const curNow = typeof now === 'function' ? now() : Number(now) || Date.now();
  const expired = Number.isFinite(expiresAtMs) ? (curNow >= expiresAtMs - Math.max(0, Number(expirySkewMs) || 0)) : null;

  const hasSignKeys = Object.hasOwn(obj, 'sign') || Object.hasOwn(obj, 'nonce') || Object.hasOwn(obj, 'timestamp');
  const hasSignTriplet = nonEmptyStr(obj.sign) && nonEmptyStr(obj.nonce) && validTimestamp(obj.timestamp);
  const hasEmptySignTriplet = hasSignKeys && !nonEmptyStr(obj.sign) && !nonEmptyStr(obj.nonce) && !validTimestamp(obj.timestamp);

  return {
    file: credFile,
    exists: true,
    valid: !!check?.ok,
    hash,
    mtimeMs: st.mtimeMs,
    size: st.size,
    uid,
    userTokenHash: nonEmptyStr(userTok) ? sha256Hex(userTok, 16) : '',
    refreshTokenHash: nonEmptyStr(refreshTok) ? sha256Hex(refreshTok, 16) : '',
    tokenFetchedAtMs,
    expiresInSec,
    expiresAtMs,
    expired,
    hasSignTriplet,
    hasEmptySignTriplet,
  };
}

// 判断目标凭据文件是否已被同机另一进程刚刚刷出更新的有效凭据。
// 注意（P1-4）：同进程自己在 60 秒内再次续期（如旧凭据不含 expiresAt 或刚被服务端提前吊销）时，
// state.pid === currentPid 且未等锁，绝不能被自身刚刚落盘的 stateFile 误拦！
function isDiskCredentialFresh({ before, after, state, now = Date.now(), freshWindowMs = DEFAULT_FRESH_WINDOW_MS, currentPid = process.pid, waited = false, owner = '', startedAt = NaN } = {}) {
  if (!after || !after.exists || !after.valid) return { fresh: false, reason: 'missing-or-invalid' };
  if (after.expired === true) return { fresh: false, reason: 'still-expired' };
  if (before?.uid && after.uid && before.uid !== after.uid) {
    return { fresh: true, reason: 'account-changed' };
  }
  const stateFreshWindow = state && Number.isFinite(state.refreshedAt) && now - state.refreshedAt >= 0 && now - state.refreshedAt < freshWindowMs && state.credHash === after.hash;
  const waitedSameProcess = waited && (
    (Number.isFinite(startedAt) && state.refreshedAt >= startedAt)
    || (!Number.isFinite(startedAt) && !!owner && !!state.owner && state.owner !== owner)
  );
  const stateByPeer = !!stateFreshWindow && (state.pid !== currentPid || waitedSameProcess);
  // 1) 等锁期间磁盘凭据内容发生变化且有效未过期
  if (before?.hash && after.hash && after.hash !== before.hash) {
    const tokenChanged = !before.userTokenHash || !after.userTokenHash || after.userTokenHash !== before.userTokenHash;
    const mtimeMoved = !before.mtimeMs || after.mtimeMs >= before.mtimeMs;
    if (tokenChanged || mtimeMoved) return { fresh: true, reason: 'disk-updated' };
  }
  // 2) 原本不存在有效凭据，现在磁盘上出现了有效未过期凭据
  if ((!before || !before.exists || !before.valid) && after.valid && after.expired !== true) {
    if (stateByPeer) return { fresh: true, reason: 'recent-peer-refresh' };
    if (Number.isFinite(after.tokenFetchedAtMs) && now - after.tokenFetchedAtMs >= 0 && now - after.tokenFetchedAtMs < freshWindowMs) {
      return { fresh: true, reason: 'token-fetched-fresh' };
    }
  }
  // 3) 原本已过期，重读后已延长至未过期
  if (before?.expired === true && after.expired === false) {
    return { fresh: true, reason: 'expiry-extended' };
  }
  // 4) 共享刷新状态文件明确证实该份凭据刚刚被其他进程（或等待后的同行）刷新完成
  if (stateByPeer) {
    return { fresh: true, reason: 'recent-peer-refresh' };
  }
  // 5) 凭据自身 tokenFetchedAt 在极近窗口内且晚于进锁前（兼容不走 state 文件的外部 welink-cli 进程）
  if (Number.isFinite(after.tokenFetchedAtMs) && now - after.tokenFetchedAtMs >= 0 && now - after.tokenFetchedAtMs < freshWindowMs) {
    if (!Number.isFinite(before?.tokenFetchedAtMs) || after.tokenFetchedAtMs > before.tokenFetchedAtMs) {
      return { fresh: true, reason: 'token-fetched-fresh' };
    }
  }
  return { fresh: false, reason: 'needs-refresh' };
}

function isPeerCredentialAdoptable({ primary, peer, beforePeer, state, now = Date.now(), freshWindowMs = DEFAULT_FRESH_WINDOW_MS } = {}) {
  if (!peer || !peer.exists || !peer.valid || peer.expired === true) return { adoptable: false, reason: 'peer-not-usable' };
  if (primary?.uid && peer.uid && primary.uid !== peer.uid) return { adoptable: false, reason: 'different-account' };
  if (primary?.hash && peer.hash === primary.hash) return { adoptable: false, reason: 'same-hash' };
  // 防 1542B 缺签名三项坏凭据覆盖原本带完整签名三项的凭据
  if (primary?.hasSignTriplet && peer.hasEmptySignTriplet) return { adoptable: false, reason: 'peer-stripped-sign' };

  if (beforePeer?.hash && peer.hash !== beforePeer.hash) {
    return { adoptable: true, reason: 'peer-updated-during-wait' };
  }
  if (primary?.expired === true && peer.expired === false) {
    if (!Number.isFinite(primary.tokenFetchedAtMs) || !Number.isFinite(peer.tokenFetchedAtMs) || peer.tokenFetchedAtMs > primary.tokenFetchedAtMs) {
      return { adoptable: true, reason: 'peer-not-expired' };
    }
  }
  if (state && Number.isFinite(state.refreshedAt) && now - state.refreshedAt >= 0 && now - state.refreshedAt < freshWindowMs && state.credHash === peer.hash) {
    return { adoptable: true, reason: 'peer-state-fresh' };
  }
  if (Number.isFinite(peer.tokenFetchedAtMs) && now - peer.tokenFetchedAtMs >= 0 && now - peer.tokenFetchedAtMs < freshWindowMs) {
    if (!Number.isFinite(primary?.tokenFetchedAtMs) || peer.tokenFetchedAtMs > primary.tokenFetchedAtMs) {
      return { adoptable: true, reason: 'peer-fetched-fresh' };
    }
  }
  return { adoptable: false, reason: 'peer-not-fresher' };
}

function readJsonSafe(file, fsModule = fs) {
  try { return JSON.parse(String(fsModule.readFileSync(file, 'utf8')).replace(/^\uFEFF/, '')); }
  catch { return null; }
}

function atomicWriteJson(file, obj, fsModule = fs) {
  fsModule.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fsModule.writeFileSync(tmp, JSON.stringify(obj), { encoding: 'utf8', mode: 0o600 });
    for (let i = 0; ; i += 1) {
      try { fsModule.renameSync(tmp, file); return true; }
      catch (e) {
        if (i >= 3 || !['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) return false;
        sleepSync(15 * (i + 1));
      }
    }
  } catch {
    return false;
  } finally {
    try { fsModule.rmSync(tmp, { force: true }); } catch { /* 已改名或不可达 */ }
  }
}

// 解析跨进程共享锁路径：
// - 隔离测试 Hub（isolatedOnly=true）严格留在隔离目录内，绝不触碰共享/真实用户锁；
// - 同机共享同一个 home 的所有进程（公司助理、多 Hub 实例、welink-ro、外部脚本）映射到同一把锁；
// - 绝不在 .welink-cli 目录内生成锁文件。
function resolveLockPaths({ home = '', iso = '', lockDir = '', lockFile = '', env = process.env, isolatedOnly = false, realHome = '' } = {}) {
  if (lockFile) {
    const abs = path.resolve(lockFile);
    return {
      lockFile: abs,
      stateFile: abs.replace(/\.lock$/i, '') + '.state.json',
      guardDir: abs + '.guard',
      explicit: true,
    };
  }
  const keyBase = home || iso || 'default';
  const keyHash = sha256Hex(path.resolve(keyBase).toLowerCase(), 16);
  let dir = lockDir || env.CLAUDE_HUB_WELINK_LOCK_DIR || '';
  if (!dir) {
    if (isolatedOnly && iso) {
      dir = iso;
    } else if (home) {
      const resolvedHome = path.resolve(home);
      const resolvedTmp = path.resolve(os.tmpdir());
      const resolvedReal = realHome ? path.resolve(realHome) : (() => { try { return path.resolve(os.userInfo().homedir || os.homedir()); } catch { return path.resolve(os.homedir()); } })();
      const inTmp = resolvedHome.toLowerCase().startsWith(resolvedTmp.toLowerCase() + path.sep) || resolvedHome.toLowerCase() === resolvedTmp.toLowerCase();
      if (inTmp || resolvedHome.toLowerCase() !== resolvedReal.toLowerCase()) {
        dir = path.join(resolvedTmp, 'ai-hub-welink-locks');
      } else {
        dir = path.join(env.LOCALAPPDATA || resolvedTmp, 'ai-hub-welink-locks');
      }
    } else if (iso) {
      dir = iso;
    } else {
      dir = path.join(os.tmpdir(), 'ai-hub-welink-locks');
    }
  }
  const absLock = path.join(path.resolve(dir), isolatedOnly ? '.hub-welink-refresh.lock' : `cred-refresh-${keyHash}.lock`);
  return {
    lockFile: absLock,
    stateFile: absLock.replace(/\.lock$/i, '') + '.state.json',
    guardDir: absLock + '.guard',
    explicit: Boolean(lockFile || lockDir || env.CLAUDE_HUB_WELINK_LOCK_DIR),
  };
}

// 默认锁目录（如 LOCALAPPDATA\ai-hub-welink-locks）只读或受限时，按 iso → os.tmpdir() 回退，
// 避免单机用户自动续期被永久阻断；显式传入 lockDir/lockFile 时不回退以保持严格语义（P1-2）。
function fallbackLockPathCandidates(opts, primaryPaths) {
  if (primaryPaths.explicit || opts.isolatedOnly) return [];
  const primaryDir = path.dirname(primaryPaths.lockFile).toLowerCase();
  const keyBase = opts.home || opts.iso || 'default';
  const keyHash = sha256Hex(path.resolve(keyBase).toLowerCase(), 16);
  const dirs = [];
  if (opts.iso) dirs.push(path.resolve(opts.iso));
  dirs.push(path.join(path.resolve(os.tmpdir()), 'ai-hub-welink-locks'));
  const seen = new Set([primaryDir]);
  const out = [];
  for (const d of dirs) {
    const low = d.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    const absLock = path.join(d, `cred-refresh-${keyHash}.lock`);
    out.push({
      lockFile: absLock,
      stateFile: absLock.replace(/\.lock$/i, '') + '.state.json',
      guardDir: absLock + '.guard',
      explicit: false,
    });
  }
  return out;
}

// 手动扫码等不持锁场景完成后记录最新有效凭据指纹，供并发同行识别复用。
function recordRefreshedState(options = {}, credFile = '') {
  const {
    home = '', iso = '', lockDir = '', lockFile = '', env = process.env,
    isolatedOnly = false, realHome = '', owner = 'manual',
    now = Date.now, fsModule = fs, inspect = null, expirySkewMs = DEFAULT_EXPIRY_SKEW_MS,
  } = options;
  if (!credFile) return false;
  const snap = readCredentialSnapshot(credFile, { now, fsModule, inspect, expirySkewMs });
  if (!snap.exists || !snap.valid || snap.expired === true) return false;
  const paths = resolveLockPaths({ home, iso, lockDir, lockFile, env, isolatedOnly, realHome });
  const payload = {
    refreshedAt: typeof now === 'function' ? now() : Date.now(),
    credHash: snap.hash,
    mtimeMs: snap.mtimeMs,
    uidHash: snap.uid ? sha256Hex(snap.uid, 16) : '',
    pid: process.pid,
    owner: String(owner || 'manual'),
    source: 'manual',
  };
  if (atomicWriteJson(paths.stateFile, payload, fsModule)) return true;
  for (const fb of fallbackLockPathCandidates({ home, iso, env, isolatedOnly }, paths)) {
    if (atomicWriteJson(fb.stateFile, payload, fsModule)) return true;
  }
  return false;
}

// 原子 guard 目录（NTFS / POSIX mkdirSync 均原子），消除回收/续租/释放锁时的 ABA 竞态；
// 遇 Windows 瞬态 EPERM/EBUSY/EACCES（如 STATUS_DELETE_PENDING / 杀软扫描）有限重试。
function acquireGuard(guardDir, { now = Date.now, isPidAlive = defaultPidAlive, fsModule = fs, guardTtlMs = DEFAULT_GUARD_TTL_MS } = {}) {
  const id = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const marker = path.join(guardDir, 'owner.json');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fsModule.mkdirSync(guardDir);
      try {
        fsModule.writeFileSync(marker, JSON.stringify({ id, pid: process.pid, at: now() }), { encoding: 'utf8', mode: 0o600 });
      } catch { /* 写标记失败仍释放 guard */ }
      return { dir: guardDir, marker, id };
    } catch (e) {
      if (e?.code !== 'EEXIST') {
        if (TRANSIENT_FS_CODES.has(e?.code) && attempt < 4) {
          sleepSync(15 + attempt * 15);
          continue;
        }
        return { unavailable: true, transient: TRANSIENT_FS_CODES.has(e?.code), errorCode: e?.code || 'guard-error' };
      }
      try {
        const old = readJsonSafe(marker, fsModule);
        let stale = false;
        if (old) {
          stale = !isPidAlive(old.pid) || (now() - Number(old.at || 0) >= guardTtlMs);
        } else {
          const st = fsModule.statSync(guardDir);
          stale = now() - st.mtimeMs >= guardTtlMs;
        }
        if (stale) {
          try { fsModule.rmSync(marker, { force: true }); } catch { /* ignore */ }
          try { fsModule.rmdirSync(guardDir); } catch { /* ignore */ }
          continue;
        }
      } catch { /* 对手可能刚释放 */ }
      if (attempt < 4) sleepSync(10 + attempt * 10);
    }
  }
  return null;
}

function releaseGuard(guard, fsModule = fs) {
  if (!guard || guard.unavailable) return;
  try {
    const cur = readJsonSafe(guard.marker, fsModule);
    if (!cur || cur.id === guard.id) fsModule.rmSync(guard.marker, { force: true });
  } catch { /* ignore */ }
  try { fsModule.rmdirSync(guard.dir); } catch { /* ignore */ }
}

function isLockPayloadStale(old, stat, curNow, ttlMs, isPidAlive) {
  if (old && typeof old === 'object') {
    const expired = !Number.isFinite(old.expiresAt) || old.expiresAt <= curNow;
    const dead = !Number.isInteger(old.pid) || old.pid <= 0 || !isPidAlive(old.pid);
    return expired || dead;
  }
  if (!stat) return true;
  const grace = Math.min(ttlMs, DEFAULT_CORRUPT_GRACE_MS);
  return curNow - stat.mtimeMs >= grace;
}

// 尝试原子获取一次跨进程文件锁；如遇过期/死进程残锁，经 guard 安全回收后重试。
function tryAcquireLock(paths, { owner = 'assistant', op = 'refresh', ttlMs = DEFAULT_LOCK_TTL_MS, now = Date.now, isPidAlive = defaultPidAlive, fsModule = fs } = {}) {
  const { lockFile, guardDir } = paths;
  try { fsModule.mkdirSync(path.dirname(lockFile), { recursive: true }); }
  catch (e) { return { acquired: false, unavailable: true, transient: TRANSIENT_FS_CODES.has(e?.code), errorCode: e?.code || 'mkdir-error' }; }

  const id = `${process.pid}-${now()}-${crypto.randomBytes(6).toString('hex')}`;
  let reclaimed = 0;

  for (let attempt = 0; attempt <= MAX_RECLAIM_ATTEMPTS; attempt += 1) {
    const curNow = now();
    const token = { id, pid: process.pid, owner: String(owner || 'assistant'), op: String(op || 'refresh'), acquiredAt: curNow, updatedAt: curNow, expiresAt: curNow + ttlMs };
    let fd;
    try {
      fd = fsModule.openSync(lockFile, 'wx', 0o600);
    } catch (e) {
      if (e?.code !== 'EEXIST') return { acquired: false, unavailable: true, transient: TRANSIENT_FS_CODES.has(e?.code), errorCode: e?.code || 'open-error' };
      const old = readJsonSafe(lockFile, fsModule);
      let stat = null;
      try { stat = fsModule.statSync(lockFile); } catch (se) { if (se?.code === 'ENOENT') continue; }
      if (!isLockPayloadStale(old, stat, now(), ttlMs, isPidAlive)) {
        return { acquired: false, holder: old || { pid: 0, owner: 'unknown' } };
      }
      if (reclaimed >= MAX_RECLAIM_ATTEMPTS) {
        return { acquired: false, holder: old || { pid: 0, owner: 'stale-stuck' }, reclaimFailed: true };
      }
      // 原子 guard 内复核并回收过期/死进程残锁，避免误删刚刚建好的新锁
      const g = acquireGuard(guardDir, { now, isPidAlive, fsModule });
      if (!g || g.unavailable) return { acquired: false, holder: old || { pid: 0, owner: 'guard-busy' } };
      let removed = false;
      try {
        const cur = readJsonSafe(lockFile, fsModule);
        let curStat = null;
        try { curStat = fsModule.statSync(lockFile); } catch (se) { if (se?.code === 'ENOENT') removed = true; }
        if (!removed) {
          const sameStale = old ? (cur?.id === old.id && isLockPayloadStale(cur, curStat, now(), ttlMs, isPidAlive))
            : (!cur && isLockPayloadStale(null, curStat, now(), ttlMs, isPidAlive));
          if (sameStale) {
            try { fsModule.unlinkSync(lockFile); removed = true; }
            catch (ue) { removed = ue?.code === 'ENOENT'; }
          }
        }
      } finally { releaseGuard(g, fsModule); }
      if (removed) {
        reclaimed += 1;
        continue;
      }
      return { acquired: false, holder: old || { pid: 0, owner: 'reclaim-busy' } };
    }
    try {
      fsModule.writeFileSync(fd, JSON.stringify(token), 'utf8');
    } catch (we) {
      // 写锁负载失败时立即关闭句柄并清理 0 字节残锁，防止阻挡同行（P1-2）。
      try { fsModule.closeSync(fd); } catch { /* ignore */ }
      try { fsModule.unlinkSync(lockFile); } catch { /* ignore */ }
      return { acquired: false, unavailable: true, transient: TRANSIENT_FS_CODES.has(we?.code), errorCode: we?.code || 'write-error' };
    }
    try { fsModule.closeSync(fd); } catch { /* ignore */ }
    return {
      acquired: true,
      id,
      token,
      lockFile,
      renew() {
        const g = acquireGuard(guardDir, { now, isPidAlive, fsModule });
        if (!g || g.unavailable) return false;
        try {
          const cur = readJsonSafe(lockFile, fsModule);
          if (!cur || cur.id !== id) return false;
          const t = now();
          const next = { ...cur, updatedAt: t, expiresAt: t + ttlMs };
          return atomicWriteJson(lockFile, next, fsModule);
        } finally { releaseGuard(g, fsModule); }
      },
      release() {
        const g = acquireGuard(guardDir, { now, isPidAlive, fsModule });
        if (!g || g.unavailable) {
          // 兜底：若 guard 暂时不可用，仍仅在 id 一致时尝试删锁
          try {
            const cur = readJsonSafe(lockFile, fsModule);
            if (cur?.id === id) fsModule.unlinkSync(lockFile);
          } catch { /* ignore */ }
          return;
        }
        try {
          const cur = readJsonSafe(lockFile, fsModule);
          if (cur?.id === id) {
            try { fsModule.unlinkSync(lockFile); } catch { /* ignore */ }
          }
        } finally { releaseGuard(g, fsModule); }
      },
    };
  }
  return { acquired: false, holder: { pid: 0, owner: 'retry-exhausted' } };
}

// 跨进程凭据续期协调总入口：
// 1. 先快照进锁前的磁盘凭据；
// 2. 随机微小抖动打散并发撞车；
// 3. 获取跨进程原子文件锁（含死锁/过旧锁自愈清理 + 持锁心跳续租）；
// 4. 锁内重读磁盘凭据与状态文件：若另一进程刚刷出新凭据，直接复用（或通过 onPeerFresh 同步同源凭据）并跳过重复刷新；
// 5. 真正执行 refreshFn，完成后若磁盘凭据更新且有效，写入共享刷新状态供后续等待进程直接复用。
async function withCredentialRefreshLock(options = {}, refreshFn) {
  const {
    primaryCredFile = '',
    peerCredFiles = [],
    home = '',
    iso = '',
    lockDir = '',
    lockFile = '',
    env = process.env,
    isolatedOnly = false,
    realHome = '',
    owner = 'assistant',
    op = 'refresh',
    ttlMs = DEFAULT_LOCK_TTL_MS,
    waitMs = DEFAULT_WAIT_MS,
    pollMs = DEFAULT_POLL_MS,
    freshWindowMs = DEFAULT_FRESH_WINDOW_MS,
    expirySkewMs = DEFAULT_EXPIRY_SKEW_MS,
    jitterMinMs = DEFAULT_JITTER_MIN_MS,
    jitterMaxMs = DEFAULT_JITTER_MAX_MS,
    initialJitter = true,
    skipReuse = false,
    now = Date.now,
    sleep = defaultSleep,
    random = Math.random,
    isPidAlive = defaultPidAlive,
    fsModule = fs,
    inspect = null,
    signal = null,
    onPeerFresh = null,
    shouldRecordState = null,
  } = options;

  let paths = resolveLockPaths({ home, iso, lockDir, lockFile, env, isolatedOnly, realHome });
  const fallbackQueue = fallbackLockPathCandidates({ home, iso, env, isolatedOnly }, paths);
  const snapOpts = { now, fsModule, inspect, expirySkewMs };
  const beforePrimary = primaryCredFile ? readCredentialSnapshot(primaryCredFile, snapOpts) : null;
  const beforePeers = peerCredFiles.map(f => readCredentialSnapshot(f, snapOpts));

  // 同调用链重入保护（如 AuthKeeper 持锁后经 WelinkGate 队列调用 welink-home.runIsolated）：
  // 优先认 AsyncLocalStorage，其次按显式透传的 credLockId 校验磁盘锁 ID，防脱链重入自死锁（P1-3）。
  const inherited = heldLockContext.getStore();
  const inheritedId = inherited?.get(paths.lockFile) || (options.credLockId && readJsonSafe(paths.lockFile, fsModule)?.id === options.credLockId ? options.credLockId : '');
  if (inheritedId) {
    const value = await refreshFn({ lockId: inheritedId, lockFile: paths.lockFile, beforePrimary, beforePeers, waited: false, reentrant: true });
    return { ran: true, reused: false, reentrant: true, value, lockFile: paths.lockFile, waited: false };
  }

  const startedAt = now();
  // 微小随机初始抖动，打散多进程同秒唤醒
  if (initialJitter && jitterMaxMs > 0) {
    const j = randomJitter(jitterMinMs, jitterMaxMs, random);
    if (j > 0) {
      if (signal?.aborted) throw Object.assign(new Error('操作已取消'), { code: 'ABORT_ERR' });
      await sleep(j);
    }
  }

  const deadline = now() + Math.max(0, Number(waitMs) || 0);
  let handle = null;
  let waited = false;
  let transientErrors = 0;

  for (;;) {
    if (signal?.aborted) throw Object.assign(new Error('操作已取消'), { code: 'ABORT_ERR' });
    const res = tryAcquireLock(paths, { owner, op, ttlMs, now, isPidAlive, fsModule });
    if (res.acquired) { handle = res; break; }
    if (res.unavailable) {
      // Windows NTFS 瞬态 EPERM/EBUSY/EACCES 短退避重试（P1-2）
      if (res.transient && transientErrors < MAX_TRANSIENT_RETRIES && now() < deadline) {
        transientErrors += 1;
        const retryWait = Math.max(1, Math.min(deadline - now(), 20 * transientErrors + randomJitter(0, Math.min(30, jitterMaxMs), random)));
        await sleep(retryWait);
        continue;
      }
      // 默认锁目录持续不可写时，按 iso → os.tmpdir() 自动回退（显式 lockDir/lockFile 不回退）
      if (fallbackQueue.length > 0) {
        paths = fallbackQueue.shift();
        transientErrors = 0;
        continue;
      }
      return { ran: false, reused: false, unavailable: true, errorCode: res.errorCode || 'unavailable', lockFile: paths.lockFile };
    }
    transientErrors = 0;
    if (now() >= deadline) {
      // 超时仍未拿到锁前再看一眼磁盘，若对方已刷完也直接复用
      if (!skipReuse && primaryCredFile) {
        const after = readCredentialSnapshot(primaryCredFile, snapOpts);
        const state = readJsonSafe(paths.stateFile, fsModule);
        const check = isDiskCredentialFresh({ before: beforePrimary, after, state, now: now(), freshWindowMs, waited, owner, startedAt });
        if (check.fresh) {
          return { ran: false, reused: true, reason: check.reason, cred: after, state, lockFile: paths.lockFile, waited };
        }
      }
      return { ran: false, reused: false, timedOut: true, holder: res.holder || null, lockFile: paths.lockFile, waited };
    }
    waited = true;
    const delay = Math.max(1, Math.min(deadline - now(), pollMs + randomJitter(0, jitterMaxMs, random)));
    await sleep(delay);
  }

  const renewEvery = Math.max(500, Math.floor(ttlMs / 3));
  const heartbeat = setInterval(() => { try { handle.renew(); } catch { /* ignore */ } }, renewEvery);
  heartbeat.unref?.();

  try {
    const state = readJsonSafe(paths.stateFile, fsModule);
    if (!skipReuse) {
      // 锁内重读主凭据：若另一进程刚刷出新凭据，直接复用不再发 refresh
      if (primaryCredFile) {
        const afterPrimary = readCredentialSnapshot(primaryCredFile, snapOpts);
        const check = isDiskCredentialFresh({ before: beforePrimary, after: afterPrimary, state, now: now(), freshWindowMs, waited, owner, startedAt });
        if (check.fresh) {
          return { ran: false, reused: true, reason: check.reason, cred: afterPrimary, state, lockFile: paths.lockFile, waited };
        }
        for (let i = 0; i < peerCredFiles.length; i += 1) {
          const peerSnap = readCredentialSnapshot(peerCredFiles[i], snapOpts);
          const peerCheck = isPeerCredentialAdoptable({
            primary: afterPrimary,
            peer: peerSnap,
            beforePeer: beforePeers[i],
            state,
            now: now(),
            freshWindowMs,
          });
          if (peerCheck.adoptable && typeof onPeerFresh === 'function') {
            const adoptRes = await onPeerFresh(peerSnap, { reason: peerCheck.reason, primary: afterPrimary });
            if (adoptRes?.adopted) {
              const adoptedSnap = readCredentialSnapshot(primaryCredFile, snapOpts);
              if (adoptedSnap.valid) {
                atomicWriteJson(paths.stateFile, {
                  refreshedAt: now(),
                  credHash: adoptedSnap.hash,
                  mtimeMs: adoptedSnap.mtimeMs,
                  uidHash: adoptedSnap.uid ? sha256Hex(adoptedSnap.uid, 16) : '',
                  pid: process.pid,
                  owner: String(owner || 'assistant'),
                  source: 'adopted-peer',
                }, fsModule);
              }
              return { ran: false, reused: true, reason: 'adopted-peer:' + peerCheck.reason, cred: adoptedSnap, peer: peerSnap, lockFile: paths.lockFile, waited };
            }
          }
        }
      } else if (state && Number.isFinite(state.refreshedAt) && now() - state.refreshedAt >= 0 && now() - state.refreshedAt < freshWindowMs && waited && (state.pid !== process.pid || state.refreshedAt >= startedAt)) {
        // 无凭据文件路径的纯协调模式（例如 mock/无路径单测）：等锁后发现对方刚刷完
        return { ran: false, reused: true, reason: 'recent-peer-refresh-state', state, lockFile: paths.lockFile, waited };
      }
    }

    // 真正执行唯一一次续期（挂上 AsyncLocalStorage 供同调用链重入识别）
    const nextHeld = new Map(inherited || []);
    nextHeld.set(paths.lockFile, handle.id);
    const value = await heldLockContext.run(nextHeld, () => refreshFn({ lockId: handle.id, lockFile: paths.lockFile, beforePrimary, beforePeers, waited }));

    // 续期后检查磁盘凭据并记录共享刷新状态（绝不存明文令牌；仅在命令未明确失败时落盘）
    const okToRecord = typeof shouldRecordState === 'function'
      ? !!shouldRecordState(value)
      : !(value && (value.ok === false || (value.code !== undefined && Number(value.code) !== 0) || value.credRejected || value.refreshRecorded === false));
    let afterSnap = null;
    if (okToRecord) {
      const candidates = [primaryCredFile, ...peerCredFiles].filter(Boolean);
      for (const file of candidates) {
        const s = readCredentialSnapshot(file, snapOpts);
        if (s.exists && s.valid && s.expired !== true) {
          const beforeMatch = file === primaryCredFile ? beforePrimary : beforePeers[peerCredFiles.indexOf(file)];
          if (!beforeMatch?.hash || s.hash !== beforeMatch.hash || s.mtimeMs > beforeMatch.mtimeMs) {
            afterSnap = s;
            break;
          }
        }
      }
      if (afterSnap) {
        atomicWriteJson(paths.stateFile, {
          refreshedAt: now(),
          credHash: afterSnap.hash,
          mtimeMs: afterSnap.mtimeMs,
          uidHash: afterSnap.uid ? sha256Hex(afterSnap.uid, 16) : '',
          pid: process.pid,
          owner: String(owner || 'assistant'),
          source: afterSnap.file === primaryCredFile ? 'primary' : 'peer',
        }, fsModule);
      } else if (!primaryCredFile && !peerCredFiles.length && value) {
        atomicWriteJson(paths.stateFile, {
          refreshedAt: now(),
          credHash: '',
          mtimeMs: 0,
          uidHash: '',
          pid: process.pid,
          owner: String(owner || 'assistant'),
          source: 'virtual',
        }, fsModule);
      }
    }

    return { ran: true, reused: false, value, cred: afterSnap, lockFile: paths.lockFile, waited };
  } finally {
    clearInterval(heartbeat);
    handle.release();
  }
}

module.exports = {
  DEFAULT_LOCK_TTL_MS,
  DEFAULT_WAIT_MS,
  DEFAULT_POLL_MS,
  DEFAULT_FRESH_WINDOW_MS,
  DEFAULT_EXPIRY_SKEW_MS,
  DEFAULT_JITTER_MIN_MS,
  DEFAULT_JITTER_MAX_MS,
  DEFAULT_CORRUPT_GRACE_MS,
  resolveLockPaths,
  readCredentialSnapshot,
  isDiskCredentialFresh,
  isPeerCredentialAdoptable,
  tryAcquireLock,
  withCredentialRefreshLock,
  recordRefreshedState,
  randomJitter,
  parseTimeMs,
};
