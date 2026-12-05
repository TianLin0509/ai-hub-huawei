'use strict';
//
// 授权语义：
//   - killablePids 是「授权根」：本会话独占的进程（结构化进程、冷接终端、挂接 TUI），元素为 {pid, birth}
//     （宿主登记时的出生时间，按它核对身份，防 PID 复用）。控制器只传带出生时间的根；本模块为兼容单测与 killTree
//     仍接受 PID 数字（此时必须另给 rootBirth，或以快照时刻的身份为准）。
//   - 根的子孙按树关系自动授权：父 PID 对得上，且出生时间不早于父进程、不早于根的出生时间、不晚于快照时刻。
//   - protectedPids（共享宿主、全局保护名单）与 Hub 自身：本身及其整棵子树永不进快照、永不被结束，优先级最高。
//   - 只授权「已验证存活的祖先链」上的子孙：根还在且出生时间对得上时，从它往下逐层找，每一层的父进程都在进程表里、身份核过。
//   - 快照在停根之前拍；根已经退出时，不再凭父 PID + 出生下界认孤儿（根的 PID 可能被复用过、复用者又退出了，
//     它的子进程同样指向这个 PID），只认此前快照里记录过的 PID + 出生时间（options.known），再从这些仍存活的已知进程往下找。
//   - 结束前逐个按出生时间复核，对不上（已退出或 PID 被复用）一律跳过。
// 本期不用 Job Object 兜底（见适配器合同「限制」一节）。
const { execFile } = require('child_process');
const fs = require('fs');
// Office／WPS 不按树结束（2026-12-05）：清单与 core/office-safe-kill.js、scripts/win32-job-qos.cs 相同。
const { isOfficeImage, OFFICE_IMAGES } = require('../office-safe-kill');
const OFFICE_PS_RE = `^(?:${OFFICE_IMAGES.join('|')})$`;

function hasPid(list, pid) {
  if (list instanceof Set) return list.has(pid);
  return Array.isArray(list) && list.some(item => (item && typeof item === 'object' ? Number(item.pid) : Number(item)) === pid);
}

function isProtected(pid, { protectedPids } = {}) {
  return pid === process.pid || hasPid(protectedPids, pid);
}

function validPid(pid) { return Number.isSafeInteger(pid) && pid > 0; }

// 授权根：在 killablePids 里且不受保护。
function isRoot(pid, options = {}) {
  return validPid(pid) && hasPid(options.killablePids, pid) && !isProtected(pid, options);
}

// 根登记时的出生时间（killablePids 里给的 {pid, birth}）。
function registeredBirth(pid, options = {}) {
  const list = options.killablePids;
  if (!Array.isArray(list)) return null;
  const hit = list.find(item => item && typeof item === 'object' && Number(item.pid) === pid);
  const birth = Number(hit?.birth);
  return Number.isSafeInteger(birth) && birth > 0 ? birth : null;
}

// 一条快照记录能不能被结束：本身受保护的不行；是授权根、或是授权根下按树找到的子孙（root 字段）才行。
function authorized(row, options = {}) {
  if (!row || !validPid(row.pid) || isProtected(row.pid, options)) return false;
  return isRoot(row.pid, options) || (validPid(Number(row.root)) && isRoot(Number(row.root), options));
}

function protectedIds(options) {
  const list = options.protectedPids;
  return [process.pid, ...(list instanceof Set || Array.isArray(list) ? list : [])]
    .filter(pid => Number.isSafeInteger(pid) && pid > 0).join(',');
}

function records(input) {
  const seen = new Set();
  return (Array.isArray(input) ? input : []).filter(row => {
    if (!row || !Number.isSafeInteger(row.pid) || row.pid <= 0 || row.pid === process.pid
        || !Number.isSafeInteger(Number(row.birth)) || Number(row.birth) <= 0 || seen.has(row.pid)) return false;
    seen.add(row.pid); return true;
  }).map(row => ({ pid: row.pid, birth: Number(row.birth), ...(validPid(Number(row.root)) ? { root: Number(row.root) } : {}) }));
}

function psJson(script, { exec = execFile } = {}) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from("$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);\n" + script, 'utf16le').toString('base64');
    exec('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
        if (error) return reject(error);
        try { resolve(JSON.parse(String(stdout).replace(/^\uFEFF/, '').trim() || '[]')); }
        catch (parseError) { reject(parseError); }
      });
  });
}

/**
 * 从一个根往下收集（纯函数，所有平台共用）。
 * rows: [{pid, ppid, birth}]（birth 为 null 表示读不到，跳过它和它的子树，不让整次快照失败）。
 * includeRoot=false 用于只找孤儿（descendantsOf）。
 * 根已退出时只从 options.known（此前快照记录的 {pid, birth}）里仍存活、出生时间对得上的进程出发。
 */
function collect(rootPid, rows, rootBirth, options, { includeRoot = true, at = null } = {}) {
  const byPid = new Map(rows.map(row => [Number(row.pid), row]));
  const current = byPid.get(rootPid);
  let base;
  if (current) {
    const birth = Number(current.birth);
    if (!Number.isSafeInteger(birth) || birth <= 0) return [];
    if (rootBirth != null && birth !== rootBirth) return []; // PID 已被复用：新进程不归这个根
    base = { pid: rootPid, birth };
  } else if (rootBirth != null) {
    base = { pid: rootPid, birth: rootBirth, gone: true }; // 根已退出：只认快照里记录过的身份
  } else return [];
  const snapAt = Number.isFinite(at) ? at : Infinity;
  const children = new Map();
  for (const row of rows) {
    const ppid = Number(row.ppid);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(row);
  }
  const result = [];
  if (includeRoot && !base.gone) result.push({ pid: rootPid, birth: base.birth, root: rootPid });
  const queue = [], seen = new Set([rootPid]);
  if (!base.gone) queue.push(base);
  else {
    for (const row of records(options.known)) {
      if (row.pid === rootPid || seen.has(row.pid) || (row.root != null && row.root !== rootPid)) continue;
      const live = byPid.get(row.pid);
      if (!live || Number(live.birth) !== row.birth || isProtected(row.pid, options) || isOfficeImage(live.name)) continue; // 已退出、PID 被复用或是 Office
      if (row.birth < base.birth || row.birth > snapAt) continue;
      seen.add(row.pid);
      result.push({ pid: row.pid, birth: row.birth, root: rootPid });
      queue.push({ pid: row.pid, birth: row.birth });
    }
  }
  for (let index = 0; index < queue.length; index++) {
    const node = queue[index];
    for (const child of children.get(node.pid) || []) {
      const pid = Number(child.pid), birth = Number(child.birth);
      if (seen.has(pid) || !validPid(pid)) continue;
      seen.add(pid);
      if (isProtected(pid, options)) continue;                      // 保护进程连同整棵子树剪掉
      if (isOfficeImage(child.name)) continue;                     // Office／WPS（AI 打开的 PowerPoint，用户的稿也在里面）连同子树剪掉
      if (!Number.isSafeInteger(birth) || birth <= 0) continue;     // 出生时间读不到：跳过这棵子树
      if (birth < node.birth || birth < base.birth || birth > snapAt) continue;
      result.push({ pid, birth, root: rootPid });
      queue.push({ pid, birth });
    }
  }
  return result;
}

function linuxInfo(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
  return { pid, ppid: Number(fields[1]), birth: Number(fields[19]) };
}

// 列整机进程表：[{pid, ppid, birth}]。Windows 用 CIM（CreationDate；读不到为 null）。
async function listAll(options = {}) {
  if (options.listProcesses) return { rows: await options.listProcesses(), at: (options.now || Date.now)() };
  const platform = options.platform || process.platform;
  if (platform === 'win32') {
    const rows = await psJson(`
$all=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name)
$out=[Collections.ArrayList]::new()
foreach($r in $all){$b=$null;if($r.CreationDate){$b=([DateTimeOffset]$r.CreationDate).ToUnixTimeMilliseconds()};[void]$out.Add(@{pid=[int]$r.ProcessId;ppid=[int]$r.ParentProcessId;birth=$b;name=[string]$r.Name})}
ConvertTo-Json -InputObject @($out.ToArray()) -Compress`, options);
    return { rows: Array.isArray(rows) ? rows : [rows], at: Date.now() };
  }
  if (platform === 'linux') {
    const rows = [];
    for (const name of await fs.promises.readdir('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try { rows.push(linuxInfo(Number(name))); } catch { /* 采集中途退出 */ }
    }
    return { rows, at: null }; // Linux birth 是开机后的 tick，不与墙钟比较
  }
  const text = await new Promise((resolve, reject) => execFile('ps', ['-axo', 'pid=,ppid=,lstart='],
    { windowsHide: true, encoding: 'utf8' }, (error, stdout) => error ? reject(error) : resolve(stdout)));
  const rows = text.trim().split('\n').map(line => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    return match ? { pid: Number(match[1]), ppid: Number(match[2]), birth: Date.parse(match[3]) } : {};
  });
  return { rows, at: Date.now() };
}

/**
 * 给一个授权根拍快照：根（若还活着）+ 按树关系找到的全部子孙。每行 {pid, birth, root}。
 * rootBirth：根登记时的出生时间（options.rootBirth 或 killablePids 里的 {pid, birth}）；
 * 给了就按它核对（PID 被复用则返回空），根已退出时按它补找孤儿。没给时以快照时刻的身份为准。
 */
async function snapshot(rootPid, options = {}) {
  if (!isRoot(rootPid, options)) return [];
  const given = options.rootBirth == null ? registeredBirth(rootPid, options) : Number(options.rootBirth);
  if (given != null && (!Number.isSafeInteger(given) || given <= 0)) return [];
  const { rows, at } = await listAll(options);
  return records(collect(rootPid, rows || [], given, options, { at }));
}

function snapshotPayload(snap) { return Buffer.from(JSON.stringify(snap.map(({ pid, birth }) => ({ pid, birth })))).toString('base64'); }

// 一个隐藏的 PowerShell 按名单逐个核对出生时间后结束；StartTime 读不到时回落 CIM CreationDate。不用 /T，不整机枚举。
async function terminateWindows(snap, options) {
  return psJson(`
$rows=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${snapshotPayload(snap)}')))
$killed=[Collections.ArrayList]::new();$skipped=[Collections.ArrayList]::new();$failed=[Collections.ArrayList]::new()
foreach($row in @($rows)){
 $p=Get-Process -Id ([int]$row.pid) -ErrorAction SilentlyContinue
 if(-not $p){[void]$skipped.Add(@{pid=$row.pid;reason='exited'});continue}
 if($p.ProcessName -match '${OFFICE_PS_RE}'){[void]$skipped.Add(@{pid=$row.pid;reason='office'});$p.Dispose();continue}
 try{
  $birth=$null
  try{$birth=([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()}catch{
   $c=Get-CimInstance Win32_Process -Filter ('ProcessId='+[int]$row.pid) -ErrorAction SilentlyContinue
   if($c -and $c.CreationDate){$birth=([DateTimeOffset]$c.CreationDate).ToUnixTimeMilliseconds()}
  }
  if($birth -eq $null){[void]$failed.Add(@{pid=$row.pid;error='birth-unreadable'});continue}
  if($birth -ne $row.birth){[void]$skipped.Add(@{pid=$row.pid;reason='birth-mismatch'});continue}
  $p.Kill();[void]$killed.Add([int]$row.pid)
 }catch{
  # 结束的同时它自己退出了（常见于父进程刚被结束、子进程跟着退）：算已退出，不算失败。
  $gone=$false;try{$p.Refresh();$gone=$p.HasExited}catch{}
  if($gone){[void]$skipped.Add(@{pid=$row.pid;reason='exited'})}else{[void]$failed.Add(@{pid=$row.pid;error=$_.Exception.Message})}
 }
 finally{if($p){$p.Dispose()}}
}
@{killed=@($killed.ToArray());skipped=@($skipped.ToArray());failed=@($failed.ToArray())}|ConvertTo-Json -Compress -Depth 4`, options);
}

async function readBirth(pid, options = {}) {
  if ((options.platform || process.platform) === 'win32') {
    return psJson(`$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue
if(-not $p){'null';return}
$b=$null
try{$b=([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()}catch{
 $c=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction SilentlyContinue
 if($c -and $c.CreationDate){$b=([DateTimeOffset]$c.CreationDate).ToUnixTimeMilliseconds()}
}
if($b -eq $null){throw 'birth-unreadable'};$b|ConvertTo-Json`, options);
  }
  if (process.platform === 'linux') {
    try { return linuxInfo(pid).birth; } catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw error; }
  }
  return require('../owned-process').startedAtAsync(pid);
}

/**
 * 按快照结束（后台清理用）。只结束授权根与其按树找到的子孙；结束前逐个核对出生时间。
 * options.rootPid：根仍在（出生时间对得上）时，重新拍一次它当前的子孙并与旧快照合并（同一 PID 保留最早记录的身份）。
 */
async function killFromSnapshot(snap, options = {}) {
  let captured = records(snap).filter(row => authorized(row, options));
  const root = captured.find(row => row.pid === options.rootPid);
  if (root) {
    try {
      const fresh = await snapshot(root.pid, { ...options, rootBirth: root.birth, known: captured });
      const original = new Map(captured.map(row => [row.pid, row]));
      captured = records([...fresh.map(row => original.get(row.pid) || row), ...captured]);
    } catch (error) {
      options.log?.('snapshot-failed', root.pid, error.message);
    }
  }
  const known = captured.reverse().filter(row => authorized(row, options)); // 子进程先于父进程
  const result = { ok: true, killed: [], skipped: [], failed: [] };
  if (!known.length) return result;
  const birthOf = options.readBirth || (pid => readBirth(pid, options));
  if ((options.platform || process.platform) === 'win32' && !options.readBirth && !options.killPid) {
    Object.assign(result, await terminateWindows(known, options));
  } else {
    for (const row of known) {
      try {
        const birth = await birthOf(row.pid);
        if (!authorized(row, options)) continue;
        if (birth == null || Number(birth) !== row.birth) {
          result.skipped.push({ pid: row.pid, reason: birth == null ? 'exited' : 'birth-mismatch' }); continue;
        }
        const killed = options.killPid ? await options.killPid(row.pid) : process.kill(row.pid, 'SIGKILL');
        if (killed === false) throw Error('termination-refused');
        result.killed.push(row.pid);
      } catch (error) {
        if (['ESRCH', 'ENOENT'].includes(error.code)) result.skipped.push({ pid: row.pid, reason: 'exited' });
        else result.failed.push({ pid: row.pid, error: error.message });
      }
    }
  }
  result.ok = result.failed.length === 0;
  const unresolved = known.filter(row => result.failed.some(failed => failed.pid === row.pid));
  const retry = options.retryPid || ((options.platform || process.platform) === 'win32' && !options.killPid
    ? async row => (await terminateWindows([row], options)).killed.includes(row.pid) : null);
  if (unresolved.length && retry) setImmediate(async () => {
    const log = options.log || ((event, detail) => console.warn('[channel-process-tree]', event, detail));
    for (const row of unresolved) {
      try {
        if (!authorized(row, options)) continue;
        if (Number(await birthOf(row.pid)) !== row.birth) { log('retry-skipped', { pid: row.pid }); continue; }
        if (!authorized(row, options)) continue;
        const ok = await retry(row); log('retry-done', { pid: row.pid, ok: !!ok });
      } catch (error) { log('retry-failed', { pid: row.pid, error: error.message }); }
    }
  });
  return result;
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

/** 结束一个授权根（必须给 rootBirth）及其子孙，并确认根已退出。 */
async function killTree(rootPid, options = {}) {
  if (!isRoot(rootPid, options) || !Number.isSafeInteger(options.rootBirth) || options.rootBirth <= 0) return false;
  const { timeoutMs = 8000, isAlive = alive, pollMs = 100 } = options;
  if (!isAlive(rootPid)) return true;
  const captured = await snapshot(rootPid, options);
  const result = await killFromSnapshot(captured, options);
  if (!result.ok || !isRoot(rootPid, options)) return false;
  const deadline = Date.now() + timeoutMs;
  while (isAlive(rootPid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, pollMs));
  return !isAlive(rootPid);
}

/**
 * 根已经退出时补找孤儿：known 里是授权根与此前快照记录的子孙（pid + 出生时间）。根仍在就按树往下找；
 * 根已退出只认 known 里仍存活、身份对得上的子孙，再从它们往下找。已知 PID 此刻被别的进程占用时不从它往下找。
 * 返回行带 root，可直接交给 killFromSnapshot。不含根本身。
 */
async function descendantsOf(known, options = {}) {
  const recorded = records(known);
  const seeds = recorded.filter(row => isRoot(row.pid, options));
  if (!seeds.length) return [];
  const { rows, at } = await listAll(options);
  const out = [];
  for (const seed of seeds) out.push(...collect(seed.pid, rows || [], seed.birth, { ...options, known: recorded }, { includeRoot: false, at }));
  // 保留 root 字段：killFromSnapshot 按它判授权，丢了就一个都不结束。
  return records(out);
}

/**
 * 一个进程此刻的直接子进程 [{pid, birth, name, cmd}]（出生时间读不到的、早于父进程出生的不算——PID 复用的旧进程不归它）。
 * 用作真实终端里「shell 下面还有没有 CLI」的进程凭据（F04）；name / cmd 用来认出是不是 CLI 本身（读不到为 null）。
 * Windows 只查这个父进程的子进程（按 ParentProcessId 过滤，比列整机进程表快）；测试可传 listChildren / listProcesses。
 */
async function childrenOf(pid, options = {}) {
  pid = Number(pid);
  if (!validPid(pid)) return [];
  let rows = [], parentBirth = null;
  if (options.listChildren) {
    const out = await options.listChildren(pid);
    rows = Array.isArray(out) ? out : (out?.rows || []);
    parentBirth = Array.isArray(out) ? null : (out?.parentBirth ?? null);
  } else if ((options.platform || process.platform) === 'win32' && !options.listProcesses) {
    const out = await psJson(`
$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -Property CreationDate
$pb=$null;if($p -and $p.CreationDate){$pb=([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()}
$out=[Collections.ArrayList]::new()
foreach($r in @(Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" -Property ProcessId,Name,CommandLine,CreationDate)){$b=$null;if($r.CreationDate){$b=([DateTimeOffset]$r.CreationDate).ToUnixTimeMilliseconds()};[void]$out.Add(@{pid=[int]$r.ProcessId;birth=$b;name=[string]$r.Name;cmd=[string]$r.CommandLine})}
ConvertTo-Json -InputObject @{parentBirth=$pb;rows=@($out.ToArray())} -Compress -Depth 4`, options);
    rows = Array.isArray(out?.rows) ? out.rows : (out?.rows ? [out.rows] : []);
    parentBirth = out?.parentBirth ?? null;
  } else {
    const all = await listAll(options);
    rows = (all.rows || []).filter(row => Number(row.ppid) === pid);
    const parent = (all.rows || []).find(row => Number(row.pid) === pid);
    parentBirth = parent ? parent.birth : null;
  }
  const pb = Number(parentBirth);
  const ok = new Set(records(rows.filter(row => !(Number.isSafeInteger(pb) && pb > 0 && Number(row.birth) < pb))).map(row => row.pid));
  return rows.filter(row => ok.has(Number(row.pid)))
    .map(row => ({ pid: Number(row.pid), birth: Number(row.birth), name: row.name ? String(row.name) : null, cmd: row.cmd ? String(row.cmd) : null }));
}

module.exports = { killTree, alive, snapshot, killFromSnapshot, descendantsOf, collect, childrenOf };
