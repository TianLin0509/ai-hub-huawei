#!/usr/bin/env node
'use strict';
// PPT 守卫 bash 预筛：新旧命令等价性比对 + 耗时（2026-12-11 零子进程提速）。只在 Windows + Git Bash 上跑，不进全量单测。
//   node tests/bench-ppt-prefilter-equiv.js [基线提交，默认 4bed0a79b] [--runs 15]
// 旧命令取自基线提交里的 core/workspace-guard.js；两条命令末尾的 PowerShell 判定都换成 echo RUN，只比「是否转去判定」。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const args = process.argv.slice(2);
const runsAt = args.indexOf('--runs');
const RUNS = runsAt >= 0 ? Number(args[runsAt + 1]) : 15;
const BASE = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--runs') || '4bed0a79b';
const REPO = path.resolve(__dirname, '..');
const GITBASH = require('../core/git-bash').findGitBash() || 'bash';
// 字样拆开写，免得本文件自己被守卫当成危险脚本。
const PROGID = 'Power' + 'Point.Application', W32 = 'win' + '32com', TK = 'task' + 'kill', PN = 'POWER' + 'PNT';
const MARK = `import ${W32}.client\napp = ${W32}.client.Dispatch("${PROGID}")\n`;

const tmp = fs.mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'pf-equiv-'));
const oldFile = path.join(tmp, 'old-workspace-guard.js');
const src = spawnSync('git', ['show', `${BASE}:core/workspace-guard.js`], { cwd: REPO, windowsHide: true, encoding: 'utf8', maxBuffer: 1 << 24 });
if (src.status !== 0) { console.error('取不到基线文件：' + src.stderr); process.exit(1); }
fs.writeFileSync(oldFile, src.stdout);
const build = mod => require(mod).claudeHooks({ roots: [], scriptPath: 'C:/nowhere/g.ps1', ppt: true, pptAll: true, prefilter: 'bash' })
  .PreToolUse[0].hooks[0].command.replace(/printf '%s' "\$p" \| powershell .*$/, 'echo RUN');
const CMD = { old: build(oldFile), new: build(path.join(REPO, 'core', 'workspace-guard.js')) };
if (!CMD.old.endsWith('echo RUN') || !CMD.new.endsWith('echo RUN')) { console.error('末尾 PowerShell 没换掉'); process.exit(1); }

// ---------- 夹具 ----------
const P = (...a) => path.join(tmp, ...a);
const put = (rel, body) => { const f = P(rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); return f; };
put('clean/plain.py', 'import helper_ok\nprint(1)\n'); put('clean/helper_ok.py', 'x = 1\n'); put('clean/b.js', 'console.log(1)\n');
put('clean/run.ps1', 'Write-Output 1\n'); put('clean/run.bat', '@echo off\necho 1\n'); put('clean/t.cmd', 'echo 1\n'); put('clean/x.vbs', 'x=1\n');
put('marked/pp.py', MARK); put('marked/ok.py', 'x = 1\n');
put('marked2/run.ps1', `$a = New-Object -ComObject ${PROGID}\n`);
put('helper/main2.py', 'import helper\n'); put('helper/helper.py', MARK);
put('pkg/mod/__init__.py', ''); put('pkg/mod/__main__.py', MARK);
put('deep/main.py', 'x = 1\n'); put('deep/a/b/inner.py', MARK);
put('deep3/main.py', 'x = 1\n'); put('deep3/a/b/c/too_deep.py', MARK); // 三层子目录不看
put('jsdir/app.js', 'x\n'); put('jsdir/lib.js', `new ActiveXObject("${PROGID}")\n`);
for (let i = 0; i < 45; i++) put(`many/m${String(i).padStart(2, '0')}.py`, 'x = 1\n');
for (let i = 0; i < 25; i++) put(`twice/t${String(i).padStart(2, '0')}.py`, 'x = 1\n'); // 25 个，-m 与脚本各点一次旧写法计 50 个
for (let i = 0; i < 40; i++) put(`forty/m${String(i).padStart(2, '0')}.py`, 'x = 1\n');
put('sp ace/a.py', 'x = 1\n'); put('sp ace2/a.py', MARK);
put('enc/gbk.py', Buffer.from('# \xd6\xd0\xce\xc4\xd7\xa2\xca\xcd\nprint("\xc4\xe3\xba\xc3")\n', 'latin1'));
put('enc2/gbk_marked.py', Buffer.concat([Buffer.from('# \xd6\xd0\xce\xc4\n', 'latin1'), Buffer.from(MARK)]));
put('enc3/utf8.py', '# 中文注释 PowerPoint 不在这里\nprint("你好")\n'.replace('PowerPoint', '幻灯片'));
put('enc4/utf8_marked.py', '# 中文注释\n' + MARK);
put('big/huge.py', 'x=1\n'.repeat(65536) + MARK); // 标记在 262144 字节之后：都不看
put('big2/edge.py', 'x=1\n'.repeat(65530) + `# ${PN}\n`); // 标记落在 256 KB 以内
put('bench31/fib.py', 'def fib(n):\n    return n if n < 2 else fib(n-1) + fib(n-2)\nprint(fib(20))\n');
put('bench31/m1.py', 'def test_a():\n    assert 1\n');
for (let i = 0; i < 29; i++) put(`bench31/mod${i}.py`, `# module ${i}\n` + 'def f():\n    return 1\n'.repeat(80));
put('nulbyte/z.py', Buffer.from(`x = 1\n\0# power\0point\n`)); // 只作已知差异样例（bash 变量丢 NUL，新写法更保守）

const payload = (tool, input) => JSON.stringify({ session_id: 's', transcript_path: 'C:\\t.jsonl', cwd: tmp, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input });
const B = (sub, command) => [sub, payload('Bash', { command, description: 'x' })];
const abs = (...a) => P(...a); // Windows 反斜杠绝对路径，JSON 里会变成双反斜杠
const fwd = (...a) => P(...a).replace(/\\/g, '/');
const cases = [
  ['ls -la', B('clean', 'ls -la')], ['git status', B('clean', 'git status')], ['echo 空格', B('clean', 'echo "a b" | wc -l')],
  ['空载荷', ['clean', '']], ['无 tool_input', ['clean', '{"tool_name":"Bash"}']],
  ['PowerPoint 字样', B('clean', `echo ${PROGID}`)], ['taskkill', B('clean', `${TK} /F /IM ${PN}.EXE`)], ['kill 1234', B('clean', 'kill 1234')],
  ['skill 不算 kill', B('clean', 'echo skill')], ['cmd /c', B('clean', 'cmd /c dir')], ['-enc', B('clean', 'powershell -enc AAAA')],
  ['python plain.py 干净', B('clean', 'python plain.py')], ['node b.js 干净', B('clean', 'node b.js')],
  ['ps1 干净', B('clean', 'powershell -File run.ps1')], ['bat 干净', B('clean', 'cmd.exe run.bat')], ['.cmd 干净', B('clean', './t.cmd')],
  ['vbs 干净', B('clean', 'cscript x.vbs')], ['python pp.py 含标记', B('marked', 'python pp.py')], ['ps1 含 ComObject', B('marked2', 'pwsh -File run.ps1')],
  ['不存在的脚本', B('clean', 'python missing.py')], ['不存在的 js', B('clean', 'node nope.mjs')],
  ['import 的 helper 含标记', B('helper', 'python main2.py')], ['python -m mod', B('pkg', 'python -m mod')], ['-mmod', B('pkg', 'python -mmod')],
  ['-m 干净目录', B('clean', 'python -m http.server')], ['两层子包含标记', B('deep', 'python main.py')], ['三层不看', B('deep3', 'python main.py')],
  ['同目录 js 含标记', B('jsdir', 'node app.js')], ['超过 40 个', B('many', 'python m00.py')], ['正好 40 个', B('forty', 'python m00.py')],
  ['带空格路径（未加引号）', B('clean', `python ${fwd('sp ace', 'a.py')}`)], ['带空格路径（加引号）干净', B('clean', `python "${fwd('sp ace', 'a.py')}"`)],
  ['带空格路径含标记', B('clean', `python "${fwd('sp ace2', 'a.py')}"`)],
  ['反斜杠绝对路径干净', B('bench31', `python ${abs('clean', 'plain.py')}`)], ['反斜杠绝对路径含标记', B('bench31', `python ${abs('marked', 'pp.py')}`)],
  ['反斜杠路径同目录 helper', B('clean', `python ${abs('helper', 'main2.py')}`)],
  ['正斜杠绝对路径干净', B('bench31', `python ${fwd('clean', 'plain.py')}`)], ['正斜杠绝对路径含标记', B('bench31', `python ${fwd('marked', 'pp.py')}`)],
  ['正斜杠路径两层子包', B('clean', `python ${fwd('deep', 'main.py')}`)], ['重复斜杠路径', B('clean', `python ${fwd('deep', 'main.py').replace('/deep/', '//deep//')}`)],
  ['相对路径 ../', B('clean', 'python ../marked/pp.py')], ['相对路径 ./', B('clean', 'python ./plain.py')], ['相对子目录', ['', payload('Bash', { command: 'python helper/main2.py' })]],
  ['一条命令两个脚本', B('clean', 'python plain.py && node b.js')], ['第二个脚本含标记', B('clean', `python plain.py; python ${fwd('marked', 'pp.py')}`)],
  ['.pyc 不算', B('clean', 'python plain.pyc')], ['a.py.bak', B('clean', 'cp plain.py.bak x')], ['.py 前无字符', B('clean', 'ls .py')],
  ['大写扩展名', B('marked', 'python PP.PY')], ['=号分隔', B('clean', 'X=plain.py env')], ['逗号分隔', B('clean', 'echo plain.py,b.js')],
  ['GBK 干净', B('enc', 'python gbk.py')], ['GBK 含标记', B('enc2', 'python gbk_marked.py')], ['UTF-8 中文干净', B('enc3', 'python utf8.py')],
  ['UTF-8 中文含标记', B('enc4', 'python utf8_marked.py')], ['命令里有中文', B('clean', 'python plain.py # 运行一下')],
  ['标记在 256KB 之后', B('big', 'python huge.py')], ['标记在 256KB 以内', B('big2', 'python edge.py')],
  ['bench31 fib', B('bench31', 'python fib.py')], ['bench31 pytest', B('bench31', 'python -m pytest -q m1.py')],
  ['同目录 -m 与脚本各点一次', B('twice', 'python -m pytest t00.py')], ['去重后仍 >40 个不同文件', B('many', 'python -m pytest m00.py')],
  ['Write 干净', ['clean', payload('Write', { file_path: abs('clean', 'n.py'), content: 'print(1)\n' })]],
  ['Write 含标记', ['clean', payload('Write', { file_path: abs('clean', 'w.py'), content: MARK })]],
  ['Edit 干净（路径是 .py）', ['marked', payload('Edit', { file_path: abs('marked', 'pp.py'), old_string: 'a', new_string: 'b' })]],
  ['Edit 含标记', ['clean', payload('Edit', { file_path: abs('clean', 'plain.py'), old_string: 'a', new_string: `${PN}` })]],
  ['多行命令', B('clean', 'python plain.py\nnode b.js')], ['多行第二行含标记脚本', B('clean', `ls\npython ${fwd('marked', 'pp.py')}`)],
];
const KNOWN = [['NUL 字节夹在标记中间（预期：新写法更保守）', B('nulbyte', 'python z.py')]];

// noPath：PATH 指向空目录，新命令若还调外部程序（grep、head、cygpath…）就会报错或判定变样——用来证明「零子进程」。
const NOPATH = { ...process.env, PATH: path.join(tmp, 'empty-path') };
fs.mkdirSync(NOPATH.PATH);
const run = (which, [sub, input], noPath = false) => {
  const t0 = process.hrtime.bigint();
  const r = spawnSync(GITBASH, ['-c', CMD[which]], { input, cwd: sub ? P(sub) : tmp, windowsHide: true, encoding: 'utf8', ...(noPath ? { env: NOPATH } : {}) });
  return { out: r.status === 0 && r.stdout.trim() === 'RUN' ? 'RUN' : r.status === 0 && r.stdout.trim() === '' ? 'skip' : `ERR(${r.status}) ${r.stdout}${r.stderr}`.trim(), ms: Number(process.hrtime.bigint() - t0) / 1e6, err: r.stderr };
};
// 预期差异（负责人 #7 批准的目录与文件去重）：同一目录被 -m 的 . 与脚本所在的 . 各点一次，旧写法重复计数超 40 转判定，新写法只计一遍。
const EXPECT_DIFF = { 'bench31 pytest': ['RUN', 'skip'], '同目录 -m 与脚本各点一次': ['RUN', 'skip'] };
let same = 0, expected = 0;
const lines = [];
for (const [name, c] of cases) {
  const o = run('old', c), n = run('new', c), z = run('new', c, true);
  const want = EXPECT_DIFF[name];
  const ok = (want ? o.out === want[0] && n.out === want[1] : o.out === n.out) && n.out === z.out && !/ERR/.test(n.out) && !z.err;
  if (ok && want) expected++; else if (ok) same++;
  lines.push(`${ok ? (want ? '预期' : 'OK  ') : 'DIFF'} ${o.out.padEnd(5)} ${n.out.padEnd(5)} ${name}${n.err ? '  [新 stderr] ' + n.err.trim() : ''}${z.out !== n.out || z.err ? '  [无 PATH] ' + z.out + ' ' + z.err.trim() : ''}`);
}
for (const [name, c] of KNOWN) lines.push(`已知 ${run('old', c).out.padEnd(5)} ${run('new', c).out.padEnd(5)} ${name}`);
console.log('等价性（旧 新 用例；每条另用「PATH 置空」再跑一次新命令，结果须相同且无报错）：');
console.log(lines.join('\n'));
const nExp = Object.keys(EXPECT_DIFF).length;
console.log(`\n一致 ${same} / ${cases.length - nExp}；预期差异按预期 ${expected} / ${nExp}`);

const median = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const empty = [];
for (let i = 0; i < RUNS; i++) { const t0 = process.hrtime.bigint(); spawnSync(GITBASH, ['-c', ':'], { windowsHide: true }); empty.push(Number(process.hrtime.bigint() - t0) / 1e6); }
console.log(`\n耗时中位（${RUNS} 次，含 bash 启动；空 bash 启动 ${median(empty).toFixed(0)} ms）：`);
for (const name of ['bench31 fib', 'bench31 pytest', 'ls -la', 'Write 干净']) {
  const c = cases.find(x => x[0] === name)[1];
  const t = { old: [], new: [] };
  for (let i = 0; i < RUNS; i++) for (const w of ['old', 'new']) t[w].push(run(w, c).ms);
  console.log(`  ${name.padEnd(16)} 旧 ${median(t.old).toFixed(0).padStart(5)} ms   新 ${median(t.new).toFixed(0).padStart(5)} ms   (新最差 ${Math.max(...t.new).toFixed(0)} ms)`);
}
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(same + expected === cases.length ? 0 : 1);
