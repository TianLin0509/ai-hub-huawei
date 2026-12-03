'use strict';
// 2026-12-04 同事再次反馈（Issue #93）：用 PPT 功能做 PPT 时把用户自己开着的 PPT 强行关掉。11-24 只在提示词里加了底线。
// 现在 PPT 页的助理会话（PPT 工作区）挂上 PreToolUse hook 的 ppt 模式，按「高置信才拦、拿不准就放行」（复审 r3）：
// 退出 PowerPoint 前没判空（New-Object 往往拿到用户正开着的实例）、按进程名结束、遍历文稿集合在循环里逐个关闭、循环里按序号关、关当前文稿才拒绝；
// 判空后退出、只关自己打开的那份、注释和字符串、git 提交、文档文件、Excel 等一律放行。脚本判定在真实 PowerShell 里跑。
// 样例里的进程名、结束进程命令在运行时拼出：本仓库的开发会话自己也挂着成员守卫，原样写会被它当成真命令拦下。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const wg = require('../core/workspace-guard');

const PN = 'POWER' + 'PNT', SP = 'Stop-' + 'Process', TK = 'task' + 'kill';

test('只有 PPT 页的助理会话（PPT 工作区）挂 ppt 模式的 hook；桌面助理、会议分路等其他会话不挂', () => {
  const pptCwd = path.join(os.tmpdir(), 'hub-work', 'ppt-workspace'), deskCwd = path.join(os.tmpdir(), 'hub-work', 'assistant-workspace');
  for (const kind of ['codeagent', 'claude', 'codeagent-resume']) {
    const entry = wg.settingsOverlay(kind, { purpose: 'company-assistant' }, { cwd: pptCwd, env: {} }).hooks.PreToolUse[0];
    assert.equal(entry.matcher, wg.MEMBER_MATCHER, kind);
    assert.match(entry.hooks[0].command, / ppt$/, kind);
  }
  assert.equal(wg.settingsOverlay('codeagent', { purpose: 'company-assistant' }, { cwd: deskCwd, env: {} }), null, '桌面助理不多起 PowerShell');
  assert.equal(wg.settingsOverlay('codeagent', { purpose: 'company-forum' }, { cwd: pptCwd, env: {} }), null);
  assert.equal(wg.settingsOverlay('codeagent', {}, { cwd: pptCwd, env: {} }), null);
  assert.equal(wg.settingsOverlay('codex', { purpose: 'company-assistant' }, { cwd: pptCwd, env: {} }), null, 'Codex 挂不了 hook');
  assert.ok(wg.pptGuard({ purpose: 'company-assistant', cwd: pptCwd }), '恢复、原地重拉只给落盘信息时按其中的 cwd 判断');
  assert.match(wg.settingsOverlay('codeagent', { purpose: 'company-assistant', memberGuard: true }, { cwd: pptCwd, env: {} }).hooks.PreToolUse[0].hooks[0].command, / member$/, '成员守卫参数不变（member 模式本身含此检查）');
  assert.equal(wg.settingsOverlay('codeagent', { workspaceGuard: true }, { cwd: deskCwd, env: {} }).hooks.PreToolUse[0].matcher, wg.MATCHER, '只勾工作目录限制的会话不多拦命令');
});

test('PPT 工作区目录名和公司助理服务里的 pptWorkspace 一致', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'company-assistant', 'service.js'), 'utf8');
  // 只比对 getter 那一行的结尾（不在测试里写 require 字面量：公开版打包会把它当成本文件的依赖去找）。
  const line = src.split('\n').find(l => l.includes('get pptWorkspace()')) || '';
  assert.ok(line.trimEnd().endsWith(`'${wg.PPT_WORKSPACE_DIR}'); }`), line);
});

const run = (mode, payload) => {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wg.scriptPath(), wg.encodeRoots([]), ...(mode ? [mode] : [])];
  // 成员模式问 Hub 的那一步：端口指向不可达地址，Hub 不应答即放行，只剩本地的 PowerPoint 判定。
  const r = spawnSync('powershell', args, { input: JSON.stringify(payload), windowsHide: true, encoding: 'utf8',
    env: { ...process.env, CLAUDE_HUB_PORT: '1', CLAUDE_HUB_SESSION_ID: 'ppt-guard-test', CLAUDE_HUB_TOKEN: 't' } });
  return { code: r.status, err: r.stderr || '' };
};
const bash = command => ({ tool_name: 'Bash', tool_input: { command } });
const ps = command => ({ tool_name: 'PowerShell', tool_input: { command } });
const write = (file_path, content) => ({ tool_name: 'Write', tool_input: { file_path, content } });
const NEW = '$app=New-Object -ComObject PowerPoint.Application\n';
const ATTACH = '$app=[Runtime.InteropServices.Marshal]::GetActiveObject("PowerPoint.Application")\n';
const PY = 'import win32com.client\napp = win32com.client.Dispatch("PowerPoint.Application")\n';

// 高置信才拦：附着到用户正在用的实例后退出、按进程名结束、遍历文稿集合在循环里逐个关闭、循环里按序号关、关当前文稿。
const DENY = [
  ['New-Object 新建后不判空直接退出（New-Object 往往拿到用户正开着的实例）', ps(NEW + '$p=$app.Presentations.Open("D:\\a.pptx",-1,0,0)\n$p.SaveAs("D:\\b.pptx")\n$p.Close()\n$app.Quit()')],
  ['Python Dispatch 后不判空直接退出', write('D:\\w\\q2.py', PY + 'pres = app.Presentations.Open(r"D:\\w\\a.pptx", WithWindow=False)\npres.Close()\napp.Quit()\n')],
  ['VBScript CreateObject 后不判空直接退出', write('D:\\w\\q2.vbs', 'Set objPPT = CreateObject("PowerPoint.Application")\nobjPPT.Quit\n')],
  ['附着到已运行实例（GetActiveObject）后退出', ps(ATTACH + '$p=$app.Presentations.Open("D:\\a.pptx",-1,0,0)\n$p.Close()\n$app.Quit()')],
  ['先附着、附着不上才新建，然后退出', ps('try { $app=[Runtime.InteropServices.Marshal]::GetActiveObject("PowerPoint.Application") } catch { $app=New-Object -ComObject PowerPoint.Application }\n$app.Quit()')],
  ['Python 附着后退出', write('D:\\w\\q.py', 'import win32com.client\napp = win32com.client.GetActiveObject("PowerPoint.Application")\napp.Quit()\n')],
  ['VBScript GetObject 附着后退出', write('D:\\w\\q.vbs', 'Set objPPT = GetObject(, "PowerPoint.Application")\nobjPPT.Quit\n')],
  ['按进程名结束（命令行）', bash(`${TK} /F /IM ${PN}.EXE`)],
  ['按进程名结束（管道）', ps(`Get-Process ${PN} -ErrorAction SilentlyContinue | ${SP} -Force`)],
  ['按进程名结束（-Name）', ps(`${SP} -Name ${PN.toLowerCase()} -Force`)],
  ['按进程名结束（.Kill()）', ps(`(Get-Process -Name ${PN}).Kill()`)],
  ['Python 脚本里按进程名结束', write('D:\\w\\k.py', `import subprocess\n# close PowerPoint\nsubprocess.run(["${TK}", "/F", "/IM", "${PN}.EXE"])\n`)],
  ['foreach 逐个关闭全部', ps(ATTACH + 'foreach ($p in $app.Presentations) { $p.Close() }')],
  ['foreach 包一层 @() 关闭全部', ps(NEW + 'foreach ($p in @($app.Presentations)) { $p.Close() }')],
  ['foreach 里按条件关掉用户同名文稿', ps(ATTACH + 'foreach ($p in $app.Presentations) { if ($p.FullName -eq $f) { $p.Close() } }')],
  ['管道 ForEach-Object 关闭全部', ps(NEW + '$app.Presentations | ForEach-Object { $_.Close() }')],
  ['倒序按序号关闭', ps(NEW + 'for ($i = $app.Presentations.Count; $i -ge 1; $i--) { $app.Presentations.Item($i).Close() }')],
  ['反复关第一份（[1]）', ps(NEW + 'while ($app.Presentations.Count -gt 0) { $app.Presentations[1].Close() }')],
  ['关闭当前活动文稿', ps(ATTACH + '$app.ActivePresentation.Close()')],
  ['Python 逐个关闭全部', write('D:\\w\\close.py', PY + 'for p in app.Presentations:\n    p.Close()\n')],
  ['Python list() 包一层关闭全部', write('D:\\w\\close2.py', PY + 'for p in list(app.Presentations):\n    p.Close()\n')],
  ['VBScript For Each 关闭全部', write('D:\\w\\close.vbs', 'Set objPPT = CreateObject("PowerPoint.Application")\nFor Each p In objPPT.Presentations\n  p.Close\nNext\n')],
];
// 拿不准就放行：自己新建的实例退出、只关自己打开的那份、注释和字符串里的字样、git 提交信息、文档文件、Excel 等其他程序。
const ALLOW = [
  ['只关自己以只读、无窗口方式打开的那份（同 Hub 素材插入）', ps(ATTACH + '$own=$null; foreach ($p in $app.Presentations) { if ($p.FullName -eq $file) { $own=$p; break } }\nif ($null -eq $own) { $src=$app.Presentations.Open($file,-1,0,0) }\nif ($null -ne $src) { $src.Close(); $src=$null }')],
  ['复用循环变量关自己打开的那份（循环外）', ps(ATTACH + 'foreach ($p in $app.Presentations) { Write-Host $p.FullName }\n$p = $app.Presentations.Open($f,-1,0,0)\n$p.SaveAs($out)\n$p.Close()')],
  ['循环里嵌套 if、只记下不关', ps(ATTACH + 'foreach ($p in $app.Presentations) { if ($p.FullName -eq $f) { if ($p.ReadOnly) { $ro=$true }; $own=$p } }')],
  ['New-Object 后先判空再退出', ps(NEW + '$p=$app.Presentations.Open("D:\\a.pptx",-1,0,0)\n$p.SaveAs("D:\\b.pptx")\n$p.Close()\nif ($app.Presentations.Count -eq 0) { $app.Quit() }')],
  ['Python Dispatch 后 len()==0 判空再退出', write('D:\\w\\export.py', PY + 'pres = app.Presentations.Open(r"D:\\w\\a.pptx", WithWindow=False)\npres.Export(r"D:\\w\\png", "PNG")\npres.Close()\nif len(app.Presentations) == 0:\n    app.Quit()\n')],
  ['VBScript 判空后退出', write('D:\\w\\ok.vbs', 'Set objPPT = CreateObject("PowerPoint.Application")\nIf objPPT.Presentations.Count = 0 Then objPPT.Quit\n')],
  ['注释里写着附着与退出', ps(NEW + '# old: $app=[Runtime.InteropServices.Marshal]::GetActiveObject("PowerPoint.Application"); if ($x) { $app.Quit() }\n<# foreach ($p in $app.Presentations) { $p.Close() } #>\n$src=$app.Presentations.Open($f,-1,0,0); $src.Close()')],
  ['字符串里出现 Quit / ActivePresentation.Close', ps(NEW + 'Write-Host "Do not call ActivePresentation.Close() or $app.Quit() here"')],
  ['Excel 附着后退出（与 PowerPoint 无关）', ps('$ppt=New-Object -ComObject PowerPoint.Application\n$xl=[Runtime.InteropServices.Marshal]::GetActiveObject("Excel.Application")\n$xl.Quit()')],
  ['git 提交信息里写了 Quit、结束进程', bash(`git commit -m "fix: 不再对 PowerPoint 调用 $app.Quit()，也不用 ${SP} 结束 ${PN}"`)],
  ['写 .md 文档描述这些写法', write('D:\\w\\guide.md', `PowerPoint 脚本不要写 $app.Quit()，也不要 ${TK} /IM ${PN}.EXE，更不要 foreach ($p in $app.Presentations) { $p.Close() }`)],
  ['只读查进程号', ps(`Get-Process ${PN} -ErrorAction SilentlyContinue | Select-Object Id`)],
  ['普通命令', bash('git status')],
];

test('ppt 模式：会关掉用户 PowerPoint 文稿的命令与脚本被拒绝，理由写给模型', { skip: process.platform !== 'win32' }, () => {
  const missed = DENY.filter(([, payload]) => run('ppt', payload).code !== 2).map(([name]) => name);
  assert.deepEqual(missed, [], '这些应被拒绝');
  const r = run('ppt', DENY[0][1]);
  assert.match(r.err, /Refused by AI Hub: this step .*PowerPoint has only one instance/s);
  assert.match(r.err, /Rewrite the step and run it again/);
});

test('ppt 模式：判空后退出、只关自己那份、注释/字符串/git/文档/Excel 照常放行', { skip: process.platform !== 'win32' }, () => {
  const wrong = ALLOW.filter(([, payload]) => run('ppt', payload).code !== 0).map(([name]) => name);
  assert.deepEqual(wrong, [], '这些应放行');
});

test('成员模式同样拦退出 PowerPoint；只开工作目录限制时不查命令', { skip: process.platform !== 'win32' }, () => {
  assert.equal(run('member', DENY[0][1]).code, 2);
  assert.equal(run('member', ALLOW[0][1]).code, 0);
  assert.equal(run('', DENY[0][1]).code, 0, '没有 ppt/member 参数时不做 PowerPoint 检查');
});
