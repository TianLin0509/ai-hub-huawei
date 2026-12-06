# AI Hub teammate-visitor read-only guard: synchronous PreToolUse hook for Claude Code / CodeAgent.
# Registered only through the per-session --settings overlay of a teammate-visitor session whose
# avatar access is "readonly" (core/workspace-guard.js visitorHooks). It never touches user settings.
#
# Argument 1: base64 (UTF-8) JSON { roots: [...], deny: [...] }.
#   roots: the avatar work folder (and its real path); deny: identity keys, Hub data, session records, ~/.ssh ...
# Policy (fail-closed: any error, unknown tool or unreadable payload blocks the call with exit 2):
#   - only Read / Glob / Grep / LS / TodoWrite are allowed; every other tool (shell, file writes, web,
#     sub-agents, MCP tools ...) is refused;
#   - the path a read tool touches must lie inside a root, and not inside a deny folder unless that deny
#     folder is itself an ancestor of the root (the default avatar folder lives under the Hub data folder);
#   - Glob / Grep patterns that are absolute or climb with '..' are refused.
param([string]$CfgB64 = '')

function Remove-DevicePrefix([string]$p) {
  if ($p -match '^\\\\[?.]\\UNC\\(.*)$') { return '\\' + $Matches[1] }
  if ($p -match '^\\\\[?.]\\([a-zA-Z]:.*)$') { return $Matches[1] }
  return $p
}
function Test-Absolute([string]$p) { return ($p -match '^([a-zA-Z]:[\\/]|\\\\|/)') }
# Follow junctions / symbolic links on the existing part of the path.
function Resolve-Real([string]$p) {
  $hops = 0; $restart = $true
  while ($restart -and $hops -lt 32) {
    $restart = $false
    $root = [System.IO.Path]::GetPathRoot($p)
    if (-not $root) { return $p }
    $parts = $p.Substring($root.Length).Split([char[]]@('\', '/'), [System.StringSplitOptions]::RemoveEmptyEntries)
    $cur = $root.TrimEnd('\')
    for ($i = 0; $i -lt $parts.Length; $i++) {
      $next = $cur + '\' + $parts[$i]
      $item = Get-Item -LiteralPath $next -Force -ErrorAction SilentlyContinue
      if (-not $item) { return $p }
      $link = $null
      if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { $link = @($item.Target) | Where-Object { $_ } | Select-Object -First 1 }
      if ($link) {
        $link = Remove-DevicePrefix ([string]$link)
        if ($link -match '^[\\/]{2}') { throw 'a link leads to a network path' }
        if (-not (Test-Absolute $link)) { $link = [System.IO.Path]::Combine($cur, $link) }
        $rest = @($parts | Select-Object -Skip ($i + 1)) -join '\'
        if ($rest) { $link = $link.TrimEnd('\') + '\' + $rest }
        $p = [System.IO.Path]::GetFullPath($link).TrimEnd('\', '/')
        $hops++; $restart = $true; break
      }
      $cur = $next
    }
  }
  return $p
}
# Following real paths touches the file system (a dropped mapped / subst drive can stall for tens of seconds), so it runs
# in a separate runspace with a hard limit; no answer in time means refuse. The hook must always answer before the CLI timeout.
$script:ResolveMs = 5000
$script:TestDelayMs = 0
function Resolve-Limited([string]$p) {
  if ($script:Trace) { [Console]::Error.WriteLine("guard-trace: resolve $p") }
  $ps = [PowerShell]::Create()
  $body = 'param($p, $delay)' + "`n" + ${function:Remove-DevicePrefix}.Ast.Extent.Text + "`n" + ${function:Test-Absolute}.Ast.Extent.Text + "`n" + ${function:Resolve-Real}.Ast.Extent.Text + "`n" + 'if ($delay) { Start-Sleep -Milliseconds $delay }; Resolve-Real $p'
  [void]$ps.AddScript($body).AddArgument($p).AddArgument($script:TestDelayMs)
  $h = $ps.BeginInvoke()
  if (-not $h.AsyncWaitHandle.WaitOne($script:ResolveMs)) { throw "following the real path took longer than $([int]($script:ResolveMs / 1000)) s" }
  $out = @($ps.EndInvoke($h))
  if ($ps.HadErrors -or $out.Count -ne 1) { throw 'could not follow the real path' }
  $ps.Dispose()
  return [string]$out[0]
}
function Norm([string]$p) { return ([System.IO.Path]::GetFullPath((Remove-DevicePrefix $p))).TrimEnd('\', '/').ToLowerInvariant() }
function Inside([string]$p, [string]$dir) { return ($p -eq $dir) -or $p.StartsWith($dir + '\') }

$reason = $null
try {
  $cfg = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($CfgB64)) | ConvertFrom-Json
  $roots = @($cfg.roots | Where-Object { $_ } | ForEach-Object { Norm ([string]$_) })
  $deny = @($cfg.deny | Where-Object { $_ } | ForEach-Object { Norm ([string]$_) })
  if (-not $roots.Count) { throw 'no roots' }
  if ($cfg.resolveMs) { $script:ResolveMs = [int]$cfg.resolveMs }
  if ($cfg.testDelayMs) { $script:TestDelayMs = [int]$cfg.testDelayMs }
  $script:Trace = [bool]$cfg.trace
  $stdin = [Console]::OpenStandardInput()
  $buffer = New-Object System.IO.MemoryStream
  $stdin.CopyTo($buffer)
  $payload = [System.Text.Encoding]::UTF8.GetString($buffer.ToArray()) | ConvertFrom-Json
  $tool = [string]$payload.tool_name
  $in = $payload.tool_input
  $cwd = [string]$payload.cwd
  if (-not $cwd) { $cwd = $roots[0] }
  # Network (UNC) and device paths are refused before any file-system access: touching \\host\share would make
  # Windows connect over SMB (leaking the NTLM hash) and could stall the hook into a timeout.
  function Test-Unsafe([string]$v) { return ($v -match '^[\\/]{2}' -or $v -match '^\\' -or $v -match '^[\\/]' -or $v -match '~' -or $v -match '(^|[\\/])(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.[^\\/]*)?([\\/]|$)' -or $v -match '^[a-zA-Z]:[^\\/]') }
  if (Test-Unsafe $cwd) { throw "unsafe session folder" }
  # Base folder for relative paths: the session folder as given if it is (by string) inside the avatar folder, otherwise its
  # real path (time-limited); a session folder outside the avatar folder refuses everything.
  $base = Norm $cwd
  if (-not ($roots | Where-Object { Inside $base $_ })) { $base = Norm (Resolve-Limited $base) }
  if (-not ($roots | Where-Object { Inside $base $_ })) { throw 'session folder is outside the avatar folder' }
  $allowed = @('Read', 'Glob', 'Grep', 'LS', 'TodoWrite')
  if ($allowed -notcontains $tool) {
    $reason = "This teammate visitor session is read-only: the tool '$tool' is not allowed (no shell commands, no file writes, no web, no sub-agents)."
  } elseif ($tool -ne 'TodoWrite') {
    $targets = @()
    # Path parameters, including aliases some CLI versions use (PowerShell property names are case-insensitive: filePath = filepath).
    foreach ($key in @('file_path', 'filePath', 'path', 'notebook_path', 'notebookPath', 'directory', 'dir')) { $v = [string]$in.$key; if ($v) { $targets += $v } }
    foreach ($v in $targets) { if (Test-Unsafe $v) { $reason = "This teammate visitor session refuses network, device, '~' or rooted-relative paths: '$v'."; break } }
    # Path-like patterns: Glob's pattern and the glob / include filters (Grep's own pattern is the text searched for, not a path).
    $pathPatterns = @('glob', 'include')
    if ($tool -eq 'Glob') { $pathPatterns += 'pattern' }
    foreach ($key in $pathPatterns) {
      $v = [string]$in.$key
      if ($v -and ((Test-Absolute $v) -or $v -match '^[\\/]' -or $v -match '~' -or $v -match '(^|[\\/])\.\.([\\/]|$)' -or $v -match '^[a-zA-Z]:')) {
        $reason = "This teammate visitor session may only read inside its own work folder: pattern '$v' is not allowed."
      }
    }
    if (-not $targets.Count) {
      # Read must name its file; it never falls back to the session folder.
      if ($tool -eq 'Read') { $reason = 'This teammate visitor session refuses a Read call without a file path.' } else { $targets = @($base) }
    }
    foreach ($t in $targets) {
      if ($reason) { break }
      $raw = $t
      if (-not (Test-Absolute $raw)) { $raw = [System.IO.Path]::Combine($base, $raw) }
      # Step 1, string only (no file-system access): the normalised absolute path must start with the avatar folder.
      $n = Norm $raw
      if (-not ($roots | Where-Object { Inside $n $_ })) { $reason = "This teammate visitor session may only read inside its own work folder: '$t' is outside it."; break }
      foreach ($d in $deny) { if (Inside $n $d) { $reason = "This teammate visitor session may not read '$t' (identity keys, Hub data or session records)."; break } }
      if ($reason) { break }
      # Step 2, only for paths that passed step 1: follow junctions / links (time-limited) and check again.
      $p = Norm (Resolve-Limited $n)
      if (-not ($roots | Where-Object { Inside $p $_ })) { $reason = "This teammate visitor session may only read inside its own work folder: '$t' leads outside it."; break }
      # The Hub only accepts avatar folders that neither sit in nor contain a protected folder; still refuse any protected path, no exemptions.
      foreach ($d in $deny) {
        if (Inside $p $d) { $reason = "This teammate visitor session may not read '$t' (identity keys, Hub data or session records)."; break }
      }
    }
  }
} catch {
  $reason = "Teammate visitor guard could not check this call, so it is refused: $($_.Exception.Message)"
}
# The marker lets the Hub self-test tell a refusal by this guard from the outer wrapper turning a failure into exit 2.
if ($reason) { [Console]::Error.WriteLine("HUB-VISITOR-GUARD-DENY: $reason"); exit 2 }
exit 0
