// 绿区真机验收用的「假云会议」（2026-12-21）：编译成 WeLinkMeeting.exe 运行。
// 像真的会议软件那样占住麦克风（Windows 会把它记成「正在使用麦克风」），等 preroll 秒后从扬声器放一段会议录音（当对方声音），
// 放完再占 hold 秒后释放麦克风退出（= 离会）。用法：WeLinkMeeting.exe <wav 路径或 -> <preroll 秒> <hold 秒> [nofeed]
// 2026-12-22 修：原版只排 4 块 2 秒缓冲、用完不续，约 8 秒后采集就停了，Windows 随即把它记成「已停用麦克风」，
// 伴侣按离会停录（12-22 绿区 388a：伴侣录音只有 7 秒、在放音前就停）。现在像真会议软件一样边采边续缓冲，直到离会。
// 第 4 个参数 nofeed 复现旧行为（只给绿区对照取证用）。
using System;
using System.Media;
using System.Runtime.InteropServices;
using System.Threading;

class FakeMeeting {
  [StructLayout(LayoutKind.Sequential)] struct WaveFormat { public ushort tag, channels; public uint rate, bytesPerSec; public ushort align, bits, size; }
  [StructLayout(LayoutKind.Sequential)] struct WaveHdr { public IntPtr data; public uint length, recorded; public IntPtr user; public uint flags, loops; public IntPtr next, reserved; }
  [DllImport("winmm.dll")] static extern int waveInOpen(out IntPtr h, int device, ref WaveFormat f, IntPtr cb, IntPtr inst, int flags);
  [DllImport("winmm.dll")] static extern int waveInPrepareHeader(IntPtr h, IntPtr hdr, int size);
  [DllImport("winmm.dll")] static extern int waveInUnprepareHeader(IntPtr h, IntPtr hdr, int size);
  [DllImport("winmm.dll")] static extern int waveInAddBuffer(IntPtr h, IntPtr hdr, int size);
  [DllImport("winmm.dll")] static extern int waveInStart(IntPtr h);
  [DllImport("winmm.dll")] static extern int waveInReset(IntPtr h);
  [DllImport("winmm.dll")] static extern int waveInClose(IntPtr h);
  const uint WHDR_DONE = 1;

  static int Main(string[] a) {
    var f = new WaveFormat { tag = 1, channels = 1, rate = 16000, bits = 16, align = 2, bytesPerSec = 32000 };
    IntPtr h;
    int r = waveInOpen(out h, -1, ref f, IntPtr.Zero, IntPtr.Zero, 0);
    Console.WriteLine("mic-open " + r);
    if (r != 0) return 2;
    bool feed = !(a.Length > 3 && a[3] == "nofeed");
    int hs = Marshal.SizeOf(typeof(WaveHdr));
    // 两种模式缓冲一样（4 块 × 2 秒 = 8 秒，与原版相同），只差用完续不续，对照才只有一个变量。
    var hdrs = new IntPtr[4];
    for (int i = 0; i < hdrs.Length; i++) {
      var hdr = new WaveHdr { data = Marshal.AllocHGlobal(64000), length = 64000 };
      hdrs[i] = Marshal.AllocHGlobal(hs); Marshal.StructureToPtr(hdr, hdrs[i], false);
      int pr = waveInPrepareHeader(h, hdrs[i], hs), ar = pr == 0 ? waveInAddBuffer(h, hdrs[i], hs) : -1;
      if (pr != 0 || ar != 0) { Console.WriteLine("buffer-failed prepare=" + pr + " add=" + ar); waveInClose(h); return 3; }
    }
    int sr = waveInStart(h);
    Console.WriteLine("mic-start " + sr + (feed ? "" : " nofeed"));
    if (sr != 0) { waveInClose(h); return 4; }
    int preroll = a.Length > 1 ? int.Parse(a[1]) : 0, hold = a.Length > 2 ? int.Parse(a[2]) : 0;
    string wav = a.Length > 0 && a[0] != "-" ? a[0] : null;
    // 放音在另一个线程：主线程要一直续缓冲，麦克风才算一直在用。
    var done = new ManualResetEvent(false);
    string playError = null;
    new Thread(() => {
      Thread.Sleep(preroll * 1000);
      if (wav != null) { Console.WriteLine("play " + wav); try { new SoundPlayer(wav).PlaySync(); Console.WriteLine("played"); } catch (Exception e) { playError = e.Message; Console.WriteLine("play-failed " + e.Message); } }
      Thread.Sleep(hold * 1000);
      done.Set();
    }) { IsBackground = true }.Start();
    long refills = 0; int refillError = 0;
    while (!done.WaitOne(100)) {
      if (!feed || refillError != 0) continue;
      foreach (var p in hdrs) {
        var hdr = (WaveHdr)Marshal.PtrToStructure(p, typeof(WaveHdr));
        if ((hdr.flags & WHDR_DONE) == 0) continue;
        hdr.flags &= ~WHDR_DONE; hdr.recorded = 0; Marshal.StructureToPtr(hdr, p, false);
        int ar = waveInAddBuffer(h, p, hs);
        if (ar == 0) refills++; else { refillError = ar; Console.WriteLine("refill-failed " + ar); break; }
      }
    }
    waveInReset(h);
    foreach (var p in hdrs) waveInUnprepareHeader(h, p, hs);
    waveInClose(h);
    Console.WriteLine("mic-closed refills=" + refills);
    // 假会议自己出了故障（续不上缓冲、放不出声音）：返回非零，驱动按「测试环境出错」报，不算产品失败。
    if (refillError != 0) return 5;
    if (playError != null) return 6;
    return 0;
  }
}
