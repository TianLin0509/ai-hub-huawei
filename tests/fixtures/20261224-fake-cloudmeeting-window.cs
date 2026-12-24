// 会议前台验收用的「假云会议」（2026-12-24）：编译成 WeLinkMeeting.exe 运行。有真窗口（标题默认 CloudMeeting）、能像真会议软件一样占麦克风。
// 标准输入收命令，一行一个：mic on / mic off（入会 / 离会）、min / restore（最小化 / 还原）、second（再开一个同名窗口）、cover（用别的窗口把它盖住）、order（报两个窗口谁在上面）、quit。输入关闭时自己退出。
// 用法：WeLinkMeeting.exe <标题> <x> <y>。显示时不抢焦点。
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

class Mic {
  [StructLayout(LayoutKind.Sequential)] struct WaveFormat { public ushort tag, channels; public uint rate, bytesPerSec; public ushort align, bits, size; }
  [StructLayout(LayoutKind.Sequential)] struct WaveHdr { public IntPtr data; public uint length, recorded; public IntPtr user; public uint flags, loops; public IntPtr next, reserved; }
  [DllImport("winmm.dll")] static extern int waveInOpen(out IntPtr h, int device, ref WaveFormat f, IntPtr cb, IntPtr inst, int flags);
  [DllImport("winmm.dll")] static extern int waveInPrepareHeader(IntPtr h, IntPtr hdr, int size);
  [DllImport("winmm.dll")] static extern int waveInAddBuffer(IntPtr h, IntPtr hdr, int size);
  [DllImport("winmm.dll")] static extern int waveInStart(IntPtr h);
  [DllImport("winmm.dll")] static extern int waveInReset(IntPtr h);
  [DllImport("winmm.dll")] static extern int waveInClose(IntPtr h);
  IntPtr h; IntPtr[] hdrs; volatile bool on; Thread feed;
  public string Start() {
    if (on) return "on";
    var f = new WaveFormat { tag = 1, channels = 1, rate = 16000, bits = 16, align = 2, bytesPerSec = 32000 };
    int r = waveInOpen(out h, -1, ref f, IntPtr.Zero, IntPtr.Zero, 0); if (r != 0) return "open-failed " + r;
    int hs = Marshal.SizeOf(typeof(WaveHdr)); hdrs = new IntPtr[4];
    for (int i = 0; i < 4; i++) { var x = new WaveHdr { data = Marshal.AllocHGlobal(64000), length = 64000 }; hdrs[i] = Marshal.AllocHGlobal(hs); Marshal.StructureToPtr(x, hdrs[i], false); waveInPrepareHeader(h, hdrs[i], hs); waveInAddBuffer(h, hdrs[i], hs); }
    r = waveInStart(h); if (r != 0) return "start-failed " + r;
    on = true;
    feed = new Thread(() => { while (on) { foreach (var p in hdrs) { var x = (WaveHdr)Marshal.PtrToStructure(p, typeof(WaveHdr)); if ((x.flags & 1) == 0) continue; x.flags &= ~1u; x.recorded = 0; Marshal.StructureToPtr(x, p, false); waveInAddBuffer(h, p, hs); } Thread.Sleep(100); } }) { IsBackground = true };
    feed.Start(); return "on";
  }
  public string Stop() { if (!on) return "off"; on = false; feed.Join(); waveInReset(h); waveInClose(h); return "off"; }
}
class Meet : Form {
  int n = 0; System.Windows.Forms.Timer t = new System.Windows.Forms.Timer();
  protected override bool ShowWithoutActivation { get { return true; } }
  public Meet(string title, int x, int y) {
    Text = title; StartPosition = FormStartPosition.Manual; Location = new Point(x, y); Size = new Size(960, 600); BackColor = Color.FromArgb(28, 40, 62); DoubleBuffered = true;
    t.Interval = 1000; t.Tick += (s, e) => { n++; Invalidate(); }; t.Start();
  }
  protected override void OnPaint(PaintEventArgs e) {
    base.OnPaint(e); var g = e.Graphics; g.FillRectangle(Brushes.White, 60, 50, 820, 440);
    using (var a = new Font("Microsoft YaHei", 22, FontStyle.Bold)) using (var b = new Font("Microsoft YaHei", 15)) {
      g.DrawString("上行测量增益评审", a, Brushes.Black, 90, 80);
      g.DrawString("小区吞吐提升 18%\n边缘用户体验提升 32%\n下周三前完成外场测试报告", b, Brushes.DimGray, 94, 150); g.DrawString(n + " s", b, Brushes.Gray, 780, 440); }
  }
}
class Program {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [STAThread] static void Main(string[] a) {
    string title = a.Length > 0 ? a[0] : "CloudMeeting"; int x = a.Length > 1 ? int.Parse(a[1]) : 80, y = a.Length > 2 ? int.Parse(a[2]) : 80;
    var mic = new Mic(); var f = new Meet(title, x, y); Form second = null, cover = null;
    Action<string> say = s => { Console.Out.WriteLine(s); Console.Out.Flush(); };
    f.Shown += (s, e) => { say("ready " + f.Handle.ToInt64());
      new Thread(() => { string line; while ((line = Console.In.ReadLine()) != null) { string c = line.Trim(); if (c == "quit") break;
          f.Invoke((Action)(() => {
            if (c == "mic on") say("mic " + mic.Start()); else if (c == "mic off") say("mic " + mic.Stop());
            else if (c == "min") { f.WindowState = FormWindowState.Minimized; say("min"); } else if (c == "restore") { f.WindowState = FormWindowState.Normal; say("restore"); }
            else if (c == "cover") { if (cover == null) { cover = new Form(); cover.Text = "别的窗口"; cover.StartPosition = FormStartPosition.Manual; cover.Bounds = new Rectangle(x - 20, y - 20, 1040, 680); cover.BackColor = Color.LightSteelBlue; cover.Show(); } cover.BringToFront(); cover.Activate(); say("cover"); }
            else if (c == "order") { string first = "none"; EnumWindows((h, l) => { if (h == f.Handle) { first = "meeting"; return false; } if (cover != null && h == cover.Handle) { first = "cover"; return false; } return true; }, IntPtr.Zero); say("order " + first); }
            else if (c == "second") { if (second == null) { second = new Meet(title, x + 60, y + 60); second.Show(); say("second " + second.Handle.ToInt64()); } else { second.Close(); second = null; say("second closed"); } }
          })); }
        try { f.Invoke((Action)(() => { mic.Stop(); Application.Exit(); })); } catch { Environment.Exit(0); } }) { IsBackground = true }.Start(); };
    Application.Run(f);
  }
}
