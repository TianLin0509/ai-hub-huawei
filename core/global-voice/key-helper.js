'use strict';
// 全桌面按住说话的键盘小助手（只在开关打开时才起）：一个隐藏的 PowerShell 进程，内嵌一段 C#，同时做三件事：
//  1. 低级键盘钩子：只上报「所选热键组合」的按下 / 松开，以及「热键按住期间按了别的键」这一事实（不带是哪个键），不外传任何其他按键；
//  2. SendInput Unicode 逐字送字（不动剪贴板）；送字前核对前台窗口仍是按下热键时那个；
//  3. 查询当前前台窗口。
// 零新依赖：仓库已有同款「隐藏 PowerShell + Add-Type」做法（process-birth-helper、hub-pet/fullscreen-watch）。
// 协议（每行一条，纯 ASCII）：
//  助手 → Hub：READY | ERR <原因> | D <hwnd> <pid> | U | O | R ok <字数> | R focus <hwnd> | R fail <原因> | F <hwnd> <pid>
//  Hub → 助手：T <hwnd> <base64(utf8 文字)> | F | Q
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

// 热键方案：keys 是组合里的虚拟键分组（每组任一键按下即算该组按下；全部组都按下 = 组合按下）
const HOTKEYS = Object.freeze({
  rctrl: { label: '按住右 Ctrl', groups: [[0xA3]] },
  'ctrl+win': { label: '按住 Ctrl+Win', groups: [[0xA2, 0xA3], [0x5B, 0x5C]], swallowWin: true },
});
const DEFAULT_HOTKEY = 'rctrl';

const CSHARP = String.raw`
using System; using System.Runtime.InteropServices; using System.Threading; using System.Text; using System.Collections.Concurrent;
public static class GvKeys {
  delegate IntPtr HookProc(int n, IntPtr w, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] struct KBD { public uint vk, scan, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct MI { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KI { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct U { [FieldOffset(0)] public MI mi; [FieldOffset(0)] public KI ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public U u; }
  [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr h; public uint m; public IntPtr w, l; public uint t; public int x, y; }
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int id, HookProc fn, IntPtr mod, uint tid);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int n, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG m, IntPtr h, uint a, uint b);
  [DllImport("user32.dll")] static extern bool PostThreadMessage(uint tid, uint m, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RegisterWindowMessage(string name);
  [DllImport("user32.dll", SetLastError = true)] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] i, int size);
  static int[][] groups; static bool[] held = new bool[256]; static bool active, otherSent, swallowWin, acceptInjected;
  static IntPtr hook; static HookProc keep; static uint loopTid; static BlockingCollection<string> outq = new BlockingCollection<string>();
  static AutoResetEvent dummySig = new AutoResetEvent(false);
  static void Emit(string s) { outq.Add(s); }
  static bool InGroups(int vk) { foreach (var g in groups) foreach (var k in g) if (k == vk) return true; return false; }
  // 组合是否全按下。Win+L 锁屏、UAC、远程桌面会吞掉松键事件，记下的「按着」可能是假的：
  // 按下超过 3 秒的键再用系统真实键态核对一次（刚按下的不核对——读键态在部分前台窗口下会读成 0，不能拿它否掉正常组合键）
  static uint[] heldAt = new uint[256];
  // prune 只在「尚未激活、正要按下组合」时为真：正按着说话时绝不清键（管理员窗口下读键态恒为 0，否则按住满 3 秒会被键盘自动重复截断）
  static bool AllDown(int cur, uint now, bool prune) {
    foreach (var g in groups) {
      bool any = false;
      foreach (var k in g) {
        if (prune && k != cur && held[k] && unchecked((int)(now - heldAt[k])) > 3000 && (GetAsyncKeyState(k) & 0x8000) == 0) held[k] = false;
        if (held[k]) any = true;
      }
      if (!any) return false;
    }
    return true;
  }
  static string Fg() { IntPtr h = GetForegroundWindow(); uint pid; GetWindowThreadProcessId(h, out pid); return h.ToInt64() + " " + pid; }
  // 钩子回调只做内存判断和入队，立刻交给下一个钩子（不在这里调 SendInput，避免重入和系统卸钩）
  static IntPtr Proc(int n, IntPtr w, IntPtr l) {
    if (n >= 0) {
      KBD k = (KBD)Marshal.PtrToStructure(l, typeof(KBD));
      int vk = (int)(k.vk & 0xFF); bool down = (int)w == 0x100 || (int)w == 0x104; bool injected = (k.flags & 0x10) != 0 && !(acceptInjected && k.extra.ToInt64() == 0x4756);
      if (!injected) {
        if (InGroups(vk)) {
          if (down && !held[vk]) heldAt[vk] = k.time;
          held[vk] = down;
          bool now = AllDown(vk, k.time, !active && down);
          if (now && !active) { active = true; otherSent = false; Emit("D " + Fg()); if (swallowWin) dummySig.Set(); }
          else if (!now && active) { active = false; Emit("U"); }
        } else if (down && active && !otherSent) { otherSent = true; Emit("O"); }
      }
    }
    return CallNextHookEx(hook, n, w, l);
  }
  // Win 键按住期间插一个无用键，松开 Win 时就不会弹开始菜单（在后台线程里发）
  static void Dummy() { INPUT[] a = new INPUT[2]; a[0].type = 1; a[0].u.ki.vk = 0xE8; a[1].type = 1; a[1].u.ki.vk = 0xE8; a[1].u.ki.flags = 2; SendInput(2, a, Marshal.SizeOf(typeof(INPUT))); }
  public static string Start(string spec, bool swallow, bool testInjected) {
    acceptInjected = testInjected;
    var parts = spec.Split(';'); groups = new int[parts.Length][];
    for (int i = 0; i < parts.Length; i++) { var ks = parts[i].Split(','); groups[i] = new int[ks.Length]; for (int j = 0; j < ks.Length; j++) groups[i][j] = Convert.ToInt32(ks[j]); }
    swallowWin = swallow;
    var writer = new Thread(() => { foreach (var s in outq.GetConsumingEnumerable()) { Console.Out.WriteLine(s); Console.Out.Flush(); } }); writer.IsBackground = true; writer.Start();
    if (swallow) { var dt = new Thread(() => { while (true) { dummySig.WaitOne(); Dummy(); } }); dt.IsBackground = true; dt.Start(); }
    string err = null; var ready = new ManualResetEvent(false);
    var t = new Thread(() => {
      loopTid = GetCurrentThreadId(); keep = Proc;
      hook = SetWindowsHookEx(13, keep, GetModuleHandle(null), 0);
      if (hook == IntPtr.Zero) err = "hook " + Marshal.GetLastWin32Error();
      ready.Set(); if (hook == IntPtr.Zero) return;
      MSG m; while (GetMessage(out m, IntPtr.Zero, 0, 0) > 0) { }
      UnhookWindowsHookEx(hook);
    });
    t.IsBackground = true; t.Start();
    if (!ready.WaitOne(5000)) return "ERR hook-timeout";
    return err == null ? "READY" : "ERR " + err;
  }
  public static void Stop() { if (loopTid != 0) PostThreadMessage(loopTid, 0x12, IntPtr.Zero, IntPtr.Zero); }
  public static void Out(string s) { Emit(s); }
  // 目标窗口会不会被 UIPI 挡住（管理员窗口、uiAccess 窗口）：系统会静默吞掉送过去的模拟按键，SendInput 照样报成功。
  // 直接问 User32 的 UIPI 门：往目标窗口投递一条本程序私有的注册消息（不在 UIPI 白名单里，目标程序不认识、无副作用），
  // 只有被 UIPI 拒绝（返回 false 且错误码 5）才判为挡住。不查进程 / 令牌 DACL，受保护进程、跨用户普通窗口不会误判。
  static uint probeMsg;
  static bool Blocked(IntPtr fg) {
    if (fg == IntPtr.Zero) return false;
    if (probeMsg == 0) probeMsg = RegisterWindowMessage("AIHub_GlobalVoice_UIPI_Probe");
    if (PostMessage(fg, probeMsg, IntPtr.Zero, IntPtr.Zero)) return false;
    return Marshal.GetLastWin32Error() == 5;
  }
  // 送字：T <hwnd> <base64(utf8)>。回 R ok <已送字数> | R focus <hwnd> | R fail <原因> <已送字数>（字数按 UTF-16 单元计，与 JS 字符串下标一致）
  public static string Cmd(string line) {
    if (line == "F") return "F " + Fg();
    // P <hwnd>：查询某窗口会不会被 UIPI 挡住（冒烟测试用来核对管理员窗口判定）
    if (line.StartsWith("P ")) return "P " + (Blocked(new IntPtr(Convert.ToInt64(line.Substring(2)))) ? "1" : "0");
    if (!line.StartsWith("T ")) return null;
    var p = line.Split(' '); long want = Convert.ToInt64(p[1]); string text = Encoding.UTF8.GetString(Convert.FromBase64String(p.Length > 2 ? p[2] : ""));
    if (want == 0) return "R focus 0";
    // 等用户松开修饰键（最多 1.5 秒）；还按着就不送，免得字变成快捷键
    int[] mods = { 0x10, 0x11, 0x12, 0x5B, 0x5C };
    bool still = true;
    for (int i = 0; i < 75; i++) { still = false; foreach (var v in mods) if ((GetAsyncKeyState(v) & 0x8000) != 0) still = true; if (!still) break; Thread.Sleep(20); }
    if (still) return "R fail modifiers 0";
    IntPtr fg = GetForegroundWindow();
    if (fg.ToInt64() != want) return "R focus " + fg.ToInt64();
    if (Blocked(fg)) return "R fail uipi 0";
    int size = Marshal.SizeOf(typeof(INPUT)); int done = 0;
    var list = new System.Collections.Generic.List<INPUT>();
    for (int i = 0; i < text.Length;) {
      // 每批约 100 个字；代理对（emoji 等）不拆到两批
      int end = Math.Min(text.Length, i + 100);
      if (end < text.Length && char.IsHighSurrogate(text[end - 1])) end++;
      list.Clear();
      for (int j = i; j < end; j++) {
        char c = text[j];
        if (c < 0x20 || c == 0x7F) c = ' ';
        INPUT d = new INPUT(); d.type = 1; d.u.ki.scan = c; d.u.ki.flags = 4;
        INPUT u = new INPUT(); u.type = 1; u.u.ki.scan = c; u.u.ki.flags = 6;
        list.Add(d); list.Add(u);
      }
      var arr = list.ToArray();
      uint r = SendInput((uint)arr.Length, arr, size);
      if (r != arr.Length) return "R fail sendinput " + (i + (int)(r / 2));
      done = end; i = end;
      if (i < text.Length && GetForegroundWindow() != fg) return "R fail focus-lost " + done; // 全部送完就不再算失焦
    }
    return "R ok " + done;
  }
}
`;

// testInjected：只给隔离测试用，认带 0x4756 标记的模拟按键（真实使用时一律忽略程序模拟的按键，包括自己送的字）
function buildScript(hotkey, { testInjected = false } = {}) {
  const def = HOTKEYS[hotkey] || HOTKEYS[DEFAULT_HOTKEY];
  const spec = def.groups.map(g => g.join(',')).join(';');
  return [
    // 公司策略常见的「受约束语言模式」下 [Console]::Out 也不能用：先用 Write-Output 报出来再退
    "if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { Write-Output 'ERR clm'; exit 3 }",
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'try {',
    "Add-Type -TypeDefinition @'\n" + CSHARP + "\n'@",
    '} catch { Write-Output (\'ERR compile \' + ($_.Exception.Message -replace "[\\r\\n]+", " ")); exit 3 }',
    `$r = [GvKeys]::Start('${spec}', $${def.swallowWin ? 'true' : 'false'}, $${testInjected ? 'true' : 'false'})`,
    '[GvKeys]::Out($r)',
    "if ($r -ne 'READY') { Start-Sleep -Milliseconds 200; exit 4 }",
    'while ($true) {',
    '  $line = [Console]::In.ReadLine()',
    "  if ($null -eq $line -or $line -eq 'Q') { break }",
    '  try { $res = [GvKeys]::Cmd($line) } catch { $res = \'R fail \' + ($_.Exception.Message -replace "[\\r\\n ]+", "_") }',
    '  if ($res) { [GvKeys]::Out($res) }',
    '}',
    '[GvKeys]::Stop()',
    'Start-Sleep -Milliseconds 100',
  ].join('\n');
}

// 启动失败的类别：clm（受约束语言模式）、compile（Add-Type 被策略拦 / 编译失败）、hook（装钩子失败）、
// hook-timeout、startup（READY 前就退出）、timeout（20 秒没就绪）。前两类是确定性失败，重试也没用。
const DETERMINISTIC = new Set(['clm', 'compile']);
function helperError(code, detail = '') {
  const e = new Error(detail ? `${code} ${detail}` : code);
  e.code = code; e.deterministic = DETERMINISTIC.has(code);
  return e;
}

// 起一个助手进程。返回 EventEmitter：ready / error(Error{code}) / down({hwnd,pid}) / up / other / exit(code)，以及 type()、foreground()、stop()。
// spawnImpl 可替换（单测用假进程）。所有子进程隐藏窗口（windowsHide）。
function startKeyHelper({ hotkey = DEFAULT_HOTKEY, spawnImpl = spawn, readyTimeoutMs = 20000, typeTimeoutMs = 10000, testInjected = false } = {}) {
  const em = new EventEmitter();
  const encoded = Buffer.from(buildScript(hotkey, { testInjected }), 'utf16le').toString('base64');
  const child = spawnImpl('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '', ready = false, exited = false, errored = false, stderr = '';
  const waiters = { R: [], F: [], P: [] };
  const fail = error => { if (errored) return; errored = true; clearTimeout(readyTimer); em.emit('error', error); };
  const readyTimer = setTimeout(() => { if (!ready && !exited) { fail(helperError('timeout')); kill(true); } }, readyTimeoutMs);
  readyTimer.unref?.();
  child.stdin.on('error', () => {}); child.stdout.on('error', () => {});
  child.stderr?.on('error', () => {});
  child.stderr?.setEncoding?.('utf8');
  child.stderr?.on('data', d => { if (stderr.length < 500) stderr = (stderr + d).slice(0, 500); });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (line) handle(line);
    }
  });
  function handle(line) {
    const [kind, ...rest] = line.split(' ');
    if (kind === 'READY') { ready = true; clearTimeout(readyTimer); em.emit('ready'); }
    else if (kind === 'ERR') { const [code, ...more] = rest; fail(helperError(code === 'hook' || code === 'hook-timeout' || code === 'clm' || code === 'compile' ? code : 'startup', more.join(' '))); }
    else if (kind === 'D') em.emit('down', { hwnd: rest[0], pid: Number(rest[1]) });
    else if (kind === 'U') em.emit('up');
    else if (kind === 'O') em.emit('other');
    else if (kind === 'R') {
      const done = waiters.R.shift();
      if (!done) return;
      if (rest[0] === 'ok') done({ ok: true, chars: Number(rest[1]) || 0 });
      else if (rest[0] === 'focus') done({ ok: false, reason: 'focus-changed', hwnd: rest[1], sent: 0 });
      else done({ ok: false, reason: rest[1] || 'unknown', sent: Number(rest[2]) || 0 });
    }
    else if (kind === 'F') waiters.F.shift()?.({ hwnd: rest[0], pid: Number(rest[1]) });
    else if (kind === 'P') waiters.P.shift()?.(rest[0] === '1');
  }
  function onGone(code) {
    if (exited) return;
    exited = true; clearTimeout(readyTimer);
    // READY 前就退出、又没说原因（如被策略或杀软拦下）：补报一个错误，浮条才能给出提示
    if (!ready && !errored) fail(helperError('startup', stderr.replace(/\s+/g, ' ').trim().slice(0, 200) || `exit ${code}`));
    for (const w of waiters.R.splice(0)) w({ ok: false, reason: 'helper-exited', sent: 0 });
    for (const w of waiters.F.splice(0)) w(null);
    for (const w of waiters.P.splice(0)) w(null);
    em.emit('exit', code);
  }
  // 用 close 而不是 exit：exit 时 stdout / stderr 可能还没读完，会把「ERR clm」和 stderr 摘要丢掉
  child.on('close', code => { const rest = buf.trim(); buf = ''; if (rest) handle(rest); onGone(code); });
  child.on('error', error => { fail(helperError('startup', error?.message || '')); onGone(-1); });
  function write(line) { if (exited) return false; try { child.stdin.write(line + '\n'); return true; } catch { return false; } }
  // force：Hub 退出时立刻结束，不等 0.8 秒
  function kill(force = false) {
    if (exited) return;
    write('Q'); try { child.stdin.end(); } catch {}
    if (force) { try { child.kill(); } catch {} return; }
    const t = setTimeout(() => { try { child.kill(); } catch {} }, 800); t.unref?.();
  }
  // 送字：10 秒没回音（助手卡死）就按失败处理并结束助手，状态机不会永远卡在「正在输入」
  em.type = (hwnd, text) => new Promise(resolve => {
    if (!/^-?\d+$/.test(String(hwnd))) { resolve({ ok: false, reason: 'bad-hwnd', sent: 0 }); return; }
    let settled = false;
    const finish = r => { if (settled) return; settled = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => { const i = waiters.R.indexOf(finish); if (i >= 0) waiters.R.splice(i, 1); finish({ ok: false, reason: 'type-timeout', sent: 0 }); kill(true); }, typeTimeoutMs);
    timer.unref?.();
    waiters.R.push(finish);
    if (!write(`T ${hwnd} ${Buffer.from(String(text), 'utf8').toString('base64')}`)) { waiters.R.pop(); finish({ ok: false, reason: 'helper-exited', sent: 0 }); }
  });
  em.foreground = () => new Promise(resolve => { waiters.F.push(resolve); if (!write('F')) { waiters.F.pop(); resolve(null); } });
  em.blocked = hwnd => new Promise(resolve => { waiters.P.push(resolve); if (!write(`P ${Number(hwnd)}`)) { waiters.P.pop(); resolve(null); } });
  em.stop = kill;
  em.pid = child.pid;
  em.isAlive = () => !exited;
  em.isReady = () => ready && !exited;
  return em;
}

// 送字前清理：识别结果里的换行、制表等控制字符一律换成空格（回车在聊天软件里会直接把消息发出去、在终端里会执行命令）
function sanitizeForTyping(text) {
  return String(text || '').replace(/\r\n?|\n|\t/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').replace(/ {2,}/g, ' ').trim();
}

module.exports = { startKeyHelper, buildScript, sanitizeForTyping, helperError, HOTKEYS, DEFAULT_HOTKEY, CSHARP };
