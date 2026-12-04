'use strict';
// hook 整条进程链的 CPU 实测（2026-12-04）：CLI 执行 hook 时先起外壳（没有 Git Bash 时是 PowerShell，有就是 bash），
// 外壳再执行 Hub 写的命令。只量 hook 脚本本身会漏掉外壳和中间进程，所以这里用 Windows 作业对象（Job Object）把
// 外壳和它起的所有子孙进程装进同一个作业，按作业累计的用户态 + 内核态 CPU 计（与任务管理器同口径），每次核对假 Hub 收到请求。
// 对比：
//   ps-old    外壳 PowerShell → powershell -File session-hub-hook.ps1（改前：每个 hook 两个 PowerShell）
//   ps-new    外壳 PowerShell → & 'session-hub-hook.cmd' → Hub 自带 Electron 以 Node 方式（改后，不依赖 Git）
//   bash-old / bash-new  外壳 Git Bash 的同样两种（本机有 Git Bash 时才量）
//   ca-old / ca-new  真 CodeAgent（--codeagent <codeagent.bat>，要已登录）跑一句 -p，settings 里 4 个 hook 分别用改前/改后命令，
//                    整个 CodeAgent 进程树一起计（含一次模型请求，看差值和进程数）
// 用法：node tests/perf-hook-shell-chain.js [--n 12] [--codeagent <codeagent.bat>] [--ca-n 3] [--out <json>]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { spawn } = require('node:child_process');
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const N = Number(arg('n', 12));
const ROOT = path.join(__dirname, '..');
const electron = require('electron');
const { hookLauncherContent, hookRunner, hookCommand } = require('../core/hook-runner');

const CS = `
using System; using System.Runtime.InteropServices;
public static class JobRun {
  [StructLayout(LayoutKind.Sequential)] struct SI { public int cb; public IntPtr r, d, t; public int x, y, xs, ys, xc, yc, fa, fl; public short sw, cb2; public IntPtr r2, hi, ho, he; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr hp, ht; public int pid, tid; }
  [StructLayout(LayoutKind.Sequential)] struct ACC { public long tu, tk, pu, pk; public int pf, tp, ap, tt; }
  [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string a, System.Text.StringBuilder c, IntPtr pa, IntPtr ta, bool ih, int f, IntPtr e, string d, ref SI s, out PI p);
  [DllImport("kernel32", SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr a, string n);
  [DllImport("kernel32", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32")] static extern int ResumeThread(IntPtr t);
  [DllImport("kernel32")] static extern int WaitForSingleObject(IntPtr h, int ms);
  [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr h, out int c);
  [DllImport("kernel32")] static extern bool QueryInformationJobObject(IntPtr j, int c, out ACC i, int l, IntPtr r);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32")] static extern bool SetHandleInformation(IntPtr h, int m, int f);
  public static string Run(string cmd, string inputFile) {
    var fin = new System.IO.FileStream(inputFile, System.IO.FileMode.Open, System.IO.FileAccess.Read, System.IO.FileShare.ReadWrite);
    var fnul = new System.IO.FileStream(inputFile + ".out", System.IO.FileMode.Create, System.IO.FileAccess.Write, System.IO.FileShare.ReadWrite);
    IntPtr hin = fin.SafeFileHandle.DangerousGetHandle(), hnul = fnul.SafeFileHandle.DangerousGetHandle();
    SetHandleInformation(hin, 1, 1); SetHandleInformation(hnul, 1, 1);
    var j = CreateJobObjectW(IntPtr.Zero, null);
    var s = new SI(); s.cb = Marshal.SizeOf(typeof(SI)); s.fl = 0x100; s.hi = hin; s.ho = hnul; s.he = hnul; PI p;
    var t0 = DateTime.UtcNow;
    if (!CreateProcessW(null, new System.Text.StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, true, 0x4 | 0x08000000, IntPtr.Zero, null, ref s, out p)) return "{\\"error\\":" + Marshal.GetLastWin32Error() + "}";
    AssignProcessToJobObject(j, p.hp); ResumeThread(p.ht);
    WaitForSingleObject(p.hp, 60000);
    int code; GetExitCodeProcess(p.hp, out code);
    ACC a;
    for (int i = 0; i < 200; i++) { QueryInformationJobObject(j, 1, out a, Marshal.SizeOf(typeof(ACC)), IntPtr.Zero); if (a.ap == 0) break; System.Threading.Thread.Sleep(25); }
    QueryInformationJobObject(j, 1, out a, Marshal.SizeOf(typeof(ACC)), IntPtr.Zero);
    var wall = (DateTime.UtcNow - t0).TotalMilliseconds;
    CloseHandle(p.hp); CloseHandle(p.ht); CloseHandle(j); fin.Dispose(); fnul.Dispose();
    return "{\\"cpuMs\\":" + ((a.tu + a.tk) / 10000) + ",\\"procs\\":" + a.tp + ",\\"wallMs\\":" + (int)wall + ",\\"code\\":" + code + "}";
  }
}`;

function bashPath() {
  for (const f of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']) if (fs.existsSync(f)) return f;
  return null;
}

async function main() {
  const received = [];
  const server = http.createServer((req, res) => { req.resume(); req.on('end', () => { received.push(req.url); res.end('{}'); }); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook chain '));
  for (const f of ['session-hub-hook.js', 'session-hub-hook.ps1']) fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(dir, f));
  const launcher = path.join(dir, 'session-hub-hook.cmd');
  fs.writeFileSync(launcher, hookLauncherContent(electron));
  const ps1 = path.join(dir, 'session-hub-hook.ps1');
  const doubled = p => p.replace(/\\/g, '\\\\');
  // 与 Hub 写进 settings.json 的命令同一个函数生成。
  const psRunner = hookRunner({ CLAUDE_HUB_HOOK_RUNNER: 'powershell' }, { community: true });
  const cmdOld = hookCommand(psRunner, doubled(ps1), 'prompt');
  const cmdNewPs = hookCommand({ name: 'electron', shell: 'powershell' }, doubled(launcher), 'prompt');
  const cmdNewBash = hookCommand({ name: 'electron', shell: 'bash' }, doubled(launcher), 'prompt');
  // CLI 起外壳的方式：PowerShell 用 -NoProfile -Command；bash 用 -c。
  const psShell = c => `powershell.exe -NoProfile -NonInteractive -Command "${c.replace(/"/g, '\\"')}"`;
  const bash = bashPath();
  const bashShell = c => `"${bash}" -c '${c.replace(/'/g, `'\\''`)}'`;
  const variants = { 'ps-old': psShell(cmdOld), 'ps-new': psShell(cmdNewPs) };
  if (bash) { variants['bash-old'] = bashShell(cmdOld); variants['bash-new'] = bashShell(cmdNewBash); }
  const ca = arg('codeagent', '');
  if (ca) {
    const caN = Number(arg('ca-n', 3));
    for (const [name, mk] of [['ca-old', ev => hookCommand(psRunner, doubled(ps1), ev)], ['ca-new', ev => hookCommand({ name: 'electron', shell: bash ? 'bash' : 'powershell' }, doubled(launcher), ev)]]) {
      const hooks = {};
      for (const [e, a] of [['SessionStart', 'session-start'], ['UserPromptSubmit', 'prompt'], ['Stop', 'stop'], ['SessionEnd', 'session-end']]) hooks[e] = [{ matcher: '', hooks: [{ type: 'command', command: mk(a), timeout: 20 }] }];
      const file = path.join(dir, name + '-settings.json');
      fs.writeFileSync(file, JSON.stringify({ hooks }, null, 2));
      variants[name] = `"${process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe'}" /d /s /c ""${ca}" --skip-safe-check --settings "${file}" -p "reply with the single word ok""`;
    }
    variants.__caN = caN;
  }
  const harness = path.join(dir, 'harness.ps1');
  const payload = path.join(dir, 'payload.json');
  fs.writeFileSync(payload, JSON.stringify({ session_id: 'cc-1', hook_event_name: 'UserPromptSubmit', prompt: '实测一句话', cwd: 'C:\\work', transcript_path: 'C:\\t\\a.jsonl' }));
  const caN = variants.__caN || 0; delete variants.__caN;
  const names = Object.keys(variants).filter(n => !n.startsWith('ca-'));
  const caNames = Object.keys(variants).filter(n => n.startsWith('ca-'));
  fs.writeFileSync(harness, `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
${CS}
'@
$cmds = @{}
${names.concat(caNames).map(n => `$cmds['${n}'] = '${variants[n].replace(/'/g, "''")}'`).join('\n')}
$rows = @()
for ($i = 0; $i -lt ${N}; $i++) { foreach ($n in @(${names.map(n => `'${n}'`).join(',')})) { $r = [JobRun]::Run($cmds[$n], '${payload.replace(/'/g, "''")}') | ConvertFrom-Json; $rows += [pscustomobject]@{ variant = $n; cpuMs = $r.cpuMs; procs = $r.procs; wallMs = $r.wallMs; code = $r.code; error = $r.error } } }
for ($i = 0; $i -lt ${caN}; $i++) { foreach ($n in @(${caNames.map(n => `'${n}'`).join(',') || "''"})) { if (-not $n) { continue }; $r = [JobRun]::Run($cmds[$n], '${payload.replace(/'/g, "''")}') | ConvertFrom-Json; $rows += [pscustomobject]@{ variant = $n; cpuMs = $r.cpuMs; procs = $r.procs; wallMs = $r.wallMs; code = $r.code; error = $r.error } } }
$rows | ConvertTo-Json -Compress
`, 'utf8');
  const env = { ...process.env, CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_TOKEN: 'tok', CLAUDE_HUB_PORT: String(server.address().port) };
  delete env.ELECTRON_RUN_AS_NODE;
  const ps = await new Promise(resolve => {
    const c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', harness], { windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; c.stdout.on('data', d => { stdout += d; }); c.stderr.on('data', d => { stderr += d; }); c.on('exit', status => resolve({ status, stdout, stderr }));
  });
  server.close();
  let rows;
  try { rows = JSON.parse(ps.stdout.trim()); } catch { console.error(ps.stdout.slice(-1500), ps.stderr.slice(-1500)); process.exit(1); }
  const median = xs => { const s = xs.slice().sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };
  const summary = {};
  for (const n of names.concat(caNames)) {
    const r = rows.filter(x => x.variant === n);
    summary[n] = { n: r.length, cpuMedianMs: median(r.map(x => x.cpuMs)), procsMedian: median(r.map(x => x.procs)), wallMedianMs: median(r.map(x => x.wallMs)), codes: [...new Set(r.map(x => x.code))], errors: r.filter(x => x.error).length };
  }
  const result = { at: new Date().toISOString(), host: os.hostname().slice(0, 3) + '…', cores: os.cpus().length, gitBash: !!bash, commands: { old: cmdOld, newPowerShell: cmdNewPs, newBash: cmdNewBash }, delivered: received.length, expected: rows.length, summary };
  const out = arg('out', path.join(os.tmpdir(), `hook-shell-chain-${Date.now()}.json`));
  fs.writeFileSync(out, JSON.stringify({ ...result, rows }, null, 2));
  console.log('SUMMARY ' + JSON.stringify(result));
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}
main().catch(e => { console.error(e); process.exit(1); });
