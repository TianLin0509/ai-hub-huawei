'use strict';
// 测试专用：用隐藏 PowerShell 模拟按键（带 0x4756 标记，只有测试模式的键盘助手才认），并可查询前台窗口与空闲时长。
const { spawn } = require('node:child_process');

const CS = String.raw`
using System; using System.Runtime.InteropServices; using System.Threading;
public static class GvInject {
  [StructLayout(LayoutKind.Sequential)] struct MI { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KI { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct U { [FieldOffset(0)] public MI mi; [FieldOffset(0)] public KI ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public U u; }
  [StructLayout(LayoutKind.Sequential)] struct LII { public uint size, time; }
  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] i, int size);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LII l);
  public static void Key(int vk, bool up) { INPUT[] a = new INPUT[1]; a[0].type = 1; a[0].u.ki.vk = (ushort)vk; a[0].u.ki.flags = up ? 2u : 0u; if (vk == 0xA3 || vk == 0x5C) a[0].u.ki.flags |= 1; a[0].u.ki.extra = new IntPtr(0x4756); SendInput(1, a, Marshal.SizeOf(typeof(INPUT))); }
  public static void RawUp(int vk) { INPUT[] a = new INPUT[1]; a[0].type = 1; a[0].u.ki.vk = (ushort)vk; a[0].u.ki.flags = 2; SendInput(1, a, Marshal.SizeOf(typeof(INPUT))); }
  public static uint IdleMs() { LII l = new LII(); l.size = 8; GetLastInputInfo(ref l); return (uint)Environment.TickCount - l.time; }
}`;

// steps: [['down', vk], ['sleep', ms], ['up', vk], ...]
function run(steps) {
  const body = steps.map(([op, v]) => op === 'sleep' ? `Start-Sleep -Milliseconds ${Number(v)}` : op === 'idle' ? '[Console]::Out.WriteLine([GvInject]::IdleMs())' : op === 'rawup' ? `[GvInject]::RawUp(${Number(v)})`
    : `[GvInject]::Key(${Number(v)}, $${op === 'up' ? 'true' : 'false'})`).join('\n');
  const script = `$ErrorActionPreference='Stop'\nAdd-Type -TypeDefinition @'\n${CS}\n'@\n${body}`;
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    child.on('exit', code => (code === 0 ? resolve(out.trim()) : reject(new Error(err || `exit ${code}`))));
  });
}
const idleMs = async () => Number(await run([['idle']]));
module.exports = { run, idleMs };
