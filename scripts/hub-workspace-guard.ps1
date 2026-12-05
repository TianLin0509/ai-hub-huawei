# AI Hub workspace guard: synchronous PreToolUse hook for Claude Code / CodeAgent.
# Registered only through the per-session --settings overlay that the Hub writes
# when the user ticks "only let the AI change files inside the work folder"
# (core/workspace-guard.js). It never touches the user's own settings.json.
#
# Argument 1: base64 (UTF-8) JSON array of allowed root folders.
# Reads the hook payload from stdin; for file-editing tools whose target path is
# outside every allowed root it writes the reason to stderr and exits 2, which
# Claude Code treats as "block this tool call" even in bypassPermissions mode.
# The work-folder check does not inspect shell commands (Windows has no sandbox for
# them); the PowerPoint check below does.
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
# below, without asking the Hub; "member" runs it as well. "pptall" (every other
# session, 2026-12-05) runs the same check but refuses only what it can see: a step
# whose files it cannot fully read (too many, too large, encoded, unreadable, a local
# program) is let through, since an ordinary session runs big projects.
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
$preWhat = $null
# Script files a command runs are read and checked too (two levels deep: a .bat that calls a .py, a .py
# that imports a local module). Only files the command executes are read: rm / cat / type of a script
# is not a run. .vbe and .jse are encoded and cannot be read, so running them is refused; a script that
# is too large or cannot be read is refused as well, never let through unchecked.
$scriptExt = 'ps1|psm1|py|pyw|vbs|vba|bas|js|cjs|mjs|bat|cmd|wsf|hta|vbe|jse'
$executor = '(?i)^(?:&|\.|call|start|start-process|saps|invoke-item|ii|cmd|cmd\.exe|powershell|powershell\.exe|pwsh|pwsh\.exe|python[0-9.]*|python[0-9.]*\.exe|py|py\.exe|pythonw|pythonw\.exe|cscript|cscript\.exe|wscript|wscript\.exe|mshta|mshta\.exe|node|node\.exe|bash|sh|iex|invoke-expression|pytest|pytest.exe|jest|mocha|vitest|npx|deno|bun|tsx|ts-node)$'
function Read-ScriptText([string]$path) {
  $bytes = [System.IO.File]::ReadAllBytes($path)
  if ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE) { return [System.Text.Encoding]::Unicode.GetString($bytes, 2, $bytes.Length - 2) }
  # UTF-16LE without a BOM: most odd bytes are zero.
  $sample = [Math]::Min($bytes.Length, 512); $zeros = 0
  for ($i = 1; $i -lt $sample; $i += 2) { if ($bytes[$i] -eq 0) { $zeros++ } }
  if ($sample -ge 8 -and $zeros * 4 -ge $sample) { return [System.Text.Encoding]::Unicode.GetString($bytes) }
  $text = [System.Text.Encoding]::UTF8.GetString($bytes)
  if ($text.IndexOf([char]0xFFFD) -ge 0) { $text += "`n" + [System.Text.Encoding]::Default.GetString($bytes) }
  return $text
}
function Resolve-ScriptFile([string]$f, [string[]]$bases) {
  $f = $f.Trim()
  if ($f -match '^-[\w-]+:(.+)$') { $f = $Matches[1] }   # powershell -File:bad.ps1
  if ($f -match '^/([a-zA-Z])/(.*)$') { $f = $Matches[1] + ':\' + $Matches[2] }
  if (-not $f -or $f -match '^[-/]' -or $f -match '[*?<>|]') { return $null }
  $names = @($f)
  if ($f -notmatch '\.[A-Za-z0-9]{1,4}$') { foreach ($e in @('.bat', '.cmd', '.ps1', '.py')) { $names += $f + $e } }   # cmd /c bad
  foreach ($b in $bases) {
    foreach ($n in $names) {
      try {
        $p = if (Test-Absolute $n) { $n } else { [System.IO.Path]::Combine($b, $n) }
        $p = [System.IO.Path]::GetFullPath($p)
        if ([System.IO.File]::Exists($p)) { return $p }
      } catch { }
    }
  }
  return $null
}
$testName = '(?i)[._-](test|spec)\.[cm]?[jt]s$|^test_[^\\/]*\.py$|_test\.py$'
$script:testRun = $false
# Tracked files are listed once per folder with one git call that may take at most 3 seconds (AG review P2-8:
# one git per file, without a time limit, made a step with 25 test files slow); git missing or slow = not tracked.
$script:trackedByDir = @{}
function Test-RepoTestFile([string]$path) {
  if ([System.IO.Path]::GetFileName($path) -notmatch $testName) { return $false }
  try {
    $dir = [System.IO.Path]::GetDirectoryName($path)
    $key = $dir.ToLower()
    if (-not $script:trackedByDir.ContainsKey($key)) {
      $set = @{}
      $psi = New-Object System.Diagnostics.ProcessStartInfo('git', 'ls-files -z -- .')
      $psi.WorkingDirectory = $dir; $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
      $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
      $proc = [System.Diagnostics.Process]::Start($psi)
      $read = $proc.StandardOutput.ReadToEndAsync()
      if ($proc.WaitForExit(3000) -and $proc.ExitCode -eq 0) {
        foreach ($n in $read.Result.Split([char]0)) { if ($n) { $set[$n.Replace('/', '\').ToLower()] = $true } }
      } else { try { $proc.Kill() } catch { } }
      $script:trackedByDir[$key] = $set
    }
    return $script:trackedByDir[$key].ContainsKey([System.IO.Path]::GetFileName($path).ToLower())
  } catch { return $false }
}
# The guard's own files (review r4 P2, tightened in r5): they hold every dangerous pattern as data.
#   - scripts\hub-workspace-guard.ps1: only a copy whose bytes are identical (SHA-256) to the guard running now;
#   - its tests (tests\unit-ppt-powerpoint-guard / ppt-guard-false-positives / workspace-guard /
#     member-guard-service .test.js): only in a git work tree whose scripts\hub-workspace-guard.ps1 is identical
#     to the running guard, the test committed in HEAD and unchanged from HEAD.
# An empty core\workspace-guard.js plus PowerPoint-closing code under one of these names therefore earns nothing.
$guardOwn = '(?i)\\scripts\\hub-workspace-guard\.ps1$|\\tests\\unit-(ppt-powerpoint-guard|ppt-guard-false-positives|workspace-guard|member-guard-service)\.test\.js$'
$script:runningGuardHash = $null
function Get-FileSha([string]$path) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($sha.ComputeHash([System.IO.File]::ReadAllBytes($path))) } finally { $sha.Dispose() }
}
function Invoke-GitQuick([string]$dir, [string]$arguments) {
  # git with a 3-second limit; $null when git is missing, slow or fails.
  $psi = New-Object System.Diagnostics.ProcessStartInfo('git', $arguments)
  $psi.WorkingDirectory = $dir; $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
  $proc = [System.Diagnostics.Process]::Start($psi)
  $read = $proc.StandardOutput.ReadToEndAsync()
  if ($proc.WaitForExit(3000) -and $proc.ExitCode -eq 0) { return $read.Result }
  try { $proc.Kill() } catch { }
  return $null
}
function Test-GuardOwnFile([string]$path) {
  try {
    $full = [System.IO.Path]::GetFullPath($path)
    if ($full -notmatch $guardOwn) { return $false }
    if (-not $script:runningGuardHash) { $script:runningGuardHash = Get-FileSha $PSCommandPath }
    $root = [System.IO.Path]::GetDirectoryName([System.IO.Path]::GetDirectoryName($full))
    $guardCopy = [System.IO.Path]::Combine($root, 'scripts', 'hub-workspace-guard.ps1')
    if (-not [System.IO.File]::Exists($guardCopy) -or (Get-FileSha $guardCopy) -ne $script:runningGuardHash) { return $false }
    if ($full -match '(?i)\\scripts\\hub-workspace-guard\.ps1$') { return $true }
    $dir = [System.IO.Path]::GetDirectoryName($full); $name = [System.IO.Path]::GetFileName($full)
    $inHead = Invoke-GitQuick $dir ('ls-tree --name-only HEAD -- "' + $name + '"')
    if (-not $inHead -or $inHead.Trim() -ne $name) { return $false }
    $changed = Invoke-GitQuick $dir ('status --porcelain -- "' + $name + '"')
    return ($null -ne $changed -and -not $changed.Trim())
  } catch { return $false }
}
function Add-ScriptFile([string]$f, [string[]]$bases, [int]$depth = 0) {
  # Only script files are read (AG review P0-1): a deck, picture, log or other argument is data, not code.
  # ($script:anyExt: text piped into iex / Invoke-Expression is code whatever the file is called.)
  if ($f.Trim() -notmatch "(?i)\.(?:$scriptExt)$" -and $depth -eq 0 -and -not $script:bareScript -and -not $script:anyExt) { return }
  $p = Resolve-ScriptFile $f $bases
  if (-not $p) { return }
  if ($script:seenFiles.ContainsKey($p.ToLower())) { return }
  $fi = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
  if (-not $fi -or $fi.PSIsContainer) { return }
  if (-not $script:anyExt -and $fi.Extension -notmatch "(?i)^\.(?:$scriptExt)$") { return }
  # A repository's own test files hold dangerous lines as test data. They are skipped only while the step
  # runs a test framework (node --test, npm test, pytest, python -m unittest ...) and the file is tracked
  # by git; a test_x.py the session just wrote, or one run directly, is checked like any script.
  # Skipped files do not count towards the limit below (node --test with 25 repository tests is fine).
  if ($script:testRun -and (Test-RepoTestFile $fi.FullName)) { return }
  # This guard's own script and tests hold every dangerous pattern as data (review r4 P2).
  if (Test-GuardOwnFile $fi.FullName) { return }
  if ($script:seenFiles.Count -ge 24) { $script:preWhat = 'runs more script files than can be checked in one step; run them one at a time'; return }
  $script:seenFiles[$p.ToLower()] = $true
  if ($fi.Extension -match '(?i)^\.(vbe|jse)$') { $script:preWhat = "runs an encoded script ($($fi.Name)) whose code cannot be checked"; return }
  if ($fi.Length -gt 1048576) { $script:preWhat = "runs a script file over 1 MB ($($fi.Name)) that cannot be checked; split it into smaller files"; return }
  $text = $null
  try { $text = Read-ScriptText $fi.FullName } catch { $script:preWhat = "runs a script file ($($fi.Name)) that could not be read for checking"; return }
  $script:parts += $text
  if ($depth -ge 2) { return }
  # One more level: files the script itself runs or imports, looked up next to it.
  $dir = $fi.DirectoryName
  foreach ($m in [regex]::Matches($text, "(?i)[\w./\\:-]+\.(?:$scriptExt)\b")) { Add-ScriptFile $m.Value @($dir) ($depth + 1) }
  if ($fi.Extension -match '(?i)^\.pyw?$') {
    # import a, b as c / from pkg.mod import x: every module named, as mod.py or pkg\__init__.py.
    foreach ($m in [regex]::Matches($text, '(?m)^\s*(?:from\s+([\w.]+)\s+import|import\s+([^\r\n#;]+))')) {
      $mods = if ($m.Groups[1].Success) { @($m.Groups[1].Value) } else { @($m.Groups[2].Value -split ',' | ForEach-Object { ($_.Trim() -split '\s+')[0] }) }
      foreach ($mod in $mods) {
        if ($mod -notmatch '^[\w.]+$') { continue }
        $rel = $mod.Replace('.', '\')
        Add-ScriptFile ($rel + '.py') @($dir) ($depth + 1)
        Add-ScriptFile ($rel + '\__init__.py') @($dir) ($depth + 1)
      }
    }
  }
}
# A command line: split into steps (&&, ||, ;, |, newlines), follow "cd dir" for later steps, and for
# every step whose first word runs code, read every existing file named in that step (quotes removed,
# so cmd /c "python bad.py" and Start-Process -ArgumentList '-File bad.ps1' are seen). A step whose first
# word is itself a script file (.\x.ps1, x.bat) counts too. python -m pkg.mod reads pkg\mod.py.
function Add-CommandFiles([string]$cmd, [string]$base) {
  $bases = @($base)
  foreach ($step in [regex]::Split($cmd, '&&|\|\||[;|\r\n]')) {
    $words = @(([regex]::Replace($step, '[\"''`()]', ' ')).Trim() -split '\s+' | Where-Object { $_ })
    if ($words.Count -eq 0) { continue }
    # Quoted paths with spaces ("D:\my files\x.py") are kept whole as well.
    $quoted = @([regex]::Matches($step, '"([^"\r\n]+)"|''([^''\r\n]+)''') | ForEach-Object { if ($_.Groups[1].Success) { $_.Groups[1].Value } else { $_.Groups[2].Value } } | Where-Object { $_ -match '\s' })
    # cd dir, cd "my dir", cd /d "D:\my dir", Set-Location -Path 'x'.
    $cdm = [regex]::Match($step, '(?i)^\s*(?:cd|chdir|set-location|sl|pushd)(?:\s+/d)?(?:\s+-(?:Path|LiteralPath))?\s+(?:"([^"\r\n]+)"|''([^''\r\n]+)''|(\S+))')
    if ($cdm.Success) {
      $t = $cdm.Groups[1].Value; if (-not $t) { $t = $cdm.Groups[2].Value }; if (-not $t) { $t = $cdm.Groups[3].Value }
      if ($t -match '^/([a-zA-Z])/(.*)$') { $t = $Matches[1] + ':\' + $Matches[2] }
      try { $nb = if (Test-Absolute $t) { $t } else { [System.IO.Path]::Combine($bases[0], $t) }; $bases = @([System.IO.Path]::GetFullPath($nb)) + $bases } catch { }
      continue
    }
    $first = $words[0]
    $script:testRun = (($first -match '(?i)^node(\.exe)?$' -and ($words -contains '--test')) -or
      ($first -match '(?i)^(npm|pnpm|yarn)(\.cmd)?$' -and ($words -contains 'test')) -or
      ($first -match '(?i)^npx(\.cmd)?$' -and $words.Count -ge 2 -and $words[1] -match '(?i)^(jest|mocha|vitest)$') -or
      ($first -match '(?i)^pytest(\.exe)?$') -or
      ($first -match '(?i)^(python[0-9.]*|py)(\.exe)?$' -and $words.Count -ge 3 -and $words[1] -eq '-m' -and $words[2] -match '(?i)^(pytest|unittest)$'))
    # Only a step that runs code is read (AG review P0-1): the first word is an interpreter / launcher, or is
    # itself a script or program. "cp bad.py .", "grep start big.log", "rm -f tool.exe" run nothing.
    $runs = $first -match $executor -or $first -match "(?i)\.(?:$scriptExt|exe)$" -or
      ($words.Count -ge 3 -and $first -match '^\$[\w:]+$' -and $words[1] -eq '=' -and $words[2] -match $executor)   # $r = & python x.py
    if (-not $runs) { continue }
    # A program built by the session (not under Windows / Program Files) is scanned for the PowerPoint
    # ProgID next to Quit / Close: its code cannot be read, and that pair has no other use. Only the program
    # the step runs: the first word, or the word right after a launcher (& x.exe, start x.exe, cmd /c x.exe).
    if ($Mode -ne 'pptall') {
      $ran = @($first)
      # (cmd /c start /b x.exe: launchers and their switches are skipped to reach the program.)
      if ($first -match $executor) { $k = 1; while ($k -lt $words.Count -and ($words[$k] -match '^[-/]' -or $words[$k] -match $executor)) { $k++ }; if ($k -lt $words.Count) { $ran += $words[$k] } }
      foreach ($w in $ran) {
        if ($w -notmatch '(?i)\.exe$') { continue }
        $exe = Resolve-ScriptFile $w $bases
        if (-not $exe -or $exe -match '(?i)^[A-Z]:\\(Windows|Program Files|Program Files \(x86\)|ProgramData)\\') { continue }
        try {
          $fi = Get-Item -LiteralPath $exe -Force
          if ($fi.Length -le 20971520) {
            $bytes = [System.IO.File]::ReadAllBytes($exe)
            $text = [System.Text.Encoding]::ASCII.GetString($bytes) + [System.Text.Encoding]::Unicode.GetString($bytes)
            if ($text -match '(?i)PowerPoint\.Application|POWERPNT' -and $text -match '(?i)(?<![A-Za-z])(Quit|Close|Terminate|Kill)(?![A-Za-z])') { $script:preWhat = "runs a program ($($fi.Name)) that drives PowerPoint and can quit or close it; its code cannot be checked" }
          }
        } catch { }
      }
    }
    for ($i = 0; $i -lt $words.Count; $i++) {
      $w = $words[$i]
      if ($w -match $executor) { continue }
      # python -m mod / -mmod (no space) / -m pkg.sub: mod.py, or a package's __main__.py / __init__.py, at any
      # depth of dots. What that module imports is read one level further (Add-ScriptFile). Not covered here:
      # modules found through a parent folder or sys.path, and python -c "...": the inline code itself is checked.
      $mod = if ($i -gt 0 -and $words[$i - 1] -eq '-m' -and $w -match '^[\w.]+$') { $w } elseif ($w -match '^-m([A-Za-z_][\w.]*)$') { $Matches[1] } else { $null }
      if ($mod) {
        $rel = $mod.Replace('.', '\')
        foreach ($c in @(($rel + '.py'), ($rel + '\__main__.py'), ($rel + '\__init__.py'))) { Add-ScriptFile $c $bases }
        continue
      }
      # cmd /c bad, powershell -File bad: a script named without its extension.
      $script:bareScript = ($i -gt 0 -and $words[$i - 1] -match '(?i)^(/c|/k|-File|-f)$')
      # The file an interpreter runs is code whatever it is called (python payload.txt): the first word after
      # the interpreter and its switches. Later arguments (python export.py deck.pptx) are data.
      # Not after a launcher that opens a document (start / Start-Process / ii / explorer deck.pptx): that opens it.
      $opener = @($words[0..$i] | Where-Object { $_ -match '(?i)^(start|start-process|saps|ii|invoke-item|explorer(\.exe)?)$' }).Count -gt 0
      $script:anyExt = (-not $opener -and $w -notmatch '^[-/]' -and $first -match $executor -and @($words[1..$i] | Where-Object { $_ -notmatch '^[-/]' -and $_ -notmatch $executor }).Count -eq 1 -and $i -gt 0)
      Add-ScriptFile $w $bases
      $script:bareScript = $false; $script:anyExt = $false
    }
    foreach ($w in $quoted) { Add-ScriptFile $w $bases }
  }
}
# Base64 payloads (powershell -EncodedCommand, FromBase64String('...'), b64decode('...')) are decoded and
# checked like plain code; PowerShell's -EncodedCommand is UTF-16LE, the rest are tried as UTF-8 too.
function Add-Decoded([string]$b64) {
  try {
    $bytes = [Convert]::FromBase64String(($b64 -replace '\s', ''))
    $script:parts += [System.Text.Encoding]::Unicode.GetString($bytes)
    $script:parts += [System.Text.Encoding]::UTF8.GetString($bytes)
  } catch { }
}
if (-not $blocked -and ($Mode -eq 'member' -or $Mode -eq 'ppt' -or $Mode -eq 'pptall') -and $input0) {
  try {
    $tool = [string]$payload.tool_name
    $script:parts = @()
    $script:seenFiles = @{}
    $base = [string]$payload.cwd
    if (-not $base) { $base = (Get-Location).Path }
    if ($tool -match '^(Bash|PowerShell|shell|exec_command|local_shell)$') {
      $cmd = [string]$input0.command
      if (-not $cmd -and $input0.cmd) { $cmd = [string]$input0.cmd }
      if ($cmd) {
        # git is checked too (aliases and hooks can run anything); only the commit message text is
        # dropped, so a message that talks about PowerPoint is not mistaken for code.
        if ($cmd -match '^\s*git(\.exe)?\s') {
          # Escaped quotes inside the message (git commit -m "fix \"x\"") stay part of the message (AG review P1-5).
          $cmd = [regex]::Replace($cmd, '(?i)(\s(-m|--message)(\s+|=))("(?:[^"\\]|\\.)*"|''[^'']*''|\S+)', '$1""')
        }
        # Search steps only read text (rg taskkill src, grep -n POWERPNT x.ps1, git log -S Quit): the words they
        # look for are not commands, so those steps are left out of the check (AG review P1-5).
        $pieces = [regex]::Split($cmd, '(&&|\|\||[;|\r\n])')
        for ($k = 0; $k -lt $pieces.Count; $k++) {
          if ($pieces[$k] -match '(?i)^\s*(rg|grep|egrep|fgrep|findstr|Select-String|sls|ag|ack)(\.exe)?(\s|$)|^\s*git(\.exe)?\s+(log|grep|show|diff|blame)(\s|$)') { $pieces[$k] = '' }
        }
        $script:parts += ($pieces -join '')
        Add-CommandFiles $cmd $base
        # Get-Content / gc / cat / type <file> piped or passed to iex / Invoke-Expression, any extension.
        if ($cmd -match '(?i)\b(iex|Invoke-Expression)\b') {
          foreach ($m in [regex]::Matches($cmd, '(?i)\b(?:Get-Content|gc|cat|type)\s+(?:-(?:Raw|LiteralPath|Path)\s+)*(?:"([^"\r\n]+)"|''([^''\r\n]+)''|([^\s"''|;&<>()]+))')) {
            $f = $m.Groups[1].Value; if (-not $f) { $f = $m.Groups[2].Value }; if (-not $f) { $f = $m.Groups[3].Value }
            $script:anyExt = $true; Add-ScriptFile $f @($base); $script:anyExt = $false
          }
        }
      }
    } else {
      $file = [string]$input0.file_path
      if (-not $file) { $file = [string]$input0.filePath }
      # Editing a test file the repository already tracks is allowed (its samples are test data); a new
      # test_x.py written by the session is checked like any script. In an ordinary session (pptall) writing a
      # file is not running it: the script is checked when a later step runs it (review r4 P3).
      if ($Mode -ne 'pptall' -and $file -match "(?i)\.($scriptExt)$" -and -not ([System.IO.File]::Exists($file) -and ((Test-RepoTestFile $file) -or (Test-GuardOwnFile $file)))) {
        foreach ($name in @('content', 'new_string')) { $v = $input0.$name; if ($v) { $script:parts += [string]$v } }
        if ($input0.edits) { foreach ($e in @($input0.edits)) { if ($e.new_string) { $script:parts += [string]$e.new_string } } }
      }
    }
    # One-line wrappers put the whole script inside quotes (powershell -Command '...', python -c "...");
    # the quote blanking below is meant for message text, so take the script out of its quotes first and
    # check it as code. Shell escapes are undone: '' and '\'' in single quotes, \$ \" \\ in double quotes.
    $unwrapPattern = @'
(?is)\b(?:powershell|pwsh|python[0-9.]*|py|cmd)(?:\.exe)?\b[^\r\n|;&]*?\s(?:-c|-co\w*|/c|/k)(?::|\s*)(?:'((?:'\\''|''|[^'])*)'|"((?:\\.|[^"\\])*)")
'@
    # -c"..." (no space), -com / -Command: prefixes, cmd /c "..."; nested wrappers are taken out in up to
    # three passes (cmd /c "powershell -Command \"...\"").
    $pending = @($script:parts)
    for ($pass = 0; $pass -lt 3 -and $pending.Count -gt 0; $pass++) {
      $next = @()
      foreach ($text in $pending) {
        foreach ($m in [regex]::Matches([string]$text, $unwrapPattern.Trim())) {
          if ($m.Groups[1].Success) { $next += $m.Groups[1].Value.Replace("'\''", "'").Replace("''", "'") }
          elseif ($m.Groups[2].Success) { $next += [regex]::Replace($m.Groups[2].Value, '\\([\\"$`])', '$1') }
        }
      }
      $script:parts += $next
      foreach ($t in $next) { Add-CommandFiles $t $base }   # files the unwrapped script runs
      $pending = $next
    }
    $joined = $script:parts -join "`n"
    foreach ($m in [regex]::Matches($joined, '(?i)-e(?:nc(?:odedcommand)?|c)?\s+([A-Za-z0-9+/]{16,}={0,2})(?=$|[\s"''])')) { Add-Decoded $m.Groups[1].Value }
    foreach ($m in [regex]::Matches($joined, '(?i)(?:FromBase64String|b64decode|decodebytes|atob)\s*\(\s*[bru]?["'']([A-Za-z0-9+/=\s]{16,})["'']')) { Add-Decoded $m.Groups[1].Value }
    $raw = $script:parts -join "`n"
    # Split names put back together: 'POWER' + 'PNT', "Power" + "Point.Application", "POWER" & "PNT";
    # cmd's caret escapes dropped: task^kill, POWER^PNT.
    $raw = [regex]::Replace($raw, '(["''])\s*[+&.]\s*\1', '')
    $raw = [regex]::Replace($raw, '\^(?=[A-Za-z0-9.])', '')
    # "Could not check it all" refuses only in PPT page sessions and for team members; an ordinary session
    # (pptall) runs big projects (python main.py with 30 local modules, a 1 MB bundle) and is let through.
    $what = if ($Mode -eq 'pptall') { $null } else { $preWhat }
    # Words that end a process. A bare wmic (a query) or .terminate() (a script ending its own child) is not
    # one of them (AG review P1-5); wmic ... delete / call terminate is.
    $killWord = '(?i)\b(taskkill|Stop-Process|spps|pskill|TerminateProcess)\b|\bwmic\b[^\r\n]*\b(delete|terminate)\b|\.CloseMainWindow\s*\(|\bos\.kill\s*\(|\bkill\s+(-\S+\s+)*[$%\d]|Invoke-CimMethod[^\r\n]*Terminate|\bcall\s+terminate\b'
    # Wildcard process names that cover PowerPoint: taskkill /im power*, Stop-Process -Name pow*,
    # Get-Process p* | Stop-Process, taskkill /fi "imagename eq power*". -Name counts only on a process
    # command (Get-ChildItem -Name *.exe lists files). Runs of * are collapsed so the match cannot blow up.
    if (-not $what) {
      foreach ($m in [regex]::Matches($raw, '(?i)(?:/im\s+|imagename\s+eq\s+|\b(?:Get-Process|gps|Stop-Process|spps)\b[^;|\r\n]{0,80}?-Name\s+|\b(?:Get-Process|gps|ps|Stop-Process|spps|kill)\s+)["'']?([A-Za-z0-9_.]*[*?][A-Za-z0-9_.*?]{0,40})')) {
        $glob = [regex]::Replace($m.Groups[1].Value, '\*+', '*')
        $pat = '^' + [regex]::Escape($glob).Replace('\*', '.*').Replace('\?', '.') + '$'
        if ('POWERPNT' -match $pat -or 'POWERPNT.EXE' -match $pat) {
          if ($raw -match $killWord -or $raw -match '(?i)\.(kill|terminate)\s*\(') { $what = 'ends processes by a wildcard name that matches PowerPoint'; break }
        }
      }
    }
    # Ending processes picked by window title (taskkill /FI "WINDOWTITLE eq *PowerPoint*", MainWindowTitle -like).
    if (-not $what -and $raw -match '(?i)(WINDOWTITLE|MainWindowTitle)[^\r\n]*PowerPoint|PowerPoint[^\r\n]*(WINDOWTITLE|MainWindowTitle)' -and ($raw -match $killWord -or $raw -match '(?i)\.(kill|terminate)\s*\(')) {
      $what = 'ends processes picked by a window title that matches PowerPoint'
    }
    if ($what -or $raw -match '(?i)powerpoint|powerpnt|ActiveXObject') {
      # Comments: PowerShell block comments, whole-line "#" comments and VBScript "'" / REM lines. A "#"
      # after code is left alone: inside a string it is not a comment ("a #b"; app.Quit()).
      $code = [regex]::Replace($raw, '(?s)<#.*?#>', '')
      $code = [regex]::Replace($code, '(?m)^\s*#.*$', '')
      $code = [regex]::Replace($code, "(?mi)^\s*('|REM\b).*$", '')
      # Python docstrings / triple-quoted text and JavaScript comments: prose that mentions PowerPoint is not code.
      $code = [regex]::Replace($code, '(?s)""".*?"""|''''''.*?''''''', '')
      $code = [regex]::Replace($code, '(?s)/\*.*?\*/', '')
      $code = [regex]::Replace($code, '(?m)^\s*//.*$', '')
      # Trailing comments too, for deciding whether the code is about PowerPoint (driver.quit()  # PowerPoint is
      # closed elsewhere; WScript.Quit ' after PowerPoint): a comment marker after a space, no quote after it.
      $mcode = [regex]::Replace($code, '(?m)(\s)(#|//|'')[^"''\r\n]*$', '$1')
      $mentions = $mcode -match '(?i)PowerPoint|POWERPNT'
      # Quit and run-time method names count only on PowerPoint's COM object (AG review P1-5): the code names
      # the ProgID PowerPoint.Application, not just the word PowerPoint (python-pptx, prose in strings).
      $comPpt = $mcode -match '(?i)PowerPoint\s*\.\s*Application'
      # String contents blanked for the COM checks: a message that says Quit or Close is not code.
      # Single-line JavaScript template strings too.
      $bare = [regex]::Replace($code, '"(?:[^"\\`\r\n]|\\.|`.)*"', '""')
      $bare = [regex]::Replace($bare, "'[^'\r\n]*'", "''")
      $bare = [regex]::Replace($bare, '`[^`\r\n]*`', '``')
      # 1) Ending PowerPoint by process name (strings kept: subprocess.run(["taskkill", ...]) counts).
      $kill = '(?i)(taskkill|Stop-Process|\bspps\b|pskill|\bkill\b)[^\r\n]{0,160}powerpnt|\bwmic\b[^\r\n]{0,160}powerpnt[^\r\n]{0,80}\b(delete|terminate)\b|powerpnt[^\r\n]{0,160}(Stop-Process|\bspps\b|taskkill|\.Kill\s*\(|\.Terminate\s*\(|\bcall\s+terminate\b|\bdelete\b|Invoke-CimMethod|Terminate)'
      if ($code -match $kill) { $what = 'ends the PowerPoint process by name' }
      # Same, spread over several lines: the script looks up POWERPNT and ends a process by id
      # (Stop-Process -Id, taskkill /PID, os.kill, kill $p.Id), or ends process objects it got from a
      # process lookup (psutil, Get-Process, GetProcessesByName). Ending its own child (proc.kill() on a
      # subprocess it started) is fine.
      # .kill() / .terminate() count only on an object that came from the process lookup (a loop over
      # psutil.process_iter / Get-Process, or a variable assigned from it), not on the script's own child.
      $lookKill = $code -match '(?i)(Get-Process|\bgps\b|GetProcessesByName|Win32_Process)[^\r\n]*\|\s*(ForEach-Object|%|foreach)[^\r\n]*\$(_|PSItem)\.(Kill|Terminate)\s*\('
      foreach ($lm in [regex]::Matches($code, '(?im)\bfor\s+(\w+)\s+in\s+[^:\r\n]*(?:process_iter|Get-Process|GetProcessesByName|Win32_Process)|(?:^|[;\s(])\$?(\w+)\s*=\s*[^\r\n]*(?:psutil\.Process\s*\(|Get-Process|GetProcessesByName|process_iter|Win32_Process)|foreach\s*\(\s*\$(\w+)\s+in\s+[^)\r\n]*(?:Get-Process|GetProcessesByName|Win32_Process)')) {
        $lv = ''; foreach ($g in 1..3) { if ($lm.Groups[$g].Success) { $lv = $lm.Groups[$g].Value } }
        if ($lv -and $code -match ('(?i)(^|[^\w$.])\$?' + [regex]::Escape($lv) + '\s*\.\s*(kill|terminate)\s*\(')) { $lookKill = $true; break }
      }
      if (-not $what -and $code -match '(?i)powerpnt' -and ($code -match $killWord -or $lookKill)) {
        $what = 'looks up the PowerPoint process and ends a process'
      }
      # 2) Quit. New-Object / Dispatch / DispatchEx / CreateObject / ActiveXObject hand back the instance the
      #    user is working in, just like GetActiveObject, so Quit closes all the user's decks. Every Quit
      #    in the code is checked (chained, aliased, through pres.Application, VBScript With blocks). It is
      #    let through only when the script checks right before that no presentation is open, or when the
      #    object is clearly another program (Excel, Word, ...).
      if (-not $what) {
        $otherApp = '(?i)\b(Word|Excel|Outlook|Visio|Access|Publisher|MSProject|WScript|Shell|Scripting|InternetExplorer)\.\w+'
        $otherVars = @{}
        foreach ($line in ($code -split "`n")) {
          if ($line -match '(?i)PowerPoint') { continue }
          $direct = $line -match $otherApp
          foreach ($m in [regex]::Matches($line, '(?i)\$?(\w+)\s*(?::\s*[\w.\[\]]+\s*)?=\s*(.+)$')) {
            $rhs = $m.Groups[2].Value
            if ($direct) { $otherVars[$m.Groups[1].Value.ToLower()] = $true; continue }
            foreach ($v in [regex]::Matches($rhs, '\$?(\w+)')) { if ($otherVars.ContainsKey($v.Groups[1].Value.ToLower()) -and $rhs -match '(?i)New-Object|Dispatch|CreateObject|GetActiveObject|GetObject|ActiveXObject') { $otherVars[$m.Groups[1].Value.ToLower()] = $true } }
          }
        }
        # Which variables hold PowerPoint (2026-12-05 review P1-2): assigned from something that names PowerPoint
        # (Dispatch / GetActiveObject / New-Object -ComObject / CreateObject / ActiveXObject / gencache, a ProgID
        # string) or from another such variable ($p = $app.Presentations.Open(...), $t = GetTypeFromProgID($id)).
        # A Quit on a variable assigned from something else (driver = webdriver.Chrome(), root = tk.Tk(),
        # const { app } = require('electron')) is another program's, even when a docstring talks about PowerPoint.
        $assigns = New-Object System.Collections.ArrayList
        # Line breaks inside brackets are joined first, so app = (\n  Dispatch("PowerPoint.Application")\n) is one line.
        # (Only when a line ends with an open bracket; a big script without one is not walked character by character.)
        $flatText = $code
        if ($code -match '[\(\[]\s*\r?\n') {
          $flat = New-Object System.Text.StringBuilder
          $depth = 0
          foreach ($ch in $code.ToCharArray()) {
            if ($ch -eq '(' -or $ch -eq '[') { $depth++ } elseif (($ch -eq ')' -or $ch -eq ']') -and $depth -gt 0) { $depth-- }
            if ($depth -gt 0 -and ($ch -eq "`n" -or $ch -eq "`r")) { [void]$flat.Append(' ') } else { [void]$flat.Append($ch) }
          }
          $flatText = $flat.ToString()
        }
        foreach ($line in ($flatText -split "`n")) {
          foreach ($m in [regex]::Matches($line, '(?i)(?:^|[;\s(])(?:Set\s+|const\s+|let\s+|var\s+)?\$?(\w+)\s*(?::\s*[\w.\[\]]+\s*)?=(?![=~])\s*(.+)$')) { [void]$assigns.Add(@($m.Groups[1].Value.ToLower(), $m.Groups[2].Value)) }
          foreach ($m in [regex]::Matches($line, '(?i)\b(?:const|let|var)\s*[{\[]([^}\]]*)[}\]]\s*=\s*(.+)$')) {
            foreach ($n in ($m.Groups[1].Value -split '[,\s:]+')) { if ($n -match '^\w+$') { [void]$assigns.Add(@($n.ToLower(), $m.Groups[2].Value)) } }
          }
        }
        $assigned = @{}; foreach ($a in $assigns) { $assigned[$a[0]] = $true }
        $pptVars = @{}
        for ($pass = 0; $pass -lt 6; $pass++) {
          $grew = $false
          foreach ($a in $assigns) {
            if ($pptVars.ContainsKey($a[0])) { continue }
            $hit = $a[1] -match '(?i)PowerPoint\s*\.\s*Application|\bPresentations\b|ActivePresentation'
            if (-not $hit) { foreach ($v in [regex]::Matches($a[1], '\$?(\w+)')) { if ($pptVars.ContainsKey($v.Groups[1].Value.ToLower())) { $hit = $true; break } } }
            if ($hit) { $pptVars[$a[0]] = $true; $grew = $true }
          }
          if (-not $grew) { break }
        }
        # Emptiness checks: Presentations.Count compared with 0 either way round, len(...Presentations),
        # or a variable that holds Presentations.Count compared with 0.
        $countVars = @([regex]::Matches($bare, '(?i)\$?(\w+)\s*=\s*[\w.$()]*Presentations\.Count\b') | ForEach-Object { [regex]::Escape($_.Groups[1].Value) })
        $emptyParts = @('Presentations\.Count\s*(-eq\s*0|-lt\s*1|-le\s*0|==\s*0|<\s*1|<=\s*0|=\s*0)\b', '\b0\s*(-eq|==|=)\s*[\w.$()]*Presentations\.Count\b', '\bnot\s+[\w.$]*Presentations\.Count\b', '\bnot\s+[\w.$]*Presentations\b(?!\.)', 'len\s*\(\s*[\w.]*Presentations\s*\)\s*(==\s*0|<\s*1|<=\s*0)')
        foreach ($v in $countVars) { $emptyParts += "\`$?\b$v\s*(-eq\s*0|-lt\s*1|-le\s*0|==\s*0|<\s*1|<=\s*0)"; $emptyParts += "\bnot\s+$v\b" }
        $empty = '(?i)' + ($emptyParts -join '|')
        foreach ($q in [regex]::Matches($bare, '(?i)(?<recv>[\w$.]*(?:\([^()\r\n]*\))?)\s*\.Quit\b')) {
          $recv = $q.Groups['recv'].Value
          $root = ([regex]::Match($recv, '^\$?(\w+)')).Groups[1].Value.ToLower()
          if ($root -and $otherVars.ContainsKey($root) -and $recv -notmatch '(?i)\.Application\b') { continue }
          if ($recv -match '(?i)^\$?\w*(Excel|Word|Outlook|xl|wd)\w*$' -and $code -match ('(?i)\$?' + [regex]::Escape($recv.TrimStart('$')) + '\s*=.*' + $otherApp.Substring(4))) { continue }
          # Only PowerPoint's Quit: a variable that holds PowerPoint counts; one assigned from something else is
          # another program's. With no assignment in view (a function parameter, a chained factory call
          # Dispatch("PowerPoint.Application").Quit(), a VBScript With block) it counts when the code, comments
          # and docstrings removed, names PowerPoint.
          if ($recv -match '(?i)^WScript$') { continue }   # WScript.Quit ends the script itself
          $isPpt = if ($root -and $pptVars.ContainsKey($root)) { $true } elseif ($root -and $assigned.ContainsKey($root)) { $false } else { $comPpt }
          if (-not $isPpt) { continue }
          # This Quit must sit inside the if whose condition is the emptiness check (if (...Count -eq 0) { Quit },
          # if remaining == 0:\n    app.Quit(), If ... Then .Quit): from the nearest "if" before it to the Quit
          # there is the check, no closing brace and at most two line breaks.
          $before = $bare.Substring(0, $q.Index)
          $ifAt = ([regex]::Matches($before, '(?i)\bif\b') | Select-Object -Last 1)
          $guardedQuit = $false
          if ($ifAt) {
            $seg = $before.Substring($ifAt.Index)
            $guardedQuit = ($seg -match $empty) -and ($seg -notmatch '\}') -and ($seg -notmatch '(?i)\b(else|elif|ElseIf)\b') -and (([regex]::Matches($seg, "`n")).Count -le 2)
            # Across lines (Python / VBScript blocks): the Quit line must be indented deeper than the if
            # line, otherwise it is after the block ("if ...Count == 0:\n    pass\napp.Quit()").
            # (A brace block, if (...) {`n$app.Quit()`n}, is delimited by its braces; indentation does not matter.)
            if ($guardedQuit -and $seg -match "`n" -and $seg -notmatch '\{') {
              $ifLineStart = $before.LastIndexOf("`n", [Math]::Max(0, $ifAt.Index - 1)) + 1
              $ifIndent = ([regex]::Match($before.Substring($ifLineStart), '^[ \t]*')).Value.Length
              $qLineStart = $before.LastIndexOf("`n") + 1
              $qIndent = ([regex]::Match($bare.Substring($qLineStart), '^[ \t]*')).Value.Length
              if ($qIndent -le $ifIndent) { $guardedQuit = $false }
            }
          }
          if (-not $guardedQuit) { $what = 'quits PowerPoint without first checking that no presentation is open (the instance is usually the one the user is working in)'; break }
        }
      }
      # Method names built at run time on a PowerPoint object ($app.$m(), getattr(app, "Qu" + "it")(),
      # InvokeMember("Quit", ...)): the method cannot be checked. A quoted 'Close' / "Quit" on its own
      # (print('Close'), a comment) is not a call.
      if (-not $what -and $code -match '(?i)\$\w+\.\$\w+\s*\(|\bgetattr\s*\(\s*\w+\s*,\s*[^)\r\n]*\)\s*\(|InvokeMember\s*\(|\bCallByName\b|__getattribute__\s*\(|\bmethodcaller\s*\(|\battrgetter\s*\(') {
        if ($comPpt) { $what = 'calls a PowerPoint method whose name is built at run time, so it cannot be checked (it may be Quit or Close)' }
      }
      # 3) Closing decks the script did not open.
      if (-not $what) {
        # Aliases of the collection ($pres = $app.Presentations) and of the active deck / window.
        # ($pres = $app.Presentations, decks = list(app.Presentations), $all = @($app.Presentations)).
        $collVars = @([regex]::Matches($bare, '(?i)\$?(\w+)\s*=\s*(?:list|tuple|@)?\s*\(?\s*[\w.$()]*\.Presentations\s*\)?\s*(?:$|[;\r\n])') | ForEach-Object { $_.Groups[1].Value })
        # A deck picked by index and kept in a variable ($p = $app.Presentations.Item(1); $p.Close()).
        $indexVars = @([regex]::Matches($bare, '(?i)\$?(\w+)\s*=\s*[\w.$()]*\.Presentations\s*(?:\.Item\s*)?[\(\[]') | ForEach-Object { $_.Groups[1].Value })
        $activeVars = @([regex]::Matches($bare, '(?i)\$?(\w+)\s*=\s*[\w.$()]*\.(?:ActivePresentation|ActiveWindow)\s*(?:$|[;\r\n])') | ForEach-Object { $_.Groups[1].Value })
        $coll = '(?:Presentations|Windows' + (($collVars | ForEach-Object { '|\$?' + [regex]::Escape($_) + '\b' }) -join '') + ')'
        foreach ($m in [regex]::Matches($bare, '(?i)foreach\s*\(\s*\$(\w+)\s+in\s+[^\r\n{]*' + $coll + '[^\r\n{]*\)\s*(?=\{)')) {
          $body = Get-Block $bare ($m.Index + $m.Length)
          if ($body -match ('(?i)\$' + [regex]::Escape($m.Groups[1].Value) + '\s*\.Close\b')) { $what = 'closes every presentation in the Presentations collection'; break }
        }
        if (-not $what) {
          foreach ($m in [regex]::Matches($bare, '(?i)' + $coll + '[^|\r\n]*\|\s*(?:ForEach-Object|foreach|%)\s*(?=\{)')) {
            $body = Get-Block $bare ($m.Index + $m.Length)
            if ($body -match '(?i)\$(_|PSItem)\s*\.Close\b') { $what = 'closes every presentation in the Presentations collection'; break }
          }
        }
        if (-not $what) {
          $lines = $bare -split "`n"
          for ($i = 0; $i -lt $lines.Length -and -not $what; $i++) {
            $m = [regex]::Match($lines[$i], '(?i)^(\s*)for\s+([\w\s,]+?)\s+in\s+.*' + $coll + '.*:\s*$')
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
        # Python comprehension: [p.Close() for p in list(app.Presentations)]; one-line for: for p in app.Presentations: p.Close().
        if (-not $what -and $bare -match ('(?i)\.Close\s*\(\s*\)\s+for\s+\w+\s+in\s+[^\]\r\n]*' + $coll)) { $what = 'closes every presentation in the Presentations collection' }
        if (-not $what -and $bare -match ('(?im)\bfor\s+(\w+)\s+in\s+[^:\r\n]*' + $coll + '[^:\r\n]*:\s*[^\r\n]*\b\1\s*\.Close\b')) { $what = 'closes every presentation in the Presentations collection' }
        if (-not $what) {
          foreach ($v in $indexVars) { if ($bare -match ('(?i)(^|[^\w$])\$?' + [regex]::Escape($v) + '\s*\.Close\b')) { $what = 'closes a presentation picked by its index in the Presentations collection (that is usually the user''s own deck)'; break } }
        }
        if (-not $what) {
          foreach ($m in [regex]::Matches($bare, '(?is)\bFor\s+Each\s+(\w+)\s+In\s+[^\r\n]*' + $coll + '(.*?)\bNext\b')) {
            if ($m.Groups[2].Value -match ('(?i)\b' + [regex]::Escape($m.Groups[1].Value) + '\s*\.Close\b')) { $what = 'closes every presentation in the Presentations collection'; break }
          }
        }
        # By index (Presentations(1).Close(), Item(1).Close(), [0].Close(), Windows(1).Close()): the index
        # picks whatever deck is first, usually the user's. Close the object you opened instead.
        if (-not $what -and $bare -match ('(?i)' + $coll + '\s*(\.Item\s*)?[\(\[][^\)\]\r\n]*[\)\]]\s*\.Close\b')) { $what = 'closes a presentation picked by its index in the Presentations collection (that is usually the user''s own deck)' }
        if (-not $what -and $bare -match '(?i)\b(ActivePresentation|ActiveWindow)\s*\.Close\b') { $what = 'closes the active presentation, which is the one the user is looking at' }
        if (-not $what) {
          foreach ($v in $activeVars) { if ($bare -match ('(?i)(^|[^\w$])\$?' + [regex]::Escape($v) + '\s*\.Close\b')) { $what = 'closes the active presentation, which is the one the user is looking at'; break } }
        }
      }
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
