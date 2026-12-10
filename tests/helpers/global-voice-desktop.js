'use strict';
// 测试专用：真实桌面上的目标窗口操作（等前台窗口、读文字、截窗口图、关自己开的记事本标签）。每个操作起一次隐藏 PowerShell。
const { spawn } = require('node:child_process');

const CS = String.raw`
using System; using System.Runtime.InteropServices; using System.Text;
public static class GvDesk {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}`;

function ps(body, timeoutMs = 30000) {
  const script = `$ErrorActionPreference='Stop'\nAdd-Type -TypeDefinition @'\n${CS}\n'@\n[void][GvDesk]::SetProcessDPIAware()\nAdd-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Drawing\n${body}`;
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const t = setTimeout(() => { child.kill(); reject(new Error('powershell timeout')); }, timeoutMs);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    child.on('exit', code => { clearTimeout(t); code === 0 ? resolve(out.trim()) : reject(new Error((err || `exit ${code}`).slice(0, 800))); });
  });
}
const enc = s => Buffer.from(String(s), 'utf8').toString('base64');
const UTF8 = '[Console]::OutputEncoding = [Text.Encoding]::UTF8';

const foreground = async () => JSON.parse(await ps(`$h=[GvDesk]::GetForegroundWindow(); $p=0; [void][GvDesk]::GetWindowThreadProcessId($h,[ref]$p); $sb=New-Object Text.StringBuilder 256; [void][GvDesk]::GetWindowText($h,$sb,256); ${UTF8}; @{hwnd=[string]$h.ToInt64(); pid=$p; title=$sb.ToString()} | ConvertTo-Json -Compress`));
// 等某个进程名的顶层窗口成为前台（新启动的程序会自己拿到前台）
async function waitForeground(match, timeoutMs = 20000) {
  for (const end = Date.now() + timeoutMs; Date.now() < end;) {
    const fg = await foreground().catch(() => null);
    if (fg && match(fg)) return fg;
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error('等待前台窗口超时');
}
// 读窗口里的文字（UI Automation：先找 Document / Edit 控件的 TextPattern / ValuePattern）
const readText = hwnd => ps(`${UTF8}
$root=[Windows.Automation.AutomationElement]::FromHandle([IntPtr]${Number(hwnd)})
$c=New-Object Windows.Automation.OrCondition((New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Document)),(New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Edit)))
$el=$root.FindFirst([Windows.Automation.TreeScope]::Descendants,$c)
if(-not $el){''; exit 0}
$tp=$null; if($el.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern,[ref]$tp)){ $tp.DocumentRange.GetText(-1) } else { $vp=$null; if($el.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$vp)){ $vp.Current.Value } }`);
// 把窗口所在区域截下来（真实屏幕像素）
const shotWindow = (hwnd, file) => ps(`$r=New-Object GvDesk+RECT; [void][GvDesk]::GetWindowRect([IntPtr]${Number(hwnd)},[ref]$r)
$w=$r.R-$r.L; $h=$r.B-$r.T; $bmp=New-Object Drawing.Bitmap $w,$h; $g=[Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($r.L,$r.T,0,0,$bmp.Size)
$bmp.Save([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${enc(file)}')),[Drawing.Imaging.ImageFormat]::Png); "$w x $h"`);
// 记事本收尾：保存自己的临时文件（Ctrl+S）→ 关掉这个标签（Ctrl+W）；窗口里没别的标签就随之关闭，有你自己恢复的标签则窗口保留原样
async function closeNotepadTab(hwnd, inject) {
  const fg = await foreground();
  if (fg.hwnd !== String(hwnd) || !/20261210-gv-notepad-test/.test(fg.title)) return 'skip-not-foreground';
  await inject.run([['down', 0xA2], ['down', 0x53], ['up', 0x53], ['up', 0xA2], ['sleep', 600], ['down', 0xA2], ['down', 0x57], ['up', 0x57], ['up', 0xA2]]);
  await new Promise(r => setTimeout(r, 800));
  // 记事本是本测试启动的（开跑前确认过没在运行）：剩下的只是它自动恢复的、未改动的旧标签，直接关窗口，下次打开照旧恢复
  await ps(`[void][GvDesk]::PostMessage([IntPtr]${Number(hwnd)},0x10,[IntPtr]::Zero,[IntPtr]::Zero)`);
  return 'closed';
}
const processRunning = async name => (await ps(`@(Get-Process -Name '${name}' -ErrorAction SilentlyContinue).Count`)) !== '0';

module.exports = { ps, foreground, waitForeground, readText, shotWindow, closeNotepadTab, processRunning };
