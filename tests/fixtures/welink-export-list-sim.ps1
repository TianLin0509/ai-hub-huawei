param([string]$Driver,[int]$Total=700,[int]$Target=433,[string]$Mode='id',[int]$FromAt=0,[switch]$Roster,[int]$Max=0,[switch]$Matrix)
[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ErrorActionPreference='Stop'
# 抽出驱动里「会话列表找人」那段，换掉截图、拖动和认字，在模拟列表上跑：几百个会话、滑块缩到最小、认字偶尔错一个，都不能漏
$x=[IO.File]::ReadAllText($Driver,[Text.Encoding]::UTF8)
$a=$x.IndexOf('Add-Type -AssemblyName System.Drawing'); $b=$x.IndexOf('function Out-Result'); . ([scriptblock]::Create($x.Substring($a,$b-$a)))
$a=$x.IndexOf('  $hit=$null; $script:pages=0;'); $b=$x.IndexOf("[IO.File]::WriteAllLines((Join-Path `$Out 'list.tsv')",$a); $loop=[scriptblock]::Create($x.Substring($a,$b-$a)+" }")
$u=1.5; $rxU=304; $RX=[int]($rxU*$u); $mainW=[IntPtr]::Zero; $mainTall=1088; $TOP=90; $ByName=$true; $Name='赵钱孙'; $Id='z00123456'
$row=96; $track=$mainTall-$TOP; $size=[math]::Max(57,[int]($track*$track/($Total*$row))); $maxScroll=[math]::Max(0,$Total*$row-$track); $sim=@{ y=0; top=0; pages=0 }
$rand=New-Object Random 7
function Ok(){} function Quit($r){ throw $r } function Note($a){}
function Title([int]$i){ if($i -eq $Target){ if($Mode -eq 'id'){'赵钱孙123456'}elseif($Mode -eq 'name'){'赵钱孙998877'}else{'赵钱孙'} } elseif($i%3){ "项目$($i*7919%9973)讨论组$i" } else { "$(Peer $i)$(200000+$i*37)" } }
function Peer([int]$i){ '同事'+(-join ("$i".ToCharArray() | ForEach-Object { '甲乙丙丁戊己庚辛壬癸'[[int]"$_"] })) } # 名字里不能有数字，不然和工号连成一串
function Thumb(){ if(!$hideThumb){ ,@([int]($TOP+$sim.top),[int]($TOP+$sim.top+$size)) } }
function Drag-To($t,[int]$to){ $d=$to-[int](($t[0]+$t[1])/2); $sim.top=[math]::Min($track-$size,[math]::Max(0,$sim.top+$d)); $sim.y=[int]($maxScroll*$sim.top/($track-$size)); Thumb }
function Read-Area($h,$x,$y,$w,$t,$inv,$zoom){
  if($Matrix -and ($x -ne [int](118*$u) -or [math]::Abs($x+$w-($rxU-44)*$u) -gt 1)){ $sim.badCrop=$true }
  $sim.pages++; for($i=[int][math]::Floor($sim.y/$row);$i -lt $Total -and $i*$row -lt $sim.y+$track;$i++){ $py=$TOP+$i*$row-$sim.y; $n=Title $i; if(!$Matrix -and $rand.Next(6) -eq 0 -and $i -ne $Target){ $n=$n.Substring(0,$n.Length-1)+'口' }
  if($py+31 -gt $TOP -and $py+31 -lt $mainTall){ New-Object WLDrv.Line($n,(200+$rand.Next(3)),($py+31)) }; if($py+64 -lt $mainTall){ New-Object WLDrv.Line("消息预览$($i*31%977)号",210,($py+64)) } } }
# 读名单：每 10 个里 1 个带红点；头像的红点按行位置给
function Pix($h){ $o=[pscustomobject]@{}; $o | Add-Member ScriptMethod ListBottom { $Total*$row -ge $track }; $o | Add-Member ScriptMethod Reds { param($x0,$x1,$y0,$y1) if($x0 -ne [int](100*$u) -or $x1 -ne [int](130*$u)){ throw 'red-anchor' }; $i=[int][math]::Floor((($y0+$y1)/2-$TOP+$sim.y)/$row); if($i%10 -eq 0){ 99 }else{ 0 } }; $o }
if($Matrix){
  function Run-Page($rxU,$Total,$hideThumb){
    $Roster=$Scan=$true; $RX=[int]($rxU*$u); $sim=@{y=0;top=0;pages=0;badCrop=$false}
    $size=[int]($track*$track/($Total*$row)); $maxScroll=[math]::Max(0,$Total*$row-$track)
    try{ . $loop }catch{ if($_.Exception.Message -eq 'no-scrollbar'){ return 'no-scrollbar' }; throw }
    if($sim.badCrop){ return 'crop' }
    if(!$atEnd -or !$keep.Count -or !$people['200000'].red -or (!$hideThumb -and $script:pages -lt 2)){ return 'incomplete' }
    'ok'
  }
  $passed=@(foreach($edge in 240,260,304,338,400,480){ if((Run-Page $edge 30 $false) -eq 'ok'){ $edge } })
  "SIM=widths$($passed.Count) full:$(Run-Page 304 30 $true) short:$(Run-Page 304 4 $true)"
  exit
}
if($FromAt -lt 0){ $FromAt=[int]($TOP+($track-$size)*(($Target*$row-300)/$maxScroll)+$size/2) } # 负数：换成目标所在的滑块位置
$Scan=$Roster
. $loop
if($Roster){ $want=@(0..($Total-1) | Where-Object { $_%3 -eq 0 }); $have=@($want | Where-Object { $keep -contains "$(200000+$_*37)" }); $red=@($want | Where-Object { $k="$(200000+$_*37)"; $keep -contains $k -and ($people[$k].red -eq 1) -ne ($_%10 -eq 0) }); "SIM=$($have.Count)/$($want.Count) redwrong$($red.Count) named$(@($have | Where-Object { $people["$(200000+$_*37)"].name -eq (Peer $_) }).Count) pages$($script:pages) head$(@($want[0..59] | Where-Object { $keep -contains "$(200000+$_*37)" }).Count)"; exit }
$at=if($hit){ [int][math]::Floor(($hit.y-$TOP+$sim.y)/$row) }else{ -1 }
"SIM=$at $(if($hit){$hit.by}) $($script:pages)"
