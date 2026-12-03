'use strict';
// hook 执行方式实测（2026-12-03 卡顿治理）：同一个 prompt 事件，分别用 PowerShell（session-hub-hook.ps1，改前）
// 和 Hub 自带 Electron 以 Node 方式（session-hub-hook.js，改后）各跑 N 次，记每次进程的 CPU 时间与墙钟，
// 并核对本机假 Hub 收到的请求数（确认每次都真的送达）。CPU 取自进程退出后的 TotalProcessorTime（与任务管理器同口径）。
// 用法：node tests/perf-hook-runner.js [--n 20] [--out <json>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { spawn } = require('node:child_process');
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const N = Number(arg('n', 20));
const ROOT = path.join(__dirname, '..');
const electron = require('electron');

async function main() {
  const received = [];
  const server = http.createServer((req, res) => { req.resume(); req.on('end', () => { received.push(req.url); res.end('{}'); }); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-bench-'));
  const input = path.join(dir, 'payload.json');
  fs.writeFileSync(input, JSON.stringify({ session_id: 'cc-1', prompt: '实测一句话', cwd: 'C:\\work', transcript_path: 'C:\\t\\a.jsonl' }));
  const runners = {
    powershell: { file: 'powershell.exe', args: `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${path.join(ROOT, 'scripts', 'session-hub-hook.ps1')}" prompt` },
    electron: { file: electron, args: `"${path.join(ROOT, 'scripts', 'session-hub-hook.js')}" prompt` },
  };
  const script = `
$ErrorActionPreference = 'Stop'
$env:CLAUDE_HUB_SESSION_ID = 'hub-1'; $env:CLAUDE_HUB_TOKEN = 'tok'; $env:CLAUDE_HUB_PORT = '${server.address().port}'
$rows = @()
foreach ($name in @('powershell', 'electron', 'powershell', 'electron')) {
  if ($name -eq 'electron') { $env:ELECTRON_RUN_AS_NODE = '1'; $file = '${runners.electron.file.replace(/'/g, "''")}'; $a = '${runners.electron.args.replace(/'/g, "''")}' }
  else { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue; $file = 'powershell.exe'; $a = '${runners.powershell.args.replace(/'/g, "''")}' }
  for ($i = 0; $i -lt ${Math.ceil(N / 2)}; $i++) {
    $p = Start-Process -FilePath $file -ArgumentList $a -RedirectStandardInput '${input}' -WindowStyle Hidden -PassThru -Wait
    $rows += [pscustomobject]@{ runner = $name; cpuMs = [math]::Round($p.TotalProcessorTime.TotalMilliseconds); wallMs = [math]::Round(($p.ExitTime - $p.StartTime).TotalMilliseconds); code = $p.ExitCode }
  }
}
$rows | ConvertTo-Json -Compress`;
  const t0 = Date.now();
  // 异步起：等待期间本进程的假 Hub 还要接请求（同步等会把它卡住，请求全部超时）。
  const ps = await new Promise(resolve => { const c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true }); let stdout = '', stderr = ''; c.stdout.on('data', d => { stdout += d; }); c.stderr.on('data', d => { stderr += d; }); c.on('exit', status => resolve({ status, stdout, stderr })); });
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  if (ps.status !== 0) throw new Error(ps.stderr || 'powershell failed');
  const rows = JSON.parse(ps.stdout);
  const stat = name => {
    const r = rows.filter(x => x.runner === name), cpu = r.map(x => x.cpuMs).sort((a, b) => a - b), wall = r.map(x => x.wallMs).sort((a, b) => a - b);
    const med = a => a[a.length >> 1];
    return { n: r.length, cpuMsMedian: med(cpu), cpuMsTotal: cpu.reduce((a, b) => a + b, 0), wallMsMedian: med(wall), failed: r.filter(x => x.code !== 0).length };
  };
  const out = { at: new Date().toISOString(), totalS: Math.round((Date.now() - t0) / 1000), delivered: received.length, expected: rows.length, powershell: stat('powershell'), electron: stat('electron'), rows };
  const file = arg('out', '');
  if (file) fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ ...out, rows: undefined }));
}
main().catch(e => { console.error(e); process.exit(1); });
