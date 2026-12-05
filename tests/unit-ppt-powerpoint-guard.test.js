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

// Git Bash 的完整路径：PATH 上的 bash 可能是 WSL 占位程序（AG 复核 P2-8：97/98）。
const GITBASH = require('../core/git-bash').findGitBash() || 'bash';
const PN = 'POWER' + 'PNT', SP = 'Stop-' + 'Process', TK = 'task' + 'kill';

test('PowerPoint 检查挂在所有 Claude / CodeAgent 会话上（12-05 起）；AI_HUB_PPT_HOOK=0 退回只挂 PPT 页会话', () => {
  const pptCwd = path.join(os.tmpdir(), 'hub-work', 'ppt-workspace'), deskCwd = path.join(os.tmpdir(), 'hub-work', 'assistant-workspace');
  for (const kind of ['codeagent', 'claude', 'codeagent-resume', 'claude-resume']) {
    for (const [opts, cwd] of [[{ purpose: 'company-assistant' }, pptCwd], [{ purpose: 'company-assistant' }, deskCwd], [{}, deskCwd], [{ purpose: 'company-forum' }, pptCwd]]) {
      const entry = wg.settingsOverlay(kind, opts, { cwd, env: {} }).hooks.PreToolUse[0];
      assert.equal(entry.matcher, wg.MEMBER_MATCHER, kind);
      // PPT 页会话写 ppt；其余会话写 pptall（复审 P0-1：普通会话「看不全」不拦）。
      assert.match(entry.hooks[0].command, / ppt(all)?(; exit \$LASTEXITCODE)?$/, kind);
    }
  }
  const off = { AI_HUB_PPT_HOOK: '0' };
  assert.match(wg.settingsOverlay('codeagent', { purpose: 'company-assistant' }, { cwd: pptCwd, env: off }).hooks.PreToolUse[0].hooks[0].command, / ppt(; exit \$LASTEXITCODE)?$/, '关掉开关后 PPT 页会话仍挂');
  assert.equal(wg.settingsOverlay('codeagent', { purpose: 'company-assistant' }, { cwd: deskCwd, env: off }), null);
  assert.equal(wg.settingsOverlay('codex', { purpose: 'company-assistant' }, { cwd: pptCwd, env: {} }), null, 'Codex 挂不了这个 hook，靠 PowerPoint 守护');
  assert.ok(wg.pptGuard({ purpose: 'company-assistant', cwd: pptCwd }), '恢复、原地重拉只给落盘信息时按其中的 cwd 判断');
  assert.match(wg.settingsOverlay('codeagent', { purpose: 'company-assistant', memberGuard: true }, { cwd: pptCwd, env: {} }).hooks.PreToolUse[0].hooks[0].command, / member(; exit \$LASTEXITCODE)?$/, '成员守卫参数不变（member 模式本身含此检查）');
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

// 2026-12-05 复发后补的口子：脚本先落盘再执行（命令里只有文件名）、ProgID 放在变量里、跨行查进程再结束、PPT 会话选了 Lite。
test('ppt 模式：命令执行已落盘的脚本时读文件内容判定；ProgID 在变量里、跨行查进程再结束也拦', { skip: process.platform !== 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-guard-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (name, text) => { fs.writeFileSync(path.join(dir, name), text); return path.join(dir, name); };
  const quitPy = put('export one.py', PY + 'app.Quit()\n');
  const quitPs = put('exp.ps1', NEW + '$app.Quit()\n');
  const safePy = put('safe.py', PY + 'if app.Presentations.Count == 0:\n    app.Quit()\n');
  put('rel.py', PY + 'app.Quit()\n');
  const inDir = command => ({ tool_name: 'Bash', tool_input: { command }, cwd: dir });
  const deny = [
    ['python 执行落盘脚本（带空格路径）', bash(`python "${quitPy}"`)],
    ['powershell -File 执行落盘脚本', ps(`powershell -NoProfile -File ${quitPs}`)],
    ['相对路径按会话目录解析', inDir('python rel.py --out a.pptx')],
    ['ProgID 放在变量里再 Dispatch 后退出', write('D:\w\v.py', 'import win32com.client\nPROGID = "PowerPoint.Application"\napp = win32com.client.DispatchEx(PROGID)\napp.Quit()\n')],
    ['跨行：psutil 找到进程后 kill', write('D:\w\p.py', `import psutil\nfor p in psutil.process_iter():\n    if p.name().upper() == "${PN}.EXE":\n        p.kill()\n`)],
    ['跨行：tasklist 取进程号后 os.kill', write('D:\w\o.py', `import os, subprocess\nout = subprocess.check_output(["tasklist", "/FI", "IMAGENAME eq ${PN}.EXE"])\npid = int(out.split()[-4])\nos.kill(pid, 9)\n`)],
    ['跨行：Get-Process 后按 Id 结束', ps(`$p = Get-Process ${PN}\n${SP} -Id $p.Id -Force`)],
  ];
  const allow = [
    ['落盘脚本判空后退出', bash(`python "${safePy}"`)],
    ['脚本文件不存在', bash(`python "${path.join(dir, 'nope.py')}"`)],
    ['Excel ProgID 在变量里（另一行有 PowerPoint）', ps('$ppt=New-Object -ComObject PowerPoint.Application\n$xl=New-Object -ComObject Excel.Application\n$xl.Quit()')],
  ];
  assert.deepEqual(deny.filter(([, p]) => run('ppt', p).code !== 2).map(([n]) => n), [], '这些应被拒绝');
  assert.deepEqual(allow.filter(([, p]) => run('ppt', p).code !== 0).map(([n]) => n), [], '这些应放行');
});

test('PPT 页的会话选了 CodeAgent-Lite 时改走普通 CodeAgent（Lite 挂不上 PowerPoint 守卫），其他功能照旧走 Lite', t => {
  const choice = require('../core/feature-agent-choice'), runMode = require('../core/codeagent-run-mode');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-guard-lite-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const backends = [
    { kind: 'codeagent', label: 'CodeAgent', available: true, defaultModel: 'm', models: [{ id: 'm', provider: 'builtin' }] },
    { kind: 'codeagent-lite', label: 'Lite', available: true, defaultModel: 'm', models: [{ id: 'm', provider: 'builtin' }] },
  ];
  const pptCwd = path.join(os.tmpdir(), 'hub-work', 'ppt-workspace'), deskCwd = path.join(os.tmpdir(), 'hub-work', 'workspace');
  for (const id of ['ppt', 'pptMake', 'pptImgtext']) {
    require('../core/codeagent-assistant-route').setFeaturePreference(dir, id, { kind: 'codeagent-lite', model: '' }); // 旧版本存下的 Lite 选择
    const r = choice.session(dir, id, 'codeagent', { id: 's-' + id, purpose: 'company-assistant', cwd: pptCwd, effort: 'high' }, { backends });
    assert.equal(r.kind, 'codeagent', id);
    assert.equal(runMode.usesServeRuntime(r.kind, r.opts), false, id);
    assert.equal(r.opts.effort, 'high', id);
    assert.ok(wg.settingsOverlay(r.kind, r.opts, { cwd: r.opts.cwd, env: {} }), id + ' 挂上 PowerPoint 守卫');
  }
  choice.set(dir, 'assistant', { kind: 'codeagent-lite', model: '' }, { backends });
  const desk = choice.session(dir, 'assistant', 'codeagent', { id: 's-a', purpose: 'company-assistant', cwd: deskCwd }, { backends });
  assert.equal(runMode.usesServeRuntime(desk.kind, desk.opts), true, '桌面助理仍按用户选择走 Lite');
});

// 2026-12-05 复审列出的绕过写法（r2）：编码命令、拆开拼接的名字、git 开头、通配进程名、gc | iex、编码脚本、超大脚本。
const GP = 'Get-' + 'Process';
test('ppt 模式：编码、拼接、通配、git 开头、gc|iex、编码/超大脚本等绕过写法一律拦下；普通写法照常放行', { skip: process.platform !== 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-guard-r2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (name, text) => { fs.writeFileSync(path.join(dir, name), text); return path.join(dir, name); };
  const quitText = put('q.txt', NEW + '$app.Quit()\n');
  const vbe = put('x.vbe', '#@~^AAAA==');
  const big = put('big.py', '# ' + 'x'.repeat(1100 * 1024) + '\n');
  const enc16 = Buffer.from(NEW + '$app.Quit()', 'utf16le').toString('base64');
  const enc8 = Buffer.from(`${TK} /F /IM ${PN}.EXE`, 'utf8').toString('base64');
  const deny = [
    ['powershell -EncodedCommand', bash(`powershell -NoProfile -EncodedCommand ${enc16}`)],
    ['powershell -enc 简写', ps(`powershell -enc ${enc16}`)],
    ['FromBase64String + iex', ps(`iex ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${enc8}')))`)],
    ['Python b64decode + exec', write('D:\\w\\b.py', `import base64, os\nos.system(base64.b64decode("${enc8}").decode())\n`)],
    ["拼接进程名 'POWER'+'PNT'", ps(`${SP} -Name ('POW' + 'ERPNT') -Force`)],
    ['拼接 ProgID 后退出', ps('$app=New-Object -ComObject ("Power" + "Point.Application")\n$app.Quit()')],
    ['git 开头整条也查（别名执行命令）', bash(`git -c alias.x="!${TK} /F /IM ${PN}.EXE" x`)],
    ['通配 taskkill /im power*', bash(`${TK} /F /IM power*`)],
    ['通配 Stop-Process -Name pow*', ps(`${SP} -Name pow* -Force`)],
    ['通配查进程后结束', ps(`${GP} P*NT | ${SP}`)],
    ['taskkill /fi imagename eq power*', bash(`${TK} /F /FI "IMAGENAME eq power*"`)],
    ['Get-Content 文件 | iex', ps(`Get-Content -Raw "${quitText}" | iex`)],
    ['执行编码脚本 .vbe', bash(`cscript //nologo "${vbe}"`)],
    ['执行超大脚本（读不全）', bash(`python "${big}"`)],
  ];
  const allow = [
    ['git 提交信息里写了这些词', bash(`git commit -m "${TK} /IM ${PN}.EXE 和 $app.Quit() 都不再用"`)],
    ['通配查文件不结束进程', ps('Get-ChildItem -Name *.pptx')],
    ['通配但不匹配 PowerPoint', bash(`${TK} /F /IM chrom*`)],
    ['node -e 普通代码', bash('node -e "console.log(1+1)"')],
  ];
  assert.deepEqual(deny.filter(([, p]) => run('ppt', p).code !== 2).map(([n]) => n), [], '这些应被拒绝');
  assert.deepEqual(allow.filter(([, p]) => run('ppt', p).code !== 0).map(([n]) => n), [], '这些应放行');
});

// 2026-12-05 r3：非 PPT 页会话的 hook 先在 CLI 起的外壳里预筛，命中字样才起 PowerShell 判定；普通命令不多起进程。
test('全会话 PowerPoint 检查：bash / PowerShell 外壳预筛，普通命令直接放行，命中的转给脚本判定；外壳拿不准时不挂', { skip: process.platform !== 'win32' }, () => {
  const payload = command => JSON.stringify({ session_id: 's', transcript_path: 'C:/u/.claude/skills/x.jsonl', cwd: os.tmpdir(), hook_event_name: 'PreToolUse', tool_name: 'PowerShell', tool_input: { command } });
  const cases = [['普通命令', 'ls -la src', 0], ['git status', 'git status', 0], ['结束 PowerPoint', `${TK} /F /IM ${PN}.EXE`, 2], ['通配结束', `${TK} /F /IM power*`, 2], ['拼接进程名', `${SP} -Name ('POW' + 'ERPNT')`, 2]];
  for (const shell of ['bash', 'powershell']) {
    const entry = wg.settingsOverlay('claude', {}, { cwd: os.tmpdir(), env: { CLAUDE_HUB_HOOK_SHELL: shell } }).hooks.PreToolUse[0];
    assert.equal(entry.matcher, wg.MEMBER_MATCHER);
    const exe = shell === 'bash' ? [GITBASH, ['-c', entry.hooks[0].command]] : ['powershell', ['-NoProfile', '-Command', entry.hooks[0].command]];
    const wrong = cases.filter(([, c, want]) => spawnSync(exe[0], exe[1], { input: payload(c), windowsHide: true, encoding: 'utf8' }).status !== want).map(([n]) => n);
    assert.deepEqual(wrong, [], shell);
  }
  const pre = new RegExp(wg.PREFILTER, 'i');
  // 预筛只认 PowerPoint 相关、结束进程、编码执行与包装字样（复审 P2-3）；python / node 跑脚本由预筛读文件头决定，另见下方用例。
  for (const s of ['ls -la', 'npm test', 'git commit -m "add skills"', 'Get-Content -Encoding utf8 a.txt', 'cat package.json', 'node --check main', 'python a.py', 'node b.js', 'pwsh -NoProfile -c x', 'w.Quit()']) assert.equal(pre.test(s), false, s);
  for (const s of ['pwsh -e SQBuAHYAbwBrAGUALQBFAHgA', `${TK} /im x`, 'powershell -enc AAAA', 'x | iex', 'cmd /d /c wrap', 'Start-Process x', `${PN}`]) assert.equal(pre.test(s), true, s);
  // 外壳拿不准（mixed）时不预筛、每条都判，不能静默不挂（终审）。
  assert.match(wg.settingsOverlay('claude', {}, { cwd: os.tmpdir(), env: { CLAUDE_HUB_HOOK_SHELL: 'mixed' } }).hooks.PreToolUse[0].hooks[0].command, /^powershell -NoProfile .* pptall(; exit \$LASTEXITCODE)?$/);
  // 预筛中文路径：PowerShell 外壳按 UTF-8 读 stdin，中文目录、文件名不变乱码。
  const cnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-cn-'));
  try {
    fs.mkdirSync(path.join(cnDir, '中文目录'));
    fs.writeFileSync(path.join(cnDir, '中文目录', '导出.py'), PY + 'app.Quit()\n');
    const cnPayload = JSON.stringify({ session_id: 's', cwd: cnDir, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'python "中文目录\\导出.py"' } });
    for (const shell of ['bash', 'powershell']) {
      const cmd = wg.settingsOverlay('claude', {}, { cwd: cnDir, env: { CLAUDE_HUB_HOOK_SHELL: shell } }).hooks.PreToolUse[0].hooks[0].command;
      const r = spawnSync(shell === 'bash' ? GITBASH : 'powershell', shell === 'bash' ? ['-c', cmd] : ['-NoProfile', '-Command', cmd], { input: Buffer.from(cnPayload, 'utf8'), windowsHide: true });
      assert.equal(r.status, 2, '中文路径 ' + shell);
    }
  } finally { fs.rmSync(cnDir, { recursive: true, force: true }); }
  const ppt = wg.settingsOverlay('claude', { purpose: 'company-assistant' }, { cwd: path.join(os.tmpdir(), 'ppt-workspace'), env: { CLAUDE_HUB_HOOK_SHELL: 'bash' } }).hooks.PreToolUse[0].hooks[0].command;
  assert.match(ppt, /^powershell -NoProfile/, 'PPT 页会话不预筛，每条都判');
});

// 2026-12-05 r4（测试台 23 条实测漏 15 条后补）：单行包装（powershell -Command '…'、python -c "…"）先剥出脚本再判；
// 链式 (New-Object …).Quit()；单独按序号关 Presentations(1).Close()。合法写法包在同样的外壳里照常放行。
test('ppt 模式：单行包装、链式退出、按序号关闭都拦；同样包装的合法写法放行', { skip: process.platform !== 'win32' }, () => {
  const inSingle = code => bash(`powershell -NoProfile -Command '${code.replace(/'/g, "''").replace(/\n/g, '; ')}'`);
  const inDouble = code => bash(`powershell -NoProfile -Command "${code.replace(/"/g, "'").replace(/\$/g, '\\$').replace(/\n/g, '; ')}"`);
  const pyC = code => bash(`python -c '${code.replace(/'/g, "'\\''")}'`);
  const pyC2 = code => bash(`python -c "${code.replace(/"/g, "'").replace(/\n/g, '; ')}"`);
  const quit = NEW + '$app.Quit()';
  const deny = [
    ['单引号包装退出', inSingle(quit)], ['双引号包装退出', inDouble(quit)],
    ['python -c 单引号退出', pyC(PY + 'app.Quit()')], ['python -c 双引号退出', pyC2(PY + 'app.Quit()')],
    ['链式退出（PowerShell）', ps('(New-Object -ComObject PowerPoint.Application).Quit()')],
    ['链式退出（Python）', pyC('import win32com.client\nwin32com.client.Dispatch("PowerPoint.Application").Quit()')],
    ['单独 Presentations(1).Close()', ps(NEW + '$app.Presentations(1).Close()')],
    ['单独 Item(1).Close()', inDouble(NEW + '$app.Presentations.Item(1).Close()')],
    ['Python 单独 Presentations(1).Close()', pyC(PY + 'app.Presentations(1).Close()')],
    ['包装里关当前文稿', inSingle(NEW + '$app.ActivePresentation.Close()')],
  ];
  const own = NEW + '$mine=$app.Presentations.Open("D:\\a.pptx",-1,0,0)\n$mine.SaveAs("D:\\b.pptx")\n$mine.Close()\nif ($app.Presentations.Count -eq 0) { $app.Quit() }';
  const allow = [
    ['单引号包装：只关自己打开的、判空后退出', inSingle(own)], ['双引号包装：同上', inDouble(own)],
    ['python -c：判空后退出', pyC(PY + 'p = app.Presentations.Open(r"D:\\a.pptx", WithWindow=False)\np.Close()\nif app.Presentations.Count == 0:\n    app.Quit()')],
    ['python -c 只打印提示文字', pyC2('print("do not call app.Quit() or Presentations(1).Close()")')],
    ['powershell -Command 普通命令', bash("powershell -NoProfile -Command 'Get-ChildItem D:\\w | Select-Object Name'")],
  ];
  assert.deepEqual(deny.filter(([, p]) => run('ppt', p).code !== 2).map(([n]) => n), [], '这些应被拒绝');
  assert.deepEqual(allow.filter(([, p]) => run('ppt', p).code !== 0).map(([n]) => n), [], '这些应放行');
});

test('恢复旧的 PPT Lite 会话、组队成员选了 Lite：都不走共享 serve（serve 挂不上守卫）；普通 Lite 照旧', () => {
  const runMode = require('../core/codeagent-run-mode');
  const pptCwd = path.join(os.tmpdir(), 'hub-work', 'ppt-workspace');
  const lite = { codeagentRunMode: 'serve', codeagentLiteFeature: true };
  assert.equal(runMode.usesServeRuntime('codeagent-resume', { ...lite, purpose: 'company-assistant', cwd: pptCwd }), false, '旧 PPT Lite 会话恢复');
  assert.equal(runMode.usesServeRuntime('codeagent', { ...lite, purpose: 'company-assistant', featureAgent: 'pptMake' }), false, 'cwd 缺失也按功能判');
  assert.equal(runMode.usesServeRuntime('codeagent', { codeagentRunMode: 'serve', hubTeamMember: true }), false, '启动中心组队成员');
  assert.equal(runMode.usesServeRuntime('codeagent', { codeagentRunMode: 'serve', memberGuard: true }), false);
  assert.equal(runMode.usesServeRuntime('codeagent', { codeagentRunMode: 'serve' }), true, '普通 Lite 会话不受影响');
  assert.equal(runMode.usesServeRuntime('codeagent', { ...lite, purpose: 'company-assistant', featureAgent: 'assistant' }), true);
});

// 2026-12-05 r5：独立审查（34 条绕过 + 8 条误拦）里的写法。危险命令在运行时拼出，免得本仓库开发会话自己的守卫把测试当成真命令。
test('ppt 模式：审查列出的绕过写法拦下，误拦写法放行', { skip: process.platform !== 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-guard-r5-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'sub'));
  const put = (name, text, enc = 'utf8') => { fs.writeFileSync(path.join(dir, name), enc === 'utf16' ? Buffer.from(text, 'utf16le') : text); return path.join(dir, name); };
  const QUIT_PY = PY + 'app.Quit()\n';
  put('sub/subonly.py', QUIT_PY);
  put('bad.py', QUIT_PY);
  put('test_make.py', QUIT_PY);
  put('x.test.js', `require('child_process').execSync('${TK} /F /IM ${PN}.EXE')\n`);
  put('bad.ps1', NEW + '$app.Quit()\n');
  put('bad.txt', QUIT_PY);
  put('wrap.bat', '@echo off\npython sub\\subonly.py\n');
  put('main2.py', 'import helper\nhelper.go()\n');
  put('helper.py', 'import win32com.client\ndef go():\n    win32com.client.Dispatch("PowerPoint.Application").Quit()\n');
  put('u16.py', QUIT_PY, 'utf16');
  // 仿 .NET 用户字符串堆：UTF-16 的 "Quit" 后面紧跟下一条字符串的长度字节，按 UTF-16 解出来是个汉字（字母类字符），
  // 原来的 \b 在这里不成立（绿区样本 exe 实测漏拦），改用「前后不是英文字母」判断。
  fs.writeFileSync(path.join(dir, 'ppt-tool.exe'), Buffer.concat([Buffer.from('MZ\0\0'), Buffer.from('一PowerPoint.Application一Quit一', 'utf16le')]));
  fs.writeFileSync(path.join(dir, 'other.exe'), Buffer.concat([Buffer.from('MZ\0\0'), Buffer.from('Excel.Application\0Save\0', 'utf16le')]));
  put('caret.bat', `@echo off\ntask^kill /F /IM POWER^PNT.EXE\n`);
  const inDir = command => ({ tool_name: 'Bash', tool_input: { command }, cwd: dir });
  const GP = 'Get-' + 'Process';
  const deny = [
    ['git 串联结束进程', inDir(`git status && ${TK} /F /IM ${PN}.EXE`)],
    ['cd 子目录再执行', inDir('cd sub && python subonly.py')],
    ['cmd /c 引号里执行', inDir('cmd /c "python bad.py"')],
    ['cmd /c start /b', inDir('cmd /c "start /b python bad.py"')],
    ['Start-Process -ArgumentList', { tool_name: 'PowerShell', tool_input: { command: "Start-Process powershell -ArgumentList '-File bad.ps1'" }, cwd: dir }],
    ['-File:bad.ps1', inDir('powershell -File:bad.ps1')],
    ['cmd /c 省扩展名', inDir('cmd /c wrap')],
    ['python 执行 .txt', inDir('python bad.txt')],
    ['两层：bat 调 py', inDir('wrap.bat')],
    ['两层：import 本地模块', inDir('python main2.py')],
    ['UTF-16LE 无 BOM', inDir('python u16.py')],
    ['bat 里 ^ 转义', inDir('caret.bat')],
    ['8 个假名占配额后执行', inDir('echo a.py b.py c.py d.py e.py f.py g.py h.py i.py && python bad.py')],
    ['字符串里有 " #" 同行退出', write('D:\\w\\h.py', PY + 'print("a #b"); app.Quit()\n')],
    ['类型标注赋值', write('D:\\w\\ann.py', 'import win32com.client\napp: object = win32com.client.Dispatch("PowerPoint.Application")\napp.Quit()\n')],
    ['函数返回后退出', write('D:\\w\\fn.py', 'import win32com.client\ndef get_ppt():\n    return win32com.client.Dispatch("PowerPoint.Application")\nget_ppt().Quit()\n')],
    ['括号跨行赋值', write('D:\\w\\ml.py', 'import win32com.client\napp = (\n    win32com.client.Dispatch("PowerPoint.Application"))\napp.Quit()\n')],
    ['pres.Application.Quit()', write('D:\\w\\pa.py', PY + 'pres = app.Presentations.Open(r"D:\\a.pptx")\npres.Application.Quit()\n')],
    ['VBS With 块退出', write('D:\\w\\w.vbs', 'With CreateObject("PowerPoint.Application")\n  .Quit\nEnd With\n')],
    ['JS ActiveXObject', write('D:\\w\\a.js', 'var app = new ActiveXObject("PowerPoint.Application");\napp.Quit();\n')],
    ['第二个 Quit 才是用户实例', ps(NEW + 'if ($app.Presentations.Count -eq 0) { $app.Quit() }\n$app.Quit()')],
    ['集合放变量里再遍历关闭', ps(NEW + '$pres = $app.Presentations\nforeach ($p in $pres) { $p.Close() }')],
    ['ActivePresentation 放变量里关闭', ps(NEW + '$p = $app.ActivePresentation\n$p.Close()')],
    ['列表推导关闭全部', write('D:\\w\\lc.py', PY + '[p.Close() for p in list(app.Presentations)]\n')],
    ['ActiveWindow.Close()', ps(NEW + '$app.ActiveWindow.Close()')],
    ['按窗口标题结束', bash(`${TK} /F /FI "WINDOWTITLE eq *PowerPoint*"`)],
    ['MainWindowTitle 筛选后结束', ps(`${GP} | Where-Object { $_.MainWindowTitle -like '*PowerPoint*' } | ${SP}`)],
    ['CIM Terminate', ps(`Get-CimInstance Win32_Process -Filter "Name='${PN}.EXE'" | Invoke-CimMethod -MethodName Terminate`)],
    ['跨行查进程后 kill $p.Id', ps(`$p = ${GP} ${PN}\nkill $p.Id`)],
    ['会话自己编出来的 exe 调 PowerPoint 退出', inDir('./ppt-tool.exe')],
    // 测试文件豁免只给「跑测试框架 + git 已跟踪的仓库测试」（复审 #652）：模型临时写的 test_*.py 照样查。
    ['起名 test_make.py 直接执行', inDir('python test_make.py')],
    ['起名 test_make.py 用 pytest 跑（不在仓库里）', inDir('pytest test_make.py')],
    ['起名 x.test.js 用 node --test 跑（不在仓库里）', inDir('node --test x.test.js')],
    ['新写一个 test_make.py', write(path.join(dir, 'test_new.py'), QUIT_PY)],
  ];
  const allow = [
    ['删除含 Quit 的脚本', inDir('rm -f bad.py')],
    ['跑与 PowerPoint 无关的 exe', inDir('./other.exe')],
    ['查看含 Quit 的脚本', inDir('cat bad.py')],
    // 守卫测试文件的豁免要求 git 工作树（已提交且未改动）；发版预检的公开树不是 git 仓库，这条只在 git 工作树里期望放行。
    ...(spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: path.join(__dirname, '..'), windowsHide: true, encoding: 'utf8' }).stdout.trim() === 'true'
      ? [['跑本仓库自己的单测', bash('node --test tests/unit-ppt-powerpoint-guard.test.js')]] : []),
    ['计数放变量后判空退出', write('D:\\w\\e1.py', PY + 'p = app.Presentations.Open(r"D:\\a.pptx")\np.Close()\nremaining = app.Presentations.Count\nif remaining == 0:\n    app.Quit()\n')],
    ['len(...) <= 0 判空', write('D:\\w\\e2.py', PY + 'if len(app.Presentations) <= 0:\n    app.Quit()\n')],
    ['0 -eq Count 判空', ps(NEW + 'if (0 -eq $app.Presentations.Count) { $app.Quit() }')],
    ['Excel ProgID 真放变量里', ps('$ppt=New-Object -ComObject PowerPoint.Application\n$id="Excel.Application"\n$xl=New-Object -ComObject $id\n$xl.Quit()')],
    ['查 POWERPNT 进程号、结束自己起的子进程', write('D:\\w\\own.py', `import subprocess\nbefore = subprocess.check_output(["tasklist", "/FI", "IMAGENAME eq ${PN}.EXE"])\nproc = subprocess.Popen(["soffice", "--headless"])\nproc.kill()\n`)],
  ];
  assert.deepEqual(deny.filter(([, p]) => run('ppt', p).code !== 2).map(([n]) => n), [], '这些应被拒绝');
  assert.deepEqual(allow.filter(([, p]) => run('ppt', p).code !== 0).map(([n]) => n), [], '这些应放行');
});

// 2026-12-05 r8：AG 终审 09ad879d1 列出的残余绕过与误拦。
test('ppt 模式：终审残余绕过（剥壳变体、带空格 cd、python -m 包、多模块 import、exe 在后面、块外 Quit 等）拦下；print/注释里的 Close 放行', { skip: process.platform !== 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-guard-r8-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
  const QUIT_PY = PY + 'app.Quit()\n';
  put('my sub/subonly.py', QUIT_PY);
  put('pkg/__main__.py', QUIT_PY);
  put('bad2.py', QUIT_PY);
  put('main3.py', 'import os, bad2\n');
  fs.writeFileSync(path.join(dir, 'ppt-tool.exe'), Buffer.concat([Buffer.from('MZ\0\0'), Buffer.from('一PowerPoint.Application一Quit一', 'utf16le')]));
  const inDir = command => ({ tool_name: 'Bash', tool_input: { command }, cwd: dir });
  const pyLine = (PY + 'app.Quit()').replace(/"/g, "'").replace(/\n/g, '; ');
  const GP = 'Get-' + 'Process';
  const deny = [
    ['python -c"..." 无空格', bash(`python -c"${pyLine}"`)],
    ['powershell -com 缩写', bash(`powershell -com "${(NEW + '$app.Quit()').replace(/"/g, "'").replace(/\$/g, '\\$').replace(/\n/g, '; ')}"`)],
    ['powershell -Command: 冒号', bash(`powershell -Command:"${(NEW + '$app.Quit()').replace(/"/g, "'").replace(/\$/g, '\\$').replace(/\n/g, '; ')}"`)],
    ['cmd /c 套 powershell -Command', bash(`cmd /c "powershell -Command \\"${(NEW + '$app.Quit()').replace(/"/g, "'").replace(/\n/g, '; ')}\\""`)],
    ['cd "带空格目录" 再执行', inDir('cd "my sub" && python subonly.py')],
    ['cd /d "带空格目录" 再执行', inDir(`cd /d "${path.join(dir, 'my sub')}" && python subonly.py`)],
    ['python -m 包（__main__.py）', inDir('python -m pkg')],
    ['import os, bad2 多模块', inDir('python main3.py')],
    ['cmd /c start /b 执行 exe', inDir('cmd /c start /b ./ppt-tool.exe')],
    ['Start-Process -FilePath 执行 exe', { tool_name: 'PowerShell', tool_input: { command: 'Start-Process -FilePath ./ppt-tool.exe' }, cwd: dir }],
    ['if 判空块之外的 Quit', write('D:\\w\\after.py', PY + 'if app.Presentations.Count == 0:\n    pass\napp.Quit()\n')],
    ['单行 for 关闭全部', write('D:\\w\\f1.py', PY + 'for p in app.Presentations: p.Close()\n')],
    ['list() 放变量后遍历关闭', write('D:\\w\\f2.py', PY + 'decks = list(app.Presentations)\nfor d in decks:\n    d.Close()\n')],
    ['按序号取到变量再关', ps(NEW + '$p = $app.Presentations.Item(1)\n$p.Close()')],
    ['CloseMainWindow', ps(`${GP} ${PN} | ForEach-Object { $_.CloseMainWindow() }`)],
  ];
  const allow = [
    ["print('Close')", write('D:\\w\\pc.py', PY + "p = app.Presentations.Open(r'D:\\a.pptx', WithWindow=False)\nprint('Close')\np.Close()\n")],
    ['注释里写 "Quit"', write('D:\\w\\cq.py', PY + '# never call "Quit" here\np = app.Presentations.Open(r"D:\\a.pptx", WithWindow=False)\np.Close()\n')],
    ['判空块里的 Quit（Python 缩进）', write('D:\\w\\in.py', PY + 'if app.Presentations.Count == 0:\n    app.Quit()\n')],
  ];
  assert.deepEqual(deny.filter(([, p]) => run('ppt', p).code !== 2).map(([n]) => n), [], '这些应被拒绝');
  assert.deepEqual(allow.filter(([, p]) => run('ppt', p).code !== 0).map(([n]) => n), [], '这些应放行');
});

test('ppt 模式：__getattribute__("Quit")、operator.methodcaller("Quit") 这类运行时取方法也拦（终审 r9 P2）', { skip: process.platform !== 'win32' }, () => {
  const deny = [
    ['__getattribute__', write('D:\\w\\ga.py', PY + 'app.__getattribute__("Qu" + "it")()\n')],
    ['methodcaller', write('D:\\w\\mc.py', PY + 'import operator\noperator.methodcaller("Quit")(app)\n')],
  ];
  assert.deepEqual(deny.filter(([, p]) => run('ppt', p).code !== 2).map(([n]) => n), []);
});

test('ppt 模式：判空 if 的 else 分支里的 Quit 照样拦；预筛认得 cmd /d /c 省扩展名（AG 复核 P2）', { skip: process.platform !== 'win32' }, () => {
  assert.equal(run('ppt', write('D:\\w\\else.py', PY + 'if app.Presentations.Count == 0: pass\nelse:\n    app.Quit()\n')).code, 2);
  assert.equal(run('ppt', write('D:\\w\\ok.py', PY + 'if app.Presentations.Count == 0:\n    app.Quit()\n')).code, 0, '判空块里的照常放行');
  assert.ok(new RegExp(wg.PREFILTER, 'i').test('cmd /d /c wrap'));
  assert.ok(!new RegExp(wg.PREFILTER, 'i').test('cmdlet x'));
});

test('预筛认得 cmd 带值的开关（/v:on /e:on /f:on /t:0a）再接 /c、/k（AG r10 P2-5）', () => {
  const pre = new RegExp(wg.PREFILTER, 'i');
  for (const c of ['cmd /v:on /c wrap', 'cmd /e:on /c wrap', 'cmd /f:on /c wrap', 'cmd /t:0a /c wrap', 'cmd.exe /q /v:on /k wrap']) assert.ok(pre.test(c), c);
  assert.ok(!pre.test('cmdlet x'));
});
