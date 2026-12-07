'use strict';
const { spawn } = require('node:child_process');

// 统一生成「附着到已打开的 PowerPoint / WPS 演示」PowerShell 片段（v3.1）：
// 解决公司电脑上明明开着 PPT 却误报「先打开 PPT」的 4 个高频根因：
// 1) PowerPoint 已运行但未注册 ROT（Office 经典坑）→ 仅在确认进程存在时 New-Object 附着已有实例（绝不新开空白窗）；
// 2) WPS 演示打开了 PPT → 兜底尝试 KWPP.Application / WPP.Application；
// 3) WeLink 下载的 PPT 处于「受保护的视图」→ 明确提示先点顶部「启用编辑」；
// 4) 窗口无焦点/弹框或管理员权限不一致 → 优先从 Presentations 列表找可编辑文稿，仍连不上则如实说明原因。
function buildAttachActivePptLines({ needAppMessage = '请先打开 PowerPoint 或 WPS 演示', needDocMessage = '请先在 PowerPoint 或 WPS 演示里打开一份目标文稿', requireEditableDoc = true } = {}) {
  const esc = s => String(s || '').replace(/[`$"]/g, c => '`' + c);
  return [
    '$app=$null',
    '$curSess=[System.Diagnostics.Process]::GetCurrentProcess().SessionId',
    '$pptProcs=@([System.Diagnostics.Process]::GetProcessesByName("POWERPNT") | Where-Object { $_.SessionId -eq $curSess })',
    '$wpsProcs=@((@([System.Diagnostics.Process]::GetProcessesByName("wpp")) + @([System.Diagnostics.Process]::GetProcessesByName("wps"))) | Where-Object { $_.SessionId -eq $curSess })',
    '$pptRunning=$pptProcs.Count -gt 0',
    '$wpsRunning=$wpsProcs.Count -gt 0',
    '$curAdmin=$false; try { $curAdmin=(New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) } catch {}',
    '$pptHasWin=$false; $pptSamePriv=$false; $pptAccessDenied=$false',
    'foreach ($pr in $pptProcs) { if ($pr.MainWindowHandle -ne [IntPtr]::Zero) { $pptHasWin=$true; try { if ($pr.MainModule.FileName) { $pptSamePriv=$true; break } else { $pptAccessDenied=$true } } catch { $pptAccessDenied=$true } } }',
    '$wpsHasWin=$false; $wpsSamePriv=$false; $wpsAccessDenied=$false',
    'foreach ($pr in $wpsProcs) { if ($pr.MainWindowHandle -ne [IntPtr]::Zero) { $wpsHasWin=$true; try { if ($pr.MainModule.FileName) { $wpsSamePriv=$true; break } else { $wpsAccessDenied=$true } } catch { $wpsAccessDenied=$true } } }',
    'try { $app=[Runtime.InteropServices.Marshal]::GetActiveObject("PowerPoint.Application") } catch {}',
    'if ($null -eq $app -and $pptSamePriv -and -not $curAdmin) { try { $app=New-Object -ComObject PowerPoint.Application } catch {} }',
    'if ($null -eq $app) { foreach ($prog in @("KWPP.Application","WPP.Application")) { if ($null -ne $app) { break }; try { $app=[Runtime.InteropServices.Marshal]::GetActiveObject($prog) } catch {} } }',
    'if ($null -eq $app -and $wpsSamePriv -and -not $curAdmin) { foreach ($prog in @("KWPP.Application","WPP.Application")) { if ($null -ne $app) { break }; try { $app=New-Object -ComObject $prog } catch {} } }',
    'if ($null -eq $app) {',
    '  if ($pptHasWin -or $wpsHasWin) {',
    '    $elevMismatch=($pptAccessDenied -or $wpsAccessDenied)',
    '    if ($elevMismatch -and -not $curAdmin) { throw "检测到你已打开 PowerPoint / WPS，但它是管理员权限运行、AI Hub 是普通权限，Windows 安全隔离不允许跨权限插入或复制。解决办法：① 关掉 PowerPoint 后按普通方式重新打开；② 或右键「以管理员身份运行」重启 AI Hub 后重试" }',
    '    if ($curAdmin) { throw "检测到已打开 PowerPoint / WPS，但 AI Hub 当前以管理员权限运行、而 PPT 是普通权限（或被系统隔离），跨权限无法附着已有窗口；请用相同权限重新打开后再试" }',
    '    throw "检测到已打开 PPT 软件，但暂时连不上（可能是弹出了对话框或处于编辑态）；请切到 PPT 窗口关闭弹窗后重试"',
    '  }',
    '  if ($pptRunning -or $wpsRunning) { throw "检测到后台存在无窗口的 PPT/WPS 进程，未找到可见演示窗口；请先打开目标 PPT 文稿后重试" }',
    `  throw "${esc(needAppMessage)}"`,
    '}',
    ...(requireEditableDoc ? [
      '$target=$null',
      'try { $target=$app.ActivePresentation } catch {}',
      'if ($null -eq $target) {',
      '  try {',
      '    if ($app.Presentations.Count -gt 0) {',
      '      foreach ($cand in $app.Presentations) { if (-not $cand.ReadOnly) { $target=$cand; break } }',
      '      if ($null -eq $target) { $target=$app.Presentations.Item(1) }',
      '    }',
      '  } catch {}',
      '}',
      'if ($null -eq $target) {',
      '  $pvCount=0; try { $pvCount=$app.ProtectedViewWindows.Count } catch {}',
      '  if ($pvCount -gt 0) { throw "当前打开的 PPT 处于「受保护的视图」，请先点 PPT 顶部黄色提示条的「启用编辑」后再试" }',
      `  throw "${esc(needDocMessage)}"`,
      '}',
      'if ($target.ReadOnly) { throw "当前 PPT 是只读文稿，请先点「启用编辑」或另存为可编辑文稿后再试" }',
    ] : []),
  ];
}

function buildOpenSlideScript() {
  return [
    '$ErrorActionPreference="Stop"',
    '$file=[Environment]::GetEnvironmentVariable("HUB_PPT_OPEN_FILE")',
    '$page=[int][Environment]::GetEnvironmentVariable("HUB_PPT_OPEN_PAGE")',
    '$app=$null',
    'try { $app=[Runtime.InteropServices.Marshal]::GetActiveObject("PowerPoint.Application") } catch {}',
    'if ($null -eq $app) { foreach ($prog in @("KWPP.Application","WPP.Application")) { if ($null -ne $app) { break }; try { $app=[Runtime.InteropServices.Marshal]::GetActiveObject($prog) } catch {} } }',
    'if ($null -eq $app) { try { $app=New-Object -ComObject PowerPoint.Application } catch {} }',
    'if ($null -eq $app) { foreach ($prog in @("KWPP.Application","WPP.Application")) { if ($null -ne $app) { break }; try { $app=New-Object -ComObject $prog } catch {} } }',
    'if ($null -eq $app) { throw "未找到 PowerPoint 或 WPS 演示" }',
    '$presentation=$null',
    'foreach ($candidate in $app.Presentations) { if ($candidate.FullName -eq $file) { $presentation=$candidate; break } }',
    'if ($null -eq $presentation) { $presentation=$app.Presentations.Open($file,$true,$false,$true) }',
    'if ($page -lt 1 -or $page -gt $presentation.Slides.Count) { throw "索引页码已超出当前文稿，请更新索引" }',
    'try { $app.Visible=-1 } catch {}',
    '$presentation.Windows.Item(1).Activate()',
    '$presentation.Windows.Item(1).View.GotoSlide($page)',
  ].join('\n');
}

function buildCopySlideScript() {
  return [
    '$ErrorActionPreference="Stop"',
    '[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)',
    'try {',
    ...buildAttachActivePptLines({ needAppMessage: '先打开目标 PPT', needDocMessage: '先打开目标 PPT', requireEditableDoc: true }),
    '$slides=$target.Slides',
    'if ($null -eq $slides) {throw "PowerPoint 尚未准备好目标 PPT，请切换到目标文稿后重试"}',
    '$file=[Environment]::GetEnvironmentVariable("HUB_PPT_COPY_FILE")',
    '$page=[int][Environment]::GetEnvironmentVariable("HUB_PPT_COPY_PAGE")',
    '$after=0',
    'if ($slides.Count -gt 0) {',
    '  $got=$false',
    '  $activeMatches=$false',
    '  try { $activeMatches=($null -ne $app.ActiveWindow -and $app.ActiveWindow.Presentation.FullName -eq $target.FullName) } catch {}',
    '  if ($activeMatches) {',
    '    try { $idx=$app.ActiveWindow.View.Slide.SlideIndex; if ($idx -is [int] -and $idx -ge 1 -and $idx -le $slides.Count) { $after=$idx; $got=$true } } catch {}',
    '    if (-not $got) { try { $idx=$app.ActiveWindow.Selection.SlideRange.Item(1).SlideIndex; if ($idx -is [int] -and $idx -ge 1 -and $idx -le $slides.Count) { $after=$idx; $got=$true } } catch {} }',
    '  }',
    '  if (-not $got) { try { $idx=$target.Windows.Item(1).View.Slide.SlideIndex; if ($idx -is [int] -and $idx -ge 1 -and $idx -le $slides.Count) { $after=$idx; $got=$true } } catch {} }',
    '  if (-not $got) { try { $idx=$target.Windows.Item(1).Selection.SlideRange.Item(1).SlideIndex; if ($idx -is [int] -and $idx -ge 1 -and $idx -le $slides.Count) { $after=$idx; $got=$true } } catch {} }',
    '  if (-not $got) { $after=$slides.Count }',
    '}',
    '$inserted=$slides.InsertFromFile($file,$after,$page,$page)',
    'if ($inserted -ne 1) {throw "PPT 软件未确认插入成功，请检查目标 PPT 后再重试"}',
    '@{ok=$true;page=$after+1;target=$target.Name;sourcePage=$page}|ConvertTo-Json -Compress',
    '} catch { @{ok=$false;error=$_.Exception.Message}|ConvertTo-Json -Compress; exit 1 }',
  ].join('\n');
}

// Invoked only by a user's Open-page click, after the index resolves the file.
// Keep existing PowerPoint documents open; neither process nor presentation is closed.
async function openSlide(file, page) {
  if (process.platform !== 'win32' || !/\.pptx?$/i.test(file)) return false;
  const script = buildOpenSlideScript();
  return new Promise(resolve => {
    const child = spawn('powershell.exe', ['-STA', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, stdio: 'ignore', env: { ...process.env, HUB_PPT_OPEN_FILE: file, HUB_PPT_OPEN_PAGE: String(page) } });
    const timeout = setTimeout(() => { child.kill(); resolve(false); }, 60000);
    child.on('error', () => { clearTimeout(timeout); resolve(false); });
    child.on('close', code => { clearTimeout(timeout); resolve(code === 0); });
  });
}

// A user's Copy click inserts into the active editable deck without saving it.
// It never opens/closes the user's other presentations or uses the clipboard.
async function copySlide(file, page) {
  if (process.platform !== 'win32') throw new Error('复制到当前 PPT 需要 Windows PowerPoint 或 WPS 演示');
  if (!/\.pptx?$/i.test(file)) throw new Error('只有 PPT 文稿页面可以复制到当前 PPT');
  if (!Number.isInteger(page) || page < 1) throw new Error('原稿页码无效，请重新检索');
  const script = buildCopySlideScript();
  return new Promise((resolve, reject) => {
    let settled = false, stdout = '';
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(value); };
    const child = spawn('powershell.exe', ['-STA', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HUB_PPT_COPY_FILE: file, HUB_PPT_COPY_PAGE: String(page) } });
    const timer = setTimeout(() => { child.kill(); finish(new Error('复制等待超过一分钟，请先查看目标 PPT，确认未插入后再重试')); }, 60000);
    child.stdout.setEncoding('utf8'); child.stdout.on('data', data => {
      stdout += data;
      if (stdout.length > 65536) { child.kill(); finish(new Error('复制返回内容异常，请检查目标 PPT 后再重试')); }
    });
    child.stderr.resume();
    child.on('error', error => finish(new Error('PowerPoint 复制未能启动：' + error.message)));
    child.on('close', code => {
      if (settled) return;
      try {
        const result = parseLastJsonLine(stdout);
        if (code !== 0 || result.ok !== true) throw new Error(result.error || 'PowerPoint 复制没有完成，请检查目标 PPT');
        finish(null, result);
      } catch (error) { finish(new Error(error instanceof SyntaxError ? 'PowerPoint 未返回复制结果，请检查目标 PPT 后再重试' : error.message)); }
    });
  });
}

function parseLastJsonLine(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  return JSON.parse(lines.length ? lines[lines.length - 1] : '');
}

module.exports = { openSlide, copySlide, parseLastJsonLine, buildAttachActivePptLines, buildOpenSlideScript, buildCopySlideScript };
