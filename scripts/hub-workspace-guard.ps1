# AI Hub workspace guard: synchronous PreToolUse hook for Claude Code / CodeAgent.
# Registered only through the per-session --settings overlay that the Hub writes
# when the user ticks "only let the AI change files inside the work folder"
# (core/workspace-guard.js). It never touches the user's own settings.json.
#
# Argument 1: base64 (UTF-8) JSON array of allowed root folders.
# Reads the hook payload from stdin; for file-editing tools whose target path is
# outside every allowed root it writes the reason to stderr and exits 2, which
# Claude Code treats as "block this tool call" even in bypassPermissions mode.
# Shell commands are not inspected: Windows has no sandbox for them.
# Any internal failure lets the call through (exit 0), so a broken guard never
# freezes a session. A payload without a path (TodoWrite also matches "Write")
# is let through too.
#
# Argument 2 "member" (team members, main/team/member-guard.js): after the local
# work-folder check passes, the raw hook payload is also sent to the Hub
# (/api/member-guard, session id and token from the session environment), which
# refuses five kinds of dangerous actions. The Hub not answering, a timeout or any
# error here lets the call through. Both checks share this one entry point, so a
# session with both on starts only one PowerShell per tool call.
#
# Argument 2 "ppt" (PPT page assistant sessions) runs only the PowerPoint check
# below, without asking the Hub; "member" runs it as well.
param([string]$RootsB64 = '', [string]$Mode = '')

# \\?\D:\x and \\.\D:\x -> D:\x ; \\?\UNC\srv\share -> \\srv\share
function Remove-DevicePrefix([string]$p) {
  if ($p -match '^\\\\[?.]\\UNC\\(.*)$') { return '\\' + $Matches[1] }
  if ($p -match '^\\\\[?.]\\([a-zA-Z]:.*)$') { return $Matches[1] }
  return $p
}

function Test-Absolute([string]$p) { return ($p -match '^([a-zA-Z]:[\\/]|\\\\)') }

# Follow junctions / symbolic links on the existing part of the path, so a link inside
# the work folder that points elsewhere is judged by where the write really lands.
# The Hub also adds each allowed folder's real path (core/workspace-guard.js), so
# opening the work folder through a link is not refused. Missing tail parts stay as written.
function Resolve-Real([string]$p) {
  $hops = 0
  $restart = $true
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
      if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        $link = @($item.Target) | Where-Object { $_ } | Select-Object -First 1
      }
      if ($link) {
        $link = Remove-DevicePrefix ([string]$link)
        if (-not (Test-Absolute $link)) { $link = [System.IO.Path]::Combine($cur, $link) }
        $rest = @($parts | Select-Object -Skip ($i + 1)) -join '\'
        if ($rest) { $link = $link.TrimEnd('\') + '\' + $rest }
        $p = [System.IO.Path]::GetFullPath($link).TrimEnd('\', '/')
        $hops++
        $restart = $true
        break
      }
      $cur = $next
    }
  }
  return $p
}

$blocked = $null
try {
  $roots = @()
  if ($RootsB64) {
    $json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($RootsB64))
    # Windows PowerShell 5.1 emits a JSON array as one object; foreach unrolls it.
    foreach ($item in ($json | ConvertFrom-Json)) { if ($item) { $roots += [string]$item } }
  }
  $stdin = [Console]::OpenStandardInput()
  $buffer = New-Object System.IO.MemoryStream
  $stdin.CopyTo($buffer)
  $rawBytes = $buffer.ToArray()
  $payload = [System.Text.Encoding]::UTF8.GetString($rawBytes) | ConvertFrom-Json
  $input0 = $payload.tool_input
  $target = [string]$input0.file_path
  if (-not $target) { $target = [string]$input0.notebook_path }
  if (-not $target) { $target = [string]$input0.filePath }
  if (-not $target) { $target = [string]$input0.notebookPath }
  if (-not $target) { $target = [string]$input0.target_file }
  if (-not $target) { $target = [string]$input0.path }
  if ($target -and $roots.Count -gt 0) {
    $base = [string]$payload.cwd
    if (-not $base) { $base = (Get-Location).Path }
    # Git Bash style /d/foo -> D:\foo
    if ($target -match '^/([a-zA-Z])/(.*)$') { $target = $Matches[1] + ':\' + $Matches[2] }
    $target = Remove-DevicePrefix $target
    if ($target -match '^[a-zA-Z]:(?![\\/])') {
      # Drive-relative "D:foo" is "rooted" for .NET but would resolve against this
      # process's folder; resolve it against the session folder on the same drive.
      if ($base.Length -ge 2 -and $base.Substring(0, 2) -ieq $target.Substring(0, 2)) {
        $target = [System.IO.Path]::Combine($base, $target.Substring(2))
      } else { $target = $target.Substring(0, 2) + '\' + $target.Substring(2) }
    } elseif (-not (Test-Absolute $target)) { $target = [System.IO.Path]::Combine($base, $target) }
    $full = Resolve-Real ([System.IO.Path]::GetFullPath($target).TrimEnd('\', '/'))
    $inside = $false
    foreach ($root in $roots) {
      if (-not $root) { continue }
      $r = [System.IO.Path]::GetFullPath((Remove-DevicePrefix ([string]$root))).TrimEnd('\', '/')
      if ($full.Equals($r, [System.StringComparison]::OrdinalIgnoreCase) -or
          $full.StartsWith($r + '\', [System.StringComparison]::OrdinalIgnoreCase)) { $inside = $true; break }
    }
    if (-not $inside) { $blocked = $full }
  }
} catch { $blocked = $null }

# PowerPoint guard (mode "ppt": PPT page assistant sessions; mode "member" includes it).
# PowerPoint runs one instance per user. A script that attaches to the running copy and quits it,
# ends POWERPNT by process name, or walks the Presentations collection closing each item also closes
# the user's own decks and loses unsaved edits. Only these high-confidence patterns are refused;
# anything uncertain is let through (a wrong refusal stops a colleague's normal PPT script, which is
# worse than a miss) and the prompt rules cover the rest. Git commands and non-script files are not
# inspected; comments are removed first and, except for the process-name check, string contents are
# blanked. Like the checks above, any internal failure lets the call through.
function Get-Block([string]$s, [int]$open) {
  # $open is the index of a "{"; returns the text up to its matching "}" (or to the end).
  $depth = 0
  for ($i = $open; $i -lt $s.Length; $i++) {
    $ch = $s[$i]
    if ($ch -eq '{') { $depth++ }
    elseif ($ch -eq '}') { $depth--; if ($depth -eq 0) { return $s.Substring($open, $i - $open + 1) } }
  }
  return $s.Substring($open)
}
$pptDeny = $null
if (-not $blocked -and ($Mode -eq 'member' -or $Mode -eq 'ppt') -and $input0) {
  try {
    $tool = [string]$payload.tool_name
    $parts = @()
    if ($tool -match '^(Bash|PowerShell)$') {
      $cmd = [string]$input0.command
      if ($cmd -and $cmd -notmatch '^\s*git(\.exe)?\s') { $parts += $cmd }
    } else {
      $file = [string]$input0.file_path
      if (-not $file) { $file = [string]$input0.filePath }
      if ($file -match '(?i)\.(ps1|psm1|py|pyw|vbs|vba|bas|js|cjs|mjs|bat|cmd)$') {
        foreach ($name in @('content', 'new_string')) { $v = $input0.$name; if ($v) { $parts += [string]$v } }
        if ($input0.edits) { foreach ($e in @($input0.edits)) { if ($e.new_string) { $parts += [string]$e.new_string } } }
      }
    }
    $raw = $parts -join "`n"
    if ($raw -match '(?i)powerpoint|powerpnt') {
      # Comments: PowerShell block comments, then "#" line comments (only at line start or after
      # whitespace, so "$#" and "a#b" stay) and VBScript "'" / REM lines.
      $code = [regex]::Replace($raw, '(?s)<#.*?#>', '')
      $code = [regex]::Replace($code, '(?m)(^|\s)#.*$', '$1')
      $code = [regex]::Replace($code, "(?mi)^\s*('|REM\b).*$", '')
      # String contents blanked for the COM checks: a message that says Quit or Close is not code.
      $bare = [regex]::Replace($code, '"(?:[^"\\`\r\n]|\\.|`.)*"', '""')
      $bare = [regex]::Replace($bare, "'[^'\r\n]*'", "''")
      $what = $null
      # 1) Ending PowerPoint by process name (strings kept: subprocess.run(["taskkill", ...]) counts).
      $kill = '(?i)(taskkill|Stop-Process|\bspps\b|pskill|\bkill\b)[^\r\n]{0,160}powerpnt|powerpnt[^\r\n]{0,160}(Stop-Process|\bspps\b|taskkill|\.Kill\s*\(|\.Terminate\s*\(|\bcall\s+terminate\b|\bdelete\b)'
      if ($code -match $kill) { $what = 'ends the PowerPoint process by name' }
      # 2) Quit on a PowerPoint application object. New-Object / Dispatch / CreateObject usually hand
      #    back the instance the user is already working in, just like GetActiveObject / GetObject, so
      #    Quit closes all the user's decks. It is let through only when the script checks earlier
      #    that no presentation is open (Presentations.Count is 0, or len(...Presentations) == 0).
      if (-not $what) {
        $empty = '(?i)Presentations\.Count\s*(-eq\s*0|-lt\s*1|-le\s*0|==\s*0|<\s*1|<=\s*0|=\s*0)\b|\bnot\s+[\w.$]*Presentations\.Count\b|len\s*\(\s*[\w.]*Presentations\s*\)\s*(==\s*0|<\s*1)'
        foreach ($line in ($code -split "`n")) {
          if ($line -notmatch '(?i)PowerPoint') { continue }
          foreach ($m in [regex]::Matches($line, '(?i)\$?(\w+)\s*=\s*[^=\r\n]*?\b(Get(?:Active)?Object|New-Object|Dispatch(?:Ex)?|CreateObject|EnsureDispatch)\b')) {
            $q = [regex]::Match($bare, '(?i)(^|[^\w$])\$?' + [regex]::Escape($m.Groups[1].Value) + '\s*\.Quit\b')
            if ($q.Success -and $bare.Substring(0, $q.Index) -notmatch $empty) { $what = 'quits PowerPoint without first checking that no presentation is open (the instance is usually the one the user is working in)'; break }
          }
          if ($what) { break }
        }
      }
      # 3) Walking the Presentations collection and closing items inside the loop.
      if (-not $what) {
        foreach ($m in [regex]::Matches($bare, '(?i)foreach\s*\(\s*\$(\w+)\s+in\s+[^\r\n{]*Presentations[^\r\n{]*\)\s*(?=\{)')) {
          $body = Get-Block $bare ($m.Index + $m.Length)
          if ($body -match ('(?i)\$' + [regex]::Escape($m.Groups[1].Value) + '\s*\.Close\b')) { $what = 'closes every presentation in the Presentations collection'; break }
        }
      }
      if (-not $what) {
        foreach ($m in [regex]::Matches($bare, '(?i)Presentations[^|\r\n]*\|\s*(?:ForEach-Object|foreach|%)\s*(?=\{)')) {
          $body = Get-Block $bare ($m.Index + $m.Length)
          if ($body -match '(?i)\$(_|PSItem)\s*\.Close\b') { $what = 'closes every presentation in the Presentations collection'; break }
        }
      }
      if (-not $what) {
        $lines = $bare -split "`n"
        for ($i = 0; $i -lt $lines.Length -and -not $what; $i++) {
          $m = [regex]::Match($lines[$i], '(?i)^(\s*)for\s+([\w\s,]+?)\s+in\s+.*Presentations.*:\s*$')
          if (-not $m.Success) { continue }
          $indent = $m.Groups[1].Value.Length
          $vars = @($m.Groups[2].Value -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
          for ($k = $i + 1; $k -lt $lines.Length -and -not $what; $k++) {
            $l = $lines[$k]
            if ($l -match '^\s*$') { continue }
            if (($l -replace '\S.*$', '').Length -le $indent) { break }
            foreach ($v in $vars) { if ($l -match ('(?i)(^|[^\w])' + [regex]::Escape($v) + '\s*\.Close\b')) { $what = 'closes every presentation in the Presentations collection' } }
          }
        }
      }
      if (-not $what) {
        foreach ($m in [regex]::Matches($bare, '(?is)\bFor\s+Each\s+(\w+)\s+In\s+[^\r\n]*Presentations(.*?)\bNext\b')) {
          if ($m.Groups[2].Value -match ('(?i)\b' + [regex]::Escape($m.Groups[1].Value) + '\s*\.Close\b')) { $what = 'closes every presentation in the Presentations collection'; break }
        }
      }
      # Closing by index inside a loop (while Count > 0 { Item(1).Close }), and the active presentation.
      if (-not $what -and $bare -match '(?i)Presentations\s*(\.Item\s*)?[\(\[][^\)\]\r\n]*[\)\]]\s*\.Close\b' -and $bare -match '(?i)\b(while|for|foreach|do|until)\b') { $what = 'closes presentations one by one by index' }
      if (-not $what -and $bare -match '(?i)ActivePresentation\s*\.Close\b') { $what = 'closes the active presentation, which is the one the user is looking at' }
      if ($what) {
        $pptDeny = "Refused by AI Hub: this step $what. PowerPoint has only one instance per user, so this would close the user's own open presentations and lose their unsaved changes. " +
          "Rewrite the step and run it again: open your own file with `$mine = `$app.Presentations.Open(path, -1, 0, 0) (reuse it instead if the user already has the same FullName open), and close only `$mine; " +
          "do not quit PowerPoint (New-Object / Dispatch usually return the instance the user is working in) unless this run started the process and Presentations.Count is 0, checked right before Quit; never end POWERPNT by process name and never close presentations you did not open. " +
          "Finished slides are previewed by the Hub, so you do not need PowerPoint to check them. If the file is locked because the user has it open, save under a new file name or tell the user (in Chinese) to close it."
      }
    }
  } catch { $pptDeny = $null }
}
if ($pptDeny) {
  try {
    $err = [Console]::OpenStandardError()
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($pptDeny)
    $err.Write($bytes, 0, $bytes.Length)
    $err.Flush()
  } catch { }
  exit 2
}

if (-not $blocked -and $Mode -eq 'member' -and $rawBytes) {
  $deny = $null
  try {
    $port = $env:CLAUDE_HUB_PORT
    $sid = $env:CLAUDE_HUB_SESSION_ID
    if ($port -and $sid) {
      $request = [System.Net.HttpWebRequest]::Create("http://127.0.0.1:$port/api/member-guard")
      $request.Method = 'POST'
      $request.Proxy = $null
      $request.Timeout = 15000
      $request.ReadWriteTimeout = 15000
      $request.ContentType = 'application/json; charset=utf-8'
      $request.Headers.Add('X-Hub-Session', [string]$sid)
      $request.Headers.Add('X-Hub-Token', [string]$env:CLAUDE_HUB_TOKEN)
      $request.ContentLength = $rawBytes.Length
      $out = $request.GetRequestStream()
      $out.Write($rawBytes, 0, $rawBytes.Length)
      $out.Close()
      $response = $request.GetResponse()
      $reader = New-Object System.IO.StreamReader($response.GetResponseStream(), [System.Text.Encoding]::UTF8)
      $verdict = $reader.ReadToEnd() | ConvertFrom-Json
      $reader.Close(); $response.Close()
      if ([string]$verdict.decision -eq 'deny') {
        $deny = [string]$verdict.reason
        if (-not $deny) { $deny = 'Refused by AI Hub (team member guard); the team lead has been told.' }
      }
    }
  } catch { $deny = $null }
  if (-not $deny) { exit 0 }
  try {
    $err = [Console]::OpenStandardError()
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($deny)
    $err.Write($bytes, 0, $bytes.Length)
    $err.Flush()
  } catch { }
  exit 2
}
if (-not $blocked) { exit 0 }
try {
  $first = [string]$roots[0]
  $msg = "Refused by AI Hub: this session may only change files inside its work folder ($first). '$blocked' is outside it. Do not try another way (shell commands, scripts or copies) to change files outside the work folder; tell the user which file you wanted to change and why."
  $err = [Console]::OpenStandardError()
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($msg)
  $err.Write($bytes, 0, $bytes.Length)
  $err.Flush()
} catch { }
exit 2
