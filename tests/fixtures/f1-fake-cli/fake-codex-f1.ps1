# Codex stand-in for tests/e2e-launch-f1-harness-cdp.js: like tests/fixtures/fake-codex.ps1, and also records each prompt line
# it reads from its terminal, so the test can check the launch center's initial prompt reached the CLI. Never talks to a model.
# Keep this file ASCII: Windows PowerShell 5.1 reads BOM-less files as ANSI.
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest)
if ($Rest -contains '--version') { Write-Output 'codex-cli 0.164.0'; exit 0 }
if ($Rest -contains '--help') { Write-Output 'Usage: codex [OPTIONS] [PROMPT]'; exit 0 }
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$trace = Join-Path $env:USERPROFILE 'fake-codex-trace.log'
[IO.File]::AppendAllText($trace, 'codex-args: ' + ($Rest -join ' ') + "`n", $utf8)
Write-Host 'Fake Codex ready  ? for shortcuts'
while ($true) {
  Write-Host -NoNewline '> '
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $prompt = ($line -replace ([string][char]27 + '\[20[01]~'), '' -replace '\[20[01]~', '').Trim()
  if (-not $prompt) { continue }
  if ($prompt -eq '/exit') { break }
  [IO.File]::AppendAllText($trace, 'prompt: ' + $prompt + "`n", $utf8)
  Write-Host ('Fake Codex got: ' + $prompt)
}
