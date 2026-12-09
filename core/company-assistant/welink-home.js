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
const MARKER = '.hub-welink-sync.json';
const HOME_NAME = 'welink-home';
const MAX_FILES = 200, MAX_BYTES = 20 * 1024 * 1024;
let configured = '';
let disabled = null; // 本进程内实测隔离不可用时记下原因，之后照旧用用户那份（不至于整个助理查不了）

// 助理服务告诉这里数据目录；同时写进环境变量，让助理会话里的 welink-ro 包装脚本（子进程）用同一个副本。
function configure({ dir } = {}) {
  configured = dir ? path.join(dir, HOME_NAME) : '';
  if (configured) process.env.CLAUDE_HUB_WELINK_HOME = configured;
  else delete process.env.CLAUDE_HUB_WELINK_HOME;
  return configured;
}
function homeDir(env = process.env) {
  if (disabled) return '';
  if (configured) return configured;
  if (env.CLAUDE_HUB_WELINK_HOME) return env.CLAUDE_HUB_WELINK_HOME;
  return env.CLAUDE_HUB_ASSISTANT_DIR ? path.join(env.CLAUDE_HUB_ASSISTANT_DIR, HOME_NAME) : '';
}
function disable(reason) { disabled = { reason: String(reason || ''), at: Date.now() }; console.warn('[welink-home] 隔离副本不可用，改回用户目录：', disabled.reason); }
function state() { return { dir: configured || process.env.CLAUDE_HUB_WELINK_HOME || '', disabled }; }
function resetForTest() { configured = ''; disabled = null; lastRetryKey = ''; delete process.env.CLAUDE_HUB_WELINK_HOME; }

const globalHome = (env = process.env) => env.USERPROFILE || env.HOME || os.homedir();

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

// 单向同步：用户那份 → 副本。force：Hub 里刚登录/初始化完，无条件覆盖。返回 { synced, reason }。
function syncFromGlobal({ iso, home = globalHome(), force = false } = {}) {
  assertIso(iso);
  const src = path.join(home, CRED_DIR), dst = path.join(iso, CRED_DIR);
  if (path.resolve(src) === path.resolve(dst)) return { synced: false, reason: 'same-dir' };
  const srcFiles = listFiles(src);
  if (!srcFiles.length) return { synced: false, reason: 'no-global' };
  const s = signature(srcFiles), marker = readMarker(iso), d = signature(listFiles(dst));
  const need = force || !d.count || (s.key !== marker.key && s.maxMtime >= d.maxMtime);
  if (!need) return { synced: false, reason: 'up-to-date' };
  fs.mkdirSync(dst, { recursive: true });
  const tag = `.hubtmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  for (const f of srcFiles) {
    const target = path.join(dst, f.rel), tmp = target + tag;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.copyFileSync(path.join(src, f.rel), tmp);
      fs.utimesSync(tmp, new Date(), new Date(f.mtimeMs)); // 修改时间跟用户那份一致，便于之后比较谁新
      renameRetry(tmp, target);
    } finally { try { fs.rmSync(tmp, { force: true }); } catch { /* 已改名 */ } }
  }
  // 用户那份里已经没有的旧文件（例如换号后的旧缓存）从副本删掉，免得新旧混用。
  const keep = new Set(srcFiles.map(f => f.rel));
  for (const f of listFiles(dst)) if (!keep.has(f.rel)) { try { fs.rmSync(path.join(dst, f.rel), { force: true }); } catch { /* 下次再清 */ } }
  const markerTmp = path.join(iso, MARKER + tag);
  fs.writeFileSync(markerTmp, JSON.stringify({ key: s.key, at: Date.now(), files: srcFiles.length }));
  try { renameRetry(markerTmp, path.join(iso, MARKER)); } finally { try { fs.rmSync(markerTmp, { force: true }); } catch { /* 已改名 */ } }
  return { synced: true, reason: force ? 'forced' : d.count ? 'global-newer' : 'first' };
}

// 副本里认证失败时要不要重同步再试：用户那份有凭据，且这一版凭据还没为此重试过（没登录时不每轮多跑三次）。
let lastRetryKey = '';
function shouldRetry(home = globalHome()) {
  const files = listFiles(path.join(home, CRED_DIR));
  if (!files.length) return false;
  const key = signature(files).key;
  if (key === lastRetryKey) return false;
  lastRetryKey = key;
  return true;
}

// 退出登录：只删副本里的凭据和同步记录。
function clear(iso) {
  assertIso(iso);
  fs.rmSync(path.join(iso, CRED_DIR), { recursive: true, force: true });
  fs.rmSync(path.join(iso, MARKER), { force: true });
}

// 给子进程的环境：只换 welink-cli 认的家目录变量，其余（APPDATA、LOCALAPPDATA、SystemRoot、PATH…）原样保留。
function envFor(env, iso) { return { ...env, USERPROFILE: iso, HOME: iso }; }

// welink.run 用：决定这条命令在哪个家目录跑，跑完要做什么。
// 返回 { env, isolated, after(result) }。setup 命令（登录、退出、初始化邮箱）照旧在用户那份上跑。
function prepare(list, { env = process.env, allowSetup = false, iso = homeDir(env) } = {}) {
  if (!iso) return { env, isolated: false, after: () => {} };
  const home = globalHome(env);
  if (allowSetup) {
    const logout = list[0] === 'auth' && list[1] === 'logout';
    return { env, isolated: false, after: () => { try { if (logout) clear(iso); else syncFromGlobal({ iso, home, force: true }); } catch (e) { console.warn('[welink-home] 同步副本失败：', e.message); } } };
  }
  try {
    syncFromGlobal({ iso, home });
    if (hasCredentials(iso)) return { env: envFor(env, iso), isolated: true, iso, home, after: () => {} };
  } catch (e) { console.warn('[welink-home] 准备副本失败，这次用用户目录：', e.message); }
  return { env, isolated: false, after: () => {} };
}

// 包一层「起子进程」：welink.js 接线时只需把原 run 改名 spawnRun，再让 run 调这里（不碰扫码登录的流式输出：onData、signal 原样透传）。
// spawnRun(args, options) → Promise<{ code, stdout, stderr }>；authFailed(text) 判断认证失败。options.home 传 '' 关掉隔离。
async function runIsolated(args, options, spawnRun, authFailed) {
  const env = options.env || process.env;
  const iso = options.home !== undefined ? options.home : homeDir(env);
  const plan = prepare(args, { env, allowSetup: !!options.allowSetup, iso });
  const result = await spawnRun(args, { ...options, env: plan.env });
  plan.after(result);
  const failed = r => authFailed(String(r.stdout || '') + '\n' + String(r.stderr || ''));
  if (!plan.isolated || !failed(result) || !shouldRetry(plan.home)) return result;
  // 副本里的登录失效：先按用户那份强制重同步再试一次；还不行而用户那份能用，说明这台电脑上隔离走不通，本进程改回用户目录。
  try { syncFromGlobal({ iso: plan.iso, home: plan.home, force: true }); } catch { return result; }
  const again = await spawnRun(args, { ...options, env: envFor(env, plan.iso) });
  if (!failed(again)) return again;
  const direct = await spawnRun(args, { ...options, env });
  // 只有用户目录这次确实正常返回（退出码 0）才认定隔离走不通；离线、网络错误不算，免得把隔离永久关掉。
  if (Number(direct?.code) === 0 && !failed(direct)) disable('副本凭据在独立 USERPROFILE 下认证失败，用户目录可用');
  return direct;
}

module.exports = { configure, homeDir, disable, state, resetForTest, globalHome, listFiles, syncFromGlobal, clear, envFor, prepare, runIsolated, hasCredentials, shouldRetry, CRED_DIR, HOME_NAME };
