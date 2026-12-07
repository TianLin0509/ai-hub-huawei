'use strict';
// 只读诊断：本机进程按名字汇总（个数、工作集），以及 CodeAgent serve 进程里带成员设置（--settings …member-card-settings…）的有几个、
// 其父进程是否还在（父进程不在 = 可能是 Hub 退出后遗留）。不结束任何进程，只打印一行 JSON。
//   node tests/diag-machine-procs.js
const { spawnSync } = require('child_process');
const os = require('os');
const commitPct = (() => { const c = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
  '$o = Get-CimInstance Win32_OperatingSystem; [math]::Round(100 * ($o.TotalVirtualMemorySize - $o.FreeVirtualMemory) / $o.TotalVirtualMemorySize)'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const v = Number(String(c.stdout || '').trim()); return Number.isFinite(v) ? v : null; })();
const ps = `Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,CreationDate,CommandLine | ConvertTo-Json -Compress -Depth 2`;
const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024, timeout: 120000 });
let rows = [];
try { rows = JSON.parse(r.stdout || '[]'); } catch { rows = []; }
const alive = new Set(rows.map(p => p.ProcessId));
const byName = new Map();
for (const p of rows) {
  const k = String(p.Name || '').toLowerCase();
  const e = byName.get(k) || { n: 0, mb: 0 };
  e.n++; e.mb += (Number(p.WorkingSetSize) || 0) / 1048576;
  byName.set(k, e);
}
const top = [...byName.entries()].sort((a, b) => b[1].mb - a[1].mb).slice(0, 15).map(([name, e]) => ({ name, n: e.n, gb: Math.round(e.mb / 102.4) / 10 }));
const serves = rows.filter(p => / serve\b/i.test(String(p.CommandLine || '')) && /--hostname|--port/i.test(String(p.CommandLine || '')));
const memberServes = serves.filter(p => /member-card-settings/i.test(String(p.CommandLine || '')));
const selfcheck = serves.filter(p => /mcard-selfcheck-/i.test(String(p.CommandLine || '')));
const orphan = list => list.filter(p => !alive.has(p.ParentProcessId)).length;
const electrons = rows.filter(p => /electron\.exe/i.test(String(p.Name || '')) && /--user-data-dir=/i.test(String(p.CommandLine || '')) && !/--type=/i.test(String(p.CommandLine || '')));
const oldest = list => list.map(p => String(p.CreationDate || '')).sort()[0] || '';
console.log('DIAG ' + JSON.stringify({
  commitPct, freeGb: Math.round(os.freemem() / 1e8) / 10, totalGb: Math.round(os.totalmem() / 1e8) / 10, procs: rows.length, top,
  serves: { all: serves.length, member: memberServes.length, memberOrphan: orphan(memberServes), selfcheck: selfcheck.length, selfcheckOrphan: orphan(selfcheck), oldestMember: oldest(memberServes) },
  hubMains: { n: electrons.length, orphan: orphan(electrons), oldest: oldest(electrons) },
}));
