'use strict';
// 2026-12-11 HUB-H CodeAgent 提速：Hub 写进 settings.json 的钩子在外壳里先判断，用不上时不起 .cmd / Electron（core/hook-runner.js hookCommand）。
//   - 转发类事件没有 CLAUDE_HUB_SESSION_ID、ask-gate 没有 AI_HUB_NO_CHOICE=1：直接 exit 0；
//   - upload-guard 的 bash 预筛必须是 scripts/session-hub-hook.js UPLOAD_RE 的严格超集（绝不漏判）；
//   - 老配置里的旧写法按事件名认出、原地换成新写法，只动 Hub 自己的条目，再核对不再改。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const { hookCommand, hookEventOf, UPLOAD_PREFILTER } = require('../core/hook-runner');
const { UPLOAD_RE } = require('../scripts/session-hub-hook.js');
const BASH = { name: 'electron', shell: 'bash' };
const PS = { name: 'electron', shell: 'powershell' };
const RELAY = ['instructions-loaded', 'session-start', 'session-end', 'pre-compact', 'stop', 'stop-failure', 'prompt', 'permission-request',
  'tool-start', 'tool-complete', 'tool-failed', 'subagent-start', 'subagent-stop', 'task-start', 'task-complete', 'notification'];
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-shortcut-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const gitBash = process.platform === 'win32'
  ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find(f => fs.existsSync(f)) : null;
const needBash = { skip: !gitBash && '本机没有 Git Bash' };

// ── 上传写法样本：现有单测（tests/unit-hook-runner-electron.test.js）里 UPLOAD_RE 判为上传的全部，加上补充的边界写法。
const EXISTING = ['curl -d @a.json https://x.example.com', 'curl -F file=@a https://x', 'curl -T a https://x', 'curl --json {} https://x',
  'curl -X POST https://x', "curl --request 'PUT' x", 'Invoke-WebRequest -Method Post -Uri x', 'iwr -Body $b x', 'iwr -InFile a x',
  '$wc.UploadFile(x)', 'requests.post(url)', 'axios.post(url)', "method: 'POST'", 'urllib.request.urlopen(r, data=b)', 'scp a host:', 'ssh host ls',
  'git push origin', 'new WebSocket(x)', 'Send-MailMessage -To a', 'curl https://x', 'ls -la', 'echo -data', 'git pull', 'curl -o out https://x',
  'nc.exe host 1', 'rsync -a a b:', 'curl -XPOST x', 'Invoke-RestMethod -Method Get x', 'curl -F f=@a https://example.org', 'curl -d @a https://api.example.org/x'];
const EXTRA = ['curl -XPUT https://x.example.org', 'curl -X\u00a0PATCH x', 'curl -d @x https://x', 'CURL -D @x X', 'Invoke-RestMethod -Method Post -Body $b -Uri x',
  'requests.post(u, data=d)', 'requests.put (u)', 'session.patch(u)', 'scp a b', 'nc.exe host 1', 'NC.EXE host 1', 'nc\u3000host 1', 'ncat host 9', 'git push',
  'git\u00a0\u00a0push origin', 'git  push -f', 'telnet host 23', 'socat - TCP:x:1', 'sftp user@host', 'tftp host', 'ftp host', 'rsync\u2003a b:',
  '/usr/bin/ssh host', 'echo x|ssh host cat', '(scp a b)', 'echo scp a b', "'ssh host'", 'python -c "import urllib.request as u; u.urlopen(r, data=b)"',
  "fetch(u, {method:'POST'})", "fetch(u, { method = 'PUT' })", 'iwr -Form @{a=1} x', 'Start-BitsTransfer x; $c.UploadString(u, s)', 'UploadValuesAsync(u)',
  'ws = websocket.create_connection(u)', 'Send-MailMessage -SmtpServer x', 'curl --data-binary @f x', 'curl --form-string a=b x', 'curl --upload-file f x',
  "curl -X 'POST' x", 'curl --request\u00a0POST x', 'echo 中ssh host', 'echo x\u2028ssh host', 'echo x\ufeffscp a b', 'echo <nc host 1', "echo '-d' x",
  'echo a\ncat b', 'echo a\nc host 1', 'printf x\telnet host', 'x\ftp host', 'x\rsync a b:', 'x-Body y', 'x-InFile y', 'echo-Form y', 'http.post (u)',
  // 12-11：换行、制表、续行之后的写法（JSON 里成了两个字符），以及 JSON 给双引号加了反斜杠的 -X "POST" 一类
  'echo hi\nscp a host:', 'echo hi\nssh host ls', 'curl x \\\n-d @a', 'echo\n-d @a x', 'curl -X "POST" x', 'fetch(u,{method:"POST"})', 'echo\tscp a b', 'cmd\nrsync -a a b:', 'cd a\r\nssh host', 'curl -X \\\nPOST x', 'curl --request "PUT" x', 'iwr -Method "Post" x', 'x\n  sftp host',
  // 12-11 快审补充：PowerShell 反引号、cmd 尖号续行，命令名后紧跟反斜杠续行，.post 换行，带引号的 method 键，--request=
  'Invoke-WebRequest -Method `\nPost -Uri x', 'git `\r\npush origin', 'curl.exe -X `\nPOST x', 'curl.exe --request `\nPOST x', 'curl -X ^\nPOST x', 'git ^\npush origin', 'scp\\\n a host:', 'ssh\\\r\n host ls', 'axios.post\n(url, data)', 'axios.post \\\n(url)', 'fetch(u, {"method": "POST"})', "{'method': 'PUT'}", 'curl --request="POST" x'];
const PLAIN = ['python fib.py', 'git status', 'ls', 'pytest', 'pytest -q tests', 'npm test', 'node --test tests/a.test.js', 'cat README.md', 'git diff --stat',
  'git log --oneline -5', 'grep -rn foo src', 'echo hello', 'mkdir -p out', 'python -m pip list', 'dir', 'type a.txt', 'cd src && ls', 'cd src\nls', 'pytest -q\nnpm test', 'git status\n\tgit diff'];

const payload = (command, extra = {}) => ({ session_id: 's1', transcript_path: 'C:\\t\\x.jsonl', cwd: 'C:\\w', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, ...extra } });
const uploadMatches = input => UPLOAD_RE.test(JSON.stringify(input));

// 另一种 JSON 编码器（Go / .NET 一类）：非 ASCII、< > & ' 与全部控制字符都写成 \uXXXX 长形式。
function jsonAscii(v) {
  if (typeof v === 'string') return '"' + Array.from(v).map(ch => {
    const units = ch.length === 2 ? [ch.charCodeAt(0), ch.charCodeAt(1)] : [ch.charCodeAt(0)];
    return units.map(c => c === 0x22 ? '\\"' : c === 0x5c ? '\\\\'
      : (c < 0x20 || c > 0x7e || '<>&\''.includes(String.fromCharCode(c))) ? '\\u' + c.toString(16).padStart(4, '0') : String.fromCharCode(c)).join('');
  }).join('') + '"';
  if (Array.isArray(v)) return '[' + v.map(jsonAscii).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.entries(v).map(([k, x]) => jsonAscii(k) + ':' + jsonAscii(x)).join(',') + '}';
  return JSON.stringify(v);
}
const ENCODINGS = { compact: o => JSON.stringify(o), pretty: o => JSON.stringify(o, null, 2), ascii: jsonAscii };

// 预筛在 Git Bash 里以 LC_ALL=C 按字节匹配：JS 里把 UTF-8 字节当 latin1 字符、同一条正则大小写不敏感地匹配，语义一致
// （只用了字符类、分组、{4} 与 ^；/i 与 nocasematch 都只折叠 ASCII）。下面的真跑用例再用真实 bash 核对一遍。
const PRE_RE = new RegExp(UPLOAD_PREFILTER, 'i');
function prefilterPasses(raw) {
  const p = Buffer.from(raw, 'utf8').toString('latin1');
  const i = p.indexOf('"tool_input"');
  const q = i >= 0 ? p.slice(i + '"tool_input"'.length) : p;
  return PRE_RE.test(q) || /webfetch/i.test(p);
}

test('生成的命令：bash / PowerShell 两种写法都先短路；Codex 的 cmd 写法与 powershell -File 不变；事件名照样认得出', () => {
  const file = 'C:\\\\Users\\\\a b\\\\scripts\\\\session-hub-hook.cmd';
  // 2026-12-16：结构化 Claude 会话（CLAUDE_HUB_NATIVE_PROTOCOL）只放行 instructions-loaded（tests/unit-hook-native-protocol.test.js）
  for (const ev of RELAY) {
    const native = ev === 'instructions-loaded' ? '' : ' && [ "${CLAUDE_HUB_NATIVE_PROTOCOL:-}" != 1 ]';
    const psNative = ev === 'instructions-loaded' ? '' : ' -or $env:CLAUDE_HUB_NATIVE_PROTOCOL -eq \'1\'';
    assert.equal(hookCommand(BASH, file, ev), `[ -n "$CLAUDE_HUB_SESSION_ID" ]${native} || exit 0; "${file}" ${ev}`);
    assert.equal(hookCommand(PS, file, ev), `if (-not $env:CLAUDE_HUB_SESSION_ID${psNative}) { exit 0 }; & 'C:\\Users\\a b\\scripts\\session-hub-hook.cmd' ${ev}; exit $LASTEXITCODE`);
  }
  assert.equal(hookCommand(BASH, file, 'ask-gate'), `[ "$AI_HUB_NO_CHOICE" = 1 ] || exit 0; "${file}" ask-gate`);
  assert.equal(hookCommand(PS, file, 'ask-gate'), `if ($env:AI_HUB_NO_CHOICE -ne '1') { exit 0 }; & 'C:\\Users\\a b\\scripts\\session-hub-hook.cmd' ask-gate; exit $LASTEXITCODE`);
  const up = hookCommand(BASH, file, 'upload-guard');
  assert.match(up, /^LC_ALL=C; IFS= read -r -d '' p \|\| :; .*\[\[ \$q =~ \$re \|\| \$p =~ webfetch \]\] \|\| exit 0; printf '%s' "\$p" \| "C:\\\\Users.*session-hub-hook\.cmd" upload-guard$/);
  assert.ok(!UPLOAD_PREFILTER.includes("'"), '预筛正则放在 bash 单引号里，不能含单引号');
  assert.equal(hookCommand(PS, file, 'upload-guard'), "& 'C:\\Users\\a b\\scripts\\session-hub-hook.cmd' upload-guard; exit $LASTEXITCODE", 'PowerShell 写法不预筛');
  for (const r of [BASH, PS]) for (const ev of [...RELAY, 'ask-gate', 'upload-guard']) assert.equal(hookEventOf(hookCommand(r, file, ev)), ev);
  assert.equal(hookCommand({ name: 'electron', shell: 'cmd' }, 'C:\\h\\session-hub-hook.cmd', 'stop'), 'C:\\h\\session-hub-hook.cmd stop', 'Codex 写法不变');
  assert.equal(hookCommand({ name: 'powershell', prefix: 'powershell -File' }, 'C:\\h\\x.ps1', 'stop'), 'powershell -File "C:\\h\\x.ps1" stop');
});

test('upload-guard 预筛超集性：全部上传样本（三种 JSON 编码）一律交给判定；普通命令直接放过', () => {
  const positives = [...EXISTING, ...EXTRA].filter(s => uploadMatches({ command: s }));
  assert.ok(positives.length >= 70, `正例 ${positives.length} 条`);
  for (const s of EXTRA) assert.ok(uploadMatches({ command: s }), '补充样本都应是 UPLOAD_RE 正例：' + JSON.stringify(s));
  for (const s of positives) for (const [name, enc] of Object.entries(ENCODINGS)) {
    assert.ok(prefilterPasses(enc(payload(s))), `${name} 编码漏判：${JSON.stringify(s)}`);
    assert.ok(prefilterPasses(enc(payload('x', { args: ['a', s] }))), `${name} 编码（数组参数）漏判：${JSON.stringify(s)}`);
  }
  for (const s of PLAIN) assert.equal(prefilterPasses(JSON.stringify(payload(s))), false, '普通命令被预筛放过：' + s);
  const wf = { session_id: 's', tool_name: 'WebFetch', tool_input: { url: 'https://example.org/' + 'a'.repeat(9000), prompt: 'x' } };
  assert.ok(prefilterPasses(JSON.stringify(wf)), 'WebFetch 一律交给判定');
});

test('upload-guard 预筛超集性：随机拼接 6 万条（含 Unicode 空白、转义、引号、括号），凡 UPLOAD_RE 命中的预筛全部放行', t => {
  const tokens = ['curl', ' ', '  ', '-', '--', '-d', '-D', '-F', '-T', '-X', 'x', 'X', 'POST', 'put', 'Patch', 'data', 'form', 'json', 'request', 'upload', 'File',
    'String', 'Async', 'method', 'Method', ':', '=', '"', "'", '(', ')', '.', 'post', 'requests', 'urlopen', 'scp', 'sftp', 'rsync', 'ssh', 'ftp', 'tftp', 'nc', 'ncat',
    'socat', 'telnet', 'elnet', 'cat', 'c', 'tp', 'sync', 'sh', '.exe', 'exe', 'git', 'push', 'WebSocket', 'Send-MailMessage', 'Body', 'InFile', 'In', 'b', 'f', 't', 'n',
    'r', 'u', '\n', '\t', '\r', '\f', '\b', '\u000b', '\u001b', '\\', '\u00a0', '\u3000', '\u2028', '\u2003', '\ufeff', '\u1680', 'é', '中', '😀', '<', '>', '&', '_', '1',
    'a', 'ſ', '\u212a', '/', ',', ';', '|', '@',
    // 常见上传写法的片段，提高命中率
    'curl -d', '-X POST', '-XPUT', '.post(', 'git push', 'ssh ', 'nc ', 'scp ', 'method:', '-Method ', 'urlopen(', '-Body', 'Upload', '\\nc ', '\\ncat '];
  let seed = 20261211;
  const rnd = n => { seed = (seed * 1103515245 + 12345) >>> 0; return seed % n; };
  let hits = 0;
  for (let i = 0; i < 60000; i++) {
    let s = '';
    for (let k = 1 + rnd(9); k > 0; k--) s += tokens[rnd(tokens.length)];
    const input = rnd(4) === 0 ? { command: 'x', args: [s, 'y'] } : { command: s };
    if (!uploadMatches(input)) continue;
    hits++;
    const pl = { session_id: 's', tool_name: rnd(2) ? 'Bash' : 'PowerShell', tool_input: input, cwd: 'C:\\w' };
    for (const [name, enc] of Object.entries(ENCODINGS)) assert.ok(prefilterPasses(enc(pl)), `${name} 编码漏判：${JSON.stringify(s)}`);
  }
  assert.ok(hits > 5000, `随机正例 ${hits} 条`);
  t.diagnostic(`随机拼接 60000 条，UPLOAD_RE 正例 ${hits} 条 ×3 种编码，预筛全部放行`);
});

// ── Git Bash 真跑：替身 .cmd 记下是否被调用、收到的 stdin；真实入口核对拒绝的退出码 2。
function bashRun(command, input, env) {
  return new Promise(resolve => {
    const child = spawn(gitBash, ['-c', command], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', e => resolve({ code: -1, stderr: String(e) }));
    child.on('exit', code => resolve({ code, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
const cleanEnv = extra => {
  const env = { ...process.env, ...extra };
  for (const k of ['CLAUDE_HUB_SESSION_ID', 'CLAUDE_HUB_NATIVE_PROTOCOL', 'CLAUDE_HUB_PORT', 'CLAUDE_HUB_TOKEN', 'AI_HUB_NO_CHOICE', 'AI_HUB_NO_CHOICE_TOOLS', 'AI_HUB_NO_CHOICE_REASON']) if (!(k in extra)) delete env[k];
  return env;
};
function standIn(t) {
  const dir = path.join(tmp(t), '中文 目录 (1)', 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(path.join(dir, 'standin.js'), `const fs=require('fs');const c=[];process.stdin.on('data',d=>c.push(d));process.stdin.on('end',()=>{`
    + `fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({ev:process.argv[2],stdin:Buffer.concat(c).toString('utf8')})+'\\n');process.exit(process.argv[2]==='ask-gate'?2:0);});`);
  const cmd = path.join(dir, 'session-hub-hook.cmd');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "%~dp0standin.js" %1\r\nexit /b %errorlevel%\r\n`);
  const calls = () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  return { dir, calls, bashPath: cmd.replace(/\\/g, '\\\\') };
}
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } }));
  return out;
}

test('Git Bash 真跑：没有会话号时转发类事件退出 0 且不调用 .cmd；有会话号时照常调用、stdin 原样透传', needBash, async t => {
  const s = standIn(t);
  const input = JSON.stringify({ session_id: 'cc', prompt: '你好 😀 "q" \\ $HOME `x`', n: 1 });
  for (const ev of ['prompt', 'stop', 'tool-start', 'tool-complete', 'session-start']) {
    const r = await bashRun(hookCommand(BASH, s.bashPath, ev), input, cleanEnv({}));
    assert.equal(r.code, 0, ev + r.stderr);
  }
  assert.equal(s.calls().length, 0, '没有会话号：一次都没起 .cmd');
  for (const ev of ['prompt', 'stop', 'tool-start']) {
    const r = await bashRun(hookCommand(BASH, s.bashPath, ev), input, cleanEnv({ CLAUDE_HUB_SESSION_ID: 'hub-1' }));
    assert.equal(r.code, 0, ev + r.stderr);
  }
  assert.deepEqual(s.calls().map(c => c.ev), ['prompt', 'stop', 'tool-start']);
  for (const c of s.calls()) assert.equal(c.stdin, input, 'stdin 原样透传');
});

test('Git Bash 真跑：ask-gate 只在 AI_HUB_NO_CHOICE=1 时进脚本；真实入口拒绝的退出码 2 与理由交回', needBash, async t => {
  const s = standIn(t);
  const ask = JSON.stringify({ tool_name: 'AskUserQuestion' });
  assert.equal((await bashRun(hookCommand(BASH, s.bashPath, 'ask-gate'), ask, cleanEnv({}))).code, 0);
  assert.equal((await bashRun(hookCommand(BASH, s.bashPath, 'ask-gate'), ask, cleanEnv({ AI_HUB_NO_CHOICE: '0' }))).code, 0);
  assert.equal(s.calls().length, 0);
  assert.equal((await bashRun(hookCommand(BASH, s.bashPath, 'ask-gate'), ask, cleanEnv({ AI_HUB_NO_CHOICE: '1' }))).code, 2, '替身的 2 原样交回');
  assert.equal(s.calls()[0].stdin, ask);
  // 真实入口（Electron 用 node 代替，同一个 session-hub-hook.js）
  const { hookLauncherContent } = require('../core/hook-runner');
  const real = path.join(tmp(t), 'real dir', 'scripts');
  fs.mkdirSync(real, { recursive: true });
  for (const f of ['session-hub-hook.js', 'session-hub-hook.ps1']) fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(real, f));
  fs.writeFileSync(path.join(real, 'session-hub-hook.cmd'), hookLauncherContent(process.execPath));
  const realPath = path.join(real, 'session-hub-hook.cmd').replace(/\\/g, '\\\\');
  const r = await bashRun(hookCommand(BASH, realPath, 'ask-gate'), ask, cleanEnv({ AI_HUB_NO_CHOICE: '1', AI_HUB_NO_CHOICE_REASON: 'no one can answer' }));
  assert.equal(r.code, 2);
  assert.equal(r.stderr, 'no one can answer');
  // upload-guard 真实判定：把 example.org 当成自家域名（哈希换进去），上传写法经预筛交给脚本、退出码 2；普通命令预筛放过
  const js = path.join(real, 'session-hub-hook.js');
  const h = crypto.createHash('sha256').update('example.org').digest('hex');
  fs.writeFileSync(js, fs.readFileSync(js, 'utf8').replace("'762de0365f2be955852ae501c0e11283e7d7110502c6a7cbee51851fea9f9a3f'", `'${h}'`));
  const up = cmd => bashRun(hookCommand(BASH, realPath, 'upload-guard'), JSON.stringify(payload(cmd)), cleanEnv({}));
  const refused = await up('curl -XPUT -d @a https://api.example.org/x');
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /Refused by AI Hub/);
  assert.equal((await up('git status')).code, 0);
  assert.equal((await up('curl https://api.example.org/x')).code, 0, '只是下载：进脚本判定后放行');
});

test('Git Bash 真跑：upload-guard 预筛——全部上传样本（含 Go/.NET 式转义编码）都交给 .cmd，普通命令不起 .cmd', needBash, async t => {
  const s = standIn(t);
  const positives = [...EXISTING, ...EXTRA].filter(x => uploadMatches({ command: x }));
  const cases = [
    ...positives.map(c => ({ c, raw: JSON.stringify(payload(c)), want: true })),
    ...positives.map(c => ({ c: 'ascii:' + c, raw: jsonAscii(payload(c)), want: true })),
    ...PLAIN.map(c => ({ c, raw: JSON.stringify(payload(c)), want: false })),
    { c: 'webfetch', raw: JSON.stringify({ session_id: 's1', tool_name: 'WebFetch', tool_input: { url: 'https://a.b/' } }), want: true },
  ];
  const cmd = hookCommand(BASH, s.bashPath, 'upload-guard');
  const res = await pool(cases, 6, async (k, i) => {
    const env = cleanEnv({});
    const raw = k.raw.replace('"session_id":"s1"', `"session_id":"case-${i}"`);
    const r = await bashRun(cmd, raw, env);
    return { ...k, raw, code: r.code, stderr: r.stderr };
  });
  for (const r of res) assert.equal(r.code, 0, r.c + r.stderr);
  const got = new Map(s.calls().map(c => [JSON.parse(c.stdin).session_id, c.stdin]));
  const missed = res.filter((r, i) => r.want && !got.has(`case-${i}`)).map(r => r.c);
  const extra = res.filter((r, i) => !r.want && got.has(`case-${i}`)).map(r => r.c);
  assert.deepEqual(missed, [], '漏判（预筛直接放过了上传写法）');
  assert.deepEqual(extra, [], '普通命令也起了 .cmd');
  res.forEach((r, i) => { if (r.want) assert.equal(got.get(`case-${i}`), r.raw, 'stdin 原样透传：' + r.c); });
  t.diagnostic(`上传样本 ${positives.length} 条 ×2 种编码 = ${positives.length * 2} 次全部交给判定；普通命令 ${PLAIN.length} 条全部预筛放过`);
});

// ── 老配置迁移
function withEnv(t, vars) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; process.env[k] = v; }
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
}

test('老配置迁移：旧写法（bash / PowerShell）认成 Hub 自己的条目并换成短路写法；别人的钩子不动；重复核对幂等', t => {
  withEnv(t, { CLAUDE_HUB_HOOK_RUNNER: 'electron', CLAUDE_HUB_HOOK_SHELL: 'bash' });
  const { ensureManagedSettings } = require('../core/claude-hook-integration');
  const dir = tmp(t);
  const scripts = path.join(dir, 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  fs.writeFileSync(path.join(scripts, 'session-hub-hook.cmd'), '@echo off');
  const B = path.join(scripts, 'session-hub-hook.cmd').replace(/\\/g, '\\\\');
  const P = path.join(scripts, 'session-hub-hook.cmd');
  const oldBash = ev => `"${B}" ${ev}`;
  const oldPs = ev => `& '${P}' ${ev}; exit $LASTEXITCODE`;
  const userStop = { type: 'command', command: 'my-own-tool stop', timeout: 9 };
  const harness = { type: 'command', command: 'node "C:\\\\tools\\\\codeharness\\\\hook.js" tool-start', timeout: 3 };
  const harnessGate = { type: 'command', command: 'python C:/x/codeharness/guard.py upload-guard' };
  const EGRESS = 'Bash|PowerShell|Shell|WebFetch|Execute|RunCommand|run_shell_command';
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
    model: 'keep-me',
    hooks: {
      Stop: [{ matcher: '', hooks: [{ type: 'command', command: oldBash('stop'), timeout: 5 }, userStop] }],
      UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: oldPs('prompt'), timeout: 5 }] }],
      PreToolUse: [
        { matcher: '', hooks: [harness, { type: 'command', command: oldBash('tool-start'), timeout: 5, async: true }] },
        { matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: oldBash('ask-gate'), timeout: 20 }] },
        { matcher: EGRESS, hooks: [{ type: 'command', command: oldBash('upload-guard'), timeout: 20 }, harnessGate] },
      ],
      PostToolUse: [{ matcher: '', hooks: [{ type: 'command', command: oldBash('tool-complete'), timeout: 5, async: true }] }],
    },
  }, null, 2));
  const logger = { log() {}, warn() {} };
  const opts = { logger, choiceGateMatcher: 'AskUserQuestion', egressGateMatcher: EGRESS, manageStatusLine: false, managePermissionMode: false };
  assert.equal(ensureManagedSettings(dir, opts).changed, true);
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  const hub = (s, ev) => (s.hooks[ev] || []).flatMap(g => g.hooks.map(h => ({ ...h, matcher: g.matcher }))).filter(h => h.command.includes('session-hub-hook'));
  const check = (s, runner) => {
    for (const [ev, arg] of [['Stop', 'stop'], ['UserPromptSubmit', 'prompt'], ['PostToolUse', 'tool-complete'], ['SessionStart', 'session-start']]) {
      assert.deepEqual(hub(s, ev).map(h => h.command), [hookCommand(runner, runner === PS ? P : B, arg)], ev + ' 只有一条新写法');
    }
    const pre = hub(s, 'PreToolUse');
    assert.equal(pre.length, 3, JSON.stringify(pre.map(h => h.command)));
    assert.equal(pre.find(h => hookEventOf(h.command) === 'tool-start').command, hookCommand(runner, runner === PS ? P : B, 'tool-start'));
    assert.equal(pre.find(h => hookEventOf(h.command) === 'tool-start').async, true, '异步标记保留');
    assert.equal(pre.find(h => hookEventOf(h.command) === 'ask-gate').command, hookCommand(runner, runner === PS ? P : B, 'ask-gate'));
    assert.equal(pre.find(h => hookEventOf(h.command) === 'upload-guard').command, hookCommand(runner, runner === PS ? P : B, 'upload-guard'));
    assert.equal(pre.find(h => hookEventOf(h.command) === 'upload-guard').matcher, EGRESS);
    assert.equal(s.model, 'keep-me');
    assert.deepEqual(s.hooks.Stop[0].hooks[1], userStop, '用户自己的钩子不动');
    assert.deepEqual(s.hooks.PreToolUse.find(g => g.matcher === '').hooks[0], harness, 'codeharness 的钩子不动');
    assert.deepEqual(s.hooks.PreToolUse.find(g => g.matcher === EGRESS).hooks[1], harnessGate, '同组别人的 upload-guard 不动');
  };
  check(read(), BASH);
  assert.equal(ensureManagedSettings(dir, opts).changed, false, '再核对一次不再改（10 秒修复循环不来回改写）');
  assert.equal(ensureManagedSettings(dir, opts).changed, false);
  // 换到 PowerShell 外壳（没有 Git Bash 的机器）：同样原地换写法，再核对不改
  process.env.CLAUDE_HUB_HOOK_SHELL = 'powershell';
  assert.equal(ensureManagedSettings(dir, opts).changed, true);
  check(read(), PS);
  assert.equal(ensureManagedSettings(dir, opts).changed, false);
  // 关掉提问拦截、上传限制：新写法的 ask-gate / upload-guard 照样按事件名清掉，别人的条目留下
  ensureManagedSettings(dir, { ...opts, choiceGateMatcher: null, egressGateMatcher: null });
  const s = read();
  assert.equal(hub(s, 'PreToolUse').filter(h => /ask-gate|upload-guard/.test(hookEventOf(h.command))).length, 0);
  assert.deepEqual(s.hooks.PreToolUse.find(g => g.matcher === EGRESS).hooks, [harnessGate]);
});
