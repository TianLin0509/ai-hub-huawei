'use strict';
// 后台 welink-cli 用独立的「家目录」（2026-12-09 用户定，借鉴内源 ScheduleWidget 的做法）：
// welink-cli 把登录凭据放在 %USERPROFILE%\.welink-cli，自动续期时会改写这些文件。
// Hub 助理后台每隔几分钟就查一次，若和用户自己终端里的 welink-cli 共用一份，两边同时续期会撞文件、互相顶掉。
// 做法：助理数据目录下放一份副本 <助理目录>/welink-home/.welink-cli，Hub 跑查询时把 USERPROFILE / HOME 指过去；
// APPDATA、LOCALAPPDATA、SystemRoot 等不动（DPAPI 与系统证书照常按当前 Windows 用户走）。
//   - 副本还没有，或用户那份比上次同步时变了且比副本新（例如刚在终端重新登录）→ 单向同步过来（逐个文件先写临时文件再改名）；
//   - 用户在 Hub 里扫码登录、初始化邮箱（allowSetup）照旧作用在用户那份上，做完立刻同步到副本；退出登录则清掉副本；
//   - 只动 welink-home 目录里的东西，用户目录一个字节不写。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const CRED_DIR = '.welink-cli';
const CRED_FILE = 'credentials.json';
const BACKUP_DIR = '.hub-welink-backup';
const MARKER = '.hub-welink-sync.json';
const LOGOUT_MARKER = '.hub-welink-logged-out';
const SYNC_LOCK = '.hub-welink-sync.lock';
const SYNC_LOCK_TTL_MS = 15000;
const HOME_NAME = 'welink-home';
const MAX_FILES = 200, MAX_BYTES = 20 * 1024 * 1024;
const CRED_TOKEN_EXACT = new Set(['userToken', 'refreshToken', 'accessToken', 'token', 'user_token', 'refresh_token', 'access_token']);
const CRED_TOKEN_META_RE = /type|meta|binding|fetched|expires|expiry|ttl|len|length|hash|at$|in$/i;
const CRED_OPTIONAL_DIAG_KEYS = ['userToken', 'refreshToken', 'signature', 'sign', 'nonce', 'timestamp'];
const isTokenValueKey = k => CRED_TOKEN_EXACT.has(k) || (/token$/i.test(k) && !CRED_TOKEN_META_RE.test(k));
let configured = '';
let disabled = null; // 本进程内实测隔离不可用时记下原因，之后照旧用用户那份（不至于整个助理查不了）
let lastBackupRetryKey = '';
const warnedOptionalKeys = new Set();

// 助理服务告诉这里数据目录；同时写进环境变量，让助理会话里的 welink-ro 包装脚本（子进程）用同一个副本。
function configure({ dir } = {}) {
  configured = dir ? path.join(dir, HOME_NAME) : '';
  if (configured) process.env.CLAUDE_HUB_WELINK_HOME = configured;
  else delete process.env.CLAUDE_HUB_WELINK_HOME;
  return configured;
}
function configuredDir(env = process.env) {
  if (configured) return configured;
  if (env.CLAUDE_HUB_WELINK_HOME) return env.CLAUDE_HUB_WELINK_HOME;
  return env.CLAUDE_HUB_ASSISTANT_DIR ? path.join(env.CLAUDE_HUB_ASSISTANT_DIR, HOME_NAME) : '';
}
function homeDir(env = process.env) {
  if (disabled) return '';
  return configuredDir(env);
}
function disable(reason) { disabled = { reason: String(reason || ''), at: Date.now() }; console.warn('[welink-home] 隔离副本不可用，改回用户目录：', disabled.reason); }
function state() { return { dir: configured || process.env.CLAUDE_HUB_WELINK_HOME || '', disabled }; }
function resetForTest() { configured = ''; disabled = null; lastRetryKey = ''; lastBackupRetryKey = ''; warnedOptionalKeys.clear(); delete process.env.CLAUDE_HUB_WELINK_HOME; }

const nonEmptyStr = v => typeof v === 'string' && v.trim().length > 0;
const validTimestamp = v => (typeof v === 'number' && Number.isFinite(v) && v > 0)
  || (typeof v === 'string' && (/^\d{10,16}$/.test(v.trim()) || (v.trim().length >= 8 && Number.isFinite(Date.parse(v.trim())))));
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// 校验 credentials.json（2026-12-20 P0-1，按 #3319 绿区全量 8 版 welink-cli 1.0.12–1.0.20 实测口径只拒明确坏形态）：
// 1) 必须存在、非空、为合法 JSON 对象；
// 2) 必须含非空 uid（或 w3Account），且至少有一个非空真实令牌字段（排除 tokenType/tokenExpiresAt/signTokenBinding 等元数据）；
//    任何已出现的真实令牌字段（如 userToken/refreshToken/accessToken/access_token/token）值若为空则判坏；
// 3) 签名字段兼容两代 schema：
//    - 1.0.20 真机实证：健康登录时 signature + signTokenBinding 非空，而 sign/nonce/timestamp/w3Account 均为空串 ""；
//      因此存在 signature 字段时只校验 signature 非空（拦截黄区 214B signature:"" 坏样本），绝不因 sign/nonce/timestamp 为空误杀 1.0.20 正常登录！
//    - 无 signature 字段但带旧版 sign/nonce/timestamp（12-15 历史 schema）时，校验已出现的旧签名字段非空有效；
// 4) 缺失次要字段时按缺失键集合做进程内去重日志（绝不记路径/值），放行不拦截。
function inspectCredentials(credPath) {
  let raw;
  try { raw = fs.readFileSync(credPath, 'utf8'); } catch (e) {
    return { exists: e.code !== 'ENOENT', ok: false, reason: e.code === 'ENOENT' ? 'missing' : 'read-error' };
  }
  const text = String(raw || '').replace(/^\uFEFF/, '').trim();
  if (!text) return { exists: true, ok: false, reason: 'invalid-json' };
  let obj;
  try { obj = JSON.parse(text); } catch { return { exists: true, ok: false, reason: 'invalid-json' }; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { exists: true, ok: false, reason: 'invalid-json' };

  const bad = [];
  if (!nonEmptyStr(obj.uid) && !nonEmptyStr(obj.w3Account)) bad.push('uid');

  const presentTokenKeys = Object.keys(obj).filter(isTokenValueKey);
  let hasValidToken = false;
  for (const k of presentTokenKeys) {
    if (nonEmptyStr(obj[k])) hasValidToken = true;
    else bad.push(k);
  }
  if (!hasValidToken && !bad.some(isTokenValueKey)) bad.push('token');

  const hasSignatureKey = Object.hasOwn(obj, 'signature');
  if (hasSignatureKey) {
    if (!nonEmptyStr(obj.signature)) bad.push('signature');
  } else if (Object.hasOwn(obj, 'sign') || Object.hasOwn(obj, 'nonce') || Object.hasOwn(obj, 'timestamp')) {
    if (Object.hasOwn(obj, 'sign') && !nonEmptyStr(obj.sign)) bad.push('sign');
    if (Object.hasOwn(obj, 'nonce') && !nonEmptyStr(obj.nonce)) bad.push('nonce');
    if (Object.hasOwn(obj, 'timestamp') && !validTimestamp(obj.timestamp)) bad.push('timestamp');
  }

  if (bad.length) {
    const reason = bad.length === 1 && bad[0] === 'token' && presentTokenKeys.length === 0
      ? 'empty-credentials'
      : 'incomplete-credentials';
    return { exists: true, ok: false, reason, missing: bad };
  }

  // 次要字段缺失只按缺失键集合做进程内去重日志（绝不记任何凭据值、工号或路径），不判坏、不阻断跨版本有效登录。
  const hasRealShape = CRED_OPTIONAL_DIAG_KEYS.some(k => Object.hasOwn(obj, k));
  const missingOptional = hasRealShape ? CRED_OPTIONAL_DIAG_KEYS.filter(k => !Object.hasOwn(obj, k)) : [];
  if (missingOptional.length) {
    const warnKey = missingOptional.join(',');
    if (!warnedOptionalKeys.has(warnKey)) {
      warnedOptionalKeys.add(warnKey);
      console.warn('[welink-home] credentials.json 缺次要字段（仅记录不拦截，兼容不同 welink-cli 版本）：', warnKey);
    }
  }
  return { exists: true, ok: true, reason: 'ok', ...(missingOptional.length ? { missingOptional } : {}) };
}

function credPathOf(baseDir) { return path.join(baseDir, CRED_DIR, CRED_FILE); }
function backupPathOf(iso) { return path.join(iso, BACKUP_DIR, CRED_FILE); }

// 跨进程文件锁（<iso>/.hub-welink-sync.lock）：防止多进程同时同步/备份/回滚 welink-home 踩坏凭据；死进程或超时残锁有限回收，绝不死循环。
function withSyncLock(iso, fn, { waitMs = 2000 } = {}) {
  fs.mkdirSync(iso, { recursive: true });
  const lockFile = path.join(iso, SYNC_LOCK);
  const id = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const deadline = Date.now() + waitMs;
  let acquired = false;
  let reclaimed = 0;
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify({ id, pid: process.pid, at: Date.now(), expiresAt: Date.now() + SYNC_LOCK_TTL_MS })); }
      finally { fs.closeSync(fd); }
      acquired = true;
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') return fn(); // 目录只读等非锁错误，按原路径执行让调用方处理
      let stale = false;
      try {
        const old = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        const expired = !Number.isFinite(old?.expiresAt) || old.expiresAt <= Date.now();
        if (expired || !pidAlive(old?.pid)) stale = true;
      } catch {
        try { if (Date.now() - fs.statSync(lockFile).mtimeMs >= SYNC_LOCK_TTL_MS) stale = true; } catch { stale = true; }
      }
      if (stale && reclaimed < 3) {
        let removed = false;
        try { fs.unlinkSync(lockFile); removed = true; } catch (ue) { removed = ue.code === 'ENOENT'; }
        if (removed) { reclaimed += 1; continue; }
      }
      if (Date.now() >= deadline) return { locked: true };
      sleepSync(50);
    }
  }
  try { return fn(); } finally {
    if (acquired) {
      try {
        const cur = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (cur?.id === id) fs.unlinkSync(lockFile);
      } catch { /* 已被回收或不可读 */ }
    }
  }
}

const globalHome = (env = process.env) => env.USERPROFILE || env.HOME || os.homedir();

// 隔离 Hub（测试实例）不碰这台电脑真实的 WeLink 登录：不复制，也不在用户目录上跑命令（2026-12-22 绿区测试目录里攒了近百份副本）。
// 两条同时成立才算：设了 CLAUDE_HUB_HOME_DIR（只有测试启动器会设，生产里没有任何地方设）；用的又是系统登记的真实用户目录（测试自己造的假用户目录照常）。
// 不能看 CLAUDE_HUB_DATA_DIR：公司正式的自定义数据目录启动脚本（examples/company-hub/start.ps1）会设它，生产 Hub 也会把它传给会话子进程。
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
function realUserHome() { try { return os.userInfo().homedir || os.homedir(); } catch { return os.homedir(); } }
function offLimits(home, env = process.env, real = realUserHome()) {
  return !!(env.CLAUDE_HUB_HOME_DIR && env.CLAUDE_HUB_DATA_DIR) && !!home && samePath(home, real);
}

// 列出凭据目录里的文件（最多 3 层、200 个、20 MB）：相对路径、大小、修改时间。
function listFiles(dir) {
  const out = [];
  let bytes = 0;
  const walk = (sub, depth) => {
    let ents;
    try { ents = fs.readdirSync(path.join(dir, sub), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (out.length >= MAX_FILES) return;
      const rel = path.join(sub, e.name);
      if (e.name.includes('.hubtmp-')) continue;
      if (e.isDirectory()) { if (depth < 3) walk(rel, depth + 1); continue; }
      if (!e.isFile()) continue; // 链接、设备文件不碰
      let st;
      try { st = fs.statSync(path.join(dir, rel)); } catch { continue; }
      bytes += st.size;
      if (bytes > MAX_BYTES) return;
      out.push({ rel, size: st.size, mtimeMs: st.mtimeMs });
    }
  };
  walk('', 0);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}
function signature(files) {
  const key = crypto.createHash('sha256').update(files.map(f => `${f.rel}|${f.size}|${Math.round(f.mtimeMs)}`).join('\n')).digest('hex').slice(0, 32);
  return { key, maxMtime: files.reduce((m, f) => Math.max(m, f.mtimeMs), 0), count: files.length };
}
function readMarker(iso) { try { return JSON.parse(fs.readFileSync(path.join(iso, MARKER), 'utf8')); } catch { return {}; } }
function hasCredentials(iso) { return listFiles(path.join(iso, CRED_DIR)).length > 0; }
function hasValidCredentials(iso) {
  return inspectCredentials(credPathOf(iso)).ok;
}

function saveGoodBackupUnlocked(iso) {
  const src = credPathOf(iso);
  if (!inspectCredentials(src).ok) return false;
  const dst = backupPathOf(iso);
  try {
    const buf = fs.readFileSync(src);
    try { if (fs.readFileSync(dst).equals(buf)) return true; } catch { /* 尚无备份 */ }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const tmp = dst + `.hubtmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    try { fs.writeFileSync(tmp, buf, { mode: 0o600 }); renameRetry(tmp, dst); return true; }
    finally { try { fs.rmSync(tmp, { force: true }); } catch { /* 已改名 */ } }
  } catch { return false; }
}
function saveGoodBackup(iso) {
  assertIso(iso);
  const res = withSyncLock(iso, () => saveGoodBackupUnlocked(iso), { waitMs: 500 });
  return res === true;
}
function restoreGoodBackup(iso) {
  assertIso(iso);
  if (fs.existsSync(path.join(iso, LOGOUT_MARKER))) return { restored: false, reason: 'logged-out' };
  const res = withSyncLock(iso, () => {
    if (fs.existsSync(path.join(iso, LOGOUT_MARKER))) return { restored: false, reason: 'logged-out' };
    const bak = backupPathOf(iso);
    if (!inspectCredentials(bak).ok) return { restored: false, reason: 'no-valid-backup' };
    const dst = credPathOf(iso);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const buf = fs.readFileSync(bak);
    const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
    const tmp = dst + `.hubtmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    try { fs.writeFileSync(tmp, buf, { mode: 0o600 }); renameRetry(tmp, dst); return { restored: true, hash }; }
    finally { try { fs.rmSync(tmp, { force: true }); } catch { /* 已改名 */ } }
  });
  return res && res.restored ? res : { restored: false, reason: res?.locked ? 'locked' : res?.reason || 'failed' };
}

function assertIso(iso) {
  if (!iso || path.basename(path.resolve(iso)) !== HOME_NAME) throw new Error('welink-home 目录不对：' + iso);
}

// Windows 上目标文件正被 welink-cli 读写时改名会报 EPERM/EBUSY：最多再试 3 次、每次隔 50 毫秒；仍失败就抛出，由 prepare 本次改用用户目录、下次再同步。
function renameRetry(from, to) {
  for (let i = 0; ; i += 1) {
    try { fs.renameSync(from, to); return; } catch (e) {
      if (i >= 3 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

// 单向同步：用户那份 → 副本。force：Hub 里刚登录/初始化完，无条件覆盖（但仍校验全局凭据完整性，坏凭据绝不覆盖健康副本）。返回 { synced, reason }。
function syncFromGlobal({ iso, home = globalHome(), force = false, waitMs = 2000, env = process.env } = {}) {
  assertIso(iso);
  if (offLimits(home, env)) return { synced: false, reason: 'isolated-hub' };
  const src = path.join(home, CRED_DIR), dst = path.join(iso, CRED_DIR);
  if (path.resolve(src) === path.resolve(dst)) return { synced: false, reason: 'same-dir' };
  const srcFiles = listFiles(src);
  if (!srcFiles.length) return { synced: false, reason: 'no-global' };
  const lockedRes = withSyncLock(iso, () => {
    const srcCred = inspectCredentials(path.join(src, CRED_FILE));
    const dstCred = inspectCredentials(path.join(dst, CRED_FILE));
    if (srcCred.exists && !srcCred.ok) {
      return { synced: false, reason: 'global-invalid', detail: srcCred.reason, missing: srcCred.missing || [] };
    }
    if (!srcCred.exists && dstCred.ok) {
      return { synced: false, reason: 'global-missing-credentials' };
    }
    const freshSrcFiles = listFiles(src);
    if (!freshSrcFiles.length) return { synced: false, reason: 'no-global' };
    const s = signature(freshSrcFiles), marker = readMarker(iso), d = signature(listFiles(dst));
    const dstBroken = dstCred.exists && !dstCred.ok;
    const need = force || !d.count || (dstBroken && srcCred.ok) || (s.key !== marker.key && s.maxMtime >= d.maxMtime);
    if (!need) return { synced: false, reason: 'up-to-date' };
    fs.mkdirSync(dst, { recursive: true });
    const tag = `.hubtmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    for (const f of freshSrcFiles) {
      const target = path.join(dst, f.rel), tmp = target + tag;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      try {
        fs.copyFileSync(path.join(src, f.rel), tmp);
        // 二次核验已落盘的临时凭据副本，消除检查与复制之间的窗口（P1-1）。
        if (f.rel === CRED_FILE) {
          const checkTmp = inspectCredentials(tmp);
          if (!checkTmp.ok) return { synced: false, reason: 'global-invalid', detail: checkTmp.reason, missing: checkTmp.missing || [] };
        }
        fs.utimesSync(tmp, new Date(), new Date(f.mtimeMs)); // 修改时间跟用户那份一致，便于之后比较谁新
        renameRetry(tmp, target);
      } finally { try { fs.rmSync(tmp, { force: true }); } catch { /* 已改名 */ } }
    }
    // 用户那份里已经没有的旧文件（例如换号后的旧缓存）从副本删掉，免得新旧混用。
    const keep = new Set(freshSrcFiles.map(f => f.rel));
    for (const f of listFiles(dst)) if (!keep.has(f.rel)) { try { fs.rmSync(path.join(dst, f.rel), { force: true }); } catch { /* 下次再清 */ } }
    const markerTmp = path.join(iso, MARKER + tag);
    fs.writeFileSync(markerTmp, JSON.stringify({ key: s.key, at: Date.now(), files: freshSrcFiles.length }));
    try { renameRetry(markerTmp, path.join(iso, MARKER)); } finally { try { fs.rmSync(markerTmp, { force: true }); } catch { /* 已改名 */ } }
    const savedBackup = srcCred.ok && saveGoodBackupUnlocked(iso);
    if (savedBackup) {
      try { fs.rmSync(path.join(iso, LOGOUT_MARKER), { force: true }); } catch { /* 下次登录清 */ }
    }
    return { synced: true, reason: force ? 'forced' : dstBroken ? 'healed-from-global' : d.count ? 'global-newer' : 'first' };
  }, { waitMs });
  return lockedRes?.locked ? { synced: false, reason: 'sync-busy' } : lockedRes;
}

// 副本里认证失败时要不要重同步再试：用户那份有凭据，且这一版凭据还没为此重试过（没登录时不每轮多跑三次）。
let lastRetryKey = '';
function shouldRetry(home = globalHome()) {
  const files = listFiles(path.join(home, CRED_DIR));
  if (!files.length) return false;
  const cred = inspectCredentials(path.join(home, CRED_DIR, CRED_FILE));
  if (cred.exists && !cred.ok) return false;
  const key = signature(files).key;
  if (key === lastRetryKey) return false;
  lastRetryKey = key;
  return true;
}

function removeRetry(target, recursive = false) {
  for (let i = 0; ; i += 1) {
    try { fs.rmSync(target, { recursive, force: true }); return null; }
    catch (e) {
      if (e?.code === 'ENOENT') return null;
      if (i >= 2 || !['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) return e;
      sleepSync(40);
    }
  }
}

// 退出登录：分别尝试清掉健康备份、凭据副本与同步记录。即使同步锁超时也强制清除；任一目录删除失败则写退出墓碑防恢复并抛出失败，绝不假报成功（P1-1/P1-4）。
function clear(iso, { waitMs = 2000 } = {}) {
  assertIso(iso);
  if (!fs.existsSync(iso)) return { cleared: true, forced: false };
  const doRemove = () => {
    const errors = [];
    // 先清健康备份再清凭据副本，每项独立尝试，避免一项 EBUSY 跳过其余项
    for (const [rel, rec] of [[BACKUP_DIR, true], [CRED_DIR, true], [MARKER, false]]) {
      const err = removeRetry(path.join(iso, rel), rec);
      if (err) errors.push({ rel, code: err.code || 'ERR', message: err.message });
    }
    return errors;
  };
  let errors = [];
  const res = withSyncLock(iso, () => { errors = doRemove(); return errors; }, { waitMs });
  if (res?.locked) errors = doRemove();
  const stillCred = fs.existsSync(path.join(iso, CRED_DIR));
  const stillBak = fs.existsSync(path.join(iso, BACKUP_DIR));
  if (stillCred || stillBak || errors.length) {
    try { fs.writeFileSync(path.join(iso, LOGOUT_MARKER), JSON.stringify({ at: Date.now() })); } catch { /* 尽力防恢复 */ }
    const detail = errors.map(e => `${e.rel}(${e.code})`).join(', ') || [stillCred && CRED_DIR, stillBak && BACKUP_DIR].filter(Boolean).join(', ');
    throw Object.assign(new Error(`退出登录未能清除隔离凭据副本或备份：${detail}`), { code: 'WELINK_LOGOUT_CLEANUP_FAILED' });
  }
  try { fs.rmSync(path.join(iso, LOGOUT_MARKER), { force: true }); } catch { /* 忽略 */ }
  return { cleared: true, forced: !!res?.locked };
}

// 给子进程的环境：只换 welink-cli 认的家目录变量，其余（APPDATA、LOCALAPPDATA、SystemRoot、PATH…）原样保留。
function envFor(env, iso) { return { ...env, USERPROFILE: iso, HOME: iso }; }

// 不经 welink.run、自己起 welink-cli 的地方（命令行窗口登录、媒体下载）也用它。平时原样返回。
// 隔离 Hub 用全新的专属目录，不沿用 welink-home：旧测试目录里可能还留着真实登录的副本。
function guardEnv(env = process.env) {
  if (!offLimits(globalHome(env), env)) return env;
  const own = path.join(env.CLAUDE_HUB_DATA_DIR, 'company-assistant', 'isolated', HOME_NAME);
  fs.mkdirSync(own, { recursive: true });
  return envFor(env, own);
}

// welink.run 用：决定这条命令在哪个家目录跑，跑完要做什么。
// 返回 { env, isolated, after(result) }。setup 命令（登录、退出、初始化邮箱）照旧在用户那份上跑。
// 退出登录始终按已配置的隔离目录清副本与备份，不受 disable() 影响；清理失败向调用方抛出，绝不吞错假报成功（P1-1/P1-4）。
function prepare(list, { env = process.env, allowSetup = false, iso = undefined } = {}) {
  const logout = allowSetup && list[0] === 'auth' && list[1] === 'logout';
  const targetIso = iso !== undefined ? iso : (logout ? configuredDir(env) : homeDir(env));
  const home = globalHome(env);
  if (offLimits(home, env)) {
    // 登录、退出、查询都只在测试自己的目录里跑；isolated 记 false，失败时不会回头去用户目录重试。
    const own = guardEnv(env);
    return { env: own, isolated: false, after: () => { if (logout) clear(own.USERPROFILE); } };
  }
  if (!targetIso) return { env, isolated: false, after: () => {} };
  if (allowSetup) {
    return { env, isolated: false, after: () => {
      if (logout) { clear(targetIso); return; }
      try { syncFromGlobal({ iso: targetIso, home, force: true }); } catch (e) { console.warn('[welink-home] 同步副本失败：', e.message); }
    } };
  }
  try {
    // 若上次退出登录因文件占用留下墓碑：先补清残留目录，且在用户重新登录（syncFromGlobal 拿到新凭据）前绝不复用旧副本或恢复备份。
    if (fs.existsSync(path.join(targetIso, LOGOUT_MARKER))) {
      try { clear(targetIso, { waitMs: 200 }); } catch { return { env, isolated: false, after: () => {} }; }
    }
    syncFromGlobal({ iso: targetIso, home });
    if (!inspectCredentials(credPathOf(targetIso)).ok) restoreGoodBackup(targetIso);
    if (hasValidCredentials(targetIso)) return { env: envFor(env, targetIso), isolated: true, iso: targetIso, home, after: () => {} };
  } catch (e) { console.warn('[welink-home] 准备副本失败，这次用用户目录：', e.message); }
  return { env, isolated: false, after: () => {} };
}

// 包一层「起子进程」：welink.js 接线时只需把原 run 改名 spawnRun，再让 run 调这里（不碰扫码登录的流式输出：onData、signal 原样透传）。
// spawnRun(args, options) → Promise<{ code, stdout, stderr }>；authFailed(text) 判断认证失败。options.home 传 '' 关掉隔离。
async function runIsolated(args, options, spawnRun, authFailed) {
  const env = options.env || process.env;
  const iso = options.home !== undefined ? options.home : undefined;
  const plan = prepare(args, { env, allowSetup: !!options.allowSetup, iso });
  const result = await spawnRun(args, { ...options, env: plan.env });
  plan.after(result);
  const failed = r => authFailed(String(r.stdout || '') + '\n' + String(r.stderr || ''));
  if (plan.isolated && Number(result?.code) === 0 && !failed(result)) {
    try { saveGoodBackup(plan.iso); } catch { /* 备份失败不影响正常查询 */ }
    return result;
  }
  if (!plan.isolated || !failed(result)) return result;
  // 副本里续期把凭据写坏：优先尝试用健康备份回滚重试一次，不依赖可能同样已坏的全局副本。
  const isoBroken = !inspectCredentials(credPathOf(plan.iso)).ok;
  if (isoBroken) {
    try {
      const rest = restoreGoodBackup(plan.iso);
      if (rest.restored && rest.hash !== lastBackupRetryKey) {
        lastBackupRetryKey = rest.hash;
        const recovered = await spawnRun(args, { ...options, env: envFor(env, plan.iso) });
        if (!failed(recovered)) {
          if (Number(recovered?.code) === 0) { try { saveGoodBackup(plan.iso); } catch {} }
          return recovered;
        }
      }
    } catch { /* 回滚失败继续后续路径 */ }
  }
  if (!shouldRetry(plan.home)) return result;
  // 副本里的登录失效：先按用户那份强制重同步再试一次；还不行而用户那份有效且能用，说明这台电脑上隔离走不通，本进程改回用户目录。
  let synced = false;
  try { synced = !!syncFromGlobal({ iso: plan.iso, home: plan.home, force: true }).synced; } catch { return result; }
  if (!synced) return result;
  const again = await spawnRun(args, { ...options, env: envFor(env, plan.iso) });
  if (!failed(again)) {
    if (Number(again?.code) === 0) { try { saveGoodBackup(plan.iso); } catch {} }
    return again;
  }
  if (!inspectCredentials(credPathOf(plan.home)).ok) return again;
  const direct = await spawnRun(args, { ...options, env });
  // 只有用户目录这次确实正常返回（退出码 0）才认定隔离走不通；离线、网络错误不算，免得把隔离永久关掉。
  if (Number(direct?.code) === 0 && !failed(direct)) disable('副本凭据在独立 USERPROFILE 下认证失败，用户目录可用');
  return direct;
}

module.exports = { offLimits, guardEnv, realUserHome, configure, homeDir, disable, state, resetForTest, globalHome, listFiles, inspectCredentials, saveGoodBackup, restoreGoodBackup, syncFromGlobal, clear, envFor, prepare, runIsolated, hasCredentials, hasValidCredentials, shouldRetry, CRED_DIR, HOME_NAME };
