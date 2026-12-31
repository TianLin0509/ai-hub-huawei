# WeLink 单个会话导出的界面驱动（opus30 2026-12-24 真机走通后重写）。
# 做法：后台截图（PrintWindow）+ 本机文字识别 + 向 WeLink 窗口投递点击消息。不抢焦点、不动鼠标、不碰剪贴板、不改系统设置，锁屏时也能用。
# 让路规则（用户优先）：
#  - 没锁屏时，要键鼠闲置不少于 180 秒才开始；锁着屏说明人不在，可以直接开始。
#  - 每一步动手前复核：系统「最近输入」变了、或者从锁屏变成解锁，就是人回来了，立刻停；我们从不注入输入，所以这个判断不会误伤自己。
#  - -Attended（非可见模式边用边导）：WeLink 处于前台默认算本人在用并让开；期间键盘输入或在 WeLink 上点击/滚轮即停。
#  - -Visible（本人看着它做，右下角配有进度与暂停卡片）：不再因键鼠活动或 WeLink 在前台自动打断，由本人需要时手动点「暂停 / 停止」；打开聊天前若正在别处打字则静默等停笔 1.5 秒免得误落进聊天框；被别的窗口全挡住时停下提示。
#  - -Link <链接前缀>（调用方确认过这个人没有未读时才带；公开版不带公司域名，没有这一项）：按工号直接打开聊天，不翻列表；打开后照样核对标题是不是这个人。
#  - -Scan：只从头到尾翻一遍会话列表，看工作目录 who.tsv 里的人谁的头像带未读红点，不点开任何人；输出只有名单里的序号。
#  - 只点认得出的东西：文字认不出、图标间距对不上、弹窗标题不一样，都直接停，不按经验坐标盲点。
#  - 从不打字到 WeLink 窗口里（搜索框、输入框都不碰），不会误发消息。找人只在左侧会话列表里按工号或全名找。
#  - 目标会话有未读消息就跳过，不替用户标成已读。
#  - 退出时只关自己打开的「聊天记录」窗口和选文件夹的框。
#  - 只在本机运行；输出只有步骤名和结果，不含会话内容、人名和账号。
# 坐标都按界面上认出的文字和图标间距推算（u ＝ 界面缩放），不写死像素。
# -SelfTest：跑让路、日历、图标识别的场景（单测 tests/unit-20261223-welink-export-driver-gate.test.js 调用），不碰真实窗口。
param([string]$Name='', [string]$Id='', [string]$Since='', [string]$Out='', [switch]$AllChats, [switch]$Group,[switch]$ByName, [string]$Link='', [switch]$Scan, [switch]$Roster, [int]$Max=0, [int]$FromAt=0, [switch]$Attended, [switch]$Visible, [switch]$Raise, [switch]$SelfFront, [uint32]$PrevInput=0, [switch]$Warm, [double]$Scale=0,[string]$WarmKey,[string]$OwnPids,[switch]$Probe, [switch]$SelfTest, [switch]$Worker)
if($Visible){ $Attended=$true }
# 姓名和工号走环境变量，不出现在进程命令行里
if(!$Name){ $Name=[string]$env:WLDRV_NAME; $Id=[string]$env:WLDRV_ID }; $Alt=[string]$env:WLDRV_ALT; $env:WLDRV_NAME=$null; $env:WLDRV_ID=$null; $env:WLDRV_ALT=$null
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
if($Worker){ [Console]::InputEncoding=[Text.UTF8Encoding]::new($false) }
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
Add-Type -AssemblyName System.Drawing
$wlDrvSrc=@'
using System; using System.Text; using System.Drawing; using System.Drawing.Drawing2D; using System.Drawing.Imaging; using System.Runtime.InteropServices; using System.Collections.Generic; using System.Linq; using System.Threading;
namespace WLDrv {
 public interface ISys { bool Locked(); uint Now(); uint LastInput(); bool Front(); bool Touch(); bool Over(); bool Typed(uint ms); bool Clicked(uint ms); }
 // 分清「在用 WeLink」「在别处打字」「鼠标点击」和「只在别的屏挪鼠标/滚滚轮」：
 // 键盘按键在任意窗口算打字（Busy 等待停笔、WeLink 自弹时按 Typed 判刚在打字），WeLink 在前台时无论光标在哪块屏都算在用 WeLink；
 // 鼠标点击/滚轮仅光标在 WeLink 上（over）才算在用 WeLink，拖动小条或在副屏滚网页不误停；Clicked 记录驱动启动后的点击（不含启动前点开始/继续），用来识别点任务栏切进 WeLink
 public class Hands {
  uint last,weAt,typeAt,clickAt; int x,y; bool init,hasWe,hasType,hasClick;
  public void See(uint li,int cx,int cy,bool btn,bool key,bool over,uint now){bool wheelOnWe=over&&init&&li!=last&&cx==x&&cy==y;if(key){typeAt=now;hasType=true;}if(btn){clickAt=now;hasClick=true;}if(key||(over&&btn)||wheelOnWe){weAt=now;hasWe=true;}init=true;last=li;x=cx;y=cy;}
  public bool Just(uint now){return hasWe&&unchecked(now-weAt)<700;}
  public bool Typing(uint now,uint ms){return hasType&&unchecked(now-typeAt)<ms;}
  public bool Clicking(uint now,uint ms){return hasClick&&unchecked(now-clickAt)<ms;}
 }
 public class RealSys : ISys {
  [StructLayout(LayoutKind.Sequential)] struct LAST{public uint size,at;}
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LAST l);
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint f,bool i,uint a);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr h);
  public static readonly int MY_SID=System.Diagnostics.Process.GetCurrentProcess().SessionId;
  static readonly bool WIN10_PLUS=Environment.OSVersion.Version.Major>=10;
  [DllImport("user32.dll",CharSet=CharSet.Unicode,ExactSpelling=true)] static extern bool GetUserObjectInformationW(IntPtr d,int index,StringBuilder name,int bytes,out int needed);
  [DllImport("wtsapi32.dll",ExactSpelling=true)] static extern bool WTSQuerySessionInformationW(IntPtr server,int session,int info,out IntPtr buf,out int bytes);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr buf);
  // 原生 LEVEL1 的三个名称字段留空，不读取用户名。LogonTime 等 LARGE_INTEGER 决定联合体的 8 字节对齐。
  [StructLayout(LayoutKind.Explicit,CharSet=CharSet.Unicode,Size=224)]
  struct Level1 {
   [FieldOffset(0)] public int SessionId;
   [FieldOffset(4)] public int SessionState;
   [FieldOffset(8)] public int SessionFlags;
   [FieldOffset(160)] public long LogonTime;
  }
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
  struct WTSInfoEx { public int Level; public Level1 Data; }
  public static bool LogonLocked(){
   try{
    var list=System.Diagnostics.Process.GetProcessesByName("LogonUI");
    try{return list.Any(p=>p.SessionId==MY_SID);}finally{foreach(var p in list)p.Dispose();}
   }catch{return true;}
  }
  static bool? Decode(int level,int sid,int flags){
   if(level!=1||sid!=MY_SID||(flags!=0&&flags!=1))return null;
   return flags==0;
  }
  static bool? SessionLock(){
   if(!WIN10_PLUS)return null;
   IntPtr buf=IntPtr.Zero;int bytes;
   try{
    if(!WTSQuerySessionInformationW(IntPtr.Zero,-1,25,out buf,out bytes)||buf==IntPtr.Zero||bytes<Marshal.SizeOf(typeof(WTSInfoEx)))return null;
    var info=(WTSInfoEx)Marshal.PtrToStructure(buf,typeof(WTSInfoEx));
    return Decode(info.Level,info.Data.SessionId,info.Data.SessionFlags);
   }catch{return null;}finally{if(buf!=IntPtr.Zero)WTSFreeMemory(buf);}
  }
  public static bool SessionValid(){return !WIN10_PLUS||SessionLock().HasValue;}
  public static bool[] LockCases(){
   return new bool[]{Decode(1,MY_SID,0)??false,Decode(1,MY_SID,1)??true,
    Decode(1,MY_SID,-1)??true,Decode(1,MY_SID,-1)??false,
    Decode(1,-1,1)??true,Decode(2,MY_SID,0)??false,
    Resolve(null,()=>true),Resolve(null,()=>false)};
  }
  static bool Resolve(bool? state,Func<bool> fallback){return state??fallback();}
  public readonly System.Diagnostics.Stopwatch LockTime=new System.Diagnostics.Stopwatch();
  public bool Locked(){
   LockTime.Start();
   try{
    IntPtr d=OpenInputDesktop(0,false,0x0100);if(d==IntPtr.Zero)return true;
    try{
     var name=new StringBuilder(256);int needed;
     if(!GetUserObjectInformationW(d,2,name,name.Capacity*2,out needed))return LogonLocked();
     if(!String.Equals(name.ToString(),"Default",StringComparison.OrdinalIgnoreCase))return true;
    }finally{CloseDesktop(d);}
    return Resolve(SessionLock(),LogonLocked);
   }catch{return LogonLocked();}finally{LockTime.Stop();}
  }
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);
  public bool Front(){uint p;IntPtr h=GetForegroundWindow();if(h==IntPtr.Zero)return false;GetWindowThreadProcessId(h,out p);try{return System.Diagnostics.Process.GetProcessById((int)p).ProcessName.StartsWith("WeLink",StringComparison.OrdinalIgnoreCase);}catch{return true;}}
  [StructLayout(LayoutKind.Sequential)] struct PT{public int X,Y;}
  [DllImport("user32.dll")] static extern bool GetCursorPos(out PT p);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int k);
  readonly Hands hands=new Hands(); bool was; int popped; public int Popped{get{return popped;}} // popped：WeLink 自己跳到最前面几次，只记数，不去动焦点
  // 进程刚起时清掉 GetAsyncKeyState 历史低位 0x0001（比如用户刚点完「开始导出/继续」留下的），免得首帧误判动手
  public RealSys(){for(int k=1;k<=254;k++)GetAsyncKeyState(k);}
  public static bool AnyKey(){for(int k=8;k<=254;k++)if((GetAsyncKeyState(k)&0x8001)!=0)return true;return false;}
  // 本人是不是正在用 WeLink：它在最前面，且刚有键盘按键，或光标在 WeLink 上点击/滚动；拖动不收焦点的小条、在副屏滚网页都不算
  public bool Touch(){PT p;GetCursorPos(out p);bool btn=((GetAsyncKeyState(1)|GetAsyncKeyState(2))&0x8001)!=0;bool key=AnyKey();bool over=Over();uint now=Now();hands.See(LastInput(),p.X,p.Y,btn,key,over,now);bool f=Front(),j=hands.Just(now);if(f&&!was&&!j)popped++;was=f;return f&&j;}
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(PT p);
  // 光标是不是停在 WeLink 上：在别的屏幕上挪鼠标、点别的窗口，都和它无关
  public bool Over(){PT p;if(!GetCursorPos(out p))return false;uint o;IntPtr h=WindowFromPoint(p);if(h==IntPtr.Zero)return false;GetWindowThreadProcessId(h,out o);try{return System.Diagnostics.Process.GetProcessById((int)o).ProcessName.StartsWith("WeLink",StringComparison.OrdinalIgnoreCase);}catch{return false;}}
  public bool Typed(uint ms){return hands.Typing(Now(),ms);}
  public bool Clicked(uint ms){return hands.Clicking(Now(),ms);}
  public bool Busy(uint ms){Touch();return hands.Typing(Now(),ms);}
  public uint Now(){return unchecked((uint)Environment.TickCount);}
  public uint LastInput(){LAST l=new LAST();l.size=8;return GetLastInputInfo(ref l)?l.at:Now();}
 }
 public class FakeSys : ISys { public uint T=10000000,Last=1; public bool Lock=false,Fore=false,Press=false,On=false,KeyRecent=false,ClickRecent=false; public bool Over(){return On;} public bool Front(){return Fore;} public bool Touch(){return Fore&&Press;} public bool Typed(uint ms){return KeyRecent;} public bool Clicked(uint ms){return ClickRecent;} public bool Locked(){return Lock;} public uint Now(){return T;} public uint LastInput(){return Last;} }
 // 让路闸门：返回 "ok" 才能动手；一旦失败就锁死，后面一律不再动
 public class Gate {
  readonly ISys S; readonly bool attended; readonly bool selfFront; readonly uint prevInput; readonly bool manual; uint at; bool locked, begun, dead, wasFront; public bool SelfPopped{get;private set;} public string Why=""; public const int MIN_IDLE_MS=180000; public const int POP_ACTIVE_MS=30000;
  public Gate(ISys s):this(s,false,false,0,false){}
  public Gate(ISys s,bool a):this(s,a,false,0,false){}
  public Gate(ISys s,bool a,bool sf,uint pi):this(s,a,sf,pi,false){}
  public Gate(ISys s,bool a,bool sf,uint pi,bool m){S=s;attended=a;selfFront=sf;prevInput=pi;manual=m;}
  string Fail(string w){dead=true;Why=w;return w;}
  public string Begin(){ if(manual){ locked=S.Locked(); begun=true; return "ok"; } if(attended){ if(S.Touch())return Fail("busy"); if(S.Front()){ if(!(selfFront&&!S.Over()&&S.LastInput()==prevInput))return Fail("busy"); wasFront=true; SelfPopped=true; } begun=true; return "ok"; } locked=S.Locked(); at=S.LastInput(); if(!locked&&unchecked((int)(S.Now()-at))<MIN_IDLE_MS)return Fail("busy"); begun=true; return "ok"; }
  // 只容忍刚发出直达请求后的首次自弹。任何新输入、鼠标按下、键盘动作都保留原让路规则。
  uint openAt,openInput; bool opening; public bool LinkPopped{get;private set;}
  public void Opening(){openInput=S.LastInput();openAt=S.Now();opening=!S.Front()&&!S.Typed(1500)&&!S.Clicked(1000);}
  public bool Ready(){return manual||(!S.Touch()&&!S.Front()&&!S.Clicked(1000)&&!S.Typed(1500));}
  public string Check(){
   if(dead)return Why; if(!begun)return Fail("init");
   if(manual){ bool lk=S.Locked(); if(locked&&!lk)return Fail("user"); locked=lk; return "ok"; }
   if(attended){
    if(S.Touch())return Fail("user");
    bool f=S.Front();
    if(opening&&(unchecked(S.Now()-openAt)>2500||S.LastInput()!=openInput))opening=false;
    if(f&&!wasFront){
     if(S.Clicked(1000))return Fail("user");
     if(S.Typed(POP_ACTIVE_MS)&&!opening)return Fail("popped");
     if(opening)LinkPopped=true; SelfPopped=true; opening=false;
    }
    wasFront=f; return "ok";
   }
   if(S.LastInput()!=at)return Fail("user"); bool k=S.Locked(); if(locked&&!k)return Fail("user"); locked=k; return "ok";
  }
 }
 public static class Win {
  [StructLayout(LayoutKind.Sequential)] public struct RECT{public int L,T,R,B;}
  [StructLayout(LayoutKind.Sequential)] public struct POINT{public int X,Y;}
  public delegate bool EnumProc(IntPtr h,IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f,IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p,EnumProc f,IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder s,int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern int GetLongPathNameW(string a,StringBuilder b,int n);
  // 目录可能写成系统缩写（C:\Users\ABCDEF~1\…），弹出来的文件夹窗口报的是完整路径：先换成完整的再比
  public static string Long(string s){ var b=new StringBuilder(1024); return !string.IsNullOrEmpty(s)&&GetLongPathNameW(s,b,1024)>0?b.ToString():s; }
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,uint f);
  // 返回全部遮挡进程。露出任一点返回空，未知归属或最小化用 0，禁止自行抬窗。
  public static int Owner(IntPtr h){uint p;GetWindowThreadProcessId(h,out p);return (int)p;}
  public static bool Alive(IntPtr h){return h!=IntPtr.Zero&&IsWindowVisible(h);}
  public static int[] Covers(IntPtr h){
   Dpi();RECT r;
   if(h==IntPtr.Zero||!IsWindowVisible(h)||!GetWindowRect(h,out r)||IsIconic(h))return new int[]{0};
   var found=new HashSet<int>();
   for(int i=1;i<16;i++)for(int k=1;k<16;k++){
    POINT p;p.X=r.L+(r.R-r.L)*i/16;p.Y=r.T+(r.B-r.T)*k/16;
    IntPtr top=GetAncestor(WindowFromPoint(p),2);
    if(top==h)return new int[0];
    found.Add(Owner(top));
   }
   return found.ToArray();
  }
  public static bool Hidden(IntPtr h){return Covers(h).Length>0;}
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  public static int WindowDpi(IntPtr h){Dpi();try{return (int)GetDpiForWindow(h);}catch{return 0;}}
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h,out RECT r);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h,ref POINT p);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h,IntPtr dc,uint f);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll",ExactSpelling=true)] static extern bool PostMessageW(IntPtr h,uint m,IntPtr w,IntPtr l);
  static void CheckedPost(IntPtr h,uint m,IntPtr w,IntPtr l){
   if(!PostMessageW(h,m,w,l))throw new InvalidOperationException("post-failed");
  }
  [DllImport("user32.dll",CharSet=CharSet.Unicode,EntryPoint="SendMessageTimeoutW")] static extern IntPtr SendGet(IntPtr h,uint m,IntPtr w,StringBuilder l,uint f,uint t,out IntPtr r);
  [DllImport("user32.dll",CharSet=CharSet.Unicode,EntryPoint="SendMessageTimeoutW")] static extern IntPtr SendSet(IntPtr h,uint m,IntPtr w,string l,uint f,uint t,out IntPtr r);
  public static void Dpi(){try{SetThreadDpiAwarenessContext(new IntPtr(-4));}catch{}}
  public static string Cls(IntPtr h){var s=new StringBuilder(256);GetClassName(h,s,256);return s.ToString();}
  public static string Text(IntPtr h){var s=new StringBuilder(2048);IntPtr r;SendGet(h,0x000D,(IntPtr)2048,s,2,1500,out r);return s.ToString();}
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h,out RECT r);
  // 坐标一律按客户区算：窗口最大化时四周有一圈在屏幕外，按整窗算会把缩放和列的位置带偏
  public static int[] Size(IntPtr h){Dpi();RECT r;GetClientRect(h,out r);return new int[]{r.R,r.B};}
  public static List<IntPtr> Tops(int[] pids){var o=new List<IntPtr>();EnumWindows((h,l)=>{uint p;GetWindowThreadProcessId(h,out p);if(Array.IndexOf(pids,(int)p)>=0&&IsWindowVisible(h))o.Add(h);return true;},IntPtr.Zero);return o;}
  public static List<IntPtr> Kids(IntPtr t){var o=new List<IntPtr>();EnumChildWindows(t,(h,l)=>{o.Add(h);return true;},IntPtr.Zero);return o;}
  public static List<IntPtr> NativeDialogs(int ownerPid){
   var dialogs=new List<IntPtr>();
   if(ownerPid>0)EnumWindows((h,l)=>{if(Owner(h)==ownerPid&&IsWindowVisible(h)&&Cls(h)=="#32770")dialogs.Add(h);return true;},IntPtr.Zero);
   return dialogs;
  }
  public static IntPtr[] DialogControls(IntPtr dlg){
   var found=new IntPtr[3];
   EnumChildWindows(dlg,(h,l)=>{
    int id=GetDlgCtrlID(h);
    if(id==1152&&found[0]==IntPtr.Zero&&Cls(h)=="Edit")found[0]=h;
    if((id==1||id==2)&&found[id]==IntPtr.Zero&&Cls(h)=="Button")found[id]=h;
    return true;
   },IntPtr.Zero);
   return found;
  }
  public static bool HasExplorer(){
   bool found=false;
   EnumWindows((h,l)=>{found=IsWindowVisible(h)&&Cls(h)=="CabinetWClass";return !found;},IntPtr.Zero);
   return found;
  }
  public static IntPtr Ctl(IntPtr dlg,string cls,int id){foreach(var k in Kids(dlg))if(Cls(k)==cls&&GetDlgCtrlID(k)==id)return k;return IntPtr.Zero;}
  static IntPtr LP(int x,int y){return (IntPtr)(((y&0xFFFF)<<16)|(x&0xFFFF));}
  static int[] Off(IntPtr h){Dpi();RECT r;GetWindowRect(h,out r);POINT o=new POINT();ClientToScreen(h,ref o);return new int[]{o.X-r.L,o.Y-r.T};}
  public static void Hover(IntPtr h,int x,int y){CheckedPost(h,0x0200,IntPtr.Zero,LP(x,y));}
  public static void Down(IntPtr h,int x,int y){CheckedPost(h,0x0201,(IntPtr)1,LP(x,y));}
  public static void MoveHeld(IntPtr h,int x,int y){CheckedPost(h,0x0200,(IntPtr)1,LP(x,y));}
  public static void Up(IntPtr h,int x,int y){CheckedPost(h,0x0202,IntPtr.Zero,LP(x,y));}
  public static void CancelMode(IntPtr h){PostMessageW(h,0x001F,IntPtr.Zero,IntPtr.Zero);}
  public static void SetText(IntPtr h,string s){IntPtr r;SendSet(h,0x000C,IntPtr.Zero,s,2,2000,out r);}
  public static void Push(IntPtr button){CheckedPost(button,0x00F5,IntPtr.Zero,IntPtr.Zero);}
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int w,int t,uint f);
  [StructLayout(LayoutKind.Sequential)] struct PLACE{public int len,flags,show;public POINT min,max;public RECT normal;}
  [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr h,ref PLACE p);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h,int n);
  // 最小化之前的大小
  public static int[] Normal(IntPtr h){Dpi();var p=new PLACE();p.len=Marshal.SizeOf(p);return GetWindowPlacement(h,ref p)?new int[]{p.normal.R-p.normal.L,p.normal.B-p.normal.T}:new int[]{0,0};}
  [StructLayout(LayoutKind.Sequential)] struct MON{public int size;public RECT all,work;public uint flags;}
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h,uint f);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(POINT p,uint f);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr m,ref MON i);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  public static int[] Place(IntPtr h){Dpi();RECT r;GetWindowRect(h,out r);return new int[]{r.L,r.T};}
  // 窗口被完全挡住时 WeLink 会停止刷新画面。不激活地露出来：Raise 整窗放到最上面（人不在时用）；
  // Edge 挪到桌面最外侧，只露 2 像素（边用边导时用）；Home 放回原位、压到最底下
  public static void Raise(IntPtr h){SetWindowPos(h,(IntPtr)(-1),0,0,0,0,0x0013);SetWindowPos(h,(IntPtr)(-2),0,0,0,0,0x0013);}
  delegate bool MonProc(IntPtr m,IntPtr d,ref RECT r,IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr d,IntPtr c,MonProc f,IntPtr l);
  [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr m,int t,out uint x,out uint y);
  static uint DpiOf(IntPtr m){uint x=0,y;try{GetDpiForMonitor(m,0,out x,out y);}catch{}return x;}
  // 桌面最外侧的落点：窗口左上角该放哪；没有合适的边返回 null
  static int[] Spot(RECT r){POINT c;c.X=(r.L+r.R)/2;c.Y=(r.T+r.B)/2;IntPtr own=MonitorFromPoint(c,2);var list=new List<IntPtr>();list.Add(own);
   EnumDisplayMonitors(IntPtr.Zero,IntPtr.Zero,(IntPtr m,IntPtr d,ref RECT q,IntPtr l)=>{if(m!=own&&DpiOf(m)==DpiOf(own))list.Add(m);return true;},IntPtr.Zero); // 缩放不同的屏不去，窗口会变形
   foreach(var m in list){var i=new MON();i.size=Marshal.SizeOf(i);if(!GetMonitorInfo(m,ref i))continue;int y=Math.Max(i.all.T,Math.Min(r.T,i.all.B-200)),k=y+100;POINT a;a.X=i.all.L-1;a.Y=k;POINT b;b.X=i.all.R+1;b.Y=k;
    if(MonitorFromPoint(a,0)==IntPtr.Zero)return new int[]{i.all.L-(r.R-r.L)+2,y};if(MonitorFromPoint(b,0)==IntPtr.Zero)return new int[]{i.all.R-2,y};}
   return null;}
  public static bool Edge(IntPtr h){Dpi();if(IsZoomed(h))return false;RECT r;GetWindowRect(h,out r);var at=Spot(r);return at!=null&&SetWindowPos(h,(IntPtr)(-1),at[0],at[1],0,0,0x0011);}
  [DllImport("user32.dll")] static extern bool SetWindowPlacement(IntPtr h,ref PLACE p);
  // 最小化的窗口直接还原到桌面最外侧（不激活、不在原位置闪一下）；返回原来的左上角，Fold 时放回去再最小化
  public static int[] UnfoldEdge(IntPtr h){Dpi();var p=new PLACE();p.len=Marshal.SizeOf(p);if(!GetWindowPlacement(h,ref p)||(p.flags&2)!=0)return null;var n=p.normal;var at=Spot(n);if(at==null)return null;p.normal.L=at[0];p.normal.T=at[1];p.normal.R=at[0]+n.R-n.L;p.normal.B=at[1]+n.B-n.T;p.show=4;if(!SetWindowPlacement(h,ref p))return null;SetWindowPos(h,(IntPtr)(-1),at[0],at[1],0,0,0x0011);return new int[]{n.L,n.T,n.R,n.B};}
  public static void Fold(IntPtr h,int[] n){SetWindowPos(h,(IntPtr)(-2),0,0,0,0,0x0013);var p=new PLACE();p.len=Marshal.SizeOf(p);GetWindowPlacement(h,ref p);p.normal.L=n[0];p.normal.T=n[1];p.normal.R=n[2];p.normal.B=n[3];p.show=7;SetWindowPlacement(h,ref p);}
  // 上次中途被强行结束、窗口还留在桌面外侧的：挪回主屏里
  public static bool Lost(IntPtr h){Dpi();if(IsZoomed(h)||IsIconic(h))return false;RECT r;GetWindowRect(h,out r);var i=new MON();i.size=Marshal.SizeOf(i);if(!GetMonitorInfo(MonitorFromWindow(h,2),ref i))return false;int seen=Math.Min(r.R,i.all.R)-Math.Max(r.L,i.all.L);if(seen>40)return false;Home(h,new int[]{i.work.L+60,i.work.T+60},true);return true;}
  public static void Home(IntPtr h,int[] at,bool back){SetWindowPos(h,(IntPtr)(-2),at[0],at[1],0,0,0x0011);if(back)ToBack(h);}
  // 不激活地还原（true）或最小化回去（false）
  public static void Unfold(IntPtr h,bool open){ShowWindowAsync(h,open?4:7);}
  // 放到所有窗口最底下：不激活、不移动、不改大小
  public static void ToBack(IntPtr h){SetWindowPos(h,(IntPtr)1,0,0,0,0,0x0013|0x4000);}
  // 把一条 welink: 链接交给 WeLink 自己处理（和点网页里的链接一样）；不带窗口、不激活，返回它的进程号（起不来是 0）。
  // 不让它继承本脚本的输出管道：它要是迟迟不退，调用方会以为脚本还没结束，一直等到超时
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct SI{public int cb;public string r1,desk,title;public int x,y,w,t,cw,ct,fill,flags;public short show,r2;public IntPtr r3,i,o,e;}
  [StructLayout(LayoutKind.Sequential)] struct PI{public IntPtr p,t;public int pid,tid;}
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcessW(string app,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string dir,ref SI si,out PI pi);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static int Open(string exe,string url){var s=new SI();s.cb=Marshal.SizeOf(s);PI p;if(!CreateProcessW(exe,new StringBuilder("\""+exe+"\" \""+url+"\""),IntPtr.Zero,IntPtr.Zero,false,0x08000000,IntPtr.Zero,null,ref s,out p))return 0;CloseHandle(p.t);CloseHandle(p.p);return p.pid;}
  public static void Close(IntPtr h){PostMessageW(h,0x0010,IntPtr.Zero,IntPtr.Zero);}
  public static Bitmap Shot(IntPtr h){Dpi();RECT r;if(!GetWindowRect(h,out r))return null;int w=r.R-r.L,t=r.B-r.T;if(w<200||t<200||w>8000||t>5000)return null;var b=new Bitmap(w,t,PixelFormat.Format32bppArgb);using(var g=Graphics.FromImage(b)){IntPtr dc=g.GetHdc();try{PrintWindow(h,dc,2);}finally{g.ReleaseHdc(dc);}}int[] c=Size(h),o=Off(h);if(o[0]==0&&o[1]==0&&c[0]==w&&c[1]==t)return b;var q=Rectangle.Intersect(new Rectangle(0,0,w,t),new Rectangle(o[0],o[1],c[0],c[1]));if(q.Width<200||q.Height<200){b.Dispose();return null;}using(b)return b.Clone(q,PixelFormat.Format32bppArgb);}
 }
 // 一张截图的只读像素视图：找图标、滑块、红色角标
 public class Pix {
  public readonly int W,H; readonly byte[] d; readonly int st;
  public Pix(Bitmap b):this(b,new Rectangle(0,0,b.Width,b.Height)){}
  Pix(Bitmap b,Rectangle r){
   W=r.Width;H=r.Height;st=W*4;d=new byte[st*H];
   var k=b.LockBits(r,ImageLockMode.ReadOnly,PixelFormat.Format32bppArgb);
   try{
    if(st==k.Stride)Marshal.Copy(k.Scan0,d,0,d.Length);
    else for(int j=0;j<H;j++)Marshal.Copy(IntPtr.Add(k.Scan0,j*k.Stride),d,j*st,st);
   }finally{b.UnlockBits(k);}
  }
  int Lum(int x,int y){int i=y*st+x*4;return(d[i+2]*30+d[i+1]*59+d[i]*11)/100;}
  bool Red(int x,int y){int i=y*st+x*4;return d[i+2]>185&&d[i+2]-d[i+1]>100&&d[i+2]-d[i]>100;}
  public long Hash(){long k=17;for(int i=0;i<d.Length;i+=28)k=unchecked(k*31+d[i]);return k;}
  public long AreaHash(int x,int y,int w,int h){
   int right=Math.Min(W,x+w),bottom=Math.Min(H,y+h);
   long k=17;
   for(int j=Math.Max(0,y);j<bottom;j+=2)for(int i=Math.Max(0,x);i<right;i+=2)
    k=unchecked(k*1000003+BitConverter.ToInt32(d,j*st+i*4));
   return k;
  }
  // 日期轮询仅从位图复制目标行，避免每次分配整窗的字节数组。
  public static long CropHash(Bitmap b,int x,int y,int w,int h){
   var rect=Rectangle.Intersect(new Rectangle(0,0,b.Width,b.Height),new Rectangle(x,y,w,h));
   if(rect.IsEmpty||rect.Width<=0||rect.Height<=0)return 0;
   return new Pix(b,rect).AreaHash(0,0,rect.Width,rect.Height);
  }
  public byte[] Area(int x,int y,int w,int h){
   var r=Rectangle.Intersect(new Rectangle(0,0,W,H),new Rectangle(x,y,w,h));
   var a=new byte[r.Width*r.Height*4];
   for(int j=0;j<r.Height;j++)Buffer.BlockCopy(d,(r.Y+j)*st+r.X*4,a,j*r.Width*4,r.Width*4);
   return a;
  }
  public static bool EqualArea(byte[] a,byte[] b){
   if(a==null||b==null||a.Length!=b.Length)return false;
   for(int i=0;i<a.Length;i++)if(a[i]!=b[i])return false;
   return true;
  }
  public bool Blank(){int f=Lum(W/2,H/2),n=0;for(int y=8;y<H;y+=16)for(int x=8;x<W;x+=16)if(Math.Abs(Lum(x,y)-f)>12)n++;return n<40;}
  // 一条横带里的图标块：每块 {中心x,中心y,宽,高}；间隙不超过 gap 的算同一块
  public List<int[]> Row(int x0,int x1,int y0,int y1,int gap){
   var o=new List<int[]>();x0=Math.Max(0,x0);x1=Math.Min(W,x1);y0=Math.Max(0,y0);y1=Math.Min(H,y1);if(x1-x0<4||y1-y0<4)return o;
   var hist=new int[256];for(int y=y0;y<y1;y++)for(int x=x0;x<x1;x++)hist[Lum(x,y)]++;int bg=0;for(int i=1;i<256;i++)if(hist[i]>hist[bg])bg=i;
   int s=-1,last=0,top=0,bot=0;for(int x=x0;x<=x1;x++){int t=-1,u=-1;if(x<x1)for(int y=y0;y<y1;y++)if(Math.Abs(Lum(x,y)-bg)>45){if(t<0)t=y;u=y;}
    if(t>=0){if(s<0){s=x;top=t;bot=u;}last=x;top=Math.Min(top,t);bot=Math.Max(bot,u);}else if(s>=0&&(x-last>gap||x==x1)){o.Add(new int[]{(s+last)/2,(top+bot)/2,last-s+1,bot-top+1});s=-1;}}
   return o;}
  // 连续四个等距图标和独立的聊天记录图标。返回历史图标中心、首图标 X、右侧栏边界（无则 0）、连续图标数。
  public int[] Toolbar(int x0,double u,int hintY=0){
   int start=(int)(H*0.35),end=(int)Math.Ceiling(H-20*u),step=Math.Max(2,(int)(2*u));
   if(hintY>0&&hintY>=start&&hintY<end){
    int lo=Math.Max(start,hintY-(int)(4*u));
    lo=start+((lo-start+step-1)/step)*step;
    var hot=ToolbarRows(x0,u,lo,Math.Min(end,hintY+(int)(4*u)+1),step);
    if(hot!=null)return hot;
   }
   return ToolbarRows(x0,u,start,end,step);
  }
  int[] ToolbarRows(int x0,double u,int start,int end,int step){int[] best=null;for(int y=start;y<end;y+=step){int y0=y-(int)(12*u),y1=y+(int)(12*u);var r=Row(x0,W-(int)(4*u),y0,y1,(int)(5*u));if(r.Count<5)continue;
    int run=-1;for(int s=0;s<=r.Count-5;s++){bool ok=true;for(int i=0;i<4&&ok;i++){ok=Icon(r[s+i],u)&&(i==0||(Math.Abs(r[s+i][0]-r[s+i-1][0]-32*u)<=3*u&&Math.Abs(r[s+i][1]-r[s][1])<=4*u));}if(ok){run=s;break;}}
    if(run<0)continue;
    int right=r[run+3][0]+(int)(12*u),lim=FirstSplit(right,W-(int)(4*u),y0,y1);
    int[] z=null;for(int j=r.Count-1;j>run+3;j--){var b=r[j];if(b[0]<lim&&Icon(b,u)&&b[0]-r[run+3][0]>=40*u&&b[0]-r[j-1][0]>=40*u&&lim-b[0]<=60*u&&Math.Abs(b[1]-r[run][1])<=4*u){z=b;break;}}
    if(z==null||Split(right,Math.Max(right,z[0]-z[2]/2),y0,y1))continue;
    if(Math.Abs(z[1]-y)<=2*u||best==null){
     int n=4;while(run+n<r.Count&&Icon(r[run+n],u)&&Math.Abs(r[run+n][0]-r[run+n-1][0]-32*u)<=3*u&&Math.Abs(r[run+n][1]-r[run][1])<=4*u)n++;
     best=new int[]{z[0],z[1],r[run][0],lim==W-(int)(4*u)?0:lim,n};
    }
    if(Math.Abs(z[1]-y)<=2*u)return best;}return best;}
  // 从首图标反推会话列宽。没有工具条时，先验证常用宽度，再从上、中、下三段交叉核对分割线。
  public double ListEdge(double u,int[] toolbar){
   if(u<0.9||u>4||H<140*u)return 0;
   if(toolbar!=null&&toolbar.Length>=3){
    double edge=Math.Round(toolbar[2]/u-31,1);
    if(edge>=216&&edge<=524)return edge;
   }
   int begin=(int)(220*u),end=Math.Min(W-2,(int)Math.Ceiling(520*u)),def=(int)Math.Round(304*u);
   if(def<=end&&Divider(def,u))return 304;
   for(int x=begin;x<=end;x++)if(Divider(x,u))return Math.Round(x/u,1);
   // 没有常驻分割线时，只采用独立、等宽的浅灰滑块；出现两个不同位置则放弃。
   int found=0,side=(int)(12*u),top=(int)(60*u),h=(int)(16*u);
   for(int x=begin-(int)(4*u);x<=end-(int)(4*u);x+=Math.Max(1,(int)u)){
    int[] t=Thumb(x,top,H-3,h,side);if(t==null)continue;
    int mid=(t[0]+t[1])/2,v=Lum(x,mid),l=x,r=x;
    if(v<145||v>240)continue;
    while(l>x-side&&Math.Abs(Lum(l-1,mid)-v)<=3)l--;
    while(r<x+side&&r+1<W&&Math.Abs(Lum(r+1,mid)-v)<=3)r++;
    if(r-l+1<3*u||r-l+1>10*u||r+1>=W||Lum(l-1,mid)<=v+2||Lum(r+1,mid)<=v+2)continue;
    int same=0;for(int y=t[0];y<t[1];y++)if(Math.Abs(Lum(l+1,y)-v)<=3&&Math.Abs(Lum(r-1,y)-v)<=3)same++;
    if(same<(t[1]-t[0])*0.8)continue;
    int center=(l+r)/2;
    if(found!=0&&Math.Abs(found-center)>2*u)return 0;
    found=center;
   }
   return found==0?0:Math.Round(found/u+4,1);
  }
  bool Divider(int x,double u){
   int top=(int)(60*u),span=H-top;
   for(int part=0;part<3;part++){
    int hit=0;
    for(int i=0;i<12;i++){
     int y=top+span*(part*12+i)/36;
     if(Math.Abs(Lum(x,y)-Lum(x-1,y))>4)hit++;
    }
    if(hit<9)return false;
   }
   return !IsThumbEdge(x,u);
  }
  bool IsThumbEdge(int x,double u){
   int minW=Math.Max(3,(int)(3*u)),maxW=(int)Math.Ceiling(10*u);
   int top=(int)(60*u),span=H-top,barHits=0,seen=0;
   for(int i=2;i<34;i+=3){
    int y=top+span*i/36,left=Lum(x-1,y),cur=Lum(x,y);
    if(left-cur>4){
     seen++;
     int r=x,lim=Math.Min(W-1,x+maxW);
     while(r<lim&&Math.Abs(Lum(r+1,y)-cur)<=3)r++;
     int w=r-x+1;
     if(w>=minW&&w<=maxW&&((r+1<W&&Math.Abs(Lum(r+1,y)-left)<=4)||(r+2<W&&Math.Abs(Lum(r+2,y)-left)<=4)))barHits++;
    }else if(cur-left>4){
     seen++;
     int l=x-1,lim=Math.Max(0,x-1-maxW);
     while(l>lim&&Math.Abs(Lum(l-1,y)-left)<=3)l--;
     int w=(x-1)-l+1;
     if(w>=minW&&w<=maxW&&l>0&&Math.Abs(Lum(l-1,y)-cur)<=4)barHits++;
    }
   }
   return seen>=3&&barHits*3>=seen*2;
  }
  // 底端仍能看见头像或文字时，OCR 即使漏掉最后一行，也不能认作只有一屏。
  public bool ListBottom(double u){
   int l=(int)(78*u),r=Math.Min(W,(int)(190*u)),top=Math.Max(0,H-(int)(56*u)),n=0;
   for(int y=top;y<H-3*u;y++)for(int x=l;x<r;x++)if(Lum(x,y)<195&&++n>24*u*u)return true;
   return false;
  }
  // 两个图标之间有一列（允许少量抗锯齿断点，≥85% 行与底色不同）：中间隔着右侧栏，返回最先出现的分割线横坐标（没有则返回 x1）
  int FirstSplit(int x0,int x1,int y0,int y1){if(x0>=x1||y1<=y0)return x1;int bg=Lum(x0,y0),need=(int)Math.Ceiling((y1-y0)*0.85);for(int x=x0;x<x1;x++){int diff=0;for(int y=y0;y<y1;y++)if(Math.Abs(Lum(x,y)-bg)>4)diff++;if(diff>=need)return x;}return x1;}
  bool Split(int x0,int x1,int y0,int y1){return FirstSplit(x0,x1,y0,y1)<x1;}
  static bool Icon(int[] b,double u){return b[2]>=12*u&&b[2]<=21*u&&b[3]>=12*u&&b[3]<=21*u;}
  // 右上角两个 17u 见方的图标，靠右的是导出：箭头朝上（上半截中间的墨比下半截宽）
  public int[] ExportIcon(double u){for(int y=(int)(56*u);y<96*u;y+=2){var r=Row(W-(int)(130*u),W-(int)(4*u),y-(int)(14*u),y+(int)(14*u),(int)(5*u)).Where(b=>Icon(b,u)).ToList();if(r.Count<2)continue;var a=r[r.Count-2];var z=r[r.Count-1];if(Math.Abs(z[1]-y)>2*u||Math.Abs(a[1]-z[1])>2*u||Math.Abs(z[0]-a[0]-48*u)>6*u)continue;return ArrowUp(z)&&!ArrowUp(a)?z:null;}return null;}
  // 箭头头部在上＝导出：图标上三分之一里，偏离竖杆的墨比中段多
  bool ArrowUp(int[] b){int x0=b[0]-b[2]/2,y0=b[1]-b[3]/2,bg=Lum(Math.Max(0,x0-4),y0);int up=0,mid=0;for(int y=0;y<b[3]*2/3;y++)for(int x=b[2]/5;x<b[2]*4/5;x++){if(Math.Abs(x-b[2]/2)<=Math.Max(2,b[2]/10))continue;if(Math.Abs(Lum(x0+x,y0+y)-bg)>60){if(y<b[3]/3)up++;else mid++;}}return up>mid;}
  // 竖向滑块：某一列里和多数底色不同、并且和左边 side 处也不同的最长一段（整行高亮左右颜色一样，不算；滑块叠在置顶行上时只差几级，真机量到 221 对 225）
  public int[] Thumb(int x,int y0,int y1,int min,int side){if(x<side||x>=W||y0<0||y1>H||y0>=y1)return null;var h=new int[256];for(int y=y0;y<y1;y++)h[Lum(x,y)]++;int bg=0;for(int i=1;i<256;i++)if(h[i]>h[bg])bg=i;int s=-1,miss=0;int[] best=null;for(int y=y0;y<=y1;y++){bool on=y<y1&&Math.Abs(Lum(x,y)-bg)>12&&Math.Abs(Lum(x,y)-Lum(x-side,y))>2;if(on){if(s<0)s=y;miss=0;}else if(s>=0&&++miss<=3&&y<y1){}else if(s>=0){int e=y-miss+1;if(e-s>=min&&(best==null||e-s>best[1]-best[0]))best=new int[]{s,e};s=-1;miss=0;}}return best;}
  // 一块区域里蓝色实心按钮的外框 {左,上,右,下}；没有或大小不像按钮返回 null
  public int[] Blue(int x0,int x1,int y0,int y1,double u){x0=Math.Max(0,x0);y0=Math.Max(0,y0);int w=Math.Min(W,x1)-x0,k=Math.Min(H,y1)-y0;if(w<4||k<4)return null;var on=new bool[w*k];for(int y=0;y<k;y++)for(int x=0;x<w;x++){int i=(y+y0)*st+(x+x0)*4;on[y*w+x]=d[i]-d[i+2]>=50;}
   int[] best=null;var q=new Stack<int>();for(int s=0;s<on.Length;s++){if(!on[s])continue;int l=w,t=k,r=-1,b=-1,n=0;on[s]=false;q.Push(s);while(q.Count>0){int c=q.Pop(),x=c%w,y=c/w;n++;if(x<l)l=x;if(x>r)r=x;if(y<t)t=y;if(y>b)b=y;if(x>0&&on[c-1]){on[c-1]=false;q.Push(c-1);}if(x<w-1&&on[c+1]){on[c+1]=false;q.Push(c+1);}if(y>0&&on[c-w]){on[c-w]=false;q.Push(c-w);}if(y<k-1&&on[c+w]){on[c+w]=false;q.Push(c+w);}}
    int bw=r-l+1,bh=b-t+1;if(bw>=36*u&&bw<=160*u&&bh>=18*u&&bh<=48*u&&n>=bw*bh*0.5){if(best!=null)return null;best=new int[]{l+x0,t+y0,r+x0,b+y0};}}return best;}
  public int Reds(int x0,int x1,int y0,int y1){int n=0;for(int y=Math.Max(0,y0);y<Math.Min(H,y1);y++)for(int x=Math.Max(0,x0);x<Math.Min(W,x1);x++)if(Red(x,y))n++;return n;}
 }
 public class Line { public string T; public int X,Y,L,R; public Line(string t,int x,int y):this(t,x,y,x,x){} public Line(string t,int x,int y,int l,int r){T=t;X=x;Y=y;L=l;R=r;} }
 public static class Find {
  // 去掉前面的 0 之后，员工 00123456 和外协 WX0123456 是同一串数字，却是两个人：外协的留着 wx 前缀，免得并成一位
  static bool Ext(string s){return System.Text.RegularExpressions.Regex.IsMatch(s??"","[wW][xX×]\\d{5,}\\D{0,2}$");}
  // WX 常被认成 VX、V×，后面的 1、0 认成 I、O：后面正好跟着 7 个像数字的字才改回来
  static string Norm(string s){return System.Text.RegularExpressions.Regex.Replace(s??"","[wWvV][xX×]([0-9OoQlI|Ss刁]{7})(?![0-9])",m=>"WX"+Like(m.Groups[1].Value));}
  // 列表里的一行只有名字和工号：跟在数字后面的 S、O、I 都是认错的 5、0、1（100% 缩放下 5 常认成 S）；名字自己的字母在数字前面，不动
  static string Num(string s){return System.Text.RegularExpressions.Regex.Replace(Norm(s),"(?<=[0-9])[OoQlI|Ss刁]+",m=>Like(m.Value));}
  public static string Key(string s){s=Num(s);var m=System.Text.RegularExpressions.Regex.Match(s,"(\\d{5,})\\D{0,2}$");return m.Success?(Ext(s)?"wx":"")+m.Groups[1].Value.TrimStart('0'):"";}
  // 名字太长、工号被截掉的：省略号常被认成一个点、横杠或者认不出来，所以看内容——名字够长（汉字算两格），名字的字对得上四成（字会被拆成偏旁），后面没有工号或只露出开头几位
  static int Wide(string s){return Plain(s).Sum(c=>c>=0x2e80?2:1);}
  static string Flat(string s){return Plain(s).ToLowerInvariant().Replace('i','l').Replace('0','o');}
  const string END="[^\\p{L}\\d]*$";
  public static bool Cut(string text,string id,string name){
   if(Wide(name)<14)return false;string k=System.Text.RegularExpressions.Regex.Replace(System.Text.RegularExpressions.Regex.Replace(text??"","\\s",""),END,""),want=System.Text.RegularExpressions.Regex.Match(id??"","\\d{5,}$").Value;
   if(want==id)want=want.PadLeft(8,'0');var m=System.Text.RegularExpressions.Regex.Match(k,"^(\\D+?)(?:[wW][xX×]?)?(\\d{0,7})$");if(!m.Success)return false;string d=m.Groups[2].Value;if(d.Length>=want.Length||!want.StartsWith(d,StringComparison.Ordinal)&&d!="0")return false;
   string p=Flat(m.Groups[1].Value),n=Flat(name);int at=0,hit=0;foreach(char c in p){int q=n.IndexOf(c,at);if(q>=0&&q-at<=3){hit++;at=q+1;}}if(n.All(c=>c<128)){int o=0,z=Math.Min(10,Math.Min(p.Length,n.Length));for(int i=0;i<z;i++)if(p[i]!=n[i])o++;if(z<8||o>2)return false;} // 英文名不会拆成偏旁：开头就得对得上，不然两个长英文名会混
   return hit>=4&&hit*5>=Math.Min(p.Length,n.Length)*2;}
  // 列表只在完整读到号码时附第三项，短号绝不补零。截断的返回 {"cut", 名字}。
  // 员工要露满 8 位；中文短名字后面 5、6 位的按省掉了前面的 0 算；7 位的多半是 WX 两个字母认花了的外协，拿不准，不收
  public static string[] Row(string text){
   // 原图里有省略号、或需把疑似字母纠正成数字时，沿用列表二次查找，不用猜出的号码直达。
   string original=System.Text.RegularExpressions.Regex.Replace(text??"","\\s","");
   string k=System.Text.RegularExpressions.Regex.Replace(Num(original),END,"");var m=System.Text.RegularExpressions.Regex.Match(k,"^(.{2,}?)[wWvV]{1,2}[xX×](\\d{0,8})$");
   if(m.Success){string a=Plain(m.Groups[1].Value),x=m.Groups[2].Value;return x.Length==7?new[]{"wx"+x.TrimStart('0'),a,original.EndsWith("wx"+x,StringComparison.OrdinalIgnoreCase)?"wx"+x:""}:x.Length<7&&Wide(a)>=8?new[]{"cut",a}:null;}
   m=System.Text.RegularExpressions.Regex.Match(k,"^(.{2,}?)(\\d+)$");if(!m.Success)return null;string n=Plain(m.Groups[1].Value),d=m.Groups[2].Value;int w=Wide(n);bool cjk=n.Length>0&&n[n.Length-1]>=0x2e80;if(n.Length<2)return null;
   if(d.Length==8)return d.TrimStart('0').Length>=5?new[]{d.TrimStart('0'),n,original.EndsWith(d,StringComparison.Ordinal)?d:""}:null;if(d.Length>8)return null;
   if(w>=8&&d.StartsWith("00",StringComparison.Ordinal)||w>=14&&(n.All(c=>c<128)||m.Groups[1].Value.IndexOf('·')>0)&&!System.Text.RegularExpressions.Regex.IsMatch(d,"^20\\d\\d"))return new[]{"cut",n};
   return cjk&&w<14&&d[0]!='0'&&(d.Length==5||d.Length==6)?new[]{d,n,""}:null;}
  // 列表里的一行是不是要找的人："id" 工号一致（界面会省掉前面的 0）、"name" 全名一致且带着工号样的数字、"bare" 只有全名、"" 不是
  public static string Who(string text,string id,string name){
   string k=System.Text.RegularExpressions.Regex.Replace(Num(System.Text.RegularExpressions.Regex.Replace(text??"","\\s","")),"[\\s·.,，。]",""),n=System.Text.RegularExpressions.Regex.Replace(name??"","[\\s·.,，。]","");
   var m=System.Text.RegularExpressions.Regex.Match(k,"^(.*?)(\\d{5,})\\D{0,2}$");var i=System.Text.RegularExpressions.Regex.Match(id??"","(\\d{5,})$");
   if(m.Success&&i.Success&&Key(k)==Key(id)&&!(Ext(id)&&m.Groups[2].Value.Length>7))return "id";
   string shown=m.Success?m.Groups[1].Value:k;return n.Length>=2&&shown==n?(m.Success?"name":"bare"):"";}
  // 聊天标题那一行是不是这个人："id+" 工号和姓名都对上（姓名认对一半就算，生僻字常认错）、"id" 只有工号对上、"bare" 只有全名、没有工号。
  // 只看标题行：下面一行是签名，签名里可能写着「急事请找某某00123456」，不能当成打开的是某某。工号后面隔着符号带状态、签名的（「-勿扰」）也认
  public static string Title(IEnumerable<Line> all,string id,string name,double u,int left){
   var ls=all.ToList();string best="",n=Plain(name),want=System.Text.RegularExpressions.Regex.Match(id??"","\\d{5,}$").Value,bare=want.TrimStart('0');if(want=="")return "";
   bool wx=Ext(id);want=want.PadLeft(wx?7:8,'0');string head=(id??"").Substring(0,id.Length-System.Text.RegularExpressions.Regex.Match(id,"\\d+$").Length).ToLowerInvariant(); // 从列表读来的、账号里省掉的 0 补上：员工按 8 位、外协按 WX 加 7 位
   foreach(var l in ls){ if(l.Y>=82*u||ls.Any(o=>Plain(o.T).Length>=3&&o.Y<l.Y-10*u&&o.X<left+400*u))continue;
    if(n.Length>=2&&Plain(l.T)==n&&best=="")best="bare";
    // 原样读一遍，再把夹在数字里、长得像数字的字换回来读一遍（英文名末尾的 o、l 不能换，所以两种都试）
    foreach(var k in new[]{Norm(System.Text.RegularExpressions.Regex.Replace(l.T??"","\\s","")),Norm(Digits(l.T))}){
     var m=System.Text.RegularExpressions.Regex.Match(k,"^(\\D*?)(\\d{5,})(\\D.*)?$");if(!m.Success||System.Text.RegularExpressions.Regex.IsMatch(k,"[（(]\\d+人?[)）]$"))continue; // 群名
     // 前面的 0 露出来了就要一位不少：认字会漏掉连着的数字，漏掉后可能正好是别人的短工号
     string d=m.Groups[2].Value;if(d!=(d[0]=='0'?want:bare))continue;
     bool ext=Ext(m.Groups[1].Value+d);if(wx!=ext)continue; // 数字相同，一个是员工、一个是外协，不是同一个人
     string p=Plain(m.Groups[1].Value).ToLowerInvariant();if(n.Length>0&&(p.Length>n.Length*2+2||!wx&&d[0]!='0'&&d.Length<want.Length&&!p.EndsWith(n.Substring(n.Length-1).ToLowerInvariant(),StringComparison.Ordinal)&&(head==""||!p.EndsWith(head,StringComparison.Ordinal))))continue; // 工号前面还有别的话，不是他；没露出前面的 0 时，工号要紧挨着名字，不然可能是 WX 两个字母认花了的外协
     int hit=n.Count(c=>p.IndexOf(char.ToLowerInvariant(c))>=0);if(n.Length>0&&hit*2>=n.Length)return "id+";best="id"; } }
   return best;}
  // 同一个人有两个工号的（alt 是私聊里对方发言用的那个）：标题上是另一个工号时，工号和姓名都对上才算，返回 "alt"
  public static string TitleOr(IEnumerable<Line> all,string id,string alt,string name,double u,int left){string k=Title(all,id,name,u,left),n=Plain(name).ToLowerInvariant();if(k=="id+"||string.IsNullOrEmpty(alt)||n.Length<2||!alt.Split(',').Any(a=>Title(all,a,name,u,left)=="id+"))return k;return all.Any(l=>{string t=Plain(l.T).ToLowerInvariant();return n.Count(c=>t.IndexOf(c)>=0)*2>n.Length;})?"alt":k;} // 姓名要对上一多半：两个字的得全对，同姓不算
  static string Plain(string s){return System.Text.RegularExpressions.Regex.Replace(s??"","[\\s·.,，。]","");}
  // 一串里多数是数字的，把长得像数字的字换回数字
  static string Digits(string s){return System.Text.RegularExpressions.Regex.Replace(System.Text.RegularExpressions.Regex.Replace(s??"","\\s",""),"[0-9OoQlI|Ss刁]{5,}",m=>m.Value.Count(char.IsDigit)*2<m.Length?m.Value:Like(m.Value));}
  static string Like(string s){return new string(s.Select(c=>"OoQ".IndexOf(c)>=0?'0':"lI|".IndexOf(c)>=0?'1':"Ss".IndexOf(c)>=0?'5':c=='刁'?'4':c).ToArray());}
  // 标题没认出来时留下的线索：只有字的种类和个数（三个汉字八位数字＝H3D8）、和要找的工号差几位、有没有这个姓名；不含原文。
  // 只区分漏字、错字、叠字，绝不附上真实数字。
  public static string Hint(string text,string id,string name){
   var sb=new StringBuilder();char last=' ';int n=0;foreach(char c in (text??"")+"\0"){char k=c=='\0'?'\0':c>='0'&&c<='9'?'D':c<128&&char.IsLetter(c)?'A':c>=0x4e00&&c<=0x9fff?'H':'x';if(k==last){n++;continue;}if(n>0)sb.Append(last).Append(n);last=k;n=1;}
   string a=System.Text.RegularExpressions.Regex.Match(Digits(text),"\\d{5,}").Value.TrimStart('0'),b=System.Text.RegularExpressions.Regex.Match(id??"","\\d+$").Value.TrimStart('0'),why="";int off=0;if(a.Length!=b.Length)off=99;else for(int i=0;i<a.Length;i++)if(a[i]!=b[i]){off++;why="-diff";}
   if(off!=1)why="";if(a.Length==b.Length-1)for(int i=0;i<b.Length&&why=="";i++)if(b.Remove(i,1)==a)why="-lost";
   var w=System.Text.RegularExpressions.Regex.Match(b,"(\\d)\\1");return sb+"-off"+off+why+(w.Success?"-twin":"")+"-name"+(!string.IsNullOrEmpty(name)&&(text??"").Contains(name)?1:0);}
  // 切换聊天时标题变了一次就记一条：第几毫秒、是不是还停在打开前那一位（prev）、形状。只记这些，不记姓名和工号
  static string Tail(string s){return System.Text.RegularExpressions.Regex.Match(Digits(s),"\\d{5,}").Value.TrimStart('0');}
  public static string Turn(long ms,string text,string before,string id,string name){string a=Tail(text),b=Tail(before);string t=(text??"").Split('|')[0];return ms+"-"+((text??"").Trim()==""?"blank":a!=""&&a==b?"prev":text==before?"prev":"new")+"-"+Hint(t.Length>40?t.Substring(0,40):t,id,name);}
  // 翻列表时算不算「看到了这个人」：工号对上，或整行正好就是全名而且没有重名（only）。同名带别的工号、「张三讨论」这种都不算——算错了会把没看到的未读点掉
  public static string Seen(string text,string id,string name,bool only){string q=Who(text,id,name);return q=="id"||(q=="bare"&&only)?q:"";}
  // 路径是不是这个目录或它里面的
  public static bool Within(string p,string dir){if(string.IsNullOrEmpty(p)||string.IsNullOrEmpty(dir))return false;p=p.TrimEnd('\\')+"\\";return p.StartsWith(dir.TrimEnd('\\')+"\\",StringComparison.OrdinalIgnoreCase);}
  // 会话标题行：下面隔一行字距有预览，上面没有（群聊预览里单独露出的人名不是标题）
  public static bool Title(IEnumerable<Line> all,Line w,double u){return all.Any(l=>l.Y-w.Y>=17*u&&l.Y-w.Y<=28*u)&&!Below(all,w,u);}
  // 同一行：完全一样，或六个字以上只差一个字（名字格式相近的群很多，放宽就会配错行）
  static bool Same(string x,string y){if(x==y)return true;if(x.Length!=y.Length||x.Length<6)return false;int n=0;for(int i=0;i<x.Length;i++)if(x[i]!=y[i])n++;return n<=1;}
  // 往下翻了一段之后，内容实际往上走了多少像素：拿两屏里大体一样的行对位置，至少两行给出同一个数才算（同一行在不同位置认出来的字会差一两个）；对不上返回 -1，多半是跨过了一整屏
  static List<Line> Once(IEnumerable<Line> a){return a.Where(l=>l.T.Length>=4).GroupBy(l=>l.T).Where(g=>g.Count()==1).Select(g=>g.First()).ToList();}
  public static int Shift(IEnumerable<Line> a,IEnumerable<Line> b){var d=new List<int>();var u=Once(b);foreach(var x in Once(a))foreach(var y in u)if(x.Y-y.Y>4&&Math.Abs(x.X-y.X)<40&&Same(x.T,y.T))d.Add(x.Y-y.Y);
   int best=-1,most=1;foreach(int v in d){var c=d.Where(k=>Math.Abs(k-v)<=5).ToList();if(c.Count>most){most=c.Count;best=(int)Math.Round(c.Average());}}return best;}
  // 上面隔一行字距还有字：这是消息预览那一行，不是标题
  public static bool Below(IEnumerable<Line> all,Line w,double u){return all.Any(l=>w.Y-l.Y>=17*u&&w.Y-l.Y<=28*u);}
  // 「2026年9月」→ 年×12+月-1；认不出返回 -1（末尾的「月」常被认成别的字，不强求）
  public static int Month(string t){var m=System.Text.RegularExpressions.Regex.Match(t??"","^(20\\d{2})年(\\d{1,2})(?!\\d)");if(!m.Success)return -1;int k=int.Parse(m.Groups[2].Value);return k<1||k>12?-1:int.Parse(m.Groups[1].Value)*12+k-1;}
  // 双月日历：左右两个月份标题的位置决定一切。date 落在 left 月或右边那个月时返回格子中心，否则 null
  public static int[] Day(int lx,int rx,int y,int left,DateTime date){double p=(rx-lx)/419.0;int m=date.Year*12+date.Month-1;if(p<=0||(m!=left&&m!=left+1))return null;var f=new DateTime(date.Year,date.Month,1);int k=(((int)f.DayOfWeek+6)%7)+date.Day-1;double x0=(m==left?lx:rx)-164*p;return new int[]{(int)Math.Round(x0+54*p*(k%7)),(int)Math.Round(y+114*p+45*p*(k/7))};}
  // 标题像不像这个群名：认字会错一两个，按顺序对上六成以上的字就算；太短的名字要全对
  public static bool Alike(string text,string name){string a=new string((text??"").Where(char.IsLetterOrDigit).ToArray()).ToLowerInvariant(),b=new string((name??"").Where(char.IsLetterOrDigit).ToArray()).ToLowerInvariant();if(b.Length>14)b=b.Substring(0,14);if(b.Length<2)return false;int at=0,hit=0;foreach(char c in b){int k=a.IndexOf(c,at);if(k>=0&&k-at<=3+(hit==0?20:0)){hit++;at=k+1;}}return b.Length<4?hit==b.Length:hit*10>=b.Length*6;}
  // 从 now 月翻到 want 月要点几下：true 是翻一年，false 是翻一个月；已经到了或翻过头了返回空
  public static bool[] Hops(int now,int want){int d=now-want;if(d<=0)return new bool[0];return Enumerable.Repeat(true,d/12).Concat(Enumerable.Repeat(false,d%12)).ToArray();}
  public static int[] Prev(int lx,int rx,int y,bool year){double p=(rx-lx)/419.0;return new int[]{(int)Math.Round(lx-(year?179:151)*p),(int)Math.Round(y+2*p)};}
  // 日期行点击横坐标候选：按真实左右边界和加权字宽精确定位首个日期（防合并左侧「时间范围」标签或单日期时盲减偏移点出框外），并附结束日期与中点作重试备选。
  // 参数声明为 Line[] 而非 IEnumerable<Line>，确保 Windows PowerShell 5.1 直接传入 System.Object[] 或标量 Line 时不会抛 MethodException。
  public static int[] DateTargets(Line[] fd,double u){
   var ls=(fd??new Line[0]).Where(l=>l!=null).OrderBy(l=>l.X).ToList();if(ls.Count==0)return new int[0];
   var pts=new List<int>();Action<int> put=v=>{if(v>0&&!pts.Any(p=>Math.Abs(p-v)<Math.Max(8,(int)(10*u))))pts.Add(v);};
   if(ls.Count>=2){put(ls[0].X);put(ls[ls.Count-1].X);put((ls[0].X+ls[ls.Count-1].X)/2);return pts.Take(3).ToArray();}
   var a=ls[0];var t=a.T??"";var ms=System.Text.RegularExpressions.Regex.Matches(t,"20\\d{2}/\\d{2}/\\d{2}");
   if(a.R>a.L+10&&ms.Count>0){
    Func<string,int> w=s=>s.Sum(c=>c>=0x2e80?2:1);int tot=Math.Max(1,w(t));
    Func<System.Text.RegularExpressions.Match,int> mid=m=>a.L+(int)Math.Round((a.R-a.L)*(w(t.Substring(0,m.Index))+w(m.Value)/2.0)/tot);
    int x0=mid(ms[0]);put(x0);
    if(ms.Count>=2){int x1=mid(ms[ms.Count-1]);put(x1);put((x0+x1)/2);}
    else{put(a.X);put(x0+(int)Math.Round(60*u));put(x0-(int)Math.Round(30*u));}
   }else if(ms.Count>=2){put(a.X-(int)Math.Round(55*u));put(a.X);put(a.X+(int)Math.Round(55*u));}
   else{put(a.X);put(a.X-(int)Math.Round(60*u));put(a.X+(int)Math.Round(60*u));}
   return pts.Take(3).ToArray();}
 }
}
'@
# 缓存编译后的 C# 程序集到临时目录（按源码哈希命名），避免每位同事重复起 csc.exe 编译；写不动或加载失败时退回内存编译
$wlDrvLoaded=$false
try{
  $wlSha=[Security.Cryptography.SHA256]::Create()
  try{ $wlKey=($wlSha.ComputeHash([Text.Encoding]::UTF8.GetBytes($wlDrvSrc+'|'+$PSVersionTable.PSVersion+'|'+[IntPtr]::Size)) | ForEach-Object { $_.ToString('x2') }) -join '' } finally { $wlSha.Dispose() }
  $wlDll=Join-Path ([IO.Path]::GetTempPath()) ("wldrv-"+$wlKey.Substring(0,16)+".dll")
  if(!(Test-Path -LiteralPath $wlDll)){
    $wlTmp="$wlDll.$PID.tmp.dll"
    try{
      Add-Type -ReferencedAssemblies 'System.dll','System.Core.dll','System.Drawing.dll' -TypeDefinition $wlDrvSrc -OutputAssembly $wlTmp
      try{ [IO.File]::Move($wlTmp,$wlDll) }catch{ if(!(Test-Path -LiteralPath $wlDll)){ throw } }
    } finally { Remove-Item -LiteralPath $wlTmp -Force -ErrorAction SilentlyContinue }
  }
  Add-Type -Path $wlDll
  $wlDrvLoaded=$true
}catch{
  try{ if($wlDll -and (Test-Path -LiteralPath $wlDll)){ Remove-Item -LiteralPath $wlDll -Force -ErrorAction SilentlyContinue } }catch{}
}
if(!$wlDrvLoaded){ Add-Type -ReferencedAssemblies 'System.dll','System.Core.dll','System.Drawing.dll' -TypeDefinition $wlDrvSrc }

function Out-Result($o){ 'WLDRV=' + ($o | ConvertTo-Json -Compress) }

# 只关闭本次新增且所有标签都属于本次导出的独立文件夹窗口。
# 返回 closed 关掉了 / none 没等到 / left 关不掉 / mixed 和别的标签页混在一起 / error 查不了。
# 用户目录被换成别处的（隔离测试、特殊启动方式）不发打开指令：WeLink 会当成另一套，另起一个要登录的，聊天也开到那边去
function Other-Profile([string]$now,[string]$real){ [bool]($real -and [WLDrv.Win]::Long($now).TrimEnd('\') -ne [WLDrv.Win]::Long($real).TrimEnd('\')) }
# 截下来的图最多放大到 2400 像素宽高：区域太大时，要的倍数会被压小
function Zoom([double]$w,[double]$t,[double]$u,[double]$want,[double]$fat=1){ [math]::Min($(if($want){$want}elseif($u -ge 1.25){1.0}else{2.0}),[math]::Min(2400/($w*$fat),2400/$t)) }
function Release-Shell(){
  if($script:shellCom){ try{ [void][Runtime.InteropServices.Marshal]::ReleaseComObject($script:shellCom) }catch{} }
  $script:shellCom=$null
}
function Folder-Windows(){
  foreach($attempt in 1,2){
    try{
      if(!$script:shellCom){ $script:shellCom=New-Object -ComObject Shell.Application }
      $script:shellN++
      # 只复用入口。整次遍历成功后才交出结果，避免重试时混入另一帧的标签页。
      $rows=@(foreach($w in @($script:shellCom.Windows())){
        $q=''; try{ $q="$($w.Document.Folder.Self.Path)" }catch{}
        [pscustomobject]@{ path=$q; hwnd="$($w.HWND)"; quit={ $w.Quit() }.GetNewClosure() }
      })
      return $rows
    }catch{ Release-Shell; if($attempt -eq 2){ throw } }
  }
}
function Popped($list,$dir){ try{ [bool]@(& $list | Where-Object { [WLDrv.Find]::Within($_.path,$dir) }).Count }catch{ $false } }
# 隔 0.8 秒看两次都被盖住才算：刚露出来时可能还没画好
function Blocked([scriptblock]$hidden){ if(!(& $hidden)){ return $false }; Rest 800; [bool](& $hidden) }
# 左侧导航的「消息」。截宽了会带进一截会话列表，列表内容不巧时整块都认不出来：换只含导航的窄条再认；只截上半截，省掉下面空白区识别
function Nav-Find($h,[int]$wide,[int]$tall,[Drawing.Bitmap]$snap=$null){ $hLim=[int][math]::Min($tall,[math]::Max(460,$tall*0.6))
  # 缩放还未知。先看原尺寸，识别不到或推算不到 125% 时按原来的放大和裁剪重读。
  $labels=@(Read-Area $h 0 0 ([int][math]::Min(260,$wide*0.12)) $hLim $false 1 1 $snap)
  if(@($labels | Where-Object { $_.X -le 128 -and $_.T -match '^(Messages|Contacts)$' }).Count){ $script:english=$true }
  $a=@($labels | Where-Object { $_.T -eq '消息' -and $_.X -ge 40 -and $_.X -le 128 } | Select-Object -First 1)
  if($a.Count){ return $a[0] }
  $legacyOcr=$true
  foreach($w in @(([int][math]::Min(260,$wide*0.12)),96,140,200)){ $a=@(Read-Area $h 0 0 ([int][math]::Min($w,$wide)) $hLim $false 0 1 $snap | Where-Object { $_.T -eq '消息' } | Select-Object -First 1); if($a.Count){ return $a[0] } } }
# 群聊打开核对：已知群名允许匹配当前标题（满 2.5 秒防本来就停在该群），只有群号（空群名）时必须看到标题切换为有效新标题
function Group-Opened([string]$h0,[string]$h,[string]$grpName,[int]$elapsedMs){ if($grpName -and [WLDrv.Find]::Alike($h,$grpName) -and ($h -ne $h0 -or $elapsedMs -ge 2500)){ return 'name' }; if(!$grpName -and $h -ne $h0 -and $h.Length -ge 2){ return 'new' }; $null }
# 热启动缩放核对：工具条几何已自带缩放校验；走高级搜索分支时必须用当前导航位置核对缩放一致（误差 < 0.08），否则退回完整 Nav-Find
function Warm-ScaleOk([bool]$hasToolbar,[bool]$hasAdv,[double]$navX,[double]$wantScale){ if($hasToolbar){ return $true }; if($hasAdv -and $navX -gt 0 -and [math]::Abs(($navX/32.0)-$wantScale) -lt 0.08){ return $true }; $false }
# 反复看，直到 $test 给出结果或超时；期间一直核对有没有人回来
function Skip-Nav($toolbar,$restored,$moved,$scanning){ $toolbar -and !$restored -and !$moved -and !$scanning }
# 只有文件增长才重置 60 秒预算，不能靠改时间戳无限延长。
function File-Budget($elapsed,$progress){ $elapsed -lt 300000 -and $elapsed-$progress -lt 60000 }
function History-Budget($elapsed,$progress){ $elapsed -lt 1800000 -and $elapsed-$progress -lt 180000 }
function Stable-File([long]$elapsed,$popped){ $elapsed -ge 4500 -or ($elapsed -ge 250 -and (& $popped)) }
function Until([int]$ms,[scriptblock]$test,[int]$tick=40){ $end=[DateTime]::UtcNow.AddMilliseconds($ms); do{ Ok; $r=& $test; if($null -ne $r){ return $r }; Rest $tick } while([DateTime]::UtcNow -lt $end); $null }
# 一次等待一份记录。每次点击后重新进入，窄条、整窗和日期多倍率各自独立。
function New-DateFrame($misses,$slot,$hash,[long]$now){
  $last=$misses[$slot]
  if($last -and $last.hash -eq $hash -and $now-$last.at -lt 500){ return $false }
  $misses[$slot]=@{hash=$hash;at=$now}
  $true
}
function Until-Date($ms,$recognize,[switch]$keep){
  $misses=@{}; $elapsed=[Diagnostics.Stopwatch]::StartNew()
  Until $ms {
    $sSnap=[WLDrv.Win]::Shot($histW); if(!$sSnap){ Quit 'window' }
    try{
      $answer=& $recognize
      if($keep -and $answer){ $kept=$sSnap; $sSnap=$null; return $kept }
      $answer
    }finally{ if($sSnap){ $sSnap.Dispose() } }
  }
}
# 导出的文件写完没有。$w 是跨多次查看要记住的东西（上次的大小、从什么时候起没变），放在哈希表里：代码块里直接赋值传不出来
# 全部会话会陆续写出很多文件。只有本次目录出现完成窗口且数量、大小和更新时间稳定，才交给导入。
# 仅在实测的四行格式框里确认 TXT。对照下方三行，排除图标、底色或备份格式被选中。
function History-Radio($image,$txt,$title,$factor,[switch]$Selected){
  $x=[int]($title.X+7*$factor); $y=[int]$txt.Y
  if($factor -lt 0.9 -or $factor -gt 4 -or [Math]::Abs(($txt.L-$x)/$factor-49) -gt 9 -or
     [Math]::Abs(($y-$title.Y)/$factor-110) -gt 9){ return $false }
  $r=[int](10*$factor)
  if($x -lt $r -or $x+$r -ge $image.Width -or $y -lt $r -or $y+154*$factor -ge $image.Height){ return $false }
  $chosen=-1
  foreach($i in 0..3){
    $cy=[int]($y+48*$i*$factor); $blue=0; $ink=0
    for($xx=$x-$r;$xx -le $x+$r;$xx++){for($yy=$cy-$r;$yy -le $cy+$r;$yy++){
      $c=$image.GetPixel($xx,$yy)
      if($c.B -gt 160 -and $c.B-$c.R -gt 60){ $blue++ }
      if($c.R -lt 238){ $ink++ }
    }}
    if($ink -lt 9*$factor*$factor){ return $false }
    if($blue -gt 30*$factor*$factor){
      if($chosen -ne -1 -or $blue -gt 170*$factor*$factor){ return $false }
      $chosen=$i
    }
  }
  if($Selected){ return ($chosen -eq 0) }
  if($chosen -lt 0){ return $false }
  ,@($x,$y)
}
function History-Written($w,$dir,$popped){
  $a=@(Get-ChildItem -LiteralPath $dir -File -Filter *.txt -Recurse -ErrorAction Stop)
  if(& $popped){ $w.opened=$true }
  if(!$a.Count){ return $false }
  $total=[long]0; $last=[long]0
  foreach($f in $a){ $total+=$f.Length; $last=[Math]::Max($last,$f.LastWriteTimeUtc.Ticks) }
  if($null -eq $w.first){ $w.first=$w.clock.ElapsedMilliseconds }
  if($w.size -ne $total -or $w.count -ne $a.Count -or $w.stamp -ne $last){
    $w.size=$total; $w.count=$a.Count; $w.stamp=$last; $w.progress=$w.clock.ElapsedMilliseconds; $w.same.Restart(); return $false
  }
  if(!$total -or $w.same.ElapsedMilliseconds -lt 3500 -or !$w.opened){ return $false }
  try{ [IO.File]::Open(($a | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1).FullName,'Open','Read','None').Dispose() }catch{ return $false }
  $true
}
function Written($w,$dir,$popped){
  $a=@(Get-ChildItem -LiteralPath $dir -Recurse -File -Filter *.txt -ErrorAction SilentlyContinue)
  if($w.clock -and $a.Count -and $null -eq $w.first){ $w.first=$w.clock.ElapsedMilliseconds }
  if($a.Count -ne 1 -or $a[0].Length -le 0){ $w.size=-1; return $false }
  if($w.clock -and $a[0].Length -gt $w.high){ $w.high=$a[0].Length; $w.progress=$w.clock.ElapsedMilliseconds }
  if($a[0].Length -ne $w.size -or $a[0].LastWriteTimeUtc -ne $w.stamp){ $w.size=$a[0].Length; $w.stamp=$a[0].LastWriteTimeUtc; $w.same.Restart(); if($w.clock){ $w.changed=$w.clock.ElapsedMilliseconds }; return $false }
  if(!(Stable-File $w.same.ElapsedMilliseconds $popped)){ return $false }
  try{ [IO.File]::Open($a[0].FullName,'Open','Read','None').Dispose() }catch{ return $false }
  $check=Get-Item -LiteralPath $a[0].FullName -ErrorAction SilentlyContinue
  $check -and $check.Length -eq $w.size -and $check.LastWriteTimeUtc -eq $w.stamp
}
function Shut-Folders($list,$dir,[int]$tick=40,$existing=@()){
  if($null -eq $existing){ return 'error' }
  $dir=[WLDrv.Win]::Long($dir)
  $waitNone=if($tick -lt 10){ 20 }else{ [math]::Max(20,[int][math]::Ceiling(5000/$tick)) }
  $waitLate=if($tick -lt 10){ 10 }else{ [math]::Max(10,[int][math]::Ceiling(2500/$tick)) }
  $maxLoops=if($tick -lt 10){ 28 }else{ $waitNone+$waitLate }
  $askFloor=if($tick -lt 10){ 16 }else{ $waitNone }
  try{ $asked=$false; $late=0
    for($i=0;$i -lt $maxLoops;$i++){
      $all=@(& $list); $own=@($all | Where-Object { [WLDrv.Find]::Within($_.path,$dir) })
      if(!$own.Count){ if($asked){ return 'closed' }; if($i -ge $waitNone){ return 'none' }; Start-Sleep -Milliseconds $tick; continue }
      if(@($own | Where-Object { $existing -contains $_.hwnd }).Count){ return 'mixed' }
      if(@($own | Where-Object { $h=$_.hwnd; @($all | Where-Object { $_.hwnd -eq $h -and ![WLDrv.Find]::Within($_.path,$dir) }).Count }).Count){ return 'mixed' }
      if(!$asked){ foreach($x in @($own | Sort-Object hwnd -Unique)){ & $x.quit }; $asked=$true; $i=[math]::Max($i,$askFloor) }elseif(++$late -ge $waitLate){ return 'left' }
      Start-Sleep -Milliseconds $tick
    }
    if($asked){ 'left' }else{ 'none' }
  }catch{ 'error' }
}
class Halt : Exception { [string]$Reason; [bool]$Yield; Halt([string]$r,[bool]$s):base($r){$this.Reason=$r;$this.Yield=$s} }
function Quit($what,[bool]$yield=$false){ throw [Halt]::new($what,$yield) }
# Hub 要它停（用户点停止、换号、超时）时在工作目录放一个 stop 文件：照样走收尾，不留下自己打开的窗口
function Ok(){ $script:okN++; if($script:at -ne $step){ $script:at=$step; $script:marks+="$step=$([int]$script:clock.ElapsedMilliseconds) "; if($Visible -or $step -eq 'file'){ [Console]::Out.WriteLine("WLSTEP=$step") } }; if(Test-Path -LiteralPath (Join-Path $Out 'stop')){ Quit 'aborted' $true }; $r=$gate.Check(); if($r -ne 'ok'){ Quit $r $true }
  if($Visible -and $gate.LinkPopped -and !$script:frontShown){ $script:frontShown=$true; [Console]::Out.WriteLine('WLSTEP=front') }
}
if(!$Probe -and $SelfTest -and $env:WLDRV_TEST_OPEN){ $q=$env:WLDRV_TEST_OPEN.Split('|'); 'WLTEST=' + [WLDrv.Win]::Open($q[0],$q[1]); return }
function Invoke-SelfTest {
  $results=[ordered]@{}
  $results.wtsSession=[WLDrv.RealSys]::SessionValid()
  $results.lockAgreement=([WLDrv.RealSys]::new().Locked() -eq [WLDrv.RealSys]::LogonLocked())
  $results.lockPaths=[WLDrv.RealSys]::LockCases()
  function New-Case([uint32]$idleMs,[bool]$lock){ $s=New-Object WLDrv.FakeSys; $s.Last=[uint32]($s.T-$idleMs); $s.Lock=$lock; $s; (New-Object WLDrv.Gate($s)) }
  $s,$g=New-Case 5000 $false; $results.pause5s=$g.Begin()
  $s,$g=New-Case 179000 $false; $results.idle179=@($g.Begin(),$g.Check())
  $s,$g=New-Case 181000 $false; $r=@($g.Begin(),$g.Check()); $s.Last=$s.T; $r+=$g.Check(); $s.Last=[uint32]($s.T-181000); $r+=$g.Check(); $results.userBack=$r
  $s,$g=New-Case 1000 $true; $r=@($g.Begin(),$g.Check()); $s.Lock=$false; $r+=$g.Check(); $s.Lock=$true; $r+=$g.Check(); $results.unlocked=$r
  $s,$g=New-Case 200000 $false; $r=@($g.Begin()); $s.Lock=$true; $r+=$g.Check(); $s.Lock=$false; $r+=$g.Check(); $results.lockedLater=$r
  $s,$g=New-Case 900000 $false; $results.noBegin=$g.Check()
  # attended 场景：普通放行 → 刚点完开始/挪鼠标(Last=T-2000，无新打字、无新点击)时WeLink自弹不误停 → 动手即user且锁死 → 换新闸门：WeLink在前台默认busy → 仅上一位自弹且零输入、光标不在WeLink才放行 → 期间有新输入仍busy → 刚在别处打字(KeyRecent)时WeLink自弹立即popped → 驱动启动后刚点击鼠标(ClickRecent，如点任务栏)切进WeLink立即user
  $s=New-Object WLDrv.FakeSys; $s.Last=[uint32]($s.T-2000); $g=New-Object WLDrv.Gate($s,$true); $r=@($g.Begin()); $s.Last=[uint32]($s.T-1000); $r+=$g.Check(); $s.Fore=$true; $r+=$g.Check(); $s.Press=$true; $r+=$g.Check(); $s.Fore=$false; $s.Press=$false; $r+=$g.Check()
  $g=New-Object WLDrv.Gate($s,$true); $s.Fore=$true; $s.On=$false; $s.Last=[uint32]($s.T-60000); $r+=$g.Begin()
  $g=New-Object WLDrv.Gate($s,$true,$true,$s.Last); $r+=$g.Begin()
  $s.Last=[uint32]($s.T-50000); $g=New-Object WLDrv.Gate($s,$true,$true,[uint32]($s.T-60000)); $r+=$g.Begin()
  $s.Fore=$false; $s.KeyRecent=$true; $g=New-Object WLDrv.Gate($s,$true); $r+=$g.Begin(); $s.Fore=$true; $r+=$g.Check()
  $s.Fore=$false; $s.KeyRecent=$false; $s.ClickRecent=$true; $g=New-Object WLDrv.Gate($s,$true); $r+=$g.Begin(); $s.Fore=$true; $r+=$g.Check()
  $results.attended=$r
  $s=New-Object WLDrv.FakeSys; $g=New-Object WLDrv.Gate($s,$true); $s.ClickRecent=$true
  $r=@($g.Ready()); $s.ClickRecent=$false; $r+=$g.Ready(); $r+=$g.Begin(); $g.Opening()
  $s.Fore=$true; $s.KeyRecent=$true; $r+=$g.Check(); $results.linkPopped=$g.LinkPopped; $s.Press=$true; $r+=$g.Check(); $s.Press=$false; $r+=$g.Check()
  $s=New-Object WLDrv.FakeSys; $g=New-Object WLDrv.Gate($s,$true); [void]$g.Begin(); $g.Opening()
  $s.Last++; $s.Fore=$true; $s.KeyRecent=$true; $r+=$g.Check(); $results.launch=$r; $results.blockedPop=$g.LinkPopped
  $results.who=@([WLDrv.Find]::Who('张三00123456','z00123456','张三'),[WLDrv.Find]::Who('张 三 123456','z00123456','张三'),[WLDrv.Find]::Who('张三00999999','z00123456','张三'),[WLDrv.Find]::Who('张三丰00999999','z00123456','张三'),[WLDrv.Find]::Who('张三','z00123456','张三'),[WLDrv.Find]::Who('张三：好的','z00123456','张三'),[WLDrv.Find]::Who('00123457','z00123456','张三'))
  # 导完弹出的文件夹窗口：关掉、没弹、关不掉、混着用户的标签页、查不了，五种都要分得清
  function Fake($items,[bool]$stuck){ $box=@{ a=[Collections.ArrayList]@($items) }; { foreach($p in @($box.a)){ $w=$p; $b=$box; $k=$stuck; [pscustomobject]@{ path=$w[0]; hwnd=$w[1]; quit={ if(!$k){ [void]$b.a.Remove($w) } }.GetNewClosure() } } }.GetNewClosure() }
  $mineW=,@('C:\t\in\x-1','1'); $his=,@('C:\Users\me','2')
  $results.profile=@((Other-Profile 'C:\t\Roaming' 'C:\t\Roaming\'),(Other-Profile 'C:\t\x\Roaming' 'C:\t\Roaming'),(Other-Profile 'C:\t\x' '')); $results.long=[WLDrv.Win]::Long('C:\PROGRA~1')
  $results.folder=@((Shut-Folders (Fake ($mineW+$his) $false) 'C:\t\in' 1),(Shut-Folders (Fake $his $false) 'C:\t\in' 1),(Shut-Folders (Fake $mineW $true) 'C:\t\in' 1),(Shut-Folders (Fake ($mineW+(,@('C:\Users\me','1'))) $false) 'C:\t\in' 1),(Shut-Folders { throw 'x' } 'C:\t\in' 1))
  # 临时目录写成系统缩写、窗口报的是完整路径：也要认得是自己的，关掉
  $results.short=(Shut-Folders (Fake (,@('C:\Program Files\Common Files','1')) $false) 'C:\PROGRA~1' 1)
  function Ti($t,$sub){ $l=@(New-Object WLDrv.Line($t,390,68)); if($sub){ $l+=New-Object WLDrv.Line($sub,420,88) }; [WLDrv.Find]::Title([WLDrv.Line[]]$l,'z00123456','张三',1.0,304) }
  function Ti6($t){ [WLDrv.Find]::Title([WLDrv.Line[]]@(New-Object WLDrv.Line($t,390,68)),'z123456','张三',1.0,304) }
  $results.head=@((Ti '张三00123456-勿扰'),(Ti '张三00123456·12月30日回来'),(Ti '张三OO123刁S6一勿扰'),(Ti '张弎0O123456' '专注'),(Ti '弎00123456'),(Ti '张三'),(Ti '李四00765432' '休假中，急事请找张三00123456'),(Ti '李四00123457-勿扰'),(Ti '张三001234'),(Ti '张三00123456的项目群（12）'),(Ti '张三00999999'),(Ti '李四WX123456'),(Ti '张三00123456交接群（12人）'),(Ti '王五休假请找张三00123456'))
  $results.plain=@(foreach($x in '张三00123456-勿扰','张三123456','张三W)123456','张三WX0123456','张三0123456','张三001234'){ [WLDrv.Find]::Title([WLDrv.Line[]]@(New-Object WLDrv.Line($x,390,68)),'123456','张三',1.0,304) })
  $results.key=@(foreach($x in 'z00123456','wx0123456','123456','wx123456','张三00123456','张三WX0123456','张三W×0123456','项目群','张三00S37687'){ [WLDrv.Find]::Key($x) }); $results.kin=@([WLDrv.Find]::Who('张三WX0123456','z00123456','张三'),[WLDrv.Find]::Who('张三00123456','wx0123456','张三'),[WLDrv.Find]::Who('张三WX0123456','wx123456','张三'),[WLDrv.Find]::Who('张三123456','123456','张三'))
  $results.ext=@(foreach($x in '张三WX0123456','张三WX0123456-勿扰','张三0123456','张三00123456','张三123456','李四WX0123457'){ [WLDrv.Find]::Title([WLDrv.Line[]]@(New-Object WLDrv.Line($x,390,68)),'wx123456','张三',1.0,304) })
  $long='阿卜杜拉·买买提江·阿不都'; $results.cut=@([WLDrv.Find]::Cut('阿卜杜拉·买买提江·阿不都001…','z00123456',$long),[WLDrv.Find]::Cut('阝可卜杜扌立·买买提氵工．','z00123456',$long),[WLDrv.Find]::Cut('ChristopherAIexanderM0.','z00123456','Christopher Alexander Montgomery'),[WLDrv.Find]::Cut('阿卜杜拉·买买提江·阿不都002…','z00123456',$long),[WLDrv.Find]::Cut('阿卜杜拉·买买提江·阿不都00123457','z00123456',$long),[WLDrv.Find]::Cut('张三…','z00123456','张三'),[WLDrv.Find]::Cut('李四的项目讨论群','z00123456',$long),[WLDrv.Find]::Cut('Christina Alexandra Mont','z00123456','Christopher Alexander Montgomery'))
  $results.row=@(foreach($x in '张三00123456','张三WXI535295','李明V×0393522','张三WX393522','张三双1234567','张三123456','ChristopherAlex8412…','ChristopherAlex84123…','阿卜杜拉·买买提0012…','欧阳慕容雪WX01.','评审会议安排通知2026…','项目讨论群…','John Smith84123456','张三00S2S629','Nichols003S063S','李明WX0393522','张三00123456…'){ $q=[WLDrv.Find]::Row($x); if($q){ $q -join '|' }else{ '' } })
  $results.short6=@((Ti6 '张三00123456'),(Ti6 '张三00123457')); $results.why=@([WLDrv.Find]::Hint('张三0012456','z00124456','张三'),[WLDrv.Find]::Hint('张三00124956','z00124456','张三'),[WLDrv.Find]::Hint('李四00777777','z00124456','张三'))
  # Hands：挪鼠标不算、拖动副屏小条(btn,!over)不算、副屏滚轮(li变,光标未动,!over)不算且不算打字；键盘按键(key)无论光标在哪都算动手且算打字；WeLink上点击(btn,over)和WeLink上滚轮算动手、不算打字；超时后归零
  $results.hands=@(& { $q=New-Object WLDrv.Hands; $q.See(1,5,5,$false,$false,$false,1000); $q.Just(1000); $q.See(2,9,5,$false,$false,$false,1300); $q.Just(1300); $q.See(3,9,5,$true,$false,$false,1500); $q.Just(1500); $q.See(4,9,5,$false,$false,$false,1600); $q.Just(1600); $q.Typing(1600,1500); $q.See(5,9,5,$false,$true,$false,1800); $q.Just(1800); $q.Typing(1800,1500); $q.Just(2600); $q.Typing(3400,1500); $q.See(6,30,5,$true,$false,$true,3600); $q.Just(3600); $q.Typing(3600,1500); $q.See(7,30,5,$false,$false,$true,4500); $q.Just(4500) })
  # 停住后零漏点：直接调用真实 Ok 闸门（与运行期同函数），触发 user/popped 或出现 stop 文件后，后续动作全部抛 Halt 且执行次数为 0
  $results.noLeak=@(& {
    function Run-Seq([string]$mode){
      $s=New-Object WLDrv.FakeSys; $s.Last=[uint32]($s.T-2000); $gate=New-Object WLDrv.Gate($s,$true); [void]$gate.Begin()
      $Out=Join-Path ([IO.Path]::GetTempPath()) ("wl-noleak-"+[guid]::NewGuid().ToString('N')); [void][IO.Directory]::CreateDirectory($Out)
      $Visible=$false; $step='begin'; $script:at='begin'; $script:marks=''; $script:clock=[Diagnostics.Stopwatch]::StartNew()
      $cnt=@{ did=0; after=0; tripped=$false }
      try{
        Ok; $cnt.did++
        $cnt.tripped=$true
        if($mode -eq 'user'){ $s.Fore=$true; $s.Press=$true }
        elseif($mode -eq 'popped'){ $s.KeyRecent=$true; $s.Fore=$true }
        else{ [IO.File]::WriteAllText((Join-Path $Out 'stop'),'') }
        foreach($k in 1..3){ try{ Ok; $cnt.after++ }catch{} }
        $s.Fore=$false; $s.Press=$false; $s.KeyRecent=$false
        try{ Ok; $cnt.after++ }catch{}
      }finally{ Remove-Item -LiteralPath $Out -Recurse -Force -ErrorAction SilentlyContinue }
      "$($cnt.did),$($cnt.after),$($gate.Why)"
    }
    (Run-Seq 'user'),(Run-Seq 'popped'),(Run-Seq 'stop')
  })
  $results.blocked=@(& { function Rest([int]$ms){}; $n=@{ i=0 }; (Blocked { $false }),(Blocked { $true }),(Blocked { $n.i++; $n.i -eq 1 }) })
  $results.nav=@(& { function Read-Area($h,$x,$y,$w,$k){ if($w -le $h){ New-Object WLDrv.Line('消息',48,197) }; New-Object WLDrv.Line('邮件',48,371) }; foreach($q in 260,140,96,0){ $r=Nav-Find $q 2560 1380; if($r){ "$($r.X),$($r.Y)" }else{ 'none' } } })
  $results.alt=@(foreach($q in @('张三00765432','z00765432'),@('张三00765432-勿扰','z00765432'),@('李四00765432','z00765432'),@('张三00765433','z00765432'),@('张三00765432',''),@('张三00123456','z00765432'),@('张三','z00765432'),@('张伟00765432','z00765432')){ [WLDrv.Find]::TitleOr([WLDrv.Line[]]@(New-Object WLDrv.Line($q[0],390,68)),'z00123456',$q[1],'张三',1.0,304) })
  $results.turn=@([WLDrv.Find]::Turn(0,'李四00123457','李四00123457','z00123456','张三'),[WLDrv.Find]::Turn(900,'李四00123457 离开|x','李四00123457','z00123456','张三'),[WLDrv.Find]::Turn(1200,'王五小六00765432','李四00123457','z00123456','张三'),[WLDrv.Find]::Turn(1500,'','李四00123457','z00123456','张三'),[WLDrv.Find]::Turn(1800,'张三00123456','李四00123457','z00123456','张三'))
  $results.hint=@([WLDrv.Find]::Hint('张三00123456','z00123456','张三'),[WLDrv.Find]::Hint('张三0O123456','z00123456','张三'),[WLDrv.Find]::Hint('李四00123457','z00123456','张三'),[WLDrv.Find]::Hint('项目群','z00123456','张三'))
  $results.within=@([WLDrv.Find]::Within('C:\t\x-1\HistoryRecord','c:\T\x-1'),[WLDrv.Find]::Within('C:\t\x-1','C:\t\x-1\'),[WLDrv.Find]::Within('C:\t\x-12','C:\t\x-1'),[WLDrv.Find]::Within('','C:\t'),[WLDrv.Find]::Within('C:\t','C:\t\x-1'))
  $results.seen=@([WLDrv.Find]::Seen('张三00123456','z00123456','张三',$false),[WLDrv.Find]::Seen('张三','z00123456','张三',$true),[WLDrv.Find]::Seen('张三','z00123456','张三',$false),[WLDrv.Find]::Seen('张三00999999','z00123456','张三',$true),[WLDrv.Find]::Seen('张三讨论','z00123456','张三',$true),[WLDrv.Find]::Seen('张三的群','z00123456','张三',$true))
  $ls=[WLDrv.Line[]]@((New-Object WLDrv.Line('项目群',200,100)),(New-Object WLDrv.Line('张三00123456',200,122)),(New-Object WLDrv.Line('张三00123456',200,164)),(New-Object WLDrv.Line('好的',200,186)))
  $results.preview=@([WLDrv.Find]::Below($ls,$ls[1],1.0),[WLDrv.Find]::Below($ls,$ls[2],1.0))
  $la=[WLDrv.Line[]]@((New-Object WLDrv.Line('项目讨论群',200,100)),(New-Object WLDrv.Line('张三00123456',200,500)),(New-Object WLDrv.Line('李四00765432',200,600))); $results.shift=@([WLDrv.Find]::Shift($la,[WLDrv.Line[]]@((New-Object WLDrv.Line('张三0O123456',201,101)),(New-Object WLDrv.Line('李四00765432',200,200)))),[WLDrv.Find]::Shift($la,[WLDrv.Line[]]@((New-Object WLDrv.Line('周会安排讨论',200,100)),(New-Object WLDrv.Line('张三00123456',200,300)))))
  $results.month=@([WLDrv.Find]::Month('2026年9月'),[WLDrv.Find]::Month('2026年10丿'),[WLDrv.Find]::Month('2026年1'),[WLDrv.Find]::Month('2026年13月'),[WLDrv.Find]::Month('9月'))
  $j=2026*12
  $results.day=@(([WLDrv.Find]::Day(533,952,293,$j,[datetime]'2026-01-01') -join ','),([WLDrv.Find]::Day(533,952,293,($j+10),[datetime]'2026-12-24') -join ','),([WLDrv.Find]::Day(1066,1904,586,$j,[datetime]'2026-01-01') -join ','),($null -eq [WLDrv.Find]::Day(533,952,293,$j,[datetime]'2026-05-01')))
  $results.hops=@(foreach($q in @(9,1),@(1,1),@(14,1),@(25,1),@(1,3)){ ([WLDrv.Find]::Hops($q[0],$q[1]) | ForEach-Object { [int]$_ }) -join '' })
  $results.alike=@(foreach($q in @('专项攻关组(12)','专项攻关组'),@('专顶攻关组（12）','专项攻关组'),@('李四00123456','专项攻关组'),@('周会','周会'),@('周末','周会'),@('','周会')){ [WLDrv.Find]::Alike($q[0],$q[1]) })
  # 写完的判断要按真实流程经 Until 反复看：弹了窗口就放行、没弹等 2 秒、还在变大或被占用都不算
  if($env:WLDRV_TEST_FILE){
    function Ok(){}; function Rest([int]$ms){ Start-Sleep -Milliseconds $ms }
    function See([int]$ms,$popped,$each){ $w=@{ size=[long]-1; same=[Diagnostics.Stopwatch]::StartNew() }; $t=[Diagnostics.Stopwatch]::StartNew(); $r=Until $ms { & $each; if(Written $w $env:WLDRV_TEST_FILE $popped){ $true } }; if($r){ if($t.ElapsedMilliseconds -lt 1500){ 'fast' }else{ 'slow' } }else{ 'no' } }
    $f=(Get-ChildItem -LiteralPath $env:WLDRV_TEST_FILE -Filter *.txt)[0].FullName
    $results.written=@((See 4000 { $true } {}),(See 5000 { $false } {}),(See 1500 { $true } { [IO.File]::AppendAllText($f,'x') }))
    $hold=[IO.File]::Open($f,'Open','Read','ReadWrite'); try{ $results.written+=(See 1500 { $true } {}) } finally { $hold.Dispose() }
  }
  $results.popped=@((Popped (Fake ($mineW+$his) $false) 'C:\t\in'),(Popped (Fake $his $false) 'C:\t\in'),(Popped { throw 'x' } 'C:\t\in'))
  $results.prev=@(([WLDrv.Find]::Prev(533,952,293,$false) -join ','),([WLDrv.Find]::Prev(533,952,293,$true) -join ','))
  $dtObj=@((New-Object WLDrv.Line('2026/09/30',532,420,480,585)),(New-Object WLDrv.Line('2026/12/30',648,420,596,700)) | Where-Object { $_.T -match '20\d{2}/\d{2}/\d{2}' } | Sort-Object X)
  $dtOne=(@((New-Object WLDrv.Line('时间范围2026/09/30-2026/12/30',550,420,400,700))) | Where-Object { $_.T -match '20\d{2}/\d{2}/\d{2}' } | Select-Object -First 1)
  $results.dateTargets=@(
    ([WLDrv.Find]::DateTargets($dtOne,1.5) -join ','),
    ([WLDrv.Find]::DateTargets(@((New-Object WLDrv.Line('2026/09/30~2026/12/30',590,420,480,700))),1.5) -join ','),
    ([WLDrv.Find]::DateTargets(@((New-Object WLDrv.Line('2026/09/30',532,420,480,585))),1.5) -join ','),
    ([WLDrv.Find]::DateTargets($dtObj,1.5) -join ',')
  )
  # 画两排示意图标：工具条等距四个 + 最右一个；右上角一下一上两个箭头
  function Draw($u,$body){ $b=New-Object Drawing.Bitmap ([int](1250*$u)),([int](720*$u)),([Drawing.Imaging.PixelFormat]::Format32bppArgb); $g=[Drawing.Graphics]::FromImage($b); $g.Clear([Drawing.Color]::White); & $body $g $u; $g.Dispose(); $p=New-Object WLDrv.Pix($b); $b.Dispose(); $p }
  function Box($g,$u,$x,$y){ $pen=New-Object Drawing.Pen ([Drawing.Color]::FromArgb(40,40,40)),([single](2*$u)); try{ $g.DrawRectangle($pen,[single](($x-7.5)*$u),[single](($y-7.5)*$u),[single](15*$u),[single](15*$u)) }finally{ $pen.Dispose() } }
  function Arrow($g,$u,$x,$y,$up){ $pen=New-Object Drawing.Pen ([Drawing.Color]::FromArgb(40,40,40)),([single](1.6*$u)); $k=if($up){1}else{-1}; $c=$y-3; $g.DrawLine($pen,[single]($x*$u),[single](($c-5)*$u),[single]($x*$u),[single](($c+5)*$u)); $t=$c-5*$k; foreach($s in -1,1){$g.DrawLine($pen,[single]($x*$u),[single]($t*$u),[single](($x+5*$s)*$u),[single](($t+5*$k)*$u))}; $g.DrawArc($pen,[single](($x-7.5)*$u),[single](($y-7)*$u),[single](15*$u),[single](15*$u),0,180) }
  $results.icons=@(foreach($u in 1.0,1.5,2.5){ $p=Draw $u { param($g,$u) foreach($x in 335,367,399,431,463){Box $g $u $x 587}; Box $g $u 1224 587 }; $t=$p.Toolbar([int](304*$u),$u); $q=Draw $u { param($g,$u) Arrow $g $u 1169 69 $false; Arrow $g $u 1217 69 $true }; $e=$q.ExportIcon($u); $w=Draw $u { param($g,$u) Arrow $g $u 1169 69 $true; Arrow $g $u 1217 69 $false }; "$([math]::Round($t[0]/$u)),$([math]::Round($t[1]/$u)) $([math]::Round($e[0]/$u)) $($null -eq $w.ExportIcon($u))" })
  $results.noIcons=($null -eq (Draw 1.5 { param($g,$u) foreach($x in 335,380,399,460){Box $g $u $x 587} }).Toolbar(456,1.5))
  $sample=Draw 1.5 { param($g,$u) foreach($x in 335,367,399,431,463,1224){ Box $g $u $x 587 } }
  $full=$sample.Toolbar(456,1.5)
  $results.toolbarHint=@(foreach($hint in $full[1],500,5000){ $full.Count -eq 5 -and ($sample.Toolbar(456,1.5,$hint) -join ',') -eq ($full -join ',') })
  # 滑块 6u 宽 30u 高，旁边有一整行 64u 高亮：只认滑块；没有滑块时不把高亮行当滑块
  $results.thumb=@(foreach($has in $true,$false){ $p=Draw 1.0 { param($g,$u) $hl=New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(225,232,245)); $g.FillRectangle($hl,64,300,240,64); $pin=New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(225,225,225)); $g.FillRectangle($pin,64,64,232,150); if($has){ $th=New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(221,221,221)); $g.FillRectangle($th,297,120,8,30) } }; $t=$p.Thumb(300,60,700,16,12); if($t){ $t -join ',' }else{ 'none' } })
  $results.panel=($null -eq (Draw 1.5 { param($g,$u) foreach($x in 335,367,399,431,463){Box $g $u $x 587}; $g.FillRectangle((New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(246,246,246))),[single](900*$u),0,[single](350*$u),[single](720*$u)); Box $g $u 1224 587 }).Toolbar(456,1.5))
  # 回归：左侧会话列拖宽 + 右侧栏开启 / 仅宽会话列 / 右侧栏开启但缺历史图标 / 窄窗口 四类边界
  $tp=(Draw 2.5 { param($g,$u) $g.FillRectangle((New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(140,140,140))),[single](308*$u),[single](554*$u),[single](14*$u),[single](24*$u)); foreach($x in 367,399,431,463,495,996){Box $g $u $x 566}; $g.FillRectangle((New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(246,246,246))),[single](1016*$u),0,[single](234*$u),[single](720*$u)); Box $g $u 1220 566 }).Toolbar([int](304*2.5),2.5)
  $results.toolbarPanel=if($tp){ "$([math]::Round($tp[0]/2.5)),$([math]::Round($tp[1]/2.5))" }else{ '' }
  $tw=(Draw 1.5 { param($g,$u) $g.FillRectangle((New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(140,140,140))),[single](308*$u),[single](575*$u),[single](14*$u),[single](24*$u)); foreach($x in 367,399,431,463,1224){Box $g $u $x 587} }).Toolbar([int](304*1.5),1.5)
  $tb=(Draw 2.5 { param($g,$u) foreach($x in 367,399,431,463,495,996){Box $g $u $x 566}; $pen=New-Object Drawing.Pen ([Drawing.Color]::FromArgb(220,220,220)),1; $g.DrawLine($pen,[single](1016*$u),0,[single](1016*$u),[single](720*$u)); $g.FillRectangle([Drawing.Brushes]::White,[single](1016*$u-1),[single](566*$u),3,2); Box $g $u 1220 566 }).Toolbar([int](304*2.5),2.5)
  $results.toolbarEdge=@($(if($tw){ "$([math]::Round($tw[0]/1.5)),$([math]::Round($tw[1]/1.5))" }else{ '' }),($null -eq (Draw 1.5 { param($g,$u) foreach($x in 367,399,431,463,621,653){Box $g $u $x 566}; $g.FillRectangle((New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(246,246,246))),[single](1016*$u),0,[single](234*$u),[single](720*$u)); Box $g $u 1220 566 }).Toolbar([int](304*1.5),1.5)),($null -eq (Draw 1.0 { param($g,$u) foreach($x in 335,367,399){Box $g $u $x 587} }).Toolbar(304,1.0)),$(if($tb){ "$([math]::Round($tb[0]/2.5)),$([math]::Round($tb[1]/2.5))" }else{ '' }),($null -eq (Draw 1.0 { param($g,$u) foreach($x in 335,367,399,431,463,495){Box $g $u $x 566}; $g.FillRectangle((New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(246,246,246))),550,0,700,720) }).Toolbar(304,1.0)))
  if($env:WLDRV_TEST_LAYOUT){
    # 工具条右侧另画一个边栏图标；不确定时允许不点，绝不能越过分割线。
    $m=@{total=0;wrong=0;baselines=0;badLeft=0;badThumb=0;found=0}
    foreach($u in 1.0,1.25,1.5,1.75,2.0,2.25,2.5,3.0){ foreach($edge in 220,260,304,338,400,480){
      foreach($wide in 880,1250,1540){ foreach($panel in $false,$true){
        $green=$wide -eq 1250 -and $u -eq 2.5 -and $edge -eq 338 -and $panel
        $yellow=$wide -eq 1250 -and $u -eq 1.5 -and $edge -eq 304 -and !$panel
        $tall=if($green){706}elseif($yellow){720}else{510}
        $y=if($green){566}elseif($yellow){587}else{260}
        $first=if($green){367}else{$edge+31}
        $right=$wide-233.6; $target=if($panel){$right-20.4}else{$wide-26}
        $bm=[Drawing.Bitmap]::new([int]($wide*$u),[int]($tall*$u)); $g=[Drawing.Graphics]::FromImage($bm)
        try{
          $g.Clear([Drawing.Color]::White)
          $g.FillRectangle([Drawing.Brushes]::Gainsboro,[int]($edge*$u),0,1,$bm.Height)
          $g.FillRectangle([Drawing.Brushes]::LightGray,[int](($edge-7)*$u),[int](100*$u),[int](6*$u),[int](36*$u))
          foreach($i in 0..4){ Box $g $u ($first+32*$i) $y }
          if($panel){
            $g.FillRectangle([Drawing.Brushes]::WhiteSmoke,[int]($right*$u),0,$bm.Width,$bm.Height)
            Box $g $u ($wide-30) $y
          }
          if($target-$first -ge 168){ Box $g $u $target $y }
          $p=[WLDrv.Pix]::new($bm)
        }finally{ $g.Dispose(); $bm.Dispose() }
        $ic=$p.Toolbar([int](200*$u),$u); $m.total++
        if($ic){
          $m.found++
          if($target-$first -lt 168 -or [math]::Abs($ic[0]/$u-$target) -gt 4 -or [math]::Abs($ic[1]/$u-$y) -gt 4){ $m.wrong++ }
          elseif($yellow -or $green){ $m.baselines++ }
          if($ic.Length -lt 5 -or [math]::Abs($ic[2]/$u-$first) -gt 2 -or [math]::Abs($p.ListEdge($u,$ic)-$edge) -gt 3){ $m.badLeft++ }
        }
        $boundary=$p.ListEdge($u,$null)
        $thumb=$p.Thumb([int](($boundary-4)*$u),[int](60*$u),$p.H-3,[int](16*$u),[int](12*$u))
        if([math]::Abs($boundary-$edge) -gt 2 -or !$thumb -or [math]::Abs($thumb[0]/$u-100) -gt 2){ $m.badThumb++ }
      } }
    } }
    # 没有工具栏、分割线时，只接受一个独立的滑块。不同位置出现相同候选时不拖。
    foreach($u in 1.0,1.25,1.5,1.75,2.0,2.25,2.5,3.0){
      foreach($two in $false,$true){
        $p=Draw $u { param($g,$u)
          $g.FillRectangle([Drawing.Brushes]::LightGray,[int](331*$u),[int](100*$u),[int](6*$u),[int](36*$u))
          if($two){ $g.FillRectangle([Drawing.Brushes]::LightGray,[int](393*$u),[int](165*$u),[int](6*$u),[int](36*$u)) }
        }
        $edge=$p.ListEdge($u,$null)
        if(($two -and $edge) -or (!$two -and [math]::Abs($edge-338) -gt 2)){ $m.badThumb++ }
      }
    }
    $results.layout=$m
  }
  # 回归：可见模式仅手动暂停，WeLink 在前台/键鼠活动/打字不误停，点击暂停生成 stop 文件后立即停且零漏点；中途锁屏再解锁仍切回重来
  $results.manualGate=& {
    $s=New-Object WLDrv.FakeSys; $s.Fore=$true; $s.Press=$true; $s.KeyRecent=$true; $s.ClickRecent=$true
    $gate=New-Object WLDrv.Gate($s,$true,$false,0,$true)
    $b=$gate.Begin(); $c=$gate.Check()
    $Out=Join-Path ([IO.Path]::GetTempPath()) ("wl-manual-"+[guid]::NewGuid().ToString('N')); [void][IO.Directory]::CreateDirectory($Out)
    $Visible=$true; $step='begin'; $script:at='begin'; $script:marks=''; $script:clock=[Diagnostics.Stopwatch]::StartNew()
    $cnt=@{ did=0; after=0 }
    try{
      Ok; $cnt.did++
      [IO.File]::WriteAllText((Join-Path $Out 'stop'),'')
      foreach($k in 1..3){ try{ Ok; $cnt.after++ }catch{} }
    }finally{ Remove-Item -LiteralPath $Out -Recurse -Force -ErrorAction SilentlyContinue }
    $s2=New-Object WLDrv.FakeSys; $g2=New-Object WLDrv.Gate($s2,$true,$false,0,$true); [void]$g2.Begin(); $s2.Lock=$true; $l1=$g2.Check(); $s2.Lock=$false; $l2=$g2.Check()
    "$b,$c,$($cnt.did),$($cnt.after),$($gate.Why),$l1,$l2"
  }
  $results.blue=@(foreach($k in 1.0,1.5){ $q=(Draw $k { param($g,$u) $g.FillRectangle((New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(22,119,255))),[single](580*$u),[single](500*$u),[single](64*$u),[single](30*$u)) }).Blue([int](400*$k),[int](1200*$k),[int](450*$k),[int](700*$k),$k); ($q | ForEach-Object { [math]::Round($_/$k) }) -join ',' })
  # A1 回归：空群名标题不变必须判未打开；标题切到新群名放行；已知群名本来就开着满 2.5 秒放行
  $results.groupOpen=@((Group-Opened '张三00123456' '张三00123456' '' 4000),(Group-Opened '张三00123456' '项目研发群' '' 500),(Group-Opened '项目研发群' '项目研发群' '项目研发群' 2600),(Group-Opened '张三00123456' '张三00123456' '项目研发群' 4000)) | ForEach-Object { if($null -eq $_){ '' }else{ $_ } }
  # A2 回归：热启动高级搜索分支在 100%/125%/150% 缩放不一致时必须拒绝，仅一致或工具条几何匹配时放行
  $results.warmScale=@((Warm-ScaleOk $true $false 0 1.5),(Warm-ScaleOk $false $true 48 1.5),(Warm-ScaleOk $false $true 40 1.5),(Warm-ScaleOk $false $true 32 1.25),(Warm-ScaleOk $false $true 0 1.5))
  if($env:WLDRV_TEST_OCR){
    Init-Ocr
    $results.ocr=@(foreach($script:u in 1.0,1.25,1.5,2.0){
      $testImage=[Drawing.Bitmap]::new([int](420*$script:u),[int](64*$script:u))
      $paint=[Drawing.Graphics]::FromImage($testImage); $font=[Drawing.Font]::new('Microsoft YaHei UI',[single](17*$script:u),[Drawing.GraphicsUnit]::Pixel)
      try{
        $paint.Clear([Drawing.Color]::White)
        $paint.DrawString('导出聊天信息 2026/12/28 00200200',$font,[Drawing.Brushes]::Black,6,8)
        foreach($mode in 'original','fast','fallback'){
          $legacyOcr=$mode -ne 'fast'
          $watch=[Diagnostics.Stopwatch]::StartNew()
          $letters=(Read-Area 0 0 0 $testImage.Width $testImage.Height $false $(if($mode -eq 'fallback' -and $script:u -eq 1){1.5}else{0}) 1 $testImage | ForEach-Object { $_.T }) -join ''
          @{ scale=$script:u; mode=$mode; ms=$watch.ElapsedMilliseconds; text=$letters }
        }
      } finally { $font.Dispose(); $paint.Dispose(); $testImage.Dispose() }
    })
  }
  $results.skipNav=@((Skip-Nav $true $false $false $false),(Skip-Nav $true $true $false $false),(Skip-Nav $true $false $true $false),(Skip-Nav $false $false $false $false),(Skip-Nav $true $false $false $true))
  $results.stable=@((Stable-File 249 { $true }),(Stable-File 250 { $true }),(Stable-File 4499 { $false }),(Stable-File 4500 { $false }))
  $results.fastZoom=@((Zoom 400 200 1 0),(Zoom 400 200 1.25 0),(Zoom 400 200 1.5 0),(Zoom 400 200 1.5 3))
  'WLTEST=' + ($results | ConvertTo-Json -Compress -Depth 5)
  return
}

# —— 实际运行 ——
function Rest([int]$ms){ for($i=0;$i -lt $ms;$i+=40){ Start-Sleep -Milliseconds ([math]::Min(40,$ms-$i)); Ok } }
# 两条打开路径共用。超时只通知外层稍后重试，不让键盘活动触发暂停。
function Wait-Pen($busy={ $real.Busy(1500) },$elapsed={ $watch.ElapsedMilliseconds },$sleep={ Rest 100 }){
  if(!$Visible){ return }
  $watch=[Diagnostics.Stopwatch]::StartNew()
  while(& $busy){
    Ok
    if((& $elapsed) -ge 15000){ Quit 'typing' }
    & $sleep
  }
}
function Resolve-Cover($read,$allowed,$raiseOnce){
  $first=@(& $read); if(!$first.Count){ return }
  Rest 800
  $again=@(& $read); if(!$again.Count){ return }
  foreach($who in ($first+$again)){ if(!$who -or $who -eq '0' -or "$who" -notin $allowed){ Quit 'covered' $true } }
  Ok; & $raiseOnce; Rest 250
  if(@(& $read).Count){ Quit 'covered' $true }
}
# 只有第一次被本应用完全盖住时抬窗。每次抬窗后调用方从新截图重新定位。
function Ensure-Visible(){
  if(!$Visible){ return }
  Resolve-Cover { [WLDrv.Win]::Covers($mainW) } ($OwnPids -split ',') {
    if($script:raised){ Quit 'covered' $true }
    $script:raised=$true
    Ok; [WLDrv.Win]::Raise($mainW)
  }
}
function History-Scale([double]$mainScale,[int]$mainDpi,[int]$histDpi){
  if($mainDpi -le 0 -or $histDpi -le 0){ return $mainScale }
  $mainScale*$histDpi/$mainDpi
}
function Window-Key($h){
  $sz=[WLDrv.Win]::Size($h)
  "$($h.ToInt64()):$($sz[0]):$($sz[1]):$([WLDrv.Win]::WindowDpi($h))"
}
function Check-Geometry($h){
  if($h -eq $mainW -and $mainKey -ne (Window-Key $h)){ Quit 'window-changed' }
  if($h -eq $histW -and $histKey -ne (Window-Key $h)){ Quit 'window-changed' }
}
function Same-Icon($a,$b,$Scale){
  $a -and $b -and [math]::Abs($a[0]-$b[0]) -le 2*$Scale -and [math]::Abs($a[1]-$b[1]) -le 2*$Scale
}
function Stable-Toolbar($read,$Scale){
  $prev=@{icon=$null}
  Until 3000 {
    $current=& $read
    if($current.advanced -or (Same-Icon $prev.icon $current.icon $Scale)){ return $current }
    $prev.icon=$current.icon
    if($current.frame){ $current.frame.Dispose() }
  } 80
}
function Ocr-Language($languages){
  foreach($tag in 'zh-Hans*','zh*'){ foreach($lang in $languages){ if($lang.LanguageTag -like $tag){ return $lang } } }
}
function Confirm-Box([int]$wide,[int]$tall,[int]$dateY,[int]$titleY,[double]$factor){
  $x0=[int][math]::Max(0,[math]::Min($wide*0.23,$wide*0.5-240*$factor))
  $x1=[int][math]::Min($wide,[math]::Max($wide*0.88,$wide*0.5+260*$factor))
  $y0=[int]($dateY+16*$factor)
  $y1=[int][math]::Min($tall,[math]::Max($dateY+260*$factor,$(if($titleY -gt 0){ $titleY+420*$factor }else{ 0 })))
  @($x0,$x1,$y0,$y1)
}
function Select-FolderDialog($dialogs,$before,$owner){
  $fresh=@($dialogs | Where-Object { $_.h -notin $before -and $owner -and $_.owner -eq $owner })
  if($fresh.Count -ne 1){ return }
  $one=$fresh[0]
  if([long]$one.edit -and [long]$one.yes -and [long]$one.no){ $one }
}
function Folder-Dialog($before,$owner){
  $dialogs=@(foreach($h in [WLDrv.Win]::NativeDialogs($owner)){
    $controls=[WLDrv.Win]::DialogControls($h)
    @{h=$h;owner=[WLDrv.Win]::Owner($h);edit=$controls[0];yes=$controls[1];no=$controls[2]}
  })
  Select-FolderDialog $dialogs $before $owner
}
function Tap($h,$xy,[int]$before=25,[int]$hold=30,[switch]$openingChat){
  Check-Geometry $h; Ok; [WLDrv.Win]::Hover($h,$xy[0],$xy[1]); Rest $before
  if($openingChat -and $Visible -and $real.Busy(1500)){ Quit 'typing' }
  Check-Geometry $h; Ok; [WLDrv.Win]::Down($h,$xy[0],$xy[1])
  try{ Rest $hold; Check-Geometry $h; Ok; [WLDrv.Win]::Up($h,$xy[0],$xy[1]) }catch{ [WLDrv.Win]::CancelMode($h); throw }
}
function TapFast($h,$xy){ Tap $h $xy 10 12 }
function Reset-Pids(){
  foreach($proc in $script:wlProcesses){ $proc.Dispose() }
  $script:wlProcesses=$script:pidWatch=$null
}
function Pids(){
  if($script:pidWatch -and $script:pidWatch.ElapsedMilliseconds -lt 1500){
    foreach($proc in $script:wlProcesses){
      try{ if(!$proc.HasExited){ continue } }catch{}
      Reset-Pids; break
    }
  }else{ Reset-Pids }
  if(!$script:pidWatch){
    $script:wlProcesses=@(Get-Process WeLinkPC -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq [WLDrv.RealSys]::MY_SID })
    $script:pidWatch=[Diagnostics.Stopwatch]::StartNew()
  }
  [int[]]@($script:wlProcesses | ForEach-Object { $_.Id })
}
function Tops(){ $p=Pids; if($p.Count){ [WLDrv.Win]::Tops($p) } }
function Hists(){
  # 每次等待的首次落空立即重新查进程。连续空帧只枚举窗口，进程退出或到期仍刷新。
  $find={ Tops | Where-Object { [WLDrv.Win]::Cls($_) -like 'Chrome_WidgetWin*' -and [WLDrv.Win]::Text($_) -eq '聊天记录' } }
  $hits=@(& $find)
  if(!$hits.Count -and !$script:waitingHist){ Reset-Pids; $hits=@(& $find) }
  $script:waitingHist=!$hits.Count
  $hits
}
function Natives(){ @(Tops | Where-Object { [WLDrv.Win]::Cls($_) -eq '#32770' }) }

function Init-Ocr(){
  if($script:eng -and $script:task){ return }
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  [void][Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
  [void][Windows.Graphics.Imaging.SoftwareBitmap,Windows.Foundation,ContentType=WindowsRuntime]
  $lang=Ocr-Language ([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages)
  if(!$lang){ Quit 'no-ocr' $true }
  $script:eng=[Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
  if(!$script:eng){ Quit 'no-ocr' $true }
  $script:ocrLang=$lang.LanguageTag
  $script:task=([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*' -and $_.GetGenericArguments().Count -eq 1 } | Select-Object -First 1).MakeGenericMethod([Windows.Media.Ocr.OcrResult])
}
# 认一块区域里的字（坐标是窗口坐标）。放大后认；invert 用来认彩色按钮上的白字；可传已截好的 $snap 复用同一帧免重复 PrintWindow
function Read-Area($h,[int]$x,[int]$y,[int]$w,[int]$t,[bool]$invert=$false,[double]$zoom=0,[double]$fat=1,[Drawing.Bitmap]$snap=$null){
  $ownSnap=($null -eq $snap); $img=if($ownSnap){ [WLDrv.Win]::Shot($h) }else{ $snap }; if(!$img){ Quit 'window' }
  try{
    $w=[math]::Min($w,$img.Width-$x); $t=[math]::Min($t,$img.Height-$y); if($w -lt 10 -or $t -lt 10){ return @() }
    $ocrScale=if($histU -and $h -eq $histW){ $histU }else{ $script:u }
    $k=Zoom $w $t $ocrScale $(if($legacyOcr -and !$zoom -and $ocrScale -lt 2){ 2.0 }else{ $zoom }) $fat
    $big=New-Object Drawing.Bitmap ([int]($w*$k*$fat)),([int]($t*$k)),([Drawing.Imaging.PixelFormat]::Format32bppArgb); $g=[Drawing.Graphics]::FromImage($big)
    try{
      $g.InterpolationMode=if($legacyOcr){ [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic }else{ [Drawing.Drawing2D.InterpolationMode]::Bilinear }
      $dst=[Drawing.Rectangle]::new(0,0,$big.Width,$big.Height)
      if($invert){ $m=New-Object Drawing.Imaging.ColorMatrix; $m.Matrix00=-1;$m.Matrix11=-1;$m.Matrix22=-1;$m.Matrix40=1;$m.Matrix41=1;$m.Matrix42=1; $a=New-Object Drawing.Imaging.ImageAttributes; $a.SetColorMatrix($m); $g.DrawImage($img,$dst,$x,$y,$w,$t,[Drawing.GraphicsUnit]::Pixel,$a) }
      else{ $g.DrawImage($img,$dst,$x,$y,$w,$t,[Drawing.GraphicsUnit]::Pixel) }
      $r=[Drawing.Rectangle]::new(0,0,$big.Width,$big.Height); $bits=$big.LockBits($r,[Drawing.Imaging.ImageLockMode]::ReadOnly,[Drawing.Imaging.PixelFormat]::Format32bppArgb)
      try{ $raw=[byte[]]::new($bits.Stride*$bits.Height); [Runtime.InteropServices.Marshal]::Copy($bits.Scan0,$raw,0,$raw.Length) } finally { $big.UnlockBits($bits) }
      $sb=[Windows.Graphics.Imaging.SoftwareBitmap]::CreateCopyFromBuffer([System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::AsBuffer($raw),[Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,$big.Width,$big.Height,[Windows.Graphics.Imaging.BitmapAlphaMode]::Ignore)
      try{ $script:ocrN++; $q=$script:task.Invoke($null,@($script:eng.RecognizeAsync($sb))); if(!$q.Wait(8000)){ Quit 'ocr' }
        foreach($ln in $q.Result.Lines){ $ws=@($ln.Words); $l=$ws[0].BoundingRect.X; $e=$ws[-1].BoundingRect; $a0=($ws|ForEach-Object{$_.BoundingRect.Y}|Measure-Object -Minimum).Minimum; $a1=($ws|ForEach-Object{$_.BoundingRect.Y+$_.BoundingRect.Height}|Measure-Object -Maximum).Maximum
          New-Object WLDrv.Line(($ln.Text -replace '\s',''),[int]($x+($l+$e.X+$e.Width)/2/$k/$fat),[int]($y+($a0+$a1)/2/$k),[int]($x+$l/$k/$fat),[int]($x+($e.X+$e.Width)/$k/$fat)) }
      } finally { $sb.Dispose() }
    } finally { $g.Dispose(); $big.Dispose() }
  } finally { if($ownSnap){ $img.Dispose() } }
}
function Pix($h){ $b=[WLDrv.Win]::Shot($h); if(!$b){ Quit 'window' }; try{ New-Object WLDrv.Pix($b) } finally { $b.Dispose() } }

# 每位一层独立作用域。只有 OCR 引擎和类型缓存可复用，接管状态、窗口句柄和识别结果绝不沿用。
function Main-Window(){
  $mainCandidate=Find-MainWindow
  if(!$mainCandidate){ Reset-Pids; $mainCandidate=Find-MainWindow }
  $mainCandidate
}
function Find-MainWindow(){
  Tops | Where-Object { [WLDrv.Win]::Cls($_) -like 'Chrome_WidgetWin*' -and [WLDrv.Win]::Text($_) -ne '聊天记录' } | ForEach-Object { $z=if([WLDrv.Win]::IsIconic($_)){ [WLDrv.Win]::Normal($_) }else{ [WLDrv.Win]::Size($_) }; [pscustomobject]@{h=$_;w=$z[0];t=$z[1]} } | Where-Object { $_.w -ge 700 -and $_.t -ge 500 } | Sort-Object { $_.w*$_.t } -Descending | Select-Object -First 1
}
function Environment-Info($h,$wide,$tall,$mainDpi,$historyDpi,$edge,$toolbar,$covered){
  $os=[Environment]::OSVersion.Version
  $envInfo=@{winVer="$($os.Major).$($os.Build)";covered=[int]$covered}
  if($script:ocrLang){ $envInfo.ocrLang=$script:ocrLang }
  if($h){
    $envInfo.winWH="$($wide)x$($tall)"; $envInfo.dpiMain=[int]$mainDpi
    try{
      $version=(Get-Process -Id ([WLDrv.Win]::Owner($h)) -ErrorAction Stop).MainModule.FileVersionInfo
      if($version){ $envInfo.wlVer="$($version.FileMajorPart).$($version.FileMinorPart).$($version.FileBuildPart)" }
    }catch{}
  }
  if($historyDpi){ $envInfo.dpiHist=[int]$historyDpi }
  if($edge -and $script:u -ge 0.9 -and $script:u -le 4){ $envInfo.u=[math]::Round($script:u,4) }
  if($edge){ $envInfo.rxU=$edge }
  if($toolbar -and $script:u){ $envInfo.panelX=[math]::Round($toolbar[3]/$script:u,1); $envInfo.toolbarN=$toolbar[4] }
  $envInfo
}
function Invoke-Probe(){
  $script:u=0; $script:english=$false
  $h=$null; $edge=$toolbar=$null
  $reply=@{ok=$false;step='window'}
  try{
    $m=Main-Window
    if(!$m -or [WLDrv.Win]::IsIconic($m.h)){ Quit 'no-window' }
    $h=$m.h; $mainDpi=[WLDrv.Win]::WindowDpi($h)
    $covered=[int][WLDrv.Win]::Hidden($h)
    try{ Init-Ocr }catch{ Quit 'no-ocr' $true }
    $snap=[WLDrv.Win]::Shot($h); if(!$snap){ Quit 'window' }
    try{
      $nav=Nav-Find $h $m.w $m.t $snap
      if(!$nav){ if($script:english){ Quit 'en-ui' }; Quit 'no-nav' }
      $script:u=$nav.X/32.0
      if($script:u -lt 0.9 -or $script:u -gt 4){ Quit 'scale' }
      $pixels=[WLDrv.Pix]::new($snap)
      $toolbar=$pixels.Toolbar([int](200*$script:u),$script:u)
      $edge=$pixels.ListEdge($script:u,$toolbar)
      $reply.ok=$true
    }finally{ $snap.Dispose() }
  }catch{ $reply.reason=if($_.Exception -is [Halt]){ $_.Exception.Reason }else{ 'error' } }
  $reply.env=Environment-Info $h $m.w $m.t $mainDpi 0 $edge $toolbar $covered
  Out-Result $reply
}
function Invoke-Export {
  param([string]$Name,[string]$Id,[string]$Alt,[string]$Since,[string]$Out,[switch]$AllChats,[switch]$Group,[switch]$ByName,[string]$Link,[switch]$Scan,[switch]$Roster,[int]$Max,[int]$FromAt,[switch]$Attended,[switch]$Visible,[switch]$Raise,[switch]$SelfFront,[uint32]$PrevInput,[switch]$Warm,[double]$Scale,[string]$WarmKey,[string]$OwnPids)
$script:english=$false; $script:u=0
$mainW=$histW=$mainToolbar=$histU=$rxU=$dpiMain=$dpiHist=$null
$script:made=@{ hist=[IntPtr]::Zero; dlg=[IntPtr]::Zero; fold=[IntPtr]::Zero; moved=$null; normal=$null }
$script:asked=$script:gone=$script:submitted=$script:frontShown=$script:raised=$false
$script:scanned=$script:folder=$script:frozen=$null
$script:pages=$script:lines=$script:doneInput=$script:lost=$script:barX=0
$step='begin'
if($Visible){ $Attended=$true }
if($SelfTest){
  $script:reuse=$true
  [Console]::Out.WriteLine('WLDRV=' + (@{ok=$true;clean=(!$script:submitted -and !$script:frontShown);warm=[bool]$Warm;visible=[bool]$Visible;scale=$Scale} | ConvertTo-Json -Compress))
  $script:submitted=$script:frontShown=$true
  return
}
$real=New-Object WLDrv.RealSys; $gate=New-Object WLDrv.Gate($real,[bool]$Attended,[bool]$SelfFront,$PrevInput,[bool]$Visible)
$result=$null; $script:clock=[Diagnostics.Stopwatch]::StartNew(); $script:marks=''; $script:at=''; $script:facts=@{}
$script:shellN=$script:okN=$script:ocrN=0
$script:shellCom=$null; Reset-Pids; $script:waitingHist=$false
function Wl-Cpu(){ $n=0.0; foreach($q in @(Get-Process WeLinkPC -ErrorAction SilentlyContinue)){ $n+=$q.TotalProcessorTime.TotalMilliseconds }; $n }
if($env:WLDRV_PERF){ $script:wl0=Wl-Cpu; $cpuStart=(Get-Process -Id $PID).TotalProcessorTime.TotalMilliseconds }
try{
  $script:facts.locked=[int]$real.Locked()
  # 可见模式（有右下角进度与暂停卡片）不再因键鼠活动或 WeLink 在前台自动打断，由本人需要时手动点「暂停 / 停止」
  if(Test-Path -LiteralPath (Join-Path $Out 'stop')){ Quit 'aborted' $true }
  $r=$gate.Begin(); if($r -ne 'ok'){ Quit $r $true }
  if((!$AllChats -and !$Name -and !$Scan -and !$Group -and !$Link) -or $Since -notmatch '^\d{4}-\d{2}-\d{2}$' -or !$Out -or !(Test-Path -LiteralPath $Out -PathType Container)){ Quit 'args' }
  $from=[datetime]::ParseExact($Since,'yyyy-MM-dd',[Globalization.CultureInfo]::InvariantCulture); $to=(Get-Date).Date
  try{ Init-Ocr }catch{ Quit 'no-ocr' $true }; $script:u=1.0
  # 1 主窗口：可以被挡住；最小化的先不激活地还原、放到最底下，做完再最小化回去；收进托盘的不行
  $step='window'; $unfolded=$false
  # 设置、转发这类小窗也可能开着，主窗口反而最小化了：按没最小化时的大小挑最大的那个
  $main=@(Main-Window)
  if($AllChats){
    # 整批导出不按人点聊天标题，必须只有一个客户端实例可供确认。
    $clients=@(Get-CimInstance Win32_Process -Filter "Name='WeLinkPC.exe'" -ErrorAction Stop | Where-Object SessionId -eq ([WLDrv.RealSys]::MY_SID))
    if(!$clients.Count){ Quit 'not-running' $true }
    if(@($clients | Where-Object { $_.ParentProcessId -notin $clients.ProcessId }).Count -ne 1 -or
       ($main.Count -gt 0 -and [WLDrv.Win]::Owner($main[0].h) -notin $clients.ProcessId)){ Quit 'other-window' $true }
  }
  if($main.Count -and [WLDrv.Win]::IsIconic($main[0].h)){
    $unfolded=$true; $m0=$main[0].h; Ok
    if($Visible){ [WLDrv.Win]::Unfold($m0,$true) }
    elseif($Attended){ $n0=[WLDrv.Win]::UnfoldEdge($m0); if(!$n0){ Quit 'covered' $true }; $script:made.fold=$m0; $script:made.normal=$n0 }
    else{ $script:made.fold=$m0; [WLDrv.Win]::Unfold($m0,$true) }
    if(!(Until 5000 { if(![WLDrv.Win]::IsIconic($m0)){ $true } })){ Quit 'no-window' $true }
    Rest 1500; $z=[WLDrv.Win]::Size($m0); $main=@([pscustomobject]@{h=$m0;w=$z[0];t=$z[1]})
  }
  if(!$main.Count){ Quit $(if((Pids).Count){'no-window'}else{'not-running'}) $true }
  if(!(Until 3000 { if(!(Hists).Count -and !(Natives).Count){ $true } })){ Quit 'other-window' $true } # 上一位的窗口可能还没关完，等一小会儿
  Ok; if(!$script:made.normal -and [WLDrv.Win]::Lost($main[0].h)){ $unfolded=$true; Rest 600 }
  $mainW=$main[0].h
  if($Visible -and $Raise -and (!$real.Front() -or [WLDrv.Win]::Hidden($mainW))){ Ok; [WLDrv.Win]::Raise($mainW); Rest 250 }
  Ensure-Visible
  $mainKey=Window-Key $mainW
  $mainWide,$mainTall=[WLDrv.Win]::Size($mainW)
  if($Visible){ [Console]::Out.WriteLine("WLAT=$(([WLDrv.Win]::Place($mainW)) -join ','),$mainWide,$mainTall") } # 进度小条要和 WeLink 出现在同一块屏上
  $dpiMain=[WLDrv.Win]::WindowDpi($mainW)
  Check-Geometry $mainW
  $mainSnap=[WLDrv.Win]::Shot($mainW); if(!$mainSnap){ Quit 'window' }
  $step='nav'; $warmOk=$false; $nav=$null
  try{
    $mainPix=New-Object WLDrv.Pix($mainSnap)
    if($mainPix.Blank()){ $step='window'; Quit 'blank' $true }
    # 鼠标移动消息投到两行上，画面一点没变＝被完全挡住、停止刷新了：露出来再往下做
    function Frozen(){ $s=foreach($y in 0.4,0.6){ Ok; [WLDrv.Win]::Hover($mainW,[int]($mainWide*0.16),[int]($mainTall*$y)); Start-Sleep -Milliseconds 300; (Pix $mainW).Hash() }; $s[0] -eq $s[1] }
    # 看着做时直接查窗口有没有被盖住：鼠标在别的屏幕上时，投过去的移动消息常常不起作用，画面不变不等于被挡住
    if(!$Visible -and !$script:made.normal -and (Frozen)){
      $step='window'; $script:made.moved=@{ h=$mainW; at=[WLDrv.Win]::Place($mainW) }
      Ok; if($Attended){ if(![WLDrv.Win]::Edge($mainW)){ $script:made.moved=$null; Quit 'covered' $true } }else{ [WLDrv.Win]::Raise($mainW) }
      Rest 1000; $script:frozen=[int](Frozen); $step='nav'
    }
    # 2 左侧导航的「消息」定下缩放 u；切到消息页。连导上一位刚成功且窗口未还原/移动时，用当前帧核对工具条或「高级搜索+同帧导航缩放」确认仍在消息页且缩放一致，省去重切消息页和 900ms 等待；核对不上自动退回完整流程
    if($Warm -and $WarmKey -eq $mainKey -and !$Scan -and !$Raise -and !$unfolded -and !$script:made.moved -and $Scale -ge 0.9 -and $Scale -le 4){
      $script:u=$Scale
      $mainToolbar=$mainPix.Toolbar([int](200*$Scale),$Scale)
      if($null -ne $mainToolbar){ $warmOk=$true }
      elseif(@(Read-Area $mainW ([int]($mainWide-330*$Scale)) ([int](40*$Scale)) ([int](330*$Scale)) ([int](90*$Scale)) $false 0 1 $mainSnap | Where-Object { $_.T -match '高级搜索$' }).Count){
        $wNav=Nav-Find $mainW $mainWide $mainTall $mainSnap
        $warmOk=Warm-ScaleOk $false $true $(if($wNav){ [double]$wNav.X }else{ 0.0 }) $Scale
      }
    }
    if(!$warmOk -and !$Scan -and !$unfolded -and !$script:made.moved){
      $nav=Nav-Find $mainW $mainWide $mainTall $mainSnap
      if($nav){
        $measured=$nav.X/32.0
        if($measured -ge 0.9 -and $measured -le 4){ $mainToolbar=$mainPix.Toolbar([int](200*$measured),$measured) }
        if($measured -ge 0.9 -and $measured -le 4 -and (Skip-Nav ($null -ne $mainToolbar) $unfolded $script:made.moved $Scan)){
          $Scale=$measured; $warmOk=$true; $script:facts.toolbar=1
        }
      }
    }
  } finally { $mainSnap.Dispose() }
  if($AllChats){
    if($Scan -or $Group -or $Link -or $Warm){ Quit 'args' }
    if(!$nav){ $nav=Until 3000 { Nav-Find $mainW $mainWide $mainTall } }
    if(!$nav){ Quit 'no-nav' }
    $script:u=$nav.X/32.0; $u=$script:u
    if($u -lt 0.9 -or $u -gt 4 -or $nav.Y -lt 108*$u -or $nav.Y -gt 148*$u){ Quit 'scale' }
    $rail=@(Read-Area $mainW 0 0 ([int]($u*62)) ([int]($u*370)) | Where-Object { $_.T -in '邮件','会议','云空间','通讯录' })
    if(!$rail.Count){ Quit 'no-nav' }
    $step='history'
    Tap $mainW @($nav.X,($nav.Y-90*$u))
    $menuItem=Until 3500 {
      $menu=@(Read-Area $mainW 0 0 ([int]($u*450)) ([int]($u*465)) $false 1.25)
      $items=@($menu | Where-Object { $_.T -eq '聊天记录' -and $_.X -gt 62*$u -and $_.X -lt 230*$u -and $_.Y -lt 230*$u })
      if($items.Count -eq 1 -and @($menu | Where-Object { $_.T -in '状态','收藏','设置','帮助与反馈','退出登录' -and $_.Y -gt $items[0].Y }).Count -ge 2){ $items[0] }
    }
    if(!$menuItem -or @(Hists).Count){ Quit 'no-advanced' }
    $script:asked=$true; Tap $mainW @($menuItem.X,$menuItem.Y)
    $hit=@{by='history'}
  }else{
  if($warmOk){
    $script:u=$Scale; $script:facts.warm=1
    $u=$script:u
  }else{
    $script:u=1.0
    if(!$nav){ $nav=Until 4000 { Nav-Find $mainW $mainWide $mainTall } }
    if(!$nav){ if($script:english){ Quit 'en-ui' $true }; Quit 'no-nav' $true }
    $script:u=$nav.X/32.0; if($script:u -lt 0.9 -or $script:u -gt 4){ Quit 'scale' }
    $u=$script:u
    if(!$Scan){ Wait-Pen }
    Tap $mainW @($nav.X,($nav.Y-10*$u)); Rest 900 # 别缩短：窗口刚还原、刚切到消息页就发打开指令，WeLink 会不理会，标题停在上一位
    $mainPix=Pix $mainW
    $mainToolbar=$mainPix.Toolbar([int](200*$u),$u)
  }
  $rxU=$mainPix.ListEdge($u,$mainToolbar)
  if(!$rxU){
    # 无常驻分割线时鼠标移入列表，等滑块显现再量，绝不用猜出的列宽拖动。
    foreach($i in 0..2){
      Ok; [WLDrv.Win]::Hover($mainW,[int](180*$u),[int]($mainTall/2+$i)); Rest 220
      $mainPix=Pix $mainW; $mainToolbar=$mainPix.Toolbar([int](200*$u),$u)
      $rxU=$mainPix.ListEdge($u,$mainToolbar); if($rxU){ break }
    }
    if(!$rxU){
      if($Link -or !$mainPix.ListBottom($u)){ $rxU=304.0 }
      else{ Quit 'no-scrollbar' }
    }
  }
  $RX=[int]($rxU*$u); $BAR=[int](($rxU-4)*$u); $TOP=[int](60*$u)
  # 右边打开的是不是这个人：标题上工号一致，或（按工号直达、按姓名找到的）姓名一致
  # 几种截法依次试：单独截标题行，按不同倍数放大、横向拉宽（工号里连着的 44 挨得近，不拉宽会认成别的字或漏掉），最后整块。
  # 工号和姓名都对上就算；姓名没认出来的，要两种截法都读出这个工号。cut：上沿、高、宽、倍数、拉宽；共享单帧截图免重复 PrintWindow
  # 工号、姓名和未读名单仍按原倍率和插值核对。
  $legacyOcr=$true
  $headCuts=@(@(44,40,460,1.5,1.3),@(48,34,460,1,1.4),@(48,34,460,1.2,1.8),@(48,34,460,4,1.3),@(48,34,460,3,1.5),@(48,34,460,2,1.8),@(48,34,460,2,1.3),@(36,76,9999,0,1))
  function Head-Is([bool]$loosely,[Drawing.Bitmap]$frame=$null,[int]$fromCut=0,[int]$same0=0,[int]$rightLim=0){
    $ownFrame=($null -eq $frame); $imgFrame=if($ownFrame){ [WLDrv.Win]::Shot($mainW) }else{ $frame }; if(!$imgFrame){ Quit 'window' }
    $lim=if($rightLim -gt 0){ [math]::Min($mainWide,$rightLim) }else{ $mainWide }
    try{
      $same=$same0
      for($ci=$fromCut;$ci -lt $headCuts.Count;$ci++){
        $cut=$headCuts[$ci]; Ok
        $cw=[int][math]::Min($cut[2]*$u,$lim-$RX); if($cw -lt 20){ continue }
        $row=[WLDrv.Line[]]@(Read-Area $mainW $RX ([int]($cut[0]*$u)) $cw ([int]($cut[1]*$u)) $false $(if($cut[3]){ [math]::Max(0.7,$cut[3]*1.5/$u) }else{ 0 }) $cut[4] $imgFrame)
        $k=[WLDrv.Find]::TitleOr($row,$Id,$Alt,$Name,$u,$RX); if($k -eq 'alt'){ $script:facts.alt=1; return $k }
        if($k -eq 'id+' -or ($k -eq 'bare' -and $loosely)){ return $k }; if($k -eq 'id' -and ++$same -ge 2){ return $k }
      }
    } finally { if($ownFrame){ $imgFrame.Dispose() } }
  }
  # 没认出来时再看一遍：名字太长、工号被截掉的，不算开错；顺便把两种截法读到的形状记下来，事后能分清原因
  function Head-Why(){
    $cut=$false; $shape=@(); $whySnap=[WLDrv.Win]::Shot($mainW); if(!$whySnap){ Quit 'window' }
    try{
      foreach($c in @(48,34,460,1.2,1.8),@(48,34,460,3,1.5),@(36,40,9999,0,1)){ $l=@(Read-Area $mainW $RX ([int]($c[0]*$u)) ([int][math]::Min($c[2]*$u,$mainWide-$RX)) ([int]($c[1]*$u)) $false $(if($c[3]){ [math]::Max(0.7,$c[3]*1.5/$u) }else{ 0 }) $c[4] $whySnap | Select-Object -First 2); foreach($x in $l){ if([WLDrv.Find]::Cut($x.T,$Id,$Name)){ $cut=$true }; $shape+=[WLDrv.Find]::Hint($x.T,$Id,$Name) } }
    } finally { $whySnap.Dispose() }
    $script:facts.title=(@($shape | Select-Object -Unique) -join '_'); $cut }
  if($Link){
    $step='link'; if($Id -notmatch $(if($Group){ '^\d{5,20}$' }else{ '^[A-Za-z]{0,4}\d{4,12}$' }) -or $Link -notmatch '^welink://[^\s"]+$'){ Quit 'no-link' }
    $cmd=''; foreach($k in 'HKCU:\Software\Classes','HKLM:\Software\Classes'){ if(!$cmd){ $cmd="$((Get-ItemProperty -LiteralPath "$k\welink\shell\open\command" -ErrorAction SilentlyContinue).'(default)')" } }
    $exe=[regex]::Match($cmd,'"([^"]+\\WeLinkPC\.exe)"').Groups[1].Value; if(!$exe -or !(Test-Path -LiteralPath $exe)){ $script:facts.link='no-exe'; Quit 'no-link' }
    if(Other-Profile $env:APPDATA "$((Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders' -ErrorAction SilentlyContinue).AppData)"){ $script:facts.link='other-profile'; Quit 'no-link' }
    # 标题前后各看一眼：没变＝没打开；变成了别人＝开错了。只记变没变，不记内容；宽度收紧到标题区 650u，省掉右侧空白
    function Head-Text([Drawing.Bitmap]$frame=$null,[int]$rightLim=0){
      $lim=if($rightLim -gt 0){ [math]::Min($mainWide,$rightLim) }else{ $mainWide }
      $hw=[int][math]::Min(650*$u,$lim-$RX); if($hw -lt 20){ return '' }
      (@(Read-Area $mainW $RX ([int](36*$u)) $hw ([int](40*$u)) $false 0 1 $frame | ForEach-Object { $_.T }) -join '|')
    }
    # 从打开前到放行或超时，标题每变一次记一条（最多 6 条）：没对上时能分清是没切过去、切到一半，还是切到了别人
    $turn=@{ last=$null; at=[Diagnostics.Stopwatch]::StartNew(); list=New-Object Collections.ArrayList }
    function Head-Log($h){ if($h -ne $turn.last -and $turn.list.Count -lt 6){ [void]$turn.list.Add([WLDrv.Find]::Turn($turn.at.ElapsedMilliseconds,$h,$h0,$Id,$Name)) }; $turn.last=$h }
    # 打开前先用单帧单次 OCR 读标题；只有标题与目标有重名/尾号嫌疑时，才跑完整 8 切法防同名误放行
    $preSnap=[WLDrv.Win]::Shot($mainW); if(!$preSnap){ Quit 'window' }
    try{
      $h0Lines=[WLDrv.Line[]]@(Read-Area $mainW $RX ([int](36*$u)) ([int][math]::Min(650*$u,$mainWide-$RX)) ([int](40*$u)) $false 0 1 $preSnap)
      $h0=($h0Lines | ForEach-Object { $_.T }) -join '|'
      if(!$Group){
        $k0=[WLDrv.Find]::TitleOr($h0Lines,$Id,$Alt,$Name,$u,$RX)
        $plainTarget=$Name -replace '[\s·.,，。]',''
        $idTail=[regex]::Match($Id,'\d{3,}$').Value; $altTail=[regex]::Match($Alt,'\d{3,}$').Value
        $sameNameRisk=($k0 -ne '') -or ($plainTarget.Length -lt 2) -or ($idTail.Length -ge 3 -and $h0.Contains($idTail.Substring($idTail.Length-3))) -or ($altTail.Length -ge 3 -and $h0.Contains($altTail.Substring($altTail.Length-3)))
        if(!$sameNameRisk){ foreach($ch in $plainTarget.ToCharArray()){ if($h0.IndexOf([string]$ch,[StringComparison]::OrdinalIgnoreCase) -ge 0){ $sameNameRisk=$true; break } } }
        if($sameNameRisk -and (Head-Is $true $preSnap) -and !(Until 1500 { Head-Is $false })){ $script:facts.link='same-name'; Quit 'no-link' }
      }
    } finally { $preSnap.Dispose() }
    Head-Log $h0
    # 打开聊天时 WeLink 可能自己跳到最前：若此刻正在别处打字，静默等停笔 1.5 秒再发链接（不中断也不弹误停），避免按键落进同事聊天框
    Wait-Pen
    $gate.Opening(); if($Visible -and $real.Busy(1500)){ Quit 'typing' }
    Ok; $started=[WLDrv.Win]::Open($exe,"$Link$Id"); if(!$started){ $script:facts.link='start-failed'; Quit 'no-link' }; Rest 180
    # 群的标题只有群名、没有群号：已知群名必须匹配，仅空群名时接受标题变化，未确认切换一律退出（避免只输群号打开失败却误导当前聊天）
    if($Group){ $accepted=@{prev='';title=''}; $t0=[Diagnostics.Stopwatch]::StartNew(); $like=Until 10000 {
      $tNow=Head-Text
      $okGrp=Group-Opened $h0 $tNow $Name ([int]$t0.ElapsedMilliseconds)
      if(!$okGrp){ $accepted.prev=''; return $null }
      if($Name){ $accepted.title=$tNow; return $okGrp }
      if($accepted.prev -and [WLDrv.Find]::Alike($tNow,$accepted.prev)){ $accepted.title=$tNow; return $okGrp }
      $accepted.prev=$tNow; $null
    }
      $script:facts.group=if($like){ $like }else{ 'same' }; if(!$like){ $script:facts.link='not-open'; Quit 'no-link' }; $there='group' }
    else{
      $tOpen=[Diagnostics.Stopwatch]::StartNew()
      $there=Until 12000 {
        $pollSnap=[WLDrv.Win]::Shot($mainW); if(!$pollSnap){ Quit 'window' }
        try{
          $c0=$headCuts[0]; Ok
          $r1=[WLDrv.Line[]]@(Read-Area $mainW $RX ([int]($c0[0]*$u)) ([int][math]::Min($c0[2]*$u,$mainWide-$RX)) ([int]($c0[1]*$u)) $false ([math]::Max(0.7,$c0[3]*1.5/$u)) $c0[4] $pollSnap)
          $ht=($r1 | ForEach-Object { $_.T }) -join '|'; Head-Log $ht
          $k1=[WLDrv.Find]::TitleOr($r1,$Id,$Alt,$Name,$u,$RX)
          if($k1 -eq 'alt'){ $script:facts.alt=1; return $k1 }
          if($k1 -eq 'id+' -or ($k1 -eq 'bare' -and [bool]$ByName)){ return $k1 }
          # 标题还停在上一位且不到 1.5 秒：别对旧标题白跑其余 7 种切法，等下一帧再看
          if($ht -eq $h0 -and $tOpen.ElapsedMilliseconds -lt 1500){ return $null }
          Head-Is ([bool]$ByName) $pollSnap 1 $(if($k1 -eq 'id'){1}else{0})
        } finally { $pollSnap.Dispose() }
      }
      if(!$there){ Head-Log (Head-Text) }
    } # 给慢切换多留时间，不重复发链接
    $script:facts.turn=$turn.list -join '_'
    $script:facts.opener=if(Get-Process -Id $started -ErrorAction SilentlyContinue){ 'alive' }else{ 'exited' }
    if(!$there){ $script:facts.head=if((Head-Text) -eq $h0){ 'same' }else{ 'changed' }; $script:facts.link='not-open'; $cut=Head-Why; Quit $(if($script:facts.head -eq 'same'){ 'no-link' }elseif($cut){ 'cut' }else{ 'wrong-chat' }) }
    $hit=[pscustomobject]@{ by='link' }
  }else{
  # 3 会话列表里找人：从顶上一屏一屏往下拖
  $step='find'
  function Thumb(){ foreach($k in 0..3){ Ok; [WLDrv.Win]::Hover($mainW,[int](200*$u),[int]($mainTall/2+$k)); Start-Sleep -Milliseconds 220; $p=Pix $mainW; foreach($dx in 0,-2,2,-4){ $t=$p.Thumb([int]($BAR+$dx*$u),$TOP,$mainTall-3,[int](16*$u),[int](12*$u)); if($t){ $script:barX=[int]($BAR+$dx*$u); return ,$t } } }; $null }
  function Drag-To($t,[int]$to){
    $c=[int](($t[0]+$t[1])/2); if($c -eq $to){ return ,$t }
    Ok; [WLDrv.Win]::Hover($mainW,$script:barX,$c); Rest 120
    Check-Geometry $mainW; Ok; [WLDrv.Win]::Down($mainW,$script:barX,$c)
    try{
      Rest 80
      for($i=1;$i -le 6;$i++){ Check-Geometry $mainW; Ok; [WLDrv.Win]::MoveHeld($mainW,$script:barX,[int]($c+($to-$c)*$i/6)); Rest 25 }
      Check-Geometry $mainW; Ok; [WLDrv.Win]::Up($mainW,$script:barX,$to)
    }catch{ [WLDrv.Win]::CancelMode($mainW); throw }
    Rest 350; Thumb
  }
  $hit=$null; $script:pages=0; $script:lines=0; $t=Thumb; $hadThumb=[bool]$t; if($t){ $t=Drag-To $t ([int](40*$u)) }; $last=-1; $stuck=0; $end=[DateTime]::UtcNow.AddSeconds(240)
  # 头像到标题的距离不变，右侧给时间和状态预留 44u。
  $listWidth=[int](($rxU-118-44)*$u)
  # 先从头到尾只按工号找；一位都没有，才回到「全名一样、工号对不上」的那一行（可能是同名的另一位，导入时还会核对）
  $second=$null; $loose=$false; $prev=$null; $atEnd=$false
  # -FromAt：上次翻列表时这个人所在的滑块位置，从那儿往下找，几屏没有再从头来
  if($t -and $FromAt -gt 0){ $t=Drag-To $t ([math]::Max($t[0],$FromAt-2)) }else{ $FromAt=0 }
  $people=@{}; $cuts=@{}; $whoId=@{}; $whoName=@{}; $whoRow=@{}; $met=@{}; $dots=@{}
  if($Scan){ $end=[DateTime]::UtcNow.AddMinutes(14) }; if($Scan -and !$Roster){ foreach($l in [IO.File]::ReadAllLines((Join-Path $Out 'who.tsv'),[Text.Encoding]::UTF8)){ $f=$l.Split("`t"); if($f.Count -lt 4){ continue }; $whoRow[$f[0]]=$f; $m=[WLDrv.Find]::Key($f[1]); if($m){ $whoId[$m]=$f[0] }; $q=$f[2] -replace '[\s·.,，。]',''; if($q){ if($whoName.ContainsKey($q)){ $whoName[$q]+=','+$f[0] }else{ $whoName[$q]=$f[0] } } } }
  # 一屏里每个标题行：对上名单的记下，头像右上角带红的另外记（同名的几位都算有，宁可多跳过）。算「看到了」从严，见 Find.Seen
  function Mark($all){ $p=Pix $mainW; foreach($l in $all){ if($l.Y -ge $mainTall-34*$u -or (($script:pages -ne 1 -or $FromAt) -and $l.Y -lt $TOP+18*$u) -or [WLDrv.Find]::Below([WLDrv.Line[]]$all,$l,$u)){ continue }
    $m=[regex]::Match($l.T,'^(.*?)(\d{5,})?\D{0,2}$')
    if($Roster){ if(![WLDrv.Find]::Title([WLDrv.Line[]]$all,$l,$u)){ continue }; $q=[WLDrv.Find]::Row($l.T); if(!$q){ continue }; $g=$q[0]; $n=$q[1]; if($g -eq 'cut'){ $cuts[$n]=1; continue }
      if(!$people.ContainsKey($g)){ $people[$g]=@{ name=$n; at=$(if($t){ [int](($t[0]+$t[1])/2) }else{ 0 }); red=0; n=0; rawId='' } }
      if($q[2] -and $people[$g].name -eq $n){ $people[$g].rawId=$q[2] }
      $people[$g].n++; if($p.Reds([int](100*$u),[int](130*$u),[int]($l.Y-22*$u),[int]($l.Y+12*$u)) -gt 8*$u){ $people[$g].red=1 }; continue }
    $w=@(); $g=[WLDrv.Find]::Key(($l.T -replace '\s','')); if($g -and $whoId.ContainsKey($g)){ $w+=$whoId[$g] }; foreach($q in $l.T,$m.Groups[1].Value){ $q=$q -replace '[\s·.,，。]',''; if($q -and $whoName.ContainsKey($q)){ $w+=$whoName[$q].Split(',') } }
    if(!$w.Count){ continue }; $dot=$p.Reds([int](100*$u),[int](130*$u),[int]($l.Y-22*$u),[int]($l.Y+12*$u)) -gt 8*$u
    $title=[WLDrv.Find]::Title([WLDrv.Line[]]$all,$l,$u); foreach($q in $w){ if($dot){ $dots[$q]=1 }; $f=$whoRow[$q]; $how=[WLDrv.Find]::Seen($l.T,$f[1],$f[2],($title -and $f[3] -eq '1')); if($how){ $met[$q]=$how } } } }
  # 会话多时滑块缩到最小就不再变短，按滑块大小估步子会跨过好几屏。先挪一小步，量出内容实际走了多少，再定步子：每次走 3/4 屏
  $ratio=0.0; $pace=0; $full=$mainTall-$TOP; $script:lost=0
  while(!$hit -and [DateTime]::UtcNow -lt $end){
    # 同一屏用两种倍数各认一遍：单独一种偶尔会认错个别字
    $rows=@(); $shown=@(); $script:pages++
    foreach($k in 2.0,2.4){ $zoom=if($u -ge 2){$k/2}else{$k}; $all=@(Read-Area $mainW ([int](118*$u)) $TOP $listWidth ($mainTall-$TOP) $false $zoom); $script:lines+=$all.Count; if(!$shown.Count){ $shown=$all }
      if($Scan){ Mark $all; continue }
      # 上下边缘只露出半行的不认：看不全有没有未读；重叠的那一屏会再看到它
      $rows+=@($all | Where-Object { $_.Y -lt $mainTall-34*$u -and (($script:pages -eq 1 -and !$FromAt) -or $_.Y -ge $TOP+18*$u) } | ForEach-Object { $q=[WLDrv.Find]::Who($_.T,$Id,$Name); if(($q -eq 'bare' -and ![WLDrv.Find]::Title([WLDrv.Line[]]$all,$_,$u)) -or ($q -and [WLDrv.Find]::Below([WLDrv.Line[]]$all,$_,$u))){ $q='' }; if($q -eq 'id' -or ($q -and $ByName)){ [pscustomobject]@{x=$_.X;y=$_.Y;q=$q;by=$(if($q -eq 'id'){'id'}else{'name'})} } }) }
    # 要看的人都看到了、名单读够了，就不往下翻
    if($Scan -and $(if($Roster){ $Max -gt 0 -and @($people.Keys | Where-Object { $people[$_].n -ge 2 }).Count -ge $Max }else{ $met.Count -ge $whoRow.Count })){ break }
    $rows=@($rows | Sort-Object by,y)
    $sure=@($rows | Where-Object { $loose -or $_.q -ne 'name' }); if($sure.Count){ $hit=$sure[0]; break }
    if($FromAt -and !$Scan -and $script:pages -ge 8){ $FromAt=0; $script:pages=0; $second=$null; $prev=$null; $last=-1; $stuck=0; if($t){ $t=Drag-To $t ([int](40*$u)) }; continue }
    if($rows.Count -and !$second){ $second=@{ c=$(if($t){ [int](($t[0]+$t[1])/2) }else{ -1 }); n=0 } }
    # 滑块差一个像素，内容可能就差大半屏，中间也可能来了新消息：在记下的位置上下各多看几步
    if($loose){ if($second.c -lt 0 -or $second.n -ge 8){ break }; $near=@(1,-1,2,-2,4,-4,6,-6)[$second.n]; $second.n++; $t=Drag-To $t ($second.c+$near); if($t){ continue }; break }
    if($prev -and $t){
      $moved=[int](($t[0]+$t[1])/2)-$last; $went=[WLDrv.Find]::Shift([WLDrv.Line[]]$prev,[WLDrv.Line[]]$shown)
      if($went -gt 0 -and $moved -gt 0){ $ratio=$went/$moved; $script:lost=0 }
      elseif($moved -gt 1 -and $script:lost -lt 4){ $script:lost++; $pace=[math]::Max(1,[int]($moved/2)); $t=Drag-To $t ($last+$pace); if($t){ $script:pages--; continue } }
    }
    $prev=$shown
    if(!$t){
      $t=Thumb
      if(!$t){
        if($hadThumb -or $script:pages -gt 1 -or @($shown | Where-Object { $_.Y -ge $mainTall-64*$u }).Count -or (Pix $mainW).ListBottom($u)){ Quit 'no-scrollbar' }
        $atEnd=$true; if($second){ $loose=$true; continue }; break
      }
      $hadThumb=$true
    }
    # 再拖也不动才算到底（滑块看着贴底时，下面可能还有几行）；没贴底却没动，是这一下拖动没生效，再试
    $c=[int](($t[0]+$t[1])/2); $done=$false; if($c -eq $last){ $stuck++; if($stuck -gt $(if($t[1] -ge $mainTall-6*$u){1}else{3})){ $done=$true } }else{ $stuck=0 }; $last=$c
    if($done -and $FromAt){ $script:pages=8; continue }
    if($done){ $atEnd=$true; if(!$second){ break }; $loose=$true; $prev=$null; if($second.c -ge 0){ $t=Drag-To $t $second.c }; continue }
    $pace=if($ratio -gt 0){ [math]::Max(1,[int][math]::Floor($full*0.75/$ratio)) }elseif($pace){ $pace }else{ [math]::Max(1,[int](($t[1]-$t[0])*0.1)) }
    $t=Drag-To $t ($c+$pace)
  }
  # 名单写进工作目录，不进输出。同一屏认两遍，偶尔有一遍认错工号：两遍一致的都算；只认出一次的，同名的里头没有更可靠的才算
  if($Roster){ $keep=@($people.Keys | Where-Object { $people[$_].n -ge 2 }); $sure=@{}; foreach($k in $keep){ $sure[$people[$k].name]=1 }
    foreach($g in @($people.Keys | Group-Object { $people[$_].name })){ if(!$sure[$g.Name]){ $keep+=@($g.Group | Sort-Object { -"$_".Length })[0] } }
    [IO.File]::WriteAllLines((Join-Path $Out 'list.tsv'),[string[]]@($keep | ForEach-Object { "$_`t$($people[$_].name)`t$($people[$_].at)`t$($people[$_].red)`t$($people[$_].rawId)" })+@($cuts.Keys | Where-Object { $q=$_; !@($people.Values | Where-Object { $_.name -eq $q }).Count } | ForEach-Object { "cut`t$_`t0`t0`t" }),(New-Object Text.UTF8Encoding($false))); $script:scanned=@{ ok=$true; scan=$true; end=$atEnd; met=$keep.Count; step='list' }; Quit 'scanned' }
  if($Scan){ $script:scanned=@{ ok=$true; scan=$true; end=$atEnd; met=$met.Count; byId=@($met.Values | Where-Object { $_ -eq 'id' }).Count; seen=@($met.Keys | ForEach-Object { [int]$_ }); red=@($dots.Keys | ForEach-Object { [int]$_ }); step='scan' }; Quit 'scanned' }
  if(!$hit){ Quit 'not-in-list' }
  Wait-Pen
  # 点之前再认一遍这一行：翻找的这会儿来了新消息，列表会重排
  $strip=foreach($k in 2.0,2.4){ $zoom=if($u -ge 2){$k/2}else{$k}; Read-Area $mainW ([int](118*$u)) ([int]($hit.y-12*$u)) $listWidth ([int](24*$u)) $false $zoom }
  $again=@($strip | Where-Object { $q=[WLDrv.Find]::Who($_.T,$Id,$Name); $q -eq 'id' -or ($q -and $hit.by -eq 'name') })
  if(!$again.Count){ Quit 'moved' }
  # 头像右上角带红＝有未读（免打扰的会话导航上不亮红，也算）：跳过。右下角的忙碌状态点不算
  if((Pix $mainW).Reds([int](100*$u),[int](130*$u),[int]($hit.y-22*$u),[int]($hit.y+12*$u)) -gt 8*$u){ Quit 'unread' }
  if($Visible -and $real.Busy(1500)){ Quit 'typing' }
  Tap $mainW @([int](180*$u),[int]($hit.y+6*$u)) -openingChat; Rest 1200
  # 4 核对右边打开的就是这个人
  $step='open'
  $there=Until 5000 { Head-Is ($hit.by -eq 'name') }
  if(!$there){ Quit $(if(Head-Why){ 'cut' }else{ 'wrong-chat' }) }
  }
  # 5 聊天记录 → 高级搜索 → 独立窗口
  $step='history'; $legacyOcr=$false
  function Confirm-Chat($frame,[int]$rightLim=0){
    $legacyOcr=$true
    if($Group){
      $title=Head-Text $frame $rightLim
      if($Name){ if(![WLDrv.Find]::Alike($title,$Name)){ Quit 'wrong-chat' } }
      elseif(!$title -or ![WLDrv.Find]::Alike($title,$accepted.title)){ Quit 'wrong-chat' }
    }elseif(!(Head-Is ($there -eq 'bare') $frame 0 0 $rightLim)){ Quit 'wrong-chat' }
  }
  $adv={ param([Drawing.Bitmap]$f=$null)
    foreach($legacyOcr in $false,$true){
      $a=@(Read-Area $mainW ([int]($mainWide-330*$u)) ([int](40*$u)) ([int](330*$u)) ([int](90*$u)) $false 0 1 $f | Where-Object { $_.T -match '高级搜索$' } | Select-Object -First 1); if($a.Count){ return $a[0] }
    }
  }
  Ensure-Visible
  $hintY=if($mainToolbar){ $mainToolbar[1] }else{ 0 }
  $drawer=@{ pixels=$null }
  $readToolbar={
    Check-Geometry $mainW
    $age=[Diagnostics.Stopwatch]::StartNew()
    $snap=[WLDrv.Win]::Shot($mainW); if(!$snap){ Quit 'window' }
    try{
      $pix=[WLDrv.Pix]::new($snap)
      $pixels=$pix.Area([int]($mainWide-330*$u),[int](40*$u),[int](330*$u),[int](90*$u))
      if(![WLDrv.Pix]::EqualArea($drawer.pixels,$pixels)){
        $advanced=& $adv $snap
        if($advanced){ return @{advanced=$advanced} }
        $drawer.pixels=$pixels
      }
      $icon=$pix.Toolbar([int](200*$u),$u,$hintY)
      $row=@{icon=$icon; frame=$snap; age=$age}
      $snap=$null
      $row
    }finally{ if($snap){ $snap.Dispose() } }
  }
  $target=Stable-Toolbar $readToolbar $u
  if(!$target){ Quit 'no-icon' }
  $go=$target.advanced
  if(!$go){
    $ic=$target.icon; $mainToolbar=$ic
    # 两次点击都要同帧重认标题和图标；高级搜索已出现时绝不补点。
    foreach($attempt in 1,2){
      $snap=$target.frame; $target.frame=$null
      try{
        if($attempt -ne 1 -or !$snap -or $target.age.ElapsedMilliseconds -ge 150 -or $mainKey -ne (Window-Key $mainW)){
          if($snap){ $snap.Dispose(); $snap=$null }
          Check-Geometry $mainW
          $snap=[WLDrv.Win]::Shot($mainW); if(!$snap){ Quit 'window' }
          $go=& $adv $snap; if($go){ break }
          $now=([WLDrv.Pix]::new($snap)).Toolbar([int](200*$u),$u,$ic[1])
          if(!(Same-Icon $ic $now $u)){ Quit 'no-icon' }
        }
        Confirm-Chat $snap
      }finally{ if($snap){ $snap.Dispose() } }
      Tap $mainW $ic
      $go=Until 3000 { & $adv }
      if($go){ break }
    }
  }
  if(!$go){ Quit 'no-advanced' }
  $snap=[WLDrv.Win]::Shot($mainW); if(!$snap){ Quit 'window' }
  try{
    $go=& $adv $snap; if(!$go){ Quit 'no-advanced' }
    Confirm-Chat $snap ([int]($mainWide-340*$u))
  }finally{ $snap.Dispose() }
  $script:asked=$true; Tap $mainW @($go.X,$go.Y)
  # 单会话的历史入口到此结束，下面两种入口共用同一个导出窗口。
  }
  $script:waitingHist=$false
  $histW=Until 9000 { $a=@(Hists); if($a.Count){ $a[0] } }
  if(!$histW){ Quit 'no-history-window' }
  $script:made.hist=$histW; Ok; if($Attended -and !$Visible){ if(![WLDrv.Win]::Edge($histW)){ Quit 'covered' $true } }else{ [WLDrv.Win]::Raise($histW) }; Rest 80
  # 6 导出弹层：标题对得上才往下走
  $step='export'
  # 字号来自主窗实测。独立窗口跨屏时只取系统 DPI 比值，同屏或未知时倍率不变。
  $export=Until 6000 {
    Check-Geometry $mainW
    $key=Window-Key $histW
    $dpi=[WLDrv.Win]::WindowDpi($histW)
    $ratioU=History-Scale $script:u $dpiMain $dpi
    $k=(Pix $histW).ExportIcon($ratioU)
    if($k -and $key -eq (Window-Key $histW)){ @{key=$key; icon=$k; dpi=$dpi; factor=$ratioU} }
  }
  if(!$export){ Quit 'no-export-icon' }
  $histKey=$export.key; $histU=$export.factor; $dpiHist=$export.dpi
  $histSize=[WLDrv.Win]::Size($histW); Tap $histW $export.icon
  $read={ param([Drawing.Bitmap]$f=$null,[double]$retryZoom=0) $legacyOcr=$true; @(Read-Area $histW ([int]($histSize[0]*0.18)) ([int]($histSize[1]*0.14)) ([int]($histSize[0]*0.82)) ([int]($histSize[1]*0.86)) $false $retryZoom 1 $f) }
  $readDlg={ @(Read-Area $histW ([int]($histSize[0]*0.23)) ([int]($histSize[1]*0.18)) ([int]($histSize[0]*0.54)) ([int]($histSize[1]*0.64))) }
  $dlgPoll=@{ n=0 }; $dialogZoom=0
  $dlg=Until 6000 { $a=if((++$dlgPoll.n % 2) -ne 0){ @(& $readDlg) }else{ @(& $read $null $(if($histU -lt 1.25 -and $dlgPoll.n % 4 -eq 0){1.5}else{0})) }; if(@($a | Where-Object { $_.T -match '导出聊天信息' }).Count -and @($a | Where-Object { $_.T -match '^TXT' }).Count){ ,$a } }
  if(!$dlg){ Quit 'no-export-dialog' }
  if($histU -lt 1.25 -and $dlgPoll.n % 4 -eq 0){ $dialogZoom=1.5 }
  $titleHit=@($dlg | Where-Object { $_.T -match '导出聊天信息' } | Select-Object -First 1); $titleY=if($titleHit.Count){ [int]$titleHit[0].Y }else{ 0 }
  $txt=@($dlg | Where-Object { $_.T -match '^TXT' } | Sort-Object X)[0]
  if($AllChats){
    Rest 250
    $frame=[WLDrv.Win]::Shot($histW); if(!$frame){ Quit 'window' }
    try{ $dot=History-Radio $frame $txt $titleHit[0] $histU }finally{ $frame.Dispose() }
    if(!$dot){ Quit 'no-export-dialog' }
    Tap $histW $dot
  }else{ Tap $histW @($txt.X,$txt.Y) }
  Rest 150
  # 7 日期：开始＝年初，结束＝今天；读回来两头都对才继续
  $step='date'
  $inv=[Globalization.CultureInfo]::InvariantCulture; $f0=$from.ToString('yyyy/MM/dd',$inv); $f1=$to.ToString('yyyy/MM/dd',$inv); $wantMon=$from.ToString('yyyy/MM/',$inv)
  $pickDates={ param($rows) $a=@($rows | Where-Object { $_.T -match '20\d{2}/\d{2}/\d{2}' -and $_.Y -gt $txt.Y }); if($a.Count){ $y=($a|Measure-Object Y -Maximum).Maximum; ,@($a | Where-Object { [math]::Abs($_.Y-$y) -lt 14*$histU } | Sort-Object X) } }
  $fullChanged={
    $hash=[WLDrv.Pix]::CropHash($sSnap,[int]($histSize[0]*0.18),[int]($histSize[1]*0.14),[int]($histSize[0]*0.82),[int]($histSize[1]*0.86))
    New-DateFrame $misses 'full' $hash $elapsed.ElapsedMilliseconds
  }
  $fields={ if(& $fullChanged){ & $pickDates (& $read $sSnap) } }
  $confirmFrame=$null
  # 日期这一条单独截出来，点完 TXT 后必须按新帧 2.0 倍确认并刷新日期行左右边界，避免沿用旧帧或整行盲减偏移点偏
  $dateBox=@{ rows=$null }
  $seenAt={ param([int]$by,[bool]$before=$false,[Drawing.Bitmap]$sSnap=$null)
    $capture=($null -eq $sSnap)
    if($capture){ $sSnap=[WLDrv.Win]::Shot($histW); if(!$sSnap){ Quit 'window' } }
    try{
      $z=''
      foreach($k in 2.0,3.0,1.5){
        $legacyOcr=$true
        $partRows=@(Read-Area $histW ([int]($histSize[0]*0.18)) ([int]($by-15*$histU)) ([int]($histSize[0]*0.62)) ([int](30*$histU)) $false $k 1 $sSnap)
        if($before){
          $picked=@($partRows | Where-Object { $_.T -match '20\d{2}/\d{2}/\d{2}' } | Sort-Object X)
          if($picked.Count){ $dateBox.rows=$picked }
        }
        $part=(($partRows | ForEach-Object { $_.T }) -join ' ') -replace '[^0-9/ ]',' '
        $z+=' '+$part
        if($z.Contains($f0) -and $z.Contains($f1)){ break }
        if($before){ $mDates=@([regex]::Matches($part,'20\d{2}/\d{2}/\d{2}') | ForEach-Object { $_.Value }); if($mDates.Count -ge 2 -and !$mDates[0].StartsWith($wantMon,[StringComparison]::Ordinal)){ break } }
      }
      $z
    } finally { if($capture){ $sSnap.Dispose() } }
  }
  $fd=& $pickDates $dlg; $z=''; $fastDate=$false
  if($fd){
    $bandY=[int]$fd[0].Y
    $initial=@([regex]::Matches((($fd | ForEach-Object { $_.T }) -join ' '),'20\d{2}/\d{2}/\d{2}') | ForEach-Object { $_.Value })
    if($initial.Count -eq 2 -and !$initial[0].StartsWith($wantMon,[StringComparison]::Ordinal)){ $z=$initial -join ' '; $fastDate=$true }
    else{
      $dateBox.rows=$null; $z=& $seenAt $bandY $true
      if($dateBox.rows){ $fd=$dateBox.rows; $bandY=[int]$fd[0].Y }
      if($z -notmatch '20\d{2}/\d{2}/\d{2}'){ $fd=$null }
    }
  }
  if(!$fd){ $fd=Until-Date 4000 $fields; if(!$fd){ Quit 'no-date' }; $bandY=[int]$fd[0].Y; $dateBox.rows=$null; $z=& $seenAt $bandY $true; if($dateBox.rows){ $fd=$dateBox.rows; $bandY=[int]$fd[0].Y } }
  if(!($z.Contains($f0) -and $z.Contains($f1))){
    $parseCal={ param($rows) $a=@($rows | ForEach-Object { $k=[WLDrv.Find]::Month($_.T); if($k -ge 0){ [pscustomobject]@{x=$_.X;y=$_.Y;m=$k} } } | Sort-Object x); if($a.Count -ge 2 -and $a[-1].m -eq $a[0].m+1 -and [math]::Abs($a[-1].y-$a[0].y) -lt 6*$histU){ @{l=$a[0].x;r=$a[-1].x;y=$a[0].y;m=$a[0].m} } }
    $cal={ if(& $fullChanged){ & $parseCal (& $read $sSnap) } }
    $calFast={ $cy0=[int]($bandY+4*$histU); $calH=[int][math]::Min(64*$histU,$histSize[1]-$cy0)
      if($calH -lt 30){ return }
      $hash=[WLDrv.Pix]::CropHash($sSnap,[int]($histSize[0]*0.18),$cy0,[int]($histSize[0]*0.82),$calH)
      if(New-DateFrame $misses 'fast' $hash $elapsed.ElapsedMilliseconds){
        & $parseCal (Read-Area $histW ([int]($histSize[0]*0.18)) $cy0 ([int]($histSize[0]*0.82)) $calH $false 0 1 $sSnap)
      }
    }
    $calPoll=@{ n=0 }; $calPts=@([WLDrv.Find]::DateTargets([WLDrv.Line[]]@($fd),$histU)); $c=$null
    if($fastDate){
      # 快路径优先：按精确左右边界点 1 次、短等 900ms；未弹出日历不死等 5 秒，立刻切稳路线重读日期条刷新坐标补点
      $sx=if($calPts.Count){ $calPts[0] }else{ $fd[0].X }
      Tap $histW @($sx,$fd[0].Y); $c=Until-Date 900 { if((++$calPoll.n % 2) -ne 0){ & $calFast }else{ & $cal } }
      if(!$c){
        $dateBox.rows=$null; $z=& $seenAt $bandY $true
        if($dateBox.rows){ $fd=$dateBox.rows; $bandY=[int]$fd[0].Y }
        elseif($z -notmatch '20\d{2}/\d{2}/\d{2}'){ $freshDate=Until-Date 2000 $fields; if($freshDate){ $fd=$freshDate; $bandY=[int]$fd[0].Y } }
        $calPts=@([WLDrv.Find]::DateTargets([WLDrv.Line[]]@($fd),$histU))
      }
    }
    if(!$c -and !($z.Contains($f0) -and $z.Contains($f1))){
      for($calTry=0;$calTry -lt 3 -and !$c;$calTry++){
        if($calTry -gt 0){
          $freshDate=Until-Date 400 $fields
          if($freshDate){ $fd=$freshDate; $bandY=[int]$fd[0].Y; $calPts=@([WLDrv.Find]::DateTargets([WLDrv.Line[]]@($fd),$histU)) }
        }
        $sx=if($calPts.Count){ $calPts[[math]::Min($calTry,$calPts.Count-1)] }else{ $fd[0].X }
        Tap $histW @($sx,$fd[0].Y); $c=Until-Date 1800 { if((++$calPoll.n % 2) -ne 0){ & $calFast }else{ & $cal } }
      }
      if(!$c){ Quit 'no-calendar' }
    }
    if($c){
    $want=$from.Year*12+$from.Month-1
    # 当月在右栏时，Day 会自动使用右栏，不需要向前翻页。
    if($AllChats -and $c.m -eq $want-2){
      # 初始选中三个月前的月初。在右栏再往后一个月时，先核对右翻后的两个月份。
      $p=[WLDrv.Find]::Prev($c.l,$c.r,$c.y,$false)
      Tap $histW @(($c.r+$c.l-$p[0]),$p[1])
      $c=Until-Date 3000 { $look=& $cal; if($look -and $look.m -eq $want-1){ $look } }
      if(!$c){ Quit 'calendar' }
    }
    if($AllChats -and $c.m -eq $want-1){ $want=$c.m }
    # 差几格就连着翻几格，翻完只读月份那一条核对；丢了点击、没翻到位的，下面再一格一格补
    $band={ param([Drawing.Bitmap]$frame=$null) $legacyOcr=$true; $a=@(Read-Area $histW ([int]($histSize[0]*0.18)) ([int]($c.y-20*$histU)) ([int]($histSize[0]*0.82)) ([int](40*$histU)) $false $(if($histU -ge 2){1.0}else{2.0}) 1 $frame | ForEach-Object { $k=[WLDrv.Find]::Month($_.T); if($k -ge 0){ [pscustomobject]@{x=$_.X;m=$k} } } | Sort-Object x); if($a.Count -ge 2 -and $a[-1].m -eq $a[0].m+1){ @{l=$c.l;r=$c.r;y=$c.y;m=$a[0].m} } }
    $monthHash={ [WLDrv.Pix]::CropHash($sSnap,[int]($histSize[0]*0.18),[int]($c.y-20*$histU),[int]($histSize[0]*0.82),[int](40*$histU)) }
    $pollBand={ if(New-DateFrame $misses 'month' (& $monthHash) $elapsed.ElapsedMilliseconds){ & $band $sSnap } }
    $hops=[WLDrv.Find]::Hops($c.m,$want)
    if($hops.Count -gt 1){ foreach($yr in $hops){ TapFast $histW ([WLDrv.Find]::Prev($c.l,$c.r,$c.y,$yr)); Rest 15 }; $n=Until-Date 2500 { $n=& $pollBand; if($n -and $n.m -eq $want){ $n } }; if(!$n){ $n=Until-Date 4000 $cal }; if(!$n){ Quit 'calendar' }; $c=$n }
    # 点一下没翻动（刚打开还没就绪）就再点；翻到的月份和预想的不一样，多半是这一眼认错了，重读一次为准
    $miss=0
    for($i=0;$i -lt 60 -and $c.m -ne $want;$i++){
      if($c.m -lt $want){ Quit 'calendar' }
      $yr=($c.m-$want) -ge 12; $was=$c.m; Tap $histW ([WLDrv.Find]::Prev($c.l,$c.r,$c.y,$yr)); $n0=Until-Date 2500 { $n=& $pollBand; if(!$n){ $n=& $cal }; if($n -and $n.m -ne $was){ $n } }
      if($n0 -and $n0.m -eq $was-$(if($yr){12}else{1})){ $c=$n0; $miss=0; continue }
      if(++$miss -gt 4){ Quit 'calendar' }
      Rest 400; $c=Until-Date 4000 $cal; if(!$c){ Quit 'calendar' }
    }
    Tap $histW ([WLDrv.Find]::Day($c.l,$c.r,$c.y,$c.m,$from)); Rest 50
    # 选完开始日，日历会跳到最近两个月等着选结束日；先读已知高度的窄条，隔轮退回整窗兜底
    $endPoll=@{ n=0 }
    $c=Until-Date 4000 { $n=if((++$endPoll.n % 2) -ne 0){ & $pollBand }else{ & $cal }; if($n -and [WLDrv.Find]::Day($n.l,$n.r,$n.y,$n.m,$to)){ $n } }; if(!$c){ Quit 'calendar-end' }
    Tap $histW ([WLDrv.Find]::Day($c.l,$c.r,$c.y,$c.m,$to)); Rest 40
    $confirmFrame=Until-Date 5000 {
      $datesHash=[WLDrv.Pix]::CropHash($sSnap,[int]($histSize[0]*0.18),[int]($bandY-15*$histU),[int]($histSize[0]*0.62),[int](30*$histU))
      if(!(New-DateFrame $misses 'dates' "$datesHash/$(& $monthHash)" $elapsed.ElapsedMilliseconds)){ return }
      $z=& $seenAt $bandY $false $sSnap
      if($z.Contains($f0) -and $z.Contains($f1) -and !(& $band $sSnap)){ $true }
    } -keep
    if(!$confirmFrame){ Quit 'date-mismatch' }
    }
  }
  # 8 确认：弹层右下角唯一的蓝底按钮就是「导出」（旁边的「取消」是灰底）。按钮上的白字常认不出，改为点之前在同一帧再核对一次弹层标题
  $step='confirm'
  $findButton={ param([Drawing.Bitmap]$cSnap)
    $ownButtonFrame=(!$cSnap)
    if($ownButtonFrame){ $cSnap=[WLDrv.Win]::Shot($histW); if(!$cSnap){ Quit 'window' } }
    try{
      # 按弹层标题和日期坐标定框，保证黄区和窄历史窗都完整包住右下蓝按钮且避开背景工具条。
      $cbox=Confirm-Box $histSize[0] $histSize[1] $fd[0].Y $titleY $histU
      $q=([WLDrv.Pix]::new($cSnap)).Blue($cbox[0],$cbox[1],$cbox[2],$cbox[3],$histU)
      if($q){
        $okTitle=$false
        if($titleY -gt 0){ $okTitle=@(Read-Area $histW ([int]($histSize[0]*0.18)) ([int][math]::Max(0,$titleY-26*$histU)) ([int]($histSize[0]*0.64)) ([int](52*$histU)) $false 0 1 $cSnap | Where-Object { $_.T -match '导出聊天信息' }).Count -gt 0 }
        if(!$okTitle){ $okTitle=@(& $read $cSnap $dialogZoom | Where-Object { $_.T -match '导出聊天信息' }).Count -gt 0 }
        if($okTitle -and $AllChats){
          if(!(History-Radio $cSnap $txt $titleHit[0] $histU -Selected)){ Quit 'no-export-dialog' }
          $readBack=& $seenAt $bandY $false $cSnap
          if(!$readBack.Contains($f0) -or !$readBack.Contains($f1)){ Quit 'date-mismatch' }
        }
        if($okTitle){ ,@([int](($q[0]+$q[2])/2),[int](($q[1]+$q[3])/2)) }
      }
    } finally { if($ownButtonFrame){ $cSnap.Dispose() } }
  }
  $btn=$null
  if($confirmFrame){
    try{ Ok; Check-Geometry $histW; $btn=& $findButton $confirmFrame }
    finally{ $confirmFrame.Dispose(); $confirmFrame=$null }
  }
  if(!$btn){ $btn=Until 5000 $findButton }
  if(!$btn){ Quit 'no-confirm' }
  Reset-Pids; $beforeDialogs=@(Natives)
  $dialogOwner=[WLDrv.Win]::Owner($histW)
  $existing=$null
  try{ $existing=@(Folder-Windows | ForEach-Object { $_.hwnd }) }catch{}
  $dlgWatch=[Diagnostics.Stopwatch]::StartNew()
  Tap $histW $btn
  # 9 新出现的系统文件夹框必须属于历史窗进程，识别不依赖系统语言。
  $step='folder'
  $pick=Until 12000 { Folder-Dialog $beforeDialogs $dialogOwner }
  if(!$pick){ Quit 'no-folder-dialog' }
  $script:facts.dlgOpen=$dlgWatch.ElapsedMilliseconds
  $pickW=$pick.h; $e=$pick.edit; $k=$pick.yes
  $script:made.dlg=$pickW; if($Attended -and !$Visible){ Ok; [WLDrv.Win]::ToBack($pickW) }
  Ok; [WLDrv.Win]::SetText($e,$Out); Rest 50; if([WLDrv.Win]::Text($e) -ne $Out){ Quit 'folder-text' }
  $check=Folder-Dialog $beforeDialogs $dialogOwner
  if($check.h -ne $pickW -or $check.edit -ne $e -or $check.yes -ne $k){ Quit 'folder-controls' }
  Ok; $dlgWatch.Restart(); [WLDrv.Win]::Push($k); $script:submitted=$true
  if(!(Until 8000 { if($pickW -notin [WLDrv.Win]::NativeDialogs($dialogOwner)){ $true } })){ Quit 'folder-open' }
  $script:made.dlg=[IntPtr]::Zero; $script:gone=$true
  $script:facts.dlgClose=$dlgWatch.ElapsedMilliseconds
  # 10 文件夹弹出后仍需独占打开并复核大小，没弹出则至少静止 4.5 秒。
  $step='file'; $root=[WLDrv.Win]::Long($Out)
  $w=@{size=[long]-1;high=0;progress=0;clock=[Diagnostics.Stopwatch]::StartNew();same=[Diagnostics.Stopwatch]::StartNew()}
  while($true){
    Ok
    $inTime=if($AllChats){ History-Budget $w.clock.ElapsedMilliseconds $w.progress }else{ File-Budget $w.clock.ElapsedMilliseconds $w.progress }
    if(!$inTime){ Quit 'no-file' }
    if($AllChats){ $ready=History-Written $w $Out { Popped { Folder-Windows } $root } }
    else{ $ready=Written $w $Out { if(![WLDrv.Win]::HasExplorer()){ return $false }; Popped { Folder-Windows } $root } }
    if($null -ne $w.changed){ $script:facts.txtStopMs=$w.changed }
    if($null -ne $w.first){ $script:facts.txtFirst=$w.first }
    if($ready){ $script:facts.txtReady=$w.clock.ElapsedMilliseconds-$w.first; break }
    if($AllChats){ Rest 800 }else{ Rest 100 }
  }
  $script:doneInput=$real.LastInput()
  $result=@{ ok=$true; dateOk=$true; by=$hit.by; verified=(!$Group -and (($Link -and $there -in 'id','id+','alt') -or (!$Link -and $hit.by -eq 'id' -and $there -in 'id','id+'))); step='done'; scale=[math]::Round($script:u,4); warmKey=$mainKey }
}catch{
  $h=$_.Exception; if($h -isnot [Halt]){ $h=$h.GetBaseException() }
  if($script:scanned){ $result=$script:scanned }
  elseif($h -is [Halt]){ $result=@{ ok=$false; stop=$h.Yield; user=($h.Reason -in 'busy','user','popped'); reason=$h.Reason; step=$step } }
  elseif($h.Message -eq 'post-failed'){ $result=@{ok=$false;stop=$true;reason='post-failed';step=$step} }
  else{ $result=@{ ok=$false; stop=$false; reason='error'; detail=$h.GetType().Name; line=$_.InvocationInfo.ScriptLineNumber; step=$step } }
  if($result.reason -eq 'no-scrollbar'){ $result.incomplete=$true }
  $covTarget=$(if($script:made.hist -ne [IntPtr]::Zero -and [WLDrv.Win]::Alive($script:made.hist)){ $script:made.hist }else{ $mainW })
  if(!$result.ok -and $Visible -and $covTarget -and [WLDrv.Win]::Alive($covTarget) -and [WLDrv.Win]::Hidden($covTarget)){
    $result.covered=1
    if($result.reason -ne 'typing'){ $result.stop=$true }
  }
}finally{
  try{
  # 刚点完、窗口还没冒出来就停下的：等它出来再收，不然下次一直报「有别的弹窗」
  if($step -eq 'folder' -and $script:made.dlg -eq [IntPtr]::Zero -and !$script:gone){
    for($i=0;$i -lt 12;$i++){
      $lateDialog=Folder-Dialog $beforeDialogs $dialogOwner
      if($lateDialog){ $script:made.dlg=$lateDialog.h; break }
      Start-Sleep -Milliseconds 250
    }
  }
  if($step -eq 'history' -and $script:made.hist -eq [IntPtr]::Zero -and $script:asked){ for($i=0;$i -lt 12 -and $script:made.hist -eq [IntPtr]::Zero;$i++){ $n=@(Hists); if($n.Count){ $script:made.hist=$n[0] }else{ Start-Sleep -Milliseconds 250 } } }
  # 只关闭自己打开的窗口，接管后不再投递任何点击。
  if($script:made.dlg -ne [IntPtr]::Zero){
    $closing=Folder-Dialog $beforeDialogs $dialogOwner
    if($closing.h -eq $script:made.dlg){ [WLDrv.Win]::Close($script:made.dlg); Start-Sleep -Milliseconds 400 }
  }
  if($script:made.hist -ne [IntPtr]::Zero){ [WLDrv.Win]::Close($script:made.hist) }
  if($script:submitted){
    $expWatch=[Diagnostics.Stopwatch]::StartNew()
    $script:folder=Shut-Folders { Folder-Windows } $Out 40 $existing
    $script:facts.expClose=$expWatch.ElapsedMilliseconds
  }
  $front=(New-Object WLDrv.RealSys).Front() # 人正切到 WeLink：只放回原位，不往底下压
  if($script:made.moved){ [WLDrv.Win]::Home($script:made.moved.h,$script:made.moved.at,!$front) }
  # 原来是最小化的就最小化回去；人已经切到 WeLink 就不动它
  if($script:made.fold -ne [IntPtr]::Zero -and !$front){ if($script:made.normal){ [WLDrv.Win]::Fold($script:made.fold,$script:made.normal) }else{ [WLDrv.Win]::Unfold($script:made.fold,$false) } }
  elseif($script:made.normal){ [WLDrv.Win]::Home($script:made.fold,$script:made.normal,$false) }
  }finally{ Release-Shell; Reset-Pids }
}
$result.env=Environment-Info $mainW $mainWide $mainTall $dpiMain $dpiHist $rxU $mainToolbar $result.covered
if($null -ne $script:frozen){ $result.frozen=$script:frozen }
if($script:folder){ $result.folder=$script:folder }
$script:facts.shellN=$script:shellN; $result.shellCalls=$script:shellN
$script:facts.okN=$script:okN; $script:facts.ocrN=$script:ocrN; $script:facts.lockMs=$real.LockTime.ElapsedMilliseconds
foreach($metric in 'okN','lockMs','ocrN','txtStopMs'){
  if($script:facts.ContainsKey($metric)){ $result[$metric]=$script:facts[$metric] }
}
foreach($timeKey in 'dlgOpen','dlgClose','txtFirst','txtReady','expClose'){
  if($script:facts.ContainsKey($timeKey)){ $result[$timeKey+'Ms']=$script:facts[$timeKey] }
}
if($script:pages){ $result.pages=$script:pages; $result.lines=$script:lines }
# 每步从第几毫秒开始、锁没锁屏、链接起的进程退没退：排查用，不含人名和内容
$result.trace=("$($script:marks)end=$([int]$script:clock.ElapsedMilliseconds) "+(($script:facts.Keys | Sort-Object | ForEach-Object { "$_=$($script:facts[$_])" }) -join ' ')).Trim()
if($real -and $real.Popped){ $result.trace+=" popped=$($real.Popped)" }
if($Visible -and $result.ok -and $gate.SelfPopped -and $front){ $result.selfFront=$true; $result.endInput=$script:doneInput }
if($env:WLDRV_PERF){ $script:marks+="end=$([int]$script:clock.ElapsedMilliseconds) self=$([int]((Get-Process -Id $PID).TotalProcessorTime.TotalMilliseconds-$cpuStart)) welink=$([int]((Wl-Cpu)-$script:wl0)) ok=$([int][bool]$result.ok) scan=$([int][bool]$result.scan) folder=$($result.folder)"; try{ [IO.File]::AppendAllText($env:WLDRV_PERF,$script:marks+"`n") }catch{} } # 只有步骤名和毫秒数，排查时才写
$script:reuse=$result.ok -and !$result.stop -and !$result.user
[Console]::Out.WriteLine('WLDRV=' + ($result | ConvertTo-Json -Compress))
}

if($Probe){ Invoke-Probe; return }
if($Worker){
  [Console]::Out.WriteLine('WLREADY')
  while($null -ne ($packet=[Console]::ReadLine())){
    if($packet -eq 'quit'){ break }
    $script:reuse=$false
    try{
      $jobArgs=@{}
      foreach($field in ($packet | ConvertFrom-Json).PSObject.Properties){ $jobArgs[$field.Name]=$field.Value }
      if(!$jobArgs.Out -or !(Test-Path -LiteralPath $jobArgs.Out -PathType Container)){ throw 'args' }
      if(Test-Path -LiteralPath (Join-Path $jobArgs.Out 'stop')){ throw 'aborted' }
      Invoke-Export @jobArgs
    }catch{ [Console]::Out.WriteLine('WLDRV={"ok":false,"stop":true,"reason":"worker"}'); break }
    if(!$script:reuse){ break }
    $packet=$jobArgs=$field=$null
  }
}elseif($SelfTest){ Invoke-SelfTest }
else{
  $callArgs=@{}; foreach($key in $PSBoundParameters.Keys){ if($key -notin 'SelfTest','Worker','Id','Name'){ $callArgs[$key]=$PSBoundParameters[$key] } }
  Invoke-Export @callArgs -Name $Name -Id $Id -Alt $Alt
}
