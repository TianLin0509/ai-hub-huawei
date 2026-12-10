# 假 Outlook 对象模型（单测夹具，tests/unit-outlook-mail.test.js 用）：在真 PowerShell 里跑 core/outlook-mail/ps-scripts.js 的检索脚本，
# 验证脚本本身的遍历、GetArray / GetNextRow 两种读法、过滤、排序、加密库跳过与只读口径。
# 对象形状照 Outlook 对象模型：Namespace.Stores / Store.GetRootFolder / Folder.Folders / Folder.GetTable() / Table.Columns / GetArray / GetNextRow / Row.Item(1 起)。
$script:FakeLog = New-Object System.Collections.ArrayList
function New-FakeTable($rows, [bool]$noBulk) {
  $t = [pscustomobject]@{ rows = $rows; pos = 0; cols = (New-Object System.Collections.ArrayList); noBulk = $noBulk }
  $cols = [pscustomobject]@{ list = $t.cols }
  $cols | Add-Member ScriptMethod RemoveAll { $this.list.Clear() }
  $cols | Add-Member ScriptMethod Add { param($n) [void]$this.list.Add($n); $n }
  $t | Add-Member NoteProperty Columns $cols
  $t | Add-Member ScriptProperty EndOfTable { $this.pos -ge $this.rows.Count }
  $t | Add-Member ScriptMethod GetArray {
    param($n)
    if ($this.noBulk) { throw 'GetArray not supported' }
    $k = [Math]::Min($n, $this.rows.Count - $this.pos)
    $a = New-Object 'object[,]' $k, $this.cols.Count
    for ($i = 0; $i -lt $k; $i++) { $r = $this.rows[$this.pos + $i]; for ($j = 0; $j -lt $this.cols.Count; $j++) { $a[$i, $j] = $r[$this.cols[$j]] } }
    $this.pos += $k
    return , $a
  }
  $t | Add-Member ScriptMethod GetNextRow {
    if ($this.pos -ge $this.rows.Count) { return $null }
    $r = $this.rows[$this.pos]; $this.pos++
    $row = [pscustomobject]@{ r = $r; cols = $this.cols }
    $row | Add-Member ScriptMethod Item { param($i) $this.r[$this.cols[$i - 1]] }
    return $row
  }
  return $t
}
function New-FakeFolder($name, $rows, $children, [bool]$noBulk) {
  $f = [pscustomobject]@{ Name = $name; DefaultItemType = 0; Folders = @($children); rows = $rows; noBulk = $noBulk }
  $f | Add-Member ScriptMethod GetTable { [void]$script:FakeLog.Add('GetTable:' + $this.Name + ':' + $args.Count); return New-FakeTable $this.rows $this.noBulk }
  return $f
}
function Row($e, $subj, $sender, $received) { @{ EntryID = $e; Subject = $subj; CreationTime = [datetime]$received; ReceivedTime = [datetime]$received; SenderName = $sender } }
function New-FakeStore($name, $id, $kind, $root, [bool]$broken) {
  $s = [pscustomobject]@{ DisplayName = $name; StoreID = $id; FilePath = ('D:\归档\' + $name + '.pst'); ExchangeStoreType = $kind; root = $root; broken = $broken }
  $s | Add-Member ScriptMethod GetRootFolder { if ($this.broken) { throw 'MAPI_E_NO_ACCESS 加密' }; return $this.root }
  return $s
}
$script:FakeItems = @{}
function Get-Ns {
  $calendar = New-FakeFolder '日历' @() @()
  $calendar.DefaultItemType = 1
  $inbox = New-FakeFolder 'Inbox' @((Row 'E1' 'RRM 调度周报 第 49 周' '李四' '2025-12-05T09:30:00'), (Row 'E5' '午餐' '钱七' '2025-12-01T12:00:00')) @()
  $sub = New-FakeFolder '项目' @((Row 'E3' 'Re: RRM 调度 参数讨论' '李四' '2024-08-01T10:00:00')) @() $true
  $q3root = New-FakeFolder '根' @() @($sub, $calendar)
  $mainRoot = New-FakeFolder '根' @() @($inbox)
  $q1root = New-FakeFolder '根' @() @((New-FakeFolder 'Inbox' @((Row 'E2' 'MSG 立项评审材料' '王五' '2024-02-10T14:00:00')) @()))
  $stores = @((New-FakeStore '主邮箱' 'S-main' 0 $mainRoot), (New-FakeStore '2024Q1' 'S-q1' 3 $q1root), (New-FakeStore '2024Q3' 'S-q3' 3 $q3root), (New-FakeStore '加密' 'S-bad' 3 $null $true))
  $ns = [pscustomobject]@{ Stores = $stores; DefaultStore = $stores[0] }
  $ns | Add-Member ScriptMethod GetItemFromID {
    param($e, $s)
    [void]$script:FakeLog.Add('GetItemFromID:' + $e)
    $att = [pscustomobject]@{ Count = ($(if ($e -eq 'E1') { 2 } else { 0 })) }
    return [pscustomobject]@{ Attachments = $att; Body = "正文 $e   第二行" }
  }
  return $ns
}
