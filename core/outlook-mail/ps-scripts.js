'use strict';
// 经典 Outlook 只读检索的 PowerShell 脚本（2026-12-10，用户 12-09 拍板 A+B）。
// 每次操作临时起一个无窗口 STA PowerShell，执行完输出一行 JSON 就退出；平时不常驻任何进程。
//
// 真机避坑（经典 Outlook COM 实测经验）：
//   1. 本地 PST 不用 @SQL ci_phrasematch（会随机静默返回 0 行）、不用 [SenderName] LIKE（报 Operation invalid）。
//      唯一稳态：对文件夹调无参 Folder.GetTable()，只取轻量列，在内存里过滤；命中后再 GetItemFromID 取细节。
//   2. PST 里 urn:schemas:httpmail:from 恒为空，发件人读 SenderName；COM 的 Row.Item 下标从 1 开始。
//   3. 100% 只读：脚本里不出现移动、复制、删除、保存、发送、回复、转发，也不改已读状态；给模型的工具只有检索与读正文。
//      以下动作都不暴露给模型，只能由用户在界面点击触发：
//      1)「提取附件」Attachment.SaveAsFile 另存到手动工作目录或下载目录（不动邮件本身，带扩展名白名单与大小/数量上限）；
//      2)「生成草稿」CreateItem(0)+Display($false) 弹窗（不保存、不发送，由用户自己核对收件人并发送）；
//      3)「一键纳入检索」经用户在抽屉确认 .pst 路径清单后 AddStore 挂载已有归档。
//   4. 加密或损坏的 PST 打不开时 try/catch 跳过，结果里如实列出，不中断整次查询。
// 输入一律经环境变量 HUB_OLM_INPUT（UTF-8 JSON 的 base64）传入，不拼进脚本文本。

const PRELUDE = [
  "$ErrorActionPreference='Stop'",
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
  '$in=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:HUB_OLM_INPUT))|ConvertFrom-Json',
  'function Out-Json($o){ $o|ConvertTo-Json -Compress -Depth 6 }',
  // 先接已经开着的 Outlook；没开才新建（新建时 Outlook 在后台起，不弹主窗口）。
  'function Get-Ol { try { return [Runtime.InteropServices.Marshal]::GetActiveObject(\'Outlook.Application\') } catch { return New-Object -ComObject Outlook.Application } }',
  'function Get-Ns { $ol=Get-Ol; $ns=$ol.GetNamespace(\'MAPI\'); return $ns }',
  'function Kind-Of($s,$defId){ try { if($s.StoreID -eq $defId){return \'primary\'}; $t=$s.ExchangeStoreType; if($t -eq 3){return \'pst\'}; if($t -eq 2){return \'public\'}; return \'exchange\' } catch { return \'other\' } }',
];

function wrap(body) {
  return [...PRELUDE, 'try {', ...body, '} catch { Out-Json @{ok=$false;error=$_.Exception.Message}; exit 1 }'].join('\n');
}

// 枚举 MAPI 存储：主邮箱 + 已挂载的全部归档 .pst。
const STORES = wrap([
  '$ns=Get-Ns; $def=\'\'; try { $def=$ns.DefaultStore.StoreID } catch {}',
  '$out=@()',
  'foreach($s in $ns.Stores){',
  '  $o=[ordered]@{name=\'\';storeId=\'\';path=\'\';kind=\'other\';ok=$true;error=\'\'}',
  '  try { $o.name=[string]$s.DisplayName } catch {}',
  '  try { $o.storeId=[string]$s.StoreID } catch { continue }',
  '  try { $o.path=[string]$s.FilePath } catch {}',
  '  $o.kind=Kind-Of $s $def',
  '  try { $null=$s.GetRootFolder().Name } catch { $o.ok=$false; $o.error=\'打不开（可能加密或损坏）\' }',
  '  $out+=[pscustomobject]$o',
  '}',
  'Out-Json @{ok=$true;stores=@($out)}',
]);

// 只读检索：逐个存储递归文件夹，无参 GetTable() + 轻量列，内存过滤；整次查询有时间预算，超了如实标「截断」。
const SEARCH = wrap([
  '$ns=Get-Ns; $def=\'\'; try { $def=$ns.DefaultStore.StoreID } catch {}',
  '$want=@(); if($in.stores){ $want=@($in.stores) }',
  '$words=@(); if($in.keyword){ $words=@(([string]$in.keyword).ToLower() -split \'\\s+\' | Where-Object { $_ }) }',
  '$snd=\'\'; if($in.sender){ $snd=([string]$in.sender).ToLower() }',
  '$from=[datetime]::MinValue; if($in.from){ $from=[datetime]::Parse([string]$in.from) }',
  '$to=[datetime]::MaxValue; if($in.to){ $to=[datetime]::Parse([string]$in.to) }',
  '$budget=[int]$in.budgetMs; if($budget -le 0){ $budget=20000 }',
  '$cap=[int]$in.cap; if($cap -le 0){ $cap=2000 }',
  '$compactAt=[Math]::Max($cap*2, 4)',
  '$sw=[Diagnostics.Stopwatch]::StartNew()',
  '$script:hits=New-Object System.Collections.ArrayList; $script:total=0; $script:scanned=0; $script:folders=0; $script:truncated=$false; $script:budgetTruncated=$false; $script:capTruncated=$false; $script:minTicks=[int64]::MinValue; $script:hasFloor=$false',
  '$storeStat=@()',
  'function Test-Row($subj,$sn,$at){',
  '  if($at -lt $from -or $at -gt $to){ return $false }',
  '  if($snd -and -not $sn.ToLower().Contains($snd)){ return $false }',
  '  if($words.Count){ $hay=($subj+\' \'+$sn).ToLower(); foreach($w in $words){ if(-not $hay.Contains($w)){ return $false } } }',
  '  return $true',
  '}',
  'function Sort-Desc($list){',
  '  $n=$list.Count; if($n -le 1){ return @($list) }',
  '  $keys=New-Object \'int64[]\' $n; $vals=$list.ToArray()',
  '  for($k=0;$k -lt $n;$k++){ $keys[$k]=-$vals[$k].ticks }',
  '  [Array]::Sort([Array]$keys,[Array]$vals)',
  '  return $vals',
  '}',
  'function Compact-Hits {',
  '  if($script:hits.Count -le $cap){ return }',
  '  $vals=@(Sort-Desc $script:hits)',
  '  $script:hits.Clear()',
  '  for($k=0;$k -lt $cap;$k++){ [void]$script:hits.Add($vals[$k]) }',
  '  $script:minTicks=$vals[$cap-1].ticks; $script:hasFloor=$true',
  '}',
  'function Add-Hit($e,$subj,$sn,$at,$f,$s){',
  '  $script:total++',
  '  $tk=$at.Ticks',
  '  if($script:total -gt $cap){ $script:capTruncated=$true; $script:truncated=$true }',
  '  if($script:hasFloor -and $tk -le $script:minTicks){ return }',
  '  [void]$script:hits.Add([pscustomobject]@{entryId=$e;storeId=$s.StoreID;store=[string]$s.DisplayName;folder=[string]$f.Name;subject=$subj;sender=$sn;at=$at.ToString(\'o\');ticks=$tk})',
  '  if($script:hits.Count -ge $compactAt){ Compact-Hits }',
  '}',
  'function Pick-Time($rt,$ct){ if($rt -is [datetime] -and $rt.Year -lt 4500){ return $rt }; if($ct -is [datetime]){ return $ct }; return [datetime]::MinValue }',
  'function Scan-Folder($f,$s){',
  '  $t=$f.GetTable()',
  '  $t.Columns.RemoveAll()',
  '  foreach($n in @(\'EntryID\',\'Subject\',\'CreationTime\',\'ReceivedTime\',\'SenderName\')){ [void]$t.Columns.Add($n) }',
  '  $script:folders++',
  '  $bulk=$true',
  '  while(-not $t.EndOfTable){',
  '    if($sw.ElapsedMilliseconds -gt $budget){ $script:budgetTruncated=$true; $script:truncated=$true; return }',
  '    if($bulk){',
  '      try { $arr=$t.GetArray(5000) } catch { $bulk=$false; continue }',
  '      if($null -eq $arr){ break }',
  // PowerShell 里逗号比加号优先：$arr[$i,$c0+1] 会被当成 ($i,$c0)+1，所以列下标先算好再取。
  '      $r0=$arr.GetLowerBound(0); $r1=$arr.GetUpperBound(0); $c0=$arr.GetLowerBound(1); $cSub=$c0+1; $cCre=$c0+2; $cRec=$c0+3; $cSnd=$c0+4',
  '      for($i=$r0;$i -le $r1;$i++){',
  '        $script:scanned++',
  '        $subj=[string]$arr[$i,$cSub]; $sn=[string]$arr[$i,$cSnd]; $at=Pick-Time $arr[$i,$cRec] $arr[$i,$cCre]',
  '        if(Test-Row $subj $sn $at){ Add-Hit ([string]$arr[$i,$c0]) $subj $sn $at $f $s }',
  '      }',
  '    } else {',
  // 兜底：逐行读，Row.Item 下标从 1 开始。
  '      $r=$t.GetNextRow(); if($null -eq $r){ break }',
  '      $script:scanned++',
  '      $subj=[string]$r.Item(2); $sn=[string]$r.Item(5); $at=Pick-Time $r.Item(4) $r.Item(3)',
  '      if(Test-Row $subj $sn $at){ Add-Hit ([string]$r.Item(1)) $subj $sn $at $f $s }',
  '    }',
  '  }',
  '}',
  'function Walk($f,$s){',
  '  if($sw.ElapsedMilliseconds -gt $budget){ $script:budgetTruncated=$true; $script:truncated=$true; return }',
  '  $mail=$false; try { $mail=($f.DefaultItemType -eq 0) } catch {}',
  '  if($mail){ try { Scan-Folder $f $s } catch {} }',
  '  try { foreach($c in $f.Folders){ Walk $c $s } } catch {}',
  '}',
  'foreach($s in $ns.Stores){',
  '  $sid=\'\'; try { $sid=[string]$s.StoreID } catch { continue }',
  '  if($want.Count -and -not ($want -contains $sid)){ continue }',
  '  $name=\'\'; try { $name=[string]$s.DisplayName } catch {}',
  '  $spath=\'\'; try { $spath=[string]$s.FilePath } catch {}',
  '  $kind=Kind-Of $s $def',
  '  if($kind -eq \'public\'){ continue }',
  '  $before=$script:scanned',
  '  try { $root=$s.GetRootFolder(); Walk $root $s; $storeStat+=[pscustomobject]@{name=$name;storeId=$sid;path=$spath;kind=$kind;ok=$true;scanned=($script:scanned-$before)} }',
  '  catch { $storeStat+=[pscustomobject]@{name=$name;storeId=$sid;path=$spath;kind=$kind;ok=$false;error=\'打不开（可能加密或损坏），已跳过\';scanned=0} }',
  '}',
  'Compact-Hits',
  '$sorted=@(Sort-Desc $script:hits)',
  '$limit=[int]$in.limit; if($limit -le 0){ $limit=30 }',
  '$top=@($sorted | Select-Object -First $limit)',
  // 只对要展示的前几封取附件数（和可选的正文预览）；GetItemFromID 不改已读状态；超预算时不再逐封读正文。
  'foreach($h in $top){',
  '  $h.PSObject.Properties.Remove(\'ticks\')',
  '  $h | Add-Member -NotePropertyName attachments -NotePropertyValue 0',
  '  $h | Add-Member -NotePropertyName preview -NotePropertyValue \'\'',
  '  if($sw.ElapsedMilliseconds -gt $budget){ $script:budgetTruncated=$true; $script:truncated=$true; continue }',
  '  try {',
  '    $it=$ns.GetItemFromID($h.entryId,$h.storeId)',
  '    try { $h.attachments=[int]$it.Attachments.Count } catch {}',
  '    if($in.preview -and $sw.ElapsedMilliseconds -le $budget){ try { $b=[string]$it.Body; $b=($b -replace \'\\s+\',\' \').Trim(); if($b.Length -gt 160){ $b=$b.Substring(0,160) }; $h.preview=$b } catch {} }',
  '  } catch {}',
  '}',
  'Out-Json @{ok=$true;items=@($top);total=$script:total;scanned=$script:scanned;folders=$script:folders;truncated=$script:truncated;budgetTruncated=$script:budgetTruncated;capTruncated=$script:capTruncated;cap=$cap;elapsedMs=$sw.ElapsedMilliseconds;stores=@($storeStat)}',
]);

// 读几封邮件的正文与附件名（只读）。
const READ = wrap([
  '$ns=Get-Ns; $max=[int]$in.maxChars; if($max -le 0){ $max=4000 }',
  '$out=@()',
  'foreach($ref in @($in.refs)){',
  '  try {',
  '    $it=$ns.GetItemFromID([string]$ref.entryId,[string]$ref.storeId)',
  '    $subj=\'\'; try { $subj=[string]$it.Subject } catch {}',
  '    $snd=\'\'; try { $snd=[string]$it.SenderName } catch {}',
  '    $body=\'\'; try { $body=[string]$it.Body } catch {}',
  '    $cut=$false; if($body.Length -gt $max){ $body=$body.Substring(0,$max); $cut=$true }',
  '    $names=@(); try { foreach($a in $it.Attachments){ $names+=[pscustomobject]@{name=[string]$a.FileName;size=[int64]$a.Size} } } catch {}',
  '    $at=\'\'; try { $at=([datetime]$it.ReceivedTime).ToString(\'o\') } catch {}',
  '    $toLine=\'\'; try { $toLine=[string]$it.To } catch {}',
  '    $ccLine=\'\'; try { $ccLine=[string]$it.CC } catch {}',
  '    $out+=[pscustomobject]@{id=[string]$ref.id;ok=$true;subject=$subj;sender=$snd;to=$toLine;cc=$ccLine;at=$at;body=$body;truncated=$cut;attachments=@($names)}',
  '  } catch { $out+=[pscustomobject]@{id=[string]$ref.id;ok=$false;error=\'这封邮件读不到（可能已被移动或所在归档未挂载）\'} }',
  '}',
  'Out-Json @{ok=$true;items=@($out)}',
]);

// 用户点「在 Outlook 打开原邮件」：只弹出邮件窗口。
const OPEN = wrap([
  '$ns=Get-Ns',
  '$it=$ns.GetItemFromID([string]$in.entryId,[string]$in.storeId)',
  '$it.Display($false)',
  'Out-Json @{ok=$true}',
]);

// 用户点「提取附件」：附件另存为文件（只读邮件，不改邮件本身）；同名不覆盖；单文件/数量/总量限额，超了跳过。
const EXTRACT = wrap([
  '$ns=Get-Ns',
  '$it=$ns.GetItemFromID([string]$in.entryId,[string]$in.storeId)',
  '$dir=[string]$in.dir',
  '$allow=@($in.exts | ForEach-Object { ([string]$_).ToLower() })',
  '$maxFile=[int64]$in.maxFileBytes; if($maxFile -le 0){ $maxFile=52428800 }',
  '$maxCount=[int]$in.maxCount; if($maxCount -le 0){ $maxCount=20 }',
  '$maxTotal=[int64]$in.maxTotalBytes; if($maxTotal -le 0){ $maxTotal=209715200 }',
  '$saved=@(); $skipped=@(); $skippedDetail=@(); [int64]$totalBytes=0',
  'foreach($a in $it.Attachments){',
  '  $name=\'\'; try { $name=[string]$a.FileName } catch {}',
  '  if(-not $name){ continue }',
  '  $ext=[IO.Path]::GetExtension($name).TrimStart(\'.\').ToLower()',
  '  if($name -match \'^image\\d{3}\\.(png|jpe?g|gif)$\' -or -not ($allow -contains $ext)){ $skipped+=$name; $skippedDetail+=[pscustomobject]@{name=$name;reason=\'type\'}; continue }',
  '  if($saved.Count -ge $maxCount){ $skipped+=$name; $skippedDetail+=[pscustomobject]@{name=$name;reason=\'count\'}; continue }',
  '  [int64]$sz=-1; try { $sz=[int64]$a.Size } catch {}',
  '  if($sz -gt $maxFile){ $skipped+=$name; $skippedDetail+=[pscustomobject]@{name=$name;reason=\'file_size\';size=$sz}; continue }',
  '  if($sz -gt 0 -and ($totalBytes + $sz) -gt $maxTotal){ $skipped+=$name; $skippedDetail+=[pscustomobject]@{name=$name;reason=\'total_size\';size=$sz}; continue }',
  '  if(-not (Test-Path -LiteralPath $dir)){ [void][IO.Directory]::CreateDirectory($dir) }',
  '  $safe=($name -replace \'[\\\\/:*?"<>|\\x00-\\x1f]\',\'_\')',
  '  $base=[IO.Path]::GetFileNameWithoutExtension($safe); $target=Join-Path $dir $safe; $n=2',
  '  while(Test-Path -LiteralPath $target){ $target=Join-Path $dir ($base+\' (\'+$n+\').\'+$ext); $n++ }',
  '  try {',
  '    $a.SaveAsFile($target)',
  '    $actual=[int64](Get-Item -LiteralPath $target).Length',
  '    if($actual -gt $maxFile){ Remove-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue; $skipped+=$name; $skippedDetail+=[pscustomobject]@{name=$name;reason=\'file_size\';size=$actual}; continue }',
  '    if(($totalBytes + $actual) -gt $maxTotal){ Remove-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue; $skipped+=$name; $skippedDetail+=[pscustomobject]@{name=$name;reason=\'total_size\';size=$actual}; continue }',
  '    $totalBytes += $actual',
  '    $saved+=$target',
  '  } catch { $skipped+=$name; $skippedDetail+=[pscustomobject]@{name=$name;reason=\'error\'} }',
  '}',
  'Out-Json @{ok=$true;saved=@($saved);skipped=@($skipped);skippedDetail=@($skippedDetail);totalBytes=$totalBytes;dir=$dir}',
]);

// 用户点「生成 Outlook 草稿」：新建邮件、填主题和 HTML 正文后只弹窗，绝不发送、不保存。
const DRAFT = wrap([
  '$ol=Get-Ol',
  '$m=$ol.CreateItem(0)',
  '$m.Subject=[string]$in.subject',
  '$m.HTMLBody=[string]$in.html',
  '$m.Display($false)',
  'Out-Json @{ok=$true}',
]);

// 用户点「一键纳入检索」：把已存在的历史 .pst 挂进 Outlook（只改 Outlook 的数据文件列表，不动邮件）。
// AddStore 遇到不存在的路径会新建空 PST，所以必须先确认文件存在。
const MOUNT = wrap([
  '$ns=Get-Ns; $done=@(); $bad=@()',
  'foreach($p in @($in.paths)){',
  '  $p=[string]$p',
  '  if(-not ($p -match \'\\.pst$\') -or -not (Test-Path -LiteralPath $p -PathType Leaf)){ $bad+=$p; continue }',
  '  try { $ns.AddStore($p); $done+=$p } catch { $bad+=$p }',
  '}',
  'Out-Json @{ok=$true;mounted=@($done);failed=@($bad)}',
]);

// 兜底发现：注册表里 Outlook 记过的 .pst、「文档\\Outlook 文件」、D:/E: 前两层；不需要 Outlook 开着。
const DISCOVER = wrap([
  '$set=New-Object \'System.Collections.Generic.HashSet[string]\' ([StringComparer]::OrdinalIgnoreCase)',
  'try { Get-ChildItem \'HKCU:\\Software\\Microsoft\\Office\' -ErrorAction SilentlyContinue | ForEach-Object {',
  '  $k=Join-Path $_.PSPath \'Outlook\\Search\\Catalog\'',
  '  if(Test-Path $k){ (Get-Item $k).Property | Where-Object { $_ -match \'\\.pst$\' } | ForEach-Object { [void]$set.Add($_) } } } } catch {}',
  '$dirs=@()',
  'try { $doc=[Environment]::GetFolderPath(\'MyDocuments\'); $dirs+=(Join-Path $doc \'Outlook Files\'); $dirs+=(Join-Path $doc \'Outlook 文件\') } catch {}',
  'foreach($d in $dirs){ if(Test-Path -LiteralPath $d){ Get-ChildItem -LiteralPath $d -Filter *.pst -File -ErrorAction SilentlyContinue | ForEach-Object { [void]$set.Add($_.FullName) } } }',
  'foreach($drive in @(\'D:\\\',\'E:\\\')){ if(Test-Path -LiteralPath $drive){ Get-ChildItem -LiteralPath $drive -Filter *.pst -File -Depth 1 -ErrorAction SilentlyContinue | ForEach-Object { [void]$set.Add($_.FullName) } } }',
  '$out=@()',
  'foreach($p in $set){ try { $fi=Get-Item -LiteralPath $p -ErrorAction Stop; $out+=[pscustomobject]@{path=$fi.FullName;size=[int64]$fi.Length;mtime=$fi.LastWriteTime.ToString(\'o\')} } catch {} }',
  'Out-Json @{ok=$true;files=@($out)}',
]);

const SCRIPTS = Object.freeze({ stores: STORES, search: SEARCH, read: READ, open: OPEN, extract: EXTRACT, draft: DRAFT, mount: MOUNT, discover: DISCOVER });
module.exports = { SCRIPTS };
