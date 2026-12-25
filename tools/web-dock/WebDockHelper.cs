// AI Hub「AI 网页」真浏览器停靠助手（2026-11-27 试验台；用户拍板改由真浏览器承载，默认用系统默认浏览器）。
// 只做窗口层面的事：查系统默认浏览器、找浏览器窗口、把它设为 Hub 窗口「拥有」的窗口、按 Hub 留的格子摆位置、
// 用窗口区域裁掉浏览器自己的标题栏和边框、显隐、关窗；另有几条测试用的命令（取窗口信息、截图、挪窗口）。
// 不碰网页内容，不开调试端口，不注入任何东西——网页看到的就是一个普通的 Chrome / Edge。
// 与 Hub 主进程（main/web-dock.js）之间：标准输入一行一个 JSON 命令，标准输出一行一个 JSON（回复带 rid；事件带 event）。
// 标准输入关闭（Hub 退出或崩溃）时，关掉自己管着的浏览器窗口再退出，不留悬空窗口。
// 由 main/web-dock.js 用系统自带的 .NET Framework 编译器（csc.exe）现场编译，不新增任何 npm 依赖。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;

static class N
{
    public delegate bool EnumProc(IntPtr h, IntPtr l);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }

    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr h, int i);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] public static extern IntPtr SetWindowLongPtr(IntPtr h, int i, IntPtr v);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint f);
    [DllImport("user32.dll")] public static extern int SetWindowRgn(IntPtr h, IntPtr rgn, bool redraw);
    [DllImport("user32.dll")] public static extern int GetWindowRgnBox(IntPtr h, out RECT r);
    [DllImport("gdi32.dll")] public static extern IntPtr CreateRectRgn(int l, int t, int r, int b);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeoutW(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
    [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int v);
    [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageNameW(IntPtr h, int flags, StringBuilder s, ref int n);
    [DllImport("kernel32.dll")] public static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32W e);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32W e);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct PROCESSENTRY32W { public uint dwSize, cntUsage, th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID, cntThreads, th32ParentProcessID; public int pcPriClassBase; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile; }
    [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)] public static extern uint AssocQueryStringW(uint flags, uint str, string assoc, string extra, StringBuilder o, ref uint n);
    // 读别的进程的启动命令行（Windows 8.1 起的 ProcessCommandLineInformation = 60），用来认出用 Hub 专用资料目录启动的浏览器进程。
    [DllImport("ntdll.dll")] public static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr buf, int len, out int retLen);

    public const int GWL_EXSTYLE = -20, GWLP_HWNDPARENT = -8;
    public const uint GW_OWNER = 4;
    public const long WS_EX_TOOLWINDOW = 0x80, WS_EX_APPWINDOW = 0x40000;
    public const uint SWP_NOSIZE = 0x1, SWP_NOMOVE = 0x2, SWP_NOZORDER = 0x4, SWP_NOACTIVATE = 0x10, SWP_FRAMECHANGED = 0x20,
        SWP_SHOWWINDOW = 0x40, SWP_NOOWNERZORDER = 0x200, SWP_ASYNCWINDOWPOS = 0x4000;
    public const int SW_HIDE = 0, SW_SHOWNA = 8;
    public const uint WM_CLOSE = 0x10, WM_APPCOMMAND = 0x319;
}

[ComImport, Guid("4e530b0a-e611-4c77-a3ac-9031d022281b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IApplicationAssociationRegistration
{
    [PreserveSig] int QueryCurrentDefault([MarshalAs(UnmanagedType.LPWStr)] string query, int type, int level, [MarshalAs(UnmanagedType.LPWStr)] out string progId);
}

class Dock
{
    public string Key;
    public IntPtr Hwnd, Owner;
    public int[] Frame;   // 网页内容区四周的浏览器边框：左、上、右、下（物理像素）
    public int[] Target;  // 网页内容区应在的位置：x、y、宽、高（屏幕物理像素）
    public bool Shown, Released;
    // 已发出关窗、等它真正消失：不再摆放、不报标题和关闭事件；Hub 退出时还没关掉的恢复成普通窗口（比如网页弹了「离开此网站？」）。
    public bool Closing;
    public int[] AppliedFrame;   // 当前窗口尺寸和裁剪区按的是哪一组边框；边框变了要重设尺寸和裁剪区
    public string Title = "";
    public uint Pid;
}

static class Program
{
    static readonly object Gate = new object();
    static readonly object OutGate = new object();
    static readonly Dictionary<string, Dock> Docks = new Dictionary<string, Dock>();
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static int[] LastFrame;   // 最近一次量到的边框，新窗口量不到时先借用
    static TextWriter Out;

    static int Main()
    {
        try { N.SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { try { N.SetProcessDpiAwareness(2); } catch { } }
        Out = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" };
        var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        new Thread(Monitor) { IsBackground = true, Name = "dock-monitor" }.Start();
        string line;
        while ((line = input.ReadLine()) != null)
        {
            if (line.Trim().Length == 0) continue;
            Dictionary<string, object> req = null;
            object rid = null;
            try
            {
                req = Json.DeserializeObject(line) as Dictionary<string, object>;
                if (req == null) throw new Exception("命令不是 JSON 对象");
                req.TryGetValue("rid", out rid);
                // 要等好几秒的命令（等浏览器窗口出现、等旧浏览器进程退干净）放到后台线程，期间照常处理挪位置、显隐，
                // 别的网页窗口仍跟得上 Hub 的拖动。回复靠 rid 对应，先后顺序不要紧。
                var cmd0 = S(req, "cmd");
                if (cmd0 == "waitWindow" || cmd0 == "waitPidExit" || cmd0 == "waitTreeExit")
                {
                    var q = req; var r0 = rid;
                    ThreadPool.QueueUserWorkItem(_ =>
                    {
                        try { var res0 = Handle(cmd0, q); res0["rid"] = r0; if (!res0.ContainsKey("ok")) res0["ok"] = true; Write(res0); }
                        catch (Exception e0) { Write(new Dictionary<string, object> { { "rid", r0 }, { "ok", false }, { "error", e0.Message } }); }
                    });
                    continue;
                }
                var res = Handle(S(req, "cmd"), req);
                res["rid"] = rid;
                if (!res.ContainsKey("ok")) res["ok"] = true;
                Write(res);
                if (S(req, "cmd") == "shutdown") return 0;
            }
            catch (Exception e)
            {
                Write(new Dictionary<string, object> { { "rid", rid }, { "ok", false }, { "error", e.Message } });
            }
        }
        CloseAll();
        return 0;
    }

    static void Write(Dictionary<string, object> o)
    {
        var s = Json.Serialize(o);
        lock (OutGate) { try { Out.WriteLine(s); } catch { } }
    }

    // ── 取参数 ──
    static string S(Dictionary<string, object> d, string k) { object v; return d.TryGetValue(k, out v) && v != null ? Convert.ToString(v) : null; }
    static int I(Dictionary<string, object> d, string k, int def = 0) { object v; return d.TryGetValue(k, out v) && v != null ? (int)Math.Round(Convert.ToDouble(v)) : def; }
    static bool B(Dictionary<string, object> d, string k) { object v; return d.TryGetValue(k, out v) && v is bool && (bool)v; }
    static IntPtr H(Dictionary<string, object> d, string k) { var s = S(d, k); return string.IsNullOrEmpty(s) ? IntPtr.Zero : new IntPtr(long.Parse(s)); }
    static string Hs(IntPtr h) { return h.ToInt64().ToString(); }
    static int[] Arr(N.RECT r) { return new[] { r.L, r.T, r.R, r.B }; }

    static Dock Need(Dictionary<string, object> req)
    {
        var key = S(req, "key");
        lock (Gate) { Dock d; if (key != null && Docks.TryGetValue(key, out d)) return d; }
        throw new Exception("没有这个停靠窗口：" + key);
    }

    static Dictionary<string, object> Ok() { return new Dictionary<string, object> { { "ok", true } }; }

    static Dictionary<string, object> Handle(string cmd, Dictionary<string, object> req)
    {
        switch (cmd)
        {
            case "hello":
                return new Dictionary<string, object> { { "ok", true }, { "pid", Process.GetCurrentProcess().Id }, { "version", 1 } };
            case "defaultBrowser": return DefaultBrowser();
            case "windows": return new Dictionary<string, object> { { "ok", true }, { "windows", BrowserWindows(req) } };
            case "waitWindow": return WaitWindow(req);
            case "adopt": return Adopt(req);
            case "placeCss": return PlaceCss(Need(req), req);
            case "place": return Place(Need(req), I(req, "x"), I(req, "y"), I(req, "w"), I(req, "h"), B(req, "show"), B(req, "nudge"), B(req, "activate"), B(req, "async"));
            case "hide":
                {
                    var d = Need(req);
                    // 浏览器卡住时改用不等回应的藏法，不拖住助手。
                    lock (d) { if (Responsive(d.Hwnd, 300)) N.ShowWindow(d.Hwnd, N.SW_HIDE); else N.ShowWindowAsync(d.Hwnd, N.SW_HIDE); d.Shown = false; }
                    return Ok();
                }
            case "activate": { var d = Need(req); return new Dictionary<string, object> { { "ok", true }, { "foreground", Activate(d) } }; }
            case "release": return Release(Need(req), I(req, "x"), I(req, "y"), I(req, "w"), I(req, "h"));
            case "close": return Close(req);
            case "forget": { var key = S(req, "key"); lock (Gate) { if (key != null) Docks.Remove(key); } return Ok(); }
            case "appCommand":
                {
                    var d = Need(req);
                    int code = S(req, "command") == "back" ? 1 : S(req, "command") == "forward" ? 2 : S(req, "command") == "refresh" ? 3 : 0;
                    if (code == 0) throw new Exception("不认识的网页命令");
                    N.PostMessageW(d.Hwnd, N.WM_APPCOMMAND, d.Hwnd, new IntPtr(code << 16));
                    return Ok();
                }
            case "info": return Info(req);
            case "pidAlive": return new Dictionary<string, object> { { "ok", true }, { "alive", PidAlive((uint)I(req, "pid")) } };
            case "profilePids":
                {
                    var list = new List<object>();
                    foreach (var p in ProfilePids(S(req, "exe"), S(req, "userDataDir"))) list.Add(p);
                    return new Dictionary<string, object> { { "ok", true }, { "pids", list } };
                }
            case "childProcs":
                {
                    var list = new List<object>();
                    foreach (var c in ChildProcs((uint)I(req, "pid"))) list.Add(new Dictionary<string, object> { { "pid", c }, { "alive", PidAlive(c) } });
                    return new Dictionary<string, object> { { "ok", true }, { "children", list } };
                }
            case "waitTreeExit":
                {
                    // 等浏览器主进程和它的子进程（显卡、网络等，同一程序）都退干净：被强制结束后子进程还会拖一阵，
                    // 占着资料目录里的缓存，这时重开的浏览器可能半分钟出不了窗口（11-27 端到端）。
                    uint root = (uint)I(req, "pid"); int t = I(req, "timeoutMs", 8000);
                    var kids = ChildProcs(root);
                    var sw = Stopwatch.StartNew();
                    for (; ; )
                    {
                        int left = (PidAlive(root) ? 1 : 0);
                        foreach (var c in kids) if (PidAlive(c)) left++;
                        if (left == 0) return new Dictionary<string, object> { { "ok", true }, { "exited", true }, { "ms", sw.ElapsedMilliseconds }, { "children", kids.Count } };
                        if (sw.ElapsedMilliseconds >= t) return new Dictionary<string, object> { { "ok", true }, { "exited", false }, { "ms", sw.ElapsedMilliseconds }, { "children", kids.Count }, { "left", left } };
                        Thread.Sleep(100);
                    }
                }
            case "waitPidExit":
                {
                    // 等浏览器进程真正退干净（被强制结束后要过约 1 秒才放开资料目录，这时马上重开会撞上「资料被占用」）
                    var h = N.OpenProcess(0x00100000, false, (uint)I(req, "pid"));
                    if (h == IntPtr.Zero) return new Dictionary<string, object> { { "ok", true }, { "exited", true }, { "ms", 0 } };
                    var sw = Stopwatch.StartNew();
                    try { var r = N.WaitForSingleObject(h, (uint)Math.Max(0, I(req, "timeoutMs", 6000))); return new Dictionary<string, object> { { "ok", true }, { "exited", r == 0 }, { "ms", sw.ElapsedMilliseconds } }; }
                    finally { N.CloseHandle(h); }
                }
            // ── 以下只给测试用 ──
            case "capture": return Capture(H(req, "hwnd"), S(req, "path"));
            case "setWindowPos":
                N.SetWindowPos(H(req, "hwnd"), IntPtr.Zero, I(req, "x"), I(req, "y"), I(req, "w"), I(req, "h"), (uint)I(req, "flags", (int)(N.SWP_NOZORDER | N.SWP_NOACTIVATE)));
                return Ok();
            case "showWindow": N.ShowWindow(H(req, "hwnd"), I(req, "show")); return Ok();
            case "postClose": N.PostMessageW(H(req, "hwnd"), N.WM_CLOSE, IntPtr.Zero, IntPtr.Zero); return Ok();
            case "message":
                {
                    // 探针用：给窗口发任意消息（send=true 时同步发、最多等 2 秒），看浏览器认哪种写法
                    IntPtr h = H(req, "hwnd"), w = new IntPtr(Convert.ToInt64(req.ContainsKey("wparam") ? req["wparam"] : 0)), l = new IntPtr(Convert.ToInt64(req.ContainsKey("lparam") ? req["lparam"] : 0));
                    uint msg = (uint)I(req, "msg");
                    if (!B(req, "send")) return new Dictionary<string, object> { { "ok", N.PostMessageW(h, msg, w, l) } };
                    IntPtr r; var ok = N.SendMessageTimeoutW(h, msg, w, l, 2, 2000, out r);
                    return new Dictionary<string, object> { { "ok", true }, { "sent", ok != IntPtr.Zero }, { "result", r.ToInt64() } };
                }
            case "clientOrigin": { var pt = new N.POINT(); N.ClientToScreen(H(req, "hwnd"), ref pt); return new Dictionary<string, object> { { "ok", true }, { "x", pt.X }, { "y", pt.Y } }; }
            case "allWindows":
                {
                    // 排障用：这个浏览器程序的所有顶层窗口（含隐藏的、有拥有者的、工具窗口）
                    var exe = S(req, "exe"); var list = new List<object>();
                    N.EnumWindows((h, x) => { var pid = PidOf(h); if (exe != null && !string.Equals(ImageOf(pid), exe, StringComparison.OrdinalIgnoreCase)) return true;
                        N.RECT r; N.GetWindowRect(h, out r);
                        list.Add(new Dictionary<string, object> { { "hwnd", Hs(h) }, { "pid", pid }, { "class", ClassOf(h) }, { "title", TitleOf(h) }, { "visible", N.IsWindowVisible(h) }, { "owner", Hs(N.GetWindow(h, N.GW_OWNER)) }, { "exstyle", "0x" + N.GetWindowLongPtr(h, N.GWL_EXSTYLE).ToInt64().ToString("x") }, { "rect", Arr(r) } });
                        return true; }, IntPtr.Zero);
                    return new Dictionary<string, object> { { "ok", true }, { "windows", list } };
                }
            case "children":
                {
                    var list = new List<object>();
                    N.EnumChildWindows(H(req, "hwnd"), (c, x) => { N.RECT r; N.GetWindowRect(c, out r); list.Add(new Dictionary<string, object> { { "hwnd", Hs(c) }, { "class", ClassOf(c) }, { "visible", N.IsWindowVisible(c) }, { "rect", Arr(r) } }); return true; }, IntPtr.Zero);
                    return new Dictionary<string, object> { { "ok", true }, { "children", list } };
                }
            case "shutdown": CloseAll(); return Ok();
            default: throw new Exception("不认识的命令：" + cmd);
        }
    }

    // ── 系统默认浏览器：按 Windows 实际生效的关联查（注册表 UserChoice 可能是过期值，11-27 本机就是这样） ──
    static Dictionary<string, object> DefaultBrowser()
    {
        string progId = null, err = null;
        try
        {
            var t = Type.GetTypeFromCLSID(new Guid("591209c7-767b-42b2-9fba-44ee4615f2c7"));
            var reg = (IApplicationAssociationRegistration)Activator.CreateInstance(t);
            string p;
            int hr = reg.QueryCurrentDefault("https", 1, 1, out p);
            if (hr == 0) progId = p; else err = "hr=0x" + hr.ToString("x");
        }
        catch (Exception e) { err = e.Message; }
        string command = null;
        if (progId != null)
        {
            try
            {
                using (var k = Registry.ClassesRoot.OpenSubKey(progId + @"\shell\open\command"))
                    command = k == null ? null : Convert.ToString(k.GetValue(""));
            }
            catch { }
        }
        var exe = ExeOf(command);
        if (exe == null)
        {
            uint n = 1024; var sb = new StringBuilder(1024);
            if (N.AssocQueryStringW(0x1000, 2, "https", "open", sb, ref n) == 0) exe = sb.ToString();
        }
        return new Dictionary<string, object> { { "ok", true }, { "progId", progId }, { "command", command }, { "exe", exe }, { "queryError", err } };
    }

    static string ExeOf(string command)
    {
        if (string.IsNullOrEmpty(command)) return null;
        var c = command.Trim();
        string exe;
        if (c.StartsWith("\"")) { int e = c.IndexOf('"', 1); exe = e > 1 ? c.Substring(1, e - 1) : null; }
        else { int e = c.IndexOf(".exe", StringComparison.OrdinalIgnoreCase); exe = e > 0 ? c.Substring(0, e + 4) : null; }
        return exe != null && File.Exists(exe) ? exe : null;
    }

    // ── 找窗口 ──
    static string ClassOf(IntPtr h) { var sb = new StringBuilder(256); N.GetClassNameW(h, sb, 256); return sb.ToString(); }
    static string TitleOf(IntPtr h) { var sb = new StringBuilder(1024); N.GetWindowTextW(h, sb, 1024); return sb.ToString(); }
    static uint PidOf(IntPtr h) { uint p; N.GetWindowThreadProcessId(h, out p); return p; }

    static readonly Dictionary<uint, string> ImageCache = new Dictionary<uint, string>();
    static string ImageOf(uint pid, bool fresh = false)
    {
        string s;
        if (!fresh) lock (ImageCache) { if (ImageCache.TryGetValue(pid, out s)) return s; }
        var h = N.OpenProcess(0x1000, false, pid);
        if (h == IntPtr.Zero) return "";
        try { var sb = new StringBuilder(1024); int n = 1024; s = N.QueryFullProcessImageNameW(h, 0, sb, ref n) ? sb.ToString() : ""; }
        finally { N.CloseHandle(h); }
        lock (ImageCache) { if (ImageCache.Count > 500) ImageCache.Clear(); ImageCache[pid] = s; }
        return s;
    }
    // 某进程的直接子进程（同一程序文件名）。父进程退了以后子进程记的父进程号不变，所以退出后也能找到。
    static List<uint> ChildProcs(uint parent)
    {
        var list = new List<uint>();
        string parentName = null;
        var snap = N.CreateToolhelp32Snapshot(2, 0);
        if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return list;
        try
        {
            var all = new List<N.PROCESSENTRY32W>();
            var e = new N.PROCESSENTRY32W { dwSize = (uint)Marshal.SizeOf(typeof(N.PROCESSENTRY32W)) };
            if (N.Process32FirstW(snap, ref e)) do { all.Add(e); if (e.th32ProcessID == parent) parentName = e.szExeFile; } while (N.Process32NextW(snap, ref e));
            foreach (var x in all)
                if (x.th32ParentProcessID == parent && x.th32ProcessID != parent && (parentName == null ? x.szExeFile.EndsWith("chrome.exe", StringComparison.OrdinalIgnoreCase) || x.szExeFile.EndsWith("msedge.exe", StringComparison.OrdinalIgnoreCase) : string.Equals(x.szExeFile, parentName, StringComparison.OrdinalIgnoreCase)))
                    list.Add(x.th32ProcessID);
        }
        finally { N.CloseHandle(snap); }
        return list;
    }

    // 最多 ms 毫秒内看进程有没有开始退出：每 50 毫秒查一次退出码，一旦不是「仍在运行」(259) 就返回 true 和退出码。
    // 不等进程对象结束——被强制结束的浏览器退出码立刻就有，进程对象却要再过 1.5 秒以上才结束（11-27 端到端实测）。
    // 进程已经彻底不在（打不开）也算退出，退出码按 0（多半是正常退出）。
    static bool WaitExit(uint pid, int ms, out uint code)
    {
        code = 0;
        var h = N.OpenProcess(0x1000, false, pid);
        if (h == IntPtr.Zero) return true;
        try
        {
            var sw = Stopwatch.StartNew();
            for (; ; )
            {
                if (N.GetExitCodeProcess(h, out code) && code != 259) return true;
                if (sw.ElapsedMilliseconds >= ms) { code = 0; return false; }
                Thread.Sleep(50);
            }
        }
        finally { N.CloseHandle(h); }
    }

    // 进程的启动命令行；读不到（进程没了、权限不够）返回 null。
    static string CommandLineOf(uint pid)
    {
        var h = N.OpenProcess(0x1000, false, pid);
        if (h == IntPtr.Zero) return null;
        try
        {
            int len;
            N.NtQueryInformationProcess(h, 60, IntPtr.Zero, 0, out len);
            if (len <= 0 || len > (1 << 20)) return null;
            var buf = Marshal.AllocHGlobal(len);
            try
            {
                if (N.NtQueryInformationProcess(h, 60, buf, len, out len) != 0) return null;
                // 结果是一个 UNICODE_STRING：长度（字节）、最大长度、指向紧跟其后的字符的指针
                int bytes = (ushort)Marshal.ReadInt16(buf);
                var str = Marshal.ReadIntPtr(buf, IntPtr.Size == 8 ? 8 : 4);
                return str == IntPtr.Zero ? "" : Marshal.PtrToStringUni(str, bytes / 2);
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
        catch { return null; }
        finally { N.CloseHandle(h); }
    }

    // 命令行里带 --user-data-dir=<这份资料目录>（不区分大小写；后面是空格、引号或结尾才算，免得 chrome-main 误配 chrome-main2）。
    static bool HasProfileArg(string cl, string dir)
    {
        if (string.IsNullOrEmpty(cl) || string.IsNullOrEmpty(dir)) return false;
        string want = "--user-data-dir=" + dir.TrimEnd('\\', '/');
        for (int i = cl.IndexOf(want, StringComparison.OrdinalIgnoreCase); i >= 0; i = cl.IndexOf(want, i + 1, StringComparison.OrdinalIgnoreCase))
        {
            int end = i + want.Length;
            if (end < cl.Length && (cl[end] == '\\' || cl[end] == '/')) end++;
            if (end >= cl.Length || cl[end] == ' ' || cl[end] == '"' || cl[end] == '\t') return true;
        }
        return false;
    }

    // 这个进程是不是用这份资料目录启动的这个浏览器程序：程序路径现查（不用缓存，进程号会被回收再用），再看命令行。
    static bool UsesProfile(uint pid, string exe, string dir)
    {
        if (pid == 0) return false;
        if (exe != null && !string.Equals(ImageOf(pid, true), exe, StringComparison.OrdinalIgnoreCase)) return false;
        return HasProfileArg(CommandLineOf(pid), dir);
    }

    // 这份资料正在运行的浏览器主进程（命令行带这份资料目录、没有 --type= 的那个；子进程都带 --type=）。
    static List<uint> ProfilePids(string exe, string dir)
    {
        var list = new List<uint>();
        if (string.IsNullOrEmpty(exe) || string.IsNullOrEmpty(dir)) return list;
        string name = Path.GetFileName(exe);
        var snap = N.CreateToolhelp32Snapshot(2, 0);
        if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return list;
        var cands = new List<uint>();
        try
        {
            var e = new N.PROCESSENTRY32W { dwSize = (uint)Marshal.SizeOf(typeof(N.PROCESSENTRY32W)) };
            if (N.Process32FirstW(snap, ref e)) do { if (string.Equals(e.szExeFile, name, StringComparison.OrdinalIgnoreCase)) cands.Add(e.th32ProcessID); } while (N.Process32NextW(snap, ref e));
        }
        finally { N.CloseHandle(snap); }
        foreach (var pid in cands)
        {
            var cl = CommandLineOf(pid);
            if (cl == null || cl.IndexOf("--type=", StringComparison.OrdinalIgnoreCase) >= 0 || !HasProfileArg(cl, dir)) continue;
            // 刚被结束的进程在进程列表里还会留几秒（11-28 探针：结束 3 秒后还在），只算还活着的。
            if (string.Equals(ImageOf(pid, true), exe, StringComparison.OrdinalIgnoreCase) && PidAlive(pid)) list.Add(pid);
        }
        return list;
    }

    // 进程对象还没结束就算活着：被强制结束的浏览器，退出码马上就有了，但要过约 1 秒才真正退干净、放开资料目录（11-27 端到端实测）。
    static bool PidAlive(uint pid)
    {
        var h = N.OpenProcess(0x00100000 | 0x1000, false, pid);
        if (h == IntPtr.Zero) return false;
        try { return N.WaitForSingleObject(h, 0) == 0x102; } finally { N.CloseHandle(h); }
    }

    // 浏览器的普通顶层窗口：Chrome_WidgetWin_1 类、可见、没有拥有者、不是工具窗口、尺寸像样。
    // hidden：后台打开时浏览器按「隐藏窗口」启动，窗口建好了但不可见，也要认（只认够大的，浏览器自己的小辅助窗口不算）。
    static List<IntPtr> TopBrowserWindows(Func<uint, bool> processOk, bool hidden = false)
    {
        var list = new List<IntPtr>();
        N.EnumWindows((h, l) =>
        {
            bool shown = N.IsWindowVisible(h);
            if (!shown && !hidden) return true;
            if (ClassOf(h) != "Chrome_WidgetWin_1") return true;
            if (N.GetWindow(h, N.GW_OWNER) != IntPtr.Zero) return true;
            long ex = N.GetWindowLongPtr(h, N.GWL_EXSTYLE).ToInt64();
            if ((ex & N.WS_EX_TOOLWINDOW) != 0) return true;
            N.RECT r; N.GetWindowRect(h, out r);
            int least = shown ? 120 : 600;
            // 最小化的窗口尺寸只剩标题那一小条，照样是用户的窗口。
            if (!N.IsIconic(h) && (r.R - r.L < least || r.B - r.T < least)) return true;
            if (!processOk(PidOf(h))) return true;
            list.Add(h);
            return true;
        }, IntPtr.Zero);
        return list;
    }

    // windows 命令的过滤：给了 pids 就按进程号，否则按浏览器程序路径（只用来列出窗口，不用来认领窗口）。
    static Func<uint, bool> ProcessFilter(Dictionary<string, object> req)
    {
        var exe = S(req, "exe");
        var pids = new HashSet<uint>();
        object v;
        if (req.TryGetValue("pids", out v) && v is object[]) foreach (var p in (object[])v) pids.Add((uint)Convert.ToInt64(p));
        return pid => (pids.Count > 0 && pids.Contains(pid)) || (pids.Count == 0 && exe != null && string.Equals(ImageOf(pid), exe, StringComparison.OrdinalIgnoreCase));
    }

    static List<object> BrowserWindows(Dictionary<string, object> req)
    {
        var o = new List<object>();
        foreach (var h in TopBrowserWindows(ProcessFilter(req), B(req, "hidden")))
            o.Add(new Dictionary<string, object> { { "hwnd", Hs(h) }, { "pid", PidOf(h) }, { "title", TitleOf(h) } });
        return o;
    }

    // 等一个新的浏览器窗口出现：只认 Hub 专用资料的浏览器进程开出的窗口（见下面 isOurs）。不能只按浏览器程序认：
    // 用户自己的 Chrome 也是同一个 chrome.exe，按程序认会把他这时新开的窗口误吸进 Hub（11-28 合入前排查）。
    // 11-28 先试过查资料锁文件的持有者（重启管理器），机器满负荷时一次要 10–14 秒，改为读进程命令行。exclude 是启动前就已经在的窗口。
    static Dictionary<string, object> WaitWindow(Dictionary<string, object> req)
    {
        var exclude = new HashSet<long>();
        object v;
        if (req.TryGetValue("exclude", out v) && v is object[]) foreach (var x in (object[])v) exclude.Add(long.Parse(Convert.ToString(x)));
        int timeout = I(req, "timeoutMs", 20000);
        var pids = new HashSet<uint>();
        if (req.TryGetValue("pids", out v) && v is object[]) foreach (var p in (object[])v) pids.Add((uint)Convert.ToInt64(p));
        // 给了资料目录（Hub 总是给）：只认「这个浏览器程序、命令行带这份资料目录」的进程开出的窗口——
        // 不管 Hub 记没记着它的进程号（Hub 重启后，这份资料的浏览器可能还开着网页里点出来的普通窗口），也不怕进程号被回收再用。
        // 没给资料目录时按进程号认。每个进程只查一次（一次几毫秒）。
        string exe = S(req, "exe"), dir = S(req, "userDataDir");
        var verdict = new Dictionary<uint, bool>();
        Func<uint, bool> isOurs = pid =>
        {
            bool ok;
            if (verdict.TryGetValue(pid, out ok)) return ok;
            ok = dir != null ? UsesProfile(pid, exe, dir)
                : pids.Contains(pid) && (exe == null || string.Equals(ImageOf(pid, true), exe, StringComparison.OrdinalIgnoreCase));
            verdict[pid] = ok;
            return ok;
        };
        bool hidden = B(req, "hidden");
        var hiddenSince = new Dictionary<long, long>();
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < timeout)
        {
            foreach (var h in TopBrowserWindows(isOurs, hidden))
            {
                if (exclude.Contains(h.ToInt64())) continue;
                lock (Gate) { bool taken = false; foreach (var d in Docks.Values) if (d.Hwnd == h) taken = true; if (taken) continue; }
                bool shown = N.IsWindowVisible(h);
                if (!shown)
                {
                    // 等浏览器自己那次「显示」过去再接管，免得接管后又被它藏回去。
                    long first;
                    if (!hiddenSince.TryGetValue(h.ToInt64(), out first)) { hiddenSince[h.ToInt64()] = sw.ElapsedMilliseconds; continue; }
                    if (sw.ElapsedMilliseconds - first < 800) continue;
                }
                return new Dictionary<string, object> { { "ok", true }, { "visible", shown }, { "hwnd", Hs(h) }, { "pid", PidOf(h) }, { "title", TitleOf(h) }, { "ms", sw.ElapsedMilliseconds } };
            }
            Thread.Sleep(40);
        }
        return new Dictionary<string, object> { { "ok", false }, { "error", "浏览器窗口 " + (timeout / 1000) + " 秒内没有出现" } };
    }

    // ── 网页内容区：取浏览器窗口里最大的、可见的 Chrome_RenderWidgetHostHWND 子窗口 ──
    static int[] ContentRect(IntPtr h)
    {
        int[] best = null; long area = 0;
        N.EnumChildWindows(h, (c, l) =>
        {
            if (ClassOf(c) != "Chrome_RenderWidgetHostHWND" || !N.IsWindowVisible(c)) return true;
            N.RECT r; N.GetWindowRect(c, out r);
            long a = (long)(r.R - r.L) * (r.B - r.T);
            if (a > area) { area = a; best = Arr(r); }
            return true;
        }, IntPtr.Zero);
        return best;
    }

    static int[] MeasureFrame(IntPtr h)
    {
        var c = ContentRect(h);
        if (c == null) return null;
        N.RECT w; N.GetWindowRect(h, out w);
        var f = new[] { c[0] - w.L, c[1] - w.T, w.R - c[2], w.B - c[3] };
        if (f[0] < 0 || f[1] < 0 || f[2] < 0 || f[3] < 0 || f[1] > 400) return null;
        return f;
    }

    static int[] GuessFrame(IntPtr h)
    {
        if (LastFrame != null) return (int[])LastFrame.Clone();
        // 量不到也没有借鉴时按 Chrome 158 在 225% 下实测的边框（左 14、上 65、右 13、下 12）折算
        double s = 1.0; try { s = N.GetDpiForWindow(h) / 96.0; } catch { }
        return new[] { (int)Math.Round(6 * s), (int)Math.Round(29 * s), (int)Math.Round(6 * s), (int)Math.Round(5 * s) };
    }

    // ── 停靠 ──
    // 浏览器界面线程在 ms 毫秒内回应得了：跨进程同步摆窗口会一直等它回应，浏览器卡住就把助手整个拖住；
    // 系统要卡满 5 秒才判「没有响应」，刚卡住时靠这一下探测（11-28 第 2 轮审查）。
    static bool Responsive(IntPtr h, uint ms)
    {
        IntPtr r;
        return N.SendMessageTimeoutW(h, 0, IntPtr.Zero, IntPtr.Zero, 0x0002, ms, out r) != IntPtr.Zero;
    }

    // 窗口还是当初那个浏览器窗口：窗口句柄、进程号都会被系统回收再用，按句柄动手前核对进程号和窗口类（11-28 合入前审查）。
    static bool SameBrowserWindow(IntPtr h, uint pid)
    {
        return h != IntPtr.Zero && N.IsWindow(h) && pid != 0 && PidOf(h) == pid && ClassOf(h) == "Chrome_WidgetWin_1";
    }

    // 关窗：只发关窗消息，窗口真正消失前一直登记着（改记在 closing:<句柄> 名下，同一会话可以马上停靠新窗口）。
    // 网页弹「离开此网站？」拦下关窗时，窗口还在登记里，Hub 退出时恢复成普通窗口让用户处理，不留看不见的窗口。
    static Dictionary<string, object> Close(Dictionary<string, object> req)
    {
        var key = S(req, "key");
        IntPtr h = H(req, "hwnd");
        uint pid = (uint)I(req, "pid");
        Dock d = null;
        lock (Gate)
        {
            if (key != null) Docks.TryGetValue(key, out d);
            if (d == null && h != IntPtr.Zero) foreach (var x in Docks.Values) if (x.Hwnd == h) { d = x; break; }
            if (d != null) { h = d.Hwnd; pid = d.Pid; }
            if (!SameBrowserWindow(h, pid))
            {
                if (d != null) Docks.Remove(d.Key);
                return new Dictionary<string, object> { { "ok", true }, { "skipped", true } };
            }
            if (d == null) d = new Dock { Hwnd = h, Pid = pid, Owner = IntPtr.Zero };
            Docks.Remove(d.Key ?? "");
            d.Closing = true;
            d.Key = "closing:" + Hs(h);
            Docks[d.Key] = d;
        }
        N.PostMessageW(h, N.WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
        return Ok();
    }

    static Dictionary<string, object> Adopt(Dictionary<string, object> req)
    {
        var key = S(req, "key");
        var h = H(req, "hwnd");
        var owner = H(req, "owner");
        if (!N.IsWindow(h)) throw new Exception("浏览器窗口已经不在了");
        if (!N.IsWindow(owner)) throw new Exception("Hub 窗口已经不在了");
        uint expect = (uint)I(req, "pid");
        if (expect != 0 && !SameBrowserWindow(h, expect)) throw new Exception("浏览器窗口已经不在了");
        if (!Responsive(h, 1000)) throw new Exception("浏览器暂时没有响应");
        var d = new Dock { Key = key, Hwnd = h, Owner = owner, Pid = PidOf(h), Title = TitleOf(h) };
        d.Frame = MeasureFrame(h);
        if (d.Frame != null) LastFrame = (int[])d.Frame.Clone();
        N.SetWindowLongPtr(h, N.GWLP_HWNDPARENT, owner);
        if (B(req, "tool"))
        {
            // 不在任务栏和 Alt+Tab 里单独出现：改成工具窗口（要先藏起来再改，任务栏才会更新；随后的 place 会再显示）
            N.ShowWindow(h, N.SW_HIDE);
            long ex = N.GetWindowLongPtr(h, N.GWL_EXSTYLE).ToInt64();
            N.SetWindowLongPtr(h, N.GWL_EXSTYLE, new IntPtr((ex | N.WS_EX_TOOLWINDOW) & ~N.WS_EX_APPWINDOW));
        }
        lock (Gate) { Docks[key] = d; }
        return new Dictionary<string, object> { { "ok", true }, { "frame", d.Frame }, { "pid", d.Pid }, { "title", d.Title }, { "foreground", N.GetForegroundWindow() == h } };
    }

    // 同一个窗口的摆放、藏起、弹出和巡查重摆按窗口加锁，免得巡查线程在「弹出」做到一半时把窗口摆回 Hub（11-27 端到端 1 次）。
    static Dictionary<string, object> Place(Dock d, int x, int y, int w, int h, bool show, bool nudge, bool activate, bool async)
    {
        lock (d) return PlaceLocked(d, x, y, w, h, show, nudge, activate, async);
    }

    static Dictionary<string, object> PlaceLocked(Dock d, int x, int y, int w, int h, bool show, bool nudge, bool activate, bool async)
    {
        if (!N.IsWindow(d.Hwnd) || d.Closing) throw new Exception("浏览器窗口已经不在了");
        if (w < 1 || h < 1) throw new Exception("格子大小不对");
        if (d.Frame == null && N.IsWindowVisible(d.Hwnd)) d.Frame = MeasureFrame(d.Hwnd);
        var f = d.Frame ?? GuessFrame(d.Hwnd);
        // 边框变了（浏览器冒出提示条、换了缩放，巡查重新量过）也要重设窗口尺寸和裁剪区，只挪位置会露边或少一截。
        bool frameChanged = d.AppliedFrame == null || d.AppliedFrame[0] != f[0] || d.AppliedFrame[1] != f[1] || d.AppliedFrame[2] != f[2] || d.AppliedFrame[3] != f[3];
        bool sizeChanged = d.Target == null || d.Target[2] != w || d.Target[3] != h || d.Released || frameChanged;
        // 浏览器卡住时跨进程同步摆窗口会一直等它回应，把助手整个拖住（11-28 合入前审查）：先跳过，等下次摆放或巡查。
        // 拖动 Hub 时只挪位置、用不等回应的挪法，不用探测。
        if (!(async && !sizeChanged && !nudge && !show) && !Responsive(d.Hwnd, 300)) throw new Exception("浏览器暂时没有响应");
        uint flags = N.SWP_NOACTIVATE | N.SWP_NOOWNERZORDER;
        if (show) flags |= N.SWP_SHOWWINDOW; else flags |= N.SWP_NOZORDER;
        if (!sizeChanged && !nudge && !show) flags |= N.SWP_NOSIZE;
        if (async && !nudge) flags |= N.SWP_ASYNCWINDOWPOS;
        // 右边和下边多留约 1 个缩放单位：浏览器按自己的缩放把窗口尺寸取整，网页区常比要的少 1–2 像素（225% 下实测），
        // 少了就会从裁剪区里露出浏览器的边框；多留一点、再按格子精确裁掉，看到的正好是格子（11-27 端到端：不留时巡查每 300 毫秒来回重摆）。
        int over = Over(d.Hwnd);
        int wx = x - f[0], wy = y - f[1], ww = w + f[0] + f[2] + over, wh = h + f[1] + f[3] + over;
        // 显示时先差 1 像素再摆正：曾被完全盖住又藏起来的窗口，只显示不改尺寸会卡在「后台」状态（11-27 探针 12 次里 6 次）
        if (nudge) N.SetWindowPos(d.Hwnd, IntPtr.Zero, wx, wy, ww, wh - 1, flags & ~N.SWP_NOSIZE);
        N.SetWindowPos(d.Hwnd, IntPtr.Zero, wx, wy, ww, wh, flags);
        if (sizeChanged || nudge || show) { N.SetWindowRgn(d.Hwnd, N.CreateRectRgn(f[0], f[1], f[0] + w, f[1] + h), true); d.AppliedFrame = (int[])f.Clone(); }
        d.Target = new[] { x, y, w, h };
        d.Released = false;
        if (show) d.Shown = true;
        bool fg = false;
        if (activate) fg = Activate(d);
        return new Dictionary<string, object> { { "ok", true }, { "frame", f }, { "foreground", fg } };
    }

    static int Over(IntPtr h) { try { return Math.Max(1, (int)Math.Ceiling(N.GetDpiForWindow(h) / 96.0)); } catch { return 2; } }

    // Hub 网页内容区左上角在屏幕上的位置：Hub 窗口里最大的那个网页子窗口（主界面），找不到就用客户区原点。
    static N.POINT OwnerOrigin(IntPtr owner)
    {
        int[] best = null; long area = 0;
        N.EnumChildWindows(owner, (c, l) =>
        {
            if (ClassOf(c) != "Chrome_RenderWidgetHostHWND" || !N.IsWindowVisible(c)) return true;
            N.RECT r; N.GetWindowRect(c, out r);
            long a = (long)(r.R - r.L) * (r.B - r.T);
            if (a > area) { area = a; best = Arr(r); }
            return true;
        }, IntPtr.Zero);
        var p = new N.POINT();
        if (best != null) { p.X = best[0]; p.Y = best[1]; return p; }
        N.ClientToScreen(owner, ref p);
        return p;
    }

    // 按 Hub 网页里的 CSS 坐标（格子相对 Hub 网页左上角）换算成屏幕物理像素后停靠。scale = Hub 网页的 devicePixelRatio（已含界面缩放）；
    // 没给时按 Hub 窗口 DPI × zoom 估算（隐藏桌面上 Hub 网页可能按 1 倍画而系统报 225%，估算会错，所以 Hub 总是传 scale）。
    static Dictionary<string, object> PlaceCss(Dock d, Dictionary<string, object> req)
    {
        double cx = Convert.ToDouble(req["cx"]), cy = Convert.ToDouble(req["cy"]), cw = Convert.ToDouble(req["cw"]), ch = Convert.ToDouble(req["ch"]);
        object zv; double zoom = req.TryGetValue("zoom", out zv) && zv != null ? Convert.ToDouble(zv) : 1.0;
        if (zoom <= 0) zoom = 1.0;
        double s = zoom;
        object sv; double given = req.TryGetValue("scale", out sv) && sv != null ? Convert.ToDouble(sv) : 0;
        if (given > 0) s = given;
        else { try { s = N.GetDpiForWindow(d.Owner) / 96.0 * zoom; } catch { } }
        var o = OwnerOrigin(d.Owner);
        int x0 = (int)Math.Round(cx * s), y0 = (int)Math.Round(cy * s);
        int x1 = (int)Math.Round((cx + cw) * s), y1 = (int)Math.Round((cy + ch) * s);
        var res = Place(d, o.X + x0, o.Y + y0, Math.Max(1, x1 - x0), Math.Max(1, y1 - y0), B(req, "show"), B(req, "nudge"), B(req, "activate"), B(req, "async"));
        res["target"] = d.Target;
        return res;
    }

    // 把焦点交给浏览器窗口（用户刚在 Hub 里点开这个网页时用）：借前台线程的输入状态，绕过系统的前台锁。
    // 只在前台本来就是 Hub 或这个浏览器时才做——用户已经切到别的软件打字时绝不抢（11-28 合入前审查：网页打开得慢，
    // 完成时会把焦点从微信等别的程序抢走）。
    static bool Activate(Dock d)
    {
        var h = d.Hwnd;
        var fg = N.GetForegroundWindow();
        if (fg == h) return true;
        uint fgPid = fg == IntPtr.Zero ? 0 : PidOf(fg);
        bool ours = fgPid != 0 && (fgPid == d.Pid || (d.Owner != IntPtr.Zero && N.IsWindow(d.Owner) && fgPid == PidOf(d.Owner)));
        if (!ours) return false;
        uint pid;
        uint fgThread = N.GetWindowThreadProcessId(fg, out pid);
        uint me = N.GetCurrentThreadId();
        bool attached = fgThread != 0 && fgThread != me && N.AttachThreadInput(me, fgThread, true);
        try { N.BringWindowToTop(h); N.SetForegroundWindow(h); }
        finally { if (attached) N.AttachThreadInput(me, fgThread, false); }
        return N.GetForegroundWindow() == h;
    }

    // 弹出为独立窗口：去掉裁剪和拥有关系，恢复成普通窗口（任务栏里也看得到）。
    static Dictionary<string, object> Release(Dock d, int x, int y, int w, int h)
    {
        lock (d) return ReleaseLocked(d, x, y, w, h);
    }

    static Dictionary<string, object> ReleaseLocked(Dock d, int x, int y, int w, int h)
    {
        if (!N.IsWindow(d.Hwnd)) throw new Exception("浏览器窗口已经不在了");
        if (!Responsive(d.Hwnd, 1000)) throw new Exception("浏览器暂时没有响应");
        d.Released = true;   // 先标记：巡查线程看到就不再按停靠位置重摆
        N.ShowWindow(d.Hwnd, N.SW_HIDE);
        N.SetWindowRgn(d.Hwnd, IntPtr.Zero, true);
        long ex = N.GetWindowLongPtr(d.Hwnd, N.GWL_EXSTYLE).ToInt64();
        N.SetWindowLongPtr(d.Hwnd, N.GWL_EXSTYLE, new IntPtr(ex & ~N.WS_EX_TOOLWINDOW));
        N.SetWindowLongPtr(d.Hwnd, N.GWLP_HWNDPARENT, IntPtr.Zero);
        if ((w <= 0 || h <= 0) && d.Target != null)
        {
            // 没给位置：就在原来停靠的地方错开 48 像素，带上浏览器自己的标题栏和边框
            var f = d.Frame ?? GuessFrame(d.Hwnd);
            x = d.Target[0] - f[0] + 48; y = d.Target[1] - f[1] + 48; w = d.Target[2] + f[0] + f[2]; h = d.Target[3] + f[1] + f[3];
        }
        if (w > 0 && h > 0) N.SetWindowPos(d.Hwnd, IntPtr.Zero, x, y, w, h, N.SWP_NOZORDER | N.SWP_NOACTIVATE | N.SWP_FRAMECHANGED);
        N.SetWindowPos(d.Hwnd, IntPtr.Zero, 0, 0, 0, 0, N.SWP_NOMOVE | N.SWP_NOSIZE | N.SWP_SHOWWINDOW | N.SWP_FRAMECHANGED);
        d.Released = true; d.Shown = true;
        return new Dictionary<string, object> { { "ok", true }, { "foreground", Activate(d) } };
    }

    static Dictionary<string, object> Info(Dictionary<string, object> req)
    {
        IntPtr h = H(req, "hwnd");
        Dock d = null;
        var key = S(req, "key");
        if (key != null) lock (Gate) { if (Docks.TryGetValue(key, out d)) h = d.Hwnd; }
        var o = new Dictionary<string, object> { { "ok", true }, { "exists", N.IsWindow(h) } };
        if (!N.IsWindow(h)) return o;
        N.RECT r; N.GetWindowRect(h, out r);
        N.RECT box; int boxType = N.GetWindowRgnBox(h, out box);
        o["hwnd"] = Hs(h); o["pid"] = PidOf(h); o["title"] = TitleOf(h); o["class"] = ClassOf(h);
        o["visible"] = N.IsWindowVisible(h); o["iconic"] = N.IsIconic(h);
        o["rect"] = Arr(r); o["content"] = ContentRect(h);
        o["owner"] = Hs(N.GetWindow(h, N.GW_OWNER));
        o["exstyle"] = "0x" + N.GetWindowLongPtr(h, N.GWL_EXSTYLE).ToInt64().ToString("x");
        o["regionType"] = boxType; o["regionBox"] = Arr(box);
        o["foreground"] = N.GetForegroundWindow() == h;
        try { o["dpi"] = N.GetDpiForWindow(h); } catch { }
        if (d != null) { o["target"] = d.Target; o["frame"] = d.Frame; o["released"] = d.Released; o["shown"] = d.Shown; var po = OwnerOrigin(d.Owner); o["ownerOrigin"] = new[] { po.X, po.Y }; try { o["ownerDpi"] = N.GetDpiForWindow(d.Owner); } catch { } }
        return o;
    }

    static Dictionary<string, object> Capture(IntPtr h, string path)
    {
        if (!N.IsWindow(h)) throw new Exception("窗口不在了");
        N.RECT r; N.GetWindowRect(h, out r);
        int w = Math.Max(1, r.R - r.L), hh = Math.Max(1, r.B - r.T);
        bool ok;
        using (var bmp = new Bitmap(w, hh, PixelFormat.Format32bppArgb))
        {
            using (var g = Graphics.FromImage(bmp))
            {
                var dc = g.GetHdc();
                ok = N.PrintWindow(h, dc, 2);
                g.ReleaseHdc(dc);
            }
            bmp.Save(path, ImageFormat.Png);
        }
        return new Dictionary<string, object> { { "ok", true }, { "printed", ok }, { "rect", Arr(r) } };
    }

    // ── 巡查：窗口没了就报；标题变了就报；被停靠的窗口内容区跑偏（浏览器里冒出提示条、换了缩放）就重新摆正 ──
    static void Monitor()
    {
        for (; ; )
        {
            Thread.Sleep(300);
            List<Dock> all;
            lock (Gate) { all = new List<Dock>(Docks.Values); }
            foreach (var d in all)
            {
                try
                {
                    if (!N.IsWindow(d.Hwnd))
                    {
                        lock (Gate) { Dock cur; if (Docks.TryGetValue(d.Key, out cur) && cur == d) Docks.Remove(d.Key); else continue; }
                        if (d.Closing) continue;   // Hub 自己关的，不用报
                        // 窗口没了：等浏览器进程最多 1.5 秒（后台线程，不耽误巡查别的窗口），按退出码分清——
                        // 进程还在或正常退出（退出码 0）= 用户关了窗口；退出码非 0 = 浏览器崩溃或被结束。
                        // 事件带窗口句柄：这 1.5 秒里同一会话可能已经停靠了新窗口（回到首页、重新打开），Hub 按句柄核对，不误删新窗口。
                        var gone = d;
                        ThreadPool.QueueUserWorkItem(_ =>
                        {
                            try
                            {
                                uint code; bool exited = WaitExit(gone.Pid, 1500, out code);
                                Write(new Dictionary<string, object> { { "event", "closed" }, { "key", gone.Key }, { "hwnd", Hs(gone.Hwnd) }, { "pidAlive", !exited },
                                    { "exitCode", exited ? (object)(long)code : null }, { "crashed", exited && code != 0 && code != 259 } });
                            }
                            catch { }
                        });
                        continue;
                    }
                    if (d.Closing) continue;
                    var t = TitleOf(d.Hwnd);
                    if (t != d.Title) { d.Title = t; Write(new Dictionary<string, object> { { "event", "title" }, { "key", d.Key }, { "hwnd", Hs(d.Hwnd) }, { "title", t } }); }
                    // 摆放命令正拿着这个窗口时这一轮先跳过（不排队等锁）；浏览器卡住时也跳过，免得跨进程摆窗口把巡查拖住。
                    if (!System.Threading.Monitor.TryEnter(d)) continue;
                    try
                    {
                        if (d.Released || d.Closing || !d.Shown || d.Target == null || !N.IsWindowVisible(d.Hwnd) || N.IsIconic(d.Owner) || !Responsive(d.Hwnd, 200)) continue;
                        var c = ContentRect(d.Hwnd);
                        if (c == null) continue;
                        var tg = d.Target;
                        int dx = c[0] - tg[0], dy = c[1] - tg[1], dw = (c[2] - c[0]) - tg[2], dh = (c[3] - c[1]) - tg[3];
                        // 网页区左上角对齐、并且盖满格子（右下最多多出 over+2 像素）就不动；浏览器里冒出提示条、换了缩放才会超出这个范围。
                        int over = Over(d.Hwnd);
                        if (Math.Abs(dx) <= 1 && Math.Abs(dy) <= 1 && dw >= -1 && dh >= -1 && dw <= over + 2 && dh <= over + 2) continue;
                        var before = d.Frame;
                        var f = MeasureFrame(d.Hwnd);
                        if (f == null) continue;
                        d.Frame = f; LastFrame = (int[])f.Clone();
                        PlaceLocked(d, tg[0], tg[1], tg[2], tg[3], false, false, false, false);
                        Write(new Dictionary<string, object> { { "event", "realigned" }, { "key", d.Key }, { "off", new[] { dx, dy, dw, dh } }, { "frameBefore", before }, { "frame", f } });
                    }
                    finally { System.Threading.Monitor.Exit(d); }
                }
                catch { }
            }
        }
    }

    // Hub 退出：关掉所有登记着的窗口（含正在关的）；最多等 2.5 秒，还关不掉的（网页弹了「离开此网站？」）
    // 去掉拥有关系和裁剪、恢复成普通窗口显示出来，让用户自己处理，不留看不见的窗口和浏览器进程。
    static void CloseAll()
    {
        List<Dock> all;
        lock (Gate) { all = new List<Dock>(Docks.Values); Docks.Clear(); }
        all = all.FindAll(d => SameBrowserWindow(d.Hwnd, d.Pid));
        foreach (var d in all) N.PostMessageW(d.Hwnd, N.WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < 2500 && all.Exists(d => N.IsWindow(d.Hwnd))) Thread.Sleep(100);
        foreach (var d in all)
        {
            if (!SameBrowserWindow(d.Hwnd, d.Pid) || !Responsive(d.Hwnd, 300)) continue;
            try
            {
                N.SetWindowRgn(d.Hwnd, IntPtr.Zero, true);
                long ex = N.GetWindowLongPtr(d.Hwnd, N.GWL_EXSTYLE).ToInt64();
                N.SetWindowLongPtr(d.Hwnd, N.GWL_EXSTYLE, new IntPtr(ex & ~N.WS_EX_TOOLWINDOW));
                N.SetWindowLongPtr(d.Hwnd, N.GWLP_HWNDPARENT, IntPtr.Zero);
                N.SetWindowPos(d.Hwnd, IntPtr.Zero, 0, 0, 0, 0, N.SWP_NOMOVE | N.SWP_NOSIZE | N.SWP_NOZORDER | N.SWP_NOACTIVATE | N.SWP_SHOWWINDOW | N.SWP_FRAMECHANGED);
            }
            catch { }
        }
    }
}
