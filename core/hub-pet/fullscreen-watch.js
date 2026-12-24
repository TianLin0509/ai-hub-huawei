'use strict';
// 只核对当前前台窗口与所在显示器的完整边界，不用系统「请勿打扰」状态：演示模式并不等于前台全屏。
// 隐藏的 PowerShell 每 3 秒回报一次；读取失败、进程退出或读数超时都恢复桌宠。
// 脚本用 -EncodedCommand 传入，兼容 app.asar；窗口与显示器都读物理像素，兼容多屏缩放。
const { spawn } = require('child_process');

// 开会时自动安静（2026-12-11）：顺带看哪些程序正在用麦克风（WASAPI 录音会话里「正在用」的那几个的进程名），
// 会议软件在用麦克风就当在开会——会议软件退到后台、前台在投 PPT 或别的窗口时也算。不录音、不读任何内容，只读进程名。
// 只在 foreground 模式（桌宠自己的这一路）里做；接口调不通时整段跳过，不影响全屏判断。
const MEETING_APPS = Object.freeze(new Set([
  'welink', 'welinkmeeting', 'cloudlink', 'cloudlinkmeeting', 'wemeetapp', 'tencentmeeting',
  'teams', 'ms-teams', 'zoom', 'lync', 'skype', 'feishu', 'lark', 'feishumeeting', 'dingtalk', 'dingtalkmeeting',
  'webex', 'webexhost', 'ciscowebexstart', 'atmgr', 'ciscojabber',
]));
const MIC_TYPE = [
  'using System; using System.Runtime.InteropServices; using System.Text;',
  'namespace HubPetMic {',
  '  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCom {}',
  '  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IMMDeviceEnumerator { [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices); }',
  '  [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IMMDeviceCollection { [PreserveSig] int GetCount(out uint count); [PreserveSig] int Item(uint index, out IMMDevice device); }',
  '  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IMMDevice { [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); }',
  '  [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IAudioSessionManager2 { [PreserveSig] int GetAudioSessionControl(IntPtr a, int b, out IntPtr c); [PreserveSig] int GetSimpleAudioVolume(IntPtr a, int b, out IntPtr c); [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator e); }',
  '  [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IAudioSessionEnumerator { [PreserveSig] int GetCount(out int n); [PreserveSig] int GetSession(int i, [MarshalAs(UnmanagedType.IUnknown)] out object s); }',
  '  [ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IAudioSessionControl2 { [PreserveSig] int GetState(out int state); [PreserveSig] int GetDisplayName(IntPtr p); [PreserveSig] int SetDisplayName(IntPtr a, IntPtr b);',
  '    [PreserveSig] int GetIconPath(IntPtr p); [PreserveSig] int SetIconPath(IntPtr a, IntPtr b); [PreserveSig] int GetGroupingParam(IntPtr p); [PreserveSig] int SetGroupingParam(IntPtr a, IntPtr b);',
  '    [PreserveSig] int RegisterAudioSessionNotification(IntPtr p); [PreserveSig] int UnregisterAudioSessionNotification(IntPtr p);',
  '    [PreserveSig] int GetSessionIdentifier(IntPtr p); [PreserveSig] int GetSessionInstanceIdentifier(IntPtr p); [PreserveSig] int GetProcessId(out uint pid); }',
  '  public static class Mic {',
  '    public static string ActivePids() {',
  '      var sb = new StringBuilder(); object enumObj = new MMDeviceEnumeratorCom(); var en = (IMMDeviceEnumerator)enumObj; IMMDeviceCollection col;',
  '      if (en.EnumAudioEndpoints(1, 1, out col) != 0 || col == null) { Marshal.ReleaseComObject(enumObj); return ""; }',
  '      uint n; col.GetCount(out n); Guid iid = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");',
  '      for (uint i = 0; i < n; i++) { IMMDevice dev; if (col.Item(i, out dev) != 0 || dev == null) continue; object o = null;',
  '        try { if (dev.Activate(ref iid, 23, IntPtr.Zero, out o) != 0 || o == null) continue; IAudioSessionEnumerator se;',
  '          if (((IAudioSessionManager2)o).GetSessionEnumerator(out se) != 0 || se == null) continue; int c; se.GetCount(out c);',
  '          for (int k = 0; k < c; k++) { object so; if (se.GetSession(k, out so) != 0 || so == null) continue;',
  '            try { var ctl = (IAudioSessionControl2)so; int st; ctl.GetState(out st); uint pid; ctl.GetProcessId(out pid); if (st == 1 && pid != 0) sb.Append(pid).Append(\' \'); }',
  '            finally { Marshal.ReleaseComObject(so); } }',
  '          Marshal.ReleaseComObject(se); }',
  '        finally { if (o != null) Marshal.ReleaseComObject(o); Marshal.ReleaseComObject(dev); } }',
  '      Marshal.ReleaseComObject(col); Marshal.ReleaseComObject(enumObj); return sb.ToString().Trim(); } } }',
];

function buildScript(parentPid, intervalSec, { foreground = false } = {}) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "Add-Type -Namespace HubPet -Name Fg -UsingNamespace System.Text -MemberDefinition '" + [
      '[StructLayout(LayoutKind.Sequential)] public struct RECT { public int L; public int T; public int R; public int B; }',
      '[StructLayout(LayoutKind.Sequential)] public struct MONITORINFO { public int cbSize; public RECT Monitor; public RECT Work; public uint Flags; }',
      '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
      '[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);',
      '[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);',
      '[DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);',
      '[DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);',
      '[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
      '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);',
      '[DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);',
      '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetMonitorInfo(IntPtr h, ref MONITORINFO info);',
      '[DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);',
      '[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);',
      '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
    ].join(' ') + "'",
    'try { if (-not [HubPet.Fg]::SetProcessDpiAwarenessContext([IntPtr](-4))) { [void][HubPet.Fg]::SetProcessDPIAware() } } catch { try { [void][HubPet.Fg]::SetProcessDPIAware() } catch {} }',
    "$lastW = ''",
    ...(foreground ? [
      "$micOk = $true; $lastM = ''",
      "try { Add-Type -TypeDefinition @'",
      ...MIC_TYPE,
      "'@ } catch { $micOk = $false }",
    ] : []),
    'while ($true) {',
    '  if (-not (Get-Process -Id ' + Number(parentPid) + ' -ErrorAction SilentlyContinue)) { exit 0 }',
    '  $f = "F unknown"; $w = "W unknown"',
    '  try {',
    '    $h = [HubPet.Fg]::GetForegroundWindow()',
    '    if ($h -eq [IntPtr]::Zero -or [HubPet.Fg]::IsIconic($h) -or -not [HubPet.Fg]::IsWindowVisible($h)) { $f = "F desk"; $w = "W desk" }',
    '    else {',
    '      $sb = New-Object System.Text.StringBuilder 256',
    '      if ([HubPet.Fg]::GetClassName($h, $sb, 256) -le 0) { throw "window class unavailable" }',
    "      if ($sb.ToString() -in @('Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd')) { $f = 'F desk'; $w = 'W desk' }",
    // Win11 的 Alt+Tab 切换器、任务视图是铺满整屏的系统浮层，按下就成了前台：不算全屏（2026-12-05 同事反馈「时隐时现」）。
    "      elseif ($sb.ToString() -in @('XamlExplorerHostIslandWindow', 'MultitaskingViewFrame', 'TaskSwitcherWnd', 'ForegroundStaging')) { $f = 'F shell'; $w = 'W unknown' }",
    '      else {',
    '        $r = New-Object HubPet.Fg+RECT',
    '        if (-not [HubPet.Fg]::GetWindowRect($h, [ref]$r)) { throw "window rect unavailable" }',
    '        $w = "W win $($r.L) $($r.T) $($r.R) $($r.B)"',
    // DWM 边界去掉窗口不可见的缩放边框；不可用时退回 GetWindowRect。
    '        $frame = New-Object HubPet.Fg+RECT',
    '        if ([HubPet.Fg]::DwmGetWindowAttribute($h, 9, [ref]$frame, 16) -eq 0) { $r = $frame }',
    '        $monitor = [HubPet.Fg]::MonitorFromWindow($h, 0)',
    '        $mi = New-Object HubPet.Fg+MONITORINFO; $mi.cbSize = [Runtime.InteropServices.Marshal]::SizeOf($mi)',
    '        if ($monitor -eq [IntPtr]::Zero -or -not [HubPet.Fg]::GetMonitorInfo($monitor, [ref]$mi)) { throw "monitor unavailable" }',
    // 用完整屏幕 Monitor，不用扣掉任务栏的 Work；普通最大化不算全屏。
    '        $m = $mi.Monitor',
    '        $f = "F win $($r.L) $($r.T) $($r.R) $($r.B) $($m.L) $($m.T) $($m.R) $($m.B)"',
    // 普通最大化（带标题栏或可拉伸边框）不算全屏：任务栏设成自动隐藏时，最大化窗口的可见边界正好等于整块屏幕，
    // 以前会被当成全屏，桌宠一切到最大化窗口就躲到边上、切走又回来（2026-12-05 同事反馈「时隐时现」）。
    // 真全屏（浏览器 F11、PPT 放映、视频全屏）都去掉了标题栏和边框，照旧算。
    '        $st = [HubPet.Fg]::GetWindowLong($h, -16)',
    '        if ([HubPet.Fg]::IsZoomed($h) -and ((($st -band 0x00C00000) -eq 0x00C00000) -or (($st -band 0x00040000) -ne 0))) { $f = "F max $($r.L) $($r.T) $($r.R) $($r.B)" }',
    '      }',
    '      if ($h -ne [HubPet.Fg]::GetForegroundWindow()) { $f = "F unknown"; $w = "W unknown" }',
    '    }',
    '  } catch { $f = "F unknown"; $w = "W unknown" }',
    // 每轮都有全屏读数，主进程能判断常驻进程是否失去响应。
    '  [Console]::Out.WriteLine($f); [Console]::Out.Flush()',
    ...(foreground ? ['  if ($w -ne $lastW) { [Console]::Out.WriteLine($w); [Console]::Out.Flush(); $lastW = $w }'] : []),
    // M 行：正在用麦克风的进程名（小写、去重、空格隔开），变了才报；接口调不通报 M ?。
    ...(foreground ? [
      '  $m = "M ?"',
      '  if ($micOk) { try { $names = @(); foreach ($p in ([HubPetMic.Mic]::ActivePids() -split " ")) { if ($p) { try { $names += (Get-Process -Id ([int]$p) -ErrorAction Stop).ProcessName.ToLowerInvariant() } catch {} } }; $m = ("M " + (($names | Sort-Object -Unique) -join " ")).TrimEnd() } catch { $m = "M ?" } }',
      '  if ($m -ne $lastM) { [Console]::Out.WriteLine($m); [Console]::Out.Flush(); $lastM = $m }',
    ] : []),
    '  Start-Sleep -Seconds ' + Number(intervalSec),
    '}',
  ].join('\n');
}

// F win：窗口四边 + 所在显示器四边；只容忍 1 个物理像素的舍入误差。
function fullscreenMonitorRect(text) {
  const p = text.split(/\s+/);
  if (p.length !== 10 || p[0] !== 'F' || p[1] !== 'win') return null;
  const v = p.slice(2).map(Number);
  if (!v.every(Number.isSafeInteger)) return null;
  const [l, t, r, b, ml, mt, mr, mb] = v;
  if (r <= l || b <= t || mr <= ml || mb <= mt || v.slice(0, 4).some((n, i) => Math.abs(n - v[i + 4]) > 1)) return null;
  return { x: ml, y: mt, width: mr - ml, height: mb - mt };
}

function isFullscreenLine(text) { return fullscreenMonitorRect(text) !== null; }

function encode(script) { return Buffer.from(script, 'utf16le').toString('base64'); }

function createFullscreenWatch({ onChange, onSample, platform = process.platform, spawnFn = spawn, intervalSec = 3, logger = console, foreground = false,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout } = {}) {
  let child = null, fullscreen = false, fg = null, stopped = true, staleTimer = null, lastRect = null, mic = null;
  function setFullscreen(next, monitorRect = null) {
    const changed = next !== fullscreen;
    fullscreen = next;
    try {
      if (changed) onChange?.(next, monitorRect);
      onSample?.(next, monitorRect);
    } catch (error) { logger.warn?.('[hub-pet] fullscreen handler', error.message); }
  }
  function clearStale() { if (staleTimer !== null) clearTimeoutFn(staleTimer); staleTimer = null; }
  function reset() { clearStale(); fg = null; lastRect = null; mic = null; setFullscreen(false); }
  function handleLine(line) {
    const text = String(line).trim();
    if (text === 'M' || text.startsWith('M ')) {
      const rest = text.slice(1).trim();
      mic = rest === '?' ? null : rest.split(/\s+/).filter(n => /^[\w.\- ]{1,64}$/.test(n)).map(n => n.toLowerCase());
      return;
    }
    if (text.startsWith('W ')) {
      const p = text.split(/\s+/);
      if (p[1] === 'win' && p.length === 6) {
        const [l, t, r, b] = p.slice(2).map(Number);
        fg = [l, t, r, b].every(Number.isFinite) && r > l && b > t ? { kind: 'win', rect: { x: l, y: t, width: r - l, height: b - t }, at: Date.now() } : { kind: 'unknown', at: Date.now() };
      } else fg = { kind: p[1] === 'desk' ? 'desk' : 'unknown', at: Date.now() };
      return;
    }
    // Alt+Tab 切换器、任务视图当前台（F shell）：沿用上一次的全屏判断。真全屏里按 Alt+Tab 不让桌宠先弹出来再躲回去，
    // 平时按 Alt+Tab 也不躲（2026-12-05 复审 P2-1）。
    if (text === 'F shell') setFullscreen(fullscreen, fullscreen ? lastRect : null);
    else { const monitorRect = fullscreenMonitorRect(text); lastRect = monitorRect; setFullscreen(monitorRect !== null, monitorRect); }
    if (child) {
      clearStale();
      staleTimer = setTimeoutFn(() => { staleTimer = null; fg = null; mic = null; setFullscreen(false); }, Math.max(15000, intervalSec * 3000));
      staleTimer?.unref?.();
    }
  }

  function start() {
    if (platform !== 'win32' || child) return false;
    stopped = false;
    try {
      child = spawnFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encode(buildScript(process.pid, intervalSec, { foreground }))], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) { logger.warn?.('[hub-pet] fullscreen watch unavailable:', error.message); child = null; reset(); return false; }
    const me = child;
    let buf = '', err = '';
    child.stdout.on('data', chunk => {
      if (child !== me || stopped) return;
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { handleLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    child.stderr.on('data', chunk => { if (err.length < 2000) err += chunk.toString('utf8'); });
    child.on('error', error => {
      logger.warn?.('[hub-pet] fullscreen watch error:', error.message);
      if (child === me) { child = null; reset(); try { me.kill(); } catch (_) {} }
    });
    child.on('exit', code => {
      if (child !== me) return;
      child = null;
      if (!stopped) logger.warn?.('[hub-pet] fullscreen watch exited', code, err.trim().slice(0, 300));
      reset();
    });
    return true;
  }

  function stop() {
    stopped = true;
    const me = child; child = null;
    if (me) { try { me.kill(); } catch (_) {} }
    reset();
  }

  return { start, stop, isFullscreen: () => fullscreen, isRunning: () => !!child,
    // 正在用麦克风的进程名（小写）；读不到（没在跑、接口调不通）为空数组。
    micApps: () => (mic ? mic.slice() : []),
    micKnown: () => mic !== null,
    // 有会议软件在用麦克风：当在开会。
    micMeeting: () => !!mic && mic.some(n => MEETING_APPS.has(n)), foreground: () => (fg ? { ...fg, ...(fg.rect ? { rect: { ...fg.rect } } : {}) } : null), _handleLine: handleLine };
}

module.exports = { MEETING_APPS, buildScript, createFullscreenWatch, encode, isFullscreenLine };
