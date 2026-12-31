'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const driver = path.resolve(__dirname, '../core/company-assistant/welink-export-driver.ps1');
const ps = fs.readFileSync(driver, 'utf8').replace(/\r\n/g, '\n');
const run = (args, opt) => execFileSync('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', ...args
], { windowsHide: true, timeout: 90000, encoding: 'utf8', ...opt });
const check = (name, f) => test(name, { skip: process.platform !== 'win32' }, f);
let cases;
function results() {
  if (cases) return cases;
  // 只加载定义。用伪时钟、合成位图和假窗口执行生产判定，不调用桌面或模型。
  const input = String.raw`
$ErrorActionPreference='Stop'
$x=[IO.File]::ReadAllText($env:TEST_DRIVER)
. ([scriptblock]::Create($x.Substring($x.IndexOf('Add-Type -AssemblyName System.Drawing'),$x.LastIndexOf('if($Probe){ Invoke-Probe; return }')-$x.IndexOf('Add-Type -AssemblyName System.Drawing'))))
function Ok(){}
function Rest($ms){}
$r=@{}
$r.wrong=[bool](Group-Opened '此前' '完全不同' '指定群组' 4000)
$r.unknown=Group-Opened '此前' '完全不同' '' 4000
$r.hint=[WLDrv.Find]::Hint('示例0012456','z00124456','示例')
$r.early=Stable-File 4499 { $false }
$r.ready=Stable-File 4500 { $false }
$b=[Drawing.Bitmap]::new(400,100); $g=[Drawing.Graphics]::FromImage($b)
try{
  $g.FillRectangle([Drawing.Brushes]::Blue,60,20,80,28)
  $g.FillRectangle([Drawing.Brushes]::Blue,230,20,64,28)
  $r.double=[bool]([WLDrv.Pix]::new($b).Blue(0,400,0,100,1))
}finally{ $g.Dispose(); $b.Dispose() }
# HWND 已经存在时，就算当前仅枚举到导出标签也不能关闭。
$f=@{calls=0}
$r.folder=Shut-Folders { [pscustomobject]@{hwnd='9';path='C:\tmp\fake';quit={$f.calls++}} } 'C:\tmp\fake' 1 @('9')
$r.closed=$f.calls
if(Get-Command Reset-Pids -ErrorAction SilentlyContinue){
  $r.pids=& {
    $procs=@{n=0}
    function Get-Process(){
      $procs.n++
      $procs.item=[pscustomobject]@{Id=$procs.n;HasExited=$false;SessionId=[WLDrv.RealSys]::MY_SID}
      $procs.item | Add-Member -MemberType ScriptMethod -Name Dispose -Value {}
      $procs.item
    }
    Reset-Pids
    Pids; Pids
    $procs.item.HasExited=$true; Pids
    $script:pidWatch=@{ElapsedMilliseconds=1500}; Pids
    Reset-Pids; Pids; Reset-Pids
  }
}
if(Get-Command Release-Shell -ErrorAction SilentlyContinue){
  $r.shell=& {
    $script:fakeShell=@{created=0;reads=0}
    function New-Object($ComObject){
      if($ComObject -ne 'Shell.Application'){ throw 'unexpected type' }
      $script:fakeShell.created++
      $obj=[pscustomobject]@{}
      $obj | Add-Member -MemberType ScriptMethod -Name Windows -Value {
        $script:fakeShell.reads++
        if($script:fakeShell.reads -eq 3){ throw 'disconnected' }
        [pscustomobject]@{HWND=$script:fakeShell.reads}
      }
      $obj
    }
    $script:shellCom=$null
    (Folder-Windows).hwnd; (Folder-Windows).hwnd; (Folder-Windows).hwnd
    Release-Shell; (Folder-Windows).hwnd; Release-Shell
    $script:fakeShell.created
  }
}
$r.dpi=@(foreach($pair in @('1.5,1','1,1.5','2.5,1.25','1.5,2.5','1.25,1.75','1.5,1.5','1.25,0','0,2')){
  $m,$h=$pair.Split(','); $script:u=1.5
  $histU=if(Get-Command History-Scale -ErrorAction SilentlyContinue){ History-Scale $script:u ([int](96*[double]$m)) ([int](96*[double]$h)) }else{ $script:u }
  "$histU/$script:u"
})
if(Get-Command Wait-Pen -ErrorAction SilentlyContinue){
  $Visible=$true; $c=@{ms=0;opens=0}
  try{ Wait-Pen { $true } { $c.ms } { $c.ms+=100 }; $c.opens++ }catch{ $r.reason=$_.Exception.Reason }
  $r.open=$c.opens; $r.ms=$c.ms
}
if(Get-Command Resolve-Cover -ErrorAction SilentlyContinue){
  $r.cover=@(foreach($p in '4,5','4,8','8','0'){
    $state=@{n=0}; $ids=$p.Split(',')
    try{ Resolve-Cover { if(!$state.n){$ids} } @('4','5') { $state.n++ }; "ok-$($state.n)" }
    catch{ "$($_.Exception.Reason)-$($state.n)" }
  })
}
if(Get-Command Stable-Toolbar -ErrorAction SilentlyContinue){
  $count=@{n=0}
  $q=Stable-Toolbar { $count.n++; if($count.n -gt 2){ @{icon=@(500,400)} } } 1.5
  $r.frames="$($count.n)/$($q.icon[0])"
}
if(Get-Command Ocr-Language -ErrorAction SilentlyContinue){
  $r.lang=(Ocr-Language @([pscustomobject]@{LanguageTag='zh-Hant'},[pscustomobject]@{LanguageTag='zh-Hans-CN'})).LanguageTag
  function Read-Area(){ [WLDrv.Line]::new('Messages',32,126) }
  $script:english=$false; $null=Nav-Find 0 1000 750; $r.en=$script:english
}
if(Get-Command File-Budget -ErrorAction SilentlyContinue){
  $r.budget=@((File-Budget 61000 59000),(File-Budget 119000 59000),(File-Budget 299999 299990),(File-Budget 300000 299990))
}
if(Get-Command Select-FolderDialog -ErrorAction SilentlyContinue){
  $one=@{h=8;owner=27;edit=2;yes=3;no=4}
  $r.dialog=@(foreach($label in '选择文件夹','Select Folder','選擇資料夾','提示'){
    $one.title=$label; $one.edit=[int]($label -ne '提示')
    [bool](Select-FolderDialog @($one) @(2) 27)
  })
  $one.edit=2
  $r.reject=@([bool](Select-FolderDialog @($one) @(8) 27),[bool](Select-FolderDialog @($one) @() 22),[bool](Select-FolderDialog @($one,$one) @() 27))
}
# 体检走真实入口，替换全部 Win32 访问。假桌面只提供读操作，出现抬窗或点击就会失败。
class FakeDesktop {
  static [string] $calls=''
  static [void] Hover($h,$x,$y){ [FakeDesktop]::calls+='hover-' }
  static [void] Down($h,$x,$y){ [FakeDesktop]::calls+='down'; throw 'post-failed' }
  static [void] Up($h,$x,$y){ [FakeDesktop]::calls+='up' }
  static [void] CancelMode($h){ [FakeDesktop]::calls+='cancel' }
  static [int[]] Size($h){ return @(1875,1080) }
  static [bool] IsIconic($h){ return $false }
  static [int] WindowDpi($h){ return 120 }
  static [bool] IsCovered($h){ return $false }
  static [int] Owner($h){ return 0 }
  static [object] Shot($h){
    $image=New-Object Drawing.Bitmap 1875,1080
    $draw=[Drawing.Graphics]::FromImage($image)
    $draw.Clear([Drawing.Color]::White)
    $draw.FillRectangle([Drawing.Brushes]::LightGray,456,0,1,1080)
    foreach($i in 335,367,399,431,463,1224){
      $draw.FillRectangle([Drawing.Brushes]::Black,[int]($i*1.5-10),870,20,20)
    }
    $draw.Dispose()
    return $image
  }
}
function Init-Ocr(){ $script:ocrLang='zh-Hans' }
function Main-Window(){ @{h=[IntPtr]17;w=1875;t=1080} }
function Nav-Find(){ @{T='示例00987456';X=48;Y=197} }
function Get-Process(){ throw 'no process access' }
function Rest($ms){}
function Ensure-Visible(){}
function Check-Geometry($h){}
function Window-Key($h){ '17:1875:1080:120' }
function Tap($h,$point){ $flow.clicks++ }
function Head-Text($frame=$null,$rightLim=0){ if($flow.drawer -and (!$rightLim -or $rightLim -gt $flow.drawerAt)){ return "$($flow.title)|查找聊天记录" }; $flow.title }
function Head-Is($loose,$frame){ if($flow.title -eq '目标'){ 'id+' } }
function Read-Area(){ if($flow.clicks -gt 0){ $flow.drawer=$true; [WLDrv.Line]::new('高级搜索',1600,95) } }
$probeStart=$x.IndexOf('function Invoke-Probe()')
$probeEnd=$x.IndexOf('function Invoke-Export {')
$probeBody=$x.Substring($probeStart,$probeEnd-$probeStart).Replace('[WLDrv.Win]','[FakeDesktop]').Replace('::Hidden(','::IsCovered(')
. ([scriptblock]::Create($probeBody))
$Probe=$true
$r.probe=& ([scriptblock]::Create($x.Substring($x.LastIndexOf('if($Probe){ Invoke-Probe; return }'))))
$start=$x.IndexOf("  # 5 聊天记录")
$end=$x.IndexOf('  # 单会话的历史入口到此结束',$start)
if($start -lt 0 -or $end -le $start){throw 'history section missing'}
$mock=$x.Substring($start,$end-$start).Replace('[WLDrv.Win]','[FakeDesktop]')
$mainW=[IntPtr]17; $mainKey=Window-Key $mainW; $mainWide=1875; $RX=456; $u=1.5; $there='id+'
$r.history=@(foreach($Group in $true,$false){
  foreach($text in '目标','他人'){
    $Name='目标'; $accepted=@{title='目标'}; $flow=@{title=$text;clicks=0;drawer=$false;drawerAt=1380}
    try{ & ([scriptblock]::Create($mock)); "ok-$($flow.clicks)" }catch{ "$($_.Exception.Reason)-$($flow.clicks)" }
  }
})
# A1 回归：只输群号（空群名）打开右栏后，标题截取区必须避开右侧栏头，不因右栏文字误判 wrong-chat
$Group=$true; $Name=''; $accepted=@{title='研发协作群'}; $flow=@{title='研发协作群';clicks=0;drawer=$false;drawerAt=1380}
try{ & ([scriptblock]::Create($mock)); $r.groupDrawer="ok-$($flow.clicks)" }catch{ $r.groupDrawer="$($_.Exception.Reason)-$($flow.clicks)" }
# 抽屉展开后切到别人，第二次点击必须被拦住，窄标题区也不例外。
$Group=$false; $Name='目标'; $RX=1300; $flow=@{title='目标';clicks=0}
function Tap($h,$point){ $flow.clicks++; $flow.title='他人' }
try{ & ([scriptblock]::Create($mock)); $r.switched='miss' }catch{ $r.switched="$($_.Exception.Reason)-$($flow.clicks)" }
# B1 回归：黄区真机历史窗 1216x1104 (u=1.5)，实测导出确认蓝按钮位于 x=864..959, y=746..787
$hb=[Drawing.Bitmap]::new(1216,1104); $hg=[Drawing.Graphics]::FromImage($hb)
try{
  $hg.Clear([Drawing.Color]::White)
  $hg.FillRectangle([Drawing.Brushes]::Blue,864,746,95,41)
  $hp=[WLDrv.Pix]::new($hb)
  $cbox=if(Get-Command Confirm-Box -ErrorAction SilentlyContinue){ Confirm-Box 1216 1104 506 280 1.5 }else{ @([int](1216*0.23),[int](1216*0.77),[int](506+16*1.5),[int]([math]::Min(1104*0.86,506+190*1.5))) }
  $hq=$hp.Blue($cbox[0],$cbox[1],$cbox[2],$cbox[3],1.5)
  $r.confirmBox=$(if($hq){ "$($hq[0]),$($hq[1]),$($hq[2]),$($hq[3])" }else{ 'miss' })
}finally{ $hg.Dispose(); $hb.Dispose() }
if(Get-Command Until-Date -ErrorAction SilentlyContinue){
  $failed=@{}
  $r.duplicates=@((New-DateFrame $failed 'month' 5 0),(New-DateFrame $failed 'month' 5 499),
    (New-DateFrame $failed 'full' 5 499),(New-DateFrame $failed 'month' 5 500),
    (New-DateFrame $failed 'month' 6 501),(New-DateFrame @{} 'month' 6 502))
  # 复用真实日期、确认两段。模拟 11/12 月翻到 1/2 月再跳回，日期、按钮、标题必须在同一张图。
  class FakeCalendar {
    static [int] $shots=0
    static [object] Shot($h){
      [FakeCalendar]::shots++
      $image=[Drawing.Bitmap]::new(1216,1104)
      $paint=[Drawing.Graphics]::FromImage($image)
      $paint.Clear([Drawing.Color]::White)
      $paint.FillRectangle([Drawing.Brushes]::Blue,864,746,95,41)
      $paint.Dispose()
      return $image
    }
  }
  $us=$x.IndexOf('function Until-Date(')
  $ue=$x.IndexOf('function Written(',$us)
  . ([scriptblock]::Create($x.Substring($us,$ue-$us).Replace('[WLDrv.Win]','[FakeCalendar]')))
  $ds=$x.IndexOf("  # 7 日期")
  $de=$x.IndexOf('  Reset-Pids; $beforeDialogs',$ds)
  $dateScript=[scriptblock]::Create($x.Substring($ds,$de-$ds).Replace('[WLDrv.Win]','[FakeCalendar]'))
  $from=[datetime]::new(2026,1,1); $to=[datetime]::new(2026,12,29)
  $histW=[IntPtr]19; $histU=1.5; $histSize=@(1216,1104); $titleY=280
  $txt=@{Y=350}; $dlg=@([WLDrv.Line]::new('2026/11/01',380,506),[WLDrv.Line]::new('2026/12/29',700,506))
  $dateCase=@{clicks=0;dateImage=$null;same=$false}
  function Tap($h,$point){ $dateCase.clicks++ }
  function TapFast($h,$point){ $dateCase.clicks++ }
  function Read-Area($h,$left,$top,$width,$height,$invert,$zoom,$fat,$img){
    if(!$img){ throw 'missing frame' }
    if($dateCase.clicks -in 1,12){ [WLDrv.Line]::new('2026年11月',380,555); [WLDrv.Line]::new('2026年12月',799,555) }
    elseif($dateCase.clicks -eq 11){ [WLDrv.Line]::new('2026年1月',380,555); [WLDrv.Line]::new('2026年2月',799,555) }
    elseif($height -eq 45){ $dateCase.dateImage=$img; [WLDrv.Line]::new('2026/01/01 2026/12/29',550,506) }
    elseif($height -eq 78){ $dateCase.same=[object]::ReferenceEquals($img,$dateCase.dateImage); [WLDrv.Line]::new('导出聊天信息',480,280) }
  }
  . $dateScript
  $r.dateCase=@($dateCase.clicks,[FakeCalendar]::shots,$dateCase.same,($btn -join ','))
}
# A3 回归：15人左右长滑块（占80%高度）紧邻 338u 分割线时，ListEdge 不得误认滑块左/右边缘
$tb=[Drawing.Bitmap]::new([int](1250*1.5),[int](720*1.5)); $tg=[Drawing.Graphics]::FromImage($tb)
try{
  $tg.Clear([Drawing.Color]::White)
  $tg.FillRectangle([Drawing.Brushes]::LightGray,[int](331*1.5),[int](65*1.5),[int](6*1.5),[int](580*1.5))
  $tg.FillRectangle([Drawing.Brushes]::Gainsboro,[int](338*1.5),0,1,$tb.Height)
  $r.tallThumbEdge=([WLDrv.Pix]::new($tb)).ListEdge(1.5,$null)
}finally{ $tg.Dispose(); $tb.Dispose() }
# 使用真实 Tap 和几何检查。过期坐标不发消息，按下投递失败后不再发抬起。
$geom=$x.Substring($x.IndexOf('function Window-Key('),$x.IndexOf('function Same-Icon(')-$x.IndexOf('function Window-Key('))
$tapBody=$x.Substring($x.IndexOf('function Tap('),$x.IndexOf('function TapFast(')-$x.IndexOf('function Tap('))
. ([scriptblock]::Create(($geom+$tapBody).Replace('[WLDrv.Win]','[FakeDesktop]')))
$r.tap=@(foreach($mainKey in '19:1875:1080:120','17:1874:1080:120','17:1875:1080:144','17:1875:1080:120'){
  [FakeDesktop]::calls=''
  try{ Tap $mainW @(30,40) }catch{ "$([FakeDesktop]::calls)/$($_.Exception.GetBaseException().Message)" }
})
$r.formats=@(foreach($row in 0..3){
  $modal=[Drawing.Bitmap]::new(1214,920)
  $ink=[Drawing.Graphics]::FromImage($modal)
  try{
    $ink.Clear([Drawing.Color]::White)
    foreach($i in 0..3){
      $y=350+72*$i
      $ink.DrawEllipse([Drawing.Pens]::Gray,327,($y-10),21,21)
      if($i -eq $row){ $ink.FillEllipse([Drawing.Brushes]::DodgerBlue,329,($y-8),17,17) }
      $ink.FillRectangle([Drawing.Brushes]::DodgerBlue,367,($y-13),27,27)
    }
    $line=[WLDrv.Line]::new('TXT',618,350,411,825)
    # 标题的 OCR 中心点是 327，格式文字的左缘是 411。两者必须独立落在对应的圆点附近。
    $title=[WLDrv.Line]::new('导出聊天信息',327,186,252,402)
    $point=History-Radio $modal $line $title 1.5
    $selected=History-Radio $modal $line $title 1.5 -Selected
    "$($point -join ',')/$selected"
  }finally{ $ink.Dispose(); $modal.Dispose() }
})
$r.historyBudget=@((History-Budget 450000 420000),(History-Budget 550000 310000),(History-Budget 1800000 1799999))
$r | ConvertTo-Json -Depth 5 -Compress
`;
  const text = run(['-Command', 'Add-Type -AssemblyName System.Drawing; [Console]::InputEncoding=[Text.Encoding]::UTF8; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); & ([scriptblock]::Create([Console]::In.ReadToEnd()))'],
    { input, env: { ...process.env, TEST_DRIVER: driver, WLDRV_TEST_OPEN: '' } });
  return cases = JSON.parse(text.trim());
}
check('持续打字满15秒不打开，链接与列表共用停笔检查', () => {
  const r = results();
  assert.deepEqual([r.ms, r.reason, r.open], [15000, 'typing', 0]);
  assert.match(ps, /Wait-Pen\b[^\n]*\n\s*\$gate.Opening/);
  assert.ok(/\n  Wait-Pen\n[\s\S]*?\$again\.Count[\s\S]*?\.Reds\([\s\S]*?\$real\.Busy\(1500\)[\s\S]*?Tap \$mainW @\(\[int\]\(180.*-openingChat/.test(ps));
});
check('投递失败立即退出，后续按键不再投递', () => {
  assert.deepEqual(results().tap, ['/window-changed','/window-changed','/window-changed','hover-down/post-failed']);
  assert.ok(/if\s*\(!PostMessageW\(/.test(ps));
  for (const method of ['Hover', 'Down', 'MoveHeld', 'Up', 'Push']) assert.ok(ps.includes('void ' + method + '(') && ps.split('void ' + method + '(')[1].split('\n')[0].includes('CheckedPost('));
});
check('已知群名不可仅凭标题变化放行，点击前再次确认', () => {
  assert.equal(results().wrong, false); assert.equal(results().unknown, 'new');
  assert.ok(/Confirm-Chat[\s\S]*?Tap \$mainW \$ic/.test(ps));
});
check('只有本应用遮挡才抬窗一次，第三方、混合、未知均暂停且保留原错', () => {
  assert.deepEqual(results().cover, ['ok-1','covered-0','covered-0','covered-0']);
  assert.ok(ps.includes('$result.covered=1') && !ps.includes("user=$false; reason='covered'"));
});
check('历史窗独立缩放，主窗字号与系统缩放可不同', () => {
  assert.deepEqual(results().dpi, ['1/1.5','2.25/1.5','0.75/1.5','2.5/1.5','2.1/1.5','1.5/1.5','1.5/1.5','1.5/1.5']);
  assert.ok(ps.includes('scale=[math]::Round($script:u,4)'));
});
check('前两帧空，连续两帧位置一致才点，两个蓝按钮拒绝', () => {
  assert.equal(results().double, false); assert.equal(results().frames, '4/500');
});
check('匿名诊断、简中优先、英文导航、超大文件有进展才延长等待', () => {
  const r = results();
  assert.doesNotMatch(r.hint, /lost\d|twin\d|\dto\d|示例|1244/);
  assert.deepEqual([r.lang,r.en,r.early,r.ready], ['zh-Hans-CN',true,false,true]);
  assert.deepEqual(r.budget, [true,false,true,false]);
});
check('文件夹控件结构、归属和唯一性，原窗口零关闭', () => {
  const r = results();
  assert.deepEqual(r.pids, [1,1,2,3,4]);
  assert.deepEqual(r.shell, ['1','2','4','5',3]);
  assert.deepEqual([r.closed,r.folder], [0,'mixed']);
  assert.deepEqual(r.dialog, [true,true,true,false]); assert.deepEqual(r.reject, [false,false,false]);
});
check('只读体检不触发任何窗口操作，诊断不包含 OCR 原文，主窗 125% 系统与 150% 字号共存', () => {
  const { probe } = results();
  assert.doesNotMatch(probe,/示例|987|[A-Z]:\\/);
  const out = JSON.parse(probe.slice(6));
  assert.equal(out.ok,true); assert.equal(out.env.dpiMain,120); assert.equal(out.env.u,1.5);
  assert.equal(out.env.toolbarN,5); assert.ok(Math.abs(out.env.rxU - 304) <= 2);
  assert.ok(!/::(?:Raise|Open|Push|SetText|Hover|Down|MoveHeld|Up|Unfold|Edge|ToBack)\(|\bTap\b/.test(ps.split('function Invoke-Probe(){')[1].split('function Invoke-Export {')[0]));
});
check('整批只在 TXT 圆点选中时确认，其余三个图标同为蓝色也不能导出', () => {
  assert.deepEqual(results().historyBudget, [true,false,false]);
  assert.deepEqual(results().formats, ['338,350/True','338,350/False','338,350/False','338,350/False']);
});
check('正常私聊和群聊各点历史与高级搜索一次，点前切错标题均零点击', () => {
  assert.deepEqual(results().history,['ok-2','wrong-chat-0','ok-2','wrong-chat-0']);
  assert.equal(results().switched, 'wrong-chat-1');
});
check('失败帧按区域去重，翻月或满 500ms 重识别，日期和蓝按钮共用读回帧', () => {
  assert.deepEqual(results().duplicates, [true,false,true,true,true,true]);
  assert.deepEqual(results().dateCase, [13,4,true,'911,766']);
});
check('跨缩放、列宽和侧栏位图矩阵零误点', () => {
  const s = run(['-File',driver,'-SelfTest'], {env:{...process.env, WLDRV_TEST_OPEN:'', WLDRV_TEST_LAYOUT:'1'}});
  const r = JSON.parse(/^WLTEST=(.+)$/m.exec(s)[1]).layout;
  assert.equal(r?.total,288); assert.equal(r.wrong,0); assert.equal(r.baselines,2);
  assert.equal(r.badLeft,0); assert.equal(r.badThumb,0);
});
check('六种列宽，满屏无滑块拒绝虚报完整', () => {
  const s = run(['-File',path.join(__dirname,'fixtures/welink-export-list-sim.ps1'),'-Driver',driver,'-Matrix']);
  assert.match(s,/SIM=widths6 full:no-scrollbar short:ok/);
});
check('复审回归：空群名避开右栏、黄区确认蓝按钮完整命中、长滑块不误认分割线、用户发起Raise与链接无分割线兜底', () => {
  const r = results();
  assert.equal(r.groupDrawer, 'ok-2');
  assert.equal(r.confirmBox, '864,746,958,786');
  assert.ok(Math.abs(r.tallThumbEdge - 338) <= 1.5, 'tallThumbEdge=' + r.tallThumbEdge);
  assert.match(ps, /if\(\$Visible -and \$Raise -and \(!\$real\.Front\(\) -or \[WLDrv\.Win\]::Hidden\(\$mainW\)\)\)\{[^}]*\[WLDrv\.Win\]::Raise\(\$mainW\)/);
  assert.match(ps, /if\(\$Link -or !\$mainPix\.ListBottom\(\$u\)\)\{ \$rxU=304\.0 \}/);
  assert.match(ps, /\[WLDrv\.Win\]::Alive\(/);
});
test('复审回归：普通失败（如typing）后旧Worker慢退出不得触发onStopping终止整批，安全枚举trace保留', async () => {
  const { EventEmitter } = require('node:events');
  const { createWorker, drive } = require('../core/company-assistant/welink-export-driver');
  const worker = createWorker();
  const kids = [];
  const spawnImpl = () => {
    const p = new EventEmitter();
    p.pid = 7000 + kids.length; p.exitCode = null; p.signalCode = null;
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
    p.stdin = new EventEmitter(); p.stdin.writable = true;
    p.stdin.write = () => {
      setTimeout(() => p.stdout.emit('data', 'WLDRV={"ok":false,"reason":"typing","step":"link","trace":"link=not-open head=same end=100"}\n'), 10);
      return true;
    };
    p.stdin.end = () => {};
    p.kill = () => { setTimeout(() => { p.exitCode = 1; p.emit('exit', 1); p.emit('close', 1); }, 30); };
    kids.push(p);
    setTimeout(() => p.stdout.emit('data', 'WLREADY\n'), 10);
    return p;
  };
  let stoppingCalls = 0;
  const workDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ab-recheck-'));
  const log = path.join(workDir, 'export.jsonl');
  try {
    const res = await drive({ id: 'u1', name: '甲', link: true }, {
      worker, visible: true, since: Date.now(), workDir, log, spawnImpl,
      onStopping: () => { stoppingCalls += 1; }
    });
    assert.equal(res.reason, 'typing');
    assert.equal(stoppingCalls, 0);
    const row = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop());
    assert.match(row.trace || '', /link=not-open/);
    assert.match(row.trace || '', /head=same/);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
