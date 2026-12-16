'use strict';
// 社区版 hook 改由 Hub 自带的 Electron 以 Node 方式执行（2026-12-03 卡顿治理）：
// session-hub-hook.js 与 session-hub-hook.ps1 逐项等价；入口 session-hub-hook.cmd 在 Electron 路径失效时落回 .ps1；
// 换执行方式时只改 Hub 自己那条命令；CLAUDE_HUB_HOOK_RUNNER=powershell 一键回退。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const JS = path.join(ROOT, 'scripts', 'session-hub-hook.js');
const PS1 = path.join(ROOT, 'scripts', 'session-hub-hook.ps1');
const win = { skip: process.platform !== 'win32' && '只在 Windows 上走 .cmd / PowerShell' };
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-electron-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

// 走 .cmd 的前提之一是有 Git Bash（core/hook-runner.js）；用例假装装了（指向一个存在的文件），结果不随机器变。
function pretendGitBash(t) {
  const saved = process.env.CLAUDE_CODE_GIT_BASH_PATH;
  process.env.CLAUDE_CODE_GIT_BASH_PATH = process.execPath;
  t.after(() => { if (saved === undefined) delete process.env.CLAUDE_CODE_GIT_BASH_PATH; else process.env.CLAUDE_CODE_GIT_BASH_PATH = saved; });
}

function capture() {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => { received.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.end('{}'); });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, received, port: server.address().port })));
}

function run(command, args, input, env, options = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], ...options });
    let stderr = '';
    child.stderr.on('data', c => { stderr += c; });
    child.on('exit', code => resolve({ code, stderr }));
    child.stdin.end(input);
  });
}
const runJs = (event, input, env) => run(process.execPath, [JS, event], input, env);
const baseEnv = extra => {
  const env = { ...process.env, ...extra };
  for (const k of ['CLAUDE_HUB_SESSION_ID', 'CLAUDE_HUB_NATIVE_PROTOCOL', 'CLAUDE_HUB_PORT', 'CLAUDE_HUB_TOKEN', 'AI_HUB_NO_CHOICE', 'AI_HUB_NO_CHOICE_TOOLS', 'AI_HUB_NO_CHOICE_REASON', 'CLAUDE_HUB_CODEX_ACCOUNT_ATTEMPT']) if (!(k in extra)) delete env[k];
  return env;
};

test('转发：原始字节、路径与请求头与 .ps1 一致；没有会话号或 tool-use 不发；Hub 不在也立即退出 0', async () => {
  const hub = await capture();
  try {
    const raw = Buffer.from(JSON.stringify({ session_id: 'cc-1', prompt: '你好，继续 😀', cwd: 'C:\\work' }), 'utf8');
    const env = baseEnv({ CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_TOKEN: 'tok', CLAUDE_HUB_PORT: String(hub.port), CLAUDE_HUB_CODEX_ACCOUNT_ATTEMPT: 'att-1' });
    assert.equal((await runJs('prompt', raw, env)).code, 0);
    assert.equal(hub.received.length, 1);
    const [r] = hub.received;
    assert.equal(r.url, '/api/hook-raw/prompt');
    assert.ok(r.body.equals(raw), '载荷逐字节不变');
    assert.equal(r.headers['x-hub-session'], 'hub-1');
    assert.equal(r.headers['x-hub-token'], 'tok');
    assert.equal(r.headers['x-hub-codex-account-attempt'], 'att-1');
    assert.match(r.headers['content-type'], /application\/json; charset=utf-8/);
    assert.equal((await runJs('tool-use', raw, env)).code, 0);
    assert.equal((await runJs('stop', raw, baseEnv({ CLAUDE_HUB_PORT: String(hub.port) }))).code, 0);
    assert.equal(hub.received.length, 1, 'tool-use 与 Hub 外的会话都不发请求');
  } finally { hub.server.close(); }
  const started = Date.now();
  const down = await runJs('stop', '{}', baseEnv({ CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_PORT: '9' }));
  assert.equal(down.code, 0);
  assert.ok(Date.now() - started < 5000, 'Hub 不在时 3 秒内放行');
});

test('ask-gate：自动分配的会话拒绝提问工具（退出码 2、理由写 stderr）；其余放行', async () => {
  const payload = JSON.stringify({ tool_name: 'AskUserQuestion' });
  const refused = await runJs('ask-gate', payload, baseEnv({ AI_HUB_NO_CHOICE: '1', AI_HUB_NO_CHOICE_REASON: '没人能回答，按最合理的假设继续' }));
  assert.equal(refused.code, 2);
  assert.equal(refused.stderr, '没人能回答，按最合理的假设继续');
  assert.equal((await runJs('ask-gate', payload, baseEnv({}))).code, 0);
  assert.equal((await runJs('ask-gate', JSON.stringify({ tool_name: 'Bash' }), baseEnv({ AI_HUB_NO_CHOICE: '1' }))).code, 0);
  const custom = await runJs('ask-gate', JSON.stringify({ tool_name: 'Ask' }), baseEnv({ AI_HUB_NO_CHOICE: '1', AI_HUB_NO_CHOICE_TOOLS: 'Ask, Other' }));
  assert.equal(custom.code, 2);
  assert.match(custom.stderr, /dispatched automatically/);
  assert.equal((await runJs('ask-gate', 'not json', baseEnv({ AI_HUB_NO_CHOICE: '1' }))).code, 0, '解析失败放行');
});

test('upload-guard：上传写法的判定与 .ps1 的正则逐条一致', win, () => {
  const { UPLOAD_RE } = require('../scripts/session-hub-hook.js');
  const samples = ['curl -d @a.json https://x.example.com', 'curl -F file=@a https://x', 'curl -T a https://x', 'curl --json {} https://x',
    'curl -X POST https://x', "curl --request 'PUT' x", 'Invoke-WebRequest -Method Post -Uri x', 'iwr -Body $b x', 'iwr -InFile a x',
    '$wc.UploadFile(x)', 'requests.post(url)', 'axios.post(url)', "method: 'POST'", 'urllib.request.urlopen(r, data=b)', 'scp a host:', 'ssh host ls',
    'git push origin', 'new WebSocket(x)', 'Send-MailMessage -To a', 'curl https://x', 'ls -la', 'echo -data', 'git pull', 'curl -o out https://x',
    'nc.exe host 1', 'rsync -a a b:', 'curl -XPOST x', 'Invoke-RestMethod -Method Get x',
    // 判定跑在 JSON 文本上：多行命令里的换行在这里是反斜杠加 n，双引号前也多一个反斜杠
    'echo hi\\nscp a host:', 'echo hi\\tssh host', 'curl x \\\\\\n-d @a', 'curl -X \\"POST\\" x', 'method:\\"POST\\"', 'cd src\\nls', 'echo a\\nb'];
  const re = String(fs.readFileSync(PS1, 'utf8').match(/\$uploadRe = '([^\n]*)'\r?\n/)[1]).replace(/''/g, "'");
  const ps = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `$re = [Console]::In.ReadLine(); while ($null -ne ($l = [Console]::In.ReadLine())) { if ($l -match $re) { '1' } else { '0' } }`],
  { input: [re, ...samples].join('\n') + '\n', encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const fromPs = ps.stdout.trim().split(/\r?\n/);
  assert.equal(fromPs.length, samples.length, ps.stderr);
  samples.forEach((s, i) => assert.equal(UPLOAD_RE.test(s) ? '1' : '0', fromPs[i], s));
});

test('upload-guard：只在命令提到自家服务器且是上传写法（或 WebFetch 超长网址）时拒绝', async t => {
  const mod = require('../scripts/session-hub-hook.js');
  assert.equal(mod.uploadVerdict({ tool_name: 'Bash', tool_input: { command: 'curl -d @a https://example.com' } }), null, '别人的服务器不管');
  // 自家域名只以哈希写在脚本里；这里核对判定逻辑本身：把 example.org 的哈希换进去再判。
  const src = fs.readFileSync(JS, 'utf8');
  const crypto = require('node:crypto');
  const h = crypto.createHash('sha256').update('example.org').digest('hex');
  const patched = path.join(tmp(t), 'hook.js');
  const ip = crypto.createHash('sha256').update('192.0.2.10').digest('hex');
  fs.writeFileSync(patched, src.replace("'762de0365f2be955852ae501c0e11283e7d7110502c6a7cbee51851fea9f9a3f'", `'${h}'`)
    .replace("'784f2c8674a504da116abbdc51de51d706d508fdec637f9803aea8c9218a9a53'", `'${ip}'`)
    .replace("'526b0f8c77d279fa01e5d23e4df2f3598c8768da889397ddc37d7a98be8b1e9a'", `'${crypto.createHash('sha256').update('test.org').digest('hex')}'`));
  const p = require(patched);
  assert.equal(p.uploadVerdict({ tool_name: 'Bash', tool_input: { command: 'curl -d @a https://api.example.org/x' } }), 'upload', '子域也算');
  // 12-11：换行、制表紧贴在地址前（JSON 里是反斜杠加 n / t），地址照样认得出
  for (const c of ['curl -d @a \\\nexample.org/x', 'curl -d @a\texample.org/x', 'ssh \\\nexample.org', 'scp a \\\n192.0.2.10:/tmp/', 'curl -d @a\t192.0.2.10/up',
    // 字面反斜杠（UNC 路径、bash 里的反斜杠 t）后面以 b/f/n/r/t 开头的域名不能被吃掉首字母
    'scp a \\\\test.org\\share', 'curl -d @a \\test.org/upload']) assert.equal(p.uploadVerdict({ tool_name: 'Bash', tool_input: { command: c } }), 'upload', JSON.stringify(c));
  assert.equal(p.uploadVerdict({ tool_name: 'Bash', tool_input: { command: 'curl https://api.example.org/x' } }), null, '只是下载不拦');
  assert.equal(p.uploadVerdict({ tool_name: 'WebFetch', tool_input: { url: 'https://example.org/?q=' + 'a'.repeat(8200) } }), 'url');
  const refused = await run(process.execPath, [patched, 'upload-guard'], JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'curl -F f=@a https://example.org' } }), baseEnv({}));
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /Refused by AI Hub/);
});

test('入口 .cmd：经 cmd 与 Git Bash 带引号绝对路径（含空格）都能跑、透传 stdin 与退出码；Electron 路径失效时落回 .ps1', win, async t => {
  const { hookLauncherContent } = require('../core/hook-runner');
  const dir = path.join(tmp(t), 'dir with space', 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['session-hub-hook.js', 'session-hub-hook.ps1']) fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(dir, f));
  const cmdFile = path.join(dir, 'session-hub-hook.cmd');
  const hub = await capture();
  try {
    const env = baseEnv({ CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_TOKEN: 'tok', CLAUDE_HUB_PORT: String(hub.port), AI_HUB_NO_CHOICE: '1' });
    const command = ev => `"${cmdFile.replace(/\\/g, '\\\\')}" ${ev}`;
    const viaCmd = ev => run(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${command(ev)}"`], ev === 'ask-gate' ? JSON.stringify({ tool_name: 'AskUserQuestion' }) : '{"n":1}', env, { windowsVerbatimArguments: true });
    const bash = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find(f => fs.existsSync(f));
    // 1) Electron（这里用 node 代替，同一个 .js）可用
    fs.writeFileSync(cmdFile, hookLauncherContent(process.execPath));
    assert.equal((await viaCmd('stop')).code, 0);
    assert.equal((await viaCmd('ask-gate')).code, 2, '拒绝的退出码 2 透传给 CLI');
    if (bash) assert.equal((await run(bash, ['-c', command('prompt')], '{"n":2}', env)).code, 0);
    const viaJs = hub.received.length;
    assert.equal(viaJs, bash ? 2 : 1);
    // 2) Electron 路径失效（升级换了目录）：落回 .ps1，照样送达
    fs.writeFileSync(cmdFile, hookLauncherContent(path.join(dir, 'gone', 'AI HUB-H.exe')));
    assert.equal((await viaCmd('stop')).code, 0);
    assert.equal(hub.received.length, viaJs + 1, '落回 PowerShell 也送达');
    assert.equal((await viaCmd('ask-gate')).code, 2, '落回 PowerShell 时拒绝照样生效');
    assert.ok(hub.received.every(r => r.url.startsWith('/api/hook-raw/')));
  } finally { hub.server.close(); }
  // 非 ASCII 或批处理特殊字符的路径不写 Electron 那段，直接走 .ps1。
  assert.doesNotMatch(hookLauncherContent('C:\\用户\\AI HUB-H.exe'), /ELECTRON_RUN_AS_NODE/);
  assert.doesNotMatch(hookLauncherContent('C:\\a%b\\Hub.exe'), /ELECTRON_RUN_AS_NODE/);
});

test('配置：社区版用 electron 时命令改指 .cmd 并生成入口；回退 powershell 时只改回 Hub 自己的命令', t => {
  pretendGitBash(t);
  const { ensureClaudeHookIntegration } = require('../core/claude-hook-integration');
  const dir = tmp(t);
  const userHook = { type: 'command', command: 'my-own-tool stop', timeout: 9 };
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [userHook] }] } }));
  const saved = process.env.CLAUDE_HUB_HOOK_RUNNER;
  t.after(() => { if (saved === undefined) delete process.env.CLAUDE_HUB_HOOK_RUNNER; else process.env.CLAUDE_HUB_HOOK_RUNNER = saved; });
  const opts = { claudeDir: dir, sourceScriptsDir: path.join(ROOT, 'scripts'), logger: { log() {}, warn() {} }, settingsOptions: { egressGateMatcher: null } };
  process.env.CLAUDE_HUB_HOOK_RUNNER = 'powershell';
  ensureClaudeHookIntegration(opts);
  const hubStop = s => s.hooks.Stop.flatMap(g => g.hooks).find(h => h.command.includes('session-hub-hook'));
  let s = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.match(hubStop(s).command, /^powershell .*session-hub-hook\.ps1" stop$/);
  process.env.CLAUDE_HUB_HOOK_RUNNER = 'electron';
  const r = ensureClaudeHookIntegration(opts);
  assert.ok(r.scriptsUpdated.includes('session-hub-hook.cmd'));
  assert.ok(fs.existsSync(path.join(dir, 'scripts', 'session-hub-hook.js')) && fs.existsSync(path.join(dir, 'scripts', 'session-hub-hook.ps1')), '两份脚本都在：在跑的旧会话照样能用');
  s = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.match(hubStop(s).command, /^\[ -n "\$CLAUDE_HUB_SESSION_ID" \] && \[ "\$\{CLAUDE_HUB_NATIVE_PROTOCOL:-\}" != 1 \] \|\| exit 0; ".*session-hub-hook\.cmd" stop$/);
  assert.equal(hubStop(s).timeout, 5);
  const toolStart = s.hooks.PreToolUse.flatMap(g => g.hooks).find(h => /tool-start$/.test(h.command));
  assert.equal(toolStart.async, true, '异步标记保留');
  assert.match(toolStart.command, /session-hub-hook\.cmd" tool-start$/);
  assert.deepEqual(s.hooks.Stop.flatMap(g => g.hooks).find(h => h.command === 'my-own-tool stop'), userHook, '别人的条目不动');
  assert.equal(ensureClaudeHookIntegration(opts).settingsUpdated, false, '再核对一次不再改');
  process.env.CLAUDE_HUB_HOOK_RUNNER = 'powershell';
  ensureClaudeHookIntegration(opts);
  s = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.match(hubStop(s).command, /^powershell .*session-hub-hook\.ps1" stop$/, '一键回退');
  assert.equal(s.hooks.Stop.flatMap(g => g.hooks).filter(h => h.command.includes('session-hub-hook')).length, 1, '不重复登记');
});

test('执行方式的选择：私人版 python；社区版在 Electron 主进程里用 electron，其余（单测、命令行）保持 powershell；环境变量优先', () => {
  const { hookRunnerName } = require('../core/hook-runner');
  assert.equal(hookRunnerName({}, { community: false }), 'python');
  assert.equal(hookRunnerName({}, { community: true, gitBash: () => true }), process.versions.electron && process.platform === 'win32' ? 'electron' : 'powershell');
  assert.equal(hookRunnerName({ CLAUDE_HUB_HOOK_RUNNER: 'powershell' }, { community: true }), 'powershell');
  assert.equal(hookRunnerName({ CLAUDE_HUB_HOOK_RUNNER: ' Electron ' }, { community: true, gitBash: () => true }), 'electron');
  // Codex 的 hooks.json 2026-12-07 起也用 .cmd 入口，按 cmd /C 的写法（真实 cmd.exe 执行见 tests/unit-codex-hook-cmd-runner.test.js）。
  assert.match(fs.readFileSync(path.join(ROOT, 'core', 'codex-hook-integration.js'), 'utf8'), /runner\.name === 'electron' \? \{ \.\.\.runner, shell: 'cmd' \}/);
});

// ── 审查 r1 ──────────────────────────────────────────────
test('写入口 .cmd 失败（杀软拦截、只读、被占用）：settings 退回 powershell，不指向不存在的文件；临时文件不留', t => {
  pretendGitBash(t);
  const { ensureClaudeHookIntegration } = require('../core/claude-hook-integration');
  const dir = tmp(t);
  const saved = process.env.CLAUDE_HUB_HOOK_RUNNER;
  t.after(() => { if (saved === undefined) delete process.env.CLAUDE_HUB_HOOK_RUNNER; else process.env.CLAUDE_HUB_HOOK_RUNNER = saved; });
  process.env.CLAUDE_HUB_HOOK_RUNNER = 'electron';
  const blocked = { ...fs, writeFileSync(file, ...rest) {
    if (String(file).includes('session-hub-hook.cmd')) { const e = new Error('EPERM: operation not permitted'); e.code = 'EPERM'; throw e; }
    return fs.writeFileSync(file, ...rest);
  } };
  const opts = { claudeDir: dir, sourceScriptsDir: path.join(ROOT, 'scripts'), fsModule: blocked, logger: { log() {}, warn() {} }, settingsOptions: { egressGateMatcher: null } };
  const r = ensureClaudeHookIntegration(opts);
  assert.ok(r.errors.some(e => /session-hub-hook\.cmd 部署失败/.test(e)), JSON.stringify(r.errors));
  const s1 = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  const stop = s1.hooks.Stop.flatMap(g => g.hooks).find(h => h.command.includes('session-hub-hook'));
  assert.match(stop.command, /^powershell .*session-hub-hook\.ps1" stop$/, '入口没写成：用 powershell');
  assert.equal(fs.existsSync(path.join(dir, 'scripts', 'session-hub-hook.cmd')), false);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'scripts')).filter(f => f.endsWith('.tmp')), [], '临时文件不留');
  // 能写了：下一次核对就换成 .cmd；入口后来被删：再下一次核对重新生成，settings 一直指向存在的文件。
  const ok = ensureClaudeHookIntegration({ ...opts, fsModule: fs });
  assert.ok(ok.scriptsUpdated.includes('session-hub-hook.cmd'));
  const s2 = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.match(s2.hooks.Stop.flatMap(g => g.hooks).find(h => h.command.includes('session-hub-hook')).command, /session-hub-hook\.cmd" stop$/);
});

test('执行方式的边界：配置目录含 & % $ ^ ! < > | " ` 、入口不在时退回 powershell；中文、空格、括号照用 .cmd；没有 Git Bash 也用 .cmd（PowerShell 写法）', t => {
  const { hookRunnerName, hookDirSafe, hookRunner } = require('../core/hook-runner');
  const env = { CLAUDE_HUB_HOOK_RUNNER: 'electron' };
  const dir = path.join(tmp(t), '中文 目录 (1)', 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  const yes = () => true, no = () => false;
  assert.equal(hookRunnerName(env, { scriptsDir: dir, gitBash: yes }), 'powershell', '入口 .cmd 还不在');
  assert.equal(hookRunnerName(env, { scriptsDir: dir, gitBash: yes, requireLauncher: false }), 'electron', '生成入口那一步不要求已存在');
  fs.writeFileSync(path.join(dir, 'session-hub-hook.cmd'), '@echo off');
  assert.equal(hookRunnerName(env, { scriptsDir: dir, gitBash: yes }), 'electron', '中文、空格、括号可以');
  assert.equal(hookRunnerName(env, { scriptsDir: dir, gitBash: no }), 'electron', '没有 Git Bash 也用 .cmd，不依赖 Git');
  assert.equal(hookRunner(env, { scriptsDir: dir, gitBash: no }).shell, 'powershell', '外壳是 PowerShell：写 PowerShell 写法');
  assert.equal(hookRunner(env, { scriptsDir: dir, gitBash: yes }).shell, 'bash');
  assert.equal(hookRunner({ ...env, CLAUDE_HUB_HOOK_SHELL: 'PowerShell' }, { scriptsDir: dir, gitBash: yes }).shell, 'powershell', '可手动指定外壳');
  for (const ch of ['&', '%', '$', '^', '!', '<', '>', '|', '"', '`']) {
    assert.equal(hookDirSafe('C:\\Users\\a' + ch + 'b\\.claude\\scripts'), false, ch);
    assert.equal(hookRunnerName(env, { scriptsDir: 'C:\\a' + ch + 'b\\scripts', gitBash: yes, requireLauncher: false }), 'powershell', ch);
  }
  assert.equal(hookRunnerName({ CLAUDE_HUB_HOOK_RUNNER: 'powershell' }, { scriptsDir: dir, gitBash: yes }), 'powershell');
  assert.equal(hookRunnerName({}, { community: false, scriptsDir: dir, gitBash: yes }), 'python');
});

test('入口 .cmd 在中文、空格、括号目录下经 Git Bash 实跑：退出码 2 与理由透传；只把事件名交给脚本', win, async t => {
  const { hookLauncherContent } = require('../core/hook-runner');
  const bash = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find(f => fs.existsSync(f));
  if (!bash) { t.skip('本机没有 Git Bash'); return; }
  const dir = path.join(tmp(t), '中文 目录 (1)', 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['session-hub-hook.js', 'session-hub-hook.ps1']) fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(dir, f));
  const cmdFile = path.join(dir, 'session-hub-hook.cmd');
  fs.writeFileSync(cmdFile, hookLauncherContent(process.execPath));
  assert.match(fs.readFileSync(cmdFile, 'utf8'), /session-hub-hook\.js" %1\r\n/, '只传事件名');
  const env = baseEnv({ AI_HUB_NO_CHOICE: '1', AI_HUB_NO_CHOICE_REASON: 'no one can answer' });
  const r = await run(bash, ['-c', `"${cmdFile.replace(/\\/g, '\\\\')}" ask-gate extra-arg`], JSON.stringify({ tool_name: 'AskUserQuestion' }), env);
  assert.equal(r.code, 2);
  assert.equal(r.stderr, 'no one can answer');
});

test('ask-gate 工具名不分大小写（与 .ps1 的 -contains 一致）；端口不是正整数时不转发、立即退出 0', async () => {
  const lower = await runJs('ask-gate', JSON.stringify({ tool_name: 'askuserquestion' }), baseEnv({ AI_HUB_NO_CHOICE: '1' }));
  assert.equal(lower.code, 2);
  const listed = await runJs('ask-gate', JSON.stringify({ tool_name: 'OTHER' }), baseEnv({ AI_HUB_NO_CHOICE: '1', AI_HUB_NO_CHOICE_TOOLS: 'other' }));
  assert.equal(listed.code, 2);
  for (const port of ['0', '-5', 'abc', '70000']) {
    const s = Date.now();
    const r = await runJs('stop', '{}', baseEnv({ CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_PORT: port }));
    assert.equal(r.code, 0, port);
    assert.ok(Date.now() - s < 2500, port + ' 立即退出');
  }
});

// ── 2026-12-04：没有 Git Bash 时 CLI 用 PowerShell 执行 hook（无 Git 环境真机实测，CodeAgent 1.2615.02.05：$env:OS 被展开、%OS% 没有）。
// 原来的 powershell -File 等于每个 hook 起两个 PowerShell；改成 & '…\session-hub-hook.cmd' 事件; exit $LASTEXITCODE。
test('没有 Git Bash：settings 写 PowerShell 写法；有 Git Bash 时换回 bash 写法；只改 Hub 自己那条', t => {
  const { ensureClaudeHookIntegration } = require('../core/claude-hook-integration');
  const dir = tmp(t);
  const saved = { runner: process.env.CLAUDE_HUB_HOOK_RUNNER, shell: process.env.CLAUDE_HUB_HOOK_SHELL };
  t.after(() => { for (const [k, v] of [['CLAUDE_HUB_HOOK_RUNNER', saved.runner], ['CLAUDE_HUB_HOOK_SHELL', saved.shell]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  process.env.CLAUDE_HUB_HOOK_RUNNER = 'electron';
  process.env.CLAUDE_HUB_HOOK_SHELL = 'powershell';
  const opts = { claudeDir: dir, sourceScriptsDir: path.join(ROOT, 'scripts'), logger: { log() {}, warn() {} }, settingsOptions: { egressGateMatcher: null } };
  ensureClaudeHookIntegration(opts);
  const hubHooks = (s, ev) => s.hooks[ev].flatMap(g => g.hooks).filter(h => h.command.includes('session-hub-hook'));
  let s = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  const stop = hubHooks(s, 'Stop');
  assert.equal(stop.length, 1);
  assert.match(stop[0].command, /^if \(-not \$env:CLAUDE_HUB_SESSION_ID -or \$env:CLAUDE_HUB_NATIVE_PROTOCOL -eq '1'\) \{ exit 0 \}; & '.*\\scripts\\session-hub-hook\.cmd' stop; exit \$LASTEXITCODE$/);
  assert.doesNotMatch(stop[0].command, /\\\\/, 'PowerShell 单引号里反斜杠不双写');
  process.env.CLAUDE_HUB_HOOK_SHELL = 'bash';
  assert.equal(ensureClaudeHookIntegration(opts).settingsUpdated, true);
  s = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.match(hubHooks(s, 'Stop')[0].command, /^\[ -n "\$CLAUDE_HUB_SESSION_ID" \] && \[ "\$\{CLAUDE_HUB_NATIVE_PROTOCOL:-\}" != 1 \] \|\| exit 0; ".*session-hub-hook\.cmd" stop$/);
  assert.equal(hubHooks(s, 'Stop').length, 1, '换写法不重复登记');
  assert.match(hubHooks(s, 'PreToolUse').find(h => /tool-start/.test(h.command)).command, /tool-start$/);
});

test('PowerShell 写法实跑（带空格、单引号的目录）：stdin 透传、拒绝的退出码 2 与理由交回、转发送达', win, async t => {
  const { hookLauncherContent, hookCommand } = require('../core/hook-runner');
  const dir = path.join(tmp(t), "dir with space o'k", 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['session-hub-hook.js', 'session-hub-hook.ps1']) fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(dir, f));
  const cmdFile = path.join(dir, 'session-hub-hook.cmd');
  fs.writeFileSync(cmdFile, hookLauncherContent(process.execPath));
  const command = ev => hookCommand({ name: 'electron', shell: 'powershell' }, cmdFile.replace(/\\/g, '\\\\'), ev);
  // CLI 起 PowerShell 外壳的方式：-NoProfile -Command <命令>
  const viaPs = (ev, input, env) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command(ev)], input, env);
  const refused = await viaPs('ask-gate', JSON.stringify({ tool_name: 'AskUserQuestion' }), baseEnv({ AI_HUB_NO_CHOICE: '1', AI_HUB_NO_CHOICE_REASON: 'no one can answer' }));
  assert.equal(refused.code, 2, 'ask-gate 的退出码 2 交回给 CLI');
  assert.match(refused.stderr, /no one can answer/);
  const hub = await capture();
  try {
    const r = await viaPs('prompt', '{"n":7}', baseEnv({ CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_TOKEN: 'tok', CLAUDE_HUB_PORT: String(hub.port) }));
    assert.equal(r.code, 0);
    assert.equal(hub.received.length, 1);
    assert.equal(hub.received[0].body.toString(), '{"n":7}', 'stdin 原样透传');
  } finally { hub.server.close(); }
});

// ── 审查 r1（PowerShell 写法）
test('只有 Hub 找得到的 Git（Hub 自己装的、深度查找到的）：两种外壳都可能用到，退回 powershell -File；手动指定外壳时照指定', t => {
  const { hookRunnerName, hookRunner, hookShell, hookDirSafe } = require('../core/hook-runner');
  const env = { CLAUDE_HUB_HOOK_RUNNER: 'electron' };
  const dir = path.join(tmp(t), 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session-hub-hook.cmd'), '@echo off');
  const priv = () => 'private', std = () => 'standard', none = () => null;
  assert.equal(hookShell({}, { gitBash: priv }), 'mixed');
  assert.equal(hookRunnerName(env, { scriptsDir: dir, gitBash: priv }), 'powershell', '退回两种外壳都能跑的 powershell -File');
  assert.equal(hookRunner(env, { scriptsDir: dir, gitBash: std }).shell, 'bash');
  assert.equal(hookRunner(env, { scriptsDir: dir, gitBash: none }).shell, 'powershell');
  assert.equal(hookRunnerName({ ...env, CLAUDE_HUB_HOOK_SHELL: 'bash' }, { scriptsDir: dir, gitBash: priv }), 'electron', '手动指定外壳');
  for (const ch of ['\u2018', '\u2019', '\u201a', '\u201b']) assert.equal(hookDirSafe('C:\\a' + ch + 'b\\scripts'), false, '弯单引号在 PowerShell 里也是引号');
});

test('PowerShell 写法下关掉提问拦截、上传限制：旧的 ask-gate / upload-guard 条目照样清掉，不叠加', t => {
  const { ensureManagedSettings } = require('../core/claude-hook-integration');
  const dir = tmp(t);
  const saved = { runner: process.env.CLAUDE_HUB_HOOK_RUNNER, shell: process.env.CLAUDE_HUB_HOOK_SHELL };
  t.after(() => { for (const [k, v] of [['CLAUDE_HUB_HOOK_RUNNER', saved.runner], ['CLAUDE_HUB_HOOK_SHELL', saved.shell]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  process.env.CLAUDE_HUB_HOOK_RUNNER = 'electron';
  process.env.CLAUDE_HUB_HOOK_SHELL = 'powershell';
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'session-hub-hook.cmd'), '@echo off');
  const logger = { log() {}, warn() {} };
  ensureManagedSettings(dir, { logger, choiceGateMatcher: 'AskUserQuestion', egressGateMatcher: 'Bash' });
  const pre = () => JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).hooks.PreToolUse.flatMap(g => g.hooks.map(h => ({ m: g.matcher, c: h.command })));
  assert.equal(pre().filter(h => /ask-gate; exit/.test(h.c)).length, 1);
  assert.equal(pre().filter(h => /upload-guard; exit/.test(h.c)).length, 1);
  ensureManagedSettings(dir, { logger, choiceGateMatcher: 'AskUserQuestion|Other', egressGateMatcher: 'Bash|PowerShell' });
  assert.deepEqual(pre().filter(h => /ask-gate|upload-guard/.test(h.c)).map(h => h.m).sort(), ['AskUserQuestion|Other', 'Bash|PowerShell'], '改了 matcher：旧条目清掉，不叠加');
  ensureManagedSettings(dir, { logger, choiceGateMatcher: null, egressGateMatcher: null });
  assert.equal(pre().filter(h => /ask-gate|upload-guard/.test(h.c)).length, 0, '关掉：全部清掉');
});
