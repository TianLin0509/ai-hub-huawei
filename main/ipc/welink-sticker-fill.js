'use strict';
// Fill WeLink's own "choose file" dialog with a whole sticker folder.
// The user opens the dialog in WeLink (😊 → ♥ → +). We never synthesize mouse or
// keyboard input: company PCs block that. We only send WM_SETTEXT to the file
// name box and WM_COMMAND(IDOK) to the dialog, first with the folder path (to
// navigate) and then with every file name quoted. Only dialogs owned by a
// WeLinkPC process are touched, and only within the waiting window.
const fs = require('node:fs/promises');
const path = require('node:path');

const SCRIPT = String.raw`param([string]$Dir, [int]$WaitSec = 60, [string]$Proc = 'WeLinkPC')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
function Say($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress)); [Console]::Out.Flush() }
function Left { $DeadlineMs - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
try {
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text; using System.Collections.Generic;
public static class HubhStickerDlg {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsChild(IntPtr p, IntPtr c);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr p, IntPtr a, string c, string t);
  [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr h, int id);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h, int m, IntPtr w, string l, int f, int t, out IntPtr r);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr h, int m, IntPtr w, IntPtr l, int f, int t, out IntPtr r);
  static string Cls(IntPtr h) { var c = new StringBuilder(64); GetClassName(h, c, 64); return c.ToString(); }
  static uint Pid(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p; }
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  // "Save as" dialogs share the class; their OK button says 保存/Save. Never touch them.
  static bool IsSave(IntPtr dlg) { IntPtr ok = GetDlgItem(dlg, 1); var t = new StringBuilder(64); if (ok != IntPtr.Zero) GetWindowText(ok, t, 64); var s = t.ToString(); return s.Contains("保存") || s.IndexOf("Save", StringComparison.OrdinalIgnoreCase) >= 0; }
  public static List<IntPtr> All(uint[] pids) {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => { if (IsWindowVisible(h) && Array.IndexOf(pids, Pid(h)) >= 0 && Cls(h) == "#32770" && NameBox(h) != IntPtr.Zero && !IsSave(h)) list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }
  // Only the file-name box inside this very dialog; every lookup step must succeed.
  public static IntPtr NameBox(IntPtr dlg) {
    if (dlg == IntPtr.Zero || !IsWindow(dlg)) return IntPtr.Zero;
    IntPtr e = IntPtr.Zero;
    IntPtr cbx = FindWindowEx(dlg, IntPtr.Zero, "ComboBoxEx32", null);
    if (cbx != IntPtr.Zero) {
      IntPtr cb = FindWindowEx(cbx, IntPtr.Zero, "ComboBox", null);
      if (cb != IntPtr.Zero) e = FindWindowEx(cb, IntPtr.Zero, "Edit", null);
    }
    if (e == IntPtr.Zero) { IntPtr d = GetDlgItem(dlg, 1148); if (d != IntPtr.Zero && Cls(d) == "Edit") e = d; }
    if (e == IntPtr.Zero || !IsChild(dlg, e) || Pid(e) != Pid(dlg)) return IntPtr.Zero;
    return e;
  }
  public static bool Submit(IntPtr dlg, string text) {
    IntPtr e = NameBox(dlg), ok = GetDlgItem(dlg, 1), r;
    if (e == IntPtr.Zero || ok == IntPtr.Zero || !IsChild(dlg, ok)) return false;
    if (SendMessageTimeout(e, 0x000C, IntPtr.Zero, text, 2, 2000, out r) == IntPtr.Zero || r == IntPtr.Zero) return false;
    return SendMessageTimeout(dlg, 0x0111, (IntPtr)1, ok, 2, 2000, out r) != IntPtr.Zero;
  }
}
"@
$files = @(Get-ChildItem -LiteralPath $Dir -File | Where-Object { $_.Extension -match '^\.(png|gif|jpe?g)$' } | Sort-Object Name)
if (-not $files.Count) { Say @{ e = 'error'; why = 'empty' }; exit 2 }
$pids0 = [uint32[]]@(Get-Process $Proc -ErrorAction SilentlyContinue | ForEach-Object Id)
# Dialogs already open before we started (e.g. "send file") are never touched.
$skip = if ($pids0.Count) { @([HubhStickerDlg]::All($pids0)) } else { @() }
# The countdown starts only now, after the snapshot, so a window the user opens
# after seeing the hint is never mistaken for an old one.
$DeadlineMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $WaitSec * 1000
Say @{ e = 'ready'; files = $files.Count; skipped = $skip.Count; deadline = $DeadlineMs }
while ((Left) -gt 0) {
  $pids = [uint32[]]@(Get-Process $Proc -ErrorAction SilentlyContinue | ForEach-Object Id)
  $h = [IntPtr]::Zero
  if ($pids.Count) { foreach ($x in [HubhStickerDlg]::All($pids)) { if ($skip -notcontains $x) { $h = $x; break } } }
  if ($h -ne [IntPtr]::Zero) {
    $t1 = Get-Date
    Say @{ e = 'found' }
    Start-Sleep -Milliseconds 300
    if ((Left) -le 0) { Say @{ e = 'aborted'; step = 'late'; open = [HubhStickerDlg]::IsWindow($h) }; exit 0 }
    if (-not [HubhStickerDlg]::Submit($h, $Dir)) { Say @{ e = 'aborted'; step = 'folder'; open = [HubhStickerDlg]::IsWindow($h) }; exit 0 }
    Start-Sleep -Milliseconds 700
    if ((Left) -le 0) { Say @{ e = 'aborted'; step = 'late'; open = [HubhStickerDlg]::IsWindow($h) }; exit 0 }
    $names = ($files | ForEach-Object { '"' + $_.Name + '"' }) -join ' '
    if (-not [HubhStickerDlg]::Submit($h, $names)) { Say @{ e = 'aborted'; step = 'files'; open = [HubhStickerDlg]::IsWindow($h) }; exit 0 }
    $closed = $false
    for ($i = 0; $i -lt 30 -and -not $closed; $i++) { Start-Sleep -Milliseconds 100; $closed = -not ([HubhStickerDlg]::IsWindow($h) -and [HubhStickerDlg]::IsWindowVisible($h)) }
    Say @{ e = 'filled'; count = $files.Count; sent = $true; closed = $closed; ms = [int]((Get-Date) - $t1).TotalMilliseconds }
    exit 0
  }
  Start-Sleep -Milliseconds 300
}
Say @{ e = 'timeout' }
} catch { Say @{ e = 'error'; why = $_.Exception.Message } ; exit 3 }
`;

async function writeScript(dir) {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'welink-fill-dialog.ps1');
  // BOM so Windows PowerShell 5 reads the script as UTF-8.
  await fs.writeFile(file, '﻿' + SCRIPT, 'utf8');
  return file;
}

// Runs the waiting helper. Resolves with the last event; onEvent gets each event.
function runFill({ dir, script, waitSec = 60, signal, onEvent = () => {}, spawn = require('node:child_process').spawn, proc = 'WeLinkPC' }) {
  return new Promise(resolve => {
    let last = null, done = false, buf = '', abort = () => {}, kill = null;
    const finish = value => { if (done) return; done = true; clearTimeout(kill); signal?.removeEventListener?.('abort', abort); resolve(value); };
    if (signal?.aborted) { finish({ e: 'cancelled' }); return; }
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
        '-File', script, '-Dir', dir, '-WaitSec', String(waitSec), '-Proc', proc], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch { finish({ e: 'error', why: 'spawn' }); return; }
    abort = () => { try { child.kill(); } catch {} finish({ e: 'cancelled' }); };
    signal?.addEventListener?.('abort', abort, { once: true });
    // Hard stop: never claim "no window seen" once a window was found.
    kill = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(last?.e === 'filled' ? last : last?.e === 'found' ? { e: 'aborted', step: 'stuck', open: true } : last?.e === 'ready' ? { e: 'timeout' } : { e: 'error', why: 'start' });
    }, (waitSec + 45) * 1000); // startup (C# compile) + wait + slack
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let value;
        try { value = JSON.parse(line); } catch { continue; }
        if (!value || typeof value !== 'object' || typeof value.e !== 'string') continue;
        last = value;
        onEvent(last);
      }
    });
    child.stderr?.on('data', () => {});
    child.on('error', () => finish({ e: 'error', why: 'spawn' }));
    child.on('close', () => { finish(last && last.e !== 'ready' && last.e !== 'found' ? last : { e: 'error', why: 'exit' }); });
  });
}

module.exports = { SCRIPT, writeScript, runFill };
