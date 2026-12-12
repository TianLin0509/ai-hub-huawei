'use strict';
// 测试 Hub 收尾防孤儿（2026-12-12，#560/#563/#567）：绿区 19700 被 13 个孤儿 codeagentcli serve 继承的监听句柄占着，
// 之后每轮隔离 Hub 都「CDP not ready within 90s」。
// 主手段：按 token 收（C4 的登记）——Hub 在自己的数据目录 runtime\codeagent-serve-tokens.json 里记着它起过的每个 serve 的
// 64 位随机 token；测试 Hub 的数据目录是隔离的，里面的 token 只属于这一个测试 Hub，按它结束零误杀，也不怕启动壳先退、serve 脱离进程树。
// 兜底：关闭前拍一次 Hub 进程树快照（锚定 Hub 自己的出生时间；子进程必须不早于父进程出生；Office/WPS 整棵子树跳过；
// 不追已经退出的父进程），Hub 退出后在同一个 PowerShell 里按出生时间（±1 秒）再核对一次才结束，进程号被复用的不碰。
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const OFFICE = /^(powerpnt|winword|excel|onenote|msaccess|visio|outlook|mspub|wps|wpp|et)\.exe$/i;
const PS_LIST = "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate | ForEach-Object { if ($_.CreationDate) { '{0}|{1}|{2}|{3}' -f $_.ProcessId,$_.ParentProcessId,$_.CreationDate.ToUniversalTime().ToString('o'),$_.Name } }";
const ps = (script, exec = execFileSync, timeout = 30000) => exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
  { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 });

function parse(out) {
  return String(out || '').split(/\r?\n/).map(line => line.trim().split('|')).filter(p => p.length >= 4 && +p[0] > 0)
    .map(([pid, ppid, created, ...name]) => ({ pid: +pid, ppid: +ppid, created, name: name.join('|') }));
}

/** rootPid（出生时间 rootCreated）此刻的子孙。子进程出生早于父进程 1 秒以上的不算（父进程号被复用的特征）；Office 子树跳过。纯函数。 */
function descendants(list, rootPid, rootCreated) {
  const byPid = new Map(list.map(p => [p.pid, p]));
  const root = byPid.get(rootPid);
  if (!root || (rootCreated && root.created !== rootCreated)) return []; // Hub 已退出或进程号换了人：不猜
  const kids = new Map();
  for (const p of list) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p); }
  const out = [], seen = new Set([rootPid]), queue = [root];
  while (queue.length) {
    const parent = queue.shift();
    for (const k of kids.get(parent.pid) || []) {
      if (seen.has(k.pid) || OFFICE.test(k.name)) continue;
      if (!(Date.parse(k.created) + 1000 >= Date.parse(parent.created))) continue; // 时间读不出（NaN）也不收
      seen.add(k.pid); out.push(k); queue.push(k);
    }
  }
  return out;
}

/** 关闭前拍快照：{ root: {pid,created}, kids: [...] }。拿不到就返回空（兜底而已）。 */
function snapshotTree(rootPid, { exec = execFileSync } = {}) {
  try {
    const list = parse(ps(PS_LIST, exec));
    const root = list.find(p => p.pid === rootPid);
    return root ? { root, kids: descendants(list, rootPid, root.created) } : { root: null, kids: [] };
  } catch { return { root: null, kids: [] }; }
}

/** Hub 退出后结束快照里还活着、出生时间对得上（±1 秒）、不是 Office 的进程；一次 PowerShell 里先核对再结束。 */
function reapSnapshot(kids, { exec = execFileSync } = {}) {
  if (!kids || !kids.length) return { left: [], killed: 0, errors: [] };
  const rows = JSON.stringify(kids.map(p => ({ pid: p.pid, ms: Date.parse(p.created) })));
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$rows = ConvertFrom-Json '${rows.replace(/'/g, "''")}'`,
    "$office = '^(powerpnt|winword|excel|onenote|msaccess|visio|outlook|mspub|wps|wpp|et)$'",
    "foreach ($r in $rows) { $p = $null; $ms = $null; $p = Get-Process -Id ([int]$r.pid); if (-not $p) { continue }",
    "  try { $ms = [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } catch { $ms = $null }",
    "  if ($null -eq $ms -or [math]::Abs($ms - [double]$r.ms) -gt 1000 -or $p.ProcessName -match $office) { continue }",
    "  try { Stop-Process -Id $p.Id -Force -ErrorAction Stop; 'KILLED ' + $p.Id + ' ' + $p.ProcessName } catch { 'FAILED ' + $p.Id + ' ' + $_.Exception.Message } }",
  ].join('\n');
  try {
    const out = String(ps(script, exec)).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const left = out.filter(l => l.startsWith('KILLED ')).map(l => { const [, pid, name] = l.split(' '); return { pid: +pid, name }; });
    return { left, killed: left.length, errors: out.filter(l => l.startsWith('FAILED ')).map(l => l.slice(7, 100)) };
  } catch (e) { return { left: [], killed: 0, errors: ['reap: ' + String(e.message || e).slice(0, 100)] }; }
}

/** 按 C4 登记的 token 结束 serve：dataDir 下 runtime\codeagent-serve-tokens.json；treeRoot 是测试树根（取 core\codeagent-serve.js）。 */
function reapServeTokens(dataDir, { treeRoot = path.join(__dirname, '..', '..'), killByTokens = null } = {}) {
  if (!dataDir) return { tokens: 0, left: [], error: null };
  const file = path.join(dataDir || '', 'runtime', 'codeagent-serve-tokens.json');
  let tokens = [];
  try { tokens = (JSON.parse(fs.readFileSync(file, 'utf8')) || []).map(r => String(r && r.token || '')).filter(t => /^[a-f0-9]{64}$/i.test(t)); } catch { return { tokens: 0, left: [], error: null }; }
  if (!tokens.length) return { tokens: 0, left: [], error: null };
  try {
    const kill = killByTokens || require(path.join(treeRoot, 'core', 'codeagent-serve.js')).killByTokensSync;
    const left = kill([...new Set(tokens)]);
    return { tokens: tokens.length, left: left || [], error: left === null ? '按 token 查询失败' : null };
  } catch (e) { return { tokens: tokens.length, left: [], error: String(e.message || e).slice(0, 100) }; }
}

/** 一个测试根目录下所有隔离数据目录的登记（runtime\codeagent-serve-tokens.json，最多往下找 4 层）。 */
function findTokenRegistries(root, depth = 4) {
  const out = [];
  const walk = (dir, d) => {
    if (d < 0) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some(e => e.isDirectory() && e.name === 'runtime') && fs.existsSync(path.join(dir, 'runtime', 'codeagent-serve-tokens.json'))) out.push(dir);
    for (const e of entries) if (e.isDirectory() && !e.isSymbolicLink() && e.name !== 'node_modules' && e.name !== 'runtime') walk(path.join(dir, e.name), d - 1);
  };
  walk(root, depth);
  return out;
}

module.exports = { descendants, snapshotTree, reapSnapshot, reapServeTokens, findTokenRegistries, parse, OFFICE };
