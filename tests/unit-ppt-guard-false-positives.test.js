'use strict';
// 2026-12-05 止血版守卫复审（Claude 复核 #866 + AG m53 复核 #878）：普通会话宁可漏拦也不能误拦，绝不能锁死工具。
// 这里把两轮复核实测误拦的写法逐条做成放行用例（ppt 与 pptall 两种模式），真正关 PowerPoint 的写法仍须拦下；
// 预筛（CLI 外壳里那一道）用一个「一被调用就 exit 2」的绊线脚本代替真脚本，验证哪些命令根本不起 PowerShell。
// 样例里的进程名、结束进程命令在运行时拼出：本仓库的开发会话自己也挂着成员守卫，原样写会被它当成真命令拦下。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const wg = require('../core/workspace-guard');

const PN = 'POWER' + 'PNT', SP = 'Stop-' + 'Process', TK = 'task' + 'kill';
const PROGID = 'Power' + 'Point.Application';
const GITBASH = require('../core/git-bash').findGitBash() || 'bash';
const win = { skip: process.platform !== 'win32' };

const D = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-fp-'));
const put = (name, content) => { const f = path.join(D, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); return f; };
const run = (mode, payload) => {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wg.scriptPath(), wg.encodeRoots([]), mode];
  const r = spawnSync('powershell', args, { input: JSON.stringify({ cwd: D, hook_event_name: 'PreToolUse', ...payload }), cwd: D, windowsHide: true, encoding: 'utf8',
    env: { ...process.env, CLAUDE_HUB_PORT: '1', CLAUDE_HUB_SESSION_ID: 'fp-test', CLAUDE_HUB_TOKEN: 't' } });
  return { code: r.status, err: (r.stderr || '').slice(0, 160) };
};
const bash = command => ({ tool_name: 'Bash', tool_input: { command } });
const ps = command => ({ tool_name: 'PowerShell', tool_input: { command } });
const write = (file_path, content) => ({ tool_name: 'Write', tool_input: { file_path: path.join(D, file_path), content } });
const PY = `import win32com.client\napp = win32com.client.Dispatch("${PROGID}")\n`;

test.after(() => { try { fs.rmSync(D, { recursive: true, force: true }); } catch { /* 文件可能被占用 */ } });

test('复核实测误拦的写法全部放行（ppt 与 pptall 模式）', win, () => {
  put('export.py', 'from pptx import Presentation\nimport sys\nprs = Presentation(sys.argv[1])\nprint(len(prs.slides))\n');
  put('deck.pptx', Buffer.alloc(1100 * 1024, 7));
  put('big.log', Buffer.alloc(1100 * 1024, 65));
  put('bad.py', PY + 'app.Quit()\n');
  put('ppt-tool.exe', Buffer.from(`MZ......${PROGID}....Quit....`, 'latin1'));
  const pngs = Array.from({ length: 25 }, (_, i) => path.basename(put(`img${i}.png`, 'PNG')));
  // 25 个仓库自己的测试文件（里面带着危险写法当测试数据），node --test 一次跑完。
  const repo = path.join(D, 'repo');
  fs.mkdirSync(repo);
  spawnSync('git', ['init', '-q'], { cwd: repo, windowsHide: true });
  const tests = Array.from({ length: 25 }, (_, i) => { const f = `t${i}.test.js`; fs.writeFileSync(path.join(repo, f), `// sample: ${TK} /F /IM ${PN}.EXE\n`); return f; });
  spawnSync('git', ['add', '.'], { cwd: repo, windowsHide: true });
  const allow = [
    ['python export.py deck.pptx（参数是超过 1 MB 的稿子）', bash('python export.py deck.pptx')],
    ['python export.py 25 张图', bash('python export.py ' + pngs.join(' '))],
    ['cp bad.py .（不执行）', bash('cp bad.py .')],
    ['grep start big.log（start 不是启动）', bash('grep start big.log')],
    ['rm -f ./ppt-tool.exe（不执行）', bash('rm -f ./ppt-tool.exe')],
    ['rg 搜结束进程和进程名', bash(`rg ${TK} ${PN}`)],
    ['findstr / Select-String / git log 搜索', ps(`Select-String -Path *.ps1 -Pattern '${PN}' ; git log -S "${TK}" --oneline`)],
    ['selenium driver.quit()，docstring 和行尾注释提到 PowerPoint', write('sel.py', '"""Export the slides, then close the browser (PowerPoint is left alone)."""\nfrom selenium import webdriver\ndriver = webdriver.Chrome()\ndriver.quit()  # PowerPoint stays open\n')],
    ['tkinter root.quit()，docstring 提到 PowerPoint', write('ui.py', 'import tkinter as tk\n"""PowerPoint helper window."""\nroot = tk.Tk()\nroot.quit()\n')],
    ['Electron app.quit()，注释提到 PowerPoint', write('main.js', "// Export to PowerPoint\n/* PowerPoint is not driven here */\nconst { app } = require('electron');\napp.quit();\n")],
    ['JS 注释里的 app.Quit()', write('note.js', '// PowerPoint: app.Quit() is never called here\nconsole.log("ok")\n')],
    ['WScript.Quit，注释提到 PowerPoint', write('done.vbs', "' list PowerPoint files\nWScript.Echo \"done\"\nWScript.Quit 0 ' after PowerPoint export\n")],
    ['subprocess 自己的子进程 terminate，同时查过 POWERPNT 在不在', write('w.py', `import subprocess, psutil\nrunning = any(p.name() == "${PN}.EXE" for p in psutil.process_iter())\nproc = subprocess.Popen(["python", "worker.py"])\nproc.terminate()\n`)],
    ['Get-ChildItem -Name *.exe 再结束 node', ps(`Get-ChildItem -Name *.exe; ${SP} -Name node`)],
    ['git commit 消息里带转义引号', bash(`git commit -m "guard: stop \\"${TK} /IM ${PN}.EXE\\" false positive"`)],
    ['python-pptx + attrgetter，字符串提到 PowerPoint', write('order.py', 'from operator import attrgetter\nfrom pptx import Presentation\nprs = Presentation("a.pptx")\nprint("PowerPoint deck loaded")\nslides = sorted(prs.slides, key=attrgetter("slide_id"))\n')],
    ['PowerShell 判空 if 块不缩进', ps(`$app=New-Object -ComObject ${PROGID}\nif ($app.Presentations.Count -eq 0) {\n$app.Quit()\n}`)],
    ['wmic 只查询', bash(`wmic process where name="${PN}.EXE" get ProcessId`)],
    ['node --test 25 个仓库测试', bash(`cd repo && node --test ${tests.join(' ')}`)],
  ];
  for (const mode of ['ppt', 'pptall']) {
    const wrong = allow.map(([n, p]) => [n, run(mode, p)]).filter(([, r]) => r.code !== 0).map(([n, r]) => `${n} → ${r.code} ${r.err}`);
    assert.deepEqual(wrong, [], mode + ' 模式应放行');
  }
});

test('pptall：看不全（30 个本地模块、超过 1 MB 的脚本）放行；ppt 模式仍拦', win, () => {
  const mods = Array.from({ length: 30 }, (_, i) => `m${i}`);
  for (const m of mods) put(path.join('proj', m + '.py'), `def f():\n    return ${JSON.stringify(m)}\n`);
  put(path.join('proj', 'main.py'), mods.map(m => `import ${m}`).join('\n') + '\n');
  put('big.js', '// bundle\n' + 'x'.repeat(1100 * 1024) + '\n');
  assert.equal(run('pptall', bash('cd proj && python main.py')).code, 0, 'python main.py（30 个模块）');
  assert.equal(run('pptall', bash('node big.js')).code, 0, 'node big.js（>1 MB）');
  assert.equal(run('ppt', bash('node big.js')).code, 2, 'PPT 页会话看不全仍拦');
});

test('真正关 PowerPoint 的写法照样拦（ppt 模式写出即拦；pptall 模式执行时拦）', win, () => {
  // [名称, 文件名, 内容] 写成脚本文件；ppt 模式按「写出」判定，pptall 模式写文件不算执行（复审 r4 P3），按「python 文件」执行时判定。
  const files = [
    ['Dispatch 后直接 Quit', 'q1.py', PY + 'app.Quit()\n'],
    ['链式 Dispatch(...).Quit()', 'q2.py', `import win32com.client\nwin32com.client.Dispatch("${PROGID}").Quit()\n`],
    ['ProgID 放在变量里', 'q3.py', `import win32com.client\npid = "${PROGID}"\napp = win32com.client.Dispatch(pid)\napp.Quit()\n`],
    ['括号跨行赋值', 'q4.py', `import win32com.client\napp = (\n    win32com.client.Dispatch("${PROGID}")\n)\napp.Quit()\n`],
    ['docstring 提到 PowerPoint，同时真的 Quit', 'q5.py', '"""Close PowerPoint."""\n' + PY + 'app.Quit()\n'],
    ['psutil 查到 POWERPNT 后 kill', 'k.py', `import psutil\nfor p in psutil.process_iter():\n    if p.name() == "${PN}.EXE":\n        p.kill()\n`],
  ];
  for (const [, f, c] of files) put(path.join('deny', f), c);
  put(path.join('deny', 'imp', 'helper.py'), PY + 'def done():\n    app.Quit()\n');
  put(path.join('deny', 'imp', 'main2.py'), 'import helper\nhelper.done()\n');
  put(path.join('deny', 'pkgrun', 'pkg', '__init__.py'), '');
  put(path.join('deny', 'pkgrun', 'pkg', '__main__.py'), PY + 'app.Quit()\n');
  const direct = [
    ['PowerShell New-Object 后 Quit', ps(`$app=New-Object -ComObject ${PROGID}\n$app.Quit()`)],
    ['按进程名结束', bash(`${TK} /F /IM ${PN}.EXE`)],
    ['通配进程名结束', ps(`${SP} -Name pow* -Force`)],
    ['执行的脚本 import 的 helper 里 Quit', bash('cd deny/imp && python main2.py')],
    ['python -m 包里 Quit', bash('cd deny/pkgrun && python -m pkg')],
  ];
  for (const mode of ['ppt', 'pptall']) {
    const viaFile = files.map(([n, f, c]) => [n, mode === 'ppt' ? write(path.join('deny', f), c) : bash(`python deny/${f}`)]);
    const wrong = [...viaFile, ...direct].map(([n, p]) => [n, run(mode, p)]).filter(([, r]) => r.code !== 2).map(([n, r]) => `${n} → ${r.code}`);
    assert.deepEqual(wrong, [], mode + ' 模式应拦');
  }
  assert.equal(run('pptall', write(path.join('deny', 'new.py'), PY + 'app.Quit()\n')).code, 0, 'pptall：只写出、不执行不拦');
});

test('预筛：普通 python / node 命令不起 PowerShell；文件头或同目录模块有 PowerPoint 字样、文件找不到、命中字样才转去判定', win, () => {
  const trip = put(path.join('trip', 'tripwire.ps1'), 'exit 2\n');
  const P = sub => path.join(D, 'pf', sub);
  put(path.join('pf', 'clean', 'plain.py'), 'import util\nprint(util.x)\n');
  put(path.join('pf', 'clean', 'util.py'), 'x = 1\n');
  put(path.join('pf', 'clean', 'b.js'), 'console.log(1)\n');
  put(path.join('pf', 'marked', 'pp.py'), PY + 'print(app.Version)\n');
  put(path.join('pf', 'helper', 'main2.py'), 'import helper\nhelper.done()\n');
  put(path.join('pf', 'helper', 'helper.py'), PY + 'def done():\n    app.Quit()\n');
  put(path.join('pf', 'pkg', 'mod', '__init__.py'), '');
  put(path.join('pf', 'pkg', 'mod', '__main__.py'), PY + 'app.Quit()\n');
  for (let i = 0; i < 45; i++) put(path.join('pf', 'many', `m${i}.py`), 'x = 1\n');
  const payload = (cwd, tool, input) => JSON.stringify({ session_id: 's', cwd, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input });
  const cases = [
    ['ls', 'clean', 'Bash', { command: 'ls -la' }, 0],
    ['python plain.py（同目录模块干净）', 'clean', 'Bash', { command: 'python plain.py' }, 0],
    ['node b.js', 'clean', 'Bash', { command: 'node b.js' }, 0],
    ['写普通 .py', 'clean', 'Write', { file_path: P('clean') + '\\n.py', content: 'print(1)\n' }, 0],
    ['python pp.py（文件头有 win32com）', 'marked', 'Bash', { command: 'python pp.py' }, 2],
    ['python main2.py（import 的 helper 里有）', 'helper', 'Bash', { command: 'python main2.py' }, 2],
    ['python -m mod（包里有）', 'pkg', 'Bash', { command: 'python -m mod' }, 2],
    ['同目录超过 40 个模块就转判定', 'many', 'Bash', { command: 'python m0.py' }, 2],
    ['python missing.py（找不到就判定）', 'clean', 'Bash', { command: 'python missing.py' }, 2],
    ['写含 PowerPoint 的 .py', 'clean', 'Write', { file_path: P('clean') + '\\w.py', content: PY }, 2],
    ['结束进程字样', 'clean', 'Bash', { command: `${TK} /im x` }, 2],
  ];
  const cmd = wg.claudeHooks({ roots: [], scriptPath: trip, ppt: true, pptAll: true, prefilter: 'bash' }).PreToolUse[0].hooks[0].command;
  const wrong = cases.filter(([, sub, tool, input, want]) => spawnSync(GITBASH, ['-c', cmd], { input: payload(P(sub), tool, input), cwd: P(sub), windowsHide: true, encoding: 'utf8' }).status !== want).map(([n]) => n);
  assert.deepEqual(wrong, [], 'bash');
  // PowerShell 外壳不预筛（负责人 #897）：预筛写法被另一种外壳执行会语法出错、以 2 锁死工具，所以只给 bash 写预筛。
  assert.match(wg.settingsOverlay('claude', {}, { cwd: D, env: { CLAUDE_HUB_HOOK_SHELL: 'powershell' } }).hooks.PreToolUse[0].hooks[0].command, /^powershell -NoProfile .* pptall(; exit \$LASTEXITCODE)?$/);
  assert.match(wg.settingsOverlay('claude', {}, { cwd: D, env: { CLAUDE_HUB_HOOK_SHELL: 'bash' } }).hooks.PreToolUse[0].hooks[0].command, /^LC_ALL=C; IFS= read/);
});

test('复审 r4：守卫自己的脚本与测试放行；start / Start-Process / ii 打开大稿子放行', win, () => {
  const repo = path.resolve(__dirname, '..');
  const inRepo = (mode, command) => {
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wg.scriptPath(), wg.encodeRoots([]), mode],
      { input: JSON.stringify({ cwd: repo, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }), cwd: repo, windowsHide: true, encoding: 'utf8' });
    return r.status;
  };
  const inGitTree = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: repo, windowsHide: true, encoding: 'utf8' }).stdout.trim() === 'true';
  for (const mode of ['ppt', 'pptall']) {
    // 测试文件的自身豁免要求「在 git 工作树里、已提交且未改动」；发版预检的公开树（make-public 生成）不是 git 仓库，豁免按设计不成立，这里只在 git 工作树里断言。
    if (inGitTree) assert.equal(inRepo(mode, 'node tests/unit-ppt-powerpoint-guard.test.js'), 0, mode + ' 跑守卫自己的测试');
    assert.equal(inRepo(mode, 'powershell -NoProfile -File scripts/hub-workspace-guard.ps1 W10= ppt'), 0, mode + ' 直接跑守卫脚本');
  }
  put('huge.pptx', Buffer.alloc(1100 * 1024, 3));
  for (const c of ['start huge.pptx', 'Start-Process huge.pptx', 'ii huge.pptx', 'cmd /c start "" huge.pptx', 'explorer huge.pptx']) {
    assert.equal(run('ppt', ps(c)).code, 0, 'ppt 模式打开文档：' + c);
  }
});

test('守卫脚本路径带单引号也照常判定（两种外壳）；外壳拿不准时不预筛', win, () => {
  const dir = path.join(D, "it's here");
  fs.mkdirSync(dir, { recursive: true });
  const copy = path.join(dir, 'hub-workspace-guard.ps1');
  fs.copyFileSync(wg.scriptPath(), copy);
  for (const prefilter of [null, 'bash']) {
    const cmd = wg.claudeHooks({ roots: [], scriptPath: copy, ppt: true, pptAll: true, prefilter }).PreToolUse[0].hooks[0].command;
    for (const exe of prefilter ? [[GITBASH, ['-c']]] : [[GITBASH, ['-c']], ['powershell', ['-NoProfile', '-Command']]]) {
      const go = command => spawnSync(exe[0], [...exe[1], cmd], { input: JSON.stringify({ cwd: D, tool_name: 'Bash', tool_input: { command } }), cwd: D, windowsHide: true, encoding: 'utf8' }).status;
      assert.equal(go('ls'), 0, `${prefilter} ${exe[0]}`);
      assert.equal(go(`${TK} /F /IM ${PN}.EXE`), 2, `${prefilter} ${exe[0]}`);
    }
  }
  const before = process.env.CLAUDE_HUB_HOOK_SHELL;
  process.env.CLAUDE_HUB_HOOK_SHELL = 'mixed';
  try {
    assert.match(wg.settingsOverlay('claude', {}, { cwd: D, env: {} }).hooks.PreToolUse[0].hooks[0].command, /^powershell -NoProfile .* pptall(; exit \$LASTEXITCODE)?$/, 'Hub 环境写着 mixed 也不预筛');
  } finally { if (before === undefined) delete process.env.CLAUDE_HUB_HOOK_SHELL; else process.env.CLAUDE_HUB_HOOK_SHELL = before; }
});

test('复审 r5：守卫自身豁免不能被冒用；-mpkg、-m pkg.sub 两处都认', win, () => {
  const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, windowsHide: true, encoding: 'utf8' });
  const runIn = (cwd, mode, command) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wg.scriptPath(), wg.encodeRoots([]), mode],
    { input: JSON.stringify({ cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }), cwd, windowsHide: true, encoding: 'utf8' }).status;
  // 冒用：空的 core/workspace-guard.js + 把关 PowerPoint 的代码写进 scripts/hub-workspace-guard.ps1，只 git add。
  const fake = path.join(D, 'fake-repo');
  fs.mkdirSync(path.join(fake, 'core'), { recursive: true }); fs.mkdirSync(path.join(fake, 'scripts')); fs.mkdirSync(path.join(fake, 'tests'));
  fs.writeFileSync(path.join(fake, 'core', 'workspace-guard.js'), '');
  fs.writeFileSync(path.join(fake, 'scripts', 'hub-workspace-guard.ps1'), `$app=New-Object -ComObject ${PROGID}\n$app.Quit()\n`);
  git(fake, 'init', '-q'); git(fake, 'add', '.');
  for (const mode of ['ppt', 'pptall']) assert.equal(runIn(fake, mode, 'powershell -File scripts/hub-workspace-guard.ps1'), 2, mode + ' 冒用的守卫脚本');
  // 测试文件：仓库里的守卫与运行中的一致，但测试只 git add 未提交 → 不豁免；提交且未改动 → 豁免。
  const real = path.join(D, 'real-repo');
  fs.mkdirSync(path.join(real, 'core'), { recursive: true }); fs.mkdirSync(path.join(real, 'scripts')); fs.mkdirSync(path.join(real, 'tests'));
  fs.writeFileSync(path.join(real, 'core', 'workspace-guard.js'), '');
  fs.copyFileSync(wg.scriptPath(), path.join(real, 'scripts', 'hub-workspace-guard.ps1'));
  fs.writeFileSync(path.join(real, 'tests', 'unit-ppt-powerpoint-guard.test.js'), `// sample\nconst s = "${TK} /F /IM ${PN}.EXE";\n`);
  git(real, 'init', '-q'); git(real, 'add', '.');
  assert.equal(runIn(real, 'ppt', 'node tests/unit-ppt-powerpoint-guard.test.js'), 2, '只 git add 的测试文件不豁免');
  git(real, 'commit', '-q', '-m', 'x');
  assert.equal(runIn(real, 'ppt', 'node tests/unit-ppt-powerpoint-guard.test.js'), 0, '已提交、未改动、守卫一致：豁免');
  assert.equal(runIn(real, 'ppt', 'powershell -File scripts/hub-workspace-guard.ps1'), 0, '与运行中的守卫一字不差的副本：豁免');
  fs.appendFileSync(path.join(real, 'tests', 'unit-ppt-powerpoint-guard.test.js'), '// changed\n');
  assert.equal(runIn(real, 'ppt', 'node tests/unit-ppt-powerpoint-guard.test.js'), 2, '提交后又改动：不豁免');
  // -mpkg（无空格）与 -m pkg.sub（两层）：完整判定与预筛都认。
  put(path.join('mm', 'pkg', '__init__.py'), '');
  put(path.join('mm', 'pkg', '__main__.py'), PY + 'app.Quit()\n');
  put(path.join('mm', 'pkg', 'sub', '__init__.py'), '');
  put(path.join('mm', 'pkg', 'sub', '__main__.py'), PY + 'app.Quit()\n');
  for (const mode of ['ppt', 'pptall']) {
    assert.equal(runIn(path.join(D, 'mm'), mode, 'python -mpkg'), 2, mode + ' -mpkg');
    assert.equal(runIn(path.join(D, 'mm'), mode, 'python -m pkg.sub'), 2, mode + ' -m pkg.sub');
  }
  const trip = put(path.join('trip5', 'tripwire.ps1'), 'exit 2\n');
  const cmd = wg.claudeHooks({ roots: [], scriptPath: trip, ppt: true, pptAll: true, prefilter: 'bash' }).PreToolUse[0].hooks[0].command;
  for (const c of ['python -mpkg', 'python -m pkg.sub']) {
    const r = spawnSync(GITBASH, ['-c', cmd], { input: JSON.stringify({ cwd: path.join(D, 'mm'), tool_name: 'Bash', tool_input: { command: c } }), cwd: path.join(D, 'mm'), windowsHide: true, encoding: 'utf8' });
    assert.equal(r.status, 2, '预筛 ' + c);
  }
});
