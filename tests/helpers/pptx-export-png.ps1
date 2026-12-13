# 验收用：用本机 PowerPoint 后台只读打开一份 pptx，把指定页导出成图片，最后只关自己打开的那一份（2026-12-12）。
# PowerPoint 底线：先找同路径的已开文稿（用户开着就直接用、不关）；找不到才只读、无窗口打开；
# 只有 PowerPoint 是本次新启动的、且关完后里面已没有任何文稿时才退出它；不按进程名结束 PowerPoint。
# 输出最后一行 JSON：{ ok, slides, files, error }
param([Parameter(Mandatory = $true)][string]$Pptx, [Parameter(Mandatory = $true)][string]$OutDir, [string]$Pages = '', [int]$Width = 1280, [int]$Height = 720)
$ErrorActionPreference = 'Stop'
$result = [ordered]@{ ok = $false; slides = 0; files = @(); error = '' }
$before = @(Get-Process POWERPNT -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
$app = $null; $pres = $null; $mine = $false
try {
  $full = (Resolve-Path -LiteralPath $Pptx).Path
  New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
  $app = New-Object -ComObject PowerPoint.Application
  foreach ($p in @($app.Presentations)) { if ($p.FullName -ieq $full) { $pres = $p; break } }
  if (-not $pres) { $pres = $app.Presentations.Open($full, -1, 0, 0); $mine = $true }
  $result.slides = $pres.Slides.Count
  $want = if ($Pages) { $Pages.Split(',') | Where-Object { $_ } | ForEach-Object { [int]$_ } } else { 1..$pres.Slides.Count }
  $base = [IO.Path]::GetFileNameWithoutExtension($full)
  foreach ($n in $want) {
    if ($n -lt 1 -or $n -gt $pres.Slides.Count) { continue }
    $png = Join-Path $OutDir ('{0}-p{1}.png' -f $base, $n)
    $pres.Slides.Item($n).Export($png, 'PNG', $Width, $Height)
    $result.files += $png
  }
  $result.ok = $true
} catch {
  $result.error = $_.Exception.Message
} finally {
  if ($pres -and $mine) { try { $pres.Close() } catch {} }
  if ($app) {
    $started = @(Get-Process POWERPNT -ErrorAction SilentlyContinue | Where-Object { $before -notcontains $_.Id })
    try { if ($started.Count -gt 0 -and $app.Presentations.Count -eq 0) { $app.Quit() } } catch {}
    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($app)
  }
}
$result | ConvertTo-Json -Compress
