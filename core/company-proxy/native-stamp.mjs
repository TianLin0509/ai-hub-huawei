// First-time signer stamp, read the way CodeAgent itself produces it (proven on the company machine by the
// prototype's native run): run the CodeAgent CLI once with CODEAGENT_SIGNER_LOG=1 and a fresh TEMP/TMP, wait for
// the first complete "SnapEngineSigner created:" line in <TEMP>\codeagent_signer.log, take the digits after
// "win32-x64-" as the stamp, stop the CLI, write "<version>\n<stamp>\n" into the Hub signer cache.
//
// Why not the adapter's own probe: on the company machine it ran 16 s (its 15 s kill), init() still returned true
// and no cache appeared (Q-1106-08 r3). Its CLI run gets no prompt on stdin within that window and inherits the
// caller's CodeAgent session variables; here those variables are removed. The first prompt is given on stdin;
// the existing no-log retry passes a positional prompt so startup checks cannot consume its input.
//
// Window: Node's windowsHide gives the child CREATE_NO_WINDOW, i.e. no console at all, and any console program the
// CLI then starts without its own hiding (cmd /c ...) gets a brand-new, visible console. The CLI therefore owns a
// hidden console on a private desktop (see PRIVATE_DESKTOP_CS). The first attempt uses CreateProcess directly;
// a no-log failure may retry Start-Process -WindowStyle Hidden inside another private desktop. Ordinary children
// share the hidden console; detached helpers still stay off the user's desktop. The window test measures both.
//
// The report carries diagnostic facts and, on failure, at most 20 redacted stderr lines.
// The stamp, signer log and unredacted CLI output never leave this module except the stamp into its cache.
import { baseVersion } from './version-format.mjs';
import { createRequire } from 'node:module';
// 命令行所在的安装目录：旧布局 bin 的上一层，新布局 versions\<版本>\bin 的上三层（Issue #850）。
const cliPath = createRequire(import.meta.url)('./codeagent-cli-path.cjs');
const modelPin = createRequire(import.meta.url)('./codeagent-model-pin.cjs');
const { installRootOf } = cliPath;
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdir, writeFile, rename, rm, lstat, open, readdir } from 'node:fs/promises';
import { join, dirname, basename, isAbsolute, sep } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { randomBytes } from 'node:crypto';
import { retainNativeRuntime, describeNativeRuntimeMiss, snapshotInstallTemp } from './native-signer.mjs';
import { restoreInheritedProxyEnv } from './inherited-proxy-env.mjs';

export const STAMP_LOG = 'codeagent_signer.log';
export const STAMP_FILE = 'codeagent-version-stamp';
const MARKER = 'SnapEngineSigner created:';
const ARCH = 'win32-x64-';
const MAX_LOG_BYTES = 1024 * 1024;
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const TASKKILL = 'C:\\Windows\\System32\\taskkill.exe';
// The CLI's own "no model, use --model" hint; the probe prompt asks for a fixed token, so an answer never contains it.
const MODEL_HINT = /--model\b/;

// Keep the feedback-equivalent credential rules here: this module also runs from
// app.asar.unpacked, where its parent directory has no hub-feedback.js.
const PROBE_SECRETS = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <已隐去>'],
  [/\b(sk|pk|rk|ghp|gho|github_pat|xox[abp])[-_][A-Za-z0-9_-]{12,}/g, '<密钥已隐去>'],
  [/\b(api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|xauth[-_]?token|mtoken|token|secret|password|passwd|pwd|cookie|authorization|口令|密码)((?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)[^\s"',;]{4,}/gi, '$1$2<已隐去>'],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<邮箱>'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/g, '<令牌已隐去>'],
];
function redactProbeLine(line, env) {
  let safe = line;
  for (const [pattern, replacement] of PROBE_SECRETS) safe = safe.replace(pattern, replacement);
  const home = env.USERPROFILE || env.HOME || homedir();
  let user = env.USERNAME || env.USER;
  if (!user) { try { user = userInfo().username; } catch {} }
  if (home) for (const variant of [home, home.replace(/\\/g, '/'), home.replace(/\\/g, '\\\\')]) {
    if (variant.length > 3) safe = safe.split(variant).join('~');
  }
  if (user?.length >= 3) safe = safe.replace(new RegExp(user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '<用户>');
  return safe;
}

// Remove profile names from arbitrary Windows/Unix paths and long ID strings.
// The complete JSON array stays within 4 KiB, including escapes and UTF-8 text,
// so the feedback collector can retain both attempts without losing a long line.
function stderrPreview(text, { env = process.env } = {}) {
  const raw = String(text || ''), source = raw.slice(0, 32 * 1024).split(/\r?\n/);
  if (source.at(-1) === '') source.pop();
  let truncated = raw.length > 32 * 1024 || source.length > 20;
  const lines = [];
  for (const line of source.slice(0, 20)) {
    let safe = redactProbeLine(line, env);
    safe = safe.replace(/((?:\b[A-Za-z]:)?[\\/]{1,4}(?:Users|Documents and Settings)[\\/]{1,4})[^\\/"\r\n]+/gi, '$1<用户>')
      .replace(/(\/(?:home|Users)\/)[^/"\r\n]+/g, '$1<用户>')
      .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '<令牌片段已隐去>')
      .replace(/\d{8,}/g, '<数字已隐去>');
    if (safe.length > 512) { safe = safe.slice(0, 512); truncated = true; }
    if (!safe) continue;
    const fits = value => Buffer.byteLength(JSON.stringify([...lines, value])) <= 4096;
    if (!fits(safe)) {
      truncated = true;
      let low = 0, high = safe.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (fits(safe.slice(0, middle))) low = middle; else high = middle - 1;
      }
      const kept = safe.slice(0, low).replace(/[\uD800-\uDBFF]$/, '');
      if (kept) lines.push(kept);
      break;
    }
    lines.push(safe);
  }
  return { lines, truncated };
}

export function sanitizeProbeStderr(text, options) {
  return stderrPreview(text, options).lines;
}

const RUNTIME_QUERY = [
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
  "$ErrorActionPreference='Stop';try{",
  '$p=Get-Process -Id ([int]$env:HUB_STAMP_QUERY_PID) -ErrorAction Stop',
  "if($p.Path -ine $env:HUB_STAMP_QUERY_EXE){throw 'CLI_MISMATCH'}",
  // CodeAgent 会再起一个同名的工作进程（绿区 1.2615.02.05 实测），签名运行库可能加载在那里：先看自己起的这个，
  // 没有再看它的子孙里、程序在同一安装目录下的。都没有这一对时，回报加载了哪些像签名运行库的文件（#3061、#3110）。
  '$script:seen=@()',
  'function Find-Pair($modules){',
  "$dll=@($modules|Where-Object {$_.ModuleName -ieq 'libsnap_engine.dll'})",
  "$ffi=@($modules|Where-Object {$_.ModuleName -ieq 'koffi.node'})",
  'if($dll.Count -eq 1 -and $ffi.Count -eq 1){@{dll=$dll[0].FileName;ffi=$ffi[0].FileName}|ConvertTo-Json -Compress;exit 0}',
  "$script:seen+=@($modules|Where-Object {$_.ModuleName -match 'snap|koffi|signer|\\.node$'}|ForEach-Object {[string]$_.FileName})}",
  'Find-Pair @($p.Modules)',
  // 系统进程查询坏了也要把已经看到的线索带回去。
  '$rows=@();try{$rows=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,ExecutablePath,CreationDate)}catch{}',
  '$todo=@($rows|Where-Object {$_.ProcessId -eq $p.Id});$done=@{}',
  'while($todo.Count){$next=@();foreach($row in $todo){if($done[$row.ProcessId]){continue};$done[$row.ProcessId]=1',
  'foreach($kid in $rows){if($kid.ParentProcessId -ne $row.ProcessId -or $kid.CreationDate -lt $row.CreationDate){continue};$next+=$kid',
  'if($kid.ExecutablePath -and $kid.ExecutablePath.StartsWith($env:HUB_STAMP_QUERY_ROOT,[StringComparison]::OrdinalIgnoreCase)){',
  '$q=Get-Process -Id $kid.ProcessId -ErrorAction SilentlyContinue;if($q){Find-Pair @($q.Modules)}}}};$todo=$next}',
  '@{seen=@($script:seen|Select-Object -Unique -First 12)}|ConvertTo-Json -Compress',
  '}catch{exit 1}',
].join(';');

export function loadedFileShape(file, { root = '', temp = '', env = process.env } = {}) {
  const parts = String(file).split(/[\\/]/), low = String(file).toLowerCase(), under = base => !!base && low.startsWith(String(base).toLowerCase().replace(/[\\/]*$/, '\\'));
  const where = under(temp) ? 'probe-temp' : under(root) ? 'install' : under(env.TEMP) ? 'user-temp' : under(env.LOCALAPPDATA) ? 'local-appdata'
    : under(env.APPDATA) ? 'roaming-appdata' : under(env.USERPROFILE) ? 'user-home' : under(env.ProgramData) ? 'program-data' : 'other';
  // 上一级目录就是安装根或 TEMP 本身时不记：那个名字可能是用户名或工号。
  const base = where === 'probe-temp' ? temp : where === 'install' ? root : '';
  const depth = base ? parts.length - String(base).replace(/[\\/]*$/, '').split(/[\\/]/).length : 0;
  return { where, dir: depth > 1 ? (parts.at(-2) || '').slice(0, 80) : '', name: (parts.at(-1) || '').slice(0, 80) };
}

// This exact PID was returned by our launcher. Inspect only that live CLI and
// return its pair in-process; never publish module paths in status or logs.
export function queryLoadedRuntime({ pid, cliExe, spawnImpl = nodeSpawn, timeoutMs = 8000, onSeen = null } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || typeof cliExe !== 'string') return Promise.resolve(null);
  return new Promise(resolve => {
    let child, timer, output = '', settled = false;
    const done = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    try {
      child = spawnImpl(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', RUNTIME_QUERY], {
        windowsHide: true, shell: false, detached: false, stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, HUB_STAMP_QUERY_PID: String(pid), HUB_STAMP_QUERY_EXE: cliExe, HUB_STAMP_QUERY_ROOT: installRootOf(cliExe).replace(/[\\/]*$/, '\\') },
      });
    } catch { done(null); return; }
    timer = setTimeout(() => { try { child.kill(); } catch {} done(null); }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      if (settled) return;
      output += chunk.toString('utf8');
      if (output.length > 8192) { try { child.kill(); } catch {} done(null); }
    });
    child.once('error', () => done(null));
    child.once('close', code => {
      if (code !== 0 || settled) { done(null); return; }
      try {
        const value = JSON.parse(output.trim());
        // 找到文件名对的一对也报：位置不合规被拒收时，失败记录里要看得出它在哪（审查 2026-12-24 A1）。
        const seen = (Array.isArray(value?.seen) ? value.seen : [value?.dll, value?.ffi]).filter(file => typeof file === 'string');
        if (seen.length) onSeen?.(seen);
        if (value && typeof value.dll === 'string' && typeof value.ffi === 'string') { done(value); return; }
        done(null);
      } catch { done(null); }
    });
  });
}

// Variables the CLI must not inherit: Hub/proxy internals, and a surrounding CodeAgent / Claude Code session
// (a CLI started inside another one attaches to it instead of starting its own signer).
const DROP_EXACT = new Set(['CODEAGENT3_X_AUTH_TOKEN', 'CODEAGENT3_CONFIG_DIR', 'CODEAGENT3_LAUNCHER_PID', 'CODEAGENT_SIGNER_LOG',
  'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'TEMP', 'TMP', 'CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT']);
const DROP_PREFIX = /^(CLAUDE_HUB_|CODEAGENT_HUB_|AI_HUB_|[A-Z]+_BRIDGE_)/; // Hub and its relay helpers

export function cliEnvironment(base, { temp, configDir }) {
  const env = {}; let dropped = 0;
  for (const [key, value] of Object.entries(restoreInheritedProxyEnv({ ...(base || {}) }))) {
    const name = key.toUpperCase();
    if (DROP_EXACT.has(name) || DROP_PREFIX.test(name)) { dropped++; continue; }
    if (typeof value === 'string') env[key] = value;
  }
  Object.assign(env, { CODEAGENT_SIGNER_LOG: '1', TEMP: temp, TMP: temp });
  if (configDir) env.CODEAGENT3_CONFIG_DIR = configDir;
  return { env, dropped };
}

// Windows command-line quoting (CommandLineToArgvW rules); empty arguments stay "".
export function quoteArg(arg) {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg;
  let out = '"', slashes = 0;
  for (const ch of arg) {
    if (ch === '\\') { slashes++; continue; }
    if (ch === '"') { out += '\\'.repeat(slashes * 2 + 1) + '"'; slashes = 0; continue; }
    out += '\\'.repeat(slashes) + ch; slashes = 0;
  }
  return out + '\\'.repeat(slashes * 2) + '"';
}

// 模型写在 --settings 文件里（settingsContent），不带 --model：--model 会把它写进用户账号的默认模型（12-23 绿区实测）。
// modelFlag 只用于「文件里的模型没被认」后的重试（旧版 CLI），那时由 probeNativeStampOnce 跑完比对后写回。
export function cliArguments({ mcp, settings, model, prompt, skipSafeCheck = false, modelFlag = false, minimal = false, omitFlags = null }) {
  if (minimal) {
    return ['--print', ...(model && modelFlag ? ['--model', model] : []), ...(prompt ? [prompt] : [])];
  }
  const omit = omitFlags instanceof Set ? omitFlags : new Set(Array.isArray(omitFlags) ? omitFlags : []);
  const pairs = [
    ['--print'],
    ['--output-format', 'text'],
    ['--no-session-persistence'],
    ['--permission-mode', 'default'],
    ['--tools', ''],
    ['--strict-mcp-config'],
    ['--mcp-config', mcp],
    ['--settings', settings],
    ['--setting-sources', ''],
    ['--disable-slash-commands'],
    ...(model && modelFlag ? [['--model', model]] : []),
    ...(skipSafeCheck ? [['--skip-safe-check']] : []),
  ];
  const args = [];
  for (const item of pairs) {
    if (omit.has(item[0])) continue;
    args.push(...item);
  }
  if (prompt) args.push(prompt);
  return args;
}
export const settingsContent = model => JSON.stringify(model ? { model } : {});

// Private desktop: the hidden console covers the CLI and every child that shares its console, but not a helper the
// CLI starts without any console (detached, or a GUI-type program) which then starts a console program: Windows
// gives that program a new console window, shown (company v4: one visible conhost.exe in the proxy's tree, timing
// dependent). The CLI is therefore started on a desktop of its own that is never displayed; every process it starts
// inherits that desktop, so no window of the tree can reach the user's screen. Started with CreateProcess (console
// still hidden, standard handles redirected to the same files). If this cannot be compiled or started (e.g. a
// restricted PowerShell language mode), the private launch fails closed. A hidden console on the user's desktop
// is not a safe fallback for a detached helper. Explicit privateDesktop:false remains only for controlled tests.
const PRIVATE_DESKTOP_CS = String.raw`using System; using System.Runtime.InteropServices; using System.Text;
public static class HubStampLaunch {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct SI { public int cb; public string reserved; public string desktop; public string title;
    public int x, y, xSize, ySize, xChars, yChars, fill, flags; public short show, reserved2; public IntPtr reserved3, stdIn, stdOut, stdErr; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr process, thread; public int pid, tid; }
  [StructLayout(LayoutKind.Sequential)] struct SA { public int length; public IntPtr descriptor; public bool inherit; }
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, int flags, uint access, IntPtr sa);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string app, StringBuilder line, IntPtr pa, IntPtr ta, bool inherit, int flags, IntPtr env, string cwd, ref SI si, out PI pi);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, ref SA sa, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out int code);
  static IntPtr desk = IntPtr.Zero; static PI child;
  static IntPtr Open(string path, bool write, ref SA sa) {
    IntPtr h = CreateFileW(path, write ? 0x40000000u : 0x80000000u, 1, ref sa, write ? 2u : 3u, 0x80, IntPtr.Zero);
    if (h == new IntPtr(-1)) throw new Exception("file");
    return h;
  }
  public static int Start(string exe, string argLine, string cwd, string input, string output, string error) {
    string name = "HubStamp" + Guid.NewGuid().ToString("N");
    desk = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000u, IntPtr.Zero);
    if (desk == IntPtr.Zero) throw new Exception("desktop");
    SA sa = new SA(); sa.length = Marshal.SizeOf(sa); sa.inherit = true;
    IntPtr i = Open(input, false, ref sa), o = Open(output, true, ref sa), e = Open(error, true, ref sa);
    SI si = new SI(); si.cb = Marshal.SizeOf(si); si.desktop = "WinSta0\\" + name;
    si.flags = 0x101; si.show = 0; si.stdIn = i; si.stdOut = o; si.stdErr = e; // STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW, SW_HIDE
    StringBuilder line = new StringBuilder("\"" + exe + "\" " + argLine);
    bool ok = CreateProcessW(exe, line, IntPtr.Zero, IntPtr.Zero, true, 0x10, IntPtr.Zero, cwd, ref si, out child); // CREATE_NEW_CONSOLE
    CloseHandle(i); CloseHandle(o); CloseHandle(e);
    if (!ok) { CloseDesktop(desk); desk = IntPtr.Zero; throw new Exception("start"); }
    CloseHandle(child.thread);
    return child.pid;
  }
  public static int Wait() {
    WaitForSingleObject(child.process, 0xFFFFFFFF); int code; GetExitCodeProcess(child.process, out code);
    CloseHandle(child.process); if (desk != IntPtr.Zero) CloseDesktop(desk); return code;
  }
}`;

// The retry keeps the same private desktop boundary, but lets Start-Process create
// the CLI's hidden console. Only the real CLI PID/exit code are written into the
// small protocol file; the surrounding PowerShell PID is never reported as CLI.
// 中文 Windows 的 PowerShell 5.1 会把「正在准备首次使用模块。」等进度、错误按 GBK 写进 host-stderr.txt（C25）：
// 先关进度流，输出编码设成 UTF-8；读取侧另有 GBK 回退（见 decodeLogText）。
const PRIVATE_START_PROCESS = [
  "$ProgressPreference='SilentlyContinue'",
  'try{[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)}catch{}',
  "$ErrorActionPreference='Stop'",
  '$exe=$env:HUB_STAMP_CLIENT_EXE;$argLine=$env:HUB_STAMP_CLIENT_ARGS;$cwd=$env:HUB_STAMP_CLIENT_CWD;$in=$env:HUB_STAMP_CLIENT_IN;$out=$env:HUB_STAMP_CLIENT_OUT;$err=$env:HUB_STAMP_CLIENT_ERR;$protocol=$env:HUB_STAMP_CLIENT_PROTOCOL',
  "foreach($n in 'HUB_STAMP_CLIENT_EXE','HUB_STAMP_CLIENT_ARGS','HUB_STAMP_CLIENT_CWD','HUB_STAMP_CLIENT_IN','HUB_STAMP_CLIENT_OUT','HUB_STAMP_CLIENT_ERR','HUB_STAMP_CLIENT_PROTOCOL'){Remove-Item -LiteralPath ('Env:'+$n) -ErrorAction SilentlyContinue}",
  'function Report($state){[IO.File]::WriteAllText($protocol,($state|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))}',
  'try{$p=Start-Process -FilePath $exe -ArgumentList $argLine -WorkingDirectory $cwd -WindowStyle Hidden -PassThru -RedirectStandardInput $in -RedirectStandardOutput $out -RedirectStandardError $err}catch{Report @{started=$false;startFailed=$true};throw}',
  '$null=$p.Handle;Report @{started=$true;pid=$p.Id;exitCode=$null}',
  '$p.WaitForExit();Report @{started=$true;pid=$p.Id;exitCode=$p.ExitCode};exit 0',
].join(';');

// Paths, the argument line and the C# source reach PowerShell through variables (removed again before the CLI
// starts), so no path text is spliced into the script.
const LAUNCHER = [
  "$ErrorActionPreference='Stop'",
  '$exe=$env:HUB_STAMP_EXE;$argLine=$env:HUB_STAMP_ARGS;$cwd=$env:HUB_STAMP_CWD;$in=$env:HUB_STAMP_IN;$out=$env:HUB_STAMP_OUT;$err=$env:HUB_STAMP_ERR;$cs=$env:HUB_STAMP_CS;$retry=$env:HUB_STAMP_PRIVATE_RETRY;$hostExe=$env:HUB_STAMP_HOST_EXE;$hostArgs=$env:HUB_STAMP_HOST_ARGS;$hostOut=$env:HUB_STAMP_HOST_OUT;$hostErr=$env:HUB_STAMP_HOST_ERR;$protocol=$env:HUB_STAMP_PROTOCOL',
  "foreach($n in 'HUB_STAMP_EXE','HUB_STAMP_ARGS','HUB_STAMP_CWD','HUB_STAMP_IN','HUB_STAMP_OUT','HUB_STAMP_ERR','HUB_STAMP_CS'){Remove-Item -LiteralPath ('Env:'+$n) -ErrorAction SilentlyContinue}",
  "foreach($n in 'HUB_STAMP_PRIVATE_RETRY','HUB_STAMP_HOST_EXE','HUB_STAMP_HOST_ARGS','HUB_STAMP_HOST_OUT','HUB_STAMP_HOST_ERR','HUB_STAMP_PROTOCOL'){Remove-Item -LiteralPath ('Env:'+$n) -ErrorAction SilentlyContinue}",
  'if($retry){$env:HUB_STAMP_CLIENT_EXE=$exe;$env:HUB_STAMP_CLIENT_ARGS=$argLine;$env:HUB_STAMP_CLIENT_CWD=$cwd;$env:HUB_STAMP_CLIENT_IN=$in;$env:HUB_STAMP_CLIENT_OUT=$out;$env:HUB_STAMP_CLIENT_ERR=$err;$env:HUB_STAMP_CLIENT_PROTOCOL=$protocol}',
  '$id=0;if($cs){try{Add-Type -TypeDefinition $cs -ErrorAction Stop;if($retry){$id=[HubStampLaunch]::Start($hostExe,$hostArgs,$cwd,$in,$hostOut,$hostErr)}else{$id=[HubStampLaunch]::Start($exe,$argLine,$cwd,$in,$out,$err)}}catch{$id=0}}',
  'if($cs -and $id -le 0){[Console]::Out.WriteLine("CLI_START_FAILED");[Console]::Out.WriteLine("CLI_ERROR=PRIVATE_DESKTOP_START_FAILED");exit 3}',
  'if($retry -and $id -gt 0){[Console]::Out.WriteLine("CLI_MODE=private-desktop-start-process");[Console]::Out.WriteLine("HOST_PID="+$id);[Console]::Out.Flush();$code=[HubStampLaunch]::Wait();[Console]::Out.WriteLine("HOST_EXIT="+$code);exit 0}',
  'if($id -gt 0){[Console]::Out.WriteLine("CLI_MODE=private-desktop");[Console]::Out.WriteLine("CLI_PID="+$id);[Console]::Out.Flush();$code=[HubStampLaunch]::Wait();[Console]::Out.WriteLine("CLI_EXIT="+$code);exit 0}',
  'try{$p=Start-Process -FilePath $exe -ArgumentList $argLine -WorkingDirectory $cwd -WindowStyle Hidden -PassThru -RedirectStandardInput $in -RedirectStandardOutput $out -RedirectStandardError $err}catch{[Console]::Out.WriteLine("CLI_START_FAILED");exit 3}',
  '$null=$p.Handle;[Console]::Out.WriteLine("CLI_MODE=hidden-console");[Console]::Out.WriteLine("CLI_PID="+$p.Id);[Console]::Out.Flush()',
  '$p.WaitForExit();[Console]::Out.WriteLine("CLI_EXIT="+$p.ExitCode);exit 0',
].join(';');

/** Parses the signer log text: first complete line with the marker -> { lines, markerMatched, stamp, logVersion }. */
export function parseStampLog(text) {
  const parts = text.split(/\r?\n/);
  const tail = parts.pop();
  const result = { lines: parts.length + (tail ? 1 : 0), markerMatched: false, stamp: null, logVersion: null, incompleteTail: false };
  for (const line of parts) {
    const at = line.indexOf(MARKER); if (at < 0) continue;
    result.markerMatched = true;
    const suffix = line.slice(at + MARKER.length);
    const arch = suffix.indexOf(ARCH); if (arch < 0) continue;
    const stamp = suffix.slice(arch + ARCH.length).match(/^\d{1,64}/)?.[0];
    if (!stamp) continue;
    result.stamp = stamp;
    result.logVersion = suffix.slice(0, arch).match(/(?:^|[^\d.])(\d+\.\d+(?:\.[0-9A-Za-z]+){0,4}(?:-[0-9A-Za-z.]+)?)-$/)?.[1] || null;
    return result;
  }
  if (tail && tail.includes(MARKER)) { result.markerMatched = true; result.incompleteTail = true; }
  return result;
}

// 先按 UTF-8 解（末尾被截断的半个字符不算错）；不是合法 UTF-8 时按 GBK 解（C25：PowerShell 5.1 按系统代码页写的中文）。
const GBK_DECODER = (() => { try { return new TextDecoder('gbk'); } catch { return null; } })();
export function decodeLogText(buffer) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer, { stream: true }); } catch { /* not UTF-8 */ }
  if (GBK_DECODER) { try { return GBK_DECODER.decode(buffer); } catch { /* fall through */ } }
  return Buffer.from(buffer).toString('utf8');
}

async function readLog(file) {
  try {
    const s = await lstat(file);
    if (!s.isFile() || s.isSymbolicLink()) return { exists: true, bytes: s.size, invalid: true };
    const handle = await open(file, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(s.size, MAX_LOG_BYTES));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return { exists: true, bytes: s.size, text: decodeLogText(buffer.subarray(0, bytesRead)) };
    } finally { await handle.close(); }
  } catch (error) { return { exists: error?.code !== 'ENOENT', bytes: 0, invalid: error?.code !== 'ENOENT' }; }
}

// 自适应发现私有探测 TEMP 子目录里的签名日志（最多 3 层真实子目录，防新版把 codeagent_signer.log 挪进子目录或改日志名）。
async function scanPrivateStampLog(tempRoot, { maxDepth = 3, maxDirs = 32 } = {}) {
  let visited = 0;
  const walk = async (dir, depth) => {
    if (depth > maxDepth || visited >= maxDirs) return null;
    visited += 1;
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return null; }
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !/\.log$/i.test(entry.name)) continue;
      if (depth === 0 && entry.name.toLowerCase() === STAMP_LOG) continue;
      const full = join(dir, entry.name);
      const log = await readLog(full);
      if (log.text && log.text.includes(MARKER)) return log;
    }
    if (depth === maxDepth) return null;
    for (const entry of entries) {
      if (visited >= maxDirs) break;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const sub = join(dir, entry.name);
      try { const st = await lstat(sub); if (!st.isDirectory() || st.isSymbolicLink()) continue; } catch { continue; }
      const hit = await walk(sub, depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  return walk(tempRoot, 0);
}

// CodeAgent 1.2616 起签名日志不再写进进程的 TEMP，而是追加写到安装目录的公共临时目录
// （<安装根>/temp/codeagent/aimarket-sdk-tmp/codeagent_signer.log，C21）。私有 TEMP 没有日志时，
// 读这些位置在本次启动之后新追加的完整行，只认版本与本机 CodeAgent 一致的签名行（别的版本、别的进程的普通行都跳过）。
// 同一安装、同一版本的签名值相同，所以别的同版本 CodeAgent 写的行也对；但签名运行库要从自己起的 CLI 身上取，见主循环。
const SHARED_LOG_SEGMENTS = ['temp', 'codeagent', 'aimarket-sdk-tmp'];
const SHARED_MAX_PER_POLL = 8 * MAX_LOG_BYTES;

export function sharedStampLogs(cliExe) { return sharedStampLogEntries(cliExe).map(entry => entry.file); }

// 每份公共日志连同「校验到哪一级为止」：版本目录下的日志一直校验到安装根以下（含 versions 与 versions\<版本> 两层，C25 P2-3）。
function sharedStampLogEntries(cliExe) {
  const clean = String(cliExe || '').trim().replace(/^"|"$/g, '').replace(/[\\/]+$/, '');
  if (!clean || !isAbsolute(clean)) return [];
  let root = '';
  try { root = installRootOf(clean); } catch { root = ''; }
  let exeDir = dirname(clean);
  if (basename(exeDir).toLowerCase() === 'bin') exeDir = dirname(exeDir);
  const out = [], seen = new Set();
  const under = (dir, top) => !!top && dir.toLowerCase().startsWith(top.replace(/[\\/]+$/, '').toLowerCase() + sep);
  for (const base of [root, exeDir]) {
    if (!base || !isAbsolute(base)) continue;
    const file = join(base, ...SHARED_LOG_SEGMENTS, STAMP_LOG);
    if (seen.has(file.toLowerCase())) continue;
    seen.add(file.toLowerCase()); out.push({ file, stop: under(base, root) ? root : base });
  }
  return out;
}

// 安装根以下每一级都得是真目录（不跟随目录链接），日志本身是普通文件；返回日志的 bigint 状态，不合格返回 null。
// stop 是安装根（或旧布局的程序目录），它本身不校验，与 C21 一致。
async function sharedLogStat(file, stop) {
  try {
    const top = (stop || dirname(dirname(dirname(dirname(file))))).replace(/[\\/]+$/, '').toLowerCase();
    for (let dir = dirname(file); dir.toLowerCase() !== top; dir = dirname(dir)) {
      if (dirname(dir) === dir) return null;
      const d = await lstat(dir);
      if (!d.isDirectory() || d.isSymbolicLink()) return null;
    }
    const s = await lstat(file, { bigint: true });
    return s.isFile() && !s.isSymbolicLink() ? s : null;
  } catch { return null; }
}

/** 一行一行找版本对得上的签名行（版本读不出的不认）。 */
function matchSharedStamp(text, expectedVersion) {
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes(MARKER)) continue;
    const parsed = parseStampLog(line + '\n');
    if (parsed.stamp && parsed.logVersion && baseVersion(parsed.logVersion) === baseVersion(expectedVersion)) {
      return { stamp: parsed.stamp, logVersion: parsed.logVersion };
    }
  }
  return null;
}

async function sharedLogCursors(cliExe) {
  const cursors = [];
  for (const { file, stop } of sharedStampLogEntries(cliExe)) {
    const s = await sharedLogStat(file, stop);
    cursors.push({ file, stop, ino: s ? s.ino : null, offset: s ? Number(s.size) : 0, rest: Buffer.alloc(0), hit: null, readBytes: 0 });
  }
  return cursors;
}

/** 读游标之后新追加的部分，游标随读推进；换了文件（文件号变了或变小）从头读；半行留到下次。 */
async function pollSharedLog(cursor, expectedVersion) {
  const s = await sharedLogStat(cursor.file, cursor.stop);
  if (!s) return null;
  const size = Number(s.size);
  if ((cursor.ino !== null && s.ino !== cursor.ino) || size < cursor.offset) { cursor.offset = 0; cursor.rest = Buffer.alloc(0); }
  cursor.ino = s.ino;
  if (size <= cursor.offset) return null;
  let handle;
  try { handle = await open(cursor.file, 'r'); } catch { return null; }
  try {
    let budget = SHARED_MAX_PER_POLL;
    while (cursor.offset < size && budget > 0) {
      const buffer = Buffer.alloc(Math.min(size - cursor.offset, MAX_LOG_BYTES, budget));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, cursor.offset);
      if (bytesRead <= 0) break;
      cursor.offset += bytesRead; budget -= bytesRead; cursor.readBytes += bytesRead;
      const data = Buffer.concat([cursor.rest, buffer.subarray(0, bytesRead)]);
      const nl = data.lastIndexOf(0x0a);
      cursor.rest = nl < 0 ? data : data.subarray(nl + 1);
      if (cursor.rest.length > MAX_LOG_BYTES) cursor.rest = Buffer.alloc(0);
      const hit = nl < 0 ? null : matchSharedStamp(data.subarray(0, nl + 1).toString('utf8'), expectedVersion);
      if (hit) return hit;
    }
  } catch { /* 读失败当这次没有 */ } finally { await handle.close().catch(() => {}); }
  return null;
}

const killTree = (spawnImpl, pid) => new Promise(resolve => {
  if (!Number.isSafeInteger(pid) || pid <= 0) { resolve(false); return; }
  let killer;
  try { killer = spawnImpl(TASKKILL, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore' }); }
  catch { resolve(false); return; }
  const timer = setTimeout(() => resolve(false), 3000);
  killer.once?.('error', () => { clearTimeout(timer); resolve(false); });
  killer.once?.('close', code => { clearTimeout(timer); resolve(code === 0); });
});

/**
 * One CLI run -> { ok, report, stamp? }. report: { ran, cliStarted, cliExitCode, stoppedBy ('stamp'|'exit'|'timeout'|'start-failed'),
 * logExists, logBytes, logLines, markerMatched, stampParsed, logVersionStatus, envDropped, consoleMode, elapsedMs, error }.
 * Options: cliExe, configDir (CodeAgent's data dir), expectedVersion, workRoot (an existing Hub-owned directory),
 * timeoutMs, model (optional), env (base environment), spawnImpl / powershell (tests).
 * now / waitFor inject a clock and a bounded wait for deterministic timeout tests.
 */
const waitForExit = (closed, ms) => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  closed.then(() => { clearTimeout(timer); resolve(); });
});

async function probeNativeStampOnce({ cliExe, configDir, expectedVersion, workRoot, timeoutMs = 45_000, model = '',
  env = process.env, spawnImpl = nodeSpawn, powershell = POWERSHELL, pollMs = 250, privateDesktop = true, nativeRuntimeDir,
  fallbackFfi = '', minimalArgs = false, omitFlags = null, installTempBefore = null,
  now = Date.now, waitFor = waitForExit, modelFlag = false } = {}, privateStartProcess = false) {
  const started = now();
  const installRoot = cliExe ? installRootOf(cliExe) : '';
  const beforeInstallTemp = installTempBefore || (nativeRuntimeDir && installRoot ? await snapshotInstallTemp(installRoot) : null);
  const report = { model: model || '', ran: true, cliStarted: false, cliExitCode: null, stoppedBy: null, logExists: false, logBytes: 0, logLines: 0,
    markerMatched: false, stampParsed: false, logVersionStatus: 'unknown', envDropped: 0, consoleMode: 'unknown',
    tempCategory: 'hub-work-temp', elapsedMs: 0, error: null, stderrPreview: [], stderrPreviewTruncated: false,
    hostStderrPreview: [], hostStderrPreviewTruncated: false };
  const dir = join(workRoot, 'native-stamp-' + Date.now().toString(36) + '-' + randomBytes(3).toString('hex'));
  const temp = join(dir, 'temp'), cwd = join(dir, 'cwd');
  await mkdir(temp, { recursive: true }); await mkdir(cwd, { recursive: true });
  const mcp = join(dir, 'empty-mcp.json'), settings = join(dir, 'settings.json');
  await writeFile(mcp, JSON.stringify({ mcpServers: {} }), { flag: 'wx' });
  await writeFile(settings, settingsContent(model), { flag: 'wx' });
  const promptFile = join(dir, 'prompt.txt');
  const prompt = `Reply with exactly STAMP_${randomBytes(6).toString('hex')} and nothing else. Do not use tools.`;
  // A CLI startup safety check may consume file-backed stdin before --print
  // reads it. Keep the proven first launch unchanged; its existing no-log retry
  // supplies a positional prompt and skips that check only in this owned, empty
  // scratch cwd with tools/MCP disabled. Empty stdin avoids duplicate prompts.
  // Both launches stay on private desktops.
  const positionalPrompt = privateStartProcess || minimalArgs || (Array.isArray(omitFlags) && omitFlags.length > 0);
  await writeFile(promptFile, positionalPrompt ? '' : prompt + '\n', { flag: 'wx' });
  const { env: childEnv, dropped } = cliEnvironment(env, { temp, configDir });
  // 和官方入口壳一致的证书与代理（安装目录 custom\cert.pem 等；用户已设的证书保留，C2）。
  try { cliPath.applyWrapperEnv(childEnv, installRootOf(cliExe)); } catch { /* 读不到壳照旧 */ }
  report.envDropped = dropped;
  const logFile = join(temp, STAMP_LOG);
  const shared = expectedVersion ? await sharedLogCursors(cliExe) : [];
  // 带 --model 的重试（旧版不认文件里的模型）跑完只在默认模型正好变成这个值时写回原值（core/company-proxy/codeagent-model-pin.cjs）。
  const modelGuard = model && modelFlag ? modelPin.guardAccountModel({ model, configDir }) : null;
  const launcherEnv = { ...childEnv, HUB_STAMP_EXE: cliExe, HUB_STAMP_ARGS: cliArguments({ mcp, settings, model, modelFlag, minimal: minimalArgs, omitFlags,
    ...(positionalPrompt ? { prompt, ...(privateStartProcess && !minimalArgs ? { skipSafeCheck: true } : {}) } : {}) }).map(quoteArg).join(' '),
    HUB_STAMP_CWD: cwd, HUB_STAMP_IN: promptFile, HUB_STAMP_OUT: join(dir, 'cli-stdout.txt'), HUB_STAMP_ERR: join(dir, 'cli-stderr.txt'), ...(privateDesktop ? { HUB_STAMP_CS: PRIVATE_DESKTOP_CS } : {}) };
  if (privateStartProcess) Object.assign(launcherEnv, {
    HUB_STAMP_PRIVATE_RETRY: '1', HUB_STAMP_HOST_EXE: powershell,
    HUB_STAMP_HOST_ARGS: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(PRIVATE_START_PROCESS, 'utf16le').toString('base64')].map(quoteArg).join(' '),
    HUB_STAMP_HOST_OUT: join(dir, 'host-stdout.txt'), HUB_STAMP_HOST_ERR: join(dir, 'host-stderr.txt'), HUB_STAMP_PROTOCOL: join(dir, 'cli-process.json'),
  });

  let launcher, cliPid = null, hostPid = null, launcherClosed = false, stdoutText = '';
  const closed = new Promise(resolve => {
    try {
      launcher = spawnImpl(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', LAUNCHER],
        { windowsHide: true, shell: false, detached: false, stdio: ['ignore', 'pipe', 'ignore'], env: launcherEnv });
    } catch { launcherClosed = true; report.error = 'CLI_START_FAILED'; resolve(); return; }
    launcher.stdout?.on('data', chunk => {
      stdoutText = (stdoutText + chunk.toString('utf8')).slice(-4096);
      const pid = stdoutText.match(/CLI_PID=(\d+)/); if (pid) { cliPid = Number(pid[1]); report.cliStarted = true; }
      const exit = stdoutText.match(/CLI_EXIT=(-?\d+)/); if (exit) report.cliExitCode = Number(exit[1]);
      const host = stdoutText.match(/HOST_PID=(\d+)/); if (host) { hostPid = Number(host[1]); report.hostStarted = true; }
      const hostExit = stdoutText.match(/HOST_EXIT=(-?\d+)/); if (hostExit) report.hostExitCode = Number(hostExit[1]);
      if (stdoutText.includes('CLI_START_FAILED')) report.error = 'CLI_START_FAILED';
      if (stdoutText.includes('CLI_ERROR=PRIVATE_DESKTOP_START_FAILED')) report.launchFailure = 'private-desktop';
      const mode = stdoutText.match(/CLI_MODE=(private-desktop-start-process|private-desktop|hidden-console)(?:\r?\n|$)/); if (mode) report.consoleMode = mode[1];
    });
    launcher.once('error', () => { launcherClosed = true; report.error = report.error || 'CLI_START_FAILED'; resolve(); });
    launcher.once('close', () => { launcherClosed = true; resolve(); });
  });

  let parsed = null;
  const checkProtocol = async () => {
    if (!privateStartProcess) return;
    const protocol = await readLog(launcherEnv.HUB_STAMP_PROTOCOL);
    if (protocol.text === undefined || protocol.bytes > 4096) return;
    try {
      const state = JSON.parse(protocol.text.replace(/^\uFEFF/, ''));
      if (state.startFailed === true) report.error = 'CLI_START_FAILED';
      if (state.started === true && Number.isSafeInteger(state.pid) && state.pid > 0) {
        cliPid = state.pid; report.cliStarted = true;
        if (Number.isInteger(state.exitCode)) report.cliExitCode = state.exitCode;
      }
    } catch { /* The owned helper may be replacing its small protocol file. */ }
  };
  const check = async () => {
    await checkProtocol();
    let log = await readLog(logFile);
    if (!log.exists) {
      const nested = await scanPrivateStampLog(temp);
      if (nested) log = nested;
    }
    report.logExists = log.exists; report.logBytes = log.bytes;
    if (!log.exists) {
      // 公共日志只在找到版本对得上的签名行时才算「有日志」；别的进程的普通行不影响无日志诊断与重试（审查 P1-3）。
      for (const cursor of shared) if (!cursor.hit) cursor.hit = await pollSharedLog(cursor, expectedVersion);
      const hitCursor = shared.find(cursor => cursor.hit), hit = hitCursor?.hit;
      if (!hit) { delete report.logSource; return false; }
      report.logExists = true; report.logSource = 'install-temp'; report.logBytes = hitCursor.readBytes; // C25 P2-4
      parsed = { lines: 1, markerMatched: true, stamp: hit.stamp, logVersion: hit.logVersion, incompleteTail: false };
      report.logLines = 1; report.markerMatched = true;
      return true;
    }
    report.logSource = 'private-temp';
    if (log.text === undefined) return false;
    parsed = parseStampLog(log.text);
    report.logLines = parsed.lines; report.markerMatched = parsed.markerMatched;
    return !!parsed.stamp;
  };
  const deadline = started + timeoutMs;
  const loadedSeenSet = new Set();
  const mergeSeen = files => {
    for (const file of Array.isArray(files) ? files : []) {
      if (typeof file === 'string' && file) loadedSeenSet.add(file);
    }
  };
  const currentSeen = () => [...loadedSeenSet];
  const computeLogVersionStatus = () => (parsed?.logVersion
    ? (baseVersion(parsed.logVersion) === baseVersion(expectedVersion) ? 'matched' : 'mismatch')
    : 'unknown');
  const makeInstallTempProbe = () => ({
    beforeSnapshot: beforeInstallTemp,
    expectedVersion,
    logVersionMatched: computeLogVersionStatus() === 'matched',
    getLoadedSeen: () => currentSeen(),
  });
  const onRetained = info => { if (info?.retainedFrom) report.retainedFrom = info.retainedFrom; };
  // 查询超时不超过剩余预算（至少 1 秒），超时后不会再拖 8 秒（C25 P2-1）。
  const retain = (versionOwn = '', installTempProbe = null) => retainNativeRuntime(temp, nativeRuntimeDir, { codeagentDir: installRoot, versionOwn, fallbackFfi, expectedVersion, installTempProbe, onRetained,
    loadRuntime: async () => (await queryLoadedRuntime({ pid: cliPid, cliExe, spawnImpl, onSeen: mergeSeen, timeoutMs: Math.min(8000, Math.max(1000, deadline - now())) })) || (loadedSeenSet.size ? { seen: currentSeen() } : null) });
  let retainTriedAt = -Infinity;
  while (true) {
    if (await check()) {
      // 公共日志里的签名行可能是别的同版本 CodeAgent 写的，而签名运行库要从自己起的 CLI 身上取：
      // 等自己的 CLI 起来、运行库取到了再停；取不到就接着等，直到 CLI 退出或超时（审查 P1-1）。
      if (report.logSource !== 'install-temp' || !nativeRuntimeDir) { report.stoppedBy = 'stamp'; break; }
      // 节流 500 ms、从上次查询结束算：CLI 加载运行库后很快退出时也不错过（C25 P2-1）。
      // 同时传入 cliExe 与 installTempProbe：若 CLI 进程树已加载唯一一对 install-temp 运行库（如 1.2616.02 复用已解出的运行库），趁进程仍存活立刻保留。
      if (cliPid && now() < deadline && now() - retainTriedAt >= 500) {
        try { await retain(cliExe, makeInstallTempProbe()); report.nativeRuntimeRetained = true; report.stoppedBy = 'stamp'; break; } catch { /* CLI 还没加载运行库 */ }
        retainTriedAt = now();
      }
    }
    if (launcherClosed) { await check(); report.stoppedBy = report.error === 'CLI_START_FAILED' || !report.cliStarted ? 'start-failed' : 'exit'; break; }
    if (now() >= deadline) { report.stoppedBy = 'timeout'; break; }
    await waitFor(closed, pollMs);
  }
  const stamp = parsed?.stamp || null;
  report.stampParsed = !!stamp;
  if (stamp) report.logVersionStatus = computeLogVersionStatus();
  if (!stamp && !report.error) {
    report.error = !report.cliStarted ? 'CLI_START_FAILED' : report.stoppedBy === 'timeout' ? 'CLI_TIMEOUT'
      : !report.logExists ? 'LOG_MISSING' : parsed?.incompleteTail ? 'LOG_INCOMPLETE' : report.markerMatched ? 'STAMP_NOT_PARSED' : 'MARKER_MISSING';
  }
  if (stamp && report.logVersionStatus === 'mismatch') report.error = 'STAMP_VERSION_MISMATCH';
  let ok = !!stamp && report.logVersionStatus !== 'mismatch';
  const retainErrCode = err => (err?.code === 'SIGNER_NATIVE_FILES_MISSING' ? 'SIGNER_NATIVE_FILES_MISSING' : 'SIGNER_INIT_CACHE_WRITE');
  // 等运行库等到超时的，循环里已经查过，不再多查一次（C25 P2-1）。
  if (ok && nativeRuntimeDir && !report.nativeRuntimeRetained && report.stoppedBy === 'timeout' && retainTriedAt > -Infinity) {
    try { await retainNativeRuntime(temp, nativeRuntimeDir, { codeagentDir: installRoot, versionOwn: cliExe, fallbackFfi, installTempProbe: makeInstallTempProbe(), onRetained }); report.nativeRuntimeRetained = true; }
    catch (err) { ok = false; report.nativeRuntimeRetained = false; report.error = retainErrCode(err); }
  } else if (ok && nativeRuntimeDir && !report.nativeRuntimeRetained) {
    // Keep the pair while the CLI still owns it: shutdown may remove its extracted
    // files. Some installations load the pair directly from their own bin folder.
    try {
      await retain(cliExe, makeInstallTempProbe());
      report.nativeRuntimeRetained = true;
    }
    catch (err) { ok = false; report.nativeRuntimeRetained = false; report.error = retainErrCode(err); }
  }
  // 找不到签名运行库：记下实际看到的目录名和文件名（只有名字），失败提示据此说清是换了位置、换了文件名，还是只是时机不对（#3061）。
  if (report.error === 'SIGNER_NATIVE_FILES_MISSING') {
    try { report.nativeMiss = await describeNativeRuntimeMiss({ codeagentDir: installRootOf(cliExe), tempDir: temp }); } catch { /* 只影响提示 */ }
    // CLI 里实际加载了哪些像签名运行库的文件：只记位置类别、上一级目录名和文件名，不记完整路径。
    const loadedSeen = currentSeen();
    if (report.nativeMiss && loadedSeen.length) report.nativeMiss.loaded = loadedSeen.slice(0, 12).map(file => loadedFileShape(file, { root: installRootOf(cliExe), temp }));
  }
  // A signer log can arrive after this poll already observed a missing protocol.
  // Refresh the owned retry protocol before falling back to killing its host tree.
  if (privateStartProcess && !cliPid) await checkProtocol();
  let treeStopped = false;
  if (!launcherClosed) {
    const firstCliPid = cliPid;
    if (cliPid) treeStopped = await killTree(spawnImpl, cliPid);
    else if (hostPid) treeStopped = await killTree(spawnImpl, hostPid);
    await waitFor(closed, 3000);
    // 重试模式的 CLI 进程号写在协议文件里，收尾等待期间才写出的也要读到再结束（C25 P2-2）。
    if (privateStartProcess && !cliPid) await checkProtocol();
    if (!launcherClosed) {
      if (hostPid) treeStopped = await killTree(spawnImpl, hostPid) || treeStopped;
      // 等待期间才报上来的 CLI 进程号也要结束，不然启动器一关它就成了孤儿（审查 P1-1）。
      if (cliPid && cliPid !== firstCliPid) treeStopped = await killTree(spawnImpl, cliPid) || treeStopped;
      try { launcher?.kill(); } catch { /* gone */ }
    }
  }
  await checkProtocol();
  report.cleanupConfirmed = treeStopped || launcherClosed && (!report.cliStarted || Number.isInteger(report.cliExitCode));
  if (modelGuard) report.accountModel = modelGuard.finish();
  report.elapsedMs = now() - started;
  if (!ok) {
    const stderr = await readLog(launcherEnv.HUB_STAMP_ERR);
    const preview = stderrPreview(stderr.text, { env });
    report.stderrPreview = preview.lines; report.stderrPreviewTruncated = preview.truncated || stderr.bytes > MAX_LOG_BYTES;
    // CodeAgent 1.2615.02.05 with no usable model prints a hint naming --model (stdout) and exits 1 without a signer log.
    if (!stamp && report.cliStarted && report.stoppedBy === 'exit' && !report.logExists) {
      const stdout = await readLog(launcherEnv.HUB_STAMP_OUT);
      if (MODEL_HINT.test(String(stdout.text || '').slice(0, 8192)) || MODEL_HINT.test(String(stderr.text || '').slice(0, 8192))) report.error = 'CLI_MODEL_REJECTED';
    }
    if (!stamp && report.cliStarted && report.stoppedBy === 'exit' &&
      preview.lines.some(line => line.includes('Input must be provided either through stdin or as a prompt argument when using --print'))) {
      report.error = 'CLI_INPUT_MISSING';
    }
    if (privateStartProcess) {
      const hostStderr = await readLog(launcherEnv.HUB_STAMP_HOST_ERR);
      const hostPreview = stderrPreview(hostStderr.text, { env });
      report.hostStderrPreview = hostPreview.lines; report.hostStderrPreviewTruncated = hostPreview.truncated || hostStderr.bytes > MAX_LOG_BYTES;
    }
  }
  // Our own scratch directory: removed after success (it holds the CLI answer and the log); kept after a failure
  // for local troubleshooting (never sent anywhere).
  if (ok) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  // 失败时保留现场排查，但写了模型的设置文件不留（12-23 审查）。
  else if (model) await rm(settings, { force: true }).catch(() => {});
  return ok ? { ok, report, stamp } : { ok, report };
}

// Retry only the normal private-desktop probe when it failed without a signer
// log. The alternative launcher remains on another private desktop. Each attempt
// keeps the existing bounded timeout; the first tree must be stopped first.
const UNKNOWN_FLAG_STDERR = /unknown (?:option|argument|flag)|unrecognized (?:option|argument|flag)|unexpected argument|invalid option/i;

function extractRejectedFlags(lines = []) {
  const out = new Set();
  for (const line of lines) {
    if (!UNKNOWN_FLAG_STDERR.test(line)) continue;
    for (const m of String(line).matchAll(/--[a-z0-9][a-z0-9-]*/gi)) {
      const flag = m[0].toLowerCase();
      if (flag !== '--print') out.add(flag);
    }
  }
  return [...out];
}

export async function probeNativeStamp(options = {}) {
  const now = options.now || Date.now;
  const started = now();
  const installTempBefore = options.installTempBefore
    || (options.nativeRuntimeDir && options.cliExe ? await snapshotInstallTemp(installRootOf(options.cliExe)) : null);
  const baseOptions = installTempBefore ? { ...options, installTempBefore } : options;
  const first = await probeNativeStampOnce(baseOptions);
  first.report.cliRuns = first.report.cliStarted ? 1 : 0;
  // 若首轮就因新版删改 CLI flag 报 unknown option 秒退：优先只剔除报错点名的参数（保留 --no-session-persistence / --tools "" 等隔离开关），点不出参数名才退回极简 --print。
  const firstUnknownFlag = !first.ok && first.report.cliStarted && first.report.logExists === false && first.report.cleanupConfirmed
    && (first.report.stderrPreview || []).some(line => UNKNOWN_FLAG_STDERR.test(line));
  if (first.ok || (!firstUnknownFlag && (options.privateDesktop === false || first.report.consoleMode !== 'private-desktop')) || !first.report.cliStarted || first.report.logExists !== false) return first;
  if (!first.report.cleanupConfirmed) { first.report.retrySuppressed = 'cleanup-unconfirmed'; return first; }
  // The first model was rejected: the retry names the next candidate. An older CLI may ignore the model in the
  // settings file, so the retry also passes --model; the account default is then restored if the CLI rewrote it.
  const rejected = first.report.error === 'CLI_MODEL_REJECTED';
  const model = rejected && options.fallbackModel ? options.fallbackModel : options.model;
  if (firstUnknownFlag) {
    const omit = extractRejectedFlags(first.report.stderrPreview);
    const useMinimal = omit.length === 0;
    const needModelFlag = useMinimal || omit.includes('--settings');
    const retried = await probeNativeStampOnce({ ...baseOptions, model, minimalArgs: useMinimal, omitFlags: omit, modelFlag: !!(model && needModelFlag) });
    const attempts = [{ ...first.report }, { ...retried.report }];
    retried.report = { ...retried.report, retried: true, minimalArgsFallback: true, ...(omit.length ? { omittedFlags: omit } : {}), attempts,
      cliRuns: attempts.reduce((count, report) => count + (report.cliStarted ? 1 : 0), 0), elapsedMs: now() - started };
    return retried;
  }
  const second = await probeNativeStampOnce({ ...baseOptions, model, privateDesktop: true, modelFlag: rejected }, true);
  const attempts = [{ ...first.report }, { ...second.report }];
  const secondLines = [...(second.report.stderrPreview || []), ...(second.report.hostStderrPreview || [])];
  const secondUnknownFlag = !second.ok && second.report.cliStarted && second.report.logExists === false && second.report.cleanupConfirmed
    && secondLines.some(line => UNKNOWN_FLAG_STDERR.test(line));
  const leftMs = (options.timeoutMs ?? 45_000) - (now() - started);
  if (secondUnknownFlag && leftMs >= 5_000) {
    const omit = extractRejectedFlags(secondLines);
    const useMinimal = omit.length === 0;
    const needModelFlag = useMinimal || omit.includes('--settings');
    const third = await probeNativeStampOnce({ ...baseOptions, timeoutMs: leftMs, model, privateDesktop: true, minimalArgs: useMinimal, omitFlags: omit, modelFlag: !!(model && needModelFlag) }, true);
    attempts.push({ ...third.report });
    third.report = { ...third.report, retried: true, minimalArgsFallback: true, ...(omit.length ? { omittedFlags: omit } : {}), attempts,
      cliRuns: attempts.reduce((count, report) => count + (report.cliStarted ? 1 : 0), 0), elapsedMs: now() - started };
    return third;
  }
  // 首选与备选模型都被拒（如 settings.json 残留已下线的 1017 且默认模型无权限，而目录里有 1214）：
  // 在剩余预算允许时最多补试 1 个额外候选模型，避免因前 2 个模型下线/无权限直接卡在 CLI_MODEL_REJECTED。
  const extraModels = [options.fallbackModel, ...(Array.isArray(options.extraModels) ? options.extraModels : [])]
    .filter(m => typeof m === 'string' && m.trim());
  const nextModel = !second.ok && second.report.error === 'CLI_MODEL_REJECTED' && second.report.cleanupConfirmed && leftMs >= 5_000
    ? extraModels.find(m => ![options.model, model].some(tried => String(tried || '').toLowerCase() === m.toLowerCase())) : '';
  if (nextModel) {
    const third = await probeNativeStampOnce({ ...baseOptions, timeoutMs: leftMs, model: nextModel, privateDesktop: true, modelFlag: true }, true);
    attempts.push({ ...third.report });
    third.report = { ...third.report, retried: true, attempts,
      cliRuns: attempts.reduce((count, report) => count + (report.cliStarted ? 1 : 0), 0), elapsedMs: now() - started };
    return third;
  }
  second.report = { ...second.report, retried: true, attempts,
    cliRuns: attempts.reduce((count, report) => count + (report.cliStarted ? 1 : 0), 0), elapsedMs: now() - started };
  return second;
}

/** Writes "<version>\n<stamp>\n" into cacheDir (atomic replace) -> path category for the report. */
export async function writeStampCache(cacheDir, version, stamp) {
  if (!/^\d{1,64}$/.test(stamp) || !/^\d[0-9A-Za-z.+-]{0,40}$/.test(version)) throw Object.assign(new Error('STAMP_INVALID'), { code: 'STAMP_INVALID' });
  await mkdir(cacheDir, { recursive: true });
  const file = join(cacheDir, STAMP_FILE), part = file + '.' + randomBytes(3).toString('hex') + '.part';
  await writeFile(part, `${version}\n${stamp}\n`, { encoding: 'utf8', flag: 'wx' });
  await rename(part, file);
  return 'hub-signer-cache';
}

export const configDirOf = credentialFile => (credentialFile ? dirname(credentialFile) : '');
