'use strict';
// 会议软件此刻开着哪些窗口（2026-12-24）：用户在桌宠上点了「开始录制」才查一次，用来自动选中会议窗口，
// 并在选不了的时候说清原因（最小化了、开了好几个）。只读进程名、窗口标题、大小和是否最小化，不读窗口内容。
const { spawn } = require('node:child_process');
const { MEETING_EXE } = require('../company-assistant/companion/detect');
const TIMEOUT_MS = 8000, MIN_W = 480, MIN_H = 320;   // 小于这个的多半是会控条、小浮窗（按缩放后的大小算）
const SMALL_W = 240, SMALL_H = 150;   // 一个大窗口都没有时才看：高缩放屏上把会议窗口缩小了，也还是会议窗口

const SCRIPT = [
  "$ErrorActionPreference = 'Stop'", "$ProgressPreference = 'SilentlyContinue'",
  "Add-Type -TypeDefinition @'",
  'using System; using System.Runtime.InteropServices; using System.Text;',
  'namespace HubPetMeeting { public static class W {',
  '  delegate bool EnumProc(IntPtr h, IntPtr l);',
  '  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }',
  '  [StructLayout(LayoutKind.Sequential)] struct PLACE { public int length, flags, showCmd, minX, minY, maxX, maxY, L, T, R, B; }',
  '  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);',
  '  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);',
  '  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);',
  '  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);',
  '  [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr h, ref PLACE p);',
  '  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
  '  public static string List() { var o = new StringBuilder();',
  '    EnumWindows((h, l) => { if (!IsWindowVisible(h)) return true; var t = new StringBuilder(256); if (GetWindowText(h, t, 256) <= 0) return true;',
  '      uint pid; GetWindowThreadProcessId(h, out pid); bool min = IsIconic(h); int w = 0, k = 0; RECT r;',
  '      if (min) { var p = new PLACE(); p.length = Marshal.SizeOf(typeof(PLACE)); if (GetWindowPlacement(h, ref p)) { w = p.R - p.L; k = p.B - p.T; } }',
  '      else if (GetWindowRect(h, out r)) { w = r.R - r.L; k = r.B - r.T; }',
  "      o.Append(h.ToInt64()).Append('|').Append(pid).Append('|').Append(min ? 1 : 0).Append('|').Append(w).Append('|').Append(k).Append('|').Append(Convert.ToBase64String(Encoding.UTF8.GetBytes(t.ToString()))).Append('\\n'); return true; }, IntPtr.Zero);",
  '    return o.ToString(); } } }', "'@",
  '$names = @{}; Get-Process | ForEach-Object { $names[[string]$_.Id] = $_.ProcessName }',
  "foreach ($line in ([HubPetMeeting.W]::List() -split \"`n\")) { if ($line) { $p = $line.Split('|'); Write-Output ('HUBWIN ' + $names[$p[1]] + '|' + $line) } }",
  "Write-Output 'HUBWIN-END'",
].join('\n');

function parseWindows(text) {
  if (!/HUBWIN-END/.test(String(text))) return null;
  const out = [], small = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^HUBWIN ([^|]*)\|(\d+)\|(\d+)\|([01])\|(-?\d+)\|(-?\d+)\|([A-Za-z0-9+/=]*)$/.exec(line.trim());
    if (!m || !MEETING_EXE.test(m[1] + '.exe')) continue;
    const width = Number(m[5]), height = Number(m[6]);
    if (width < SMALL_W || height < SMALL_H) continue;
    (width < MIN_W || height < MIN_H ? small : out).push({ hwnd: m[2], minimized: m[4] === '1', title: Buffer.from(m[7], 'base64').toString('utf8') });
  }
  return out.length ? out : small;
}

// → [{ hwnd, title, minimized }]；读不到返回 null，会议页就只按窗口名选。
function listMeetingWindows({ platform = process.platform, spawnFn = spawn, timeoutMs = TIMEOUT_MS } = {}) {
  if (platform !== 'win32') return Promise.resolve(null);
  return new Promise(resolve => {
    let child, out = '', settled = false, timer;
    const done = value => { if (settled) return; settled = true; clearTimeout(timer); if (value === null && child && child.exitCode == null) { try { child.kill(); } catch { /* 已退出 */ } } resolve(value); };
    try { child = spawnFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { done(null); return; }
    timer = setTimeout(() => done(null), timeoutMs); timer.unref?.();
    child.stdout.setEncoding?.('utf8');
    child.stdout.on('data', chunk => { out += chunk; if (out.length > 512 * 1024) done(null); });
    child.on('error', () => done(null));
    child.on('close', code => done(code === 0 ? parseWindows(out) : null));
  });
}
// 把会议窗口提到最前（用户点了「回到会议」）：最小化的先还原；先置顶再取消，不改它原来的层级设置。
function raiseWindow(hwnd, { platform = process.platform, spawnFn = spawn, timeoutMs = TIMEOUT_MS } = {}) {
  const h = String(hwnd || '');
  if (platform !== 'win32' || !/^\d{1,20}$/.test(h)) return Promise.resolve(false);   // 只接受数字，拼不进命令
  const script = ["$ErrorActionPreference = 'Stop'",
    "Add-Type -Namespace HubPetMeeting -Name Raise -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool IsWindow(IntPtr h); [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr h); [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int n); [DllImport(\"user32.dll\")] public static extern int GetWindowLong(IntPtr h, int i); [DllImport(\"user32.dll\")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int k, uint f); [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h);'",
    `$h = [IntPtr][long]${h}; $w = [HubPetMeeting.Raise]`,
    "if (-not $w::IsWindow($h)) { Write-Output 'GONE'; exit 0 }",
    'if ($w::IsIconic($h)) { [void]$w::ShowWindow($h, 9) }',
    '$top = ($w::GetWindowLong($h, -20) -band 8) -ne 0',
    '[void]$w::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 0x43)',
    'if (-not $top) { [void]$w::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, 0x43) }',
    "[void]$w::SetForegroundWindow($h); Write-Output 'RAISED'"].join('\n');
  return new Promise(resolve => {
    let child, out = '', timer; const done = v => { clearTimeout(timer); resolve(v); };
    try { child = spawnFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { done(false); return; }
    timer = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } done(false); }, timeoutMs); timer.unref?.();
    child.stdout.on('data', d => { out += d; }); child.on('error', () => done(false)); child.on('close', () => done(/RAISED/.test(out)));
  });
}
module.exports = { raiseWindow, listMeetingWindows, parseWindows, SCRIPT };
