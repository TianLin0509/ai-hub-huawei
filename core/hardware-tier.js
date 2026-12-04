'use strict';
// 按电脑配置分档（2026-12-03 卡顿治理第一批）：启动时读一次本机配置，分成轻载 / 标准 / 高配三档，
// 低配机自动用更省的策略（core/low-overhead-policy.js 的七项 + 本文件的档位表），高配机行为与原来逐项相同。
// 只在本机读、只在本机用，不上传、不进心跳；一键反馈的系统快照里带一行档位说明。
//
// 分档（总内存按「标称 GB」算：16 GB 内存条系统里常读出 15.7 GB，四舍五入后再比）：
//   light    轻载：总内存 ≤12 GB 或 逻辑核数 ≤4
//   standard 标准：其余且 总内存 <24 GB 或 核数 <8
//   high     高配：≥24 GB 且 ≥8 核
// 读不到内存或核数 → standard（来源 fallback）；显卡读不到按核显（只影响动画）；系统盘读不到按固态（= 现状）。
// 覆盖顺序：环境变量 AI_HUB_HW_TIER（测试用）> 设置项 perfTier（optional-features.json，auto 表示跟随识别）> 识别结果。
//
// 档位策略只在「低开销模式」开着时生效：模式关着（用户亲手关过、点了恢复原样）一律按原来的行为，
// 高配档开着低开销模式也只是原来的七项（零变化）。

const fs = require('fs');
const path = require('path');

const GB = 1024 ** 3;
const MIN = 60 * 1000;
const TIERS = ['light', 'standard', 'high'];
const TIER_CHOICES = ['auto', ...TIERS];
const TIER_LABEL = { light: '轻载', standard: '标准', high: '高配' };
const CACHE_FILE = 'hardware-tier.json';

// 高配档 = 现状值（逐项对照 main/session-auto-suspend.js、core/low-overhead-policy.js）。
// null 表示「不改，走原逻辑」。
const HIGH_POLICY = Object.freeze({
  tier: 'high',
  autoLowOverhead: false,           // 低开销模式维持用户自选
  keepAlive: null,                  // 保活数沿用设置（默认 2）
  codeagentIdleMs: 30 * MIN,        // = CODEAGENT_IDLE_MS
  idleMs: 5 * 60 * MIN,             // = AUTO_SUSPEND_IDLE_MS
  memoryFloorBytes: null,           // 现状：按整机占用百分比判紧
  memoryRescue: false,              // 现状：紧张时按百分比分档，不按可用内存绝对值自救
  groupMemberIdleMs: null,          // 群聊成员豁免
  animation: 'normal',
  scrollback: null,                 // 走 L5（关 10000 / 开 3000）
  codeFoldLines: 0,                 // 代码块不折叠
  newSessionPreflight: false,
  // 第二批（2026-12-04 非会话后台功能减负）：null / false = 现状。
  quotaRefreshAutoOff: false,       // 自动开省资源模式时不动 CodeAgent 额度自动刷新
  webIdleMs: null,                  // 网页会话闲置 5 小时挂起（web-sessions.js IDLE_MS）
  webBackgroundProbeMs: null,       // 网页会话每 2 秒探测一次（含非前台页）
  avatarIdleMs: null,               // 分身常驻 CodeAgent 会话闲置 45 分钟关闭（avatar/agent-session.js IDLE_MS）
  assistantPrewarmTtlMs: null,      // 助理问完预开下一个 CodeAgent 会话，空闲 5 分钟回收
});
const TABLE = Object.freeze({
  light: Object.freeze({
    tier: 'light', autoLowOverhead: true, keepAlive: 1,
    codeagentIdleMs: 10 * MIN, idleMs: 60 * MIN,
    memoryFloorBytes: 2.5 * GB, memoryRescue: true,
    groupMemberIdleMs: 30 * MIN, animation: 'none', scrollback: 1000, codeFoldLines: 30, newSessionPreflight: true,
    quotaRefreshAutoOff: true, webIdleMs: 30 * MIN, webBackgroundProbeMs: 10 * 1000, avatarIdleMs: 10 * MIN,
    assistantPrewarmTtlMs: 0,         // 轻载：不预开（下一问现起 CodeAgent，多等它启动）
  }),
  standard: Object.freeze({
    tier: 'standard', autoLowOverhead: true, keepAlive: 2,
    codeagentIdleMs: 15 * MIN, idleMs: 2 * 60 * MIN,
    memoryFloorBytes: 3.5 * GB, memoryRescue: true,
    groupMemberIdleMs: 60 * MIN, animation: 'running-only', scrollback: 3000, codeFoldLines: 30, newSessionPreflight: true,
    quotaRefreshAutoOff: true, webIdleMs: 30 * MIN, webBackgroundProbeMs: 10 * 1000, avatarIdleMs: 15 * MIN,
    assistantPrewarmTtlMs: 1 * MIN,   // 标准：预开但空闲 1 分钟就收（连续追问仍快）
  }),
  high: HIGH_POLICY,
});
// 内存紧张自救：降到阈值以下开始收，回到「阈值 + 1.5 GB」以上才停（免得在门槛上来回）。
const RESCUE_HYSTERESIS_BYTES = 1.5 * GB;
// 内存紧张看两样（2026-12-03 Windows 真机实测：提交量 94–95% 时进程私有内存只占 45%，只看可用物理内存会漏判）：
// 可用物理内存，和 Windows 提交量剩余（Commit Charge 上限 − 已提交）。Electron 主进程 process.getSystemMemoryInfo()
// 在 Windows 上 swapTotal = 提交上限、swapFree = 剩余可提交（KB，与 Win32_OperatingSystem 逐项吻合），不起任何进程。
// 两者取小；读不到提交量就只看物理内存。
//
// 页面文件能扩的余量（2026-12-04 急修：同事反馈「提交量剩 6.4 GB（上限 101.7 GB），再开会话可能卡死」误报）：
// 页面文件由系统自动管理（多数公司电脑）时，「提交上限」只是当前值——快满时 Windows 自动扩大页面文件，
// 上限最多到约 3 倍物理内存，受系统盘空间限制。所以只看「当前剩余 / 当前上限」会把正常机器判成紧张，
// 轻载、标准档的内存自救还会因此误休眠会话。
// 可扩余量 = min(物理内存 × 3 − 当前上限, 页面文件所在盘剩余 − 保留 max(10 GB, 该盘 10%))，下限 0；
// 设了最大值时再不超过「物理内存 + 最大值 − 当前上限」（按实时上限算：自定义范围的页面文件运行中扩过、缓存的当前分配
// 已过时也不会算出假余量）。读不到页面文件信息 = 不可扩（保持原判据）。
// 有效提交剩余 = 当前剩余 + 可扩余量；判紧分母 = 当前上限 + 可扩余量。
const DISK_RESERVE_BYTES = 10 * GB, DISK_RESERVE_RATIO = 0.10, MAX_COMMIT_PHYS_RATIO = 3, PAGEFILE_CACHE_MAX_MS = 24 * 60 * 60 * 1000;
let pagefileInfo = null;   // { auto, maxMB: number|null（各页面文件最大值之和；任一为 0 = 系统管理 → null）, allocMB, drives: ['C:', …] }
function setPagefileInfo(info) { pagefileInfo = normalizePagefile(info); }
function getPagefileInfo() { return pagefileInfo ? { ...pagefileInfo } : null; }
function normalizePagefile(info) {
  if (!info || typeof info !== 'object') return null;
  const auto = info.auto === true;
  const settings = Array.isArray(info.settings) ? info.settings : [];
  const anySystemManaged = settings.some(s => Number(s && s.max) === 0);
  const maxMB = auto || anySystemManaged || !settings.length ? null : settings.reduce((n, s) => n + (Number(s && s.max) || 0), 0);
  const allocMB = Number(info.allocMB ?? info.alloc);
  // 页面文件所在的盘（Win32_PageFileSetting / PageFileUsage 的 Name，如 D:\pagefile.sys）；读不到按系统盘。
  const drives = [...new Set([].concat(info.drives || [], settings.map(s => s && s.name))
    .map(n => (/^([A-Za-z]):/.exec(String(n || '')) || [])[1]).filter(Boolean).map(l => l.toUpperCase() + ':'))];
  if (!auto && !settings.length) return { auto: false, maxMB: 0, allocMB: Number.isFinite(allocMB) ? allocMB : 0, drives };   // 没有页面文件：不可扩
  return { auto, maxMB, allocMB: Number.isFinite(allocMB) && allocMB >= 0 ? allocMB : 0, drives };
}
// 盘上能给页面文件扩的空间：剩余 − 保留 max(10 GB, 该盘 10%)；多块盘各自算再相加。
function diskRoom(disk) {
  const one = d => (d && Number(d.totalBytes) > 0 && Number.isFinite(Number(d.freeBytes))
    ? Math.max(0, Number(d.freeBytes) - Math.max(DISK_RESERVE_BYTES, Number(d.totalBytes) * DISK_RESERVE_RATIO)) : null);
  if (Array.isArray(disk)) { const rooms = disk.map(one).filter(r => r != null); return rooms.length ? rooms.reduce((a, b) => a + b, 0) : null; }
  return one(disk);
}
function commitHeadroom({ pagefile, physTotalBytes, commitTotalBytes, disk } = {}) {
  if (!pagefile || !(Number(physTotalBytes) > 0) || !(Number(commitTotalBytes) > 0)) return 0;
  const onDisk = diskRoom(disk);
  if (onDisk == null) return 0;
  let room = Math.min(Number(physTotalBytes) * MAX_COMMIT_PHYS_RATIO - Number(commitTotalBytes), onDisk);
  if (pagefile.maxMB != null) {
    const MB = 1024 * 1024;
    // 审查 P1：缓存的当前分配可能已过时（自定义范围的页面文件运行中扩过），再与按实时上限算的「物理 + 最大值 − 当前上限」取小。
    room = Math.min(room, (pagefile.maxMB - pagefile.allocMB) * MB, Number(physTotalBytes) + pagefile.maxMB * MB - Number(commitTotalBytes));
  }
  return Number.isFinite(room) && room > 0 ? room : 0;
}
function memoryReading({ physFreeBytes, systemInfo, platform = process.platform, physTotalBytes = null, pagefile = null, disk = null } = {}) {
  const phys = Number(physFreeBytes);
  let commitFree = null, commitTotal = null, commitFreeNow = null, commitTotalNow = null, headroom = 0;
  if (platform === 'win32' && systemInfo && Number(systemInfo.swapTotal) > 0 && Number.isFinite(Number(systemInfo.swapFree)) && Number(systemInfo.swapFree) >= 0) {
    commitFreeNow = Number(systemInfo.swapFree) * 1024;
    commitTotalNow = Number(systemInfo.swapTotal) * 1024;
    headroom = commitHeadroom({ pagefile, physTotalBytes, commitTotalBytes: commitTotalNow, disk });
    commitFree = commitFreeNow + headroom;
    commitTotal = commitTotalNow + headroom;
  }
  const effective = commitFree != null && Number.isFinite(phys) ? Math.min(phys, commitFree) : (Number.isFinite(phys) ? phys : commitFree);
  return { physFreeBytes: Number.isFinite(phys) ? phys : null, commitFreeBytes: commitFree, commitTotalBytes: commitTotal,
    commitFreeNowBytes: commitFreeNow, commitTotalNowBytes: commitTotalNow, commitHeadroomBytes: commitFree != null ? headroom : null,
    effectiveFreeBytes: effective, limitedBy: commitFree != null && commitFree < phys ? 'commit' : 'physical' };
}
// 盘剩余：fs.statfsSync，一次系统调用、不起进程，每次读都现取。drive 缺省为系统盘。
function systemDiskSpace({ fsApi = fs, env = process.env, platform = process.platform, drive = null } = {}) {
  if (platform !== 'win32' || typeof fsApi.statfsSync !== 'function') return null;
  try {
    const s = fsApi.statfsSync(((drive || env.SystemDrive || 'C:').replace(/\\?$/, '')) + '\\');
    const block = Number(s.bsize) || 0;
    return { freeBytes: Number(s.bavail) * block, totalBytes: Number(s.blocks) * block };
  } catch { return null; }
}
// 页面文件所在的各块盘（审查 P2-2：不固定看系统盘）。
function pagefileDisks(pagefile, readDisk = systemDiskSpace) {
  const drives = pagefile && pagefile.drives && pagefile.drives.length ? pagefile.drives : [null];
  const list = drives.map(drive => readDisk({ drive })).filter(Boolean);
  return list.length ? list : null;
}
function readMemory({ osApi = require('os'), getSystemMemoryInfo = typeof process.getSystemMemoryInfo === 'function' ? () => process.getSystemMemoryInfo() : null,
  pagefile = pagefileInfo, readDisk = systemDiskSpace } = {}) {
  let info = null;
  try { info = getSystemMemoryInfo ? getSystemMemoryInfo() : null; } catch { info = null; }
  let phys = null, total = null;
  try { phys = Number(osApi.freemem()); } catch { phys = null; }
  try { total = Number(osApi.totalmem()); } catch { total = null; }
  // 页面文件信息没读到（启动前 15 秒、隔离实例、读失败）就不看盘，按不可扩。
  const disk = pagefile ? pagefileDisks(pagefile, readDisk) : null;
  return memoryReading({ physFreeBytes: phys, systemInfo: info, physTotalBytes: total, pagefile, disk });
}

// 新建会话预估占用（没有实测均值时）：CodeAgent 终端、卡片模式（共享后台）、其他。
const ESTIMATE_BYTES = Object.freeze({ codeagentPty: 1.8 * GB, serve: 0.5 * GB, other: 0.6 * GB });

const normalizeTier = v => (TIERS.includes(String(v || '').trim().toLowerCase()) ? String(v).trim().toLowerCase() : null);
const normalizeChoice = v => { const t = String(v || '').trim().toLowerCase(); return TIER_CHOICES.includes(t) ? t : 'auto'; };
// 标称内存：系统读到的总内存常比内存条少（核显、硬件保留占去 0.3–2 GB，24 GB 机可能只读出 22–23.8 GB），
// 先靠到常见容量（读数在它的 85% 以上），靠不上再四舍五入。
const COMMON_GB = [2, 3, 4, 6, 8, 12, 16, 20, 24, 32, 36, 48, 64, 96, 128, 192, 256];
function nominalGB(bytes) {
  const gb = Number(bytes) / GB;
  if (!(gb > 0)) return null;
  const snap = COMMON_GB.find(size => size >= gb && gb >= size * 0.85);
  return snap || Math.round(gb);
}

// 纯函数：按内存与核数分档。
function classify({ totalBytes, cores } = {}) {
  const memGB = nominalGB(totalBytes);
  const n = Math.floor(Number(cores));
  if (!memGB || !(n > 0)) return { tier: 'standard', source: 'fallback' };
  if (memGB <= 12 || n <= 4) return { tier: 'light', source: 'auto' };
  if (memGB < 24 || n < 8) return { tier: 'standard', source: 'auto' };
  return { tier: 'high', source: 'auto' };
}

// 显卡：Electron app.getGPUInfo('basic') 的结果。Intel（0x8086）视为核显；读不到 unknown。
function gpuKindFromInfo(info) {
  const devices = Array.isArray(info?.gpuDevice) ? info.gpuDevice.filter(Boolean) : [];
  if (!devices.length) return 'unknown';
  const dev = devices.find(d => d.active) || devices[0];
  const vendor = Number(dev.vendorId);
  if (!Number.isFinite(vendor) || vendor <= 0) return 'unknown';
  // 0x1414 = 微软基础显示驱动 / 远程桌面虚拟显卡（虚拟机、云桌面常见）：不是独显，按未识别。
  if (vendor === 0x1414) return 'unknown';
  return vendor === 0x8086 ? 'integrated' : 'discrete';
}

function diskKindFromMediaType(text) {
  const t = String(text || '').trim().toUpperCase();
  if (t === 'SSD' || t === '4') return 'ssd';
  if (t === 'HDD' || t === '3') return 'hdd';
  return 'unknown';
}

// 最终档位：环境变量 > 设置 > 识别。
function resolveTier({ detected, setting, env } = {}) {
  const forced = normalizeTier(env);
  if (forced) return { tier: forced, source: 'env' };
  const choice = normalizeChoice(setting);
  if (choice !== 'auto') return { tier: choice, source: 'manual' };
  const d = detected && normalizeTier(detected.tier) ? detected : { tier: 'standard', source: 'fallback' };
  return { tier: d.tier, source: d.source === 'fallback' || d.source === 'isolated' ? d.source : 'auto' };
}

// 生效策略：只有低开销模式开着、且档位是轻载 / 标准时才用档位表，否则就是现状。
function effectivePolicy(tier, lowOverheadOn) {
  const t = normalizeTier(tier) || 'standard';
  if (lowOverheadOn !== true || t === 'high') return HIGH_POLICY;
  return TABLE[t];
}

// 保活数：用户亲手设过以用户为准；否则按档位（高配 = 原默认 2）。
function effectiveKeepAlive({ tier, userKeepAlive, userSet }) {
  if (userSet && Number(userKeepAlive) > 0) return Number(userKeepAlive);
  const p = TABLE[normalizeTier(tier) || 'standard'];
  return p.keepAlive || (Number(userKeepAlive) > 0 ? Number(userKeepAlive) : 2);
}

// 老用户自动生效：轻载 / 标准档、低开销模式关着、用户从没表过态（升级提示还挂着，或文件里没有这一项）→ 自动打开。
function shouldAutoEnable({ tier, lowOverhead, userSet, hintPending, hasKey }) {
  if (!TABLE[normalizeTier(tier)]?.autoLowOverhead) return false;
  if (lowOverhead === true || userSet === true) return false;
  return hintPending === true || hasKey === false;
}

// 内存紧张自救的开关状态（滞回）：返回这一分钟要不要收。
function rescueActive({ freeBytes, floorBytes, wasActive }) {
  const f = Number(freeBytes), floor = Number(floorBytes);
  if (!(floor > 0) || !Number.isFinite(f)) return false;
  return wasActive ? f < floor + RESCUE_HYSTERESIS_BYTES : f < floor;
}

// 新建会话预估：avgBytes 是实测会话进程树均值（没有就 null）。
function estimateNewSessionBytes({ kind, runMode, avgBytes } = {}) {
  if (Number(avgBytes) > 0) return Number(avgBytes);
  if (runMode === 'serve') return ESTIMATE_BYTES.serve;
  if (String(kind || '').startsWith('codeagent')) return ESTIMATE_BYTES.codeagentPty;
  return ESTIMATE_BYTES.other;
}

// 新建前要不要提示：可用 − 预估 < 阈值。suggest：至少要休眠几个闲着的会话才回到阈值以上。
function preflightAdvice({ freeBytes, estimateBytes, floorBytes, idleCount = 0, perSessionBytes = null }) {
  const free = Number(freeBytes), est = Number(estimateBytes), floor = Number(floorBytes);
  if (!(floor > 0) || !Number.isFinite(free) || !(est > 0)) return { warn: false, suggest: 0 };
  const shortBytes = floor - (free - est);
  if (shortBytes <= 0) return { warn: false, suggest: 0 };
  const per = Number(perSessionBytes) > 0 ? Number(perSessionBytes) : ESTIMATE_BYTES.codeagentPty;
  const suggest = Math.min(Math.max(0, Math.floor(Number(idleCount) || 0)), Math.max(1, Math.ceil(shortBytes / per)));
  return { warn: true, suggest, shortBytes };
}

// 界面显示：「标准（16 GB · 8 核 · 固态 · 核显）」。
function describe(info = {}) {
  const hw = info.hardware || {};
  if (info.source === 'fallback' && !(hw.memGB && hw.cores)) return '未识别配置，按标准档';
  const parts = [];
  if (hw.memGB) parts.push(`${hw.memGB} GB`);
  if (hw.cores) parts.push(`${hw.cores} 核`);
  if (hw.disk === 'ssd') parts.push('固态'); else if (hw.disk === 'hdd') parts.push('机械盘');
  if (hw.gpu === 'integrated') parts.push('核显'); else if (hw.gpu === 'discrete') parts.push('独显');
  return `${TIER_LABEL[info.tier] || '标准'}（${parts.join(' · ')}）`;
}
const SOURCE_LABEL = { auto: '自动', manual: '手动', env: '测试指定', fallback: '未识别', isolated: '测试实例' };

// ── 探测层：可注入 os / app / execFile，便于单测 ──────────────────────
function readCache(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function writeCache(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch { /* 缓存写不了不影响分档 */ }
}

// 系统盘的介质类型：后台 PowerShell 一次，隐藏窗口、5 秒超时。
const DISK_SCRIPT = "$ErrorActionPreference='Stop';$d=$env:SystemDrive.Substring(0,1);$n=(Get-Partition -DriveLetter $d).DiskNumber;"
  + "$m=(Get-PhysicalDisk | Where-Object { $_.DeviceId -eq [string]$n } | Select-Object -First 1).MediaType;[string]$m";
function probeDiskKind({ execFile = require('child_process').execFile, platform = process.platform, timeoutMs = 5000 } = {}) {
  if (platform !== 'win32') return Promise.resolve('unknown');
  return new Promise(resolve => {
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', DISK_SCRIPT],
        { encoding: 'utf8', windowsHide: true, timeout: timeoutMs }, (error, stdout) => resolve(error ? 'unknown' : diskKindFromMediaType(stdout)));
    } catch { resolve('unknown'); }
  });
}

// 页面文件设置：后台 PowerShell 一次，隐藏窗口、8 秒超时。auto = 系统自动管理；settings[].max（MB，0 = 系统管理）；allocMB = 当前分配。
const PAGEFILE_SCRIPT = "$ErrorActionPreference='Stop';$cs=Get-CimInstance Win32_ComputerSystem;"
  + "$s=@(Get-CimInstance Win32_PageFileSetting -ErrorAction SilentlyContinue);$u=@(Get-CimInstance Win32_PageFileUsage -ErrorAction SilentlyContinue);"
  + "$a=0;foreach($x in $u){$a+=[int64]$x.AllocatedBaseSize};"
  + "[pscustomobject]@{auto=[bool]$cs.AutomaticManagedPagefile;settings=@($s|ForEach-Object{[pscustomobject]@{max=[int64]$_.MaximumSize;name=[string]$_.Name}});"
  + "drives=@($u|ForEach-Object{[string]$_.Name});allocMB=$a}|ConvertTo-Json -Compress -Depth 3";
function probePagefile({ execFile = require('child_process').execFile, platform = process.platform, timeoutMs = 8000 } = {}) {
  if (platform !== 'win32') return Promise.resolve(null);
  return new Promise(resolve => {
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', PAGEFILE_SCRIPT],
        { encoding: 'utf8', windowsHide: true, timeout: timeoutMs }, (error, stdout) => {
          if (error) return resolve(null);
          try { const raw = JSON.parse(String(stdout).trim()); resolve({ auto: raw.auto === true, settings: [].concat(raw.settings || []), drives: [].concat(raw.drives || []), allocMB: Number(raw.allocMB) || 0 }); }
          catch { resolve(null); }
        });
    } catch { resolve(null); }
  });
}

function createHardwareTier({
  dataDir, osApi = require('os'), getGPUInfo = null, probeDisk = probeDiskKind, probePagefileInfo = probePagefile,
  getSetting = () => 'auto', env = process.env, isolated = false, logger = console,
} = {}) {
  const cacheFile = dataDir ? path.join(dataDir, CACHE_FILE) : null;
  const cache = (cacheFile && readCache(cacheFile)) || {};
  let totalBytes = null, cores = null;
  try { totalBytes = Number(osApi.totalmem()) || null; } catch { totalBytes = null; }
  try { cores = (osApi.cpus() || []).length || null; } catch { cores = null; }
  const hardware = { memGB: nominalGB(totalBytes), cores, gpu: cache.gpu || 'unknown', disk: cache.disk || 'unknown' };
  const detected = classify({ totalBytes, cores });
  const listeners = new Set();
  // 页面文件设置：上次读到的先用（启动早期就有），本次启动后台再读一次刷新。超过 1 天没读成功过的不用（审查 P2-1）。
  const pagefileFresh = () => cache.pagefile && Number(cache.pagefileAt) > 0 && Date.now() - Number(cache.pagefileAt) < PAGEFILE_CACHE_MAX_MS;
  if (pagefileFresh()) setPagefileInfo(cache.pagefile);

  function info() {
    // 隔离测试实例没指定 AI_HUB_HW_TIER 时识别结果一律按高配（= 现状），测试结果不随跑测试的机器变；设置里手动选的照常生效。
    const base = isolated && !normalizeTier(env.AI_HUB_HW_TIER) ? { tier: 'high', source: 'isolated' } : detected;
    const r = resolveTier({ detected: base, setting: safeSetting(), env: env.AI_HUB_HW_TIER });
    return { ...r, setting: safeSetting(), detected: detected.tier, hardware: { ...hardware }, label: describe({ ...r, hardware }), sourceLabel: SOURCE_LABEL[r.source] || '' };
  }
  function safeSetting() { try { return normalizeChoice(getSetting()); } catch { return 'auto'; } }
  const emit = () => { for (const fn of listeners) { try { fn(info()); } catch { /* 监听方自己的错 */ } } };

  // 显卡、系统盘：后台各读一次，读到就缓存；只影响显示和动画，不阻塞启动。
  async function probe() {
    let changed = false;
    if (typeof getGPUInfo === 'function' && hardware.gpu === 'unknown') {
      try { const g = gpuKindFromInfo(await getGPUInfo()); if (g !== hardware.gpu) { hardware.gpu = g; changed = true; } } catch { /* 记 unknown */ }
    }
    if (hardware.disk === 'unknown' && !cache.diskProbedAt) {
      try { const d = await probe.disk(); if (d !== hardware.disk) { hardware.disk = d; changed = true; } } catch { /* 记 unknown */ }
      cache.diskProbedAt = Date.now();
      changed = true;
    }
    // 页面文件设置每次启动读一次（用户可能改过）；读不到保留上次的。
    // 读成功就覆盖；读失败保留上次（不超过 1 天），更旧的按不可扩。
    let pf = null;
    try { pf = await probe.pagefile(); } catch { pf = null; }
    if (pf) { cache.pagefile = pf; cache.pagefileAt = Date.now(); setPagefileInfo(pf); changed = true; }
    else if (!pagefileFresh()) setPagefileInfo(null);
    if (changed && cacheFile) writeCache(cacheFile, { gpu: hardware.gpu, disk: hardware.disk, diskProbedAt: cache.diskProbedAt, memGB: hardware.memGB, cores: hardware.cores,
      ...(cache.pagefile ? { pagefile: cache.pagefile, pagefileAt: cache.pagefileAt || 0 } : {}) });
    if (changed) emit();
    logger?.log?.(`[hardware-tier] ${describe(info())} 档位=${info().tier} 来源=${info().source}`);
    return info();
  }
  probe.disk = () => probeDisk();
  probe.pagefile = () => probePagefileInfo();

  return {
    info,
    tier: () => info().tier,
    probe,
    // 设置页改档后调：通知各方即时生效。
    changed: emit,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

module.exports = {
  GB, TIERS, TIER_CHOICES, TIER_LABEL, SOURCE_LABEL, HIGH_POLICY, TABLE, RESCUE_HYSTERESIS_BYTES, ESTIMATE_BYTES, CACHE_FILE,
  normalizeTier, normalizeChoice, nominalGB, classify, gpuKindFromInfo, diskKindFromMediaType, resolveTier,
  effectivePolicy, effectiveKeepAlive, shouldAutoEnable, rescueActive, estimateNewSessionBytes, preflightAdvice, memoryReading, readMemory,
  commitHeadroom, setPagefileInfo, getPagefileInfo, systemDiskSpace, pagefileDisks, probePagefile, DISK_RESERVE_BYTES, PAGEFILE_CACHE_MAX_MS,
  describe, probeDiskKind, createHardwareTier,
};
