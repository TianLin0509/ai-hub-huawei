'use strict';
// 结束进程树时放过 Office／WPS 及其后代（2026-12-05，r7）。
// AI 用 Start-Process／os.startfile 打开文稿时，POWERPNT 是 AI 进程（CodeAgent、共享 serve、ACP 等）的子孙；PowerPoint 单实例，
// 用户之后打开的稿也开在这个进程里。`taskkill /T` 会把它连同用户的稿一起结束，且没有任何提示。
// 做法（不再每个目标起一个 PowerShell）：
//   1. 整机进程表取一次（一个隐藏 PowerShell + CIM：PID、PPID、映像名、创建时间），缓存 2 秒，所有目标共用；
//      Hub 退出开始时 primeSnapshot() 先取一次；取失败也记住 30 秒，期间所有目标直接走 taskkill /T，不再各等一次超时。
//   2. 每个目标按快照算后代（孩子出生不早于父进程，防 PID 复用）：后代里没有 Office → 返回 null，调用方照旧 taskkill /T（快路径）；
//      有 Office → 用不超过 0.5 秒的快照核对出生时间和映像名后，非 Office 后代自底向上逐个结束（不带 /T），Office 连同子树跳过，
//      最后结束根；再起一个后台 PowerShell 补一轮（快照之后新生的子孙，同样核对身份、跳过 Office）。
//   3. 快照取不到（超时、失败）→ 返回 null，调用方退回原来的 taskkill /T（宁可回到旧行为，也不卡退出、不留孤儿），并写一条日志。
// 剩余窗口：快照之后才起的进程不在快照里——目标根本身不在快照里时走 taskkill /T；快照后才起的 Office 也会被 /T 带走（毫秒到秒级）。
// 清单与 scripts/win32-job-qos.cs OfficeImages、core/session-tree-sweep.js、core/channel/process-tree.js 相同。
const { execFile, spawnSync } = require('child_process');

const OFFICE_IMAGES = ['POWERPNT', 'WINWORD', 'EXCEL', 'ONENOTE', 'MSACCESS', 'VISIO', 'OUTLOOK', 'MSPUB', 'wps', 'wpp', 'et'];
const imageRe = images => new RegExp(`^(?:${images.map(n => String(n).replace(/[^A-Za-z0-9_-]/g, '')).join('|')})(?:\\.exe)?$`, 'i');
const OFFICE_IMAGE = imageRe(OFFICE_IMAGES);
const isOfficeImage = name => OFFICE_IMAGE.test(String(name || '').trim());
const SNAP_TTL_MS = 2000;
const SNAP_SYNC_TIMEOUT_MS = 2000;
const SNAP_ASYNC_TIMEOUT_MS = 5000;
const BIRTH_SLACK_MS = 1000;
const warn = line => { try { console.warn('[office-safe-kill]', line); } catch { /* 日志失败不影响 */ } };

// $oroots（PowerShell 表达式，给出根 PID 数组）各自的进程树里，除 Office／WPS 子树之外的成员按 PID 结束。
// 每个元素是一条完整语句：既可按行拼成脚本，也可用「; 」拼成单行交给 -Command（codeagent-serve 的后台按 token 收尾）。
// 变量都带 $o 前缀，嵌进别的脚本（session-manager 的 PTY 强杀）也不撞名。
// - 最多 3 轮：每轮重新枚举；记住的树成员（PID + 出生时间）死了之后，它留下的孩子（PPID 仍指向它、出生不早于它）照样算进来；
// - 孩子必须出生不早于父进程；父 PID 已被别的新进程复用（出生时间对不上）就不再顺着它找；
// - 结束前用 Get-Process 再核一次：出生时间与枚举时一致（±1 秒）、映像名不是 Office，才 Kill；
// - 整机枚举失败（CIM 为空）时不按树，只结束根本身。
// seeds：已结束的树成员 [{ pid, birth（毫秒）}]——它们留下的孩子（PPID 仍指向它们、出生不早于它们）照样找出来结束。
// live: true 的种子是「身份已知、可能还活着」：还活着且身份一致（出生时间 ±1 秒、不是 Office）就一并结束；
// 进程号已被别的进程用上（出生时间对不上）既不结束也不顺着找（工具按需网关保守回收根进程，2026-12-13 复核八）。
// retries：整机枚举拿到空表时，每隔 0.5 秒再取、最多再取几次（后台复查用，等一等不碍事；复核十一：只带种子时一次取空就会漏收后代）。
// 重试后仍是空表：根照旧只按映像名放过 Office 后结束；身份已知的成员（种子、前几轮认出的）逐个用 Get-Process 核对出生时间（±1 秒）、不是 Office 才结束。
function treeKillStatements(rootsExpr, images = OFFICE_IMAGES, seeds = [], { retries = 0 } = {}) {
  const re = `^(?:${images.map(n => String(n).replace(/[^A-Za-z0-9_-]/g, '')).join('|')})\\.exe$`;
  const list = '@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate)';
  const again = Math.max(0, Math.min(10, Number(retries) | 0));
  const round = [
    `$oall = ${list}` + (again ? `; for ($ot = 0; $oall.Count -eq 0 -and $ot -lt ${again}; $ot++) { Start-Sleep -Milliseconds 500; $oall = ${list} }` : ''),
    'if ($oall.Count -eq 0) { foreach ($or in $oroots) { $og = Get-Process -Id ([int]$or); if ($og -and -not (($og.ProcessName + \'.exe\') -match $ore)) { $og.Kill() } }; '
      + 'foreach ($ok in @($oknown.Keys)) { $okid = [int]$ok; if ($odone.ContainsKey($okid)) { continue }; $og = Get-Process -Id $okid; if ($og -and [math]::Abs(($og.StartTime - $oknown[$okid]).TotalMilliseconds) -le 1000 -and -not (($og.ProcessName + \'.exe\') -match $ore)) { try { $og.Kill(); $odone[$okid] = 1 } catch { } } }; break }',
    '$oby = @{}; $okids = @{}',
    'foreach ($op in $oall) { $oid = [int]$op.ProcessId; $oby[$oid] = $op; $opp = [int]$op.ParentProcessId; if (-not $okids.ContainsKey($opp)) { $okids[$opp] = New-Object System.Collections.ArrayList }; [void]$okids[$opp].Add($op) }',
    'if ($oround -eq 0) { foreach ($or in $oroots) { $ori = [int]$or; if ($oby.ContainsKey($ori)) { if ($oby[$ori].Name -match $ore) { $oskip[$ori] = 1 } else { $oknown[$ori] = $oby[$ori].CreationDate; if (-not $oknown[$ori]) { $og = Get-Process -Id $ori; if ($og) { $oknown[$ori] = $og.StartTime } } } } } }',
    '$oq = New-Object System.Collections.Queue; foreach ($ok in @($oknown.Keys)) { $oq.Enqueue($ok) }',
    'while ($oq.Count -gt 0) { $oid = [int]$oq.Dequeue(); if ($oby.ContainsKey($oid) -and $oby[$oid].CreationDate -and [math]::Abs(($oby[$oid].CreationDate - $oknown[$oid]).TotalMilliseconds) -gt 1000) { continue }; if (-not $okids.ContainsKey($oid)) { continue }; foreach ($oc in $okids[$oid]) { $ocid = [int]$oc.ProcessId; if ($ocid -eq $oid -or $oknown.ContainsKey($ocid) -or $oskip.ContainsKey($ocid)) { continue }; if ($oc.CreationDate -lt $oknown[$oid]) { continue }; if ($oc.Name -match $ore) { $oskip[$ocid] = 1; continue }; $oknown[$ocid] = $oc.CreationDate; $oq.Enqueue($ocid) } }',
    '$otodo = 0',
    "foreach ($ok in @($oknown.Keys)) { $okid = [int]$ok; if ($odone.ContainsKey($okid) -or -not $oby.ContainsKey($okid)) { continue }; if ($oby[$okid].CreationDate -and [math]::Abs(($oby[$okid].CreationDate - $oknown[$okid]).TotalMilliseconds) -gt 1000) { continue }; $og = Get-Process -Id $okid; if (-not $og) { continue }; if ([math]::Abs(($og.StartTime - $oknown[$okid]).TotalMilliseconds) -gt 1000 -or ($og.ProcessName + '.exe') -match $ore) { continue }; $otodo++; try { $og.Kill(); $odone[$okid] = 1 } catch { } }",
    'if ($otodo -eq 0) { break }',
    'Start-Sleep -Milliseconds 100',
  ].join('; ');
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$oroots = @(${rootsExpr})`,
    `$ore = '${re}'`,
    '$oknown = @{}; $oskip = @{}; $odone = @{}',
    ...seeds.filter(x => Number(x.pid) > 0 && Number(x.birth) > 0)
      .map(x => `$oknown[${Number(x.pid) | 0}] = [DateTimeOffset]::FromUnixTimeMilliseconds(${Math.floor(Number(x.birth))}).LocalDateTime` + (x.live ? '' : `; $odone[${Number(x.pid) | 0}] = 1`)),
    `for ($oround = 0; $oround -lt 3; $oround++) { ${round} }`,
  ];
}
// 根（按枚举时的出生时间认）结束了退出码 0，还活着 1；根本身是 Office 不算活着。
function rootsAliveStatement() {
  return "$oalive = $false; foreach ($or in $oroots) { $ori = [int]$or; $og = Get-Process -Id $ori; if ($og -and -not $oskip.ContainsKey($ori) -and (-not $oknown.ContainsKey($ori) -or [math]::Abs(($og.StartTime - $oknown[$ori]).TotalMilliseconds) -le 1000)) { $oalive = $true } }";
}
function treeScript(pid, images = OFFICE_IMAGES) {
  const root = Number(pid) | 0;
  return [...treeKillStatements(String(root), images), rootsAliveStatement(), 'if ($oalive) { exit 1 }; exit 0'].join('\n');
}
const powershell = () => require('./windows-powershell').windowsPowerShellPath();
const psEnv = () => require('./windows-powershell').windowsPowerShellEnv();
const encoded = script => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
const psArgs = (pid, images) => encoded(treeScript(pid, images));

// ── 整机进程快照（一次取、缓存共用）────────────────────────────────────────
const SNAP_SCRIPT = "$ErrorActionPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); "
  + "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate | ForEach-Object { $b = 0; if ($_.CreationDate) { $b = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }; '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $b, $_.Name }";
function parseSnapshot(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\|(\d+)\|(\d+)\|(.*)$/);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), birth: Number(m[3]), name: m[4] });
  }
  return rows;
}
// 有效期 2 秒（定「走 /T 还是逐个结束」用）；真要逐个结束时，要求快照不超过 0.5 秒（VERIFY_MAX_AGE_MS），旧了就现取一张核对。
// 取失败也记住 30 秒（FAIL_HOLD_MS）：这段时间里所有目标直接退回 taskkill /T，不再各等一次超时。
const VERIFY_MAX_AGE_MS = 500;
const FAIL_HOLD_MS = 30000;
let cache = null; // { at, rows }
let failedUntil = 0;
let inflight = null;
const now = () => Date.now();
function cachedRows(maxAge = SNAP_TTL_MS) { return cache && now() - cache.at <= maxAge ? cache.rows : null; }
function remember(rows) {
  if (rows && rows.length) { cache = { at: now(), rows }; failedUntil = 0; return rows; }
  failedUntil = now() + FAIL_HOLD_MS;
  return null;
}
const failing = () => failedUntil > now();
// fresh：强制现取（不用缓存、不认 30 秒失败记忆），给「必须看到此刻进程」的调用方（工具按需网关决定整树结束前，2026-12-13）。
function snapshotSync({ maxAge = SNAP_TTL_MS, timeoutMs = SNAP_SYNC_TIMEOUT_MS, run = spawnSync, fresh = false } = {}) {
  if (!fresh) {
    const hit = cachedRows(maxAge);
    if (hit) return hit;
    if (failing()) return null;
  }
  try {
    const r = run(powershell(), encoded(SNAP_SCRIPT), { windowsHide: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: psEnv() });
    return remember(r && r.status === 0 ? parseSnapshot(r.stdout) : null);
  } catch { return remember(null); }
}
function snapshot({ maxAge = SNAP_TTL_MS, timeoutMs = SNAP_ASYNC_TIMEOUT_MS, run = execFile, fresh = false } = {}) {
  // fresh：另起一次枚举，不复用别人早先发起、可能在目标进程打开 Office 之前就枚举完的在途结果（复核五 P1）。
  if (fresh) {
    return new Promise(resolve => {
      try {
        run(powershell(), encoded(SNAP_SCRIPT), { windowsHide: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: psEnv() },
          (error, stdout) => resolve(remember(error ? null : parseSnapshot(stdout))));
      } catch { resolve(remember(null)); }
    });
  }
  const hit = cachedRows(maxAge);
  if (hit) return Promise.resolve(hit);
  if (failing()) return Promise.resolve(null);
  if (!inflight) {
    inflight = new Promise(resolve => {
      try {
        run(powershell(), encoded(SNAP_SCRIPT), { windowsHide: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: psEnv() },
          (error, stdout) => resolve(remember(error ? null : parseSnapshot(stdout))));
      } catch { resolve(remember(null)); }
    }).finally(() => { inflight = null; });
  }
  return inflight;
}
// Hub 退出开始时调用：现取一次（失败也记住），后面收尾里的结束共用。
async function primeSnapshot({ timeoutMs = SNAP_SYNC_TIMEOUT_MS, run } = {}) {
  cache = null; failedUntil = 0;
  return !!(await snapshot({ timeoutMs, ...(run ? { run } : {}) }));
}
function resetSnapshot() { cache = null; failedUntil = 0; inflight = null; }

// 按快照给一个目标定结束方式：{ mode: 'tree' }（没有 Office，照旧 /T）、{ mode: 'each', pids }（自底向上、根在最后）、
// { mode: 'office-root' }（目标本身就是 Office：不结束）。目标不在快照里也是 'tree'。
function planTreeKill(pid, rows, images = OFFICE_IMAGES) {
  const isOffice = name => imageRe(images).test(String(name || '').trim());
  const byPid = new Map(), kids = new Map();
  for (const r of rows || []) { byPid.set(r.pid, r); if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r); }
  const root = byPid.get(Number(pid));
  if (!root) return { mode: 'tree' };
  if (isOffice(root.name)) return { mode: 'office-root' };
  const order = [root.pid], seen = new Set(order);
  let office = false;
  for (let i = 0; i < order.length; i++) {
    const parent = byPid.get(order[i]);
    for (const child of kids.get(parent.pid) || []) {
      if (seen.has(child.pid) || child.pid === parent.pid) continue;
      if (child.birth > 0 && parent.birth > 0 && child.birth + BIRTH_SLACK_MS < parent.birth) continue; // 父 PID 被复用
      seen.add(child.pid);
      if (isOffice(child.name)) { office = true; continue; } // Office 连同子树跳过
      order.push(child.pid);
    }
  }
  return office ? { mode: 'each', pids: order.reverse() } : { mode: 'tree' };
}

const aliveDefault = pid => { try { process.kill(Number(pid), 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const killDefault = pid => process.kill(Number(pid));
// 逐个结束前核对：拿不超过 0.5 秒的快照比对出生时间（±1 秒）和映像名，不符（PID 已被复用）或已退出的跳过；是 Office 的也跳过。
function killVerified(pids, planRows, verifyRows, { kill, images, log }) {
  const plan = new Map(planRows.map(r => [r.pid, r])), now = new Map(verifyRows.map(r => [r.pid, r]));
  const isOffice = name => imageRe(images).test(String(name || '').trim());
  const ended = [], skipped = [];
  for (const pid of pids) {
    const a = plan.get(pid), b = now.get(pid);
    if (!b) continue; // 已退出
    const sameBirth = !(a.birth > 0 && b.birth > 0) || Math.abs(a.birth - b.birth) <= BIRTH_SLACK_MS;
    if (!sameBirth || String(a.name).toLowerCase() !== String(b.name).toLowerCase() || isOffice(b.name)) { skipped.push(pid); continue; }
    try { kill(pid); ended.push({ pid, birth: b.birth }); } catch { /* 已退出或拒绝 */ }
  }
  if (skipped.length) log(`PID 已被复用或变成 Office，跳过：${skipped.join(',')}`);
  return ended;
}
// 不等结果的后台版：一个隐藏、不随 Hub 退出的 PowerShell 按同样规则结束（roots：活着的根；seeds：刚结束的成员，收它们留下的孩子）。
function followUpInBackground({ roots = [], seeds = [], images = OFFICE_IMAGES, spawnImpl = require('child_process').spawn } = {}) {
  if (process.platform !== 'win32') return false;
  const ids = roots.map(Number).filter(n => n > 0).map(n => n | 0);
  if (!ids.length && !seeds.length) return false;
  const script = [...treeKillStatements(ids.join(','), images, seeds, { retries: 4 }), rootsAliveStatement()].join('\n');
  try { spawnImpl(powershell(), encoded(script), { windowsHide: true, stdio: 'ignore', detached: false, env: psEnv() }).unref(); return true; } catch { return false; }
}
function killTreeSparingOfficeInBackground(pid, options = {}) { return Number(pid) > 0 && followUpInBackground({ ...options, roots: [pid] }); }

// 一个目标：返回 null 交给调用方照旧 taskkill /T（没有 Office、目标不在快照里、快照取不到）；否则返回根是否已结束。
// 有 Office 时：核对后自底向上逐个结束（根最后），再起一个后台补一轮（快照之后新生的子孙，同样跳过 Office、核对身份）。
function finishEach(pid, plan, rows, verify, { images, alive, kill, log, followUp }) {
  if (!verify) { // 核对用的快照取不到：不冒误杀的险，整棵树交给后台（它逐个核对身份后再结束）
    log(`核对快照取不到，结束 ${pid} 交给后台按同样规则处理`);
    followUp({ roots: [pid], images });
    return false;
  }
  const ended = killVerified(plan.pids, rows, verify, { kill, images, log });
  if (ended.length) followUp({ seeds: ended, images });
  return !alive(pid);
}
function killTreeSparingOfficeSync(pid, { platform = process.platform, snapshot: take = snapshotSync, images = OFFICE_IMAGES,
  alive = aliveDefault, kill = killDefault, log = warn, followUp = followUpInBackground } = {}) {
  if (platform !== 'win32' || !(Number(pid) > 0)) return null;
  const rows = take();
  if (!rows) { log(`进程快照取不到，结束 ${pid} 退回 taskkill /T`); return null; }
  const plan = planTreeKill(pid, rows, images);
  if (plan.mode === 'tree') return null;
  if (plan.mode === 'office-root') return true;
  return finishEach(pid, plan, rows, take({ maxAge: VERIFY_MAX_AGE_MS }), { images, alive, kill, log, followUp });
}
async function killTreeSparingOffice(pid, { platform = process.platform, snapshot: take = snapshot, images = OFFICE_IMAGES,
  alive = aliveDefault, kill = killDefault, log = warn, followUp = followUpInBackground } = {}) {
  if (platform !== 'win32' || !(Number(pid) > 0)) return null;
  const rows = await take();
  if (!rows) { log(`进程快照取不到，结束 ${pid} 退回 taskkill /T`); return null; }
  const plan = planTreeKill(pid, rows, images);
  if (plan.mode === 'tree') return null;
  if (plan.mode === 'office-root') return true;
  return finishEach(pid, plan, rows, await take({ maxAge: VERIFY_MAX_AGE_MS }), { images, alive, kill, log, followUp });
}

module.exports = { OFFICE_IMAGES, isOfficeImage, killTreeSparingOffice, killTreeSparingOfficeSync, killTreeSparingOfficeInBackground,
  followUpInBackground, planTreeKill, parseSnapshot, snapshot, snapshotSync, primeSnapshot, resetSnapshot, treeScript, treeKillStatements,
  rootsAliveStatement, VERIFY_MAX_AGE_MS, FAIL_HOLD_MS, SNAP_SYNC_TIMEOUT_MS };
