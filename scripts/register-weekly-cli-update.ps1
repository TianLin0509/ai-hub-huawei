# 注册「CLI 组件每周自动跟版」计划任务（2026-12-25）。在发布机上跑一次即可。
#
#   powershell -NoProfile -File scripts\register-weekly-cli-update.ps1 -Out D:\AI-Artifacts\cli-components -Key <私钥.pem> -Base <线上 components.json> -DryRun
#   去掉 -DryRun 才真正注册；-Unregister 删除任务。
#
# 任务做的事：每周在隐藏窗口里跑 auto-update-cli-components.js（查新版 → 打包 → 冒烟 → 签新目录），日志和报告都在 -Out 下。
# 注册时把脚本复制一份到 -Out\runner，任务不依赖当前代码目录；给了 -PreferRepo 时，每次运行先看那个目录里有没有这套脚本，有就用它（跟着主干走），没有才用副本。
# 默认到此为止，不碰线上。加 -PublishConfig 才在打包后自动上线：由 publish-cli-components.js 按这份配置
# 避让发版、备份旧目录、推送、读回核对、不对就换回旧目录，并发一份中文简报。配置里写本机的推送命令，不进仓库。
[CmdletBinding()]
param(
  [string]$Out,
  [string]$Key,
  [string]$Base,
  [string]$PublishConfig = '',
  [string]$PreferRepo = '',
  [ValidateSet('Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday')][string]$Day = 'Sunday',
  [ValidatePattern('^\d{2}:\d{2}$')][string]$At = '04:30',
  [string]$TaskName = 'AIHubCliWeeklyUpdate',
  [string]$NodeExe = '',
  [switch]$DryRun,
  [switch]$Unregister
)
$ErrorActionPreference = 'Stop'
if ($Unregister) {
  if ($DryRun) { "[预览] 会删除计划任务 $TaskName"; return }
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  "已删除计划任务 $TaskName"; return
}
foreach ($n in 'Out','Key','Base') { if (-not (Get-Variable $n -ValueOnly)) { throw "请给出 -$n" } }
if (-not $NodeExe) { $NodeExe = (Get-Command node -ErrorAction Stop).Source }
$script = Join-Path $PSScriptRoot 'auto-update-cli-components.js'
if (-not (Test-Path -LiteralPath $script)) { throw "找不到 $script" }
if (-not (Test-Path -LiteralPath $Key)) { throw "找不到私钥 $Key" }
# 计划任务的工作目录和现在不一样，相对路径一律先换成绝对路径（-Base 是网址时不动）。
function Abs([string]$p) { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($p) }
$Out = Abs $Out; $Key = Abs $Key
if ($PublishConfig) { $PublishConfig = Abs $PublishConfig; if (-not (Test-Path -LiteralPath $PublishConfig)) { throw "找不到发布配置 $PublishConfig" } }
if ($Base -notmatch '^https?://') { $Base = Abs $Base }
if ($PreferRepo) { $PreferRepo = Abs $PreferRepo }
function Q([string]$s) { "'" + $s.Replace("'", "''") + "'" }

# 真正每周跑的小脚本：写在输出目录里，方便查看和手动重跑。
$runner = Join-Path $Out 'weekly-cli-update.ps1'
$copy = Join-Path $Out 'runner'
$lines = @(
  '# 由 register-weekly-cli-update.ps1 生成，改参数请重新注册。',
  '$ErrorActionPreference = ''Stop''',
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  "`$out = $(Q $Out)",
  '$log = Join-Path $out (''logs\weekly-'' + (Get-Date -Format ''yyyyMMdd-HHmmss'') + ''.log'')',
  'New-Item -ItemType Directory -Force -Path (Split-Path $log) | Out-Null',
  '# 程序往错误输出写字不算失败，看退出码。',
  '$ErrorActionPreference = ''Continue''',
  '$since = (Get-Date).ToUniversalTime().ToString(''o'')',
  '# 主干里有这套脚本就用主干的，没有就用注册时留的副本。',
  "`$root = $(Q $copy)",
  "`$repo = $(Q $PreferRepo)",
  'if ($repo -and (Test-Path -LiteralPath (Join-Path $repo ''scripts\auto-update-cli-components.js'')) -and (Test-Path -LiteralPath (Join-Path $repo ''scripts\publish-cli-components.js''))) { $root = $repo }',
  '"脚本目录：$root" | Out-File -LiteralPath $log -Encoding utf8',
  "& $(Q $NodeExe) (Join-Path `$root 'scripts\auto-update-cli-components.js') --out `$out --key $(Q $Key) --base $(Q $Base)$(if ($PublishConfig) { " --config $(Q $PublishConfig)" }) *>&1 | ForEach-Object { `"`$_`" } | Out-File -LiteralPath `$log -Append -Encoding utf8",
  '$code = $LASTEXITCODE',
  '# 0 全部正常；2 有组件失败但其余已更新；1 没跑成。'
)
if ($PublishConfig) {
  $lines += @(
    '# 上线、读回、出错换回、发简报都在这一步；没跑成（退出码 1）也要发简报。',
    "& $(Q $NodeExe) (Join-Path `$root 'scripts\publish-cli-components.js') --out `$out --config $(Q $PublishConfig) --key $(Q $Key) --build-exit `$code --since `$since *>&1 | ForEach-Object { `"`$_`" } | Out-File -LiteralPath `$log -Append -Encoding utf8",
    'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }'
  )
}
$lines += 'exit $code'

$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
# conhost --headless：没有控制台窗口，从启动起就不闪；用当前登录用户的普通权限，注册不需要管理员。
$taskExe = Join-Path $env:SystemRoot 'System32\conhost.exe'
$taskArgs = "--headless `"$psExe`" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$runner`""
if ($DryRun) {
  "[预览] 脚本副本：$copy；优先用：$(if ($PreferRepo) { $PreferRepo } else { '（没指定）' })"
  "[预览] 计划任务：$TaskName，每周 $Day $At"
  "[预览] 执行：$taskExe $taskArgs"
  "[预览] 生成的脚本 $runner ："
  $lines
  return
}
New-Item -ItemType Directory -Force -Path $Out | Out-Null
# 副本先铺到新目录再换上，换到一半也不会留下残缺的脚本。
$from = Split-Path $PSScriptRoot
$fresh = "$copy.new"
foreach ($d in $fresh, "$copy.old") { if (Test-Path -LiteralPath $d) { Remove-Item -LiteralPath $d -Recurse -Force } }
New-Item -ItemType Directory -Force -Path $fresh | Out-Null
foreach ($d in 'core', 'scripts') { Copy-Item -LiteralPath (Join-Path $from $d) -Destination $fresh -Recurse -Force }
Copy-Item -LiteralPath (Join-Path $from 'package.json') -Destination $fresh -Force
if (Test-Path -LiteralPath $copy) { Rename-Item -LiteralPath $copy -NewName 'runner.old' }
Rename-Item -LiteralPath $fresh -NewName 'runner'
if (Test-Path -LiteralPath "$copy.old") { Remove-Item -LiteralPath "$copy.old" -Recurse -Force }
# 带 BOM：Windows PowerShell 5.1 才会按 UTF-8 读中文。
[IO.File]::WriteAllLines($runner, [string[]]$lines, (New-Object Text.UTF8Encoding $true))
$action = New-ScheduledTaskAction -Execute $taskExe -Argument $taskArgs -WorkingDirectory $Out
$trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek $Day -At $At
# 8 小时要大于上线脚本自己的总时限（publish-cli-components.js 的 budgetMinutes），不然会在换回旧目录之前被系统结束。
$settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 8) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'CLI 组件每周自动跟版：查新版、打包、冒烟、签目录' -Force | Out-Null
"已注册计划任务 $TaskName（每周 $Day $At）"
