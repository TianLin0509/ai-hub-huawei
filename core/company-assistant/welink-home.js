'use strict';
// 后台 welink-cli 用独立的「家目录」（2026-12-09 用户定，借鉴内源 ScheduleWidget 的做法）：
// welink-cli 把登录凭据放在 %USERPROFILE%\.welink-cli，自动续期时会改写这些文件。
// Hub 助理后台每隔几分钟就查一次，若和用户自己终端里的 welink-cli 共用一份，两边同时续期会撞文件、互相顶掉。
// 做法：助理数据目录下放一份副本 <助理目录>/welink-home/.welink-cli，Hub 跑查询时把 USERPROFILE / HOME 指过去；
// APPDATA、LOCALAPPDATA、SystemRoot 等不动（DPAPI 与系统证书照常按当前 Windows 用户走）。
//   - 副本还没有，或用户那份比上次同步时变了且比副本新（例如刚在终端重新登录）→ 单向同步过来（逐个文件先写临时文件再改名）；
//   - 用户在 Hub 里扫码登录、初始化邮箱（allowSetup）照旧作用在用户那份上，做完立刻同步到副本；退出登录则清掉副本；
//   - Hub 自己不改用户目录；唯一例外是 Hub 自动跑的命令（自动续期、直接试用户那份）把用户那份换成了不能用的，要换回原来那份（见 guardUser）。
// 哪份凭据算好的（2026-12-22）：续期缺签名时 welink-cli 仍会写回一份字段看着正常的凭据，光看字段分不出好坏（健康登录也可能 sign/nonce/timestamp 为空）。
// 所以只认一条：用它跑成过要签名的真实查询（im），才算验证过、才进健康备份；auth status 成功不算。
//   - 副本验证过时，用户那份变了也不自动覆盖；副本真实查询失败，再直接用用户那份试，成功了才换进副本；
//   - 本人扫码登录、换了账号照常立即换；Hub 自动续期失败不同步。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const CredLock = require('./welink-cred-lock');

const CRED_DIR = '.welink-cli';
const CRED_FILE = 'credentials.json';
const BACKUP_DIR = '.hub-welink-backup';
const MARKER = '.hub-welink-sync.json';
const VERIFIED_FILE = 'verified.json'; // 放在备份目录里：{ hash, retried }，退出登录时随备份一起清掉
const MANUAL_MARKER = '.hub-welink-manual.json';
const MANUAL_TTL_MS = 15 * 60000, DIRECT_RETRY_MS = 30 * 60000;
const TOUCH_ARGS = ['im', 'query-recent-conversation', '--count', '1'];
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
function resetForTest() { configured = ''; disabled = null; lastDirectTry = { key: '', until: 0 }; pendingUser = null; warnedOptionalKeys.clear(); delete process.env.CLAUDE_HUB_WELINK_HOME; }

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
      sleepSync(30 + Math.floor(Math.random() * 40));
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

const hashOf = buf => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
function credHash(baseDir) { try { return hashOf(fs.readFileSync(credPathOf(baseDir))); } catch { return ''; } }
const credUid = baseDir => credUidOf(credPathOf(baseDir));
function credUidOfText(buf) { try { const o = JSON.parse(String(buf).replace(/^\uFEFF/, '')); return String(o.uid || o.w3Account || '').trim(); } catch { return ''; } }
function credUidOf(file) { try { return credUidOfText(fs.readFileSync(file, 'utf8')); } catch { return ''; } }
function writeAtomic(dst, data) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = dst + `.hubtmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  try { fs.writeFileSync(tmp, data, { mode: 0o600 }); renameRetry(tmp, dst); }
  finally { try { fs.rmSync(tmp, { force: true }); } catch { /* 已改名 */ } }
}
// 验证记录：哪一份凭据跑成过真实查询。备份内容和记录对不上（旧版留下的备份）就不算验证过。
const verifiedPathOf = iso => path.join(iso, BACKUP_DIR, VERIFIED_FILE);
function verifiedRecord(iso) {
  try {
    const rec = JSON.parse(fs.readFileSync(verifiedPathOf(iso), 'utf8'));
    return rec?.hash && hashOf(fs.readFileSync(backupPathOf(iso))) === rec.hash ? rec : null;
  } catch { return null; }
}
function copyVerified(iso) { const rec = verifiedRecord(iso); return !!rec && rec.hash === credHash(iso); }

// 只在真实查询刚成功之后调用：把副本当前这份记成验证过，并留作备份。
function saveGoodBackupUnlocked(iso) {
  const src = credPathOf(iso);
  if (!inspectCredentials(src).ok) return false;
  const dst = backupPathOf(iso);
  try {
    const buf = fs.readFileSync(src), hash = hashOf(buf), rec = verifiedRecord(iso);
    if (rec?.hash === hash && !rec.retried) return true;
    if (rec?.hash !== hash) writeAtomic(dst, buf);
    writeAtomic(verifiedPathOf(iso), JSON.stringify({ hash, at: Date.now(), retried: false }));
    return true;
  } catch { return false; }
}
function saveGoodBackup(iso) {
  assertIso(iso);
  const res = withSyncLock(iso, () => saveGoodBackupUnlocked(iso), { waitMs: 500 });
  return res === true;
}
// 只放回验证过、且还是同一个账号的备份：换过账号后绝不能让旧账号回来。同一份备份只放回一次，直到它再次验证成功。
function restoreGoodBackup(iso, { home = globalHome() } = {}) {
  assertIso(iso);
  const rec = verifiedRecord(iso);
  if (!rec || rec.retried) return { restored: false, reason: rec ? 'already-tried' : 'no-valid-backup' };
  const owner = credUidOf(backupPathOf(iso)), others = [credUid(iso), credUid(home)].filter(Boolean);
  if (!owner || others.some(x => x !== owner)) return { restored: false, reason: 'other-account' };
  if (fs.existsSync(path.join(iso, LOGOUT_MARKER))) return { restored: false, reason: 'logged-out' };
  const res = withSyncLock(iso, () => {
    if (fs.existsSync(path.join(iso, LOGOUT_MARKER))) return { restored: false, reason: 'logged-out' };
    const bak = backupPathOf(iso);
    if (!inspectCredentials(bak).ok) return { restored: false, reason: 'no-valid-backup' };
    writeAtomic(verifiedPathOf(iso), JSON.stringify({ ...rec, retried: true })); // 先记下「试过」，记不下就不放回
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

// 邮箱初始化的结果不是登录凭据，副本不换凭据时也要跟上。
function syncMailConfig(src, dst) {
  try {
    const buf = fs.readFileSync(path.join(src, 'autodiscover.json')), target = path.join(dst, 'autodiscover.json');
    try { if (fs.readFileSync(target).equals(buf)) return; } catch { /* 副本里还没有 */ }
    writeAtomic(target, buf);
  } catch { /* 用户那份没有，或这次没写成：下次再同步 */ }
}

// 本人要扫码登录（Hub 里或命令行窗口）：记下登录前用户那份的样子。之后 15 分钟内它变了，就是本人登录的结果，立即换进副本。
function noteManualLogin({ iso = homeDir(), home = globalHome(), env = process.env } = {}) {
  if (!iso || offLimits(home, env)) return; // 隔离 Hub 连真实登录的指纹也不读
  try { assertIso(iso); writeAtomic(path.join(iso, MANUAL_MARKER), JSON.stringify({ at: Date.now(), before: credHash(home) })); }
  catch (e) { console.warn('[welink-home] 没记下本人登录：', e.message); }
}
function manualLoginLanded(iso, home) {
  let mark;
  try { mark = JSON.parse(fs.readFileSync(path.join(iso, MANUAL_MARKER), 'utf8')); } catch { return false; }
  const age = Date.now() - mark.at;
  if (!(age >= 0 && age < MANUAL_TTL_MS)) { clearManualMark(iso); return false; }
  const now = credHash(home);
  return !!now && now !== mark.before && !(mark.nextAt > Date.now()) && inspectCredentials(credPathOf(home)).ok;
}
// 本人登录后用户那份变了：扫码失败也可能写坏它，所以先直接用它跑一条真实查询，成功才换进副本。
// 没试出结果（断网、限流）一分钟后再试；明确不能用就算了，等下次登录。
async function adoptManualLogin(iso, home, touch) {
  if (!manualLoginLanded(iso, home)) return;
  let result = null;
  try { result = await touch(); } catch { /* 超时：一分钟后再试 */ }
  if (signedQueryOk(result)) {
    try { if (syncFromGlobal({ iso, home, force: true }).synced) { saveGoodBackup(iso); clearManualMark(iso); } } catch (e) { console.warn('[welink-home] 同步副本失败：', e.message); }
  } else if (result && loginFailed(TOUCH_ARGS, result)) clearManualMark(iso);
  else try { const file = path.join(iso, MANUAL_MARKER); writeAtomic(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), nextAt: Date.now() + 60000 })); } catch { /* 标记已被清掉 */ }
}
function clearManualMark(iso) { try { fs.rmSync(path.join(iso, MANUAL_MARKER), { force: true }); } catch { /* 到时自然作废 */ } }

// 单向同步：用户那份 → 副本。force：本人刚登录，或这份刚跑成了真实查询，无条件覆盖（但仍校验全局凭据完整性，坏凭据绝不覆盖健康副本）。返回 { synced, reason }。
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
    // 副本这份跑成过真实查询，用户那份变了但还没验证：不覆盖（换了账号除外）。副本哪天真不能用了，runIsolated 会拿用户那份试。
    const uidOf = [credUid(home), credUid(iso)], sameUser = !uidOf[0] || !uidOf[1] || uidOf[0] === uidOf[1];
    if (!force && sameUser && copyVerified(iso) && credHash(home) !== credHash(iso)) {
      syncMailConfig(src, dst);
      return { synced: false, reason: 'verified-copy-kept' };
    }
    if (!sameUser) removeRetry(path.join(iso, BACKUP_DIR), true); // 换了账号：旧账号的备份作废
    const need = force || !sameUser || !d.count || (dstBroken && srcCred.ok) || (s.key !== marker.key && s.maxMtime >= d.maxMtime);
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
    if (srcCred.ok) {
      try { fs.rmSync(path.join(iso, LOGOUT_MARKER), { force: true }); } catch { /* 下次登录清 */ }
    }
    return { synced: true, reason: force ? 'forced' : dstBroken ? 'healed-from-global' : d.count ? 'global-newer' : 'first' };
  }, { waitMs });
  return lockedRes?.locked ? { synced: false, reason: 'sync-busy' } : lockedRes;
}

// 副本认证失败时，要不要直接用用户那份试一次：同一份 30 分钟内只试一次（没登录时不每轮多跑）。
let lastDirectTry = { key: '', until: 0 };
function directTryDue(home = globalHome()) {
  const files = listFiles(path.join(home, CRED_DIR));
  if (!files.length) return false;
  const cred = inspectCredentials(credPathOf(home));
  if (cred.exists && !cred.ok) return false;
  const key = signature(files).key;
  if (key === lastDirectTry.key && Date.now() < lastDirectTry.until) return false;
  lastDirectTry = { key, until: Date.now() + DIRECT_RETRY_MS };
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
    for (const [rel, rec] of [[BACKUP_DIR, true], [CRED_DIR, true], [MARKER, false], [MANUAL_MARKER, false]]) {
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

// 返回跨进程凭据续期锁的目标凭据路径与锁配置（与 AuthKeeper / 多进程共用同一把锁）。
function credLockTarget({ iso = homeDir(), home = globalHome(), env = process.env } = {}) {
  if (offLimits(home, env)) {
    const own = guardEnv(env).USERPROFILE;
    return { isolatedOnly: true, iso: own, home: own, primaryCredFile: credPathOf(own), peerCredFiles: [], env, realHome: realUserHome(), inspect: inspectCredentials };
  }
  const activeIso = iso || '';
  const primaryCredFile = activeIso ? credPathOf(activeIso) : credPathOf(home);
  const peerCredFiles = activeIso && home && !samePath(activeIso, home) ? [credPathOf(home)] : [];
  return { isolatedOnly: false, iso: activeIso, home, primaryCredFile, peerCredFiles, env, realHome: realUserHome(), inspect: inspectCredentials };
}

// welink.run 用：决定这条命令在哪个家目录跑，跑完要做什么。
// 返回 { env, isolated, after(result) }。setup 命令（登录、退出、初始化邮箱）照旧在用户那份上跑。
// 退出登录始终按已配置的隔离目录清副本与备份，不受 disable() 影响；清理失败向调用方抛出，绝不吞错假报成功（P1-1/P1-4）。
function prepare(list, { env = process.env, allowSetup = false, automatic = false, iso = undefined } = {}) {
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
    const manualLogin = !automatic && list[0] === 'auth' && list[1] === 'login';
    if (manualLogin) noteManualLogin({ iso: targetIso, home });
    return { env, isolated: false, iso: targetIso, home, after: result => {
      if (logout) { clear(targetIso); return; }
      // 登录没成功（退出码非 0）不同步：续期失败时用户那份可能已被写坏。本人登录若其实成了，下一条命令会按登录标记换进来。
      if (list[0] === 'auth' && (Number(result?.code) !== 0 || result?.credRejected)) return;
      if (result?.credReused) return; // 已在 runHere 强同步，不再被非强制 syncFromGlobal 的 verified-copy-kept 短路
      try { if (syncFromGlobal({ iso: targetIso, home, force: manualLogin }).synced && manualLogin) clearManualMark(targetIso); } catch (e) { console.warn('[welink-home] 同步副本失败：', e.message); }
    } };
  }
  try {
    // 若上次退出登录因文件占用留下墓碑：先补清残留目录，且在用户重新登录（syncFromGlobal 拿到新凭据）前绝不复用旧副本或恢复备份。
    if (fs.existsSync(path.join(targetIso, LOGOUT_MARKER))) {
      try { clear(targetIso, { waitMs: 200 }); } catch { return { env, isolated: false, after: () => {} }; }
    }
    syncFromGlobal({ iso: targetIso, home });
    if (!inspectCredentials(credPathOf(targetIso)).ok) restoreGoodBackup(targetIso, { home });
    if (hasValidCredentials(targetIso)) return { env: envFor(env, targetIso), isolated: true, iso: targetIso, home, after: () => {} };
  } catch (e) { console.warn('[welink-home] 准备副本失败，这次用用户目录：', e.message); }
  return { env, isolated: false, after: () => {} };
}

// 包一层「起子进程」：welink.js 接线时只需把原 run 改名 spawnRun，再让 run 调这里（不碰扫码登录的流式输出：onData、signal 原样透传）。
// spawnRun(args, options) → Promise<{ code, stdout, stderr }>；authFailed(text) 判断认证失败。options.home 传 '' 关掉隔离。
const SIGN_MISSING = /missing\s+required\s+fields\s*\(\s*sign/i;
// 发消息、撤回、拉人不拿来验证，更不能重放。判断和请求队列共用一套。
const isSignedQuery = args => require('./welink-gate').isSignedQuery(args);
const signedQueryOk = result => require('./welink-gate').signedQueryOk(result);
// 这次失败是不是登录的问题。auth status 退出码是 0，要看它写的状态；「下条命令自动续」不算失效。
function loginFailed(args, result, authFailed = require('./welink').authFailed) {
  const text = String(result?.stdout || '') + '\n' + String(result?.stderr || '');
  if (args[0] === 'im') return !signedQueryOk(result) && (authFailed(text) || SIGN_MISSING.test(text));
  if (args[0] === 'auth' && args[1] === 'status') { const st = require('./welink').loginState(text); return authFailed(text) || (!st.ok && st.reason === 'expired'); }
  return authFailed(text);
}
// Hub 自动跑、又落在用户目录上的命令：welink-cli 续期取不到签名时也会把凭据写回去（12-22 11:50、17:50 两次掉线都是这样连用户那份一起坏）。
// 命令改写了用户那份，就用它跑一次真实查询：能用才留；明确不能用就换回原来那份再验一次。原来那份也不能用时才留新的（它可能带着刚换发的长期令牌）。
// 期间文件又被别人改过（本人在终端登录、别的程序续期）或换了账号，一律不动。本人扫码、退出、初始化不走这里。
// 验证碰上限流、断网：不原地等（这里占着请求队列和跨进程锁，会挡住正常查询），记下来，过了冷却由下一条命令顺带再验。
const RECHECK_MS = 31000, RECHECK_MAX = 10;
let pendingUser = null; // { home, before, mtime, hash, until, tries }：只在内存里
async function guardUser(home, run, probe, own = () => false) {
  const file = credPathOf(home); let before = null, mtime = null;
  try { if (inspectCredentials(file).ok) { mtime = fs.statSync(file).mtime; before = fs.readFileSync(file); } } catch { /* 用户那份还没有 */ }
  let result, error = null;
  try { result = await run(); } catch (e) { error = e; }
  const now = credHash(home);
  if (before && now && now !== hashOf(before)) {
    if (!error && own(result)) pendingUser = null;
    else {
      // 上一次改写还没验出结果又被改写：要换回的仍是最早那份能用的。
      const p = pendingUser; if (p && p.home === home && p.hash === hashOf(before)) { before = p.before; mtime = p.mtime; }
      const verdict = await settleUser({ home, before, mtime, tries: 0 }, probe);
      if (result && verdict) { const [k, why] = verdict.split(':'); result = { ...result, [k]: true, ...(why ? { credReason: why } : {}) }; } // credRestored：换回后验过能用；credRejected：新旧都不能用；credPending：还没验出结果
    }
  }
  if (error) throw error;
  return result;
}
async function settleUser({ home, before, mtime, tries }, probe) {
  const file = credPathOf(home); pendingUser = null;
  const swap = (expect, data, at) => { if (credHash(home) !== expect) return false; writeAtomic(file, data); if (at) fs.utimesSync(file, at, at); return true; };
  // 'ok' 能用；'bad' 明确是登录问题；'unknown' 限流、断网、超时，没试出结果
  let reason = '';
  const check = async () => { try { const r = await probe(); if (SIGN_MISSING.test(`${r?.stdout || ''}\n${r?.stderr || ''}`)) reason = 'sign/nonce/timestamp'; return signedQueryOk(r) ? 'ok' : loginFailed(TOUCH_ARGS, r) ? 'bad' : 'unknown'; } catch { return 'unknown'; } };
  try {
    const was = credUidOfText(before), moved = () => { const owner = credUid(home); return !!(owner && was && owner !== was); };
    if (moved()) return; // 换了账号
    // 验的过程中内容又变了（本人刚在终端登录，或验证这条自己续了期）：前一次的结论不算，对新内容再验。
    let verdict, seen;
    for (let i = 0; i < 3; i += 1) { seen = credHash(home); verdict = inspectCredentials(file).ok ? await check() : 'bad'; if (moved()) return; if (verdict !== 'bad' || credHash(home) === seen) break; }
    if (verdict === 'unknown' && tries < RECHECK_MAX) pendingUser = { home, before, mtime, hash: credHash(home), until: Date.now() + RECHECK_MS, tries: tries + 1 };
    if (verdict !== 'bad') return verdict === 'unknown' ? 'credPending' : undefined;
    const written = fs.readFileSync(file);
    if (hashOf(written) !== seen || !swap(seen, before, mtime)) return;
    const old = await check();
    if (old === 'bad') { swap(hashOf(before), written); return reason ? 'credRejected:' + reason : 'credRejected'; }
    console.warn('[welink-home] 自动续期写出的凭据不能用，已换回用户原来那份');
    return old === 'ok' ? 'credRestored' : 'credPending'; // 换回后没验出结果：不算续期成功
  } catch (e) { console.warn('[welink-home] 核对用户那份凭据失败：', e.message); }
}
// 上次没验出结果的，冷却过了再验一次；文件已被别人改过就不管了。
async function recheckUser(home, probe) {
  const p = pendingUser;
  if (!p || p.home !== home || Date.now() < p.until) return;
  if (credHash(home) !== p.hash) { pendingUser = null; return; }
  await settleUser(p, probe);
}
async function runIsolated(args, options, spawnRun, authFailed) {
  const base = options.env || process.env;
  // 隔离 Hub：只在测试自己的目录里跑一次就返回。下面会用到用户那份的路（换进副本、放回备份、副本失败后直接试、跑完再验用户那份）一条都不走。
  if (offLimits(globalHome(base), base)) {
    const own = prepare(args, { env: base, allowSetup: !!options.allowSetup, automatic: !!options.authAutomatic, iso: options.home });
    await require('./welink-owner-guard').assertOwner(options, { credUid: credUid(own.env.USERPROFILE), readStatus: () => spawnRun(['auth', 'status'], { env: own.env, cli: options.cli, timeoutMs: 15000 }) });
    const result = await spawnRun(args, { ...options, env: own.env });
    own.after(result);
    return result;
  }
  const result = await runHere(args, options, spawnRun, authFailed);
  // 上次没验出结果的用户那份：排在本条查询之后再验，最多 10 秒；断网时本条自己就失败了，不再多等。被挤下线期间不碰用户那份。
  if (!options.noUserTry && isSignedQuery(args) && (signedQueryOk(result) || loginFailed(args, result, authFailed))) {
    const env = options.env || process.env, end = Date.now() + 10000; // 整轮共用 10 秒，用完就留到以后再验
    await recheckUser(globalHome(env), () => { const left = end - Date.now(); return options.signal?.aborted || left < 500 ? Promise.reject(new Error('已取消或时间用完')) : spawnRun(TOUCH_ARGS, { ...options, onData: null, timeoutMs: left, env }); });
  }
  return result;
}
async function runHere(args, options, spawnRun, authFailed) {
  const env = options.env || process.env;
  // 本人点了扫码、Hub 要关：不再验（按没试出结果处理，之后再验），正在验的跟着停。
  const probeUser = () => options.signal?.aborted ? Promise.reject(new Error('已取消')) : spawnRun(TOUCH_ARGS, { ...options, onData: null, timeoutMs: 30000, env });
  const guard = (run, own) => guardUser(globalHome(env), run, probeUser, own), byUser = options.allowSetup && !options.authAutomatic;
  if (byUser) pendingUser = null;
  // 换回后验过能用的，也算这份凭据能用（本人刚在终端登录的，登录标记不能因此清掉）。
  const touchDirect = async () => { const r = await guard(probeUser, signedQueryOk); return r?.credRestored ? { code: 0, stdout: '{"code":"0"}', stderr: '' } : r; };
  if (!options.allowSetup && options.home !== '') {
    const target = options.home !== undefined ? options.home : homeDir(env);
    if (target) await adoptManualLogin(target, globalHome(env), touchDirect);
  }
  const plan = prepare(args, { env, allowSetup: !!options.allowSetup, automatic: !!options.authAutomatic, iso: options.home });
  const { iso, home } = plan, signed = isSignedQuery(args), isStatus = args[0] === 'auth' && args[1] === 'status';
  const failed = r => loginFailed(args, r, authFailed);
  const verify = r => { if (signedQueryOk(r)) { try { saveGoodBackup(iso); } catch { /* 备份失败不影响正常查询 */ } } };
  const usedHash = plan.isolated ? credHash(iso) : '', sameAsUser = !!usedHash && usedHash === credHash(home), wasVerified = plan.isolated && copyVerified(iso);
  // 被挤下线、副本又用不了：用户那份令牌还有效才在用户目录查（不会触发续期），否则直接按缺签名返回，不碰它。
  if (options.noUserTry && !plan.isolated && !byUser && !isStatus && !args.includes('--help') && args[0] !== '--version') {
    let st = null; try { const r = await spawnRun(['auth', 'status'], { ...options, onData: null, timeoutMs: 15000, env }); if (Number(r?.code) === 0) st = require('./welink').loginState(`${r?.stdout || ''}\n${r?.stderr || ''}`); } catch { /* 按不能用处理 */ }
    if (!st?.ok || args[0] === 'im' && !signed) return { code: 1, stdout: '', stderr: 'Error: Response missing required fields (sign/nonce/timestamp).' };
  }
  // 写命令的统一把关：凭据同步之后、起命令之前核对，掉线期间在命令行换了账号也拦得住（welink-owner-guard.js）。
  await require('./welink-owner-guard').assertOwner(options, { credUid: credUid(plan.isolated ? iso : globalHome(env)), readStatus: () => spawnRun(['auth', 'status'], { env: plan.env, cli: options.cli, timeoutMs: 15000 }) });
  const spawnMain = () => spawnRun(args, { ...options, env: plan.env });
  const execMain = () => (plan.isolated || byUser ? spawnMain() : guard(spawnMain, r => signed && signedQueryOk(r)));

  // 跨进程原子续期锁（2027-01-02）：
  // 仅在可能触发令牌刷新的场景（自动 auth login 或目标凭据已临期/过期）加锁；正常未过期查询与显式 credLock:false 探针走零开销快路径。
  // 手动扫码登录（isManualLogin）可能挂等 1–5 分钟，已有 manualActive/blackboard.authBusy 保护，不长期占用 CredLock
  // 以防阻塞扫码期间 runDuringLogin 探针（P1-3）；扫码成功后补记共享刷新状态供并发同行复用。
  const lockDisabled = options.credLock === false;
  const isLoginCmd = !!options.allowSetup && args[0] === 'auth' && args[1] === 'login';
  const isAutoLogin = isLoginCmd && !!options.authAutomatic;
  const isManualLogin = isLoginCmd && !options.authAutomatic;
  const activeDir = plan.isolated ? iso : globalHome(env);
  const primaryCredFile = activeDir ? credPathOf(activeDir) : '';
  const preSnap = (!lockDisabled && !options.allowSetup && !isStatus && args[0] !== '--version' && !args.includes('--help') && primaryCredFile)
    ? CredLock.readCredentialSnapshot(primaryCredFile, { inspect: inspectCredentials, ...(options.credLock?.now ? { now: options.credLock.now } : {}) })
    : null;
  const needsRefreshLock = !lockDisabled && (isAutoLogin || !!(preSnap && preSnap.exists && preSnap.expired === true));

  let result;
  if (!needsRefreshLock) {
    result = await execMain();
    if (isManualLogin && !lockDisabled && Number(result?.code) === 0 && !result?.credRejected && !failed(result)) {
      const peerHome = globalHome(env);
      const manualCredFile = peerHome ? credPathOf(peerHome) : primaryCredFile;
      if (manualCredFile) {
        CredLock.recordRefreshedState({
          home: peerHome,
          iso: iso || configuredDir(env),
          env,
          realHome: realUserHome(),
          owner: options.caller || 'manual',
          inspect: inspectCredentials,
          ...(options.credLock && typeof options.credLock === 'object' ? options.credLock : {}),
        }, manualCredFile);
      }
    }
  } else {
    const peerHome = globalHome(env);
    const peerCredFiles = plan.isolated && peerHome && iso && !samePath(iso, peerHome) ? [credPathOf(peerHome)] : [];
    const lockOpts = {
      home: peerHome,
      iso: iso || configuredDir(env),
      env,
      realHome: realUserHome(),
      primaryCredFile,
      peerCredFiles,
      owner: options.caller || 'assistant',
      op: args.slice(0, 2).join(' '),
      inspect: inspectCredentials,
      signal: options.signal,
      skipReuse: false,
      ...(options.credLock && typeof options.credLock === 'object' ? options.credLock : {}),
      onPeerFresh: plan.isolated && iso && peerHome ? async () => {
        try {
          const synced = syncFromGlobal({ iso, home: peerHome, force: true, env });
          return { adopted: !!synced.synced };
        } catch { return { adopted: false }; }
      } : null,
      // 未验出结果（credPending）或已回滚旧凭据（credRestored）不写共享刷新态，防误导同行复用坏凭据（P1-4）。
      shouldRecordState: r => !!(r && Number(r.code) === 0 && !r.credRejected && !r.credRestored && !r.credPending && !failed(r)),
    };
    const lockRes = await CredLock.withCredentialRefreshLock(lockOpts, execMain);
    if (lockRes.ran) {
      result = lockRes.value;
    } else if (lockRes.reused) {
      if (isAutoLogin) {
        const targetIso = iso || (options.home !== undefined ? options.home : homeDir(env));
        if (targetIso && peerHome && !samePath(targetIso, peerHome)) {
          try { syncFromGlobal({ iso: targetIso, home: peerHome, force: true, env }); } catch { /* 下次再同步 */ }
        }
        result = { code: 0, stdout: 'Token refreshed by peer process\n', stderr: '', credReused: true };
      } else {
        // 另一进程已刷出最新未过期凭据并落盘（或已同步到副本），直接用新凭据执行查询，不发重复 refresh
        result = await execMain();
      }
    } else if (isAutoLogin) {
      result = { code: 1, stdout: '', stderr: 'WeLink 凭据续期锁被占用，已跳过重复续期', credLockBusy: true };
    } else {
      result = await execMain();
    }
  }
  plan.after(result);
  if (!plan.isolated) return result;
  if (!failed(result)) { if (signed) verify(result); return result; }
  // 发消息、发图片文件、撤回、拉人：可能已经生效，不论退出码都不重放。
  if (args[0] === 'im' && !signed || options.sendGroup || options.sendUser || options.sendMedia || options.recall || options.addMember) return result;

  // 一、副本已不是验证过的那份（多半是续期写坏了）：放回备份重试一次；同一份备份只试一次，没成就换回原来那份（它可能带着刚换发的长期令牌）。
  if (signed) {
    const recovered = await tryBackup(iso, home, () => spawnRun(args, { ...options, env: envFor(env, iso) }));
    if (recovered && signedQueryOk(recovered)) { verify(recovered); return recovered; }
    if (recovered && !failed(recovered)) return recovered;
  }
  // 二、直接用用户那份试，成功了才换进副本。副本验证过时，只有真实查询失败或登录状态失效才走到这里。
  if (wasVerified && !signed && !isStatus) return result;
  // 缺签名、而用户那份和刚失败的副本（或刚试过的备份）是同一份、副本又验证过：再试结果一样，还可能触发续期改写它。
  const noSign = SIGN_MISSING.test(`${result?.stdout || ''}\n${result?.stderr || ''}`), userHash = credHash(home);
  // 被挤下线期间不碰用户那份。例外：副本自己已失效（报的不是缺签名），只靠副本永远等不到恢复；用真实查询低频看一眼用户那份（同一份 30 分钟一次，令牌有效才查）。
  if (options.noUserTry && (noSign || !signed)) return result;
  if (noSign && userHash && (wasVerified && sameAsUser || userHash === verifiedRecord(iso)?.hash)) return result;
  if (!directTryDue(home)) return result;
  // 缺签名多半是账号在别的电脑登着：用户那份令牌还有效才试；已过期的一试就会触发续期、把用户那份改写掉。
  if (noSign || options.noUserTry) {
    let st = null; try { const r = await spawnRun(['auth', 'status'], { ...options, onData: null, timeoutMs: 15000, env }); if (Number(r?.code) === 0) st = require('./welink').loginState(`${r?.stdout || ''}\n${r?.stderr || ''}`); } catch { /* 查不到就不试 */ }
    if (!st?.ok) return result;
  }
  const direct = await guard(() => spawnRun(args, { ...options, env }), r => signed && signedQueryOk(r));
  if (failed(direct)) {
    if (!direct.credRestored) return result;
    // 用户那份换回后验过能用：副本跟着换成它，只读查询再跑一次；别的命令下次自然用上。
    try { if (syncFromGlobal({ iso, home, force: true }).synced) saveGoodBackup(iso); } catch (e) { console.warn('[welink-home] 同步副本失败：', e.message); return result; }
    return signed ? spawnRun(args, { ...options, env: envFor(env, iso) }) : result;
  }
  if (Number(direct?.code) !== 0) { lastDirectTry.until = Date.now() + 5 * 60000; return direct; } // 离线、限流：没试出结果，过 5 分钟再试
  // 换副本、关隔离都要真实查询成功才算数；登录状态、会议等命令成功不算，再跑一条最轻的真实查询。
  let proof = direct;
  if (!signed) { try { proof = await touchDirect(); } catch { proof = null; } }
  if (!signedQueryOk(proof)) {
    // 明确是登录问题：这份 30 分钟内不再试；断网、限流没试出结果：过 5 分钟再试。
    const rejected = !!proof && loginFailed(TOUCH_ARGS, proof, authFailed);
    if (!rejected) lastDirectTry.until = Date.now() + 5 * 60000;
    // 里面这条查询报的缺签名要带出去，不然登录守护不知道，会去自动登录。
    if (proof && SIGN_MISSING.test(`${proof.stdout || ''}\n${proof.stderr || ''}`)) return { ...result, signMissing: true };
    return wasVerified || rejected ? result : direct; // 真实查询明确不能用：不拿「状态有效」顶上，免得被当成登录好了
  }
  let synced = false;
  try { synced = syncFromGlobal({ iso, home, force: true }).synced; if (synced) saveGoodBackup(iso); } catch (e) { console.warn('[welink-home] 同步副本失败：', e.message); }
  // 同一份凭据，用户目录能用、副本里从没成功过：也可能只是刚才偶发。副本再跑一次，仍失败才认定这台电脑上隔离走不通。
  if (sameAsUser && !wasVerified && synced) {
    let again = null;
    try { again = await spawnRun(args, { ...options, env: envFor(env, iso) }); } catch { /* 没试出结果，不下结论 */ }
    if (again && failed(again)) { try { removeRetry(path.join(iso, BACKUP_DIR), true); } catch { /* 下次验证时覆盖 */ } disable('副本凭据在独立 USERPROFILE 下认证失败，用户目录可用'); }
  }
  return direct;
}
// 放回验证过的备份跑一次；没成功就恢复试之前的内容（期间被别的进程改过则不动）。没有可试的备份返回 null。
async function tryBackup(iso, home, run) {
  const rec = verifiedRecord(iso);
  if (!rec || rec.retried || rec.hash === credHash(iso)) return null;
  let before = null; // 试之前那份字段都不全的就不留了
  try { if (inspectCredentials(credPathOf(iso)).ok) before = fs.readFileSync(credPathOf(iso)); } catch { /* 副本凭据没了 */ }
  try { if (!restoreGoodBackup(iso, { home }).restored) return null; } catch { return null; }
  let out = null;
  try { out = await run(); } catch { /* 超时、被取消：按没成功处理 */ }
  if (!(out && signedQueryOk(out)) && before) {
    const after = credHash(iso);
    // after 为空说明期间退出登录、副本已被清掉：不能再写回去。
    if (after) try { withSyncLock(iso, () => { if (credHash(iso) === after) writeAtomic(credPathOf(iso), before); }); } catch { /* 下次准备副本时再处理 */ }
  }
  return out;
}

module.exports = { offLimits, guardEnv, realUserHome, configure, homeDir, disable, state, resetForTest, globalHome, listFiles, inspectCredentials, saveGoodBackup, restoreGoodBackup, syncFromGlobal, clear, envFor, prepare, runIsolated, hasCredentials, hasValidCredentials, noteManualLogin, copyVerified, credLockTarget, CRED_DIR, HOME_NAME };
